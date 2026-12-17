// dsh-subagent-rescue — 抢救已结束/已失败的子代理会话：换模型续跑、保留上下文、保留父子注册。
//
// ── v9 / 0.6.0（2026-12-07，按 dsh 0.2.2-rc.5 实测重写）─────────────────────────
// 0.2.2 把私有复活入口的形状改成了「树根 + 创建谱系」：
//   materialize({ kind:'local', childId, provider, root, ancestors, path, agentOptions, composition, signal })
// 只按 0.2.1 的形状传 `parent` 时，rc.5 的 `materialize` 首行 `assertAdmitting(inputs.root)` 会去读
// `undefined.id`，调用方只能看到 `Cannot read properties of undefined (reading 'id')`。
// 公开 startActivation 同样要求 **顶层** `spec.parent`（早期版本放在 spec.request 里），
// 而且它对已存在的 childId 会抛 DUPLICATE_CHILD —— 它只能建新会话，救不了既有会话。
// 结论：复活既有子会话只有 `manager.materialize` 一条路（官方冷恢复 restoreTarget 也走它）。
//
// 投递与「接受」必须成对：materialize 只产出 activation（未 accepted，没有结算观察者）；
// 只有 submitMaterialized 会做 accept（watchLocalSettlement + 关闭 + 给父会话送结算消息）。
// 直接拿公开 prompt() 投递一个刚 materialize 的 activation，会让它永远不被 accepted。
//
// 形状探测（不再靠 try/catch 猜）：manager.materialize 的源码里出现 `inputs.root` 的宿主按
// 0.2.2 形状调用，出现 `inputs.parent` 的按 0.2.1 形状调用；都不匹配就报明确诊断，
// 而不是把一个 TypeError 当结果。这是 0.5.0 最伤人的地方：真原因被包成
// 「startActivation 失败：…」甩给用户。
//
// ── 原理（原始调研 2026-09-13）────────────────────────────────────────────────
//   · 官方 GUI/API 对 origin=subagent 的会话在 resume/create/selectModel 一律拒绝
//     （api-session-controller 的 ApiSessionSubagentOwnership）；底层 ctx.agents.resume() 无该守卫，
//     但直接走它会得到「活着但没户口」的 agent（不在续存注册表里，send_message 回父代理被拒）。
//   · 正解：走续存管理器的 materialize（与官方冷恢复同路径，但 agentOptions 可自定义 → 换模型），
//     其内部完成 agents.resume + 完整 Activation 装配（inbox/ancestry/ownedChildren/observer/结算监听），
//     父子注册天然保留。
//   · 三种状态：
//       - 已在注册表（resident）        → 直接投递（同时把要求的路由写成 model/selection）
//       - 未存活                        → materialize（新模型）+ submitMaterialized 投递并接受
//       - 存活但不在注册表（旧版孤儿）   → 先退休（flush+detach）再 materialize
//   · 换模型的实际落点是会话里的 `model/selection` 事件（agent.model.select），**不是** agentOptions：
//     `AgentModel.current()` 读的是 `pending ?? lastUsed`，只要会话跑过请求，agentOptions 就会被忽略
//     （2026-12-07 由会话实测发现：目标会话 0 条 model/selection、request/header 仍是旧路由）。
//   · 父会话必须存活且是树根：抢救不会替你打开父会话（0.6.0 起可由本插件冷恢复父会话，见 resumeParent）。
//
// 用法：
//   工具  subagent_rescue {session_id, provider, model, reasoning_effort?, prompt?, wait?, dry_run?}
//   命令  /subagent-rescue <sessionId> <provider> <model> [effort] [--wait|--nowait] [--dry-run]
//         [--prompt <文本> | --prompt-file <路径>]     ← 长提示词用文件，避免被单行输入截断
// 安全：
//   · 只接受 origin=subagent 的持久化会话（普通会话请用 GUI 模型选择器）；
//   · 存活但正在运行（busy）的孤儿 agent 拒绝退休（等它结束）；
//   · 可选的模型白名单校验（config.allowedRoutes，未配置则放行）；
//   · dry_run 只读：探测宿主形状 + 解析谱系，不恢复、不投递、不产生任何会话写入。

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const name = 'dsh-subagent-rescue'

// 会话 id 允许格式：session-<uuid>（普通会话）或裸 <uuid>（子代理会话，实测无前缀）
const SESSION_ID_RE = /^[A-Za-z0-9-]{10,80}$/

const DEFAULT_PROMPT = '继续你未完成的任务，完成所有未完成的工作，并给出最终结果报告。'

// ---------------------------------------------------------------------------
// defineTool 等价物（内联，避免热载路径下 bare import 解析问题）
// ---------------------------------------------------------------------------

/** 把扁平参数描述转成 JSON Schema（仅本插件用到的子集）。 */
function paramsToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, p] of Object.entries(spec)) {
    properties[key] = { type: p.type, description: p.description }
    if (p.required) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

// ---------------------------------------------------------------------------
// 宿主形状探测
// ---------------------------------------------------------------------------

/** 取函数源码文本（方法被压缩过也没关系：只找 `inputs.root` / `inputs.parent` 这种解构痕迹）。 */
function fnSource(fn) {
  try {
    return Function.prototype.toString.call(fn)
  } catch {
    return ''
  }
}

/**
 * 判定 SubagentManager 的 materialize 入参形状。
 * 返回 'root'（0.2.2+：{kind, root, ancestors, path, ...}）、'parent'（0.2.1：{parent, ...}）
 * 或 'unknown'。unknown 时调用方必须报诊断而不是继续调用 —— 猜错的代价是 TypeError。
 */
function detectMaterializeShape(manager) {
  const materialize = manager?.materialize
  if (typeof materialize !== 'function') return 'missing'
  const src = fnSource(materialize)
  if (/inputs\.root|assertAdmitting\(inputs\.root\)/.test(src)) return 'root'
  if (/inputs\.parent/.test(src)) return 'parent'
  return 'unknown'
}

/** 一次性汇总宿主能力（供救援与 dry_run 共用）。 */
function probeHost(subagents) {
  let manager
  let managerError
  try {
    manager = typeof subagents?.requireManager === 'function' ? subagents.requireManager() : undefined
  } catch (e) {
    managerError = e?.message || String(e)
  }
  const shape = detectMaterializeShape(manager)
  return {
    manager,
    managerError,
    materializeShape: shape,
    hasAncestry: typeof manager?.resolveCreationAncestry === 'function',
    hasSubmitMaterialized: typeof manager?.submitMaterialized === 'function',
    hasRootOf: typeof subagents?.rootOf === 'function',
    hasPrompt: typeof subagents?.prompt === 'function',
    legacyRegistry: subagents?.continuations?.activations,
  }
}

function describeHost(host) {
  return [
    `materialize=${host.materializeShape}`,
    `resolveCreationAncestry=${host.hasAncestry ? 'yes' : 'no'}`,
    `submitMaterialized=${host.hasSubmitMaterialized ? 'yes' : 'no'}`,
    `rootOf=${host.hasRootOf ? 'yes' : 'no'}`,
    `prompt=${host.hasPrompt ? 'yes' : 'no'}`,
    ...(host.managerError ? [`requireManager 抛错：${host.managerError}`] : []),
  ].join(' / ')
}

// ---------------------------------------------------------------------------
// 辅助：读会话、解析 descriptor、退休孤儿
// ---------------------------------------------------------------------------

/** 读持久化会话（header + 全量事件 + 投影）。 */
async function observeSession(ctx, sessionId, signal) {
  const sessionQuery = ctx.get('sessionQuery')
  if (!sessionQuery || typeof sessionQuery.observeSession !== 'function') {
    throw new Error('sessionQuery 服务不可用')
  }
  let observation
  try {
    observation = await sessionQuery.observeSession(sessionId, { ...(signal ? { signal } : {}) })
  } catch (e) {
    throw new Error(`读取会话 ${sessionId} 失败：${e?.message || String(e)}`)
  }
  if (!observation?.header || !Array.isArray(observation.events)) {
    throw new Error(`会话 ${sessionId} 无 header/事件（可能已损坏）`)
  }
  return observation
}

/** 从会话事件里取最后一个 subagent/descriptor（续存描述：provider/persona/toolFilter/mode）。
 *
 * 必须从 inheritedEventCount 起切片：fork 型子代理的事件流里含**继承自父会话**的事件，
 * 全量 fold 可能取到父代的 descriptor（上游 restoreTarget 同样做 slice）。
 */
function parseDescriptor(events, inheritedEventCount) {
  const from = Number.isInteger(inheritedEventCount) && inheritedEventCount > 0 ? inheritedEventCount : 0
  let descriptor
  for (const e of events.slice(from)) {
    if (e?.type === 'subagent/descriptor') descriptor = e.data
  }
  return descriptor
}

/** 退休一个「存活但不在续存注册表」的孤儿 agent（flush + detach session + detach agent）。 */
async function retireOrphan(ctx, sessionId, agent) {
  if (agent && agent.status === 'running') {
    throw new Error(`会话 ${sessionId} 的 agent 正在运行中；等它结束后再抢救重建（不中断工作中的子代理）`)
  }
  const sessions = ctx.get('sessions')
  const sEntry = sessions?.store?.get ? sessions.store.get(sessionId) : undefined
  if (sEntry) {
    try { if (sessions.flush) await sessions.flush(sEntry.session) } catch { /* 忽略 */ }
    try { if (sessions.detachEntered) sessions.detachEntered(sEntry) } catch { /* 忽略 */ }
  }
  const agents = ctx.get('agents')
  const aEntry = agents?.store?.get ? agents.store.get(sessionId) : undefined
  if (aEntry) {
    try { if (agents.detachEntered) agents.detachEntered(aEntry) } catch { /* 忽略 */ }
  }
}

/** 读注册表里该 childId 的 activation（resident 是 Map；读不到就当没有）。 */
function residentActivation(manager, childId) {
  const resident = manager?.resident
  if (resident && typeof resident.get === 'function') return resident.get(childId)
  return undefined
}

/** 读会话最后一条 request/header 的路由（= `modelSelection` 投影的 lastUsed 来源）。 */
function lastRequestRoute(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e?.type !== 'request/header') continue
    const config = e.data?.header?.config
    if (config?.provider && config?.model) {
      return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
    }
  }
  return undefined
}

/**
 * 把目标路由写进子会话。
 *
 * 为什么必须写：`AgentModel.current()` 的实现是 `pending ?? lastUsed`，**不是** agentOptions——
 * 只要会话里有过 request/header，lastUsed 就非空，resume 时传的 agentOptions 路由会被忽略。
 * 唯一能真正换路由的记录是 `model/selection` 事件（`AgentModel.select()` 就是 append 它），
 * 下一步/下一次恢复读取投影时以它为准。0.5/0.6.0 只改 agentOptions，等于没换模型。
 *
 * @returns {'unchanged'|'applied'|'unsupported'} 结果；unsupported 表示宿主没有 agent.model.select。
 */
function applyRoute(activation, agents, sessionId, selection) {
  const agent = activation?.handle?.agent ?? agents.get(sessionId)
  const model = agent?.model
  if (!model || typeof model.select !== 'function') return 'unsupported'
  const current = typeof model.current === 'function' ? model.current() : undefined
  const same = Boolean(current)
    && current.provider === selection.provider
    && current.model === selection.model
    && (selection.reasoningEffort === undefined || current.reasoningEffort === selection.reasoningEffort)
  if (same) return 'unchanged'
  model.select(selection)
  return 'applied'
}

/** 父会话必须存活：存活直接用；否则按配置冷恢复（resume 只加载，不跑回合）。 */
async function ensureParent(agents, parentSessionId, abort, { resumeParent }) {
  const live = agents.get(parentSessionId)
  if (live) return { parent: live, resumed: false }
  if (!resumeParent) {
    throw new Error(`父会话 ${parentSessionId} 未存活，无法建立父子注册；请先在 GUI 打开父会话再抢救（或允许 resumeParent）`)
  }
  let handle
  try {
    handle = await agents.resume({ resumeSessionId: parentSessionId, signal: abort })
  } catch (e) {
    throw new Error(`父会话 ${parentSessionId} 未存活且冷恢复失败：${e?.message || String(e)}`)
  }
  const parent = handle?.agent ?? agents.get(parentSessionId)
  if (!parent) throw new Error(`父会话 ${parentSessionId} 冷恢复后仍未出现在 agents 注册表里`)
  return { parent, resumed: true }
}

/**
 * 解析「树根 + 创建谱系 + 名字路径」。
 * 官方实现是 manager.resolveCreationAncestry(source, signal, root)；缺它时只在
 * 「父会话本身就是树根」（直接子会话）这一种可判定的情形下降级，其余情形明确拒绝，
 * 不猜谱系 —— 猜错会把子会话挂到错误的树上。
 */
async function resolveAncestry(host, observation, parent, root, signal) {
  if (host.hasAncestry) return await host.manager.resolveCreationAncestry(observation, signal, root)
  if (root && root.id === parent.id) return { root, ancestors: [parent.id], path: undefined }
  throw new Error('宿主缺少 resolveCreationAncestry 且父会话不是树根：无法确定创建谱系，已拒绝（不猜）')
}

// ---------------------------------------------------------------------------
// 核心：抢救流程
// ---------------------------------------------------------------------------

/**
 * 只读探测：宿主形状 + 目标会话前提 + 谱系解析结果 + 计划动作。不恢复、不投递。
 * 用于回答「这个宿主版本上插件能不能跑」，也是抢救前的自检。
 */
async function inspectCore(ctx, opts, signal) {
  const { sessionId, provider, model } = opts
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`无效会话 id "${sessionId}"（应为 session-<uuid> 或裸 uuid）`)
  const abort = signal ?? new AbortController().signal
  const agents = ctx.get('agents')
  if (!agents) throw new Error('agents 服务不可用')
  const subagents = ctx.get('subagents')
  if (!subagents) throw new Error('subagents 服务不可用')
  const host = probeHost(subagents)
  const observation = await observeSession(ctx, sessionId, abort)
  const { header, events, inheritedEventCount } = observation
  const descriptor = parseDescriptor(events, inheritedEventCount)
  const parentSessionId = header.parentSession
  const parentLive = Boolean(parentSessionId && agents.get(parentSessionId))
  const lines = []
  lines.push(`宿主能力：${describeHost(host)}`)
  lines.push(`目标会话：origin=${header.origin} parentSession=${parentSessionId ?? '（无）'} 事件=${events.length} 切片起点=${inheritedEventCount}`)
  lines.push(`续存描述：${descriptor ? `mode=${descriptor.mode} provider=${descriptor.provider} 原模型=${descriptor.agentProvider ?? '?'}/${descriptor.agentModel ?? '?'}` : '（无）'}`)
  const route = lastRequestRoute(events)
  const recordedSelections = events.filter((e) => e?.type === 'model/selection').length
  lines.push(`当前生效路由：${route ? `${route.provider}/${route.model}${route.reasoningEffort ? `（effort=${route.reasoningEffort}）` : ''}` : '（无 request/header）'}；model/selection 事件=${recordedSelections} 条`)
  lines.push('换模型写入口：agent.model.select → 追加 model/selection 事件（agentOptions 会被 recorded 路由覆盖，不能用来换模型）')
  lines.push(`父会话：${parentLive ? '存活' : '未存活（抢救时会按 resumeParent 冷恢复）'}`)
  lines.push(`目标 agent：${agents.get(sessionId) ? '存活' : '未存活'}；注册表内 activation：${residentActivation(host.manager, sessionId) ? '有' : '无'}`)
  if (descriptor?.mode === 'continuable' && parentSessionId && header.origin === 'subagent') {
    try {
      const parent = agents.get(parentSessionId)
      const root = parent && host.hasRootOf ? subagents.rootOf(parent) : undefined
      const ancestry = await resolveAncestry(host, observation, parent ?? { id: parentSessionId }, root, abort)
      lines.push(`树根：${ancestry.root?.id ?? '（未知）'}；谱系：${JSON.stringify(ancestry.ancestors)}；名字路径：${ancestry.path ?? '（未命名）'}`)
    } catch (e) {
      lines.push(`谱系解析：${e?.message || String(e)}`)
    }
  }
  lines.push(`计划：${descriptor?.mode === 'continuable' ? 'materialize（新模型 ' + `${provider ?? '?'}/${model ?? '?'}` + '）+ submitMaterialized 投递' : '拒绝（无 continuable 描述）'}`)
  return { ok: true, waiting: false, dryRun: true, message: lines.join('\n') }
}

async function rescueSubagentCore(ctx, opts, signal) {
  const { sessionId, provider, model, reasoningEffort, prompt, wait } = opts
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`无效会话 id "${sessionId}"（应为 session-<uuid> 或裸 uuid）`)
  if (!provider || !model) throw new Error('provider 与 model 必填')
  const abort = signal ?? new AbortController().signal

  // 可选白名单校验（config.allowedRoutes 形态：{provider, model}[]）
  if (Array.isArray(opts.allowedRoutes) && opts.allowedRoutes.length) {
    const ok = opts.allowedRoutes.some((r) => r.provider === provider && r.model === model)
    if (!ok) throw new Error(`路由 "${provider}/${model}" 不在允许列表（allowedRoutes）中，已拒绝`)
  }

  const agents = ctx.get('agents')
  if (!agents || typeof agents.resume !== 'function') throw new Error('agents 服务不可用')
  const subagents = ctx.get('subagents')
  if (!subagents) throw new Error('subagents 服务不可用')
  const host = probeHost(subagents)
  // 复活入口判定：0.2.2+ / 0.2.1 都是 manager.materialize（形状不同），0.2.0 是旧注册表。
  const canMaterialize = host.materializeShape === 'root' || host.materializeShape === 'parent'
  const canLegacy = Boolean(host.legacyRegistry && typeof host.legacyRegistry.materialize === 'function')
  if (!canMaterialize && !canLegacy) {
    throw new Error(`本宿主没有可用的「换模型复活」入口（${describeHost(host)}）。`
      + '若 dsh 刚升级，先按上游 dsh-subagent 的 materialize 入参形状复核本插件（probe/prep-probe.mjs）。')
  }
  if (host.materializeShape === 'unknown') {
    throw new Error(`SubagentManager.materialize 的入参形状无法识别（${describeHost(host)}）：`
      + '既不是 inputs.root（0.2.2+）也不是 inputs.parent（0.2.1）。按上游源码复核后再调用，不要猜。')
  }

  const observation = await observeSession(ctx, sessionId, abort)
  const { header, events, inheritedEventCount } = observation
  if (header.origin !== 'subagent') {
    throw new Error(`会话 ${sessionId} 不是子代理会话（origin=${header.origin}）；本工具只抢救子代理会话，普通会话请用 GUI 模型选择器`)
  }

  const descriptor = parseDescriptor(events, inheritedEventCount)
  if (!descriptor || descriptor.mode !== 'continuable') {
    throw new Error(`会话 ${sessionId} 无 continuable 续存描述（mode=${descriptor?.mode ?? 'none'}），无法经续存管理器恢复`)
  }

  const parentSessionId = header.parentSession
  if (!parentSessionId) throw new Error(`会话 ${sessionId} 的 header 缺 parentSession，无法建立父子注册`)

  const agentOptions = {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
  // 组合信息：preset 取投影（官方 restoreTarget 同源），persona/toolFilter 是历史字段。
  const projectedPreset = observation.projections?.values?.agentPreset
  if (projectedPreset === undefined && events.some((e) => e?.type === 'agent-preset/selected')) {
    throw new Error(`会话 ${sessionId} 有 agent-preset/selected 但没有 agentPreset 投影，无法安全恢复（缺 preset 依据）`)
  }
  const composition = {
    agentPreset: projectedPreset ?? header.agentPreset,
    persona: descriptor.persona,
    toolFilter: descriptor.toolFilter,
  }

  // 状态分派：resident → 直接投递；孤儿 → 退休后复活；未存活 → 复活
  let activation = residentActivation(host.manager, sessionId)
  const wasResident = Boolean(activation) && activation.closing === undefined
  let created = false
  let messageId

  if (!wasResident) {
    if (activation && activation.closing !== undefined) {
      throw new Error(`会话 ${sessionId} 的 activation 正在关闭中，请稍后重试`)
    }
    const live = agents.get(sessionId)
    if (live) await retireOrphan(ctx, sessionId, live)

    const { parent, resumed } = await ensureParent(agents, parentSessionId, abort, {
      resumeParent: opts.resumeParent !== false,
    })
    const root = host.hasRootOf ? subagents.rootOf(parent) : (parent.session?.header?.origin === 'subagent' ? undefined : parent)
    if (!root) throw new Error('父会话属于其它子代理树且宿主未提供 rootOf：无法确定树根，已拒绝')
    const ancestry = await resolveAncestry(host, observation, parent, root, abort)

    if (canMaterialize) {
      // 0.3.0-rc.3 起 materialize 认 `maintenance`：true 只给「选模型」的冷恢复用（不占容量槽、
      // 不发 subagent/start|end，而且 submitMaterialized 会拒绝投递）。抢救要投递消息并照常跑回合，
      // 必须走普通路径；显式写 false 让契约对齐（判据是 `=== true`，false 与省略等效）。
      const inputs = host.materializeShape === 'root'
        // 0.2.2+：树根 + 创建谱系（缺一项就是 undefined.id）
        ? {
            kind: 'local',
            childId: sessionId,
            provider: descriptor.provider,
            root: ancestry.root,
            ancestors: ancestry.ancestors,
            path: ancestry.path,
            agentOptions,
            composition,
            signal: abort,
            maintenance: false,
          }
        // 0.2.1：parent 形状（保留兼容；当前宿主不会走到这里）
        : {
            childId: sessionId,
            provider: descriptor.provider,
            parent,
            agentOptions,
            composition,
            signal: abort,
          }
      try {
        activation = await host.manager.materialize(inputs)
        created = true
      } catch (e) {
        throw new Error(`materialize 恢复失败（形状 ${host.materializeShape}）：${e?.message || String(e)}`)
      }
    } else {
      // 0.2.0 旧注册表（宿主已不再使用，仅作最后兜底）
      try {
        activation = await host.legacyRegistry.materialize({
          childId: sessionId,
          provider: descriptor.provider,
          parent,
          agentOptions,
          composition,
          signal: abort,
        })
        created = true
      } catch (e) {
        throw new Error(`旧注册表 materialize 失败：${e?.message || String(e)}`)
      }
    }
    if (resumed) created = true
  }

  // 换模型必须落到 `model/selection`（见 applyRoute 的注释）：只传 agentOptions 会在
  // 「会话已有 request/header」时被 `AgentModel.current()` 的 recorded 路由覆盖。
  const routeOutcome = applyRoute(activation, agents, sessionId, agentOptions)
  if (routeOutcome === 'unsupported') {
    throw new Error(`宿主未暴露 agent.model.select：无法把路由切到 ${provider}/${model}`
      + `（当前生效路由由会话内 model/selection 或上次请求决定，agentOptions 不生效）。`
      + '请先按上游 dsh-agent 的 AgentModel 形状复核本插件。')
  }

  const content = [{ type: 'text', text: prompt || DEFAULT_PROMPT }]
  const rootForDelivery = created ? activation?.root : (activation?.root ?? undefined)
  if (created && host.hasSubmitMaterialized) {
    // 官方路径：投递 + accept（启动结算观察、关闭、给父会话送结算消息）
    try {
      messageId = await host.manager.submitMaterialized(
        activation,
        content,
        { source: { kind: 'user' }, signal: abort, delivery: 'steer' },
        rootForDelivery,
      )
    } catch (e) {
      throw new Error(`投递失败（submitMaterialized）：${e?.message || String(e)}`)
    }
  } else {
    if (!host.hasPrompt) throw new Error('subagents.prompt 不可用，且宿主没有 submitMaterialized：无法投递')
    try {
      const receipt = await subagents.prompt({
        requestId: randomUUID(),
        childSessionId: sessionId,
        delivery: 'steer',
        content,
      }, abort)
      messageId = receipt?.messageId
    } catch (e) {
      throw new Error(`投递失败（prompt）：${e?.message || String(e)}`)
    }
  }

  // 订阅该会话的 turn/end 与最后一条助手文本（走 session/event 全局事件流，按会话 id 过滤）
  let resolveTurnEnd
  const turnEnd = new Promise((resolve) => { resolveTurnEnd = resolve })
  let lastText = ''
  const onSessionEvent = (session, event) => {
    if (!session || session.id !== sessionId) return
    if (event?.type === 'turn/end') {
      try { resolveTurnEnd({ reason: event.data?.reason }) } catch { /* 已结算 */ }
    } else if (event?.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (!Array.isArray(blocks)) return
      const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim()
      if (text) lastText = text
    }
  }
  const offSessionEvent = ctx.on('session/event', onSessionEvent)
  const disposeEvent = () => offSessionEvent()

  if (!wait) {
    disposeEvent()
    return {
      ok: true,
      waiting: false,
      message: `已通过续存管理器恢复子代理 ${sessionId}（${provider}/${model}，父子注册保留）并发起续跑（msg ${messageId}）。`,
    }
  }

  // wait：等 turn/end，上限 10 分钟（超时返回"仍在运行"而非报错）
  const CAP = 10 * 60 * 1000
  const outcome = await Promise.race([
    turnEnd.then((r) => ({ kind: 'ended', reason: r.reason?.kind })),
    new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), CAP)),
    new Promise((resolve) => {
      abort.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true })
    }),
  ])
  disposeEvent()

  const base = `子代理 ${sessionId}（${provider}/${model}，父子注册${created ? '已重建' : '保留'}）`
  if (outcome.kind === 'timeout') {
    return { ok: true, waiting: true, message: `${base} 已恢复并在续跑中（10 分钟内未结束）。最后可见输出：\n${lastText || '（暂无）'}` }
  }
  if (outcome.kind === 'aborted') {
    return { ok: false, waiting: true, message: `${base} 等待被中止，可能仍在续跑。最后可见输出：\n${lastText || '（暂无）'}` }
  }
  return {
    ok: outcome.reason !== 'error',
    waiting: false,
    message: `${base} 回合已结束（reason=${outcome.reason}）。\n\n最终输出：\n${lastText || '（无文本输出，可能已通过文件落盘）'}`,
  }
}

// ---------------------------------------------------------------------------
// 模型切换（UI 与主会话工具共用）：只记录路由，绝不激活、绝不发消息
// ---------------------------------------------------------------------------
//
// 语义（用户裁定 2026-12-07）：选中即「下次生效」。
//   · live 子代理：model.select 只追加 model/selection；下一步（无论由谁触发）才用它。
//   · 冷子代理：临时 resume 只为拿到写句柄把事件落盘，完事立刻 dispose；不建 turn、不发消息。
//   · 触发运行的永远是用户、主会话工具或后台机制（job/goal），不是选择器。

/** 切换后会写进会话的「模型已切换」提醒；与主会话同一份文案与 source 形状。 */
function makeModelSwitchNotice(previous, selected) {
  const label = (route, other) => (route.provider === other.provider ? route.model : `${route.provider}/${route.model}`)
  const from = label(previous, selected)
  const to = label(selected, previous)
  return {
    role: 'user',
    id: randomUUID(),
    content: [{
      type: 'text',
      text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`,
    }],
    source: { kind: 'model-selection', form: 'notice', summary: `${from} → ${to}` },
  }
}

/**
 * 给一个子代理 agent 装上「模型已切换」提醒钩子。
 *
 * 上游把它装在 `agent/pre-step`（`dsh-agent/lib/index.js:231`），但只有 web session controller
 * 会装（`dsh-api-session-controller/lib/index.js:261/267`）——子代理从来没有过。这里补上同一个
 * 钩子，规则逐字对齐：路由变了才写一条，写在下一步、且只写一次。
 */
const noticeInstalled = new WeakSet()

function installModelNotice(agent) {
  const agentCtx = agent?.ctx
  if (!agentCtx || noticeInstalled.has(agent)) return false
  noticeInstalled.add(agent)
  try {
    agentCtx.effect(() => agentCtx.on('agent/pre-step', async ({ agent: target, messages, signal, step, modelSelection }, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || signal?.aborted) return decision
      if (Array.isArray(decision?.messages) && decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
      const previous = target.session.requestHeader()?.config
      if (previous === undefined) return decision
      if (previous.provider === modelSelection.provider && previous.model === modelSelection.model) return decision
      return { ...decision, messages: [...decision.messages, makeModelSwitchNotice(previous, modelSelection)] }
    }, { prepend: true }), 'subagent-rescue: model switch notice')
    return true
  } catch {
    noticeInstalled.delete(agent)
    return false
  }
}

/** 校验并规范化一次切换请求的路由。 */
async function resolveSwitchSelection(ctx, selection) {
  const llm = ctx.get('llm')
  if (llm && typeof llm.resolveCallConfig === 'function') {
    try {
      await llm.resolveCallConfig(selection)
    } catch (e) {
      throw new Error(`模型 ${selection.provider}/${selection.model} 不可用：${e?.message || String(e)}`)
    }
  }
  return selection
}

/**
 * 切换一个子代理会话的模型（只记录，不激活）。
 * @returns {Promise<{applied:'live'|'pending', previous:object|null, selection:object, notice:boolean}>}
 */
async function switchSubagentModel(ctx, opts, signal) {
  const { sessionId, provider, model, reasoningEffort } = opts
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`无效会话 id "${sessionId}"（应为 session-<uuid> 或裸 uuid）`)
  if (!provider || !model) throw new Error('provider 与 model 必填')
  const abort = signal ?? new AbortController().signal
  const agents = ctx.get('agents')
  if (!agents || typeof agents.resume !== 'function') throw new Error('agents 服务不可用')

  const observation = await observeSession(ctx, sessionId, abort)
  if (observation.header.origin !== 'subagent') {
    throw new Error(`会话 ${sessionId} 不是子代理会话（origin=${observation.header.origin}）；模型选择器只对子代理会话开放`)
  }
  const descriptor = parseDescriptor(observation.events, observation.inheritedEventCount)
  if (!descriptor || descriptor.mode !== 'continuable') {
    throw new Error(`会话 ${sessionId} 没有续存状态（mode=${descriptor?.mode ?? 'none'}），无法设置模型`)
  }
  const selection = await resolveSwitchSelection(ctx, {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  })
  const previous = lastRequestRoute(observation.events) ?? null

  const live = agents.get(sessionId)
  if (live) {
    const outcome = applyRoute({ handle: { agent: live } }, agents, sessionId, selection)
    if (outcome === 'unsupported') throw new Error('宿主未暴露 agent.model.select，无法切换子代理模型')
    const notice = installModelNotice(live)
    return { applied: 'live', previous, selection, notice }
  }

  // 冷会话：只为写入 model/selection 而临时 resume；不留 agent、不建 turn。
  let handle
  try {
    handle = await agents.resume({ resumeSessionId: sessionId, signal: abort })
  } catch (e) {
    throw new Error(`临时恢复会话以写入模型选择失败：${e?.message || String(e)}`)
  }
  try {
    const agent = handle?.agent
    if (!agent) throw new Error('临时恢复没有返回 agent，模型选择未写入')
    const outcome = applyRoute({ handle }, agents, sessionId, selection)
    if (outcome === 'unsupported') throw new Error('宿主未暴露 agent.model.select，无法切换子代理模型')
    const notice = installModelNotice(agent)
    // 落盘：把刚追加的 model/selection 推到磁盘，后续任何冷恢复都读到它。
    const sessions = ctx.get('sessions')
    if (sessions && typeof sessions.flush === 'function') {
      try { await sessions.flush(agent.session) } catch { /* 由下一次 flush 兜底 */ }
    }
    return { applied: 'pending', previous, selection, notice }
  } finally {
    try { await handle?.dispose?.() } catch { /* 释放失败不影响已落盘的选择 */ }
  }
}

/** 只读：当前生效路由、是否 live、续存模式（GET 端点与自检共用）。 */
async function readSubagentRoute(ctx, sessionId, signal) {
  const abort = signal ?? new AbortController().signal
  const observation = await observeSession(ctx, sessionId, abort)
  const descriptor = parseDescriptor(observation.events, observation.inheritedEventCount)
  const agents = ctx.get('agents')
  const live = Boolean(agents?.get?.(sessionId))
  return {
    ok: true,
    sessionId,
    origin: observation.header.origin,
    parentSession: observation.header.parentSession ?? null,
    mode: descriptor?.mode ?? null,
    live,
    previous: lastRequestRoute(observation.events) ?? null,
    selectionCount: observation.events.filter((e) => e?.type === 'model/selection').length,
  }
}

// --- HTTP 端点 -------------------------------------------------------------

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

/** 端点 handler 单独导出，便于桩 ctx 直接驱动（测试第 ② 层）。 */
export async function modelSwitchHandler(ctx, req, res, { signal } = {}) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  let body
  try {
    body = await readJsonBody(req)
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: `bad json body: ${e?.message || String(e)}` })
  }
  const { sessionId, provider, model, reasoningEffort } = body ?? {}
  if (typeof sessionId !== 'string' || !sessionId) return sendJson(res, 400, { ok: false, error: 'sessionId 必填' })
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
    return sendJson(res, 400, { ok: false, error: 'provider 与 model 必填' })
  }
  if (reasoningEffort !== undefined && typeof reasoningEffort !== 'string') {
    return sendJson(res, 400, { ok: false, error: 'reasoningEffort 必须是字符串' })
  }
  try {
    const result = await switchSubagentModel(ctx, {
      sessionId,
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }, signal)
    return sendJson(res, 200, { ok: true, ...result })
  } catch (e) {
    const message = e?.message || String(e)
    const status = /不是子代理会话|没有续存状态/.test(message) ? 409
      : /无效会话 id|必填/.test(message) ? 400
        : /读取会话.*失败|not.?found|不存在/i.test(message) ? 404
          : 500
    return sendJson(res, status, { ok: false, error: message })
  }
}

export async function modelStatusHandler(ctx, req, res, { signal } = {}) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  let sessionId
  try {
    sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId') ?? ''
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad url' })
  }
  if (!SESSION_ID_RE.test(sessionId)) return sendJson(res, 400, { ok: false, error: 'sessionId 无效' })
  try {
    return sendJson(res, 200, await readSubagentRoute(ctx, sessionId, signal))
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: e?.message || String(e) })
  }
}

/** 把端点挂到 webServer（可能晚于本插件出现，故惰性注入）。 */
function installHttp(ctx) {
  if (typeof ctx?.effect !== 'function') return // 极端精简的宿主/测试桩：没有 effect 生命周期就不挂端点
  const register = (host, targetCtx) => {
    if (!host || typeof host.register !== 'function' || typeof targetCtx?.effect !== 'function') return
    try {
      targetCtx.effect(() => host.register({
        kind: 'exact',
        path: '/dsh-subagent-rescue/model',
        handler: (req, res) => modelSwitchHandler(ctx, req, res),
      }), 'subagent-rescue: model switch endpoint')
      targetCtx.effect(() => host.register({
        kind: 'exact',
        path: '/dsh-subagent-rescue/model/status',
        handler: (req, res) => modelStatusHandler(ctx, req, res),
      }), 'subagent-rescue: model status endpoint')
    } catch { /* 没有 HTTP 面（headless 等）时端点不可用，工具/命令仍照常 */ }
  }
  const ws = ctx.get('webServer')
  if (ws !== undefined) register(ws, ctx)
  else ctx.inject(['webServer'], (sub) => register(sub.webServer, sub))
}

// ---------------------------------------------------------------------------
// 工具注册
// ---------------------------------------------------------------------------

/**
 * 当前会话的审批策略（ask / never）。
 * 0.3.0-rc.3 的 ApprovalService.decide() 在策略为 never 时直接返回 rejected（不进 answerer
 * waterfall、不弹窗）；此时插件再返回 { kind:'ask' } 只会被宿主当成 "the user rejected" 拦掉。
 * 读会话的 approval/policy 覆盖（public overrideOf）→ 配置默认 → 'ask'。
 */
function approvalPolicyOf(ctx, agent) {
  try {
    const approval = ctx.get('approval')
    if (!approval) return 'ask'
    const session = agent?.session
    if (session && typeof approval.overrideOf === 'function') {
      const override = approval.overrideOf(session)
      if (override === 'ask' || override === 'never') return override
    }
    const configured = approval.config?.policy
    if (configured === 'ask' || configured === 'never') return configured
  } catch { /* 读不到策略时保持审批门 */ }
  return 'ask'
}

export function apply(ctx, config) {
  const allowedRoutes = config?.allowedRoutes
  const resumeParent = config?.resumeParent !== false
  const modelSwitch = config?.modelSwitch !== false

  // UI 模型切换的宿主侧：端点 + 子代理 agent 的「模型已切换」提醒钩子。
  // 提醒钩子对**所有**子代理 agent 生效（包括主会话用 subagent_rescue 换的），规则与主会话一致。
  if (modelSwitch) {
    installHttp(ctx)
    ctx.on('agent/created', ({ agent } = {}) => {
      try {
        if (agent?.session?.header?.origin === 'subagent') installModelNotice(agent)
      } catch { /* 提醒是增强，不影响 agent 创建 */ }
    })
  }

  // 【用户强制·2026-09-13】抢救审批门：subagent_rescue 一律返回 ask，须用户在审批弹窗
  // 显式批准才执行。未经用户指令的擅自调用会被拦截，并作为"汇报+建议"呈现给用户。
  // 例外（2026-12-18，rc.3）：审批策略为 never（danger-full-access 预设）时宿主不弹窗、
  // 直接判 rejected（ApprovalService.decide），ask 只会被当成 "the user rejected" 拦掉；
  // 该预设本身就是「无审批提示」，所以这时放行（next()），其余策略照旧 ask。
  // 注意：pre-execute 载荷的参数在 exec.arguments（permission-gate 同源读法）。
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec?.name === 'subagent_rescue') {
      const a = exec?.arguments ?? {}
      if (a.dry_run === true) return next() // 只读探测不惊动审批门
      if (approvalPolicyOf(ctx, exec?.agent) === 'never') return next()
      const target = typeof a.session_id === 'string' && a.session_id ? a.session_id : '（未识别）'
      const route = [a.provider, a.model].filter((v) => typeof v === 'string' && v).join('/') || '（未指定）'
      const promptHint = typeof a.prompt === 'string' && a.prompt ? `\n提示词：${a.prompt.slice(0, 80)}${a.prompt.length > 80 ? '…' : ''}` : ''
      const waitHint = a.wait === false ? '（不等待回合结束）' : ''
      return { kind: 'ask', reason: `子代理抢救（subagent_rescue）需你显式批准\n目标会话：${target}\n换模型：${route}${waitHint}${promptHint}\n批准后才会执行（换模型+续跑）；拒绝则拦截。` }
    }
    return next()
  })

  const tool = {
    name: 'subagent_rescue',
    description: '抢救一个已结束/已失败的子代理会话，或给已存活的子代理会话续跑一个回合：经续存管理器恢复（保留父子注册，send_message 通道可用），换成指定的 provider/model，并 steer 续跑。官方 GUI 不支持子代理会话换模型/恢复，本工具绕开该限制并保留原会话上下文。只接受 origin=subagent 的会话；wait=true 时阻塞到该回合结束（上限 10 分钟）；dry_run=true 时只报告宿主形状与救援计划（只读，不需审批）。【调用纪律·用户强制】仅当用户显式指令要求抢救该特定会话时才可调用本工具；未经用户指令，严禁擅自调用——应改为在对话中汇报子代理状态并建议抢救方案（候选模型/路由）。审批策略为 ask 的会话会弹窗需用户批准；never（danger-full-access 预设）下不弹窗、直接执行。',
    parameters: paramsToJsonSchema({
      session_id: { type: 'string', required: true, description: '目标子代理会话 id（session-<uuid> 或裸 uuid）' },
      provider: { type: 'string', required: true, description: '新 provider id（如 opencode-zen / volcengine / ollama-cloud）' },
      model: { type: 'string', required: true, description: '新 model id（如 big-pickle / glm-5.3-flash）' },
      reasoning_effort: { type: 'string', description: '可选推理等级（如 high）' },
      prompt: { type: 'string', description: '续跑提示词；缺省为「继续你未完成的任务…」' },
      wait: { type: 'boolean', description: '是否阻塞等待回合结束（默认 true）' },
      dry_run: { type: 'boolean', description: '只探测宿主形状与救援计划，不恢复不投递（默认 false）' },
    }),
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const signal = exec.signal
      if (signal?.aborted) throw new Error('已中止')
      if (args.dry_run === true) {
        const report = await inspectCore(ctx, {
          sessionId: args.session_id,
          provider: args.provider,
          model: args.model,
        }, signal)
        return report.message
      }
      const result = await rescueSubagentCore(ctx, {
        sessionId: args.session_id,
        provider: args.provider,
        model: args.model,
        ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}),
        ...(args.prompt ? { prompt: args.prompt } : {}),
        wait: args.wait !== false,
        resumeParent,
        ...(allowedRoutes ? { allowedRoutes } : {}),
      }, signal)
      return result.message
    },
  }

  ctx.inject(['tools'], (scope) => {
    scope.tools.register(tool)
  })

  // slash 命令（用户侧入口）
  ctx.inject(['commands'], (commandCtx) => {
    // 只换模型、不跑回合：UI 之外的第二条入口，也用于在没有 UI 的宿主上验证写路径。
    if (modelSwitch) {
      commandCtx.commands.register({
        name: 'subagent-model',
        description: '设置子代理会话的模型（只记录，下次运行时生效；不发送、不激活）',
        input: { hint: '<sessionId> <provider> <model> [effort]' },
        async handler({ rawInput, signal }) {
          try {
            if (signal?.aborted) return { kind: 'error', text: '命令已中止。' }
            const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
            const [sessionId, provider, model, effort] = parts
            if (!sessionId || !provider || !model) {
              return { kind: 'error', text: '用法：/subagent-model <sessionId> <provider> <model> [effort]' }
            }
            const result = await switchSubagentModel(ctx, {
              sessionId,
              provider,
              model,
              ...(effort ? { reasoningEffort: effort } : {}),
            }, signal)
            const where = result.applied === 'live' ? '已生效（下一步起）' : '已记录，下次恢复该子代理时生效'
            const prev = result.previous ? `${result.previous.provider}/${result.previous.model}` : '（无）'
            return {
              kind: 'success',
              text: `子代理 ${sessionId} 的模型已设为 ${result.selection.provider}/${result.selection.model}`
                + `${result.selection.reasoningEffort ? `（effort=${result.selection.reasoningEffort}）` : ''}：${where}。原路由：${prev}。`
                + (result.notice ? '' : '（提醒钩子未装上：切换会在日志里，但模型看不到说明）'),
            }
          } catch (err) {
            return { kind: 'error', text: `/subagent-model 执行失败：${err?.message || String(err)}` }
          }
        },
      })
    }
    commandCtx.commands.register({
      name: 'subagent-rescue',
      description: '抢救已结束/已失败的子代理会话：经续存管理器换模型续跑（保留父子注册）',
      input: { hint: '<sessionId> <provider> <model> [effort] [--wait|--nowait] [--dry-run] [--prompt <文本>|--prompt-file <路径>]' },
      async handler({ agent, rawInput, signal }) {
        try {
          if (signal?.aborted) return { kind: 'error', text: '命令已中止。' }
          // --prompt-file 先摘掉：--prompt 的正则吃到行尾，会把后面的开关吞进去。
          let rest = rawInput
          let promptFromFile
          const fileMatch = rest.match(/--prompt-file\s+("[^"]+"|\S+)/)
          if (fileMatch) {
            const path = fileMatch[1].replace(/^"|"$/g, '')
            rest = rest.replace(fileMatch[0], ' ')
            try {
              promptFromFile = readFileSync(path, 'utf8').trim()
            } catch (e) {
              return { kind: 'error', text: `读取 --prompt-file 失败：${path}（${e?.message || String(e)}）` }
            }
            if (!promptFromFile) return { kind: 'error', text: `--prompt-file 是空文件：${path}` }
          }
          const match = rest.match(/--prompt\s+([\s\S]*)$/)
          const prompt = match ? match[1].trim() : undefined
          const head = match ? rest.slice(0, match.index).trim() : rest.trim()
          const parts = head.split(/\s+/).filter(Boolean)
          const wait = !parts.includes('--nowait')
          const dryRun = parts.includes('--dry-run')
          const positionals = parts.filter((p) => !p.startsWith('--'))

          const sessionId = positionals[0]
          const provider = positionals[1]
          const model = positionals[2]
          const effort = positionals[3]
          const effectivePrompt = promptFromFile ?? prompt
          if (!sessionId) {
            return {
              kind: 'error',
              text: '用法：/subagent-rescue <sessionId> <provider> <model> [effort] [--wait|--nowait] [--dry-run] [--prompt <文本>|--prompt-file <路径>]',
            }
          }
          if (dryRun) {
            const report = await inspectCore(ctx, { sessionId, provider, model }, signal)
            return { kind: 'success', text: report.message }
          }
          if (!provider || !model) {
            return {
              kind: 'error',
              text: '用法：/subagent-rescue <sessionId> <provider> <model> [effort] [--wait|--nowait] [--dry-run] [--prompt <文本>|--prompt-file <路径>]',
            }
          }
          const result = await rescueSubagentCore(ctx, {
            sessionId,
            provider,
            model,
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
            wait,
            resumeParent,
            ...(allowedRoutes ? { allowedRoutes } : {}),
          }, signal)
          return { kind: result.ok ? 'success' : 'error', text: result.message }
        } catch (err) {
          return { kind: 'error', text: `/subagent-rescue 执行失败：${err?.message || String(err)}` }
        }
      },
    })
  })
}
