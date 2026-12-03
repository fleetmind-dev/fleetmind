import { artifactsPage } from './artifacts.js'
import { auditPage } from './audit.js'
import { cardPage, chatPage, chatsPage, waitingPage } from './chat.js'
import { addNodePage, fleetPage, nodePage } from './fleet.js'
import { banner, btn, doc, type Html, html, ic, raw } from './html.js'
import { t } from './messages.js'
import { historyPage, projectPage, projectsPage } from './projects.js'
import { scheduledPage, scheduledTaskPage } from './scheduled.js'
import { settingsPage } from './settings.js'
import { usagePage } from './usage.js'
import type { PageRoute, View } from './view.js'

const SEG = '([A-Za-z0-9][A-Za-z0-9._-]{0,79})'

/**
 * The screens, by path. Each one names the approved mockup it implements (docs/mockups).
 * A screen of another group adds its own line here.
 */
export const PAGES: PageRoute[] = [
  // chat.html, chat-target.html, chat-model.html, chat-empty.html, chat-master-down.html
  { path: /^\/$/, render: (view) => chatPage(view, 'master') },
  // chats.html (the chat list as its own screen on a phone)
  { path: /^\/chats$/, render: (view) => chatsPage(view) },
  // chat-node.html
  { path: new RegExp(`^/chats/node/${SEG}$`), render: (view, m) => chatPage(view, 'node', m[1]) },
  // chat-task.html
  { path: /^\/chats\/task\/(t\d{1,9})$/, render: (view, m) => chatPage(view, 'task', m[1]) },
  { path: new RegExp(`^/chats/${SEG}$`), render: (view, m) => chatPage(view, 'id', m[1]) },
  // chat-cards*.html: a card on its own page, for the link a chat service sends
  { path: /^\/cards\/([A-Za-z0-9_-]{1,80})$/, render: (view, m) => cardPage(view, m[1] as string) },
  // chat-approvals.html
  { path: /^\/waiting$/, render: (view) => waitingPage(view) },
  // projects.html, projects-empty.html
  { path: /^\/projects$/, render: (view) => projectsPage(view) },
  // project.html
  {
    path: new RegExp(`^/projects/${SEG}$`),
    render: (view, m) => projectPage(view, m[1] as string),
  },
  // project-history.html, project-history-empty.html ('-': work outside a project)
  {
    path: new RegExp(`^/projects/(-|${SEG.slice(1, -1)})/tasks$`),
    render: (view, m) => historyPage(view, m[1] as string),
  },
  // fleet.html, fleet-empty.html
  { path: /^\/fleet$/, render: (view) => fleetPage(view) },
  // fleet-add.html
  { path: /^\/fleet\/add$/, render: (view) => addNodePage(view) },
  // node.html
  { path: new RegExp(`^/nodes/${SEG}$`), render: (view, m) => nodePage(view, m[1] as string) },
  // scheduled.html, scheduled-empty.html (docs/mockups-clean)
  { path: /^\/scheduled$/, render: (view) => scheduledPage(view) },
  // scheduled-task.html, scheduled-done.html
  {
    path: /^\/scheduled\/s(\d{1,9})$/,
    render: (view, m) => scheduledTaskPage(view, Number(m[1])),
  },
  // artifacts.html, artifacts-list.html, artifacts-empty.html, artifacts-error.html
  { path: /^\/artifacts$/, render: (view) => artifactsPage(view) },
  // audit.html, audit-empty.html, audit-error.html
  { path: /^\/audit$/, render: (view) => auditPage(view) },
  // account-usage.html, account-usage-limit.html, account-usage-unknown.html (docs/mockups-clean)
  { path: new RegExp(`^/usage/${SEG}$`), render: (view, m) => usagePage(view, m[1] as string) },
  // settings*.html
  { path: /^\/settings$/, render: (view) => settingsPage(view) },
  {
    path: new RegExp(`^/settings/([a-z]+)(?:/${SEG})?$`),
    render: (view, m) => settingsPage(view, m[1], m[2]),
  },
]

export function renderPage(view: View): Html | undefined {
  for (const route of PAGES) {
    const match = route.path.exec(view.url.pathname)
    if (match) return route.render(view, match)
  }
  return undefined
}

export const hasPage = (path: string): boolean => PAGES.some((route) => route.path.test(path))

const box = (inner: Html) =>
  html`<main class="auth"><div class="auth__box"><p class="auth__brand"><span class="av av--lg av--mark">${ic('mark')}</span>Fleetmind</p>
${inner}</div></main>`

/**
 * Sign-in (signin.html, signin-expired.html, signin-error.html): one operator, with the one-time
 * link the master sends in the chat (`/web`). Pasting the link or its code here opens it.
 */
export function signInPage(reason: 'signin' | 'expired' | 'linkExpired' | 'refused'): Html {
  const note =
    reason === 'expired'
      ? banner({ icon: 'clock', title: t('signin.expiredTitle'), body: t('signin.expiredBody') })
      : reason === 'linkExpired'
        ? banner({
            icon: 'clock',
            title: t('signin.linkExpiredTitle'),
            body: t('signin.linkExpiredBody'),
          })
        : reason === 'refused'
          ? banner({
              kind: 'bad',
              icon: 'alert',
              title: t('signin.refusedTitle'),
              body: t('signin.refusedBody'),
            })
          : ''
  return doc(
    t('signin.title'),
    box(html`<h1>${t('signin.title')}</h1><p>${t('signin.body')}</p>
${note}
<div data-passkey-result role="status"></div>
${btn(t('signin.passkey'), { kind: 'primary lg block', icon: 'key', attrs: raw('data-passkey-login') })}
<form class="stack" method="get" action="/login" data-signin>
<label class="field"><span class="field__label">${t('signin.codeLabel')}</span><input class="input" name="token" autocomplete="one-time-code" required placeholder="${t('signin.codePlaceholder')}"></label>
${btn(t('signin.continue'), { kind: 'quiet block', type: 'submit' })}
</form>
<p class="small muted">${t('signin.how')}</p>`),
  )
}

/** A one-time link opened: nothing is used until the operator presses Continue (PLAN 5.20). */
export const continuePage = (token: string, nonce: string): Html =>
  doc(
    t('signin.title'),
    box(html`<h1>${t('signin.continueTitle')}</h1><p>${t('signin.continueBody')}</p>
<form class="stack" method="post" action="/login">
<input type="hidden" name="token" value="${token}"><input type="hidden" name="nonce" value="${nonce}">
${btn(t('signin.continue'), { kind: 'primary lg block', type: 'submit' })}
</form>
<p class="small muted">${t('signin.how')}</p>`),
  )

export const notFoundPage = (): Html =>
  doc(
    t('notFound.title'),
    box(
      html`<h1>${t('notFound.title')}</h1><p>${t('notFound.body')}</p>${btn(t('notFound.home'), { href: '/', kind: 'primary block' })}${raw('')}`,
    ),
  )
