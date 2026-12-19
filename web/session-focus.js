// 焦点会话：插件在每个会话的状态里写 focus: { state: 'focused' | 'blurred' | 'unknown', ts }（窗口焦点最近一次变化）。
// 规则：最近一次变成 focused 的会话，要连续停够 debounceMs 才算「当前会话」（点一下又切走的不算）；
// 全部会话都失焦（用户在别的 App 里）时保留上一个当前会话；没有任何会话带焦点数据时（插件新开的会话都是 unknown、还没切过窗口，或旧插件没有 focus 字段），
// 当前会话 = 最近有动静的那个（会话状态的 ts）；没有任何会话时 on = false。
// 纯函数式：不设定时器，返回的 wait 是离「候选转正」还差多少毫秒，由调用方到点再调一次 observe。
;(function (root) {
  const hasFocusData = e => e?.focus && typeof e.focus === 'object' && (e.focus.state === 'focused' || e.focus.state === 'blurred')
  const focusTs = e => (Number.isFinite(e.focus.ts) ? e.focus.ts : 0)

  function create(debounceMs = 500) {
    let adopted = null, candidate = null
    return {
      // entries：[[会话id, 状态], …]；now：毫秒。返回 { on, sid, wait }：sid = 当前会话（还没有转正的就取最近有动静的那个）
      observe(entries, now) {
        if (!entries.length) { adopted = candidate = null; return { on: false, sid: null, wait: 0 } }
        const withData = entries.filter(([, e]) => hasFocusData(e))
        if (!withData.length) adopted = null
        const focused = withData.filter(([, e]) => e.focus.state === 'focused').sort((a, b) => focusTs(b[1]) - focusTs(a[1]))
        const top = focused.length ? focused[0][0] : null
        if (!top || top === adopted) candidate = null
        else if (candidate?.sid !== top) candidate = { sid: top, since: now }
        if (candidate && now - candidate.since >= debounceMs) { adopted = candidate.sid; candidate = null }
        const latest = entries.reduce((best, x) => (!best || Number(x[1].ts || 0) > Number(best[1].ts || 0) ? x : best), null)
        return { on: true, sid: adopted ?? latest[0], wait: candidate ? Math.max(1, debounceMs - (now - candidate.since)) : 0 }
      },
    }
  }

  root.SessionFocus = { create }
  if (typeof module !== 'undefined') module.exports = { create }
})(typeof window !== 'undefined' ? window : globalThis)
