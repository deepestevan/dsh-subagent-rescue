// runtime-shape.mjs — AGENTS.md §7 ② 层：桩 ctx 驱动工具/命令 handler 的运行期形状验证。
//
// 为什么必须有这一层：prep-probe.mjs 只做静态文本断言，证明「调用点写对了」；
// 但证明不了「插件在真 ctx 上跑起来不炸」。本层用桩服务驱动 handler，覆盖：
//   · apply() 注册了哪些工具/命令/监听器
//   · 工具 execute 的门禁（非 subagent 会话拒绝、descriptor 缺失拒绝、父会话缺失拒绝）
//   · **宿主形状**：materialize 的入参形状（0.2.2 的 inputs.root vs 0.2.1 的 inputs.parent）
//     —— 桩 manager 复刻 rc.5 的 `assertAdmitting(inputs.root)`，所以「传 parent 不传 root」
//     这个 0.5.0 的真实故障会在这里复现成 TypeError
//   · 投递与接受成对：materialize 后必须走 submitMaterialized（含 accept）
//   · dry_run 只读探测不触达 materialize
//   · 命令 handler 的参数解析（位置参数 + --prompt + --nowait + --dry-run）
//   · pre-execute 审批门对 subagent_rescue 返回 ask、对其它工具放行
//
// 运行：node dsh-subagent-rescue/probe/runtime-shape.mjs
// 退出码：0 全通过 / 1 有失败。

let pass = 0, fail = 0
const failures = []

function check(label, fn) {
  try {
    const d = fn()
    pass++
    console.log(`  PASS  ${label}${d ? `  — ${d}` : ''}`)
  } catch (e) {
    fail++
    failures.push(`${label}: ${e?.message || e}`)
    console.log(`  FAIL  ${label}  — ${e?.message || e}`)
  }
}
function assert(c, m) { if (!c) throw new Error(m) }

/** 与 check 相同，但等待异步断言 —— 否则 Promise 内的失败会被吞掉、显示成 [object Promise]。 */
async function checkAsync(label, fn) {
  try {
    const d = await fn()
    pass++
    console.log(`  PASS  ${label}${d ? `  — ${d}` : ''}`)
  } catch (e) {
    fail++
    failures.push(`${label}: ${e?.message || e}`)
    console.log(`  FAIL  ${label}  — ${e?.message || e}`)
  }
}

/** 造一个最小桩 ctx：记录注册项，并可控地返回服务。 */
function makeCtx(services = {}) {
  const registered = { tools: [], commands: [], listeners: [], routes: [] }
  const ctx = {
    get: (n) => services[n],
    on: (ev, fn) => { registered.listeners.push({ ev, fn }); return () => {} },
    effect: (fn) => { try { fn() } catch { /* 桩：忽略 */ } return () => {} },
    inject: (deps, cb) => {
      const scope = {
        tools: { register: (t) => { registered.tools.push(t); return () => {} } },
        commands: { register: (c) => { registered.commands.push(c); return () => {} } },
        webServer: { register: (route) => { registered.routes.push(route); return () => {} } },
      }
      cb(scope)
      return scope
    },
    registered,
  }
  return ctx
}

/** 造一个假观察结果：header + 事件（模拟 sessionQuery.observeSession 返回）。 */
function observation({
  origin = 'subagent',
  parentSession = 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb',
  descriptor = { version: 3, mode: 'continuable', provider: 'spawn', label: 'L' },
  inheritedEventCount = 0,
  agentPreset = 'standard',
} = {}) {
  const events = []
  // 继承区（应被 slice 掉）：放一条「假的、mode=one-shot」的父代 descriptor
  for (let i = 0; i < inheritedEventCount; i++) {
    events.push({ type: 'subagent/descriptor', data: { version: 3, mode: 'one-shot', provider: 'INHERITED-SHOULD-BE-IGNORED' } })
  }
  if (descriptor) events.push({ type: 'subagent/descriptor', data: descriptor })
  return {
    header: { id: '9088c5c4-38fa-46ad-8595-74c222f8fb11', origin, parentSession, agentPreset },
    events,
    inheritedEventCount,
    projections: { values: { agentPreset } },
    cursor: -1,
  }
}

/** 造一个与 rc.5 同形的 AgentModel：current() 返回 recorded 路由，select() 记录并改写。 */
function makeAgentModel({ current, log }) {
  const state = { current }
  return {
    current: () => state.current,
    select(selection) {
      log.selections.push(selection)
      state.current = { ...selection }
    },
    get state() { return state },
  }
}

/**
 * 0.2.2-rc.5 形状的 manager 桩。
 * 关键：materialize 的源码里出现 `inputs.root`（插件靠这个探测形状），
 * 首行行为与上游一致——`root` 缺失就抛 `Cannot read properties of undefined (reading 'id')`。
 */
function makeManagerRootShape(log, { agentModel } = {}) {
  const resident = new Map()
  return {
    resident,
    async resolveCreationAncestry(source, _signal, root) {
      return { root, ancestors: [source.header.parentSession], path: 'audit-x' }
    },
    materialize(inputs) {
      if (inputs.root === undefined) throw new TypeError("Cannot read properties of undefined (reading 'id')")
      inputs.signal.throwIfAborted()
      if (inputs.kind !== 'local') throw new Error(`测试桩只支持 local，收到 kind=${inputs.kind}`)
      log.materialize.push(inputs)
      const activation = {
        kind: 'local',
        childId: inputs.childId,
        provider: inputs.provider,
        root: inputs.root,
        ancestors: inputs.ancestors,
        path: inputs.path,
        agentOptions: inputs.agentOptions,
        composition: inputs.composition,
        handle: { agent: { id: inputs.childId, model: agentModel ?? makeAgentModel({ current: undefined, log }) } },
        closing: undefined,
        accepted: false,
      }
      resident.set(inputs.childId, activation)
      return Promise.resolve(activation)
    },
    async submitMaterialized(activation, content, options, parent) {
      log.submitted.push({ activation, content, options, parent })
      activation.accepted = true
      return 'msg-submitted'
    },
  }
}

/** 0.2.1 形状的 manager 桩：materialize 读 inputs.parent（无 root 概念）。 */
function makeManagerParentShape(log) {
  const resident = new Map()
  return {
    resident,
    materialize(inputs) {
      if (inputs.parent === undefined) throw new TypeError('0.2.1 形状要求 inputs.parent')
      log.materialize.push(inputs)
      const activation = { childId: inputs.childId, provider: inputs.provider, closing: undefined }
      resident.set(inputs.childId, activation)
      return Promise.resolve(activation)
    },
  }
}

/** 组装 rc.5 宿主：subagents（含 requireManager/rootOf/prompt）+ agents + sessionQuery。 */
function makeHost({ log, obs = observation(), parentLive = true, manager, config = {} } = {}) {
  const theLog = log ?? { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
  if (!theLog.selections) theLog.selections = []
  const theManager = manager ?? makeManagerRootShape(theLog)
  const parent = { id: obs.header.parentSession, session: { header: { origin: 'user' } }, status: 'idle' }
  const services = {
    agents: {
      get: (id) => (parentLive && id === parent.id ? parent : undefined),
      async resume({ resumeSessionId }) {
        theLog.resumes.push(resumeSessionId)
        return undefined // 桩：冷恢复失败（测「报错清楚」而不是「假装成功」）
      },
    },
    sessionQuery: { observeSession: async () => obs },
    subagents: {
      requireManager: () => theManager,
      rootOf: (agent) => agent,
      async prompt(request) {
        theLog.prompts.push(request)
        return { messageId: 'msg-prompt' }
      },
    },
  }
  const ctx = makeCtx(services)
  plugin.apply(ctx, config)
  return { ctx, tool: ctx.registered.tools[0], manager: theManager, log: theLog, parent }
}

const plugin = await import('../main.js')

console.log('\n=== dsh-subagent-rescue 运行期形状验证（桩 ctx）===\n')
console.log('[A] apply() 的注册行为')

// ---------- A. 注册 ----------
{
  const ctx = makeCtx({})
  plugin.apply(ctx, {})
  check('注册 1 个工具：subagent_rescue', () => {
    assert(ctx.registered.tools.length === 1, `实际 ${ctx.registered.tools.length} 个`)
    assert(ctx.registered.tools[0].name === 'subagent_rescue', `name=${ctx.registered.tools[0].name}`)
    return 'subagent_rescue'
  })
  check('注册 2 个命令：subagent-rescue + subagent-model', () => {
    const names = ctx.registered.commands.map((c) => c.name).sort()
    assert(names.length === 2, `实际 ${names.length} 个：${names.join(',')}`)
    assert(names[0] === 'subagent-model' && names[1] === 'subagent-rescue', `names=${names.join(',')}`)
    return names.join(' + ')
  })
  check('注册 tools/pre-execute 监听器', () => {
    const l = ctx.registered.listeners.find((x) => x.ev === 'tools/pre-execute')
    assert(l, '未注册 tools/pre-execute')
    return 'tools/pre-execute'
  })
  check('工具含 parameters / output.schema / output.render / execute', () => {
    const t = ctx.registered.tools[0]
    assert(t.parameters && t.parameters.type === 'object', 'parameters 非 object schema')
    for (const k of ['session_id', 'provider', 'model']) {
      assert(t.parameters.properties[k], `parameters 缺 ${k}`)
      assert(t.parameters.required?.includes(k), `required 缺 ${k}`)
    }
    assert(t.parameters.properties.dry_run, 'parameters 缺 dry_run')
    assert(t.output?.schema, '缺 output.schema')
    assert(typeof t.output?.render === 'function', 'output.render 非函数')
    assert(typeof t.execute === 'function', 'execute 非函数')
    return '形状完整'
  })
  check('output.render 返回可用的 text 块', () => {
    const t = ctx.registered.tools[0]
    const blocks = t.output.render({}, 'hello')
    assert(Array.isArray(blocks) && blocks[0]?.type === 'text' && blocks[0]?.text === 'hello', 'render 输出不符')
    return "[{type:'text', text}]"
  })
  check('命令含 input.hint 与 handler', () => {
    const c = ctx.registered.commands.find((x) => x.name === 'subagent-rescue')
    assert(c.input?.hint, '缺 input.hint')
    assert(typeof c.handler === 'function', 'handler 非函数')
    return c.input.hint
  })
}

// ---------- B. pre-execute 审批门 ----------
console.log('\n[B] pre-execute 审批门行为')
{
  const ctx = makeCtx({})
  plugin.apply(ctx, {})
  const gate = ctx.registered.listeners.find((x) => x.ev === 'tools/pre-execute').fn

  check('对 subagent_rescue 返回 {kind:"ask"}（强制审批）', () => {
    const d = gate({ name: 'subagent_rescue', arguments: { session_id: 's-1', provider: 'p', model: 'm' } }, () => { throw new Error('不应调用 next') })
    assert(d?.kind === 'ask', `kind=${d?.kind}`)
    assert(typeof d.reason === 'string' && d.reason.includes('s-1'), 'reason 未含目标会话')
    return "kind='ask'"
  })
  check('对其它工具放行（调用 next 并透传其返回值）', () => {
    const sentinel = { kind: 'allow' }
    const d = gate({ name: 'read', arguments: {} }, () => sentinel)
    assert(d === sentinel, '未透传 next() 返回值')
    return 'next() 透传'
  })
  check('arguments 缺失时不崩（降级为「未识别/未指定」）', () => {
    const d = gate({ name: 'subagent_rescue' }, () => { throw new Error('不应调用 next') })
    assert(d?.kind === 'ask', `kind=${d?.kind}`)
    assert(d.reason.includes('未识别') && d.reason.includes('未指定'), 'reason 降级文案缺失')
    return '降级安全'
  })
  check('dry_run 不经审批门（只读探测）', () => {
    const sentinel = { kind: 'allow' }
    const d = gate({ name: 'subagent_rescue', arguments: { session_id: 's-1', dry_run: true } }, () => sentinel)
    assert(d === sentinel, `未放行 dry_run，得到 ${JSON.stringify(d)}`)
    return '放行'
  })
  check('审批策略 never（danger-full-access 预设）时放行：宿主不弹窗、ask 只会被判 rejected', () => {
    const c = makeCtx({ approval: { overrideOf: () => 'never', config: { policy: 'never' } } })
    plugin.apply(c, {})
    const g = c.registered.listeners.find((x) => x.ev === 'tools/pre-execute').fn
    const sentinel = { kind: 'allow' }
    const d = g({ name: 'subagent_rescue', arguments: { session_id: 's-1', provider: 'p', model: 'm' }, agent: { session: {} } }, () => sentinel)
    assert(d === sentinel, `未放行 never 策略，得到 ${JSON.stringify(d)}`)
    return 'next() 放行'
  })
  check('审批策略 ask 时仍返回 {kind:"ask"}', () => {
    const c = makeCtx({ approval: { overrideOf: () => 'ask', config: { policy: 'ask' } } })
    plugin.apply(c, {})
    const g = c.registered.listeners.find((x) => x.ev === 'tools/pre-execute').fn
    const d = g({ name: 'subagent_rescue', arguments: { session_id: 's-1', provider: 'p', model: 'm' }, agent: { session: {} } }, () => { throw new Error('不应调用 next') })
    assert(d?.kind === 'ask', `kind=${d?.kind}`)
    assert(d.reason.includes('s-1'), 'reason 未含目标会话')
    return "kind='ask'"
  })
}

// ---------- C. 工具 execute 的门禁 ----------
console.log('\n[C] 工具 execute 的前置门禁（不触达真实 materialize）')
{
  const run = async ({ services, args, config }) => {
    const ctx = makeCtx(services)
    plugin.apply(ctx, config ?? {})
    return ctx.registered.tools[0].execute(args, { signal: undefined }).catch((e) => e)
  }
  const baseArgs = { session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11', provider: 'p', model: 'm', wait: false }

  {
    const err = await run({
      services: {
        sessionQuery: { observeSession: async () => { throw new Error('不应读会话') } },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: baseArgs,
    })
    check('缺 agents 服务 → 明确报错（不是 TypeError）', () => {
      assert(/agents 服务不可用/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: { ...baseArgs, session_id: '!!bad!!' },
    })
    check('非法 session_id → 参数校验先拦', () => {
      assert(/无效会话 id/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: { ...baseArgs, provider: '', model: '' },
    })
    check('缺 provider/model → 明确报错', () => {
      assert(/provider 与 model 必填/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        sessionQuery: { observeSession: async () => observation({ origin: 'user' }) },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: baseArgs,
    })
    check('非 subagent 会话 → 拒绝（保护普通会话）', () => {
      assert(/不是子代理会话/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        sessionQuery: { observeSession: async () => observation({ descriptor: { version: 3, mode: 'one-shot', provider: 'spawn' } }) },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: baseArgs,
    })
    check('one-shot 描述符 → 拒绝（不可续存）', () => {
      assert(/无 continuable 续存描述/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    // 父会话不存活 + resumeParent: false → 必须给出可操作提示（不静默、不假装成功）
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        sessionQuery: { observeSession: async () => observation() },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: baseArgs,
      config: { resumeParent: false },
    })
    check('父会话未存活且 resumeParent:false → 拒绝并给出可操作提示', () => {
      assert(/父会话.*未存活/.test(err?.message || ''), `message=${err?.message}`)
      assert(/GUI/.test(err.message), '提示未给出可操作路径（GUI 打开父会话）')
      return err.message
    })
  }

  {
    // 父会话不存活 + 默认配置 → 会尝试冷恢复；桩里 resume 返回 undefined，报错必须说清
    const err = await run({
      services: {
        agents: { get: () => undefined, resume: async () => undefined },
        sessionQuery: { observeSession: async () => observation() },
        subagents: { requireManager: () => makeManagerRootShape({ materialize: [], submitted: [] }) },
      },
      args: baseArgs,
    })
    check('父会话未存活且冷恢复无返回 → 报错说清（不落到 TypeError）', () => {
      assert(/冷恢复后仍未出现/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }

  {
    const err = await run({
      services: {
        agents: { get: () => ({ id: 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb' }), resume: async () => undefined },
        sessionQuery: { observeSession: async () => observation() },
        subagents: { /* 无 requireManager、无旧注册表 */ },
      },
      args: baseArgs,
    })
    check('换模型入口全缺（无 materialize、无旧注册表）→ 明确报错', () => {
      assert(/换模型复活/.test(err?.message || ''), `message=${err?.message}`)
      return err.message
    })
  }
}

// ---------- D. descriptor 切片（inheritedEventCount 生效）----------
console.log('\n[D] inheritedEventCount 切片是否生效')
{
  // 用「记录到达 materialize」的桩，把门禁测试推进到 descriptor 解析之后，
  // 从而真正区分「描述符取对/取错」。
  const run = async (obs) => {
    const log = { materialize: [], submitted: [], selections: [] }
    const manager = makeManagerRootShape(log)
    manager.materialize = function materialize(inputs) {
      if (inputs.root === undefined) throw new TypeError("Cannot read properties of undefined (reading 'id')")
      throw new Error('MATERIALIZE_REACHED')
    }
    const { tool } = makeHost({ log, obs, manager })
    return tool
      .execute({ session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11', provider: 'p', model: 'm', wait: false }, {})
      .catch((e) => e)
  }

  // 继承区(1 条 continuable) + 真实区(1 条 one-shot)。切片正确 → 取真实区 → 拒绝续存。
  const err2 = await run({
    header: { id: '9088c5c4-38fa-46ad-8595-74c222f8fb11', origin: 'subagent', parentSession: 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb' },
    events: [
      { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'INHERITED', label: 'inherited' } },
      { type: 'subagent/descriptor', data: { version: 3, mode: 'one-shot', provider: 'spawn' } },
    ],
    inheritedEventCount: 1,
    projections: { values: { agentPreset: 'standard' } },
    cursor: -1,
  })
  check('切片生效（反例）：继承区的 continuable 不被误取，真实 one-shot 被正确拒绝', () => {
    assert(/无 continuable 续存描述/.test(err2?.message || ''), `未被正确拒绝，message=${err2?.message}`)
    return '反例通过（未切片则会误放行到 materialize）'
  })

  const err1 = await run(observation({ inheritedEventCount: 2 }))
  check('切片生效（正例）：真实 continuable 能通过描述符门（触达 materialize）', () => {
    assert(/MATERIALIZE_REACHED/.test(err1?.message || ''), `未触达 materialize，message=${err1?.message}`)
    return '已通过 descriptor 门'
  })
}

// ---------- E. 宿主形状：rc.5 的 materialize 入参 ----------
console.log('\n[E] 宿主形状（rc.5：materialize 要 root/kind/ancestors/path，投递要 submitMaterialized）')
{
  const log = { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
  const { tool, parent } = makeHost({ log })
  const r = await tool.execute({
    session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
    provider: 'opencode-zen',
    model: 'deepseek-v4.1-flash-free',
    reasoning_effort: 'high',
    prompt: '续跑',
    wait: false,
  }, {}).catch((e) => ({ message: `THREW ${e?.message || e}` }))

  check('materialize 收到 rc.5 入参（kind/childId/provider/root/ancestors/path/agentOptions/composition/signal）', () => {
    const inputs = log.materialize[0]
    assert(inputs, '未调用 materialize')
    assert(inputs.kind === 'local', `kind=${inputs.kind}`)
    assert(inputs.childId === '9088c5c4-38fa-46ad-8595-74c222f8fb11', `childId=${inputs.childId}`)
    assert(inputs.provider === 'spawn', `provider（派发驱动名）=${inputs.provider}`)
    assert(inputs.root === parent, 'root 不是父 agent')
    assert(Array.isArray(inputs.ancestors) && inputs.ancestors[0] === parent.id, `ancestors=${JSON.stringify(inputs.ancestors)}`)
    assert(inputs.path === 'audit-x', `path=${inputs.path}`)
    assert(inputs.agentOptions?.provider === 'opencode-zen' && inputs.agentOptions?.model === 'deepseek-v4.1-flash-free', `agentOptions=${JSON.stringify(inputs.agentOptions)}`)
    assert(inputs.agentOptions?.reasoningEffort === 'high', 'reasoningEffort 未透传')
    assert(inputs.composition?.agentPreset === 'standard', `composition=${JSON.stringify(inputs.composition)}`)
    assert(inputs.signal && typeof inputs.signal.throwIfAborted === 'function', 'signal 缺失（rc.5 首行就会 throwIfAborted）')
    assert(!('parent' in inputs), '0.2.2 形状不应再带 parent 键（会被忽略，但语义易混）')
    return 'root + ancestors + path + kind'
  })
  check('投递走 submitMaterialized（含 source/signal/delivery，等价 accept）', () => {
    const s = log.submitted[0]
    assert(s, '未调用 submitMaterialized')
    assert(s.activation?.childId === '9088c5c4-38fa-46ad-8595-74c222f8fb11', 'activation 不对')
    assert(s.content?.[0]?.type === 'text' && s.content[0].text === '续跑', `content=${JSON.stringify(s.content)}`)
    assert(s.options?.source?.kind === 'user', `source=${JSON.stringify(s.options?.source)}`)
    assert(s.options?.signal, 'submitMaterialized 未传 signal')
    assert(s.parent === parent, 'submitMaterialized 的 parent 参数不是树根')
    assert(log.prompts.length === 0, '不该再用公开 prompt 投递新 materialize 的 activation')
    return 'submitMaterialized(activation, content, {source,signal,delivery}, root)'
  })
  check('返回消息说明已恢复并保留父子注册', () => {
    assert(typeof r === 'string' && /已通过续存管理器恢复子代理/.test(r), `result=${JSON.stringify(r)}`)
    return 'ok'
  })
  check('换模型写到 model/selection（agent.model.select），不是只改 agentOptions', () => {
    assert(log.selections.length === 1, `agent.model.select 调用次数=${log.selections.length}（0 次意味着路由根本没换）`)
    const s = log.selections[0]
    assert(s.provider === 'opencode-zen' && s.model === 'deepseek-v4.1-flash-free', `selection=${JSON.stringify(s)}`)
    assert(s.reasoningEffort === 'high', 'reasoningEffort 未写进 selection')
    // 顺序：先写 selection，再投递（投递会立刻触发第一步）
    assert(log.submitted.length === 1, '投递次数不对')
    return 'select() → submitMaterialized()'
  })
  await checkAsync('已在注册表的子代理也按请求切换路由（不再是「参数仅记录」）', () => {
    const residentLog = { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
    const model = makeAgentModel({ current: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro', reasoningEffort: 'high' }, log: residentLog })
    const manager = makeManagerRootShape(residentLog, { agentModel: model })
    const { tool: t2 } = makeHost({ log: residentLog, manager })
    manager.resident.set('9088c5c4-38fa-46ad-8595-74c222f8fb11', {
      kind: 'local',
      childId: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
      root: { id: 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb' },
      handle: { agent: { id: '9088c5c4-38fa-46ad-8595-74c222f8fb11', model } },
      closing: undefined,
    })
    return t2.execute({
      session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
      provider: 'ollama-cloud',
      model: 'deepseek-v4.1-flash:1017-cloud',
      wait: false,
    }, {}).then((out) => {
      assert(residentLog.materialize.length === 0, 'resident 不该再 materialize')
      assert(residentLog.selections.length === 1, `select 次数=${residentLog.selections.length}`)
      assert(residentLog.selections[0].model === 'deepseek-v4.1-flash:1017-cloud', `selection=${JSON.stringify(residentLog.selections[0])}`)
      assert(residentLog.prompts.length === 1, 'resident 应走公开 prompt 投递')
      assert(/已通过续存管理器恢复子代理/.test(String(out)), `out=${out}`)
      return 'resident → select + prompt'
    })
  })
  await checkAsync('宿主没有 agent.model.select → 明确报错（不静默跑旧模型）', async () => {
    const bareLog = { materialize: [], submitted: [], selections: [] }
    const manager = makeManagerRootShape(bareLog, { agentModel: { current: () => ({ provider: 'x', model: 'y' }) } })
    const { tool: t3 } = makeHost({ log: bareLog, manager })
    const err = await t3.execute({
      session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
      provider: 'p', model: 'm', wait: false,
    }, {}).then(() => null).catch((e) => e)
    assert(err, '未抛错')
    assert(/agent\.model\.select/.test(err.message), `message=${err.message}`)
    return 'unsupported → 明确报错'
  })
  check('回归：0.5.0 形状（只传 parent、不传 root）在 rc.5 上就是 Cannot read properties of undefined', () => {
    const manager = makeManagerRootShape({ materialize: [], submitted: [] })
    const err = (() => {
      try {
        manager.materialize({ childId: 'x-1', provider: 'spawn', parent: {}, agentOptions: {}, composition: {}, signal: new AbortController().signal })
        return null
      } catch (e) { return e }
    })()
    assert(err instanceof TypeError, '未复现 TypeError')
    assert(/reading 'id'/.test(err.message), `message=${err.message}`)
    return '已复现 0.5.0 的真实故障形态'
  })
}

// ---------- F. 0.2.1 形状兼容 ----------console.log('\n[F] 0.2.1 形状（materialize 读 inputs.parent）仍按 parent 调用')
{
  const log = { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
  const { tool, parent } = makeHost({ log, manager: makeManagerParentShape(log) })
  const r = await tool.execute({
    session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
    provider: 'p', model: 'm', wait: false,
  }, {}).catch((e) => ({ message: `THREW ${e?.message || e}` }))
  check('按 inputs.parent 形状调用（不带 kind/root）', () => {
    const inputs = log.materialize[0]
    assert(inputs, `未调用 materialize（message=${r.message}）`)
    assert(inputs.parent === parent, `parent 不是父 agent`)
    assert(!('root' in inputs), '不应给 0.2.1 形状传 root')
    assert(inputs.agentOptions?.model === 'm', 'agentOptions 缺失')
    return 'parent 形状'
  })
}

// ---------- G. dry_run（只读） ----------
console.log('\n[G] dry_run 只读探测')
{
  const log = { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
  const { tool } = makeHost({ log })
  const out = await tool.execute({
    session_id: '9088c5c4-38fa-46ad-8595-74c222f8fb11',
    provider: 'p', model: 'm', dry_run: true, wait: false,
  }, {}).catch((e) => `THREW ${e?.message || e}`)
  check('报告宿主形状与计划，且不触达 materialize/submit', () => {
    assert(typeof out === 'string' && /宿主能力/.test(out), `out=${out}`)
    assert(/materialize=root/.test(out), '未报出 materialize 形状')
    assert(/树根：/.test(out), '未报出树根/谱系')
    assert(log.materialize.length === 0 && log.submitted.length === 0, 'dry_run 触达了真实调用')
    return '只读'
  })
}

// ---------- H. 命令 handler ----------
console.log('\n[H] slash 命令 handler')
{
  const log = { materialize: [], submitted: [], prompts: [], resumes: [], selections: [] }
  const { ctx } = makeHost({ log })
  const h = ctx.registered.commands.find((x) => x.name === 'subagent-rescue').handler

  const call = (rawInput) => h({ rawInput, signal: undefined }).catch((e) => ({ kind: 'THREW', text: String(e?.message || e) }))

  const r1 = await call('')
  check('无参数 → 返回用法提示（kind=error）', () => {
    assert(r1.kind === 'error' && r1.text.includes('用法'), `r=${JSON.stringify(r1)}`)
    return 'kind=error'
  })

  const r2 = await call('s-1')
  check('参数不足（只给 sessionId）→ 用法提示', () => {
    assert(r2.kind === 'error' && r2.text.includes('用法'), `r=${JSON.stringify(r2)}`)
    return 'kind=error'
  })

  const r3 = await h({ rawInput: 's-1 p m', signal: { aborted: true } }).catch((e) => ({ kind: 'THREW', text: String(e?.message || e) }))
  check('已中止 signal → 返回中止（kind=error）', () => {
    assert(r3.kind === 'error' && /中止/.test(r3.text), `r=${JSON.stringify(r3)}`)
    return 'kind=error'
  })

  const r4 = await call('9088c5c4-38fa-46ad-8595-74c222f8fb11 p m --nowait')
  check('执行失败被捕获成 kind=error（不向调用方抛错）', () => {
    assert(r4.kind === 'error' || r4.kind === 'success', `kind=${r4.kind}`)
    return `kind=${r4.kind}`
  })

  const r5 = await call('9088c5c4-38fa-46ad-8595-74c222f8fb11 p m --nowait --prompt 自定义提示')
  check('--prompt / --nowait 解析后仍走同一路径（不因解析崩）', () => {
    assert(!/用法/.test(r5.text), '--prompt/--nowait 被误当成位置参数导致用法错误')
    return `kind=${r5.kind}`
  })

  const r6 = await call('9088c5c4-38fa-46ad-8595-74c222f8fb11 --dry-run')
  check('--dry-run 不需要 provider/model，直接出探测报告', () => {
    assert(r6.kind === 'success' && /宿主能力/.test(r6.text), `r=${JSON.stringify(r6)}`)
    return 'kind=success'
  })

  // 长提示词走文件：760+ 字的续跑要点没法塞进单行命令。
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'subagent-rescue-'))
  const promptFile = join(dir, 'prompt.txt')
  writeFileSync(promptFile, '文件里的续跑提示词\n第二行要点', 'utf8')

  const log2 = { materialize: [], submitted: [], prompts: [], resumes: [] }
  const host2 = makeHost({ log: log2 })
  const h2 = host2.ctx.registered.commands.find((x) => x.name === 'subagent-rescue').handler
  const r7 = await h2({ rawInput: `9088c5c4-38fa-46ad-8595-74c222f8fb11 p m --nowait --prompt-file "${promptFile}"`, signal: undefined })
  check('--prompt-file 读文件并作为提示词投递', () => {
    assert(r7.kind === 'success', `r=${JSON.stringify(r7)}`)
    const sent = log2.submitted[0]?.content?.[0]?.text
    assert(sent === '文件里的续跑提示词\n第二行要点', `实际投递=${JSON.stringify(sent)}`)
    return '提示词来自文件'
  })

  const r8 = await h2({ rawInput: '9088c5c4-38fa-46ad-8595-74c222f8fb11 p m --prompt-file "F:\\nope\\nope.txt"', signal: undefined })
  check('--prompt-file 路径不存在 → 明确报错（不静默用默认提示词）', () => {
    assert(r8.kind === 'error' && /读取 --prompt-file 失败/.test(r8.text), `r=${JSON.stringify(r8)}`)
    return 'kind=error'
  })
}

console.log(`\n=== 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) {
  console.log('\n失败项：')
  for (const f of failures) console.log(`  - ${f}`)
}
process.exit(fail ? 1 : 0)
