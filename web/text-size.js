// 文字大小和人物大小分开调整：
// - 锁着（默认）时文字 = 人物，和以前一样；设置里单独拖了文字滑块就解锁，各调各的
// - k = 文字 ÷ 人物：气泡、名牌、额度按 k 放大；字比人大时画布（网页的 CSS 尺寸）跟着变大给字腾地方，外壳照着设窗口
// - 画布只由这两个设置值决定，不看当前有没有气泡：窗口只在调设置时变，平时不动
;(function (root) {
  const BASE = { w: 380, h: 382, foot: 62 }   // 原来固定的画布：人物上方 71 给气泡（有其他会话的小卡片排在头顶时气泡整体上挪 14，高度比不排小卡片时的 362 多 20 就是为了这个），下方 62 给名牌和额度；宽 380：派活里左边的小人跑到最远时 330 还会被切掉（2026-11-26）；人物两边各站三个小角色（排法见 minis.js 的 FIRST_DX、PITCH），最外一个的人身最远一帧离中线 176，再各留 3 像素也放得下
  const clamp = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(1.6, Math.max(0.6, n)) : 1 }

  function effectiveText(size, textSize, linked) {
    return linked === false ? clamp(textSize === undefined ? 1 : textSize) : clamp(size)
  }

  function layout(size, text) {
    const k = clamp(text) / clamp(size)
    if (k <= 1) return { k, ...BASE }   // 字小了本来就放得下；底栏也不缩，人物不往下掉
    return {
      k,
      w: Math.max(BASE.w, Math.round(240 * k + 20)),   // 气泡最宽 228、额度最宽 236，放大后两边再留点
      h: BASE.h + Math.round(147 * (k - 1)),            // 气泡区 71 + 小卡片时气泡上挪的 14 + 底栏 62，都按 k 放大
      foot: Math.round(BASE.foot * k),
    }
  }

  root.TextSize = { effectiveText, layout }
  if (typeof module !== 'undefined') module.exports = { effectiveText, layout }
})(typeof window !== 'undefined' ? window : globalThis)
