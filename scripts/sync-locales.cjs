// Keeps web/i18n/zh-TW.json and en.json on the key set of zh-CN.json, and likewise characters/<id>/lines.zh-TW.json and lines.en.json on lines.zh-CN.json.
// A key that is missing gets the zh-CN value, and the file gets "_todo": true until a translator removes the marker; a key that zh-CN lacks is dropped.
// Run after adding or removing a key in zh-CN: node scripts/sync-locales.cjs [--check]   (--check only reports the drift and exits 1 on any)
// To add keys without editing zh-CN.json by hand: node scripts/sync-locales.cjs --add fragment.json   (a flat JSON object; a key that exists with another value is an error)
const fs = require('fs')
const path = require('path')
const root = path.resolve(__dirname, '..')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
const OTHERS = ['zh-TW', 'en']

// Both kinds of files share the rule "same keys as zh-CN, in zh-CN order"; a dialogue table nests its keys one or two levels deep.
function mergeLike(base, mine, drift, where) {
  const out = {}
  for (const [k, v] of Object.entries(base)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = mergeLike(v, mine?.[k] && typeof mine[k] === 'object' ? mine[k] : {}, drift, where + k + '.')
    else if (mine && k in mine) out[k] = mine[k]
    else { drift.push(`${where}${k} missing`); out[k] = v }
  }
  for (const k of Object.keys(mine || {})) if (!(k in base) && k !== '_todo') drift.push(`${where}${k} extra`)
  return out
}
function syncFile(basePath, targetPath, check) {
  const base = read(basePath)
  const mine = fs.existsSync(targetPath) ? read(targetPath) : {}
  const drift = []
  const merged = mergeLike(base, mine, drift, '')
  const todo = mine._todo === true || (!fs.existsSync(targetPath))
  const out = (todo || drift.length) && !(mine._todo === false) ? { _todo: true, ...merged } : merged
  const text = JSON.stringify(out, null, path.basename(basePath).startsWith('lines.') ? 2 : 1) + '\n'
  if (drift.length) console.log(`${path.relative(root, targetPath)}: ${drift.length} drift (${drift.slice(0, 3).join(', ')}${drift.length > 3 ? ', …' : ''})`)
  if (!check && (!fs.existsSync(targetPath) || fs.readFileSync(targetPath, 'utf8') !== text)) fs.writeFileSync(targetPath, text)
  return drift.length
}
function addFragment(file) {
  const target = path.join(root, 'web/i18n/zh-CN.json')
  const cur = read(target)
  const frag = read(file)
  let clash = 0
  for (const [k, v] of Object.entries(frag)) {
    if (k in cur && JSON.stringify(cur[k]) !== JSON.stringify(v)) { console.error(`${k} exists with another value`); clash++; continue }
    cur[k] = v
  }
  if (clash) process.exit(1)
  fs.writeFileSync(target, JSON.stringify(cur, null, 1) + '\n')
}
function main() {
  const check = process.argv.includes('--check')
  const add = process.argv.indexOf('--add')
  if (add >= 0) addFragment(path.resolve(process.argv[add + 1]))
  let drift = 0
  const dir = path.join(root, 'web/i18n')
  for (const loc of OTHERS) drift += syncFile(path.join(dir, 'zh-CN.json'), path.join(dir, loc + '.json'), check)
  const chars = path.join(root, 'characters')
  for (const id of fs.readdirSync(chars)) {
    const base = path.join(chars, id, 'lines.zh-CN.json')
    if (fs.existsSync(base)) for (const loc of OTHERS) drift += syncFile(base, path.join(chars, id, `lines.${loc}.json`), check)
  }
  if (check && drift) process.exit(1)
}
main()
