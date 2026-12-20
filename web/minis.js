// 子代理小角色：焦点会话的 subagents 每条画一个缩小的她，站在主角左右两侧同一条地平线上（左右各一排最多 3 个，共 6 个，多的在右排末尾上方显示「+N」）。
// 每个小角色自己一个 <video>（不占 sheet-player 那个单例），播它那条记录的姿态动画；工具之间是 thinking，
// done: true 的先播一遍 happy 再淡出、让出位置。位置空出来后外侧的小角色按先来后到往内递补（arrange），横向滑过去，永远紧靠主角；换到另一侧的要穿过主角，这一滑从主角身后过（.behind），滑完回到前面。同一个小角色至少停 HOLD_MS 才换姿态，快的工具不会闪。
// 依赖 index.html / sheet-player.js 里的 anim、loadVideo、SHEET、pageHidden。
const Minis = (() => {
  // 大小、站位照用户的示意图（白底，主角人物高 359、小角色约 188 像素）：小角色高 = 主角高 × .524，主角每个原片像素画 .6412（sheet-player 的 S），所以 SCALE = .524 × .6412 ≈ .336
  const SCALE = .336, MAX = 6, HOLD_MS = 1000, HAPPY_MS = 2500, FADE_MS = 400, BEHIND_MS = 450   // BEHIND_MS：比 left 的 .35 秒过渡略长
  const STAGE_CX = 125, FEET_Y = 231.6   // 舞台（250×241）里主角的中线和脚底（#body 的底边 = 241 × (.211 + .75)）
  // 每侧三个站成一排：最里面一个离中线 FIRST_DX，往外每个再隔 PITCH；脚底都在主角脚底那条线上。
  // 示意图里（左右平均，三个位置按等间距取近似）里面一个离中线 .411 倍主角高、往外每个再隔 .455 倍（主角高 180.2，FIRST_DX = 74、PITCH = 82）：相邻两个的头发几乎挨着，里面两个压在主角裙摆边上，画在主角前面（#minis 在 #impact 后面）
  const FIRST_DX = 74, PITCH = 82
  // 它自己又派出子代理（姿态 delegating）时和主角一致播 busy，不播派活原片（原片里自带两个小人）
  const CLIP_OF_POSE = { delegating: 'busy' }
  const minis = new Map(), retired = new Set()
  let tickTimer = 0, extra = 0

  const layer = () => $('minis')
  const slotX = i => STAGE_CX + (i % 2 ? 1 : -1) * (FIRST_DX + (i >> 1) * PITCH)
  function freeSlot() {
    const used = new Set([...minis.values()].map(m => m.slot))
    for (let i = 0; i < MAX; i++) if (!used.has(i)) return i
    return -1
  }

  // 站到某个位置：left 有 CSS 过渡，换位置时横向滑过去（脚底那条线 top 不动）。
  // 换到另一侧（离中线的偏移变号）的这一滑要穿过主角：这段时间加 .behind，从主角身后过去，滑完（transitionend，或 BEHIND_MS 兜底）再回到前面
  function place(m, slot) {
    const moved = m.placed && slot !== m.slot
    const crosses = moved && slot % 2 !== m.slot % 2
    m.slot = slot; m.placed = true
    m.el.style.left = slotX(slot) - SHEET.centerX * SCALE + 'px'
    if (crosses || (moved && m.el.classList.contains('behind'))) {   // 滑到一半又换位置：过渡从当前位置重新开始，继续在身后，兜底计时重来
      m.el.classList.add('behind')
      clearTimeout(m.behindTimer)
      m.behindTimer = setTimeout(() => unbehind(m), BEHIND_MS)
    }
  }
  function unbehind(m) { clearTimeout(m.behindTimer); m.el.classList.remove('behind') }
  // 往内递补：done / 正在走的小角色留在原位直到消失；其余按先来后到依次站到没被占的最里面的位置，中间不留空位
  function arrange() {
    const held = new Set([...minis.values()].filter(m => m.done || m.leaving).map(m => m.slot))
    let slot = 0
    for (const m of minis.values()) {
      if (m.done || m.leaving) continue
      while (held.has(slot)) slot++
      place(m, slot++)
    }
  }

  function create(id) {
    const el = document.createElement('div')
    el.className = 'mini'; el.dataset.id = id
    el.style.width = SHEET.w * SCALE + 'px'; el.style.height = SHEET.h * SCALE + 'px'
    el.style.top = FEET_Y - SHEET.feetY * SCALE + 'px'
    layer().appendChild(el)
    el.addEventListener('transitionend', e => { if (e.target === el && e.propertyName === 'left') unbehind(m) })
    requestAnimationFrame(() => el.classList.add('on'))
    const m = { id, el, slot: 0, placed: false, behindTimer: 0, pose: null, want: null, done: false, shownAt: 0, timer: 0, leaveTimer: 0, layers: [], leaving: false }
    place(m, freeSlot())
    minis.set(id, m)
    if (!tickTimer) tickTimer = setInterval(tick, 60)
    return m
  }

  function seek(c, frame) { if (c.v.readyState >= 1) c.v.currentTime = (frame + .02) / c.fps }

  function start(m, pose) {
    const clip = CLIP_OF_POSE[pose] || pose
    const a = anim(clip) || anim('thinking')
    if (!a) return
    m.pose = pose; m.shownAt = Date.now(); m.el.dataset.pose = pose; m.el.dataset.clip = clip
    const v = document.createElement('video')
    v.muted = true; v.playsInline = true; v.preload = 'auto'
    const c = { v, fps: a.fps || SHEET.fps, from: a.from || 0, to: a.to ?? (a.frames ?? SHEET.frames) - 1, loop: !!a.loop, cycle: a.cycle, ready: false, ended: false, cancel: null }
    m.layers.push(c)
    const ready = () => {
      if (c.ready || !m.layers.includes(c)) return
      c.ready = true
      v.classList.add('on'); v.play().catch(() => {})
      for (const old of m.layers.filter(x => x !== c)) setTimeout(() => dropLayer(m, old), 200)
    }
    c.cancel = loadVideo(a.urls[0], blob => {
      if (!m.layers.includes(c)) return
      v.addEventListener('loadeddata', () => {
        if (!m.layers.includes(c)) return
        v.addEventListener('seeked', ready, { once: true })
        seek(c, c.from)
        setTimeout(ready, 400)   // 跳到同一个位置时不发 seeked：兜底
      }, { once: true })
      v.src = blob
    }, () => {})
    m.el.appendChild(v)
  }
  function dropLayer(m, c) {
    const i = m.layers.indexOf(c)
    if (i < 0 || i === m.layers.length - 1) return   // 最新的一层不能扔
    m.layers.splice(i, 1)
    c.cancel?.(); c.v.pause(); c.v.removeAttribute('src'); c.v.remove()
  }

  // 同一个小角色至少停 HOLD_MS 再换姿态；done 的换成 happy、演完淡出
  function update(m) {
    if (m.leaving) return
    if (m.pose !== m.want) {
      clearTimeout(m.timer)
      const wait = m.shownAt + HOLD_MS - Date.now()
      if (m.pose && wait > 0) { m.timer = setTimeout(() => update(m), wait); return }
      start(m, m.want)
    }
    if (m.done && m.pose === 'happy' && !m.leaveTimer) m.leaveTimer = setTimeout(() => leave(m, true), HAPPY_MS)
  }
  function leave(m, finished) {
    if (m.leaving) return
    m.leaving = true
    clearTimeout(m.timer); clearTimeout(m.leaveTimer)
    if (finished) retired.add(m.id)
    m.el.classList.remove('on')
    setTimeout(() => {
      for (const c of m.layers) { c.cancel?.(); c.v.pause(); c.v.removeAttribute('src') }
      clearTimeout(m.behindTimer); m.el.remove(); minis.delete(m.id)
      render()
    }, FADE_MS)
  }

  // 每 60 毫秒看一眼每个小角色播到哪一帧：到循环段末尾跳回开头，播一遍的停在最后一帧（规则同 sheet-player 的 videoLoop）
  function tick() {
    if (!minis.size) { clearInterval(tickTimer); tickTimer = 0; return }
    for (const m of minis.values()) {
      const c = m.layers[m.layers.length - 1]
      if (!c?.ready) continue
      const v = c.v
      if (pageHidden) { if (!v.paused) v.pause(); continue }
      if (v.paused && !c.ended) v.play().catch(() => {})
      const t = v.currentTime * c.fps
      if (c.cycle && t >= c.cycle[1] + .9) seek(c, c.cycle[0])
      else if (c.loop && (t >= c.to + .9 || v.ended)) seek(c, c.from)
      else if (!c.loop && !c.cycle && !c.ended && (t >= c.to || v.ended)) { c.ended = true; v.pause(); seek(c, c.to) }
    }
  }

  let list = []
  function render() {
    arrange()
    for (const s of list) {
      if (retired.has(s.id) || minis.has(s.id) || freeSlot() < 0) continue
      const m = create(s.id)
      m.want = s.done ? 'happy' : s.pose; m.done = s.done
      update(m)
    }
    extra = list.filter(s => !retired.has(s.id) && !minis.has(s.id)).length
    const more = $('minimore')
    more.style.left = slotX(MAX - 1) + 'px'; more.style.top = FEET_Y - SHEET.charH * SCALE - 22 + 'px'   // 右排最外一个的头顶上方
    more.textContent = extra > 0 ? `+${extra}` : ''
    more.classList.toggle('on', extra > 0)
  }

  // subs：[{ id, pose, done }]，顺序就是先来后到
  function sync(subs) {
    list = subs
    const ids = new Set(subs.map(s => s.id))
    for (const id of retired) if (!ids.has(id)) retired.delete(id)   // 记录没了才忘掉，不然 done 的又画回来
    for (const s of subs) {
      const m = minis.get(s.id)
      if (!m) continue
      m.want = s.done ? 'happy' : s.pose; m.done = s.done
      update(m)
    }
    for (const m of minis.values()) if (!ids.has(m.id)) leave(m, false)
    render()
  }
  function clear() { list = []; for (const m of [...minis.values()]) leave(m, false); retired.clear(); render() }
  // 挂在小角色 <video> 上的 blob 地址：sheet-player 缓存清理时不能释放
  const srcsInUse = () => [...minis.values()].flatMap(m => m.layers.map(c => c.v.src)).filter(Boolean)
  const state = () => [...minis.values()].filter(m => !m.leaving).map(m => ({ id: m.id, pose: m.pose, slot: m.slot, side: m.slot % 2 ? 'right' : 'left', done: m.done })).sort((a, b) => a.slot - b.slot)

  return { sync, clear, srcsInUse, state, get extra() { return extra }, HOLD_MS, MAX }
})()
