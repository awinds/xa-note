// SVG captcha generator. Pure function so it can be unit-tested and reused by the Pages Function.
// The SVG uses per-character rotation, jittered baselines, noise curves, speckles and a small
// displacement filter to make automated OCR harder while still readable by humans.

/**
 * Generate a captcha code and its SVG image.
 * @param length number of characters (default 5)
 * @param random injectable RNG for tests (defaults to Math.random)
 */
export function generateCaptcha(length = 5, random: () => number = Math.random): { text: string; svg: string } {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // avoid 0/O, 1/I/L confusables
  const rand = (min: number, max: number) => min + random() * (max - min)
  const pick = <T>(arr: T[]): T => arr[Math.floor(random() * arr.length)]

  let text = ''
  for (let i = 0; i < length; i++) text += alphabet.charAt(Math.floor(random() * alphabet.length))

  const width = 150
  const height = 48
  const palette = ['#1d4ed8', '#b91c1c', '#047857', '#7c3aed', '#b45309', '#0f766e', '#be185d', '#1e3a8a']

  // Character placement: jittered x/y, rotation and size; characters slightly overlap.
  const step = (width - 28) / length
  let chars = ''
  for (let i = 0; i < text.length; i++) {
    const cx = 18 + i * step + rand(-5, 5)
    const cy = 32 + rand(-5, 5)
    const angle = Math.round(rand(-28, 28))
    const size = Math.round(rand(26, 34))
    const color = pick(palette)
    const skew = Math.round(rand(-10, 10))
    chars += `<text x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" font-family="Georgia,'Times New Roman',serif" font-size="${size}" font-weight="700" fill="${color}" text-anchor="middle" transform="rotate(${angle} ${cx.toFixed(1)} ${cy.toFixed(1)}) skewX(${skew})">${text[i]}</text>`
  }

  // Interfering lines (a few straight strokes of varied color/width).
  let lines = ''
  for (let i = 0; i < 5; i++) {
    const x1 = rand(0, width), y1 = rand(0, height), x2 = rand(0, width), y2 = rand(0, height)
    const color = pick(['#94a3b8', '#cbd5e1', '#f59e0b', '#38bdf8', '#a78bfa', '#fb7185'])
    lines += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${color}" stroke-width="${rand(1, 2.2).toFixed(1)}" stroke-opacity="0.75" stroke-linecap="round"/>`
  }

  // Wavy noise curves crossing the characters.
  let curves = ''
  for (let i = 0; i < 2; i++) {
    const y = rand(8, height - 8)
    const amp = rand(4, 12)
    const d = `M0 ${y.toFixed(1)} C ${rand(20, 50).toFixed(1)} ${(y - amp).toFixed(1)}, ${rand(60, 95).toFixed(1)} ${(y + amp).toFixed(1)}, ${width} ${rand(6, height - 6).toFixed(1)}`
    curves += `<path d="${d}" fill="none" stroke="${pick(['#64748b', '#f97316', '#0ea5e9'])}" stroke-width="${rand(1.2, 2.4).toFixed(1)}" stroke-opacity="0.7" stroke-linecap="round"/>`
  }

  // Speckles / noise dots.
  let dots = ''
  for (let i = 0; i < 40; i++) {
    dots += `<circle cx="${rand(0, width).toFixed(1)}" cy="${rand(0, height).toFixed(1)}" r="${rand(0.6, 1.8).toFixed(1)}" fill="${pick(['#94a3b8', '#cbd5e1', '#a3a3a3'])}" fill-opacity="0.8"/>`
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="captcha">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#f8fafc"/>
        <stop offset="1" stop-color="#e2e8f0"/>
      </linearGradient>
      <filter id="wobble" x="-10%" y="-10%" width="120%" height="120%">
        <feTurbulence type="fractalNoise" baseFrequency="0.02" numOctaves="2" seed="${Math.floor(rand(1, 999))}" result="noise"/>
        <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.2" xChannelSelector="R" yChannelSelector="G"/>
      </filter>
    </defs>
    <rect width="${width}" height="${height}" rx="8" fill="url(#bg)"/>
    <g filter="url(#wobble)">${chars}${lines}${curves}</g>
    ${dots}
  </svg>`

  return { text, svg }
}
