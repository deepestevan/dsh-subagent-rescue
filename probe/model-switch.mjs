// model-switch.mjs — 宿主半体「只换模型、不激活」的契约验证（桩 ctx，不启动 dsh）。
//
// 覆盖：
//   · POST /dsh-subagent-rescue/model：非子代理/one-shot 拒绝；live 只 select；cold resume→select→flush→dispose
//   · GET  /dsh-subagent-rescue/model/status：mode / live / previous / selectionCount
//   · 「模型已切换」提醒钩子：装到子代理 agent 上，路由变化时在 pre-step 追加一条 notice；同路由不追加
//   · 端点注册（webServer.register 的路径与 kind）
//
// 运行：node dsh-subagent-rescue/probe/model-switch.mjs

const target = await import('../main.js')

let pass = 0, fail = 0
const failures = []
async function check(label, fn) {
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
const assert = (c, m) => { if (!c) throw new Error(m) }

const CHILD = '11111111-2222-4333-8444-555555555555'
const PARENT = 'session-66666666-7777-4888-9999-aaaaaaaaaaaa'

function observation({ origin = 'subagent', mode = 'continuable', withHeader = true } = {}) {
  const events = [{ type: 'subagent/descriptor', data: { version: 3, mode, provider: 'spawn', label: 'L' } }]
  if (withHeader) {
    events.push({ type: 'request/header', seq: 13, data: { header: { config: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro', reasoningEffort: 'high' } } } })
  }
  return {
    header: { id: CHILD, origin, parentSession: PARENT, agentPreset: 'standard' },
    events,
    inheritedEventCount: 0,
    projections: { values: { agentPreset: 'standard' } },
    cursor: -1,
  }
}

/** 记录 select/append/notice 的 agent 桩。 */
function makeAgent({ live = true, ctxRecorder } = {}) {
  const state = { current: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro', reasoningEffort: 'high' } }
  const agent = {
    id: CHILD,
    session: {
      header: { id: CHILD, origin: 'subagent' },
      requestHeader: () => ({ config: state.current }),
      append: (type, data) => ctxRecorder?.appends.push({ type, data }),
    },
    ctx: {
      effect: (fn) => { const d = fn(); ctxRecorder?.effects.push(d); return d },
      on: (ev, fn) => { ctxRecorder?.listeners.push({ ev, fn, opts: arguments[2] }); return () => {} },
    },
    model: {
      current: () => state.current,
      select: (sel) => { ctxRecorder?.selections.push(sel); state.current = { ...sel } },
    },
  }
  if (!live) delete agent.ctx
  return { agent, state }
}

function makeCtx({ obs = observation(), live = false, llmThrows = false } = {}) {
  const rec = { selections: [], appends: [], listeners: [], effects: [], resumed: [], disposed: 0, flushed: 0, routes: [], commands: [] }
  const { agent } = makeAgent({ live, ctxRecorder: rec })
  const services = {
    sessionQuery: { observeSession: async () => obs },
    llm: {
      resolveCallConfig: async () => {
        if (llmThrows) throw new Error('unknown model')
        return {}
      },
    },
    agents: {
      get: (id) => (live && id === CHILD ? agent : undefined),
      resume: async ({ resumeSessionId }) => {
        rec.resumed.push(resumeSessionId)
        return { agent, dispose: async () => { rec.disposed += 1 } }
      },
    },
    sessions: { flush: async () => { rec.flushed += 1 } },
    webServer: { register: (route) => { rec.routes.push(route); return () => {} } },
  }
  const ctx = {
    get: (n) => services[n],
    on: (ev, fn) => { rec.listeners.push({ ev, fn }); return () => {} },
    effect: (fn) => { const d = fn(); rec.effects.push(d); return d },
    inject: (deps, cb) => cb({
      webServer: services.webServer,
      tools: { register: () => () => {} },
      commands: { register: (c) => { rec.commands.push(c); return () => {} } },
    }),
  }
  return { ctx, rec }
}

function makeReq(method, body, url = '/dsh-subagent-rescue/model') {
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
}

function makeRes() {
  const res = { status: 0, body: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.body = text ? JSON.parse(text) : null }
  return res
}

const post = async (ctx, body) => {
  const res = makeRes()
  await target.modelSwitchHandler(ctx, makeReq('POST', body), res)
  return res
}

console.log('\n=== 子代理模型切换（宿主半体，桩 ctx）===\n')

await check('端点注册两条路径（kind=exact）', () => {
  const { ctx, rec } = makeCtx()
  target.apply(ctx, {})
  const paths = rec.routes.map((r) => r.path).sort()
  assert(paths.includes('/dsh-subagent-rescue/model'), `实际 ${paths.join(',')}`)
  assert(paths.includes('/dsh-subagent-rescue/model/status'), `实际 ${paths.join(',')}`)
  assert(rec.routes.every((r) => r.kind === 'exact'), 'endpoint 不是 exact 路由')
  return paths.join(' + ')
})

await check('普通会话 → 409 拒绝（模型选择器只对子代理开放）', async () => {
  const { ctx } = makeCtx({ obs: observation({ origin: 'user' }) })
  const res = await post(ctx, { sessionId: CHILD, provider: 'p', model: 'm' })
  assert(res.status === 409, `status=${res.status}`)
  assert(/不是子代理会话/.test(res.body.error), res.body.error)
  return '409'
})

await check('one-shot 子代理 → 409 拒绝（没有续存状态）', async () => {
  const { ctx } = makeCtx({ obs: observation({ mode: 'one-shot' }) })
  const res = await post(ctx, { sessionId: CHILD, provider: 'p', model: 'm' })
  assert(res.status === 409, `status=${res.status}`)
  assert(/没有续存状态/.test(res.body.error), res.body.error)
  return '409'
})

await check('参数缺失 → 400', async () => {
  const { ctx } = makeCtx()
  const a = await post(ctx, { sessionId: CHILD })
  assert(a.status === 400 && /provider 与 model 必填/.test(a.body.error), JSON.stringify(a.body))
  const b = await post(ctx, { provider: 'p', model: 'm' })
  assert(b.status === 400 && /sessionId 必填/.test(b.body.error), JSON.stringify(b.body))
  return '400'
})

await check('模型不可用 → 500 且带可读原因（不落盘任何选择）', async () => {
  const { ctx, rec } = makeCtx({ llmThrows: true })
  const res = await post(ctx, { sessionId: CHILD, provider: 'p', model: 'm' })
  assert(res.status === 500, `status=${res.status}`)
  assert(/模型 p\/m 不可用/.test(res.body.error), res.body.error)
  assert(rec.selections.length === 0, '不该写入选择')
  return '500'
})

await check('live 子代理：只写 model/selection，不 resume、不投递', async () => {
  const { ctx, rec } = makeCtx({ live: true })
  const res = await post(ctx, { sessionId: CHILD, provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1017-cloud', reasoningEffort: 'high' })
  assert(res.status === 200, JSON.stringify(res.body))
  assert(res.body.applied === 'live', `applied=${res.body.applied}`)
  assert(rec.selections.length === 1, `select 次数=${rec.selections.length}`)
  assert(rec.selections[0].model === 'deepseek-v4.1-flash:1017-cloud', JSON.stringify(rec.selections[0]))
  assert(rec.resumed.length === 0, 'live 会话不该 resume')
  assert(res.body.previous?.model === 'kimi-k3.1-pro', `previous=${JSON.stringify(res.body.previous)}`)
  return 'applied=live'
})

await check('冷子代理：resume → select → flush → dispose，且 applied=pending', async () => {
  const { ctx, rec } = makeCtx({ live: false })
  const res = await post(ctx, { sessionId: CHILD, provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1017-cloud' })
  assert(res.status === 200, JSON.stringify(res.body))
  assert(res.body.applied === 'pending', `applied=${res.body.applied}`)
  assert(rec.resumed.length === 1 && rec.resumed[0] === CHILD, `resumed=${JSON.stringify(rec.resumed)}`)
  assert(rec.selections.length === 1, '未写入选择')
  assert(rec.flushed === 1, `flush 次数=${rec.flushed}`)
  assert(rec.disposed === 1, `dispose 次数=${rec.disposed}（临时 agent 必须释放）`)
  return 'resume→select→flush→dispose'
})

await check('提醒钩子：装到子代理 agent，路由变化时 pre-step 追加一条 model-selection 通知', async () => {
  const { ctx, rec } = makeCtx({ live: true })
  const res = await post(ctx, { sessionId: CHILD, provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert(res.status === 200, JSON.stringify(res.body))
  const listener = rec.listeners.find((l) => l.ev === 'agent/pre-step')
  assert(listener, '未注册 agent/pre-step 提醒钩子')
  // 模拟下一步：路由已变（opencode-go）而上一份 request/header 仍是 kimi
  const next = async () => ({ kind: 'proceed', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  const decision = await listener.fn({
    agent: { session: { requestHeader: () => ({ config: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro' } }) } },
    messages: [{ role: 'user' }],
    signal: { aborted: false },
    step: 1,
    modelSelection: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  }, next)
  assert(Array.isArray(decision.messages) && decision.messages.length === 2, `messages=${decision.messages?.length}`)
  const notice = decision.messages[1]
  assert(notice.source?.kind === 'model-selection' && notice.source.form === 'notice', JSON.stringify(notice.source))
  assert(/\[model changed: .*kimi-k3\.1-pro.*opencode-go\/deepseek-v4\.1-flash\]/.test(notice.content[0].text), notice.content[0].text)
  return 'notice appended'
})

await check('提醒钩子：同路由不追加（不刷屏）', async () => {
  const { ctx, rec } = makeCtx({ live: true })
  await post(ctx, { sessionId: CHILD, provider: 'ollama-cloud', model: 'kimi-k3.1-pro' })
  const listener = rec.listeners.find((l) => l.ev === 'agent/pre-step')
  const next = async () => ({ kind: 'proceed', messages: [{ role: 'user' }] })
  const decision = await listener.fn({
    agent: { session: { requestHeader: () => ({ config: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro' } }) } },
    messages: [{ role: 'user' }],
    signal: { aborted: false },
    step: 2,
    modelSelection: { provider: 'ollama-cloud', model: 'kimi-k3.1-pro' },
  }, next)
  assert(decision.messages.length === 1, `不应追加，实际 ${decision.messages.length}`)
  return 'no notice'
})

await check('GET status：报告 mode/live/previous/selectionCount', async () => {
  const { ctx } = makeCtx({ live: false })
  const res = makeRes()
  await target.modelStatusHandler(ctx, makeReq('GET', undefined, `/dsh-subagent-rescue/model/status?sessionId=${CHILD}`), res)
  assert(res.status === 200, JSON.stringify(res.body))
  assert(res.body.mode === 'continuable', `mode=${res.body.mode}`)
  assert(res.body.live === false, `live=${res.body.live}`)
  assert(res.body.previous?.model === 'kimi-k3.1-pro', JSON.stringify(res.body.previous))
  assert(res.body.selectionCount === 0, `selectionCount=${res.body.selectionCount}`)
  return 'ok'
})

await check('/subagent-model 命令：只记录并说明生效时机', async () => {
  const { ctx, rec } = makeCtx({ live: false })
  target.apply(ctx, {})
  const cmd = rec.commands.find((c) => c.name === 'subagent-model')
  assert(cmd, `未注册，实际 ${rec.commands.map((c) => c.name).join(',')}`)
  const out = await cmd.handler({ rawInput: `${CHILD} ollama-cloud deepseek-v4.1-flash:1017-cloud high`, signal: undefined })
  assert(out.kind === 'success', JSON.stringify(out))
  assert(/下次恢复该子代理时生效/.test(out.text), out.text)
  return 'ok'
})

console.log(`\n=== 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) {
  console.log('\n失败项：')
  for (const f of failures) console.log(`  - ${f}`)
}
process.exit(fail ? 1 : 0)
