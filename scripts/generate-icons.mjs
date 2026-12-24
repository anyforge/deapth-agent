#!/usr/bin/env node
/**
 * Build-time generator: rasterizes assets/logo-badge.svg into the desktop app icons
 * (icon.png / icon.iconset / icon.icns / icon.ico) with a macOS-style transparent margin.
 *
 * - The rounded badge is rendered at 824/1024 of the canvas and centered, so the dock
 *   shows a rounded (not square) icon. The badge's own rounded corners come from
 *   assets/logo-badge.svg (`<rect rx>`), and the area outside stays transparent.
 * - macOS: writes icon.iconset + calls `iconutil` to build icon.icns (macOS hosts only).
 * - Windows: writes a multi-size PNG-encoded icon.ico (16..256).
 *
 * Usage: node scripts/generate-icons.mjs
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import { PNG } from 'pngjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BADGE_SVG = join(ROOT, 'assets', 'logo-badge.svg')
const OUT_DIR = join(ROOT, 'apps', 'deapth-gui', 'build')
const svg = readFileSync(BADGE_SVG, 'utf8')

/** macOS icon grid: rounded square content occupies 824 of 1024 (10% margin each side). */
const CANVAS = 1024
const MARGIN = 100

/** Render the badge into a transparent square canvas of `size`, content at 824/1024 scale. */
function renderIcon(size) {
  const margin = Math.round((size * MARGIN) / CANVAS)
  const inner = size - margin * 2
  const r = new Resvg(svg, {
    fitTo: { mode: 'width', value: inner },
    background: 'rgba(0,0,0,0)',
  })
  const png = PNG.sync.read(r.render().asPng())
  const out = new PNG({ width: size, height: size })
  for (let i = 0; i < out.data.length; i++) out.data[i] = 0
  if (png.width === inner && png.height === inner) {
    // PNG.sync.read returns a plain {width,height,data}; use the static bitblt helper.
    PNG.bitblt(png, out, 0, 0, inner, inner, margin, margin)
  } else {
    throw new Error(`unexpected rendered size ${png.width}x${png.height} for inner=${inner}`)
  }
  return PNG.sync.write(out)
}

function buildIco(sizes) {
  const images = sizes.map((s) => ({ size: s, data: renderIcon(s) }))
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const entries = images.map(({ size, data }) => {
    const e = Buffer.alloc(16)
    e.writeUInt8(size >= 256 ? 0 : size, 0)
    e.writeUInt8(size >= 256 ? 0 : size, 1)
    e.writeUInt8(0, 2)
    e.writeUInt8(0, 3)
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(data.length, 8)
    return { size, data, entry: e }
  })
  let offset = 6 + entries.length * 16
  for (const e of entries) {
    e.entry.writeUInt32LE(offset, 12)
    offset += e.data.length
  }
  return Buffer.concat([header, ...entries.map((e) => e.entry), ...entries.map((e) => e.data)])
}

mkdirSync(OUT_DIR, { recursive: true })

// icon.png (1024, used by linux / docs / electron-builder linux icon)
writeFileSync(join(OUT_DIR, 'icon.png'), renderIcon(CANVAS))
console.log('wrote apps/deapth-gui/build/icon.png (1024)')

// icon.iconset (macOS) → icon.icns
const ICONSET = join(OUT_DIR, 'icon.iconset')
rmSync(ICONSET, { recursive: true, force: true })
mkdirSync(ICONSET, { recursive: true })
const iconsetSpec = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]
const sizeCache = new Map()
for (const [name, size] of iconsetSpec) {
  if (!sizeCache.has(size)) sizeCache.set(size, renderIcon(size))
  writeFileSync(join(ICONSET, name), sizeCache.get(size))
}
console.log('wrote apps/deapth-gui/build/icon.iconset/ (10 files)')

if (process.platform === 'darwin') {
  execFileSync('iconutil', ['-c', 'icns', ICONSET, '-o', join(OUT_DIR, 'icon.icns')])
  console.log('wrote apps/deapth-gui/build/icon.icns')
} else {
  console.log('skip icon.icns (iconutil is macOS-only)')
}

// icon.ico (Windows): 16..256 PNG-encoded
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
writeFileSync(join(OUT_DIR, 'icon.ico'), buildIco(icoSizes))
console.log(`wrote apps/deapth-gui/build/icon.ico (${icoSizes.join('/')})`)
