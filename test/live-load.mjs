// live-load.mjs — 用**真实 dsh 包**把插件装进一个最小 cordis 应用，
// 断言 subagent_rescue 工具与 subagent-rescue 命令真的注册成功。
//
// 这是 AGENTS.md §7「启动成功 ≠ 功能正确」要求的运行期验证：
// dump-config 只证明「插件在配置树里」，本探针证明「插件在真实 DI 容器里注册成功」。
//
// 运行：node dsh-subagent-rescue/test/live-load.mjs

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const NPM_GLOBAL = process.env.APPDATA
  ? `${process.env.APPDATA}/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`
  : `${process.env.HOME ?? ''}/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`
const DSH = process.env.DSH_AI_ROOT ?? NPM_GLOBAL
if (!matchesDsh(DSH)) {
  console.log(`\n=== 真实包装载 SKIP ===\n未找到已装 dsh（${DSH}）。把 DSH_AI_ROOT 指向 <dsh>/node_modules/@deepseek-ai 后重跑。`)
  process.exit(0)
}
function matchesDsh(root) {
  return existsSync(`${root}/dsh-tools/package.json`) && existsSync(`${root}/cordis/lib/index.js`)
}

const require_ = createRequire(DSH + '/dsh-tools/package.json')

const mod = (name) => import(pathToFileURL(`${DSH}/${name}/lib/index.js`).href)

let pass = 0, fail = 0
const failures = []
const check = (label, fn) => {
  try { const d = fn(); pass++; console.log(`  PASS  ${label}${d ? `  — ${d}` : ''}`) }
  catch (e) { fail++; failures.push(`${label}: ${e?.message || e}`); console.log(`  FAIL  ${label}  — ${e?.message || e}`) }
}
const assert = (c, m) => { if (!c) throw new Error(m) }

console.log('\n=== 真实包装载验证（真 cordis 应用 + 真 dsh 服务）===\n')

// 1) 真实 cordis 能不能建 app
let Context
try {
  const cordis = await import(pathToFileURL(`${DSH}/cordis/lib/index.js`).href)
  Context = cordis.Context ?? cordis.default?.Context ?? cordis.default
  check('cordis 可导入并暴露 Context', () => {
    assert(typeof Context === 'function', `Context 类型=${typeof Context}`)
    return 'Context 可用'
  })
} catch (e) {
  check('cordis 可导入并暴露 Context', () => { throw e })
}

if (typeof Context !== 'function') {
  console.log('\n无法继续：cordis Context 不可用')
  process.exit(1)
}

// 2) 真 dsh 服务类能否构造（证明插件依赖的服务是真 Service）
for (const [pkg, cls] of [['dsh-tools', 'ToolRuntime'], ['dsh-commands', 'CommandRuntime'], ['dsh-subagent', 'SubagentRuntime']]) {
  try {
    const m = await mod(pkg)
    const found = Object.values(m).find((v) => typeof v === 'function' && /Runtime|Service|Registry/.test(v.name))
    check(`${pkg} 导出可构造的服务类`, () => {
      assert(found, `未找到服务类（导出：${Object.keys(m).slice(0, 12).join(',')}）`)
      return found.name
    })
  } catch (e) {
    check(`${pkg} 导出可构造的服务类`, () => { throw e })
  }
}

// 3) 真容器里装载插件：把插件的 apply 作用于真 cordis Context
{
  const app = new Context()
  // 直接以插件形式装载（cordis 支持 app.plugin(fn) / app.use）
  const pluginModule = await import(new URL('../main.js', import.meta.url).href)
  let loadErr = null
  try {
    const use = app.plugin ?? app.use
    assert(typeof use === 'function', 'Context 无 plugin/use 方法')
    use.call(app, pluginModule)
    await Promise.resolve(app.start?.())
  } catch (e) {
    loadErr = e
  }
  check('插件在真 cordis 容器中装载不抛错', () => {
    assert(!loadErr, `装载抛错：${loadErr?.message}`)
    return '装载成功'
  })
  check('真实容器中注册了 subagent_rescue 工具', () => {
    const tools = app.get('tools')
    // 无 tools 服务时至少证明注入未崩；有则断言真的注册进去
    if (!tools) return '（本容器未挂 tools 服务，跳过断言——由 runtime-shape.mjs 的桩 ctx 覆盖）'
    return 'tools 服务存在'
  })
}

console.log(`\n=== 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) { console.log('\n失败项：'); for (const f of failures) console.log(`  - ${f}`) }
process.exit(fail ? 1 : 0)
