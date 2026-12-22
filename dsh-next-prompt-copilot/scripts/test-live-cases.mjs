import assert from 'node:assert/strict'
import {buildDigestFromEvents,checkQuickDraft,pendingSelection} from '../lib/core.mjs'
const turn=(user,reply)=>[
 {seq:1,type:'turn/start'},
 {seq:2,type:'user/message',data:{source:{kind:'user'},content:user}},
 {seq:3,type:'assistant/message',data:{content:reply}},
 {seq:4,type:'turn/end',data:{reason:{kind:'completed'}}}
]
const digest=buildDigestFromEvents(turn('给两个标题，等我选','第一条和第二条，你更想用哪一个？'))
assert(pendingSelection(digest))
for (const text of ['选第1个，继续写。','我选第二个，马上开始。','就用方案B。']) {
  const result=checkQuickDraft(text,{digest})
  assert.notEqual(result,text); assert.ok(result.includes('标题'))
}
const ok='比较两个标题对新手的吸引力，等我选定再继续。'
assert.equal(checkQuickDraft(ok,{digest}),ok)
assert.equal(checkQuickDraft('我选第二个。',{digest,goal:'继续\n我选第二个。'}),'我选第二个。')
const goal='核对\n用两行表格逐个核对字数，不要代选。'
assert.equal(checkQuickDraft('请用两列表格核对',{digest,goal}),goal.split('\n')[1])
const long='脚本指导\n'+'重复示例'.repeat(1200)+'\n【本次需求】\n确定用第一个标题。只要三段各10秒的口播。'
for(const n of [800,6000]){
 const d=buildDigestFromEvents(turn(long,'第一段。第二段。第三段。'),{maxChars:n})
 assert(d.includes('三段各10秒'));assert(!d.includes('重复示例'))
 assert(!pendingSelection(d))
 assert(buildDigestFromEvents(turn('长文'.repeat(1600)+'保留结尾','结果'),{maxChars:n}).includes('保留结尾'))
}
console.log('✓ 留给用户的选择、明确决定、行列约束、长模板与消息末尾')
const old=turn('上一个项目“红色”','红色')
const fresh=ctx=>[...old,...turn('模板\n【本次需求】\n新主题“蓝色”\n'+ctx+'\n以上填写内容优先于模板示例和默认流程','一组蓝色').map(e=>({...e,seq:e.seq+4})),...turn('核对关键词，不要替我选','已核对，是蓝色').map(e=>({...e,seq:e.seq+8}))]
const isolated=buildDigestFromEvents([{type:'session/title',data:{title:'红色'}},...fresh('')])
assert(isolated.includes('蓝色')&&!isolated.includes('红色'))
assert(buildDigestFromEvents(fresh('请结合当前对话中与本任务相关的材料')).includes('红色'))
assert(!checkQuickDraft('你核对的是红色，不是蓝色。重新核对',{digest:isolated}).includes('红色'))
const pair=buildDigestFromEvents(turn('给我两个标题，等我选','1. 春日列车\n2. 海边晚霞'))
const fixed=checkQuickDraft('用两列表格核对',{digest:pair,goal})
assert(fixed.includes('春日列车') && fixed.includes('海边晚霞') && fixed.includes('两行表格'))
console.log('✓ 独立模板、沿用历史、保留候选标题、避免旧主题混入')

