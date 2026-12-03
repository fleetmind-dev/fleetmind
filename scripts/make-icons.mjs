// Draws the app icons (apps/conductor/web/icon-*.png) from the brand mark in docs/brand,
// with no dependencies: shapes as distance functions, 4x4 supersampling, a plain PNG encoder.
//   node scripts/make-icons.mjs
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

// The brand mark (docs/brand): a chevron, one stroke 48 units thick with round ends, and the mind,
// a circle, on a 256 grid. The solid app icon is the brand teal with the mark in white.
const TEAL = [0x0f, 0x9d, 0x8a]
const chevron = [
  [40, 44, 124, 128],
  [124, 128, 40, 212],
]
const mind = [210, 128, 36]

function segment(px, py, [ax, ay, bx, by]) {
  const dx = bx - ax,
    dy = by - ay
  const k = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - (ax + k * dx), py - (ay + k * dy))
}

/** 1 inside the white mark, 0 outside; x, y on the 256 grid of the mark. */
function mark(x, y) {
  if (Math.hypot(x - mind[0], y - mind[1]) <= mind[2]) return 1
  for (const line of chevron) if (segment(x, y, line) <= 24) return 1
  return 0
}

// Mark box on the 256 grid: x 16..246, y 20..236; centred, as in docs/brand/logos/app-icon-*.svg.
const BOX = { x: 16, y: 20, w: 230, h: 216 }

/**
 * The solid app icon on a 1024 grid: a tile with corner `r` (0: full bleed, for a maskable
 * icon) and the mark taking `share` of the side, as build.py draws it.
 */
function draw(size, r, share) {
  const scale = (1024 * share) / Math.max(BOX.w, BOX.h)
  const ox = (1024 - BOX.w * scale) / 2 - BOX.x * scale
  const oy = (1024 - BOX.h * scale) / 2 - BOX.y * scale
  const rgba = Buffer.alloc(size * size * 4)
  const n = 4
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0,
        fg = 0
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const u = ((px + (sx + 0.5) / n) / size) * 1024
          const v = ((py + (sy + 0.5) / n) / size) * 1024
          const qx = Math.max(Math.abs(u - 512) - (512 - r), 0)
          const qy = Math.max(Math.abs(v - 512) - (512 - r), 0)
          if (r && Math.hypot(qx, qy) > r) continue
          bg++
          fg += mark((u - ox) / scale, (v - oy) / scale)
        }
      }
      const i = (py * size + px) * 4
      const a = bg / (n * n),
        w = bg ? fg / bg : 0
      for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(TEAL[c] * (1 - w) + 255 * w)
      rgba[i + 3] = Math.round(a * 255)
    }
  }
  return png(size, rgba)
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function png(size, rgba) {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(size, 0)
  head.writeUInt32BE(size, 4)
  head[8] = 8 // bit depth
  head[9] = 6 // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++)
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const out = (name) => new URL(`../apps/conductor/web/${name}`, import.meta.url)
for (const size of [192, 512]) {
  writeFileSync(out(`icon-${size}.png`), draw(size, 228, 0.62))
  writeFileSync(out(`icon-maskable-${size}.png`), draw(size, 0, 0.56))
}
