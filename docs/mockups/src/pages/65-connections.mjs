// Settings › Connections (PLAN 5.22): chat surfaces and tool connections on one page, connect
// Telegram in one paste, add a custom MCP server, and pick what each of its tools may do.

import { av, banner, btn, ibtn, ic, page, pageTop, select, setRow, settingsMenu, shell, SETTINGS, tag, toggle } from '../lib.mjs';

const G = 'Settings';
const h = (t, aside = '') => `<div class="sec__head"><h2>${t}</h2>${aside ? `<span class="sec__aside">${aside}</span>` : ''}</div>`;
const card = (rows) => `<div class="card card--flush">${rows.join('')}</div>`;
const OK = (t = 'Connected') => `<span class="badge badge--ok">${ic('check')}${t}</span>`;
const WAIT = (t) => `<span class="badge badge--wait">${ic('clock')}${t}</span>`;
const OFF = (t = 'Not connected') => `<span class="badge badge--off">${t}</span>`;
const view = (title, inner, { sub = '' } = {}) => ({ title, rail: 'settings', side: settingsMenu('connections'), main: `${pageTop({ icon: SETTINGS.find((s) => s[0] === 'connections')[3], title, sub, back: 'settings.html' })}\n${page(inner, { narrow: true })}` });

const row = (icon, title, sub, end) => `<li>${av(icon, { size: 'sm' })}<span class="list__b"><span class="list__t">${title}</span><span class="list__s">${sub}</span></span><span class="list__e">${end}</span></li>`;

const tools = [
  row('plug', 'Source hosting · API', 'Your token · writes as you · brands output: no', `${tag('Read and write')}${OK()}`),
  row('plug', 'Issue tracker · app connector', 'Labels comments “via app” · writes go through the API route', `${tag('Read only')}${OK()}`),
  row('book', 'Knowledge base · custom MCP', 'Remote · OAuth · 7 of 9 tools allowed · personal-account on home-server, laptop', `${tag('Custom')}${OK()}`),
  row('term', 'Files · custom MCP', 'Local command · runs on the node · project website only', `${tag('Custom')}${OK()}`),
  row('globe', 'Team chat · custom MCP', 'Remote · OAuth · added, not signed in yet', `${btn('Sign in', { href: 'settings-connections-signin.html' })}`),
];

const connections = (top = '', telegram = true) => `${top}
${h('Chat surfaces', '2')}
<ul class="list card card--flush">
${telegram
    ? row('plane', 'Telegram', 'Bot @example_fleet_bot · 1 paired chat · last update 14:36', `${OK()}${ibtn('more', 'Telegram options', { cls: 'ibtn--plain', href: 'settings-connections-telegram-done.html' })}`)
    : row('plane', 'Telegram', 'Talk to the master from your phone. One paste, then one tap.', btn('Connect Telegram', { kind: 'primary', href: 'settings-connections-telegram.html' }))}
${row('globe', 'Web', 'This app · 2 signed-in devices', OK('On'))}
</ul>
${h('Tools', '5')}
<ul class="list card card--flush">${tools.join('')}</ul>
<div class="acts">${btn('Add custom MCP', { icon: 'plus', href: 'settings-connections-add.html' })}${btn('Add a connection', { icon: 'plus', kind: 'quiet' })}</div>
<p class="small muted">A tool reaches a worker only when the node policy lists it and the connection allows that node, account and project. Credentials stay in the vault; workers never see them.</p>
${telegram ? `${h('Telegram')}
${card([
  setRow({ label: 'One topic per task', key: 'surfaces.telegram.topics', desc: 'In a group with topics, each task posts in its own topic.', ctl: toggle('One topic per task', true), src: 'Global' }),
  setRow({ label: 'Test message', desc: 'Sends a short message to every paired chat.', ctl: btn('Send a test message', { icon: 'send' }), src: 'Last sent 14:37 · delivered' }),
])}` : ''}`;

const dialog = (title, icon, body, foot) => `<div class="scrim"><section class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-t">
<div class="dialog__head">${av(icon, { size: 'sm' })}<h2 class="dialog__title" id="dlg-t">${title}</h2>${ibtn('x', 'Close', { href: 'settings-connections.html' })}</div>
${body}
<div class="dialog__foot">${foot}</div>
</section></div>`;

const telegram = dialog('Connect Telegram', 'plane', `<ol class="stepper">
<li><div><b>Create the bot in BotFather</b><p class="small muted">Send /newbot and use these, or your own.</p>
<pre class="codeblock">Name      Fleetmind
Username  fleetmind_3fa9c1_bot</pre>
<div class="acts">${btn('Open BotFather', { icon: 'ext' })}${btn('Copy username', { icon: 'copy', kind: 'quiet' })}</div></div></li>
<li><div><b>Paste the token, or forward BotFather’s message</b>
<label class="field"><span class="sr">Token or BotFather’s message</span><textarea class="input" rows="3" placeholder="123456789:AA… or the whole message"></textarea></label>
<p class="small muted">Kept in the vault. Fleetmind sets the bot’s menu and description itself.</p></div></li>
<li><div><b>Pair your chat</b><p class="small muted">One tap opens the bot with a code that works once.</p></div></li>
</ol>`, `${btn('Cancel', { href: 'settings-connections.html', kind: 'quiet' })}${btn('Connect', { kind: 'primary', href: 'settings-connections-telegram-done.html' })}`);

const telegramDone = dialog('Connect Telegram', 'plane', `<ol class="stepper">
<li class="is-done"><div><b>Bot created</b></div></li>
<li class="is-done"><div><b>@fleetmind_3fa9c1_bot is ready</b><p class="small muted">Token checked · menu and description set · listening for messages</p></div></li>
<li><div><b>Pair your chat</b><p class="small muted">Open the bot and press Start. The link works once, for 5 minutes.</p>
<div class="acts">${btn('Open in Telegram', { kind: 'primary', icon: 'ext' })}${btn('Show QR code', { icon: 'qr', kind: 'quiet' })}</div>
<p class="live" role="status">${ic('spin', 'spin')}<span>Waiting for /start · 4:52 left</span></p></div></li>
</ol>`, `${btn('Disconnect bot', { kind: 'danger' })}${btn('Done', { href: 'settings-connections.html' })}`);

const field = (label, ctl, help = '') => `<label class="field"><span class="field__label">${label}</span>${ctl}${help ? `<span class="field__help">${help}</span>` : ''}</label>`;
const seg = (label, items, on) => `<div class="seg" role="group" aria-label="${label}">${items.map((i) => `<a href="#"${i === on ? ' aria-current="true"' : ''}>${i}</a>`).join('')}</div>`;
const chips = (items) => `<span class="chips">${items.map((i) => `<span class="chip">${i}${ic('x', 'ic--xs')}</span>`).join('')}<button class="chip chip--line" type="button">${ic('plus', 'ic--xs')}Add</button></span>`;

const add = (oauth = true) => dialog('Add custom MCP', 'plug', `<div class="stack">
${field('Name', '<input class="input" value="kb" aria-describedby="n-h">', 'How workers see its tools: kb__search, kb__capture.')}
${field('Service', '<input class="input" value="notes">', 'What it reaches. Writes to one service can be routed through another connection.')}
<div class="field"><span class="field__label">Transport</span>${seg('Transport', ['Remote (HTTP)', 'Local command'], 'Remote (HTTP)')}</div>
${field('Server URL', '<input class="input" value="https://kb.example.com/mcp">')}
<div class="field"><span class="field__label">Sign-in</span>${seg('Sign-in', ['None', 'Token', 'Headers', 'OAuth'], oauth ? 'OAuth' : 'Headers')}
${oauth ? '<span class="field__help">After saving, you sign in at the server. Fleetmind registers itself and keeps the tokens in the vault.</span>'
    : `<div class="acts">${'<input class="input input--md" value="X-Api-Key" aria-label="Header name">'}${select('Vault secret', ['NOTES_KEY', 'New secret…'])}${ibtn('x', 'Remove header', { cls: 'ibtn--plain' })}</div>${btn('Add a header', { icon: 'plus', kind: 'quiet' })}`}</div>
${field('Classification', select('Classification', ['personal', 'work', 'none']))}
<div class="field"><span class="field__label">Who may use it</span>
<span class="field__help">Nodes</span>${chips(['home-server', 'laptop'])}
<span class="field__help">Accounts</span>${chips(['personal-account'])}
<span class="field__help">Projects · empty means every project</span>${chips([])}</div>
<div class="field"><span class="field__label">What it writes</span>${select('Brands output', ['Unknown: treat as labelled', 'Writes as me, no label', 'Adds an app label'])}</div>
</div>`, `${btn('Cancel', { href: 'settings-connections.html', kind: 'quiet' })}${btn(oauth ? 'Save and sign in' : 'Save and test', { kind: 'primary', href: oauth ? 'settings-connections-signin.html' : 'settings-connections-tools.html' })}`);

const signin = dialog('Sign in to kb', 'book', `<ol class="stepper">
<li class="is-done"><div><b>Server found</b><p class="small muted">Authorization by auth.kb.example.com · Fleetmind registered as a client</p></div></li>
<li><div><b>Approve access in the window that opened</b><p class="small muted">The link works once, for 10 minutes. You come back here when you approve.</p>
<div class="acts">${btn('Open sign-in again', { icon: 'ext' })}</div>
<p class="live" role="status">${ic('spin', 'spin')}<span>Waiting for the server</span></p></div></li>
<li><div><b>Choose what its tools may do</b></div></li>
</ol>`, `${btn('Cancel', { href: 'settings-connections.html', kind: 'quiet' })}`);

const T = [
  ['search', 'Searches notes.', 'Read', true],
  ['read_note', 'Opens one note.', 'Read', true],
  ['list_projects', 'Lists projects.', 'Read', true],
  ['capture', 'Adds a note to the inbox.', 'Write', false],
  ['update_note', 'Changes a note.', 'Write', false],
  ['delete_note', 'Deletes a note.', 'Blocked', false],
  ['export_all', 'Exports every note.', 'Blocked', false],
];
const toolsPage = `${banner({ kind: 'ok', icon: 'check', title: 'Connected to kb', body: 'The server lists 7 tools. Pick what workers may do with each; anything new it adds later starts blocked.', action: btn('Test again', { icon: 'refresh', kind: 'quiet' }) })}
${h('Tools of kb', '5 allowed')}
<ul class="list card card--flush">${T.map(([n, d, a, ro]) => `<li>${av('bolt', { size: 'sm' })}<span class="list__b"><span class="list__t"><code>${n}</code>${ro ? ` ${tag('Server: read only')}` : ''}</span><span class="list__s">${d}</span></span><span class="list__e">${seg(`What ${n} may do`, ['Read', 'Write', 'Blocked'], a)}</span></li>`).join('')}</ul>
<p class="small muted">Read tools run as they are. Write tools pass the attribution check before anything goes out. Blocked tools are not offered to workers at all.</p>
<div class="acts">${btn('Save', { kind: 'primary', href: 'settings-connections.html' })}${btn('Remove connection', { kind: 'danger' })}</div>`;

const mk = (file, name, purpose, title, inner, after = '') => ({ file, group: G, name, purpose, html: shell({ ...view(title, inner), after }) });

export default [
  mk('settings-connections.html', 'Connections', 'Chat surfaces and tool connections as one list with their state: Telegram, web, built-in connectors and custom MCP servers, with Add custom MCP.', 'Connections', connections()),
  mk('settings-connections-empty.html', 'Connections, Telegram not connected', 'No bot yet: Connect Telegram is the first action on the page.', 'Connections', connections('', false)),
  mk('settings-connections-telegram.html', 'Connect Telegram', 'Step 1 and 2: create the bot in BotFather with a suggested name, then paste the token or forward BotFather’s message.', 'Connections', connections('', false), telegram),
  mk('settings-connections-telegram-done.html', 'Connect Telegram, pair', 'The bot is set up automatically; one tap on Open in Telegram pairs your chat.', 'Connections', connections(), telegramDone),
  mk('settings-connections-add.html', 'Add custom MCP', 'Name, transport (remote URL or local command), sign-in (token, headers from the vault, or OAuth), classification and who may use it.', 'Connections', connections(), add(true)),
  mk('settings-connections-add-headers.html', 'Add custom MCP, headers', 'The same form for a server that wants an API key in a header: the value is a vault secret, never typed here.', 'Connections', connections(), add(false)),
  mk('settings-connections-signin.html', 'Custom MCP, OAuth sign-in', 'After saving, the browser goes to the server’s sign-in; this waits until it comes back.', 'Connections', connections(), signin),
  mk('settings-connections-tools.html', 'Custom MCP, tools', 'Test connection lists the server’s tools; each is Read, Write (checked before it goes out) or Blocked.', 'kb', toolsPage),
];
