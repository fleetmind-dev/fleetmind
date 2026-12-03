// Fleet: every node at a glance, one node in detail, and adding a node.

import {
  NODES, TASKS, av, badge, banner, btn, empty, ibtn, ic, kv, meter, page, pageTop, sec, shell, sidebar, tag,
} from '../lib.mjs';

const G = 'Fleet and nodes';
const USE = { 'home-server': [39, 18, '6.2 of 16 GB', '1.4 of 8 cores'], 'work-pc': [71, 42, '22.7 of 32 GB', '3.4 of 8 cores'], nas: [55, 9, '4.4 of 8 GB', '0.4 of 4 cores'], laptop: [0, 0, '—', '—'] };

const nodeCard = (n) => {
  const [mem, load, memT, loadT] = USE[n.id];
  const running = TASKS.filter((t) => t.node === n.id && (t.state === 'run' || t.state === 'wait')).length;
  return `<div class="card stack"><div class="card__head">${av(n.id, { dot: true })}<span class="card__grow"><a class="card__title" href="node.html">${n.id}</a><span class="card__sub">${n.os} · policy ${n.policy} · tier <code>${n.tier}</code></span></span>${n.online ? `<span class="badge badge--ok">${ic('check')}Online</span>` : `<span class="badge badge--off">${ic('offline')}Offline</span>`}</div>
${n.online ? `${meter('Memory', memT, mem, { high: mem > 70 })}${meter('Load', loadT, load)}` : '<p class="small muted">Last seen 2 h ago. Its task “Check last night’s backup” failed when it dropped.</p>'}
<div class="split"><span class="small muted">${running} open ${running === 1 ? 'task' : 'tasks'} · ${n.account}</span><span class="acts">${n.online ? btn('Chat', { href: 'chat-node.html', kind: 'quiet', icon: 'chat' }) : ''}${btn('Details', { href: 'node.html', kind: 'quiet' })}</span></div></div>`;
};

const waits = banner({ kind: 'warn', icon: 'shield-alert', title: '3 requests wait for you', body: 'A secret on home-server, a policy change on work-pc, a sensitive setting.', action: btn('Answer', { href: 'chat-approvals.html' }) });

const fleetMain = `${pageTop({ icon: 'fleet', title: 'Fleet', sub: '3 of 4 nodes online', right: btn('Add a node', { href: 'fleet-add.html', kind: 'primary', icon: 'plus' }) })}
${page(`${waits}<div class="cols">${NODES.map(nodeCard).join('\n')}</div>`)}`;

const n = NODES[0];
const nodeMain = `${pageTop({ icon: 'server', title: n.id, sub: 'Linux · online · agent 0.4.2', back: 'fleet.html', right: `${btn('Chat', { href: 'chat-node.html', kind: 'primary', icon: 'chat' })}${ibtn('more', 'Node options')}` })}
${page(`<div class="acts">${btn('Pause', { icon: 'pause' })}${btn('Pause and stop workers', { kind: 'danger' })}<span class="small muted">Pause lets running workers finish their job; the other choice stops them now.</span></div>
<div class="stats"><div class="stat"><span class="stat__n">39%</span><span class="stat__l">Memory used</span></div><div class="stat"><span class="stat__n">1.4</span><span class="stat__l">Load, 8 cores</span></div><div class="stat"><span class="stat__n">2 / 3</span><span class="stat__l">Workers</span></div><div class="stat"><span class="stat__n">412 GB</span><span class="stat__l">Free on /srv</span></div></div>
<div class="cols">
${sec('Policy', `<div class="card stack">${kv([['Name', 'personal · version 7'], ['Tier', '<code>edit</code>'], ['Folders', '<code>~/code</code>, <code>/srv</code>'], ['Network', 'git.example.com, registry.npmjs.org, pypi.org'], ['Loops', 'Allowed, 1 worker'], ['Computer use', 'Off']])}<div class="acts">${btn('Propose a change', { kind: 'quiet' })}</div></div>`, 'Signed, read-only here')}
${sec('Accounts on this node', `<ul class="list card card--flush"><li>${av('key', { size: 'sm' })}<span class="list__b"><span class="list__t">personal-account</span><span class="list__s">Subscription · signed in on the node · used by 2 workers</span></span><span class="badge badge--ok">${ic('check')}Signed in</span></li><li>${av('key', { size: 'sm' })}<span class="list__b"><span class="list__t">ci-api-key</span><span class="list__s">API key · from the vault</span></span><span class="badge badge--ok">${ic('check')}Ready</span></li></ul>`, '<a class="link" href="settings-accounts.html">Manage</a>')}
</div>
${sec('Workers', `<div class="tablewrap"><table class="table"><thead><tr><th>Task</th><th>Project</th><th>Account</th><th>State</th><th>Since</th></tr></thead><tbody>
<tr><td><a class="table__name" href="chat-task.html">${av('home-server', { size: 'xs' })}Fix the failing date tests</a></td><td>billing-api</td><td>personal-account</td><td>${badge('run')}</td><td class="num">14:02</td></tr>
<tr><td><a class="table__name" href="chat-task.html">${av('home-server', { size: 'xs' })}Add CSV export to invoices</a></td><td>billing-api</td><td>personal-account</td><td>${badge('wait')}</td><td class="num">13:51</td></tr>
</tbody></table></div>`)}
${sec('Recent audit', `<ul class="list card card--flush"><li>${ic('shield')}<span class="list__b"><span class="list__t">Grant: registry.example.org:443</span><span class="list__s">Allowed by you · worker wrk_k3x9 · expires 15:04</span></span><span class="list__e num">14:04</span></li><li>${ic('key')}<span class="list__b"><span class="list__t">Secret requested: NPM_TOKEN</span><span class="list__s">Waiting on you</span></span><span class="list__e num">14:30</span></li></ul>`, '<a class="link" href="audit.html">All entries</a>')}`)}`;

const pausedMain = nodeMain
  .replace('Linux · online · agent 0.4.2', 'Linux · online · paused')
  .replace(/<div class="acts">.*?<\/div>\n<div class="stats">/s, `${banner({ kind: 'warn', icon: 'pause', title: 'Paused', body: 'Paused by you 12 min ago. It takes no new work until you resume it.', action: btn('Resume', { kind: 'primary', icon: 'refresh' }) })}\n<div class="stats">`);

const addMain = `${pageTop({ icon: 'fleet', title: 'Add a node', back: 'fleet.html' })}
${page(`<ol class="stepper">
<li class="is-done"><div><b>Name it and pick a starting policy</b><p class="muted small">nas-2 · policy “personal” · tier <code>strict</code></p></div></li>
<li><div><b>Run this on the machine</b><pre class="codeblock">curl -fsSL https://conductor.example.com/enrol.sh | sh -s -- --ticket 7KQ2-XM4P</pre><p class="small muted">The ticket works once and expires in 15 minutes. The node makes its own key pair; nothing secret is in this command.</p>${btn('Copy command', { icon: 'copy' })}</div></li>
<li><div><b>Wait for it to come online</b><p class="live" role="status">${ic('spin', 'spin')}<span>Waiting for nas-2 to connect…</span></p></div></li>
<li><div><b>Sign in its accounts</b><p class="small muted">Then choose which accounts may run here, in <a class="link" href="settings-accounts.html">Settings › Accounts</a>.</p></div></li>
</ol>`, { narrow: true })}`;

const emptyMain = `${pageTop({ icon: 'fleet', title: 'Fleet', right: btn('Add a node', { href: 'fleet-add.html', kind: 'primary', icon: 'plus' }) })}
${page(empty({ icon: 'fleet', title: 'No nodes yet', body: 'A node is a machine that runs workers: a server, a desktop, a laptop. Enrol one with a single command, then talk to it or let the master use it.', extra: btn('Add a node', { href: 'fleet-add.html', kind: 'primary', icon: 'plus' }) }))}`;

const loadingMain = `${pageTop({ icon: 'fleet', title: 'Fleet' })}
${page(`<p class="sr" role="status">Loading the fleet</p><div class="cols" aria-hidden="true">${'<span class="skel skel--card"></span>'.repeat(4)}</div>`)}`;

const errorMain = `${pageTop({ icon: 'fleet', title: 'Fleet', sub: 'Last update 14:31' })}
${page(`${banner({ kind: 'bad', icon: 'alert', title: 'Could not refresh the fleet', body: 'The conductor did not answer. What you see is from 14:31. Retrying every 10 seconds.', action: btn('Retry now', { href: 'fleet.html' }) })}<div class="cols">${NODES.map(nodeCard).join('\n')}</div>`)}`;

const side = sidebar({});
export default [
  { file: 'fleet.html', group: G, name: 'Fleet', purpose: 'Every node at a glance: online state, memory and load, policy, account, open tasks. What waits on you is on top.', html: shell({ title: 'Fleet', rail: 'fleet', side, main: fleetMain }) },
  { file: 'node.html', group: G, name: 'Node detail', purpose: 'One node: its signed policy, the accounts signed in on it, its workers and its recent audit entries. A chat with it is one click away.', html: shell({ title: n.id, accent: n.accent, rail: 'fleet', side, main: nodeMain }) },
  { file: 'node-paused.html', group: G, name: 'Node detail, paused', purpose: 'A paused node takes no new work; running workers finish or were stopped. Resume is one click.', html: shell({ title: n.id, accent: n.accent, rail: 'fleet', side, main: pausedMain }) },
  { file: 'fleet-add.html', group: G, name: 'Add a node', purpose: 'Enrolment in steps: name and policy, a one-time command to run on the machine, wait for it, then sign in its accounts.', html: shell({ title: 'Add a node', rail: 'fleet', side, main: addMain }) },
  { file: 'fleet-empty.html', group: G, name: 'Fleet, no nodes', purpose: 'Empty state on first run: what a node is and how to add one.', html: shell({ title: 'Fleet', rail: 'fleet', side: sidebar({ state: 'empty' }), main: emptyMain }) },
  { file: 'fleet-loading.html', group: G, name: 'Fleet, loading', purpose: 'Loading state: card placeholders.', html: shell({ title: 'Fleet', rail: 'fleet', side: sidebar({ state: 'loading' }), main: loadingMain }) },
  { file: 'fleet-error.html', group: G, name: 'Fleet, conductor unreachable', purpose: 'Error state: keeps the last known data, says how old it is and retries.', html: shell({ title: 'Fleet', rail: 'fleet', side, main: errorMain }) },
];
