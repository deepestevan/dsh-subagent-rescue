// run-all.mjs — AGENTS.md §7 要求的单入口验证套件。
//
// 运行：node dsh-subagent-rescue/test/run-all.mjs
//
// 三层结构（本插件无 client 半体，故第 ③ 层以「工具/命令注册形状」代之）：
//   ① 纯函数单测 —— parseDescriptor 的切片语义、paramsToJsonSchema
//   ② 契约层     —— 与上游 dsh 0.2.0-rc.2 真实签名的对齐（probe/prep-probe.mjs）
//   ③ 运行期形状 —— 桩 ctx 驱动工具/命令 handler（probe/runtime-shape.mjs）
//
// 注：probe/ 与 test/ 都在 package.json 的 files 白名单之外，不会进 tarball。

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const suites = [
  ['① 纯函数单测（parseDescriptor 切片 / JSON Schema 生成）', join(here, 'unit.mjs')],
  ['② 契约层（对齐当前已装宿主的真实签名）', join(root, 'probe', 'prep-probe.mjs')],
  ['③ 运行期形状（桩 ctx 驱动工具/命令 handler）', join(root, 'probe', 'runtime-shape.mjs')],
  ['④ 模型切换（端点 / 提醒钩子 / 命令，桩 ctx）', join(root, 'probe', 'model-switch.mjs')],
  ['⑤ 客户端半体（座位注册 + 渲染 + 提交，钩子桩）', join(here, 'client.test.mjs')],
  ['⑥ 真实包装载（真 cordis 容器 + 真 dsh 服务类）', join(here, 'live-load.mjs')],
  ['⑦ 三语 README 结构同构（H2 数 / 表格行数 / H1 数）', join(root, 'scripts', 'verify-readme-structure.mjs')],
]

let failed = 0
for (const [label, script] of suites) {
  console.log(`\n${'='.repeat(70)}\n${label}\n${'='.repeat(70)}`)
  const r = spawnSync(process.execPath, [script], { stdio: 'inherit' })
  if (r.status !== 0) {
    failed++
    console.log(`\n>>> 该层失败（exit ${r.status}）`)
  }
}

console.log(`\n${'='.repeat(70)}`)
if (failed) {
  console.log(`结果：${failed}/${suites.length} 层失败`)
  process.exit(1)
}
console.log(`结果：全部 ${suites.length} 层通过`)
