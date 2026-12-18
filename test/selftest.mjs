// 离线自测：用假 ctx 跑 native-vision 的核心逻辑。
// 重点覆盖用户报过的两个现象：
//   1) 切过去之后模型名变空白（selection 缺 reasoningEffort）
//   2) 切到一个模型选择器里根本显示不出来的路由
import { apply } from '../index.js'

const results = []
const ok = (name, cond, extra = '') => results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)

// --- 假 llm 目录：哪些模型能看图 ---
const MODELS = {
  'text-prov': [{ id: 'plain', inputModalities: ['text'] }],
  'eye-prov': [
    { id: 'blind', inputModalities: ['text'] },
    { id: 'seer-a', inputModalities: ['text', 'image'] },
    { id: 'seer-b', inputModalities: ['image'] },
  ],
  'ghost-prov': [{ id: 'ghost-eye', inputModalities: ['image'] }],
}

// --- 假模型选择器目录：哪些路由能显示，以及各自的默认推理档位 ---
// ghost-eye 故意不在选择器目录里：能看图，但选择器显示不出来。
const PICKER = [
  { id: 'text-prov', name: 'Text', models: [{ id: 'plain', name: 'Plain' }] },
  {
    id: 'eye-prov',
    name: 'Eyes',
    models: [
      { id: 'seer-a', name: 'Seer A', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }] } },
      { id: 'seer-b', name: 'Seer B' },
    ],
  },
]

const imgMsg = { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }
const textMsg = { role: 'user', content: [{ type: 'text', text: '你好' }] }

// 每个场景一套独立的 ctx / agent，避免多个实例的监听互相干扰。
function harness({ withPicker = true } = {}) {
  const handlers = new Map()
  const promptSections = []
  const tools = []
  const selections = []
  const state = { current: { provider: 'eye-prov', model: 'blind' } }

  const ctx = {
    llm: {
      listProviders: () => [{ id: 'text-prov' }, { id: 'eye-prov' }, { id: 'ghost-prov' }],
      listModels: async (p) => MODELS[p] || [],
    },
    get(name) {
      if (name === 'systemPrompt') return { section: (s) => { promptSections.push(s); return () => {} } }
      if (name === 'tools') return { register: (t) => { tools.push(t); return () => {} } }
      if (name === 'attachments') return { imageHostPath: () => 'C:/tmp/x.png' }
      if (name === 'modelController' && withPicker) {
        return { catalog: async () => ({ groups: PICKER, default: undefined, failures: [] }) }
      }
      return undefined
    },
    on(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, [])
      handlers.get(evt).push(fn)
    },
    effect: (fn) => fn(),
  }

  const agentHandlers = new Map()
  const agent = {
    id: 'sess-1',
    session: { id: 'sess-1', deriveMessages: () => [] },
    model: {
      current: () => state.current,
      select: (route) => { selections.push(route); state.current = route },
    },
    ctx: {
      on(evt, fn) {
        if (!agentHandlers.has(evt)) agentHandlers.set(evt, [])
        agentHandlers.get(evt).push(fn)
      },
    },
  }

  return {
    ctx, agent, state, selections, promptSections, tools,
    fire: (evt, payload) => (handlers.get(evt) || []).forEach((fn) => fn(payload)),
    fireAgent: async (evt, payload, next) =>
      Promise.all((agentHandlers.get(evt) || []).map((fn) => fn(payload, next))),
    ready: () => new Promise((r) => setTimeout(r, 80)),
  }
}

// ============ 场景 A：基础能力 ============
{
  const h = harness()
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })

  ok('策略提示已注入', h.promptSections.length === 1 && h.promptSections[0].name === 'native-vision:policy')
  // text 现在是函数形式（每次组装时现取，便于带上「请换模型」提示），测试里按函数求值。
  const policyRaw = h.promptSections[0]?.text
  const policyStr = typeof policyRaw === 'function' ? policyRaw({}) : String(policyRaw || '')
  ok('策略提示为中英之一', /视觉识别策略|Vision strategy/.test(policyStr))
  ok('无 rapidocr 时不注册 ocr_image', h.tools.length === 0, `tools=${h.tools.length}`)

  // 1) 带图消息：切到能看图且选择器认得的模型，并带上默认档位
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('带图消息触发切换', h.selections.length >= 1, JSON.stringify(h.selections[0]))
  ok('切到 eye-prov:seer-a', h.selections[0]?.provider === 'eye-prov' && h.selections[0]?.model === 'seer-a')
  ok('跳过选择器不认识的 ghost-prov', !h.selections.some((s) => s.provider === 'ghost-prov'))
  ok('切换时带上默认 reasoningEffort', h.selections[0]?.reasoningEffort === 'medium', JSON.stringify(h.selections[0]))

  // 2) 当前模型已能看图：不再切
  h.selections.length = 0
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  ok('当前模型能看图时不动', h.selections.length === 0)

  // 3) 纯文字：不切
  h.state.current = { provider: 'text-prov', model: 'plain' }
  h.selections.length = 0
  h.fire('agent/inbox/claimed', { agent: h.agent, message: textMsg, turn: 1 })
  ok('纯文字消息不切模型', h.selections.length === 0)

  // 4) pre-step 契约：必须调用 next() 并原样返回
  let nextCalled = false
  const decision = { kind: 'enter' }
  const out = await h.fireAgent('agent/pre-step', {
    agent: h.agent, messages: [textMsg], turn: 1, step: 1,
    modelSelection: { provider: 'text-prov', model: 'plain' },
  }, async () => { nextCalled = true; return decision })
  ok('pre-step 调用 next()', nextCalled)
  ok('pre-step 原样返回决策', out[0] === decision)

  // 5) 见过图 + 这次文字提到图 → pre-step 兜底切换
  h.state.current = { provider: 'eye-prov', model: 'blind' }
  h.selections.length = 0
  await h.fireAgent('agent/pre-step', {
    agent: h.agent,
    messages: [{ role: 'user', content: [{ type: 'text', text: '这张图里写了什么' }] }],
    turn: 2, step: 1,
    modelSelection: { provider: 'eye-prov', model: 'blind' },
  }, async () => ({ kind: 'enter' }))
  ok('文字提到图时 pre-step 兜底切换', h.selections.length >= 1, JSON.stringify(h.selections[0]))

  // 6) restoreModel 默认开启：轮次结束切回原模型
  h.selections.length = 0
  await h.fireAgent('agent/turn-stopping', { agent: h.agent, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('默认还原模型', h.selections[0]?.provider === 'eye-prov' && h.selections[0]?.model === 'blind', JSON.stringify(h.selections[0]))
}

// ============ 场景 B：restoreModel:false 时保持视觉模型不还原 ============
{
  const h = harness()
  apply(h.ctx, { restoreModel: false })
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('restoreModel:false 场景先切走', h.selections.length >= 1, JSON.stringify(h.selections[0]))
  h.selections.length = 0
  await h.fireAgent('agent/turn-stopping', { agent: h.agent, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('restoreModel:false 不还原', h.selections.length === 0, `selections=${h.selections.length}`)
}

// ============ 场景 C：visionModels 覆盖自动发现（仍需选择器认得） ============
{
  const h = harness()
  apply(h.ctx, { visionModels: ['ghost-prov:ghost-eye', 'eye-prov:seer-b'] })
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('visionModels 跳过选择器不认的路由，用下一个', h.selections[0]?.model === 'seer-b', JSON.stringify(h.selections[0]))
}

// ============ 场景 C2：visionModels 手填了纯文本模型 → 不能切过去 ============
{
  const h = harness()
  apply(h.ctx, { visionModels: ['text-prov:plain'] })
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('visionModels 手填纯文本模型时不切', h.selections.length === 0, JSON.stringify(h.selections[0]))
}

// ============ 场景 C3：视觉模型请求失败 → 本轮如实报错，下一轮避开失败路由 ============
{
  const h = harness()
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('失败回退前先切到首选', h.selections[0]?.model === 'seer-a', JSON.stringify(h.selections[0]))

  h.selections.length = 0
  let nextCalled = false
  const action = await h.fireAgent('agent/request-error', {
    agent: h.agent, turn: 1, step: 1, provider: 'eye-prov',
    failure: { message: 'boom', code: 'UNKNOWN' },
  }, async () => { nextCalled = true; return undefined })
  ok('请求失败时交给宿主报错，不再盲目 retry', nextCalled && !action.some((a) => a && a.kind === 'retry'), JSON.stringify(action))

  // 下一轮回到原模型后，自动避开失败过的 seer-a，选 seer-b
  h.state.current = { provider: 'eye-prov', model: 'blind' }
  h.selections.length = 0
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 2 })
  await new Promise((r) => setTimeout(r, 30))
  ok('失败过的路由下次自动避开', h.selections[0]?.model === 'seer-b', JSON.stringify(h.selections[0]))
}

// ============ 场景 C3b：计费/套餐失败（402）→ 整家避开，不跨家乱扣钱 ============
{
  const h = harness()
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  await h.fireAgent('agent/request-error', {
    agent: h.agent, turn: 1, step: 1, provider: 'eye-prov',
    failure: { status: 402, message: '402: paid plan required', code: 'PI_AI_ERROR' },
  }, async () => undefined)
  h.state.current = { provider: 'eye-prov', model: 'blind' }
  h.selections.length = 0
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 2 })
  await new Promise((r) => setTimeout(r, 30))
  ok('套餐/计费失败后不再自动切这家', h.selections.length === 0, JSON.stringify(h.selections[0]))
}

// ============ 场景 C4：图片准入兼容层（rc.3） ============
{
  const h = harness()
  h.ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, inputModalities: ['text'] })
  apply(h.ctx, {})
  await h.ready()
  const info = await h.ctx.llm.resolveModelInfo('eye-prov', 'blind')
  ok('兼容层：有同源视觉候选时纯文本模型对外补 image', info.inputModalities.includes('image'), JSON.stringify(info.inputModalities))

  const h2 = harness()
  h2.ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, inputModalities: ['text'] })
  apply(h2.ctx, { enabled: false })
  await h2.ready()
  const info2 = await h2.ctx.llm.resolveModelInfo('eye-prov', 'blind')
  ok('兼容层：disabled 时不动原方法', !info2.inputModalities.includes('image'), JSON.stringify(info2.inputModalities))

  const h3 = harness()
  h3.ctx.llm.listProviders = () => [{ id: 'text-prov' }]
  h3.ctx.llm.listModels = async () => MODELS['text-prov']
  h3.ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, inputModalities: ['text'] })
  apply(h3.ctx, {})
  await h3.ready()
  const info3 = await h3.ctx.llm.resolveModelInfo('text-prov', 'plain')
  ok('兼容层：没有视觉候选时不放行', !info3.inputModalities.includes('image'), JSON.stringify(info3.inputModalities))
}

// ============ 场景 C5：目录自称能看图但实际看不到 → 仍切到首选候选 ============
{
  const h = harness()
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  // 当前在第二个视觉候选上（目录标了 image，但不是首选）
  h.state.current = { provider: 'eye-prov', model: 'seer-b' }
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('自称能看图的非首选模型也会切到首选', h.selections[0]?.provider === 'eye-prov' && h.selections[0]?.model === 'seer-a', JSON.stringify(h.selections[0]))
}

// ============ 场景 C6：优先同 provider（不花别家的钱），同源内先 free 再 flash ============
{
  const h = harness()
  const PICKER2 = [
    { id: 'cash-prov', name: 'Cash', models: [{ id: 'cash-eye', name: 'Cash Eye' }] },
    { id: 'relay-prov', name: 'Relay', models: [
      { id: 'big-eye', name: 'Big Eye' },
      { id: 'hy4flash-free', name: 'Hy4 flash free' },
      { id: 'deep-flash', name: 'Deep Flash' },
      { id: 'blind', name: 'Blind' },
    ] },
  ]
  h.ctx.llm.listProviders = () => [{ id: 'cash-prov' }, { id: 'relay-prov' }]
  h.ctx.llm.listModels = async (p) => p === 'cash-prov'
    ? [{ id: 'cash-eye', inputModalities: ['text', 'image'] }]
    : [
      { id: 'big-eye', inputModalities: ['text', 'image'] },
      { id: 'hy4flash-free', inputModalities: ['text', 'image'] },
      { id: 'deep-flash', inputModalities: ['text', 'image'] },
      { id: 'blind', inputModalities: ['text'] },
    ]
  h.ctx.get = (name) => name === 'modelController'
    ? { catalog: async () => ({ groups: PICKER2, failures: [] }) }
    : undefined
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.state.current = { provider: 'relay-prov', model: 'blind' }
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('优先留在当前 provider，不切去现金 provider', h.selections[0]?.provider === 'relay-prov', JSON.stringify(h.selections[0]))
  ok('同 provider 内先 free 再 flash', h.selections[0]?.model === 'hy4flash-free', JSON.stringify(h.selections[0]))
}

// ============ 场景 C7：没有可切目标时不放行（visionModels 只有纯文本） ============
{
  const h = harness()
  h.ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, inputModalities: ['text'] })
  apply(h.ctx, { visionModels: ['text-prov:plain'] })
  await h.ready()
  const info = await h.ctx.llm.resolveModelInfo('text-prov', 'plain')
  ok('兼容层：没有可切目标时仍不放行', !info.inputModalities.includes('image'), JSON.stringify(info.inputModalities))
}

// ============ 场景 C8：请求失败（出错轮次）也要把模型还原 ============
{
  const h = harness()
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('出错场景先切到视觉模型', h.selections[0]?.model === 'seer-a', JSON.stringify(h.selections[0]))
  h.selections.length = 0
  h.fireAgent('agent/error', { agent: h.agent, turn: 1, step: 1, error: new Error('boom') })
  await new Promise((r) => setTimeout(r, 40))
  ok('请求失败后也还原原模型', h.selections[0]?.provider === 'eye-prov' && h.selections[0]?.model === 'blind', JSON.stringify(h.selections[0]))
}

// ============ 场景 C9：crossProvider 开关——默认不跨家，开启后才借用别家 ============
{
  const build = () => {
    const h = harness()
    const PICKER3 = [
      { id: 'blind-prov', name: 'Blind', models: [{ id: 'blind', name: 'Blind' }] },
      { id: 'other-prov', name: 'Other', models: [{ id: 'other-eye', name: 'Other Eye' }] },
    ]
    h.ctx.llm.listProviders = () => [{ id: 'blind-prov' }, { id: 'other-prov' }]
    h.ctx.llm.listModels = async (p) => p === 'blind-prov'
      ? [{ id: 'blind', inputModalities: ['text'] }]
      : [{ id: 'other-eye', inputModalities: ['text', 'image'] }]
    h.ctx.get = (name) => name === 'modelController'
      ? { catalog: async () => ({ groups: PICKER3, failures: [] }) }
      : undefined
    h.state.current = { provider: 'blind-prov', model: 'blind' }
    return h
  }

  const off = build()
  apply(off.ctx, {})
  await off.ready()
  off.fire('agent/created', { agent: off.agent })
  off.fire('agent/inbox/claimed', { agent: off.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('默认不跨家（同家没视觉模型就不切）', off.selections.length === 0, JSON.stringify(off.selections[0]))

  const on = build()
  apply(on.ctx, { crossProvider: true })
  await on.ready()
  on.fire('agent/created', { agent: on.agent })
  on.fire('agent/inbox/claimed', { agent: on.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('开启 crossProvider 后才借用别家', on.selections[0]?.provider === 'other-prov', JSON.stringify(on.selections[0]))
}

// ============ 场景 D：没有 modelController 时退回 listModels 顺序 ============
{
  const h = harness({ withPicker: false })
  apply(h.ctx, {})
  await h.ready()
  h.fire('agent/created', { agent: h.agent })
  h.fire('agent/inbox/claimed', { agent: h.agent, message: imgMsg, turn: 1 })
  await new Promise((r) => setTimeout(r, 30))
  ok('缺 modelController 时仍能切换', h.selections.length >= 1, JSON.stringify(h.selections[0]))
}

// ============ 场景 E：异常配置 / 禁用 / 缺可选服务 ============
{
  const h = harness()
  try {
    apply(h.ctx, { visionModels: 'not-an-array', ocrTimeoutMs: -5, enabled: 'yes' })
    ok('异常配置不抛错', true)
  } catch (e) {
    ok('异常配置不抛错', false, e.message)
  }

  const events = []
  apply({ llm: h.ctx.llm, get: () => undefined, on: (e) => events.push(e), effect: (fn) => fn() }, { enabled: false })
  ok('enabled:false 时不挂任何事件', events.length === 0, `events=${events.length}`)

  try {
    apply({ llm: h.ctx.llm, on() {}, effect: (fn) => fn() }, {})
    ok('缺可选服务仍能加载', true)
  } catch (e) {
    ok('缺可选服务仍能加载', false, e.message)
  }
}

process.stdout.write(results.join('\n') + '\n')
process.stdout.write(`\n合计 ${results.filter((r) => r.startsWith('PASS')).length}/${results.length} 通过\n`)
