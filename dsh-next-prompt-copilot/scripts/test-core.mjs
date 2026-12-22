import assert from 'node:assert/strict'
import {
  buildDigestFromEvents,
  lastCompletedTurn,
  pickRoute,
  buildDraftRequest,
  extractDraft,
  extractStructured,
  cleanOutput,
  shouldAutoDraft,
} from '../lib/core.mjs'

/* ── 1. extractDraft / 专业模式请求 单测 ── */
assert.equal(extractDraft('草稿：“继续推进吧，把门窗表也核一遍。”'), '继续推进吧，把门窗表也核一遍。')
assert.equal(extractDraft('```\n继续，先跑测试。\n```'), '继续，先跑测试。')
assert.equal(extractDraft('<think>想一想</think>建议回复：把 GFC2 导出后和原模型对量。'), '把 GFC2 导出后和原模型对量。')
assert.equal(extractDraft('  第一行\n第二行  '), '第一行 第二行')
assert.ok(extractDraft('啊'.repeat(600)).length <= 400)

// 专业提示词：结构保留、代码块外壳与前缀被去掉
const proRaw = '```markdown\n专业提示词：\n# 角色\n你是造价工程师。\n\n\n\n## 目标\n1. 核对工程量\n```'
assert.equal(extractStructured(proRaw, { maxChars: 500 }), '# 角色\n你是造价工程师。\n\n## 目标\n1. 核对工程量')
assert.equal(cleanOutput('提示词模板：# {{名称}}\n## 角色\n…', { mode: 'template', maxChars: 500 }), '# {{名称}}\n## 角色\n…')
assert.equal(cleanOutput('  继续推进。 ', { mode: 'quick' }), '继续推进。')

const proReq = buildDraftRequest({ digest: '【会话】测试', mode: 'pro', goal: '核对工程量' })
assert.ok(proReq.system.includes('资深提示词工程师') && proReq.system.includes('## 验收标准'))
assert.ok(proReq.user.includes('七部分') && proReq.user.includes('核对工程量'))
const tplReq = buildDraftRequest({ digest: '【会话】测试', mode: 'template', variant: 2, previousDraft: '# {{旧模板}}' })
assert.ok(tplReq.system.includes('可复用的提示词模板') && tplReq.user.includes('变量说明') && tplReq.user.includes('第 2 版'))
const quickReq = buildDraftRequest({ digest: '【会话】测试' })
assert.equal(quickReq.system.includes('下一步副驾'), true)
console.log('✓ extractDraft / extractStructured / 三种模式请求')

import {events} from './fixture.mjs'
const best={events,state:lastCompletedTurn(events),route:pickRoute(events),digest:buildDigestFromEvents(events)}
assert.ok(best.digest.includes('尚未核对时长'))
for (const kind of ['cancelled','failed','interrupted']) {
 const stopped=[...events.slice(0,-1),{...events.at(-1),data:{reason:{kind}}}]
 assert.equal(shouldAutoDraft(stopped).ok,false)
}
assert.ok(best.route && best.route.provider && best.route.model, '应能从 request/header 提取路由')
assert.ok(best.digest.length <= 6200, '摘要不应超过预算太多')
const req = buildDraftRequest({ digest: best.digest, variant: 2, previousDraft: '继续' })
assert.ok(req.system.includes('下一步副驾') && req.user.includes('第 2 版'))
assert.equal(shouldAutoDraft(best.events, { now: (best.state.turnEndTime || 0) + 1000, freshMs: 60000 }).ok, true)
assert.equal(shouldAutoDraft(best.events, { now: (best.state.turnEndTime || 0) + 10 * 60 * 1000, freshMs: 60000 }).code, 'stale')
console.log('✓ 状态 / 路由 / 摘要 / 自动草稿判定')

console.log('\n──────── 摘要预览 ────────\n')
console.log(best.digest)

