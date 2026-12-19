// 外观设置（颜色、透明度、白边）的默认值和校验：桌宠画面（index.html）和设置页（settings.html）共用，默认值只写在这里。
// 外壳只存用户改过的项（缺项 = 默认 = 以前的样子），画面和设置页收到后用 resolve 补齐。
const Appearance = (() => {
  const DEFAULTS = {
    bubbleBg: '#ffffff', bubbleBgOpacity: 0.95,   // 对话气泡的底色和透明度（外框颜色跟着角色主题色，不在这里）
  }
  const COLOR = /^#[0-9a-f]{6}$/i
  const isColor = v => typeof v === 'string' && COLOR.test(v)
  const isOpacity = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
  const VALID = { bubbleBg: isColor, bubbleBgOpacity: isOpacity }

  /** raw 里合法的项原样留下，缺的、不合法的用默认值 */
  function resolve(raw) {
    const out = {}
    for (const key of Object.keys(DEFAULTS)) out[key] = VALID[key](raw?.[key]) ? raw[key] : DEFAULTS[key]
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
