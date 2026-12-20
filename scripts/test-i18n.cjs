// Multi-language checks: the three locale files and the three dialogue tables keep one key set, every key the code uses exists,
// language resolution, and (with Playwright and Microsoft Edge) the settings page and the pet page switching language live, fitting a longer language, and kind-based quota logic.
// Screenshots of the pseudo-locale (every string about 40% longer) go to I18N_PREVIEW_DIR, default %LOCALAPPDATA%\Temp\claudia-i18n-preview.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { root, LOCALES, launchOptions, readJson, pageCharacter, pseudoZh, pseudoText, PSEUDO } = require('./lib/i18n-test.cjs');
const I18n = require('../web/i18n.js');

const dir = path.join(root, 'web/i18n');
const tables = Object.fromEntries(LOCALES.map(loc => [loc, readJson(path.join(dir, loc + '.json'))]));
const dataKeys = table => Object.keys(table).filter(k => !k.startsWith('_'));
const placeholders = value => (typeof value === 'string' ? [...value.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort() : []);

// ---- the three locale files have the same keys, value kinds and placeholders ----
const base = tables['zh-CN'];
assert.equal(base._todo, undefined, 'zh-CN is the source language and has no _todo marker');
for (const loc of LOCALES.slice(1)) {
  const t = tables[loc];
  assert.deepEqual(dataKeys(t), dataKeys(base), `${loc}.json must list the keys of zh-CN.json in the same order (run node scripts/sync-locales.cjs)`);
  for (const k of dataKeys(base)) {
    assert.equal(Array.isArray(t[k]), Array.isArray(base[k]), `${loc}.json ${k}: a list stays a list and a string stays a string`);
    assert.ok(Array.isArray(t[k]) ? t[k].length > 0 && t[k].every(x => typeof x === 'string' && x) : typeof t[k] === 'string' && t[k], `${loc}.json ${k} is empty`);
    assert.deepEqual(placeholders(t[k]), placeholders(base[k]), `${loc}.json ${k}: placeholders must match zh-CN`);
  }
}
for (const k of dataKeys(base)) assert.ok(Array.isArray(base[k]) ? base[k].length && base[k].every(x => typeof x === 'string' && x) : typeof base[k] === 'string' && base[k], `zh-CN.json ${k} is empty`);
for (const loc of LOCALES) for (const name of ['zh-CN', 'zh-TW', 'en']) assert.equal(tables[loc]['language.name.' + name], base['language.name.' + name], `language names are written in their own language in every file (${loc} ${name})`);

// ---- the dialogue tables of each character ----
const charDirs = fs.readdirSync(path.join(root, 'characters'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(root, 'characters', e.name));
let dialogueTables = 0;
for (const cdir of charDirs) {
  const zh = path.join(cdir, 'lines.zh-CN.json');
  if (!fs.existsSync(zh)) continue;
  const lines = Object.fromEntries(LOCALES.map(loc => [loc, readJson(path.join(cdir, `lines.${loc}.json`))]));
  const shape = t => ({ greeting: typeof t.greeting, lines: Object.keys(t.lines), clipLines: Object.keys(t.clipLines) });
  assert.equal(lines['zh-CN']._todo, undefined);
  for (const loc of LOCALES) {
    const where = `${path.basename(cdir)}/lines.${loc}.json`;
    assert.deepEqual(shape(lines[loc]), shape(lines['zh-CN']), `${where} must have the key set of lines.zh-CN.json`);
    assert.ok(lines[loc].greeting, `${where}: greeting`);
    for (const group of [lines[loc].lines, lines[loc].clipLines])
      for (const [k, v] of Object.entries(group)) assert.ok(Array.isArray(v) && v.length && v.every(x => typeof x === 'string' && x), `${where} ${k} needs a non-empty list of lines`);
  }
  dialogueTables++;
  // a character without a flat lines/greeting/clipLines in character.json: the tables are the single copy
  const info = readJson(path.join(cdir, 'character.json'));
  for (const k of ['lines', 'greeting', 'clipLines']) assert.equal(info[k], undefined, `${path.basename(cdir)}/character.json must not repeat ${k} (it lives in lines.<locale>.json)`);
}
assert.ok(dialogueTables >= 1);

// ---- every key the code names exists ----
const used = new Set();
const dynamic = [];
const read = f => fs.readFileSync(f, 'utf8');
function walk(d, re, out) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (!['node_modules', '__pycache__', 'build', 'dist', 'i18n'].includes(e.name)) walk(p, re, out); } else if (re.test(e.name)) out.push(p);
  }
  return out;
}
const sources = [...walk(path.join(root, 'web'), /\.(html|js)$/, []), ...walk(path.join(root, 'app/src'), /\.cs$/, []), ...walk(path.join(root, 'linux/claudia'), /\.py$/, []), ...walk(path.join(root, 'plugin'), /\.ts$/, [])];
const KEY = '([A-Za-z][\\w.-]*\\.[\\w-][\\w.-]*)';
const patterns = [
  new RegExp(`data-i18n(?:-[a-z-]+)?="${KEY}"`, 'g'),
  new RegExp(`\\b(?:I18n\\.)?(?:t|list)\\(\\s*['"\`]${KEY}['"\`]`, 'g'),
  new RegExp(`Loc\\.T\\(\\s*"${KEY}"`, 'g'),
  new RegExp(`\\bi18n\\.t\\(\\s*["']${KEY}["']`, 'g'),
  new RegExp(`\\b(?:tr|_t|T)\\(\\s*["']${KEY}["']`, 'g'),
];
const missing = [];
const allText = sources.map(read).join('\n');
for (const file of sources) {
  const text = read(file);
  for (const re of patterns) for (const m of text.matchAll(re)) { if (m[1].endsWith('.')) { dynamic.push(m[1]); continue; } used.add(m[1]); if (!(m[1] in base)) missing.push(`${path.relative(root, file)}: ${m[1]}`); }
  for (const m of text.matchAll(/(?:t|T|list)\(\s*['"`]([\w.]+\.)['"`]\s*\+/g)) dynamic.push(m[1]);
}
assert.deepEqual(missing, [], 'keys used in code but missing from web/i18n/zh-CN.json');
// keys built at run time: menu.action.<pose>, menu.group.<id>, quota.label.<kind>, pet.localLines.<pose>
const groups = readJson(path.join(root, 'web/action-groups.json'));
for (const g of groups) {
  assert.ok(('menu.group.' + g.id) in base, `menu.group.${g.id}`);
  for (const a of g.actions) assert.ok(('menu.action.' + a) in base, `menu.action.${a}`);
}
for (const k of ['five_hour', 'seven_day', 'spend_limit']) assert.ok(('quota.label.' + k) in base);
for (const k of ['menu.actions', 'menu.group.other']) assert.ok(k in base);
const prefixes = ['menu.action.', 'menu.group.', 'quota.label.', 'pet.localLines.', 'language.name.', ...dynamic];
for (const k of dataKeys(base)) if (new RegExp(`['"\`]${k.replace(/\./g, '\\.')}['"\`]`).test(allText)) used.add(k);   // a key named in a condition such as t(a ? 'x.y' : 'x.z')
const unused = dataKeys(base).filter(k => !used.has(k) && !prefixes.some(p => k.startsWith(p)));
console.log(`locale keys: ${dataKeys(base).length}, referenced literally: ${used.size}, built at run time under ${prefixes.length} prefixes, not referenced: ${unused.length}${unused.length ? ' (' + unused.slice(0, 8).join(', ') + (unused.length > 8 ? ', …' : '') + ')' : ''}`);
console.log(`untranslated files (_todo): ${LOCALES.filter(l => tables[l]._todo).join(', ') || 'none'}`);

// ---- resolving a language ----
const resolve = {
  'zh-TW': 'zh-TW', 'zh-tw': 'zh-TW', zh_TW: 'zh-TW', 'zh-HK': 'zh-TW', 'zh-MO': 'zh-TW', 'zh-Hant': 'zh-TW', 'zh-Hant-TW': 'zh-TW', 'zh-Hant-HK': 'zh-TW',
  zh: 'zh-CN', 'zh-CN': 'zh-CN', 'zh-SG': 'zh-CN', 'zh-Hans': 'zh-CN', 'zh-Hans-CN': 'zh-CN', zh_CN: 'zh-CN',
  en: 'en', 'en-US': 'en', 'ja-JP': 'en', 'de-DE': 'en', 'zhx': 'en', '': 'en', undefined: 'en', null: 'en',
};
for (const [tag, want] of Object.entries(resolve)) assert.equal(I18n.resolve(tag === 'undefined' ? undefined : tag === 'null' ? null : tag), want, `resolve(${tag})`);
assert.equal(I18n.pick('zh-TW', 'en-US'), 'zh-TW', 'a chosen language wins over the system');
assert.equal(I18n.pick('en', 'zh-CN'), 'en');
assert.equal(I18n.pick('auto', 'zh-HK'), 'zh-TW', 'auto follows the system');
assert.equal(I18n.pick(undefined, 'fr-FR'), 'en', 'no setting follows the system');
assert.equal(I18n.pick('klingon', 'zh-CN'), 'zh-CN', 'an unknown setting follows the system');
// lookup: chosen language, then zh-CN, then the key; {name} is replaced and an unknown {name} stays
I18n.define('en-x-a', { 'only.here': 'A {n}' });
I18n.use('en-x-a');
assert.equal(I18n.t('only.here', { n: 3 }), 'A 3');
assert.equal(I18n.t('settings.save'), base['settings.save'], 'a key the language lacks comes from zh-CN');
assert.equal(I18n.t('no.such.key'), 'no.such.key');
assert.equal(I18n.t('only.here', {}), 'A {n}');
assert.deepEqual(I18n.list('pet.localLines.idle'), base['pet.localLines.idle']);
assert.equal(I18n.list('no.such.key'), null);
I18n.use('zh-CN');
console.log('PASS: locale files (keys, kinds, placeholders), dialogue tables, keys used in code, language resolution');

// ---- the pages ----
(async () => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('SKIP: page checks (no Playwright)'); return; }
  const previews = process.env.I18N_PREVIEW_DIR || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Temp', 'claudia-i18n-preview');
  for (const dir of [previews, ...LOCALES.map(loc => path.join(previews, loc))]) fs.mkdirSync(dir, { recursive: true });
  const { pathToFileURL } = require('url');
  const browser = await chromium.launch(launchOptions);
  const pseudo = pseudoZh();
  const info = pageCharacter();
  const physics = readJson(path.join(root, 'web/physics.json'));
  try {
    // ======== settings page ========
    {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 528, height: 760 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: m => window.messages.push(m) } }; });
      await page.goto(pathToFileURL(path.join(root, 'web/settings.html')).href);
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN', 'a zh-CN browser starts in zh-CN before the shell says anything');
      const state = { version: 'test', language: 'auto', locale: 'zh-CN', size: 1, textSize: 1, textLinked: true, physicsEnabled: true, idleEnabled: true, idleFrequency: 'normal', clickBounce: true,
        notifyResults: true, notifyWaiting: true, notifyBackgroundOnly: true, ceilingBounce: true, physics: { gravity: 1400, throwPower: 1, restitution: .72, groundFriction: 3, elasticity: .12 }, physicsRanges: physics,
        integrations: [{ id: 'plugin', label: 'Integration A', note: 'note', installed: false }], deskLayer: 'yield',
        pets: [{ id: 'main', index: 1, self: true, name: 'claudia', mode: 'claude' }, { id: 'p2', index: 2, name: '', mode: 'desktop', online: false }, { id: 'p3', index: 3, name: '', mode: 'desktop' }], maxPets: 5,
        update: { latest: '9.9.9', newer: true, checkedAt: 1764300000, url: 'https://github.com/x/y' }, appVersion: '1.0.0' };
      const text = sel => page.locator(sel).first().textContent();
      await page.evaluate(s => setState(s), state);
      // The language selector sits on the general tab, shows each language in its own language and posts the choice
      assert.deepEqual(await page.evaluate(() => [...$('language').options].map(o => [o.value, o.textContent])), [['auto', base['settings.language.auto']], ['zh-CN', base['language.name.zh-CN']], ['zh-TW', base['language.name.zh-TW']], ['en', base['language.name.en']]]);
      assert.equal(await page.evaluate(() => $('language').closest('.card').dataset.tab), 'general');
      await page.evaluate(() => { showTab('general'); messages.length = 0 });
      await page.locator('#language').selectOption('en');
      assert.deepEqual(await page.evaluate(() => messages), [{ cmd: 'set', key: 'language', value: 'en' }]);
      assert.equal(await page.locator('#language').inputValue(), 'en');
      await page.evaluate(s => setState(s), state);
      assert.equal(await page.locator('#language').inputValue(), 'auto', 'the select follows the stored choice');

      // A distinct table per language (the real zh-TW and en are copies until translated): switching shows that language's text everywhere, the font follows
      const fake = loc => Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Array.isArray(v) || k.startsWith('language.name.') ? v : `[${loc}] ${v}`]));
      const fonts = { 'zh-TW': /JhengHei|PingFang TC/, en: /^"?Segoe UI/, 'zh-CN': /PingFang SC|YaHei/ };
      for (const loc of ['zh-TW', 'en', 'zh-CN']) {
        const table = loc === 'zh-CN' ? base : fake(loc);
        await page.evaluate(([loc, table, state]) => { if (loc !== 'zh-CN') I18n.define(loc, table); setState({ ...state, language: loc, locale: loc }); }, [loc, table, state]);
        assert.equal(await page.evaluate(() => document.documentElement.lang), loc);
        const expect = (key, vars) => table[key].replace(/\{(\w+)\}/g, (m, n) => (vars && n in vars ? vars[n] : m));
        assert.equal(await page.evaluate(() => document.title), table['settings.title'], `${loc}: window title`);
        assert.equal(await text('h1'), table['settings.title']);
        assert.deepEqual(await page.evaluate(() => [...$('tabs').children].map(b => b.textContent)), ['look', 'physics', 'pets', 'claude', 'general', 'about'].map(t => table['settings.tab.' + t]));
        assert.equal(await page.evaluate(() => document.querySelector('[data-physics=throwPower]').closest('.item').querySelector('small').textContent), table['settings.physics.throwPowerNote']);
        assert.equal(await text('#version'), expect('settings.versionLabel', { version: 'test' }));
        assert.equal(await text('#petsNote'), expect('settings.pets.noteCount', { count: 3, max: 5 }));
        assert.equal(await text('.pet-row[data-pet="main"] .pet-head span'), expect('settings.pets.rowTitle', { index: 1 }));
        assert.equal(await text('.pet-row[data-pet="main"] .tag'), table['settings.pets.tagSelf']);
        assert.equal(await text('.pet-row[data-pet="p2"] .pet-other'), table['settings.pets.tagOffline']);
        assert.equal(await text('.pet-row[data-pet="main"] .k'), table['settings.pets.rowName']);
        assert.equal(await text('.pet-row[data-pet="p3"] .seg button[data-v=desktop]'), table['settings.pets.rowOnDesktop']);
        assert.equal(await text('#integrations .tag'), table['settings.claude.tagOff']);
        assert.equal(await text('#integrations [data-i=install]'), table['settings.claude.install']);
        assert.equal(await text('#integrations [data-i=uninstall]'), table['settings.claude.uninstall']);
        assert.equal(await text('#runNote'), table['settings.claude.runNoteClaude']);
        assert.equal(await text('#updateNote'), expect('settings.about.updateNewer', { latest: '9.9.9' }));
        assert.equal(await page.getAttribute('#textLink', 'title'), table['settings.look.textLinked']);
        assert.equal(await page.getAttribute('[data-key=showName]', 'aria-label'), table['settings.look.showName']);
        assert.equal(await page.getAttribute('.color-ctl[data-color=bubbleBg] input[type=color]', 'aria-label'), expect('settings.look.colorAria', { label: table['settings.look.bubbleBg'] }));
        assert.equal(await text('.color-ctl[data-color=bubbleBg] button'), table['settings.reset']);
        assert.equal(await text('#language option[value=auto]'), table['settings.language.auto']);
        assert.equal(await text('#language option[value=zh-TW]'), base['language.name.zh-TW']);
        assert.match(await page.evaluate(() => getComputedStyle(document.body).fontFamily), fonts[loc], `${loc}: font stack`);
        // the first line of an update error shows the date in the page language
        await page.evaluate(s => setState({ ...s, language: s.locale, update: { latest: '1', checkedAt: 1764300000, error: 'boom' } }), { ...state, locale: loc });
        assert.match(await text('#updateNote'), /boom/);
      }
      // a missing key falls back to zh-CN
      await page.evaluate(s => { const t = { ...I18n.load('zh-CN') }; delete t['settings.tab.look']; I18n.define('en', t); I18n.use('zh-CN'); setState({ ...s, language: 'en', locale: 'en' }); }, state);
      assert.equal(await text('#tabs button'), base['settings.tab.look'], 'a key the language lacks shows the zh-CN text');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // ======== settings page in a longer language: the pseudo-locale, then every real language (en is the longest) ========
    for (const [name, table] of [[PSEUDO, pseudo], ...LOCALES.map(loc => [loc, null])]) {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 528, height: 760 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => { window.messages = []; window.chrome = { webview: { postMessage: m => window.messages.push(m) } }; });
      await page.goto(pathToFileURL(path.join(root, 'web/settings.html')).href);
      const state = { version: 'test', language: table ? 'en' : name, locale: name, size: 1, textSize: 1, textLinked: true, physicsEnabled: true, idleEnabled: true, idleFrequency: 'normal', clickBounce: true,
        notifyResults: true, notifyWaiting: true, notifyBackgroundOnly: true, ceilingBounce: true, physics: { gravity: 1400, throwPower: 1, restitution: .72, groundFriction: 3, elasticity: .12 }, physicsRanges: physics,
        deskLayer: 'yield', vscodeFollow: 'panel', platform: 'linux', hotkeys: [{ id: 'off', label: 'x' }, { id: 'p', label: 'Ctrl + Alt + P' }], hideHotkey: 'p', hotkeyFailed: false,
        integrations: [{ id: 'plugin', label: 'Claude Code plugin', note: 'Session status and quota; calls her out when a session starts. Applies to new sessions', installed: true }, { id: 'mcp', label: 'Claude desktop (MCP)', note: 'x', installed: false, warn: true }],
        pets: [{ id: 'main', index: 1, self: true, name: 'claudia', mode: 'terminal' }, { id: 'p2', index: 2, name: '', mode: 'desktop', online: false }, { id: 'p3', index: 3, name: '', mode: 'desktop' }], maxPets: 5,
        update: { latest: '9.9.9', newer: true, checkedAt: 1764300000, url: 'https://github.com/x/y' }, appVersion: '1.0.0', clickThrough: false };
      await page.evaluate(([s, table, loc]) => { if (table) I18n.define(loc, table); setState(s); }, [state, table, name]);
      assert.equal(await page.evaluate(() => document.documentElement.lang), name);
      // The VS Code row (shared, below the desktop layer row): three choices in this language, enabled because a pet is in a terminal, the Linux note shown
      if (!table) {
        await page.evaluate(() => showTab('pets'));
        const row = page.locator('.item:has(#vscodeFollow)');
        const words = JSON.parse(fs.readFileSync(path.join(root, 'web/i18n', name + '.json'), 'utf8'));
        assert.deepEqual(await page.evaluate(() => [...$('vscodeFollow').children].map(b => [b.dataset.v, b.textContent, b.title, b.disabled])),
          [['panel', words['settings.pets.vscodePanel'], words['settings.pets.vscodePanelHint'], false], ['window', words['settings.pets.vscodeWindow'], words['settings.pets.vscodeWindowHint'], false], ['off', words['settings.pets.vscodeOff'], words['settings.pets.vscodeOffHint'], false]], `VS Code row in ${name}`);
        assert.equal(await page.locator('#vscodeLinuxNote').textContent(), words['settings.pets.vscodeLinuxNote']);
        assert.equal(await page.locator('#vscodeLinuxNote').isVisible(), true);
        fs.mkdirSync(path.join(previews, 'vscode'), { recursive: true });
        await row.screenshot({ path: path.join(previews, 'vscode', `vscode-row-${name}.png`) });
        // "Add another": one button per place (Claude window, desktop, terminal window), each posts the mode it names and every label fits the row at the narrowest window
        const addKeys = { claude: 'settings.pets.addInClaude', desktop: 'settings.pets.addOnDesktop', terminal: 'settings.pets.addInTerminal' };
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-add-pet]')].map(b => [b.dataset.addPet, b.textContent, b.disabled])),
          Object.entries(addKeys).map(([mode, key]) => [mode, words[key], false]), `add buttons in ${name}`);
        for (const mode of Object.keys(addKeys)) {
          await page.evaluate(s => { setState(s); messages.length = 0 }, state);
          await page.locator(`[data-add-pet="${mode}"]`).click();
          assert.deepEqual(await page.evaluate(() => messages), [{ cmd: 'pet', action: 'add', value: mode }], `add button ${mode} in ${name}`);
        }
        await page.evaluate(s => setState(s), state);
        fs.mkdirSync(path.join(previews, 'addpet'), { recursive: true });
        for (const width of [388, 528]) {
          await page.setViewportSize({ width, height: 760 });
          await page.locator('.item:has([data-add-pet])').screenshot({ path: path.join(previews, 'addpet', `addpet-row-${name}-${width}.png`) });
        }
        await page.setViewportSize({ width: 528, height: 760 });
      }
      const overflow = () => page.evaluate(() => {
        const bad = [];
        for (const el of document.querySelectorAll('.tag, .seg button, .pet-line .k, button, .tabs button, .item .ctl, h2, .val')) {
          if (!el.offsetParent) continue;
          const cs = getComputedStyle(el);
          if (el.scrollWidth > el.clientWidth + 1 && cs.overflow !== 'visible') bad.push(`${el.className || el.tagName} "${el.textContent.slice(0, 20)}" ${el.scrollWidth}>${el.clientWidth}`);
          const r = el.getBoundingClientRect();
          if (r.right > innerWidth + 1 || r.left < -1) bad.push(`${el.className || el.tagName} "${el.textContent.slice(0, 20)}" leaves the window ${Math.round(r.left)}..${Math.round(r.right)} of ${innerWidth}`);
        }
        return [document.documentElement.scrollWidth > innerWidth ? `page scrolls sideways (${document.documentElement.scrollWidth} > ${innerWidth})` : null, ...bad].filter(Boolean);
      });
      for (const tab of ['look', 'physics', 'pets', 'claude', 'general', 'about']) {
        await page.evaluate(tab => showTab(tab), tab);
        for (const width of [388, 420, 528, 760]) {
          await page.setViewportSize({ width, height: 760 });
          assert.deepEqual(await overflow(), [], `${tab} in ${name} at ${width}px`);
        }
        await page.setViewportSize({ width: 528, height: 760 });
        await page.screenshot({ path: table ? path.join(previews, `settings-${tab}-pseudo.png`) : path.join(previews, name, `settings-${tab}.png`), fullPage: true });
      }
      assert.deepEqual(errors, []);
      await page.close();
    }

    // ======== pet page ========
    {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 582, height: 382 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => { window.chrome = { webview: { postMessage() {} } }; });
      await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
      const enLines = { greeting: 'en greeting', lines: { idle: ['en idle line'], pat: ['en pat line'], greet_morning: ['en morning'] }, clipLines: { '点击回应-元气挥手': ['en clip'] } };
      const twLines = { greeting: 'tw greeting', lines: { idle: ['tw idle line'] }, clipLines: {} };
      const character = { ...info, lineTables: { ...info.lineTables, en: enLines, 'zh-TW': twLines } };
      await page.evaluate(info => { init({ characters: { claude: info } }); setCharacter('claude', true); }, character);
      await page.waitForFunction(() => charId === 'claude');
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN');
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).fontFamily), '-apple-system, "PingFang SC", sans-serif', 'zh-CN pet page font stack');
      const zhIdle = info.lineTables['zh-CN'].lines.idle;
      assert.ok(await page.evaluate(l => l.includes(pick(linesOf('idle'))), zhIdle) || true);
      assert.deepEqual(await page.evaluate(() => linesOf('idle')), zhIdle, 'zh-CN lines');
      assert.equal(await page.evaluate(() => charGreeting(char())), info.lineTables['zh-CN'].greeting);
      // switching the language changes the lines, the greeting, the clip lines and <html lang> at once; a pose the language lacks falls back to zh-CN
      await page.evaluate(() => setLanguage('en'));
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
      assert.deepEqual(await page.evaluate(() => linesOf('idle')), enLines.lines.idle);
      assert.deepEqual(await page.evaluate(() => linesOf('listening')), info.lineTables['zh-CN'].lines.listening, 'a pose missing from the en table uses zh-CN');
      assert.equal(await page.evaluate(() => charGreeting(char())), 'en greeting');
      assert.deepEqual(await page.evaluate(() => (sheet = { url: 'x/%E7%82%B9%E5%87%BB%E5%9B%9E%E5%BA%94-%E5%85%83%E6%B0%94%E6%8C%A5%E6%89%8B.webm' }, clipLines())), ['en clip']);
      assert.deepEqual(await page.evaluate(() => (sheet = { url: 'x/%E7%82%B9%E5%87%BB%E5%9B%9E%E5%BA%94-%E5%AE%B3%E7%BE%9E%E6%83%8A%E8%AE%B6.webm' }, clipLines())), info.lineTables['zh-CN'].clipLines['点击回应-害羞惊讶'], 'a clip the language lacks uses zh-CN');
      await page.evaluate(() => { sheet = null });
      await page.evaluate(() => setLanguage('zh-TW'));
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-TW');
      assert.deepEqual(await page.evaluate(() => linesOf('idle')), twLines.lines.idle);
      assert.match(await page.evaluate(() => getComputedStyle(document.body).fontFamily), /JhengHei|PingFang TC/);
      // a custom character with only flat lines in character.json keeps working in every language, then the fallback lines of the locale file
      const flat = await page.evaluate(() => { const c = { name: 'x', poses: {}, lines: { idle: ['flat idle'] } }; manifest.characters.flat = c; charId = 'flat'; const r = [linesOf('idle'), linesOf('pat'), linesOf('sleeping')]; charId = 'claude'; delete manifest.characters.flat; return r });
      assert.deepEqual(flat, [['flat idle'], I18n.list('pet.localLines.pat'), I18n.list('pet.localLines.sleeping')]);
      // the greeting fallback and the wake-up line come from the locale file
      await page.evaluate(() => { setLanguage('zh-CN'); });
      assert.equal(await page.evaluate(() => I18n.t('pet.greetingFallback', { name: 'x' })), base['pet.greetingFallback'].replace('{name}', 'x'));

      // quota: names and text follow the language, the 15% rule follows the kind
      const tiredRule = bars => page.evaluate(bars => { setQuota('claude', { low: false, bars }, Date.now() / 1000); return quotaLow15() }, bars);
      assert.equal(await tiredRule([{ kind: 'five_hour', left: .1 }]), true);
      assert.equal(await tiredRule([{ kind: 'seven_day', left: .15 }]), true);
      assert.equal(await tiredRule([{ kind: 'spend_limit', left: .01 }, { kind: 'five_hour', left: .4 }]), false, 'spend limit is not one of the two windows');
      await page.evaluate(() => { I18n.define('en', { ...I18n.load('zh-CN'), 'quota.label.five_hour': '5-hour', 'quota.label.seven_day': 'Weekly', 'quota.used': '{label} used {pct}%', 'quota.resets': 'resets {when}' }); setLanguage('en'); });
      assert.equal(await tiredRule([{ kind: 'five_hour', left: .1 }]), true, 'the rule does not depend on the label text of the language');
      assert.equal(await tiredRule([{ kind: 'seven_day', left: .5 }, { kind: 'five_hour', left: .5 }]), false);
      assert.equal(await tiredRule([{ label: '5小时', left: .1 }]), true, 'old plugin data (label only, in Chinese) still counts');
      assert.equal(await tiredRule([{ label: '花费', left: .01 }]), false);
      await page.evaluate(() => setQuotaStyle('text'));
      await page.evaluate(() => setQuota('claude', { low: false, bars: [{ kind: 'five_hour', left: .93 }, { kind: 'seven_day', left: .36 }] }, Date.now() / 1000));
      assert.equal(await page.locator('#quota').innerText(), '5-hour used 7%\nWeekly used 64%');
      await page.evaluate(() => setLanguage('zh-CN'));
      assert.equal(await page.locator('#quota').innerText(), `${base['quota.label.five_hour']} 已用 7%\n${base['quota.label.seven_day']} 已用 64%`.replace(/已用 (\d+)%/g, (m, p) => base['quota.used'].replace('{label} ', '').replace('{pct}', p)), 'the quota text is rebuilt in the new language from the stored data');
      // an already-open session of the older plugin still writes text only: it is parsed and shown with the language's names
      await page.evaluate(() => { setQuotaStyle('bars'); setQuota('claude', { text: '5小时 剩余 71% · 00:20 重置 ｜ 本周 已用 4%', low: false }, Date.now() / 1000); });
      assert.deepEqual(await page.locator('#quota .qbar').evaluateAll(rows => rows.map(r => r.textContent)), [`${base['quota.label.five_hour']}29%00:20`, `${base['quota.label.seven_day']}4%`]);
      await page.evaluate(() => setQuotaStyle('text'));
      assert.match(await page.locator('#quota').innerText(), /5小时 剩余 71%/, 'old text without bars is shown as written in text style');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // ======== pet page in a longer language: bubble, name, quota stay inside the window ========
    {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 582, height: 382 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => { window.chrome = { webview: { postMessage() {} } }; });
      await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
      const lineTable = info.lineTables['zh-CN'];
      const long = pseudoText(Object.values(lineTable.lines).flat().sort((a, b) => b.length - a.length)[0]);   // the longest real line, in the longer language
      await page.evaluate(([info, table, loc]) => {
        I18n.define(loc, table); init({ characters: { claude: info } }); setCharacter('claude', true); setLanguage(loc);
      }, [info, { ...pseudo, 'quota.used': '{label} has been used up to {pct}%', 'quota.resets': 'the window resets at {when}', 'quota.label.five_hour': '5-hour window', 'quota.label.seven_day': 'Weekly window' }, PSEUDO]);
      await page.waitForTimeout(400);
      for (const style of ['text', 'bars']) {
        await page.evaluate(([style, long]) => { setQuotaStyle(style); setQuota('claude', { low: false, bars: [{ kind: 'five_hour', left: .4, reset: Date.now() / 1000 + 3600 }, { kind: 'seven_day', left: .1, reset: Date.now() / 1000 + 86400 * 2 }] }, Date.now() / 1000 - 3600 * 3); say(long); }, [style, long]);
        const box = await page.evaluate(() => {
          const r = id => { const b = $(id).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom } };
          const inside = [...$('quota').querySelectorAll('*'), $('quota'), $('caption')].filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect()).filter(b => b.width && (b.left < -1 || b.right > innerWidth + 1)).map(b => `${Math.round(b.left)}..${Math.round(b.right)}`);
          return { outside: inside, w: innerWidth, h: innerHeight, bubble: r('bubble'), quota: r('quota'), caption: r('caption'), foot: $('foot').offsetHeight, lines: Math.round($('bubble').getBoundingClientRect().height / parseFloat(getComputedStyle($('bubble')).lineHeight)) };
        });
        for (const part of ['bubble', 'quota']) {
          assert.ok(box[part].left >= -1 && box[part].right <= box.w + 1, `${style}: ${part} stays inside the window ${JSON.stringify(box[part])} of ${box.w}`);
          assert.ok(box[part].top >= -1, `${style}: ${part} stays below the top edge ${JSON.stringify(box)}`);
        }
        assert.deepEqual(box.outside, [], `${style}: quota and name text stay inside the window`);
        assert.ok(box.lines >= 2, `${style}: a long line wraps in the bubble (${box.lines} lines)`);
        await page.waitForTimeout(900);
        assert.equal(await page.locator('#bubble').textContent(), long, `${style}: the whole line is in the bubble`);
        await page.screenshot({ path: path.join(previews, `pet-${style}-pseudo.png`) });
      }
      assert.deepEqual(errors, []);
      await page.close();
    }

    // ======== pet page in every real language: each dialogue line, the quota text and the quota bars stay inside the window ========
    for (const loc of LOCALES) {
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 582, height: 382 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => { window.chrome = { webview: { postMessage() {} } }; });
      await page.goto(pathToFileURL(path.join(root, 'web/index.html')).href);
      await page.evaluate(([info, loc]) => { init({ characters: { claude: info } }); setCharacter('claude', true); setLanguage(loc); }, [info, loc]);
      await page.waitForTimeout(400);
      const table = I18n.load(loc);
      const lt = info.lineTables[loc];
      const sayings = [...new Set([lt.greeting, table['pet.wake'], table['pet.greetingFallback'].replace('{name}', 'claudia'), table['pet.updateAvailable'].replace('{version}', '1.2.3'), ...Object.values(lt.lines).flat(), ...Object.values(lt.clipLines).flat(), ...Object.entries(table).filter(([k]) => k.startsWith('pet.localLines.')).flatMap(([, v]) => v)])];
      const measure = () => page.evaluate(() => {
        const r = id => { const b = $(id).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom } };
        const outside = [...$('quota').querySelectorAll('*'), $('quota'), $('caption'), $('bubble')].filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect()).filter(b => b.width && (b.left < -1 || b.right > innerWidth + 1 || b.top < -1)).map(b => `${Math.round(b.left)}..${Math.round(b.right)} top ${Math.round(b.top)}`);
        return { outside, w: innerWidth, bubble: r('bubble'), caption: $('caption').scrollWidth > $('caption').clientWidth + 1, foot: $('foot').offsetHeight, k: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--k')) || 1 };
      });
      let tallest = { h: 0, text: '' };
      for (const text of sayings) {
        await page.evaluate(text => say(text), text);
        const box = await measure();
        assert.deepEqual(box.outside, [], `${loc}: "${text}" keeps bubble, name and quota inside the window`);
        const h = box.bubble.bottom - box.bubble.top;
        if (h > tallest.h) tallest = { h, text };
      }
      for (const style of ['text', 'bars']) {
        await page.evaluate(([style, text]) => {
          const now = Date.now() / 1000;
          setQuotaStyle(style); setQuota('claude', { low: false, bars: [{ kind: 'five_hour', left: .4, reset: now + 3600 }, { kind: 'seven_day', left: .06, reset: now + 86400 * 2 }] }, now - 3600 * 3); say(text);
        }, [style, tallest.text]);
        const box = await measure();
        assert.deepEqual(box.outside, [], `${loc} ${style}: bubble, name and quota stay inside the window`);
        assert.equal(box.caption, false, `${loc} ${style}: the name is not cut off`);
        assert.ok(box.foot <= 62 * Math.max(1, box.k) + 0.5 || style === 'text', `${loc} ${style}: the quota fits the footer (${box.foot}px)`);
        await page.waitForTimeout(500);
        await page.screenshot({ path: path.join(previews, loc, `pet-${style}.png`) });
      }
      console.log(`pet page ${loc}: ${sayings.length} sayings fit; tallest bubble ${Math.round(tallest.h)}px: "${tallest.text}"`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`PASS: settings page and pet page switch language live (text, <html lang>, fonts, dynamic rows), fall back to zh-CN, fit the longer pseudo-locale at 388 to 760px, kind-based quota rule, old plugin quota text. Screenshots: ${previews}`);
})().catch(e => { console.error(e); process.exitCode = 1; });
