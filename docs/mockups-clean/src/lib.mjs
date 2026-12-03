// Shared shell, components and sample data for the static mockups.
// Plain template strings, no dependencies. Run `node docs/mockups/src/build.mjs`.

import { readFileSync, readdirSync } from 'node:fs';

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- icons (own drawings, 20 x 20 grid, stroked with currentColor) ----------

const F = 'fill="currentColor" stroke="none"';
// The brand symbol (small-size cut), on its own 256 grid. Ink takes the text colour, the mind --mark-dot.
const MARK = '<path fill="currentColor" stroke="none" d="M90.06 128L23.03 195.03A24 24 0 1 0 56.97 228.97L140.97 144.97A24 24 0 0 0 140.97 111.03L56.97 27.03A24 24 0 1 0 23.03 60.97L90.06 128Z"/><circle cx="216" cy="128" r="34" stroke="none" style="fill: var(--mark-dot, currentColor)"/>';
const ICONS = {
  mark: MARK,
  chat: '<path d="M4 4.5h12A1.5 1.5 0 0 1 17.5 6v6.5A1.5 1.5 0 0 1 16 14H9l-3.5 3v-3H4a1.5 1.5 0 0 1-1.5-1.5V6A1.5 1.5 0 0 1 4 4.5Z"/>',
  folder: '<path d="M2.5 6A1.5 1.5 0 0 1 4 4.5h3.2l1.6 2H16A1.5 1.5 0 0 1 17.5 8v6.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5Z"/>',
  fleet: '<rect x="7" y="2.5" width="6" height="4.5" rx="1.2"/><rect x="2" y="13" width="6" height="4.5" rx="1.2"/><rect x="12" y="13" width="6" height="4.5" rx="1.2"/><path d="M10 7v3M5 13v-1.5A1.5 1.5 0 0 1 6.5 10h7a1.5 1.5 0 0 1 1.5 1.5V13"/>',
  box: '<path d="M3 6.5 10 3l7 3.5v7L10 17l-7-3.5Z"/><path d="M3 6.5 10 10l7-3.5M10 10v7"/>',
  audit: '<rect x="4" y="3" width="12" height="14" rx="1.5"/><path d="M7 7.5h6M7 10.5h6M7 13.5h3.5"/>',
  sliders: '<path d="M3 6.5h6.5M14.5 6.5H17M3 13.5h2.5M10.5 13.5H17"/><circle cx="12" cy="6.5" r="2.2"/><circle cx="8" cy="13.5" r="2.2"/>',
  shield: '<path d="M10 2.5 4 4.8v4.6c0 3.7 2.5 6.6 6 8.1 3.5-1.5 6-4.4 6-8.1V4.8Z"/>',
  'shield-alert': '<path d="M10 2.5 4 4.8v4.6c0 3.7 2.5 6.6 6 8.1 3.5-1.5 6-4.4 6-8.1V4.8Z"/><path d="M10 6.8v3.6M10 13.2v.1"/>',
  search: '<circle cx="9" cy="9" r="5.5"/><path d="m13.2 13.2 3.8 3.8"/>',
  filter: '<path d="M3.5 4.5h13l-5 6v4.5l-3 1.5v-6Z"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  more: `<circle cx="4.5" cy="10" r="1.3" ${F}/><circle cx="10" cy="10" r="1.3" ${F}/><circle cx="15.5" cy="10" r="1.3" ${F}/>`,
  'chev-down': '<path d="m5.5 8 4.5 4.5L14.5 8"/>',
  'chev-right': '<path d="m8 5.5 4.5 4.5L8 14.5"/>',
  'chev-left': '<path d="M12 5.5 7.5 10l4.5 4.5"/>',
  panel: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M8 4v12"/>',
  'panel-right': '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M12 4v12"/>',
  send: '<path d="M10 16V4.5M5 9.5l5-5 5 5"/>',
  spark: '<path d="M9 3c.5 3.7 1.8 5 5.5 5.5-3.7.5-5 1.8-5.5 5.5-.5-3.7-1.8-5-5.5-5.5C7.2 8 8.5 6.7 9 3Z"/><path d="M15.5 13v3.5M13.75 14.75h3.5"/>',
  file: '<path d="M6 2.8h5.5L15.5 7v9a1.2 1.2 0 0 1-1.2 1.2H6A1.2 1.2 0 0 1 4.8 16V4A1.2 1.2 0 0 1 6 2.8Z"/><path d="M11.5 2.8V7h4M7.5 10.5h5M7.5 13.5h5"/>',
  download: '<path d="M10 3.5v9M6 9l4 4 4-4M4 16.5h12"/>',
  check: '<path d="m4.5 10.5 3.5 3.5 7.5-8"/>',
  x: '<path d="m5.5 5.5 9 9M14.5 5.5l-9 9"/>',
  clock: '<circle cx="10" cy="10" r="7"/><path d="M10 6v4.2l2.8 1.6"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.8"/>',
  pause: '<path d="M7.5 5v10M12.5 5v10"/>',
  spin: '<path d="M10 3.5a6.5 6.5 0 1 0 6.5 6.5"/>',
  bang: '<path d="M10 4.5v6.5M10 14.8v.2"/>',
  refresh: '<path d="M16 10a6 6 0 1 1-1.8-4.3"/><path d="M16 3.5v3.3h-3.3"/>',
  server: '<rect x="3" y="3.5" width="14" height="5.5" rx="1.5"/><rect x="3" y="11" width="14" height="5.5" rx="1.5"/><path d="M6 6.25h.1M6 13.75h.1M9.5 6.25H14M9.5 13.75H14"/>',
  desktop: '<rect x="2.5" y="3.5" width="15" height="10" rx="1.5"/><path d="M7 17h6M10 13.5V17"/>',
  laptop: '<path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h8a1.5 1.5 0 0 1 1.5 1.5V12h-11Z"/><path d="M2.5 15.5h15l-1.2-3.5H3.7Z"/>',
  disk: '<ellipse cx="10" cy="5.5" rx="6.5" ry="2.5"/><path d="M3.5 5.5v9c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-9M3.5 10c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5"/>',
  key: '<circle cx="6.5" cy="13.5" r="3"/><path d="m8.7 11.3 7.3-7.3M13.5 6.5l2 2M11.3 8.7l1.5 1.5"/>',
  lock: '<rect x="4.5" y="9" width="11" height="8" rx="1.8"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9"/>',
  globe: '<circle cx="10" cy="10" r="7"/><path d="M3 10h14M10 3c2.2 2 3.2 4.3 3.2 7s-1 5-3.2 7c-2.2-2-3.2-4.3-3.2-7S7.8 5 10 3Z"/>',
  user: '<circle cx="10" cy="7" r="3.2"/><path d="M4 17c.6-3.2 3-5 6-5s5.4 1.8 6 5"/>',
  ext: '<path d="M11.5 4.5h4v4M15.5 4.5 9 11M8 5.5H5.5A1.5 1.5 0 0 0 4 7v7.5A1.5 1.5 0 0 0 5.5 16H13a1.5 1.5 0 0 0 1.5-1.5V12"/>',
  loop: '<path d="M4 9a6 6 0 0 1 10.5-3.2M16 11a6 6 0 0 1-10.5 3.2"/><path d="M14.8 2.6v3.2h-3.2M5.2 17.4v-3.2h3.2"/>',
  term: '<rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="m6 8 2.5 2L6 12M10.5 12.5H14"/>',
  alert: '<path d="M10 3 2.5 16.5h15Z"/><path d="M10 8.5V12M10 14.3v.1"/>',
  info: '<circle cx="10" cy="10" r="7"/><path d="M10 9.2V14M10 6.4v.1"/>',
  copy: '<rect x="7" y="7" width="9.5" height="9.5" rx="1.8"/><path d="M13 7V5.3a1.8 1.8 0 0 0-1.8-1.8H5.3a1.8 1.8 0 0 0-1.8 1.8v5.9A1.8 1.8 0 0 0 5.3 13H7"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="15" r="2"/><circle cx="14" cy="7.5" r="2"/><path d="M6 7v6M14 9.5c0 2.3-2 3-4.5 3.2-1.6.1-3 .4-3.5 1.3"/>',
  plug: '<path d="M7.5 3v4M12.5 3v4M5.5 7h9v3a4.5 4.5 0 0 1-9 0ZM10 14.5V17"/>',
  bell: '<path d="M5 14V9a5 5 0 0 1 10 0v5l1.5 1.5h-13Z"/><path d="M8.5 17.5h3"/>',
  'eye-off': '<path d="M3 3l14 14M8.3 5.3A7.4 7.4 0 0 1 10 5c4 0 6.5 3.4 7.5 5-.5.9-1.4 2-2.5 3M12.6 14.5A7 7 0 0 1 10 15c-4 0-6.5-3.4-7.5-5 .6-1 1.7-2.4 3.1-3.4"/><path d="M8.2 8.3a2.5 2.5 0 0 0 3.5 3.5"/>',
  eye: '<path d="M2.5 10C3.8 7.6 6.3 5 10 5s6.2 2.6 7.5 5c-1.3 2.4-3.8 5-7.5 5s-6.2-2.6-7.5-5Z"/><circle cx="10" cy="10" r="2.4"/>',
  offline: '<path d="M3 3l14 14M5.5 11a6.5 6.5 0 0 1 2.3-1.6M14.5 11a6.5 6.5 0 0 0-2.7-1.8M7.8 13.6a3.2 3.2 0 0 1 4.4 0M10 16.2h.1M2.8 8a10.5 10.5 0 0 1 2.5-1.8M17.2 8A10.5 10.5 0 0 0 9 5.1"/>',
  edit: '<path d="m4 16 .7-3.3 8.8-8.8a1.6 1.6 0 0 1 2.3 0l.3.3a1.6 1.6 0 0 1 0 2.3l-8.8 8.8Z"/><path d="m12.3 5.1 2.6 2.6"/>',
  cpu: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.8"/><path d="M8 2.5v3M12 2.5v3M8 14.5v3M12 14.5v3M2.5 8h3M2.5 12h3M14.5 8h3M14.5 12h3"/>',
  pin: '<path d="M10 17.5v-5.5M6.5 3h7l-.8 5 2.3 4H5l2.3-4Z"/>',
  cursor: '<path d="M5 3.5 15.5 9l-4.6 1.4L9.5 15Z"/>',
  logout: '<path d="M8 3.5H5.5A1.5 1.5 0 0 0 4 5v10a1.5 1.5 0 0 0 1.5 1.5H8M12.5 6.5 16 10l-3.5 3.5M16 10H8"/>',
  help: '<circle cx="10" cy="10" r="7"/><path d="M7.9 8a2.2 2.2 0 1 1 3.1 2c-.7.4-1 .9-1 1.6M10 14.2v.1"/>',
  inbox: '<path d="M3 11.5 5 4.5h10l2 7v3.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M3 11.5h4l1 2h4l1-2h4"/>',
  bolt: '<path d="M11 2.5 4.5 11H10l-1 6.5L15.5 9H10Z"/>',
  plane: '<path d="M17 3 2.8 9.2l5.4 1.8L15 5.5l-5.2 6.8.3 5.2 2.9-3.6 3.2 2.3Z"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H16v12H5.5A1.5 1.5 0 0 0 4 16.5Z"/><path d="M4 16.5A1.5 1.5 0 0 0 5.5 18H16v-3M7.5 7h5"/>',
};

export const SPRITE = `<svg class="sprite" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">${Object.entries(ICONS).map(([k, v]) => `<symbol id="i-${k}" viewBox="${k === 'mark' ? '0 0 256 256' : '0 0 20 20'}">${v}</symbol>`).join('')}</svg>`;

export const ic = (name, cls = '') => {
  if (!ICONS[name]) throw new Error(`unknown icon: ${name}`);
  return `<svg class="ic${cls ? ` ${cls}` : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;
};

/** The horizontal lockup from the brand files, inline so its colours follow the theme (see .lockup in style.css). */
export const LOCKUP = readFileSync(new URL('../logo-horizontal.svg', import.meta.url), 'utf8')
  .replace(/<\?xml[^>]*>\s*/, '').replace(/<title>[^<]*<\/title>/, '').replace('<svg ', '<svg class="lockup" ');

// ---------- sample data: one generic fleet, told the same way on every screen ----------

export const NODES = [
  { id: 'home-server', accent: 'a-violet', icon: 'server', online: true, strip: '2 workers', os: 'Linux', policy: 'personal', tier: 'edit', account: 'personal-account' },
  { id: 'work-pc', accent: 'a-orange', icon: 'desktop', online: true, strip: '1 worker', os: 'macOS', policy: 'single-account', tier: 'strict', account: 'work-account' },
  { id: 'nas', accent: 'a-teal', icon: 'disk', online: true, strip: '1 worker', os: 'Linux', policy: 'personal', tier: 'strict', account: 'personal-account' },
  { id: 'laptop', accent: 'a-rose', icon: 'laptop', online: false, strip: 'Offline', os: 'macOS', policy: 'personal', tier: 'edit', account: 'personal-account' },
];
export const node = (id) => NODES.find((n) => n.id === id);

export const PROJECTS = [
  { id: 'billing-api', repo: 'git.example.com/acme/billing-api', cls: 'personal', nodes: ['home-server', 'nas'], accounts: ['personal-account'], sum: '1 running · 1 waiting on you' },
  { id: 'docs-site', repo: 'git.example.com/acme/docs-site', cls: 'personal', nodes: [], accounts: [], sum: '1 running' },
  { id: 'reporting', repo: 'git.example.com/work/reporting', cls: 'work', nodes: ['work-pc'], accounts: ['work-account'], sum: '1 waiting on you' },
];

export const STATE = { run: 'Running', wait: 'Waiting on you', ok: 'Done', bad: 'Failed', off: 'Stopped' };
const STATE_IC = { run: 'spin', wait: 'bang', ok: 'check', bad: 'x', off: 'stop' };

export const TASKS = [
  { id: 'dates', model: 'opus', effort: 'high', title: 'Fix the failing date tests', project: 'billing-api', node: 'home-server', account: 'personal-account', state: 'run', time: '14:35', last: 'Running the full suite again: 158 of 216 tests.' },
  { id: 'csv', model: 'sonnet', effort: 'medium', title: 'Add CSV export to invoices', project: 'billing-api', node: 'home-server', account: 'personal-account', state: 'wait', time: '14:30', last: 'Asks for a secret: NPM_TOKEN for 1 hour.', unread: true, via: 'telegram' },
  { id: 'http', model: 'sonnet', effort: 'medium', title: 'Upgrade the HTTP client', project: 'billing-api', node: 'nas', account: 'personal-account', state: 'ok', time: 'Sun', last: 'Opened pull request 482. All checks pass.' },
  { id: 'links', model: 'haiku', effort: 'low', title: 'Fix broken links in the guide', project: 'docs-site', node: 'nas', account: 'personal-account', state: 'run', time: '14:12', last: 'Checked 212 of 340 links, 9 broken so far.' },
  { id: 'install', model: 'opus', effort: 'medium', title: 'Rewrite the install guide', project: 'docs-site', node: 'home-server', account: 'personal-account', state: 'ok', time: 'Sat', last: 'Merged. The handoff lists two open questions.' },
  { id: 'export', model: 'sonnet', effort: 'high', title: 'Review the invoice export script', project: 'reporting', node: 'work-pc', account: 'work-account', state: 'wait', time: '14:14', last: 'Proposes to allow registry.example.org on work-pc.', unread: true },
  { id: 'disk', model: 'haiku', effort: 'low', title: 'Free up disk space on nas', project: null, node: 'nas', account: 'personal-account', state: 'ok', time: '11:02', last: 'Removed 14 GB of old build caches.', via: 'telegram' },
  { id: 'backup', model: 'sonnet', effort: 'low', title: 'Check last night’s backup', project: null, node: 'laptop', account: 'personal-account', state: 'bad', time: 'Sun', last: 'The node went offline mid-task.' },
];
export const task = (id) => TASKS.find((t) => t.id === id);

/** Models an account can run. The menu in a chat header lists them; a node policy or an account can leave some out. */
export const MODELS = { opus: { name: 'Opus 5.5', short: 'Opus', sub: 'Most capable · slower' }, sonnet: { name: 'Sonnet 5.5', short: 'Sonnet', sub: 'Balanced' }, haiku: { name: 'Haiku 5.5', short: 'Haiku', sub: 'Fastest · cheapest' } };
export const EFFORTS = ['low', 'medium', 'high', 'max'];
export const modelTxt = (m, e) => `${MODELS[m].name} · ${e}`;
/** The model and effort as an inline label, like via() for the surface. */
export const mdl = (m, e, { short = false } = {}) => `<span class="via">${ic('cpu', 'ic--xs')}${short ? MODELS[m].short : modelTxt(m, e)}</span>`;
/**
 * Subscription usage per provider account, summed over every node signed in to it.
 * Each window: [name, percent used, reset short, reset long]. The adapter reads them (Claude Code's usage
 * output, rate-limit headers); an account whose provider reports none has no windows: unknown.
 */
export const USAGE = [
  { id: 'personal-account', label: 'Claude · personal', href: 'account-usage.html', windows: [['Session', 38, '16:40', 'today 16:40, in 2 h 5 min'], ['Weekly', 42, 'Fri', 'Fri 09:00, in 3 days']] },
  { id: 'work-account', label: 'Claude · work', href: 'account-usage-limit.html', windows: [['Session', 93, '15:20', 'today 15:20, in 45 min'], ['Weekly', 78, 'Mon', 'Mon 09:00, in 6 days']] },
  { id: 'ci-api-key', label: 'API key · ci', href: 'account-usage-unknown.html', windows: [] },
];
/** Calm until close to a limit: teal below 75 %, amber from 75 %, red from 90 %. */
export const level = (pct) => (pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : 'ok');
export const ubar = (pct, label) => `<progress class="ubar ubar--${level(pct)}" value="${pct}" max="100" aria-label="${esc(label)}">${pct}%</progress>`;

/** The sidebar footer: one line per account, the tightest window first. Opens the account usage page. */
export function usage(current = '', where = 'side') {
  const one = (u) => {
    if (!u.windows.length) return `<a class="use" href="${u.href}"${cur(current === u.id)}><span class="use__top"><span class="clip">${u.label}</span><span class="use__pct">?</span></span><span class="ubar ubar--none" aria-hidden="true"></span><span class="use__sub clip">Usage unknown · not reported</span></a>`;
    const [top, ...rest] = [...u.windows].sort((a, b) => b[1] - a[1]);
    const lv = level(top[1]);
    return `<a class="use" href="${u.href}"${cur(current === u.id)}><span class="use__top"><span class="clip">${u.label}</span><span class="use__pct use__pct--${lv}">${top[1]}% ${top[0].toLowerCase()}${lv === 'ok' ? '' : '<span class="sr">, near the limit</span>'}</span></span>${ubar(top[1], `${u.label}, ${top[0].toLowerCase()} window`)}<span class="use__sub clip">Resets ${top[2]}${rest.map((w) => ` · ${w[0].toLowerCase()} ${w[1]}%`).join('')}</span></a>`;
  };
  // Collapsed to one row by default; the dot and percent follow the tightest window of any account.
  const [acct, win] = USAGE.flatMap((u) => u.windows.map((w) => [u, w])).sort((a, b) => b[1][1] - a[1][1])[0];
  const lv = level(win[1]);
  const id = `usage-${where}`;
  return `<div class="usage"><button class="usage__sum" type="button" aria-expanded="false" aria-controls="${id}"><span class="usage__dot usage__dot--${lv}" aria-hidden="true"></span><span>Usage</span><span class="use__pct use__pct--${lv}">${win[1]}%<span class="sr"> used, highest: ${acct.label}, ${win[0].toLowerCase()} window${lv === 'ok' ? '' : ', near the limit'}</span></span><span class="usage__who clip" aria-hidden="true">${acct.label.split(' · ').pop()}</span>${ic('chev-down', 'ic--sm')}</button>
<nav class="usage__list" id="${id}" aria-label="Subscription usage" hidden>${USAGE.map(one).join('')}</nav></div>`;
}
/** Opens and closes every usage meter on the page together and remembers the choice. */
const USAGE_JS = `<script>(() => {
  const K = 'fm-usage-open';
  let open = false;
  try { open = localStorage.getItem(K) === '1'; } catch {}
  const set = (v) => { open = v; for (const b of document.querySelectorAll('.usage__sum')) { b.setAttribute('aria-expanded', String(v)); document.getElementById(b.getAttribute('aria-controls')).hidden = !v; } };
  set(open);
  document.addEventListener('click', (e) => { if (!e.target.closest('.usage__sum')) return; set(!open); try { localStorage.setItem(K, open ? '1' : '0'); } catch {} });
})();</script>`;
export const TASK_HREF = 'chat-task.html';
export const NODE_HREF = 'chat-node.html';

// ---------- small pieces ----------

/** Avatar tile. kind: 'master', a node id, 'project', or an icon name with opts.accent. */
export function av(kind, { size = '', state = '', dot = false, cls = '' } = {}) {
  const n = node(kind);
  const sz = size ? ` av--${size}` : '';
  // The task state is said in words next to the avatar, so the avatar no longer carries it.
  const st = '';
  if (kind === 'master') return `<span class="av${sz} av--master ${cls}">${ic('mark')}</span>`;
  if (kind === 'project') return `<span class="av${sz} av--off ${cls}">${ic('folder')}</span>`;
  if (n) {
    const d = dot ? `<span class="av__dot${n.online ? '' : ' av__dot--off'}" aria-hidden="true"></span>` : '';
    return `<span class="av${sz} av--node${n.online ? '' : ' av--off'} ${cls}">${ic(n.icon)}${st}${d}</span>`;
  }
  return `<span class="av${sz} av--off ${cls}">${ic(kind)}${st}</span>`;
}

export const badge = (state, text = STATE[state]) => `<span class="badge badge--${state}"><span class="sdot sdot--${state}" aria-hidden="true"></span>${text}</span>`;
export const dot = (kind, text) => `<span class="dot dot--${kind}" aria-hidden="true"></span>${text ? ` ${text}` : ''}`;
export const chip = (inner, cls = '') => `<span class="chip ${cls}">${inner}</span>`;
export const tag = (text, kind = '') => `<span class="tag${kind ? ` tag--${kind}` : ''}">${kind === 'sens' ? ic('shield') : ''}${text}</span>`;
export const btn = (text, { href, kind = '', icon = '', attrs = '' } = {}) => {
  const cls = `btn${kind ? ` btn--${kind.split(' ').join(' btn--')}` : ''}`;
  const inner = `${icon ? ic(icon, 'ic--sm') : ''}${text}`;
  return href ? `<a class="${cls}" href="${href}" ${attrs}>${inner}</a>` : `<button class="${cls}" type="button" ${attrs}>${inner}</button>`;
};
export const ibtn = (icon, label, { href, cls = '', attrs = '' } = {}) => href
  ? `<a class="ibtn ${cls}" href="${href}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${ic(icon)}</a>`
  : `<button class="ibtn ${cls}" type="button" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${ic(icon)}</button>`;

/** Where a chat or message came from: the web app or a chat surface. */
export const via = (surface) => surface === 'telegram' ? `<span class="via">${ic('plane', 'ic--xs')}Telegram</span>` : `<span class="via">${ic('globe', 'ic--xs')}Web</span>`;

export const kv = (pairs) => `<dl class="kv">${pairs.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
export const meter = (label, value, pct, { high = false } = {}) => `<div class="meter"><div class="meter__top"><span>${label}</span><b class="num">${value}</b></div><progress value="${pct}" max="100" aria-label="${esc(label)}"${high ? ' class="is-high"' : ''}>${pct}%</progress></div>`;
export const empty = ({ icon, title, body, extra = '' }) => `<div class="empty"><span class="empty__ic">${ic(icon)}</span><h2>${title}</h2><p>${body}</p>${extra}</div>`;
export const banner = ({ kind = '', icon = 'info', title, body = '', action = '' }) => `<div class="banner${kind ? ` banner--${kind}` : ''}" role="${kind === 'bad' ? 'alert' : 'status'}">${ic(icon)}<div><p class="banner__t">${title}</p>${body ? `<p>${body}</p>` : ''}</div>${action || '<span></span>'}</div>`;
export const select = (label, options, selected = options[0], attrs = '') => `<span class="select"><select aria-label="${esc(label)}" ${attrs}>${options.map((o) => `<option${o === selected ? ' selected' : ''}>${o}</option>`).join('')}</select>${ic('chev-down', 'ic--sm')}</span>`;
export const toggle = (label, on = false, attrs = '') => `<input class="switch" type="checkbox" role="switch" aria-label="${esc(label)}"${on ? ' checked' : ''} ${attrs}>`;
export const sec = (title, inner, aside = '') => `<section class="sec"><div class="sec__head"><h2>${title}</h2>${aside ? `<span class="sec__aside">${aside}</span>` : ''}</div>${inner}</section>`;

/** One settings row: label, key, description on the left; control and where the value comes from on the right. */
export const setRow = ({ label, key = '', desc = '', ctl = '', src = '', tags = '', err = '' }) => `<div class="set"><div class="set__l"><span class="set__label">${label}${tags}</span>${key ? `<code class="set__key">${key}</code>` : ''}${desc ? `<p class="set__desc">${desc}</p>` : ''}</div><div class="set__ctl">${ctl}${src ? `<span class="set__src">${src}</span>` : ''}</div>${err ? `<p class="field__err set__err">${ic('alert', 'ic--sm')}${err}</p>` : ''}</div>`;

// ---------- shell ----------

const EXTRA_CSS = readdirSync(new URL('../', import.meta.url)).filter((f) => /^x-.*\.css$/.test(f)).sort().map((f) => `\n<link rel="stylesheet" href="${f}">`).join('');

const RAIL = [
  ['chat', 'Chats', 'chat.html', 'chat'],
  ['projects', 'Projects', 'projects.html', 'folder'],
  ['fleet', 'Fleet', 'fleet.html', 'fleet'],
  ['artifacts', 'Artifacts', 'artifacts.html', 'box'],
  ['audit', 'Audit', 'audit.html', 'audit'],
];
const WAITING = 3;
const cur = (on) => (on ? ' aria-current="page"' : '');

function rail(active) {
  return `<nav class="rail" aria-label="Sections">
<a class="av av--sm av--mark rail__mark" href="chat.html" aria-label="Fleetmind, main chat">${ic('mark')}</a>
${RAIL.map(([id, label, href, icon]) => `<a class="rail__item" href="${href}"${cur(active === id)}><span class="rail__ic">${ic(icon)}</span>${label}</a>`).join('\n')}
<span class="rail__gap"></span>
<a class="rail__item" href="chat-approvals.html"${cur(active === 'waiting')}><span class="rail__ic">${ic('shield-alert')}</span>Waiting<span class="count count--wait">${WAITING}<span class="sr"> requests wait for you</span></span></a>
<a class="rail__item" href="settings.html"${cur(active === 'settings')}><span class="rail__ic">${ic('sliders')}</span>Settings</a>
</nav>`;
}

function drawer(active, open) {
  return `<nav class="drawer${open ? ' is-open' : ''}" id="drawer" popover aria-label="Sections">
<div class="drawer__head"><span class="av av--mark">${ic('mark')}</span><div><p class="drawer__name">Fleetmind</p><p class="drawer__sub">${dot('ok')} Conductor online · 4 nodes</p></div>${ibtn('sliders', 'Settings', { href: 'settings.html' })}</div>
<div class="drawer__nav">
${RAIL.map(([id, label, href, icon]) => `<a href="${id === 'chat' ? 'chats.html' : href}"${cur(active === id)}>${ic(icon)}${label}</a>`).join('\n')}
<a href="chat-approvals.html"${cur(active === 'waiting')}>${ic('shield-alert')}Waiting on you<span class="count count--wait">${WAITING}</span></a>
<a href="settings.html"${cur(active === 'settings')}>${ic('sliders')}Settings</a>
</div>
<span class="drawer__gap"></span>
${usage('', 'drawer')}
<a class="drawer__me" href="settings-security.html"><span class="av av--sm av--off">${ic('user')}</span><span class="list__b"><span class="list__t">Operator</span><span class="list__s">Signed in on this device</span></span>${ic('chev-right')}</a>
</nav>`;
}

const menuBtn = `<button class="ibtn only-phone" type="button" popovertarget="drawer" aria-label="Open the menu">${ic('panel')}</button>`;

function row(t, active) {
  return `<a class="row" href="${TASK_HREF}"${cur(active === `task:${t.id}`)}>${av(t.node, { state: t.state })}<span class="row__b"><span class="row__top">${t.unread ? '<span class="row__unread"><span class="sr">Unread. </span></span>' : ''}<span class="row__title clip">${t.title}</span><span class="row__time">${t.time}</span></span><span class="row__sub clip"><span class="sdot sdot--${t.state}" aria-hidden="true"></span>${STATE[t.state]}${t.via ? ` · ${via(t.via)}` : ''} · ${t.node} · ${mdl(t.model, t.effort, { short: true })}</span><span class="row__last clip">${t.last}</span></span></a>`;
}

const skelRow = `<div class="row" aria-hidden="true"><span class="skel skel--on-bg skel--av"></span><span class="stack stack--sm"><span class="skel skel--on-bg w-60"></span><span class="skel skel--on-bg w-40"></span><span class="skel skel--on-bg w-80"></span></span></div>`;

function scopeMenu(scope) {
  return `<div class="menu menu--start">
<p class="menu__label">Show chats from</p>
<a class="menu__item" href="chat.html"${cur(!scope)}>${av('fleet', { size: 'sm' })}<span class="menu__b"><span class="menu__name">All projects</span><span class="menu__sub clip">2 running · 2 waiting on you</span></span>${scope ? '<span></span>' : ic('check')}</a>
${PROJECTS.map((p) => `<a class="menu__item" href="project.html"${cur(scope === p.id)}>${av('project', { size: 'sm' })}<span class="menu__b"><span class="menu__name clip">${p.id}</span><span class="menu__sub clip">${p.sum}</span></span>${scope === p.id ? ic('check') : '<span></span>'}</a>`).join('\n')}
<div class="menu__foot"><a class="link" href="projects.html">All projects</a><a class="link" href="projects.html">New project</a></div>
</div>`;
}

/** The chat list: project switcher, the master, nodes you can talk to, then task chats grouped by project. */
export function sidebar({ active = '', scope = '', state = 'ok', tab = 'all', switcherOpen = false } = {}) {
  const head = `<div class="side__head">
${menuBtn}<button class="ibtn only-desktop" type="button" aria-label="Collapse the chat list">${ic('panel')}</button>
<details class="scope"${switcherOpen ? ' open' : ''}><summary aria-label="Project: ${scope || 'all projects'}. Change">${scope ? av('project', { size: 'sm' }) : av('fleet', { size: 'sm' })}<span class="clip">${scope || 'All projects'}</span>${ic('chev-down', 'ic--sm')}</summary>${scopeMenu(scope)}</details>
${ibtn('edit', 'New chat', { href: 'chat-target.html' })}
</div>`;
  const tools = `<label class="search">${ic('search', 'ic--sm')}<span class="sr">Search chats, projects and nodes (Command K)</span><input type="search" placeholder="Chats, projects, nodes" aria-keyshortcuts="Meta+K Control+K"><kbd class="search__key only-desktop" aria-hidden="true">⌘K</kbd>${ic('filter', 'ic--sm')}</label>
<nav class="tabs" aria-label="Filter chats"><a href="chat.html"${cur(tab === 'all')}>All</a><a href="chat.html"${cur(tab === 'unread')}>Unread <span class="count">2</span></a><a href="chat-approvals.html"${cur(tab === 'waiting')}>Waiting <span class="count count--wait">2</span></a></nav>`;
  const foot = state === 'empty' ? '' : `<div class="side__foot">${usage()}</div>`;

  if (state === 'loading') {
    return `<aside class="side" aria-label="Chats" aria-busy="true">${head}<div class="side__scroll">${tools}<p class="sr" role="status">Loading chats</p>${skelRow.repeat(6)}</div>${foot}</aside>`;
  }

  const master = `<a class="row row--pin" href="chat.html"${cur(active === 'master')}>${av('master')}<span class="row__b"><span class="row__top"><span class="row__title clip">Master</span><span class="row__time">${state === 'empty' ? '' : '14:36'}</span></span><span class="row__sub clip">Main chat</span><span class="row__last clip">${state === 'empty' ? 'Say what you want done.' : '2 tasks running, 2 waiting on you.'}</span></span></a>`;

  if (state === 'empty') {
    return `<aside class="side" aria-label="Chats">${head}<div class="side__scroll">${tools}${master}
<div class="empty"><span class="empty__ic">${ic('fleet')}</span><h2>No nodes or tasks yet</h2><p>Enrol a machine, then ask the master for something. Its tasks show up here, grouped by project.</p>${btn('Add a node', { href: 'fleet-empty.html', kind: 'primary' })}</div></div>${foot}</aside>`;
  }

  const strip = `<nav class="strip" aria-label="Talk to a node">${NODES.map((n) => `<a href="${NODE_HREF}"${cur(active === `node:${n.id}`)}>${av(n.id, { size: 'lg', dot: true })}<span class="strip__name clip">${n.id}</span><span class="strip__sub clip">${n.strip}</span></a>`).join('')}</nav>`;

  const shown = TASKS.filter((t) => (tab === 'waiting' ? t.state === 'wait' : tab === 'unread' ? t.unread : true));
  const groups = [...PROJECTS.map((p) => p.id), null].filter((id) => !scope || id === scope).map((id) => {
    const items = shown.filter((t) => t.project === id);
    if (!items.length) return '';
    const waiting = items.filter((t) => t.state === 'wait').length;
    return `<details class="group" open><summary>${ic(id ? 'folder' : 'inbox')}<span class="clip">${id ?? 'No project'}</span>${ic('chev-down', 'group__chev')}${waiting ? `<span class="count count--wait">${waiting}<span class="sr"> waiting on you</span></span>` : ''}${id ? `<a class="group__more" href="project-history.html" aria-label="Task history of ${id}">${ic('clock')}</a><a class="group__more" href="project.html" aria-label="Open project ${id}">${ic('more')}</a>` : ''}</summary>
${items.map((t) => row(t, active)).join('\n')}
</details>`;
  }).join('\n');

  return `<aside class="side" aria-label="Chats">${head}<div class="side__scroll">${tools}${strip}${master}${groups}</div>${foot}</aside>`;
}

export const SETTINGS = [
  ['general', 'General', 'settings-general.html', 'sliders'],
  ['projects', 'Projects', 'settings-projects.html', 'folder'],
  ['nodes', 'Nodes', 'settings-nodes.html', 'fleet'],
  ['accounts', 'Accounts', 'settings-accounts.html', 'key'],
  ['surfaces', 'Chat surfaces', 'settings-surfaces.html', 'chat'],
  ['connectors', 'Connectors', 'settings-connectors.html', 'plug'],
  ['skills', 'Skills', 'settings-skills.html', 'bolt'],
  ['attribution', 'Omit AI attribution', 'settings-attribution.html', 'eye-off'],
  ['notifications', 'Notifications', 'settings-notifications.html', 'bell'],
  ['security', 'Security', 'settings-security.html', 'lock'],
];

/** Settings, one line each, so the search field can find a single setting as well as a section. */
export const SETTING_INDEX = [
  ['general', 'Default chat target', 'chat.defaultTarget'],
  ['general', 'Acknowledge within', 'chat.ackSeconds'],
  ['general', 'What tasks post to the main chat', 'notifications.level'],
  ['surfaces', 'Telegram bot', 'surfaces.telegram.bot'],
  ['surfaces', 'Allowed chats', 'surfaces.telegram.allowedChats'],
  ['surfaces', 'One topic per task', 'surfaces.telegram.topics'],
  ['skills', 'Enabled skills', 'skills.enabled'],
  ['security', 'Approvals', 'approvals.mode'],
];
const has = (text, q) => text.toLowerCase().includes(q.toLowerCase());
const mark = (text, q) => text.replace(new RegExp(`(${q})`, 'i'), '<mark>$1</mark>');

/** Settings replaces the chat list with its section menu. On a phone the menu is its own screen. q shows the menu filtered by the search field; account marks that account in the usage footer. */
export function settingsMenu(active = '', q = '', account = '') {
  const field = `<label class="search">${ic('search', 'ic--sm')}<span class="sr">Search settings</span><input type="search" placeholder="Search settings"${q ? ` value="${esc(q)}"` : ''}></label>`;
  const link = ([id, label, href, icon]) => `<a href="${href}"${cur(active === id)}>${ic(icon)}<span>${q ? mark(label, q) : label}</span>${ic('chev-right', 'ic--sm only-phone')}</a>`;
  const hits = q ? SETTING_INDEX.filter(([, label, key]) => has(label, q) || has(key, q)) : [];
  const nav = q
    ? `<p class="setnav__label">Sections</p><nav class="setnav" aria-label="Matching sections">${SETTINGS.filter(([, label]) => has(label, q)).map(link).join('\n')}</nav>
<p class="setnav__label">Settings</p><nav class="setnav" aria-label="Matching settings">${hits.map(([sid, label, key]) => { const s = SETTINGS.find((x) => x[0] === sid); return `<a class="setnav__hit" href="${s[2]}"><span class="setnav__b"><span>${mark(label, q)}</span><span class="setnav__in">${s[1]} · <code>${mark(key, q)}</code></span></span>${ic('chev-right', 'ic--sm')}</a>`; }).join('\n')}</nav>
<p class="setnav__label" role="status">${hits.length + SETTINGS.filter(([, label]) => has(label, q)).length} results for “${esc(q)}”</p>`
    : `<nav class="setnav" aria-label="Settings">\n${SETTINGS.map(link).join('\n')}\n</nav>`;
  return `<aside class="side" aria-label="Settings sections">
<div class="side__head">${menuBtn}${ibtn('chev-left', 'Back to chats', { href: 'chat.html', cls: 'only-desktop' })}<h2 class="side__title">Settings</h2></div>
<div class="side__scroll">${field}${nav}</div>
<div class="side__foot">${usage(account)}<p class="small muted">Settings are preferences inside policy. They never widen what a node or an account allows.</p></div>
</aside>`;
}

/**
 * One full page inside the app shell.
 * phone: 'main' shows the main column on a phone, 'list' shows the side column instead.
 */
export function shell({ title, accent = 'a-master', rail: railActive = '', side, phone = 'main', main, work = '', after = '', drawerOpen = false }) {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${esc(title)} · Fleetmind</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="palette.css">
<link rel="stylesheet" href="style.css">${EXTRA_CSS}
</head>
<body class="app" data-phone="${phone}">
<span id="dark" hidden></span><span id="light" hidden></span>
${SPRITE}
<a class="skip" href="#main">Skip to content</a>
${rail(railActive)}
${side}
<main id="main" class="main">
${main}
</main>
${work}
${drawer(railActive, drawerOpen)}
${after}
${USAGE_JS}
</body>
</html>
`;
}

/** A page outside the app shell (sign-in, the mockup index). */
export function doc({ title, body, cls = '' }) {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${esc(title)} · Fleetmind</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="palette.css">
<link rel="stylesheet" href="style.css">${EXTRA_CSS}
</head>
<body class="${cls}">
<span id="dark" hidden></span><span id="light" hidden></span>
${SPRITE}
${body}
</body>
</html>
`;
}

// ---------- top bars ----------

/** Top bar of a page beside the chat: menu button on a phone, a title pill, page actions. */
export function pageTop({ icon, title, sub = '', right = '', back = '' }) {
  const left = back ? ibtn('chev-left', 'Back', { href: back, cls: 'only-phone' }) : menuBtn;
  return `<header class="top"><div class="top__l">${left}</div><div class="hpill"><span class="av av--sm av--off">${ic(icon)}</span><h1 class="hpill__t"><span class="hpill__title clip">${title}</span>${sub ? `<span class="hpill__sub clip">${sub}</span>` : ''}</h1></div><div class="top__r">${right}</div></header>`;
}

export const TARGETS = {
  master: { av: () => av('master', { size: 'sm' }), title: 'Master', sub: 'Main chat · home-server · personal-account', accent: 'a-master', model: 'sonnet', effort: 'low', node: 'home-server', account: 'personal-account' },
  node: (id, sub) => ({ av: () => av(id, { size: 'sm', dot: true }), title: id, sub: sub ?? `Direct chat · ${node(id).account}`, accent: node(id).accent, model: 'sonnet', effort: 'medium', node: id, account: node(id).account }),
  task: (id) => { const t = task(id); return { av: () => av(t.node, { size: 'sm', state: t.state }), title: t.title, sub: `Task · ${t.project ?? 'no project'} · ${t.node} · ${t.account}`, accent: node(t.node).accent, model: t.model, effort: t.effort, node: t.node, account: t.account }; },
};

function targetMenu(current) {
  const item = (href, avatar, name, sub, { on = false, end = '', off = false } = {}) => off
    ? `<div class="menu__item" aria-disabled="true">${avatar}<span class="menu__b"><span class="menu__name clip">${name}</span><span class="menu__sub clip">${sub}</span></span><span></span></div>`
    : `<a class="menu__item" href="${href}"${cur(on)}>${avatar}<span class="menu__b"><span class="menu__name clip">${name}</span><span class="menu__sub clip">${sub}</span></span>${end || (on ? ic('check') : '<span></span>')}</a>`;
  const nodeSub = { 'home-server': 'Online · 2 workers · personal-account', 'work-pc': 'Online · 1 worker · work-account only', nas: 'Online · 1 worker · personal-account', laptop: 'Offline · last seen 2 h ago' };
  return `<div class="menu">
<p class="menu__label">Talk to</p>
${item('chat.html', av('master', { size: 'sm' }), 'Master', 'Main chat. Triage, status and every new task.', { on: current === 'Master', end: `<span class="acts">${tag('Default')}${current === 'Master' ? ic('check') : ''}</span>` })}
<p class="menu__label">A node, directly</p>
${NODES.map((n) => item(NODE_HREF, av(n.id, { size: 'sm', dot: true }), n.id, nodeSub[n.id], { on: current === n.id, off: !n.online })).join('\n')}
<p class="menu__label">A task in progress</p>
${TASKS.filter((t) => t.state === 'run' || t.state === 'wait').slice(0, 3).map((t) => item(TASK_HREF, av(t.node, { size: 'sm', state: t.state }), t.title, `${STATE[t.state]} · ${t.project} · ${t.node}`, { on: current === t.title })).join('\n')}
<div class="menu__foot"><span>Opens by default: Master</span><a class="link" href="settings-general.html">Change</a></div>
</div>`;
}

/** Model and effort for the next turn. Models the policy leaves out are listed, greyed, with the reason. */
function modelPick(t, open) {
  const item = (id, { off = '' } = {}) => off
    ? `<div class="menu__item" aria-disabled="true">${av('cpu', { size: 'sm' })}<span class="menu__b"><span class="menu__name">${MODELS[id].name}</span><span class="menu__sub clip">${off}</span></span>${ic('lock', 'ic--sm')}</div>`
    : `<a class="menu__item" href="#"${cur(t.model === id)}>${av('cpu', { size: 'sm' })}<span class="menu__b"><span class="menu__name">${MODELS[id].name}</span><span class="menu__sub clip">${MODELS[id].sub}</span></span>${t.model === id ? ic('check') : '<span></span>'}</a>`;
  return `<details class="pop mpick"${open ? ' open' : ''}><summary class="chip chip--line mpick__sum" aria-label="Model ${esc(modelTxt(t.model, t.effort))}. Change it for the next turn">${ic('cpu', 'ic--sm')}<span class="mpick__t">${modelTxt(t.model, t.effort)}</span><span class="mpick__s">${MODELS[t.model].short}</span>${ic('chev-down', 'ic--sm')}</summary><div class="menu menu--end">
<p class="menu__label">Model for the next turn</p>
${item('opus', { off: t.title === 'Master' ? 'Too slow for triage (master policy)' : '' })}
${item('sonnet')}
${item('haiku', { off: t.node === 'work-pc' ? 'Not allowed by the work-pc policy' : '' })}
<p class="menu__label">Effort</p>
<div class="mpick__eff"><div class="seg" role="group" aria-label="Effort">${EFFORTS.map((e) => `<button type="button" aria-pressed="${e === t.effort}">${e}</button>`).join('')}</div></div>
<div class="menu__foot"><span class="clip">Runs on ${t.node} · ${t.account}</span><a class="link" href="settings-nodes.html">Policy</a></div>
</div></details>`;
}

/** Top bar of a chat: back on a phone, the target selector in the middle, the model, chat actions. */
export function chatTop(target, { open = false, right = '', model = false } = {}) {
  return `<header class="top"><div class="top__l">${ibtn('chev-left', 'Back to chats', { href: 'chats.html', cls: 'only-phone' })}</div>
<details class="pop"${open ? ' open' : ''}><summary class="hpill" aria-label="Chat target: ${esc(target.title)}. Change target">${target.av()}<h1 class="hpill__t"><span class="hpill__title clip">${target.title}</span><span class="hpill__sub clip">${target.sub}</span></h1>${ic('chev-down', 'ic--sm')}</summary>${targetMenu(target.title)}</details>
<div class="top__r">${target.model ? modelPick(target, model) : ''}${right}${ibtn('more', 'Chat options')}</div></header>`;
}

// ---------- chat pieces ----------

export const p = (...lines) => lines.map((l) => `<p>${l}</p>`).join('');
export const me = (html, after = '') => `<div class="msg msg--me"><div class="bubble">${html}</div>${after}</div>`;
export const bot = (html, { who = '', pre = '', post = '' } = {}) => `<div class="msg">${who}${pre}${html ? `<div class="bubble">${html}</div>` : ''}${post}</div>`;
export const who = (avatar, text) => `<div class="msg__who">${avatar}<span>${text}</span></div>`;
export const note = (text) => `<p class="note">${text}</p>`;
export const thread = (inner) => `<div class="thread" tabindex="0" role="log" aria-label="Conversation"><div class="msgs">\n${inner}\n</div></div>`;

/** Tool calls folded to one row; opens without a script. items: [tool, argument, result, kind?, output?] */
export function steps(items, { open = false } = {}) {
  return `<details class="steps"${open ? ' open' : ''}><summary>${ic('spark')}${items.length} ${items.length === 1 ? 'step' : 'steps'}${ic('chev-right', 'ic--sm')}</summary><ol class="steps__list">${items.map(([tool, arg, res, kind = '', out = '']) => `<li><span class="steps__tool">${tool}</span><span class="steps__arg clip">${arg}</span><span class="steps__res${kind ? ` steps__res--${kind}` : ''}">${res}</span>${out ? `<pre class="codeblock steps__out">${out}</pre>` : ''}</li>`).join('')}</ol></details>`;
}

export function taskcard(id) {
  const t = task(id);
  return `<a class="taskcard" href="${TASK_HREF}">${av(t.node, { state: t.state })}<span class="taskcard__b"><span class="taskcard__title clip">${t.title}</span><span class="taskcard__meta clip">${STATE[t.state]} · ${t.project ?? 'No project'} · ${t.node} · ${modelTxt(t.model, t.effort)}</span></span><span class="taskcard__go"><span>Open chat</span>${ic('chev-right', 'ic--sm')}</span></a>`;
}

export const filecard = (name, meta) => `<div class="filecard"><span class="filecard__ic">${ic('file')}</span><span class="filecard__b"><span class="filecard__name clip">${name}</span><span class="filecard__meta clip">${meta}</span></span>${ibtn('download', `Download ${name}`, { cls: 'ibtn--plain' })}</div>`;

/** An approval request inside the conversation. Buttons are neutral: the decision is the operator's. */
export function approval({ by, title, icon = 'shield-alert', code = '', facts = [], risk = '', shot = '', yes = 'Allow', no = 'Deny', extra = '', done = '' }) {
  return `<section class="approval${done ? ' approval--done' : ''}" aria-label="${done ? 'Answered request' : 'Approval request'}: ${esc(title)}">
<p class="approval__by">${by}</p>
<h2 class="approval__title">${ic(icon)}${title}</h2>
${shot}${code ? `<pre class="codeblock">${code}</pre>` : ''}
${facts.length ? `<dl class="approval__facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
${risk ? `<p class="approval__risk">${ic('alert', 'ic--sm')}<span>${risk}</span></p>` : ''}
${done ? `<p class="approval__done">${done}</p>` : `<div class="approval__actions">${btn(yes)}${btn(no)}${extra}</div>`}
</section>`;
}

export const live = (avatar, text, { dots = true } = {}) => `<div class="live" role="status">${avatar}<span>${text}</span>${dots ? '<span class="live__dots" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}</div>`;

export function composer(placeholder, { hint = '', above = '' } = {}) {
  return `<form class="composer" action="#" aria-label="Write a message">${above}
<div class="composer__in">${ibtn('plus', 'Attach a file or pick a project', { cls: 'ibtn--lg' })}<div class="composer__field"><textarea rows="1" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}"></textarea><button class="composer__send" type="submit" aria-label="Send">${ic('send', 'ic--sm')}</button></div></div>
${hint ? `<p class="composer__hint">${hint}</p>` : ''}</form>`;
}

export const work = (label, inner) => `<aside class="work" aria-label="${esc(label)}">\n${inner}\n</aside>`;
export const page = (inner, { narrow = false, wide = false } = {}) => `<div class="page"><div class="page__in${narrow ? ' page__in--narrow' : ''}${wide ? ' page__in--wide' : ''}">\n${inner}\n</div></div>`;

export const GROUPS = ['Chat', 'Projects', 'Fleet and nodes', 'Artifacts', 'Audit', 'Settings', 'Accounts', 'Sign-in'];
