// Loads plugin/hooks/register.ts (or the file given as argv[2]) with a fake engine `$` and checks the poses it writes:
// a subagent whose tool runs past 120 s still counts as working, and the engine's agent list decides when there is one;
// a session waiting on the person raises her hand with one notice, and she goes back to what she was doing;
// /compact shows its pose once, whichever event reports it, and always ends.
// Harness taken from sov1n14's test of the same name in PR #12.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { stripTypeScriptTypes } = require('node:module');

const prefix = 'TEST-HOME\\.claudia\\state\\';
const realNow = Date.now;
let clock = 1_800_000_000_000;   // fake ms; Date.now is replaced for the whole run
Date.now = () => clock;

(async () => {
  const file = process.argv[2] || path.join(__dirname, '../plugin/hooks/register.ts');
  const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'));
  const mod = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const { register } = mod;
  // quotaOf: structured bars (kind, left = 1 - used, reset in seconds), no text; the busiest window decides `low`
  const reset = '2027-01-15T08:00:00Z', resetSec = Date.parse(reset) / 1000;
  assert.deepEqual(mod.quotaOf([{ kind: 'five_hour', percentUsed: 7.4, resetsAt: reset }, { kind: 'seven_day', percentUsed: 64 }, { kind: 'other', percentUsed: 99 }]),
    { low: false, bars: [{ kind: 'five_hour', left: .93, reset: resetSec }, { kind: 'seven_day', left: .36 }] });
  assert.deepEqual(mod.quotaOf([{ kind: 'spend_limit', percentUsed: 100 }, { kind: 'five_hour', percentUsed: 90.4 }]), { low: true, bars: [{ kind: 'spend_limit', left: 0 }, { kind: 'five_hour', left: .1 }] });
  assert.equal(mod.quotaOf([]), null); assert.equal(mod.quotaOf([{ kind: 'other', percentUsed: 5 }]), null);
  assert.deepEqual(mod.NO_QUOTA, { low: false, bars: [] });
  const handlers = {};
  register((name, ...rest) => { handlers[name] = rest.at(-1); });

  const files = new Map();
  const $ = {
    env: { get: async key => key === 'USERPROFILE' ? 'TEST-HOME' : undefined },
    fs: { exists: async () => false, read: async p => { if (!files.has(p)) throw Error('missing'); return files.get(p); },
      write: async (p, s) => { files.set(p, s); } },
    session: { id: async () => 'session-a', usage: async () => ({ rateLimits: [] }) },
  };
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  const send = async (name, e, inner = async e => ({ ...e, isError: false })) => { const r = await handlers[name]($, e, inner); await flush(); return r; };
  const read = name => JSON.parse(files.get(prefix + name));
  const main = () => read('claude-state.json');
  // starts a tool call and leaves it running; the returned function lets it finish
  const pending = async (tool, agentId) => {
    let release; const gate = new Promise(r => { release = r; });
    const done = handlers['tool.call']($, { tool, agentId }, async e => { await gate; return { ...e, isError: false }; });
    await flush();
    return async () => { release(); await done; await flush(); };
  };

  // ---- subagents: who still counts as working ----
  const subagentRuns = async label => {
    await send('session.start', {}); await send('prompt.submit', {});
    const finish = await pending('Bash', 'slow');
    clock += 150_000;   // one tool call of 150 s, no event from the subagent meanwhile
    await send('turn.complete', { reason: 'answer' });
    assert.equal(main().pose, 'delegating', `${label}: a subagent inside a 150 s tool call was dropped`);
    assert.equal(main().after, 'happy');
    await send('turn.complete', { agentId: 'other' });   // another subagent ends; the slow one keeps her delegating
    assert.equal(main().pose, 'delegating', `${label}: went idle while a subagent still ran a tool`);
    await finish();
    await send('turn.complete', { agentId: 'slow' });
    assert.equal(main().pose, 'idle'); assert.equal(main().event, 'SubagentsDone');
  };
  await subagentRuns('no $.agent');
  $.agent = { list: async () => { throw Error('list failed'); } };
  await subagentRuns('list() throws');
  $.agent = { list: async () => [] };
  await subagentRuns('not in the list');

  // without a listed status, 120 s with no tool running still ends it, counted from the tool's return
  await send('session.start', {}); await send('prompt.submit', {});
  const finishTool = await pending('Bash', 'quiet'); clock += 150_000; await finishTool();
  clock += 100_000; await send('turn.complete', { reason: 'answer' });
  assert.equal(main().pose, 'delegating', 'dropped less than 120 s after its tool returned');
  await send('prompt.submit', {}); clock += 30_000; await send('turn.complete', { reason: 'answer' });
  assert.equal(main().pose, 'happy', 'a subagent silent for over 120 s still counted');
  // a tool call that throws does not leave it counted as running forever
  await send('session.start', {}); await send('prompt.submit', {});
  await assert.rejects(handlers['tool.call']($, { tool: 'Bash', agentId: 'broken' }, async () => { throw Error('tool failed'); }), /tool failed/);
  clock += 121_000; await send('turn.complete', { reason: 'answer' }); assert.equal(main().pose, 'happy');

  // a listed status wins over both the clock and a call that never returned
  for (const [status, pose] of [['pending', 'delegating'], ['running', 'delegating'], ['waiting', 'delegating'],
    ['idle', 'happy'], ['completed', 'happy'], ['failed', 'happy'], ['killed', 'happy']]) {
    $.agent = { list: async () => [{ id: 'listed', status }] };
    await send('session.start', {}); await send('prompt.submit', {});
    if (pose === 'delegating') { await send('tool.call', { tool: 'Read', agentId: 'listed' }); clock += 600_000; }
    else await pending('Bash', 'listed');
    await send('turn.complete', { reason: 'answer' });
    assert.equal(main().pose, pose, `status ${status}`);
  }
  delete $.agent;

  // ---- a long step: once a minute the session file says it is still running, without looking like a new action ----
  {
    let timers = [];
    $.clock = { after: () => ({ cancel() {} }), every: (ms, fn) => { const t = { ms, fn, cancel() { timers = timers.filter(x => x !== t); } }; timers.push(t); return t; } };
    const own = () => read('claude-session-session-a.json');
    const minute = async () => { clock += 60_000; for (const t of [...timers]) t.fn(); await flush(); };
    await send('session.start', {}); await send('prompt.submit', {}); assert.equal(timers.length, 0, 'nothing runs yet');
    const finish = await pending('Bash'); assert.equal(timers.length, 1); assert.equal(timers[0].ms, 60_000);
    const { ts } = own(), shared = files.get(prefix + 'claude-state.json');
    for (let i = 0; i < 12; i++) await minute();
    assert.equal(own().ts, ts, 'still running must not look like a new action'); assert.equal(own().alive, clock / 1000); assert.equal(own().pose, 'running');
    assert.equal(files.get(prefix + 'claude-state.json'), shared, 'the shared file belongs to real actions');
    await finish(); assert.equal(timers.length, 0, 'the timer went on after the tool');
    // the main turn is over, a subagent goes on inside one long tool
    const sub = await pending('Bash', 'long'); await send('turn.complete', { reason: 'answer' });
    const since = own().ts; await minute(); await minute(); await minute(); await minute();
    assert.equal(own().pose, 'delegating'); assert.equal(own().ts, since); assert.equal(own().alive, clock / 1000);
    await sub(); await send('turn.complete', { agentId: 'long' }); assert.equal(timers.length, 0); assert.equal(own().pose, 'idle');
    // a tool that fails, a new session: nothing keeps ticking
    await assert.rejects(handlers['tool.call']($, { tool: 'Bash' }, async () => { throw Error('tool failed'); }), /tool failed/); assert.equal(timers.length, 0);
    await pending('Bash'); await send('session.start', {}); assert.equal(timers.length, 0); assert.equal(own().alive, undefined);
    delete $.clock;
  }

  // ---- session.state: raise her hand once while it waits on the person, then go back ----
  const notices = () => { try { return read('claude-notify-session-a.json').events.filter(n => n.kind === 'waiting').length; } catch { return 0; } };
  const state = async (status, waitingFor) => assert.deepEqual(
    await send('session.state', { status, ...(waitingFor ? { waitingFor } : {}) }, async e => ({ status: e.status })), { status }, 'session.state was not passed on');
  await send('session.start', {}); await send('prompt.submit', {});
  let seen = notices(), finish = await pending('Bash');
  assert.equal(main().pose, 'running');
  await state('waiting', 'permission prompt');
  assert.equal(main().pose, 'asking'); assert.equal(read('claude-session-session-a.json').pose, 'asking');
  await state('waiting', 'permission prompt'); await send('classic.Notification', { notification_type: 'permission_prompt' });
  assert.equal(notices(), seen + 1, 'one prompt raised more than one notice');
  await state('idle'); assert.equal(main().pose, 'asking', 'idle ended the pose in the middle of a turn');
  await state('busy');
  assert.deepEqual([main().pose, main().event, main().tool], ['running', 'PreToolUse', 'Bash'], 'did not go back to the tool after the answer');
  await finish(); assert.equal(main().pose, 'thinking');
  // classic.Notification first: still one notice, and busy still goes back
  seen = notices(); finish = await pending('Bash');
  await send('classic.Notification', { notification_type: 'permission_prompt' }); await state('waiting', 'permission prompt');
  assert.equal(notices(), seen + 1); await state('busy'); assert.equal(main().pose, 'running');
  await finish();
  // busy arrives before the asking write has finished
  finish = await pending('Bash');
  await Promise.all([handlers['session.state']($, { status: 'waiting', waitingFor: 'permission prompt' }, async e => e), handlers['session.state']($, { status: 'busy' }, async e => e)]);
  await flush(); assert.equal(main().pose, 'running', 'left asking'); await finish();
  // AskUserQuestion raises its own: no second notice, and busy leaves it alone until it returns
  seen = notices(); finish = await pending('AskUserQuestion'); await state('waiting', 'input needed');
  assert.equal(notices(), seen + 1); await state('busy'); assert.equal(main().pose, 'asking');
  await finish(); assert.equal(main().pose, 'thinking');
  // not questions for the person
  seen = notices();
  for (const reason of ['goal proposal', 'worker request', 'dialog open']) { await state('waiting', reason); assert.equal(main().pose, 'thinking', reason); }
  assert.equal(notices(), seen);
  // only a subagent works: back to delegating; nothing works: back to idle
  await send('turn.complete', { reason: 'answer' }); await send('tool.call', { tool: 'Grep', agentId: 'sub' });
  await state('waiting', 'sandbox request'); assert.equal(main().pose, 'asking');
  await state('busy'); assert.equal(main().pose, 'delegating');
  await send('turn.complete', { agentId: 'sub' });
  await state('waiting', 'input needed'); await state('idle'); assert.equal(main().pose, 'idle');

  // ---- /compact: compact while it runs, happy after; the auto one goes back to thinking ----
  const poses = [];   // every pose written to claude-state.json
  const plainWrite = $.fs.write;
  $.fs.write = async (p, s) => { if (p.endsWith('claude-state.json')) poses.push(JSON.parse(s).pose); return plainWrite(p, s); };
  const during = async (name, e, inner = async e => e) => { poses.length = 0; await send(name, e, inner); return poses.join(' '); };
  await send('session.start', {});
  assert.equal(await during('command.run', { command: 'compact', args: '' }), 'compact happy');
  assert.equal(await during('command.run', { command: 'compact', args: '' }, async e => { await handlers['session.compact']($, { trigger: 'manual' }, async e => e); return e; }), 'compact happy', 'played twice when both events come');
  assert.equal(await during('session.compact', { trigger: 'manual' }), 'compact happy', 'session.compact alone no longer shows it');
  assert.equal(await during('session.compact', { trigger: 'auto' }), 'compact thinking');
  assert.equal(await during('session.compact', { trigger: 'auto', agentId: 'sub' }), '');
  assert.equal(await during('session.compact', { trigger: 'precompute' }), '');
  await assert.rejects(handlers['command.run']($, { command: 'compact', args: '' }, async () => { throw Error('compact failed'); }), /compact failed/);
  await flush(); assert.equal(main().pose, 'idle', 'a failed /compact must end the pose, and is nothing to be happy about');
  // the engine may raise prompt.submit for it as well: must not count as a running turn
  assert.equal(await during('prompt.submit', { command: { name: 'compact', args: '' } }), '');
  await send('tool.call', { tool: 'Grep', agentId: 'sub' }); assert.equal(main().pose, 'delegating', '/compact left the main turn busy');

  // ---- which session the person is looking at: the title for the desktop app, the window focus in a terminal ----
  {
    const own = () => read('claude-session-session-a.json');
    $.state = { get: async () => ({ value: 'unknown' }) };
    await send('classic.SessionStart', { session_title: undefined }); await send('session.start', {});
    assert.ok(!('title' in own()) && !('focus' in own()), 'a title or focus was made up');
    await send('classic.UserPromptSubmit', { session_title: '修登录页' }); await send('prompt.submit', {});
    assert.equal(own().title, '修登录页'); assert.equal(own().pose, 'listening');
    const ts = own().ts; clock += 5000;
    await send('state.set', { value: 'focused' });
    assert.deepEqual(own().focus, { state: 'focused', ts: clock / 1000 }); assert.equal(own().ts, ts, 'a focus change must not look like a new action');
    assert.equal(own().pose, 'listening'); assert.equal(own().title, '修登录页');
    // a title or focus change at the same moment as an action must not bring the old action back
    const slow = $.fs.write; let first = true;
    $.fs.write = async (p, s) => { if (first && p.includes('session-a')) { first = false; await new Promise(r => setImmediate(r)); } return slow(p, s); };
    handlers['state.set']($, { value: 'blurred' }, async e => e);
    const done = await pending('Read'); await flush();
    assert.equal(own().pose, 'reading'); assert.equal(own().focus.state, 'blurred'); await done();
    $.fs.write = slow;
    await send('state.set', { value: 'unknown' }); assert.ok(!('focus' in own()));
    assert.ok(!('title' in main()), 'the shared state file does not need the title');

    // a new session's first turn: Claude Code reports no title, so it is read from the end of the transcript
    const row = (type, key, t) => JSON.stringify({ type, [key]: t, sessionId: 'x' }) + '\n';
    assert.equal(mod.lastTitle(row('ai-title', 'aiTitle', 'auto') + row('custom-title', 'customTitle', '甲 "1"') + row('ai-title', 'aiTitle', 'auto 2')), '甲 "1"');
    assert.equal(mod.lastTitle('stom-title","customTitle":"half"}\n' + JSON.stringify({ type: 'user', text: row('custom-title', 'customTitle', 'quoted') }) + '\n{"type":"custom-title","customT'), undefined);
    let log = row('custom-title', 'customTitle', '测试甲'), reads = 0, path = 'T1';
    $.session.info = async () => ({ transcriptPath: path });
    $.fs.stat = async () => ({ size: Buffer.byteLength(log) });
    const readFile = $.fs.read;
    $.fs.read = async (p, o) => { if (p !== path) return readFile(p); reads++; return Buffer.from(log).subarray(o.offset, o.offset + o.length).toString(); };
    clock += 6000;
    await send('classic.SessionStart', { session_title: undefined }); await send('session.start', {});
    await send('classic.UserPromptSubmit', { session_title: undefined }); await send('prompt.submit', {});
    assert.ok(!('title' in own()));
    await send('tool.call', { tool: 'Read' }); assert.equal(own().title, '测试甲', 'a new session had no title in its first turn'); assert.equal(own().pose, 'thinking');
    await send('tool.call', { tool: 'Read' }); assert.equal(reads, 1, 'read again within 5 s');
    log += 'x'.repeat(3 << 20) + '\n' + row('custom-title', 'customTitle', '改了名'); clock += 6000;
    await send('tool.call', { tool: 'Read' }); assert.equal(own().title, '改了名'); assert.equal(reads, 2);
    clock += 6000; log += '{"type":"user"}\n'; await send('tool.call', { tool: 'Read' }); assert.equal(own().title, '改了名');
    await send('classic.UserPromptSubmit', { session_title: undefined }); assert.equal(own().title, '改了名', 'a prompt without a title cleared it');
    $.session.info = async () => { throw Error('no info'); }; clock += 6000;
    await send('tool.call', { tool: 'Read' }); assert.equal(own().title, '改了名'); assert.equal(own().pose, 'thinking');
    $.fs.read = readFile;
  }

  // ---- waiting on the person: only the answer lowers her hand ----
  {
    const own = () => read('claude-session-session-a.json');
    const both = () => [main().pose, own().pose];
    const waiting = () => send('session.state', { status: 'waiting', waitingFor: 'permission prompt' });
    await send('session.start', {}); await send('prompt.submit', {});
    // a parallel tool returns, and another one starts, while Bash waits for permission
    const readDone = await pending('Read'), bashDone = await pending('Bash');
    await waiting(); await send('classic.Notification', { notification_type: 'permission_prompt' });
    assert.deepEqual(both(), ['asking', 'asking']);
    await readDone(); assert.deepEqual(both(), ['asking', 'asking'], 'a parallel tool lowered her hand');
    const editDone = await pending('Edit'); assert.deepEqual(both(), ['asking', 'asking']);
    await send('session.state', { status: 'busy' }); assert.deepEqual(both(), ['writing', 'writing'], 'after the answer she does what goes on now');
    await editDone(); await bashDone();
    // a question, with a parallel tool; answered by the tool's own return, with or without session.state
    const askDone = await pending('AskUserQuestion'), grepDone = await pending('Grep');
    assert.equal(main().pose, 'asking'); await grepDone(); assert.equal(main().pose, 'asking');
    await askDone(); assert.equal(main().pose, 'thinking');
    // the main turn is over; one background subagent waits, another one works
    const one = await pending('Bash', 'one'), two = await pending('Read', 'two');
    await send('turn.complete', { reason: 'answer' }); assert.equal(main().pose, 'delegating');
    await waiting(); await two(); await (await pending('Grep', 'two'))();
    assert.equal(main().pose, 'asking', 'another subagent lowered her hand');
    await send('session.state', { status: 'busy' }); assert.equal(main().pose, 'delegating');
    await one(); await send('turn.complete', { agentId: 'one' }); await send('turn.complete', { agentId: 'two' }); assert.equal(main().pose, 'idle');
    // interrupted at the prompt: the end of the turn always lowers it
    await send('prompt.submit', {}); const cut = await pending('Bash'); await waiting();
    await send('turn.complete', { reason: 'aborted' }); assert.equal(main().pose, 'surprised'); await cut();
    // engines without session.state keep the old rule: the next action lowers it
    await send('prompt.submit', {}); await send('classic.Notification', { notification_type: 'permission_prompt' }); assert.equal(main().pose, 'asking');
    await send('tool.call', { tool: 'Read' }); assert.equal(main().pose, 'thinking');

    // a slow first write, or a slow session id, must not bring the older state back
    for (const slow of ['write', 'id']) {
      await send('prompt.submit', {}); const done = await pending('Bash');
      const { write } = $.fs, { id } = $.session; let release;
      const once = async () => { if (!release) await new Promise(r => { release = r; }); };
      if (slow === 'write') $.fs.write = async (p, s) => { if (p.endsWith('claude-state.json')) await once(); return write(p, s); };
      else $.session.id = async () => { await once(); return id(); };
      const first = waiting(); await flush(); const second = send('session.state', { status: 'busy' }); await flush();
      release(); await first; await second; await flush();
      $.fs.write = write; $.session.id = id;
      assert.deepEqual(both(), ['running', 'running'], `late ${slow}: her hand went up again after the answer`);
      await done();
    }
  }

  // ---- which program is started: the one next to the plugin, then the default place ----
  {
    const started = []; const get = $.env.get, exists = $.fs.exists;
    let there = [];
    $.env.get = async key => key === 'LOCALAPPDATA' ? 'L' : key === 'CLAUDIA_EXE' ? override : get(key);
    let override;
    $.fs.exists = async p => there.includes(p);
    $.process = { run: async a => { started.push(a[0]); } };
    const usual = 'L\\Programs\\claudia-pet\\claudia-pet.exe', mine = 'D:\\pets\\my claudia\\claudia-pet.exe';
    const go = async () => { clock += 120_000; await send('session.start', {}); return started.pop(); };
    $.plugin = { root: 'D:\\pets\\my claudia\\plugin' };
    there = [mine, usual]; assert.equal(await go(), mine, 'an older copy in the default place was started');
    there = [mine]; assert.equal(await go(), mine);
    there = [usual]; assert.equal(await go(), usual);
    there = []; assert.equal(await go(), undefined);
    override = 'X.exe'; there = ['X.exe', mine]; assert.equal(await go(), 'X.exe'); override = undefined;
    $.plugin = undefined; there = [usual]; assert.equal(await go(), usual);
    $.env.get = get; $.fs.exists = exists;
  }

  Date.now = realNow;
  console.log('PASS: plugin poses: a subagent in a long tool call keeps her delegating, the engine agent list decides when it has the subagent; a waiting session raises her hand once and goes back after the answer; /compact shows once and always ends');
})().catch(e => { Date.now = realNow; console.error(e); process.exitCode = 1; });
