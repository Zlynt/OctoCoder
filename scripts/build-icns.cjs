// Builds build/icon.icns (macOS) from build/icon.png and copies the PNG to resources/ for runtime use.
// Run via `npm run icons` after editing build/icon.svg.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const build = path.join(__dirname, '..', 'build')
fs.copyFileSync(path.join(build, 'icon.png'), path.join(__dirname, '..', 'resources', 'icon.png'))
if (process.platform !== 'darwin') {
  console.log('icon.icns can only be built on macOS; copied icon.png')
  process.exit(0)
}
const set = path.join(build, 'icon.iconset')
fs.mkdirSync(set, { recursive: true })
for (const size of [16, 32, 128, 256, 512]) {
  for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
    const px = String(size * scale)
    execFileSync('sips', ['-z', px, px, path.join(build, 'icon.png'), '--out', path.join(set, `icon_${size}x${size}${suffix}.png`)], { stdio: 'ignore' })
  }
}
execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(build, 'icon.icns')])
fs.rmSync(set, { recursive: true })
console.log('wrote build/icon.icns and resources/icon.png')
