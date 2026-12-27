import type { EngineInterface, Register } from 'claude-code'

// Claudia × Claude Code
// 把会话里发生的事写成几个小文件，Claudia（桌宠）每 0.3 秒读一次：
//   claude-state.json     现在在干什么（听你说、思考、读文件、跑命令、完成、出错、等你回答……）
//   claude-session-*.json  每个会话独立写自己的状态；另带会话标题、终端窗口有没有焦点，桌宠靠它们认出你正在看哪个会话
//   claude-quota.json     5 小时 / 每周额度（session.measure 推来的）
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
// 心跳：设置页显示「上次收到消息」（只分到「刚刚 / 几分钟前」）。原来每次写状态都先等它写完，一次工具调用前后各一次；
// 改成最多 30 秒写一次、不等它（谁先写谁后写都不影响，2026-11-27 Codex 复审）。动作状态照旧按顺序写完再继续：先后决定她演哪个动作
let seenAt = 0
function heartbeat($: EngineInterface): void {
  const now = Date.now()
  if (now - seenAt < 30000) return
  seenAt = now
  write($, 'seen-plugin', String(Math.floor(now / 1000))).catch(() => {})
}
// 桌宠认「你正在看哪个会话」用的：title 和 Claude 桌面端窗口标题对（桌面端、Orca 里引擎不知道窗口焦点）；
// focus 是终端版的窗口焦点（引擎的 focus，知道时才写），ts 是最后一次变化（秒）。认终端焦点的办法来自 sov1n14 的 PR #12
type View = { title?: string; focus?: { state: 'focused' | 'blurred'; ts: number } }
// 状态文件排队写，轮到时写当时最新的：先发生的事写得慢，也不会把后来的动作盖回去。
// claude-state.json 是所有会话共用的，只在这个会话的动作真的变了时写；只变 title / focus 时只写会话自己的文件
function flush($: EngineInterface, m: Mirror): Promise<void> {
  m.writing = m.writing.then(async () => {
    let sid = ''
    try { sid = await $.session.id() } catch {}
    const shared = m.unshared; m.unshared = undefined
    await Promise.allSettled([
      shared && write($, 'claude-state.json', { ...shared, sid, noticeV: 1 }),
      sid && write($, `claude-session-${encodeURIComponent(sid)}.json`, { sid, ...m.session, ...(m.alive ? { alive: m.alive } : {}), ...m.view }),
    ])
  }).catch(() => {})   // 写不了就算了：不能影响 Claude
  return m.writing
}
function setView($: EngineInterface, m: Mirror, view: View): Promise<void> {
  m.view = view
  return m.session ? flush($, m) : Promise.resolve()
}
function setTitle($: EngineInterface, m: Mirror, title: string | undefined): Promise<void> {
  return title === m.view.title ? Promise.resolve() : setView($, m, { ...m.view, title })
}
// 新会话第一轮里 Claude Code 不报会话名字（要等下一次发消息），但它一开始就写在会话记录里，改名时也会再写一行：
// 干活时顺便看记录末尾新增的那一段，取最后一个名字。最多 5 秒看一次、一次最多 1 MiB，不等它
const TITLE_TAIL = 1 << 20
export function lastTitle(text: string): string | undefined {
  let custom: string | undefined, auto: string | undefined
  for (const line of text.match(/^\{"type":"(?:custom|ai)-title",.*$/gm) ?? [])
    try { const r = JSON.parse(line); custom = r.customTitle || custom; auto = r.aiTitle || auto } catch {}   // 只读到半行的跳过
  return custom ?? auto
}
async function findTitle($: EngineInterface, m: Mirror): Promise<void> {
  const ms = Date.now()
  if (ms - m.scan.ms < 5000) return
  m.scan.ms = ms
  try {
    const path = (await $.session.info()).transcriptPath
    if (!path) return
    if (path !== m.scan.path) { m.scan.path = path; m.scan.at = 0 }
    const { size } = await $.fs.stat(path)
    const offset = Math.max(0, size - TITLE_TAIL, m.scan.at - 4096)   // 往回多看一点：上次可能只读到半行
    const title = lastTitle(await $.fs.read(path, { offset, length: Math.min(TITLE_TAIL, Math.max(0, size - offset)) }))
    m.scan.at = size
    if (title) await setTitle($, m, title)
  } catch {}
}
function setFocus($: EngineInterface, m: Mirror, value: unknown): Promise<void> {
  const focus = value === 'focused' || value === 'blurred' ? { state: value, ts: now() } as const : undefined
  return focus?.state === m.view.focus?.state ? Promise.resolve() : setView($, m, { ...m.view, focus })
}
function setState($: EngineInterface, m: Mirror, state: State): Promise<void> {
  heartbeat($)
  m.unshared = state
  m.session = { pose: state.pose, event: state.event, ts: state.ts }
  return flush($, m)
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
  // 插件就在程序目录里：先叫旁边那个（解压到哪个文件夹都行），没有再找默认位置
  let beside = ''
  try { if (local) beside = $.plugin.root.replace(/[\\/]+[^\\/]+[\\/]*$/, '\\claudia-pet.exe') } catch {}
  const exe = (await $.env.get('CLAUDIA_EXE'))
    || (beside && await $.fs.exists(beside).catch(() => false) ? beside : '')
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

const BIG_JOB_TOOLS = 8   // 一轮里用了这么多次工具，完成时「得意」一下
const now = () => Date.now() / 1000

// 这个会话里要跨事件记住的东西。校验器要求 $ 只传给文件顶层声明的函数，所以用到 $ 的操作放在顶层，状态从这里传进去
type Shown = { pose: string; event: string; tool: string }
type Mirror = {
  last: Shown                      // 这个会话最近一次写的动作
  asked?: Shown                    // 因为在等你而举手时，答完该回到的动作：举手之前的，或等的时候别的工具带来的
  mainBusy: boolean                // 主对话这一轮还在干活
  compacting: boolean              // 手动 /compact 正在压（command.run 那条路在演）
  subagents: Map<string, number>   // agentId → 最后一次动静（秒）
  running: Map<string, number>     // agentId → 还没返回的工具调用数
  view: View
  scan: { path: string; at: number; ms: number }   // 会话记录看到哪了（找名字用）
  session?: { pose: string; event: string; ts: number }   // 会话文件里现在该是什么动作
  alive?: number                   // 最后一次确认工具 / 子代理还在跑（秒），见 stillRunning
  beat?: { cancel: () => void }
  tools: number                    // 主对话还没返回的工具调用数
  unshared?: State                 // 还没写进 claude-state.json 的动作
  writing: Promise<void>
  waiting: boolean                 // 引擎说正在等你授权 / 填写（session.state），它说不等了才算完
  questions: number                // 还没回答的 AskUserQuestion
}
// session.state 说「在等你」时，哪几种算她该举手。目标提议、worker 请求不算；「dialog open」没有说明包不包括你自己打开的面板，
// 算进来可能会误弹「需要你确认」，也不算
const ASKING_WAITS = new Set(['permission prompt', 'input needed', 'sandbox request'])
const SUBAGENT_IDLE_S = 120
const SUBAGENT_ALIVE = new Set(['pending', 'running', 'waiting'])

function addRunning(m: Mirror, id: string, delta: number): void {
  const n = (m.running.get(id) ?? 0) + delta
  if (n > 0) m.running.set(id, n); else m.running.delete(id)
}
// 还在跑的子代理有几个。以引擎记的状态为准（$.agent.list()）；引擎没列出来的（工作流的子代理、取不到名单），
// 2 分钟没动静、也没有工具在跑的才当它结束了。以前只看「2 分钟没动静」，而动静只在工具开始时记，一次跑超过 2 分钟的工具就会被当成结束（PR #12）
async function liveSubagents($: EngineInterface, m: Mirror): Promise<number> {
  if (m.subagents.size === 0) return 0
  let status = new Map<string, string>()
  try { status = new Map((await $.agent.list()).map(a => [a.id, a.status])) } catch {}
  const t = now()
  for (const [id, ts] of m.subagents) {
    const st = status.get(id)
    const alive = st !== undefined ? SUBAGENT_ALIVE.has(st) : t - ts <= SUBAGENT_IDLE_S || m.running.has(id)
    if (!alive) m.subagents.delete(id)
  }
  return m.subagents.size
}

// 一步跑很久、中间没有新动作时（子代理的一条长命令、主对话的长编译），每分钟在会话自己的文件里记一次「还在跑」（alive）。
// 桌宠 3 分钟没消息会当成卡住、回待机，有它就接着演。不改动作和 ts：不算新动作，不抢别的会话。Claude 没了，计时器也没了，桌宠照旧兜底
const BEAT_MS = 60_000
function beat($: EngineInterface, m: Mirror): void {
  if (m.beat) return
  try { m.beat = $.clock.every(BEAT_MS, () => { void stillRunning($, m).catch(() => {}) }) } catch {}
}
function endBeat(m: Mirror): void {
  if (m.tools > 0 || m.subagents.size > 0) return
  m.beat?.cancel()
  m.beat = undefined
}
async function stillRunning($: EngineInterface, m: Mirror): Promise<void> {
  await liveSubagents($, m)
  endBeat(m)
  if (!m.beat || !m.session) return
  heartbeat($)
  m.alive = now()
  await flush($, m)
}

// 正等着你的时候，同时在跑的别的工具、子代理的动作只记下，不把举着的手放下；答完再演
function put($: EngineInterface, m: Mirror, state: State): Promise<void> {
  if ((m.waiting || m.questions > 0) && state.pose !== 'asking') { m.asked = { pose: state.pose, event: state.event, tool: state.tool }; return Promise.resolve() }
  m.last = { pose: state.pose, event: state.event, tool: state.tool }
  m.asked = undefined
  return setState($, m, state)
}
// 举手：已经举着（AskUserQuestion，或另一个事件先到了）就不重复演、不重复发通知
async function ask($: EngineInterface, m: Mirror): Promise<void> {
  if (m.last.pose === 'asking') return
  const before = m.last
  const written = put($, m, { pose: 'asking', event: 'Notification', tool: '', ts: now() })
  m.asked = before   // 不等写完就记下：写的时候「又忙起来」可能已经到了
  await written
  await notify($, 'waiting')
}

// 压缩上下文：压的时候演「整理记忆」。手动的压完这一轮就结束了，自己收尾；自动的压完接着干活。压缩出错也要收尾
async function compactPose<T>($: EngineInterface, m: Mirror, manual: boolean, run: () => Promise<T>): Promise<T> {
  await put($, m, { pose: 'compact', event: 'PreCompact', tool: '', ts: now() })
  let ok = false
  try { const r = await run(); ok = true; return r } finally {
    await put($, m, manual
      ? { pose: ok ? 'happy' : 'idle', event: 'Stop', tool: '', ts: now() }
      : { pose: 'thinking', event: 'PostCompact', tool: '', ts: now() })
  }
}

export const register: Register = on => {
  let tools = 0
  // 子代理和主对话同时干活（2026-11-26 用户定）：派活以后主对话照常换动作（桌宠那边先播满派活的一圈）；
  // 主对话这一轮结束、子代理还在跑，就重新派活；子代理全结束、主对话也闲着，回待机（桌宠先演派活的收尾）。
  // 子代理的每一步只在主对话闲着时才写派活，不然主对话读文件、子代理又写派活，她会来回切。
  // 没收到结束事件的子代理还在不在跑，见 liveSubagents
  const m: Mirror = { last: { pose: 'idle', event: 'SessionStart', tool: '' }, mainBusy: false, compacting: false, subagents: new Map(), running: new Map(), view: {}, scan: { path: '', at: 0, ms: 0 },
    writing: Promise.resolve(), waiting: false, questions: 0, tools: 0 }

  // 会话标题：启动时、你每次发消息时 Claude Code 会报；新会话的第一轮不报，靠 findTitle
  on('classic.SessionStart', async ($, e, next) => { await setTitle($, m, e.session_title); return next(e) })
  on('classic.UserPromptSubmit', async ($, e, next) => { if (e.session_title) await setTitle($, m, e.session_title); return next(e) })
  on('state.set', { plugin: 'engine', key: 'focus' }, async ($, e, next) => { void setFocus($, m, e.value).catch(() => {}); return next(e) })

  on('session.start', async ($, e, next) => {
    m.mainBusy = m.compacting = m.waiting = false; m.questions = m.tools = 0; m.alive = undefined; m.subagents.clear(); m.running.clear(); endBeat(m)
    void ensurePet($).catch(() => {})
    try { await setFocus($, m, (await $.state.get({ plugin: 'engine', key: 'focus' })).value) } catch {}
    await put($, m, { pose: 'idle', event: 'SessionStart', tool: '', ts: now() })
    // 这次会话 Claude Code 一个认得的额度都没报（换成别的模型 / 别家接口时就是这样）：写一份空额度把旧数字清掉，
    // 不然桌宠会一直挂着上次官方账号的数（2026-11-15）。只有 usage() 真的拿到了结果才清，读不到（抛错）就不动
    try {
      const q = quotaOf((await $.session.usage()).rateLimits ?? [])
      await write($, 'claude-quota.json', q ?? NO_QUOTA)
    } catch {}
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'compact') return next(e)   // 动作由下面的 command.run 管；它后面没有 turn.complete，当成干活就一直收不了尾
    void ensurePet($).catch(() => {})
    tools = 0
    m.mainBusy = true; m.waiting = false; m.questions = 0
    await put($, m, { pose: 'listening', event: 'UserPromptSubmit', tool: '', ts: now() })
    try { $.clock.after(1500, () => { void findTitle($, m).catch(() => {}) }) } catch {}
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // 子代理自己的工具调用：主对话还在等它，她继续派活，不跟着它的每一步换成看书、干活（换来换去会闪），
    // 也不算进「一轮用了多少次工具」。子代理在后台跑时主对话的 Agent 调用马上就返回，靠这里把派活续上（2026-11-24）
    if (e.agentId) {
      const id = String(e.agentId)
      m.subagents.set(id, now())
      addRunning(m, id, 1)
      beat($, m)
      try {
        if (!m.mainBusy) await put($, m, { pose: 'delegating', event: 'PreToolUse', tool: e.tool, ts: now() })
        return await next(e)
      } finally {
        addRunning(m, id, -1)
        if (m.subagents.has(id)) m.subagents.set(id, now())   // 从工具返回时重新算 2 分钟
      }
    }
    tools += 1
    if (e.tool.toLowerCase() === 'askuserquestion') await notify($, 'waiting')
    await put($, m, { pose: poseForTool(e.tool), event: 'PreToolUse', tool: e.tool, ts: now() })
    void findTitle($, m).catch(() => {})
    const question = e.tool.toLowerCase() === 'askuserquestion'
    if (question) m.questions += 1
    m.tools += 1
    beat($, m)
    let r
    try { r = await next(e) } finally {
      if (question) m.questions = Math.max(0, m.questions - 1)
      m.tools = Math.max(0, m.tools - 1)
      endBeat(m)
    }
    const failed = 'deny' in r && r.deny !== undefined ? true : r.isError === true
    await put($, m, { pose: failed ? 'oops' : 'thinking', event: 'PostToolUse', tool: e.tool, ts: now() })
    return r
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {   // 子代理做完：不庆祝、不发「完成」通知，主对话接着干；最后一个做完、主对话也闲着，回待机
      m.subagents.delete(String(e.agentId))
      endBeat(m)
      if (!m.mainBusy && await liveSubagents($, m) === 0 && !m.mainBusy) await put($, m, { pose: 'idle', event: 'SubagentsDone', tool: '', ts: now() })
      return next(e)
    }
    const r = await next(e)
    const pose = e.reason === 'answer' ? (tools >= BIG_JOB_TOOLS ? 'proud' : 'happy') : e.reason === 'aborted' ? 'surprised' : 'oops'
    const live = await liveSubagents($, m)
    tools = 0
    m.mainBusy = false; m.questions = 0
    if (live === 0) m.waiting = false   // 还有子代理在跑：等你的可能是它，等引擎说不等了
    if (live > 0) {   // 主对话这一轮完了、子代理还在跑：先演完成（after），再重新派活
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
    if (kind === 'permission_prompt' || kind === 'elicitation_dialog') await ask($, m)
    return next(e)
  })

  // 引擎自己记的会话状态。有的环境里上面的 classic.Notification 不会来（PR #12 作者实测：授权框弹出时她还演着「敲命令」），靠这里举手。
  // 你答完、又忙起来：主对话在干活就回到举手之前的动作，不然回派活 / 待机。变闲时主对话那一轮还没收尾的，交给 turn.complete
  on('session.state', async ($, e, next) => {
    if (e.status === 'waiting') {
      if (ASKING_WAITS.has(e.waitingFor ?? '')) { m.waiting = true; await ask($, m) }
      return next(e)
    }
    m.waiting = false
    if (m.asked && m.mainBusy) {
      if (e.status === 'busy') await put($, m, { ...m.asked, ts: now() })
    } else if (m.asked) {
      const pose = await liveSubagents($, m) > 0 ? 'delegating' : 'idle'
      if (m.asked && !m.mainBusy) await put($, m, { pose, event: 'Stop', tool: '', ts: now() })
    }
    return next(e)
  })

  // 手动 /compact 认 command.run：有的环境里 session.compact 不会来（PR #12 作者实测）。两个都来时只演一次
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    m.compacting = true
    try { return await compactPose($, m, true, () => next(e)) } finally { m.compacting = false }
  })
  // 只管主对话
  on('session.compact', async ($, e, next) => {
    const shown = (e.trigger === 'manual' && !m.compacting || e.trigger === 'auto') && !e.agentId
    return shown ? compactPose($, m, e.trigger === 'manual', () => next(e)) : next(e)
  })

  on('session.measure', async ($, e, next) => {
    try {
      const q = quotaOf(e.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })))
      if (q) await write($, 'claude-quota.json', q)
    } catch {}
    return next(e)
  })
}
