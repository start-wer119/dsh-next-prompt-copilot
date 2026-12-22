// Run with the Node runtime shipped with DeepSeek Harness Desktop.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { join, resolve } = path
const name = 'dsh-next-prompt-copilot', skill = 'next-prompt-copilot'
const home = resolve(process.env.DSH_HOME || process.env.DEEPSEEK_HARNESS_HOME || join(os.homedir(),'.dsh'))
const profile = join(home,'profiles','desktop')
const config = join(profile,'package.json')
const read = f => JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''))
const exists = fs.existsSync
const ensure = p => fs.mkdirSync(p,{recursive:true})
const check = (ok,msg) => { if (!ok) throw Error(msg) }
const src = join(__dirname,name)
const entry = join(path.dirname(process.execPath),'resources','app.asar','dsh','node_modules','@deepseek-ai','dsh-desktop-host','lib','cli.js')
function files(root,dir='') {
  return fs.readdirSync(join(root,dir),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1).flatMap(e=>{
    const rel = dir ? dir+'/'+e.name : e.name
    check(e.isDirectory() || e.isFile(), '遇到外部链接，已停止。'+rel)
    return e.isDirectory() ? files(root,rel) : [rel]
  })
}
function digest(root,paths=files(root)) {
  const hash = createHash('sha256')
  for(const f of paths) {
    const full = join(root,f)
    check(fs.lstatSync(full).isFile(), '安装文件异常 '+f)
    hash.update(f+'\0').update(fs.readFileSync(full)).update('\0')
  }
  return hash.digest('hex')
}
function run(args) {
  const call = spawnSync(process.execPath,['--expose-internals',entry,'plugin','--profile','desktop',...args],{
    cwd:profile,stdio:'inherit',windowsHide:true,env:{...process.env,npm_config_offline:'true',npm_config_ignore_scripts:'true',DSH_HOME:home,ELECTRON_RUN_AS_NODE:'1'}
  })
  check(call.status===0,'DSH 操作未完成，请查看上方提示。若其他插件依赖未缓存，请先修复原有环境。')
}
function main() {
  const op = process.argv[2]
  check(['install','remove'].includes(op),'请从安装或卸载入口启动。')
  check(exists(config),'请先启动一次 DSH 桌面版，完成初始化并完全退出。找不到 '+config)
  check(exists(entry),'找不到桌面版命令工具，请检查 DSH 版本。')
  const old = read(config), bundles=old.dsh?.profile?.bundles
  check(Array.isArray(bundles) && old.name==='dsh-profile-desktop','桌面配置格式异常，未作修改。')
  const pkg = read(join(src,'package.json'))
  check(pkg.name===name && pkg.version==='0.5.1','请解压完整的 0.5.1 压缩包。')
  const payload=['package.json','index.js','client.js','cordis.patch.yml','lib/core.mjs','lib/library.mjs','README.md']
  const root = join(home,skill,'installer')
  const target = join(root,pkg.version+'-'+digest(src,payload).slice(0,12),name)
  const active = join(profile,'node_modules',name)
  const sourceSkill = join(__dirname,skill)
  const dest = join(home,'skills',skill)
  const hasSkill=exists(dest)
  const sameSkill=hasSkill && !fs.lstatSync(dest).isSymbolicLink() && digest(dest)===digest(sourceSkill)
  const remove=op==='remove'
  const registered = !!old.dependencies?.[name]
  if(remove && !registered && !sameSkill && !bundles.includes(name)) return console.log('已处于卸载状态。')
  check(registered || !bundles.includes(name),'发现未完成的旧安装，请先修复原有登记。')
  if(registered && exists(join(active,'package.json')) && !remove){
    const prior=read(join(active,'package.json')).version
    check(!(/^\d+\.\d+\.\d+$/.test(prior) && prior.localeCompare(pkg.version,'en',{numeric:true})>0),'检测到更新版本，已取消降级。')
  }
  ensure(root)
  const backup = fs.mkdtempSync(join(root,'backup-'))
  const saved = ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','cordis.patch.yml']
  for(const file of saved) if(exists(join(profile,file))) fs.copyFileSync(join(profile,file),join(backup,file))
  console.log('配置备份 '+backup)
  const stage=join(backup,'staged')
  if(!remove){
    if(!exists(target)){
      const temp=fs.mkdtempSync(join(root,'payload-'))
      for (const file of payload) {
        ensure(path.dirname(join(temp,file)))
        fs.copyFileSync(join(src,file),join(temp,file))
      }
      ensure(path.dirname(target))
      fs.renameSync(temp,target)
    }
    check(digest(target,payload)===digest(src,payload),'已有安装文件被修改，请保留备份再重试。')
    if(!hasSkill) {
      digest(sourceSkill)
      ensure(path.dirname(dest))
      fs.cpSync(sourceSkill,stage,{recursive:true})
    }
  }
  if(hasSkill && !sameSkill) console.warn('同名技能内容有差异，已保留原文件。')
  const link='link:'+target.replaceAll('\\','/')
  const changed=remove ? registered : old.dependencies?.[name]!==link || !exists(active) ||
    fs.realpathSync(active)!==fs.realpathSync(target) || !bundles.includes(name)
  const oldLink = exists(active) && fs.lstatSync(active).isSymbolicLink() ? fs.realpathSync(active) : null
  try {
    if(changed) run(remove ? ['remove',name] : ['add',link,'--offline','--ignore-scripts'])
    const current=read(config)
    const rest = arr => arr.filter(v=>v!==name)
    check(JSON.stringify(rest(current.dsh.profile.bundles))===JSON.stringify(rest(bundles)),'其他插件登记发生变化。')
    for(const [key,v] of Object.entries(old.dependencies||{})) if(key!==name) check(current.dependencies[key]===v,'其他依赖发生变化。')
    check(current.dsh.profile.bundles.filter(v=>v===name).length===(remove?0:1),'插件注册校验未通过。')
    if(remove) {
      // pnpm hoisted may leave its link behind. Remove only the original junction.
      if(!current.dependencies?.[name] && oldLink && exists(active) &&
        fs.lstatSync(active).isSymbolicLink() && fs.realpathSync(active)===oldLink &&
        read(join(active,'package.json')).name===name) fs.unlinkSync(active)
      check(!current.dependencies?.[name] && !exists(active),'插件仍在加载目录。')
      if(sameSkill) fs.renameSync(dest,join(backup,'skill'))
    } else {
      check(fs.realpathSync(active)===fs.realpathSync(target) && digest(active,payload)===digest(src,payload),'安装文件校验未通过。')
      if(!hasSkill) fs.renameSync(stage,dest)
    }
  } catch(e) {
    if(changed) {
      for(const file of saved) if(exists(join(backup,file))) fs.copyFileSync(join(backup,file),join(profile,file))
      if(exists(active) && fs.lstatSync(active).isSymbolicLink() && fs.realpathSync(active)===target && oldLink!==target) fs.unlinkSync(active)
      if(oldLink && !exists(active)) fs.symlinkSync(oldLink,active,'junction')
      console.warn('已尝试还原配置。请核对备份和插件列表。')
    }
    throw e
  }
  if(remove) console.log('已解除插件登记，个人模板、设置和历史备份已保留。')
  else {
    console.log('下一步副驾 v0.5.1 已注册。重新打开 DSH，在输入框下方查看「模板库」和「协作起草」。')
    console.log(exists(join(home,skill,'config.json'))?'已保留原来的开关和偏好。':'默认开启自动草稿，可能消耗当前模型额度。可在设置中关闭。')
  }
}
try { main() } catch(e) { console.error('操作未完成。'+e.message);process.exitCode=1 }

