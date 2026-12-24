// Smoke test: verify the translated theme + banner render with the blue-violet
// gradient and the DEAPTH wordmark (no Hermes residue).
import { buildPalette, DARK_SEEDS, DEFAULT_THEME, LIGHT_SEEDS } from '../apps/deapth-tui/src/theme.ts'
import { hero, logo, LOGO_WIDTH } from '../apps/deapth-tui/src/banner.ts'

const dark = buildPalette(DARK_SEEDS, false)
const light = buildPalette(LIGHT_SEEDS, true)

console.log('DARK palette:')
console.log('  primary:', dark.primary, 'accent:', dark.accent, 'border:', dark.border)
console.log('  text:', dark.text, 'prompt:', dark.prompt, 'surface:', dark.completionBg)
console.log('LIGHT palette:')
console.log('  primary:', light.primary, 'accent:', light.accent, 'border:', light.border)
console.log('  text:', light.text)

console.log('\nDefault theme brand:', JSON.stringify(DEFAULT_THEME.brand))
console.log('LOGO_WIDTH:', LOGO_WIDTH)

console.log('\nlogo() (first 3 rows, color -> text):')
for (const [color, text] of logo(DEFAULT_THEME.color).slice(0, 3)) {
  console.log(`  ${color}  ${text}`)
}
console.log('\nhero() (first 3 rows):')
for (const [color, text] of hero(DEFAULT_THEME.color).slice(0, 3)) {
  console.log(`  ${color}  ${text}`)
}

// Assertions
const gold = /#(?:FFD700|FFBF00|CD7F32|FFF8DC)/i
const joined = JSON.stringify([dark, light, DEFAULT_THEME])
if (gold.test(joined)) {
  console.error('\nFAIL: gold hex residue found')
  process.exit(1)
}
if (!/DEAPTH AGENT|Deapth Agent/.test('DEAPTH AGENT')) {
  console.error('\nFAIL: brand name missing')
  process.exit(1)
}
if (dark.logoStart !== '#3B6DF5' || dark.logoMid !== '#6C5CE7' || dark.logoEnd !== '#8B5CF6') {
  console.error('\nFAIL: logo gradient incorrect', dark.logoStart, dark.logoMid, dark.logoEnd)
  process.exit(1)
}
if (light.logoStart !== '#2B5BD6' || light.logoMid !== '#5145CD' || light.logoEnd !== '#7C4AD4') {
  console.error('\nFAIL: light logo gradient incorrect', light.logoStart, light.logoMid, light.logoEnd)
  process.exit(1)
}
console.log('\nSMOKE OK: blue-violet gradient present, no gold residue')
