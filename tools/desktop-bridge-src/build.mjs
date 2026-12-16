#!/usr/bin/env node
// Builds tools/desktop-bridge/plugin.js from the sources beside this file.
// Desktop loads one self-contained module, so the sources are joined in the
// fixed order below: relative imports and the `export` keyword are dropped,
// and one export list at the end names everything the sources exported.
//
//   node tools/desktop-bridge-src/build.mjs          writes plugin.js
//   node tools/desktop-bridge-src/build.mjs --check  fails when plugin.js is stale

import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const OUTPUT = join(HERE, '..', 'desktop-bridge', 'plugin.js')

// A file may use only names from files before it at load time; functions may
// call anything, since they run after the whole module has loaded.
export const ORDER = [
  'constants.js',
  'strings.js',
  'format.js',
  'records.js',
  'snapshot.js',
  'delete-guard.js',
  'act.js',
  'keys.js',
  'tasks.js',
  'health.js',
  'page-route.js',
  'routing.js',
  'alerts.js',
  'language.js',
  'host.js',
  'ui-common.js',
  'act-ui.js',
  'listing-dialog.js',
  'identity-tab.js',
  'overview-tab.js',
  'page-status.js',
  'page-health.js',
  'page-checkup.js',
  'page-sessions.js',
  'page-routing.js',
  'page-access.js',
  'page-resume.js',
  'page-listing.js',
  'page.js',
  'page-badge.js',
  'settings-card.js',
  'tour.js',
  'apply.js',
]

const HEADER = '// Built by tools/desktop-bridge-src/build.mjs from the files there. Edit those, then rebuild.\n'
const RELATIVE_IMPORT = /^import\s[^;]*?\sfrom\s+['"]\.{1,2}\/[^'"]+['"];?[ \t]*\n/gm
const DECLARATION = /^(export\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm

// The text with comments and string contents blanked, so every identifier
// left is code. Template literals keep their ${…} expressions.
export const codeOnly = (text) => {
  let out = ''
  let mode = 'code'
  const braces = []
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]
    const next = text[at + 1]
    if (mode === 'line') {
      if (char === '\n') (mode = 'code'), (out += char)
    } else if (mode === 'block') {
      if (char === '*' && next === '/') (mode = 'code'), (at += 1)
    } else if (mode === 'single' || mode === 'double') {
      if (char === '\\') at += 1
      else if (char === (mode === 'single' ? "'" : '"')) (mode = 'code'), (out += ' ')
    } else if (mode === 'template') {
      if (char === '\\') at += 1
      else if (char === '`') (mode = 'code'), (out += ' ')
      else if (char === '$' && next === '{') (mode = 'code'), braces.push(0), (at += 1), (out += ' ')
    } else if (char === '/' && next === '/') mode = 'line'
    else if (char === '/' && next === '*') mode = 'block'
    else if (char === "'") mode = 'single'
    else if (char === '"') mode = 'double'
    else if (char === '`') mode = 'template'
    else if (char === '{' && braces.length > 0) (braces[braces.length - 1] += 1), (out += char)
    else if (char === '}' && braces.length > 0 && braces[braces.length - 1] === 0) braces.pop(), (mode = 'template')
    else {
      if (char === '}' && braces.length > 0) braces[braces.length - 1] -= 1
      out += char
    }
  }
  return out
}

// Names read as code: not a property after one dot, not an object key.
const USED = /(?<![\w$])(?<!(?:^|[^.])\.)[A-Za-z_$][\w$]*(?![\w$])(?!\s*:(?!:))/gm
const IMPORT = /^import\s+\{([^}]*)\}\s+from\s+['"]\.\/([^'"]+)['"]/gm

// One scope holds every file, so a file that uses another's top-level name
// without importing it would bind to it silently. Each use must be imported,
// and each import must name what that file exports.
const checkImports = (sources) => {
  const files = sources.map(({ name, text }) => {
    const declared = new Map([...text.matchAll(DECLARATION)].map(([, isExport, id]) => [id, Boolean(isExport)]))
    const imported = new Map()
    for (const [, list, from] of text.matchAll(IMPORT))
      for (const part of list.split(',').map((item) => item.trim()).filter(Boolean)) imported.set(part, from)
    return { name, text, declared, imported }
  })
  const owner = new Map(files.flatMap((file) => [...file.declared.keys()].map((id) => [id, file])))
  for (const file of files) {
    for (const [id, from] of file.imported) {
      const source = files.find((other) => other.name === from)
      if (!source?.declared.get(id)) throw new Error(`${file.name} imports ${id} from ${from}, which doesn't export it`)
    }
    const code = codeOnly(file.text.replace(RELATIVE_IMPORT, ''))
    for (const [id] of code.matchAll(USED)) {
      const home = owner.get(id)
      if (home && home !== file && !file.imported.has(id))
        throw new Error(`${file.name} uses ${id} from ${home.name} without importing it; import it, or rename a local that shadows it`)
    }
  }
}

// sources: [{ name, text }] in order. Returns plugin.js's text; throws when a
// source can't be joined safely.
export const bundle = (sources) => {
  const declaredIn = new Map()
  const exported = []
  const parts = []
  for (const { name, text } of sources) {
    const body = text.replace(RELATIVE_IMPORT, '')
    if (/^import\s/m.test(body)) throw new Error(`${name}: Desktop can't resolve a non-relative import`)
    if (/^export\s+(?!(?:async\s+)?(?:const|let|var|function|class)\b)/m.test(body))
      throw new Error(`${name}: export declarations only, no export default or export lists`)
    for (const [, isExport, id] of body.matchAll(DECLARATION)) {
      if (declaredIn.has(id)) throw new Error(`${id} is declared in both ${declaredIn.get(id)} and ${name}`)
      declaredIn.set(id, name)
      if (isExport) exported.push(id)
    }
    parts.push(`// ---------------------------------------------------------------- ${name}\n\n${body.replace(/^export\s+/gm, '').trim()}\n`)
  }
  checkImports(sources)
  return [HEADER, ...parts, `export {\n${exported.map((id) => `  ${id},`).join('\n')}\n}\n`].join('\n')
}

export const readSources = (dir = HERE) => ORDER.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }))

const main = () => {
  const built = bundle(readSources())
  if (process.argv.includes('--check')) {
    let current = ''
    try {
      current = readFileSync(OUTPUT, 'utf8')
    } catch {}
    if (current !== built) {
      console.error('tools/desktop-bridge/plugin.js is stale: run node tools/desktop-bridge-src/build.mjs')
      process.exit(1)
    }
    console.log('plugin.js is up to date')
    return
  }
  writeFileSync(OUTPUT, built)
  console.log(`wrote ${OUTPUT}`)
}

// Run as a script, not imported by a test. realpath: Node resolves the module's
// own URL through symlinks such as macOS's /var → /private/var.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
