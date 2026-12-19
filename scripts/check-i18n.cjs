// Finds CJK text that is still hard-coded in source files (comments are ignored).
// Every visible string lives in web/i18n/<locale>.json or in the character dialogue files; a hit anywhere else fails this check.
// Run: node scripts/check-i18n.cjs [--list]   (--list prints every allowlisted line too)
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const CJK = /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/;
const SCAN = [
  ['web', /\.(html|js)$/], ['app/src', /\.cs$/], ['linux', /\.(py|sh|js)$/], ['plugin', /\.(ts|json)$/],
];
const SKIP = [/^web[\\/]i18n[\\/]/];

// Lines that may keep CJK. Each entry: file pattern, line pattern, reason. Anything else is a violation.
const ALLOW = [
  [/^web[\\/]index\.html$/, /zh-CN-u-ca-chinese/, 'lunar calendar formatter locale'],
  [/./, /\b(Store\.Log|store\.log|console\.(log|warn|error|debug))\(/, 'log line, never shown to the user'],
  [/^web[\\/]/, /\bconsole\./, 'console output'],
  [/^app[\\/]src[\\/]|^linux[\\/]/, /(^|[^\w.])[Ll]og\(/, 'log line (Store.Log / store.log), never shown to the user'],
  [/^linux[\\/]claudia[\\/]web\.py$/, /print\(f"\[网页\]/, 'relays the page console to the terminal log'],
  [/^web[\\/]effects\.js$/, /floatingGlyphs/, 'decorative floating glyphs, no meaning to translate'],
  [/^web[\\/]quota-bars\.js$/, /LEGACY_KIND|const SEG =|const SEPARATOR =|'剩余'/, 'format tokens of quota text written by an older plugin'],
  [/^app[\\/]src[\\/]Pet\.Fullscreen\.cs$/, /./, 'diagnostic text that only goes to the log'],
  [/^app[\\/]src[\\/]RenderRecovery\.cs$/, /InvalidOperationException\(|FailFast\(/, 'exception and crash text for the log, never shown'],
  [/^linux[\\/](un)?install\.sh$/, /^\s*M_[A-Z]+=/, 'installer message table: one block per language chosen by $LANG, before any locale file exists'],
  [/^plugin[\\/]\.claude-plugin[\\/]plugin\.json$/, /"description"/, 'metadata shown by the Claude Code plugin manager, not by claudia-pet'],
];

function stripJsLike(src, { csharp = false } = {}) {
  let out = '', i = 0, n = src.length
  while (i < n) {
    const c = src[i], d = src[i + 1]
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue }
    if (c === '/' && d === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i++ } i += 2; continue }
    if (c === '"' || c === "'" || c === '`') {
      const verbatim = csharp && c === '"' && /@$|@\$$|\$@$/.test(out.slice(-2))
      out += c; i++
      while (i < n) {
        if (src[i] === '\\' && !verbatim) { out += src[i] + (src[i + 1] ?? ''); i += 2; continue }
        if (verbatim && src[i] === '"' && src[i + 1] === '"') { out += '""'; i += 2; continue }
        if (src[i] === c) break
        if (src[i] === '\n' && c !== '`' && !verbatim) break
        out += src[i++]
      }
      out += c; i++; continue
    }
    out += c; i++
  }
  return out
}
function stripPython(src) {
  let out = '', i = 0, n = src.length
  while (i < n) {
    const c = src[i]
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue }
    if (c === '"' || c === "'") {
      const triple = src.startsWith(c.repeat(3), i)
      const q = triple ? c.repeat(3) : c
      const lineStart = /(^|\n)[ \t]*$/.test(out)
      let j = i + q.length, body = ''
      while (j < n && !src.startsWith(q, j)) { if (src[j] === '\\') { body += src[j] + (src[j + 1] ?? ''); j += 2; continue } if (src[j] === '\n' && !triple) break; body += src[j++] }
      j += q.length
      if (triple && lineStart) { out += body.replace(/[^\n]/g, ''); i = j; continue }   // docstring
      out += q + body + q; i = j; continue
    }
    out += c; i++
  }
  return out
}
function stripShell(src) { return src.split('\n').map(l => l.replace(/(^|\s)#.*$/, '$1')).join('\n') }
function stripHtml(src) {
  const parts = []
  let rest = src.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ''))
  rest = rest.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/g, (m, a, body, z) => a + body.replace(/\/\*[\s\S]*?\*\//g, x => x.replace(/[^\n]/g, '')) + z)
  rest = rest.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/g, (m, a, body, z) => a + stripJsLike(body) + z)
  return rest
}
function strip(file, src) {
  if (/\.html$/.test(file)) return stripHtml(src)
  if (/\.(js|ts|cs)$/.test(file)) return stripJsLike(src, { csharp: /\.cs$/.test(file) })
  if (/\.py$/.test(file)) return stripPython(src)
  if (/\.sh$/.test(file)) return stripShell(src)
  return src
}
function walk(dir, re, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!['node_modules', '__pycache__', 'build', 'dist'].includes(e.name)) walk(p, re, acc) }
    else if (re.test(e.name)) acc.push(p)
  }
}
function scan() {
  const hits = [], allowed = []
  for (const [dir, re] of SCAN) {
    const files = []; if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir), re, files)
    for (const f of files) {
      const rel = path.relative(root, f)
      if (SKIP.some(s => s.test(rel))) continue
      const lines = strip(rel, fs.readFileSync(f, 'utf8')).split('\n')
      lines.forEach((l, i) => {
        if (!CJK.test(l)) return
        const rule = ALLOW.find(([fp, lp]) => fp.test(rel) && lp.test(l))
        ;(rule ? allowed : hits).push({ rel, line: i + 1, text: l.trim().slice(0, 140), reason: rule?.[2] })
      })
    }
  }
  return { hits, allowed }
}
module.exports = { scan, strip }
if (require.main === module) {
  const { hits, allowed } = scan()
  if (process.argv.includes('--list')) for (const a of allowed) console.log(`allowed ${a.rel}:${a.line} [${a.reason}] ${a.text}`)
  for (const h of hits) console.log(`${h.rel}:${h.line}: ${h.text}`)
  console.log(`check-i18n: ${hits.length} hard-coded CJK line(s), ${allowed.length} allowlisted`)
  process.exit(hits.length ? 1 : 0)
}
