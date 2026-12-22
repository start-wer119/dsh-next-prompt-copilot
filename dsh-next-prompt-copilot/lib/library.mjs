import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'

export const LIMIT = 4*1024*1024
const known=new Set(['short','red','review','wechat','toutiao','history','writing','rewrite','knowledge','slides','paper','retro','career'])
const defaults=['未分类','自媒体','写作润色','学习研究','职场发展']
function need(value,msg='模板库格式无效') {
  if(!value) throw Object.assign(new Error(msg),{code:'invalid'})
}
function str(v,n,required=true) {
  need(typeof v==='string' && !v.includes('\0') && v.length<=n && (!required||v.trim()),'内容为空或超出长度限制')
  return v
}
export function validate(data) {
  need(data&&Array.isArray(data.groups)&&Array.isArray(data.templates)&&Array.isArray(data.stars)&&Array.isArray(data.moves))
  need(data.groups.length<=100 && data.templates.length<=1000,'最多创建 100 个分类、1000 个个人模板')
  const names=new Set(defaults)
  const groups=data.groups.map(g=>{
    g=str(g,36).trim()
    need(!names.has(g)&&g!=='全部','分类不能重名')
    names.add(g)
    return g
  })
  const ids=new Set(known)
  const templates=data.templates.map(t=>{
    need(t && typeof t.id==='string' && /^u-[0-9a-f-]{16,48}$/.test(t.id)&&!ids.has(t.id)&&names.has(t.group),'模板编号或分类无效')
    ids.add(t.id)
    return {id:t.id,title:str(t.title,100).trim(),group:t.group,desc:str(t.desc,300,false),body:str(t.body,100000)}
  })
  const stars=Array.from(new Set(data.stars))
  need(stars.every(id=>ids.has(id)),'收藏中存在未知模板')
  const moved=new Set()
  const moves=data.moves.map(m=>{
    need(m && known.has(m.id)&&!moved.has(m.id)&&names.has(m.group),'无效的内置模板分类')
    moved.add(m.id)
    return {id:m.id,group:m.group}
  })
  return {groups,templates,stars,moves}
}
function atomic(file,content) {
  const tmp=file+'.'+randomUUID()+'.tmp'
  try {
    fs.writeFileSync(tmp,content,{flag:'wx',mode:0o600})
    fs.renameSync(tmp,file)
  } finally { fs.rmSync(tmp,{force:true}) }
}
export function library(home,request) {
  const dir=path.join(home,'next-prompt-copilot')
  const file=path.join(dir,'library.json')
  try {
    const old=fs.existsSync(file)?fs.readFileSync(file,'utf8'):null
    let data={revision:'0',groups:[],templates:[],stars:[],moves:[]}
    if(old!==null) {
      const stored=JSON.parse(old)
      data={revision:str(stored.revision,64),...validate(stored)}
    }
    if(request!==undefined) {
      if(request?.revision!==data.revision)return {ok:false,conflict:true,error:'其他窗口已更新模板库。请刷新后重试。'}
      data={revision:randomUUID(),...validate(request)}
      const payload=JSON.stringify(data)
      need(Buffer.byteLength(payload)<LIMIT-2048,'模板库容量超过 4 MB，请分批导出整理')
      fs.mkdirSync(dir,{recursive:true})
      if(old!==null)atomic(file+'.bak',old)
      atomic(file,payload)
    }
    return {ok:true,library:data}
  } catch(e) {
    return {ok:false,error:e.code==='invalid'?e.message:'无法读写个人模板库，请检查 library.json 和备份。已有数据未覆盖。'}
  }
}

