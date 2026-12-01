// Draws an App Store icon for each estate app from that app's own product, not a
// shared monogram: every icon has its own palette, its own glyph and its own rule
// for what the glyph means. No image dependency — the PNG encoder, the supersampled
// rasteriser and the signed-distance shapes are all here.
//
//   node scripts/make-product-icons.mjs               # brand/app-icons/<app>/icon-1024.png
//   node scripts/make-product-icons.mjs --out /tmp/x   # somewhere else
//
// Each file is 1024x1024, 8-bit RGB, no alpha — what App Store Connect requires.
//
//   ZAPIT      a lightning bolt: device-to-device transfer that zaps and is gone
//   KAIRO      a clock with an attendance tick: time, people and pay for a team
//   TELNO      a handset with signal arcs: the desk phone and its voice routing
//   INNOTEL    a ring and its nodes: the estate mesh every product hangs off
//   ASTERISK   an asterisk over a prompt bar: the PBX administration console
//   COURSEMATE a graduation cap with a tassel: the course-taking agent
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const outIndex = process.argv.indexOf('--out')
const out = outIndex > 0 ? process.argv[outIndex + 1] : join(here, '..', 'brand', 'app-icons')

// ------------------------------------------------------------------ encoding

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buffer) => {
  let c = 0xffffffff
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}
const encodePng = (size, rgb) => {
  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0
    rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// --------------------------------------------------------------- colour math

const hex = (value) => [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16)]
const mix = (a, b, t) => {
  const k = Math.min(1, Math.max(0, t))
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]
}
const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v)
const smooth = (edge0, edge1, x) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

// ---------------------------------------------------- signed distance shapes
// Everything is drawn in 0..1 of the icon and scaled by the renderer, so one set
// of numbers lays out the glyph at any size.

const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r

const sdBox = (x, y, cx, cy, hw, hh, r = 0) => {
  const dx = Math.abs(x - cx) - hw + r
  const dy = Math.abs(y - cy) - hh + r
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r
}

const segmentDistance = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax
  const dy = by - ay
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}
const sdSegment = (x, y, ax, ay, bx, by, r) => segmentDistance(x, y, ax, ay, bx, by) - r

/** An arc, as a chain of capsules so its ends are round like the rest. A full
 *  turn is handled analytically, which is both exact and far cheaper. */
const sdArc = (x, y, cx, cy, radius, thickness, from, to, steps = 24) => {
  if (Math.abs(to - from) >= Math.PI * 2 - 1e-6) {
    return Math.abs(Math.hypot(x - cx, y - cy) - radius) - thickness / 2
  }
  let nearest = Infinity
  let previous = null
  for (let i = 0; i <= steps; i++) {
    const a = from + ((to - from) * i) / steps
    const point = [cx + Math.cos(a) * radius, cy + Math.sin(a) * radius]
    if (previous) {
      nearest = Math.min(nearest, sdSegment(x, y, previous[0], previous[1], point[0], point[1], thickness / 2))
    }
    previous = point
  }
  return nearest
}

const sdUnion = (...distances) => Math.min(...distances)

/** A filled polygon, by the crossing-number rule; points in 0..1. */
const sdPolygon = (x, y, points) => {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i]
    const [xj, yj] = points[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  // Distance to the outline, signed by whether the point is inside.
  let edge = Infinity
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    edge = Math.min(edge, segmentDistance(x, y, points[j][0], points[j][1], points[i][0], points[i][1]))
  }
  return inside ? -edge : edge
}

// ------------------------------------------------------------------ the apps

const ICONS = {
  zapit: {
    // Transfer that arrives and is gone: a bolt, lit from the middle.
    background: (u, v) => mix(hex('#0A1633'), hex('#1D3FB0'), smooth(0, 1, v * 0.85 + u * 0.15)),
    glow: { x: 0.5, y: 0.5, colour: '#5B8CFF', strength: 0.55, radius: 0.42 },
    layers: [
      {
        colour: '#FFD34E',
        shadow: { dx: 0.012, dy: 0.018, colour: '#0A1633', strength: 0.55 },
        sdf: (x, y) =>
          sdPolygon(x, y, [
            [0.58, 0.12],
            [0.29, 0.55],
            [0.46, 0.55],
            [0.41, 0.89],
            [0.71, 0.45],
            [0.53, 0.45],
          ]),
      },
    ],
  },

  kairo: {
    // Time kept for a team: a dial with an attendance tick in the corner.
    background: (u, v) => mix(hex('#04211F'), hex('#0E7C6B'), smooth(0, 1, v * 0.9 + u * 0.1)),
    glow: { x: 0.42, y: 0.4, colour: '#2DD4BF', strength: 0.4, radius: 0.4 },
    layers: [
      {
        colour: '#EFFBF7',
        shadow: { dx: 0.01, dy: 0.016, colour: '#04211F', strength: 0.5 },
        sdf: (x, y) => sdArc(x, y, 0.48, 0.47, 0.26, 0.062, 0, Math.PI * 2),
      },
      {
        colour: '#EFFBF7',
        shadow: { dx: 0.01, dy: 0.016, colour: '#04211F', strength: 0.5 },
        sdf: (x, y) =>
          sdUnion(
            sdSegment(x, y, 0.48, 0.47, 0.48, 0.30, 0.030),
            sdSegment(x, y, 0.48, 0.47, 0.62, 0.52, 0.030),
          ),
      },
      {
        colour: '#FFD166',
        shadow: { dx: 0.008, dy: 0.014, colour: '#04211F', strength: 0.5 },
        sdf: (x, y) => sdCircle(x, y, 0.71, 0.72, 0.075),
      },
    ],
  },

  telno: {
    // A handset with the voice going out: the desk phone, not a phone network.
    background: (u, v) => mix(hex('#03231A'), hex('#0B8F63'), smooth(0, 1, v * 0.9 + (1 - u) * 0.1)),
    glow: { x: 0.4, y: 0.42, colour: '#34D399', strength: 0.45, radius: 0.42 },
    layers: [
      {
        // The desk phone TELNO provisions: a handset resting on its base.
        colour: '#F0FFF9',
        shadow: { dx: 0.012, dy: 0.016, colour: '#03231A', strength: 0.5 },
        sdf: (x, y) => {
          const handset = sdUnion(
            sdSegment(x, y, 0.31, 0.37, 0.69, 0.37, 0.055),
            sdSegment(x, y, 0.31, 0.37, 0.28, 0.47, 0.085),
            sdSegment(x, y, 0.69, 0.37, 0.72, 0.47, 0.085),
          )
          const base = sdBox(x, y, 0.5, 0.65, 0.20, 0.075, 0.06)
          const cradle = sdBox(x, y, 0.5, 0.545, 0.14, 0.030, 0.028)
          return sdUnion(handset, base, cradle)
        },
      },
      {
        colour: '#7DF3C6',
        sdf: (x, y) =>
          sdUnion(
            sdArc(x, y, 0.78, 0.74, 0.10, 0.026, -Math.PI * 0.35, Math.PI * 0.35),
            sdArc(x, y, 0.78, 0.74, 0.17, 0.026, -Math.PI * 0.32, Math.PI * 0.32),
          ),
      },
    ],
  },

  innotel: {
    // The estate itself: one ring with the products hanging off it.
    background: (u, v) => mix(hex('#0A1020'), hex('#2A4A86'), smooth(0, 1, v * 0.8 + u * 0.2)),
    glow: { x: 0.5, y: 0.5, colour: '#5B8CFF', strength: 0.35, radius: 0.35 },
    layers: [
      {
        colour: '#8FA8D6',
        sdf: (x, y) => {
          const arms = [
            [0.5, 0.5, 0.5, 0.22],
            [0.5, 0.5, 0.5, 0.78],
            [0.5, 0.5, 0.22, 0.5],
            [0.5, 0.5, 0.78, 0.5],
          ]
          return sdUnion(...arms.map(([ax, ay, bx, by]) => sdSegment(x, y, ax, ay, bx, by, 0.018)))
        },
      },
      {
        colour: '#F4F8FF',
        shadow: { dx: 0.01, dy: 0.014, colour: '#0A1020', strength: 0.5 },
        sdf: (x, y) =>
          sdUnion(
            sdCircle(x, y, 0.5, 0.22, 0.075),
            sdCircle(x, y, 0.5, 0.78, 0.075),
            sdCircle(x, y, 0.22, 0.5, 0.075),
            sdCircle(x, y, 0.78, 0.5, 0.075),
          ),
      },
      {
        colour: '#FFD166',
        shadow: { dx: 0.008, dy: 0.012, colour: '#0A1020', strength: 0.5 },
        sdf: (x, y) => Math.abs(sdCircle(x, y, 0.5, 0.5, 0.115)) - 0.032,
      },
    ],
  },

  asterisk: {
    // The PBX console: the star it is named for, over a prompt.
    background: (u, v) => mix(hex('#2B1200'), hex('#C2410C'), smooth(0, 1, v * 0.9 + (1 - u) * 0.1)),
    glow: { x: 0.5, y: 0.42, colour: '#FDBA74', strength: 0.4, radius: 0.4 },
    layers: [
      {
        colour: '#FFF3DC',
        shadow: { dx: 0.012, dy: 0.016, colour: '#2B1200', strength: 0.5 },
        sdf: (x, y) => {
          let star = Infinity
          for (let i = 0; i < 6; i++) {
            const a = Math.PI / 2 + (Math.PI * i) / 3
            star = Math.min(star, sdSegment(x, y, 0.5, 0.44, 0.5 + Math.cos(a) * 0.26, 0.44 + Math.sin(a) * 0.26, 0.042))
          }
          return star
        },
      },
      {
        colour: '#FFC46B',
        shadow: { dx: 0.01, dy: 0.014, colour: '#2B1200', strength: 0.45 },
        sdf: (x, y) => sdBox(x, y, 0.5, 0.83, 0.16, 0.045, 0.045),
      },
    ],
  },

  coursemate: {
    // The course-taking agent: a cap, and the tassel that answers with you.
    background: (u, v) => mix(hex('#1B0A33'), hex('#7C3AED'), smooth(0, 1, v * 0.85 + u * 0.15)),
    glow: { x: 0.45, y: 0.4, colour: '#A78BFA', strength: 0.45, radius: 0.42 },
    layers: [
      {
        colour: '#F8F4FF',
        shadow: { dx: 0.012, dy: 0.018, colour: '#1B0A33', strength: 0.55 },
        sdf: (x, y) =>
          sdUnion(
            sdPolygon(x, y, [
              [0.5, 0.30],
              [0.80, 0.43],
              [0.5, 0.56],
              [0.20, 0.43],
            ]),
            sdPolygon(x, y, [
              [0.35, 0.47],
              [0.65, 0.47],
              [0.65, 0.65],
              [0.35, 0.65],
            ]),
          ),
      },
      {
        colour: '#FFD166',
        shadow: { dx: 0.008, dy: 0.014, colour: '#1B0A33', strength: 0.5 },
        sdf: (x, y) =>
          sdUnion(
            sdSegment(x, y, 0.79, 0.44, 0.79, 0.64, 0.024),
            sdCircle(x, y, 0.79, 0.68, 0.048),
          ),
      },
    ],
  },
}

// ------------------------------------------------------------------ renderer

/** One icon, supersampled 2x so edges and thin strokes stay clean. */
function render(size, icon) {
  const scale = 2
  const large = size * scale
  const pixels = Buffer.alloc(size * size * 3)
  const accum = new Float64Array(size * size * 3)

  for (let y = 0; y < large; y++) {
    const v = (y + 0.5) / large
    for (let x = 0; x < large; x++) {
      const u = (x + 0.5) / large

      let colour = icon.background(u, v)
      if (icon.glow) {
        const d = Math.hypot(u - icon.glow.x, v - icon.glow.y) / icon.glow.radius
        colour = mix(colour, hex(icon.glow.colour), icon.glow.strength * Math.exp(-d * d * 1.6))
      }

      // A soft inner vignette keeps the icon from looking flat on the home screen.
      const vignette = smooth(0.55, 1.15, Math.hypot(u - 0.5, v - 0.5) * 1.35)
      colour = mix(colour, [0, 0, 0], vignette * 0.28)

      for (const layer of icon.layers) {
        const distance = layer.sdf(u, v)
        // Anti-aliased edge, measured in this supersampled grid.
        const coverage = smooth(0.0012, -0.0012, distance)
        if (coverage <= 0) continue
        // The shadow only needs drawing near an edge; evaluating the shape
        // again for every interior pixel would double the whole render.
        if (layer.shadow && Math.abs(distance) < 0.012) {
          const shifted = layer.sdf(u - layer.shadow.dx, v - layer.shadow.dy)
          const shadowCoverage = smooth(0.006, -0.006, shifted)
          colour = mix(colour, hex(layer.shadow.colour), shadowCoverage * layer.shadow.strength)
        }
        colour = mix(colour, hex(layer.colour), coverage)
      }

      const index = (Math.floor(y / scale) * size + Math.floor(x / scale)) * 3
      accum[index] += colour[0]
      accum[index + 1] += colour[1]
      accum[index + 2] += colour[2]
    }
  }

  const samples = scale * scale
  for (let i = 0; i < pixels.length; i++) pixels[i] = clamp255(Math.round(accum[i] / samples))
  return pixels
}

// --render <app> <size> <path> draws one size of one app, for an asset catalogue
// that wants 20, 29, 40, 60, 76 or 167 pixels as well as the store's 1024.
const renderAt = process.argv.indexOf('--render')
if (renderAt > 0) {
  const app = process.argv[renderAt + 1]
  const size = Number(process.argv[renderAt + 2])
  const path = process.argv[renderAt + 3]
  const icon = ICONS[app]
  if (!icon || !Number.isFinite(size) || !path) {
    console.error('usage: --render <app> <size> <path>')
    process.exit(1)
  }
  writeFileSync(path, encodePng(size, render(size, icon)))
  process.exit(0)
}

for (const [app, icon] of Object.entries(ICONS)) {
  const dir = join(out, app)
  mkdirSync(dir, { recursive: true })
  // iOS rounds the corners itself, so the square stays fully painted.
  writeFileSync(join(dir, 'icon-1024.png'), encodePng(1024, render(1024, icon)))
  console.log(`wrote ${join(dir, 'icon-1024.png')}`)
}
