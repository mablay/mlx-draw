// Fails when a component hardcodes a hotkey instead of reading the user's
// configuration: a literal <kbd> outside the hint component and the
// shortcuts dialog, or a tooltip like "(⌘G)". Shortcut displays must go
// through the hint component or the title helper so they follow rebinds.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('../src/components/', import.meta.url).pathname
const ALLOWED_KBD = new Set(['chrome/HotkeyHint.vue', 'chrome/HotkeysDialog.vue'])
const COMBO_IN_PARENS = /\([⌘⇧⌥⌃][^)\s]*\)/

function* vueFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* vueFiles(path)
    else if (entry.name.endsWith('.vue')) yield path
  }
}

const problems = []
for (const file of vueFiles(root)) {
  const name = relative(root, file)
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      const where = `src/components/${name}:${index + 1}`
      if (!ALLOWED_KBD.has(name) && /<kbd[\s>]/.test(line)) {
        problems.push(`${where}: literal <kbd> — use <HotkeyHint id="…" />`)
      }
      if (COMBO_IN_PARENS.test(line)) {
        problems.push(`${where}: hardcoded combo in text — use titleWithHotkey()`)
      }
    })
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('hotkey literals: ok')
