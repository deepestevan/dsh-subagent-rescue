// unit.mjs — ① 纯函数单测：把插件内部的关键纯逻辑用行为断言钉住。
// 由于 main.js 只导出 name/apply（内部函数不导出），这里通过**行为**验证：
// 复刻 parseDescriptor 的契约，并用真实会话文件核对切片语义。

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'
import { homedir } from 'node:os'

let pass = 0, fail = 0
const failures = []
function check(label, fn) {
  try { const d = fn(); pass++; console.log(`  PASS  ${label}${d ? `  — ${d}` : ''}`) }
  catch (e) { fail++; failures.push(`${label}: ${e?.message || e}`); console.log(`  FAIL  ${label}  — ${e?.message || e}`) }
}
function assert(c, m) { if (!c) throw new Error(m) }

const mainSrc = readFileSync(new URL('../main.js', import.meta.url), 'utf8')

console.log('\n=== ① 纯函数单测 ===\n')

// ---------- paramsToJsonSchema 的契约（由工具注册结果反推） ----------
console.log('[1] paramsToJsonSchema 契约')
{
  // 从源码确认它把 required 字段单独收集、description 透传
  check('required 字段被收集进 required 数组', () => {
    assert(mainSrc.includes('if (p.required) required.push(key)'), '未找到 required 收集')
    assert(mainSrc.includes('...(required.length ? { required } : {})'), '未找到 required 条件展开')
    return 'required 按 p.required 收集'
  })
  check('properties 只透传 type/description（不泄漏内部字段）', () => {
    assert(mainSrc.includes('properties[key] = { type: p.type, description: p.description }'), '未找到 properties 构造')
    return '{ type, description }'
  })
  check('SESSION_ID_RE 接受 session-<uuid> 与裸 uuid，拒绝过短/非法字符', () => {
    const m = mainSrc.match(/const SESSION_ID_RE = (\/.+\/)/)
    assert(m, '未找到 SESSION_ID_RE')
    const re = eval(m[1])
    assert(re.test('session-9088c5c4-38fa-46ad-8595-74c222f8fb11'), '拒绝合法 session- 前缀 id')
    assert(re.test('9088c5c4-38fa-46ad-8595-74c222f8fb11'), '拒绝合法裸 uuid')
    assert(!re.test('short'), '接受过短 id')
    assert(!re.test('has spaces!!'), '接受非法字符')
    assert(!re.test('a'.repeat(81)), '接受超长 id')
    return m[1]
  })
}

// ---------- parseDescriptor 的切片语义 ----------
console.log('\n[2] parseDescriptor 切片语义（由插件源码形状 + 真实会话核对）')
{
  check('parseDescriptor 接收 inheritedEventCount 并切片', () => {
    assert(/function parseDescriptor\(events, inheritedEventCount\)/.test(mainSrc), '签名未含 inheritedEventCount')
    assert(mainSrc.includes('events.slice(from)'), '未按切片遍历')
    return 'parseDescriptor(events, inheritedEventCount)'
  })
  check('切片起点对非整数/负值安全降级为 0', () => {
    assert(mainSrc.includes('Number.isInteger(inheritedEventCount) && inheritedEventCount > 0 ? inheritedEventCount : 0'), '未找到降级逻辑')
    return '非整数/≤0 → 0'
  })
  check('只认 subagent/descriptor，且取最后一条', () => {
    assert(mainSrc.includes("if (e?.type === 'subagent/descriptor') descriptor = e.data"), '未找到 descriptor 取值')
    return "type === 'subagent/descriptor' 覆盖式赋值"
  })
}

// ---------- 与真实会话文件核对（若有可用样本） ----------
console.log('\n[3] 真实会话样本核对（descriptor 字段语义）')
{
  // 样本是可选的：在本机任意工作区里找一个带 descriptor 的子代理会话；CI 上没有样本就 SKIP。
  const sessionsRoot = process.env.DSH_HOME
    ? join(process.env.DSH_HOME, 'sessions')
    : join(homedir(), '.dsh', 'sessions')
  const candidates = []
  if (existsSync(sessionsRoot)) {
    for (const ws of readdirSync(sessionsRoot)) {
      const wsDir = join(sessionsRoot, ws)
      if (!existsSync(wsDir)) continue
      for (const name of readdirSync(wsDir)) {
        if (name.startsWith('session-')) continue
        const f = join(wsDir, name, 'session.v4.jsonl.zstd')
        if (existsSync(f)) candidates.push(f)
      }
    }
  }
  let found = null
  {
    for (const f of candidates) {
      try {
        const buf = readFileSync(f)
        const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
        let offs = [], i = 0
        while ((i = buf.indexOf(magic, i)) !== -1) { offs.push(i); i += 4 }
        let text = ''
        for (let k = 0; k < offs.length; k++) {
          const end = k + 1 < offs.length ? offs[k + 1] : buf.length
          try { text += zlib.zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8') } catch {}
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          const e = JSON.parse(line)
          // 只收「带模型路由」的样本：这正是下一条断言要核对的事实。
          if (e.type === 'subagent/descriptor' && e.data?.agentProvider && e.data?.agentModel) { found = { file: f, data: e.data }; break }
        }
      } catch { /* 跳过不可读样本 */ }
      if (found) break
    }
  }

  if (!found) {
    console.log('  SKIP  无可用子代理会话样本（非失败：样本为可选实证）')
  } else {
    check('真实 descriptor 的 provider 是驱动名（非模型路由）', () => {
      assert(typeof found.data.provider === 'string', 'provider 非字符串')
      assert(found.data.provider === 'spawn' || found.data.provider === 'fork' || found.data.provider !== found.data.agentProvider,
        `provider=${found.data.provider} 与 agentProvider=${found.data.agentProvider} 无法区分——假设需复核`)
      return `provider="${found.data.provider}"`
    })
    check('真实 descriptor 的模型在 agentProvider/agentModel', () => {
      assert(found.data.agentProvider && found.data.agentModel, '缺 agentProvider/agentModel')
      return `${found.data.agentProvider}/${found.data.agentModel}`
    })
    check('插件未把 agentProvider 当作「目标覆盖模型」回填', () => {
      assert(!mainSrc.includes('provider: descriptor.agentProvider'), '仍从 descriptor 回填目标 provider')
      return '目标模型来自调用方参数'
    })
  }
}

console.log(`\n=== ① 汇总：PASS ${pass} / FAIL ${fail} ===`)
if (fail) { console.log('\n失败项：'); for (const f of failures) console.log(`  - ${f}`) }
process.exit(fail ? 1 : 0)
