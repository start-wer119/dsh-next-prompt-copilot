import {library, LIMIT as LIB_LIMIT} from './lib/library.mjs'
/**
 * dsh-next-prompt-copilot · 服务端（DeepSeek Harness 插件）
 * ---------------------------------------------------------------------------
 * 职责：
 *   - 通过 ctx.sessionQuery 读取会话事件，算出「上下文摘要」与最近一个已完成轮次
 *   - 通过 ctx.llm.prepareCall 复用用户当前配置的模型与凭证生成草稿（不需要额外 API Key）
 *   - 监听 agent/turn-stopping：每轮结束立刻在后台生成「下一步草稿」，不阻塞串行派发
 *   - 通过 SSE（GET /api/next-prompt/events）把 generating / draft / error 实时推给浏览器端
 *   - 暴露 /api/next-prompt/{config,tick,draft}；/tick 保留为 SSE 不可用时的轮询兜底
 *   - 配置持久化到 <DSH_HOME>/next-prompt-copilot/config.json（原子写）
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULTS,
  MODES,
  MODE_LIMIT_KEYS,
  buildDigestFromEvents,
  lastCompletedTurn,
  pickRoute,
  shouldAutoDraft,
  buildDraftRequest,
  cleanOutput,
  checkQuickDraft,
} from './lib/core.mjs'

export const name = 'next-prompt-copilot'
export const inject = ['webServer', 'llm', 'sessionQuery']

const PREFIX = '/api/next-prompt'
const MAX_BODY_BYTES = 64 * 1024
const PERSISTED_KEYS = [
  'enabled',
  'autoDraft',
  'style',
  'autoFreshMs',
  'maxChars',
  'maxDraftChars',
  'maxProChars',
  'maxTemplateChars',
  'timeoutMs',
]
const SSE_PING_MS = 20000

/* ────────────────────────────── 插件入口 ────────────────────────────── */

export function apply(ctx, rawConfig = {}) {
  // 用户层（持久化文件）覆盖 cordis 种子配置
  const cfg = normalizeConfig({ ...rawConfig, ...loadPersistedConfig() })
  /** @type {Map<string, SessionState>} */
  const states = new Map()
  const hub = createHub()

  const log = (msg) => {
    try {
      ctx.logger?.info?.(`[next-prompt] ${msg}`)
    } catch {
      /* 没有 logger 就算了 */
    }
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        handler: async (req, res) => {
          try {
            await handle(ctx, cfg, states, hub, req, res)
          } catch (error) {
            if (res.headersSent) {
              try {
                res.end()
              } catch {
                /* 已断开 */
              }
              return
            }
            sendJson(res, 500, { ok: false, error: errorText(error), code: error?.code || 'internal' })
          }
        },
      }),
    'next-prompt-copilot: /api/next-prompt 路由',
  )

  // 每轮助手结束：立刻在后台生成自动草稿。
  // 监听器必须同步返回（串行检查点），所以这里只排一个宏任务，等 turn/end 落盘后再读事件。
  if (typeof ctx.on === 'function') {
    ctx.on('agent/turn-stopping', (payload) => {
      try {
        if (!cfg.enabled || !cfg.autoDraft) return
        const sessionId = cleanSessionId(payload?.agent?.session?.id)
        if (!sessionId) return
        setTimeout(() => {
          void ensureAutoDraft(ctx, cfg, states, hub, sessionId, { waitForEnd: true, liveSession: payload?.agent?.session })
        }, 30)
      } catch (error) {
        log(`turn-stopping 处理失败：${errorText(error)}`)
      }
    })
  }

  log(`已挂载（enabled=${cfg.enabled}, autoDraft=${cfg.autoDraft}, config=${configFile()}）`)
}

/* ────────────────────────────── 配置 ────────────────────────────── */

function normalizeConfig(raw) {
  const c = { ...DEFAULTS }
  const num = (v, fallback, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : fallback)
  if (raw && typeof raw === 'object') {
    if (typeof raw.enabled === 'boolean') c.enabled = raw.enabled
    if (typeof raw.autoDraft === 'boolean') c.autoDraft = raw.autoDraft
    if (typeof raw.style === 'string') c.style = raw.style.slice(0, 500)
    c.maxChars = num(raw.maxChars, c.maxChars, 800, 24000)
    c.maxDraftChars = num(raw.maxDraftChars, c.maxDraftChars, 60, 1200)
    c.maxProChars = num(raw.maxProChars, c.maxProChars, 300, 4000)
    c.maxTemplateChars = num(raw.maxTemplateChars, c.maxTemplateChars, 300, 6000)
    c.timeoutMs = num(raw.timeoutMs, c.timeoutMs, 5000, 180000)
    c.autoFreshMs = num(raw.autoFreshMs, c.autoFreshMs, 0, 24 * 60 * 60 * 1000)
  }
  return c
}

function publicConfig(cfg) {
  return {
    enabled: cfg.enabled,
    autoDraft: cfg.autoDraft,
    style: cfg.style,
    autoFreshMs: cfg.autoFreshMs,
    timeoutMs: cfg.timeoutMs,
    modes: MODES,
  }
}

function dshHome() {
  const env = process.env.DSH_HOME || process.env.DEEPSEEK_HARNESS_HOME
  return env && String(env).trim() ? String(env).trim() : path.join(os.homedir(), '.dsh')
}

function configFile() {
  return path.join(dshHome(), 'next-prompt-copilot', 'config.json')
}

function loadPersistedConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function savePersistedConfig(cfg) {
  try {
    const file = configFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const data = {}
    for (const key of PERSISTED_KEYS) data[key] = cfg[key]
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/* ────────────────────────────── 路由处理 ────────────────────────────── */

async function handle(ctx, cfg, states, hub, req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const sub = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) || '/' : url.pathname

  if (sub==='/library') {
    if(req.method==='GET') return sendJson(res,200,library(dshHome()))
    if(req.method==='POST') {
      if(!/^application\/json\b/i.test(req.headers?.['content-type']||'')) return sendJson(res,415,{ok:false})
      try { return sendJson(res,200,library(dshHome(),await readJson(req,LIB_LIMIT))) }
      catch { return sendJson(res,200,{ok:false,error:'无法读取数据，请检查格式和 4 MB 容量限制。'}) }
    }
  }

  if (req.method === 'GET' && sub === '/config') {
    return sendJson(res, 200, { ok: true, config: publicConfig(cfg) })
  }

  if (req.method === 'POST' && sub === '/config') {
    const body = await readJson(req)
    if (typeof body.enabled === 'boolean') cfg.enabled = body.enabled
    if (typeof body.autoDraft === 'boolean') cfg.autoDraft = body.autoDraft
    if (typeof body.style === 'string') cfg.style = body.style.slice(0, 500)
    if (body.autoFreshMs !== undefined) cfg.autoFreshMs = clampNum(body.autoFreshMs, cfg.autoFreshMs, 0, 24 * 60 * 60 * 1000)
    if (body.timeoutMs !== undefined) cfg.timeoutMs = clampNum(body.timeoutMs, cfg.timeoutMs, 5000, 180000)
    const persisted = savePersistedConfig(cfg)
    return sendJson(res, 200, { ok: true, config: publicConfig(cfg), persisted })
  }

  // SSE：实时推送自动草稿状态；连接建立时补查一次最近一轮
  if (req.method === 'GET' && sub === '/events') {
    const sessionId = cleanSessionId(url.searchParams.get('sessionId'))
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'bad-request', error: '缺少 sessionId' })
    return openEventStream(ctx, cfg, states, hub, sessionId, res)
  }

  if (req.method === 'POST' && sub === '/tick') {
    const body = await readJson(req)
    const sessionId = cleanSessionId(body.sessionId)
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'bad-request', error: '缺少 sessionId' })
    return sendJson(res, 200, await ensureAutoDraft(ctx, cfg, states, hub, sessionId, { notify: false }))
  }

  if (req.method === 'POST' && sub === '/draft') {
    const body = await readJson(req)
    const sessionId = cleanSessionId(body.sessionId)
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'bad-request', error: '缺少 sessionId' })
    return sendJson(res, 200, await handleDraft(ctx, cfg, states, sessionId, body))
  }

  return sendJson(res, 404, { ok: false, code: 'not-found', error: `未知接口 ${req.method} ${sub}` })
}

/* ────────────────────────────── SSE 推送 ────────────────────────────── */

function createHub() {
  /** @type {Map<string, Set<any>>} */
  const subs = new Map()
  return {
    add(sessionId, res) {
      let set = subs.get(sessionId)
      if (!set) {
        set = new Set()
        subs.set(sessionId, set)
      }
      set.add(res)
    },
    remove(sessionId, res) {
      const set = subs.get(sessionId)
      if (!set) return
      set.delete(res)
      if (set.size === 0) subs.delete(sessionId)
    },
    push(sessionId, payload) {
      const set = subs.get(sessionId)
      if (!set || set.size === 0) return
      const frame = `data: ${JSON.stringify(payload)}\n\n`
      for (const res of [...set]) {
        try {
          if (res.writableEnded || res.destroyed) {
            set.delete(res)
            continue
          }
          res.write(frame)
        } catch {
          set.delete(res)
        }
      }
    },
  }
}

function openEventStream(ctx, cfg, states, hub, sessionId, res) {
  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
  } catch {
    return
  }
  hub.add(sessionId, res)
  const write = (payload) => {
    try {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`)
    } catch {
      /* 连接已断开 */
    }
  }
  write({ type: 'hello', sessionId, config: publicConfig(cfg) })

  const ping = setInterval(() => {
    try {
      if (!res.writableEnded) res.write(`: ping ${Date.now()}\n\n`)
    } catch {
      /* 忽略 */
    }
  }, SSE_PING_MS)
  if (typeof ping.unref === 'function') ping.unref()

  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(ping)
    hub.remove(sessionId, res)
  }
  res.on('close', cleanup)
  res.on('error', cleanup)

  // 页面刚打开 / 重连：补一次检查（不等待 turn/end）
  setTimeout(() => {
    if (!closed) void ensureAutoDraft(ctx, cfg, states, hub, sessionId)
  }, 0)
}

/* ────────────────────────────── 自动草稿 ────────────────────────────── */

/**
 * 自动草稿：同一轮次只生成一次；失败也记账，避免反复重试烧 token。
 * @param {object} options.waitForEnd 钩子触发时 turn/end 可能还没写入，允许短暂等待
 * @param {object} options.notify 是否通过 SSE 推送 generating/draft/error
 */
async function ensureAutoDraft(ctx, cfg, states, hub, sessionId, { waitForEnd = false, notify = true, liveSession = null } = {}) {
  if (!cfg.enabled || !cfg.autoDraft) return { ok: true, draft: null, reason: 'disabled' }

  const st = stateFor(states, sessionId)
  if (st.pending) {
    try {
      const r = await st.pending
      return { ok: true, draft: r.draft, turnEndSeq: r.turnEndSeq, model: r.model, mode: 'quick', cached: true }
    } catch (error) {
      return { ok: true, draft: null, reason: 'error', error: errorText(error), turnEndSeq: st.draftTurnEndSeq }
    }
  }

  let events = null
  let gate = null
  const maxAttempts = waitForEnd ? 12 : 1
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      events = await readEvents(ctx, sessionId, liveSession)
    } catch (error) {
      return { ok: true, draft: null, reason: 'no-session', error: errorText(error) }
    }
    gate = shouldAutoDraft(events, { freshMs: cfg.autoFreshMs })
    if (gate.ok) break
    if (gate.code === 'running' && attempt < maxAttempts - 1) {
      await sleep(60)
      continue
    }
    return {
      ok: true,
      draft: null,
      reason: gate.code,
      running: gate.state.running,
      turnEndSeq: gate.state.turnEndSeq,
    }
  }
  if (!gate || !gate.ok) return { ok: true, draft: null, reason: (gate && gate.code) || 'no-turn' }

  const turnEndSeq = gate.state.turnEndSeq
  if (st.lastAutoTurnEndSeq !== null && st.lastAutoTurnEndSeq >= turnEndSeq) {
    const cached = st.draft && st.draftTurnEndSeq === turnEndSeq ? st.draft : null
    return { ok: true, draft: cached, turnEndSeq, cached: true, mode: st.mode }
  }

  const route = resolveRoute(ctx, events)
  if (!route) {
    st.lastAutoTurnEndSeq = turnEndSeq
    return { ok: true, draft: null, reason: 'no-route', turnEndSeq }
  }

  const digest = buildDigestFromEvents(events, { maxChars: cfg.maxChars, throughSeq: turnEndSeq })
  if (notify) hub.push(sessionId, { type: 'generating', sessionId, mode: 'quick', turnEndSeq })

  const task = generateDraft(ctx, cfg, route, { digest, variant: 1, mode: 'quick' })
    .then((r) => {
      st.draft = r.draft
      st.draftTurnEndSeq = turnEndSeq
      st.variant = 1
      st.mode = 'quick'
      st.error = null
      st.truncated = !!r.truncated
      if (notify) {
        hub.push(sessionId, {
          type: 'draft',
          sessionId,
          draft: r.draft,
          turnEndSeq,
          variant: 1,
          mode: 'quick',
          model: r.model,
          truncated: !!r.truncated,
        })
      }
      return { draft: r.draft, model: r.model, truncated: !!r.truncated, turnEndSeq }
    })
    .catch((error) => {
      st.error = errorText(error)
      if (notify) hub.push(sessionId, { type: 'error', sessionId, error: st.error, turnEndSeq })
      throw error
    })
    .finally(() => {
      st.lastAutoTurnEndSeq = turnEndSeq
      st.pending = null
    })
  st.pending = task

  try {
    const r = await task
    return { ok: true, draft: r.draft, turnEndSeq, model: r.model, mode: 'quick', truncated: r.truncated }
  } catch (error) {
    return { ok: true, draft: null, reason: 'error', error: errorText(error), turnEndSeq }
  }
}

/** 手动生成 / 换一版（quick 草稿、pro 专业提示词、template 可复用模板） */
async function handleDraft(ctx, cfg, states, sessionId, body) {
  const events = await readEvents(ctx, sessionId)
  const state = lastCompletedTurn(events)
  if (state.running) {
    return { ok: false, code: 'running', error: '当前回合还在进行，等它结束后再写下一步。', turnEndSeq: state.turnEndSeq }
  }
  if (state.turnEndSeq === null) {
    return { ok: false, code: 'no-turn', error: '还没有已完成的对话轮次，先聊一轮再试。' }
  }

  const route = resolveRoute(ctx, events)
  if (!route) return { ok: false, code: 'no-route', error: '没有找到可用的模型配置。' }

  const digest = buildDigestFromEvents(events, { maxChars: cfg.maxChars, throughSeq: state.turnEndSeq })
  const variant = Math.min(9, Math.max(1, Number(body.variant) || 1))
  const mode = MODES.includes(body.mode) ? body.mode : 'quick'
  const goal = typeof body.goal === 'string' ? body.goal.slice(0, 500) : ''
  const previousDraft = typeof body.previousDraft === 'string' ? body.previousDraft.slice(0, 4000) : ''

  const st = stateFor(states, sessionId)
  // 自动草稿正在生成时先等它收尾，避免两条结果互相覆盖状态
  if (st.pending) {
    try {
      await st.pending
    } catch {
      /* 自动草稿失败不影响手动生成 */
    }
  }
  try {
    const r = await generateDraft(ctx, cfg, route, { digest, goal, variant, previousDraft, mode })
    st.draft = r.draft
    st.draftTurnEndSeq = state.turnEndSeq
    st.variant = variant
    st.mode = mode
    st.error = null
    st.truncated = !!r.truncated
    // 手动写过的轮次，自动草稿不再重复生成
    if (st.lastAutoTurnEndSeq === null || st.lastAutoTurnEndSeq < state.turnEndSeq) st.lastAutoTurnEndSeq = state.turnEndSeq
    return {
      ok: true,
      draft: r.draft,
      turnEndSeq: state.turnEndSeq,
      model: r.model,
      variant,
      mode,
      truncated: !!r.truncated,
    }
  } catch (error) {
    st.error = errorText(error)
    return { ok: false, code: 'llm-error', error: errorText(error) }
  }
}

/* ────────────────────────────── 会话读取 ────────────────────────────── */

async function readEvents(ctx, sessionId, liveSession = null) {
  const query = ctx.sessionQuery ?? ctx.get?.('sessionQuery')
  if (query?.observeSession) {
    try {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
      try {
        const events = observation?.events
        if (Array.isArray(events)) return events
      } finally {
        try {
          observation?.[Symbol.dispose]?.()
        } catch {
          /* 忽略释放失败 */
        }
      }
    } catch {
      /* observeSession 不可用时退回内存中的活动会话 */
    }
  }
  // 兜底：优先用钩子直接给的 agent.session，其次按 id 找活动会话
  const live = liveSession || ctx.sessions?.get?.(sessionId) || ctx.get?.('sessions')?.get?.(sessionId)
  if (live) {
    if (Array.isArray(live.log)) return live.log
    if (typeof live.snapshotEvents === 'function') {
      try {
        const events = live.snapshotEvents()
        if (Array.isArray(events)) return events
      } catch {
        /* 忽略 */
      }
    }
  }
  throw Object.assign(new Error(`读取不到会话 ${sessionId}`), { code: 'session-not-found' })
}

/** 优先用该会话最近一次请求实际使用的模型路由，其次用全局默认模型 */
function resolveRoute(ctx, events) {
  const fromSession = pickRoute(events)
  if (fromSession?.provider && fromSession?.model) return fromSession
  try {
    const svc = ctx.agentDefaultModel ?? ctx.get?.('agentDefaultModel')
    const sel = svc?.currentSelection?.()
    if (sel?.provider && sel?.model) return sel
  } catch {
    /* 没有默认模型服务 */
  }
  return null
}

/* ────────────────────────────── 草稿生成 ────────────────────────────── */

const CONTROL_ERROR_RE = /reasoning|effort|control|maxTokens|max_tokens|capab|unsupported/i

/** 各模式的输出 token 上限：专业提示词 / 模板更长，给足空间 */
const MODE_MAX_TOKENS = { quick: 1200, pro: 3200, template: 3600 }

async function generateDraft(ctx, cfg, route, { digest, goal, variant, previousDraft, mode = 'quick' }) {
  const llm = ctx.llm ?? ctx.get?.('llm')
  if (!llm?.prepareCall) throw Object.assign(new Error('LLM 服务不可用'), { code: 'no-llm' })

  const m = MODES.includes(mode) ? mode : 'quick'
  const { system, user } = buildDraftRequest({ digest, goal, variant, previousDraft, style: cfg.style, mode: m })
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: user }],
    source: { kind: 'next-prompt-copilot' },
  }

  // 无分片看门狗：只要还在持续吐字就不算超时，连续 timeoutMs 没有新分片才中止
  const controller = new AbortController()
  let timer = null
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  }
  arm()
  let streamed = false

  /** 尽量把推理强度压到最低：写一条短消息不需要深度思考 */
  const configure = (controls, model) => {
    const next = { ...controls }
    const efforts = model?.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.length) {
      const low = efforts.find((e) => ['off', 'none', 'minimal', 'low'].includes(e.id)) ?? efforts[0]
      if (low && low.id !== undefined) next.reasoningEffort = low.id
    }
    return next
  }

  const run = async (useConfigure) => {
    const call = await llm.prepareCall(
      { provider: route.provider, model: route.model, maxTokens: MODE_MAX_TOKENS[m] || 1200 },
      controller.signal,
      useConfigure ? configure : undefined,
    )
    const options = {
      ...call.config,
      system,
      messages: [message],
      purpose: m === 'quick' ? 'next-prompt-draft' : `next-prompt-${m}`,
      signal: controller.signal,
    }
    let raw = ''
    for await (const chunk of call.stream(options)) {
      arm()
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta') {
        streamed = true
        raw += chunk.text || ''
      } else if (chunk.type === 'block-end') {
        streamed = true
        const block = chunk.block
        if (block?.type === 'text' && typeof block.text === 'string' && !raw) raw += block.text
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const detail = chunk.reason?.failure?.message || kind
          throw Object.assign(new Error(`模型调用失败：${detail}`), { code: 'llm-finish' })
        }
      }
    }
    return { raw, model: call.config?.model || route.model }
  }

  try {
    let result
    try {
      result = await run(true)
    } catch (error) {
      if (streamed || controller.signal.aborted || !CONTROL_ERROR_RE.test(errorText(error))) throw error
      result = await run(false)
    }
    const limit = cfg[MODE_LIMIT_KEYS[m]] ?? DEFAULTS[MODE_LIMIT_KEYS[m]]
    const cleaned = cleanOutput(result.raw, { mode: m, maxChars: limit })
    const draft = m==='quick' && cleaned ? checkQuickDraft(cleaned,{digest,goal,maxChars:limit}) : cleaned
    if (!draft) throw Object.assign(new Error('模型没有返回可用的结果'), { code: 'empty-draft' })
    // 粗略判断是否被长度上限截断（清洗后顶到上限附近且原文更长）
    const truncated = draft.length >= Math.floor(limit * 0.9) && String(result.raw).trim().length > draft.length
    return { draft, model: result.model, mode: m, truncated }
  } catch (error) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error('生成超时，请重试'), { code: 'timeout' })
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/* ────────────────────────────── 小工具 ────────────────────────────── */

function stateFor(states, sessionId) {
  let st = states.get(sessionId)
  if (!st) {
    st = {
      lastAutoTurnEndSeq: null,
      draft: null,
      draftTurnEndSeq: null,
      variant: 1,
      mode: 'quick',
      pending: null,
      error: null,
      truncated: false,
    }
    states.set(sessionId, st)
    // 简单上限，避免长时间运行后无限增长
    if (states.size > 200) {
      const oldest = states.keys().next().value
      states.delete(oldest)
    }
  }
  return st
}

function cleanSessionId(value) {
  if (typeof value !== 'string') return ''
  const v = value.trim()
  return v.length > 0 && v.length <= 200 ? v : ''
}

function clampNum(value, fallback, min, max) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorText(error) {
  if (!error) return '未知错误'
  return error instanceof Error ? error.message : String(error)
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch {
    /* 连接已断开 */
  }
}

async function readJson(req,maxBytes=MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw Object.assign(new Error('请求体过大'), { code: 'bad-request' })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { code: 'bad-request' })
  }
}
