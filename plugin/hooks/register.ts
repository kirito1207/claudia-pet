import type { EngineInterface, Register } from 'claude-code'

// Claudia × Claude Code
// 把会话里发生的事写成几个小文件，Claudia（桌宠）每 0.3 秒读一次：
//   claude-state.json     现在在干什么（听你说、思考、读文件、跑命令、完成、出错、等你回答……）
//   claude-session-*.json  每个会话独立写自己的状态
//   claude-quota.json     5 小时 / 每周额度（session.measure 推来的）
// claude-state.json 和 claude-session-*.json 另带两个字段：
//   focus      {state: focused|blurred|unknown, ts}   这个会话的窗口 / 标签页有没有焦点（引擎的 focus 状态），ts 是最后一次变化（秒）
//   subagents  [{id, pose, ts, done}]                 子代理各自的动作（最多 20 个）：工具开始 = 对应动作，工具返回 = thinking，结束 = happy 且 done
//                                                     done 的 5 秒后撤掉，2 分钟没动静的也撤掉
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

// 额度：各窗口显示「已用」百分比（照 Claude 自己的样子，2026-11-07 起；以前写剩余），只给用得最多的那个标重置时间；
// bars 给「额度条」样式用，里面照旧存剩余比例 left（网页按它算已用、钱袋档位）
type Limit = { kind: string; percentUsed: number; resetsAt?: string }
const LABEL: Record<string, string> = { five_hour: '5小时', seven_day: '本周', spend_limit: '花费' }
export function quotaOf(limits: Limit[]) {
  const shown = limits.filter(l => l.kind in LABEL)
  if (shown.length === 0) return null
  const top = shown.reduce((a, b) => (b.percentUsed > a.percentUsed ? b : a))
  const pad = (n: number) => String(n).padStart(2, '0')
  const parts = shown.map(l => {
    let piece = `${LABEL[l.kind]} 已用 ${Math.min(100, Math.max(0, Math.round(l.percentUsed)))}%`
    if (l === top && l.resetsAt) {
      const d = new Date(l.resetsAt)
      const soon = d.getTime() - Date.now() < 86_400_000
      piece += ` · ${soon ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}/${d.getDate()}`} 重置`
    }
    return piece
  })
  const bars = shown.map(l => ({
    label: LABEL[l.kind],
    left: Math.max(0, 100 - Math.round(l.percentUsed)) / 100,
    ...(l.resetsAt ? { reset: Math.round(new Date(l.resetsAt).getTime() / 1000) } : {}),
  }))
  return { text: parts.join(' ｜ '), low: top.percentUsed >= 90, bars }
}

// 空额度：网页按它不显示额度、不算紧张、不换钱袋档位
export const NO_QUOTA = { text: '', low: false, bars: [] as never[] }

const BIG_JOB_TOOLS = 8   // 一轮里用了这么多次工具，完成时「得意」一下

// 这个会话的状态文件里除了动作以外的部分。校验器要求 $ 只传给文件顶层声明的函数，所以这些操作都放在顶层，状态放进 Mirror 传进来
type Mirror = {
  focus: Focus
  subagents: Map<string, Omit<SubagentEntry, 'id'>>   // agentId → 最后一次动静；最久没动静的排最前
  last: { pose: string; event: string }                    // 这个会话最近一次写的动作，只改焦点 / 子代理时沿用
  reaper?: { cancel: () => void }                          // 只在有子代理小角色时才跑，没有了就自己停
}
const SUBAGENT_IDLE_S = 120, DONE_SHOWN_S = 5, MAX_SUBAGENTS = 20
const now = () => Date.now() / 1000
const newMirror = (): Mirror => ({ focus: { state: 'unknown', ts: now() }, subagents: new Map(), last: { pose: 'idle', event: 'SessionStart' } })
function prune(m: Mirror): void {
  const t = now()
  for (const [id, s] of m.subagents) if (s.done ? t - s.ts >= DONE_SHOWN_S : t - s.ts > SUBAGENT_IDLE_S) m.subagents.delete(id)
}
function liveSubagents(m: Mirror): number {
  prune(m)
  return [...m.subagents.values()].filter(s => !s.done).length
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
// done 的小角色 5 秒后撤、2 分钟没动静的撤：没有新事件时靠它定时刷新文件。第一个小角色出现时才开，撤光了就停，会话结束时也停
function ensureReaper($: EngineInterface, m: Mirror): void {
  if (m.reaper || m.subagents.size === 0) return
  try {
    m.reaper = $.clock.every(1000, () => {
      const before = m.subagents.size
      prune(m)
      if (m.subagents.size !== before) void touch($, m).catch(() => {})
      if (m.subagents.size === 0) stopReaper(m)
    })
  } catch {}
}
function put($: EngineInterface, m: Mirror, state: State): Promise<void> {
  m.last = { pose: state.pose, event: state.event }
  return setState($, state, viewOf(m))
}
// 动作没变、只有焦点或子代理变了：把这个会话的文件刷新一遍（ts 刷成现在，桌宠 600 秒的过期筛选才不会丢掉有焦点的会话）
function touch($: EngineInterface, m: Mirror): Promise<void> {
  return setState($, { ...m.last, tool: '', ts: now() }, viewOf(m), true)
}

export const register: Register = on => {
  let tools = 0
  // 子代理和主对话同时干活（2026-11-26 用户定）：派活以后主对话照常换动作（桌宠那边先播满派活的一圈）；
  // 主对话这一轮结束、子代理还在跑，就重新派活；子代理全结束、主对话也闲着，回待机（桌宠先演派活的收尾）。
  // 子代理的每一步只在主对话闲着时才写派活，不然主对话读文件、子代理又写派活，她会来回切。
  // 子代理 2 分钟没动静（没收到它的结束事件）就当它结束了
  // 子代理各自的动作另外写进 subagents 字段（桌宠按它画小角色），不受上面「主对话忙就不写派活」的限制：每次变化都写这个会话的文件（主对话忙时不等写完再放行）
  let mainBusy = false
  const m = newMirror()
  on('session.start', async ($, e, next) => {
    mainBusy = false; m.subagents.clear(); stopReaper(m)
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
    void ensurePet($).catch(() => {})
    tools = 0
    mainBusy = true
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
      if (!mainBusy) await put($, m, { pose: 'delegating', event: 'PreToolUse', tool: e.tool, ts: now() })
      else void touch($, m).catch(() => {})   // 以前这条路不写文件、直接放行：不等写完
      const r = await next(e)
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
      if (!mainBusy && liveSubagents(m) === 0) await put($, m, { pose: 'idle', event: 'SubagentsDone', tool: '', ts: now() })
      else void touch($, m).catch(() => {})   // 以前这条路不写文件、直接放行：不等写完
      return next(e)
    }
    const r = await next(e)
    const pose = e.reason === 'answer' ? (tools >= BIG_JOB_TOOLS ? 'proud' : 'happy') : e.reason === 'aborted' ? 'surprised' : 'oops'
    tools = 0
    mainBusy = false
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
      await put($, m, { pose: 'asking', event: 'Notification', tool: '', ts: now() })
      await notify($, 'waiting')
    }
    return next(e)
  })

  // 压缩上下文：只管主对话；手动 /compact 压完这一轮就结束了，得自己收尾
  on('session.compact', async ($, e, next) => {
    const shown = (e.trigger === 'manual' || e.trigger === 'auto') && !e.agentId
    if (shown) await put($, m, { pose: 'compact', event: 'PreCompact', tool: '', ts: now() })
    const r = await next(e)
    if (shown) await put($, m, e.trigger === 'manual'
      ? { pose: 'happy', event: 'Stop', tool: '', ts: now() }
      : { pose: 'thinking', event: 'PostCompact', tool: '', ts: now() })
    return r
  })

  on('session.measure', async ($, e, next) => {
    try {
      const q = quotaOf(e.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })))
      if (q) await write($, 'claude-quota.json', q)
    } catch {}
    return next(e)
  })
}
