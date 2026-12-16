/**
 * The OctoCoder mascot, taken from build/icon.svg (no tile, no brackets), with waving tentacles.
 * Shared by the startup splash window (main) and the chat loading indicator (renderer).
 */
export const OCTOPUS_VIEWBOX = '170 190 684 740'

// Tentacles are tapered shapes whose centre line is a travelling wave: each frame is computed here and
// played back as a looping SMIL path morph, so the arms ripple and trail like a swimming octopus.
const FRAMES = 12
const POINTS = 18
const DUR = 2.2
// Roots sit well inside the mantle (drawn on top) so the arms always join the body.
const ARMS = [
  { x: 395, y: 520, bend: -0.62, len: 330 },
  { x: 440, y: 545, bend: -0.32, len: 340 },
  { x: 490, y: 560, bend: -0.09, len: 320 },
  { x: 534, y: 560, bend: 0.09, len: 320 },
  { x: 584, y: 545, bend: 0.32, len: 340 },
  { x: 629, y: 520, bend: 0.62, len: 330 }
]

function armShape(i: number, frame: number): string {
  const { x, y, bend, len } = ARMS[i]
  const phase = (frame / FRAMES) * Math.PI * 2 + i * 0.75
  const left: string[] = []
  const right: string[] = []
  let px = x
  let py = y
  for (let k = 0; k <= POINTS; k++) {
    const t = k / POINTS
    // Heading from straight down: splays outward at the root, wave grows towards the tip.
    const h = bend * (1 - 0.8 * t) + 0.55 * Math.pow(t, 0.9) * Math.sin(Math.PI * 2 * 1.15 * t - phase)
    const half = 31 * (1 - t) + 6 * t
    const nx = Math.cos(h)
    const ny = -Math.sin(h)
    left.push(`${(px + nx * half).toFixed(1)} ${(py + ny * half).toFixed(1)}`)
    right.push(`${(px - nx * half).toFixed(1)} ${(py - ny * half).toFixed(1)}`)
    px += Math.sin(h) * (len / POINTS)
    py += Math.cos(h) * (len / POINTS)
  }
  // Round tip: an arc joins the two sides.
  const tail = right.reverse()
  return `M${left.join(' L')} A6 6 0 0 1 ${tail[0]} L${tail.slice(1).join(' L')} Z`
}

const arm = (i: number): string => {
  const values = Array.from({ length: FRAMES + 1 }, (_, f) => armShape(i, f % FRAMES)).join(';')
  return `<path d="${armShape(i, 0)}"><animate attributeName="d" dur="${DUR}s" repeatCount="indefinite" values="${values}"/></path>`
}

export const OCTOPUS_INNER = `
<style>
  .octo-mantle{transform-box:fill-box;transform-origin:50% 100%;animation:octo-pulse ${DUR}s ease-in-out infinite}
  .octo-eyes{transform-box:fill-box;transform-origin:50% 50%;animation:octo-blink 4s infinite}
  @keyframes octo-pulse{0%,100%{transform:scale(1,1)}50%{transform:scale(.95,1.045)}}
  @keyframes octo-blink{0%,93%,100%{transform:scaleY(1)}96%{transform:scaleY(.08)}}
  @media (prefers-reduced-motion:reduce){.octo-mantle,.octo-eyes{animation:none}}
</style>
<defs>
  <linearGradient id="octo-body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff8fab"/><stop offset="1" stop-color="#e2466f"/></linearGradient>
  <linearGradient id="octo-arm" gradientUnits="userSpaceOnUse" x1="0" y1="560" x2="0" y2="880"><stop offset="0" stop-color="#f2648a"/><stop offset="1" stop-color="#c93160"/></linearGradient>
</defs>
<g fill="url(#octo-arm)">${ARMS.map((_, i) => arm(i)).join('')}</g>
<g class="octo-mantle">
  <ellipse cx="512" cy="560" rx="185" ry="88" fill="#e44f77"/>
  <ellipse cx="512" cy="430" rx="232" ry="215" fill="url(#octo-body)"/>
  <ellipse cx="420" cy="312" rx="78" ry="40" fill="#fff" fill-opacity="0.28" transform="rotate(-24 420 312)"/>
  <g class="octo-eyes">
    <ellipse cx="432" cy="445" rx="54" ry="62" fill="#fff"/><ellipse cx="592" cy="445" rx="54" ry="62" fill="#fff"/>
    <circle cx="440" cy="458" r="31" fill="#141a3d"/><circle cx="600" cy="458" r="31" fill="#141a3d"/>
    <circle cx="452" cy="444" r="11" fill="#fff"/><circle cx="612" cy="444" r="11" fill="#fff"/>
  </g>
  <ellipse cx="370" cy="525" rx="32" ry="17" fill="#ff5c86" fill-opacity="0.55"/>
  <ellipse cx="654" cy="525" rx="32" ry="17" fill="#ff5c86" fill-opacity="0.55"/>
  <path d="M 478 528 Q 512 560 546 528" fill="none" stroke="#141a3d" stroke-width="13" stroke-linecap="round"/>
</g>`

/** Code snippets used as the "water" the octopus swims through. */
export const CODE_ROWS = [
  'import { brain } from "sea"; const octo = await think(tools);',
  'for (const file of files) { await run(file) } // dive deeper',
  'fn swim(depth: u32) -> Result<Pearl, Error> { Ok(find(depth)?) }',
  'if (ok) { return ask(user) } else { retry(3) } export default Octo',
  'def tentacle(i): return grep(pattern, path=f"src/{i}") # 8 arms',
  '<Octopus eyes={2} arms={8} onSwim={() => ship()} /> let x = 0x1f;',
  'git commit -m "bubbles" && npm run build -- --watch --ink'
]
