// Loads plugin/hooks/register.ts (or the file given as argv[2]) with a fake engine `$` and checks the state files it writes:
// the focus field, the per-subagent poses, their removal timers, that the main pose is left alone,
// that the engine's agent list ($.agent.list) decides whether a subagent entry is alive, done or gone, and that without a usable list
// an entry with a tool call in flight stays while an idle one leaves after 120 s,
// that a subagent step or focus change during a busy main turn reaches next(e) without waiting for a write, that queued writes land in call order,
// and that the cleanup timer only runs while subagent entries exist and stops at session.end,
// and that session.state waiting raises the asking pose with one waiting notice and busy / idle bring the earlier pose back.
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
  const timers = [];   // fake $.clock.every / after: { at, every, fn }
  let focusValue = 'focused', sid = 'session-a';
  let writeGate = null;      // while set, every fs.write waits for it
  const sessionWrites = [];  // subagents of every write to the session file, in write order
  const idQueue = [];        // promises handed out by the next session.id() calls, in call order
  const $ = {
    env: { get: async key => key === 'USERPROFILE' ? 'TEST-HOME' : undefined },
    fs: { exists: async () => false, read: async p => { if (!files.has(p)) throw Error('missing'); return files.get(p); },
      write: async (p, s) => { if (writeGate) await writeGate.promise; assert.ok(s.length < 65536, `${p} too large`); files.set(p, s); if (p.endsWith('claude-session-session-a.json')) sessionWrites.push(JSON.parse(s).subagents.map(x => `${x.id}:${x.pose}${x.done ? ':done' : ''}`)); } },
    session: { id: async () => idQueue.length ? idQueue.shift() : sid, usage: async () => ({ rateLimits: [] }) },
    state: { get: async ref => { assert.deepEqual(ref, { plugin: 'engine', key: 'focus' }); return { value: focusValue, version: 1 }; } },
    clock: {
      every: (ms, fn) => { const t = { at: clock + ms, every: ms, fn }; timers.push(t); return { cancel: () => { t.dead = true; } }; },
      after: (ms, fn) => { const t = { at: clock + ms, fn }; timers.push(t); return { cancel: () => { t.dead = true; } }; },
    },
  };
  const liveTimers = () => timers.filter(t => !t.dead).length;
  const holdWrites = () => { let release; writeGate = { promise: new Promise(r => { release = r; }) }; return () => { writeGate = null; release(); }; };
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  const advance = async seconds => {
    for (let i = 0; i < seconds; i++) {
      clock += 1000;
      for (const t of timers) if (!t.dead && t.at <= clock) { t.fn(); if (t.every) t.at += t.every; else t.dead = true; }
      await flush();
    }
  };
  const send = async (name, e, inner = async e => ({ ...e, isError: false })) => { const r = await handlers[name]($, e, inner); await flush(); return r; };
  const read = name => JSON.parse(files.get(prefix + name));
  const session = () => read('claude-session-session-a.json');
  const main = () => read('claude-state.json');
  const subs = () => session().subagents.map(s => `${s.id}:${s.pose}${s.done ? ':done' : ''}`);

  // focus: read at session.start, written to both files
  await send('session.start', {});
  assert.equal(session().focus.state, 'focused'); assert.equal(main().focus.state, 'focused');
  assert.equal(session().focus.ts, clock / 1000);
  assert.deepEqual(session().subagents, []); assert.deepEqual(main().subagents, []);
  assert.equal(liveTimers(), 0, 'cleanup timer runs with no subagent entries');

  // focus change: session file refreshed with the same pose and event, claude-state.json only gains the field
  await advance(3);
  const mainBefore = main(), sessionBefore = session();
  await send('state.set', { value: 'blurred' });
  assert.equal(session().focus.state, 'blurred'); assert.equal(session().focus.ts, clock / 1000);
  assert.equal(session().pose, sessionBefore.pose); assert.equal(session().event, sessionBefore.event);
  assert.equal(session().ts, clock / 1000, 'session ts not refreshed on focus change');
  assert.deepEqual({ ...main(), focus: 0 }, { ...mainBefore, focus: 0 }, 'focus change touched claude-state.json beyond the field');
  assert.equal(main().focus.state, 'blurred');
  await send('state.set', { value: 'whatever' });
  assert.equal(session().focus.state, 'unknown');
  await send('state.set', { value: 'focused' });

  // claude-state.json owned by another session stays untouched by this session's focus change
  files.set(prefix + 'claude-state.json', JSON.stringify({ ...main(), sid: 'session-other', pose: 'reading' }));
  const other = files.get(prefix + 'claude-state.json');
  await send('state.set', { value: 'blurred' });
  assert.equal(files.get(prefix + 'claude-state.json'), other);
  await send('state.set', { value: 'focused' });

  // two writes issued back to back land in call order even when the first one's session id resolves last
  let resolveSlowId; idQueue.push(new Promise(r => { resolveSlowId = r; }));
  const passThrough = async e => e;
  const firstWrite = handlers['state.set']($, { value: 'blurred' }, passThrough);
  const secondWrite = handlers['state.set']($, { value: 'focused' }, passThrough);
  resolveSlowId(sid);
  await Promise.all([firstWrite, secondWrite]); await flush();
  assert.equal(session().focus.state, 'focused', 'a stale view overwrote the newer one');

  // subagent while main is busy: poses reading -> thinking -> happy(done); main pose unchanged, session file written every time
  await send('prompt.submit', {});
  assert.equal(main().pose, 'listening');
  const writesBefore = sessionWrites.length;
  await send('tool.call', { tool: 'Read', agentId: 'agent-1' });
  assert.deepEqual(sessionWrites.slice(writesBefore), [['agent-1:reading'], ['agent-1:thinking']], 'writes missing or out of order');
  assert.deepEqual(subs(), ['agent-1:thinking']);
  assert.equal(main().pose, 'listening', 'subagent call changed the main pose while main was busy');
  assert.equal(session().pose, 'listening');
  await send('tool.call', { tool: 'Bash', agentId: 'agent-1' });
  assert.deepEqual(sessionWrites.slice(-2), [['agent-1:running'], ['agent-1:thinking']]);
  await send('tool.call', { tool: 'Task', agentId: 'agent-2' });
  assert.deepEqual(subs(), ['agent-1:thinking', 'agent-2:thinking']);
  await send('turn.complete', { agentId: 'agent-1', reason: 'answer' });
  assert.deepEqual(subs(), ['agent-2:thinking', 'agent-1:happy:done']);
  assert.equal(main().pose, 'listening'); assert.equal(main().event, 'UserPromptSubmit');
  assert.equal(main().subagents.length, 2, 'claude-state.json missing the subagents field');

  // done entry leaves 5 s after done, the other stays
  await advance(4); assert.ok(subs().includes('agent-1:happy:done'));
  await advance(2); assert.deepEqual(subs(), ['agent-2:thinking']);

  // an entry nobody updates for 120 s leaves
  await advance(112); assert.deepEqual(subs(), ['agent-2:thinking']);
  await advance(10); assert.deepEqual(subs(), []);
  assert.equal(liveTimers(), 0, 'cleanup timer still ticks with no subagent entries');

  // main idle: the existing delegating / idle behavior stays, the last subagent shows happy until it leaves
  await send('turn.complete', { reason: 'answer' });
  assert.equal(main().pose, 'happy');
  await send('tool.call', { tool: 'Grep', agentId: 'agent-3' });
  assert.equal(main().pose, 'delegating'); assert.deepEqual(subs(), ['agent-3:thinking']);
  await send('turn.complete', { agentId: 'agent-3', reason: 'answer' });
  assert.equal(main().pose, 'idle'); assert.equal(main().event, 'SubagentsDone');
  assert.deepEqual(subs(), ['agent-3:happy:done']);
  await advance(6); assert.deepEqual(subs(), []);
  assert.equal(liveTimers(), 0, 'cleanup timer still ticks after the last entry left');

  // at most 20 entries, newest kept
  for (let i = 0; i < 25; i++) await send('tool.call', { tool: 'Read', agentId: `many-${i}` });
  assert.equal(session().subagents.length, 20);
  assert.equal(session().subagents.at(-1).id, 'many-24'); assert.equal(session().subagents[0].id, 'many-5');

  assert.equal(liveTimers(), 1, 'cleanup timer missing or duplicated while entries exist');

  // main busy: a subagent step, a subagent finish and a focus change reach next(e) without waiting for any write; the queued writes land afterwards
  await send('prompt.submit', {});
  const releaseWrites = holdWrites();
  let nextCalls = 0;
  const next = async e => { nextCalls++; return { ...e, isError: false }; };
  const returnsWithoutWrite = async (label, pending) => {
    let returned = false; pending.then(() => { returned = true; }, () => { returned = true; });
    await flush();
    assert.ok(returned, `${label} waited for a write before returning`);
  };
  await returnsWithoutWrite('subagent tool.call', handlers['tool.call']($, { tool: 'Read', agentId: 'busy-1' }, next));
  await returnsWithoutWrite('subagent turn.complete', handlers['turn.complete']($, { agentId: 'busy-1', reason: 'answer' }, next));
  await returnsWithoutWrite('focus state.set', handlers['state.set']($, { value: 'blurred' }, next));
  assert.equal(nextCalls, 3, 'next(e) not reached on every busy-main path');
  releaseWrites(); await flush();
  assert.equal(session().focus.state, 'blurred'); assert.ok(subs().includes('busy-1:happy:done'), 'queued writes never landed');

  // session.end stops the cleanup timer; the next subagent entry after a new session.start starts exactly one
  const ended = await send('session.end', {}, async e => ({ sessionId: 'x' }));
  assert.deepEqual(ended, { sessionId: 'x' }, 'session.end did not pass through to next(e)');
  assert.equal(liveTimers(), 0, 'cleanup timer survives session.end');
  await send('session.start', {}); assert.equal(liveTimers(), 0);
  await send('tool.call', { tool: 'Read', agentId: 'again-1' }); await send('tool.call', { tool: 'Read', agentId: 'again-2' });
  assert.equal(liveTimers(), 1);
  await send('session.end', {}); assert.equal(liveTimers(), 0);
  await send('session.end', {});   // no timer left: still fine

  // engine agent list decides: reconcile every 2 s against $.agent.list()
  const statuses = {};   // agentId -> status the fake list reports; an id missing here is absent from the list
  let listCalls = 0;
  $.agent = { list: async () => { listCalls++; return Object.entries(statuses).map(([id, status]) => ({ id, status })); } };
  await send('session.start', {});
  const ids = ['live-1', 'wait-1', 'pend-1', 'done-1', 'dead-1', 'idle-1', 'gone-1'];
  Object.assign(statuses, { 'live-1': 'running', 'wait-1': 'waiting', 'pend-1': 'pending', 'done-1': 'running', 'dead-1': 'running', 'idle-1': 'running', 'gone-1': 'running' });
  for (const id of ids) await send('tool.call', { tool: 'Read', agentId: id });
  assert.equal(liveTimers(), 1);
  await advance(2);
  assert.ok(listCalls >= 1, 'agent list never polled');
  assert.deepEqual(subs(), ids.map(id => `${id}:thinking`), 'running / waiting / pending entry not alive');
  Object.assign(statuses, { 'done-1': 'completed', 'dead-1': 'killed', 'idle-1': 'idle' }); delete statuses['gone-1'];   // gone-1 was listed before
  await advance(2);
  assert.deepEqual(subs(), ['live-1:thinking', 'wait-1:thinking', 'pend-1:thinking', 'done-1:happy:done', 'dead-1:happy:done', 'idle-1:happy:done'], 'completed / killed / idle not done, or listed-then-absent entry kept');
  await advance(3); assert.ok(subs().includes('done-1:happy:done'), 'done entry left before 5 s');
  await advance(4); assert.deepEqual(subs(), ['live-1:thinking', 'wait-1:thinking', 'pend-1:thinking'], 'done entries not removed after DONE_SHOWN_S');
  await advance(600); assert.deepEqual(subs(), ['live-1:thinking', 'wait-1:thinking', 'pend-1:thinking'], 'running agent with no events for 10 minutes was removed');
  statuses['live-1'] = 'failed'; delete statuses['wait-1'];
  await advance(2); assert.deepEqual(subs(), ['pend-1:thinking', 'live-1:happy:done'], 'failed not done, or listed-then-absent running entry kept');
  await advance(6); assert.deepEqual(subs(), ['pend-1:thinking']);
  delete statuses['pend-1']; await advance(2); assert.deepEqual(subs(), []);

  // the last subagent stopped without a turn.complete: main leaves delegating once; a busy main turn keeps its own pose
  await send('session.start', {});
  statuses['stop-1'] = 'running';
  await send('tool.call', { tool: 'Read', agentId: 'stop-1' });
  await advance(2); assert.equal(main().pose, 'delegating');
  statuses['stop-1'] = 'killed'; await advance(2);
  assert.deepEqual(subs(), ['stop-1:happy:done']);
  assert.equal(main().pose, 'idle'); assert.equal(main().event, 'SubagentsDone', 'main stayed delegating after the last subagent was killed');
  const doneTs = main().ts;
  await advance(8); assert.deepEqual(subs(), []); assert.equal(main().ts, doneTs, 'SubagentsDone written again after the transition');
  await send('prompt.submit', {});
  statuses['stop-2'] = 'running';
  await send('tool.call', { tool: 'Read', agentId: 'stop-2' });
  statuses['stop-2'] = 'killed'; await advance(2);
  assert.equal(main().pose, 'listening', 'a busy main turn lost its pose when the last subagent ended');
  await advance(8); delete statuses['stop-1']; delete statuses['stop-2'];
  assert.equal(liveTimers(), 0, 'cleanup timer still ticks after the last entry left');

  // no usable list (list() throws, no $.agent) or an id the list never names (workflow agents, engine forks): an entry with a tool call in flight stays, an idle one leaves after 120 s
  const withoutList = async label => {
    await send('session.start', {});
    let release; const gate = new Promise(r => { release = r; });
    const slow = handlers['tool.call']($, { tool: 'Bash', agentId: 'busy-tool' }, async e => { await gate; return { ...e, isError: false }; });
    await send('tool.call', { tool: 'Read', agentId: 'idle-one' });
    await advance(300);
    assert.deepEqual(subs(), ['busy-tool:running'], `${label}: in-flight entry removed, or idle entry kept`);
    release(); await slow; await flush();
    assert.deepEqual(subs(), ['busy-tool:thinking'], `${label}: finished tool not back to thinking`);
    await advance(110); assert.deepEqual(subs(), ['busy-tool:thinking'], `${label}: entry removed before 120 s idle`);
    await advance(15); assert.deepEqual(subs(), [], `${label}: idle entry kept past 120 s`);
    assert.equal(liveTimers(), 0);
  };
  for (const id of Object.keys(statuses)) delete statuses[id];
  await withoutList('list never names the id');
  $.agent = { list: async () => { throw Error('list failed'); } };
  await withoutList('list() throws');
  delete $.agent;
  await withoutList('no $.agent');

  // session.state: the engine's waiting status raises the asking pose (once, one waiting notice), busy puts the earlier pose back
  const waitingNotices = () => { try { return JSON.parse(files.get(prefix + 'claude-notify-session-a.json')).events.filter(n => n.kind === 'waiting').length; } catch { return 0; } };
  const state = async (status, waitingFor) => { const r = await send('session.state', { status, ...(waitingFor ? { waitingFor } : {}) }, async e => ({ status: e.status })); assert.deepEqual(r, { status }, 'session.state did not pass through to next(e)'); };
  const pending = (tool, agentId) => { let release; const gate = new Promise(r => { release = r; }); const done = handlers['tool.call']($, { tool, agentId }, async e => { await gate; return { ...e, isError: false }; }); return async () => { release(); await done; await flush(); }; };
  await send('session.start', {});
  await send('prompt.submit', {});
  const noticesBefore = waitingNotices();
  let finish = pending('Bash'); await flush();
  assert.equal(main().pose, 'running');
  await state('waiting', 'permission prompt');
  assert.equal(main().pose, 'asking'); assert.equal(session().pose, 'asking'); assert.equal(main().event, 'Notification');
  assert.equal(waitingNotices(), noticesBefore + 1, 'waiting did not raise exactly one waiting notice');
  await state('waiting', 'permission prompt');
  assert.equal(waitingNotices(), noticesBefore + 1, 'a repeated waiting state raised a second notice');
  await state('busy');
  assert.equal(main().pose, 'running'); assert.equal(main().event, 'PreToolUse'); assert.equal(main().tool, 'Bash');
  await finish();
  assert.equal(main().pose, 'thinking', 'tool return did not go back to thinking');
  // idle while the main turn is still running leaves the pose to turn.complete
  await state('waiting', 'permission prompt'); assert.equal(main().pose, 'asking');
  await state('idle'); assert.equal(main().pose, 'asking', 'idle changed the pose while the main turn was busy');
  await state('busy'); assert.equal(main().pose, 'thinking');
  // classic.Notification first, then session.state waiting: one notice, and busy still restores the earlier pose
  const noticesClassic = waitingNotices();
  finish = pending('Bash'); await flush();
  await send('classic.Notification', { notification_type: 'permission_prompt' }); assert.equal(main().pose, 'asking');
  await send('classic.Notification', { notification_type: 'permission_prompt' });
  await state('waiting', 'permission prompt');
  assert.equal(waitingNotices(), noticesClassic + 1, 'classic.Notification and session.state raised more than one notice');
  await state('busy'); assert.equal(main().pose, 'running', 'busy did not restore after a classic.Notification asking');
  await finish(); assert.equal(main().pose, 'thinking');
  // session.state first, then classic.Notification: still one notice
  const noticesReverse = waitingNotices();
  await state('waiting', 'permission prompt'); await send('classic.Notification', { notification_type: 'permission_prompt' });
  assert.equal(waitingNotices(), noticesReverse + 1, 'classic.Notification after session.state raised a second notice');
  await state('busy'); assert.equal(main().pose, 'thinking');
  // waiting and busy handled while the waiting write is still held: the pose ends restored, not asking
  finish = pending('Bash'); await flush();
  const releaseHeld = holdWrites();
  const heldWaiting = handlers['session.state']($, { status: 'waiting', waitingFor: 'permission prompt' }, async e => ({ status: e.status }));
  const heldBusy = handlers['session.state']($, { status: 'busy' }, async e => ({ status: e.status }));
  await flush(); releaseHeld(); await Promise.all([heldWaiting, heldBusy]); await flush();
  assert.equal(main().pose, 'running', 'busy handled during the asking write left the pet asking');
  await finish(); assert.equal(main().pose, 'thinking');
  // a waiting reason that is not a question for the person changes nothing
  await state('waiting', 'goal proposal'); assert.equal(main().pose, 'thinking');
  await state('busy');
  // AskUserQuestion already asked: no second notice, and busy does not overwrite its pose
  const noticesAsk = waitingNotices();
  finish = pending('AskUserQuestion'); await flush();
  assert.equal(main().pose, 'asking'); assert.equal(main().event, 'PreToolUse'); assert.equal(waitingNotices(), noticesAsk + 1);
  await state('waiting', 'input needed');
  assert.equal(waitingNotices(), noticesAsk + 1, 'AskUserQuestion and session.state both raised a notice');
  assert.equal(main().event, 'PreToolUse', 'session.state replaced the AskUserQuestion record');
  await state('busy'); assert.equal(main().pose, 'asking'); assert.equal(main().event, 'PreToolUse');
  await finish(); assert.equal(main().pose, 'thinking');
  // main idle (dialog opened between turns): idle brings back the resting pose, not the finished turn's celebration
  await send('turn.complete', { reason: 'answer' }); assert.equal(main().pose, 'happy');
  await state('waiting', 'dialog open'); assert.equal(main().pose, 'asking');
  await state('idle'); assert.equal(main().pose, 'idle', 'asking stayed after the dialog closed on an idle session');
  // asking raised while only a subagent works (main idle): busy goes back to delegating
  await send('tool.call', { tool: 'Grep', agentId: 'ask-sub' });
  assert.equal(main().pose, 'delegating');
  await state('waiting', 'sandbox request'); assert.equal(main().pose, 'asking');
  await state('busy'); assert.equal(main().pose, 'delegating', 'busy after asking did not return to delegating');

  // /compact: command.run owns the manual pose (compact while it runs, happy after, also when it throws); session.compact only the auto one
  await send('session.start', {});
  const during = async (name, e) => {
    let release; const gate = new Promise(r => { release = r; });
    const run = handlers[name]($, e, async x => { await gate; return { text: 'ok' }; });
    await flush(); const seen = { pose: main().pose, event: main().event };
    release(); await run; await flush();
    return seen;
  };
  assert.deepEqual(await during('command.run', { command: 'compact', args: '' }), { pose: 'compact', event: 'PreCompact' });
  assert.equal(main().pose, 'happy'); assert.equal(main().event, 'Stop');
  await send('prompt.submit', { command: { name: 'compact', args: '' } });   // a /compact the engine also raises prompt.submit for: no listening pose, main stays idle
  assert.equal(main().pose, 'happy', 'prompt.submit of /compact changed the pose');
  await send('tool.call', { tool: 'Grep', agentId: 'compact-sub' });
  assert.equal(main().pose, 'delegating', 'prompt.submit of /compact left the main turn busy');
  await send('session.start', {});
  await assert.rejects(handlers['command.run']($, { command: 'compact', args: '' }, async () => { throw Error('compact failed'); }), /compact failed/);
  await flush(); assert.equal(main().pose, 'happy', 'a failing /compact left the compact pose on');
  await send('session.start', {});
  assert.deepEqual(await during('session.compact', { trigger: 'auto' }), { pose: 'compact', event: 'PreCompact' });
  assert.equal(main().pose, 'thinking'); assert.equal(main().event, 'PostCompact');
  await send('session.start', {});
  const idleWrites = main().ts;
  await send('session.compact', { trigger: 'manual' }); await send('session.compact', { trigger: 'auto', agentId: 'sub' });
  assert.equal(main().pose, 'idle'); assert.equal(main().ts, idleWrites, 'manual or subagent session.compact wrote a pose');
  await send('session.end', {});

  Date.now = realNow;
  console.log('PASS: plugin state files carry focus and per-subagent poses, done entries expire, the engine agent list decides alive / done / gone, without it in-flight entries stay and idle ones leave after 120 s, main pose untouched, busy-main paths never wait on a write, cleanup timer only runs while entries exist, session.state waiting raises asking once and busy restores the earlier pose, /compact shows compact then happy through command.run and auto compaction shows compact then thinking');
})().catch(e => { Date.now = realNow; console.error(e); process.exitCode = 1; });
