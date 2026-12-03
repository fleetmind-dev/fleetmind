// Fleetmind service worker: makes the web UI installable and keeps its static files at hand.
// Pages and data are never cached: they carry the operator's state and are no-store.

const CACHE = 'fleetmind-static-v3'
const STATIC = [
  '/assets/tokens.css',
  '/assets/style.css',
  '/assets/app.css',
  '/assets/app.js',
  '/assets/icon.svg',
  '/assets/fonts/geologica-latin-wght-normal.woff2',
]

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(STATIC)))
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  )
})

const OFFLINE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Offline · Fleetmind</title><link rel="stylesheet" href="/assets/tokens.css"><link rel="stylesheet" href="/assets/style.css"><main class="auth"><div class="auth__box"><h1>The conductor is out of reach</h1><p>This device is offline or the conductor does not answer. Running tasks go on; reload when you are back online.</p></div></main>`

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (STATIC.includes(url.pathname)) {
    // Fresh when the conductor answers, the cached copy when it does not.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(request, copy))
          return response
        })
        .catch(() => caches.match(request)),
    )
    return
  }
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(OFFLINE, {
            status: 503,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    )
  }
})

// A push carries only a title and a line; the details are read in the app after sign-in.
self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { title: 'Fleetmind', body: event.data ? event.data.text() : '' }
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Fleetmind', {
      body: data.body || '',
      icon: '/assets/icon-192.png',
      data: { url: data.url || '/' },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow(event.notification.data?.url || '/'))
})
