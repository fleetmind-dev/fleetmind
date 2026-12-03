# Writing a provider adapter

A provider adapter lets a Fleetmind node run one agent CLI (or API client) as a worker. The node
and the conductor know nothing about any specific provider: they talk to the `ProviderAdapter`
interface. This guide is for a contributor adding an adapter for another agent CLI.

The design is in `docs/PLAN.md` section 5.8 (and 5.10, 5.11, 5.17 for permissions, credentials
and attribution). The built interface is in `packages/adapter-sdk/src`. Two implementations to
read first:

- `packages/adapter-sdk/src/fake.ts`: `FakeAdapter`, a small scripted provider used in tests.
- `packages/adapter-claude-code/src`: the MVP adapter for the Claude Code CLI.

## 1. What an adapter is

An adapter is a class that implements `ProviderAdapter` (`packages/adapter-sdk/src/types.ts`).
It starts the provider's CLI as a child process for each task, turns the CLI's output into a
stream of `BotEvent`s, and stops it on request. It does not decide policy: the node builds a
`StartSpec` from the signed instruction, and the adapter obeys it.

The adapter runs in two places:

- On the **conductor**, only for the pure members: `permissions(scope)`, `capabilities()`,
  `attributionControls`, `minFreeMemMB`. Nothing is started there for workers.
- On the **node**, for everything: `checkProfile`, `loginCommand`, `start`, `send`, `input`,
  `stop`, `usage`.

So keep the constructor cheap and free of side effects, and keep `permissions()` a pure function.

## 2. The interface, member by member

```ts
interface ProviderAdapter {
  id: string
  capabilities(): AdapterCapabilities
  checkProfile(profileDir: string): Promise<ProfileHealth>
  start(spec: StartSpec): Promise<BotHandle>
  send(handle: BotHandle, task: TaskInput): AsyncIterable<BotEvent>
  stop(handle: BotHandle, mode: 'graceful' | 'kill'): Promise<void>
  usage(handle: BotHandle): Promise<UsageSnapshot | null>

  input?(handle: BotHandle, text: string): Promise<void>
  minFreeMemMB: number
  permissions(scope: Scope): Record<string, unknown>
  attributionControls: string[]
  loginCommand(profileDir: string): { argv: string[]; env: Record<string, string> }
}
```

**`id`**. Lowercase letters, digits and hyphens, starting with a letter (the contract kit checks
`/^[a-z][a-z0-9-]*$/`). It is the name operators put on an account and the key of the node's
adapter map.

**`capabilities()`**. Returns `AdapterCapabilities`:

```ts
interface AdapterCapabilities {
  streaming: boolean
  resume: boolean
  usageReport: boolean
  auth: AuthMode[]          // 'subscription' | 'apiKey'; at least one
  midTaskInput?: boolean    // true only if input() can reach a running task
  models?: string[]         // model names the provider takes
  efforts?: string[]        // effort levels the provider takes
}
```

Be honest: the contract kit changes what it asserts based on these flags (section 9). The
conductor refuses an account whose `kind` is not in `auth`. `models` and `efforts` are what the
model and effort pickers offer (in the chat, on the account and node pages); a model or effort
setting that no adapter offers is refused. Leave them out and no choice is offered:
the provider's own default runs.

**`checkProfile(profileDir)`**. Returns `ProfileHealth` (`{ loggedIn: boolean; detail?: string }`).
`profileDir` is the per (node, account) directory where the provider keeps its login. Answer
`loggedIn: false` for an empty directory and `true` once the provider's own login has run
there. Do not throw for "not logged in"; reserve exceptions for bugs. The node calls this
before every spawn that does not deliver a credential, and refuses the worker if it is false.

**`loginCommand(profileDir)`**. Returns `{ argv, env }`: the command that signs in to that
profile directory with the provider's own flow (used by `fleetmind-node login <account>`). The
`env` must point the provider at `profileDir`.

**`start(spec)`**. Validates the spec and returns a `BotHandle` (`{ id, adapter, sessionRef? }`).
It does not need to launch anything yet: both built adapters keep the spec in a map keyed by
`handle.id` and spawn a process per task in `send`. Set `sessionRef` from `spec.resume` so a
resumed session is visible on the handle. Throw if the spec is inconsistent with itself (the
Claude Code adapter refuses bypass settings for a non-bypass scope).

**`send(handle, task)`**. An async generator of `BotEvent`s for one task
(`TaskInput = { taskId, prompt }`). Rules in section 3. A handle must accept several tasks in
a row. If the consumer stops iterating early, kill the process (use `finally`).

**`stop(handle, mode)`**. `'graceful'` interrupts and allows a grace period, `'kill'` ends it at
once. After `stop`, a running `send` must still end with its `done` event. `stop` on an
unknown or already stopped handle is a no-op.

**`usage(handle)`**. The latest `UsageSnapshot` (`inputTokens`, `outputTokens`, `costUsd`,
`turns`, all optional) or `null`. Return `null` before the first task, and always `null` if
`usageReport` is false.

**`input?(handle, text)`**. Optional. Delivers a message to the task that is running. Implement
it, and set `midTaskInput: true`, only if the provider can really take it (a persistent stdin
protocol, for example). See section 7.

**`minFreeMemMB`**. Free memory a node needs before the scheduler places a session there. Must be
greater than zero.

**`permissions(scope)`**. Pure function from a `Scope` to provider settings. See section 4.

**`attributionControls`**. Names of the provider's own attribution switches. See section 8.

## 3. The event stream

```ts
type BotEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; name: string; input: unknown }
  | { type: 'usage'; usage: UsageSnapshot }
  | { type: 'limits'; windows: UsageWindow[] }                 // see section 7
  | { type: 'limit_hit'; message: string; resetAt?: number }   // epoch milliseconds
  | { type: 'error'; code: string; message: string; detail?: unknown }
  | { type: 'done'; ok: boolean; result?: string; sessionRef?: string; usage?: UsageSnapshot;
      model?: string }                                         // the model the provider ran

interface UsageWindow { window: string; usedPercent?: number; resetAt?: number }
```

Ordering rules, all enforced by the contract kit or relied on by the node:

1. **Exactly one `done` per task, and it is the last event.** This holds on success, on a crash,
   on a usage limit and when `stop` is called. The node synthesizes a failed `done` if an
   adapter ends the stream without one, but do not rely on it.
2. `done.ok` is `false` after a crash, a limit hit or a stop, and `true` only for a result the
   provider reported as successful.
3. A crash (the process exits before the provider reported a result) produces an `error` event
   with a stable `code` (`crashed` in the Claude Code adapter) and then `done` with `ok: false`.
   Include the tail of standard error in the message (`Running.stderr()` keeps the last 4 KiB).
   An exit caused by your own `stop` is not a crash: no `error`, `done.result` is `'stopped'`.
4. A usage limit produces one `limit_hit` per task, with `resetAt` in epoch milliseconds when the
   provider says when (convert seconds to milliseconds), then `done` with `ok: false`.
5. Put the provider's session identifier in `done.sessionRef` (and on `handle.sessionRef`) as
   soon as you know it. The node passes it back as `spec.resume` later.
6. Emit `usage` once the provider reports it, before `done`. Also put it in `done.usage`.
7. Anything the adapter did not understand is ignored, not fatal. Unknown message types and
   lines that are not JSON are skipped.
8. Surface refusals. When the provider reports a tool the permission settings denied, emit an
   `error` with a code such as `permission_denied` and the tool in `detail`; the conductor
   audits these.
9. Never put a credential in an event. The node redacts known secrets from events, but the
   adapter should not hand them over in the first place.

## 4. What the node gives you, and what you must never do

Everything arrives in `StartSpec`:

```ts
interface StartSpec {
  workerId: string
  workdir: string               // working directory of the session
  profileDir: string            // provider login and state, per (node, account)
  privateDir?: string           // this worker alone, outside workdir, removed with the worker
  env: Record<string, string>   // the COMPLETE environment of the agent process
  scope: Scope
  permissions: Record<string, unknown>   // result of permissions(scope)
  instructions: string          // must reach the agent (section 8)
  mcp?: { name: string; command: string; args: string[] }  // the node's stdio bridge
  credential?: WorkerCredential // { kind: 'oauthToken' | 'apiKey'; value: string }
  resume?: string
  model?: string                // one of capabilities().models
  effort?: string               // one of capabilities().efforts
  skills?: Array<{ name: string; dir: string }>  // folders holding a SKILL.md each
  omitAttribution?: boolean
  wrap?: (argv: string[]) => string[]   // sandbox and limit wrapper
}
```

**Scope and permission tier.** `Scope` (from `@fleetmind/protocol`) holds `tier`
(`'strict' | 'edit' | 'bypass'`), `fsRoots`, `network`, `secrets`, `tools` and `env`. The
conductor calls `adapter.permissions(scope)` and ships the result in the signed instruction. The
node recomputes it from the scope and refuses the worker (`permissions_mismatch`) if the two
differ, so `permissions()` must be deterministic.

The tiers mean:

- `strict` (default): allowlisted tools only; anything not allowed is denied, never prompted.
- `edit`: file edits inside the working directory and the scope's roots, plus explicitly
  allowlisted commands.
- `bypass`: no permission checks; only valid inside a sandbox the node verified.

`permissions()` must throw when the scope names a tool the tier cannot have (for example a
shell command at `strict`). An adapter must never grant more than the tier says, and must never
turn on a blanket bypass for a tier below `bypass`.

**Environment.** `spec.env` is the whole environment of the agent process. The node builds it:
a minimal `PATH`, a private `HOME` and `TMPDIR`, the scope's plain `env`, and the secrets the
scope granted. Pass exactly this to the child (add only the variables your provider needs to find
its profile, like `CLAUDE_CONFIG_DIR`). Never read `process.env` to fill the child's environment.
The helper `run()` takes `env` and does not merge the parent's. The contract kit sets a canary
variable in the parent and fails the adapter if the agent can see it.

**Model, effort and skills.** Pass `spec.model` and `spec.effort` to the provider when set (the
Claude Code adapter uses `--model` and `--effort`). `spec.skills` are the skills the node's
policy lets this worker load; make them available to the agent in the provider's own way, as a
copy inside `spec.privateDir` so the worker cannot change them for anyone else (the Claude Code
adapter builds a plugin there and passes `--plugin-dir`). Ignore them if the provider has no
such feature.

**Credentials.** `spec.credential`, when present, was delivered sealed to this node for this
worker. Put it in the environment variable the provider reads and nowhere else.

**What an adapter must never do:**

- Inherit the parent environment (`{ ...process.env }`, or `spawn` without `env`).
- Put a credential, token or secret in `argv`. Other processes can read argv. Use the
  environment, or a file with mode `0600` in `spec.privateDir`.
- Put the prompt in `argv` either. Send it on standard input (`RunOptions.input`).
- Write a credential to disk, or write anything outside `workdir`, `profileDir` and
  `privateDir`. `privateDir` is the place for files the CLI reads at start, such as an MCP
  configuration; it is outside the working directory, so the agent cannot rewrite it.
- Read provider settings from the repository or the user's home: the worker could have changed
  them. Pass settings on the command line or ignore project-level files (see the worked example).
- Start a process without `spec.wrap`. Apply `spec.wrap(argv)` to every process you launch for
  the agent so the node's sandbox and limits hold.
- Use the provider's session-to-session or remote-control features (PLAN 5.10).
- Auto-update, prompt, or open a browser during a worker run.

## 5. Process helper

Use the SDK's helpers instead of `child_process` directly (`packages/adapter-sdk/src/process.ts`):

```ts
import { run, terminate } from '@fleetmind/adapter-sdk'

const running = run(spec.wrap ? spec.wrap(argv) : argv, {
  cwd: spec.workdir,
  env,                      // the complete environment
  input: task.prompt,       // written to stdin, then closed (unless keepInput)
})
for await (const line of running.lines) { /* one stdout line at a time */ }
const exit = await running.exit            // { code, signal }
await terminate(running, 'graceful')       // SIGINT, then SIGKILL after a grace period
```

`run()` starts the process in its own process group, so `terminate()` stops everything the agent
started. `Running` also offers `write(text)` and `endInput()` for providers that take messages
over a long-lived stdin, and `stderr()` for the last 4 KiB of standard error.

## 6. Auth modes and profile health

`capabilities().auth` lists `'subscription'`, `'apiKey'` or both. Accounts are bound to nodes
with one of three credential paths (PLAN 5.11), and the adapter has to cope with each:

- **node-login**: the operator runs `loginCommand(profileDir)` on the node. `checkProfile` then
  reports `loggedIn: true`. The credential stays in `profileDir`.
- **Delivered subscription token**: `spec.credential = { kind: 'oauthToken', value }`. Set the
  provider's token variable. `profileDir` is then a private directory that dies with the worker.
- **API key**: `spec.credential = { kind: 'apiKey', value }`. Set the provider's key variable.

Do not look at credential contents, log them, or write them anywhere. The node never calls
`checkProfile` for a delivered credential; if the provider rejects it, report an `error` event
with code `auth` and end with `done` `ok: false`.

If the profile has a login but the provider does not say so cleanly, put whatever it does say
in `ProfileHealth.detail` (the Claude Code adapter puts the auth method there).

## 7. Usage, limits, resume and mid-task input

**Usage.** If the provider reports token counts or cost, map them to `UsageSnapshot`, emit one
`usage` event, include it in `done.usage` and return it from `usage()`. Set
`usageReport: true` only then.

**Limits.** Recognize the provider's usage limit however it signals one (a structured event, an
error code on a message, or text in a failed result) and emit a single `limit_hit` per task.
`resetAt` is epoch milliseconds. The conductor uses it to park the account and, in loops, to
postpone work.

**Usage windows.** If the provider says how much of the account's quota is used, emit a
`limits` event with one entry per window: `session`, `weekly` or the provider's own name,
`usedPercent` from 0 to 100 and `resetAt` in epoch milliseconds when known. The conductor merges
the reports of every node signed in to the account into one meter, and placement passes over an
account near its limit. Leave it out when the provider does not say: the meter then reads
"unknown".

**Model.** When the provider names the model it ran (the Claude Code adapter reads it from the
CLI's `init` message), put it in `done.model`. The chat header shows it when no model was chosen.

**Resume.** If `resume: true`, a `StartSpec.resume` value from an earlier `done.sessionRef` must
continue that conversation, in a new session. The contract kit checks that a
second adapter instance, given the first task's `sessionRef`, can see the first task's prompt.
Without a session to continue, start a fresh one with an id you control.

**Mid-task input.** `midTaskInput` is optional and false for `ClaudeCodeAdapter`, because one
task is one `claude -p` process. When it is false the node corrects a running worker by stopping
it gracefully and resuming the same session with the new instruction (this is why `resume`
matters). Implement `input()` only if the provider can read a new message while a task runs;
then `input()` must deliver it into the running task, and that task's events must reflect it.

## 8. Attribution controls (PLAN 5.17)

The operator's setting `attribution.omitAi` is on by default. An adapter has two duties.

1. **Inject the instructions.** `spec.instructions` is text built by `workerInstructions()`
   (`packages/adapter-sdk/src/instructions.ts`). It tells the agent to write as the operator,
   add no AI attribution, use the route it was given for each service, and leave a handoff.
   Put it in front of the agent however the provider allows (a system-prompt flag, a first
   message). The contract kit asks the agent to print its instructions and fails if the marker
   is missing, so an adapter that cannot inject instructions fails the kit.
2. **Expose and apply the provider's switches.** `attributionControls` lists the settings of the
   provider that add attribution on their own (commit trailers, "generated with" lines in pull
   requests). When `spec.omitAttribution` is true, turn every listed switch off. The Claude Code
   adapter lists `attribution.commit` and `attribution.pr` and passes both as empty strings in
   its `--settings` JSON. If the provider has no such switch, return an empty array.

The node's publish gate is the enforcement; these two duties only reduce how often it has to block.

## 9. Running the contract kit

The kit is `adapterContract` in `packages/adapter-sdk/src/contract.ts`, exported from
`@fleetmind/adapter-sdk/contract` (it needs Vitest 5 or newer as a peer). You give it a
`ContractDriver`: a way to create your adapter and to make the agent behind it do each thing
the kit must observe. Because real providers cost money and need a login, the repository tests
adapters against a scripted agent or a stub CLI (`packages/adapter-sdk/fixtures`,
`packages/adapter-claude-code/test/fixtures/stub-claude.mjs`). Do the same: no test may use a
real subscription.

A minimal test file:

```ts
import { execFileSync } from 'node:child_process'
import { adapterContract } from '@fleetmind/adapter-sdk/contract'
import { MyAdapter } from '../src/index.js'

const stub = () => new MyAdapter({ command: ['node', 'test/fixtures/stub-agent.mjs'] })

adapterContract({
  name: 'my-provider (stub CLI)',
  create: stub,
  login: (profileDir) => {
    const { argv, env } = stub().loginCommand(profileDir)
    execFileSync(argv[0] as string, argv.slice(1), { env: { PATH: process.env.PATH, ...env } })
  },
  prompts: {
    echo: (text) => `!echo ${text}`,        // the agent answers with exactly this text
    env: () => '!env',                      // prints its whole environment
    instructions: () => '!instructions',    // prints the instructions it was given
    history: () => '!history',              // prints prompts of earlier tasks in the session
    crash: () => '!crash',
    limit: (resetAt) => `!limit ${resetAt}`,
    sleep: (ms) => `!sleep ${ms}`,
    background: (pidFile) => `!background ${pidFile}`, // leaves a child running, writes its pid
    // input: () => '!input',               // only with midTaskInput
  },
})
```

The `prompts` are whatever your stub understands; the `!` directives above are the ones the
fixtures in this repository use (`packages/adapter-sdk/fixtures/fake-agent.mjs`). In this
repository the Claude Code test imports the kit by relative path
(`packages/adapter-claude-code/test/adapter.test.ts`); a package outside the workspace should use
the export above.

What the kit checks:

- declared metadata: id format, at least one auth mode, positive `minFreeMemMB`, array
  `attributionControls`, `permissions()` returns an object, `loginCommand()` has an argv;
- a task streams and ends with exactly one `done` that is last and `ok: true`; a second task on
  the same handle works;
- environment: a canary set in the parent process is not visible to the agent, while the
  spec's variables are;
- injected instructions reach the agent;
- a crash gives an `error` event, one `done`, `ok: false`;
- a usage limit gives `limit_hit` with `resetAt` within one second of the expected time (so
  report whole seconds correctly), then a failed `done`;
- `stop` in both modes ends a long task within 10 seconds with one failed `done`;
- `stop` in both modes leaves no process the agent started behind (stop the whole process
  group, as the SDK's `run` and `terminate` do);
- `loginCommand` signs a profile in when run with no terminal and a minimal environment, the
  way a node runs it for a remote sign-in;
- `checkProfile` is false for an empty directory and true after `login`;
- `usage()` is `null` before a task and non-null after one iff `usageReport`;
- resume continues the session (skipped when `resume` is false);
- `input()` reaches a running task (skipped without `midTaskInput`; with it, a missing
  `input()` or `prompts.input` fails).

Run it with the workspace's usual test command (Vitest).

## 10. Worked example: the Claude Code adapter

Files: `packages/adapter-claude-code/src/index.ts` (`ClaudeCodeAdapter`), `permissions.ts`
(`claudePermissions`, `ClaudePermissions`), `stream.ts` (`interpret`, `StreamState`).

**One process per task.** `send` builds argv and runs `claude -p --output-format stream-json
--verbose` with the prompt on standard input. There is no interactive session. The constructor
takes `ClaudeCodeOptions.command` so tests can point it at a stub CLI.

**Tiers to permission settings** (`claudePermissions(scope)` returns a `ClaudePermissions`):

| Tier | `--permission-mode` | Tools | Notes |
| --- | --- | --- | --- |
| `strict` | `dontAsk` | read tools (`Read`, `Glob`, `Grep`), plus web tools the scope allows | edit and shell tools denied |
| `edit` | `acceptEdits` | adds `Edit`, `Write`, and `Bash` only for explicit `Bash(<command> *)` rules | writes limited to the working directory and `fsRoots`; the CLI's own settings and MCP files are denied |
| `bypass` | `bypassPermissions` | default tools | without `--restricted`; only inside a verified sandbox |

Below `bypass`, `permissions.disableBypassPermissionsMode` is set so a worker cannot switch
itself up, and the adapter passes `--permission-prompts none`, so a refused action is denied
rather than asked. `start()` rejects settings that ask for bypass when `scope.tier` is not
`bypass`. A whole shell (`Bash`, `Bash(*)`) is never accepted, and a tool the tier cannot have
makes `permissions()` throw.

**Settings travel on the command line.** `--settings <json>` carries the allow and deny rules
(and the attribution switches), `--restricted` makes the CLI ignore settings files in the
repository and home, and `--strict-mcp-config` ignores MCP files found there. The node's
stdio bridge is passed with `--mcp-config`: as a `0600` file in `spec.privateDir` when there is
one, so it is not in any argument list.

**Environment.** `env()` starts from `spec.env`, adds `CLAUDE_CONFIG_DIR` (the profile),
disables auto-update, and maps `spec.credential` to `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY` according to its `kind`. The node refuses scopes that set `CLAUDE_*` or
`ANTHROPIC_*` variables themselves.

**Parsing stream-json.** `send` reads stdout line by line, parses each line as JSON (skipping
lines that are not), and calls `interpret(message, state)`:

- `system`/`init` with an MCP server whose status is `failed` becomes an `error` (`mcp_failed`);
- `assistant` messages become `text` and `tool_use` events from their content blocks, and an
  `error` field on the message maps to `limit_hit` (`rate_limit`), an `auth` error, or a generic
  provider error;
- `rate_limit_event` with status `rejected` becomes `limit_hit`, with `resetsAt` (seconds)
  converted to milliseconds;
- `result` ends the task: it records usage, reports each entry of `permission_denials` as a
  `permission_denied` error, detects a limit written in the result text, then emits `usage` and
  `done` with the session id;
- everything else is ignored. `StreamState` guarantees one `limit_hit` per task.

If the process exits without a `result`, `send` emits `error` (`crashed`) with the exit status
and the standard error tail, then a failed `done`. `finally` always calls `terminate()`.

**Login and health.** `loginCommand` runs `<command> auth login` with `CLAUDE_CONFIG_DIR` set;
`checkProfile` runs `<command> auth status --json` in a scrubbed environment and maps
`loggedIn` and `authMethod` to `ProfileHealth`.

## 11. Registering the adapter

There is no plugin loader yet; adapters are constructed in code.

- **Node**: `createNode` in `apps/node/src/node.ts` takes `NodeOptions.adapters` and defaults to
  `nodeAdapters(config)`, which returns `[new ClaudeCodeAdapter(...)]`. The `Supervisor` (`apps/node/src/workers.ts`) keeps them in a map
  by `id`. A spawn instruction naming an adapter that is not in the map is refused with
  `adapter_unavailable`. The command-line entry (`apps/node/src/cli.ts`) calls
  `createNode({ dir })`, so to ship an adapter, add it to the list in `nodeAdapters`.
- **Conductor**: `Conductor` in `apps/conductor/src/conductor.ts` takes `options.adapters`, with
  the same default, and uses them for `permissions()`, `capabilities()` (account validation) and
  the master session. Add the new adapter to this list too.
- **Policy**: a node only runs adapters its signed policy allows (`checkSpawn`), so an operator
  must also list the adapter id in the node policy.

## 12. Checklist for an adapter pull request

- [ ] New package `packages/adapter-<name>` with the same `package.json` shape as
      `packages/adapter-claude-code`, depending on `@fleetmind/adapter-sdk` and
      `@fleetmind/protocol`.
- [ ] Implements every `ProviderAdapter` member; `id` is lowercase with hyphens.
- [ ] `capabilities()` is truthful; `usageReport`, `resume` and `midTaskInput` match behavior.
- [ ] `permissions(scope)` is pure, deterministic, and throws for tools the tier cannot have;
      `strict` is read-only, `bypass` is never the result of a lower tier.
- [ ] The child gets only `spec.env` plus provider variables; no `process.env` spread.
- [ ] No credential or prompt in argv; no writes outside `workdir`, `profileDir`, `privateDir`;
      credentials never written to disk.
- [ ] `spec.wrap` applied to every process launched.
- [ ] One `done` per task, last; crash, limit and stop paths covered; the process is always
      terminated in `finally`.
- [ ] `attributionControls` listed and switched off with `omitAttribution`; instructions injected.
- [ ] A stub CLI or scripted agent in test fixtures, and a test file calling `adapterContract`.
      No real subscription, API key or network in the tests.
- [ ] Unit tests for the output parser with recorded fixtures, including the limit and error cases.
- [ ] Registered in `nodeAdapters` and in the conductor's default adapter list.
- [ ] Terms of service for scripted use of the provider read, and the result noted in the PR
      (PLAN 5.11: the Codex and Gemini adapters ship only after this), and the check date
      added to the provider terms list in `docs/SECURITY-MODEL.md` 7.8.
- [ ] Any difference from PLAN 5.8 recorded in `docs/DECISIONS.md`.
- [ ] No personal data, hostnames, or secrets in code, fixtures or commits; gitleaks passes.
