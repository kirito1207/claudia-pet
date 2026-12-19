// 界面语言：简体中文 zh-CN、繁體中文 zh-TW、English en。
// 文字都在 web/i18n/<语言>.json（扁平的键，{名字} 是占位符）；Windows、Linux 外壳读同一份文件。
// 缺的键先用 zh-CN 的，再缺就显示键名本身。设置 language：'auto' 跟随系统，或者直接写某种语言。
;(function (root) {
  const LOCALES = ['zh-CN', 'zh-TW', 'en']
  const SETTINGS = ['auto', ...LOCALES]
  const FALLBACK = 'zh-CN'

  // 系统 / 浏览器的语言标签 → 支持的语言：繁体（台湾、香港、澳门、Hant）→ zh-TW，其他中文 → zh-CN，剩下都是 en
  function resolve(tag) {
    const s = String(tag || '').toLowerCase().replace(/_/g, '-')
    if (/^zh(-|$)/.test(s)) return /(^|-)(tw|hk|mo|hant)(-|$)/.test(s) ? 'zh-TW' : 'zh-CN'
    return 'en'
  }
  const guess = () => resolve(typeof navigator !== 'undefined' ? navigator.language : 'en')
  // 设置值 → 实际用的语言；auto、缺项、不认识的值按系统语言
  const pick = (setting, system) => (LOCALES.includes(setting) ? setting : resolve(system))

  const tables = {}
  // 默认读取：浏览器里同步 XHR（页面和 json 同源；本地文件也行，测试时给 Chromium 加 --allow-file-access-from-files），node 里读文件
  function readFile(loc) {
    try {
      if (typeof XMLHttpRequest !== 'undefined') {
        const x = new XMLHttpRequest()
        x.open('GET', `i18n/${loc}.json`, false)
        x.send()
        if (x.status === 200 || (x.status === 0 && x.responseText)) return JSON.parse(x.responseText)
        return null
      }
      return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'i18n', loc + '.json'), 'utf8'))
    } catch (e) { return null }
  }
  let loader = readFile
  function load(loc) {
    if (!tables[loc]) tables[loc] = loader(loc) || {}
    return tables[loc]
  }
  // 测试和伪语言用：直接给一张表
  function define(loc, table) { tables[loc] = table }
  function setLoader(fn) { loader = fn || readFile }

  let current = FALLBACK
  const format = (text, vars) => (vars ? text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text)
  function t(key, vars) {
    const v = load(current)[key] ?? load(FALLBACK)[key]
    return format(typeof v === 'string' ? v : key, vars)
  }

  // 把页面里 data-i18n（文字）、data-i18n-title / -placeholder / -aria-label（属性）按当前语言填上
  const ATTRS = ['title', 'placeholder', 'aria-label']
  function apply(el) {
    const scope = el || document
    for (const n of scope.querySelectorAll('[data-i18n]')) n.textContent = t(n.dataset.i18n)
    if (scope.matches?.('[data-i18n]')) scope.textContent = t(scope.dataset.i18n)
    for (const a of ATTRS) {
      const sel = `[data-i18n-${a}]`
      for (const n of [...(scope.matches?.(sel) ? [scope] : []), ...scope.querySelectorAll(sel)]) n.setAttribute(a, t(n.getAttribute('data-i18n-' + a)))
    }
  }

  // 值是一组句子的键（pet.localLines.*）：当前语言没有就用 zh-CN 的，都没有返回 null
  function list(key) {
    const v = load(current)[key] ?? load(FALLBACK)[key]
    return Array.isArray(v) ? v : null
  }

  const listeners = []
  const onChange = fn => { listeners.push(fn) }
  // 换语言：读表、改 <html lang>、重填页面文字。没变就什么也不做。返回实际用的语言
  function use(loc) {
    if (!LOCALES.includes(loc) && !tables[loc]) loc = FALLBACK
    if (loc === current && loadedOnce) return current
    loadedOnce = true
    load(FALLBACK); load(loc)
    current = loc
    if (typeof document !== 'undefined') {
      document.documentElement.lang = loc
      apply()
    }
    for (const fn of listeners) fn(loc)
    return current
  }
  let loadedOnce = false

  const api = {
    LOCALES, SETTINGS, FALLBACK, resolve, guess, pick, t, list, apply, use, onChange, define, setLoader, load,
    get current() { return current },
  }
  root.I18n = api
  if (typeof module !== 'undefined') module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
