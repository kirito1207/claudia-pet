// 焦点会话：主角跟着焦点会话、子代理小角色站两侧、其他在干活的会话是头顶上方的小卡片；没有焦点数据时照旧是多会话四角卡片。
// Requires Playwright (NODE_PATH may point to the bundled runtime's node_modules).
const { chromium } = require('playwright')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { pathToFileURL } = require('url')
const assert = require('assert/strict')
const root = path.resolve(__dirname, '..')
const dir = path.join(root, 'characters/claude')
const url = f => pathToFileURL(f).href
const previewDir = process.env.MINIS_PREVIEW_DIR || path.join(os.tmpdir(), 'claudia-minis-preview')
fs.mkdirSync(previewDir, { recursive: true })

function manifest() {
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'character.json'), 'utf8').replace(/^﻿/, ''))
  info.poses = {}; info.sheets = {}; info.videos = {}
  for (const f of fs.readdirSync(path.join(dir, 'anim')).filter(f => f.endsWith('.webm'))) info.videos[f.replace(/\.webm$/, '')] = url(path.join(dir, 'anim', f))
  return { characters: { claude: info } }
}

;(async () => {
  const m = manifest()
  const browser = await chromium.launch({ channel: 'msedge', headless: true })
  const errors = []
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const boot = async (opts = {}) => {
    const page = await browser.newPage({ viewport: { width: 380, height: 382 }, ...opts })
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: msg => window.messages.push(msg) } } })
    await page.goto(url(path.join(root, 'web/index.html')))
    await page.evaluate(m => { init(m); setBehavior({ idleEnabled: false }) }, m)
    await page.waitForFunction(() => charId === 'claude' && !characterTarget && sheet?.img)
    return page
  }
  // list：[{ sid, pose, event?, focus?: 'focused'|'blurred'|'unknown', subs?: [{ id, pose, done? }] }]；ts 一律取现在
  const feed = (page, list) => page.evaluate(list => {
    const t = Date.now() / 1000
    setSessionStates('claude', list.map(x => ({ sid: x.sid, pose: x.pose, event: x.event || 'PreToolUse', ts: t,
      ...(x.focus ? { focus: { state: x.focus, ts: t } } : {}),
      ...(x.subs ? { subagents: x.subs.map(s => ({ id: s.id, pose: s.pose, ts: t, done: !!s.done })) } : {}) })))
  }, list)
  const focusSid = page => page.evaluate(() => focusView.sid)
  const mainClip = page => page.evaluate(() => (sheet?.url ? decodeURIComponent(sheet.url).split('/').pop().replace(/\.[^.]+$/, '') : null))
  const waitPose = (page, p, timeout = 10000) => page.waitForFunction(p => pose === p, p, { timeout })
  const sess = (sid, pose, focus, extra = {}) => ({ sid, pose, focus, ...extra })
  // 派活原片（派活-分身帮手.webm，640×360）里她变出的 Q 版小人：量下来约 95 像素高（人物 281、脚底 321，小人脚底约 326）
  const BAKED_MINI_H = 95
  // 窗口像素下的几何：小角色的人身（不含透明边）、主角的脚底和头顶区、小卡片、「+N」
  const geometry = page => page.evaluate(baked => {
    const c = SHEET, box = el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom } }
    const stage = $('stage').getBoundingClientRect(), body = $('body')
    const mainS = body.offsetHeight * 638 / 640 / c.charH   // 主角每个原片像素画多大（sheet-player 的 S）
    const bodyL = stage.left + body.offsetLeft, bodyT = stage.top + body.offsetTop
    return {
      mainFeet: bodyT + body.offsetHeight,
      bakedMiniH: baked * mainS,
      head: { l: bodyL + body.offsetWidth * .25, r: bodyL + body.offsetWidth * .75, t: bodyT, b: bodyT + body.offsetHeight * .35 },
      minis: [...document.querySelectorAll('.mini')].map(el => { const r = el.getBoundingClientRect(), S = r.width / c.w
        return { l: r.left + (c.centerX - 119) * S, r: r.left + (c.centerX + 119) * S, t: r.top + (c.feetY - c.charH) * S, b: r.top + c.feetY * S, h: c.charH * S, cx: r.left + c.centerX * S } }),
      cards: [...document.querySelectorAll('#cardrow .scard')].map(box),
      more: box($('minimore')), vw: innerWidth,
    }
  }, BAKED_MINI_H)
  const overlap = (a, b) => !(a.r <= b.l || a.l >= b.r || a.b <= b.t || a.t >= b.b)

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

    // ---- 4. 派活 / 有子代理：播「忙碌」不播「派活」 ----
    {
      const page = await boot()
      await feed(page, [sess('A', 'delegating', 'focused')])
      await waitPose(page, 'busy')
      await page.waitForFunction(() => sheet?.url && decodeURIComponent(sheet.url).includes('忙碌-左右看'))
      assert.ok(!(await mainClip(page)).includes('派活'), 'delegating must not play the 派活 clip')
      assert.equal(await page.evaluate(() => Minis.state().length), 0)
      await feed(page, [sess('A', 'thinking', 'focused')])
      await waitPose(page, 'thinking')
      await feed(page, [sess('A', 'thinking', 'focused', { subs: [{ id: 'x1', pose: 'reading' }] })])
      await waitPose(page, 'busy')
      assert.equal(await mainClip(page), '忙碌-左右看', 'with minis on stage the main character plays the busy clip')
      await feed(page, [sess('A', 'thinking', 'focused', { subs: [] })])
      await waitPose(page, 'thinking')
      await page.close()
    }

    // ---- 5. 7 个子代理：6 个小角色（左 3 右 3）+「+1」；每个有自己的 <video>；位置不压主角和别的小角色 ----
    {
      const page = await boot({ deviceScaleFactor: 2 })
      const subs = ['reading', 'writing', 'searching', 'running', 'thinking', 'asking', 'delegating'].map((p, i) => ({ id: 's' + i, pose: p }))
      await feed(page, [sess('A', 'thinking', 'focused', { subs })])
      await page.waitForFunction(() => Minis.state().length === 6 && document.querySelectorAll('.mini video.on').length === 6, null, { timeout: 8000 })
      const st = await page.evaluate(() => ({ state: Minis.state(), more: $('minimore').textContent, on: $('minimore').classList.contains('on'),
        videos: document.querySelectorAll('.mini video').length }))
      assert.equal(st.state.filter(x => x.side === 'left').length, 3)
      assert.equal(st.state.filter(x => x.side === 'right').length, 3)
      assert.equal(st.more, '+1'); assert.ok(st.on)
      assert.equal(st.videos, 6, 'one <video> per mini')
      assert.deepEqual(st.state.map(x => x.pose), ['reading', 'writing', 'searching', 'running', 'thinking', 'asking'])
      // 视频真的在播
      const t0 = await page.evaluate(() => [...document.querySelectorAll('.mini video')].map(v => v.currentTime))
      await sleep(700)
      const t1 = await page.evaluate(() => [...document.querySelectorAll('.mini video')].map(v => v.currentTime))
      assert.ok(t1.every((t, i) => t !== t0[i]), `every mini video must advance (${t0} -> ${t1})`)
      // 小角色：脚底都在主角脚底那条线上、一样大（和派活原片里的小人一样高）、每侧一排等间距、都在窗口里、「+N」不压小角色
      await sleep(1500)   // 淡入完、不再有位移
      const g = await geometry(page)
      for (const n of g.minis) {
        assert.ok(Math.abs(n.b - g.mainFeet) <= 1, `mini feet ${n.b} must sit on the main character's feet line ${g.mainFeet}`)
        assert.ok(Math.abs(n.h - g.bakedMiniH) <= 2, `mini height ${n.h} must match the baked mini of the 派活 clip (${g.bakedMiniH})`)
        assert.ok(n.l >= 0 && n.r <= g.vw && n.t >= 0, `mini inside the window: ${JSON.stringify(n)}`)
        assert.ok(!overlap(n, g.head), 'mini must not cover the main character head')
      }
      const side = f => g.minis.map(n => n.cx).filter(f).sort((p, q) => p - q)
      const mid = g.vw / 2, left = side(x => x < mid), right = side(x => x > mid)
      assert.equal(left.length + right.length, 6)
      for (const xs of [left, right]) {
        assert.equal(xs.length, 3)
        assert.ok(Math.abs((xs[1] - xs[0]) - (xs[2] - xs[1])) <= 1, `even spacing within a side: ${xs}`)
      }
      for (const n of g.minis) assert.ok(!overlap(g.more, n), `"+N" must not overlap a mini: ${JSON.stringify(g.more)} vs ${JSON.stringify(n)}`)
      await page.screenshot({ path: path.join(previewDir, 'minis-7.png') })
      // 第 7 个等有位置再补上：一个 done 播完走了，+1 变成小角色
      await feed(page, [sess('A', 'thinking', 'focused', { subs: subs.map((s, i) => i === 0 ? { ...s, done: true } : s) })])
      await page.waitForFunction(() => Minis.state().some(x => x.id === 's6') && !Minis.state().some(x => x.id === 's0'), null, { timeout: 8000 })
      await page.waitForFunction(() => $('minimore').textContent === '', null, { timeout: 3000 })
      await page.close()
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
        sess('A', 'thinking', 'focused', { subs: [{ id: 's0', pose: 'reading' }, { id: 's1', pose: 'writing' }, { id: 's2', pose: 'running' }, { id: 's3', pose: 'searching' }] }),
        sess('B', 'writing', 'blurred'), sess('D', 'idle', 'blurred', { event: 'Stop' }), sess('E', 'asking', 'blurred', { event: 'Notification' }),
      ]
      await feed(page, list)
      await page.waitForFunction(() => focusView.on && focusView.sid === 'A' && Minis.state().length === 4 && document.querySelectorAll('#cardrow .scard.on').length === 2, null, { timeout: 8000 })
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#cardrow .scard')].map(el => el.dataset.sid)), ['B', 'E'], 'cards: only busy non-focused sessions (no idle D, no focused A)')
      assert.equal(await page.evaluate(() => $('cardmore').textContent), '')
      assert.ok(await page.evaluate(() => document.querySelector('#cardrow .scard[data-sid=E]').classList.contains('ask')))
      await sleep(1500)   // 卡片和小角色都画好了
      const geo = await geometry(page)
      const bodyMid = geo.vw / 2
      assert.equal(geo.minis.length, 4)
      for (const k of geo.cards) {
        assert.ok(k.b <= geo.head.t - 4, `card above the head with a gap (card bottom ${k.b}, head top ${geo.head.t})`)
        assert.ok(k.t >= 0, 'card inside the window')
        assert.ok(!overlap(k, geo.head), 'card must not overlap the main character head')
        for (const n of geo.minis) assert.ok(!overlap(k, n), `card ${JSON.stringify(k)} overlaps mini ${JSON.stringify(n)}`)
      }
      const mid = (Math.min(...geo.cards.map(k => k.l)) + Math.max(...geo.cards.map(k => k.r))) / 2
      assert.ok(Math.abs(mid - bodyMid) < 6, `card row centred above the head (${mid} vs ${bodyMid})`)
      await page.screenshot({ path: path.join(previewDir, 'focused-4minis-2cards.png') })
      // 6 个别的会话在干活：4 张 +「+N」；切换焦点：卡片、小角色、主角一起换
      await feed(page, [sess('A', 'thinking', 'focused'), ...['B', 'C', 'D', 'E', 'F', 'G'].map(s => sess(s, 'running', 'blurred'))])
      await page.waitForFunction(() => document.querySelectorAll('#cardrow .scard.on').length === 4 && $('cardmore').textContent === '+2', null, { timeout: 5000 })
      assert.equal(await page.evaluate(() => document.querySelectorAll('#cardrow .scard').length), 4)
      await feed(page, [sess('A', 'thinking', 'blurred'), sess('B', 'searching', 'focused', { subs: [{ id: 'b1', pose: 'running' }] }), ...['C', 'D', 'E', 'F', 'G'].map(s => sess(s, 'running', 'blurred'))])
      await page.waitForFunction(() => focusView.sid === 'B' && Minis.state().length === 1 && Minis.state()[0].id === 'b1' && focusView.order.includes('A') && !focusView.order.includes('B') && !focusView.cards.has('B'), null, { timeout: 5000 })
      await waitPose(page, 'busy')
      await page.close()
    }

    // ---- 8. 没有焦点数据：照旧（两个以上在干活 = 四角卡片的多会话；派活播派活） ----
    {
      const page = await boot()
      await feed(page, [sess('A', 'reading'), sess('B', 'writing'), sess('C', 'running', 'unknown')])
      await page.waitForFunction(() => !!multi && document.querySelectorAll('.scard').length === 3, null, { timeout: 4000 })
      assert.equal(await page.evaluate(() => [focusView.on, document.querySelectorAll('#cardrow .scard').length, Minis.state().length, !!multi]).then(String), 'false,0,0,true')
      assert.equal(await page.evaluate(() => pose), 'swamped', 'legacy multi mode with three busy sessions plays the swamped clip')
      await page.close()
      const single = await boot()
      await single.evaluate(() => applyCharState('claude', { sid: 'A', pose: 'delegating', event: 'PreToolUse', tool: 'Task', ts: Date.now() / 1000 }))
      await waitPose(single, 'delegating')
      await single.waitForFunction(() => sheet?.url && decodeURIComponent(sheet.url).includes('派活'))
      assert.equal(await single.evaluate(() => [focusView.on, Minis.state().length].join()), 'false,0', 'without focus data the 派活 clip plays as before')
      await single.close()
    }

    // ---- 9. 截图：有焦点数据、4 个小角色 + 2 张小卡片已在第 7 段保存；7 个小角色在第 5 段保存 ----
    for (const f of ['focused-4minis-2cards.png', 'minis-7.png']) assert.ok(fs.existsSync(path.join(previewDir, f)), f)
    assert.deepEqual(errors, [])
    console.log(`PASS: focus debounce, blurred keeps last, main follows focus, ts refresh no replay, busy instead of delegating, 7 subagents -> 6 minis + "+1", mini pose hold / happy / removal, cards above head (max 4 + "+N"), focus switch, legacy multi without focus data. Screenshots: ${previewDir}`)
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
