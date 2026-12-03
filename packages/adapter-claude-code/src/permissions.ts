import type { Scope } from '@fleetmind/protocol'
import { z } from 'zod'

/** Name of the node's MCP bridge as the CLI sees it. */
export const MCP_SERVER = 'fleetmind'

/** What `claudePermissions` produces and the adapter turns into flags and `--settings`. */
export const ClaudePermissions = z.strictObject({
  mode: z.enum(['dontAsk', 'acceptEdits', 'bypassPermissions']),
  /** `--restricted`: project and user settings are ignored and file tools stay in the workdir. */
  restricted: z.boolean(),
  /** `--tools`: the built-in tools that exist at all for this worker. */
  tools: z.array(z.string()),
  settings: z.strictObject({
    permissions: z.strictObject({
      allow: z.array(z.string()),
      deny: z.array(z.string()),
      defaultMode: z.string(),
      disableBypassPermissionsMode: z.literal('disable').optional(),
    }),
  }),
})
export type ClaudePermissions = z.infer<typeof ClaudePermissions>

const READ_TOOLS = ['Read', 'Glob', 'Grep']

/** Rule path syntax of the CLI: `//abs/**` for absolute paths, `~/x/**` under the home. */
const under = (root: string): string => {
  if (root === '/') return '//**'
  return root.startsWith('~') ? `${root}/**` : `/${root}/**`
}

function checkTool(tier: Scope['tier'], tool: string): void {
  if (tool.startsWith('mcp__') || tool === 'WebSearch') return
  const bash = /^Bash\((.+)\)$/.exec(tool)
  // A whole shell is never on an allowlist: `Bash`, `Bash(*)` and `Bash(:*)` are refused.
  if (bash && tier === 'edit' && !/^[\s:*]*$/.test(bash[1] ?? '')) return
  throw new Error(`tier ${tier} does not allow the tool ${tool}`)
}

/**
 * Permission settings for a scope (PLAN 5.10). In `strict` and `edit` nothing is ever asked:
 * what the rules do not allow is denied. `bypass` asks nothing either and relies on the
 * sandbox the node verifies. Throws when the scope names a tool its tier cannot have.
 */
export function claudePermissions(scope: Scope): ClaudePermissions {
  if (scope.tier === 'bypass') {
    return {
      mode: 'bypassPermissions',
      restricted: false,
      tools: ['default'],
      settings: { permissions: { allow: [], deny: [], defaultMode: 'bypassPermissions' } },
    }
  }
  for (const tool of scope.tools) checkTool(scope.tier, tool)
  const edit = scope.tier === 'edit'
  const fetch = scope.network.includes('*')
    ? ['WebFetch']
    : scope.network.map((host) => `WebFetch(domain:${host})`)
  const bash = scope.tools.filter((tool) => tool.startsWith('Bash('))
  const paths = ['./**', ...scope.fsRoots.map(under)]
  const mode = edit ? 'acceptEdits' : 'dontAsk'

  return {
    mode,
    restricted: true,
    tools: [
      ...READ_TOOLS,
      ...(edit ? ['Edit', 'Write'] : []),
      ...(bash.length > 0 ? ['Bash'] : []),
      ...(fetch.length > 0 ? ['WebFetch'] : []),
      ...(scope.tools.includes('WebSearch') ? ['WebSearch'] : []),
    ],
    settings: {
      permissions: {
        allow: [
          ...paths.map((path) => `Read(${path})`),
          ...(edit ? paths.flatMap((path) => [`Edit(${path})`, `Write(${path})`]) : []),
          ...scope.tools,
          ...fetch,
          `mcp__${MCP_SERVER}`,
        ],
        deny: edit
          ? [
              'Edit(./.claude/**)',
              'Write(./.claude/**)',
              'Edit(./.mcp.json)',
              'Write(./.mcp.json)',
              // Git runs hooks and config commands (core.fsmonitor, core.hooksPath) from .git:
              // a file written there would turn an allowlisted `git status` into any command.
              // A worktree's `.git` is a file naming its git directory, so the name itself too.
              ...paths.flatMap((path) =>
                ['**/.git', '**/.git/**'].flatMap((tail) => {
                  const git = path.replace(/\*\*$/, tail)
                  return [`Edit(${git})`, `Write(${git})`]
                }),
              ),
            ]
          : ['Bash', 'Edit', 'Write', 'NotebookEdit'],
        defaultMode: mode,
        // A worker below the bypass tier cannot switch itself up.
        disableBypassPermissionsMode: 'disable',
      },
    },
  }
}
