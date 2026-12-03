// The mockup index: every screen with one line on what it is for, built from the page list.

import { GROUPS, doc, ic } from './lib.mjs';

const frame = (kind, href, label) => `<figure class="frame frame--${kind}"><a class="frame__win" href="${href}" aria-label="${label}"><iframe src="${href}" title="${label}" loading="lazy" tabindex="-1"></iframe></a><figcaption>${label}</figcaption></figure>`;

export function indexPage(pages) {
  const groups = GROUPS.map((g) => [g, pages.filter((p) => p.group === g)]).filter(([, list]) => list.length);
  const orphans = pages.filter((p) => !GROUPS.includes(p.group));
  if (orphans.length) throw new Error(`pages with an unknown group: ${orphans.map((p) => p.file).join(', ')}`);

  return doc({
    title: 'Web UI mockups',
    body: `<main class="idx">
<header>
<p class="idx__brand"><span class="av av--sm av--mark">${ic('mark')}</span>Fleetmind</p>
<h1>Web UI mockups</h1>
<p class="idx__lede">Static pages for review, with generic sample data. The home screen is a chat with the master; a task and a node each open as their own chat; projects divide the chat list. Nothing here is implemented yet: a screen is built only after its mockup is approved.</p>
</header>

<section class="sec" aria-labelledby="glance"><div class="sec__head"><h2 id="glance">At a glance</h2><span class="sec__aside">Live pages, scaled down. Select one to open it.</span></div>
<div class="frames">
${frame('desk', 'chat.html#dark', 'Chat home, dark')}
${frame('desk', 'chat.html#light', 'Chat home, light')}
</div>
<div class="frames">
${frame('phone', 'chats.html#dark', 'Phone: chat list')}
${frame('phone', 'chat-approvals.html#dark', 'Phone: approvals in the chat')}
${frame('phone', 'chat-task.html#light', 'Phone: task chat, light')}
${frame('phone', 'drawer.html#light', 'Phone: menu, light')}
</div>
</section>

<section class="sec" aria-labelledby="how"><div class="sec__head"><h2 id="how">How to look at them</h2></div>
<ul class="idx__how">
<li><b>Light and dark</b><span>Pages follow your system theme. The “dark” and “light” links beside each screen force one.</span></li>
<li><b>Phone layout</b><span>Narrow the window below 900 px, or open this page on a phone. The chat list and the menu become their own screens.</span></li>
<li><b>What moves</b><span>No scripts. The target selector, the project switcher, step rows and the phone menu open because the browser does it.</span></li>
</ul>
</section>

${groups.map(([g, list]) => `<section class="sec" aria-labelledby="g-${g.replace(/\W+/g, '-').toLowerCase()}"><div class="sec__head"><h2 id="g-${g.replace(/\W+/g, '-').toLowerCase()}">${g}</h2><span class="sec__aside">${list.length} ${list.length === 1 ? 'screen' : 'screens'}</span></div>
<ul class="screens">
${list.map((p) => `<li><a class="screens__name" href="${p.file}">${p.name}</a><span class="screens__for">${p.purpose}</span><span class="screens__th"><a href="${p.file}#dark">dark</a><a href="${p.file}#light">light</a></span></li>`).join('\n')}
</ul></section>`).join('\n\n')}
</main>`,
  });
}
