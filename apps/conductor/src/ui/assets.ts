import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** What the conductor serves to every browser without a session: no data in any of it. */
export const ASSETS: Record<string, [file: string, type: string]> = {
  '/assets/tokens.css': ['tokens.css', 'text/css; charset=utf-8'],
  '/assets/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/assets/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/assets/fonts/geologica-latin-wght-normal.woff2': [
    'fonts/geologica-latin-wght-normal.woff2',
    'font/woff2',
  ],
  '/assets/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/assets/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/assets/icon-192.png': ['icon-192.png', 'image/png'],
  '/assets/icon-512.png': ['icon-512.png', 'image/png'],
  '/assets/icon-maskable-192.png': ['icon-maskable-192.png', 'image/png'],
  '/assets/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  // At the root, so it may serve every page of the app.
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
}

const cache = new Map<string, Buffer>()

/** One asset from `dir` (apps/conductor/web), read once. */
export function asset(dir: string, path: string): { type: string; body: Buffer } {
  const [file, type] = ASSETS[path] as [string, string]
  let body = cache.get(file)
  if (!body) {
    body = readFileSync(join(dir, file))
    cache.set(file, body)
  }
  return { type, body }
}
