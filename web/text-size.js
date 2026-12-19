// 文字大小和人物大小分开调整：
// - 设置里文字大小显示的 100% 实际是 TEXT_BASE（1.4）倍：显示值 = 外壳存的 textSize，实际倍数 = TEXT_BASE × 显示值
// - 锁着（默认）时文字的显示值 = 人物大小，k 恒为 TEXT_BASE；设置里单独拖了文字滑块就解锁，各调各的
// - k = 实际文字 ÷ 人物：气泡、名牌、额度按 k 放大；字比人大时画布（网页的 CSS 尺寸）跟着变大给字腾地方，外壳照着设窗口
// - 画布只由这两个设置值决定，不看当前有没有气泡：窗口只在调设置时变，平时不动
;(function (root) {
  const BASE = { w: 524, h: 382, foot: 62 }   // 原来固定的画布：人物上方 71 给气泡（有其他会话的小卡片排在头顶时气泡整体上挪 14，高度比不排小卡片时的 362 多 20 就是为了这个），下方 62 给名牌和额度；宽 524：人物两边各站三个小角色（排法见 minis.js 的 SCALE、FIRST_DX、PITCH），最外一个的人身最远一帧离中线 259，再各留 3 像素刚好放得下
  const TEXT_BASE = 1.4   // 文字大小显示 100% 对应的实际倍数（原来默认 100% 的 1.4 倍，2026-12 起显示为 100%）
  const range = (v, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 1 }
  const clampSize = v => range(v, 0.6, 1.6)        // 人物大小
  const clampText = v => range(v, 0.5, 1.2)        // 文字大小的显示值
  const clampActual = v => range(v, 0.5 * TEXT_BASE, 1.6 * TEXT_BASE)   // 实际文字倍数：锁着时跟人物（最大 1.6 × TEXT_BASE），解锁时显示值最大 1.2 × TEXT_BASE

  /** 设置页上文字大小显示几（锁着 = 人物大小）；外壳存的 textSize 就是这个显示值 */
  function shownText(size, textSize, linked) {
    return linked === false ? clampText(textSize === undefined ? 1 : textSize) : clampSize(size)
  }
  /** 实际的文字倍数（交给 layout） */
  function effectiveText(size, textSize, linked) {
    return TEXT_BASE * shownText(size, textSize, linked)
  }

  function layout(size, text) {
    const k = Math.round(clampActual(text) / clampSize(size) * 1e6) / 1e6   // 去掉浮点误差（1.4 × 1.6 ÷ 1.6）
    if (k <= 1) return { k, ...BASE }   // 字小了本来就放得下；底栏也不缩，人物不往下掉
    return {
      k,
      w: Math.max(BASE.w, Math.round(240 * k + 20)),   // 气泡最宽 228、额度最宽 236，放大后两边再留点
      h: BASE.h + Math.round(147 * (k - 1)),            // 气泡区 71 + 小卡片时气泡上挪的 14 + 底栏 62，都按 k 放大
      foot: Math.round(BASE.foot * k),
    }
  }

  root.TextSize = { TEXT_BASE, shownText, effectiveText, layout }
  if (typeof module !== 'undefined') module.exports = { TEXT_BASE, shownText, effectiveText, layout }
})(typeof window !== 'undefined' ? window : globalThis)
