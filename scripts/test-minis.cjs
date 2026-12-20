// 焦点会话：主角跟着当前会话（有会话报告过焦点就跟焦点，否则跟最近有动静的）、子代理小角色站两侧、其他在干活的会话是头顶上方的小卡片。
// Requires Playwright (NODE_PATH may point to the bundled runtime's node_modules).
const { chromium } = require('playwright')
const fs = require('fs')
const { launchOptions, readCharacter } = require('./lib/i18n-test.cjs');
const os = require('os')
const path = require('path')
const { pathToFileURL } = require('url')
const assert = require('assert/strict')
const root = path.resolve(__dirname, '..')
const dir = path.join(root, 'characters/claude')
const url = f => pathToFileURL(f).href
const TextSize = require(path.join(root, 'web/text-size.js'))
const BASE = TextSize.layout(1, 1)   // 页面自己不调 setSizes（k = 1）时的画布，测试页的视口就是它
const previewDir = process.env.MINIS_PREVIEW_DIR || path.join(os.tmpdir(), 'claudia-minis-preview')
fs.mkdirSync(previewDir, { recursive: true })

function manifest() {
  const info = readCharacter(dir)
  info.poses = {}; info.sheets = {}; info.videos = {}
  for (const f of fs.readdirSync(path.join(dir, 'anim')).filter(f => f.endsWith('.webm'))) info.videos[f.replace(/\.webm$/, '')] = url(path.join(dir, 'anim', f))
  return { characters: { claude: info } }
}

;(async () => {
  const m = manifest()
  const browser = await chromium.launch(launchOptions)
  const errors = []
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const boot = async (opts = {}, b = browser) => {
    const page = await b.newPage({ locale: 'zh-CN', viewport: { width: BASE.w, height: BASE.h }, ...opts })
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: msg => window.messages.push(msg) } } })
    await page.goto(url(path.join(root, 'web/index.html')))
    await page.evaluate(m => { init(m); setBehavior({ idleEnabled: false }) }, m)
    await page.waitForFunction(() => charId === 'claude' && !characterTarget && sheet?.img)
    return page
  }
  // list：[{ sid, pose, event?, focus?: 'focused'|'blurred'|'unknown', subs?: [{ id, pose, done? }], ago?: 比现在早几秒有动静 }]；ts 默认取现在
  const feed = (page, list) => page.evaluate(list => {
    const now = Date.now() / 1000
    setSessionStates('claude', list.map(x => { const t = now - (x.ago || 0)
      return { sid: x.sid, pose: x.pose, event: x.event || 'PreToolUse', ts: t,
        ...(x.focus ? { focus: { state: x.focus, ts: t } } : {}),
        ...(x.subs ? { subagents: x.subs.map(s => ({ id: s.id, pose: s.pose, ts: t, done: !!s.done })) } : {}) } }))
  }, list)
  const focusSid = page => page.evaluate(() => focusView.sid)
  const mainClip = page => page.evaluate(() => (sheet?.url ? decodeURIComponent(sheet.url).split('/').pop().replace(/\.[^.]+$/, '') : null))
  const waitPose = (page, p, timeout = 10000) => page.waitForFunction(p => pose === p, p, { timeout })
  const sess = (sid, pose, focus, extra = {}) => ({ sid, pose, focus, ...extra })
  // 用户的示意图（白底，1139×588，images/4.png）量下来的像素：主角头发顶到鞋底 359（y 170–528），小角色头发顶到鞋底约 188（y 337–524，右边最外一个 338–526），
  // 每侧三个小角色的鞋底中点离主角鞋底中点（x 571.5）左右取平均 148 / 314 / 473.25（左 153 / 318.5 / 471.5，右 143 / 309.5 / 475；里面一个左右差 10，左边的更远），
  // 主角裙摆的边在 x 510 和 645（离鞋底中点 左 61.5、右 73.5）；相邻两个小角色的人身之间留 7–10 的缝，几乎挨着。
  // 一律按「占主角高度的比例」比，示意图的截图倍数不影响
  const MOCK = { mainH: 359, miniH: 188, offsets: [148, 314, 473.25], hemLeft: 61.5, hemRight: 73.5 }
  const TOL = .05
  // 窗口像素下的几何：小角色的人身（不含透明边）、主角的脚底和头顶区、小卡片、「+N」
  const geometry = page => page.evaluate(() => {
    const c = SHEET, box = el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom } }
    const stage = $('stage').getBoundingClientRect(), body = $('body')
    const mainS = body.offsetHeight * 638 / 640 / c.charH   // 主角每个原片像素画多大（sheet-player 的 S）
    const bodyL = stage.left + body.offsetLeft, bodyT = stage.top + body.offsetTop
    return {
      mainFeet: bodyT + body.offsetHeight, mainS, mainCx: bodyL + body.offsetWidth / 2,
      mainH: c.charH * mainS,
      head: { l: bodyL + body.offsetWidth * .25, r: bodyL + body.offsetWidth * .75, t: bodyT, b: bodyT + body.offsetHeight * .35 },
      minis: [...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(), S = r.width / c.w
        return { l: r.left + (c.centerX - 119) * S, r: r.left + (c.centerX + 119) * S, t: r.top + (c.feetY - c.charH) * S, b: r.top + c.feetY * S, h: c.charH * S, cx: r.left + c.centerX * S, S } }),
      cards: [...document.querySelectorAll('#cardrow .scard')].map(box),
      more: box($('minimore')), vw: innerWidth,
    }
  })
  const overlap = (a, b) => !(a.r <= b.l || a.l >= b.r || a.b <= b.t || a.t >= b.b)
  // 人身 = 每帧里透明度 ≥ BODY_ALPHA 的像素中最大的一块相连区域（8 邻接），不含零星的光点和软光晕。
  // 每个姿态的片子里，人身离中线 SHEET.centerX 最远伸出多少（原片像素，所有帧里取最大）：逐帧解码、画到 canvas 上读回，范围和小角色播放的一样（anim() 的 from..to）。
  // canvas 读回要求视频不跨源，所以单开一个允许读本地文件的浏览器
  const BODY_ALPHA = 200
  const measureBodies = async poses => {
    const mb = await chromium.launch(launchOptions)
    try {
      const page = await boot({}, mb)
      return await page.evaluate(async ({ poses, thr }) => {
        const W = SHEET.w, H = SHEET.h
        const cv = document.createElement('canvas'); cv.width = W; cv.height = H
        const ctx = cv.getContext('2d', { willReadFrequently: true }), out = {}
        const label = new Int32Array(W * H), stack = new Int32Array(W * H)
        const bodyExtent = d => {   // 最大一块相连区域的左右边界
          label.fill(0)
          let best = null, id = 0
          for (let s = 0; s < W * H; s++) {
            if (label[s] || d[s * 4 + 3] < thr) continue
            let sp = 0, n = 0, l = W, r = -1
            stack[sp++] = s; label[s] = ++id
            while (sp) {
              const p = stack[--sp], x = p % W, y = (p / W) | 0
              n++; if (x < l) l = x; if (x > r) r = x
              for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx, ny = y + dy
                if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
                const q = ny * W + nx
                if (!label[q] && d[q * 4 + 3] >= thr) { label[q] = id; stack[sp++] = q }
              }
            }
            if (!best || n > best.n) best = { n, l, r }
          }
          return best
        }
        for (const p of poses) {
          const a = anim(p), from = a.from || 0, to = a.to ?? (a.frames ?? SHEET.frames) - 1, fps = a.fps || SHEET.fps
          const src = await new Promise(res => loadVideo(a.urls[0], res, () => res(null)))
          const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = src
          await new Promise(res => v.addEventListener('loadeddata', res, { once: true }))
          let left = 0, right = 0
          for (let f = from; f <= to; f++) {
            v.currentTime = (f + .02) / fps
            await new Promise(res => v.addEventListener('seeked', res, { once: true }))
            ctx.clearRect(0, 0, W, H); ctx.drawImage(v, 0, 0)
            const b = bodyExtent(ctx.getImageData(0, 0, W, H).data)
            if (b) { left = Math.max(left, SHEET.centerX - b.l); right = Math.max(right, b.r + 1 - SHEET.centerX) }
          }
          out[p] = { left, right, frames: to - from + 1 }
        }
        return out
      }, { poses, thr: BODY_ALPHA })
    } finally { await mb.close() }
  }

  try {
    // ---- 1. 防抖：点到 0.3 秒就切走的不算，停够 0.6 秒的才算；全部失焦保留上一个 ----
    {
      const page = await boot()
      await feed(page, [sess('A', 'reading', 'focused'), sess('B', 'writing', 'blurred')])
      await page.waitForFunction(() => focusView.on && focusView.sid === 'A', null, { timeout: 3000 })
      await feed(page, [sess('A', 'reading', 'blurred'), sess('B', 'writing', 'focused')])
      await sleep(300)
      await feed(page, [sess('A', 'reading', 'focused'), sess('B', 'writing', 'blurred')])
      await sleep(400)
      assert.equal(await focusSid(page), 'A', 'a 0.3 s focus on B must be ignored')
      await feed(page, [sess('A', 'reading', 'blurred'), sess('B', 'writing', 'focused')])
      await sleep(250)
      assert.equal(await focusSid(page), 'A', 'B is still within the 0.5 s debounce')
      await sleep(450)   // 共 0.7 秒
      assert.equal(await focusSid(page), 'B', 'a 0.6 s focus on B must be adopted')
      await feed(page, [sess('A', 'reading', 'blurred'), sess('B', 'writing', 'blurred')])
      await sleep(1300)
      assert.equal(await focusSid(page), 'B', 'all blurred keeps the last adopted session')
      // ---- 2. 主角跟着焦点会话；切换后换过去；别的会话写的 claude-state 不管 ----
      await waitPose(page, 'writing')
      await page.evaluate(() => applyCharState('claude', { sid: 'A', pose: 'running', event: 'PreToolUse', tool: 'Bash', ts: Date.now() / 1000 }))
      await sleep(600)
      assert.equal(await page.evaluate(() => pose), 'writing', 'a claude-state written by a non-focused session must not move the main character')
      await feed(page, [sess('A', 'reading', 'focused'), sess('B', 'writing', 'blurred')])
      await waitPose(page, 'reading', 3000)   // 0.5 秒防抖 + 立刻换（不等最短停留）
      // 当前会话闲着：主角待机
      await feed(page, [sess('A', 'idle', 'focused', { event: 'Stop' }), sess('B', 'writing', 'blurred')])
      await waitPose(page, 'idle')
      assert.deepEqual(await page.evaluate(() => [...focusView.cards.keys()]), ['B'], 'the busy non-focused session is a card')
      // ---- 3. ts 刷新（焦点变化）但姿态、事件不变：不重演 ----
      await feed(page, [sess('A', 'writing', 'focused'), sess('B', 'writing', 'blurred')])
      await waitPose(page, 'writing')
      await sleep(300)
      await page.evaluate(() => { window.shows = 0; const o = show; show = function (...a) { window.shows++; return o.apply(this, a) } })
      for (let i = 0; i < 3; i++) { await feed(page, [sess('A', 'writing', 'focused'), sess('B', 'writing', 'blurred')]); await sleep(150) }
      await feed(page, [sess('A', 'writing', 'blurred'), sess('B', 'writing', 'blurred')])
      await sleep(1200)
      assert.equal(await page.evaluate(() => window.shows), 0, 'a refreshed ts with the same pose and event must not replay the pose')
      await page.close()
    }

    // ---- 4. 派活 / 只在等子代理：播待机不播「派活」；自己在做事（思考没子代理、读写搜跑）照演 ----
    {
      const page = await boot()
      await feed(page, [sess('A', 'delegating', 'focused')])
      await waitPose(page, 'idle')
      await page.waitForFunction(() => sheet?.url)
      assert.ok(!(await mainClip(page)).includes('派活'), 'delegating must not play the 派活 clip')
      assert.equal(await page.evaluate(() => Minis.state().length), 0)
      await feed(page, [sess('A', 'thinking', 'focused')])
      await waitPose(page, 'thinking')
      await feed(page, [sess('A', 'thinking', 'focused', { subs: [{ id: 'x1', pose: 'reading' }] })])
      await waitPose(page, 'idle')
      assert.ok(!(await mainClip(page)).includes('忙碌'), 'waiting only on subagents does not play the busy clip')
      await feed(page, [sess('A', 'thinking', 'focused', { subs: [] })])
      await waitPose(page, 'thinking')
      await page.close()
    }

    // ---- 4b. 只在等子代理：待机 + 闲置随机小动作（全部分组，含走路），间隔 / 开关 / 频率都是闲置设置的；自己在做事照演并不抽小动作 ----
    {
      const twoSubs = { subs: [{ id: 'a1', pose: 'reading' }, { id: 'a2', pose: 'writing' }] }
      const minisCount = p => p.evaluate(() => Minis.state().length)
      const demoCount = p => p.evaluate(() => document.querySelectorAll('#cards > .scard').length)
      const waiting = async () => {
        const p = await boot()
        await feed(p, [sess('A', 'delegating', 'focused', twoSubs)])
        await p.waitForFunction(() => Minis.state().length === 2 && pose === 'idle')
        await p.evaluate(() => setBehavior({ idleEnabled: true, idleFrequency: 'normal' }))
        return p
      }
      // (1) 派活 + 2 个子代理：idleTick 抽到小动作（Math.random = 0 抽第一组第一个），演完回待机，小角色一直是 2 个
      {
        const page = await waiting()
        assert.equal(await page.evaluate(() => aiActivity()), null, 'waiting only on subagents is not working')
        await page.evaluate(() => { Math.random = () => 0; idleTick() })
        const action = await page.evaluate(() => pose)
        assert.notEqual(action, 'idle', 'idleTick must start a random small action while only waiting on subagents')
        assert.equal(await minisCount(page), 2, 'minis stay while the main character plays the small action')
        assert.equal(await demoCount(page), 0, 'no demo cards during the small action')
        // 演到一半来了新的思考 / 派活事件：不打断小动作（事件的换姿态要等最短停留 2.5 秒，所以等过这段再看）
        await feed(page, [sess('A', 'thinking', 'focused', twoSubs)])
        await sleep(2800)
        assert.equal(await page.evaluate(() => pose), action, 'a new thinking event must not cut the small action short')
        await page.waitForFunction(() => pose === 'idle', null, { timeout: 8000 })
        await page.evaluate(() => idleTick())
        assert.equal(await page.evaluate(() => pose), action)
        await feed(page, [sess('A', 'delegating', 'focused', twoSubs)])
        await sleep(2800)
        assert.equal(await page.evaluate(() => pose), action, 'a new delegating event must not cut the small action short')
        await page.waitForFunction(() => pose === 'idle', null, { timeout: 15000 })   // 小动作自己回待机，不是回忙碌
        assert.equal(await minisCount(page), 2)
        assert.ok(!(await mainClip(page)).includes('忙碌') && !(await mainClip(page)).includes('派活'))
        // 子代理在跑：每秒刷新 lastActive，她不会睡着（idleTick 的睡觉判断看 Date.now() - lastActive）
        await page.evaluate(() => { lastActive = Date.now() - 20 * 60 * 1000 })
        await page.waitForFunction(() => Date.now() - lastActive < 1500, null, { timeout: 3000 })
        await page.close()
      }
      // (1b) 走路分组不过滤：Math.random 取最后一组（走路）：演走路、发走路指令给外壳，小角色留在页面里（窗口由外壳挪，小角色跟着），走完回待机
      {
        const page = await waiting()
        await page.evaluate(() => { window.messages.length = 0; Math.random = () => .999; idleTick() })
        const walk = await page.evaluate(() => ({ pose, walking: !!walking, walkable: !!anim(pose)?.walk }))
        assert.ok(walk.walking && walk.walkable, `the last action group is walking: ${JSON.stringify(walk)}`)
        await page.waitForFunction(() => window.messages.some(m => m.walk && m.walk.speed > 0), null, { timeout: 8000 })
        const rel = () => page.evaluate(() => { const b = $('body').getBoundingClientRect(); return [...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.left - b.left), Math.round(r.top - b.top)] }) })
        const before = await rel()
        await sleep(1500)
        assert.equal(await minisCount(page), 2, 'both minis stay while she walks')
        assert.deepEqual(await rel(), before, 'minis keep their place relative to her while she walks')
        await page.evaluate(() => walkEnded('done'))
        await page.waitForFunction(() => pose === 'idle' && !walking, null, { timeout: 8000 })
        assert.equal(await minisCount(page), 2)
        await page.close()
      }
      // (2) 间隔跟频率设置走（Math.random = .5 时 delay 正好是设置的间隔）；开关关掉不抽
      {
        const page = await waiting()
        const delays = await page.evaluate(() => {
          Math.random = () => .5
          const got = {}, orig = window.setTimeout
          window.setTimeout = (fn, ms, ...r) => { got.last = ms; return orig(fn, ms, ...r) }
          for (const f of ['quiet', 'normal', 'lively']) { setBehavior({ idleEnabled: true, idleFrequency: f }); got[f] = got.last }
          window.setTimeout = orig
          return { ...got, policy: ['quiet', 'normal', 'lively'].map(f => IdlePolicy.delay(IdlePolicy.normalize({ idleFrequency: f }), .5)) }
        })
        assert.deepEqual([delays.quiet, delays.normal, delays.lively], delays.policy, 'the scheduled delay is the idle policy delay for the frequency')
        assert.deepEqual([delays.quiet, delays.normal, delays.lively], [90000, 45000, 20000], 'quiet / normal / lively intervals')
        await page.evaluate(() => { setBehavior({ idleEnabled: false }); Math.random = () => 0; idleTick() })
        await sleep(400)
        assert.equal(await page.evaluate(() => pose), 'idle', 'idleEnabled false: no small action while waiting on subagents')
        assert.equal(await minisCount(page), 2)
        await page.close()
      }
      // (3) 自己在读 + 1 个子代理：主角读，1 个小角色，不抽小动作
      {
        const page = await boot()
        await page.evaluate(() => setBehavior({ idleEnabled: true, idleFrequency: 'normal' }))
        await feed(page, [sess('A', 'reading', 'focused', { subs: [{ id: 'a1', pose: 'running' }] })])
        await page.waitForFunction(() => Minis.state().length === 1 && pose === 'reading')
        assert.equal(await page.evaluate(() => aiActivity()), 'work')
        await page.evaluate(() => { Math.random = () => 0; idleTick() })
        await sleep(400)
        assert.equal(await page.evaluate(() => pose), 'reading', 'her own work pose is played and no small action interrupts it')
        assert.equal(await minisCount(page), 1)
        // 工作姿态换成「思考」（子代理还在跑）：播待机；子代理撤光、她又在思考：回到思考
        await feed(page, [sess('A', 'thinking', 'focused', { subs: [{ id: 'a1', pose: 'running' }] })])
        await waitPose(page, 'idle')
        await feed(page, [sess('A', 'thinking', 'focused', { subs: [] })])
        await waitPose(page, 'thinking')
        // 子代理都已完成（done，小角色还会站 5 秒）：没有在跑的，她自己在思考
        await feed(page, [sess('A', 'thinking', 'focused', { subs: [{ id: 'a1', pose: 'happy', done: true }] })])
        await page.waitForFunction(() => Minis.state().length === 1)
        await waitPose(page, 'thinking')
        assert.equal(await page.evaluate(() => aiActivity()), 'work', 'only done subagents: she is not waiting, thinking counts as work')
        await page.close()
      }
      // (4) 派活、没有子代理数据：待机，不播派活（8 段另验不同焦点数据下的播放记录）；(5) 没有示意卡片
      {
        const page = await boot()
        await feed(page, [sess('A', 'delegating', 'focused')])
        await waitPose(page, 'idle')
        await sleep(500)
        assert.equal(await page.evaluate(() => aiActivity()), null)
        assert.equal(await demoCount(page), 0, 'delegating without subagents: no demo cards')
        await page.close()
      }
    }

    // ---- 5. 7 个子代理：6 个小角色（左 3 右 3）+「+1」；每个有自己的 <video>；位置不压主角和别的小角色 ----
    {
      const page = await boot({ deviceScaleFactor: 2 })
      const subs = ['reading', 'writing', 'searching', 'running', 'delegating', 'asking', 'thinking'].map((p, i) => ({ id: 's' + i, pose: p }))
      await feed(page, [sess('A', 'thinking', 'focused', { subs })])
      await page.waitForFunction(() => Minis.state().length === 6 && document.querySelectorAll('.mini video.on').length === 6, null, { timeout: 8000 })
      const st = await page.evaluate(() => ({ state: Minis.state(), more: $('minimore').textContent, on: $('minimore').classList.contains('on'),
        videos: document.querySelectorAll('.mini video').length }))
      assert.equal(st.state.filter(x => x.side === 'left').length, 3)
      assert.equal(st.state.filter(x => x.side === 'right').length, 3)
      assert.equal(st.more, '+1'); assert.ok(st.on)
      assert.equal(st.videos, 6, 'one <video> per mini')
      assert.deepEqual(st.state.map(x => x.pose), ['reading', 'writing', 'searching', 'running', 'delegating', 'asking'])
      // 小角色自己又派出子代理（delegating）：和主角一样播 busy，不播派活原片；其余姿态播同名片子
      const clips = await page.evaluate(() => Minis.state().map(x => document.querySelector('.mini[data-id="' + x.id + '"]').dataset.clip))
      assert.deepEqual(clips, ['reading', 'writing', 'searching', 'running', 'busy', 'asking'], 'a delegating mini plays the busy clip, never the 派活 clip')
      const busyUrl = await page.evaluate(() => decodeURIComponent(anim('busy').urls[0]))
      assert.ok(busyUrl.includes('忙碌-左右看') && !busyUrl.includes('派活'), `the busy clip is 忙碌-左右看: ${busyUrl}`)
      // 视频真的在播
      const t0 = await page.evaluate(() => [...document.querySelectorAll('.mini video')].map(v => v.currentTime))
      await sleep(700)
      const t1 = await page.evaluate(() => [...document.querySelectorAll('.mini video')].map(v => v.currentTime))
      assert.ok(t1.every((t, i) => t !== t0[i]), `every mini video must advance (${t0} -> ${t1})`)
      // 小角色：脚底都在主角脚底那条线上、大小和站位照示意图（占主角高度的比例 ±5%）、每侧一排等间距、都在窗口里、「+N」不压小角色
      await sleep(1500)   // 淡入完、不再有位移
      const g = await geometry(page)
      const near = (v, want, what) => assert.ok(Math.abs(v - want) <= want * TOL, `${what}: ${v.toFixed(4)} must be within ${TOL * 100}% of the mockup ${want.toFixed(4)}`)
      for (const n of g.minis) {
        assert.ok(Math.abs(n.b - g.mainFeet) <= 1, `mini feet ${n.b} must sit on the main character's feet line ${g.mainFeet}`)
        near(n.h / g.mainH, MOCK.miniH / MOCK.mainH, 'mini height / main height')
        assert.ok(n.l >= 0 && n.r <= g.vw && n.t >= 0, `mini inside the window: ${JSON.stringify(n)}`)
        assert.ok(!overlap(n, g.head), 'mini must not cover the main character head')
      }
      const leftSide = g.minis.filter(n => n.cx < g.mainCx).sort((p, q) => q.cx - p.cx), rightSide = g.minis.filter(n => n.cx > g.mainCx).sort((p, q) => p.cx - q.cx)   // 都从里到外
      assert.equal(leftSide.length, 3); assert.equal(rightSide.length, 3)
      for (const xs of [leftSide, rightSide]) xs.forEach((n, i) => near(Math.abs(n.cx - g.mainCx) / g.mainH, MOCK.offsets[i] / MOCK.mainH, `mini ${i + 1} centre offset / main height`))
      for (const n of g.minis) assert.ok(!overlap(g.more, n), `"+N" must not overlap a mini: ${JSON.stringify(g.more)} vs ${JSON.stringify(n)}`)
      // 里面两个压在裙摆边上：人身最里面的一边（小角色每个姿态人身最远一帧）越过示意图里裙摆的边
      const MINI_POSES = ['reading', 'writing', 'searching', 'running', 'thinking', 'asking', 'happy', 'busy']
      const reach = await measureBodies(MINI_POSES)
      const worstL = Math.max(...MINI_POSES.map(p => reach[p].left)), worstR = Math.max(...MINI_POSES.map(p => reach[p].right))
      console.log(`body reach (source px, largest connected blob of alpha >= ${BODY_ALPHA}, left/right of the centre line): ${MINI_POSES.map(p => `${p} ${reach[p].left}/${reach[p].right}`).join(', ')}; worst mini ${worstL}/${worstR}`)
      const hemLeft = MOCK.hemLeft / MOCK.mainH * g.mainH, hemRight = MOCK.hemRight / MOCK.mainH * g.mainH
      assert.ok(leftSide[0].cx + worstR * leftSide[0].S > g.mainCx - hemLeft, 'left inner mini overlaps the main skirt hem')
      assert.ok(rightSide[0].cx - worstL * rightSide[0].S < g.mainCx + hemRight, 'right inner mini overlaps the main skirt hem')
      // 离窗口边缘至少 MARGIN（人身最远一帧）
      const MARGIN = 3
      for (const n of g.minis) assert.ok(n.cx - worstL * n.S >= MARGIN && n.cx + worstR * n.S <= g.vw - MARGIN, `mini body at least ${MARGIN} px inside the window: cx ${n.cx}, vw ${g.vw}`)
      // 小角色在主角前面：同一点上 #minis 的元素盖在主角（#impact）上
      const front = await page.evaluate(() => { const o = $('minis').compareDocumentPosition($('impact')); return !!(o & Node.DOCUMENT_POSITION_PRECEDING) })
      assert.ok(front, 'minis are drawn in front of the main character')
      await page.screenshot({ path: path.join(previewDir, 'minis-7.png') })
      // 和示意图同一个构图：默认画布（2 倍）、白底、气泡「两边都在看，稍等我一下 ~」、主角忙碌 + 6 个小角色，存下来和示意图对比
      const cmp = await boot({ deviceScaleFactor: 2, viewport: { width: BASE.w, height: BASE.h } })
      await cmp.addStyleTag({ content: 'html, body { background: #fff !important; }' })
      await feed(cmp, [sess('A', 'thinking', 'focused', { subs: subs.slice(0, 6) })])
      await cmp.waitForFunction(() => Minis.state().length === 6 && document.querySelectorAll('.mini video.on').length === 6, null, { timeout: 8000 })
      await cmp.evaluate(() => say('两边都在看，稍等我一下 ~'))
      await sleep(1500)
      await cmp.screenshot({ path: path.join(previewDir, 'mockup-compare-4.png') })
      await cmp.close()
      // 第 7 个等有位置再补上：一个 done 播完走了，+1 变成小角色
      await feed(page, [sess('A', 'thinking', 'focused', { subs: subs.map((s, i) => i === 0 ? { ...s, done: true } : s) })])
      await page.waitForFunction(() => Minis.state().some(x => x.id === 's6') && !Minis.state().some(x => x.id === 's0'), null, { timeout: 8000 })
      await page.waitForFunction(() => $('minimore').textContent === '', null, { timeout: 3000 })
      await page.close()
    }

    // ---- 5b. 往内递补：有人离开后外侧的小角色滑到内侧空位，永远紧靠主角；离开中的不滑；有人在等位时补进外侧 ----
    {
      const compactDir = path.join(previewDir, 'compact')
      fs.mkdirSync(compactDir, { recursive: true })
      const FIRST = 74, PITCH = 82, EXPECT = [FIRST, FIRST, FIRST + PITCH, FIRST + PITCH, FIRST + 2 * PITCH, FIRST + 2 * PITCH]   // 距主角中线（舞台 250 宽，页面 k = 1 即 1:1 像素）
      const probe = page => page.evaluate(() => {
        const c = SHEET, body = $('body').getBoundingClientRect(), mainCx = body.left + body.width / 2
        return { mainCx, minis: Object.fromEntries([...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.id, r.left + c.centerX * r.width / c.w - mainCx] })) }
      })
      const running = ids => ids.map(id => ({ id, pose: 'reading' }))
      const compactFeed = (page, ids, doneIds = []) => feed(page, [sess('A', 'thinking', 'focused', { subs: ids.map(id => ({ id, pose: 'reading', done: doneIds.includes(id) })) })])
      // (1) 3 个在跑：第一个 done 播完淡出后，剩下两个站到 slot 0 和 1（±74），中间的位移是动画；离开中的和别的小角色都不动
      {
        const page = await boot()
        await compactFeed(page, ['a', 'b', 'c'])
        await page.waitForFunction(() => Minis.state().length === 3 && document.querySelectorAll('.mini video.on').length === 3, null, { timeout: 8000 })
        await sleep(1000)   // 淡入完、不再有位移
        const before = await probe(page)
        assert.deepEqual(['a', 'b', 'c'].map(id => Math.round(before.minis[id])), [-FIRST, FIRST, -(FIRST + PITCH)], 'arrival order fills slot 0 (left), 1 (right), 2 (left)')
        await page.screenshot({ path: path.join(compactDir, 'before-3minis.png') })
        await page.evaluate(() => {   // 每帧记下每个小角色离主角中线的距离和有哪些还在
          window.__samples = []
          const tick = () => {
            const body = $('body').getBoundingClientRect(), mainCx = body.left + body.width / 2
            window.__samples.push({ t: performance.now(), cx: Object.fromEntries([...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.id, r.left + SHEET.centerX * r.width / SHEET.w - mainCx] })) })
            window.__raf = requestAnimationFrame(tick)
          }
          tick()
        })
        await compactFeed(page, ['a', 'b', 'c'], ['a'])
        await page.waitForFunction(() => Minis.state().length === 2 && !document.querySelector('.mini[data-id=a]'), null, { timeout: 10000 })
        await sleep(900)   // 滑完
        await page.evaluate(() => cancelAnimationFrame(window.__raf))
        const samples = await page.evaluate(() => window.__samples)
        const gone = samples.findIndex(s => !('a' in s.cx))
        assert.ok(gone > 0, 'the leaving mini disappears after it was sampled')
        const still = ['a', 'b', 'c']
        for (const s of samples.slice(0, gone)) for (const id of still) assert.ok(Math.abs(s.cx[id] - before.minis[id]) <= .5, `${id} must not move while a is happy / fading (got ${s.cx[id]}, was ${before.minis[id]})`)
        const mid = id => samples.slice(gone).filter(s => Math.abs(s.cx[id] - before.minis[id]) > 6 && Math.abs(s.cx[id] - (id === 'b' ? -FIRST : FIRST)) > 6)
        assert.ok(mid('b').length >= 3 && mid('c').length >= 3, `b and c must slide through intermediate positions (b ${mid('b').length}, c ${mid('c').length} samples)`)
        const after = await probe(page)
        assert.ok(Math.abs(after.minis.b + FIRST) <= 3, `b sits at slot 0 (left ${FIRST}): ${after.minis.b}`)
        assert.ok(Math.abs(after.minis.c - FIRST) <= 3, `c sits at slot 1 (right ${FIRST}): ${after.minis.c}`)
        assert.deepEqual(await page.evaluate(() => Minis.state().map(x => [x.id, x.slot])), [['b', 0], ['c', 1]])
        // 脚底还在主角脚底那条线上
        const g = await geometry(page)
        for (const n of g.minis) assert.ok(Math.abs(n.b - g.mainFeet) <= 1, `mini feet ${n.b} stay on the feet line ${g.mainFeet}`)
        await page.screenshot({ path: path.join(compactDir, 'after-2minis.png') })
        await page.close()
      }
      // (2) 6 个在跑 + 2 个在等：一个 done 离开后还是 6 个、没有空位、「+N」减 1；再走一个，等位的都补上
      {
        const page = await boot()
        const ids = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7']
        const dist = async () => { const p = await probe(page); return Object.values(p.minis).map(v => Math.round(Math.abs(v))).sort((x, y) => x - y) }
        await compactFeed(page, ids)
        await page.waitForFunction(() => Minis.state().length === 6 && document.querySelectorAll('.mini video.on').length === 6, null, { timeout: 8000 })
        assert.equal(await page.evaluate(() => $('minimore').textContent), '+2')
        await sleep(1000)
        await page.screenshot({ path: path.join(compactDir, 'before-6minis-2waiting.png') })
        await compactFeed(page, ids, ['s0'])
        await page.waitForFunction(() => Minis.state().some(x => x.id === 's6') && !document.querySelector('.mini[data-id=s0]'), null, { timeout: 10000 })
        await sleep(900)
        assert.deepEqual(await page.evaluate(() => Minis.state().map(x => [x.id, x.slot])), [['s1', 0], ['s2', 1], ['s3', 2], ['s4', 3], ['s5', 4], ['s6', 5]], 'slots 0..5 are full in arrival order, no gap')
        assert.deepEqual(await dist(), EXPECT, 'the six minis stand at the six slot distances')
        assert.equal(await page.evaluate(() => $('minimore').textContent), '+1', '"+N" counts down by one')
        await page.screenshot({ path: path.join(compactDir, 'after-6minis-1waiting.png') })
        await compactFeed(page, ids, ['s0', 's1'])
        await page.waitForFunction(() => Minis.state().some(x => x.id === 's7') && !document.querySelector('.mini[data-id=s1]'), null, { timeout: 10000 })
        await sleep(900)
        assert.deepEqual(await page.evaluate(() => Minis.state().map(x => [x.id, x.slot])), [['s2', 0], ['s3', 1], ['s4', 2], ['s5', 3], ['s6', 4], ['s7', 5]])
        assert.deepEqual(await dist(), EXPECT)
        assert.equal(await page.evaluate(() => $('minimore').textContent), '', 'nobody is waiting: no "+N"')
        await page.close()
      }
      // (3) 一个走了、另一个正在 happy / 淡出：正在走的留在原位，只有还在干活的往内递补
      {
        const page = await boot()
        await compactFeed(page, ['a', 'b', 'c'])
        await page.waitForFunction(() => Minis.state().length === 3 && document.querySelectorAll('.mini video.on').length === 3, null, { timeout: 8000 })
        await sleep(1000)
        const before = await probe(page)
        await page.evaluate(() => {
          window.__samples = []
          const tick = () => {
            const body = $('body').getBoundingClientRect(), mainCx = body.left + body.width / 2
            window.__samples.push({ cx: Object.fromEntries([...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.id, r.left + SHEET.centerX * r.width / SHEET.w - mainCx] })) })
            window.__raf = requestAnimationFrame(tick)
          }
          tick()
        })
        await compactFeed(page, ['a', 'b', 'c'], ['a'])
        await sleep(1200)
        await compactFeed(page, ['a', 'b', 'c'], ['a', 'b'])   // a 还在淡出时 b 也 done
        await page.waitForFunction(() => !document.querySelector('.mini[data-id=a]') && document.querySelector('.mini[data-id=b]'), null, { timeout: 10000 })
        await page.waitForFunction(() => !document.querySelector('.mini[data-id=b]'), null, { timeout: 10000 })
        await sleep(900)
        await page.evaluate(() => cancelAnimationFrame(window.__raf))
        const samples = await page.evaluate(() => window.__samples)
        const aGone = samples.findIndex(s => !('a' in s.cx)), bGone = samples.findIndex(s => !('b' in s.cx))
        assert.ok(aGone > 0 && bGone > aGone, `a leaves before b (${aGone}, ${bGone})`)
        for (const s of samples.slice(0, bGone)) assert.ok(Math.abs(s.cx.b - before.minis.b) <= .5, `b must not move while it is happy / fading (got ${s.cx.b}, was ${before.minis.b})`)
        assert.ok(samples.slice(aGone, bGone).some(s => Math.abs(s.cx.c - before.minis.c) > 6 && Math.abs(s.cx.c + FIRST) > 6), 'c slides to slot 0 while b is still leaving')
        for (const s of samples.slice(bGone)) assert.ok(Math.abs(s.cx.c + FIRST) <= 3, 'c stays at slot 0 once b is gone')
        const after = await probe(page)
        assert.ok(Math.abs(after.minis.c + FIRST) <= 3, `c sits at slot 0: ${after.minis.c}`)
        await page.close()
      }
    }

    // ---- 5c. 换到另一侧的递补：这一滑从主角身后过（.behind，z-index 比主角低），滑完回到前面；同侧的滑动一直在前面 ----
    {
      const behindDir = path.join(previewDir, 'behind')
      fs.mkdirSync(behindDir, { recursive: true })
      const FIRST = 74, PITCH = 82
      const ids = n => Array.from({ length: n }, (_, i) => 'abcdefgh'[i])
      const behindFeed = (page, list, doneIds = []) => feed(page, [sess('A', 'thinking', 'focused', { subs: list.map(id => ({ id, pose: 'reading', done: doneIds.includes(id) })) })])
      const settle = async (page, n) => {
        await page.waitForFunction(n => Minis.state().length === n && document.querySelectorAll('.mini video.on').length === n, n, { timeout: 8000 })
        await sleep(1000)
      }
      // 每帧记下每个小角色离主角中线的距离、算出来的 z-index、有没有 .behind
      const sampler = page => page.evaluate(() => {
        window.__s = []
        const tick = () => {
          const body = $('body').getBoundingClientRect(), mainCx = body.left + body.width / 2
          window.__s.push({ t: performance.now(), m: Object.fromEntries([...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(); const z = getComputedStyle(el).zIndex
            return [el.dataset.id, { cx: r.left + SHEET.centerX * r.width / SHEET.w - mainCx, z: z === 'auto' ? 0 : +z, behind: el.classList.contains('behind') }] })) })
          window.__raf = requestAnimationFrame(tick)
        }
        tick()
      })
      const stopSampler = async page => { await page.evaluate(() => cancelAnimationFrame(window.__raf)); return page.evaluate(() => window.__s) }
      const mainZ = page => page.evaluate(() => { const z = getComputedStyle($('impact')).zIndex; return z === 'auto' ? 0 : +z })
      // 滑动中的样本：离出发点、终点都 > 1 像素
      const sliding = (samples, id, from, to) => samples.filter(s => s.m[id] && Math.abs(s.m[id].cx - from) > 1 && Math.abs(s.m[id].cx - to) > 1)

      // (1) 3 个在跑，最老的走：b（+74 → -74）、c（-156 → +74）换侧，滑动中在主角身后，前后都在前面
      {
        const page = await boot()
        await behindFeed(page, ids(3))
        await settle(page, 3)
        const mz = await mainZ(page)
        await page.screenshot({ path: path.join(behindDir, '1-before.png') })
        await sampler(page)
        await behindFeed(page, ids(3), ['a'])
        await page.waitForFunction(() => { const b = document.querySelector('.mini[data-id=b]'); if (!b) return false
          const r = b.getBoundingClientRect(), body = $('body').getBoundingClientRect(); return Math.abs(r.left + SHEET.centerX * r.width / SHEET.w - (body.left + body.width / 2)) < 25 }, null, { timeout: 10000, polling: 'raf' })
        const midState = await page.evaluate(() => ({ b: document.querySelector('.mini[data-id=b]').classList.contains('behind'), c: document.querySelector('.mini[data-id=c]').classList.contains('behind') }))
        await page.screenshot({ path: path.join(behindDir, '2-mid.png') })
        await page.waitForFunction(() => Minis.state().length === 2 && !document.querySelector('.mini[data-id=a]'), null, { timeout: 10000 })
        await sleep(900)
        const samples = await stopSampler(page)
        await page.screenshot({ path: path.join(behindDir, '3-after.png') })
        assert.ok(midState.b && midState.c, `b and c are behind the main at the mid-slide sample ${JSON.stringify(midState)}`)
        for (const [id, from, to] of [['b', FIRST, -FIRST], ['c', -(FIRST + PITCH), FIRST]]) {
          const mid = sliding(samples, id, from, to)
          assert.ok(mid.length >= 3, `${id} has mid-slide samples (${mid.length})`)
          for (const s of mid) assert.ok(s.m[id].z < mz, `${id} is behind the main mid-slide (z ${s.m[id].z} vs main ${mz}, cx ${s.m[id].cx})`)
          const aGone = samples.findIndex(s => !s.m.a)   // 递补发生在 a 淡出消失的这一刻
          assert.ok(aGone > 0, 'a disappears after it was sampled')
          for (const s of samples.slice(0, aGone)) assert.ok(s.m[id].z >= mz && !s.m[id].behind, `${id} is in front before the slide`)
          for (const s of samples.slice(-5)) assert.ok(s.m[id].z >= mz && !s.m[id].behind, `${id} is back in front after the slide`)
        }
        // 真实绘制顺序：把一个小角色放到主角正前方，命中测试里它在主角上面；加 .behind 后在主角下面
        const order = await page.evaluate(async () => {
          document.head.insertAdjacentHTML('beforeend', '<style id="hit">#stage *, #minis, #minis * { pointer-events: auto !important }</style>')
          const el = document.querySelector('.mini[data-id=b]'), body = $('body'), br = body.getBoundingClientRect()
          el.style.transition = 'none'; el.style.left = (br.left + br.width / 2 - SHEET.centerX * el.offsetWidth / SHEET.w - $('stage').getBoundingClientRect().left) + 'px'
          const x = br.left + br.width / 2, y = br.top + br.height * .7
          const rank = () => { const l = document.elementsFromPoint(x, y); return { mini: l.findIndex(e => e === el || el.contains(e)), main: l.findIndex(e => body.contains(e)) } }
          const front = rank(); el.classList.add('behind'); const back = rank(); el.classList.remove('behind')
          return { front, back }
        })
        assert.ok(order.front.mini >= 0 && order.front.main >= 0 && order.front.mini < order.front.main, `a mini over the main is painted above it ${JSON.stringify(order)}`)
        assert.ok(order.back.mini > order.back.main && order.back.main >= 0, `a .behind mini over the main is painted below it ${JSON.stringify(order)}`)
        await page.close()
      }
      // (2) 同侧的滑动一直在前面：a 走后 c 往 slot 0（-156 → -74）补，此时 b 也 done、占着 slot 1，c 不换侧
      {
        const page = await boot()
        await behindFeed(page, ids(3))
        await settle(page, 3)
        const mz = await mainZ(page)
        await sampler(page)
        await behindFeed(page, ids(3), ['a'])
        await sleep(1200)
        await behindFeed(page, ids(3), ['a', 'b'])   // a 还在淡出时 b 也 done
        await page.waitForFunction(() => !document.querySelector('.mini[data-id=a]'), null, { timeout: 10000 })
        await page.waitForFunction(() => !document.querySelector('.mini[data-id=b]'), null, { timeout: 10000 })
        await sleep(900)
        const samples = await stopSampler(page)
        const mid = sliding(samples, 'c', -(FIRST + PITCH), -FIRST)
        assert.ok(mid.length >= 3, `c slides from -156 to -74 (${mid.length} samples)`)
        for (const s of samples.filter(s => s.m.c)) assert.ok(s.m.c.z >= mz && !s.m.c.behind, `c stays in front for a same-side slide (z ${s.m.c.z}, cx ${s.m.c.cx})`)
        await page.close()
      }
      // (3) 连续两个走：d、e 滑到一半又换一次侧，从第一次出发到最后滑完一直在身后，之后回到前面；同侧的 c 一直在前面
      {
        const page = await boot()
        await behindFeed(page, ids(5))
        await settle(page, 5)
        const mz = await mainZ(page)
        await sampler(page)
        await behindFeed(page, ids(5), ['a'])
        await sleep(150)
        await behindFeed(page, ids(5), ['a', 'b'])
        await page.waitForFunction(() => Minis.state().length === 3 && !document.querySelector('.mini[data-id=b]'), null, { timeout: 12000 })
        await sleep(900)
        const samples = await stopSampler(page)
        const final = await page.evaluate(() => Object.fromEntries(Minis.state().map(x => [x.id, x.slot])))
        assert.deepEqual(final, { c: 0, d: 1, e: 2 }, 'final slots: c 0, d 1, e 2')
        const gone = samples.findIndex(s => !s.m.b)
        assert.ok(gone > 0, 'b disappears after the second leave')
        for (const id of ['d', 'e']) {
          const startCx = samples[0].m[id].cx, endCx = samples[samples.length - 1].m[id].cx
          const first = samples.findIndex(s => Math.abs(s.m[id].cx - startCx) > 1)
          const last = samples.length - 1 - [...samples].reverse().findIndex(s => Math.abs(s.m[id].cx - endCx) > 1)
          assert.ok(first > 0 && last > first, `${id} slides (${first}..${last})`)
          for (const s of samples.slice(first, last + 1)) assert.ok(s.m[id].z < mz, `${id} stays behind the main from the first slide to the last (cx ${s.m[id].cx}, z ${s.m[id].z})`)
          for (const s of samples.slice(-5)) assert.ok(s.m[id].z >= mz && !s.m[id].behind, `${id} is back in front once the last slide ends`)
        }
        assert.ok(samples.filter(s => s.m.c).every(s => s.m.c.z >= mz), 'c (same side) stays in front')
        assert.equal(await page.evaluate(() => document.querySelectorAll('.mini.behind').length), 0, 'no mini keeps .behind')
        await page.close()
      }
    }

    // ---- 6. 小角色姿态：reading → thinking（至少停 1 秒）→ happy 播一遍后消失 ----
    {
      const page = await boot()
      const sub = (pose, done) => [sess('A', 'thinking', 'focused', { subs: [{ id: 'x', pose, done }] })]
      await feed(page, sub('reading'))
      await page.waitForFunction(() => Minis.state()[0]?.pose === 'reading', null, { timeout: 5000 })
      const t0 = Date.now()
      await feed(page, sub('thinking'))
      await sleep(300)
      assert.equal(await page.evaluate(() => Minis.state()[0].pose), 'reading', 'a mini holds its pose for about 1 s so fast tools do not flash')
      await page.waitForFunction(() => Minis.state()[0]?.pose === 'thinking', null, { timeout: 3000 })
      assert.ok(Date.now() - t0 >= 700, 'thinking must wait for the hold')
      assert.equal(await page.evaluate(() => $('minis').querySelector('.mini').dataset.pose), 'thinking')
      await feed(page, sub('thinking', true))
      await page.waitForFunction(() => Minis.state()[0]?.pose === 'happy', null, { timeout: 3000 })
      await page.waitForFunction(() => document.querySelectorAll('.mini').length === 0 && Minis.state().length === 0, null, { timeout: 6000 })
      await sleep(1300)   // 记录里的 done 还在：不能又画回来
      assert.equal(await page.evaluate(() => document.querySelectorAll('.mini').length), 0, 'a finished mini must not come back while its done entry is still listed')
      await page.close()
    }

    // ---- 7. 小卡片：只有非焦点且在干活的会话；在头顶上方；最多 4 张 +「+N」；不压小角色 ----
    {
      const page = await boot({ deviceScaleFactor: 2 })
      const list = [
        sess('A', 'thinking', 'focused', { subs: [{ id: 's0', pose: 'reading' }, { id: 's1', pose: 'writing' }, { id: 's2', pose: 'running' }, { id: 's3', pose: 'searching' }, { id: 's4', pose: 'asking' }, { id: 's5', pose: 'thinking' }] }),
        sess('B', 'writing', 'blurred'), sess('D', 'idle', 'blurred', { event: 'Stop' }), sess('E', 'asking', 'blurred', { event: 'Notification' }),
      ]
      await feed(page, list)
      await page.waitForFunction(() => focusView.on && focusView.sid === 'A' && Minis.state().length === 6 && document.querySelectorAll('#cardrow .scard.on').length === 2, null, { timeout: 8000 })
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#cardrow .scard')].map(el => el.dataset.sid)), ['B', 'E'], 'cards: only busy non-focused sessions (no idle D, no focused A)')
      assert.equal(await page.evaluate(() => $('cardmore').textContent), '')
      assert.ok(await page.evaluate(() => document.querySelector('#cardrow .scard[data-sid=E]').classList.contains('ask')))
      await sleep(1500)   // 卡片和小角色都画好了
      const geo = await geometry(page)
      const bodyMid = geo.vw / 2
      assert.equal(geo.minis.length, 6)
      for (const k of geo.cards) {
        assert.ok(k.b <= geo.head.t - 4, `card above the head with a gap (card bottom ${k.b}, head top ${geo.head.t})`)
        assert.ok(k.t >= 0, 'card inside the window')
        assert.ok(!overlap(k, geo.head), 'card must not overlap the main character head')
        for (const n of geo.minis) assert.ok(!overlap(k, n), `card ${JSON.stringify(k)} overlaps mini ${JSON.stringify(n)}`)
      }
      const mid = (Math.min(...geo.cards.map(k => k.l)) + Math.max(...geo.cards.map(k => k.r))) / 2
      assert.ok(Math.abs(mid - bodyMid) < 6, `card row centred above the head (${mid} vs ${bodyMid})`)
      await page.screenshot({ path: path.join(previewDir, 'focused-6minis-2cards.png') })
      // 6 个别的会话在干活：4 张 +「+N」；切换焦点：卡片、小角色、主角一起换
      await feed(page, [sess('A', 'thinking', 'focused'), ...['B', 'C', 'D', 'E', 'F', 'G'].map(s => sess(s, 'running', 'blurred'))])
      await page.waitForFunction(() => document.querySelectorAll('#cardrow .scard.on').length === 4 && $('cardmore').textContent === '+2', null, { timeout: 5000 })
      assert.equal(await page.evaluate(() => document.querySelectorAll('#cardrow .scard').length), 4)
      await feed(page, [sess('A', 'thinking', 'blurred'), sess('B', 'searching', 'focused', { subs: [{ id: 'b1', pose: 'running' }] }), ...['C', 'D', 'E', 'F', 'G'].map(s => sess(s, 'running', 'blurred'))])
      await page.waitForFunction(() => focusView.sid === 'B' && Minis.state().length === 1 && Minis.state()[0].id === 'b1' && focusView.order.includes('A') && !focusView.order.includes('B') && !focusView.cards.has('B'), null, { timeout: 5000 })
      await waitPose(page, 'searching')
      await page.close()
    }

    // ---- 7b. 气泡和小卡片行：文字大小显示 60%–160%（实际 0.84–2.24 倍）下，三行的气泡都不碰小卡片行、也不出画布顶 ----
    {
      const page = await boot()
      await feed(page, [sess('A', 'thinking', 'focused'), sess('B', 'writing', 'blurred')])
      await page.waitForFunction(() => document.querySelectorAll('#cardrow .scard.on').length === 1, null, { timeout: 8000 })
      for (const size of [1, 0.6]) for (const shown of [0.6, 0.7, 1, 1.2, 1.6]) {   // 人物大小和设置里显示的文字大小；k = 1.4 × 文字 ÷ 人物
        const L = TextSize.layout(size, TextSize.effectiveText(size, shown, false)), k = L.k
        await page.setViewportSize({ width: L.w, height: L.h })   // 视口 = 画布，页面不缩放
        await page.evaluate(([size, shown]) => { setSizes(size, shown, false); say('Reading the files first, then running the tests again to check that the layout holds') }, [size, shown])
        await sleep(900)   // 小卡片的缩放过渡 .35 秒
        const r = await page.evaluate(() => {
          const b = $('bubble').getBoundingClientRect(), cs = getComputedStyle($('bubble')), k = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--k'))
          const cardTop = Math.min(...[...document.querySelectorAll('#cardrow .scard.on')].map(el => el.getBoundingClientRect().top))
          const lines = (b.height - 2 * (parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth))) / (parseFloat(cs.fontSize) * 1.35)
          return { k, top: b.top, bottom: b.bottom, cardTop, lines, innerHeight }
        })
        assert.equal(Math.round(r.lines), 3, `the test bubble must be 3 lines at text size ${shown} (k ${k}): ${r.lines}`)
        assert.ok(r.innerHeight === L.h && r.k === k, `canvas ${L.h} and --k ${k}: ${JSON.stringify(r)}`)
        assert.ok(r.bottom + 2 <= r.cardTop, `text size ${shown} (k ${k}): the bubble bottom ${r.bottom.toFixed(1)} must stay clear of the card row top ${r.cardTop.toFixed(1)}`)
        assert.ok(r.top >= 0, `text size ${shown} (k ${k}): the bubble must stay inside the canvas top: ${r.top.toFixed(1)}`)
      }
      await page.close()
    }

    // ---- 8. 没有任何会话报告过焦点（focus 全是 unknown 或没有这个字段）：当前会话 = 最近有动静的那个，小角色、小卡片和焦点模式一样 ----
    {
      // (a) 刚开的一个会话还没切过窗口就派活：主角待机，3 个子代理是 3 个小角色
      const one = await boot()
      await feed(one, [sess('A', 'delegating', 'unknown', { subs: [{ id: 'a1', pose: 'reading' }, { id: 'a2', pose: 'writing' }, { id: 'a3', pose: 'running' }] })])
      await one.waitForFunction(() => focusView.on && focusView.sid === 'A' && Minis.state().length === 3 && document.querySelectorAll('.mini').length === 3, null, { timeout: 8000 })
      await waitPose(one, 'idle')
      assert.equal(await one.evaluate(() => !!multi), false, 'one unknown-focus session is not legacy multi mode')
      await one.close()
      // (b) 两个会话都是 unknown（B 连 focus 字段都没有）：看最近有动静的 B，它的子代理是小角色，较早的 A 在干活就是小卡片
      const two = await boot()
      await feed(two, [sess('A', 'writing', 'unknown', { ago: 6, subs: [{ id: 'a1', pose: 'reading' }] }), sess('B', 'thinking', undefined, { ago: 1, subs: [{ id: 'b1', pose: 'running' }, { id: 'b2', pose: 'searching' }] })])
      await two.waitForFunction(() => focusView.sid === 'B' && Minis.state().length === 2 && focusView.cards.has('A'), null, { timeout: 8000 })
      assert.deepEqual(await two.evaluate(() => [Minis.state().map(m => m.id).sort(), [...focusView.cards.keys()]]), [['b1', 'b2'], ['A']], 'the most recently active session B shows its minis, the older busy A is a card')
      await feed(two, [sess('A', 'writing', 'unknown', { subs: [{ id: 'a1', pose: 'reading' }] })])   // A 又有动静了：换成看 A
      await two.waitForFunction(() => focusView.sid === 'A' && Minis.state().length === 1 && Minis.state()[0].id === 'a1' && focusView.cards.has('B') && !focusView.cards.has('A'), null, { timeout: 8000 })
      assert.equal(await two.evaluate(() => !!multi), false)
      await two.close()
      // (c) 只要有会话报告过 focused / blurred，就跟焦点：焦点会话 B 比 unknown 的 A 早有动静也以 B 为准；全部失焦时保留 B，不因为 A 更新就换过去
      const followed = await boot()
      await feed(followed, [sess('A', 'writing', 'unknown', { subs: [{ id: 'a1', pose: 'reading' }] }), sess('B', 'thinking', 'focused', { ago: 3, subs: [{ id: 'b1', pose: 'running' }] })])
      await followed.waitForFunction(() => focusView.sid === 'B' && Minis.state().length === 1 && Minis.state()[0].id === 'b1' && focusView.cards.has('A'), null, { timeout: 5000 })
      await feed(followed, [sess('A', 'writing', 'unknown', { subs: [{ id: 'a1', pose: 'reading' }] }), sess('B', 'thinking', 'blurred', { subs: [{ id: 'b1', pose: 'running' }] })])
      await sleep(1300)
      assert.equal(await focusSid(followed), 'B', 'once a session reported focus, a newer unknown session must not take the main character')
      await followed.close()
      // 记下这一页里每一次 playSheet 要播的片子：先播派活再换成忙碌（用户在桌面上看到的）也会被抓到
      const recordPlays = p => p.evaluate(() => { window.plays = []; const orig = playSheet; playSheet = (a, ...r) => { window.plays.push((a.urls || []).map(decodeURIComponent).join('|')); return orig(a, ...r) } })
      const noPaiHuo = async (p, why) => {
        await sleep(1500)
        assert.deepEqual(await p.evaluate(() => window.plays.filter(u => u.includes('派活'))), [], `${why}: the 派活 clip must never be played`)
        assert.equal(await p.evaluate(() => pose), 'idle', `${why}: the main character idles`)
        assert.ok(!(await mainClip(p)).includes('忙碌'), `${why}: the busy clip is not played`)
      }
      const single = await boot()
      await recordPlays(single)
      await single.evaluate(() => applyCharState('claude', { sid: 'A', pose: 'delegating', event: 'PreToolUse', tool: 'Task', ts: Date.now() / 1000 }))   // 没有 subagents 字段、没有 focus 字段
      await waitPose(single, 'idle')
      assert.equal(await single.evaluate(() => [focusView.on, Minis.state().length].join()), 'false,0', 'without any session there are no minis')
      await noPaiHuo(single, 'delegating without focus and subagents')
      await single.close()
      // 插件刚开会话时 focus 是 unknown（还没有焦点事件）：同样没有 focus 数据，也没有 subagents 字段
      const unknown = await boot()
      await recordPlays(unknown)
      await feed(unknown, [sess('A', 'delegating', 'unknown')])
      await unknown.evaluate(() => applyCharState('claude', { sid: 'A', pose: 'delegating', event: 'PreToolUse', tool: 'Task', ts: Date.now() / 1000 }))   // 外壳照旧从 claude-state.json 交来这一条
      await waitPose(unknown, 'idle')
      await noPaiHuo(unknown, 'delegating with unknown focus and no subagents')
      await unknown.close()
      // 有焦点数据、subagents 字段晚一步才到：不先播派活
      const late = await boot()
      await recordPlays(late)
      await feed(late, [sess('A', 'delegating', 'focused')])
      await waitPose(late, 'idle')
      await sleep(800)
      await feed(late, [sess('A', 'delegating', 'focused', { subs: [{ id: 'x1', pose: 'reading' }] })])
      await late.waitForFunction(() => Minis.state().length === 1)
      await noPaiHuo(late, 'delegating with focus, subagents arriving late')
      await late.close()
      assert.equal(readCharacter(dir).animations.delegating.hidden, true, 'the 派活 clip is kept but hidden from the action menu')
      assert.deepEqual(fs.readdirSync(dir).filter(f => /^delegating[-.]/.test(f)), [], 'no static delegating sprite: the action menu lists poses from sprite file names too')
    }

    // ---- 8b. 焦点模式下不摆示意卡片（#cards 里的 demoCards），只有真的其他会话才在 #cardrow 出小卡片 ----
    {
      // 这些会话状态都到不了 busy（派活播待机），所以不会有示意卡片；右键「忙碌」摆示意卡片不看焦点模式
      const demoCount = page => page.evaluate(() => document.querySelectorAll('#cards > .scard').length)
      const withSubs = await boot()
      await feed(withSubs, [sess('A', 'delegating', 'focused', { subs: [{ id: 'a1', pose: 'reading' }, { id: 'a2', pose: 'writing' }] })])
      await waitPose(withSubs, 'idle')
      await withSubs.waitForFunction(() => Minis.state().length === 2)
      await sleep(500)
      assert.equal(await demoCount(withSubs), 0, 'one delegating session with 2 subagents: no demo cards')
      assert.equal(await withSubs.evaluate(() => Minis.state().length), 2, 'one delegating session with 2 subagents: 2 minis')
      await withSubs.close()
      const noSubs = await boot()
      await feed(noSubs, [sess('A', 'delegating', 'focused')])
      await waitPose(noSubs, 'idle')
      await sleep(500)
      assert.equal(await demoCount(noSubs), 0, 'one delegating session without subagents: no demo cards')
      await noSubs.close()
      const twoSess = await boot()
      await feed(twoSess, [sess('A', 'delegating', 'focused', { subs: [{ id: 'a1', pose: 'reading' }] }), sess('B', 'reading', 'blurred')])
      await twoSess.waitForFunction(() => document.querySelectorAll('#cardrow .scard').length === 1, null, { timeout: 5000 })
      assert.deepEqual(await twoSess.evaluate(() => [...document.querySelectorAll('#cardrow .scard')].map(el => el.dataset.sid)), ['B'], 'a second busy session still shows its card')
      assert.equal(await demoCount(twoSess), 0, 'two sessions: no demo cards')
      await twoSess.close()
    }

    // ---- 9. 截图：有焦点数据、6 个小角色 + 2 张小卡片已在第 7 段保存；7 个小角色在第 5 段保存 ----
    for (const f of ['focused-6minis-2cards.png', 'minis-7.png', 'mockup-compare-4.png']) assert.ok(fs.existsSync(path.join(previewDir, f)), f)
    for (const f of ['before-3minis.png', 'after-2minis.png', 'before-6minis-2waiting.png', 'after-6minis-1waiting.png']) assert.ok(fs.existsSync(path.join(previewDir, 'compact', f)), f)
    for (const f of ['1-before.png', '2-mid.png', '3-after.png']) assert.ok(fs.existsSync(path.join(previewDir, 'behind', f)), f)
    assert.deepEqual(errors, [])
    console.log(`PASS: focus debounce, blurred keeps last, main follows focus, ts refresh no replay, idle (with random small actions) instead of delegating while only waiting on subagents, own work pose with subagents, 7 subagents -> 6 minis + "+1", delegating mini plays busy, mini size and offsets match the mockup (minis in front of the main), a mini that compacts to the other side slides behind the main (back in front afterwards, same-side slides stay in front, repeated crossings stay behind), mini pose hold / happy / removal, cards above head (max 4 + "+N"), focus switch, unknown-focus sessions follow the most recently active one (3 minis for one session, minis + card for two, focus wins once reported), delegating never plays the 派活 clip (no focus data, unknown focus, late subagents). Screenshots: ${previewDir}`)
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
