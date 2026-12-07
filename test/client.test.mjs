// client.test.mjs — 第 ③ 层：客户端半体（模块加载 + 座位注册 + 渲染 + 提交链路）。
//
// 用最小 React 钩子桩跑组件（与 dsh-persona-toggle/test/client.test.mjs 同一套做法）：
// 元素就是 jsx() 的返回值对象，直接断言树结构与 props，不需要真 DOM（portal 用 document 桩接住）。

let pass = 0, fail = 0
const failures = []
async function section(label, fn) {
  console.log(`\n[${label}]`)
  try {
    await fn()
  } catch (e) {
    fail++
    failures.push(`${label}: ${e?.message || e}`)
    console.log(`  FAIL  ${label}  — ${e?.message || e}`)
  }
}
function ok(label, detail) {
  pass++
  console.log(`  PASS  ${label}${detail ? `  — ${detail}` : ''}`)
}
function eq(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

// --- React 钩子桩 -----------------------------------------------------------

function makeHookRuntime() {
  const state = []
  const effects = []
  let cursor = 0
  const React = {
    Fragment: "Fragment",
    useState(init) {
      const idx = cursor++
      if (!(idx in state)) state[idx] = typeof init === "function" ? init() : init
      return [state[idx], (value) => { state[idx] = typeof value === "function" ? value(state[idx]) : value }]
    },
    useEffect(fn) {
      cursor++
      effects.push(fn)
    },
    useRef(init) {
      const idx = cursor++
      if (!(idx in state)) state[idx] = { current: init }
      return state[idx]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      cursor++
      return getSnapshot()
    },
  }
  return {
    React,
    render(Component, props) {
      cursor = 0
      effects.length = 0
      const element = Component(props)
      const cleanups = effects.splice(0).map((fn) => fn?.())
      return { element, cleanups }
    },
  }
}

/** 渲染外壳组件，并把返回的函数组件展开成真实元素树（钩子桩按一次渲染计）。 */
function renderChip(component, props) {
  const outer = runtime.render(component, props)
  const element = outer.element
  if (element && typeof element === "object" && typeof element.type === "function") {
    const inner = runtime.render(element.type, element.props)
    return inner.element
  }
  return element
}

/** 在 jsx 树里按条件找节点。 */
function find(node, predicate) {
  if (node === null || node === undefined) return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (typeof node !== "object") return undefined
  if (predicate(node)) return node
  return find(node.props?.children, predicate)
}

function texts(node, out = []) {
  if (typeof node === "string") { out.push(node); return out }
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) { for (const child of node) texts(child, out); return out }
  if (typeof node === "object") texts(node.props?.children, out)
  return out
}

// --- 环境桩 -----------------------------------------------------------------

const loaded = []
globalThis.window = {
  __ModuleLoader__: { load: (mod) => loaded.push(mod) },
  innerWidth: 1200,
  innerHeight: 800,
}
const posted = []
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/model/status")) {
    return { ok: true, json: async () => ({ ok: true, live: false, mode: "continuable", previous: { provider: "ollama-cloud", model: "kimi-k3.1-pro" }, selectionCount: 0 }) }
  }
  posted.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null })
  return { ok: true, json: async () => ({ ok: true, applied: "pending", selection: { provider: "ollama-cloud", model: "deepseek-v4.1-flash:1017-cloud" }, notice: true }) }
}
globalThis.document = {
  body: {},
  addEventListener: () => {},
  removeEventListener: () => {},
  getElementById: () => null,
}

const runtime = makeHookRuntime()
const jsx = (type, props, key) => ({ type, props: { ...props, key }, key })
const jsxs = jsx

const requireStub = (id) => {
  if (id === "react") return runtime.React
  if (id === "react/jsx-runtime") return { jsx, jsxs }
  if (id === "react-dom") return { createPortal: (node) => node }
  throw new Error(`unexpected require: ${id}`)
}

// --- 加载客户端半体 ---------------------------------------------------------

const mod = await import("../src/client.js")
  .then(() => loaded.at(-1))
  .catch((e) => { throw new Error(`客户端半体加载失败：${e?.message || e}`) })

await section("模块形状", async () => {
  eq(mod.id, "dsh-subagent-rescue", "模块 id")
  const exported = mod.factory(requireStub)
  eq(typeof exported.apply, "function", "apply 是函数")
  const inject = exported.inject ?? []
  // 这份清单 = 组件实际访问的客户端服务。cordis 的客户端 ctx 按 inject 严格放行，漏一个就在用户点开
  // 菜单时抛 `cannot get property "remote.session" without inject`（1.0.0 的真实事故）。
  for (const svc of ["slots", "sessions", "remote", "remote.session", "locale"]) {
    if (!inject.includes(svc)) throw new Error(`inject 缺 ${svc}（实际 ${inject.join(",")}）`)
  }
  ok("导出 apply 与 slots/sessions/remote/remote.session/locale 注入", inject.join(","))
})

await section("座位注册", async () => {
  const exported = mod.factory(requireStub)
  const registered = []
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    locale: {
      register: (ns, dicts) => { ctx.dicts = { ns, dicts }; return () => {} },
      bind: (ns) => (key) => (ctx.dicts?.dicts?.zh?.[key] ?? key),
    },
    slots: {
      inject: (name, fn) => { ctx.injected = name; return fn() },
      register: (def, component) => { registered.push({ def, component }); return () => {} },
    },
    sessions: {},
    remote: {},
  }
  exported.apply(ctx)
  eq(ctx.injected, "conversation.input.right", "座位名")
  eq(registered.length, 1, "注册数量")
  const { def, component } = registered[0]
  eq(def.name, "conversation.input.right", "注册的座位名")
  eq(typeof def.inject, "function", "inject 形式取 sessionId")
  const props = def.inject("11111111-2222-4333-8444-555555555555")
  eq(props.sessionId, "11111111-2222-4333-8444-555555555555", "inject 透传 sessionId")
  ok("注册到 conversation.input.right（composer 工具行，紧邻主会话 model 座位）")
})

// --- 渲染 -------------------------------------------------------------------

function makeCtxForRender({ address, next }) {
  const face = {
    subscribe: () => () => {},
    getSnapshot: () => ({ lastUsed: null, next }),
  }
  return {
    sessions: {
      subagentAddress: () => address,
      binding: () => ({ session: { projections: { faceOf: () => face } } }),
    },
    remote: {
      session: {
        modelCatalog: async () => ({
          ok: true,
          value: {
            groups: [
              { id: "ollama-cloud", name: "Ollama Cloud", models: [{ id: "deepseek-v4.1-flash:1017-cloud", name: "DeepSeek V4.1 Flash 1017", reasoning: { efforts: [{ id: "high", name: "High" }, { id: "max", name: "Max" }] } }] },
              { id: "opencode-go", name: "opencode Go", models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] },
            ],
          },
        }),
      },
    },
  }
}

await section("非子代理会话不渲染", async () => {
  const exported = mod.factory(requireStub)
  const registered = []
  const ctx = {
    effect: (fn) => { fn(); },
    locale: { register: () => () => {}, bind: () => (k) => k },
    slots: { inject: (n, fn) => fn(), register: (d, c) => { registered.push({ d, c }); return () => {} } },
    sessions: { subagentAddress: () => undefined },
    remote: {},
  }
  exported.apply(ctx)
  const { d, c } = registered[0]
  const props = d.inject("session-abc")
  const element = renderChip(c, { ...props, ctx })
  eq(element, null, "普通会话应返回 null")
  ok("普通会话返回 null（不影响主会话）")
})

await section("子代理会话渲染当前模型", async () => {
  const exported = mod.factory(requireStub)
  const registered = []
  const ctx = {
    effect: (fn) => { fn(); },
    locale: { register: () => () => {}, bind: () => (k) => ({ live: "下一步起生效", pending: "下次运行生效", aria: "选择该子代理使用的模型" }[k] ?? k) },
    slots: { inject: (n, fn) => fn(), register: (d, c) => { registered.push({ d, c }); return () => {} } },
    ...makeCtxForRender({ address: { mode: "continuable", parentSessionId: "session-p", childSessionId: "11111111-2222-4333-8444-555555555555" }, next: { provider: "ollama-cloud", model: "kimi-k3.1-pro" } }),
  }
  exported.apply(ctx)
  const { d, c } = registered[0]
  const element = renderChip(c, { ...d.inject("11111111-2222-4333-8444-555555555555"), ctx })
  const button = find(element, (n) => n.type === "button")
  if (!button) throw new Error("未渲染 button")
  const label = texts(button).join("")
  if (!label.includes("kimi-k3.1-pro")) throw new Error(`标签未显示当前模型：${label}`)
  ok("渲染当前模型标签（catalog 未加载时回退到原始 id）", label)
})

await section("点开菜单 → 选模型 → POST 到宿主", async () => {
  posted.length = 0
  const exported = mod.factory(requireStub)
  const registered = []
  const ctx = {
    effect: (fn) => { fn(); },
    locale: { register: () => () => {}, bind: () => (k) => k },
    slots: { inject: (n, fn) => fn(), register: (d, c) => { registered.push({ d, c }); return () => {} } },
    ...makeCtxForRender({ address: { mode: "continuable" }, next: { provider: "ollama-cloud", model: "kimi-k3.1-pro" } }),
  }
  exported.apply(ctx)
  const { d, c } = registered[0]
  const props = { ...d.inject("11111111-2222-4333-8444-555555555555"), ctx }
  const firstElement = renderChip(c, props)
  const trigger = find(firstElement, (n) => n.type === "button")
  trigger.props.onClick() // 打开菜单
  renderChip(c, props) // 打开后的这一轮才会启动目录加载的 effect
  await new Promise((r) => setTimeout(r, 0))
  const secondElement = renderChip(c, props)
  const modelRow = find(secondElement, (n) => n.type === "button" && n.props?.role === "menuitemradio")
  if (!modelRow) throw new Error("菜单未渲染模型行")
  ok("菜单可展开并渲染模型行", texts(modelRow).join(" ").slice(0, 40))
  // 第一个模型带推理档位 → 进二次面板；此处直接点第二个（无 effort）触发提交
  const rows = []
  const collect = (node) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (node.type === "button" && node.props?.role === "menuitemradio") rows.push(node)
    collect(node.props?.children)
  }
  collect(secondElement)
  const noEffort = rows.at(-1)
  noEffort.props.onClick()
  await new Promise((r) => setTimeout(r, 0))
  eq(posted.length, 1, "POST 次数")
  eq(posted[0].url, "/dsh-subagent-rescue/model", "端点")
  eq(posted[0].body.sessionId, "11111111-2222-4333-8444-555555555555", "sessionId")
  eq(posted[0].body.model, "deepseek-v4.1-flash", "model")
  ok("提交 body 正确（只发切换请求，不发送消息、不激活）", JSON.stringify(posted[0].body))
})

console.log(`\n=== 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) {
  console.log("\n失败项：")
  for (const f of failures) console.log(`  - ${f}`)
}
process.exit(fail ? 1 : 0)
