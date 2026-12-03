import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The public website (PLAN 5.28, acceptance 32): static pages that load nothing from another
// origin, whose links all resolve, built from the brand files as published in docs/brand.

const site = new URL('../', import.meta.url)
const brand = new URL('../../docs/brand/', import.meta.url)
const read = (url: URL) => readFileSync(url, 'utf8')
const PAGES = ['index.html', 'docs/index.html', 'roadmap/index.html']
const HOME = 'https://github.com/fleetmind-dev/fleetmind'

const attrs = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, 'g'))].map((m) => m[1] as string)

describe('website (acceptance 32)', () => {
  for (const page of PAGES) {
    const url = new URL(page, site)
    const html = read(url)

    it(`${page}: has the head a public page needs`, () => {
      expect(html).toMatch(/<html lang="en"/)
      expect(html).toMatch(/<title>[^<]+<\/title>/)
      expect(html).toMatch(/<meta name="description" content="[^"]{40,}"/)
      expect(html).toMatch(/<meta name="viewport"/)
      expect(html).toMatch(/<link rel="icon" href="[^"]*favicon\.svg"/)
      expect(html).toContain('href="#main"')
      expect(html).toContain('id="main"')
    })

    it(`${page}: loads nothing from another origin`, () => {
      expect(attrs(html, 'src').filter((v) => /^(https?:)?\/\//.test(v))).toEqual([])
      const links = [...html.matchAll(/<link [^>]*>/g)].map((m) => m[0])
      expect(links.filter((tag) => /href="(https?:)?\/\//.test(tag))).toEqual([])
      expect(html).not.toMatch(/@import|url\(\s*["']?https?:/)
    })

    it(`${page}: every link resolves`, () => {
      for (const href of [...attrs(html, 'href'), ...attrs(html, 'src')]) {
        if (href.startsWith('#')) {
          expect(html, href).toContain(`id="${href.slice(1)}"`)
        } else if (/^https?:/.test(href)) {
          expect(href.startsWith(HOME), href).toBe(true)
        } else {
          const target = new URL(href, url)
          const path =
            existsSync(target) && statSync(target).isDirectory()
              ? new URL('index.html', `${target.href.replace(/\/?$/, '/')}`)
              : target
          expect(existsSync(path), `${page} -> ${href}`).toBe(true)
        }
      }
    })
  }

  it('loads nothing from another origin in its styles and script, and their files exist', () => {
    const assets = new URL('assets/', site)
    for (const file of readdirSync(assets).filter((name) => /\.(css|js)$/.test(name))) {
      const text = read(new URL(file, assets))
      expect(text, file).not.toMatch(/@import|https?:\/\/|\bfetch\(|XMLHttpRequest|import\(/)
      for (const [, ref] of text.matchAll(/url\(\s*["']?([^"')]+)/g))
        expect(existsSync(new URL(ref as string, new URL(file, assets))), `${file} -> ${ref}`).toBe(
          true,
        )
    }
  })

  it('links the guides that exist in the repository', () => {
    const links = attrs(read(new URL('docs/index.html', site)), 'href')
    const docs = links
      .filter((href) => href.startsWith(`${HOME}/blob/main/docs/`))
      .map((href) => href.slice(`${HOME}/blob/main/`.length))
    expect(docs.length).toBeGreaterThanOrEqual(3)
    for (const doc of docs)
      expect(existsSync(new URL(`../../${doc}`, import.meta.url)), doc).toBe(true)
  })

  it('uses the brand files as published', () => {
    const same = (ours: string, theirs: string) =>
      expect(
        readFileSync(new URL(ours, site)).equals(readFileSync(new URL(theirs, brand))),
        ours,
      ).toBe(true)
    same('assets/palette.css', 'palette.css')
    same('assets/motion.css', 'motion.css')
    same('assets/favicon.svg', 'logos/favicon.svg')
    same('assets/geologica-latin-wght-normal.woff2', 'fonts/geologica-latin-wght-normal.woff2')
  })

  it('keeps the approved copy', () => {
    const home = read(new URL('index.html', site))
    expect(home).toContain('One chat. Every machine. Your rules.')
    expect(home).toContain('Never left waiting')
  })

  it('publishes only the pages and their assets', () => {
    const ignored = read(new URL('.assetsignore', site)).split('\n')
    for (const name of ['README.md', 'wrangler.jsonc', 'test']) expect(ignored).toContain(name)
    const config = read(new URL('wrangler.jsonc', site))
    expect(config).toContain('"directory": "."')
    expect(config).toContain('"pattern": "fleetmind.dev", "custom_domain": true')
  })
})
