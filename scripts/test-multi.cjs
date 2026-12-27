// Several sessions at once: she acts out the session the person is looking at, else the one with the newest action (its card is lit), and plays 忙碌 / 忙不过来 only as interludes.
// Time is simulated (page.clock), so a minute of work takes a moment.
const { chromium } = require('playwright')
const path = require('path')
const { pathToFileURL } = require('url')
const assert = require('assert/strict')
const { root, launchOptions, pageCharacter } = require('./lib/i18n-test.cjs')

;(async () => {
  const browser = await chromium.launch(launchOptions)
  const info = pageCharacter()
  const open = async (animations = true) => {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 380, height: 362 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.clock.install()
    await page.addInitScript(() => { window.requestAnimationFrame = f => setTimeout(() => f(performance.now()), 200); window.cancelAnimationFrame = id => clearTimeout(id) })   // frame by frame, simulating a minute takes a minute
    await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href)
    await page.evaluate(info => init({ characters: { claude: info } }), animations ? info : { ...info, videos: {} })
    await page.clock.runFor(1000)
    await page.evaluate(() => {
      setBehavior({ idleEnabled: false, clickBounce: false }); setPose('idle', true); Math.random = () => .5   // 45 s between interludes
      window.log = []
      const keep = setPose
      window.setPose = (p, i) => { if (p !== pose) log.push([Date.now(), p]); return keep(p, i) }
      window.put = (sid, pose, event = 'PreToolUse') => setSessionStates('claude', [{ sid, pose, event, ts: Date.now() / 1000 }])
      window.lit = () => multi ? [...multi.cards].filter(([, c]) => c.el.classList.contains('focus')).map(([sid]) => sid) : null
      window.take = () => { const t = log[0]?.[0]; return log.splice(0).map(([at, p]) => [p, at - t]) }
    })
    return { page, errors, run: ms => page.clock.runFor(ms), pose: () => page.evaluate(() => pose), lit: () => page.evaluate(() => lit()),
      put: async (...a) => { await page.clock.runFor(10); await page.evaluate(a => put(...a), a) },   // never two with the same time
      take: () => page.evaluate(() => take()) }
  }
  const close = async t => { assert.deepEqual(t.errors, []); await t.page.close() }

  const parts = [
    async function interludesAndActs() {
      const t = await open()
      await t.put('a', 'reading'); await t.run(200)
      assert.equal(await t.page.evaluate(() => multi), null, 'one session is not multi-session')
      await t.put('b', 'writing'); await t.run(200)
      assert.equal(await t.pose(), 'busy', 'the second session starts one busy interlude')
      await t.run(5000)
      assert.equal(await t.pose(), 'busy', 'the interlude plays to its end (5.4 s)')
      await t.run(1000)
      assert.equal(await t.pose(), 'writing', 'then she acts out the session with the newest action')
      assert.deepEqual(await t.lit(), ['b'])
      await t.put('a', 'searching'); await t.run(5000)
      assert.equal(await t.pose(), 'writing', 'another session has to wait until this one had 8 s')
      await t.run(4000)
      assert.equal(await t.pose(), 'searching'); assert.deepEqual(await t.lit(), ['a'])
      await t.put('a', 'running'); await t.run(6000)   // she finishes the clip of the last action first
      assert.equal(await t.pose(), 'running', 'she follows the next action of the same session')

      await t.take(); await t.put('c', 'reading'); await t.run(200)
      assert.equal(await t.pose(), 'swamped', 'the third session starts one swamped interlude')
      await t.run(8000)
      assert.equal(await t.pose(), 'reading')
      await close(t)
    },
    async function aLongTime() {
      const t = await open()
      await t.put('a', 'reading'); await t.put('b', 'writing'); await t.put('c', 'running'); await t.run(8000)
      // Work goes on for a minute: the interlude comes back once in a while, real actions fill the rest
      await t.take()
      let busy = 0
      for (let i = 0; i < 60; i++) {
        await t.put('abc'[i % 3], ['reading', 'writing', 'running'][i % 3]); await t.run(1000)
        if (await t.pose() === 'swamped') busy++
      }
      const seen = (await t.take()).map(([p]) => p)
      assert.equal(seen.filter(p => p === 'swamped').length, 1, `one interlude in this minute: ${seen}`)
      assert.ok(busy >= 6 && busy <= 8, `the interlude took ${busy} s`)
      assert.ok(new Set(seen).size === 4 && !seen.includes('idle'), `real actions in between: ${seen}`)
      assert.ok(seen.length <= 10, `she must not jump between sessions: ${seen}`)

      // Back to two, then three again right away: no new interlude
      await t.put('c', 'happy', 'Stop'); await t.run(5000); await t.take()
      await t.put('c', 'reading'); await t.put('a', 'writing'); await t.put('b', 'running'); await t.run(10000)
      assert.ok(!(await t.take()).some(([p]) => p === 'swamped' || p === 'busy'), 'the count going up and down must not repeat the interlude')
      await close(t)
    },
    async function askingAndClicks() {
      const t = await open()
      await t.put('a', 'reading'); await t.put('b', 'writing'); await t.run(1000)
      await t.put('b', 'asking', 'Notification'); await t.run(100)
      assert.equal(await t.pose(), 'asking', 'a question interrupts the interlude'); assert.deepEqual(await t.lit(), ['b'])
      await t.run(20000); assert.equal(await t.pose(), 'asking', 'and stays until it is answered')
      await t.put('b', 'running'); await t.put('a', 'reading'); await t.run(10000)
      assert.ok(['running', 'reading'].includes(await t.pose()), 'then she works again')
      // A click is played out, not covered by the sessions
      await t.page.evaluate(() => { window.pickClickPose = () => 'pat'; handleClick('pat') }); await t.run(100)
      assert.equal(await t.pose(), 'pat')
      await t.put('a', 'writing'); await t.put('b', 'searching'); await t.run(2000)
      assert.equal(await t.pose(), 'pat', 'work covered the click reaction')
      await t.take(); await t.run(12000)
      const after = (await t.take()).map(([p]) => p)
      assert.ok(['writing', 'searching', 'thinking'].includes(after[0]), `work goes on right after the click reaction: ${after}`)
      await close(t)
    },
    async function thinkingErrorsAndTheEnd() {
      const t = await open()
      await t.put('a', 'reading'); await t.put('b', 'listening', 'UserPromptSubmit'); await t.run(9000)
      assert.equal(await t.pose(), 'thinking', 'a new prompt turns into thinking')
      await t.put('b', 'oops', 'PostToolUse'); await t.run(3000)
      assert.equal(await t.pose(), 'oops', 'a failed tool shows')
      await t.run(8000); assert.equal(await t.pose(), 'thinking', 'and she gets over it')
      // One session ends: its card gets the tick, she stays with the other
      await t.put('b', 'happy', 'Stop'); await t.run(3000)
      assert.equal(await t.pose(), 'reading')
      assert.equal(await t.page.evaluate(() => multi.cards.get('b').el.classList.contains('done')), true)
      await t.run(3000)
      assert.equal(await t.page.evaluate(() => multi), null); assert.equal(await t.pose(), 'reading')
      // Both end together: happy to the end of the clip, then idle
      await t.put('b', 'running'); await t.run(7000); await t.put('a', 'writing'); await t.run(1000); await t.take()
      await t.put('a', 'happy', 'Stop'); await t.put('b', 'happy', 'Stop'); await t.run(15000)
      assert.deepEqual((await t.take()).map(([p]) => p), ['happy', 'idle'])
      assert.equal(await t.page.evaluate(() => multi), null)
      await close(t)
    },
    async function theSessionBeingViewed() {
      const t = await open()
      const put = (sid, pose, extra = {}) => t.page.clock.runFor(10).then(() => t.page.evaluate(([sid, pose, extra]) =>
        setSessionStates('claude', [{ sid, pose, event: 'PreToolUse', ts: Date.now() / 1000, ...extra }]), [sid, pose, extra]))
      const view = title => t.page.evaluate(title => setViewing(title), title)
      const A = { title: '修  登录页' }, B = { title: '写周报 — 草稿' }
      await put('a', 'reading', A); await put('b', 'writing', B); await t.run(6500)
      assert.equal(await t.pose(), 'writing')
      // the window shows session a: she goes there although b keeps acting, and stays
      await view('修 登录页 — Claude'); await t.run(300)
      assert.deepEqual(await t.lit(), ['b'], 'a glance shorter than 0.5 s must not count')
      await t.run(3500)
      assert.equal(await t.pose(), 'reading'); assert.deepEqual(await t.lit(), ['a'])
      for (let i = 0; i < 12; i++) { await put('b', i % 2 ? 'writing' : 'searching', B); await t.run(1000) }
      assert.equal(await t.pose(), 'reading', 'she left the session being viewed')
      await put('a', 'running', A); await t.run(3000); assert.equal(await t.pose(), 'running')
      // a quick look at b and back
      await view('写周报 — 草稿 — Claude'); await t.run(200); await view('修 登录页 — Claude'); await t.run(3000)
      assert.deepEqual(await t.lit(), ['a'])
      // b is viewed: at once, without the 8 s
      await view('写周报 — 草稿 — Claude'); await t.run(1200); assert.deepEqual(await t.lit(), ['b'])
      // the viewed session is not working, or another program is in front: newest action again
      await put('c', 'reading', { title: '第三个' }); await t.run(8000)
      await view('一个闲着的会话 — Claude'); await t.run(1000); await put('a', 'writing', A); await t.run(9000)
      assert.deepEqual(await t.lit(), ['a'])
      await view('写周报 — 草稿 — Claude'); await t.run(1200); assert.deepEqual(await t.lit(), ['b'])
      await view(''); await put('c', 'searching', { title: '第三个' }); await t.run(9000); assert.deepEqual(await t.lit(), ['c'])
      // a question from another session still comes first
      await view('修 登录页 — Claude'); await t.run(1200); await put('b', 'asking', B); await t.run(100)
      assert.equal(await t.pose(), 'asking'); assert.deepEqual(await t.lit(), ['b'])
      await close(t)
    },
    async function aFocusedTerminal() {
      const t = await open()
      const put = (sid, pose, state, ago) => t.page.clock.runFor(10).then(() => t.page.evaluate(([sid, pose, state, ago]) => {
        const ts = Date.now() / 1000; setSessionStates('claude', [{ sid, pose, event: 'PreToolUse', ts, focus: { state, ts: ts - ago } }]) }, [sid, pose, state, ago]))
      await put('a', 'reading', 'focused', 5); await put('b', 'writing', 'blurred', 5); await t.run(9000)
      for (let i = 0; i < 10; i++) { await put('b', 'writing', 'blurred', 20); await t.run(1000) }
      assert.equal(await t.pose(), 'reading'); assert.deepEqual(await t.lit(), ['a'])
      await put('a', 'reading', 'blurred', 0); await put('b', 'writing', 'focused', 0); await t.run(3500)
      assert.deepEqual(await t.lit(), ['b'])
      await close(t)
    },
    // the shell sends each session's state first, then the file all sessions share
    async function pettedThenASecondSession() {
      for (const first of ['pat', 'session']) {
        const t = await open()
        const both = (sid, pose, event = 'PreToolUse') => t.page.clock.runFor(10).then(() => t.page.evaluate(([sid, pose, event]) => {
          put(sid, pose, event); applyCharState('claude', { sid, pose, event, ts: Date.now() / 1000 }) }, [sid, pose, event]))
        const pat = () => t.page.evaluate(() => showNow('pat'))
        await both('a', 'running'); await t.run(2000)
        if (first === 'pat') { await pat(); await t.run(500); await both('b', 'reading') } else { await both('b', 'reading'); await t.run(7000); await pat(); await t.run(500) }
        assert.equal(await t.pose(), 'pat', 'her reaction to a click is played')
        for (let i = 0; i < 16; i++) { await t.run(1000); await both('b', i % 2 ? 'writing' : 'reading') }
        await both('b', 'writing'); await t.run(6000)
        assert.equal(await t.pose(), 'writing', `${first} first: she stayed in the petting pose`)
        await close(t)
      }
      // a question during the petting comes at once, and stays
      const t = await open()
      await t.put('a', 'running'); await t.page.evaluate(() => showNow('pat')); await t.run(300); await t.put('b', 'asking', 'Notification'); await t.run(200)
      assert.equal(await t.pose(), 'asking'); await t.run(15000); assert.equal(await t.pose(), 'asking')
      await close(t)
    },
    async function oneSessionWaitsWhileOthersCome() {
      const t = await open()
      const both = (sid, pose, event = 'PreToolUse') => t.page.clock.runFor(10).then(() => t.page.evaluate(([sid, pose, event]) => {
        put(sid, pose, event); applyCharState('claude', { sid, pose, event, ts: Date.now() / 1000 }) }, [sid, pose, event]))
      await both('a', 'running'); await t.run(3000); await both('a', 'asking', 'Notification'); await t.run(6000)
      assert.equal(await t.pose(), 'asking')
      await both('b', 'idle', 'SessionStart'); await t.run(13000)
      assert.equal(await t.pose(), 'asking', 'an empty new session lowered her hand')
      // b works and finishes; a still waits; petting her ends in the raised hand, also after more than 3 minutes
      await both('b', 'reading'); await t.run(4000); await both('b', 'happy', 'Stop'); await t.run(20000)
      assert.equal(await t.pose(), 'asking')
      await t.run(180000); await t.page.evaluate(() => showNow('pat')); await t.run(500); assert.equal(await t.pose(), 'pat')
      await t.run(15000); assert.equal(await t.pose(), 'asking', 'petting her lowered her hand')
      // answered: she goes on with a, and a new empty session does not stop that
      await both('a', 'running'); await t.run(10000); assert.equal(await t.pose(), 'running')   // she lowers her hand first
      await both('c', 'idle', 'SessionStart'); await t.run(6000); assert.equal(await t.pose(), 'running', 'an empty new session stopped the work of the other one')
      await both('a', 'happy', 'Stop'); await t.run(20000); assert.equal(await t.pose(), 'idle')
      // the older plugin names no session: its state is taken as it is
      await t.put('a', 'asking', 'Notification')
      await t.page.evaluate(() => applyCharState('claude', { pose: 'running', event: 'PreToolUse', ts: Date.now() / 1000 })); await t.run(10000)
      assert.equal(await t.pose(), 'running')
      await close(t)
    },
    async function fiveSessions() {
      const t = await open()
      const cards = () => t.page.evaluate(() => [...multi.cards.keys()])
      for (const sid of ['a', 'b', 'c', 'd']) await t.put(sid, 'reading')
      await t.put('e', 'writing', 'PreToolUse'); await t.run(200)
      assert.equal(await t.page.evaluate(() => $('more').textContent), '+1')
      await t.run(9000); await t.put('e', 'writing'); await t.run(9000)
      assert.equal(await t.pose(), 'writing'); assert.deepEqual(await t.lit(), ['e'], 'the session she acts out has no lit card')
      assert.equal((await cards()).length, 4)
      const out = await t.page.evaluate(() => multi.order[4])
      await t.put(out, 'asking', 'Notification'); await t.run(300)
      assert.equal(await t.pose(), 'asking'); assert.deepEqual(await t.lit(), [out], 'the session that asks has no lit card')
      await close(t)
    },
    async function aStepThatTakesLong() {
      // one session: no new action for 7 minutes, but the plugin keeps saying it is still running
      const t = await open(), skip = ms => t.page.clock.fastForward(ms)   // jumps: minutes of drawn frames are not what this checks
      const start = await t.page.evaluate(() => { const ts = Date.now() / 1000, s = { sid: 'a', pose: 'delegating', event: 'PreToolUse', ts }; setSessionStates('claude', [s]); applyCharState('claude', s); return ts })
      const alive = (sid, pose, ts) => t.page.evaluate(([sid, pose, ts]) => setSessionStates('claude', [{ sid, pose, event: 'PreToolUse', ts, alive: Date.now() / 1000 }]), [sid, pose, ts])
      for (let i = 0; i < 7; i++) { await skip(60000); await alive('a', 'delegating', start) }
      assert.equal(await t.pose(), 'delegating', 'she stopped although the step was still running')
      assert.equal(await t.page.evaluate(() => aiActivity()), 'work')
      // Claude is gone: no more signs of life, she goes idle after 3 minutes as before
      await skip(150000); assert.equal(await t.pose(), 'delegating')
      await skip(40000); await t.run(12000);   // the clip's own ending is about 10 s
      assert.equal(await t.pose(), 'idle', 'the 3 minute fallback was lost')
      // two sessions: the quiet one keeps its card, and its signs of life are not new actions
      await t.put('b', 'reading'); await t.put('c', 'writing'); await t.run(7000)
      const quiet = await t.page.evaluate(() => currentSessions().b.ts)
      for (let i = 0; i < 12; i++) { await skip(59000); await t.put('c', i % 2 ? 'writing' : 'searching'); await alive('b', 'reading', quiet) }
      assert.deepEqual(await t.page.evaluate(() => [...multi.cards.keys()].sort()), ['b', 'c'], 'the card of a session in a long step went away')
      await t.run(12000); assert.notEqual(await t.pose(), 'reading', 'a sign of life was taken for a new action')
      await close(t)
    },
    async function thePageReloadsDuringWork() {
      // The shell replays what it knows into a new page: the shared state (only if written in the last 10 minutes), then every session.
      const reload = async (shared, own, late = false) => {
        const t = await open()
        const skip = ms => t.page.clock.fastForward(ms)
        const sessions = () => t.page.evaluate(own => setSessionStates('claude', own.map(({ age, alive, ...s }) => ({ ...s, ts: Date.now() / 1000 - age, ...(alive === undefined ? {} : { alive: Date.now() / 1000 - alive }) }))), own)
        await t.page.evaluate(shared => {
          delete charState.claude; sessionStates.clear(); charId = null; setCharacter('claude', true)
          if (shared) applyCharState('claude', { ...shared, ts: Date.now() / 1000 - shared.age })
        }, shared)
        if (late) await t.run(1500)   // a pet that is not the leader gets the sessions a moment later
        await sessions(); await t.run(3000)
        return { ...t, skip, sessions }
      }
      const work = { sid: 'a', pose: 'running', event: 'PreToolUse' }
      for (const late of [false, true]) {
        // a command running for 320 s, last sign of life 10 s ago: she works, and goes idle 3 minutes after the signs stop
        let t = await reload({ ...work, age: 320 }, [{ ...work, age: 320, alive: 10 }], late)
        assert.equal(await t.pose(), 'running', `late ${late}: a running command was dropped`)
        await t.skip(120000); assert.equal(await t.pose(), 'running', 'given up too early')
        await t.skip(60000); await t.run(12000); assert.equal(await t.pose(), 'idle', `late ${late}: she never stopped working`)
        await close(t)
        // running for 20 minutes: the shared state is too old to be replayed, only the session is known
        t = await reload(null, [{ ...work, age: 1200, alive: 10 }], late)
        assert.equal(await t.pose(), 'running', `late ${late}: a long command was not picked up`); await close(t)
        // another session finished last: the one still working, or waiting for an answer, is what she shows
        t = await reload({ sid: 'b', pose: 'idle', event: 'SessionStart', age: 5 }, [{ sid: 'b', pose: 'idle', event: 'SessionStart', age: 5 }, { ...work, age: 40 }], late)
        assert.equal(await t.pose(), 'running', `late ${late}: a new empty session hid the working one`); await close(t)
        t = await reload({ sid: 'b', pose: 'idle', event: 'SessionStart', age: 5 }, [{ sid: 'b', pose: 'idle', event: 'SessionStart', age: 5 }, { sid: 'a', pose: 'asking', event: 'Notification', age: 400 }], late)
        assert.equal(await t.pose(), 'asking', `late ${late}: a new empty session hid the question`); await close(t)
        // nothing going on, or a plugin that writes no signs of life and stopped long ago: idle
        t = await reload({ ...work, age: 320 }, [{ ...work, age: 320 }], late)
        assert.equal(await t.pose(), 'idle', 'old work without signs of life came back'); await close(t)
      }
      // she had given up (the computer slept): the next sign of life brings her back, one that says nothing new changes nothing
      const t = await reload({ ...work, age: 170 }, [{ ...work, age: 170 }])
      await t.skip(60000); await t.run(12000); assert.equal(await t.pose(), 'idle')
      await t.page.evaluate(w => setSessionStates('claude', [{ ...w, ts: sessionStates.get('claude').get('a').ts, alive: Date.now() / 1000 }]), work); await t.run(4000)
      assert.equal(await t.pose(), 'running', 'a sign of life did not bring her back')
      await close(t)
    },
    async function characterWithoutAnimations() {
      const t = await open(false)
      await t.put('a', 'reading'); await t.put('b', 'writing'); await t.run(5500)
      const seen = (await t.take()).map(([p]) => p)
      assert.deepEqual([...new Set(seen)].sort(), ['busy_left', 'busy_right'], 'still images swap sides during the interlude')
      await t.run(3000); assert.equal(await t.pose(), 'writing')
      await t.take()
      await t.run(10000); assert.ok(!(await t.take()).some(([p]) => p.startsWith('busy')), 'the interlude went on after its time')
      await close(t)
    },
  ]
  try {
    const results = await Promise.allSettled(parts.map(f => f()))
    const failed = results.map((r, i) => [parts[i].name, r]).filter(([, r]) => r.status === 'rejected')
    for (const [name, r] of failed) console.error(`${name}: ${r.reason.stack}`)
    if (failed.length) process.exitCode = 1
    else console.log('PASS: with several sessions she acts out the one being viewed or the one with the newest action, and plays the busy clips only as interludes; questions, clicks, errors and the end')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
