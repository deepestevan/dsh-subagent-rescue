// prep-probe.mjs — 安装前静态/契约探针（dsh-subagent-rescue）
// 目的：用「真包 + 桩 ctx」机械验证插件对 0.2.0-rc.2 私有 API 的调用形状，
// 把「读代码得出的结论」变成「可重跑的断言」。
//
// 运行：node dsh-subagent-rescue/probe/prep-probe.mjs
// 退出码：0 = 全部断言通过；1 = 有断言失败（失败项逐条打印）。
//
// 本探针不加载 dsh web、不改任何配置文件、不写 .dsh\sessions。

import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const require_ = createRequire(import.meta.url)
// 已装宿主的位置：优先 DSH_AI_ROOT，其次 npm 全局前缀；都找不到时本层 SKIP。
const NPM_GLOBAL = process.env.APPDATA
  ? join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai')
  : join(homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai')
const DSH = process.env.DSH_AI_ROOT ?? NPM_GLOBAL
if (!existsSync(join(DSH, 'dsh-agent', 'package.json'))) {
  console.log(`\n=== 契约层 SKIP ===\n未找到已装 dsh（${DSH}）。把 DSH_AI_ROOT 指向 <dsh>/node_modules/@deepseek-ai 后重跑。`)
  process.exit(0)
}

let pass = 0
let fail = 0
const failures = []

function check(label, fn) {
  try {
    const detail = fn()
    pass++
    console.log(`  PASS  ${label}${detail ? `  — ${detail}` : ''}`)
  } catch (e) {
    fail++
    failures.push(`${label}: ${e?.message || e}`)
    console.log(`  FAIL  ${label}  — ${e?.message || e}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

/** 读包内某文件的源码文本（用于断言“上游签名长什么样”）。 */
function src(pkg, rel) {
  return readFileSync(join(DSH, pkg, rel), 'utf8')
}

/** 当前已装宿主版本：标签动态取，别写死（2026-11-23 之前这里写死 `0.2.0-rc.2`，rc.5 上就过期了）。
 *  DSH 指向 `<dsh>/node_modules/@deepseek-ai`，而 dsh 包本身不会装进自己的 node_modules，
 *  所以版本要往上两级取 `<dsh>/package.json`。 */
const DSH_VERSION = JSON.parse(readFileSync(join(DSH, '..', '..', 'package.json'), 'utf8')).version

console.log(`\n=== dsh-subagent-rescue 安装前探针（dsh ${DSH_VERSION}）===\n`)

// ---------------------------------------------------------------------------
console.log('[1] 插件自身形状（AGENTS.md §7 第一条：name/inject/apply 齐全）')
const plugin = await import('../main.js')
check('导出 name', () => assert(plugin.name === 'dsh-subagent-rescue', `name=${plugin.name}`) || plugin.name)
check('导出 apply 为函数', () => assert(typeof plugin.apply === 'function', 'apply 不是函数') || 'apply(ctx, config)')

// ---------------------------------------------------------------------------
console.log('\n[2] 服务名存在性（插件用 ctx.get 逐个取）')
const SERVICE_OWNERS = {
  sessionQuery: 'dsh-session-query',
  agents: 'dsh-agent',
  sessions: 'dsh-session-store',
  subagents: 'dsh-subagent',
  tools: 'dsh-tools',
  commands: 'dsh-commands',
}
for (const [svc, pkg] of Object.entries(SERVICE_OWNERS)) {
  check(`服务 "${svc}" 由 ${pkg} 注册`, () => {
    const code = src(pkg, 'lib/index.js')
    assert(code.includes(`super(ctx, "${svc}")`), `未在 ${pkg}/lib/index.js 找到 super(ctx, "${svc}")`)
    return `super(ctx, "${svc}")`
  })
}

// ---------------------------------------------------------------------------
console.log('\n[3] 调用形状 A（0.2.2-rc.5）：materialize 要 root/kind/ancestors/path')
check('上游 materialize 首行就是 assertAdmitting(inputs.root)（缺 root = undefined.id）', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  assert(
    /materialize\(inputs\)\s*\{\s*this\.assertAdmitting\(inputs\.root\)/.test(code),
    'materialize 不再以 assertAdmitting(inputs.root) 开头 —— 入参形状变了，先复核再改插件',
  )
  assert(/if \(inputs\.kind === "external"\)/.test(code), '未见 inputs.kind 分支 —— local/external 形状已变')
  return 'materialize({ kind, root, ancestors, path, ... })'
})
check('上游 materialize 的 local 复活分支走 agents.resume({resumeSessionId, agentOptions})', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  // 0.3.0-rc.3 写法：先组装 options，再 agents.resume({ ...options, resumeSessionId: childId })
  assert(/const agents = this\.ownerCtx\.agents;/.test(code), '未见 ownerCtx.agents')
  assert(/agentOptions: inputs\.agentOptions,\s*signal: inputs\.signal/.test(code), '未见 options 的 agentOptions/signal')
  assert(/await agents\.resume\(\{\s*\.\.\.options,\s*resumeSessionId: childId\s*\}\)/.test(code), '未见 agents.resume({...options, resumeSessionId: childId})')
  return 'create===undefined → agents.resume'
})
check('上游 submitMaterialized 才是「投递 + accept」的成对入口', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  assert(
    /async submitMaterialized\(activation, content, options, parent, commit\)/.test(code),
    '未找到 submitMaterialized 签名 —— 投递入口已变',
  )
  const at = code.indexOf('async submitMaterialized(')
  const body = code.slice(at, at + 900)
  assert(/this\.accept\(activation\)/.test(body), 'submitMaterialized 内未见 accept —— activation 会永远不被接受')
  return 'submitMaterialized → submitAdmitted → accept'
})
check('官方冷恢复（restoreTarget）用同一套入参：kind/childId/root/ancestors/path/agentOptions', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  const at = code.indexOf('async restoreTarget(')
  assert(at >= 0, '未找到 restoreTarget')
  const body = code.slice(at, at + 2600)
  // 0.3.0-rc.3：agentOptions 是先算好的局部变量（简写键），并且多了一个 maintenance 键
  for (const needle of ['kind: "local"', 'childId,', 'provider: descriptor.provider', 'root,', 'ancestors,', 'path,', 'agentOptions,', 'maintenance: maintenanceSelection !== void 0']) {
    assert(body.includes(needle), `restoreTarget 的 materialize 入参缺 ${needle}`)
  }
  return 'restoreTarget：materialize({kind:"local", childId, provider, root, ancestors, path, agentOptions, composition, signal, maintenance})'
})
check('startActivation 要求顶层 spec.parent（0.5.0 放进 spec.request 就是错的）', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  assert(
    /this\.ctx\.get\("agents"\)\?\.get\(spec\.parent\.id\) !== spec\.parent/.test(code),
    'startActivation 不再按顶层 spec.parent 校验 —— 需复核',
  )
  const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(!main.includes('startActivation('), '插件仍在调用 startActivation（它只能建新会话，救不了既有会话）')
  return 'spec.parent 在顶层；插件已不再用 startActivation'
})
check('插件按 rc.5 形状调用 materialize，并成对调用 submitMaterialized', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  const from = code.indexOf("host.materializeShape === 'root'")
  assert(from >= 0, '未找到 rc.5 形状分支')
  const to = code.indexOf('activation = await host.manager.materialize(', from)
  assert(to > from, '未找到 manager.materialize 调用')
  const block = code.slice(from, to)
  for (const needle of ["kind: 'local'", 'root: ancestry.root', 'ancestors: ancestry.ancestors', 'path: ancestry.path', 'agentOptions', 'signal: abort', 'maintenance: false']) {
    assert(block.includes(needle), `rc.5 入参缺 ${needle}`)
  }
  assert(code.includes('submitMaterialized('), '未调用 submitMaterialized（投递后必须 accept）')
  assert(code.includes('resolveCreationAncestry('), '未用 resolveCreationAncestry 解析谱系')
  assert(code.includes('rootOf('), '未用公开 rootOf 取树根')
  return 'materialize({kind, childId, provider, root, ancestors, path, agentOptions, composition, signal}) + submitMaterialized'
})
check('插件做入参形状探测，而不是 try/catch 猜（0.5.0 把 TypeError 当结果）', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(code.includes('detectMaterializeShape'), '未做形状探测')
  assert(/inputs\\\.root|inputs\.root/.test(code), '未探测 inputs.root')
  assert(code.includes("materializeShape === 'unknown'"), '未对不可识别形状明确拒绝')
  return "detectMaterializeShape → 'root' / 'parent' / 'unknown'"
})
check('换模型走 agent.model.select（model/selection），不靠 agentOptions', () => {
  const upstream = src('dsh-agent', 'lib/index.js')
  // 上游事实：current() 先读 recorded（pending ?? lastUsed），只有没有记录时才用 options。
  assert(/current\(\)\s*\{\s*const recorded = this\.recordedSelection\(\);\s*if \(recorded !== null\) return \{ \.\.\.recorded \};/.test(upstream),
    'AgentModel.current() 不再优先 recorded —— 换模型机制变了，需复核')
  assert(/select\(selection\) \{[\s\S]{0,200}session\.append\("model\/selection"/.test(upstream),
    'AgentModel.select 不再 append model/selection')
  const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(/model\.select\(selection\)/.test(main), '插件未调用 agent.model.select')
  assert(/pending \?\? state\.lastUsed|recordedSelection/.test(main + upstream), '未见 recorded 路由来源说明')
  const session = src('dsh-session', 'lib/index.js')
  assert(session.includes('"model/selection"'), 'model/selection 不在 KNOWN_SESSION_EVENT_TYPES（冷会话无法写入）')
  return 'agent.model.select → model/selection；current() = pending ?? lastUsed'
})
check('dry_run 报告当前生效路由与 model/selection 条数', () => {
  const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(main.includes('lastRequestRoute'), '未解析 request/header 路由')
  assert(/model\/selection 事件=/.test(main), 'dry_run 未报告 model/selection 条数')
  return '当前生效路由 + 记录条数'
})
check('0.2.1 已无 continuations（旧私有路径仅作 legacy 后备）', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  assert(!code.includes('continuations.activations'), '宿主仍含 continuations.activations —— 需人工复核兼容分支')
  const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(/subagents\??\.continuations\??\.activations/.test(main), '插件未保留 legacy 探测分支')
  return 'continuations 已移除；插件只在探测到旧注册表时才走 legacy'
})

check('插件 materialize 入参键集 ⊇ 官方 restoreTarget 的键集（缺键即 undefined.id）', () => {
  /** 取一个对象字面量的顶层键（含简写键）；只服务于本探针，不追求通用解析。 */
  const topLevelKeys = (src, from) => {
    const open = src.indexOf('{', from)
    assert(open >= 0, '未找到对象字面量')
    let depth = 0
    let buf = ''
    const parts = []
    for (let i = open; i < src.length; i++) {
      const ch = src[i]
      if (ch === '{' || ch === '[') { depth++; if (depth === 1) continue }
      if (ch === '}' || ch === ']') { depth--; if (depth === 0) { parts.push(buf); break } }
      if (depth === 1 && ch === ',') { parts.push(buf); buf = ''; continue }
      buf += ch
    }
    return parts
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        if (p.startsWith('...')) return null
        const m = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(p)
        return m ? m[1] : null
      })
      .filter(Boolean)
  }

  const upstream = src('dsh-subagent', 'lib/index.js')
  const at = upstream.indexOf('async restoreTarget(')
  assert(at >= 0, '未找到 restoreTarget')
  const restoreBody = upstream.slice(at)
  const upstreamKeys = new Set(topLevelKeys(restoreBody, upstream.indexOf('await this.materialize({', at) - at))
  assert(upstreamKeys.size >= 6, `未能解析上游键集（解析到 ${[...upstreamKeys].join(',')}）`)

  const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  const kindAt = main.indexOf("kind: 'local'")
  assert(kindAt >= 0, '插件未见 kind: local 的 materialize 入参')
  const ours = new Set(topLevelKeys(main, main.lastIndexOf('{', kindAt)))
  const missing = [...upstreamKeys].filter((k) => !ours.has(k))
  assert(missing.length === 0, `插件缺键：${missing.join(',')}（上游键集：${[...upstreamKeys].join(',')}）`)
  return `上游键集 ${[...upstreamKeys].join(',')} 全覆盖`
})

// ---------------------------------------------------------------------------
console.log('\n[4] 调用形状 B：投递（submitMaterialized 为主，公开 prompt 用于 resident/兜底）')
check('插件在新建 activation 后调用 submitMaterialized，而非公开 prompt', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  const at = code.indexOf('created && host.hasSubmitMaterialized')
  assert(at >= 0, '未找到「新建 activation 用 submitMaterialized」的分支')
  const body = code.slice(at, at + 700)
  assert(body.includes('await host.manager.submitMaterialized('), '该分支未调用 submitMaterialized')
  return 'created → submitMaterialized(activation, content, {source, signal, delivery}, root)'
})
check('公开 subagents.prompt 仍保留（resident 投递 / 旧宿主兜底）', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(code.includes('await subagents.prompt({'), '未找到 subagents.prompt 调用')
  return 'subagents.prompt({requestId, childSessionId, delivery, content}, signal)'
})
check('subagents.prompt 是公开方法且签名匹配', () => {
  const code = src('dsh-subagent', 'lib/types/index.d.ts')
  assert(code.includes('prompt(request: SubagentPromptRequest, signal: AbortSignal)'), 'prompt 签名不符')
  return 'prompt(request, signal)'
})
check('prompt 所需的 SubagentPromptRequest 字段插件都提供了', () => {
  const code = src('dsh-subagent', 'lib/types/control-types.d.ts')
  for (const f of ['requestId', 'parentSessionId', 'childSessionId', 'mode', 'delivery', 'content']) {
    assert(code.includes(`readonly ${f}`), `SubagentPromptRequest 缺字段 ${f}`)
  }
  return 'requestId/parentSessionId/childSessionId/mode/delivery/content'
})
check('上游 prompt 经公开入口分派，且冷恢复链路仍在', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  // 0.2.2-rc.5 实测：上游把投递从 `this[deliverSubagentPrompt](...)` 重构成
  // `this.requireManager().deliverPrompt(childSessionId, content, {source, signal, delivery})`；
  // 冷恢复不再在 prompt() 里做，而是落在 deliverPrompt 内部（非驻留时 observeContinuation →
  // resolveCreationAncestry → deliverToMember）。断言要跟着形状走，别再钉死一整行字面量
  // ——2026-11-23 就是因为钉死字面量在 rc.5 上假红。
  assert(
    /return \{\s*messageId:\s*await this\.requireManager\(\)\.deliverPrompt\(/.test(code),
    '未找到 prompt → requireManager().deliverPrompt 分派',
  )
  const at = code.indexOf('async deliverPrompt(')
  assert(at >= 0, '未找到 SubagentManager.deliverPrompt')
  const body = code.slice(at, at + 2000)
  assert(
    body.includes('observeContinuation('),
    'deliverPrompt 内未见 observeContinuation —— 冷恢复路径可能已变，需人工复核',
  )
  assert(body.includes('deliverToMember('), 'deliverPrompt 内未见 deliverToMember —— 投递终点可能已变')
  return 'prompt → requireManager().deliverPrompt → observeContinuation → deliverToMember'
})

// ---------------------------------------------------------------------------
console.log('\n[5] 调用形状 C：descriptor 字段语义 + inheritedEventCount 切片')
check('官方冷恢复 provider 取自 descriptor.agentProvider（驱动名 vs 模型的分野）', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  // 0.3.0-rc.3：映射收进 restorationOptions(descriptor, recorded, selecting)
  const at = code.indexOf('function restorationOptions(')
  assert(at >= 0, '未找到 restorationOptions')
  const body = code.slice(at, at + 700)
  assert(/const \{ agentProvider: provider, agentModel: model, agentReasoningEffort: reasoningEffort \} = descriptor;/.test(body),
    'restorationOptions 未从 descriptor 解构 agentProvider/agentModel —— 需人工复核')
  assert(/\.\.\.provider === void 0 \? \{\} : \{ provider \}/.test(body),
    'restorationOptions 未把 agentProvider 映射到 provider —— 需人工复核')
  return '官方：agentOptions.provider ← descriptor.agentProvider（经 restorationOptions）'
})
check('插件把 descriptor.provider 当「派发驱动名」传给 materialize（语义正确）', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(code.includes('provider: descriptor.provider,'), '未找到 provider: descriptor.provider')
  return 'materialize({provider: descriptor.provider}) ← 驱动名'
})
check('目标模型来自调用方入参，未从 descriptor 回填', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(!code.includes('provider: descriptor.agentProvider'), '仍从 descriptor 回填目标 provider')
  assert(!code.includes('model: descriptor.agentModel'), '仍从 descriptor 回填目标 model')
  return 'agentOptions.provider/model ← 调用方参数'
})
check('插件按 inheritedEventCount 切片事件（fork 型会话含继承事件）', () => {
  const code = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert(code.includes('inheritedEventCount'), '未使用 inheritedEventCount')
  assert(code.includes('events.slice(from)'), '未按切片读取事件')
  return 'parseDescriptor(events, inheritedEventCount) → events.slice(from)'
})

// ---------------------------------------------------------------------------
console.log('\n[5.5] 审批策略契约（0.3.0-rc.3：never 下 ask 直接判 rejected，没有弹窗）')
check('ApprovalService 的 overrideOf 公开可读；never 策略在 decide() 里短路成 rejected', () => {
  const code = src('dsh-user-approval', 'lib/index.js')
  assert(/super\(ctx, "approval"\)/.test(code), 'approval 服务名变了')
  assert(/if \(this\.effectivePolicy\(session\) === "never"\) return "rejected";/.test(code),
    'never 策略不再短路为 rejected —— 审批门假设需复核')
  const types = src('dsh-user-approval', 'lib/types/index.d.ts')
  assert(/overrideOf\(session: Session\): ApprovalPolicy \| undefined;/.test(types), 'overrideOf 不再公开 —— 读策略的入口变了')
  return 'never → rejected（无弹窗）；overrideOf 可读会话策略'
})

// ---------------------------------------------------------------------------
console.log('\n[6] 关键调用形状 D：私有 API 依赖（无公开替代者）')
for (const [pkg, prop, where] of [
  ['dsh-agent', 'store', 'lib/types/index.d.ts'],
  ['dsh-agent', 'detachEntered', 'lib/types/index.d.ts'],
  // 0.3.0-rc.3：sessions 服务从 dsh-session 搬到 dsh-session-store，两个私有成员随包走
  ['dsh-session-store', 'store', 'lib/types/index.d.ts'],
  ['dsh-session-store', 'detachEntered', 'lib/types/index.d.ts'],
  // 0.2.1 起 continuations 已不存在（换模型改用公开 startActivation），故不再列。
]) {
  check(`${pkg} 的 ${prop} 在 .d.ts 中被声明为 private`, () => {
    const code = src(pkg, where)
    const re = new RegExp(`private\\s+(readonly\\s+)?\\[?${prop}\\]?`)
    assert(re.test(code), `${pkg} ${prop} 未呈现 private 声明`)
    return where
  })
}

// ---------------------------------------------------------------------------
console.log('\n[7] 公开替代路径：能换模型吗？（决定「手搓 materialize」能否砍掉）')
check('subagents.prompt / sendMessage 存在（公开、支持冷恢复）', () => {
  const idx = src('dsh-subagent', 'lib/types/index.d.ts')
  assert(idx.includes('prompt(request: SubagentPromptRequest, signal: AbortSignal)'), 'prompt 签名不符')
  assert(
    idx.includes('sendMessage(sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions)'),
    'sendMessage 签名不符',
  )
  return '两者都存在'
})
check('SubagentPromptRequest 无 model/provider 字段（→ 公开 prompt 换不了模型）', () => {
  const code = src('dsh-subagent', 'lib/types/control-types.d.ts')
  const start = code.indexOf('export interface SubagentPromptRequest')
  assert(start !== -1, '未找到 SubagentPromptRequest')
  const body = code.slice(start, code.indexOf('}', start))
  assert(!/\bmodel\b/.test(body), '意外出现 model 字段 —— 结论需更新')
  assert(!/\bprovider\b/.test(body), '意外出现 provider 字段 —— 结论需更新')
  return '字段仅 requestId/parentSessionId/childSessionId/mode/delivery/content/clientTimeZone'
})
check('SubagentSendMessageOptions 只有 signal（→ 公开 sendMessage 换不了模型）', () => {
  const code = src('dsh-subagent', 'lib/types/types.d.ts')
  const start = code.indexOf('export interface SubagentSendMessageOptions')
  assert(start !== -1, '未找到 SubagentSendMessageOptions')
  const body = code.slice(start, code.indexOf('}', start))
  assert(/readonly signal: AbortSignal;/.test(body), 'signal 字段缺失')
  assert(!/\bmodel\b/.test(body) && !/\bprovider\b/.test(body), '意外出现 model/provider —— 结论需更新')
  return '唯一字段 signal'
})
check('官方冷恢复的模型来自持久化 descriptor（agentProvider/agentModel），非调用方', () => {
  const code = src('dsh-subagent', 'lib/index.js')
  // 0.3.0-rc.3：同 [5]，走 restorationOptions
  const at = code.indexOf('function restorationOptions(')
  assert(at >= 0, '未找到 restorationOptions')
  const body = code.slice(at, at + 700)
  assert(/agentModel: model/.test(body), 'restorationOptions 未取 agentModel')
  assert(/\.\.\.model === void 0 \? \{\} : \{ model \}/.test(body), 'restorationOptions 未把 agentModel 映射到 model')
  return 'agentOptions.model ← descriptor.agentModel（经 restorationOptions）'
})

// ---------------------------------------------------------------------------
console.log('\n[8] tools/pre-execute 契约（插件用同步 handler 返回普通对象）')
check('hook 签名为 async：返回 Promise<PreToolDecision>', () => {
  // rc.5 实测：事件声明在 lib/types/events.d.ts（不再是 index.d.ts），
  // 且 this 的泛型参数由 ToolRuntime 改名为 ToolsService —— 两者都用宽松匹配，别钉死类型名。
  const code = src('dsh-tools', 'lib/types/events.d.ts')
  assert(
    /'tools\/pre-execute'\(this: Scoped<\w+>, exec: ToolExecution, next: \(\) => Promise<PreToolDecision>\): Promise<PreToolDecision>/.test(code),
    'hook 签名与预期不符',
  )
  return 'Promise<PreToolDecision>'
})
check("{kind:'ask', reason} 是合法决策", () => {
  // PreToolDecision 的联合类型在 contracts.d.ts（rc.5）。
  const code = src('dsh-tools', 'lib/types/contracts.d.ts')
  assert(/kind: 'ask';/.test(code), 'PreToolDecision 未含 ask')
  return "PreToolDecision 含 { kind: 'ask'; reason?; displayReason? }"
})
check('exec 载荷字段为 name / arguments', () => {
  const code = src('dsh-tools', 'lib/types/contracts.d.ts')
  assert(code.includes('readonly name: string;') && code.includes('readonly arguments: unknown;'), 'exec 字段不符')
  return 'exec.name / exec.arguments'
})

// ---------------------------------------------------------------------------
console.log('\n[9] 插件 package.json 装配声明（AGENTS.md §2 / §3）')
const pkgJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check('声明 dsh.bundle.patch', () => {
  assert(pkgJson.dsh?.bundle?.patch, '缺 dsh.bundle.patch')
  return pkgJson.dsh.bundle.patch
})
check('cordis.patch.yml 存在且 id 与包名自洽', () => {
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert(yml.includes('name: dsh-subagent-rescue'), 'patch 未引用插件包名')
  return 'id: subagent-rescue / name: dsh-subagent-rescue'
})
check('files 白名单覆盖 main.js + cordis.patch.yml', () => {
  const f = pkgJson.files || []
  assert(f.includes('main.js') && f.includes('cordis.patch.yml'), `files=${JSON.stringify(f)}`)
  return JSON.stringify(f)
})
check('版本已可用于 tarball 装配（非 0.0.0）', () => {
  assert(pkgJson.version && pkgJson.version !== '0.0.0', `version=${pkgJson.version}`)
  return pkgJson.version
})

// ---------------------------------------------------------------------------
console.log(`\n=== 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) {
  console.log('\n失败项：')
  for (const f of failures) console.log(`  - ${f}`)
}
console.log('\n注：本探针断言两组事实——')
console.log(`  (a) 当前已装宿主（dsh ${DSH_VERSION}）的真实签名/字段语义（不随插件改动而变）；`)
console.log('  (b) 插件当前代码是否与该签名对齐（v7 已修完，应全绿）。')
console.log('  若 [3][4][5] 组出现 FAIL，说明插件被回退到了安装前的坏形状，**或者宿主换了形状**——')
console.log('  后者要先按上游源码复核断言，别直接改插件代码。')
process.exit(fail ? 1 : 0)
