# End-to-end run on real machines

The automated suite covers every acceptance criterion of [PLAN.md](PLAN.md) section 10 with
in-process nodes, scripted agents and a mock Telegram API. This run checks the same flows once
with real parts before a release: a real Telegram bot, two real machines, and a real agent CLI
logged in to real subscriptions. Run it on a release candidate and record the result at the
end of this file.

## Setup

| Part | What to use |
| --- | --- |
| Conductor | One host with an HTTPS endpoint (Docker or Node 22), see [INSTALL.md](INSTALL.md). |
| Node `work-pc` | A Linux or macOS machine that stands for the restricted work machine. |
| Node `home-box` | A second machine, Linux or macOS (one of each is best). |
| Accounts | `work-account` (node-login, pinned to `work-pc`) and `personal-account` (node-login or vault-token, allowed on `home-box` only). |
| Chat | A new Telegram bot and the operator's own Telegram account, plus a second Telegram account that is not the operator. |
| Voice | A speech-to-text and a text-to-speech command on the conductor host, as in [INSTALL.md](INSTALL.md) "Voice messages". |
| MCP | A remote MCP server you own that takes a header secret, and one that signs in with OAuth (any personal knowledge-base or notes server will do). |
| Backups | A backup target off the conductor host: a mounted disk, an S3-compatible bucket or a git repository. |
| Spare machine | Optional, for step 26: a throwaway machine or VM that may get passwordless sudo. |

Use a test repository you own for the git and issue steps. Note the time of each step.

## Steps

Each step names the acceptance criteria it checks. Mark it pass or fail; on a failure, write
what happened and attach the conductor log lines (they hold no secret values).

1. **Conductor up and Telegram in one go (21, 26e).** Start it and run the first-run setup
   without a bot token. Sign in with `fleetmind web` and connect the bot as in
   [INSTALL.md](INSTALL.md) "Connect Telegram from the web": a made-up token is refused with a
   clear message; the real one sets the bot's command menu and description, and the returned
   pairing link pairs your chat with one tap on Start. `status` answers in the chat.
2. **Enrol (1, 3).** `/node_add work-pc`; run the printed command on the machine. Time from
   sending the command to `node online`: under 2 minutes. On the node, list listening
   sockets (`ss -ltnp` on Linux, `lsof -iTCP -sTCP:LISTEN` on macOS): the node agent has none.
   Run the same install command again with the used code: refused. `/policy work-pc` shows
   `deny-all`. Repeat for `home-box`.
3. **Policies and accounts (5).** `/account add work-account --mode node-login --pinned --nodes work-pc`,
   `/policy work-pc template single-account work-account`; `/account add personal-account ...
   --nodes home-box`, `/policy home-box template personal personal-account`. Log in on each
   node with `fleetmind-node login <account>`.
4. **A job in plain language (4, 12).** Ask the master: "count the lines of the README in the
   test repository on the work machine". Within 5 s the chat acknowledges; a thread starts on
   `work-pc` under `work-account`, reports and ends. No prompt appeared on either machine. On
   `work-pc`, the worker's directory under the node's state is gone afterwards.
5. **The work-machine rule (5).** Ask the master to run something on `work-pc` with
   `personal-account`: refused, with the rule named. `/policy work-pc allow personal-account`
   from the chat produces a proposal that names the risk; deny it. `/audit` shows the refusals.
   `work-account` has no credential row on the conductor (`/accounts` shows its mode only).
6. **A stranger (9).** From the second Telegram account, message the bot: no reply, nothing in
   `/threads`.
7. **Access requests (8).** Ask for a job that needs a secret the node policy does not list:
   the thread waits with an access request; approve it once; the grant expires as shown in
   `/grants`.
8. **Vault token (13).** If `personal-account` is a vault-token account: `/account token`,
   run a job on `home-box`, then `/account revoke personal-account`; the node no longer holds
   the token (check the node's state directory has no file for it).
9. **Never blocks (18).** Start three long jobs, then send a short question: acknowledged
   within 5 s and answered while the jobs run. Send a correction to one running thread by
   replying to its message: only that thread changes. `/stop <thread>` stops one.
10. **Kill and restart (10, 18e).** While a job runs, stop the conductor process hard
    (`docker kill` or `kill -9`) and start it again: the thread continues and reports once.
    Then stop the node agent hard on `home-box` mid-job: its workers are marked `lost`;
    restart it and the state reconciles.
11. **Continuous mode (16).** `/loop start demo --project demo --queue list --node home-box`,
    add three small tasks with `/loop add`, and watch them run one after another; `/pause`,
    `/resume`, `/stop` behave as described.
12. **Artifacts (14).** Ask for a job that writes a file on `work-pc`: it is in `/artifacts`
    within 30 s. `/artifact copy <id> home-box` is refused for a `work-account` artifact.
13. **Context (15).** A job on `home-box` for project `demo` writes a handoff; the next job for
    `demo` on another node receives it (visible in `/context`).
14. **Connectors (17).** Connect one MCP server (`/connection add ... --accounts
    personal-account --nodes home-box`): a worker on `home-box` can use it; a worker on
    `work-pc` does not see it.
15. **Omit AI attribution (20).** On the test repository: ask for a commit and a push, and a
    comment on an issue through an `api` connection. The commit has no co-author trailer and
    is authored as `git.identity`; the comment is authored by the operator's account and
    carries no app label.
16. **Settings and web (19, 11).** `/settings` shows sources; `/set limits.maxWorkers 1 --node
    home-box` applies to the next job. `/web` returns a sign-in link that works once; the
    settings endpoint refuses a request without the anti-forgery token.

17. **Pausing a node (22).** Start a long job on `home-box`, then `/node_pause home-box`: the
    job finishes, and a new job asked for `home-box` waits and says why while `work-pc` still
    takes work. `/node_resume home-box`: the waiting job starts. Start another long job there
    and `/node_pause home-box now`: it stops. Resume, start a long job, and `/node_pause
    home-box move`: `personal-account` may not run on `work-pc`, so the thread saves its work,
    waits and says why; after `/node_resume home-box` it continues from its handoff. `/audit
    node` shows each step with who asked.
18. **Sign-in links and languages (24).** Send yourself a `/web` link in Telegram so the app
    fetches a preview, then open it: the Continue page still signs you in, and opening the
    same link again is refused. A link left unused for `web.linkTtlMinutes` (15) is refused.
    `/set chat.language es` (any language other than English): the master and the next
    worker reply in it, while a commit the worker makes is written in English. `/unset
    chat.language` afterwards. If the conductor sits behind Cloudflare Access, also check
    `web.trustedProxyAuth` as in INSTALL.md: your own login signs in, another e-mail is refused.
19. **Backups and recovery (25).** On the conductor host: `fleetmind backup init` (save the key
    to a file outside any repository), set `backup.target`, `fleetmind backup now`, `backup
    status`, `backup test --key-file <file>`. Search the archive for a phrase you sent in the
    chat: not found. Stop the conductor, move its data directory aside (keep it), and run
    `fleetmind restore` into a new directory as in INSTALL.md, then serve it at the same URL:
    `/threads`, `/accounts`, `/policy work-pc`, `/settings`, `/context` and `/audit verify`
    match, and both nodes come online without `node add`. A restore with a wrong key is
    refused and writes nothing. Point `backup.target` at a path that cannot be written and run
    `backup now` twice: the chat gets one notice. Put the target back.
20. **Custom MCP servers (26a to d).** Store the header value on the conductor host (not in the chat,
    which keeps it in its history) with `fleetmind secret set KB_TOKEN ...`, then `/connection add kb --kind mcp-http --service kb --url <server> --headers Authorization=KB_TOKEN
    --nodes home-box --tools <one tool>=read`; `/connection test kb` lists the server's tools.
    For the OAuth server: `/connection add notes --kind mcp-http --service notes --url <server> --oauth --nodes
    home-box`, then `/connection sign-in notes`, authorize on your phone, and `/connection test
    notes`. A worker on `home-box` uses only the allowed tools; a worker on `work-pc` sees
    neither server. Search the conductor log, its `config.yaml` and the node's state directory
    for the header value: not found.
21. **Voice (27).** Send the bot a voice note that asks a question: the chat shows the
    transcript and answers it like text. `/set surfaces.telegram.voiceReplies on-voice`: a
    voice note gets a voice reply, a typed message a typed one. No audio file is left in the
    conductor's data directory afterwards. (The web record button follows its mockup.)
22. **Remote account sign-in and usage (28).** `/account add spare-account --mode node-login
    --nodes home-box` (a second subscription, or the same one under a new id), then `/account
    login spare-account --node home-box`. The chat shows the provider's authorization link;
    authorize on your phone and send `/account code spare-account --node home-box <code>`: the
    node reports signed in, with nothing typed on `home-box`. Sending the same code again is refused. After a job,
    `/account usage personal-account` shows each window with its reset.
23. **Action cards (29).** Ask the master "give me a card to pause home-box": the chat shows a
    card with buttons. Press confirm: the node pauses, and a second press is refused. Resume
    it.
24. **Themes, languages and the clean web UI (31, 33).** In the web page: Settings › General ›
    Theme, try Light, Dark and System; reload, and open the page in a second browser: the
    choice is kept. `/set ui.language pt-BR`: the page is in Portuguese; then `es`; then back to
    `en`. The sidebar usage meter is one row until opened, stays open or closed after a reload,
    and opens the account page with the nodes signed in and what uses the account now.
    Control K (Command K on macOS) focuses the sidebar search, which finds a chat, a project
    and a node.
25. **Website (32).** After the site is first published: open the project site, check that the
    browser loads nothing from another origin and that every link on the home, docs and
    roadmap pages works.
26. **Full control (30).** On `home-box`, run the install command with `--full-control
    --dry-run`: it prints the service unit, the sudoers drop-in and the policy it would ask
    for; without `--full-control`, no drop-in and no policy. On the spare machine only, if
    you have one: install with `--full-control --yes`, approve the policy in the chat, run a
    job that needs the bypass tier, then `fleetmind node full-control <node> off`: the drop-in
    `/etc/sudoers.d/fleetmind-node` is gone and `/audit` shows both changes.
27. **Models and settings (34, 35).** With no model set anywhere, `/model` names the model the provider
    reported for the master. Pick another model in the master chat header;
    `/model` names it, and after a conductor restart it still does. `/model --node work-pc
    <a smaller model>` and start a job there: its chat header shows that model "(from node
    work-pc)"; `/model --node work-pc default` removes it. `/set notifications.level` with no
    value: a card with one button per level, in the web chat and as Telegram buttons; press one
    and `/settings` shows it. Open Settings > Models: "Which model would a task use?" with
    `work-pc` and a project names the level that wins; set a project default there, Save, and the
    answer changes to the project; "Use the default" removes it again.
28. **Machine readiness (36).** On `work-pc` (a laptop if you have one), run
    `fleetmind-node ready`: `boot`, `awake` and `browser` with one line each. Install the
    Playwright MCP Bridge extension in Chrome or Edge there and give its token with
    `fleetmind-node browser -`; run `fleetmind-node ready --fix`: all three `ok`. Close the lid
    for five minutes: the node stays online in `/nodes`. Reboot it without logging in (Linux) or
    with automatic login (macOS, Windows): it comes back online by itself. Give `work-pc` a policy
    listing `browser`, ask for a job that opens a site you are signed in to: it uses your session
    with no prompt on the machine. Remove the token (`fleetmind-node browser off`) and run
    `/node_ready work-pc`: one chat message and one phone notification say it needs you; running
    the check again sends nothing more.
29. **Moving the master (23).** Do this last. Install the conductor program on `home-box` and
    point a second URL at it (INSTALL.md section 4). Run `fleetmind transfer home-box --url
    <new url>` and then `fleetmind transfer cancel` before the nodes move: everything works on
    the old conductor as before. Then start a long job on `work-pc` and run the move again; send
    a chat message while it runs. The message is answered once, after the move; the job
    reports; both nodes show online on the new conductor; `/audit verify` passes there. When
    the old conductor retires, its data directory holds no store, vault or keys.
30. **Scheduled tasks (37).** Run it before step 29. Stop the agent on `home-box`, then ask the
    master for something only `personal-account` can do and to keep it until `home-box` is back:
    it answers with a task tag, and `/tasks <task>` shows attempt 1 on `home-box` with the reason
    (offline). Start the agent again: within a minute, not at the next hourly try, the task
    starts there, ends `done`, and `/tasks <task>` shows how it was solved; `/audit` lists
    `scheduled.created`, `scheduled.started` and `scheduled.done`.

## Results

| Date | Version | Machines (OS) | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-02 | `dev` at the merge of fix/e2e-run (#101) | Conductor and node `vps` on one Linux host; node `home-box` in a Linux container on the same host; Claude Code 2.1.334 with a real subscription | 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20, 23, 24, 26, 27, 29, 30 pass (7, 15, 20, 24, 26, 29 and 30 completed later the same day); 18, 22, 28 partly; see [the run notes](#run-2026-12-02) | Telegram steps 1 (pairing), 6, 21 and the Telegram parts of 18: blocked, no user session on the test bot yet (covered by the mock Bot API tests); 25 checked against the published site; 28 needs a laptop for the lid and a desktop browser for the extension. Six defects found and fixed in #101, more in later fixes (see the notes). |

### Run 2026-12-02

Machines: one Linux host ran the conductor and the node `vps` (`work-pc` in the steps, with the
account `claude` standing for `work-account`); a Linux container on the same host ran `home-box`
with `personal-account`. Both accounts were vault-token accounts of one real subscription, so
the node-login and pinned parts of steps 3 and 5 do not apply as written. Chat steps ran in the
web chat; `approvals.mode` was `off`.

- 1: the conductor connected the test bot from Settings › Connections: a made-up token was
  refused with a clear message; the real one set the bot's command menu (8 commands), its
  description and short description, and returned a pairing link. Pairing with Start, and every
  step after it that needs a Telegram user (6, 21, the preview part of 18), is blocked: no user
  session on the test bot yet.
- 2: `home-box` online 3 s after the install command (the container's packages were installed
  first); the agent holds no listening socket; the used code is refused; the policy is
  `deny-all`.
- 3: a pinned vault-token account cannot power the master, and the `single-account` template
  accepts only credentials made on the node; both refusals named their reason. `status` still
  said "ready": fixed (decision 331).
- 4: acknowledged, run on `vps` under its account, reported in 13 s; the worker's directory was
  gone afterwards.
- 5: `run --node vps --account personal-account` refused with `account_not_bound`, audited.
- 7: a secret the node policy does not list is refused and audited (`access.denied`
  `outside_node_policy`). Later the same day, with `approvals.mode=chat`: a worker that asked for
  a listed secret and then ended its turn was released and its thread reported done, so the
  Allow pressed afterwards was refused as `worker_gone`: fixed (decision 387). After the fix, on
  staging: the thread waited and said for what, the worker stayed, one Allow made a grant that
  `/grants` listed with its expiry an hour later, and the thread then finished.
- 8: no token file on `home-box` during or after a job, nor after `account revoke`.
- 9: a short question answered in about 7 s while two long jobs ran; the third waited and said
  why (one worker per account); `stop` stopped one.
- 10: `kill -9` of the conductor mid-job: the thread continued and reported once. `kill -9` of
  the `home-box` agent: the worker was marked `lost`; after restart the thread failed with the
  reason and the worker directory was gone.
- 11: three list tasks ran one after another; pause, resume and stop behaved as described.
- 12: before the fix the worker wrote its file outside `./out` and nothing was registered
  (decision 330); after it the report was registered within seconds and `artifact copy` to
  `home-box` produced a byte-identical copy (same SHA-256).
- 13: a `demo` job on `vps` received the handoffs written by the `demo` loop on `home-box`.
- 14: an stdio MCP server listed for `home-box` only: the worker there called its tool, the
  worker on `vps` did not see it.
- 15: a worker commit was authored as `git.identity` with no trailer. Later the same day, against
  a stand-in issue tracker on the conductor host: a comment asked for through an `api` connection
  arrived with the operator's token and no marker; one asked for with a "Generated with" line was
  blocked, audited as `attribution.blocked` (rule `made-with`) and its thread failed saying why;
  one asked for through a connection declared `--brands yes` with a write route went out through
  the route. Later still, a push to a local bare repository from a job on `vps` with the tool
  rule `Bash(git *)` and the repository's folder as an extra path: a plain commit was pushed,
  authored as `git.identity` with no trailer; a commit carrying a co-author trailer was refused
  at the push (audited as `attribution.blocked`, rule `trailer`), nothing reached the remote and
  the job failed saying why. A compound shell line (`cd work && git ...`) was refused by the
  tool rule, as the provider applies it.
- 16: settings show their sources; a node `limits.maxWorkers` applied to the next job; a sign-in
  link works once; a settings write without the anti-forgery token is refused (403).
- 17: pause, `pause now` and `pause move` behaved as described and each step is audited.
- 18: with `chat.language es` the master answered in Spanish. Later the same day: a link opened
  and continued once signs in and the same link opened again is refused; with
  `web.linkTtlMinutes 1`, a link opened 75 s after it was made is refused as expired. The
  Telegram link preview was not run.
- 19: backup, status and test restore passed; the archive holds no chat text in the clear; a
  wrong key is refused and writes nothing; a full restore into the data directory brought back
  the same threads, accounts, policies, settings and notes, `audit verify` held and both nodes
  came back on their own. A target under `/proc` froze the conductor: fixed (decision 334). One
  notice per failure streak, checked after the fix. Two more defects here: `backup init --help`
  made a new recovery key (decision 333), and a setting confirmed with `approve <id>` left its
  card on the Waiting page (decision 332).
- 20: an HTTP MCP server with a header secret: only the allowed tool reached the `home-box`
  worker, `vps` saw neither, and the header value was in no log, configuration or node state.
  Later the same day, the OAuth part against a stand-in server on the conductor host
  (protected-resource and authorization server metadata, dynamic registration, PKCE, an
  approval page): `/connection sign-in notes` gave a one-time link, approving it in the
  operator's browser returned to the connection's page, and `/connection test notes` listed
  `search` as read and the other tools as blocked. A job on `home-box` called only `search`
  with the token from the sign-in; a job on `vps` saw no `notes` tool. The access token was in
  no log, configuration, store file or node state directory. A missing `--service` gave a
  message that did not name the flag: fixed.
- 22: `account usage` shows the weekly window and its reset. The sign-in link reached only the
  web account page: fixed, it now goes to the chat (decision 335), checked on staging with the
  outcome of the previous sign-in after it. Authorizing it was not run.
- 23: the master put a pause card in the chat; one press with a choice paused the node; the
  card is spent.
- 24: covered by the earlier real-browser sweeps in docs/PROGRESS.md; a sweep of 80 pages on
  this run found no error status and no console error. Later the same day, run as written on
  staging in two signed-in browsers: Dark, Light and System each kept after a reload and shown
  the same in the second browser; `ui.language` `pt-BR`, `es` and `en` changed the page's
  language; the usage meter stayed open, then closed, after a reload and opened the account page
  with its nodes; Control K focused the sidebar search, which found a node, a project and the
  chats that name them. No console error.
- 25: the published site's home, docs and roadmap pages load nothing from another origin.
- 26: the dry run with `--full-control` prints the unit, the sudoers drop-in and the policy it
  asks for; without it, none. Later the same day, the real install on a spare machine (a Debian
  container booted with systemd, a normal user with a sudo password, the conductor reached as on
  a LAN): `--full-control --yes` asked for sudo once, installed the drop-in, the user unit and the
  readiness fixes, and the node came online; the proposal listed every widening and was
  approved; a bypass job ran `sudo -n id -u` and answered `0`; `node full-control spare-box off`
  removed the drop-in, a bypass job was then refused, and the audit holds the request, the
  approval and the downgrade. Two faults, fixed (decision 410): inside bubblewrap `sudo` never
  runs (no-new-privileges), so the bypass job failed; and from `sudo -u` (no user session) the
  installer ended on systemd's bus error without saying what to do.
- 27: a node default model applied to the next task with its source `node`.
- 28: `fleetmind-node ready` and `/node_ready` report each item; the container has no service
  manager, so `boot` and `awake` need a person there, as expected. On the systemd machine of
  step 26 all of `boot` and `awake` were fixed by the installer, and after a reboot with no one
  logged in the node agent started and came back online by itself. The lid needs a laptop.
- 29: run on a throwaway conductor (staging stays in service), with the master and the jobs on
  the stub provider CLI: conductor and node `alpha` on the Linux host, node `box` in a Linux
  container with the conductor program installed from source. A move whose target could not
  start the conductor (its web port taken, both sharing one network) rolled back with the nodes
  untouched; a cancel sent once the target had verified the copy was answered "too late", as
  designed. Moved to `box` and back to `alpha` with a 60-second job running on `box`: the job
  reported to the new conductor, both nodes online there, `audit verify` intact, the web session
  carried over, a chat message answered once after the move, one sent during it refused (503).
  The old conductors retired after the return window and kept no store, vault or keys. Found: a
  second `fleetmind-node run` on a node's state directory failed the running job (decision 404).
- 30: with `home-box` stopped, the master scheduled the request for `personal-account` as a
  task with `home-box` as its only capable node; attempt 1 recorded "home-box is offline".
  Started again, `home-box` took the task about a minute later, well before the next hourly
  try; it ended `done` with the worker's answer as how it was solved, and the audit holds
  `scheduled.created`, `scheduled.started` and `scheduled.done`.
