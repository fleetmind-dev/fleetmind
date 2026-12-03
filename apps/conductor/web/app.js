// Fleetmind web UI: the one script every page loads. Pages work without it for reading; it adds
// live refresh, the settings save bar, a few buttons that post, and the installable app.

// Every string this script shows comes from the message catalogue, like the pages' own.
const MESSAGES = JSON.parse(document.body?.dataset.messages || '{}')
const msg = (id, values = {}) =>
  (MESSAGES[id] ?? id).replace(/\{(\w+)\}/g, (all, name) =>
    name in values ? String(values[name]) : all,
  )

const csrf = () => document.querySelector('meta[name="csrf"]')?.content ?? ''

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() },
    body: JSON.stringify(body ?? {}),
    credentials: 'same-origin',
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok)
    throw new Error(data.error || msg('client.httpError', { status: response.status }))
  return data
}

function say(where, kind, text) {
  if (!where) return
  where.className = `banner banner--${kind}`
  where.textContent = text
}

// --- live refresh: a page marked data-refresh reloads its main column while visible ----------
function refresh() {
  const main = document.querySelector('main[data-refresh]')
  if (!main) return
  const every = Number(main.dataset.refresh) * 1000
  let failedSince = 0
  const tick = async () => {
    if (
      document.hidden ||
      document.querySelector('main [aria-expanded="true"], main details[open]')
    )
      return
    if (main.contains(document.activeElement) && document.activeElement !== document.body) return
    try {
      const response = await fetch(location.href, { credentials: 'same-origin' })
      if (response.status === 401) return location.reload()
      if (!response.ok) throw new Error(String(response.status))
      const next = new DOMParser().parseFromString(await response.text(), 'text/html')
      const fresh = next.querySelector('main')
      if (fresh) main.innerHTML = fresh.innerHTML
      failedSince = 0
    } catch {
      // Keep what is shown and say how old it is (fleet-error.html).
      if (!failedSince) failedSince = Date.now()
      let note = main.querySelector('[data-stale]')
      if (!note) {
        note = document.createElement('div')
        note.dataset.stale = ''
        note.setAttribute('role', 'alert')
        main.querySelector('.page__in')?.prepend(note)
      }
      const at = new Date(failedSince).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
      say(note, 'bad', msg('client.stale', { at, seconds: every / 1000 }))
    }
  }
  setInterval(tick, every)
}

// --- Settings › Models: one form; the save bar and a row's effort appear once something changes --
function modelsForm() {
  const form = document.querySelector('form[data-models]')
  if (!form) return
  const bar = form.querySelector('[data-models-bar]')
  bar.hidden = true
  for (const pick of form.querySelectorAll('select[data-unset]'))
    pick.closest('.select').hidden = true
  form.addEventListener('change', (event) => {
    bar.hidden = false
    const effort = event.target.closest('.set')?.querySelector('select[data-unset]')
    if (effort) effort.closest('.select').hidden = false
  })
}

// --- the readiness check on the node page: Fix shows "Fixing" until the page comes back --------
function readiness() {
  // On the document: the page's refresh replaces the form.
  document.addEventListener('submit', (event) => {
    const form = event.target.closest('form[data-readiness]')
    if (!form || event.submitter?.name !== 'fix') return
    const panel = form.closest('section')
    for (const row of panel.querySelectorAll('[data-fixable]')) {
      row.querySelector('[data-state]').hidden = true
      row.querySelector('[data-fixing]').hidden = false
    }
    panel.querySelector('p[data-fixing]').hidden = false
    form.setAttribute('aria-busy', 'true')
    form.hidden = true
  })
}

// --- forms that filter as you change them -----------------------------------------------------
function autosubmit() {
  for (const form of document.querySelectorAll('form[data-autosubmit]')) {
    let timer
    form.addEventListener('change', () => form.requestSubmit())
    form.addEventListener('input', (event) => {
      if (event.target.type !== 'search') return
      clearTimeout(timer)
      timer = setTimeout(() => form.requestSubmit(), 400)
    })
  }
}

// --- settings: track changed rows, save them one request each --------------------------------
// Each row (`[data-setting]`) has parts (`[data-p]`); the server makes the compact value of them.
function partsOf(row) {
  const out = {}
  for (const el of row.querySelectorAll('[data-p]')) {
    const name = el.dataset.p
    let value
    if (el.getAttribute('role') === 'radiogroup') {
      value = el.querySelector('[aria-checked="true"]')?.dataset.v ?? ''
    } else if (el.type === 'checkbox' && el.hasAttribute('data-many')) {
      if (!Array.isArray(out[name])) out[name] = []
      if (el.checked) out[name].push(el.value)
      continue
    } else if (el.type === 'checkbox') {
      value = el.checked ? (el.dataset.on ?? 'true') : (el.dataset.off ?? 'false')
    } else {
      value = el.value
    }
    if (el.hasAttribute('data-many')) {
      if (!Array.isArray(out[name])) out[name] = []
      out[name].push(value)
    } else out[name] = value
  }
  return out
}

/** Shows the parts that belong to the choice made (`data-when="part=value"`). */
function showWhen(row) {
  const parts = partsOf(row)
  for (const el of row.querySelectorAll('[data-when]')) {
    const [name, value] = el.dataset.when.split('=')
    el.hidden = parts[name] !== value
  }
}

function stepButtons(box) {
  const input = box.querySelector('input')
  const [less, more] = box.querySelectorAll('button')
  const n = Number(input.value)
  less.disabled = input.min !== '' && n <= Number(input.min)
  more.disabled = input.max !== '' && n >= Number(input.max)
}

/**
 * The events of setting controls (`[data-setting]` rows): option buttons, steppers and words.
 * `touched(row)` runs after each change. The settings screens and the action cards use it.
 */
function controlEvents(target, touched, within) {
  // Delegated from the document for cards, which the live chat redraws: only inside `within`.
  const on = (type, handler) =>
    target.addEventListener(type, (event) => {
      if (!within || event.target.closest(within)) handler(event)
    })
  on('input', (event) => {
    const box = event.target.closest('.num')
    if (box) stepButtons(box)
    touched(event.target.closest('[data-setting]'))
  })
  on('change', (event) => touched(event.target.closest('[data-setting]')))
  on('keydown', (event) => {
    // Enter in a word field adds the word instead of saving the form.
    if (event.key === 'Enter' && event.target.matches('[data-word-in]')) {
      event.preventDefault()
      event.target.closest('[data-setting]').querySelector('[data-word-add]').click()
    }
  })
  on('click', (event) => {
    const row = event.target.closest('[data-setting]')
    const radio = event.target.closest('[role="radiogroup"] [role="radio"]')
    if (radio && !radio.disabled) {
      for (const other of radio.parentElement.querySelectorAll('[role="radio"]')) {
        const on = other === radio
        other.setAttribute('aria-checked', String(on))
        other.setAttribute('aria-pressed', String(on))
      }
      return touched(row)
    }
    const step = event.target.closest('.num > button')
    if (step) {
      const input = step.parentElement.querySelector('input')
      const next = Number(input.value || 0) + (step.dataset.step === '-1' ? -1 : 1)
      const min = input.min === '' ? -Infinity : Number(input.min)
      const max = input.max === '' ? Infinity : Number(input.max)
      input.value = String(Math.min(max, Math.max(min, next)))
      stepButtons(step.parentElement)
      return touched(row)
    }
    if (event.target.closest('[data-word-add]')) {
      const field = row.querySelector('[data-word-in]')
      const word = field.value.trim()
      if (!word) return
      const chip = document.createElement('span')
      chip.className = 'chip'
      chip.textContent = word
      const hidden = document.createElement('input')
      Object.assign(hidden, { type: 'hidden', value: word })
      hidden.dataset.p = 'list'
      hidden.setAttribute('data-many', '')
      const remove = document.createElement('button')
      Object.assign(remove, { type: 'button', className: 'chip__x', textContent: '×' })
      remove.setAttribute('aria-label', word)
      remove.setAttribute('data-word-del', '')
      chip.append(hidden, remove)
      row.querySelector('[data-words]').append(chip)
      field.value = ''
      return touched(row)
    }
    const del = event.target.closest('[data-word-del]')
    if (del) {
      del.closest('.chip').remove()
      return touched(row)
    }
  })
}

function settings() {
  for (const form of document.querySelectorAll('form[data-settings]')) {
    const bar = form.querySelector('.savebar')
    const rows = [...form.querySelectorAll('[data-setting]')]
    const snap = (row) => JSON.stringify(partsOf(row))
    const initial = new Map(rows.map((row) => [row, snap(row)]))
    for (const row of rows) {
      if (row.hasAttribute('data-pending'))
        for (const el of row.querySelectorAll('input, select, button:not([data-unset])'))
          el.disabled = true
    }
    const changed = () => rows.filter((row) => snap(row) !== initial.get(row))
    const update = () => {
      const n = changed().length
      bar.hidden = n === 0
      bar.querySelector('[data-dirty]').textContent =
        n === 1 ? msg('client.unsavedOne') : msg('client.unsaved', { n })
    }
    const touched = (row) => {
      showWhen(row)
      update()
    }
    controlEvents(form, touched)
    form.addEventListener('click', async (event) => {
      const key = event.target.closest('[data-unset]')?.dataset.unset
      if (!key) return
      try {
        await post('/api/settings', { key, unset: true, ...where })
        location.reload()
      } catch (error) {
        showError(
          rows.find((r) => r.dataset.setting === key),
          error.message,
        )
      }
    })
    form.querySelector('[data-discard]')?.addEventListener('click', () => location.reload())
    const scope = { kind: form.dataset.scope, id: form.dataset.scopeId }
    const where =
      scope.kind === 'node'
        ? { node: scope.id }
        : scope.kind === 'project'
          ? { project: scope.id }
          : {}
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      let failed = false
      for (const row of changed()) {
        clearError(row)
        try {
          await post('/api/settings', { key: row.dataset.setting, form: partsOf(row), ...where })
        } catch (error) {
          failed = true
          showError(row, error.message)
        }
      }
      if (!failed) location.reload()
    })
  }
}

function clearError(row) {
  if (!row) return
  for (const el of row.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid')
  row.querySelector('.set__err')?.remove()
  row.querySelector('.num--bad')?.classList.remove('num--bad')
}

function showError(row, text) {
  if (!row) return
  const id = `err-${row.dataset.setting.replace(/\W/g, '-')}`
  const first = row.querySelector('[data-p]')
  if (first) {
    first.setAttribute('aria-invalid', 'true')
    first.setAttribute('aria-describedby', id)
  }
  row.querySelector('.num')?.classList.add('num--bad')
  const p = document.createElement('p')
  p.className = 'field__err set__err'
  p.id = id
  p.setAttribute('role', 'alert')
  p.textContent = text
  row.append(p)
}

// --- buttons that post ---------------------------------------------------------------------------
function buttons() {
  document.addEventListener('click', async (event) => {
    const target = event.target.closest(
      '[data-post], [data-post-here], [data-sign-in], [data-test-message], [data-push]',
    )
    if (!target) return
    if (target.dataset.postHere) {
      // Runs something and stays on the page (Back up now); a refusal is said in place.
      target.disabled = true
      try {
        await post(target.dataset.postHere)
        return location.reload()
      } catch (error) {
        say(document.querySelector('[data-backup-result]'), 'bad', error.message)
        target.disabled = false
        return
      }
    }
    if (target.dataset.post) {
      await post(target.dataset.post).catch(() => {})
      return location.assign('/')
    }
    if (target.hasAttribute('data-sign-in')) {
      const out = document.querySelector('[data-sign-in-result]')
      target.disabled = true
      try {
        await post('/api/accounts/sign-in', {
          node: target.dataset.node,
          account: target.dataset.account,
        })
        location.reload()
      } catch (error) {
        say(out, 'bad', error.message)
        target.disabled = false
      }
      return
    }
    if (target.hasAttribute('data-test-message')) {
      const out = document.querySelector('[data-test-result]')
      try {
        const { sent } = await post('/api/surfaces/test')
        say(out, 'ok', sent === 1 ? msg('client.testSentOne') : msg('client.testSent', { n: sent }))
      } catch (error) {
        say(out, 'bad', error.message)
      }
      return
    }
    if (target.hasAttribute('data-push')) {
      const out = document.querySelector('[data-push-result]')
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        return say(out, 'bad', msg('client.pushUnsupported'))
      }
      try {
        if ((await Notification.requestPermission()) !== 'granted') {
          return say(out, 'bad', msg('client.pushBlocked'))
        }
        const registration = await navigator.serviceWorker.ready
        const { key } = await fetch('/api/push/key', { credentials: 'same-origin' }).then((r) =>
          r.json(),
        )
        const subscription =
          (await registration.pushManager.getSubscription()) ??
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: toBytes(key),
          }))
        await post('/api/push/subscribe', { subscription: subscription.toJSON() })
        say(out, 'ok', msg('client.pushOn'))
      } catch (error) {
        say(out, 'bad', error.message)
      }
    }
  })
}

// --- switches that propose a change (a skill or an account on a node), confirmed in the chat ----
function proposals() {
  document.addEventListener('change', async (event) => {
    const box = event.target.closest('[data-propose]')
    if (!box) return
    const out = document.querySelector('[data-propose-result]')
    const on = box.checked
    // Nothing changes until the operator confirms: show the switch as it still is.
    box.checked = !on
    const { propose, ...fields } = box.dataset
    try {
      await post(propose, { ...fields, on })
      say(out, 'warn', msg('client.proposed'))
    } catch (error) {
      say(out, 'bad', error.message)
    }
  })
}

// --- sign-in: a pasted link is opened as a link, a code as its token ----------------------------
function signIn() {
  const form = document.querySelector('form[data-signin]')
  if (!form) return
  form.addEventListener('submit', (event) => {
    const input = form.querySelector('input[name="token"]')
    const text = input.value.trim()
    try {
      const token = new URL(text).searchParams.get('token')
      if (token) input.value = token
    } catch {
      // not a link: the code itself
    }
    if (!input.value) event.preventDefault()
  })
}

// --- chat: a composer that never blocks, live updates, the work panel ----------------------------
// What could not be sent stays on this device and goes out in order (chat-offline.html).
const QUEUE = 'fleetmind-unsent'
const unsent = () => JSON.parse(localStorage.getItem(QUEUE) || '[]')
const keepUnsent = (items) => localStorage.setItem(QUEUE, JSON.stringify(items))

function bubble(list, text, note) {
  const msg = document.createElement('div')
  msg.className = 'msg msg--me'
  const body = document.createElement('div')
  body.className = 'bubble'
  for (const part of text.split(/\n{2,}/)) {
    const p = document.createElement('p')
    p.textContent = part
    body.append(p)
  }
  const meta = document.createElement('span')
  meta.className = 'msg__meta'
  meta.textContent = note
  msg.append(body, meta)
  const live = list.querySelector('.live')
  if (live) live.before(msg)
  else list.append(msg)
  return meta
}

// A lost connection or a conductor error is retried; a refusal (the task ended) is not.
const retryable = (error) =>
  error instanceof TypeError || /^(HTTP 5|internal error)/.test(error.message)
const send = (item) =>
  post(`/api/chats/${item.chat}/messages`, { text: item.text, clientId: item.id })

async function flushUnsent() {
  const left = []
  for (const item of unsent()) {
    try {
      await send(item)
    } catch (error) {
      if (retryable(error)) left.push(item)
    }
  }
  keepUnsent(left)
  return left
}

async function reloadChat() {
  const response = await fetch(location.href, { credentials: 'same-origin' })
  if (!response.ok) return
  const next = new DOMParser().parseFromString(await response.text(), 'text/html')
  for (const selector of ['.thread .msgs', '[data-work]', '.side__scroll']) {
    const fresh = next.querySelector(selector)
    const here = document.querySelector(selector)
    if (fresh && here && !here.querySelector('details[open]')) here.innerHTML = fresh.innerHTML
  }
  // The header's model changes when a command, another surface or the provider's report moves it.
  const pick = document.querySelector('.mpick')
  const freshPick = next.querySelector('.mpick')
  if (pick && freshPick && !pick.open) pick.replaceWith(freshPick)
  const thread = document.querySelector('.thread')
  if (thread) thread.scrollTop = thread.scrollHeight
}

function chat() {
  const thread = document.querySelector('.thread')
  if (thread) thread.scrollTop = thread.scrollHeight
  const form = document.querySelector('form[data-composer]')
  if (form) {
    const chatId = form.dataset.composer
    const box = form.querySelector('textarea')
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault()
        form.requestSubmit()
      }
    })
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      const text = box.value.trim()
      if (!text) return
      box.value = ''
      const id = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
      const meta = bubble(document.querySelector('.thread .msgs'), text, 'Sending…')
      const item = { chat: chatId, text, id }
      try {
        await send(item)
        meta.textContent = msg('client.sent')
      } catch (error) {
        meta.classList.add('msg__meta--bad')
        if (!retryable(error)) {
          meta.textContent = msg('client.notSent', { error: error.message })
          return
        }
        keepUnsent([...unsent(), item])
        meta.textContent = msg('client.queued')
      }
    })
    addEventListener('online', () => flushUnsent().then(reloadChat))
    setInterval(() => unsent().length && navigator.onLine && flushUnsent(), 15000)
  }
  const live = document.querySelector('[data-thread]')
  if (live && 'EventSource' in window) {
    const stream = new EventSource(`/api/chats/${live.dataset.thread}/events`)
    let first = true
    let timer
    stream.addEventListener('open', () => {
      setTimeout(() => {
        first = false
      }, 500)
    })
    // The stream starts with what the page already shows; reload on what comes after.
    stream.addEventListener('message', () => {
      if (first) return
      clearTimeout(timer)
      timer = setTimeout(reloadChat, 150)
    })
  }
  document.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-toggle-work]')
    const work = document.querySelector('[data-work]')
    if (!toggle || !work) return
    work.hidden = !work.hidden
    toggle.setAttribute('aria-pressed', String(!work.hidden))
  })
}

// --- passkeys (WebAuthn): add one while signed in, sign in with it later -----------------------
const toBytes = (b64u) =>
  Uint8Array.from(atob(b64u.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const toB64u = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

async function postOpen(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    credentials: 'same-origin',
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok)
    throw new Error(data.error || msg('client.httpError', { status: response.status }))
  return data
}

function passkeys() {
  document.addEventListener('click', async (event) => {
    const out = document.querySelector('[data-passkey-result]')
    const login = event.target.closest('[data-passkey-login]')
    const add = event.target.closest('[data-passkey-add]')
    const remove = event.target.closest('[data-passkey-remove]')
    if (!login && !add && !remove) return
    if (!window.PublicKeyCredential) return say(out, 'bad', msg('client.noPasskeys'))
    try {
      if (login) {
        const options = await postOpen('/api/passkey/login/options')
        const credential = await navigator.credentials.get({
          publicKey: { ...options, challenge: toBytes(options.challenge) },
        })
        await postOpen('/api/passkey/login', {
          id: toB64u(credential.rawId),
          clientDataJSON: toB64u(credential.response.clientDataJSON),
          authenticatorData: toB64u(credential.response.authenticatorData),
          signature: toB64u(credential.response.signature),
        })
        return location.assign('/')
      }
      if (add) {
        const options = await post('/api/passkey/register/options')
        const credential = await navigator.credentials.create({
          publicKey: {
            ...options,
            challenge: toBytes(options.challenge),
            user: { ...options.user, id: toBytes(options.user.id) },
            excludeCredentials: options.excludeCredentials.map((item) => ({
              ...item,
              id: toBytes(item.id),
            })),
          },
        })
        const response = credential.response
        await post('/api/passkey/register', {
          id: toB64u(credential.rawId),
          clientDataJSON: toB64u(response.clientDataJSON),
          authenticatorData: toB64u(response.getAuthenticatorData()),
          publicKey: toB64u(response.getPublicKey()),
          publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
          label: navigator.userAgentData?.platform || msg('client.passkeyLabel'),
        })
        return location.reload()
      }
      await post('/api/passkey/remove', { id: remove.dataset.passkeyRemove })
      location.reload()
    } catch (error) {
      say(
        out,
        'bad',
        error.name === 'NotAllowedError' ? msg('client.passkeyUnused') : error.message,
      )
    }
  })
}

// --- theme: Light, System, Dark, saved for this operator and applied at once ----------------------
function theme() {
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-theme-set]')
    if (!button) return
    const next = button.dataset.themeSet
    const root = document.documentElement
    const before = root.dataset.theme
    const show = (value) => {
      if (value === 'light' || value === 'dark') root.dataset.theme = value
      else delete root.dataset.theme
      // The address bar follows too (same rule as the page head on the server).
      for (const bar of document.querySelectorAll('meta[name="theme-color"][data-scheme]'))
        bar.media =
          value === 'light' || value === 'dark'
            ? value === bar.dataset.scheme
              ? 'all'
              : 'not all'
            : `(prefers-color-scheme: ${bar.dataset.scheme})`
      for (const b of document.querySelectorAll('[data-theme-set]'))
        b.setAttribute('aria-pressed', String(b.dataset.themeSet === (value ?? 'system')))
    }
    show(next)
    try {
      await post('/api/theme', { theme: next })
    } catch (error) {
      show(before)
      say(
        document.querySelector('[data-theme-result]'),
        'bad',
        msg('client.themeFailed', { error: error.message }),
      )
    }
  })
}

// --- usage meter: open or closed together on the page, saved for this operator --------------------
function usageMeter() {
  for (const box of document.querySelectorAll('details.usage'))
    box.addEventListener('toggle', () => {
      for (const other of document.querySelectorAll('details.usage')) other.open = box.open
      post('/api/usage-open', { open: box.open }).catch(() => {})
    })
}

// --- Command K (Control K): the sidebar search covers chats, projects and nodes -------------------
function searchKey() {
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey)) return
    const input = document.querySelector('.side .search input[type="search"]')
    if (!input) return
    event.preventDefault()
    input.focus()
    input.select()
  })
}

// --- Settings › Connections (PLAN 5.22): Connect Telegram, Add custom MCP, tools and sign-in ------
const getJson = async (path) => {
  const response = await fetch(path, { credentials: 'same-origin' })
  const data = await response.json().catch(() => ({}))
  if (!response.ok)
    throw new Error(data.error || msg('client.httpError', { status: response.status }))
  return data
}

function showErr(where, text) {
  if (!where) return
  where.hidden = !text
  where.textContent = text
}

// "a 'b c'" as ["a", "b c"]: the command field reads like a shell line.
const words = (text) =>
  (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'))

const checked = (root, name) =>
  [...root.querySelectorAll(`input[name="${name}"]:checked`)].map((box) => box.value)

/** Opens a sign-in page in a new tab; says so when the browser blocks it. */
function openTab(url) {
  const tab = window.open(url, '_blank')
  if (tab) tab.opener = null
  else say(document.querySelector('[data-conn-result]'), 'bad', msg('client.popupBlocked'))
}

async function signInMcp(id) {
  const { url } = await post(`/api/connections/${encodeURIComponent(id)}/sign-in`)
  openTab(url)
  const here = `/settings/connections/${encodeURIComponent(id)}`
  if (location.pathname !== here || !new URLSearchParams(location.search).has('dialog'))
    location.assign(`${here}?dialog=signin`)
}

function connectionsPage() {
  document.addEventListener('click', async (event) => {
    const copy = event.target.closest('[data-copy]')
    if (copy?.dataset.copy) {
      await navigator.clipboard?.writeText(copy.dataset.copy).catch(() => {})
      copy.title = msg('client.copied')
      return
    }
    const out = document.querySelector('[data-conn-result]')
    try {
      if (event.target.closest('[data-tg-check]')) return await connectTelegram(event)
      if (event.target.closest('[data-tg-pair-another]')) {
        const { pairLink } = await post('/api/surfaces/telegram/pair')
        openTab(pairLink)
        return say(out, 'ok', msg('client.pairLink', { link: pairLink }))
      }
      if (event.target.closest('[data-tg-disconnect]')) {
        if (!confirm(msg('client.disconnectConfirm'))) return
        await post('/api/surfaces/telegram/disconnect')
        return location.assign('/settings/connections')
      }
      const auth = event.target.closest('[data-auth]')
      if (auth) return pickAuth(auth)
      const add = event.target.closest('[data-pair-add]')
      if (add) {
        const row = document.querySelector(`[data-pair-row="${add.dataset.pairAdd}"]`)
        const copyRow = row.cloneNode(true)
        for (const input of copyRow.querySelectorAll('input')) input.value = ''
        copyRow.querySelector('.hdr__new').hidden =
          copyRow.querySelector('[data-secret-pick]').value !== ''
        return add.before(copyRow)
      }
      const remove = event.target.closest('[data-pair-remove]')
      if (remove) {
        const row = remove.closest('[data-pair-row]')
        const same = document.querySelectorAll(`[data-pair-row="${row.dataset.pairRow}"]`)
        if (same.length > 1) row.remove()
        else for (const input of row.querySelectorAll('input')) input.value = ''
        return
      }
      if (event.target.closest('[data-mcp-save-new]')) return await addMcp(event)
      const signin = event.target.closest('[data-mcp-signin]')
      if (signin) return await signInMcp(signin.dataset.mcpSignin)
      const test = event.target.closest('[data-mcp-test]')
      if (test) return await testMcp(test)
      if (event.target.closest('[data-mcp-save]')) return await saveMcp()
      if (event.target.closest('[data-mcp-remove]')) {
        const id = document.querySelector('[data-conn]').dataset.conn
        if (!confirm(msg('client.removeConfirm', { id }))) return
        await post(`/api/connections/${encodeURIComponent(id)}/remove`)
        return location.assign('/settings/connections')
      }
    } catch (error) {
      say(out, 'bad', error.message)
    }
  })
  document.addEventListener('change', (event) => {
    const pick = event.target.closest('[data-secret-pick]')
    if (!pick) return
    pick.closest('[data-pair-row]').querySelector('.hdr__new').hidden = pick.value !== ''
  })
  document.querySelector('[data-mcp-test][data-auto]')?.click()
  const wait = document.querySelector('[data-signin-wait]')
  if (wait) {
    const id = wait.dataset.signinWait
    setInterval(async () => {
      const list = await getJson('/api/connections').catch(() => [])
      if (list.some((c) => c.id === id && c.state === 'active'))
        location.assign(`/settings/connections/${encodeURIComponent(id)}?connected=1&test=1`)
    }, 2000)
  }
}

async function connectTelegram(event) {
  const button = event.target.closest('[data-tg-check]')
  const dialog = button.closest('[data-tg-dialog]')
  const box = dialog.querySelector('[data-tg-token]')
  const err = dialog.querySelector('#tg-err')
  button.disabled = true
  try {
    const done = await post('/api/surfaces/telegram/connect', { token: box.value.trim() })
    box.removeAttribute('aria-invalid')
    dialog.querySelector('[data-tg-steps]').hidden = true
    const pair = dialog.querySelector('[data-tg-pair]')
    pair.hidden = false
    button.hidden = true
    pair.querySelector('[data-tg-checked]').textContent = msg('client.tgChecked', {
      bot: done.username,
    })
    pair.querySelector('[data-tg-link]').href = done.pairLink
    pair.querySelector('[data-copy]').dataset.copy = done.pairLink
    const waitText = pair.querySelector('[data-tg-wait]')
    const ends = Date.now() + 5 * 60_000
    const timer = setInterval(async () => {
      const left = Math.max(0, Math.round((ends - Date.now()) / 1000))
      if (!left) {
        clearInterval(timer)
        waitText.textContent = msg('client.tgExpired')
        return
      }
      const minutes = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
      waitText.textContent = msg('client.tgWaiting', { left: minutes })
      const state = await getJson('/api/surfaces/telegram').catch(() => undefined)
      if (state && !state.pairingOpen) {
        clearInterval(timer)
        location.assign('/settings/connections/telegram?connected=1')
      }
    }, 1000)
  } catch (error) {
    box.setAttribute('aria-invalid', 'true')
    showErr(err, error.message)
    button.disabled = false
  }
}

function pickAuth(button) {
  const form = button.closest('form')
  for (const b of form.querySelectorAll('[data-auth]'))
    b.setAttribute('aria-pressed', String(b === button))
  for (const panel of form.querySelectorAll('[data-auth-panel]'))
    panel.hidden = panel.dataset.authPanel !== button.dataset.auth
  const save = document.querySelector('[data-mcp-save-new]')
  if (save)
    save.textContent = msg(
      button.dataset.auth === 'oauth' ? 'client.saveAndSignIn' : 'client.saveAndTest',
    )
}

/** Name and vault secret pairs; a new secret is stored in the vault first. */
async function secretPairs(form, kind) {
  const out = {}
  for (const row of form.querySelectorAll(`[data-pair-row="${kind}"]`)) {
    const name = row.querySelector(`[name="${kind}-name"]`).value.trim()
    if (!name) continue
    let secret = row.querySelector(`[name="${kind}-secret"]`).value
    if (!secret) {
      const fresh = row.querySelector(`[name="${kind}-new-name"]`).value.trim()
      const value = row.querySelector(`[name="${kind}-new-value"]`).value
      secret = (await post('/api/vault/secrets', { name: fresh, value })).name
      // Pick it in the row now: if saving the connection fails, a retry must not make it again.
      const pick = row.querySelector('[data-secret-pick]')
      pick.add(new Option(secret, secret), 0)
      pick.value = secret
      row.querySelector('.hdr__new').hidden = true
    }
    out[name] = secret
  }
  return out
}

async function addMcp(event) {
  const button = event.target.closest('[data-mcp-save-new]')
  const form = document.querySelector('form[data-mcp-add]')
  const err = form.querySelector('[data-form-err]')
  const value = (name) => form.querySelector(`[name="${name}"]`)?.value.trim() ?? ''
  const local = form.dataset.mcpAdd === 'local'
  const id = value('id')
  showErr(err, '')
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return showErr(err, msg('client.needName'))
  if (!local && !/^https?:\/\//.test(value('url'))) return showErr(err, msg('client.needUrl'))
  if (local && !words(value('command')).length) return showErr(err, msg('client.needCommand'))
  const auth = form.querySelector('[data-auth][aria-pressed="true"]')?.dataset.auth ?? 'none'
  button.disabled = true
  try {
    const config = local
      ? {
          kind: 'mcp-stdio',
          command: words(value('command')),
          secretEnv: await secretPairs(form, 'env'),
        }
      : {
          kind: 'mcp-http',
          url: value('url'),
          headers: auth === 'headers' ? await secretPairs(form, 'header') : {},
          oauth: auth === 'oauth',
        }
    await post('/api/connections', {
      id,
      service: id,
      ...(value('classification') ? { classification: value('classification') } : {}),
      allowedAccounts: checked(form, 'accounts'),
      allowedNodes: local ? [value('node')].filter(Boolean) : checked(form, 'nodes'),
      allowedProjects: checked(form, 'projects'),
      config,
    })
    if (auth === 'oauth') return await signInMcp(id)
    location.assign(`/settings/connections/${encodeURIComponent(id)}?test=1`)
  } catch (error) {
    showErr(err, error.message)
    button.disabled = false
  }
}

async function testMcp(button) {
  const id = document.querySelector('[data-conn]').dataset.conn
  const out = document.querySelector('[data-tools-result]')
  const node = button.dataset.node || document.querySelector('[data-test-node]')?.value
  button.disabled = true
  say(out, '', msg('client.testing'))
  try {
    const { tools } = await post(
      `/api/connections/${encodeURIComponent(id)}/test`,
      node ? { node } : {},
    )
    const list = document.querySelector('[data-tools]')
    const template = document.querySelector('[data-tool-template]').content.firstElementChild
    list.replaceChildren(
      ...tools.map((tool, i) => {
        const row = template.cloneNode(true)
        row.dataset.tool = tool.name
        row.querySelector('code').textContent = tool.name
        row.querySelector('[data-tool-about]').textContent = tool.description ?? ''
        row.querySelector('.seg').setAttribute('aria-label', tool.name)
        for (const radio of row.querySelectorAll('input[type="radio"]')) {
          radio.name = `tool-${i}`
          radio.checked = radio.value === tool.access
        }
        return row
      }),
    )
    list.hidden = tools.length === 0
    const allowed = tools.filter((tool) => tool.access !== 'blocked').length
    document.querySelector('[data-tools-count]').textContent = msg('client.nAllowed', {
      n: allowed,
    })
    say(
      out,
      'ok',
      tools.length
        ? msg('client.toolsListed', { id, n: tools.length })
        : msg('client.toolsNone', { id }),
    )
  } catch (error) {
    say(out, 'bad', error.message)
  } finally {
    button.disabled = false
  }
}

async function saveMcp() {
  const id = document.querySelector('[data-conn]').dataset.conn
  const path = `/api/connections/${encodeURIComponent(id)}`
  const list = document.querySelector('[data-tools]')
  const rows = list ? [...list.querySelectorAll('li[data-tool]')] : []
  if (rows.length) {
    const tools = Object.fromEntries(
      rows.map((row) => [row.dataset.tool, row.querySelector('input:checked')?.value ?? 'blocked']),
    )
    await post(`${path}/tools`, { tools })
  }
  const scope = document.querySelector('[data-scope]')
  await post(`${path}/scope`, {
    allowedProjects: checked(scope, 'projects'),
    allowedAccounts: checked(scope, 'accounts'),
    allowedNodes: checked(scope, 'nodes'),
  })
  location.assign(`/settings/connections/${encodeURIComponent(id)}`)
}

// --- action cards in the chat (PLAN 5.25) and the answer to an unsure voice message ---------------
function cards() {
  controlEvents(document, (row) => row && showWhen(row), 'form[data-card]')
  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('form[data-card]')
    if (!form) return
    event.preventDefault()
    const err = form.querySelector('[data-card-err]')
    const values = Object.fromEntries(new FormData(form))
    // Several ticked boxes are one comma-separated answer; none ticked is an empty one.
    for (const set of form.querySelectorAll('[data-card-choices]')) {
      const name = set.dataset.cardChoices
      values[name] = [...set.querySelectorAll('input:checked')].map((box) => box.value).join(',')
    }
    // A setting's control posts its parts; the server makes the compact value of them.
    const row = form.querySelector('[data-card-setting]')
    if (row) values.parts = JSON.stringify(partsOf(row))
    const button = form.querySelector('[type="submit"]')
    button.disabled = true
    const path = `/api/cards/${encodeURIComponent(form.dataset.card)}`
    const refresh = () =>
      document.querySelector('[data-thread]') ? reloadChat() : location.reload()
    try {
      await post(path, values)
      await refresh()
    } catch (error) {
      // A card the failure spent shows its result in place; an open one keeps the answers.
      const now = await fetch(path, { credentials: 'same-origin' })
        .then((response) => response.json())
        .catch(() => ({}))
      if (now.state && now.state !== 'open') return refresh()
      showErr(err, error.message)
      button.disabled = false
    }
  })
  document.addEventListener('click', (event) => {
    const answer = event.target.closest('[data-say]')
    const form = document.querySelector('form[data-composer]')
    if (!answer || !form) return
    form.querySelector('textarea').value = answer.dataset.say
    form.requestSubmit()
  })
}

// --- voice in the composer (PLAN 5.23): record, send as audio, the transcript comes back ----------
const ICON = (name, cls = '') =>
  `<svg class="ic${cls ? ` ${cls}` : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`
const MAX_RECORDING_MS = 2 * 60_000

function recorder() {
  const form = document.querySelector('form[data-composer]')
  const mic = form?.querySelector('[data-record]')
  if (!mic) return
  const inner = form.querySelector('.composer__in')
  const hint = form.querySelector('[data-rec-hint]')
  mic.addEventListener('click', async () => {
    const list = document.querySelector('.thread .msgs')
    const tell = (text) => {
      hint.hidden = false
      hint.textContent = text
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      return tell(msg('client.micUnsupported'))
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      return tell(msg('client.micBlocked'))
    }
    hint.textContent = hint.dataset.recHint
    const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    )
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : {})
    const chunks = []
    rec.addEventListener('dataavailable', (e) => chunks.push(e.data))
    const kept = [...inner.children]
    for (const child of kept) child.hidden = true
    inner.classList.add('composer__in--rec')
    hint.hidden = false
    const ui = document.createElement('div')
    ui.style.display = 'contents'
    ui.innerHTML = `<button class="ibtn ibtn--lg" type="button" data-rec-cancel>${ICON('x')}</button><div class="rec" role="status"><span class="rec__dot" aria-hidden="true"></span><span class="rec__time">0:00</span><span class="rec__wave" aria-hidden="true">${'<i></i>'.repeat(28)}</span><span class="sr" data-rec-sr></span></div><button class="composer__send" type="button" data-rec-send>${ICON('send', 'ic--sm')}</button>`
    ui.querySelector('[data-rec-cancel]').setAttribute('aria-label', mic.dataset.cancel)
    ui.querySelector('[data-rec-send]').setAttribute('aria-label', mic.dataset.send)
    inner.append(ui)
    const started = Date.now()
    const length = () => {
      const s = Math.round((Date.now() - started) / 1000)
      return { s, text: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
    }
    const tick = setInterval(() => {
      const now = length()
      ui.querySelector('.rec__time').textContent = now.text
      ui.querySelector('[data-rec-sr]').textContent = msg('client.recording', { s: now.s })
      if (Date.now() - started >= MAX_RECORDING_MS) stop()
    }, 500)
    let cancelled = false
    // A second stop (the time limit, then a click) would throw on an inactive recorder.
    const stop = () => rec.state !== 'inactive' && rec.stop()
    const restore = () => {
      ui.remove()
      inner.classList.remove('composer__in--rec')
      hint.hidden = true
      for (const child of kept) child.hidden = false
    }
    ui.querySelector('[data-rec-cancel]').addEventListener('click', () => {
      cancelled = true
      stop()
    })
    ui.querySelector('[data-rec-send]').addEventListener('click', stop)
    rec.addEventListener('stop', async () => {
      clearInterval(tick)
      for (const track of stream.getTracks()) track.stop()
      if (cancelled || !chunks.length) return restore()
      const len = length().text
      ui.querySelector('.rec').innerHTML =
        `<span class="spin-wrap">${ICON('spin', 'spin ic--sm')}</span><span></span>`
      ui.querySelector('.rec span:last-child').textContent = msg('client.transcribing', { len })
      ui.querySelector('[data-rec-send]').disabled = true
      const blob = new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' })
      try {
        const response = await fetch(`/api/chats/${form.dataset.composer}/voice`, {
          method: 'POST',
          headers: {
            'content-type': blob.type.split(';')[0],
            'x-csrf-token': csrf(),
            'x-client-id': `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
          },
          body: blob,
          credentials: 'same-origin',
        })
        if (!response.ok) {
          const data = await response.json().catch(() => ({}))
          throw new Error(data.error || msg('client.httpError', { status: response.status }))
        }
        await reloadChat()
      } catch (error) {
        const meta = bubble(
          list,
          mic.dataset.voice,
          msg('client.notSent', { error: error.message }),
        )
        meta.classList.add('msg__meta--bad')
      }
      restore()
    })
    rec.start(1000)
  })
}

// --- installable app ------------------------------------------------------------------------------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {})
}

document.addEventListener('DOMContentLoaded', () => {
  refresh()
  autosubmit()
  readiness()
  settings()
  modelsForm()
  buttons()
  signIn()
  proposals()
  passkeys()
  theme()
  usageMeter()
  searchKey()
  chat()
  connectionsPage()
  cards()
  recorder()
})
