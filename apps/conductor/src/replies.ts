/**
 * The message catalogue of the conductor's chat replies (PLAN 5.18): every sentence the conductor
 * sends to the operator, keyed by id. English is the only language that ships; a translation is
 * another object with the same keys. `{name}` in a string is filled from the values passed to `r`.
 */
export const REPLIES = {
  // commands.ts
  'command.help': `Commands (in chat with a leading slash, on the host as: fleetmind <command>)

nodes                                   the fleet: state, memory, load, workers
node add <label>                        one-time enrolment code and install command
node remove <label> | node rotate <label> | node prefer <label> <0..1>
node full-control <label> off           back to a normal policy; the node drops its elevation
node ready <label> [fix]                starts at boot, never sleeps, browser; fix what needs no one
node pause <label> [now | move [<target>]] | node resume <label>
                                        no new work; now stops its workers, move hands them on
transfer <node> --url <new-url> [--listen h:p] | transfer status | transfer cancel   (host only)
backup status | backup now | backup init (host) | backup test --key-file f (host)   encrypted backups
accounts
account add <id> [--provider p] [--mode node-login|vault-token|apiKey] [--pinned]
            [--nodes a,b] [--max n] [--class label] [--home node] [--stay]
account token <id> <token>              store or rotate the token of a vault-token account
account revoke <id>
account usage [id]                      how full each usage window of an account is
account login <id> --node n | account code <id> --node n <code>   sign an account in on a node, from anywhere
account nodes <id> <a,b> [--pin|--unpin]
policy <node>                           show the node policy
policy <node> template <deny-all|personal|single-account|full-control> [accounts...]
policy <node> allow <account> | disallow <account>
policy <node> set <path> <json>         for example: policy home set master.maxWorkers 3
proposals | requests | grants           what waits for you, and what is granted
approve <id> | deny <id>                a proposal or an access request
revoke <grant>
threads | workers
tasks [<task>]                          scheduled tasks; with one, its attempts and how it ended
task cancel <task>                      stop trying a scheduled task
logs <thread|worker> [lines]
stop <thread|worker|loop> [now]
loops | loops report [loop]             the loops, and what they did since their last report
loop start <name> --project p --queue list|checklist:<path>|issues:<owner/repo>
           [--node n] [--account a] [--tier t] [--fs a,b] [--secrets A,B] [--network a,b]
           [--tools rules] [--label a,b] [--priority a,b] [--per-day n]
           [--hours HH:MM-HH:MM] [--report HH:MM]
loop add <loop> <task>                  append a task to the list of a loop
pause <loop> | resume <loop>
run [--node n] [--account a] [--tier t] [--profile p] <task>
profile add <name> --account a [--tier t] [--nodes a,b] [--fs paths] [--network hosts]
            [--secrets names] [--tools rules] | profile list | profile rm <name>
secret set <NAME> <value> | secret list | secret rm <NAME>
connections | connection show <id> | connection rm <id>
connection add <id> --kind mcp-stdio|mcp-http|api|cli --service s [--class label]
           [--accounts a,b] [--nodes a,b] [--brands no|yes|unknown] [--write-route id]
           mcp-stdio: --command "program args" [--env K=V,..] [--secret-env VAR=SECRET,..]
           mcp-http, api: --url u [--secret SECRET] [--header h] [--scheme s]
           mcp-http: [--headers Name=SECRET,..] [--oauth]
           mcp-stdio, mcp-http: [--tools name=read|write|blocked,..]   others are blocked
           cli: --binary b --get "secret get {name}" --secret-env VAR=SECRET
           [--projects a,b]                only for these projects (default: every project)
connection set <id> [--brands ..] [--write-route id|none] [--accounts a,b] [--nodes a,b]
           [--projects a,b] [--tools name=read,..|all]
connection test <id> [--node n]         list the server's tools (a local server runs on node n)
connection sign-in <id>                 the OAuth link for a remote server
settings [--node n | --project p]       every setting in effect, and where its value comes from
set <key> [<value>] [--node n | --project p] | unset <key> [--node n | --project p]
                                        set <key> alone in a chat: its choices as buttons
model [<model>|default [<effort>|default]]   the master's model; with --account a, --node n or
                                        --project p: that default for new tasks
audit [action] [lines] | audit verify
artifacts [--thread t] [--worker w] [--node n]   what workers produced, and where it is
artifact show|release|delete <id> | artifact home <id> <node|stay>
artifact move|copy <id> <node>
context [prefix]                        shared context notes, for example: context inbox/
context show <path> | context conflicts
context promote <inbox path> <path>     make an inbox entry a canonical note
projects                                the projects and what each one is pinned to
project new <name> [--repo url] [--class label]
project pin|unpin <name> --node n | --account a     narrow where a project's work runs
project archive|restore <name>          an archived project takes no new work
web | web logout                        a sign-in link for the web page; end its sessions
status | pair | help`,
  'command.unknown': 'Unknown command "{head}". Send help for the list.',
  'command.error': 'Error: {message}',
  'command.noSuchNode': 'there is no node named {label}',
  'command.connectionNeedsService':
    'name the service it reaches with --service, for example --service notes (the same service on every connection to it)',
  'command.policyUpdated': 'Policy of {label} updated. {allows}',
  'command.policyAllows': 'This allows:\n{list}',
  'command.nameProject': 'name the project',
  'command.usagePin': 'usage: project {verb} <name> --node n | --account a',
  'command.proposalCreatedChat':
    'Proposal {id} created. Read what it allows and approve it with the buttons.',
  'command.proposalCreatedHost':
    'Proposal {id} created. Approve it on the conductor host: fleetmind approve {id}',
  'command.nameThreadOrWorker': 'name a thread (t7) or a worker',
  'command.noThreadOrWorker': 'there is no thread or worker {ref}',
  'command.statusMaster': 'master: {state} (account {account}, restarts {restarts})',
  'command.statusMasterUnusable':
    'master: cannot answer, {reason} (requests go straight to a thread)',
  'command.notConfigured': 'not configured',
  'command.statusNodes': 'nodes online: {online} of {total}',
  'command.statusWorkers': 'workers running: {n}',
  'command.statusThreads': 'open threads: {n}',
  'command.statusLoops': 'loops at work: {n}',
  'command.statusApprovals': 'approvals: {mode}',
  'command.pairHostOnly': 'pairing codes are created on the conductor host',
  'command.pairCode': 'Send this to the bot within 5 minutes: /pair {code}',
  'command.backupHostOnly':
    'Only on the conductor host: the recovery key must not pass through a chat.',
  'command.backupKey':
    'Recovery key (shown once, never stored by Fleetmind; keep it in your password manager):\n{key}\nWithout it no backup can be restored. A new key applies to the next backups only.',
  'command.backupDone': 'Backup {archive} written ({kb} KB).',
  'command.backupTested':
    'Test restore of {archive}: it opens, the store matches and the audit chain holds.',
  'command.backupTestUsage': 'Usage: backup test --key-file <file holding the recovery key>',
  'command.backupUsage':
    'Usage: backup status | backup now | backup init | backup test --key-file <file>',
  'command.backupStatus':
    'Backups: target {target}, recovery key {key}, daily at {schedule}. Last success: {last}. Last run: {state}.',
  'command.accountLoginUsage':
    'Usage: account login <id> --node <node>, then account code <id> --node <node> <code>',
  'command.accountLoginStarted':
    'Sign-in of {id} started on {node}. The link to open comes next; if the provider then shows a code, send: account code {id} --node {node} <code>',
  'signIn.link':
    'To sign {account} in on {node}, open this link and authorize: {link}{code}\nIf the provider then shows a code, send: account code {account} --node {node} <code>',
  'signIn.code': ' (device code {code})',
  'signIn.done': '{account} is signed in on {node}.',
  'signIn.failed': 'The sign-in of {account} on {node} did not finish: {reason}',
  'command.accountCodeSent': 'Code sent to {node}; it finishes the sign-in of {id}.',
  'command.usageWindow': '{window} {used} (resets {reset})',
  'command.usageUnknown': 'no usage reported yet',
  'command.fullControlUsage':
    'Usage: node full-control <node> off. Full control is turned on by the installer (--full-control) and your approval.',
  'command.webLink': 'Open this within {minutes} minutes; it signs one browser in, once:\n{link}',
  'command.pinsNodes': 'nodes {list}',
  'command.pinsAnyNode': 'any node',
  'command.pinsAccounts': 'accounts {list}',
  'command.pinsAnyAccount': 'any account',
  'command.archivedTag': ' (archived)',
  'command.repoSuffix': ', {url}',
  'command.noProjects': 'No projects. Create one with: project new <name>',
  'command.usageProjectNew': 'usage: project new <name> [--repo url] [--class label]',
  'command.projectCreated':
    'Project {name} created. Pin nodes or accounts with: project pin {name} --node n',
  'command.webLoggedOut': 'Ended {n} web session(s). Ask for a new link with: web',
  'command.nodePaused': '{state}, paused',
  'command.nodeReadyUsage': 'usage: node ready <label> [fix]',
  'command.nodePauseUsage': 'usage: node pause <label> [now | move [<target>]]',
  'command.transferHostOnly': 'the master is moved from the conductor host',
  'command.transferUsage': 'usage: transfer <node> --url <new-url> [--listen host:port]',

  // workers.ts: pausing a node
  'node.pausedStopped': '{node} is paused: it takes no new work and {n} worker(s) were stopped.',
  'node.pausedFinish':
    '{node} is paused: it takes no new work; {n} running worker(s) finish their job.',
  'node.pausedMoving':
    '{node} is paused: it takes no new work; {n} thread(s) save their work and move to {where}, {stopped} other worker(s) were stopped.',
  'node.anotherNode': 'another node',
  'node.badMoveTarget': 'cannot move work to {node}: name another enrolled node',
  'node.notPaused': '{node} is not paused.',
  'node.resumed': '{node} takes work again.',
  'node.isPaused': '{node} is paused',

  // moves.ts: moving the master (PLAN 5.19)
  'move.none': 'No move of the master is in progress.',
  'move.frozen':
    'The master is moving to another machine; only `transfer status` and `transfer cancel` work until it is done.',
  'move.status':
    'Moving the master to {node} ({url}): {state}, {moved} of {total} node(s) moved.{note}',
  'move.tooLate':
    'The nodes are already moving to the new conductor; it can no longer be cancelled.',
  'move.willCancel': 'The move will stop and roll back at its next step.',
  'move.stays': 'The master stays here: {reason}. Nothing changed for the nodes.',
  'move.moved': 'The master moved to {node} ({url}). {status}',
  'command.nodeOnline': 'online',
  'command.nodeOffline': 'offline since {since}',
  'command.noMetrics': 'no metrics',
  'command.memoryFree': '{mb} MB free',
  'command.noAccountsAllowed': 'none (deny-all)',
  'command.noNodes': 'No nodes yet. Add one with: node add <label>',
  'command.giveNodeLabel': 'give the node a label, for example: node add laptop',
  'command.nodeEnrol': 'Run this on {label} within 15 minutes:',
  'command.nodeStartsDenyAll':
    'The node starts with the deny-all policy. Pick one with: policy <node> template ...',
  'command.nodeRemoved':
    'Node {label} removed: its workers were stopped, its grants revoked, its key deleted.',
  'command.nodeRotated': 'Node {label} has a new key. Its workers were not touched.',
  'command.preferenceRange': 'preference is a number from 0 to 1',
  'command.nodePreference': 'Node {label} preference is {preference}.',
  'command.accountLogsInOnNode': 'logs in on its node',
  'command.accountTokenStored': 'token stored, expires {expires}',
  'command.accountNoToken': 'no token yet',
  'command.accountPinned': ', pinned',
  'command.noAccounts': 'No accounts yet. Add one with: account add <id>',
  'command.accountNextNodeLogin': 'Sign in on each node it runs on: fleetmind-node login {id}',
  'command.accountNextToken':
    'Create a token once (for Claude Code: claude setup-token) and send: account token {id} <token>',
  'command.accountAdded': 'Account {id} added. {next}\nA node must also list it in its policy.',
  'command.usageAccountToken': 'usage: account token <id> <token>',
  'command.tokenStored': 'Token of {id} stored encrypted. It is not shown again.',
  'command.usageAccountRotate': 'usage: account rotate <id> <token>',
  'command.tokenRotated': 'Token of {id} rotated. Running workers use it from their next task.',
  'command.credentialRevoked':
    'Credential of {id} deleted here and wiped on its nodes; its workers were stopped. Revoke the token at the provider as well.',
  'command.noAccountNamed': 'there is no account named {id}',
  'command.accountNodesSet': 'Account {id} may now run on: {nodes}.',
  'command.policyShow': 'Policy of {node}, version {version}:\n{policy}',
  'command.templates': 'templates: deny-all, personal, single-account <account>, full-control',
  'command.usagePolicySet': 'usage: policy <node> set <path> <json>',
  'command.noSuchSetting': 'no such setting: {path}',
  'command.usagePolicy': 'usage: policy <node> [template|allow|disallow|set] ...',
  'command.proposalRow': '{id}: {kind} {target}, by {by}, {at}\n  reason: {reason}\n{risks}',
  'command.noProposals': 'No proposal is waiting.',
  'command.requestRow': '{id}: {kind} {name} for {worker}, by {by}: {reason}',
  'command.noRequests': 'No access request is waiting.',
  'command.grantRow': '{id}: {kind} {name} for {worker} until {until}',
  'command.noGrants': 'No grant is active.',
  'command.grantRevoked': 'Grant {id} revoked.',
  'command.noActiveGrant': 'There is no active grant {id}.',
  'command.threadRow': '{tag} {state}: {title}{detail}',
  'command.noThreads': 'No threads yet.',
  'scheduled.noCapable': 'no node can do this, even once online: {reason}',
  'scheduled.none': 'There is no scheduled task {ref}.',
  'scheduled.alreadyEnded': '{tag} has already ended: {state}.',
  'scheduled.cancelled': 'cancelled',
  'scheduled.cancelledTag': '{tag} is cancelled.',
  'scheduled.threadStopped': 'its thread {thread} was stopped',
  'scheduled.restarted': 'run again as {thread}',
  'scheduled.noReason': 'the thread failed without saying why',
  'scheduled.gaveUp':
    'Scheduled task {tag} ({title}) gave up after {attempts} attempt(s). Last reason: {reason}',
  'scheduled.row': '{tag} {state}: {title} ({detail})',
  'scheduled.rowDetail': '{attempts} attempt(s), node {node}{note}',
  'scheduled.next': 'next attempt {at}',
  'scheduled.noTasks': 'No scheduled tasks.',
  'scheduled.attemptRow': '#{n} {at} {node}: {outcome}{reason}',
  'scheduled.solution': 'How it was solved: {solution}',
  'scheduled.usage': 'usage: task cancel <task>',
  'command.workerRow': '{id}: {tag}{node}, {account}, {state}, since {since}: {purpose}',
  'command.noWorkers': 'No worker is running.',
  'command.logLine': '{at} {type}: {body}',
  'command.nothingLogged': 'Nothing logged yet.',
  'command.threadStopped': 'Stopped {tag}.',
  'command.threadAlready': '{tag} is already {state}.',
  'command.workerStopped': 'Worker stopped.',
  'command.workerNotRunning': 'That worker is not running.',
  'command.loopWorkingOn': ', working on: {task}',
  'command.loopWaiting': ', {n} waiting',
  'command.noLoops': 'No loops. Start one with: loop start <name> --project p --queue list',
  'command.noLoopNamed': 'there is no loop named {ref}',
  'command.noLoopsShort': 'No loops.',
  'command.loopGiveWork': ' Give it work with: loop add {name} <task>',
  'command.loopStarted': 'Loop {name} started on its {queue}.{next}',
  'command.usageLoopAdd': 'usage: loop add <loop> <task>',
  'command.usagePause': 'usage: pause <loop>',
  'command.usageResume': 'usage: resume <loop>',
  'command.connectionRoute': ', writes go through {route}',
  'command.connectionRow':
    '{id}: {kind}, reaches {service}{label}, brands what it writes: {brands}{route}, accounts: {accounts}, nodes: {nodes}',
  'command.noConnections':
    'No connections yet. Add one with: connection add <id> --kind ... --service ...',
  'command.connectionBrandUnknown':
    ' Whether it labels what it writes is not declared, so workers may only read through it while attribution is omitted (--brands no once you know it does not).',
  'command.connectionBrandYes':
    ' It labels what it writes, so workers may only read through it while attribution is omitted.',
  'command.connectionBrandRoute':
    ' It labels what it writes, so while attribution is omitted workers write through {route} instead.',
  'command.connectionAdded':
    'Connection {id} added. A node must also list it in its policy (master.connections) before a worker there gets it.{reach}{brand}',
  'connection.reachesNoWorker':
    ' It names no {missing} yet, so no worker gets it: connection set {id} --accounts a,b --nodes n.',
  'command.noConnectionNamed': 'there is no connection named {id}',
  'command.connectionUpdated': 'Connection {id} updated.',
  'command.connectionRemoved':
    'Connection {id} removed. Workers started before keep it until they end.',
  'command.noConnectionNamedShort': 'There is no connection named {id}.',
  'command.settingCapped': '; the setting says {wanted}, {by} allows {allows}',
  'command.settingRow': '{key} = {value} ({source}{cap})',
  'command.usageSet': 'usage: set <key> [<value>] [--node n | --project p]',
  'command.settingPick': 'Pick the new value of {key} on the card.',
  'command.usageModel':
    'usage: model [<model>|default [<effort>|default]] [--account a | --node n | --project p]',
  'command.modelMaster': 'The master runs with {model}, effort {effort}.',
  'command.modelAccount': 'Account {id}: default model {model}, effort {effort}.',
  'command.modelProvider': "the provider's default",
  'command.modelAccountDefault': "its account's default",
  'command.usageUnset': 'usage: unset <key> [--node n | --project p]',
  'command.usageRun': 'usage: run [--node n] [--account a] [--tier t] <task>',
  'command.usageProfileAdd':
    'usage: profile add <name> --account a [--tier t] [--nodes a,b] [--fs p,q] [--network h] [--secrets s] [--tools t]',
  'command.profileSaved': 'Profile {name} saved. Use it with: run --profile {name} <task>',
  'command.profileRow': '{name}: account {account}, tier {tier}, nodes {nodes}',
  'command.noProfiles': 'No profiles.',
  'command.profileDeleted': 'Profile {name} deleted.',
  'command.noProfile': 'There is no profile {name}.',
  'command.secretsElsewhereSet': 'secrets come from another provider here; set them there',
  'command.usageSecretSet': 'usage: secret set <NAME> <value>',
  'command.secretStored':
    'Secret {name} stored encrypted. A node policy must list it before any worker can get it.',
  'command.noSecrets': 'No secrets.',
  'command.secretsElsewhere': 'secrets come from another provider here',
  'command.noSecret': 'There is no secret {name}.',
  'command.secretDeleted': 'Secret {name} deleted.',
  'command.auditIntact': 'The audit log is intact: {rows} entries.',
  'command.auditAltered': 'The audit log was altered at entry {entry}.',
  'command.auditEmpty': 'Nothing in the audit log.',
  'command.noProfileNamed': 'there is no profile named {name}',
  'command.nodeOrProject': 'name a node or a project, not both',
  'command.usageDecide': 'usage: {verb} <id>',
  'command.settingConfirmInChat':
    'A setting change is confirmed in the paired chat service, or in the web chat when none is paired; not here.',
  'command.approvalsOff':
    'Approvals in chat are off on this install. Decide on the conductor host.',
  'command.noDecidable': 'there is no proposal, access request or loop {id}',
  'command.nodeRow':
    '{label}: {state}, {memory}, load {load}, workers {workers}/{max}, sandbox {sandbox}, accounts: {accounts}',
  'command.nodeInstall': 'curl -fsSL {url}/install.sh | sh -s -- --code {code}',
  'command.accountRow': '{id}: {provider}, {mode}{pinned}, {health}, nodes: {nodes}, {credential}',
  'command.threadWorkerTag': '{tag}, ',
  'command.loopNote': ' ({note})',
  'command.loopRow':
    '{loop}: {state}{note}, project {project}, {queue}, node {node}, account {account}, {done} done, {failed} failed{waiting}{working}',
  'command.connectionClass': ', {classification}',
  'command.runNote': ': {note}',
  'command.runReceipt': '{tag} {state}{note}',
  'command.auditRow': '{at} {actor} {action} {target} {detail}',
  'command.projectRow': '{project}{archived}: {pins}{repo}',
  'command.anyAllowed': 'any allowed',
  'command.askedByOperator': 'asked by the operator',

  // chat.ts
  'chat.approve': 'Approve',
  'chat.deny': 'Deny',
  'chat.receipt': 'Received. Working on it.',
  'chat.paired': 'Paired. This chat now controls this Fleetmind install.',

  // approvals.ts
  'approval.chatOff': 'approvals in chat are off on this install',
  'approval.unknown': 'that request is not known',
  'approval.used': 'that request was already answered or has expired',
  'approval.noHandler': 'nothing handles {kind} approvals',

  // threads.ts
  'thread.where': 'on {node} under {account}',
  'thread.started': 'started {where}: {title}',
  'thread.waitingToStart': 'waiting to start: {message}',
  'thread.moving': '{node} is being paused: saving the work there to move it to {where}.',
  'thread.moved': 'moved from {from} to {to}: {title}',
  'thread.moveWaiting': 'saved on {from}, waiting for a node to continue on: {message}',
  'thread.moveHandoff':
    'This task was moved from {from}, where another worker started it. Its handoff:\n{handoff}',
  'thread.noHandoff': '(the worker there wrote no handoff in time; check the working copy)',
  'thread.notStarted': 'has not started yet',
  'thread.isState': 'is {state}',
  'thread.stateLine': '{tag} {reason}',
  'thread.sentTo': 'sent to {tag}',
  'thread.stopped': 'stopped',
  'thread.usingTool': 'using {name}',
  'thread.taskFailed': 'the task failed',
  'thread.held': 'done so far: {summary}\nStill open: {note}.',
  'thread.waitsAccess': 'it waits for your answer to its access request ({wants})',
  'thread.nodeOffline': 'its node went offline; waiting for it to return',
  'thread.done': 'done: {summary}',
  'thread.failed': 'failed: {summary}',
  'thread.tagged': '[{tag}] {text}',
  'thread.topicTitle': '{tag} {title}',

  // loops.ts
  'loop.minutes': '{minutes} min',
  'loop.hours': '{hours} h {minutes} min',
  'loop.clock': '{time} UTC',
  'loop.queueLabelled': ' labelled {labels}',
  'loop.queueIssues': 'issues of {repo}{labels}',
  'loop.queueChecklist': 'checklist {path}',
  'loop.queueList': 'task list',
  'loop.invalid': 'invalid loop: {problem}',
  'loop.continuousOff': 'continuous mode is off (continuous.enabled)',
  'loop.nameIsTag': 'that name reads as a thread tag',
  'loop.duplicate': 'there is already a loop named {name}',
  'loop.invalidScope': 'invalid scope: {problem}',
  'loop.nodeRequired': 'a checklist is a file on one node: name the node',
  'loop.onlyListTasks': 'only a list queue takes tasks; this one reads them from its source',
  'loop.approvalsOff': 'this loop needs the approval of the operator, which is off',
  'loop.askStart': '{actor} wants to start the loop "{name}" on project {project}.',
  'loop.askDetails': 'Queue: {queue}. Node: {node}. Account: {account}. Tier: {tier}.',
  'loop.askBehaviour':
    'It starts one worker after another until its queue is empty or you stop it.',
  'loop.unknown': 'unknown loop',
  'loop.alreadyDecided': 'already decided',
  'loop.deniedNote': 'denied by the operator',
  'loop.denied': 'denied; the loop will not run',
  'loop.approved': 'approved; loop {name} is running',
  'loop.noLoopNamed': 'there is no loop named {ref}',
  'loop.alreadyEnded': 'Loop {name} is already {state}.',
  'loop.pausedBy': 'paused by {actor}',
  'loop.theOperator': 'the operator',
  'loop.pauseBusy': ' The task in progress will finish; no other starts.',
  'loop.paused': 'Loop {name} paused.{busy}',
  'loop.isDone': 'Loop {name} is done. Start a new one for more work.',
  'loop.awaitingApprovalError': 'loop {name} is waiting for the approval of the operator',
  'loop.resumed': 'Loop {name} resumed.',
  'loop.stoppedBy': 'stopped by {actor}',
  'loop.releasedByOperator': 'stopped by the operator before it finished',
  'loop.stopped': 'Loop {name} stopped.',
  'loop.readsFromSource': 'loop {name} reads its tasks from its {queue}',
  'loop.isState': 'loop {name} is {state}',
  'loop.taskLength': 'a task is 1 to 4000 characters of text',
  'loop.added': 'Added to {name}; {waiting} task(s) waiting.',
  'loop.softCap': 'account {account} passed its soft cap of {soft} tasks a day',
  'loop.done': 'Loop {name} is done: every item of {path} is checked.',
  'loop.queueUnreadable': 'its queue cannot be read: {message}',
  'loop.usageLimit': 'account {account} reached its usage limit',
  'loop.outsideHours': 'outside its hours ({from} to {to})',
  'loop.overBudget': 'reached its budget of {perDay} tasks a day',
  'loop.workerNeverStarted': 'its worker never started',
  'loop.workerLost': 'its worker was lost with its node',
  'loop.accountLimitReached': 'the account reached its usage limit',
  'loop.endedNoResult': 'the worker ended without a result',
  'loop.itemNotChecked': 'it ended without checking its item off. {summary}',
  'loop.itEndedNoResult': 'it ended without a result',
  'loop.strikes': '{strikes} iterations in a row failed or changed nothing. Last: {reason}',
  'loop.backingOff': 'Loop {name} is backing off until {until}: {note}. It resumes by itself.',
  'loop.haltedNotice': 'Loop {name} paused: {reason}\nContinue with: resume {name}',
  'loop.usageTasks': '{n} task(s)',
  'loop.usageTurns': '{n} turn(s)',
  'loop.usageTokens': '{input} input and {output} output tokens',
  'loop.usageCost': '{usd} USD',
  'loop.nothingWaiting': 'nothing is waiting',
  'loop.nextOpenItem': 'the next open item of its {queue}',
  'loop.itIsPaused': 'it is paused',
  'loop.waitingNote': '{note} (resume {name})',
  'loop.reportHead': 'Loop {name} ({project}), since {since}: {state}',
  'loop.reportDone': 'Done: {n}',
  'loop.reportFailed': 'Failed or skipped: {n}',
  'loop.reportBackoff': 'Time backing off: {time}',
  'loop.reportUsage': 'Usage: {usage}',
  'loop.reportWaiting': 'Waiting on you: {what}',
  'loop.reportNext': 'Next: {next}',
  'loop.awaitingApproval': 'waiting for the approval of the operator',
  'loop.anyAllowed': 'any allowed',

  // engine.ts
  'risk.mismatch': ' (the account is labelled {label}, this node {classification})',
  'risk.accountOnNode': 'workers under {id} will be able to run on {node}{mismatch}',
  'risk.denyRuleRemoved': 'removes the rule that denies accounts matching "{pattern}" on {node}',
  'risk.masterSpawns': 'lets the master start workers on {node}',
  'risk.maxWorkers': 'raises workers on {node} to {max}',
  'risk.tierBypass': ': workers may run with permission checks off, held only by the sandbox',
  'risk.tierEdit': ': workers may edit files and run allowlisted commands',
  'risk.tier': 'raises the permission tier on {node} to {tier}{bypass}',
  'risk.fsRoot': 'gives workers access to {path}',
  'risk.anyHost': 'lets workers reach any host',
  'risk.host': 'lets workers reach {host}',
  'risk.secret': 'lets the master hand the secret {name} to workers on {node}',
  'risk.adapter': 'allows the {id} adapter on {node}',
  'risk.allSkills': 'lets workers on {node} load every installed skill',
  'risk.skill': 'lets workers on {node} load the skill {name}',
  'risk.connection': 'makes the connection {id} usable on {node}',
  'risk.loopsStart': 'lets loops start workers on {node} without a message from you',
  'risk.loopWorkers': 'raises the workers loops may hold on {node} to {max}',
  'risk.noAsk': 'stops asking you before granting: {kind}',
  'risk.credentials': 'lets credentials kept in the conductor be delivered to {node}',
  'risk.anyNode': 'any node',
  'risk.artifactsOut': 'lets artifacts leave {node} for {peer}',
  'risk.artifactsIn': 'lets {node} receive artifacts from {peer}',
  'risk.classStored': 'lets {label} artifacts be stored on {node}',
  'risk.contextRead': 'lets workers on {node} read {label} notes',
  'risk.contextWrite': 'lets workers on {node} write {label} notes',
  'risk.anyModel': 'lets workers on {node} run any model their account offers',
  'risk.model': 'lets workers on {node} run the model {model}',
  'risk.classification':
    'labels {node} {to} instead of {from}, which decides the connections, notes and artifacts it may hold',
  'risk.unlabelled': 'no label',
  'risk.metadataShown': 'shows the names, sizes and hashes of restricted artifacts on {node}',
  'risk.artifactLimit': 'raises the {limit} on {node} to {value}',
  'risk.maxSize': 'largest artifact',
  'risk.maxDisk': 'artifact disk cap',
  'risk.noLimit': 'no limit',
  'engine.unknownNode': 'unknown node',
  'engine.policyFor': 'this policy is for {node}',
  'engine.pinnedElsewhere':
    "{id} is pinned to another node: change the account's node first, as a separate decision",
  'engine.noNode': 'there is no node named {name}',
  'proposal.policyHead': 'Policy change for node {nodeLabel}, proposed by {proposedBy}.',
  'proposal.whatItAllows': 'What it allows:',
  'proposal.allowsNothing': 'It allows nothing new.',
  'engine.noAccount': 'there is no account named {id}',
  'engine.pinnedOneNode': 'a pinned account is bound to exactly one node',
  'engine.pinNodeLogin': 'only a node-login account can be pinned',
  'risk.accountUsable': 'the account {accountId} will be usable on {name}',
  'risk.accountPinned':
    '{id} is pinned: its credential was created on {nodes} and stays there. To use it on another machine you log in again on that machine; nothing is copied',
  'risk.unpin': 'removes the pin: {id} may then be bound to several machines',
  'proposal.accountHead': 'Change to account {id}, proposed by {by}: nodes {nodes}.',
  'proposal.reason': 'Reason: {reason}',
  'engine.unknownProposal': 'unknown proposal',
  'engine.proposalDecided': 'that proposal was already decided',
  'engine.deniedNothing': 'denied; nothing changed',
  'engine.proposalStale': 'not applied: this changed since it was proposed; ask for it again',
  'engine.approvedPolicy': 'approved; the node has its new policy',
  'engine.approvedAccount': 'approved; the account was changed',
  'access.head': 'Access request from {by} for worker {worker} on {node}, account {account}.',
  'access.wants': 'Wants: {kind} {name}, for this worker only, for {hours} h.',
  'access.reason': 'Reason: {reason}',
  'engine.unknownRequest': 'unknown access request',
  'engine.alreadyDecided': 'already decided',
  'engine.workerGone': 'that worker is no longer running; nothing was granted',
  'engine.outsidePolicyNow': 'the node policy no longer allows this; nothing was granted',
  'engine.denied': 'denied',
  'engine.granted': 'granted to that worker until {until}',

  // settings.ts
  'setting.none': 'none',
  'setting.noSetting': 'there is no setting named {key}',
  'setting.invalidValue': 'invalid value',
  'setting.invalidValueFor': 'invalid value for {key}: {problem}',
  'setting.policyCap': 'the policy of {node}',
  'setting.noScope': '{key} cannot be set per {kind}',
  'setting.noSuchNode': 'there is no such node',
  'setting.wholeNumber': 'give a whole number',
  'setting.fillIn': 'fill in every part of this setting',
  'setting.projectName': 'a project name is 1 to 80 letters, digits, dots, dashes or underscores',
  'setting.everywhere': 'everywhere',
  'setting.forScope': 'for {kind} {name}',
  'setting.askYou': 'You asked',
  'setting.askOther': '{actor} proposes',
  'setting.askFrom': ' (from the {surface})',
  'setting.askLine': '{who} to change a setting {target}{from}.',
  'setting.change': '{key}: {before} -> {after}',
  'setting.sensitive': 'This key is sensitive: it only changes when you confirm here.',
  'setting.reason': 'setting change from the {surface}',
  'setting.noChatPaired':
    'this change needs your confirmation in the chat, and no chat is paired yet',
  'setting.pending': '{key} is not changed yet: confirm it in the chat ({id}).',
  'setting.forScopeSpaced': ' for {kind} {name}',
  'setting.backTo': '{key}{target} is back to {value} ({source}).',
  'setting.nowIs': '{key}{target} is now {value}.',
  'setting.capped': ' {first}{rest} allows {value}, so {value} applies.',
  'setting.unknownChange': 'unknown setting change',
  'setting.alreadyDecided': 'that change was already decided',
  'setting.cancelled': 'cancelled; nothing changed',
  'setting.stale':
    '{key} changed since this was asked, so nothing changed; ask again if you still want it',
  'setting.applied': 'applied. {result}',

  // accounts.ts
  'account.exists': 'account {id} already exists',
  'account.unknownProvider': 'unknown provider {provider}',
  'account.noKind': '{provider} does not support {kind} accounts',
  'account.apiKeyMode': 'an API key account uses credentialMode apiKey, and only it does',
  'account.pinnedNodeLogin':
    'a pinned account must use node-login: its credential never leaves its node',
  'account.pinnedOneNode': 'a pinned account is bound to exactly one node',
  'account.vaultOff': 'vault-token accounts are off; set accounts.allowVaultToken to use them',
  'account.unknownAccount': 'unknown account {id}',
  'account.unknownNode': 'unknown node {label}',
  'account.noModel': 'account {id} does not offer the model {model}',
  'account.noEffort': 'the provider of account {id} has no effort {effort}',
  'account.revoked': 'account {id} was revoked',
  'account.later': 'later',
  'account.limited': 'account {id} reached its usage limit; it resumes at {until}',

  // policies.ts
  'policy.singleAccount': 'single-account needs exactly one account',

  // connections.ts
  'connection.noNode': 'there is no node named {label}',
  'connection.noAccount': 'there is no account named {id}',
  'connection.noConnection': 'there is no connection named {id}',
  'connection.routeService': '{id} reaches {reaches}, not {service}',
  'connection.routeUnbranded': '{id} is not declared as writing without a label (--brands no)',
  'connection.exists': 'there is already a connection named {id}',
  'connection.needsName': 'the get command needs {name} where the name of the secret goes',
  'connection.notOnNode': '{id} is not allowed on {node}',
  'card.done': 'Done.',
  'card.go': 'Go',
  'card.openOnWeb': 'Fill it in here: {link}',
  'card.moreOnWeb': 'Any other value: {link}',
  'card.signInStarted':
    'Sign-in of {account} on {node} started: {state}. The link and code follow here.',
  'card.telegramConnected': 'Telegram bot @{bot} is connected. Pair your chat: {link}',
  'card.mcpAdded':
    'Added {id}. Test it and pick what its tools may do in Settings › Connections.{reach}',
  'card.restoreTested': 'The backup {archive} opens with this recovery key.',
  'card.unknownKind': 'there is no card of kind {kind}; the kinds are: {kinds}',
  'card.badParams': 'the {kind} card got bad parameters: {why}',
  'card.oneScope': 'a setting card names a node or a project, not both',
  'card.unknown': 'there is no such card',
  'card.notOperator': 'only the operator can use a card',
  'card.notYours': 'this card was made for another operator',
  'card.otherChat': 'this card belongs to another chat',
  'card.expired': 'this card has expired; ask again for a new one',
  'card.used': 'this card was used already',
  'card.missing': 'fill in every field of the card',
  'chat.voiceOff':
    'Voice messages are off on this install: set voice.stt (and its provider) to have them transcribed.',
  'chat.voiceFailed':
    'I could not understand that voice message ({reason}). Please send it again or type it.',
  'chat.heard': 'Heard: “{text}”',
  'chat.voiceConfirm':
    'I am not sure I heard {words} right. Reply yes to go ahead, or say it again.',
  'command.connectionNoTools': '{id} offers no tools',
  'command.connectionSignIn': 'Open this link to sign in (it works once, for 10 minutes): {url}',
  'connection.notForProject': '{id} is not allowed for project {project}',
  'connection.oauthAndToken': 'a connection signs in with OAuth or uses a static token, not both',
  'connection.notOAuth': '{id} is not a remote MCP server that signs in with OAuth',
  'connection.toolsOnlyMcp': '{id} is not an MCP server: it has no tool list',
  'connection.secretMissing': 'the secret {name} is not in the vault',
  'connection.testNeedsNode': 'name the node to test {id} from: its server runs on a node',
  'connection.notForAccount': '{id} is not allowed for {account}',
  'connection.classMismatch':
    '{id} is a {classification} connection and {account} is a {accountClass} account',

  // web-chat.ts
  'webchat.starting': 'the chat is starting; try again',
  'webchat.noNode': 'there is no node named {label}',
  'webchat.offline': '{label} is offline',
  'webchat.noAgents': 'the policy of {label} does not let agents run there',
  'webchat.noThread': 'there is no thread {ref}',
  'webchat.noProject': 'there is no project named {name}',
  'webchat.noChat': 'there is no such chat',
  'webchat.masterModel': 'the master has no account to run on; set master.account',
  'webchat.nothingRuns': 'nothing runs in this chat now',
  'webchat.notChanged': 'not changed: {reason}',
  'webchat.notOffered': 'not offered here',
  'webchat.notChangedItem': 'not changed: {name}: {reason}',
  'webchat.emptyOrLong': 'the message is empty or too long',
  'webchat.noNewMessages': 'that chat takes no new messages now',
  'webchat.empty': 'the message is empty',
  'webchat.notOperator':
    'this browser is not signed in as the operator; run `fleetmind web` on the conductor host for a new sign-in link',
  'webchat.tooLong': 'the message is too long',
  'webchat.threadNotAvailable': '{thread} is {state}',
  'webchat.nodeNotAvailable': '{node} is not available',
  'webchat.closed': '{why}; this chat takes no new messages',
  'webchat.stopped': 'Stopped {tag}.',
  'webchat.alreadyState': '{tag} is already {state}.',
  'webchat.sent': 'Sent to {tag}.',
  'webchat.continues': '{tag} continues with this.',
  'webchat.notSent': 'Not sent: {reason}.',
  'webchat.nodeRemoved': 'the node was removed',
  'webchat.notSentProblem': 'Not sent: {reason}.',
  'webchat.directTitle': 'direct: {text}',
  'webchat.sentOnNode': 'Sent to {tag} on {node}.',

  // projects.ts
  'project.invalidName': '"{name}" is not a valid project name',
  'project.exists': 'project {name} already exists',
  'project.badRepo': 'the repository must be an https:// or git@ address',
  'project.noProject': 'there is no project named {name}',
  'project.noNode': 'there is no node named {ref}',
  'project.noAccount': 'there is no account named {ref}',
  'project.pinnedTo': 'pinned to',
  'project.unpinnedFrom': 'unpinned from',
  'project.pinChanged': '{kind} {ref} {verb} project {name}.',
  'project.pinned': 'pinned',
  'project.notPinned': 'not pinned',
  'project.pinUnchanged': '{kind} {ref} was already {state}.',
  'project.archived': 'Project {name} archived: it takes no new work.',
  'project.restored': 'Project {name} takes work again.',

  // artifacts.ts
  'artifact.restricted':
    'Artifact {artifact} from worker {worker} contains a secret value. It stays on {node} until you decide: artifact release {artifact} or artifact delete {artifact}.',
  'artifact.hashMismatch':
    'The copy of artifact {artifact} on {node} did not match the registry hash and was discarded.',
  'artifact.noArtifact': 'there is no artifact {id}',
  'artifact.wasState': 'artifact {id} was {state}',
  'artifact.notFinal': 'the job that makes this artifact is still running',
  'artifact.noNode': 'there is no node {node}',
  'artifact.alreadyHolds': '{node} already holds it',
  'artifact.noCopy': 'no node holds a copy',
  'artifact.noNodeNamed': 'there is no node named {node}',
  'artifact.refusedByPolicy': 'refused by policy ({rule}): {message}',
  'artifact.keepsHome': 'the account rule keeps this artifact on its home node',
  'artifact.nowLives': 'Artifact {id} now lives on {node}; it is already there.',
  'artifact.homeLater': 'Home of {id} set to {node}; it moves there later ({reason}).',
  'artifact.homeMoving': 'Home of {id} set to {node}; moving it (transfer {transfer}).',
  'artifact.notRestricted': 'Artifact {id} is not restricted.',
  'artifact.released': 'Artifact {id} released.',
  'artifact.alreadyState': 'Artifact {id} is already {state}.',
  'artifact.deleted': 'Artifact {id} deleted on every node that holds it; its record stays.',
  'artifact.bytes': '{bytes} B',
  'artifact.kb': '{kb} KB',
  'artifact.mb': '{mb} MB',
  'artifact.usage': 'usage: {usage}',
  'artifact.refused': 'refused ({rule}): {reason}',
  'artifact.verbMoving': 'Moving',
  'artifact.verbCopying': 'Copying',
  'artifact.transferStarted': '{verb} {id} to {node} (transfer {transfer}).',
  'artifact.none': 'No artifacts.',
  'artifact.listOn': 'on {nodes}',
  'artifact.listHome': 'home {home}',
  'artifact.listRestricted': 'restricted',
  'artifact.transferRow': '  {id} {mode} {state}{reason}',
  'artifact.flagRestricted': ', restricted (holds a secret value)',
  'artifact.flagRunning': ', job still running',
  'artifact.deletedAt': ', deleted {when}',
  'artifact.showHead': '{id}: {name} ({kind}, {size})',
  'artifact.showHash': 'sha256 {hash}',
  'artifact.showState': 'state {state}{flags}',
  'artifact.showCopies': 'copies on: {nodes}',
  'artifact.showMayNotLeave': ' (may not leave)',
  'artifact.showHome': 'home {home}{leave}, origin {origin}',
  'artifact.showWorker': 'worker {worker}, task {task}, account {account}, class {class}',
  'artifact.showRetention': 'retention {retention}, created {created}, expires {expires}{deleted}',
  'artifact.showTransfers': 'transfers:',

  // context.ts
  'context.noInbox': 'there is no inbox entry {path}',
  'context.badTarget': 'the target must be a note path outside inbox/ and handoffs/',
  'context.noPromotion': 'this context store does not support promotion',
  'context.conflict':
    '{who} proposed a change to the note {note}. Nothing was overwritten; the new text is in {entry}. To apply it: context promote {entry} {note}',
  'context.unclassified': 'unclassified',
  'context.noNotes': 'No notes.',
  'context.usageShow': 'usage: context show <path>',
  'context.noNote': 'there is no note {path}',
  'context.conflictRow': '{note} <- {incoming}  by {author}',
  'context.noConflicts': 'No open conflicts.',
  'context.usagePromote': 'usage: context promote <inbox path> <target path>',
  'context.promoted': 'Promoted {from} to {path} (version {version}).',

  // scheduler.ts
  'placement.projectNode': 'project {project} does not use {node}',
  'placement.projectAccount': 'project {project} does not use account {account}',
  'placement.accountNotBound': 'account {account} is not allowed on {node}',
  'placement.noLoops': 'the policy of {node} does not allow loops',
  'placement.accountBusy': 'account {account} already runs {max} worker(s)',
  'placement.offline': '{node} is offline',
  'placement.nodeBusy': '{node} already runs {max} worker(s) (limits.maxWorkers)',
  'placement.continuousOff': 'continuous mode is off for {node} (continuous.enabled)',
  'placement.loopWorkers': '{node} already runs {cap} loop worker(s)',
  'placement.noMetrics': '{node} has not reported its memory yet',
  'placement.memory': '{node} has {free} MB free, the job needs {needed} MB',
  'placement.noNode': 'there is no node named {node}',
  'placement.profileNodes': 'the profile allows only the nodes {allowed}',
  'placement.noAccount': 'there is no account named {account}',
  'placement.archived': 'project {project} is archived',
  'placement.noNodes': 'no node is enrolled',
  'placement.noAccounts': 'no account is configured',
  'placement.none': 'no node can run this job. {reasons}',

  // workers.ts
  'setting.noModel': 'no provider offers the model {model}',
  'setting.noEffort': 'no provider has the effort {effort}',
  'setting.masterNoModel': "the master's account {account} does not offer {model}",
  'worker.noModel': 'the provider has no model {model}',
  'worker.modelNotAllowed': 'model {model}: {reason}',
  'worker.noEffort': 'the provider has no effort level {effort}',
  'worker.notRunning': 'that worker is not running',
  'worker.busy': 'that worker is busy with another task',
  'worker.invalidScope': 'invalid scope: {problem}',
  'worker.taskEnded': 'the worker {state}: {reason}',
  'worker.taskLost': 'the worker was lost: {reason}',
  'worker.taskLostNode': 'the worker was lost with its node',

  // enrolment.ts
  'enrol.invalidLabel': 'invalid node label "{label}": {problem}',
  'enrol.exists': 'a node named {label} already exists',

  // secrets.ts
  'secrets.logsInOnNode': '{id} logs in on its node; the conductor never stores its credential',
  'secrets.notAToken': 'that does not look like a token',
  'secrets.noCredential': 'account {id} has no credential; add one first',
  'secrets.notToNode': 'the credential of {id} may not go to that node',

  // master.ts
  'master.none':
    'No master is configured on this install, so plain-language requests are not handled. Commands work: send /help.',
  'master.done': 'Done.',
  'master.couldNotHandle': 'The master could not handle this message',
  'master.tookTooLong': 'The master took too long',
  'master.cannotRun': 'but it cannot run: {note}',
  'master.openedThread': '{why}. I opened {tag} for it {detail}',
  'master.reachedThread': '{why}, but your message reached {tag}.',
  'master.limited':
    'The master is unavailable until {time} UTC (usage limit). Commands and running threads still work; your messages wait.',

  // conductor.ts
  'conductor.softCap':
    'Account {account} ran {used} tasks in the last 24 hours, past its soft cap.',
  'push.waiting': 'A request waits for your answer.',
  'push.taskIs': 'is done',
  'push.taskFailed': 'failed',
  'push.task': 'Task {tag} {outcome}.',
  'conductor.tokenExpires':
    'The token of account {account} expires in {days} day(s). Create a new one and rotate it.',
  'conductor.rotationFailed': 'key rotation failed: {reason}',
  'conductor.rotationNoProof': 'key rotation failed: the node did not prove it holds the new key',

  // attribution.ts
  'attribution.noRouteWait':
    'A write to {service} is waiting: no connection writes there without an app label, and attribution is omitted.',
  'attribution.noRouteHow':
    'Connect a route that writes as you (for example its API with your own token: connection add <id> --kind api --service {service} --brands no ...), or accept the label for this service: set attribution.allowBranded {service}.',
  'attribution.noRouteGoesOn':
    'The rest of the task goes on; the write is made when a route exists.',
  'attribution.keepsUsing': 'it keeps using {connection}, which labels what it writes',
  'attribution.creditsAi': 'the text credits an AI tool: {found}',
  'attribution.stopped':
    'The worker was stopped {times} times from publishing {item} to {service}: {what}. Reply here to tell it what to do, or stop the thread.',
  'attribution.undoneLine': '{item} to {service} ({rules})',
  'attribution.undone':
    'a write was not made because of the attribution rules: {lines}. What should be published instead?',
  'attribution.waitsForRoute': 'a write to {services} waits for a route that adds no label',

  // web.ts
  'web.testMessage': 'Test message from the Fleetmind web settings.',
  'web.usageLimit': 'the account reached its usage limit',
  'web.writeMade': 'made',
  'web.writeNotMade': 'not made ({outcome})',
  'web.write': 'a write to {service} was {result}',
  'web.workerEnded': 'the worker {state}: {reason}',

  // hub.ts
  'hub.offline': 'the node is offline',
  'hub.noAnswer': 'the node did not answer {op} in time',
  'hub.wentOffline': 'the node went offline',
} as const

export type ReplyId = keyof typeof REPLIES

/** The reply with its `{name}` placeholders filled; a placeholder without a value stays as written. */
export function r(id: ReplyId, values: Record<string, unknown> = {}): string {
  return REPLIES[id].replace(/\{(\w+)\}/g, (all, name: string) =>
    name in values ? String(values[name]) : all,
  )
}
