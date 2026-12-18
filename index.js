/**
 * dsh-native-vision — 给纯文本模型装上原生视觉
 *
 * 作用：消息里带图时，如果当前模型看不了图，自动把这一步切到本机任意一个
 *       能看图的模型，让模型用自己的视觉看图作答；轮次结束后可选切回原模型。
 *
 * 通用性（面向社区发布）：
 *  - 不写死任何厂商或模型 ID：运行时遍历 ctx.llm.listProviders() / listModels()，
 *    按 inputModalities 是否含 'image' 自动发现；provider 拓扑或模型目录变化时自动重扫。
 *  - 只有 `llm` 是硬依赖；tools / systemPrompt / attachments 通过 ctx.get() 可选取用，
 *    任何一个缺失都只关掉对应能力，插件照常加载。
 *  - OCR 纯可选：探测到 Python + rapidocr 才注册 ocr_image 工具，探测不到静默跳过。
 *  - 策略提示按系统语言自动中英。
 *
 * 时机（必须打这个时间差）：
 *  DSH 在 step 准备时固定本步模型并投影图片（纯文本模型会把图换成占位符），
 *  所以切模型必须在 agent/inbox/claimed（全局派发，早于 model.current()）时同步完成。
 *  agent 作用域事件（inbox/inserted、pre-step、turn-stopping）在 agent/created 里挂 agent.ctx。
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const inject = ['llm']

// schemastery 是可选的：解析不到就退化成「没有 schema」，
// 配置照样按原样传进来，只是设置页里看不到这些字段（不会因此加载失败）。
let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch {}

/** 设置页里暴露的配置项。字段含义见 README 的「配置」表。 */
export const Config = Schema ? Schema.object({
  enabled: Schema.boolean().default(true)
    .description('总开关。关掉后本插件不注册任何事件。'),
  restoreModel: Schema.boolean().default(true)
    .description('轮次结束后把模型切回用户原来的选择。关掉的话，看完图会一直停在视觉模型上。'),
  visionModels: Schema.array(Schema.string()).default([])
    .description('手动指定视觉模型优先级（provider:model），留空则自动发现。'),
  crossProvider: Schema.boolean().default(false)
    .description('当前供应商里没有可用的视觉模型时，允许跨供应商借用别家的视觉模型（可能产生别家的费用）。默认关闭。'),
  ocrTool: Schema.boolean().default(true)
    .description('探测本机 Python + rapidocr，找到就注册 ocr_image 工具。'),
  ocrPython: Schema.string().default('')
    .description('用于 OCR 的 Python 可执行文件路径，留空则自动探测。'),
  ocrTimeoutMs: Schema.number().min(1000).default(60000)
    .description('OCR 子进程超时（毫秒）。'),
}) : undefined

const IMAGE_HINTS = /图片|图像|照片|这张图|那张图|上面.*图|截图|看图|识图|图里|图中|picture|image|photo|screenshot|这张|刚才那张/i

function isZh() {
  const raw = process.env.LANG || process.env.LC_ALL || Intl.DateTimeFormat().resolvedOptions().locale || ''
  return String(raw).toLowerCase().startsWith('zh')
}

function policyText() {
  if (isZh()) {
    return [
      '【视觉识别策略】遇到图片/PDF 页面时：',
      '1. 默认直接用你的自带视觉看图作答——对文字密集的 PDF/截图也快又准，还能保留下划线、版面位置等信息，省掉额外的转换往返。',
      '2. 只有当图太小、模糊、扭曲或反复看也读不准时，才考虑辅助手段：如果会话里有 ocr_image 工具就调用它提取文字；否则如实说明看不清，不要硬猜。',
      '3. OCR 只作兜底、不是默认步骤；两种方式可互补，但别为了用 OCR 而放弃你本来就看得清的图。',
    ].join('\n')
  }
  return [
    '[Vision strategy] When an image / PDF page is involved:',
    '1. Default to your own native vision — it is fast and accurate even on dense text pages and preserves layout cues such as underlines, without extra conversion round-trips.',
    '2. Only when the image is tiny, blurry, distorted, or unreadable after close inspection, consider a helper: if an ocr_image tool is available, call it to extract text; otherwise say honestly that you cannot read it, instead of guessing.',
    '3. OCR is a fallback, not the default; the two can complement each other, but do not abandon a picture you can already read just to use OCR.',
  ].join('\n')
}

// ---- 兼容性自检（DSH 升级后自动适配/告警）----
// 插件依赖的是 DSH 的公开契约：llm 服务的几个方法 + 一组事件名。
// DSH 升级可能改名或去掉它们，这里在加载时探一遍，缺什么就明确告诉用户，
// 而不是静默失效、让人以为「插件坏了」。
const REQUIRED_EVENTS = [
  'agent/inbox/claimed',
  'agent/inbox/inserted',
  'agent/created',
  'agent/disposed',
  'agent/pre-step',
  'agent/turn-stopping',
]

function compatReport(ctx, llm) {
  const problems = []
  const warn = (m) => problems.push(m)

  if (!llm) warn('找不到 llm 服务')
  else {
    for (const m of ['listProviders', 'listModels', 'resolveModelInfo']) {
      if (typeof llm[m] !== 'function') warn(`llm.${m} 不存在`)
    }
  }
  if (typeof ctx.on !== 'function') warn('ctx.on 不可用，无法挂事件')
  if (typeof ctx.effect !== 'function') warn('ctx.effect 不可用，生命周期无法管理')

  // 事件是否还存在：Cordis 的 on() 对未知事件名不会报错，只能间接验证——
  // 这里检查运行时可执行性，真正的验证放在第一次带图消息上（见 pre-step 兜底）。
  if (typeof ctx.get !== 'function') warn('ctx.get 不可用，可选服务全部退化')

  return problems
}

function imageBlocks(message) {
  if (!message || !Array.isArray(message.content)) return []
  return message.content.filter((b) => b && b.type === 'image' && b.attachment)
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function parseRoute(route) {
  const i = String(route).indexOf(':')
  if (i <= 0) return null
  const provider = route.slice(0, i)
  const model = route.slice(i + 1)
  if (!provider || !model) return null
  return { provider, model }
}

// ---- 给用户的明确提示 ----
// 上游拒绝（套餐/积分不覆盖）时，别让用户对着一串英文报错发愣：
// 记下这件事，下一轮把「请换一个能看图的模型」写进系统提示，让模型主动告诉用户。
// 具体换哪个模型由用户自己决定，插件不替他选、也不替他花钱。
function noticeText(notice) {
  if (!notice) return ''
  if (isZh()) {
    return [
      '【视觉桥接提示】上一轮自动切换到能看图的模型时，被上游拒绝了：',
      `- 供应商：${notice.provider}`,
      `- 原因：${notice.reason}`,
      '请在回答开头用一两句话明确告诉用户：这个供应商的当前套餐/积分不覆盖看图模型，',
      '建议换一个能看图的模型再发图；换哪个由用户自己决定，不要替他改设置、不要自动跨供应商扣费。',
    ].join('\n')
  }
  return [
    '[Vision bridge notice] The automatic switch to a vision-capable model was rejected upstream:',
    `- provider: ${notice.provider}`,
    `- reason: ${notice.reason}`,
    'Begin your reply by telling the user, in one or two sentences, that this provider\'s current plan/credits do not cover the vision model, and suggest switching to a vision-capable model before sending images again. Let the user choose which one; never change their settings or spend money on another provider automatically.',
  ].join('\n')
}

function latestImageRef(session) {
  if (typeof session?.deriveMessages !== 'function') return undefined
  const messages = session.deriveMessages()
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue
    const blocks = imageBlocks(messages[i])
    if (blocks.length) return blocks[blocks.length - 1].attachment
  }
  return undefined
}

// 可选服务：ctx.get() 缺失时返回 undefined，绝不抛错。
function optional(ctx, name) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
    return ctx[name]
  } catch {
    return undefined
  }
}

// ---- OCR 支持 ----

// Python 候选：配置优先 → DSH 自带运行时 → PATH。
function pythonCandidates(config) {
  if (config.ocrPython) return [config.ocrPython]
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const exe = process.platform === 'win32' ? 'python.exe' : 'python'
  const onPath = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  return [
    join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', exe),
    join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', exe),
    ...onPath,
  ]
}

// 探测带超时：import rapidocr 会连带加载 onnxruntime，冷启动可能卡好几秒，
// 不能让它拖住插件加载。
function probePython(python, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let child
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child?.kill() } catch {}
      finish(false)
    }, timeoutMs)
    try {
      child = spawn(python, ['-c', 'import rapidocr'], { stdio: 'ignore', windowsHide: true })
    } catch {
      finish(false)
      return
    }
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
  })
}

async function findOcrPython(config) {
  for (const p of pythonCandidates(config)) if (await probePython(p)) return p
  return undefined
}

function runOcr(python, imagePath, timeoutMs) {
  return new Promise((resolve) => {
    const script = join(__dirname, 'ocr.py')
    let child
    try {
      child = spawn(python, [script, imagePath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      resolve({ ok: false, text: `启动 OCR 失败：${e?.message || e}` })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ ok: false, text: `OCR 超时（>${Math.round(timeoutMs / 1000)}s）` })
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => finish({ ok: false, text: `OCR 出错：${e?.message || e}` }))
    child.on('close', (code) => {
      const text = out.trim()
      if (code === 0 && text) finish({ ok: true, text })
      else finish({ ok: false, text: text || err.trim() || `OCR 退出码 ${code}` })
    })
  })
}

function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  return {
    enabled: c.enabled !== false,
    restoreModel: c.restoreModel !== false,
    ocrTool: c.ocrTool !== false,
    ocrPython: typeof c.ocrPython === 'string' && c.ocrPython.trim() ? c.ocrPython.trim() : undefined,
    ocrTimeoutMs: Number.isFinite(c.ocrTimeoutMs) && c.ocrTimeoutMs > 0 ? c.ocrTimeoutMs : 60000,
    crossProvider: c.crossProvider === true,
    visionModels: Array.isArray(c.visionModels)
      ? c.visionModels.filter((x) => typeof x === 'string' && x.includes(':'))
      : [],
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  const llm = ctx.llm
  const tools = optional(ctx, 'tools')
  const systemPrompt = optional(ctx, 'systemPrompt')
  const attachments = optional(ctx, 'attachments')

  const customModels = config.visionModels
  const crossProvider = config.crossProvider
  // 上游拒绝（套餐/积分不覆盖）后待转达给用户的提示：provider -> { provider, reason }
  const pendingNotice = new Map()
  // DSH 升级后契约变化：把问题打到日志里，别静默失效
  const compatProblems = compatReport(ctx, llm)
  if (compatProblems.length) {
    try {
      ctx.logger?.warn?.(`[native-vision] 与当前 DSH 版本可能不兼容：${compatProblems.join('；')}`)
    } catch {}
  }
  const sessionSeenImage = new Set()
  const switched = new Map()       // agentId -> { from: selection, to: selection }
  const lastGood = new Map()       // provider -> 最近一次成功切过去的视觉候选（用来认「已经在这个候选上」）
  // 失败记录带过期时间：用户可能去充值/升级套餐，不能记一辈子。
  const BAD_TTL_MS = 30 * 60 * 1000
  const badRoutes = new Map()      // 'provider:model' -> 过期时间戳（实际请求失败过，暂时避开）
  const badProviders = new Map()   // provider -> 过期时间戳（计费/套餐类失败，整家暂时避开）
  const visionCache = new Map()    // 'provider:model' -> boolean（能不能看图）
  const effortKnown = new Map()    // 'provider:model' -> string | null（选择器用的默认推理档位）
  const pickerRoutes = new Set()   // 模型选择器里真实存在、能显示出来的路由
  const discovered = []            // 可用的视觉模型，'provider:model'，按选择器顺序
  let warmPromise = null
  let warming = false              // 正在自动发现（防止兼容层等待自己造成卡死）

  // 从模型选择器的目录里取「能显示出来的模型」及其默认推理档位。
  // 目录（modelController.catalog）才是选择器的数据源：它给出 provider / model /
  // reasoning.defaultEffort。llm.listModels 只告诉我们能不能看图（inputModalities），
  // 两者必须合起来用——否则可能切到一个选择器根本显示不出来的路由，
  // 结果就是模型名变空白、看起来「模型消失了」。
  async function readPickerCatalog() {
    const mc = optional(ctx, 'modelController')
    if (!mc || typeof mc.catalog !== 'function') return []
    let catalog
    try {
      catalog = await mc.catalog()
    } catch {
      return []
    }
    const groups = catalog?.groups
    if (!Array.isArray(groups)) return []
    for (const group of groups) {
      const provider = group?.id
      if (!provider) continue
      for (const model of group.models || []) {
        if (!model?.id) continue
        const key = `${provider}:${model.id}`
        pickerRoutes.add(key)
        const effort = model.reasoning?.defaultEffort
        effortKnown.set(key, typeof effort === 'string' && effort ? effort : null)
      }
    }
    return groups
  }

  async function doWarm() {
    if (!llm || typeof llm.listProviders !== 'function') return
    warming = true
    try {
      await discoverAll()
    } finally {
      warming = false
    }
  }

  async function discoverAll() {
    // 1) 选择器目录：哪些路由能显示、各自的默认推理档位
    const catalogGroups = await readPickerCatalog()
    const haveCatalog = catalogGroups.length > 0

    // 2) llm 目录：哪些模型能看图
    const canSeeSet = new Set()
    const providerOrder = []
    for (const p of llm.listProviders() || []) {
      const id = typeof p === 'string' ? p : p?.id || p?.name
      if (!id) continue
      providerOrder.push(id)
      if (typeof llm.listModels !== 'function') continue
      let models = []
      try {
        models = await llm.listModels(id)
      } catch {
        continue
      }
      for (const m of models || []) {
        if (!m?.id) continue
        const key = `${id}:${m.id}`
        const can = Array.isArray(m.inputModalities) && m.inputModalities.includes('image')
        visionCache.set(key, can)
        if (can) canSeeSet.add(key)
      }
    }

    // 3) 候选顺序：有选择器目录就按它的顺序（保证切过去的模型能正常显示），
    //    没有目录时退回 llm.listProviders 的顺序。
    const push = (key) => { if (!discovered.includes(key)) discovered.push(key) }
    if (haveCatalog) {
      for (const group of catalogGroups) {
        for (const model of group.models || []) {
          const key = `${group.id}:${model.id}`
          if (canSeeSet.has(key)) push(key)
        }
      }
    } else {
      for (const provider of providerOrder) {
        for (const key of canSeeSet) if (key.startsWith(`${provider}:`)) push(key)
      }
    }
  }

  function warm() {
    if (!warmPromise) warmPromise = doWarm().catch(() => {})
    return warmPromise
  }

  function resetDiscovery() {
    warmPromise = null
    visionCache.clear()
    effortKnown.clear()
    pickerRoutes.clear()
    discovered.length = 0
    // 目录变了，之前的失败记录可能已经过时（比如用户补了套餐、换了账号），一并清掉重试。
    badRoutes.clear()
    badProviders.clear()
    lastGood.clear()
    pendingNotice.clear()
    void warm()
  }

  function markBad(map, key) {
    map.set(key, Date.now() + BAD_TTL_MS)
  }

  function isBad(map, key) {
    const until = map.get(key)
    if (until === undefined) return false
    if (Date.now() < until) return true
    map.delete(key)   // 过期了，重新给一次机会
    return false
  }

  function canSee(provider, model) {
    return visionCache.get(`${provider}:${model}`) === true
  }

  // 带图时「该不该切走」：
  //  - 已经停在我们自己切过去的候选（或上次成功用过的候选）上 → 不动，避免来回跳；
  //  - 当前模型自称能看图、且同 provider 没有别的视觉候选（例如官方账号的
  //    deepseek-flash）→ 当作真的能看，不动；
  //  - 其它情况一律切走。目录里标着 image 不等于真能看图：例如 Trae CN 的
  //    DeepSeek-V4-Pro-Official 声明了 image，实际请求里图片被降级成占位文本，
  //    模型只能凭空编数字，所以不能只凭「自称」就留下来。
  function preferredVisionFor(agent, cur) {
    const entry = agent ? currentSwitch(agent) : undefined
    if (entry && sameRoute(cur, entry.to)) return null
    if (canSee(cur.provider, cur.model)) {
      const last = lastGood.get(cur.provider)
      if (last && sameRoute(cur, last) && !isBad(badProviders, cur.provider) && !isBad(badRoutes, `${cur.provider}:${cur.model}`)) return null
      const hasSameProviderAlternative = discovered.some((route) => {
        const t = parseRoute(route)
        return t && t.provider === cur.provider && !sameRoute(t, cur)
      })
      if (!hasSameProviderAlternative) return null
    }
    const target = selectVision(cur)
    if (!target || sameRoute(cur, target)) return null
    return target
  }

  // ---- 图片准入兼容层（DSH 0.3.0-rc.3）----
  // rc.3 在把用户消息放进收件箱之前，就用 resolveModelInfo 检查「当前模型是否声明支持 image」；
  // 纯文本模型会在这里被直接拒绝（MODEL_DOES_NOT_SUPPORT_IMAGES），消息根本到不了
  // agent/inbox/claimed，插件的切换逻辑也就无从触发。
  // 这里把 llm.resolveModelInfo 包一层：只有在「本插件确实发现了一个能看图的候选」时，
  // 才把纯文本模型的 inputModalities 临时补上 'image'（只是对外的能力回报，不改模型本身）。
  // 消息进入收件箱后，由 inbox/claimed 照常切到那个能看图的模型。不写死任何供应商/模型。
  let disposeImageCompat = null
  function installImageCompat() {
    if (disposeImageCompat || !llm || typeof llm.resolveModelInfo !== 'function') return

    const wrap = (original) => async function (provider, model, signal) {
      const info = await original.call(this, provider, model, signal)
      try {
        if (!info || !Array.isArray(info.inputModalities)) return info
        if (info.inputModalities.includes('image')) return info
        // 自动发现还没跑完（刚启动就发图）：等一小会儿再判断，别把用户消息直接打回去。
        // 但若当前正处在自动发现里（选择器目录内部也会走 resolveModelInfo），
        // 就不能再等自己，否则是死锁——这时原样返回，交给 pre-step 兜底。
        if (!discovered.length && !visionCache.size) {
          if (warming) return info
          await Promise.race([warm(), new Promise((r) => setTimeout(r, 1500))])
        }
        // 必须是「确实能切到一个可用的视觉候选」才放行；只是有别的视觉模型、
        // 但当前 provider 又被用户限定死（比如 visionModels 只填了纯文本）时不放行，
        // 否则图片会交给看不见它的模型，只能瞎猜。
        if (!selectVision({ provider, model })) return info
        return { ...info, inputModalities: [...info.inputModalities, 'image'] }
      } catch {
        return info
      }
    }

    const original = llm.resolveModelInfo
    const patched = wrap(original)
    try {
      llm.resolveModelInfo = patched
      if (llm.resolveModelInfo === patched) {
        disposeImageCompat = () => { try { if (llm.resolveModelInfo === patched) llm.resolveModelInfo = original } catch {} }
        return
      }
    } catch {}

    // 实例方法不可写时退回原型（同一个服务类，所有调用方共享）
    try {
      const proto = Object.getPrototypeOf(llm)
      const desc = proto && Object.getOwnPropertyDescriptor(proto, 'resolveModelInfo')
      if (desc && typeof desc.value === 'function' && desc.writable !== false) {
        const protoOriginal = desc.value
        const protoPatched = wrap(protoOriginal)
        proto.resolveModelInfo = protoPatched
        if (proto.resolveModelInfo === protoPatched) {
          disposeImageCompat = () => { try { if (proto.resolveModelInfo === protoPatched) proto.resolveModelInfo = protoOriginal } catch {} }
        }
      }
    } catch {}
  }

  // 选择器能不能显示这个路由。拿不到选择器目录时不作限制。
  function pickerKnows(provider, model) {
    return pickerRoutes.size === 0 || pickerRoutes.has(`${provider}:${model}`)
  }

  // 同一 provider 内候选的轻重排序：免费(free) 最前，其次轻量档(flash)，其余按目录顺序。
  // 只看模型名那一段，别被供应商名里的字样误伤。
  // 这只是自动挑选时的偏好，手工配置 visionModels 时完全不重排。
  function candidateRank(route) {
    const t = parseRoute(route)
    const name = (t ? t.model : String(route)).toLowerCase()
    if (name.includes('free')) return 0
    if (name.includes('flash')) return 1
    return 2
  }

  // 自动挑选时的候选顺序：
  //  - 只在当前模型所在的 provider 里挑——用户用 Trae / WorkBuddy 这类
  //    积分制中转站，不该因为看一张图就悄悄切去 DeepSeek 官方账号花现金；
  //    同 provider 里通常有能看图的模型，花的是同一份积分。
  //  - 同 provider 没有可用视觉模型时，默认不跨家（宁可不切，也不替用户花钱）。
  //    用户开了 crossProvider 才允许借用别家（会明确告警），或者自己写 visionModels。
  //  - 同 provider 内先免费(free)、再轻量档(flash)，尽量少花积分。
  function orderedVisionCandidates(exclude) {
    if (customModels.length) return customModels
    if (!exclude?.provider) return []
    const same = []
    const rest = []
    for (const route of discovered) {
      const t = parseRoute(route)
      if (!t) continue
      if (t.provider === exclude.provider) same.push(route)
      else rest.push(route)
    }
    same.sort((a, b) => candidateRank(a) - candidateRank(b))
    if (same.length || !crossProvider) return same
    // 跨家兜底：只在用户明确开启时才走，并且同样优先免费/轻量档
    rest.sort((a, b) => candidateRank(a) - candidateRank(b))
    return rest
  }

  // 挑一个能看的视觉模型（排除当前）。
  // 除了「能看图」，还要求选择器认得这个路由——否则切过去之后选择器找不到
  // 对应行，模型名会变成占位文字，用户看到的就是「模型消失了」。
  function selectVision(exclude) {
    const list = orderedVisionCandidates(exclude)
    for (const route of list) {
      const t = parseRoute(route)
      if (!t) continue
      if (exclude && t.provider === exclude.provider && t.model === exclude.model) continue
      if (isBad(badProviders, t.provider) || isBad(badRoutes, `${t.provider}:${t.model}`)) continue
      if (!pickerKnows(t.provider, t.model)) continue
      // 手填的候选也要过一遍能力检查：查得到就必须真能看图，
      // 查不到（比如 listModels 里没有这个模型）才信任用户填的值。
      const known = visionCache.get(`${t.provider}:${t.model}`)
      if (known === false) continue
      if (known === true) return t
      if (customModels.length) return t
    }
    return null
  }

  // 查一个模型的默认推理档位，缓存结果（null 表示该模型没有档位）。
  async function resolveEffort(provider, model) {
    const key = `${provider}:${model}`
    if (effortKnown.has(key)) return effortKnown.get(key)
    let effort = null
    try {
      if (llm && typeof llm.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(provider, model)
        const d = info?.reasoning?.defaultEffort
        if (typeof d === 'string' && d) effort = d
      }
    } catch {}
    effortKnown.set(key, effort)
    return effort
  }

  // 同步组装 selection：缓存里有档位就带上（切换必须同步，等不了异步查询）。
  function quickSelection(route) {
    const sel = { provider: route.provider, model: route.model }
    const known = effortKnown.get(`${route.provider}:${route.model}`)
    if (typeof route.reasoningEffort === 'string' && route.reasoningEffort) {
      sel.reasoningEffort = route.reasoningEffort
    } else if (typeof known === 'string' && known) {
      sel.reasoningEffort = known
    }
    return sel
  }

  /**
   * 选一个模型，并保证记录下来的选择带上默认 reasoningEffort。
   *
   * 为什么必须带：DSH 把用户的选择记成 model/selection（pending），实际请求头
   * 会带上适配器 materialize 出来的 reasoningEffort；两者必须完全相等（含 effort）
   * 才会清掉 pending。少了 effort，pending 永远挂着，模型选择器按「含 effort」
   * 去匹配目录行 → 匹配不到 → 模型名空白，看起来就是「两个模型都消失了」。
   *
   * 切换本身必须同步完成（早于本步 model.current()），所以这里先同步选，
   * 档位未知时再异步补一次「同路由 + effort」的选择来自愈——同路由不会产生
   * 切换提示，pending 也会被正确清掉。
   */
  function selectWithEffort(agent, route) {
    if (!agent?.model || !route) return false
    const sel = quickSelection(route)
    try {
      agent.model.select(sel)
    } catch {
      return false
    }
    if (!sel.reasoningEffort) {
      void resolveEffort(route.provider, route.model).then((effort) => {
        if (!effort) return
        try {
          const cur = agent.model?.current?.()
          if (!cur || !sameRoute(cur, sel)) return          // 已经不是这个模型了
          if (cur.reasoningEffort === effort) return        // 已经带上了
          agent.model.select({ ...sel, reasoningEffort: effort })
        } catch {}
      })
    }
    return true
  }

  function sameRoute(a, b) {
    return !!a && !!b && a.provider === b.provider && a.model === b.model
  }

  // 切到视觉模型，并记住原模型。
  function switchModel(agent, current, target) {
    if (!agent?.model || !target) return false
    const agentId = agent.id || agent.session?.id
    if (agentId && current && !switched.has(agentId)) {
      switched.set(agentId, { from: quickSelection(current), to: quickSelection(target) })
    }
    const ok = selectWithEffort(agent, target)
    if (ok) lastGood.set(target.provider, target)
    return ok
  }

  // 当前挂着的切换目标（没有就是 undefined）。
  function currentSwitch(agent) {
    const agentId = agent?.id || agent?.session?.id
    return agentId ? switched.get(agentId) : undefined
  }

  // 轮次结束把模型还给用户原来的选择。
  // 只有当前仍停在我们切过去的那个模型时才还原，用户自己换过就不抢。
  function restoreModel(agent) {
    const agentId = agent?.id || agent?.session?.id
    if (!agentId) return
    const entry = switched.get(agentId)
    if (!entry) return
    if (!config.restoreModel) return
    let cur
    try {
      cur = agent.model?.current?.()
    } catch {
      return
    }
    if (!sameRoute(cur, entry.to)) return   // 用户自己换过，别抢
    switched.delete(agentId)
    selectWithEffort(agent, entry.from)     // 还原也要带 effort，否则同样会出现模型名空白
  }

  void warm()

  // 图片准入兼容层：随插件生命周期安装与还原
  ctx.effect(() => {
    installImageCompat()
    return () => {
      if (disposeImageCompat) {
        disposeImageCompat()
        disposeImageCompat = null
      }
    }
  }, 'native-vision:image-admission-compat')

  // provider 拓扑或模型目录变化时重新发现
  ctx.on('llm/adapters-updated', resetDiscovery)
  ctx.on('llm/models-updated', resetDiscovery)

  // ---- 策略提示 ----
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    ctx.effect(() => systemPrompt.section({
      name: 'native-vision:policy',
      order: 400,
      // 用函数形式：每次组装提示词时现取，上游拒绝过的提示能立刻带进下一轮。
      text: () => {
        const base = policyText()
        const extra = [...pendingNotice.values()].map(noticeText).filter(Boolean).join('\n\n')
        return extra ? `${base}\n\n${extra}` : base
      },
    }), 'native-vision:vision-policy')
  }

  // ---- OCR 工具（可选）----
  if (config.ocrTool && tools && typeof tools.register === 'function') {
    ctx.effect(() => {
      let active = true
      let disposeTool
      findOcrPython(config)
        .then((python) => {
          if (!active || !python) return
          try {
            disposeTool = tools.register({
              name: 'ocr_image',
              description: 'Extract text from an image with local OCR. Only call this when your own vision cannot read the image clearly (tiny, blurry, or unreadable); default to your own vision. Reads the most recent image the user sent in this session.',
              parameters: { type: 'object', additionalProperties: false, properties: {} },
              output: {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
                  required: ['ok', 'text'],
                },
                render: (_args, value) => [{
                  type: 'text',
                  text: value.ok ? `OCR 识别结果：\n${value.text}` : `OCR 未能识别：${value.text}`,
                }],
              },
              timeoutMs: config.ocrTimeoutMs + 15000,
              isConcurrencySafe: () => false,
              async execute(_args, exec) {
                try {
                  const ref = latestImageRef(exec?.agent?.session)
                  if (!ref) return { ok: false, text: '本会话里找不到可识别的图片。' }
                  const imagePath = attachments?.imageHostPath?.(ref)
                  if (!imagePath) return { ok: false, text: '取不到图片文件路径，无法 OCR。' }
                  return await runOcr(python, imagePath, config.ocrTimeoutMs)
                } catch (e) {
                  return { ok: false, text: `OCR 失败：${e?.message || e}` }
                }
              },
            })
          } catch {
            // 工具名被别的插件占用等情况：静默跳过，不影响主功能
          }
        })
        .catch(() => {})
      return () => {
        active = false
        if (disposeTool) disposeTool()
      }
    }, 'native-vision:ocr_image tool')
  }

  // ---- 切模型 ----

  // 消息被 claim / inserted 时的同步切换（早于 model.current()）
  function maybeSwitchOnImage(agent, message) {
    try {
      if (!agent?.model || !message) return
      const hasImage = imageBlocks(message).length > 0
      if (hasImage && agent.session?.id) sessionSeenImage.add(agent.session.id)
      if (!hasImage) return
      const cur = agent.model.current?.()
      if (!cur) return
      const target = preferredVisionFor(agent, cur)
      if (target) switchModel(agent, cur, target)
    } catch {}
  }

  ctx.on('agent/inbox/claimed', ({ agent, message }) => maybeSwitchOnImage(agent, message))

  ctx.on('agent/created', ({ agent }) => {
    if (!agent?.ctx) return

    agent.ctx.on('agent/inbox/inserted', ({ message }) => maybeSwitchOnImage(agent, message))

    // 切过去的视觉模型请求失败时：把失败路由记下来，后续自动避开；本轮按正常路径报错。
    // 注意：DSH rc.3 重试时会复用失败时的同一条路由，这里再 select 别的模型也不会生效
    //（实测会一路重试到几十个候选、每次都是同一个错），所以不再返回 retry。
    agent.ctx.on('agent/request-error', async (payload, next) => {
      try {
        const entry = currentSwitch(agent)
        if (!entry || !agent.model) return next()
        const cur = agent.model.current?.()
        if (!sameRoute(cur, entry.to)) return next()
        const key = `${entry.to.provider}:${entry.to.model}`
        markBad(badRoutes, key)
        const f = payload?.failure || {}
        const text = `${f.code || ''} ${f.message || ''}`
        // 计费/套餐类失败（402/403、hard_credit、积分不足）：整家都避开，
        // 免得下一轮继续撞同一家的墙，或悄悄跨家去扣用户的钱。
        if (f.status === 402 || f.status === 403 || /hard_credit|paid plan|insufficient|quota|积分不足|套餐/i.test(text)) {
          markBad(badProviders, entry.to.provider)
          // 记下这条，下一轮让模型明确告诉用户「这个套餐不覆盖看图，请换模型」。
          // 换哪个由用户决定，插件不替他选、也不替他跨家花钱。
          pendingNotice.set(entry.to.provider, {
            provider: entry.to.provider,
            reason: String(f.message || f.code || '').replace(/^40[23]:\s*/, '').slice(0, 200),
          })
        }
      } catch {}
      return next()
    })

    // pre-step 兜底：仅在确认与图片相关时才等待自动发现，避免给每一步加延迟
    agent.ctx.on('agent/pre-step', async (payload, next) => {
      try {
        const { messages, modelSelection } = payload || {}
        if (messages?.length && modelSelection) {
          const sessionId = agent.session?.id
          const lastUser = [...messages].reverse().find((m) => m?.role === 'user')
          const hasImageNow = imageBlocks(lastUser).length > 0
          if (hasImageNow && sessionId) sessionSeenImage.add(sessionId)
          const seenBefore = sessionId ? sessionSeenImage.has(sessionId) : false
          const imageRelated = hasImageNow || (seenBefore && IMAGE_HINTS.test(messageText(lastUser)))
          if (imageRelated) {
            // 冷启动时自动发现可能还没跑完，这里等一次（只发生在图片相关步骤）
            if (!visionCache.size) await warm()
            const target = preferredVisionFor(agent, modelSelection)
            if (target) switchModel(agent, modelSelection, target)
          }
        }
      } catch {}
      return next()
    })

    // 轮次收尾：把模型还给用户原来的选择
    agent.ctx.on('agent/turn-stopping', () => {
      restoreModel(agent)
      // 提示已经在本轮的提示词里生效过了，清掉，别一直重复念。
      pendingNotice.clear()
    })

    // 出错收尾：DSH 只在正常结束的轮次发 turn-stopping，出错路径不发。
    // 不在这里补一次还原，请求失败后用户会一直卡在视觉模型上（模型名也变了）。
    agent.ctx.on('agent/error', () => {
      restoreModel(agent)
      pendingNotice.clear()
    })
  })

  // 会话结束时清掉标记，避免长跑进程里无限增长
  ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.session?.id
    if (id) sessionSeenImage.delete(id)
    const agentId = agent?.id || id
    if (agentId) {
      switched.delete(agentId)
    }
  })
}
