import type { EngineInterface, Register } from 'claude-code'

// Claudia × Claude Code
// 把会话里发生的事写成几个小文件，Claudia（桌宠）每 0.3 秒读一次：
//   claude-state.json     现在在干什么（听你说、思考、读文件、跑命令、完成、出错、等你回答……）
//   claude-session-*.json  每个会话独立写自己的状态
//   claude-quota.json     5 小时 / 每周额度（session.measure 推来的）
// claude-state.json 和 claude-session-*.json 另带两个字段：
//   focus      {state: focused|blurred|unknown, ts}   这个会话的窗口 / 标签页有没有焦点（引擎的 focus 状态），ts 是最后一次变化（秒）
//   subagents  [{id, pose, ts, done}]                 子代理各自的动作（最多 20 个）：工具开始 = 对应动作，工具返回 = thinking，结束 = happy 且 done
//                                                     done 的 5 秒后撤掉；还在不在跑以引擎记的子代理状态为准（见 reconcile），取不到状态时 2 分钟没动静的才撤
// 会话开始、你发消息时顺便看一眼桌宠在不在，不在就叫她出来（交给 claudia-pet.exe --ensure，见 app/src/Ensure.cs）。
// 只写本机的状态文件，不改 Claude 的行为，出错也不影响会话。改自 CrossPet 的 Claude Code mod（MIT）。

// Windows 有 USERPROFILE、用反斜杠；Linux 版（linux/）用 HOME 和斜杠。两边的桌宠读的都是 ~/.claudia/state
let dir: string | undefined
let sep = '\\'
async function stateDir($: EngineInterface): Promise<string | undefined> {
  if (dir) return dir
  const custom = await $.env.get('CLAUDIA_STATE_DIR')
  // 不放 AppData：Claude 商店版会把那里新建的文件重定向走（见 app/src/Store.cs）
  const profile = await $.env.get('USERPROFILE')
  const home = profile ? undefined : await $.env.get('HOME')
  if (!profile && home) sep = '/'
  dir = custom || (profile ? `${profile}\\.claudia\\state` : home ? `${home}/.claudia/state` : undefined)
  return dir
}
async function write($: EngineInterface, file: string, data: unknown): Promise<void> {
  const d = await stateDir($)
  if (!d) return
  await $.fs.write(`${d}${sep}${file}`, typeof data === 'string' ? data : JSON.stringify(data))
}

type State = { pose: string; event: string; tool: string; ts: number; after?: string; afterTs?: number }
type Focus = { state: 'focused' | 'blurred' | 'unknown'; ts: number }
type SubagentEntry = { id: string; pose: string; ts: number; done: boolean }
type View = { focus: Focus; subagents: SubagentEntry[] }   // 每次写状态文件都带上的两个字段
// 心跳：设置页显示「上次收到消息」（只分到「刚刚 / 几分钟前」）。原来每次写状态都先等它写完，一次工具调用前后各一次；
// 改成最多 30 秒写一次、不等它（谁先写谁后写都不影响，2026-11-27 Codex 复审）。动作状态照旧按顺序写完再继续：先后决定她演哪个动作
let seenAt = 0
function heartbeat($: EngineInterface): void {
  const now = Date.now()
  if (now - seenAt < 30000) return
  seenAt = now
  write($, 'seen-plugin', String(Math.floor(now / 1000))).catch(() => {})
}
// 写文件按先后排队：只加字段的那次要先读 claude-state.json 再写回，不排队的话会把同时写进去的新动作盖掉
let writeChain: Promise<unknown> = Promise.resolve()
const inOrder = (job: () => Promise<unknown>) => (writeChain = writeChain.then(job, job))
// 只给 claude-state.json 补 focus / subagents，动作不动；文件现在属于别的会话就不碰
async function tagState($: EngineInterface, sid: string, view: View): Promise<void> {
  const d = await stateDir($); if (!d) return
  const file = `${d}${sep}claude-state.json`
  const current = JSON.parse(await $.fs.read(file))
  if (current.sid === sid) await $.fs.write(file, JSON.stringify({ ...current, ...view }))
}
// sessionOnly：只更新这个会话自己的文件（焦点、子代理有变化），claude-state.json 只补字段
async function setState($: EngineInterface, state: State, view: View, sessionOnly = false): Promise<void> {
  try {
    heartbeat($)
    const { pose, event, ts } = state
    // 先排队、再在队伍里取会话 id：先取 id 再排队的话，同时进来的两次调用可能排反，旧画面盖掉新画面
    await inOrder(async () => {
      let sid = ''
      try { sid = await $.session.id() } catch {}
      return Promise.allSettled([
        sessionOnly ? tagState($, sid, view) : write($, 'claude-state.json', { ...state, sid, noticeV: 1, ...view }),
        sid && write($, `claude-session-${encodeURIComponent(sid)}.json`, { sid, pose, event, ts, ...view }),
      ])
    })
  } catch {}   // 写不了就算了：不能影响 Claude
}

function focusOf(value: unknown): Focus['state'] {
  return value === 'focused' || value === 'blurred' ? value : 'unknown'
}

// Durable per-session notifications avoid losing a short-lived state between pet polls.
let noticeSequence = 0
async function notify($: EngineInterface, kind: 'complete' | 'error' | 'waiting'): Promise<void> {
  try {
    const d = await stateDir($); if (!d) return
    let sid = 'default'; try { sid = await $.session.id() } catch {}
    const file = `${d}${sep}claude-notify-${encodeURIComponent(sid).slice(0, 100)}.json`
    let events: { id: string; kind: string; ts: number }[] = []
    try { events = JSON.parse(await $.fs.read(file)).events || [] } catch {}
    const ts = Date.now() / 1000
    events = events.filter(e => ts - e.ts < 120).slice(-31)
    events.push({ id: `${sid}:${Date.now()}:${++noticeSequence}`, kind, ts })
    await $.fs.write(file, JSON.stringify({ events }))
  } catch {} // Notification failure must never affect a Claude session.
}

// 叫她出来：claudia-pet.exe（Linux 是 ~/.local/bin/claudia-pet）--ensure 自己判断（已经在跑、你刚从菜单退出过就不开），并用独立进程打开，不会跟着这个会话一起被关掉。
// 一分钟内最多看一次；不等它跑完，失败也不影响 Claude
let lastEnsure = 0
async function ensurePet($: EngineInterface): Promise<void> {
  if (Date.now() - lastEnsure < 60_000) return
  lastEnsure = Date.now()
  const local = await $.env.get('LOCALAPPDATA')
  const home = local ? undefined : await $.env.get('HOME')
  const exe = (await $.env.get('CLAUDIA_EXE'))
    || (local ? `${local}\\Programs\\claudia-pet\\claudia-pet.exe` : home ? `${home}/.local/bin/claudia-pet` : '')
  if (!exe || !(await $.fs.exists(exe))) return
  await $.process.run([exe, '--ensure'], { timeoutMs: 10_000 })
}

function poseForTool(tool: string): string {
  const t = tool.toLowerCase()
  if (t === 'askuserquestion') return 'asking'  // 停下来问你问题、让你选
  if (/read|grep|glob|list|view|cat/.test(t)) return 'reading'
  if (/write|edit|patch|replace|create/.test(t)) return 'writing'
  if (/web|fetch|browse|search|http/.test(t)) return 'searching'
  if (/agent|task|subagent|delegate/.test(t)) return 'delegating'
  return 'running'
}

// 额度：只写数字和窗口种类（kind），文字由网页按界面语言拼（web/quota-bars.js）。
// 各窗口显示「已用」百分比（照 Claude 自己的样子），只给用得最多的那个标重置时间；bars 里存剩余比例 left（网页按它算已用、钱袋档位）和重置时刻 reset（秒）
type Limit = { kind: string; percentUsed: number; resetsAt?: string }
const KINDS = new Set(['five_hour', 'seven_day', 'spend_limit'])
export function quotaOf(limits: Limit[]) {
  const shown = limits.filter(l => KINDS.has(l.kind))
  if (shown.length === 0) return null
  const top = shown.reduce((a, b) => (b.percentUsed > a.percentUsed ? b : a))
  const bars = shown.map(l => ({
    kind: l.kind,
    left: Math.max(0, 100 - Math.round(l.percentUsed)) / 100,
    ...(l.resetsAt ? { reset: Math.round(new Date(l.resetsAt).getTime() / 1000) } : {}),
  }))
  return { low: top.percentUsed >= 90, bars }
}

// 空额度：网页按它不显示额度、不算紧张、不换钱袋档位
export const NO_QUOTA = { low: false, bars: [] as never[] }

// 引擎报「会话在等你」时哪几种算她该举手：目标提议、worker 请求不算
const ASKING_WAITS = new Set(['permission prompt', 'input needed', 'dialog open', 'sandbox request'])
const BIG_JOB_TOOLS = 8   // 一轮里用了这么多次工具，完成时「得意」一下

// 这个会话的状态文件里除了动作以外的部分。校验器要求 $ 只传给文件顶层声明的函数，所以这些操作都放在顶层，状态放进 Mirror 传进来
type Mirror = {
  focus: Focus
  subagents: Map<string, Omit<SubagentEntry, 'id'>>   // agentId → 最后一次动静；最久没动静的排最前
  last: { pose: string; event: string; tool: string }      // 这个会话最近一次写的动作，只改焦点 / 子代理时沿用
  asked?: { pose: string; event: string; tool: string }    // session.state 报「在等你」时写了 asking，这里存它之前的动作；写了别的动作就清掉
  mainBusy: boolean                                        // 主对话这一轮还在干活：子代理全结束时只有它闲着才回待机
  listed: Set<string>                                      // 名单里出现过的 agentId：只有这些才会因为名单里没有而撤掉（工作流的子代理、引擎自己的分叉不在名单里）
  busy: Map<string, number>                                // agentId → 还没返回的工具调用数；取不到引擎状态时，有工具在跑的不按「没动静」撤
  reaper?: { cancel: () => void }                          // 只在有子代理小角色时才跑，没有了就自己停
}
const SUBAGENT_IDLE_S = 120, DONE_SHOWN_S = 5, MAX_SUBAGENTS = 20, SUBAGENT_POLL_MS = 2000
const now = () => Date.now() / 1000
const newMirror = (): Mirror => ({ focus: { state: 'unknown', ts: now() }, mainBusy: false, subagents: new Map(), listed: new Set(), busy: new Map(), last: { pose: 'idle', event: 'SessionStart', tool: '' } })
function prune(m: Mirror): void {
  const t = now()
  for (const [id, s] of m.subagents) if (s.done ? t - s.ts >= DONE_SHOWN_S : t - s.ts > SUBAGENT_IDLE_S && !m.busy.get(id)) m.subagents.delete(id)
}
function addBusy(m: Mirror, id: string, delta: number): void {
  const n = (m.busy.get(id) ?? 0) + delta
  if (n > 0) m.busy.set(id, n); else m.busy.delete(id)
}
const aliveOf = (m: Mirror) => [...m.subagents.values()].filter(s => !s.done).length
function liveSubagents(m: Mirror): number {
  prune(m)
  return aliveOf(m)
}
function viewOf(m: Mirror): View {
  prune(m)
  return { focus: m.focus, subagents: [...m.subagents].map(([id, s]) => ({ id, ...s })) }
}
function mark(m: Mirror, id: string, pose: string, done = false): void {
  m.subagents.delete(id)   // 重新插入，让最久没动静的排最前
  m.subagents.set(id, { pose, ts: now(), done })
  while (m.subagents.size > MAX_SUBAGENTS) m.subagents.delete(m.subagents.keys().next().value as string)
}
function stopReaper(m: Mirror): void {
  try { m.reaper?.cancel() } catch {}
  m.reaper = undefined
}
// 对一遍引擎记的子代理状态（$.agent.list()），只看已经在小角色里的 id：pending / running / waiting 是还在干，刷新 ts；
// 别的状态（completed、failed、idle、killed）当结束，演 done；名单里出现过又没有了的撤掉（已经是 done 的留给 5 秒计时；从没出现过的走下面的兜底）。返回有没有变化。
// 取不到名单（没有 $.agent、list() 抛错）就抛出去，名单从没列过的 id 也一样：ts 不再刷新，prune 的 120 秒规则兜底（有工具在跑的不撤）
const RUNNING = new Set(['pending', 'running', 'waiting'])
async function reconcile($: EngineInterface, m: Mirror): Promise<boolean> {
  const ids = [...m.subagents.keys()]   // await 期间新来的 id 名单里可能还没有，不能当成不存在
  const status = new Map((await $.agent.list()).map(a => [a.id, a.status]))
  let changed = false
  for (const id of ids) {
    const s = m.subagents.get(id), st = status.get(id)
    if (!s) continue
    if (st !== undefined) m.listed.add(id)
    if (st === undefined) { if (!s.done && m.listed.has(id)) { m.subagents.delete(id); changed = true } }   // done 的照常演满 5 秒
    else if (RUNNING.has(st)) { if (!s.done) s.ts = now() }
    else if (!s.done) { mark(m, id, 'happy', true); changed = true }
  }
  return changed
}
async function pollSubagents($: EngineInterface, m: Mirror): Promise<void> {
  const before = m.subagents.size, aliveBefore = aliveOf(m)
  const changed = await reconcile($, m).catch(() => false)
  prune(m)
  // 最后一个子代理没经过 turn.complete 就结束了（被停掉）：和事件那条路一样让主角回待机，只在这一次变化时写
  if (aliveBefore > 0 && aliveOf(m) === 0 && !m.mainBusy) await put($, m, { pose: 'idle', event: 'SubagentsDone', tool: '', ts: now() })
  else if (changed || m.subagents.size !== before) await touch($, m)
  if (m.subagents.size === 0) stopReaper(m)
}
// 定时对状态、撤 done 的小角色（5 秒后）：没有新事件时靠它刷新文件。第一个小角色出现时才开，撤光了就停，会话结束时也停
function ensureReaper($: EngineInterface, m: Mirror): void {
  if (m.reaper || m.subagents.size === 0) return
  try {
    m.reaper = $.clock.every(SUBAGENT_POLL_MS, () => { void pollSubagents($, m).catch(() => {}) })
  } catch {}
}
function put($: EngineInterface, m: Mirror, state: State): Promise<void> {
  m.last = { pose: state.pose, event: state.event, tool: state.tool }
  m.asked = undefined
  return setState($, state, viewOf(m))
}
// 举手：已经在 asking 就不重复演、不重复发通知；这里写的那次把举手之前的动作存进 m.asked，供 session.state 变忙 / 变闲时恢复
async function askNow($: EngineInterface, m: Mirror): Promise<void> {
  if (m.last.pose === 'asking') return
  const before = { ...m.last }
  const written = put($, m, { pose: 'asking', event: 'Notification', tool: '', ts: now() })   // put 清 m.asked 是同步的
  m.asked = before   // 紧跟着同步设上，不等写完：写的时候同时来的 busy 才找得到要恢复的动作
  await written
  await notify($, 'waiting')
}
// 压缩：压的时候演 compact，压完手动的演开心（压缩命令自己不再有下一轮收尾）、自动的回思考；run 抛错也要收尾
async function compactPose<T>($: EngineInterface, m: Mirror, isManual: boolean, run: () => Promise<T>): Promise<T> {
  await put($, m, { pose: 'compact', event: 'PreCompact', tool: '', ts: now() })
  try { return await run() } finally {
    await put($, m, isManual
      ? { pose: 'happy', event: 'Stop', tool: '', ts: now() }
      : { pose: 'thinking', event: 'PostCompact', tool: '', ts: now() })
  }
}
// 动作没变、只有焦点或子代理变了：把这个会话的文件刷新一遍（ts 刷成现在，桌宠 600 秒的过期筛选才不会丢掉有焦点的会话）
function touch($: EngineInterface, m: Mirror): Promise<void> {
  return setState($, { ...m.last, tool: '', ts: now() }, viewOf(m), true)
}

export const register: Register = on => {
  let tools = 0
  // 子代理和主对话同时干活（2026-11-26 用户定）：派活以后主对话照常换动作；
  // 主对话这一轮结束、子代理还在跑，就重新派活；子代理全结束、主对话也闲着，回待机。桌宠把派活演成「忙碌」（子代理是两侧的小角色）。
  // 子代理的每一步只在主对话闲着时才写派活，不然主对话读文件、子代理又写派活，她会来回切。
  // 子代理还在不在跑，以引擎记的状态为准（reconcile 每 2 秒对一次）；取不到状态时，2 分钟没动静、也没有工具在跑的就当它结束了
  // 子代理各自的动作另外写进 subagents 字段（桌宠按它画小角色），不受上面「主对话忙就不写派活」的限制：每次变化都写这个会话的文件（主对话忙时不等写完再放行）
  const m = newMirror()
  on('session.start', async ($, e, next) => {
    m.mainBusy = false; m.subagents.clear(); m.busy.clear(); m.listed.clear(); stopReaper(m)
    try { m.focus = { state: focusOf((await $.state.get({ plugin: 'engine', key: 'focus' })).value), ts: now() } } catch {}
    void ensurePet($).catch(() => {})
    await put($, m, { pose: 'idle', event: 'SessionStart', tool: '', ts: now() })
    // 这次会话 Claude Code 一个认得的额度都没报（换成别的模型 / 别家接口时就是这样）：写一份空额度把旧数字清掉，
    // 不然桌宠会一直挂着上次官方账号的数（2026-11-15）。只有 usage() 真的拿到了结果才清，读不到（抛错）就不动
    try {
      const q = quotaOf((await $.session.usage()).rateLimits ?? [])
      await write($, 'claude-quota.json', q ?? NO_QUOTA)
    } catch {}
    return next(e)
  })

  // 窗口 / 标签页的焦点变了（引擎按会话各自报）：原样记下，防抖由桌宠做。只刷新这个会话的文件，不动主对话的动作
  on('state.set', { plugin: 'engine', key: 'focus' }, async ($, e, next) => {
    m.focus = { state: focusOf(e.value), ts: now() }
    void touch($, m).catch(() => {})   // 不等写完再放行：写文件按顺序排队，不会乱
    return next(e)
  })

  // 会话结束（含这个外挂被关掉）：停掉清理定时器
  on('session.end', async ($, e, next) => {
    stopReaper(m)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'compact') return next(e)   // /compact 由 command.run 管动作；它没有后面的 turn.complete，这里设 mainBusy 会一直忙下去
    void ensurePet($).catch(() => {})
    tools = 0
    m.mainBusy = true
    await put($, m, { pose: 'listening', event: 'UserPromptSubmit', tool: '', ts: now() })
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // 子代理自己的工具调用：主对话还在等它，她继续派活，不跟着它的每一步换成看书、干活（换来换去会闪），
    // 也不算进「一轮用了多少次工具」。子代理在后台跑时主对话的 Agent 调用马上就返回，靠这里把派活续上（2026-11-24）
    if (e.agentId) {
      const id = String(e.agentId)
      mark(m, id, poseForTool(e.tool))
      ensureReaper($, m)
      if (!m.mainBusy) await put($, m, { pose: 'delegating', event: 'PreToolUse', tool: e.tool, ts: now() })
      else void touch($, m).catch(() => {})   // 以前这条路不写文件、直接放行：不等写完
      addBusy(m, id, 1)
      let r
      try { r = await next(e) } finally { addBusy(m, id, -1) }
      if (m.subagents.get(id)?.done === false) {   // 这一步做完、下一步还没开始：想事情（不等这次写完再放行）
        mark(m, id, 'thinking')
        void touch($, m).catch(() => {})
      }
      return r
    }
    tools += 1
    if (e.tool.toLowerCase() === 'askuserquestion') await notify($, 'waiting')
    await put($, m, { pose: poseForTool(e.tool), event: 'PreToolUse', tool: e.tool, ts: now() })
    const r = await next(e)
    const failed = 'deny' in r && r.deny !== undefined ? true : r.isError === true
    await put($, m, { pose: failed ? 'oops' : 'thinking', event: 'PostToolUse', tool: e.tool, ts: now() })
    return r
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {   // 子代理做完：不庆祝、不发「完成」通知，主对话接着干；最后一个做完、主对话也闲着，回待机
      mark(m, String(e.agentId), 'happy', true)
      ensureReaper($, m)
      if (!m.mainBusy && liveSubagents(m) === 0) await put($, m, { pose: 'idle', event: 'SubagentsDone', tool: '', ts: now() })
      else void touch($, m).catch(() => {})   // 以前这条路不写文件、直接放行：不等写完
      return next(e)
    }
    const r = await next(e)
    const pose = e.reason === 'answer' ? (tools >= BIG_JOB_TOOLS ? 'proud' : 'happy') : e.reason === 'aborted' ? 'surprised' : 'oops'
    tools = 0
    m.mainBusy = false
    if (liveSubagents(m) > 0) {   // 主对话这一轮完了、子代理还在跑：先演完成（after），再重新派活
      const ts = now()
      await put($, m, { pose: 'delegating', event: 'Stop', tool: '', ts, after: pose, afterTs: ts })
    } else await put($, m, { pose, event: 'Stop', tool: '', ts: now() })
    if (e.reason === 'answer') await notify($, 'complete')
    else if (e.reason !== 'aborted') await notify($, 'error')
    return r
  })

  // 要你授权 / MCP 要你填表：只认真的弹到你面前的那一刻
  on('classic.Notification', async ($, e, next) => {
    const kind = String(e.notification_type ?? '').toLowerCase()
    if (kind === 'permission_prompt' || kind === 'elicitation_dialog') {
      await askNow($, m)
    }
    return next(e)
  })

  // 引擎自己记的会话状态：在等你（权限确认、选项、对话框、沙箱请求）就举手，不再等 classic.Notification（内置安全外挂会跳过 classic 事件，实测权限确认弹出时她还演着「执行」）。
  // 只观察不拦：已经在 asking（AskUserQuestion 那条路、classic.Notification）就不重复演、不重复发通知。
  // 恢复：只恢复这里写的那次 asking（m.asked 还在）。再忙起来：主对话在干活就回到举手之前的动作，不然回待机 / 派活；
  // 变闲了：只有主对话不在干活才恢复，主对话这一轮还没完的话由 turn.complete 收尾
  on('session.state', async ($, e, next) => {
    if (e.status === 'waiting') {
      if (ASKING_WAITS.has(e.waitingFor ?? '')) await askNow($, m)
    } else if (m.asked && (e.status === 'busy' || !m.mainBusy)) {
      const back = m.mainBusy ? m.asked : { pose: liveSubagents(m) > 0 ? 'delegating' : 'idle', event: 'Stop', tool: '' }
      await put($, m, { ...back, ts: now() })
    }
    return next(e)
  })

  // 压缩上下文：只管主对话。手动 /compact 压完这一轮就结束了，得自己收尾；内置安全外挂会跳过它的 session.compact，
  // 所以手动的认 command.run（没被跳过），session.compact 只管自动压缩（自动压缩的信号取不到，仍演「思考」，压的时候演 compact）
  on('command.run', { command: 'compact' }, ($, e, next) => compactPose($, m, true, () => next(e)))
  on('session.compact', async ($, e, next) => {
    if (e.trigger !== 'auto' || e.agentId) return next(e)
    return compactPose($, m, false, () => next(e))
  })

  on('session.measure', async ($, e, next) => {
    try {
      const q = quotaOf(e.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })))
      if (q) await write($, 'claude-quota.json', q)
    } catch {}
    return next(e)
  })
}
