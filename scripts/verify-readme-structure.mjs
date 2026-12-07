/**
 * Structural check for the three READMEs.
 *
 * `README.md` / `README.en.md` / `README.ja.md` are the same document in three
 * languages: wording differs, so a forgotten section never shows up in a diff.
 * This compares structure instead — the same number of H2 sections, the same
 * number of table rows, exactly one H1, and balanced code fences.
 *
 * Headings and tables are counted **outside code fences only**: a fenced block
 * that shows a shell command can contain `# comment` lines, and counting those
 * would report headings that are really content.
 *
 * Run: node scripts/verify-readme-structure.mjs
 * Exit code 1 when the three files disagree or a file is malformed.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FILES = ['README.md', 'README.en.md', 'README.ja.md']

/** @returns the counts and the section headings, in order. */
function measure(text) {
  const lines = text.split(/\r?\n/)
  let inFence = false
  let h1 = 0
  const h2 = []
  let tableRows = 0
  let codeFences = 0

  for (const line of lines) {
    if (/^```/.test(line)) {
      inFence = !inFence
      codeFences += 1
      continue
    }
    if (inFence) continue
    if (/^# /.test(line)) h1 += 1
    const section = /^## (.+)$/.exec(line)
    if (section !== null) h2.push(section[1].trim())
    if (/^\| /.test(line)) tableRows += 1
  }
  return { h1, h2Count: h2.length, h2, tableRows, codeFences }
}

const measured = FILES.map((name) => ({ name, ...measure(readFileSync(join(ROOT, name), 'utf8')) }))

let failed = false
const base = measured[0]

for (const m of measured) {
  const problems = []
  if (m.h1 !== 1) problems.push(`H1 count is ${m.h1}, expected 1`)
  if (m.h2Count !== base.h2Count) problems.push(`H2 count ${m.h2Count}, ${base.name} has ${base.h2Count}`)
  if (m.tableRows !== base.tableRows) problems.push(`table rows ${m.tableRows}, ${base.name} has ${base.tableRows}`)
  if (m.codeFences % 2 !== 0) problems.push(`odd number of code fences (${m.codeFences}) — an unclosed block`)

  const status = problems.length === 0 ? 'ok  ' : 'FAIL'
  if (problems.length > 0) failed = true
  console.log(`${status} ${m.name.padEnd(14)} H1=${m.h1}  H2=${m.h2Count}  rows=${m.tableRows}  fences=${m.codeFences}`)
  for (const p of problems) console.log(`       ${p}`)
}

const width = Math.max(...measured.map((m) => m.h2.length))
console.log('\nsections by position:')
for (let i = 0; i < width; i += 1) {
  const cells = measured.map((m) => (m.h2[i] ?? '—').padEnd(26))
  console.log(`  ${String(i + 1).padStart(2)}  ${cells.join(' | ')}`)
}

if (failed) {
  console.log('\nREADME structure mismatch.')
  process.exit(1)
}
console.log('\nAll three READMEs share one structure.')
