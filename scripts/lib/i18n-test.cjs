// Shared by the page tests: browser launch options, the character info as the shells hand it to the page, and a pseudo-locale.
const fs = require('fs')
const path = require('path')
const root = path.resolve(__dirname, '../..')
const LOCALES = ['zh-CN', 'zh-TW', 'en']

// The pages read web/i18n/*.json with XMLHttpRequest, which Chromium allows on file:// only with this flag.
const launchOptions = { channel: 'msedge', headless: true, args: ['--allow-file-access-from-files'] }

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))

// character.json plus lineTables { locale: { greeting, lines, clipLines } } from lines.<locale>.json, the shape Store.Manifest / store.py give the page
function readCharacter(dir) {
  const info = readJson(path.join(dir, 'character.json'))
  info.lineTables = {}
  for (const loc of LOCALES) {
    const file = path.join(dir, `lines.${loc}.json`)
    if (fs.existsSync(file)) info.lineTables[loc] = readJson(file)
  }
  return info
}

// The character as the pet page gets it from a shell: poses, sheets and videos become file URLs of this checkout
function pageCharacter(id = 'claude') {
  const { pathToFileURL } = require('url')
  const dir = path.join(root, 'characters', id)
  const info = readCharacter(dir)
  const urls = (sub, ext) => Object.fromEntries(fs.readdirSync(path.join(dir, sub)).filter(f => f.endsWith(ext)).map(f => [f.slice(0, -ext.length), pathToFileURL(path.join(dir, sub, f)).href]))
  info.poses = {}
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.webp'))) (info.poses[file.replace('.webp', '').split('-')[0]] ||= []).push(pathToFileURL(path.join(dir, file)).href)
  info.sheets = urls('anim', '.webp')
  info.videos = urls('anim', '.webm')
  return info
}

// A locale 40% longer than zh-CN: every CJK character becomes two Latin letters (about the width an English translation takes), plus filler words, so layout overflow shows up before real translations exist.
// Placeholders such as {name} stay, so formatting still works.
function pseudoText(text) {
  const latin = text.replace(/[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/g, '§').replace(/§+/g, run => {
    let out = ''
    for (let i = 0; i < run.length; i++) out += (i % 3 === 0 ? ' ' : '') + 'ma'
    return out.trim()
  })
  const extra = Math.ceil(latin.length * 0.4)
  return latin + (extra > 0 ? ' ' + 'lorem ipsum dolor sit amet consectetur'.slice(0, Math.max(extra - 1, 1)).trim() : '')
}
function pseudoTable(base) {
  const out = {}
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith('_')) continue
    if (k.startsWith('language.name.')) { out[k] = v; continue }   // a language is always written in itself
    out[k] = Array.isArray(v) ? v.map(pseudoText) : typeof v === 'string' ? pseudoText(v) : v
  }
  return out
}
// Passing this to I18n.define in a page puts the page into the pseudo-locale 'en-x-pseudo'
const PSEUDO = 'en-x-pseudo'
const pseudoZh = () => pseudoTable(readJson(path.join(root, 'web/i18n/zh-CN.json')))

module.exports = { root, LOCALES, launchOptions, readJson, readCharacter, pageCharacter, pseudoText, pseudoTable, pseudoZh, PSEUDO }
