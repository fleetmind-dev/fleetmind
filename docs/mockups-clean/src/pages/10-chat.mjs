// Chat: the home screen and the three chat targets (master, task, node).

import {
  TARGETS, approval, av, badge, banner, bot, btn, chatTop, composer, filecard, ibtn, ic, kv, live, mdl, me, meter, modelTxt, note, p,
  shell, sidebar, steps, task, taskcard, thread, via, who, work,
} from '../lib.mjs';

const G = 'Chat';
const panelBtn = ibtn('panel-right', 'Hide the work panel', { cls: 'only-wide', attrs: 'aria-pressed="true"' });

// ---------- main chat with the master ----------

const sent = (surface, time) => `<span class="msg__meta">${via(surface)} · ${time}</span>`;
const homeMsgs = [
  note('Today'),
  me(p('The date tests in billing-api fail since yesterday’s merge. Fix them and open a pull request.'), sent('telegram', '14:02')),
  bot(p('On it. I opened a task on <b>home-server</b> under personal-account, the only node with room that this project may use.'), { post: taskcard('dates') }),
  me(p('Are the links in the docs guide still broken?'), sent('web', '14:10')),
  bot(p('The last check ran two weeks ago and found 9 broken links. I started a new one on <b>nas</b>.'), {
    pre: steps([['threads.status', 'project=docs-site', '2 tasks'], ['context.search', '“broken links” in docs-site', '3 notes']]),
    post: taskcard('links'),
  }),
  me(p('What is running right now?'), sent('telegram', '14:36')),
  bot('<p>Two tasks are running and two wait for you:</p><ul><li><b>Fix the failing date tests</b> is running the suite again.</li><li><b>Fix broken links in the guide</b> has checked 212 of 340 links.</li><li><b>Add CSV export to invoices</b> asks for a secret.</li><li><b>Review the invoice export script</b> proposes a policy change.</li></ul>'),
  bot(p('Done. I removed 14 GB of old build caches, so 61 GB are free now. The report lists what went.'), {
    who: who(av('nas', { size: 'xs' }), 'Free up disk space on nas · task'),
    post: filecard('disk-report.md', 'Markdown · 4 KB'),
  }),
].join('\n');

const wcard = (id, now) => {
  const t = task(id);
  return `<a class="wcard" href="chat-task.html"><span class="wcard__top">${av(t.node, { size: 'sm', state: t.state })}<span class="list__b"><span class="wcard__title clip">${t.title}</span><span class="wcard__meta clip">${t.project} · ${t.node} · ${mdl(t.model, t.effort, { short: true })}</span></span></span><span class="wcard__now">${now}</span></a>`;
};

const homeWork = work('Work in progress', `<div class="work__head"><h2>Work</h2><span class="muted small">4 open tasks</span></div>
${wcard('dates', 'Running the full suite again: 158 of 216 tests.')}
${wcard('links', 'Checked 212 of 340 links, 9 broken so far.')}
${wcard('csv', `${badge('wait')} Asks for a secret.`)}
${wcard('export', `${badge('wait')} Proposes a policy change.`)}
<p class="work__label">Loops</p>
<a class="wcard" href="project.html"><span class="wcard__top"><span class="av av--sm av--off">${ic('loop')}</span><span class="list__b"><span class="wcard__title clip">billing-api backlog</span><span class="wcard__meta clip">Issues labelled “ready” · home-server</span></span></span><span class="wcard__now">3 of 8 done today. Now on issue 214, Add CSV export to invoices.</span></a>
<p class="work__label">Finished today</p>
<a class="wcard" href="chat-task.html"><span class="wcard__top">${av('nas', { size: 'sm', state: 'ok' })}<span class="list__b"><span class="wcard__title clip">Free up disk space on nas</span><span class="wcard__meta clip">No project · nas · ${mdl('haiku', 'low', { short: true })} · 11:02</span></span></span></a>`);

const homeMain = ({ open = false, model = false, extra = '' } = {}) => `${chatTop(TARGETS.master, { open, model, right: panelBtn })}
${thread(`${homeMsgs}\n${extra || live(av('master', { size: 'xs' }), '2 tasks running · you can keep typing')}`)}
${composer('Message the master')}`;

const home = (over = {}) => shell({ title: 'Master', rail: 'chat', side: sidebar({ active: 'master', ...over.side }), main: homeMain(over.main), work: homeWork, ...over.shell });

// ---------- task chat ----------

const taskT = TARGETS.task('dates');
const taskMsgs = [
  note('Opened from the main chat · today 14:02'),
  me(p('The date tests in billing-api fail since yesterday’s merge. Fix them and open a pull request.')),
  note('Placed on home-server under personal-account with Sonnet 5.5 · medium: 9.8 GB free, load 1.4, and billing-api may use it.'),
  bot(p('I am reading the context pack and the last handoff for billing-api, then running the failing tests.'), {
    post: steps([
      ['Bash', 'pnpm test --filter billing-api', 'exit 1 · 4 failed', 'bad'],
      ['Read', 'src/dates/period.ts', '142 lines'],
      ['Grep', '"setHours\\(" src/', '6 matches'],
    ]),
  }),
  bot(p('Cause found: yesterday’s merge builds the period end in local time, and CI runs in UTC. I am switching the period helpers to UTC.'), {
    post: steps([
      ['Edit', 'src/dates/period.ts', '+9 −5', 'ok', '-  end.setHours(23, 59, 59, 999);\n+  end.setUTCHours(23, 59, 59, 999);'],
      ['Edit', 'src/dates/range.ts', '+3 −2', 'ok'],
    ], { open: true }),
  }),
  note(`You switched this task to ${modelTxt('opus', 'high')} at 14:21. It applies from the next turn.`),
  me(p('Also check the invoice rounding test, it was flaky last week.'), `<span class="msg__meta">${ic('check', 'ic--xs')}Delivered to the worker at its next safe point</span>`),
  bot(p('The rounding test depends on the order the tests run in. I fixed it by resetting the currency cache before each test, and I am running the whole suite again.'), {
    pre: steps([['Edit', 'src/invoice/rounding.test.ts', '+4 −0', 'ok']]),
  }),
  live(av('home-server', { size: 'xs' }), 'Running <code>pnpm test</code> · 158 of 216 tests'),
].join('\n');

const taskWork = work('Task details', `<div class="work__head"><h2>Task</h2>${badge('run')}</div>
<div class="wcard">${kv([
    ['Project', '<a class="link" href="project.html">billing-api</a>'],
    ['Node', '<a class="link" href="node.html">home-server</a>'],
    ['Account', 'personal-account'],
    ['Model', `${modelTxt('opus', 'high')} <span class="small muted">since 14:21</span>`],
    ['Worker', '<code>wrk_k3x9</code> · tier <code>edit</code>'],
    ['Started', '14:02 · 34 min ago'],
    ['Steps', '<span class="num">9</span> tool calls'],
  ])}</div>
<p class="work__label">Artifacts</p>
<div class="wcard"><p class="wcard__meta">None yet. Files the worker produces show up here as the node registers them.</p></div>
<p class="work__label">Waiting for the worker</p>
<div class="wcard"><p class="wcard__meta">Nothing queued. A message you send here goes straight to this worker, not through the master.</p></div>
<div class="acts">${btn('Stop task', { kind: 'danger', icon: 'stop' })}${btn('Open in main chat', { href: 'chat.html', kind: 'quiet' })}</div>`);

// ---------- machine chat ----------

const nodeT = TARGETS.node('home-server');
const nodeMsgs = [
  note('You are talking straight to an agent on home-server. It runs inside this node’s policy and does not go through the master.'),
  me(p('How much disk is left on /srv?')),
  bot(p('412 GB of 1.8 TB are free on <code>/srv</code>, 77% used. The largest directory is <code>/srv/backups</code> at 890 GB.'), {
    pre: steps([['Bash', 'df -h /srv && du -sh /srv/* | sort -h | tail -3', 'exit 0', 'ok']]),
  }),
  me(p('Which preview services are up?')),
  bot('<p>Two of three are active:</p><ul><li><code>docs-preview</code> is active since Saturday.</li><li><code>billing-preview</code> is active since 09:12 today.</li><li><code>reports-preview</code> failed at 13:40: its port is already in use.</li></ul>', {
    pre: steps([['Bash', 'systemctl --user list-units "*-preview*"', '3 units', 'ok'], ['Bash', 'journalctl --user -u reports-preview -n 20', '20 lines']]),
  }),
  me(p('Look at the proxy config in /etc/nginx and tell me which port it expects.')),
  bot(p('That path is outside the folders this node lets me read (<code>~/code</code> and <code>/srv</code>), so I asked for it instead of trying.'), {
    post: approval({
      by: 'home-server asks for approval',
      title: 'Read a folder outside its roots',
      code: '/etc/nginx  (read only)',
      facts: [['Lasts', '1 hour, this chat only'], ['Account', 'personal-account'], ['Why', 'Find the port the proxy expects for reports-preview.']],
      extra: btn('Open policy', { href: 'node.html', kind: 'quiet' }),
    }),
  }),
  live(av('home-server', { size: 'xs' }), 'Waiting for your approval', { dots: false }),
].join('\n');

const nodeWork = work('Node details', `<div class="work__head"><h2>home-server</h2><span class="badge badge--ok"><span class="sdot sdot--ok" aria-hidden="true"></span>Online</span></div>
<div class="wcard">${meter('Memory', '6.2 of 16 GB used', 39)}${meter('Load', '1.4 of 8 cores', 18)}${meter('Workers', '2 of 3', 67)}</div>
<p class="work__label">This chat runs as</p>
<div class="wcard">${kv([
    ['Account', 'personal-account'],
    ['Model', modelTxt('sonnet', 'medium')],
    ['Policy', '<a class="link" href="node.html">personal</a> · tier <code>edit</code>'],
    ['Folders', '<code>~/code</code>, <code>/srv</code>'],
    ['Network', '3 hosts allowed'],
  ])}</div>
<p class="work__label">Running here</p>
<a class="wcard" href="chat-task.html"><span class="wcard__top">${av('home-server', { size: 'sm', state: 'run' })}<span class="list__b"><span class="wcard__title clip">Fix the failing date tests</span><span class="wcard__meta clip">billing-api · ${mdl('opus', 'high', { short: true })}</span></span></span></a>
<a class="wcard" href="chat-task.html"><span class="wcard__top">${av('home-server', { size: 'sm', state: 'wait' })}<span class="list__b"><span class="wcard__title clip">Add CSV export to invoices</span><span class="wcard__meta clip">billing-api · loop · ${mdl('sonnet', 'medium', { short: true })}</span></span></span></a>
<div class="acts">${btn('Node details', { href: 'node.html', kind: 'quiet' })}</div>`);

// ---------- approvals ----------

const approvalMsgs = [
  note('Today'),
  bot('', {
    who: who(av('home-server', { size: 'xs' }), 'Fix the failing date tests · task'),
    post: approval({
      by: 'Fix the failing date tests asked for approval',
      title: 'Reach a network host',
      icon: 'shield',
      code: 'registry.example.org:443',
      done: `${ic('check', 'ic--sm')}Allowed by you at 14:04 · this worker only · expires 15:04 · <a class="link" href="audit.html">Revoke</a>`,
    }),
  }),
  me(p('Raise the default grant time to 4 hours.')),
  bot(p('That is a sensitive setting, so it only applies after you confirm it here.'), {
    post: approval({
      by: 'You asked to change a sensitive setting',
      title: 'Change the default grant time',
      code: 'approvals.grantTtl   1h → 4h   (global)',
      facts: [['Applies to', 'New grants. Grants already given keep their expiry.'], ['Asked from', 'This chat']],
      yes: 'Apply',
      no: 'Cancel',
    }),
  }),
  bot('', {
    who: who(av('work-pc', { size: 'xs' }), 'Review the invoice export script · task'),
    post: approval({
      by: 'The master proposes a policy change for this task',
      title: 'Allow a network host on work-pc',
      code: 'node policy work-pc\n  network: + registry.example.org',
      facts: [['Lasts', 'Until you remove it'], ['Account', 'work-account'], ['Why', 'The script installs its dependencies from the work registry.']],
      risk: 'This widens the policy of a restricted node. Every worker on work-pc could reach this host.',
      yes: 'Approve',
      extra: btn('Open task', { href: 'chat-task.html', kind: 'quiet' }),
    }),
  }),
  bot('', {
    who: who(av('home-server', { size: 'xs' }), 'Add CSV export to invoices · task'),
    post: approval({
      by: 'Add CSV export to invoices asks for approval',
      title: 'Use a secret',
      code: 'NPM_TOKEN',
      facts: [['Lasts', '1 hour, this worker only'], ['Node', 'home-server'], ['Account', 'personal-account'], ['Why', 'Install the private date-utils package.']],
      extra: btn('Open task', { href: 'chat-task.html', kind: 'quiet' }),
    }),
  }),
  live(av('master', { size: 'xs' }), '3 requests wait for your answer · the tasks go on with what they can', { dots: false }),
].join('\n');

// ---------- computer use (later phase) ----------

const cuT = { av: () => av('nas', { size: 'sm', state: 'wait' }), title: 'Publish the release notes', sub: 'Task · docs-site · nas · personal-account', accent: 'a-teal', model: 'sonnet', effort: 'medium', node: 'nas', account: 'personal-account' };
const cuMsgs = [
  note('Opened from the main chat · today 14:20'),
  me(p('Publish the 2.4 release notes on the docs admin page. Ask me before anything goes live.')),
  bot(p('The draft is filled in from <code>CHANGELOG.md</code> and the preview matches. The next click publishes it, so I stopped here.'), {
    pre: steps([['Browser', 'open docs.example.com/admin/releases/new', 'loaded', 'ok'], ['Browser', 'type the title and the notes', '2 fields', 'ok'], ['Browser', 'open the preview', 'matches the draft', 'ok']]),
    post: approval({
      by: 'Publish the release notes asks before it clicks',
      title: 'Click “Publish”',
      icon: 'cursor',
      shot: `<div class="shot" role="img" aria-label="The worker’s screen: a release form with the Publish button outlined"><div class="shot__bar"></div><span class="shot__l"></span><span class="shot__l"></span><span class="shot__l"></span><span class="shot__l"></span><span class="shot__tag">The worker will click here</span><span class="shot__hit"></span></div>`,
      facts: [['Page', 'docs.example.com/admin/releases/new'], ['Effect', 'The 2.4 release notes become public.']],
      extra: btn('Watch the screen', { kind: 'quiet', icon: 'eye' }),
    }),
  }),
  live(av('nas', { size: 'xs' }), 'Waiting for your approval', { dots: false }),
].join('\n');

// ---------- states ----------

const emptyMain = `${chatTop(TARGETS.master)}
<div class="thread"><div class="msgs"><div class="hello">${av('master', { size: 'xl' })}<h2>Talk to the master</h2><p>Say what you want done. The master answers in seconds and hands real work to tasks on your machines, so this chat is always free for the next message.</p>
<div class="suggest"><a href="fleet-empty.html">${ic('fleet')}<span>Add my first node</span></a><a href="chat.html">${ic('chat')}<span>What can you do once a node is connected?</span></a><a href="chat-approvals.html">${ic('shield')}<span>Show me how approvals work</span></a></div></div></div></div>
${composer('Message the master')}`;

const loadingMain = `${chatTop(TARGETS.master)}
<div class="thread" aria-busy="true"><div class="msgs"><p class="sr" role="status">Loading the conversation</p>
<div class="msg msg--me"><span class="skel skel--on-bg skel--bubble w-50"></span></div>
<div class="msg"><span class="skel skel--on-bg skel--bubble w-70"></span><span class="skel skel--on-bg skel--bubble w-40"></span></div>
<div class="msg msg--me"><span class="skel skel--on-bg skel--bubble w-30"></span></div>
<div class="msg"><span class="skel skel--on-bg skel--bubble w-60"></span></div>
</div></div>
${composer('Message the master', { hint: 'You can already type. Your message is stored first and answered as soon as the chat has loaded.' })}`;

const offlineMain = `${chatTop(TARGETS.master, { right: panelBtn })}
${thread(`${homeMsgs}\n${me(p('Stop the link check, I will fix those by hand.'), `<span class="msg__meta msg__meta--bad">${ic('clock', 'ic--xs')}Not sent yet · <a class="link" href="chat-offline.html">Retry</a></span>`)}`)}
${composer('Message the master', { above: `<div class="inline-banner" role="alert">${ic('offline')}<span><b>No connection to the conductor.</b> Reconnecting. What you send now is kept on this device and delivered in order.</span>${btn('Retry now', { href: 'chat-offline.html' })}</div>` })}`;

const downMsgs = [
  note('Today'),
  me(p('Deploy the docs preview to nas.')),
  bot(p('Received. The master is unavailable until <b>15:10</b> because its account reached a usage limit. Your message is queued and will be handled then, in order.'), { who: who(`<span class="av av--xs av--mark">${ic('mark')}</span>`, 'Conductor · automatic reply') }),
  me(p('<code>/threads</code>')),
  bot(`<pre class="codeblock">running  Fix the failing date tests      billing-api  home-server
running  Fix broken links in the guide   docs-site    nas
waiting  Add CSV export to invoices      billing-api  home-server
waiting  Review the invoice export       reporting    work-pc</pre><p>Commands keep working while the master is away: <code>/threads</code>, <code>/stop</code>, <code>/approve</code>, <code>/pause</code>.</p>`, { who: who(`<span class="av av--xs av--mark">${ic('mark')}</span>`, 'Conductor · command') }),
].join('\n');

const downMain = `${chatTop({ ...TARGETS.master, sub: 'Main chat · unavailable until 15:10' }, { right: panelBtn })}
${thread(downMsgs)}
${composer('Message the master, or type a command', { above: `<div class="inline-banner" role="status">${ic('alert')}<span><b>The master is unavailable until 15:10.</b> Running tasks, approvals and commands are not affected. A task chat or a node chat still answers.</span>${btn('Talk to a node', { href: 'chat-target.html' })}</div>` })}`;

export default [
  { file: 'chat.html', group: G, name: 'Chat home', purpose: 'The first screen: the main chat with the master. You type a request, it answers in seconds and opens tasks; each task card opens that task’s chat in one click. The panel on the right lists the work in progress.', html: home() },
  { file: 'chat-task.html', group: G, name: 'Chat with a task', purpose: 'One task as its own conversation: the request, the worker’s messages, tool calls folded into “steps” rows, and a follow-up that goes straight to that worker.', html: shell({ title: taskT.title, accent: taskT.accent, rail: 'chat', side: sidebar({ active: 'task:dates' }), main: `${chatTop(taskT, { right: panelBtn })}\n${thread(taskMsgs)}\n${composer('Message this task')}`, work: taskWork }) },
  { file: 'chat-node.html', group: G, name: 'Chat with a machine', purpose: 'A direct chat with an agent on one node, without the master in between. It runs inside that node’s policy and asks for approval when it needs more.', html: shell({ title: 'home-server', accent: nodeT.accent, rail: 'chat', side: sidebar({ active: 'node:home-server' }), main: `${chatTop(nodeT, { right: panelBtn })}\n${thread(nodeMsgs)}\n${composer('Message home-server')}`, work: nodeWork }) },
  { file: 'chat-target.html', group: G, name: 'Target selector, open', purpose: 'The pill at the top of every chat picks who you talk to: the master (default), a node, or a task in progress. The default target is a setting.', html: home({ main: { open: true } }) },
  { file: 'chat-model.html', group: G, name: 'Model menu, open', purpose: 'Every chat header shows the model and effort it runs with; the menu changes them for the next turn. A model the policy leaves out is greyed with the reason. Task cards, the Work panel and the chat list show the model too.', html: home({ main: { model: true } }) },
  { file: 'chat-approvals.html', group: G, name: 'Approvals in the chat', purpose: 'Requests arrive as cards inside the conversation: a secret, a policy change, a sensitive setting. Each says who asks, what, why and for how long; an answered card stays as a record.', html: shell({ title: 'Waiting on you', rail: 'waiting', side: sidebar({ active: 'master', tab: 'waiting' }), main: `${chatTop(TARGETS.master, { right: panelBtn })}\n${thread(approvalMsgs)}\n${composer('Message the master')}`, work: homeWork }) },
  { file: 'chat-computer-use.html', group: G, name: 'Computer-use step (later phase)', purpose: 'When a worker drives a browser or a desktop, a step that has an outside effect shows the screen, the exact action and Allow or Deny. Not part of the first release.', html: shell({ title: cuT.title, accent: cuT.accent, rail: 'chat', side: sidebar({ active: '' }), main: `${chatTop(cuT)}\n${thread(cuMsgs)}\n${composer('Message this task')}` }) },
  { file: 'chat-empty.html', group: G, name: 'Chat home, first run', purpose: 'Empty state: no node and no message yet. Says what the master does and offers the first steps.', html: shell({ title: 'Master', rail: 'chat', side: sidebar({ active: 'master', state: 'empty' }), main: emptyMain }) },
  { file: 'chat-loading.html', group: G, name: 'Chat, loading', purpose: 'Loading state: placeholders for the chat list and the conversation. The composer already accepts a message.', html: shell({ title: 'Master', rail: 'chat', side: sidebar({ state: 'loading' }), main: loadingMain }) },
  { file: 'chat-offline.html', group: G, name: 'Chat, connection lost', purpose: 'Error state: the browser lost the conductor. The conversation stays readable and a message typed now is kept and sent later.', html: shell({ title: 'Master', rail: 'chat', side: sidebar({ active: 'master' }), main: offlineMain, work: homeWork }) },
  { file: 'chat-master-down.html', group: G, name: 'Chat, master unavailable', purpose: 'Error state: the master is down or at its usage limit. The conductor still acknowledges, commands still work, and tasks and nodes still answer.', html: shell({ title: 'Master', rail: 'chat', side: sidebar({ active: 'master' }), main: downMain, work: homeWork }) },
  { file: 'chats.html', group: G, name: 'Phone: chat list', purpose: 'On a phone the chat list is its own screen: the master on top, the nodes you can talk to, then task chats grouped by project. On a wide screen this is the chat home.', html: home({ shell: { phone: 'list' } }) },
  { file: 'drawer.html', group: G, name: 'Phone: menu', purpose: 'On a phone the section rail becomes a slide-over menu: chats, projects, fleet, artifacts, audit, what waits on you, settings.', html: home({ shell: { phone: 'list', drawerOpen: true } }) },
];
