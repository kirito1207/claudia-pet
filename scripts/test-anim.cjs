// 动画动作（claude-pet 动作包，2026-11-27 起只有 .webm 视频；精灵图播放器另用页面里画的小图测）：播放、对齐、睡觉来回播、再见的帧段；有动画的姿态没有静态图，省电 / 减少动画照样播，读不到改播待机动画。
// Requires Playwright (NODE_PATH may point to the bundled runtime's node_modules).
const { chromium } = require('playwright')
const fs = require('fs')
const { launchOptions, readCharacter, readJson } = require('./lib/i18n-test.cjs');
const path = require('path')
const { pathToFileURL } = require('url')
const assert = require('assert/strict')
const root = path.resolve(__dirname, '..')
const dir = path.join(root, 'characters/claude')
const zhLocale = readJson(path.join(root, 'web/i18n/zh-CN.json'))
const url = f => pathToFileURL(f).href

// 和 Store.Manifest 同一套规则：文件名去掉 -2、-3 是姿态名；anim\ 里是精灵图
function manifest() {
  const info = readCharacter(dir)
  info.poses = {}
  for (const f of fs.readdirSync(dir).filter(f => /\.(webp|png)$/i.test(f)).sort()) {
    const stem = f.replace(/\.[^.]+$/, '')
    if (['portrait', 'portrait-card', 'avatar'].includes(stem)) continue
    if (stem === 'idle-blink') { info.blink = url(path.join(dir, f)); continue }
    if (stem === 'idle') info.blinkBase = url(path.join(dir, f))
    ;(info.poses[stem.split('-')[0]] ||= []).push(url(path.join(dir, f)))
  }
  info.sheets = {}
  for (const f of fs.readdirSync(path.join(dir, 'anim')).filter(f => f.endsWith('.webp')))
    info.sheets[f.replace(/\.webp$/, '')] = url(path.join(dir, 'anim', f))
  info.videos = {}   // 2026-11-27 起 Claude 角色的动画只有视频（精灵图全删了）
  for (const f of fs.readdirSync(path.join(dir, 'anim')).filter(f => f.endsWith('.webm')))
    info.videos[f.replace(/\.webm$/, '')] = url(path.join(dir, 'anim', f))
  return { characters: { claude: info } }
}

;(async () => {
  const m = manifest()
  // 配置里引用的动画都在 anim\ 里；2026-11-27 起只有视频，精灵图全删了（存档在本机，git 历史里也有）
  for (const [p, a] of Object.entries(m.characters.claude.animations))
    for (const n of a.sheets) assert.ok(m.characters.claude.videos[n], `${p} 用的 ${n}.webm 不在 anim 里`)
  assert.deepEqual(Object.keys(m.characters.claude.sheets), [], 'anim 里不该再有精灵图（2026-11-27 用户定：只用视频）')
  // 被动画替换的姿态（2026-11-18 起连待机也算）一律不留静态立绘
  const replaced = ['idle', 'thinking', 'writing', 'running', 'compact', 'sleeping', 'happy', 'surprised', 'pat', 'bye', 'hum', 'stretch', 'yawn', 'sorry', 'tired', 'clawd',
    'fest_spring', 'fest_lantern', 'fest_dragonboat', 'fest_midautumn', 'fest_halloween', 'fest_christmas']
  for (const p of replaced) assert.ok(m.characters.claude.animations[p], `${p} 要有动画`)
  // 2026-11-18 用户定：有动画的姿态，静态立绘全部移出项目（待机 idle.webp、眨眼帧也不留，程序看待机动画识别角色）
  assert.ok(!m.characters.claude.blink, '眨眼帧 idle-blink 应已移出')
  for (const p of Object.keys(m.characters.claude.animations)) assert.ok(!m.characters.claude.poses[p], `${p} 已经有动画，旧静态立绘应已移出`)
  for (const f of ['avatar.webp', 'portrait.webp', 'portrait-card.webp']) assert.ok(!fs.existsSync(path.join(dir, f)), `${f} 没用到，应已移出`)
  // 帧数不满 120 的两张，配置里要把结束帧写对
  assert.equal(m.characters.claude.animations.qingtuan.to, 93); assert.equal(m.characters.claude.animations.fest_newyear.to, 118)   // 元旦里有吃糖葫芦（2026-11-10 起）

  const browser = await chromium.launch(launchOptions)
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 580, height: 640 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: msg => window.messages.push(msg) } } })
    await page.goto(url(path.join(root, 'web/index.html')))
    await page.evaluate(m => { init(m); setBehavior({ idleEnabled: false }) }, m)
    const state = () => page.evaluate(() => ({ pose, url: sheet?.url ? decodeURIComponent(sheet.url).split('/').pop() : null, frame: sheet?.frame ?? null,
      holding: !!sheet?.holding, on: document.documentElement.classList.contains('sheet-on'), front: !!sheetFront?.classList.contains('on'),
      bodyClass: $('body').className, fx: $('fx').innerHTML.length }))
    const waitSheet = () => page.waitForFunction(() => sheet?.img && document.documentElement.classList.contains('sheet-on'))

    await page.waitForFunction(() => charId === 'claude' && !characterTarget && sheet?.img)
    await page.evaluate(() => { setPageHidden(true); setPose('searching', true) })
    await page.waitForFunction(() => pose === 'searching' && sheet?.img && sheet.to === 67)
    assert.deepEqual(await page.evaluate(() => {
      const frames = [sheet.frame]
      sheet.frame = 66
      sheetStep(sheet); frames.push(sheet.frame)
      sheetStep(sheet); frames.push(sheet.frame)
      show('thinking', true); frames.push(sheet.frame, sheet.to)
      return frames
    }), [0, 67, 42, 68, 96], 'searching must play the opening, repeat the scan and leave through the close')
    await page.evaluate(() => setPose('busy', true))
    await page.waitForFunction(() => pose === 'busy' && sheet?.img && sheet.to === 81)
    assert.deepEqual(await page.evaluate(() => {
      const frames = [sheet.frame, sheet.fps]
      sheet.frame = 80
      sheetStep(sheet); frames.push(sheet.frame)
      sheetStep(sheet); frames.push(sheet.frame)
      sheet.frame = 60
      show('thinking', true); frames.push(sheet.frame, sheet.to, sheet.cycle)
      return frames
    }), [16, 15, 81, 51, 60, 96, null], 'busy must keep turning (cycle 51-81, never standing still) and, when leaving, play on into the standing end')
    await page.evaluate(() => { setPose('idle', true); setPose('busy', true) })
    await page.waitForFunction(() => pose === 'busy' && sheet?.img && sheet.to === 81)   // 精灵图读好之后才知道她看哪边
    assert.deepEqual(await page.evaluate(() => { sheet.frame = 30; demoFocus()
      const r = [demo?.cards.length, demo?.cards.filter(c => c.el.classList.contains('focus')).map(c => c.side).join()]
      setPose('idle', true); r.push(demo); return r }), [2, 'left', null], 'busy from the menu must show two demo cards that light up with her gaze and go away afterwards')
    await page.evaluate(() => { setPose('idle', true); setPose('swamped', true) })
    await page.waitForFunction(() => pose === 'swamped' && sheet?.img && sheet.to === 110)
    assert.equal(await page.evaluate(() => demo?.cards.length), 4, 'swamped from the menu must show four demo cards (three or more sessions)')
    assert.deepEqual(await page.evaluate(() => {
      const r = [sheet.fps, sheet.frame, sheet.cycle.join()]
      sheet.frame = 109; sheetStep(sheet); r.push(sheet.frame); sheetStep(sheet); r.push(sheet.frame)
      sheet.frame = 80; show('thinking', true); r.push(sheet.frame, sheet.to)
      return r }), [24, 0, '73,110', 110, 73, 80, 163], 'swamped must drop the books in, loop the sway 73-110 at 24 fps, and stop before the books fade so it can crossfade out')
    // 道歉（2026-11-25 自制）：鞠躬后在 44-77 保持循环；离开时从当前帧接着播完直起身、挠头、站好（第 162 帧）
    await page.evaluate(() => { setPose('idle', true); setPose('sorry', true) })
    await page.waitForFunction(() => pose === 'sorry' && sheet?.img && sheet.to === 77)
    assert.deepEqual(await page.evaluate(() => {
      const r = [sheet.fps, sheet.frame, sheet.cycle.join()]
      sheet.frame = 77; sheetStep(sheet); r.push(sheet.frame)
      sheet.frame = 60; show('thinking', true); r.push(pose, sheet.frame, sheet.to)
      cancelExit(); return r }), [24, 0, '44,77', 44, 'sorry', 60, 162], 'sorry must bow, hold the bow 44-77 at 24 fps, and on leaving play on through the head scratch to frame 162')
    // 累了（2026-11-25 用户定）：不再在额度低时常驻；闲置随机动作里，5 小时 / 本周剩 ≤15% 时 1/3 抽到，平时是普通一员
    assert.deepEqual(await page.evaluate(() => {
      const saved = quota[charId], rand = Math.random, r = []
      quota[charId] = { low: true, bars: [{ kind: 'five_hour', left: .5 }, { kind: 'seven_day', left: .12 }] }
      r.push(restPose(), idleAnimations().includes('tired'))
      Math.random = () => .2; r.push(tiredFirst(['hum', 'tired']))
      Math.random = () => .5; const rest = ['hum', 'tired']; r.push(tiredFirst(rest), rest.join())
      quota[charId] = { low: false, bars: [{ kind: 'five_hour', left: .4 }, { kind: 'spend_limit', left: .05 }] }
      Math.random = () => .2; const normal = ['hum', 'tired']; r.push(tiredFirst(normal), normal.join())
      Math.random = rand; quota[charId] = saved
      return r }), ['idle', true, true, false, 'hum', false, 'hum,tired'], 'tired is an idle action: one in three when 5h or weekly quota is at or below 15%, an ordinary pick otherwise, and never a resting pose')
    assert.equal(await page.evaluate(() => transientMs('tired') >= 6000 && anim('tired').frames), 100, 'tired plays its 100 frames (15 fps) once')
    await page.evaluate(() => setPose('delegating', true))
    await page.waitForFunction(() => pose === 'delegating' && sheet?.img && sheet.to === 187)
    assert.deepEqual(await page.evaluate(() => {
      const frames = [sheet.frame, sheet.fps]
      sheet.frame = 186
      sheetStep(sheet); frames.push(sheet.frame)
      sheetStep(sheet); frames.push(sheet.frame)
      sheet.frame = 100
      show('thinking', true); frames.push(sheet.frame, sheet.to, sheet.cycle, sheet.fps)
      cancelExit()
      return frames
    }), [0, 24, 187, 58, 179, 239, null, 24], 'delegating (24 fps, 240 frames since 2026-11-26) must summon the helpers, loop 58-187, and on leaving jump to the closest frame near the loop end (exit.jump) and play the close to 239')
    assert.deepEqual(await page.evaluate(() => {
      cancelExit(); exitedFrom = null; clearTimeout(pending); setPose('idle', true); holdUntil = 0; shownAt = 0
      show('delegating', true)
      const r = [pose, holdUntil - Date.now() > 7000]
      show('thinking', true); r.push(pose, !!exiting)
      show('asking', true); r.push(!!exiting && exiting.pose === 'delegating')
      cancelExit(); clearTimeout(pending); holdUntil = 0
      return r
    }), ['delegating', true, 'delegating', false, true], 'delegating from Claude holds through its first loop (other states wait), but asking cuts in at once through the closing segment')
    assert.deepEqual(await page.evaluate(() => {
      showNow('delegating')
      const r = [playThrough('delegating'), sheet.cycle, sheet.to, menuThrough, holdUntil]
      show('thinking', true); r.push(pose, !!exiting)
      return r
    }), [true, null, 239, 'delegating', 0, 'thinking', false], 'delegating from the menu plays the whole clip once, and a Claude state meanwhile switches straight over without the close')
    await page.evaluate(() => setPose('asking', true))
    await page.waitForFunction(() => pose === 'asking' && sheet?.img && sheet.to === 59)
    assert.deepEqual(await page.evaluate(() => {
      const frames = [sheet.frame, sheet.fps]
      sheet.frame = 58
      sheetStep(sheet); frames.push(sheet.frame)
      sheetStep(sheet); frames.push(sheet.frame)
      sheet.frame = 50
      show('thinking', true); frames.push(sheet.frame, sheet.to, sheet.cycle)
      sheetStep(sheet); frames.push(sheet.frame)
      return frames
    }), [0, 15, 59, 40, 50, 119, null, 51], 'asking (15 fps, 120 frames since 2026-11-25) must raise the hand, loop the wave 40-59, and on leaving play on from the current frame to the end')
    // 视频（2026-11-25 起，2026-11-27 起只有视频）：帧号规则不变——播到循环段末尾跳回开头，离开时接着播到收尾最后一帧
    {
      await page.evaluate(() => { setPageHidden(false); setPose('idle', true); setPose('asking', true) })
      await page.waitForFunction(() => pose === 'asking' && sheet?.video && sheet.img && sheetFront === sheet.canvas, null, { timeout: 10000 })
      const loop = await page.evaluate(() => new Promise(done => {
        const seen = { max: 0, wrapped: false, last: 0 }, t0 = performance.now()
        const tick = () => {
          const f = sheet.frame
          seen.max = Math.max(seen.max, f); if (seen.last >= 57 && f <= 42) seen.wrapped = true; seen.last = f
          if (seen.wrapped || performance.now() - t0 > 9000) return done(seen)
          requestAnimationFrame(tick)
        }
        tick()
      }))
      assert.ok(loop.wrapped && loop.max <= 60, `asking video must loop 40-59 (${JSON.stringify(loop)})`)
      // 播到一半出错（Linux 上见过）：重读这段视频接着播，不退回精灵图（2026-11-26）
      await page.evaluate(() => { window.__before = sheet; sheet.canvas.dispatchEvent(new Event('error')) })
      await page.waitForFunction(() => sheet && sheet !== window.__before, null, { timeout: 3000 })   // 等 0.4 秒再重读
      assert.deepEqual(await page.evaluate(() => [!!sheet?.video, sheet?.tries, pose]),
        [true, 1, 'asking'], 'a video error re-reads the clip and keeps playing it, without falling back to the sprite sheet')
      await page.waitForFunction(() => sheet?.video && sheet.img && sheetFront === sheet.canvas, null, { timeout: 10000 })
      await page.evaluate(() => show('thinking', true))
      await page.waitForFunction(() => sheet?.video && sheet.frame === 119 && sheet.canvas.paused, null, { timeout: 9000 })
      await page.evaluate(() => { cancelExit(); setPose('idle', true) })
    }
    await page.evaluate(() => { setPageHidden(false); setPose('idle', true) })
    await page.evaluate(() => { pose = null; setPose('idle', true) }); await waitSheet()
    let s = await state()
    assert.equal(s.url, '待机呼吸休闲.webm'); assert.ok(s.on && s.front); assert.equal(s.bodyClass, '')
    assert.deepEqual(await page.evaluate(() => [sheet.video, sheet.img.tagName, sheet.img.videoWidth]), [true, 'VIDEO', 640], 'idle plays the 640×360 video (sprite sheets were removed, 2026-11-27)')
    await page.waitForFunction(() => !$('fx').querySelector('svg') && fxFps === 0 && !fxClock && !fxRaf, null, { timeout: 4000 })

    // 换姿势后 0.22 秒程序会补画一次特效层（待机没有特效 = 清空）。塞测试用的 SVG 之前先等它画完，
    // 不然补画会把 SVG 清掉，帧率掉回 0（Windows 上时好时坏，失败位置在两处之间跳，2026-11-25）；顺带清掉闲置降帧
    await page.waitForTimeout(300)
    await page.evaluate(() => { noteRest(pose); $('fx').innerHTML = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>' })
    await page.waitForFunction(() => fxFps === 60)
    await page.evaluate(() => setPageHidden(true))
    assert.equal(await page.evaluate(() => fxFps), 0, 'hidden effects should pause')
    await page.evaluate(() => setPageHidden(false))
    await page.waitForFunction(() => fxFps === 60)
    await page.evaluate(() => { $('fx').innerHTML = '' })
    await page.waitForFunction(() => fxFps === 0 && !fxClock && !fxRaf)

    // 对齐：精灵图里的脚底（第 321 行）落在人物框底边，中线（第 325 列）落在人物框中间，人物高和静态立绘一样
    const place = await page.evaluate(() => {
      const b = $('body'), cv = sheetFront, S = parseFloat(cv.style.height) / 360
      return { feet: parseFloat(cv.style.top) + 321 * S, center: parseFloat(cv.style.left) + 325 * S, charH: 281 * S, bodyH: b.offsetHeight, bodyW: b.offsetWidth }
    })
    assert.ok(Math.abs(place.feet - place.bodyH) < 1, 'feet not on the bottom edge')
    assert.ok(Math.abs(place.center - place.bodyW / 2) < 1, 'not centred')
    assert.ok(Math.abs(place.charH - place.bodyH * 638 / 640) < 1, 'height differs from the still sprite')

    // 精灵图播放器本身（时钟、补帧、缩放、后台暂停）：别的角色还能用精灵图，Claude 2026-11-27 起只有视频，
    // 所以在页面里画一张 8 列 × 15 行、每帧 64×36 的小图来测
    await page.evaluate(() => {
      const cv = document.createElement('canvas'); cv.width = 8 * 64; cv.height = 15 * 36
      const g = cv.getContext('2d'); g.fillStyle = '#e8a33d'; g.fillRect(0, 0, cv.width, cv.height)
      char().sheets = { ...char().sheets, '测试精灵图': cv.toDataURL('image/png') }
      char().animations.__sprite = { sheets: ['测试精灵图'], loop: true }
      playSheet(anim('__sprite'), null)
    })
    await page.waitForFunction(() => sheet?.img && !sheet.video && sheetFront === sheet.canvas && sheet.timer !== null)
    const steadyLayoutReads = await page.evaluate(() => {
      const place = sheetPlace
      let calls = 0
      sheetPlace = (...args) => { calls++; return place(...args) }
      try {
        for (let i = 0; i < 3; i++) sheetTick()
        return calls
      } finally { sheetPlace = place }
    })
    assert.equal(steadyLayoutReads, 0, 'steady sprite frames recomputed canvas geometry')

    const delayedTick = await page.evaluate(() => {
      const s = sheet
      stopSheetClock(s)
      s.frame = s.from
      const realTimeout = window.setTimeout
      let now = 0, tick
      Object.defineProperty(performance, 'now', { configurable: true, value: () => now })
      window.setTimeout = callback => { tick = callback; return -1 }
      try {
        startSheetClock(s, sheetTick)
        now = 220
        tick()
        const afterDelay = s.frame - s.from
        now = 2000
        tick()
        return [afterDelay, s.frame - s.from - afterDelay]
      } finally {
        window.setTimeout = realTimeout
        delete performance.now
        stopSheetClock(s)
        updateAnimationTimers()
      }
    })
    assert.deepEqual(delayedTick, [2, 3], 'late ticks should recover cadence with bounded catch-up')
    const normalWidth = await page.evaluate(() => {
      $('body').style.height = '85%'
      return sheetFront.width
    })
    await page.waitForFunction(width => sheetFront.width > width && sheet?.img?.width === 512, normalWidth)
    await page.evaluate(() => { $('body').style.height = '' })
    await page.waitForFunction(width => sheetFront.width === width, normalWidth)

    const pausedFrame = await page.evaluate(() => {
      setAuraMode('on')
      setPageHidden(true)
      return sheet.frame
    })
    await page.waitForTimeout(250)
    assert.ok(await page.evaluate(frame => sheet.frame === frame && sheet.timer === null && auraTimer === null, pausedFrame),
      'hidden animation or aura kept running')
    assert.equal(await page.evaluate(() => { setPageHidden(false); return sheet.frame }), pausedFrame, 'resume skipped the paused frame')
    await page.waitForFunction(frame => sheet.frame !== frame, pausedFrame)

    await page.evaluate(() => {
      setPageHidden(true)
      playSheet({ ...anim('__sprite'), to: 2, loop: false }, null)
    })
    await waitSheet()
    assert.ok(await page.evaluate(() => sheet.frame === 0 && sheet.timer === null && auraTimer === null),
      'a sheet loaded while hidden started a timer')
    await page.evaluate(() => setPageHidden(false))
    await page.waitForFunction(() => sheet.frame === 2)
    const held = await page.evaluate(() => ({ spriteStopped: sheet.timer === null, auraRunning: auraTimer !== null, aura: $('aura').style.transform }))
    assert.ok(held.spriteStopped && held.auraRunning, 'the final sprite frame did not hand over to the aura timer')
    await page.waitForFunction(aura => $('aura').style.transform !== aura, held.aura)
    assert.equal(await page.evaluate(() => sheet.frame), 2, 'a completed sheet advanced past the final frame')
    await page.evaluate(() => setAuraMode('off'))
    assert.ok(await page.evaluate(() => sheet.timer === null && auraTimer === null), 'hidden aura kept a timer')
    await page.evaluate(() => setAuraMode('auto'))

    // 动画姿态不画我们的特效；临时状态停满整段
    await page.evaluate(() => show('hum', true)); await waitSheet()
    s = await state(); assert.equal(s.url, '悠闲哼歌.webm'); assert.equal(s.fx, 0)
    assert.ok(await page.evaluate(() => transientMs('hum') >= 10000 && transientMs('pat') >= 10000))
    // 不耐烦 2026-11-06 换回 CrossPet 的静态图（和鼓脸、红温、赌气一串）；傲娇生气的动画改成点击反应 pout
    assert.ok(await page.evaluate(() => !anim('annoyed') && framesFor('annoyed')[0]?.includes('annoyed') && transientMs('annoyed') === 4500))
    assert.ok(await page.evaluate(() => transientMs('pout') >= 10000))
    await page.evaluate(() => clearTimeout(revertTimer))   // 下面逐个切姿态，别让哼歌的计时中途把她切回待机
    const pats = new Set()
    for (let i = 0; i < 12; i++) { await page.evaluate(() => { pose = null; setPose('pat', true) }); await waitSheet(); pats.add((await state()).url) }
    assert.ok(pats.size >= 2 && [...pats].every(u => u.startsWith('点击回应-')), 'pat should pick among click reactions')
    // 点击池：摸头 4 段 + 傲娇生气 1 段，每段机会一样
    const clickPicks = await page.evaluate(() => { const n = { pat: 0, pout: 0 }; for (let i = 0; i < 2000; i++) n[pickClickPose()]++; return n })
    assert.ok(clickPicks.pout > 300 && clickPicks.pout < 520 && clickPicks.pat > 1480, `click pool ${JSON.stringify(clickPicks)}`)
    // 每点一下都从头重播（照 dsh-pet）：演到一半再点，换一段（或同一段）从第一帧开始，台词也重来
    // 撞边、落地用同一条曲线，深度按速度：慢的压到 0.8，1500 像素/秒以上压到 0.55（默认弹性 0.12）
    assert.deepEqual(await page.evaluate(() => [200, 900, 1500, 3000].map(v => +landingSquash(v).toFixed(3))), [.8, .775, .55, .55], 'landing squash depth follows dsh-pet')
    // 点她、右键菜单换动作：马上换，不等忙碌把这一圈和收尾演完；Claude 那边的变化照旧演完收尾
    assert.deepEqual(await page.evaluate(() => {
      setPose('idle', true); setPose('busy', true); sheet.frame = 60
      showNow('happy'); const r = [pose, !!exiting]
      setPose('idle', true); return r }), ['happy', false], 'a click or menu pick must switch right away instead of playing the busy loop out')
    // 点击 Q 弹照 dsh-pet 的 squashScale：从 1 压到 0.55，再回弹（过冲约 4%）回到 1
    assert.deepEqual(await page.evaluate(() => [0, .45, .8, 1].map(u => +squashScale(u).toFixed(3))), [1, .55, 1.043, 1], 'click squash follows the dsh-pet curve')
    await page.evaluate(() => { clickBounce = false; pose = null; setPose('idle', true); performClick('pat') }); await waitSheet()
    await page.waitForTimeout(1500)
    const before = await page.evaluate(() => ({ frame: sheet.frame, pose }))
    assert.ok(['pat', 'pout'].includes(before.pose) && before.frame > 10, `click reaction playing ${JSON.stringify(before)}`)
    await page.evaluate(() => performClick('pat')); await waitSheet()
    const after = await page.evaluate(() => ({ frame: sheet.frame, pose, said: (clipLines() || linesOf(pose) || []).includes($('bubble').textContent) }))
    assert.ok(after.frame < 6, `click restarted from frame ${after.frame}`)
    assert.ok(after.said, 'restart said a line of the new reaction')
    // 每段点击动画说它自己的台词（clipLines），四段摸头动作不再共用一套摸头台词
    const clipSaid = {}
    for (let i = 0; i < 40 && Object.keys(clipSaid).length < 4; i++) {
      const r = await page.evaluate(() => { pose = null; show('pat', true); const n = decodeURIComponent(sheet.url.split('/').pop()).replace('.webm', ''); return [n, $('bubble').textContent] })
      clipSaid[r[0]] = r[1]
    }
    const clipInfo = readCharacter(path.join(root, 'characters/claude')).lineTables['zh-CN'].clipLines
    assert.equal(Object.keys(clipSaid).length, 4, `saw clips ${Object.keys(clipSaid)}`)
    for (const [n, line] of Object.entries(clipSaid)) assert.ok(clipInfo[n]?.includes(line), `${n} said "${line}", not its own line`)
    assert.ok(await page.evaluate(() => { pose = null; show('pout', true); return linesOf('pout').includes($('bubble').textContent) }), 'pout keeps its own lines')
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true) })

    // 再见从挥手那段开始
    await page.evaluate(() => { pose = null; setPose('bye', true) }); await waitSheet()
    assert.ok((await state()).frame >= 40)
    // 从菜单退出时正睡着 / 正在醒：不等收尾，马上挥手（原来演完收尾再换 bye 会被 farewellLine 挡掉，一下都不挥）
    for (const waking of [false, true]) {
      await page.evaluate(() => { clearTimeout(revertTimer); pose = null; setPose('sleeping', true) }); await waitSheet()
      if (waking) { await page.evaluate(() => performClick('pat')); assert.ok(await page.evaluate(() => !!exiting), 'click on sleeping should start waking') }
      const bye = await page.evaluate(() => { farewell(null, 600000); const r = { pose, exiting: !!exiting }; farewellLine = null; say(''); return r })
      assert.deepEqual(bye, { pose: 'bye', exiting: false }, `farewell while ${waking ? 'waking' : 'asleep'}`)
      await page.evaluate(() => { clearTimeout(revertTimer); $('body').className = ''; pose = null; setPose('idle', true) })
    }

    // 睡觉：入睡后一直睡着，不会醒过来。精灵图时代在 28～76 帧来回播；视频把倒放那段编了进去，
    // 帧号按 character.json 的 animations.sleeping.video：28～123 往前循环，醒过来从 124 起（精灵图的第 77 帧）
    await page.evaluate(() => { pose = null; setPose('sleeping', true) }); await waitSheet()
    await page.waitForTimeout(7500)
    s = await state(); assert.ok(!s.holding && s.frame >= 28 && s.frame <= 123, `sleeping frame ${s.frame}`)

    // 睡着时点她：先演醒过来（视频第 124 帧往后），演完才回待机，中间不露静态图；醒的时候再点不重来
    const wake = await page.evaluate(async () => {
      messages.length = 0; performClick('pat'); performClick('pat')
      const seen = { minFrame: 999, gaps: 0, poseDuring: pose, bubble: $('bubble').textContent }
      for (const t0 = performance.now(); pose === 'sleeping' && performance.now() - t0 < 6000;) {
        await new Promise(r => requestAnimationFrame(r))
        if (pose === 'sleeping' && sheet?.img) seen.minFrame = Math.min(seen.minFrame, sheet.frame)
        if (!document.documentElement.classList.contains('sheet-on')) seen.gaps++
      }
      return { ...seen, pose, bubbleAfter: $('bubble').textContent }
    })
    assert.equal(wake.poseDuring, 'sleeping'); assert.ok(wake.minFrame >= 124, `wake started at ${wake.minFrame}`)
    assert.equal(wake.gaps, 0); assert.equal(wake.pose, 'idle'); assert.equal(wake.bubble, zhLocale['pet.wake']); assert.equal(wake.bubbleAfter, zhLocale['pet.wake'])
    // 点醒时醒来那段放 2 倍（2026-11-27 用户定）：原速 43 帧 / 12fps ≈ 3.6 秒，2 倍约 1.8 秒
    await page.evaluate(() => { clearTimeout(revertTimer); pose = null; setPose('sleeping', true) }); await waitSheet()
    const quickWake = await page.evaluate(async () => {
      performClick('pat'); const t0 = performance.now(), rate = sheet?.rate
      while (pose === 'sleeping' && performance.now() - t0 < 6000) await new Promise(r => requestAnimationFrame(r))
      return { rate, ms: performance.now() - t0 }
    })
    assert.equal(quickWake.rate, 2); assert.ok(quickWake.ms < 2800, `click-wake took ${Math.round(quickWake.ms)} ms`)
    // 睡着时 Claude 开始干活：也先醒过来再去干活
    await page.evaluate(() => { clearTimeout(revertTimer); pose = null; setPose('sleeping', true) }); await waitSheet()
    await page.evaluate(() => show('thinking', true))
    assert.equal((await state()).pose, 'sleeping')
    await page.waitForFunction(() => pose === 'thinking', null, { timeout: 6000 })

    // 节日打招呼：节日已经换成动画（没有静态图），当天第一次见面要演动画，不能只说台词；国庆不再打招呼
    const fest = await page.evaluate(async () => {
      const real = festivalOf; localStorage.removeItem('claudia-greeted')
      festivalOf = () => 'spring'; clearTimeout(revertTimer); setPose('idle', true); shownAt = 0
      const greeted = timeGreet('claude', false)
      await new Promise(r => setTimeout(r, 600))
      const out = { greeted, pose, url: sheet?.url ? decodeURIComponent(sheet.url).split('/').pop() : null, again: timeGreet('claude', false) && pose }
      festivalOf = real
      out.national = festivalOf(new Date('2026-10-02T10:00:00'))
      return out
    })
    assert.ok(fest.greeted); assert.equal(fest.pose, 'fest_spring'); assert.equal(fest.url, '舞狮头.webm')
    assert.equal(fest.national, null)
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true) })

    // 没有动画的姿态：静态立绘 + 原来的晃动和特效
    await page.evaluate(() => setPose('dizzy', true)); await page.waitForTimeout(500)
    s = await state(); assert.equal(s.url, null); assert.equal(s.on, false); assert.equal(s.bodyClass, 'm-dizzy')
    // 多会话的左右姿态也是静态
    await page.evaluate(() => setPose('busy_left', true)); s = await state(); assert.equal(s.on, false)

    // 设置关掉动画：当前姿态立刻换回静态；再打开换回动画
    await page.evaluate(() => { setPose('thinking', true) }); await waitSheet()
    await page.evaluate(() => setBehavior({ idleEnabled: false, animatedSprites: false }))
    s = await state(); assert.equal(s.url, null); assert.equal(s.on, false); assert.equal(s.bodyClass, 'm-rock')
    await page.evaluate(() => setBehavior({ idleEnabled: false })); await waitSheet()
    assert.equal((await state()).url, '工作状态-思考冒泡.webm')

    await page.evaluate(() => setPose('writing', true)); await waitSheet()
    assert.equal((await state()).url, '写代码.webm')   // 2026-11-10 写东西只用写代码，轻快记录给了听你说

    // 系统要求减少动画：有动画的姿态照样播动画（2026-11-18 起）
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.evaluate(() => { pose = null; setPose('thinking', true) }); await waitSheet()
    assert.equal((await state()).url, '工作状态-思考冒泡.webm')
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // 拖着她：盖一层「被拎起来」，松手后回到原来的常态动画；被甩出火气后不盖
    await page.evaluate(() => { pose = null; setPose('idle', true) }); await waitSheet()
    await page.evaluate(() => {
      dragSheet({ phase: 'drag' })
      REDUCED_MOTION.dispatchEvent(new Event('change'))
    })
    await page.waitForFunction(() => sheet?.key === 'drag' && sheet.img)
    assert.equal((await state()).url, '被鼠标拖拽悬空反馈.webm')
    // 松手（原地放下）：动画一直盖着，不露出静态立绘
    const gap = await page.evaluate(async () => {
      let shown = 0, frames = 0
      dragSheet({ phase: 'end' })
      // 松手那一刻：动画还得盖着（拖动时静态图的淡入淡出是关掉的，一去掉就是整张露出来）
      if (!document.documentElement.classList.contains('sheet-on') || ![...sheetCanvases, ...sheetVideos].some(c => c.classList.contains('on'))) shown++
      for (const t0 = performance.now(); performance.now() - t0 < 1200; frames++) {
        await new Promise(r => requestAnimationFrame(r))
        if (!document.documentElement.classList.contains('sheet-on') || ![...sheetCanvases, ...sheetVideos].some(c => c.classList.contains('on'))) shown++
      }
      return { shown, frames }
    })
    assert.equal(gap.shown, 0, `still sprite showed in ${gap.shown}/${gap.frames} frames after release`)
    s = await state(); assert.equal(s.pose, 'idle'); assert.equal(s.url, '待机呼吸休闲.webm')
    await page.evaluate(() => { setPose('annoyed', true); dragSheet({ phase: 'drag' }) })
    assert.notEqual(await page.evaluate(() => sheet?.key), 'drag')
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true) })

    // 偷吃：吃的那段一直循环（视频帧号见 animations.snack.video：34～67，倒放已编进视频）；点她接被抓包（视频第 68 帧起 = 精灵图第 52 帧）
    await page.evaluate(() => show('snack', true)); await waitSheet()
    await page.waitForTimeout(5500)
    s = await state(); assert.ok(!s.holding && s.frame >= 34 && s.frame <= 67, `snack frame ${s.frame}`)
    await page.evaluate(() => performClick('pat')); await waitSheet()
    s = await state(); assert.equal(s.pose, 'snack_caught'); assert.ok(s.frame >= 68)
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true) })
    // 偷吃没被抓、自己吃完：先演收起零食（视频第 116 帧往后 = 精灵图第 100 帧），再回待机
    await page.evaluate(() => show('snack', true)); await waitSheet()
    const snackEnd = await page.evaluate(async () => {
      const seen = { minFrame: 999 }
      for (const t0 = performance.now(); pose === 'snack' && performance.now() - t0 < 14000;) {
        await new Promise(r => requestAnimationFrame(r))
        if (exiting && sheet?.img) seen.minFrame = Math.min(seen.minFrame, sheet.frame)
      }
      return { ...seen, pose }
    })
    assert.equal(snackEnd.pose, 'idle'); assert.ok(snackEnd.minFrame >= 116 && snackEnd.minFrame < 999, `snack exit frame ${snackEnd.minFrame}`)

    // 余额：第一次拿到额度不演，换档才演对应钱袋
    await page.evaluate(() => setQuota('claude', { text: 't', low: false, bars: [{ label: '5小时', left: .9 }] }))
    assert.equal((await state()).pose, 'idle')
    await page.evaluate(() => setQuota('claude', { text: 't', low: false, bars: [{ label: '5小时', left: .6 }, { label: '本周', left: .3 }] }))
    await waitSheet(); s = await state(); assert.equal(s.pose, 'quota_count'); assert.equal(s.url, '余额-数金皱眉.webm')
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true) })

    // 闲置随机池：按分组展开（测试里直接限定分组，设置页已不能挑）；关掉动画就没有动画小动作
    const pool = (groups, animatedSprites = true) => page.evaluate(([g, on]) => { setBehavior({ idleEnabled: true, idleFrequency: 'lively', animatedSprites: on }); idleSettings.actions = g; clearTimeout(idleTimer)
      const extra = Object.entries(char().animations).filter(([p, a]) => a.idle && idleSettings.actions.includes(a.idle) && anim(p)).map(([p]) => p)
      return IdlePolicy.candidates(idleSettings, { pose: 'idle', quiet: 0, extra, available: ['hum'] }) }, [groups, animatedSprites])
    assert.deepEqual((await pool(['magic'])).sort(), ['animals', 'bookspirit', 'butterflies', 'dove', 'flower'])
    const groupOf = g => Object.entries(JSON.parse(fs.readFileSync(path.join(root, 'characters/claude/character.json'), 'utf8')).animations).filter(([, a]) => a.idle === g).map(([p]) => p)
    assert.deepEqual((await pool(['hum', 'fidget'])).sort(), ['hum', ...groupOf('fidget')].sort())
    for (const p of ['look', 'tap', 'cube', 'bubbles', 'nails', 'pen_spin', 'eye_rub']) assert.ok(groupOf('fidget').includes(p), `fidget group lacks ${p}`)
    // 2026-11-07 新加的手工组：开了才有，关了没有
    assert.deepEqual((await pool(['craft'])).sort(), groupOf('craft').sort()); assert.ok(groupOf('craft').length >= 5)   // 2026-11-09 手工从 12 个减到 5 个
    assert.ok(!(await pool(['play'])).some(p => groupOf('craft').includes(p)))
    // 拆礼物没有专门的触发时机，放在玩耍组里随机
    assert.ok((await pool(['play'])).includes('update'))
    assert.ok((await pool(['play'])).includes('detective'))   // 2026-11-18 自制「小侦探」，不限时段
    await page.evaluate(() => { setBehavior({ idleEnabled: true }); idleSettings.actions = ['hum'] })
    await page.evaluate(() => { setPose('idle', true); lastActive = Date.now(); idleTick() })
    assert.equal((await state()).pose, 'hum')
    await page.evaluate(() => clearTimeout(revertTimer))
    assert.deepEqual(await pool(['fidget', 'magic', 'snack', 'claude'], false), [])
    await page.evaluate(() => setBehavior({ idleEnabled: false }))

    // 时令：按月份、时段、公历和农历日期筛选（农历用浏览器自带的日历）
    const at = s => page.evaluate(s => { setBehavior({ idleEnabled: false }); idleSettings.actions = ['food', 'season', 'play']; clearTimeout(idleTimer); return idleAnimations(new Date(s)) }, s)
    let list = await at('2026-08-19T12:30:00')   // 农历七月初七、夏天、中午
    for (const p of ['qixi', 'rice', 'watermelon', 'fan', 'watergun']) assert.ok(list.includes(p), `${p} missing on 2026-08-19 noon`)
    for (const p of ['dinner', 'snow_step', 'hotpot', 'zhongyuan', 'chongyang', 'laba']) assert.ok(!list.includes(p), `${p} should not be on 2026-08-19 noon`)
    list = await at('2026-10-18T18:00:00')   // 农历九月初九、秋天、傍晚
    for (const p of ['chongyang', 'chongyanggao', 'rice', 'leaves', 'crab']) assert.ok(list.includes(p), `${p} missing on 2026-10-18 evening`)
    list = await at('2027-01-15T09:00:00')   // 农历腊月初八、冬天、上午
    // 堆雪人、糖葫芦、年糕 2026-11-10 起归元旦，不在随机里
    for (const p of ['laba', 'snow_step', 'hand_warmer', 'sweet_potato']) assert.ok(list.includes(p), `${p} missing on 2027-01-15`)
    assert.ok(!list.includes('rice') && !list.includes('hotpot'))
    list = await at('2026-04-05T15:00:00'); assert.ok(list.includes('qingtuan') && list.includes('kite'))
    // 2026-11-07 新加的时令 / 吃喝：夏天有刨冰、听蝉、汽水，冬天有踏雪、烤红薯、暖手炉
    list = await at('2026-08-19T12:30:00')
    for (const p of ['shaved_ice', 'cicada', 'soda', 'corn', 'sunshade', 'pudding']) assert.ok(list.includes(p), `${p} missing in August`)
    for (const p of ['snow_step', 'sweet_potato', 'hand_warmer', 'snowflake']) assert.ok(!list.includes(p), `${p} should not be in August`)
    list = await at('2027-01-15T09:00:00')
    for (const p of ['snow_step', 'sweet_potato', 'hand_warmer', 'warm_breath', 'snowflake']) assert.ok(list.includes(p), `${p} missing in January`)
    for (const p of ['cicada', 'shaved_ice', 'soda']) assert.ok(!list.includes(p), `${p} should not be in January`)
    // 2026-11-10 起这些归问候：早上好=刷牙、中午好=午餐、下午好=咖啡/可可、晚上好=晚餐、晚安=拍枕头，随便什么时候都不在随机里；凌晨不再打招呼
    const anyTime = await page.evaluate(() => { setBehavior({ idleEnabled: false }); idleSettings.actions = ['fidget', 'food']; clearTimeout(idleTimer)
      return ['2026-11-07T08:00:00', '2026-11-07T12:00:00', '2026-11-07T15:00:00', '2026-11-07T18:00:00', '2027-01-15T15:00:00', '2026-11-07T23:30:00'].flatMap(s => idleAnimations(new Date(s))) })
    for (const p of ['lunch', 'dinner', 'toothbrush', 'coffee', 'cocoa', 'pillow']) assert.ok(!anyTime.includes(p), `${p} should be a greeting now, not idle`)
    const greet = await page.evaluate(() => Object.fromEntries(['greet_morning', 'greet_noon', 'greet_afternoon', 'greet_evening', 'greet_night', 'greet_dawn'].map(p => [p, anim(p)?.sheets || null])))
    assert.deepEqual(greet, { greet_morning: ['晨间刷牙'], greet_noon: ['吃午餐'], greet_afternoon: ['闻咖啡豆', '冲可可'], greet_evening: ['吃晚餐'], greet_night: ['拍枕头'], greet_dawn: null })
    // 抽签：先抽组再抽组里的，组多了也不会把哼歌挤掉
    const picks = await page.evaluate(() => { setBehavior({ idleEnabled: true, idleFrequency: 'lively' }); idleSettings.actions = ['hum', 'talent', 'play']; clearTimeout(idleTimer)
      const seen = {}; for (let i = 0; i < 300; i++) { setPose('idle', true); clearTimeout(revertTimer); lastActive = Date.now(); idleTick(); seen[pose] = (seen[pose] || 0) + 1 }
      clearTimeout(revertTimer); return seen })
    assert.ok(picks.hum > 60 && picks.hum < 140, `hum picked ${picks.hum}/300`)
    await page.evaluate(() => { setBehavior({ idleEnabled: false }); setPose('idle', true) })

    // 走路：起步动作演完（进入步伐循环）才让外壳挪窗口；外壳回 done 就站回去；这边没地方走就换方向；奔跑只朝左
    // 螃蟹步身体朝左：只往左走，指定往右不走
    assert.equal(await page.evaluate(() => startWalk('walk_crab', 1)), false)
    await page.evaluate(() => { messages.length = 0; startWalk('walk_crab') })
    await page.waitForFunction(() => messages.some(m => m.walk), null, { timeout: 5000 })
    let walkMsg = await page.evaluate(() => ({ m: messages.find(m => m.walk).walk, frame: sheet.frame, cycled: sheet.cycled }))
    assert.equal(walkMsg.m.dir, -1); assert.ok(walkMsg.m.speed > 0 && walkMsg.m.ms >= 3000); assert.ok(walkMsg.cycled && walkMsg.frame >= 37)
    await page.waitForTimeout(2500)
    s = await state(); assert.ok(s.frame >= 37 && s.frame <= 58, `crab cycle frame ${s.frame}`)
    // 走完：先演收尾（螃蟹步从第 92 帧播到最后），播完才回待机，中间一直是动画、不露静态图
    const outro = await page.evaluate(async () => {
      const keep = { img: sheet.img, canvas: sheet.canvas }
      walkEnded('done')
      // 收尾接着用正在播的这张图、这块画布：不重新读图、不交叉淡入（原来会卡一下再淡入，向左跑收尾看着生硬）
      if (sheet.img !== keep.img || sheet.canvas !== keep.canvas || sheet.frame !== 92) throw new Error('outro reloaded the sheet instead of continuing in place: frame ' + sheet.frame)
      const seen = { minFrame: 999, gaps: 0 }
      for (const t0 = performance.now(); pose !== 'idle' && performance.now() - t0 < 5000;) {
        await new Promise(r => requestAnimationFrame(r))
        if (pose === 'walk_crab' && sheet?.img) seen.minFrame = Math.min(seen.minFrame, sheet.frame)
        if (!document.documentElement.classList.contains('sheet-on')) seen.gaps++
      }
      return { ...seen, pose }
    })
    assert.equal(outro.pose, 'idle'); assert.ok(outro.minFrame >= 92, `outro started at ${outro.minFrame}`); assert.equal(outro.gaps, 0)
    await waitSheet(); assert.equal((await state()).url, '待机呼吸休闲.webm')
    // 新图读取期间旧动画继续播，新首帧接手后旧画布只淡出、不再换帧（精灵图播放器，用前面画的测试小图再加一张）
    await page.evaluate(() => {
      clearTimeout(revertTimer)
      const cv = document.createElement('canvas'); cv.width = 8 * 64; cv.height = 15 * 36; cv.getContext('2d').fillRect(0, 0, cv.width, cv.height)
      char().sheets['测试精灵图2'] = cv.toDataURL('image/png'); char().animations.__sprite2 = { sheets: ['测试精灵图2'], loop: true }
      playSheet(anim('__sprite'), null)
    })
    await page.waitForFunction(() => sheet?.img && !sheet.video && sheetFront === sheet.canvas && sheet.timer !== null && !fading)
    const fadeAdvance = await page.evaluate(async () => {
      const load = loadSheet
      let reveal
      loadSheet = (url, done, fail) => load(url, image => { reveal = () => done(image) }, fail)
      try {
        playSheet(anim('__sprite2'), null)
        const f = fading, from = f.frame
        await new Promise(r => setTimeout(r, 160))
        if (f.frame === from || sheetFront !== f.canvas) return 'old action stopped before handoff'
        for (const start = performance.now(); !reveal && performance.now() - start < 3000;) await new Promise(r => setTimeout(r, 20))
        if (!reveal) return 'new action failed to load'
        reveal()
        const last = f.frame
        await new Promise(r => setTimeout(r, 115))
        return f.frame === last && f.timer === null && sheetFront === sheet.canvas ? 'ok' : 'old action moved after handoff'
      } finally { loadSheet = load }
    })
    assert.equal(fadeAdvance, 'ok')
    await page.waitForFunction(() => !fading, null, { timeout: 3000 })
    await page.evaluate(() => { show('thinking', true); show('writing', true); show('hum', true) })
    await waitSheet()
    // 等到交叉淡入真的结束（原来固定等 260 毫秒，Windows 上解码慢时淡出还没收完就查，偶尔失败，2026-11-25）
    await page.waitForFunction(() => pose === 'hum' && sheet?.img && sheet.canvas === sheetFront && (sheet.video ? sheetFront.classList.contains('on') : sheetFront.width > 1) && !fading, null, { timeout: 3000 })
      .catch(() => { throw new Error('a superseded switch interfered with the final canvas') })
    await page.evaluate(() => { clearTimeout(revertTimer); show('idle', true) }); await waitSheet()
    await page.evaluate(() => { messages.length = 0; startWalk('walk_crab', -1) }); await page.waitForFunction(() => messages.some(m => m.walk))
    await page.evaluate(() => { messages.length = 0; walkEnded('blocked') })   // 左边没地方：螃蟹步不往右，换成漂浮踏步往右
    await page.waitForFunction(() => messages.some(m => m.walk)); assert.equal(await page.evaluate(() => messages.find(m => m.walk).walk.dir), 1)
    assert.equal((await state()).pose, 'walk_float')
    await page.evaluate(() => walkEnded('blocked')); assert.equal((await state()).pose, 'idle')   // 两边都没地方：站回去
    await page.evaluate(() => { messages.length = 0; startWalk('run_left') }); await page.waitForFunction(() => messages.some(m => m.walk), null, { timeout: 6000 })
    assert.equal(await page.evaluate(() => messages.find(m => m.walk).walk.dir), -1)
    await page.evaluate(() => { messages.length = 0; walkEnded('blocked') })   // 左边没地方：换成能往右走的
    await page.waitForFunction(() => messages.some(m => m.walk), null, { timeout: 6000 })
    s = await state(); assert.equal(s.pose, 'walk_float'); assert.equal(await page.evaluate(() => messages.find(m => m.walk).walk.dir), 1)
    // 走着被点 / 被拖：告诉外壳停下
    await page.evaluate(() => { messages.length = 0; performClick('pat') })
    assert.ok(await page.evaluate(() => messages.some(m => 'walk' in m && m.walk === null)))
    await page.evaluate(() => { clearTimeout(revertTimer); setPose('idle', true); messages.length = 0; startWalk('walk_float', 1) })
    await page.waitForFunction(() => messages.some(m => m.walk), null, { timeout: 6000 })
    await page.evaluate(() => { messages.length = 0; setMotionActive(true) })
    assert.ok(await page.evaluate(() => messages.some(m => 'walk' in m && m.walk === null)))
    await page.evaluate(() => { setMotionActive(false); clearTimeout(revertTimer); setPose('idle', true) })

    // 视频读不到：报给外壳、隔 0.4 秒重读，连着三次不行改播待机视频，不露静态立绘
    await page.evaluate(() => { messages.length = 0; char().videos['被吓一跳'] += '.missing'; pose = null; setPose('surprised', true) })
    await page.waitForFunction(() => messages.filter(x => x.videoError?.includes('.missing')).length >= 3 && sheet?.video && sheet.img && !sheet.url.includes('.missing'), null, { timeout: 10000 })
    assert.equal((await state()).url, '待机呼吸休闲.webm')
    // 精灵图（别的角色）读不到：报给外壳，改播待机动画
    await page.evaluate(() => { messages.length = 0; char().sheets['测试精灵图'] = 'file:///claudia-missing.webp'; playSheet(anim('__sprite'), null) })
    await page.waitForFunction(() => messages.some(x => x.imageError?.includes('claudia-missing')) && sheet?.img && sheet.fallback)
    assert.equal((await state()).url, '待机呼吸休闲.webm')

    // 视频缓存（2026-11-27）：同一段同时要两次只读一次；超过上限从最久没用的扔、扔掉的 blob 地址释放；正挂在 <video> 上的不扔
    const cache = await page.evaluate(async () => {
      stopSheet(); await new Promise(r => setTimeout(r, 300))
      for (const k of [...videoCache.keys()]) dropVideo(k)
      const realFetch = window.fetch; let reads = 0
      window.fetch = u => { reads++; return realFetch(u) }
      const clip = n => 'data:video/webm;base64,' + btoa(String.fromCharCode(n).repeat(1000))
      const load = u => new Promise(r => loadVideo(u, r, r))
      const budget = VIDEO_CACHE_BYTES; VIDEO_CACHE_BYTES = 2500
      try {
        const [x, y] = await Promise.all([load(clip(65)), load(clip(65))])
        const dedupe = [reads, x === y, x.startsWith('blob:')]
        const b = await load(clip(66))
        sheet = { video: true, canvas: { tagName: 'VIDEO', src: x } }   // 第一段假装正在播
        await load(clip(67)); await load(clip(68))
        const kept = [...videoCache.keys()].map(k => atob(k.split(',')[1])[0])
        const bGone = await realFetch(b).then(() => false, () => true)   // 扔掉的 blob 地址已经释放
        sheet = null; trimVideos()
        // 切走了（取消了、没人等）：读完不进缓存；主动预读（keep）没人等也进（2026-11-27）
        VIDEO_CACHE_BYTES = budget
        const abandoned = clip(69), prefetched = clip(70)
        loadVideo(abandoned, () => {}, () => {})()
        loadVideo(prefetched, () => {}, () => {}, true)()
        await new Promise(r => setTimeout(r, 200))
        const skip = [videoCache.has(abandoned), videoCache.has(prefetched), videoLoading.size]
        return { dedupe, kept, bGone, retired: videoRetired.size, skip }
      } finally { window.fetch = realFetch; VIDEO_CACHE_BYTES = budget; sheet = null }
    })
    assert.deepEqual(cache.dedupe, [1, true, true], 'two requests for one clip in flight must share one read')
    assert.deepEqual(cache.kept.sort(), ['A', 'D'], `cache over budget keeps the playing clip and the newest (${cache.kept})`)
    assert.ok(cache.bGone, 'evicted blob URLs must be revoked'); assert.equal(cache.retired, 0)
    assert.deepEqual(cache.skip, [false, true, 0], 'a read nobody waits for any more stays out of the cache; a prefetch goes in')

    assert.deepEqual(errors, [])
    console.log('PASS: video cache, sheet playback, alignment, random click reactions, sleep hold, farewell range, drag overlay, snack caught, quota tiers, idle groups, seasonal/lunar filters, group-balanced picks, walking, no still fallback (reduced motion keeps animating; missing sheet plays idle)')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
