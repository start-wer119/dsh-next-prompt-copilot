/**
 * 浏览器端冒烟测试：不依赖真实 React / DOM，只验证
 *   - client.js 能通过 window.__ModuleLoader__ 注册
 *   - factory 返回 { inject, apply }，apply 能往 conversation.composer.dock + settings.section 注册
 *   - 空闲态 / 建议态 / 版本链 + diff / 发送 / Tab 接受 / 设置页
 */
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

let definition = null
const windowListeners = {}
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(def) {
        definition = def
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener(type, fn) {
      ;(windowListeners[type] || (windowListeners[type] = [])).push(fn)
    },
    removeEventListener(type, fn) {
      const list = windowListeners[type]
      if (list) windowListeners[type] = list.filter((f) => f !== fn)
    },
  },
  document: {
    getElementById: () => null,
    createElement: () => ({}),
    head: { appendChild() {} },
    visibilityState: 'visible',
    activeElement: null,
  },
  fetch: async () => ({ ok: true, json: async () => ({ ok: true, config: { enabled: true, autoDraft: true } }) }),
  setTimeout,
  clearTimeout,
  console,
}
sandbox.globalThis = sandbox
vm.runInNewContext(code, sandbox, { filename: 'client.js' })

assert.ok(definition, '应调用 window.__ModuleLoader__.load')
assert.equal(definition.id, 'dsh-next-prompt-copilot')
assert.equal(typeof definition.factory, 'function')

/* ── 极简 hooks 运行时 ── */
let hookStates = []
let hookIdx = 0
let effects = []
let collectEffects = false
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = hookIdx++
    if (!(i in hookStates)) hookStates[i] = typeof init === 'function' ? init() : init
    return [hookStates[i], (v) => (hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v)]
  },
  useEffect(fn) {
    if (collectEffects) effects.push(fn)
  },
  useRef(init) {
    const i = hookIdx++
    if (!(i in hookStates)) hookStates[i] = { current: init }
    return hookStates[i]
  },
}

const plugin = definition.factory((name) => {
  assert.equal(name, 'react')
  return React
})
assert.equal(JSON.stringify(Array.from(plugin.inject)), JSON.stringify(['slots']))
assert.equal(typeof plugin.apply, 'function')

/* ── apply：应注册到 composer dock + settings.section ── */
const registrations = []
const injectedInto = []
const slots = {
  inject(name, fn) {
    injectedInto.push(name)
    fn()
  },
  register(meta, component) {
    registrations.push({ meta, component })
    return () => {}
  },
}
plugin.apply({ get: (key) => (key === 'slots' ? slots : undefined), effect() {} })
assert.deepEqual(injectedInto, ['conversation.composer.dock', 'settings.section'])
const dockReg = registrations.find((r) => r.meta.name === 'conversation.composer.dock')
const settingsReg = registrations.find((r) => r.meta.name === 'settings.section')
assert.ok(dockReg, '应注册 composer dock')
assert.equal(dockReg.meta.id, 'next-prompt-copilot')
assert.equal(typeof dockReg.component, 'function')
assert.ok(settingsReg, '应注册设置页')
assert.equal(settingsReg.meta.id, 'next-prompt-copilot')
assert.equal(typeof settingsReg.meta.label, 'function')
assert.equal(settingsReg.meta.label(), '下一步副驾')

const flatten = (node, out = []) => {
  if (node == null) return out
  if (Array.isArray(node)) {
    node.forEach((n) => flatten(n, out))
    return out
  }
  if (typeof node === 'object') {
    out.push(node)
    flatten(node.children, out)
  } else out.push(node)
  return out
}

const DraftBar = dockReg.component
const SettingsSection = settingsReg.component
const renderBar = (overrides = {}) =>
  DraftBar({
    sessionId: 'session-test',
    inputActions: { setDraft: () => {}, submit: () => {} },
    useInput: (sel) => sel({ draft: '', phase: 'plain' }),
    ...overrides,
  })

/* ── 1. 渲染空闲态 ── */
hookStates = []
hookIdx = 0
const tree = renderBar()
assert.equal(tree.props['data-npc-state'], 'idle')
const texts = flatten(tree).filter((n) => typeof n === 'string')
assert.ok(texts.includes('下一步副驾'), texts.join('|'))
assert.ok(texts.includes('写下一步'), texts.join('|'))
assert.ok(texts.includes('协作起草'), texts.join('|'))
assert.ok(texts.includes('模板库'), texts.join('|'))
const buttons = flatten(tree).filter((n) => n.type === 'button')
const labeled = buttons.filter((b) => b.props['data-npc-btn'] !== undefined)
assert.equal(labeled.length, 3)
assert.equal(labeled[0].props.disabled, false)
assert.equal(typeof labeled[1].props.onClick, 'function')
assert.ok(buttons.some((b) => b.props['data-npc-iconbtn'] !== undefined), '空闲条应有收起按钮')

/* ── 2. 建议态（专业提示词、未填入、展开预览）── */
hookStates = []
hookIdx = 0
const proDraft = '# 角色\n你是造价工程师。\n\n## 目标\n1. 核对门窗工程量'
hookStates[1] = { draft: proDraft, turnEndSeq: 5, variant: 1, inComposer: false, mode: 'pro' }
hookStates[2] = [{ text: proDraft, mode: 'pro', variant: 1, turnEndSeq: 5 }]
hookStates[9] = true // expanded
const proTree = renderBar()
assert.equal(proTree.props['data-npc-wrap'], '')
const proFlat = flatten(proTree)
assert.ok(proFlat.some((n) => n.props && n.props['data-npc-mode'] === 'pro'))
const proTexts = proFlat.filter((n) => typeof n === 'string')
assert.ok(proTexts.includes('专业提示词'), proTexts.join('|'))
assert.ok(proTexts.includes('收起预览') && proTexts.includes('换一版'), proTexts.join('|'))
const pre = proFlat.find((n) => n.type === 'pre')
assert.ok(pre && pre.props['data-npc-pre'] !== undefined, '展开时应渲染完整预览')
assert.equal(pre.children[0], proDraft)

/* ── 3. 版本链 + 逐行 diff ── */
hookStates = []
hookIdx = 0
const v1 = '继续推进，先核对门窗工程量。'
const v2 = '继续推进，先核对门窗工程量。\n补充：量差控制在 1% 以内。'
hookStates[1] = { draft: v2, turnEndSeq: 5, variant: 2, inComposer: false, mode: 'quick' }
hookStates[2] = [
  { text: v1, mode: 'quick', variant: 1, turnEndSeq: 5 },
  { text: v2, mode: 'quick', variant: 2, turnEndSeq: 5 },
]
hookStates[3] = 1 // verIdx
hookStates[4] = true // showDiff
const verTree = renderBar()
const verFlat = flatten(verTree)
const verPills = verFlat.filter((n) => n.props && n.props['data-npc-ver'] !== undefined)
assert.equal(verPills.length, 2, '应渲染 v1 / v2 版本胶囊')
assert.equal(verPills[1].props['data-active'], '', '当前版本应高亮')
assert.ok(verFlat.some((n) => n.props && n.props['data-npc-diff'] !== undefined), '应渲染 diff 面板')
const diffLines = verFlat.filter((n) => n.props && n.props['data-npc-diff-line'] !== undefined)
assert.ok(diffLines.some((n) => n.props['data-kind'] === 'same' && String(n.children[0]).includes('先核对门窗工程量')))
assert.ok(diffLines.some((n) => n.props['data-kind'] === 'add' && String(n.children[0]).startsWith('+ 补充：量差')))
assert.ok(verFlat.some((n) => n.type === 'button' && n.children.includes('收起对比')), '应可收起对比')

/* ── 4. 已填入且未修改：出现「发送」按钮并调用 inputActions.submit ── */
hookStates = []
hookIdx = 0
let submitted = 0
hookStates[1] = { draft: v1, turnEndSeq: 5, variant: 1, inComposer: true, mode: 'quick' }
hookStates[2] = [{ text: v1, mode: 'quick', variant: 1, turnEndSeq: 5 }]
const filledTree = renderBar({
  inputActions: { setDraft: () => {}, submit: () => submitted++ },
  useInput: (sel) => sel({ draft: v1, phase: 'plain' }),
})
const sendBtn = flatten(filledTree).find((n) => n.type === 'button' && n.children.includes('发送'))
assert.ok(sendBtn, '已填入且未改动时应显示发送按钮')
assert.equal(sendBtn.props['data-primary'], '')
sendBtn.props.onClick()
assert.equal(submitted, 1, '点击发送应调用 inputActions.submit()')

/* ── 5. Tab 接受建议（输入框聚焦且为空、建议尚未填入）── */
hookStates = []
hookIdx = 0
effects = []
collectEffects = true
let setDraftCalls = []
const tabSug = { draft: '把导出的表格按月份汇总', turnEndSeq: 7, variant: 1, inComposer: false, mode: 'quick' }
hookStates[1] = tabSug
hookStates[2] = [{ text: tabSug.draft, mode: 'quick', variant: 1, turnEndSeq: 7 }]
sandbox.document.activeElement = { tagName: 'TEXTAREA' }
renderBar({
  inputActions: { setDraft: (t) => setDraftCalls.push(t), submit: () => {} },
  useInput: (sel) => sel({ draft: '', phase: 'plain' }),
})
const tabCleanups = []
for (const fn of effects) {
  const cleanup = fn()
  if (typeof cleanup === 'function') tabCleanups.push(cleanup)
}
collectEffects = false
const keydownHandlers = windowListeners.keydown || []
assert.ok(keydownHandlers.length >= 1, '应注册 keydown 监听')
let prevented = false
for (const fn of keydownHandlers) {
  fn({ key: 'Tab', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, preventDefault: () => (prevented = true) })
}
assert.equal(prevented, true, 'Tab 接受建议时应 preventDefault')
assert.deepEqual(setDraftCalls, [tabSug.draft], 'Tab 应把建议填入输入框')
for (const cleanup of tabCleanups) cleanup()

/* ── 6. 关闭总开关时不渲染 ── */
hookStates = []
hookIdx = 0
hookStates[0] = { enabled: false, autoDraft: false, loaded: true }
assert.equal(renderBar(), null)

/* ── 7. 收起态 ── */
hookStates = []
hookIdx = 0
hookStates[10] = true // collapsed
const collapsedTree = renderBar()
assert.equal(collapsedTree.props['data-npc-state'], 'collapsed')
assert.ok(flatten(collapsedTree).some((n) => n.props && n.props['data-npc-pill'] !== undefined))

/* ── 8. 设置页 ── */
hookStates = []
hookIdx = 0
hookStates[0] = { enabled: true, autoDraft: true, style: '简短直接', modes: ['quick', 'pro', 'template'] }
hookStates[1] = '简短直接'
const settingsTree = SettingsSection()
const settingsTexts = flatten(settingsTree).filter((n) => typeof n === 'string')
assert.ok(settingsTexts.includes('启用「下一步副驾」'), settingsTexts.join('|'))
assert.ok(settingsTexts.includes('自动生成草稿'), settingsTexts.join('|'))
assert.ok(settingsTexts.includes('风格要求（可选）'), settingsTexts.join('|'))
assert.ok(settingsTexts.some((t) => t.includes('config.json')), '应说明配置文件位置')
const toggles = flatten(settingsTree).filter((n) => n.type && typeof n.type === 'function')
assert.equal(toggles.length, 2, '设置页应有 2 个开关')

console.log('✓ client.js 注册 / 槽位 / 空闲态 / 建议态 / 版本链 + diff / 发送 / Tab / 设置页 冒烟测试通过')
