// 外观设置（颜色、透明度、白边）的默认值和校验：桌宠画面（index.html）和设置页（settings.html）共用，默认值只写在这里。
// 外壳只存用户改过的项（缺项 = 默认 = 以前的样子），画面和设置页收到后用 resolve 补齐。
const Appearance = (() => {
  const DEFAULTS = {
    bubbleBg: '#ffffff', bubbleBgOpacity: 0.95,   // 对话气泡的底色和透明度（外框颜色跟着角色主题色，不在这里）
    bubbleText: '#4a2418', bubbleTextOpacity: 1,   // 气泡里的字
    nameText: '#6b4a3a', nameTextOpacity: 1,   // 名牌和额度共用一组：额度只有主文字跟着颜色，透明度整块一起
    textHalo: true,   // 名牌和额度的字周围那圈白边（深色背景上也看得清）；和「背景光晕」（人物身后的光）无关
  }
  const COLOR = /^#[0-9a-f]{6}$/i
  const isColor = v => typeof v === 'string' && COLOR.test(v)
  const isOpacity = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
  // 值的类型跟着默认值走：字符串 = 颜色，数字 = 透明度，布尔 = 开关
  const valid = (key, v) => typeof DEFAULTS[key] === 'string' ? isColor(v) : typeof DEFAULTS[key] === 'boolean' ? typeof v === 'boolean' : isOpacity(v)

  /** raw 里合法的项原样留下，缺的、不合法的用默认值 */
  function resolve(raw) {
    const out = {}
    for (const key of Object.keys(DEFAULTS)) out[key] = valid(key, raw?.[key]) ? raw[key] : DEFAULTS[key]
    return out
  }
  /** '#rrggbb' + 0..1 的透明度 → CSS 颜色 */
  function rgba(hex, opacity) {
    const n = parseInt(hex.slice(1), 16)
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${opacity})`
  }
  return { DEFAULTS, resolve, rgba }
})()
if (typeof module !== 'undefined') module.exports = Appearance
