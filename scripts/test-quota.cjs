// 额度按当前时间重算（QuotaBars.fresh）：过了重置时间算满、太久没更新标出多久前，以及在页面里画出来不顶走人物。
// 页面部分需要 Playwright（NODE_PATH 可指向自带运行时的 node_modules）和 Microsoft Edge。
const fs = require('fs');
const { launchOptions, readCharacter } = require('./lib/i18n-test.cjs');
const path = require('path');
const { pathToFileURL } = require('url');
const assert = require('assert/strict');
const I18n = require('../web/i18n.js');
const QuotaBars = require('../web/quota-bars.js');
const root = path.resolve(__dirname, '..');
I18n.use('zh-CN');
// The wording lives in web/i18n/*.json: expectations are built from the same keys.
const T = I18n.t;
const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const used = (kind, pct) => T('quota.used', { label: T('quota.label.' + kind), pct });
const resetDone = kind => T('quota.labelResetDone', { label: T('quota.label.' + kind) });
const clock = '\\d\\d:\\d\\d';
const staleRe = new RegExp(esc(T('quota.ageHours', { n: '@@' })).replace('@@', '\\d+'));
const resetsRe = when => esc(T('quota.resets', { when: '@@' })).replace('@@', when);

const now = 1_800_000_000;
// Structured format: numbers and a kind per window, no text (what the plugin writes).
const sample = { low: false, bars: [{ kind: 'five_hour', left: .93, reset: now + 14000 }, { kind: 'seven_day', left: .36, reset: now + 7200 }] };
// Legacy format: Chinese labels and a text line (an older plugin writes it; a session that was already open keeps sending it).
const legacy = {
  text: '5小时 剩余 93% ｜ 本周 剩余 36% · 06:00 重置', low: false,
  bars: [{ label: '5小时', left: .93, reset: now + 14000 }, { label: '本周', left: .36, reset: now + 7200 }],
};

for (const [name, input] of [['structured', sample], ['legacy', legacy]]) {
  // Fresh data: the numbers stay, no note.
  let q = QuotaBars.fresh(input, now, now - 60);
  assert.match(q.lines.join(' | '), new RegExp(`^${esc(used('five_hour', 7))} \\| ${esc(used('seven_day', 64))} · ${resetsRe(clock)}$`), name);   // 照 Claude 的样子显示用了多少
  assert.deepEqual(q.bars.map(b => b.kind), ['five_hour', 'seven_day'], `${name}: every window gets a kind`);
  assert.equal(q.note, undefined);
  assert.equal(q.low, false);

  // The weekly window passed its reset time: it counts as full and says reset, and the reset time moves to the remaining 5-hour window.
  q = QuotaBars.fresh(input, now + 7300, now - 60);
  assert.match(q.lines.join(' | '), new RegExp(`^${esc(used('five_hour', 7))} · ${resetsRe(clock)} \\| ${esc(resetDone('seven_day'))}$`), name);
  assert.equal(q.bars[1].left, 1);
  assert.equal(q.bars[1].resetDone, true);
  const rows = QuotaBars.of(q, now + 7300).rows;
  assert.deepEqual(rows.map(r => [r.pct, r.when]).at(-1), [0, T('quota.resetDone')]);   // 过了重置时间：已用 0%

  // Every window passed its reset time.
  q = QuotaBars.fresh(input, now + 15000, now);
  assert.deepEqual(q.lines, [resetDone('five_hour'), resetDone('seven_day')]);
  assert.equal(q.low, false);
}
// Both plugin generations give the same page text.
assert.deepEqual(QuotaBars.fresh(sample, now, now - 60).lines, QuotaBars.fresh(legacy, now, now - 60).lines);

// Nearly used up: 10% left or less is tight, and that window stops being tight once it resets.
const tight = { low: true, bars: [{ kind: 'five_hour', left: .08, reset: now + 600 }, { kind: 'seven_day', left: .5, reset: now + 86400 * 3 }] };
assert.equal(QuotaBars.fresh(tight, now, now).low, true);
assert.equal(QuotaBars.fresh(tight, now + 700, now).low, false);
assert.match(QuotaBars.fresh(tight, now + 700, now).lines.at(-1), new RegExp(`^${esc(used('seven_day', 50))} · ${resetsRe('\\d+/\\d+')}$`));

// How old the data is.
assert.equal(QuotaBars.ageText(now - 19 * 60, now), null);
assert.equal(QuotaBars.ageText(now - 25 * 60, now), T('quota.ageMinutes', { n: 25 }));
assert.equal(QuotaBars.ageText(now - 3 * 3600 - 5, now), T('quota.ageHours', { n: 3 }));
assert.equal(QuotaBars.ageText(now - 3 * 86400, now), T('quota.ageDate', { date: (d => `${d.getMonth() + 1}/${d.getDate()}`)(new Date((now - 3 * 86400) * 1000)) }));
assert.equal(QuotaBars.ageText(undefined, now), null);   // 旧外壳不传时间：不标
assert.equal(QuotaBars.fresh(sample, now, now - 3600).note, T('quota.ageHours', { n: 1 }));
// Old data without bars keeps its text and only gets the note.
assert.deepEqual(QuotaBars.fresh({ text: 'a' }, now, now - 3600), { text: 'a', note: T('quota.ageHours', { n: 1 }) });
assert.equal(QuotaBars.fresh(null, now, now), null);
// Bars fill by used share: 93% left is a 7% bar, the tight row (90% used or more) is low, and a passed reset is 0%.
const usedRows = QuotaBars.of({ bars: [{ kind: 'five_hour', left: .93, reset: now + 600 }, { kind: 'seven_day', left: .08 }] }, now).rows;
assert.deepEqual(usedRows.map(r => [r.pct, r.level]), [[7, 'ok'], [92, 'low']]);
assert.deepEqual(usedRows.map(r => r.label), [T('quota.label.five_hour'), T('quota.label.seven_day')]);
assert.equal(QuotaBars.of({ bars: [{ kind: 'five_hour', left: .2, reset: now - 1 }] }, now).rows[0].pct, 0);
// An old plugin's "remaining" text converts to used, its "used" text stays, and the names come out in the interface language.
assert.deepEqual(QuotaBars.of({ text: '5小时 剩余 71% · 00:20 重置 ｜ 本周 已用 4%' }, now).rows.map(r => [r.label, r.pct]), [[T('quota.label.five_hour'), 29], [T('quota.label.seven_day'), 4]]);
// Names, weekday and "how old" follow the interface language while the kind stays.
I18n.define('en-x-test', { 'quota.label.five_hour': '5-hour', 'quota.label.seven_day': 'Weekly', 'quota.used': '{label} used {pct}%', 'quota.resets': 'resets {when}', 'quota.labelResetDone': '{label} reset', 'quota.resetDone': 'reset', 'quota.ageHours': '{n}h-old data' });
I18n.use('en-x-test');
assert.deepEqual(QuotaBars.fresh(sample, now, now - 3 * 3600).lines.slice(0, 1), ['5-hour used 7%']);
assert.deepEqual(QuotaBars.fresh(legacy, now, now - 3 * 3600).lines.slice(0, 1), ['5-hour used 7%'], 'a legacy Chinese label is shown with the English name');
assert.equal(QuotaBars.fresh(sample, now, now - 3 * 3600).note, '3h-old data');
assert.equal(QuotaBars.shortWhen(now + 3 * 86400, now), new Date((now + 3 * 86400) * 1000).toLocaleDateString('en-x-test', { weekday: 'short' }));
assert.deepEqual(QuotaBars.of(legacy, now).rows.map(r => r.label), ['5-hour', 'Weekly']);
I18n.use('zh-CN');
console.log('PASS: quota fresh (reset passed, low recompute, stale note, used-percent bars, structured and legacy plugin data, per-language names)');

(async () => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('SKIP: page checks (no Playwright)'); return; }
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage({ locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => { window.chrome = { webview: { postMessage() {} } }; });
    await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
    const info = readCharacter(path.join(root, 'characters/claude'));
    info.poses = {};
    for (const file of fs.readdirSync(path.join(root, 'characters/claude')).filter(f => f.endsWith('.webp'))) {
      const key = file.replace('.webp', '').split('-')[0];
      (info.poses[key] ||= []).push(pathToFileURL(path.join(root, 'characters/claude', file)).href);
    }
    info.sheets = {};
    for (const file of fs.readdirSync(path.join(root, 'characters/claude/anim')).filter(f => f.endsWith('.webp')))
      info.sheets[file.replace('.webp', '')] = pathToFileURL(path.join(root, 'characters/claude/anim', file)).href;
    info.videos = {};   // 2026-11-27 起 Claude 角色的动画只有视频
    for (const file of fs.readdirSync(path.join(root, 'characters/claude/anim')).filter(f => f.endsWith('.webm')))
      info.videos[file.replace('.webm', '')] = pathToFileURL(path.join(root, 'characters/claude/anim', file)).href;
    await page.setViewportSize({ width: 380, height: 362 });
    await page.evaluate(info => { init({ characters: { claude: info } }); setCharacter('claude', true); }, info);
    await page.waitForTimeout(400);

    // 人物位置看 #stage 的布局位置（offsetTop 不受 transform 动画影响）
    const show = (style, ageMin, resetIn) => page.evaluate(([style, ageMin, resetIn]) => {
      const t = Date.now() / 1000;
      setQuotaStyle(style);
      setQuota('claude', { low: false, bars: [{ kind: 'five_hour', left: .93, reset: t + 3600 }, { kind: 'seven_day', left: .36, reset: t + resetIn }] }, t - ageMin * 60);
      return { text: document.getElementById('quota').innerText, foot: document.getElementById('foot').offsetHeight, bodyTop: document.getElementById('stage').offsetTop };
    }, [style, ageMin, resetIn]);

    for (const style of ['text', 'bars']) {
      const freshView = await show(style, 1, 7200);
      assert.doesNotMatch(freshView.text, staleRe, style);
      const stale = await show(style, 90, 7200);
      assert.match(stale.text, new RegExp(esc(T('quota.ageHours', { n: 1 }))), style);
      assert.equal(stale.bodyTop, freshView.bodyTop, `${style}: stale note must not push the character`);
      const reset = await show(style, 90, -10);
      assert.match(reset.text, new RegExp(esc(T('quota.resetDone'))), style);
      assert.doesNotMatch(reset.text, /36%/, style);
      console.log(`  ${style}: foot ${freshView.foot}px → ${stale.foot}px with note`);
    }

    // 每分钟重算：数据不变，时间一过就自动变成已重置
    await page.evaluate(() => {
      const t = Date.now() / 1000;
      setQuotaStyle('text');
      setQuota('claude', { bars: [{ kind: 'seven_day', left: .36, reset: t + 1 }] }, t);
    });
    assert.match(await page.locator('#quota').innerText(), new RegExp(esc(used('seven_day', 64))));
    await page.waitForTimeout(1500);
    await page.evaluate(() => applyQuota('claude'));   // 等同定时器那一下
    assert.match(await page.locator('#quota').innerText(), new RegExp(esc(resetDone('seven_day'))));

    // 换成别的模型：插件写空额度（register.ts 的 NO_QUOTA），旧数字和紧张都清掉，两种样式都不画东西
    for (const style of ['text', 'bars']) {
      const cleared = await page.evaluate(style => {
        const t = Date.now() / 1000;
        setQuotaStyle(style);
        setQuota('claude', { low: true, bars: [{ kind: 'five_hour', left: .05, reset: t + 3600 }] }, t);
        const before = document.getElementById('quota').innerText;
        setQuota('claude', { low: false, bars: [] }, t);
        return { before, after: document.getElementById('quota').innerText, low: !!quota.claude?.low, tier: quotaTier(quota.claude) };
      }, style);
      assert.match(cleared.before, /95%/, style);
      assert.equal(cleared.after.trim(), '', style);
      assert.equal(cleared.low, false, style);
      assert.equal(cleared.tier, null, style);
    }
    // 额度关闭：整块不显示，人物（#stage）位置不变，点击区域里不再有额度那一块（让点击穿过空位）
    const layout = () => page.evaluate(() => {
      const r = $('stage').getBoundingClientRect();
      return { stage: [r.x, r.y, r.width, r.height], quota: getComputedStyle($('quota')).display, hits: hitRects(), noQuotaClass: document.documentElement.classList.contains('no-quota') };
    });
    for (const style of ['text', 'bars']) {
      await show(style, 1, 7200);
      const on = await layout();
      assert.notEqual(on.quota, 'none', `${style}: quota shows before off`);
      await page.evaluate(() => setQuotaStyle('off'));
      const off = await layout();
      assert.equal(off.quota, 'none', `${style}: off hides #quota`);
      assert.deepEqual(off.stage, on.stage, `${style}: off must not move the character`);
      assert.equal(off.hits.length, on.hits.length - 1, `${style}: off removes exactly one hit area`);
      assert.deepEqual(off.hits, on.hits.slice(0, -1), `${style}: off drops the quota hit area (the last one in hitElements)`);
      await page.evaluate(style => setQuotaStyle(style), style);
      const back = await layout();
      assert.equal(back.noQuotaClass, false, `${style}: leaving off clears the class`);
      assert.deepEqual(back.hits, on.hits, `${style}: leaving off restores the quota hit area`);
    }
    // 名字+额度的颜色和透明度：颜色只套主文字（红字、灰字、额度条保持原色），透明度套整块；不设 = 以前的样子
    const setQuotaData = (style, tight) => page.evaluate(([style, tight]) => {
      const t = Date.now() / 1000;
      setQuotaStyle(style);
      setQuota('claude', { low: tight,
        bars: [{ kind: 'five_hour', left: tight ? .05 : .5, reset: t + 3600 }, { kind: 'seven_day', left: .36, reset: t + 7200 }] }, t - 90 * 60);   // 90 分钟前的数据：带灰色备注
    }, [style, tight]);
    const quotaParts = () => page.evaluate(() => {
      const sels = { box: '#quota', mainLine: '#quota > div:not(.qnote):not(.qbar)', label: '#quota .ql', percent: '#quota .qbar:not(.low) .qp', percentLow: '#quota .qbar.low .qp',
        time: '#quota .qt', note: '#quota .qnote', fill: '#quota .qtrack i' };
      const out = {};
      for (const [name, sel] of Object.entries(sels)) {
        const el = document.querySelector(sel);
        if (el) { const cs = getComputedStyle(el); out[name] = name === 'fill' ? [cs.backgroundColor] : [cs.color, cs.backgroundColor] }   // 条本身没有字，只看底色
      }
      return out;
    });
    const BLUE = 'rgb(32, 64, 96)', opacities = () => page.evaluate(() => ['caption', 'quota'].map(id => getComputedStyle($(id)).opacity));
    for (const [style, tight] of [['text', false], ['text', true], ['bars', true]]) {   // tight：快用完（文字款整块变红；额度条款只有那一行变红）
      await setQuotaData(style, tight);
      const what = `${style}${tight ? ' tight' : ''}`;
      const boxRed = style === 'text' && tight;
      const before = await quotaParts();
      assert.ok(before.note, `${what}: the stale-data note is in the page`);
      if (style === 'bars') for (const name of ['label', 'percent', 'percentLow', 'time', 'fill']) assert.ok(before[name], `bars: ${name} is drawn`);
      await page.evaluate(() => setAppearance({ nameText: '#204060', nameTextOpacity: .5 }));
      const after = await quotaParts();
      for (const name of Object.keys(before)) {
        if (!boxRed && ['box', 'mainLine', 'label'].includes(name)) assert.equal(after[name][0], BLUE, `${what}: ${name} follows the name colour`);
        else assert.deepEqual(after[name], before[name], `${what}: ${name} keeps its own colour`);
      }
      assert.deepEqual(await opacities(), ['0.5', '0.5'], `${what}: opacity covers the whole caption and quota blocks`);
      await page.evaluate(() => setAppearance({}));
      assert.deepEqual(await quotaParts(), before, `${what}: defaults give back the colours from before`);
      assert.deepEqual(await opacities(), ['1', '1']);
    }
    const barParts = await quotaParts();   // 还在额度条样式
    assert.deepEqual([barParts.percentLow[0], barParts.fill[0], barParts.time[0]], ['rgb(192, 57, 43)', 'rgb(217, 119, 87)', 'rgb(168, 149, 138)'], 'red warning, orange bar and grey small text keep today\'s colours');
    // 文字白边：名牌和额度的字一起开关；关掉后 text-shadow 为 none，峰谷条上「现在」竖线的白框也去掉；开着时和以前一样
    const halo = () => page.evaluate(() => {
      const q = $('quota');
      q.insertAdjacentHTML('beforeend', '<div class="peakwrap"><div class="peaknow"><b></b></div></div>');   // 页面里没有哪段代码生成它，这里放一个来量样式
      const out = { caption: getComputedStyle($('caption')).textShadow, quota: getComputedStyle(q).textShadow, ring: getComputedStyle(q.querySelector('.peaknow b')).boxShadow };
      q.lastElementChild.remove();
      return out;
    });
    for (const [style, tight] of [['text', false], ['text', true], ['bars', true]]) {
      await setQuotaData(style, tight);
      const what = `${style}${tight ? ' tight' : ''}`;
      const on = await halo();
      for (const [part, value] of Object.entries(on)) assert.match(value, /rgb\(255, 255, 255\)/, `${what}: ${part} has the white halo by default`);
      assert.notEqual(on.caption, 'none');
      await page.evaluate(() => setAppearance({ textHalo: false }));
      assert.deepEqual(await halo(), { caption: 'none', quota: 'none', ring: 'none' }, `${what}: halo off removes the text halo and the white ring`);
      await page.evaluate(() => setAppearance({}));
      assert.deepEqual(await halo(), on, `${what}: missing key means halo on, as before`);
      await page.evaluate(() => setAppearance({ textHalo: 'no' }));
      assert.deepEqual(await halo(), on, `${what}: a non-boolean value is the default`);
      await page.evaluate(() => setAppearance({}));
    }
    await page.evaluate(() => setQuotaStyle('nonsense'));
    assert.equal((await layout()).noQuotaClass, false, 'an unknown style is text, not off');
    assert.deepEqual(errors, []);
    console.log('PASS: quota page (text/bars stale note, reset passed, re-evaluate)');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
