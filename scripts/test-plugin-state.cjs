// Loads plugin/hooks/register.ts (or the file given as argv[2]) with a fake engine `$` and checks the state files it writes:
// the focus field, the per-subagent poses, their removal timers, and that the main pose is left alone.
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
  const { register } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const handlers = {};
  register((name, ...rest) => { handlers[name] = rest.at(-1); });

  const files = new Map();
  const timers = [];   // fake $.clock.every / after: { at, every, fn }
  let focusValue = 'focused', sid = 'session-a';
  const $ = {
    env: { get: async key => key === 'USERPROFILE' ? 'TEST-HOME' : undefined },
    fs: { exists: async () => false, read: async p => { if (!files.has(p)) throw Error('missing'); return files.get(p); },
      write: async (p, s) => { assert.ok(s.length < 65536, `${p} too large`); files.set(p, s); } },
    session: { id: async () => sid, usage: async () => ({ rateLimits: [] }) },
    state: { get: async ref => { assert.deepEqual(ref, { plugin: 'engine', key: 'focus' }); return { value: focusValue, version: 1 }; } },
    clock: {
      every: (ms, fn) => { const t = { at: clock + ms, every: ms, fn }; timers.push(t); return { cancel: () => { t.dead = true; } }; },
      after: (ms, fn) => { const t = { at: clock + ms, fn }; timers.push(t); return { cancel: () => { t.dead = true; } }; },
    },
  };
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

  // subagent while main is busy: poses reading -> thinking -> happy(done); main pose unchanged, session file written every time
  await send('prompt.submit', {});
  assert.equal(main().pose, 'listening');
  const seenInTool = [];
  await send('tool.call', { tool: 'Read', agentId: 'agent-1' }, async e => { seenInTool.push(subs()); return { ...e, isError: false }; });
  assert.deepEqual(seenInTool, [['agent-1:reading']]);
  assert.deepEqual(subs(), ['agent-1:thinking']);
  assert.equal(main().pose, 'listening', 'subagent call changed the main pose while main was busy');
  assert.equal(session().pose, 'listening');
  await send('tool.call', { tool: 'Bash', agentId: 'agent-1' }, async e => { seenInTool.push(subs()); return { ...e, isError: false }; });
  assert.deepEqual(seenInTool[1], ['agent-1:running']);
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

  // main idle: the existing delegating / idle behavior stays, the last subagent shows happy until it leaves
  await send('turn.complete', { reason: 'answer' });
  assert.equal(main().pose, 'happy');
  await send('tool.call', { tool: 'Grep', agentId: 'agent-3' });
  assert.equal(main().pose, 'delegating'); assert.deepEqual(subs(), ['agent-3:thinking']);
  await send('turn.complete', { agentId: 'agent-3', reason: 'answer' });
  assert.equal(main().pose, 'idle'); assert.equal(main().event, 'SubagentsDone');
  assert.deepEqual(subs(), ['agent-3:happy:done']);
  await advance(6); assert.deepEqual(subs(), []);

  // at most 20 entries, newest kept
  for (let i = 0; i < 25; i++) await send('tool.call', { tool: 'Read', agentId: `many-${i}` });
  assert.equal(session().subagents.length, 20);
  assert.equal(session().subagents.at(-1).id, 'many-24'); assert.equal(session().subagents[0].id, 'many-5');

  Date.now = realNow;
  console.log('PASS: plugin state files carry focus and per-subagent poses, done entries and idle entries expire, main pose untouched');
})().catch(e => { Date.now = realNow; console.error(e); process.exitCode = 1; });
