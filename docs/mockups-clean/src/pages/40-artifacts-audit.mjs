// Artifacts (the file registry) and Audit (every decision and change).

import { av, banner, btn, empty, ibtn, ic, page, pageTop, select, shell, sidebar, tag } from '../lib.mjs';

// name, task, project, made on, kept on, size, retention, preview kind, preview body
const FILES = [
  ['coverage.html', 'Fix the failing date tests', 'billing-api', 'home-server', 'home-server', '1.2 MB', '7 days', 'page', '<b>Coverage</b><span class="pv__big num">87.4%</span><span class="pv__bar"><i style="inline-size:92%"></i></span><span>src/dates <i class="num">92%</i></span><span class="pv__bar"><i style="inline-size:71%"></i></span><span>src/invoices <i class="num">71%</i></span><span class="pv__bar pv__bar--low"><i style="inline-size:48%"></i></span><span>src/export <i class="num">48%</i></span>'],
  ['invoices-sample.csv', 'Add CSV export to invoices', 'billing-api', 'home-server', 'nas', '86 KB', 'Keep', 'sheet', '<table><tr><th>id</th><th>date</th><th>total</th></tr><tr><td>1041</td><td>11-02</td><td>120.00</td></tr><tr><td>1042</td><td>11-03</td><td>89.90</td></tr><tr><td>1043</td><td>11-05</td><td>412.50</td></tr><tr><td>1044</td><td>11-08</td><td>15.00</td></tr><tr><td>1045</td><td>11-09</td><td>240.10</td></tr><tr><td>1046</td><td>11-12</td><td>77.35</td></tr></table>'],
  ['rounding-fix.diff', 'Fix the failing date tests', 'billing-api', 'home-server', 'home-server', '3 KB', 'Task + 30 days', 'code', '<span class="pv__dim">@@ round.ts @@</span><span class="pv__del">- return Math.round(v * 100) / 100</span><span class="pv__add">+ return Number(v.toFixed(2))</span><span> </span><span class="pv__dim">@@ dates.test.ts @@</span><span class="pv__del">- const tz = "local"</span><span class="pv__add">+ const tz = "UTC"</span>'],
  ['invoice-2026-11.pdf', 'Add CSV export to invoices', 'billing-api', 'home-server', 'nas', '240 KB', 'Keep', 'doc', '<b>Invoice 2026-11</b><span class="pv__dim">Acme Example Ltd</span><span>Hosting · 1 month <i class="num">40.00</i></span><span>Support · 2 h <i class="num">80.00</i></span><span><b>Total</b> <i class="num"><b>120.00</b></i></span>'],
  ['load-week.png', 'Free up disk space on nas', '—', 'nas', 'nas', '64 KB', 'Keep', 'chart', '<svg viewBox="0 0 100 60" preserveAspectRatio="none"><path class="pv__grid" d="M0 15H100M0 30H100M0 45H100"/><path class="pv__line" d="M0 42 12 38 24 44 36 30 48 34 60 18 72 24 84 12 100 20"/><path class="pv__line pv__line--2" d="M0 50 12 48 24 52 36 46 48 47 60 40 72 44 84 38 100 41"/></svg><span class="pv__cap">Load, last 7 days</span>'],
  ['disk-report.md', 'Free up disk space on nas', '—', 'nas', 'nas', '4 KB', 'Keep', 'doc', '<b>Disk report</b><span>Removed 14 GB of old build caches. 61 GB free now.</span><span class="pv__dim">What went</span><span>• node_modules caches · 9 GB</span><span>• old images · 4 GB</span><span>• logs over 30 days · 1 GB</span>'],
  ['broken-links.json', 'Fix broken links in the guide', 'docs-site', 'nas', 'nas', '12 KB', 'Task + 30 days', 'code', '<span>[</span><span>&nbsp;{ "page": "/install",</span><span>&nbsp;&nbsp; "link": "/old/setup",</span><span>&nbsp;&nbsp; "status": <span class="pv__del">404</span> },</span><span>&nbsp;{ "page": "/guide/nodes",</span><span>&nbsp;&nbsp; "status": <span class="pv__del">410</span> },</span>'],
  ['install-guide.md', 'Rewrite the install guide', 'docs-site', 'home-server', 'home-server', '18 KB', 'Keep', 'doc', '<b>Install</b><span>Run the conductor with one command, then enrol each machine as a node.</span><span class="pv__dim">1. Requirements</span><span>A host with HTTPS and two machines to enrol.</span><span class="pv__dim">2. Start the conductor</span>'],
  ['docs-home.png', 'Fix broken links in the guide', 'docs-site', 'nas', 'nas', '310 KB', '7 days', 'shot', '<span class="pv__nav"><i></i><i></i><i></i></span><b>Docs</b><span class="pv__blk"></span><span>Getting started · Nodes · Policy</span>'],
  ['test-run.log', 'Fix the failing date tests', 'billing-api', 'home-server', 'home-server', '220 KB', '7 days', 'code', '<span class="pv__add">✓ dates › parses ISO weeks</span><span class="pv__add">✓ dates › month end</span><span class="pv__del">✗ dates › DST change</span><span class="pv__add">✓ invoices › totals</span><span class="pv__dim">158 of 216 passed</span>'],
  ['export-review.md', 'Review the invoice export script', 'reporting', 'work-pc', 'work-pc', '9 KB', 'Stays on node', 'lock', ''],
  ['backup-check.log', 'Check last night’s backup', '—', 'laptop', 'laptop', '7 KB', 'Keep', 'code', '<span class="pv__dim">backup 2026-11-29</span><span>snapshot started 02:00</span><span>files 182 341</span><span class="pv__del">connection lost 02:14</span>'],
];
const TOTAL = `${FILES.length} files · 2.2 MB`;

const tools = (what, view = 'grid') => `<div class="toolbar"><label class="search">${ic('search', 'ic--sm')}<span class="sr">Search ${what}</span><input type="search" placeholder="Search ${what}"></label>${select('Project', ['All projects', 'billing-api', 'docs-site', 'reporting'])}${select('Node', ['All nodes', 'home-server', 'work-pc', 'nas', 'laptop'])}<div class="seg" role="group" aria-label="View"><a href="artifacts.html"${view === 'grid' ? ' aria-current="page"' : ''}>Grid</a><a href="artifacts-list.html"${view === 'list' ? ' aria-current="page"' : ''}>List</a></div></div>`;

/** One card: a scaled-down preview of the file, then its name and where it lives. offline: home nodes that cannot serve a preview now. */
const acard = ([name, t, proj, from, home, size, ret, kind, body], offline = []) => {
  const off = offline.includes(home);
  const pv = kind === 'lock'
    ? `<span class="acard__pv acard__pv--none">${ic('lock')}<span>Preview stays on ${home}</span></span>`
    : off
      ? `<span class="acard__pv acard__pv--none">${ic('offline')}<span>${home} is offline</span></span>`
      : `<span class="acard__pv pv pv--${kind}" aria-hidden="true">${body}</span>`;
  return `<li class="acard"><a class="acard__a" href="chat-task.html" aria-label="${name}, from ${t}">${pv}</a><span class="acard__b"><span class="acard__name clip">${name}</span><span class="acard__meta clip">${proj === '—' ? 'No project' : proj} · ${home} · <span class="num">${size}</span></span></span>${ret === 'Stays on node' ? `<span class="acard__tag">${tag('Stays on node', 'sens')}</span>` : ''}</li>`;
};
const grid = (offline) => `<ul class="agrid">\n${FILES.map((f) => acard(f, offline)).join('\n')}\n</ul>`;

const filesTable = `<div class="tablewrap"><table class="table"><thead><tr><th>Name</th><th>Task</th><th>Project</th><th>Made on</th><th>Kept on</th><th>Size</th><th>Retention</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
${FILES.map(([name, t, proj, from, home, size, ret]) => `<tr><td><span class="table__name">${ic('file')}${name}</span></td><td><a class="link" href="chat-task.html">${t}</a></td><td>${proj}</td><td>${from}</td><td>${home}${from !== home ? ' <span class="small muted">(moved)</span>' : ''}</td><td class="num">${size}</td><td>${ret === 'Stays on node' ? tag(ret, 'sens') : ret}</td><td>${ret === 'Stays on node' ? '' : ibtn('download', `Download ${name}`, { cls: 'ibtn--plain' })}</td></tr>`).join('\n')}
</tbody></table></div>`;

const artMain = (inner, sub = TOTAL) => `${pageTop({ icon: 'box', title: 'Artifacts', sub })}\n${page(inner, { wide: true })}`;

const AUDIT = [
  ['14:30', 'key', 'Secret requested', 'NPM_TOKEN for 1 hour · Add CSV export to invoices · home-server', 'Waiting'],
  ['14:14', 'shield-alert', 'Policy change proposed', 'work-pc network + registry.example.org · by the master', 'Waiting'],
  ['14:04', 'shield', 'Grant allowed', 'registry.example.org:443 · worker wrk_k3x9 · by you in chat', 'Allowed'],
  ['14:02', 'spark', 'Worker started', 'Fix the failing date tests · home-server · personal-account', ''],
  ['13:12', 'eye-off', 'Attribution rerouted', 'Issue comment moved from an app connector to the API route · docs-site', 'Rerouted'],
  ['11:40', 'sliders', 'Setting changed', 'notifications.level results → blockers (project reporting) · web', ''],
  ['09:58', 'key', 'Account signed in', 'personal-account on nas · node-login', ''],
];
const auditList = `<ul class="list card card--flush">${AUDIT.map(([t, i, title, s, out]) => `<li><span class="av av--sm av--off">${ic(i)}</span><span class="list__b"><span class="list__t">${title}</span><span class="list__s">${s}</span></span><span class="list__e">${out ? tag(out) : ''}<span class="num">${t}</span></span></li>`).join('')}</ul>`;
const auditTools = `<div class="toolbar"><label class="search">${ic('search', 'ic--sm')}<span class="sr">Search the audit log</span><input type="search" placeholder="Search the audit log"></label>${select('Kind', ['All kinds', 'Approvals', 'Policy', 'Settings', 'Accounts', 'Workers', 'Attribution'])}${select('Node', ['All nodes', 'home-server', 'work-pc', 'nas', 'laptop'])}</div>`;
const auditMain = (inner) => `${pageTop({ icon: 'audit', title: 'Audit', sub: 'Today', right: btn('Export', { icon: 'download', kind: 'quiet' }) })}\n${page(inner)}`;

const side = sidebar({});
export default [
  { file: 'artifacts.html', group: 'Artifacts', name: 'Artifacts', purpose: 'Every file a task produced, as a grid with a preview of each one (about six to a row on a wide screen, two on a phone), filtered by project and node. A file from a restricted node shows no preview here.', html: shell({ title: 'Artifacts', rail: 'artifacts', side, main: artMain(`${tools('files')}${grid(['laptop'])}`) }) },
  { file: 'artifacts-list.html', group: 'Artifacts', name: 'Artifacts, list view', purpose: 'The same files as a table: where each was made, where it is kept, size and retention.', html: shell({ title: 'Artifacts', rail: 'artifacts', side, main: artMain(`${tools('files', 'list')}${filesTable}`) }) },
  { file: 'artifacts-empty.html', group: 'Artifacts', name: 'Artifacts, none yet', purpose: 'Empty state: where files will come from.', html: shell({ title: 'Artifacts', rail: 'artifacts', side, main: artMain(empty({ icon: 'box', title: 'No files yet', body: 'Reports, builds and exports that tasks produce are listed here with the node that keeps them.' }), 'No files') }) },
  { file: 'artifacts-error.html', group: 'Artifacts', name: 'Artifacts, node offline', purpose: 'Error state: a file whose home node is offline is listed but cannot be downloaded until it returns.', html: shell({ title: 'Artifacts', rail: 'artifacts', side, main: artMain(`${banner({ kind: 'warn', icon: 'offline', title: 'laptop is offline', body: '1 file kept there has no preview and can not be downloaded until it reconnects.' })}${tools('files')}${grid(['laptop'])}`) }) },
  { file: 'audit.html', group: 'Audit', name: 'Audit', purpose: 'Every approval, grant, policy and setting change, sign-in and attribution block, newest first, filterable by kind and node.', html: shell({ title: 'Audit', rail: 'audit', side, main: auditMain(`${auditTools}${auditList}`) }) },
  { file: 'audit-empty.html', group: 'Audit', name: 'Audit, no matches', purpose: 'Empty state when a filter matches nothing.', html: shell({ title: 'Audit', rail: 'audit', side, main: auditMain(`${auditTools}${empty({ icon: 'audit', title: 'No entries match', body: 'Nothing of this kind on this node today. Widen the date or clear the filters.', extra: btn('Clear filters', { href: 'audit.html' }) })}`) }) },
  { file: 'audit-error.html', group: 'Audit', name: 'Audit, failed to load', purpose: 'Error state: says what failed and offers a retry.', html: shell({ title: 'Audit', rail: 'audit', side, main: auditMain(`${auditTools}${banner({ kind: 'bad', icon: 'alert', title: 'Could not load the audit log', body: 'The conductor answered with an error. Nothing was lost: entries are written before any action runs.', action: btn('Retry', { href: 'audit.html' }) })}`) }) },
];
