// Settings: a section menu on the left, one section on the right. Accounts has its own detail and sign-in screens.

import {
  NODES, PROJECTS, SETTINGS, av, banner, btn, empty, ibtn, ic, kv, page, pageTop, select, setRow, settingsMenu, shell, tag, toggle,
} from '../lib.mjs';

const G = 'Settings';
const card = (rows) => `<div class="card card--flush">${rows.join('')}</div>`;
const h = (t, aside = '') => `<div class="sec__head"><h2>${t}</h2>${aside ? `<span class="sec__aside">${aside}</span>` : ''}</div>`;
const scopeSeg = `<div class="seg" role="group" aria-label="Scope"><a href="settings-general.html" aria-current="page">Global</a><a href="settings-node.html">Per node</a><a href="settings-projects.html">Per project</a></div>`;

const view = (id, title, inner, { sub = '', right = '', q = '' } = {}) => ({ title, rail: 'settings', side: settingsMenu(id, q), main: `${pageTop({ icon: SETTINGS.find((s) => s[0] === id)[3], title, sub, back: 'settings.html', right })}\n${page(inner, { narrow: true })}` });

// ---------- General ----------
const general = (over = {}) => `${scopeSeg}
${h('Chat')}
${card([
  setRow({ label: 'Default chat target', key: 'chat.defaultTarget', desc: 'Who a new chat talks to. The selector at the top of every chat changes it for that chat only.', ctl: select('Default chat target', ['Master', 'home-server', 'work-pc', 'nas']), src: 'Global' }),
  setRow({ label: 'What tasks post to the main chat', key: 'notifications.level', desc: 'Questions for you and failures are always posted.', ctl: select('Level', ['Results', 'All', 'Progress', 'Blockers']), src: 'Default' }),
  setRow({ label: 'Acknowledge within', key: 'chat.ackSeconds', desc: 'The master answers within this time, even when busy.', ctl: '<input class="input input--sm" value="5 s" aria-label="Seconds">', src: 'Default' }),
])}
${h('Work')}
${card([
  setRow({ label: 'Workers per node', key: 'limits.maxWorkers', desc: 'A node policy can set a lower ceiling.', ctl: `<input class="input input--sm" value="${over.workers ?? '2'}" aria-label="Workers per node"${over.invalid ? ' aria-invalid="true" aria-describedby="err-w"' : ''}>`, src: 'Global · work-pc capped at 1 by policy', err: over.invalid ? '<span id="err-w">Enter a whole number from 1 to 16.</span>' : '' }),
  setRow({ label: 'Loops', key: 'continuous.enabled', desc: 'Let a worker keep taking the next item without waiting for you.', ctl: toggle('Loops', true), src: 'Global' }),
  setRow({ label: 'Default grant time', key: 'approvals.grantTtl', tags: tag('Sensitive', 'sens'), desc: 'Raising it needs your confirmation in the chat.', ctl: select('Grant time', ['1 hour', '4 hours', '1 day'], over.pending ? '4 hours' : '1 hour'), src: over.pending ? 'Waiting for your confirmation' : 'Default' }),
])}
${h('Appearance and language')}
${card([
  setRow({ label: 'Theme', desc: 'Follows the system for now. A theme picker comes later.', ctl: `<div class="seg" role="group" aria-label="Theme"><a href="#light">Light</a><a href="settings-general.html" aria-current="true">System</a><a href="#dark">Dark</a></div>` }),
  setRow({ label: 'Language', desc: 'English. Every string lives in one catalogue, ready for translations.', ctl: select('Language', ['English']) }),
])}
${over.bar ?? ''}`;

const savebar = `<div class="savebar" role="status"><span>2 unsaved changes</span><span class="acts">${btn('Discard', { kind: 'quiet' })}${btn('Save', { kind: 'primary' })}</span></div>`;

// ---------- Projects, Nodes ----------
const projects = `${h('Projects', '3')}
<ul class="list card card--flush">${PROJECTS.map((p) => `<li>${av('project', { size: 'sm' })}<span class="list__b"><span class="list__t">${p.id}</span><span class="list__s clip">${p.repo}</span><span class="list__s">Nodes: ${p.nodes.length ? p.nodes.join(', ') : 'any allowed'} · Accounts: ${p.accounts.length ? p.accounts.join(', ') : 'any allowed'}</span></span><span class="list__e">${tag(p.cls)}${ibtn('chev-right', `Edit ${p.id}`, { href: 'project.html', cls: 'ibtn--plain' })}</span></li>`).join('')}</ul>
${h('billing-api overrides')}
${card([
  setRow({ label: 'May run on', key: 'project.nodes', ctl: '<span class="chips"><span class="chip">home-server</span><span class="chip">nas</span></span>', src: 'Project' }),
  setRow({ label: 'Accounts', key: 'project.accounts', ctl: '<span class="chips"><span class="chip">personal-account</span></span>', src: 'Project' }),
  setRow({ label: 'Commit identity', key: 'git.identity', ctl: '<input class="input input--md" value="Dev Example &lt;dev@example.com&gt;" aria-label="Commit identity">', src: 'Project' }),
])}<div class="acts">${btn('New project', { icon: 'plus' })}</div>`;

const nodes = `${h('Nodes', '4')}
<ul class="list card card--flush">${NODES.map((n) => `<li>${av(n.id, { size: 'sm', dot: true })}<span class="list__b"><span class="list__t">${n.id}</span><span class="list__s">${n.os} · policy ${n.policy} · tier ${n.tier} · ${n.online ? 'online' : 'offline'}</span></span>${ibtn('chev-right', `Settings for ${n.id}`, { href: 'settings-node.html', cls: 'ibtn--plain' })}</li>`).join('')}</ul>
<p class="small muted">Policy is signed on the node and changed only through a proposal you approve. These are preferences inside it.</p>`;

const nodeOne = `<div class="seg" role="group" aria-label="Scope"><a href="settings-general.html">Global</a><a href="settings-node.html" aria-current="page">Per node</a><a href="settings-projects.html">Per project</a></div>
${h('work-pc')}
${card([
  setRow({ label: 'Workers per node', key: 'limits.maxWorkers', ctl: '<input class="input input--sm" value="1" aria-label="Workers per node" disabled>', src: 'Policy ceiling: 1. Global says 2; the stricter wins.' }),
  setRow({ label: 'Free memory before a spawn', key: 'limits.minFreeMemMB', ctl: '<input class="input input--sm" value="4096" aria-label="Megabytes">', src: 'Node' }),
  setRow({ label: 'Loops', key: 'continuous.enabled', ctl: toggle('Loops', false, 'disabled'), src: 'Off: the policy does not allow loops' }),
])}`;

// ---------- Accounts ----------
const ACC = [
  { id: 'personal-account', kind: 'Subscription', mode: 'Sign in on each node', st: { 'home-server': 'ok', nas: 'ok', laptop: 'exp', 'work-pc': 'no' } },
  { id: 'work-account', kind: 'Subscription · pinned', mode: 'Sign in on the node, never leaves it', st: { 'home-server': 'no', nas: 'no', laptop: 'no', 'work-pc': 'ok' } },
  { id: 'ci-api-key', kind: 'API key', mode: 'Vault, sealed to each worker', st: { 'home-server': 'ok', nas: 'allow', laptop: 'no', 'work-pc': 'no' } },
];
const ST = {
  ok: `<span class="badge badge--ok">${ic('check')}Signed in</span>`,
  exp: `<span class="badge badge--bad">${ic('clock')}Expired</span>`,
  allow: `<span class="badge badge--wait">${ic('bang')}Not signed in</span>`,
  no: '<span class="small muted">Not allowed</span>',
};
const matrix = `<div class="tablewrap"><table class="table"><caption class="sr">Which accounts are allowed and signed in on each node</caption><thead><tr><th scope="col">Node</th>${ACC.map((a) => `<th scope="col">${a.id}</th>`).join('')}</tr></thead><tbody>
${NODES.map((n) => `<tr><th scope="row"><span class="table__name">${av(n.id, { size: 'xs' })}${n.id}</span></th>${ACC.map((a) => `<td>${ST[a.st[n.id]]}${a.st[n.id] === 'exp' || a.st[n.id] === 'allow' ? ` <a class="link" href="settings-account-signin.html">Sign in</a>` : ''}</td>`).join('')}</tr>`).join('\n')}
</tbody></table></div>`;

const accounts = `${banner({ kind: 'warn', icon: 'clock', title: 'personal-account expired on laptop', body: 'Tasks there will not start until it is signed in again.', action: btn('Sign in', { href: 'settings-account-signin.html' }) })}
${h('Accounts', '3')}
<ul class="list card card--flush">${ACC.map((a) => `<li>${av('key', { size: 'sm' })}<a class="list__b" href="settings-account.html"><span class="list__t">${a.id}</span><span class="list__s">${a.kind} · ${a.mode}</span></a><span class="list__e">${((n) => `${n} ${n === 1 ? "node" : "nodes"}`)(Object.values(a.st).filter((s) => s === "ok").length)}${ic('chev-right', 'ic--sm')}</span></li>`).join('')}</ul>
<div class="acts">${btn('Add an account', { icon: 'plus' })}</div>
${h('Per node', 'Allowed means the node policy and the account both list it')}
${matrix}`;

const accOne = `${card([`<div class="set"><div class="set__l"><span class="set__label">personal-account</span><p class="set__desc">Subscription · each node signs in with the provider’s own flow, so the credential stays on that node and the conductor never sees it.</p></div><div class="set__ctl">${btn('Rename', { kind: 'quiet' })}</div></div>`,
  setRow({ label: 'Workers at once', key: 'maxConcurrent', ctl: '<input class="input input--sm" value="1" aria-label="Workers at once">', src: 'Account' }),
  setRow({ label: 'Usage caps', key: 'limits.usageSoftCap', desc: 'Pause and tell you when reached.', ctl: '<input class="input input--md" value="80% soft · 95% hard" aria-label="Usage caps">', src: 'Account' })])}
${h('Nodes')}
<ul class="list card card--flush">
<li>${av('home-server', { size: 'sm' })}<span class="list__b"><span class="list__t">home-server</span><span class="list__s">Signed in 12 days ago · 2 workers use it</span></span><span class="list__e">${ST.ok}${toggle('Allowed on home-server', true)}</span></li>
<li>${av('nas', { size: 'sm' })}<span class="list__b"><span class="list__t">nas</span><span class="list__s">Signed in today 09:58</span></span><span class="list__e">${ST.ok}${toggle('Allowed on nas', true)}</span></li>
<li>${av('laptop', { size: 'sm' })}<span class="list__b"><span class="list__t">laptop</span><span class="list__s">Expired yesterday · node offline</span></span><span class="list__e">${btn('Sign in', { href: 'settings-account-signin.html' })}${toggle('Allowed on laptop', true)}</span></li>
<li>${av('work-pc', { size: 'sm' })}<span class="list__b"><span class="list__t">work-pc</span><span class="list__s">The work-pc policy allows only work-account</span></span><span class="list__e">${ST.no}${toggle('Allowed on work-pc', false, 'disabled')}</span></li>
</ul>
<div class="acts">${btn('Sign out everywhere', { kind: 'danger' })}${btn('Remove account', { kind: 'quiet' })}</div>`;

const signin = `<div class="scrim"><section class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-t">
<div class="dialog__head">${av('laptop', { size: 'sm' })}<h2 class="dialog__title" id="dlg-t">Sign in personal-account on laptop</h2>${ibtn('x', 'Close', { href: 'settings-account.html' })}</div>
<ol class="stepper">
<li class="is-done"><div><b>Sign-in started on the node</b><p class="small muted">laptop runs the provider’s own login in an isolated profile for this account.</p></div></li>
<li><div><b>Open this link on any device and approve</b><pre class="codeblock">https://login.example.com/device
Code: QWRT-5821</pre><div class="acts">${btn('Open link', { icon: 'ext' })}${btn('Copy code', { icon: 'copy', kind: 'quiet' })}</div></div></li>
<li><div><b>Waiting for the node to confirm</b><p class="live" role="status">${ic('spin', 'spin')}<span>Checking every few seconds · code expires in 9:41</span></p></div></li>
</ol>
<p class="small muted">The credential is written only on laptop. Fleetmind sees whether the sign-in worked, never the credential.</p>
<div class="dialog__foot">${btn('Cancel', { href: 'settings-account.html', kind: 'quiet' })}</div>
</section></div>`;

// ---------- Connectors, Attribution, Notifications, Security ----------
const connectors = `${h('Connections', '4')}
<ul class="list card card--flush">
<li>${av('plug', { size: 'sm' })}<span class="list__b"><span class="list__t">Source hosting · API</span><span class="list__s">Your token · writes as you · brands output: no</span></span>${tag('Read and write')}</li>
<li>${av('plug', { size: 'sm' })}<span class="list__b"><span class="list__t">Issue tracker · app connector</span><span class="list__s">Labels comments “via app” · writes go through the API route</span></span>${tag('Read only')}</li>
<li>${av('term', { size: 'sm' })}<span class="list__b"><span class="list__t">git · CLI</span><span class="list__s">Through the node wrapper · checked by the write gate</span></span>${tag('Read and write')}</li>
<li>${av('globe', { size: 'sm' })}<span class="list__b"><span class="list__t">Team chat · app connector</span><span class="list__s">No non-branding write route yet</span></span>${tag('Read only')}</li>
</ul><div class="acts">${btn('Add a connection', { icon: 'plus' })}</div>`;

const attribution = `${card([
  setRow({ label: 'Omit AI attribution', key: 'attribution.omitAi', tags: tag('Sensitive', 'sens'), desc: 'Nothing published under your name says an AI tool made it: no trailers, “generated with” lines, “via app” labels or bot authorship.', ctl: toggle('Omit AI attribution', true), src: 'Global · on by default' }),
  setRow({ label: 'Allowed branded routes', key: 'attribution.allowBranded', tags: tag('Sensitive', 'sens'), desc: 'Services where a labelled route is acceptable. None means a write waits for a clean route.', ctl: '<span class="muted small">None</span>', src: 'Global' }),
  setRow({ label: 'Allowed terms', key: 'attribution.allowTerms', desc: 'Words a project may use although they match the check, for projects about AI.', ctl: '<input class="input input--md" placeholder="Add a word" aria-label="Allowed terms">', src: 'Per project' }),
])}
${h('This week')}
${card([`<div class="set">${kv([['Blocked and rewritten', '3'], ['Rerouted to a clean route', '5'], ['Waiting for a route', '1 · team chat']])}</div>`])}`;

const notifications = card([
  setRow({ label: 'What tasks post', key: 'notifications.level', ctl: select('Level', ['Results', 'All', 'Progress', 'Blockers']), src: 'Global · reporting: Blockers' }),
  setRow({ label: 'Quiet hours', key: 'notifications.quietHours', desc: 'Only blockers in this window; the rest arrives after.', ctl: '<input class="input input--md" value="22:00 – 07:00" aria-label="Quiet hours">', src: 'Global' }),
  setRow({ label: 'Daily loop report', key: 'continuous.reportAt', ctl: '<input class="input input--sm" value="21:00" aria-label="Report time">', src: 'Global' }),
  setRow({ label: 'Push to this device', desc: 'Approvals and finished tasks.', ctl: toggle('Push to this device', true) }),
]);

const security = `${card([
  setRow({ label: 'Approvals', key: 'approvals.mode', tags: tag('Sensitive', 'sens'), desc: 'Where secret and access requests are answered.', ctl: select('Approvals', ['In chat', 'CLI only', 'Off']), src: 'Set at install' }),
  setRow({ label: 'Two-step sign-in', desc: 'A passkey on this device.', ctl: `<span class="badge badge--ok">${ic('check')}On</span>` }),
])}
${h('Signed-in devices', '2')}
<ul class="list card card--flush"><li>${av('desktop', { size: 'sm' })}<span class="list__b"><span class="list__t">This browser</span><span class="list__s">Active now</span></span><span></span></li><li>${av('user', { size: 'sm' })}<span class="list__b"><span class="list__t">Phone, installed web app</span><span class="list__s">Last active 08:12</span></span>${btn('Sign out', { kind: 'quiet' })}</li></ul>
<div class="acts">${btn('Sign out', { href: 'signin.html', kind: 'quiet', icon: 'logout' })}</div>`;


// ---------- Chat surfaces ----------
const surfaces = `${banner({ kind: 'ok', icon: 'check', title: 'Test message delivered', body: 'Sent to Operator, direct chat, at 14:37.' })}
${h('Surfaces', '2')}
<ul class="list card card--flush">
<li>${av('plane', { size: 'sm' })}<span class="list__b"><span class="list__t">Telegram</span><span class="list__s">Bot @example_fleet_bot · 2 allowed chats · last update 14:36</span></span><span class="list__e"><span class="badge badge--ok">${ic('check')}Connected</span></span></li>
<li>${av('globe', { size: 'sm' })}<span class="list__b"><span class="list__t">Web</span><span class="list__s">This app · 2 signed-in devices</span></span><span class="list__e"><span class="badge badge--ok">${ic('check')}On</span></span></li>
</ul>
${h('Telegram bot')}
${card([
  setRow({ label: 'Bot', key: 'surfaces.telegram.bot', desc: 'The token is kept in the vault. It is never shown again, here or anywhere.', ctl: btn('Replace token', { icon: 'key', kind: 'quiet' }), src: '@example_fleet_bot · stored in the vault' }),
  setRow({ label: 'Status', desc: 'How the conductor receives messages.', ctl: `<span class="badge badge--ok">${ic('check')}Connected</span>`, src: 'Long polling · last update 14:36' }),
  setRow({ label: 'One topic per task', key: 'surfaces.telegram.topics', desc: 'In a group with topics, each task posts in its own topic. Elsewhere its messages carry a short task tag.', ctl: toggle('One topic per task', true), src: 'Global' }),
  setRow({ label: 'Test message', desc: 'Sends a short message to every allowed chat.', ctl: btn('Send a test message', { icon: 'send' }), src: 'Last sent 14:37 · delivered' }),
])}
${h('Allowed chats', 'Any other chat gets no reply')}
<ul class="list card card--flush">
<li>${av('user', { size: 'sm' })}<span class="list__b"><span class="list__t">Operator</span><span class="list__s">Direct chat · paired at install · approvals and sign-in links go here</span></span><span class="list__e">${tag('Owner')}</span></li>
<li>${av('chat', { size: 'sm' })}<span class="list__b"><span class="list__t">Fleet ops</span><span class="list__s">Group with topics · task updates only, no approvals</span></span><span class="list__e">${ibtn('x', 'Remove Fleet ops', { cls: 'ibtn--plain' })}</span></li>
</ul>
<div class="acts">${btn('Add a chat', { icon: 'plus' })}</div>
<p class="small muted">A new chat is paired with a one-time code you send to the bot from that chat. Every chat in the list shows its origin in the chat list: Telegram or web.</p>`;

// ---------- Skills ----------
const SKILLS = [
  { id: 'test-runner', src: 'Built in', ver: '1.4.0', what: 'Runs and reads the test suite of the common languages.', on: { 'home-server': 1, nas: 1, laptop: 1, 'work-pc': 1 } },
  { id: 'release-notes', src: 'git.example.com/acme/skills', ver: '0.9.2', what: 'Drafts release notes from merged pull requests.', on: { 'home-server': 1, nas: 0, laptop: 1, 'work-pc': -1 } },
  { id: 'pdf-tools', src: 'Skill registry', ver: '2.1.0', what: 'Reads, fills and splits PDF files.', on: { 'home-server': 1, nas: 1, laptop: 0, 'work-pc': -1 } },
  { id: 'browser-check', src: 'Folder on home-server', ver: '0.3.0', what: 'Opens a page in a headless browser and reports errors.', on: { 'home-server': 1, nas: -1, laptop: -1, 'work-pc': -1 } },
  { id: 'db-migrations', src: 'git.example.com/work/skills', ver: '1.0.0', what: 'Writes and checks database migrations.', on: { 'home-server': -1, nas: -1, laptop: -1, 'work-pc': 1 } },
];
const skCell = (s, n) => s.on[n] === -1 ? '<span class="small muted">Not allowed</span>' : toggle(`${s.id} on ${n}`, s.on[n] === 1);
const skills = `${h('Installed', String(SKILLS.length))}
<ul class="list card card--flush">${SKILLS.map((s) => `<li>${av('bolt', { size: 'sm' })}<span class="list__b"><span class="list__t">${s.id} <span class="small muted num">${s.ver}</span></span><span class="list__s clip">${s.what}</span><span class="list__s clip">${s.src}</span></span><span class="list__e">${((n) => `${n} ${n === 1 ? 'node' : 'nodes'}`)(Object.values(s.on).filter((v) => v === 1).length)}${ibtn('more', `Options for ${s.id}`, { cls: 'ibtn--plain' })}</span></li>`).join('')}</ul>
<div class="acts">${btn('Add a skill', { icon: 'plus' })}${btn('Check for updates', { icon: 'refresh', kind: 'quiet' })}</div>
${h('Per node', 'Workers there load the skills that are on')}
<div class="tablewrap"><table class="table"><caption class="sr">Which skills are on for each node</caption><thead><tr><th scope="col">Skill</th>${NODES.map((n) => `<th scope="col">${n.id}</th>`).join('')}</tr></thead><tbody>
${SKILLS.map((s) => `<tr><th scope="row"><span class="table__name">${ic('bolt')}${s.id}</span></th>${NODES.map((n) => `<td>${skCell(s, n.id)}</td>`).join('')}</tr>`).join('\n')}
</tbody></table></div>
<p class="small muted">Turning a skill on for a node is a policy proposal you confirm in the chat. “Not allowed” means the node policy does not list the skill’s source.</p>
${h('Per project', 'Narrows what the nodes allow')}
${card([
  setRow({ label: 'billing-api', key: 'skills.enabled', ctl: '<span class="chips"><span class="chip">test-runner</span><span class="chip">pdf-tools</span></span>', src: 'Project' }),
  setRow({ label: 'docs-site', key: 'skills.enabled', ctl: '<span class="chips"><span class="chip">test-runner</span><span class="chip">release-notes</span><span class="chip">browser-check</span></span>', src: 'Project' }),
  setRow({ label: 'reporting', key: 'skills.enabled', ctl: '<span class="chips"><span class="chip">db-migrations</span></span>', src: 'Default: every skill the node has on' }),
])}`;

const mk = (file, id, title, purpose, inner, opts = {}, shellOver = {}) => ({ file, group: opts.group ?? G, name: opts.name ?? title, purpose, html: shell({ ...view(id, opts.page ?? title, inner, opts), ...shellOver }) });

export default [
  mk('settings.html', 'general', 'Settings', 'On a phone, the section menu is its own screen; on a wide screen it opens on General.', general(), { name: 'Settings, section menu', page: 'General' }, { phone: 'list' }),
  mk('settings-general.html', 'general', 'General', 'Chat defaults (including the default chat target), work limits, theme and language. Each value says where it comes from.', general()),
  mk('settings-saved.html', 'general', 'General', 'Unsaved changes: a bar at the bottom keeps Save and Discard in reach.', general({ workers: '3', bar: savebar }), { name: 'General, unsaved changes' }),
  mk('settings-invalid.html', 'general', 'General', 'Error state: an invalid value is marked and explained next to the field.', general({ workers: '0', invalid: true, bar: savebar }), { name: 'General, invalid value' }),
  mk('settings-pending.html', 'general', 'General', 'A sensitive key changed here waits for your confirmation in the chat before it applies.', `${banner({ kind: 'warn', icon: 'shield', title: 'Waiting for your confirmation', body: 'Default grant time 1 hour → 4 hours. Confirm it in the main chat.', action: btn('Open chat', { href: 'chat-approvals.html' }) })}${general({ pending: true })}`, { name: 'General, sensitive change pending' }),
  mk('settings-projects.html', 'projects', 'Projects', 'Each project’s repository and the nodes and accounts it is pinned to, plus its own overrides.', projects),
  mk('settings-nodes.html', 'nodes', 'Nodes', 'Every node with its policy; preferences per node live inside that policy.', nodes),
  mk('settings-node.html', 'nodes', 'Nodes', 'One node’s overrides: where a policy ceiling wins, it says so.', nodeOne, { name: 'Node overrides', sub: 'work-pc' }),
  mk('settings-accounts.html', 'accounts', 'Accounts', 'Provider accounts (subscriptions, API keys) and, per node, which are allowed and signed in, with a sign-in button where one is missing or expired.', accounts, { group: 'Accounts' }),
  mk('settings-account.html', 'accounts', 'personal-account', 'One account: its limits and every node, with sign-in status and an allowed switch per node.', accOne, { group: 'Accounts', name: 'Account detail', sub: 'Accounts' }),
  mk('settings-account-signin.html', 'accounts', 'personal-account', 'Sign-in started from the web: the node runs the provider’s login, you approve with a code, the credential never leaves the node.', accOne, { group: 'Accounts', name: 'Sign in an account on a node', sub: 'Accounts' }, { after: signin }),
  mk('settings-accounts-empty.html', 'accounts', 'Accounts', 'Empty state: no account yet, so no worker can start.', empty({ icon: 'key', title: 'No accounts yet', body: 'Workers run under an account: a subscription you sign in to on a node, or an API key. Add one to start any task.', extra: btn('Add an account', { kind: 'primary', icon: 'plus' }) }), { group: 'Accounts', name: 'Accounts, none yet' }),
  mk('settings-search.html', 'connections', 'Connections', 'The search field on top of the settings menu filters sections and single settings by name or key; a match opens its section. On a phone the filtered menu is the screen.', surfaces, { name: 'Settings, search', q: 'telegram' }, { phone: 'list' }),
  mk('settings-skills.html', 'skills', 'Skills', 'Installed agent skills with source and version, which node has each one on (a policy proposal) and which skills each project uses.', skills),
  mk('settings-attribution.html', 'attribution', 'Omit AI attribution', 'The setting, its exceptions, and what the write gate did this week.', attribution),
  mk('settings-notifications.html', 'notifications', 'Notifications', 'What tasks post to the chat, quiet hours, the daily loop report, push to this device.', notifications),
  mk('settings-security.html', 'security', 'Security', 'Where approvals are answered, two-step sign-in, signed-in devices.', security),
  mk('settings-loading.html', 'general', 'General', 'Loading state.', `<p class="sr" role="status">Loading settings</p><div aria-hidden="true" class="stack">${'<span class="skel skel--card"></span>'.repeat(3)}</div>`, { name: 'Settings, loading' }),
  mk('settings-error.html', 'general', 'General', 'Error state: settings could not load; nothing can be changed until they do.', banner({ kind: 'bad', icon: 'alert', title: 'Could not load settings', body: 'The conductor did not answer. Running tasks keep the settings they started with.', action: btn('Retry', { href: 'settings-general.html' }) }), { name: 'Settings, failed to load' }),
];
