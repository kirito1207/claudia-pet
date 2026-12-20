// Requires Playwright (NODE_PATH may point to the bundled runtime's node_modules).
const { chromium } = require('playwright');
const fs = require('fs');
const { launchOptions, readCharacter } = require('./lib/i18n-test.cjs');
const path = require('path');
const { pathToFileURL } = require('url');
const assert = require('assert/strict');
const root = path.resolve(__dirname, '..');
const I18n = require('../web/i18n.js');
I18n.use('zh-CN');
const T = I18n.t;   // expectations come from web/i18n/zh-CN.json, not from literals
const Appearance = require('../web/appearance.js');
const TextSize = require('../web/text-size.js');
// 文字大小显示 100% = 实际 1.4 倍（web/text-size.js）：默认（锁着、人物 100%）k = 1.4；显示值夹在 0.6–1.6（同人物大小）；锁着时显示的是人物大小
assert.equal(TextSize.TEXT_BASE, 1.4);
assert.equal(TextSize.layout(1, TextSize.effectiveText(1, 1, true)).k, 1.4);
assert.equal(TextSize.layout(1.6, TextSize.effectiveText(1.6, 1, true)).k, 1.4, 'locked text follows the character at any size');
assert.equal(TextSize.effectiveText(1, 1, false), 1.4);
assert.equal(TextSize.effectiveText(1, undefined, false), 1.4, 'no stored text size is 100%');
assert.equal(TextSize.effectiveText(1, 1.2, false), 1.4 * 1.2);
assert.equal(TextSize.effectiveText(1, 1.6, false), 1.4 * 1.6);
assert.equal(TextSize.effectiveText(1, 9, false), 1.4 * 1.6, 'shown text size is clamped to 160%');
assert.equal(TextSize.effectiveText(1, 0.1, false), 1.4 * 0.6, 'shown text size is clamped to 60%');
assert.equal(TextSize.effectiveText(1, 'x', false), 1.4, 'garbage is 100%');
assert.deepEqual([TextSize.shownText(1.3, 0.8, true), TextSize.shownText(1.3, 0.8, false)], [1.3, 0.8]);
assert.deepEqual(TextSize.layout(1, 1.4), { k: 1.4, w: 582, h: 441, foot: 87 }, 'the default canvas');
// 外观设置的默认值和校验（web/appearance.js）：缺项、不合法的项补成默认，合法的原样留下
assert.deepEqual(Appearance.resolve(undefined), Appearance.DEFAULTS);
assert.deepEqual(Appearance.resolve({ bubbleBg: '#A0B0C0', bubbleBgOpacity: 0, other: 1 }), { ...Appearance.DEFAULTS, bubbleBg: '#A0B0C0', bubbleBgOpacity: 0 });
assert.deepEqual(Appearance.resolve({ bubbleBg: 'red', bubbleBgOpacity: 1.01, nameText: '#12345', nameTextOpacity: -0.1 }), Appearance.DEFAULTS);
assert.deepEqual(Appearance.resolve({ bubbleBg: 7, bubbleBgOpacity: '.5', bubbleText: null, bubbleTextOpacity: NaN, textHalo: 'no' }), Appearance.DEFAULTS);
assert.equal(Appearance.DEFAULTS.textHalo, true);
assert.equal(Appearance.resolve({ textHalo: false }).textHalo, false);
assert.equal(Appearance.rgba('#102030', .5), 'rgba(16, 32, 48, 0.5)');
(async () => {
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage({ locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      window.messages = [];
      window.chrome = { webview: { postMessage: m => window.messages.push(m) } };
    });
    await page.goto(pathToFileURL(path.join(root, 'web/settings.html')).href);
    const state = { version: 'test', size: 1, textSize: 1, textLinked: true, physicsEnabled: true,
      idleEnabled: true, idleFrequency: 'normal',
      clickBounce: true,
      notifyResults: true, notifyWaiting: true, notifyBackgroundOnly: true,
      ceilingBounce: true, physics: { gravity: 1400, throwPower: 1, restitution: .72, groundFriction: 3, elasticity: .12 },
      physicsRanges: JSON.parse(fs.readFileSync(path.join(root, 'web/physics.json'), 'utf8')) };
    await page.evaluate(s => { setState(s); showTab('physics'); }, state);
    for (const width of [388, 420, 528, 760]) {
      await page.setViewportSize({ width, height: 660 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow at ${width}`);
      assert.equal(await page.locator('[data-physics]:visible').count(), 5);
    }
    await page.locator('#restitution').fill('0.85');
    await page.locator('#restitution').dispatchEvent('change');
    assert.ok(await page.evaluate(() => messages.some(m => m.key === 'restitution' && m.value === .85)));
    await page.evaluate(s => setState({ ...s, physicsEnabled: false }), state);
    assert.equal(await page.locator('#gravity').isDisabled(), true);
    await page.locator('#resetPhysics').click();
    assert.ok(await page.evaluate(() => messages.some(m => m.cmd === 'resetPhysics')));
    await page.setViewportSize({ width: 528, height: 760 });
    await page.evaluate(s => setState(s), state);
    await page.screenshot({ path: path.join(root, 'build/physics-settings.png'), fullPage: true });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: path.join(root, 'build/physics-settings-dark.png'), fullPage: true });
    // 2026-11-27 重排成 6 页：额度并进外观、日常并进互动；旧名字（记住的上次那页）换到新位置
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#tabs button')].map(b => b.dataset.tab)), ['look', 'physics', 'pets', 'claude', 'general', 'about']);
    assert.deepEqual(await page.evaluate(() => ['quota', 'daily', 'nope'].map(t => { showTab(t); return document.querySelector('#tabs .on').dataset.tab })), ['look', 'physics', 'look']);
    // 多开：每只一格；「待在桌面上时」所有桌宠共用（2026-11-27），单独一行放在名单外面，别的页看不到它
    await page.evaluate(s => { setState({ ...s, deskLayer: 'yield', pets: [{ id: 'main', index: 1, self: true, name: 'claudia', mode: 'claude' }, { id: 'p2', index: 2, name: '', mode: 'desktop' }], maxPets: 5 }); showTab('pets') }, state);
    assert.equal(await page.locator('#deskLayer').isVisible(), true);
    assert.equal(await page.evaluate(() => !!deskLayerSeg.closest('.pet-row')), false, 'desk layer is shared and must sit outside the pet rows');
    // 刷新好几次（加一只、送走两只）：列表要跟着变，共用的层级选中状态跟着最新的（2026-11-27：第二次刷新起整页出错、列表卡住）
    const petRows = () => page.evaluate(() => [...document.querySelectorAll('#pets .pet-row')].map(r => r.dataset.pet))
    const two = [{ id: 'main', index: 1, self: true, name: 'claudia', mode: 'claude' }, { id: 'p2', index: 2, name: '', mode: 'desktop' }]
    await page.evaluate(([s, pets]) => setState({ ...s, deskLayer: 'yield', pets, maxPets: 5 }), [state, [...two, { id: 'p3', index: 3, name: '', mode: 'desktop', online: false }]])
    assert.deepEqual(await petRows(), ['main', 'p2', 'p3'])
    assert.ok((await page.locator('.pet-row[data-pet="p3"]').textContent()).includes(T('settings.pets.tagOffline')))
    assert.equal(await page.locator('.pet-row[data-pet="p3"] .seg .on').textContent(), T('settings.pets.rowOnDesktop'), 'a pet added to the desktop shows the desktop before it reports in')
    await page.evaluate(([s, pets]) => setState({ ...s, deskLayer: 'top', pets, maxPets: 5 }), [state, two.slice(0, 1)])
    assert.deepEqual(await petRows(), ['main'])
    assert.equal(await page.evaluate(() => deskLayerSeg.querySelector('.on')?.dataset.v), 'top', 'desk layer must follow later states')
    await page.evaluate(s => setState({ ...s, pets: [{ id: 'p2', index: 1, self: true, name: '', mode: 'claude' }] }), state)
    assert.deepEqual(await petRows(), ['p2'])
    // 「VS Code」：所有桌宠共用，放在名单外面；只在有一只待在终端机窗口里时才能选；Linux 多一句说明；外壳没报这一项（旧外壳）就整行不显示
    const vscodeUi = () => page.evaluate(() => ({ on: vscodeSeg.querySelector('.on')?.dataset.v, disabled: [...vscodeSeg.children].map(b => b.disabled), shown: !!vscodeSeg.offsetParent, linux: !!$('vscodeLinuxNote').offsetParent, sharedRow: !!vscodeSeg.closest('.pet-row') }));
    const vsPets = mode => [{ id: 'main', index: 1, self: true, name: 'claudia', mode }, { id: 'p2', index: 2, name: '', mode: 'desktop' }];
    await page.evaluate(([s, pets]) => { setState({ ...s, vscodeFollow: 'panel', platform: 'windows', pets, maxPets: 5 }); showTab('pets') }, [state, vsPets('claude')]);
    assert.deepEqual(await vscodeUi(), { on: 'panel', disabled: [true, true, true], shown: true, linux: false, sharedRow: false }, 'VS Code row is greyed out while no pet is in a terminal');
    await page.evaluate(([s, pets]) => setState({ ...s, vscodeFollow: 'panel', platform: 'windows', pets, maxPets: 5 }), [state, vsPets('terminal')]);
    assert.deepEqual(await vscodeUi(), { on: 'panel', disabled: [false, false, false], shown: true, linux: false, sharedRow: false }, 'VS Code row is enabled once a pet is in a terminal');
    await page.evaluate(() => { messages.length = 0 });
    await page.locator('#vscodeFollow [data-v="off"]').click();
    assert.deepEqual(await page.evaluate(() => messages), [{ cmd: 'set', key: 'vscodeFollow', value: 'off' }]);
    await page.evaluate(() => { messages.length = 0 });
    await page.locator('#vscodeFollow [data-v="window"]').click();
    assert.deepEqual(await page.evaluate(() => messages), [{ cmd: 'set', key: 'vscodeFollow', value: 'window' }]);
    for (const v of ['window', 'off', 'panel']) {
      await page.evaluate(([s, pets, v]) => setState({ ...s, vscodeFollow: v, pets, maxPets: 5 }), [state, vsPets('terminal'), v]);
      assert.equal((await vscodeUi()).on, v, 'the VS Code choice follows later states');
    }
    await page.evaluate(([s, pets]) => setState({ ...s, pets, maxPets: 5 }), [state, vsPets('terminal')]);
    assert.equal((await vscodeUi()).on, 'panel', 'no stored VS Code choice shows the default panel');
    await page.evaluate(([s, pets]) => setState({ ...s, vscodeFollow: 'panel', platform: 'linux', pets, maxPets: 5 }), [state, vsPets('terminal')]);
    assert.equal((await vscodeUi()).linux, true, 'Linux shows the note that panel behaves like off');
    await page.evaluate(([s, pets]) => setState({ ...s, pets, maxPets: 5 }), [state, vsPets('terminal')]);
    assert.equal((await vscodeUi()).shown, false, 'a shell that does not report vscodeFollow hides the row');
    await page.evaluate(() => showTab('look'));
    assert.equal(await page.locator('#deskLayer').isVisible(), false);
    assert.equal(await page.locator('#vscodeFollow').isVisible(), false);
    for (const tab of ['look','pets','claude','general']) {
      await page.evaluate(tab => showTab(tab), tab);
      for (const width of [388,528]) {
        await page.setViewportSize({width,height:760});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${tab} overflow at ${width}`);
      }
      await page.screenshot({path:path.join(root,`build/${tab}-settings.png`),fullPage:true});
    }
    // 额度显示：文字 / 额度条 / 关闭；没存过 = 文字
    await page.evaluate(() => showTab('look'));
    const quotaOn = () => page.evaluate(() => [...$('quotaStyle').children].filter(b => b.classList.contains('on')).map(b => b.dataset.v));
    assert.deepEqual(await quotaOn(), ['text']);
    await page.evaluate(() => { messages.length = 0 });
    await page.locator('#quotaStyle [data-v="off"]').click();
    assert.deepEqual(await page.evaluate(() => messages), [{ cmd: 'set', key: 'quotaStyle', value: 'off' }]);
    await page.evaluate(s => setState({ ...s, quotaStyle: 'off' }), state);
    assert.deepEqual(await quotaOn(), ['off']);
    // 颜色与透明度：没存过 = 默认值；改颜色、拖滑块、还原都交给外壳
    await page.evaluate(() => showTab('look'));
    const colorRow = key => page.locator(`.color-ctl[data-color="${key}"]`);
    const colorRead = async key => ({ color: await colorRow(key).locator('input[type=color]').inputValue(), opacity: await colorRow(key).locator('input[type=range]').inputValue(),
      label: await colorRow(key).locator('output').textContent(), canReset: await colorRow(key).locator('button').isEnabled() });
    const sent = () => page.evaluate(() => messages.splice(0));
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#ffffff', opacity: '95', label: '95%', canReset: false });
    await page.evaluate(s => setState({ ...s, appearance: { bubbleBg: '#336699', bubbleBgOpacity: .4 } }), state);
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#336699', opacity: '40', label: '40%', canReset: true });
    await sent();
    await colorRow('bubbleBg').locator('input[type=color]').fill('#ff0000');
    await colorRow('bubbleBg').locator('input[type=range]').fill('30');
    assert.deepEqual(await sent(), [{ cmd: 'set', key: 'bubbleBg', value: '#ff0000' }, { cmd: 'set', key: 'bubbleBgOpacity', value: .3 }]);
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#ff0000', opacity: '30', label: '30%', canReset: true });
    await colorRow('bubbleBg').locator('button').click();
    assert.deepEqual(await sent(), [{ cmd: 'set', key: 'bubbleBg', value: '#ffffff' }, { cmd: 'set', key: 'bubbleBgOpacity', value: .95 }]);
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#ffffff', opacity: '95', label: '95%', canReset: false });
    // 三组颜色共用同一个控件：每一组各管自己的两个键，每组有各自的默认值
    assert.equal(await page.locator('.color-ctl').count(), 3);
    assert.deepEqual(await colorRead('bubbleText'), { color: '#4a2418', opacity: '100', label: '100%', canReset: false });
    assert.deepEqual(await colorRead('nameText'), { color: '#6b4a3a', opacity: '100', label: '100%', canReset: false });
    await colorRow('nameText').locator('input[type=color]').fill('#204060');
    await colorRow('bubbleText').locator('input[type=range]').fill('60');
    assert.deepEqual(await sent(), [{ cmd: 'set', key: 'nameText', value: '#204060' }, { cmd: 'set', key: 'bubbleTextOpacity', value: .6 }]);
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#ffffff', opacity: '95', label: '95%', canReset: false }, 'one group does not move another');
    // 文字白边开关：缺项 = 开；关掉交给外壳；状态里是关就显示关
    const haloSwitch = page.locator('input[data-appearance="textHalo"]');
    assert.equal(await haloSwitch.isChecked(), true);
    await sent();
    await haloSwitch.evaluate(el => el.click());
    assert.deepEqual(await sent(), [{ cmd: 'set', key: 'textHalo', value: false }]);
    await page.evaluate(s => setState({ ...s, appearance: { textHalo: false } }), state);
    assert.equal(await haloSwitch.isChecked(), false);
    await page.evaluate(s => setState({ ...s }), state);
    assert.equal(await haloSwitch.isChecked(), true);
    await page.evaluate(s => setState({ ...s, appearance: { bubbleBg: 'red', bubbleBgOpacity: 7 } }), state);
    assert.deepEqual(await colorRead('bubbleBg'), { color: '#ffffff', opacity: '95', label: '95%', canReset: false }, 'a bad stored value shows the default');
    // 文字大小：滑块 60%–160%；锁着显示人物大小；点锁解开后文字大小等于当前人物大小（任何人物大小下实际大小不变）
    await page.evaluate(s => setState({ ...s, quotaStyle: undefined }), state);
    assert.deepEqual(await page.evaluate(() => [$('textSize').min, $('textSize').max, $('textSizeVal').textContent]), ['0.6', '1.6', '100%']);
    await page.evaluate(s => setState({ ...s, textLinked: false, textSize: 1.6 }), state);
    assert.equal(await page.locator('#textSizeVal').textContent(), '160%');
    await page.evaluate(s => setState({ ...s, textLinked: false, textSize: 0.6 }), state);
    assert.equal(await page.locator('#textSizeVal').textContent(), '60%');
    await page.evaluate(s => setState({ ...s, size: 0.8 }), state);
    await sent();
    await page.locator('#textLink').click();
    assert.deepEqual(await sent(), [{ cmd: 'set', key: 'textSize', value: 0.8 }], 'unlocking keeps the text where it is: shown value = character size');
    // 人物 150%（超过旧的 120% 上限）锁着：滑块和标签都是 150%，点锁送出 150%，解开后滑块和标签仍是 150%，实际文字（1.4 × 显示值）不变
    await page.evaluate(s => setState({ ...s, size: 1.5 }), state);
    assert.deepEqual(await page.evaluate(() => [$('textSize').value, $('textSizeVal').textContent]), ['1.5', '150%']);
    await sent();
    await page.locator('#textLink').click();
    const unlocked = await sent();
    assert.deepEqual(unlocked, [{ cmd: 'set', key: 'textSize', value: 1.5 }], 'unlocking at character size 150% posts 1.5');
    const shellKeeps = TextSize.shownText(1.5, unlocked[0].value, false);   // 外壳存下来的显示值（夹进 0.6–1.6）
    assert.equal(TextSize.effectiveText(1.5, shellKeeps, false), TextSize.effectiveText(1.5, undefined, true), 'unlocking at 150% keeps the actual text size');
    await page.evaluate(([s, kept]) => setState({ ...s, size: 1.5, textLinked: false, textSize: kept }), [state, shellKeeps]);
    assert.deepEqual(await page.evaluate(() => [$('textSize').value, $('textSizeVal').textContent]), ['1.5', '150%'], 'the unlocked slider still reads 150%');
    await page.evaluate(s => setState(s), state);
    await page.evaluate(() => showTab('physics'));
    await page.locator('#idleFrequency [data-v="lively"]').click();
    assert.ok(await page.evaluate(() => messages.some(m => m.key === 'idleFrequency' && m.value === 'lively')));
    assert.equal(await page.locator('[data-idle-action]').count(), 0);
    // 检查更新（2026-11-28）：「关于」页显示新版本和下载页按钮，「现在检查」交给外壳，问完显示已是最新
    await page.evaluate(s => { setState({ ...s, appVersion: '0.5.1', checkUpdates: true,
      update: { latest: '0.6.0', newer: true, url: 'https://github.com/kirito1207/claudia-pet/releases/tag/v0.6.0', checkedAt: 1764300000, checking: false } }); showTab('about') }, state);
    assert.equal(await page.locator('#openRelease').isVisible(), true, 'download button shows for a newer release');
    assert.match(await page.locator('#updateNote').textContent(), /0\.6\.0/);
    assert.equal(await page.locator('[data-key="checkUpdates"]').isChecked(), true);
    await page.evaluate(() => { messages.length = 0 });
    await page.locator('#checkNow').click();
    assert.ok(await page.evaluate(() => messages.some(m => m.cmd === 'action' && m.name === 'checkUpdate')), 'check now goes to the shell');
    assert.equal(await page.locator('#updateNote').textContent(), T('settings.about.updateChecking'));
    assert.equal(await page.locator('#checkNow').isDisabled(), true);
    await page.evaluate(s => setState({ ...s, appVersion: '0.5.1', update: { latest: '0.5.1', newer: false, checkedAt: 1764300100 } }), state);
    assert.match(await page.locator('#updateNote').textContent(), new RegExp(T('settings.about.updateLatest', { when: '.*' }).replace(/[()]/g, '\\$&')));
    assert.equal(await page.locator('#openRelease').isVisible(), false);
    assert.equal(await page.locator('#checkNow').isDisabled(), false);
    await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
    const squashTable = JSON.parse(fs.readFileSync(path.join(root, 'web/physics.json'), 'utf8')).elasticity   // 外壳随 setBehavior 发的 Q 弹参考值、上限
    const squashRange = { squashBase: squashTable.default, squashMax: squashTable.max, squashAmount: squashTable.default }
    await page.evaluate(r => setBehavior(r), squashRange)
    const stepCounts = await page.evaluate(() => [60, 144, 240, 319].map(hz => {
      bodyNext = null;
      let count = 0;
      for (let frame = 0; frame < hz * 10; frame++)
        if (bodyTick(frame * 1000 / hz)) count++;
      bodyNext = null;
      return count;
    }));
    assert.deepEqual(stepCounts, [600, 600, 600, 600], 'body clock must average 60 steps per second across refresh rates');
    const info = readCharacter(path.join(root, 'characters/claude'));
    info.poses = {};
    for (const file of fs.readdirSync(path.join(root, 'characters/claude')).filter(f => f.endsWith('.webp'))) {
      const key = file.replace('.webp', '').split('-')[0];
      (info.poses[key] ||= []).push(pathToFileURL(path.join(root, 'characters/claude', file)).href);
    }
    // 和外壳的清单一样带上动画（被动画替换的姿态已经没有静态立绘）
    info.sheets = {};
    for (const file of fs.readdirSync(path.join(root, 'characters/claude/anim')).filter(f => f.endsWith('.webp')))
      info.sheets[file.replace('.webp', '')] = pathToFileURL(path.join(root, 'characters/claude/anim', file)).href;
    info.videos = {};   // 2026-11-27 起 Claude 角色的动画只有视频
    for (const file of fs.readdirSync(path.join(root, 'characters/claude/anim')).filter(f => f.endsWith('.webm')))
      info.videos[file.replace('.webm', '')] = pathToFileURL(path.join(root, 'characters/claude/anim', file)).href;
    await page.setViewportSize({ width: 380, height: 362 });
    await page.evaluate(info => {
      init({ characters: { claude: info } }); setCharacter('claude', true);
      setQuota('claude', { bars: [{ kind: 'five_hour', left: .6 }, { kind: 'seven_day', left: .7 }] });
      setQuotaStyle('bars');
    }, info);
    await page.waitForTimeout(650);
    await page.waitForFunction(() => sheet?.img && document.documentElement.classList.contains('sheet-on'));   // 待机没有静态图了：等待机动画画出来再量
    await page.waitForFunction(() => messages.some(m => m.hitRects));
    await page.evaluate(() => { messages.length = 0; say('测试点击区域'); });
    await page.waitForFunction(() => messages.at(-1)?.hitRects?.length === 4);
    await page.evaluate(() => { messages.length = 0; say(''); setShowName(false); });
    await page.waitForFunction(() => messages.at(-1)?.hitRects?.length === 2);
    await page.waitForTimeout(350);
    const updates = await page.evaluate(() => messages.filter(m => m.hitRects).length);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => messages.filter(m => m.hitRects).length), updates, 'unchanged hit regions were resent');
    await page.evaluate(() => setShowName(true));
    await page.waitForFunction(() => messages.at(-1)?.hitRects?.length === 3);
    // 脚底到画布底边（feetGap）：名牌和额度都关着时报「脚到底边」那段空位；开着时报画布底边到最下面那行文字（减点击区域外留的 4 像素）的空位，跟着实际内容走；开关、文字大小、额度行数一变马上重报。
    // 都关着时这段空位 = 底栏最小高度 62 × max(1, k) + 人物框下面的 9.4（舞台 241 × (1 - 21.1% - 75%)），默认 k = 1.4：87 + 9.4 ≈ 96
    const feetPage = await browser.newPage({ locale: 'zh-CN' });
    try {
      await feetPage.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: m => window.messages.push(m) } }; });
      await feetPage.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
      const feet = () => feetPage.evaluate(() => messages.at(-1)?.feetGap);
      const feetIs = (test, why) => feetPage.waitForFunction(`(() => { const g = messages.at(-1)?.feetGap; return ${test} })()`, null, { timeout: 4000 }).catch(async () => { throw new Error(`${why}: last feetGap ${JSON.stringify(await feet())}`) });
      // 独立量：画布底边 - 最下面那个看得见的名牌或额度的底边 - 4（不到 0 按 0）；都看不见时 null
      const labelGap = () => feetPage.evaluate(() => {
        const vis = el => { const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getBoundingClientRect().height >= 1 };
        const el = [$('quota'), $('caption')].find(vis);
        return el ? innerHeight - el.getBoundingClientRect().bottom - 4 : null;
      });
      const feetMatchesLabels = async why => {
        const want = Math.max(0, await labelGap() ?? NaN);   // 文字已经贴到底边（底栏被撑满）时报 0
        assert.ok(!Number.isNaN(want), `${why}: a label must be visible`);
        await feetIs(`Math.abs(g - ${want}) <= 1.5`, `${why}: expected about ${want.toFixed(1)}`);
        return want;
      };
      const layout = TextSize.layout(1, TextSize.effectiveText(1, 1, true));   // k 1.4, 582 x 441
      await feetPage.setViewportSize({ width: layout.w, height: layout.h });
      await feetPage.evaluate(([info, textSize, linked]) => {
        init({ characters: { claude: info } }); setCharacter('claude', true); setSizes(1, textSize, linked);
        setShowName(false); setQuotaStyle('off');
      }, [info, 1, true]);
      await feetPage.waitForFunction(() => charId === 'claude');
      await feetIs('g >= 95 && g <= 98', 'nameplate and quota hidden at text 100% must report the 87 + 9.4 px under the feet');
      // 独立量一遍：画布高 - #body 底边（页面静止时量，Q 弹、呼吸会让包围盒有几像素的偏差）
      const measured = await feetPage.evaluate(() => { const b = $('body').getBoundingClientRect(); return innerHeight - b.bottom });
      assert.ok(Math.abs(measured - await feet()) <= 3, `feetGap ${await feet()} must match the measured feet-to-bottom ${measured}`);
      await feetPage.evaluate(() => setShowName(true));
      await feetPage.evaluate(() => setName('claude', 'Claudia'));
      const nameOnly = await feetMatchesLabels('a shown nameplate alone must leave only its own height under the feet');
      await feetPage.evaluate(() => setShowName(false));
      await feetIs('g >= 95 && g <= 98', 'hiding the nameplate again must report the gap again');
      await feetPage.evaluate(() => setQuotaStyle('text'));
      await feetIs('g >= 95 && g <= 98', 'a text quota with no data shows nothing and must keep the feet-to-bottom gap');
      await feetPage.evaluate(() => setQuota('claude', { lines: ['额度一行'] }));
      const oneRow = await feetMatchesLabels('a one-row text quota alone must leave only its own height under the feet');
      await feetPage.evaluate(() => setQuota('claude', { lines: ['额度第一行', '额度第二行', '额度第三行', '额度第四行'] }));
      const fourRows = await feetMatchesLabels('a four-row text quota must be re-reported with a smaller gap');
      assert.ok(fourRows < oneRow - 20, `four quota rows (${fourRows}) must leave less room than one row (${oneRow})`);
      await feetPage.evaluate(() => setQuotaStyle('bars'));
      await feetMatchesLabels('a quota shown as bars must follow its own height');
      await feetPage.evaluate(() => setShowName(true));
      const both = await feetMatchesLabels('nameplate and quota both shown must leave only the text height under the feet');
      assert.ok(both < nameOnly, `both labels (${both}) must leave less room than the nameplate alone (${nameOnly})`);
      await feetPage.evaluate(() => { setShowName(false); setQuotaStyle('off'); });
      await feetIs('g >= 95 && g <= 98', 'turning both labels off must report the gap again');
      // 文字大小变了（k 变小，底栏回到最小 62）：空位跟着重报 = 62 + 9.4。窗口还没跟着变（网页比画布大，refit 等比放大）时报的仍是画布像素；窗口再跟上也一样
      const small = TextSize.layout(1, TextSize.effectiveText(1, 0.6, false));
      await feetPage.evaluate(() => setSizes(1, 0.6, false));
      await feetIs('g >= 70 && g <= 73', 'a smaller text size must report its own gap (62 + 9.4) before the window follows');
      await feetPage.setViewportSize({ width: small.w, height: small.h });
      await feetPage.waitForTimeout(300);
      await feetIs('g >= 70 && g <= 73', 'the gap must stay the same once the window has the new size');
    } finally { await feetPage.close(); }
    // 名牌、额度都没有内容（没有角色）时文字大小一变，点击区域不变，只有空位变：也要重报
    const barePage = await browser.newPage({ locale: 'zh-CN' });
    try {
      await barePage.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: m => window.messages.push(m) } }; });
      await barePage.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
      await barePage.setViewportSize({ width: 582, height: 441 });
      await barePage.evaluate(() => { setSizes(1, 1, true); setMotionActive(true); setShowName(false); setQuotaStyle('off'); });
      await barePage.waitForFunction(() => messages.at(-1)?.feetGap > 0);
      await barePage.waitForTimeout(400);
      await barePage.evaluate(() => { messages.length = 0; setSizes(1, 0.6, false); });
      await barePage.waitForFunction(() => messages.length > 0);
      await barePage.waitForTimeout(400);
      const bare = await barePage.evaluate(() => messages.map(m => m.feetGap));
      assert.ok(bare.length === 1 && bare[0] >= 70 && bare[0] <= 73, `a change of the gap alone (hit regions the same) must still be reported once, got ${JSON.stringify(bare)}`);
    } finally { await barePage.close(); }
    const before = await page.locator('#quota').boundingBox();
    await page.evaluate(() => { setBehavior({ squashAmount: .25 }); landingImpact(1400) });
    await page.waitForTimeout(65);
    const after = await page.locator('#quota').boundingBox();
    assert.deepEqual(after, before, 'impact must not transform quota');
    // Q 弹只上下压（2026-11-27 照 dsh-pet）：压到一半时横向不变、竖向变矮；关掉 Q 弹或幅度为 0 时落地不压
    const mid = await page.evaluate(() => { const m = new DOMMatrix(getComputedStyle($('impact')).transform); return [m.a, m.d] });
    assert.ok(mid[0] === 1 && mid[1] < 1, `landing squash must be vertical only (${mid})`);
    await page.waitForFunction(() => !impactAnimation || impactAnimation.playState === 'finished');
    for (const b of [{ clickBounce: false }, { clickBounce: true, squashAmount: 0 }]) {
      await page.evaluate(b => { impactAnimation = null; setBehavior(b); landingImpact(3000) }, b);
      assert.equal(await page.evaluate(() => impactAnimation), null, `no landing squash with ${JSON.stringify(b)}`);
    }
    // 落地速度越快压得越深；幅度跟点击共用
    assert.deepEqual(await page.evaluate(() => { setBehavior({ clickBounce: true, squashAmount: .12 }); return [squashDepth(landingSquash(400)) > squashDepth(landingSquash(1400)), +squashDepth(SQ_SQUASH).toFixed(2)] }), [true, .55]);
    await page.evaluate(() => { setMotionActive(true); setPose('dizzy'); });
    assert.equal(await page.locator('#body').evaluate(el => getComputedStyle(el).animationName), 'none');
    assert.equal(await page.locator('#body').evaluate(el => getComputedStyle(el).transform), 'none');
    assert.equal(await page.locator('#a').evaluate(el => getComputedStyle(el).transitionDuration), '0s');
    assert.equal(await page.locator('#body img.on').count(), 1, 'moving must show just one silhouette');
    await page.evaluate(() => setMotionActive(false));
    assert.equal(await page.locator('#body').evaluate(el => getComputedStyle(el).animationName), 'dizzy');
    await page.waitForFunction(() => bodyAnimations.size > 0);
    const frozen = await page.evaluate(() => {
      const [animation] = bodyAnimations.keys();
      setPageHidden(true);
      return animation.currentTime;
    });
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => bodyAnimations.size), 0, 'hidden page retained a body animation clock');
    assert.equal(await page.locator('#body').evaluate(el => el.getAnimations()[0].currentTime), frozen);
    await page.evaluate(() => setPageHidden(false));
    await page.waitForFunction(last => $('body').getAnimations()[0]?.currentTime > last, frozen);
    // Edge-hit poses: an opening move, then a loop that keeps going (they must never freeze).
    for (const [p, intro, loop] of [['bonk','bonk','wince'], ['stagger','stagger','wobble'], ['fallen','plop','breathe'], ['faceplant','flop','breathe']]) {
      await page.evaluate(p => setPose(p, true), p);
      const anim = await page.locator('#body').evaluate(el => ({ name: getComputedStyle(el).animationName, count: getComputedStyle(el).animationIterationCount }));
      assert.equal(anim.name, `${intro}, ${loop}`, p); assert.equal(anim.count, '1, infinite', p);
    }
    // 2026-11-29 Linux（Qt WebEngine）：被脚本暂停过的 CSS 动画在类名去掉后还留在身上，换回视频后被时间表推着一直上下抖。
    // 这里给已取消的动画设时间，造一个同样留在身上的（Qt 里不用这一步也会留下）；换掉类名后要被清掉、人不再变形
    await page.evaluate(() => setPose('stagger', true));
    await page.waitForFunction(() => bodyAnimations.size > 0);
    const stale = await page.evaluate(async () => {
      const el = $('body'), [a] = bodyAnimations.keys();
      el.className = ''; getComputedStyle(el).transform; a.currentTime = 300;
      await new Promise(r => setTimeout(r, 120));
      return { left: el.getAnimations().map(x => x.animationName), clocks: bodyAnimations.size, transform: getComputedStyle(el).transform };
    });
    assert.deepEqual(stale, { left: [], clocks: 0, transform: 'none' }, 'a body loop from the previous pose must not stay on her');
    await page.evaluate(() => {
      petMotion.begin({ id: 99, x: 600, y: 300, downX: 700, downY: 400, px: 700, py: 400, time: 0,
        enabled: true, physics: DshPhysics.DEFAULT_PHYSICS, bounds: { minX: 0, minY: 0, maxX: 1600, maxY: 900 } });
      for (let i = 1; i <= 4; i++) petMotion.pointer({ id: 99, px: 700 + 10 * i, py: 400, time: 8 * i });
    });
    await page.waitForTimeout(50);
    const release = await page.evaluate(() => {
      const p = messages.filter(m => m.motion?.id === 99).at(-1).motion;
      petMotion.end({ id: 99, x: p.x, y: p.y, time: 33 }); return p;
    });
    await page.waitForTimeout(70);
    const flight = await page.evaluate(() => messages.filter(m => m.motion?.id === 99 && m.motion.phase === 'flight').at(-1)?.motion);
    assert.ok(flight && flight.x > release.x + 8, 'real browser rAF did not fling sideways');
    assert.ok(flight.y - release.y < flight.x - release.x, 'horizontal fling fell vertically');
    await page.evaluate(() => petMotion.stop());
    await page.evaluate(() => {
      setBehavior({idleEnabled:true,idleFrequency:'lively'}); idleSettings.actions=['hum'];
      setPose('idle',true); lastActive=Date.now()-200000; idleTick();
    });
    assert.equal(await page.evaluate(()=>pose),'hum');
    await page.evaluate(() => {setBehavior({idleEnabled:false});setPose('idle',true);idleTick();});
    assert.equal(await page.evaluate(()=>pose),'idle');
    const clickStart = await page.locator('#quota').boundingBox();
    // 弹跳只有 0.22 秒：点完马上在同一次执行里查（原来等 80 毫秒再查，Windows 上浏览器一忙弹跳就演完了，三次挂两次，2026-11-24）
    const clickState = await page.evaluate(()=>{setBehavior({clickBounce:true,idleEnabled:false});setPose('idle',true);handleClick('pat');
      const q=$('quota').getBoundingClientRect();
      return {pose,bouncing:clickSequence.busy,play:getComputedStyle($('body')).animationPlayState,quota:{x:q.x,y:q.y,width:q.width,height:q.height}};});
    assert.ok(clickState.bouncing && ['pat','pout'].includes(clickState.pose),'reaction should start alongside Q bounce');
    assert.equal(clickState.play,'paused','body sway should pause during the Q bounce');
    assert.deepEqual(clickState.quota,clickStart,'quota moved during the Q bounce');
    await page.waitForFunction(()=>!clickSequence.busy);
    assert.equal(await page.evaluate(()=>{sulking=true;coax=0;setPose('sulk',true);handleClick('pat');handleClick('pat');handleClick('pat');return pose;}),'forgiven','rapid pats no longer coax her immediately');
    await page.evaluate(()=>{handleClick('pat');shownAt=0;applyCharState('claude',{pose:'reading',event:'PreToolUse',tool:'Read',ts:Date.now()/1000});});
    await page.waitForTimeout(280);
    assert.equal(await page.evaluate(()=>pose),'reading','delayed click replaced work state');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>{handleClick('poke');});
    assert.equal(await page.evaluate(()=>clickSequence.busy),true,'Q bounce must ignore the system reduced-motion flag (Linux desktops without animations report it)');
    await page.waitForFunction(()=>!clickSequence.busy);
    await page.waitForFunction(() => active.naturalWidth > 0);
    // 外观设置：不设 = 默认样式（下面几个数是默认页面量出来的）；设了就变；透明度走颜色的 alpha，不动显示 / 隐藏用的 opacity
    await page.evaluate(() => { say('外观测试'); });
    await page.waitForTimeout(350);
    const bubbleLook = () => page.evaluate(() => { const cs = getComputedStyle($('bubble'));
      return { bg: cs.backgroundColor, border: cs.borderTopColor, opacity: cs.opacity, inline: $('bubble').style.opacity }; });
    const bubbleToday = { bg: 'rgba(255, 255, 255, 0.95)', border: await page.evaluate(() => getComputedStyle($('bubble')).borderTopColor), opacity: '1', inline: '' };
    assert.deepEqual(await bubbleLook(), bubbleToday, 'bubble before any setAppearance');
    await page.evaluate(() => setAppearance({}));
    assert.deepEqual(await bubbleLook(), bubbleToday, 'setAppearance({}) is the default');
    await page.evaluate(() => setAppearance({ bubbleBg: '#102030', bubbleBgOpacity: .5 }));
    assert.deepEqual(await bubbleLook(), { ...bubbleToday, bg: 'rgba(16, 32, 48, 0.5)' }, 'bubble colour and opacity; border stays the accent colour');
    await page.evaluate(() => setAppearance({ bubbleBgOpacity: 0 }));
    assert.equal((await bubbleLook()).bg, 'rgba(255, 255, 255, 0)');
    await page.evaluate(() => setAppearance({ bubbleBg: 'red', bubbleBgOpacity: 2 }));
    assert.deepEqual(await bubbleLook(), bubbleToday, 'invalid values fall back to the default');
    await page.evaluate(() => { setAppearance({ bubbleBg: '#102030', bubbleBgOpacity: .5 }); say(''); });
    await page.waitForTimeout(350);
    assert.equal((await bubbleLook()).opacity, '0', 'hiding the bubble still works with a custom background');
    await page.evaluate(() => { setAppearance({}); say('外观测试'); });
    await page.waitForTimeout(350);
    // 气泡文字、名字+额度文字：默认、设值、颜色和透明度分开管；名牌和额度永远同色同透明度
    const textLook = () => page.evaluate(() => { const g = id => { const cs = getComputedStyle($(id)); return [cs.color, cs.opacity] };
      return { bubble: g('bubble'), caption: g('caption'), quota: g('quota') }; });
    const textToday = { bubble: ['rgb(74, 36, 24)', '1'], caption: ['rgb(107, 74, 58)', '1'], quota: ['rgb(107, 74, 58)', '1'] };
    assert.deepEqual(await textLook(), textToday, 'text colours before any setAppearance');
    await page.evaluate(() => setAppearance({}));
    assert.deepEqual(await textLook(), textToday, 'setAppearance({}) keeps the text colours');
    await page.evaluate(() => setAppearance({ bubbleText: '#112233', bubbleTextOpacity: .6 }));
    assert.deepEqual(await textLook(), { ...textToday, bubble: ['rgba(17, 34, 51, 0.6)', '1'] }, 'bubble text colour is the colour alpha, not the opacity property');
    await page.evaluate(() => setAppearance({ nameText: '#204060', nameTextOpacity: .5 }));
    assert.deepEqual(await textLook(), { ...textToday, caption: ['rgb(32, 64, 96)', '0.5'], quota: ['rgb(32, 64, 96)', '0.5'] }, 'name and quota share one colour and one opacity');
    await page.evaluate(() => setAppearance({ nameText: 'blue', bubbleTextOpacity: 3 }));
    assert.deepEqual(await textLook(), textToday, 'invalid values fall back to the default');
    await page.evaluate(() => setAppearance({}));
    // setSizes：默认（锁着、显示 100%）按 1.4 倍排版，外壳按它设窗口
    assert.deepEqual(await page.evaluate(() => [JSON.parse(setSizes(1, 1, true)), getComputedStyle(document.documentElement).getPropertyValue('--k')]), [{ w: 582, h: 441, foot: 87 }, '1.4']);
    assert.deepEqual(await page.evaluate(() => [JSON.parse(setSizes(1, 1.2, false)), getComputedStyle(document.documentElement).getPropertyValue('--k')]), [{ w: 582, h: 382 + Math.round(147 * (1.4 * 1.2 - 1)), foot: Math.round(62 * 1.4 * 1.2) }, String(1.4 * 1.2)]);
    assert.equal(await page.evaluate(() => typeof setTucked), 'undefined');
    assert.deepEqual(errors, []);
    console.log('PASS: settings layout, quota isolation, motion clarity and real browser rAF horizontal fling');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
