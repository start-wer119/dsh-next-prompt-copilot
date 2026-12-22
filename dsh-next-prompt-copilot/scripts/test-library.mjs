import {strict as assert} from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {Readable} from 'node:stream'
import {apply} from '../index.js'
import {library} from '../lib/library.mjs'
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'npc-store-'))
process.env.DSH_HOME=tmp
let route
apply({effect:f=>f(),webServer:{register:x=>{route=x}}})
async function request(data,content='application/json'){
 const req=Readable.from(data?[Buffer.from(JSON.stringify(data))]:[])
 req.method=data?'POST':'GET';req.headers={'content-type':content};req.url='/api/next-prompt/library'
 let res={}
 await route.handler(req,{writeHead:status=>{res.status=status},end:b=>{res.json=JSON.parse(b)}})
 return res
}
const empty=(await request()).json.library
assert.deepEqual(empty,{revision:'0',groups:[],templates:[],stars:[],moves:[]})
const id='u-0011223344556677'
const sample={...empty,groups:['测试'],stars:['short',id],moves:[{id:'short',group:'测试'}],templates:[{id,group:'测试',title:'示例',desc:'',body:'主题 {{标题}}'+'长'.repeat(42000)}]}
assert.equal((await request(sample,'text/plain')).status,415)
const r=await request(sample)
assert(r.json.ok)
assert.equal((await request(sample)).json.conflict,true)
assert.deepEqual(library(tmp).library,r.json.library)
const second=library(tmp,{...r.json.library,stars:[]})
assert(second.ok)
for(const patch of [{stars:['missing']},{moves:[{id:'__proto__',group:'测试'}]},{templates:[{...sample.templates[0],body:''}]},{groups:['测试','测试']}]){
 assert(!library(tmp,{...second.library,...patch}).ok)
 assert.deepEqual(library(tmp).library,second.library)
}
const file=path.join(tmp,'next-prompt-copilot/library.json')
assert.deepEqual(JSON.parse(fs.readFileSync(file+'.bak','utf8')),r.json.library)
fs.writeFileSync(file,'{')
assert(!library(tmp,sample).ok)
assert.equal(fs.readFileSync(file,'utf8'),'{')
console.log('✓ 模板库读写、重启、备份、并发冲突、异常输入保护')

