// Projects: the list and one project's overview. Projects divide the chat list, tasks, loops and files.

import {
  PROJECTS, TASKS, av, badge, btn, empty, ibtn, ic, kv, mdl, modelTxt, page, pageTop, sec, select, shell, sidebar, tag,
} from '../lib.mjs';

const G = 'Projects';

const card = (p) => `<a class="card card__head" href="project.html">${av('project')}<span class="card__grow"><span class="card__title clip">${p.id}</span><span class="card__sub clip">${p.repo}</span><span class="card__sub">${p.sum}</span></span>${tag(p.cls)}</a>`;

const listMain = `${pageTop({ icon: 'folder', title: 'Projects', sub: '3 projects', right: btn('New project', { kind: 'primary', icon: 'plus' }) })}
${page(`<p class="muted">A project groups chats, tasks, loops, files and shared notes. It also pins which nodes and accounts its work may use.</p>
<div class="cols">${PROJECTS.map(card).join('\n')}</div>
${sec('Not in a project', `<div class="card card__head">${av('inbox')}<span class="card__grow"><span class="card__title">2 tasks</span><span class="card__sub">Quick jobs on one machine, like freeing disk space. Move one into a project from its chat.</span></span></div>`)}`)}`;

const p = PROJECTS[0];
const tasks = TASKS.filter((t) => t.project === p.id);
const projMain = `${pageTop({ icon: 'folder', title: p.id, sub: p.repo, back: 'projects.html', right: `${btn('New chat in project', { href: 'chat.html', kind: 'primary', icon: 'chat' })}${ibtn('more', 'Project options')}` })}
${page(`<div class="stats"><div class="stat"><span class="stat__n">1</span><span class="stat__l">Running</span></div><div class="stat"><span class="stat__n">1</span><span class="stat__l">Waiting on you</span></div><div class="stat"><span class="stat__n">1</span><span class="stat__l">Loop</span></div><div class="stat"><span class="stat__n">7</span><span class="stat__l">Files</span></div></div>
${sec('Tasks', `<ul class="list card card--flush">${tasks.map((t) => `<li>${av(t.node, { size: 'sm', state: t.state })}<a class="list__b" href="chat-task.html"><span class="list__t clip">${t.title}</span><span class="list__s clip">${t.node} · ${modelTxt(t.model, t.effort)} · ${t.last}</span></a><span class="list__e">${badge(t.state)}</span></li>`).join('')}</ul>`, '<a class="link" href="project-history.html">All tasks and history</a>')}
${sec('Loop', `<div class="card card__head"><span class="av av--sm av--off">${ic('loop')}</span><span class="card__grow"><span class="card__title">Backlog: issues labelled “ready”</span><span class="card__sub">home-server · 3 of 8 done today · report at 21:00</span></span>${btn('Pause', { icon: 'pause' })}</div>`)}
<div class="cols">
${sec('May run on', `<div class="card stack">${kv([['Nodes', 'home-server, nas'], ['Accounts', 'personal-account'], ['Not allowed', 'work-pc, laptop']])}<p class="small muted">Pinned in the project. The master never places this project’s work elsewhere, whatever has room.</p><div class="acts">${btn('Edit', { href: 'settings-projects.html', kind: 'quiet' })}</div></div>`)}
${sec('Shared notes', `<div class="card stack">${kv([['Notes', '12, last added today'], ['Handoff', 'Rewrite the install guide · Sat'], ['Files', '<a class="link" href="artifacts.html">5 in this project</a>']])}</div>`)}
</div>`)}`;

// ---------- task history ----------

// state, title, node, model, effort, account, started, duration, result
const HISTORY = [
  ['run', 'Fix the failing date tests', 'home-server', 'opus', 'high', 'personal-account', 'Today 14:02', '34 min', 'Running the full suite again: 158 of 216 tests.'],
  ['wait', 'Add CSV export to invoices', 'home-server', 'sonnet', 'medium', 'personal-account', 'Today 13:48', '48 min', 'Waits for you: asks for NPM_TOKEN for 1 hour.'],
  ['ok', 'Upgrade the HTTP client', 'nas', 'sonnet', 'medium', 'personal-account', 'Sun 10:15', '1 h 12 min', 'Opened pull request 482. All checks pass.'],
  ['off', 'Rename the invoice status enum', 'home-server', 'sonnet', 'low', 'personal-account', 'Sun 09:30', '6 min', 'Cancelled by you: “not now, conflicts with the export work”.'],
  ['ok', 'Add tests for partial refunds', 'home-server', 'opus', 'high', 'personal-account', 'Sat 16:40', '52 min', 'Merged pull request 479. 14 new tests.'],
  ['bad', 'Bump the database driver', 'nas', 'sonnet', 'medium', 'personal-account', 'Sat 11:05', '23 min', 'Failed: 3 migrations break on the new driver. Handoff lists them.'],
  ['ok', 'Fix the currency rounding', 'home-server', 'haiku', 'low', 'personal-account', 'Fri 18:22', '9 min', 'Pushed one commit to the fix branch.'],
  ['ok', 'Write the export API docs', 'nas', 'sonnet', 'medium', 'personal-account', 'Fri 14:10', '31 min', 'Opened pull request 476.'],
  ['bad', 'Speed up the invoice list query', 'home-server', 'opus', 'max', 'personal-account', 'Thu 20:47', '1 h 40 min', 'Stopped at the time limit. Two index options in the handoff.'],
  ['off', 'Clean up old feature flags', 'nas', 'haiku', 'low', 'personal-account', 'Thu 09:12', '2 min', 'Cancelled: the node went to its RAM limit before the first step.'],
];
const H_STATE = { run: 'Running', wait: 'Waiting on you', ok: 'Done', bad: 'Failed', off: 'Cancelled' };

const histTools = `<div class="toolbar"><label class="search">${ic('search', 'ic--sm')}<span class="sr">Search tasks</span><input type="search" placeholder="Search tasks and results"></label>${select('Status', ['All statuses', 'Running', 'Done', 'Failed', 'Cancelled'])}${select('Node', ['All nodes', 'home-server', 'nas'])}${select('Model', ['All models', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'])}${select('Date range', ['Last 30 days', 'Last 7 days', 'Today', 'This year', 'All time', 'Custom range…'])}</div>`;

const histTable = `<div class="tablewrap"><table class="table table--stack"><thead><tr><th>Task and result</th><th>Status</th><th>Node</th><th>Model</th><th>Account</th><th>Started and duration</th></tr></thead><tbody>
${HISTORY.map(([st, title, nd, m, e, acc, start, dur, res]) => `<tr><td class="hist__task"><a class="hist__t" href="chat-task.html">${title}</a><span class="hist__r">${res}</span></td><td class="hist__st">${badge(st, H_STATE[st])}</td><td>${av(nd, { size: 'xs' })} ${nd}</td><td>${mdl(m, e)}</td><td>${acc}</td><td class="num hist__when">${start}<span class="hist__r">${dur}</span></td></tr>`).join('\n')}
</tbody></table></div>
<div class="acts hist__more"><span class="small muted">10 of 47 tasks</span>${btn('Show more', { kind: 'quiet' })}</div>`;

const histStats = `<div class="stats"><div class="stat"><span class="stat__n">41</span><span class="stat__l">Done</span></div><div class="stat"><span class="stat__n">3</span><span class="stat__l">Failed</span></div><div class="stat"><span class="stat__n">2</span><span class="stat__l">Cancelled</span></div><div class="stat"><span class="stat__n">1</span><span class="stat__l">Running</span></div></div>`;

const skelTr = `<tr aria-hidden="true"><td class="hist__task"><span class="skel w-60"></span><span class="skel w-80"></span></td><td class="hist__st"><span class="skel w-60"></span></td>${'<td><span class="skel w-80"></span></td>'.repeat(4)}</tr>`;
const histLoading = `<div class="tablewrap" aria-busy="true"><p class="sr" role="status">Loading the task history</p><table class="table table--stack"><thead><tr><th>Task and result</th><th>Status</th><th>Node</th><th>Model</th><th>Account</th><th>Started and duration</th></tr></thead><tbody>${skelTr.repeat(6)}</tbody></table></div>`;

const histMain = (inner, sub = `${p.id} · 47 tasks`) => `${pageTop({ icon: 'clock', title: 'Task history', sub, back: 'project.html', right: ibtn('download', 'Export as CSV') })}
${page(inner, { wide: true })}`;

const emptyMain = `${pageTop({ icon: 'folder', title: 'Projects', right: btn('New project', { kind: 'primary', icon: 'plus' }) })}
${page(empty({ icon: 'folder', title: 'No projects yet', body: 'Tasks still work without one. A project gives a repository its own section in the chat list and lets you pin which nodes and accounts may work on it.', extra: btn('New project', { kind: 'primary', icon: 'plus' }) }))}`;

export default [
  { file: 'projects.html', group: G, name: 'Projects', purpose: 'Every project with its repository and what runs in it. Projects are the first division of the chat list.', html: shell({ title: 'Projects', rail: 'projects', side: sidebar({}), main: listMain }) },
  { file: 'project.html', group: G, name: 'Project overview', purpose: 'One project: its tasks, its loop, the nodes and accounts it is pinned to, and its shared notes and files. The chat list is filtered to it.', html: shell({ title: p.id, rail: 'projects', side: sidebar({ scope: p.id }), main: projMain }) },
  { file: 'project-history.html', group: G, name: 'Project task history', purpose: 'Every task the project ever ran: status, node, model and effort, account, start, duration and the result line, with search and filters for status, node, model and date range. A row opens that task’s chat.', html: shell({ title: 'Task history', rail: 'projects', side: sidebar({ scope: p.id }), main: histMain(`${histStats}${histTools}${histTable}`) }) },
  { file: 'project-history-loading.html', group: G, name: 'Project task history, loading', purpose: 'Loading state: the filters already work, rows are placeholders.', html: shell({ title: 'Task history', rail: 'projects', side: sidebar({ scope: p.id }), main: histMain(`${histTools}${histLoading}`, p.id) }) },
  { file: 'project-history-empty.html', group: G, name: 'Project task history, empty', purpose: 'Empty state: nothing matches the filters, or the project has not run a task yet.', html: shell({ title: 'Task history', rail: 'projects', side: sidebar({ scope: p.id }), main: histMain(`${histTools}${empty({ icon: 'clock', title: 'No tasks match', body: 'No failed task ran on nas with Haiku 5.5 in the last 7 days. Widen the date range or clear the filters. A new project shows its first task here once the master places one.', extra: btn('Clear filters', { href: 'project-history.html' }) })}`, `${p.id} · 0 of 47 tasks`) }) },
  { file: 'project-switcher.html', group: G, name: 'Project switcher, open', purpose: 'The switcher at the top of the chat list limits it to one project or shows all.', html: shell({ title: 'Master', rail: 'chat', side: sidebar({ active: 'master', switcherOpen: true }), main: projMain }) },
  { file: 'projects-empty.html', group: G, name: 'Projects, none yet', purpose: 'Empty state: explains what a project adds before the first one exists.', html: shell({ title: 'Projects', rail: 'projects', side: sidebar({}), main: emptyMain }) },
];
