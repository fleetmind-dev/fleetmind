// The gallery: every screen, with a link to the earlier mockup (before) and to this set (after).
// The earlier set lives next to this one, in ../mockups/, under the same file names. Pages marked fresh are new here and have no earlier version.

import { GROUPS, LOCKUP, doc } from './lib.mjs';

const BEFORE = '../mockups/';
const frame = (kind, href, label) => `<figure class="frame frame--${kind}"><a class="frame__win" href="${href}" aria-label="${label}"><iframe src="${href}" title="${label}" loading="lazy" tabindex="-1"></iframe></a><figcaption>${label}</figcaption></figure>`;
const pair = (file, theme, what) => `<div class="pair">
${frame('desk', `${BEFORE}${file}#${theme}`, `<b>Before</b> · ${what}, ${theme}`)}
${frame('desk', `${file}#${theme}`, `<b>After</b> · ${what}, ${theme}`)}
</div>`;

export function indexPage(pages) {
  const groups = GROUPS.map((g) => [g, pages.filter((p) => p.group === g)]).filter(([, list]) => list.length);
  const orphans = pages.filter((p) => !GROUPS.includes(p.group));
  if (orphans.length) throw new Error(`pages with an unknown group: ${orphans.map((p) => p.file).join(', ')}`);
  const slug = (g) => `g-${g.replace(/\W+/g, '-').toLowerCase()}`;

  return doc({
    title: 'Clean UI proposal',
    body: `<main class="gal">
<header>
<p class="gal__brand">${LOCKUP}</p>
<h1>A calmer interface, same product</h1>
<p class="gal__lede">The same ${pages.length} screens, states and sample data as the current mockups, redrawn with less chrome: one accent, status as a dot and a word, space instead of lines, neutral machines. Each screen links to its earlier version.</p>
<p class="gal__lede">Static pages, no scripts. They follow your system theme; the light and dark links force one. Narrow the window below 900 px for the phone layout. What changed and why is in <code>AUDIT.md</code>.</p>
</header>

<section class="gal__sec" aria-labelledby="side"><h2 id="side">Side by side</h2>
${pair('chat.html', 'light', 'chat home')}
${pair('fleet.html', 'dark', 'fleet')}
${pair('settings-general.html', 'light', 'settings')}
<div class="pair pair--phone">
${frame('phone', `${BEFORE}chats.html#dark`, '<b>Before</b> · chat list')}
${frame('phone', 'chats.html#dark', '<b>After</b> · chat list')}
${frame('phone', `${BEFORE}chat-approvals.html#light`, '<b>Before</b> · approvals')}
${frame('phone', 'chat-approvals.html#light', '<b>After</b> · approvals')}
</div>
</section>

${groups.map(([g, list]) => `<section class="gal__sec" aria-labelledby="${slug(g)}"><h2 id="${slug(g)}">${g}</h2>
<ul class="shots">
${list.map((p) => `<li><a class="shots__name" href="${p.file}">${p.name}</a><span class="shots__for">${p.purpose}</span><span class="shots__go">${p.fresh ? '<span class="tag">New</span>' : `<a href="${BEFORE}${p.file}">Before</a>`}<a class="is-after" href="${p.file}">After</a><a href="${p.file}#light">light</a><a href="${p.file}#dark">dark</a></span></li>`).join('\n')}
</ul></section>`).join('\n\n')}
</main>`,
  });
}
