// inspect-target.mjs — 只读检查一个子代理会话的救援前提（header / descriptor / 末尾事件 / projections）。
// 用法：node probe/inspect-target.mjs <sessionId> [--json]
// 只读：只解帧读文件，不写会话树、不触碰运行中的宿主。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const SESSIONS = join(DSH_HOME, 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function findSession(id) {
  for (const ws of readdirSync(SESSIONS, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const dir = join(SESSIONS, ws.name, id)
    try {
      const path = join(dir, 'session.v4.jsonl.zstd')
      statSync(path)
      return { path, workspace: ws.name }
    } catch { /* 下一个 workspace */ }
  }
  return undefined
}

function readAll(path) {
  const buf = readFileSync(path)
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) starts.push(i)
  }
  const frames = []
  for (let k = 0; k < starts.length; k += 1) {
    const to = k + 1 < starts.length ? starts[k + 1] : buf.length
    try {
      const text = zstdDecompressSync(buf.subarray(starts[k], to)).toString('utf8')
      const lines = text.split('\n').filter((l) => l.trim())
      frames.push(lines)
    } catch (e) {
      frames.push([`<<bad frame: ${e.message}>>`])
    }
  }
  return frames
}

const id = process.argv[2]
if (!id) {
  console.error('usage: node probe/inspect-target.mjs <sessionId>')
  process.exit(2)
}
const found = findSession(id)
if (!found) {
  console.error(`session ${id} not found under ${SESSIONS}`)
  process.exit(2)
}
const frames = readAll(found.path)
const header = JSON.parse(frames[0][0])
const events = []
for (const f of frames.slice(1)) for (const line of f) { try { events.push(JSON.parse(line)) } catch { /* skip */ } }

const descriptors = events.filter((e) => e.type === 'subagent/descriptor')
const lastOf = (type) => [...events].reverse().find((e) => e.type === type)
const counts = {}
for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1

const out = {
  path: found.path,
  workspace: found.workspace,
  bytes: statSync(found.path).size,
  frames: frames.length,
  header,
  eventCount: events.length,
  eventTypes: counts,
  descriptors: descriptors.map((e) => ({ seq: e.seq, data: e.data })),
  lastTurnEnd: lastOf('turn/end')?.data ?? null,
  lastEvent: events.at(-1) ? { seq: events.at(-1).seq, type: events.at(-1).type, time: events.at(-1).time } : null,
  lastAssistantText: (() => {
    const msg = [...events].reverse().find((e) => e.type === 'assistant/message')
    const blocks = msg?.data?.message?.content
    if (!Array.isArray(blocks)) return null
    return blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').slice(-600)
  })(),
}
console.log(JSON.stringify(out, null, 2))
