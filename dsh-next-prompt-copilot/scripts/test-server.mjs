/**
 * 用 mock 的 ctx 验证 index.js 的路由逻辑（不依赖 DSH 运行时）。
 * 用法：node scripts/test-server.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { apply } from '../index.js'

// 配置持久化写到临时 DSH_HOME，避免污染真实配置
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'npc-test-home-'))
process.env.DSH_HOME = TMP_HOME

const SESSION_ID = 'session-00000000-0000-4000-8000-000000000001'
import { events as realEvents } from './fixture.mjs'

/* ── mock 宿主 ── */
let handler = null
const llmCalls = []
let llmMode = 'ok'
const listeners = new Map()

function makeCtx() {
  return {
    logger: { info: () => {}, warn: () => {} },
    effect(fn) {
      fn()
    },
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    webServer: {
      register(route) {
        assert.equal(route.kind, 'prefix')
        assert.equal(route.path, '/api/next-prompt')
        handler = route.handler
        return () => {}
      },
    },
    sessionQuery: {
      async observeSession(id, opts) {
        assert.equal(id, SESSION_ID)
        assert.equal(opts.projectionMode, 'none')
        return { events: currentEvents, header: {}, cursor: 0, [Symbol.dispose]() {} }
      },
    },
    llm: {
      async prepareCall(config, signal, configure) {
        const controls = { provider: config.provider, model: config.model, maxTokens: config.maxTokens }
        const model = { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
        const finalConfig = configure ? configure(controls, model) : controls
        llmCalls.push({ config, finalConfig, hasConfigure: !!configure })
        return {
          config: finalConfig,
          async *stream(options) {
            assert.equal(typeof options.system, 'string')
            if (!options.system.includes('提示词工程师')) assert.ok(options.system.includes('下一步副驾'))
            assert.equal(options.messages.length, 1)
            assert.ok(options.messages[0].content[0].text.includes('【最新一轮对话】'))
            if (llmMode === 'throw') throw new Error('mock provider down')
            if (llmMode === 'finish-error') {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota exceeded' } } }
              return
            }
            yield { type: 'block-start', index: 0, blockType: 'reasoning' }
            yield { type: 'reasoning-delta', index: 0, text: '想一想……' }
            yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '想一想……' } }
            yield { type: 'block-start', index: 1, blockType: 'text' }
            const sys = options.system
            if (sys.includes('可复用的提示词模板')) {
              for (const piece of ['```markdown\n', '提示词模板：\n# {{模板名称}}\n\n## 角色\n', '你是 {{领域}} 专家。\n\n## 变量说明\n| 变量 | 含义 | 示例值 |\n|---|---|---|\n| {{领域}} | 领域 | 造价 |\n```']) {
                yield { type: 'text-delta', index: 1, text: piece }
              }
            } else if (sys.includes('资深提示词工程师')) {
              for (const piece of ['# 角色\n', '你是造价工程师。\n\n## 目标\n', '1. 核对工程量\n\n## 验收标准\n- [ ] 量差 < 1%\n']) {
                yield { type: 'text-delta', index: 1, text: piece }
              }
            } else {
              yield { type: 'text-delta', index: 1, text: '草稿：“' }
              yield { type: 'text-delta', index: 1, text: `继续推进，按刚才的方案处理 ${options.messages[0].id.slice(0, 4)}。”` }
            }
            yield { type: 'block-end', index: 1, block: { type: 'text', text: '' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
  }
}

let currentEvents = realEvents

apply(makeCtx(), { autoFreshMs: 0, timeoutMs: 8000 })
assert.ok(handler, '应注册 HTTP handler')
assert.equal(typeof listeners.get('agent/turn-stopping'), 'function', '应监听 agent/turn-stopping')

/* ── 简易 req/res ── */
async function call(method, path, body) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(payload ? [Buffer.from(payload)] : [])
  req.method = method
  req.url = `/api/next-prompt${path}`
  const res = {
    status: 0,
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(s) {
      this.status = s
      this.headersSent = true
    },
    end(b) {
      this.body = b
      this.writableEnded = true
    },
  }
  await handler(req, res)
  return { status: res.status, json: JSON.parse(res.body) }
}

/** SSE 响应模拟：记录每一帧 data / comment */
function openSse(sessionId) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = `/api/next-prompt/events?sessionId=${encodeURIComponent(sessionId)}`
  const frames = []
  const res = new EventEmitter()
  res.status = 0
  res.headers = null
  res.writableEnded = false
  res.destroyed = false
  res.writeHead = (s, h) => {
    res.status = s
    res.headers = h
  }
  res.flushHeaders = () => {}
  res.write = (chunk) => {
    const text = String(chunk)
    for (const line of text.split('\n')) {
      if (line.startsWith('data: ')) {
        try {
          frames.push(JSON.parse(line.slice(6)))
        } catch {
          /* 忽略 */
        }
      }
    }
    return true
  }
  res.end = () => {
    res.writableEnded = true
  }
  res.close = () => {
    res.emit('close')
  }
  return handler(req, res).then(() => ({ res, frames }))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ── 1. 配置读写 + 持久化 ── */
let r = await call('GET', '/config')
assert.equal(r.status, 200)
assert.equal(r.json.config.enabled, true)
r = await call('POST', '/config', { style: '简短一点' })
assert.equal(r.json.config.style, '简短一点')
assert.equal(r.json.persisted, true)
const cfgPath = path.join(TMP_HOME, 'next-prompt-copilot', 'config.json')
assert.ok(fs.existsSync(cfgPath), '配置应写入 <DSH_HOME>/next-prompt-copilot/config.json')
assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).style, '简短一点')
r = await call('POST', '/config', { style: '' })
assert.equal(r.json.config.style, '')
console.log('✓ /config + 持久化')

/* ── 1b. 重启后读取持久化配置（用户层覆盖种子） ── */
r = await call('POST', '/config', { style: '持久化风格' })
assert.equal(r.json.persisted, true)
apply(makeCtx(), { style: '种子风格', autoFreshMs: 0, timeoutMs: 8000 })
r = await call('GET', '/config')
assert.equal(r.json.config.style, '持久化风格', '持久化配置应覆盖 cordis 种子')
r = await call('POST', '/config', { style: '' })
assert.equal(r.json.config.style, '')
console.log('✓ 重启后持久化配置生效')

/* ── 2. 自动 tick：首次生成，第二次命中缓存 ── */
llmCalls.length = 0
r = await call('POST', '/tick', { sessionId: SESSION_ID })
assert.equal(r.json.ok, true)
assert.ok(r.json.draft && r.json.draft.startsWith('继续推进'), JSON.stringify(r.json))
assert.equal(llmCalls.length, 1)
assert.equal(llmCalls[0].finalConfig.reasoningEffort, 'off', '应把推理强度压到最低')
const firstDraft = r.json.draft

r = await call('POST', '/tick', { sessionId: SESSION_ID })
assert.equal(r.json.draft, firstDraft)
assert.equal(r.json.cached, true)
assert.equal(llmCalls.length, 1, '同一轮次不应重复调用模型')
console.log('✓ /tick 自动草稿 + 去重')

/* ── 3. 手动换一版 ── */
r = await call('POST', '/draft', { sessionId: SESSION_ID, variant: 2, previousDraft: firstDraft })
assert.equal(r.json.ok, true)
assert.equal(r.json.variant, 2)
assert.equal(r.json.mode, 'quick')
assert.equal(llmCalls.length, 2)
assert.ok(llmCalls[1].finalConfig.reasoningEffort === 'off')
console.log('✓ /draft 换一版')

/* ── 3b. 专业提示词（pro）── */
r = await call('POST', '/draft', { sessionId: SESSION_ID, mode: 'pro', goal: '核对门窗工程量' })
assert.equal(r.json.ok, true)
assert.equal(r.json.mode, 'pro')
assert.ok(r.json.draft.startsWith('# 角色\n'), r.json.draft)
assert.ok(r.json.draft.includes('\n## 验收标准\n- [ ] 量差 < 1%'), '应保留 Markdown 换行与结构')
assert.equal(llmCalls[2].config.maxTokens, 3200, 'pro 模式应给足输出 token')
assert.equal(llmCalls[2].finalConfig.reasoningEffort, 'off')
console.log('✓ /draft 专业提示词（结构化输出、保留换行）')

/* ── 3c. 提示词模板（template）── */
r = await call('POST', '/draft', { sessionId: SESSION_ID, mode: 'template', variant: 2, previousDraft: '# {{旧模板}}' })
assert.equal(r.json.ok, true)
assert.equal(r.json.mode, 'template')
assert.equal(r.json.variant, 2)
assert.ok(r.json.draft.startsWith('# {{模板名称}}\n'), r.json.draft)
assert.ok(r.json.draft.includes('## 变量说明'))
assert.ok(!r.json.draft.includes('```'), '应去掉代码块外壳')
assert.equal(llmCalls[3].config.maxTokens, 3600)
console.log('✓ /draft 提示词模板（变量占位、去掉代码块外壳）')

/* ── 4. 运行中的会话：不生成 ── */
currentEvents = [...realEvents, { type: 'turn/start', seq: 9000, time: Date.now(), data: { turn: 2 } }]
r = await call('POST', '/tick', { sessionId: SESSION_ID })
assert.equal(r.json.draft, null)
assert.equal(r.json.reason, 'running')
assert.equal(r.json.running, true)
r = await call('POST', '/draft', { sessionId: SESSION_ID })
assert.equal(r.json.ok, false)
assert.equal(r.json.code, 'running')
console.log('✓ 运行中会话不生成草稿')

/* ── 5. 模型失败：返回错误且不反复重试 ── */
const now = Date.now()
currentEvents = [
  ...realEvents,
  { type: 'turn/start', seq: 20000, time: now, data: { turn: 2 } },
  { type: 'user/message', seq: 20001, time: now, data: { content: [{ type: 'text', text: '把结果整理成表格' }], source: { kind: 'user' }, role: 'user' } },
  { type: 'assistant/message', seq: 20002, time: now, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已经整理好了。' }] } } },
  { type: 'turn/end', seq: 20003, time: now, data: { turn: 2, reason: { kind: 'completed' } } },
]
llmCalls.length = 0
llmMode = 'throw'
r = await call('POST', '/tick', { sessionId: SESSION_ID })
assert.equal(r.json.ok, true)
assert.equal(r.json.draft, null)
assert.equal(r.json.reason, 'error')
assert.ok(r.json.error.includes('mock provider down'))
r = await call('POST', '/tick', { sessionId: SESSION_ID })
assert.equal(r.json.draft, null)
assert.equal(r.json.cached, true, '失败后同一轮次也不应重复调用模型')
assert.equal(llmCalls.length, 1, '失败后不应自动重试')
llmMode = 'finish-error'
r = await call('POST', '/draft', { sessionId: SESSION_ID })
assert.equal(r.json.ok, false)
assert.equal(r.json.code, 'llm-error')
assert.ok(r.json.error.includes('quota exceeded'))
console.log('✓ 模型失败处理')

/* ── 6. SSE 实时推送 + agent/turn-stopping 钩子 ── */
llmMode = 'ok'
// 此时 currentEvents 最新一轮是 seq 20003（测试 5 已处理过）
llmCalls.length = 0
const sse = await openSse(SESSION_ID)
assert.equal(sse.res.status, 200)
assert.ok(String(sse.res.headers['content-type']).startsWith('text/event-stream'))
const hello = sse.frames.find((f) => f.type === 'hello')
assert.ok(hello && hello.config && hello.config.enabled === true, '连接后应收到 hello 配置')
// 连接建立后会补查一次：最新一轮已处理过，不会重复生成
await sleep(80)
assert.equal(llmCalls.length, 0, '已处理过的轮次不应在连接时重复生成')

// 新的一轮：turn/end 刚写入后触发钩子（模拟 agent/turn-stopping 同步返回、不阻塞）
const turn3 = Date.now()
currentEvents = [
  ...currentEvents,
  { type: 'turn/start', seq: 30000, time: turn3, data: { turn: 3 } },
  { type: 'user/message', seq: 30001, time: turn3, data: { content: [{ type: 'text', text: '再帮我检查一下公式' }], source: { kind: 'user' }, role: 'user' } },
  { type: 'assistant/message', seq: 30002, time: turn3, data: { message: { role: 'assistant', content: [{ type: 'text', text: '公式已核对完毕。' }] } } },
  { type: 'turn/end', seq: 30003, time: turn3, data: { turn: 3, reason: { kind: 'completed' } } },
]
const hookReturn = listeners.get('agent/turn-stopping')({ agent: { session: { id: SESSION_ID } }, turn: 3 })
assert.equal(hookReturn, undefined, '钩子监听器必须同步返回，不能阻塞串行派发')
await sleep(220)
assert.equal(llmCalls.length, 1, '钩子应触发一次自动草稿生成')
const gen = sse.frames.find((f) => f.type === 'generating' && f.turnEndSeq === 30003)
const draftEvt = sse.frames.find((f) => f.type === 'draft' && f.turnEndSeq === 30003)
assert.ok(gen, '应推送 generating 状态')
assert.ok(draftEvt && draftEvt.draft.startsWith('继续推进'), '应推送 draft 结果')
assert.equal(draftEvt.mode, 'quick')
assert.equal(draftEvt.variant, 1)
// 再触发一次同一轮：不应重复生成
listeners.get('agent/turn-stopping')({ agent: { session: { id: SESSION_ID } }, turn: 3 })
await sleep(120)
assert.equal(llmCalls.length, 1, '同一轮次钩子只应生成一次')
sse.res.close()
console.log('✓ SSE 推送 + agent/turn-stopping 实时触发（不阻塞、不重复）')

/* ── 6b. 钩子触发时 turn/end 尚未落盘：等待后补齐 ── */
const turn4 = Date.now()
const beforeEnd = [
  ...currentEvents,
  { type: 'turn/start', seq: 40000, time: turn4, data: { turn: 4 } },
  { type: 'user/message', seq: 40001, time: turn4, data: { content: [{ type: 'text', text: '检查一下目录结构' }], source: { kind: 'user' }, role: 'user' } },
  { type: 'assistant/message', seq: 40002, time: turn4, data: { message: { role: 'assistant', content: [{ type: 'text', text: '目录结构正常。' }] } } },
]
currentEvents = beforeEnd
llmCalls.length = 0
listeners.get('agent/turn-stopping')({ agent: { session: { id: SESSION_ID } }, turn: 4 })
setTimeout(() => {
  currentEvents = [...beforeEnd, { type: 'turn/end', seq: 40003, time: turn4, data: { turn: 4, reason: { kind: 'completed' } } }]
}, 60)
await sleep(300)
assert.equal(llmCalls.length, 1, 'turn/end 稍后落盘时，钩子应等待并补生成')
console.log('✓ 钩子等待 turn/end 落盘')

/* ── 7. 参数校验 ── */
r = await call('POST', '/tick', {})
assert.equal(r.status, 400)
r = await call('GET', '/nope')
assert.equal(r.status, 404)
r = await call('GET', '/events')
assert.equal(r.status, 400)
console.log('✓ 参数校验')

console.log('\n全部服务端测试通过')
