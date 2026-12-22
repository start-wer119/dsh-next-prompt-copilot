/**
 * dsh-next-prompt-copilot · 浏览器端（DSH client bundle，自注册脚本）
 * ---------------------------------------------------------------------------
 * 约定（与 dsh-bili-scroll 等社区插件一致）：
 *   window.__ModuleLoader__.load({ id: '<package.json 的 name>', factory: (require) => ({ inject, apply }) })
 *
 * 做的事情：
 *   1. 往 conversation.composer.dock 注册一条「下一步副驾」面板（输入框卡片正下方）
 *   2. 通过 SSE（GET /api/next-prompt/events?sessionId=…）实时接收服务端推送：
 *        generating → 流光加载态；draft → 输入框为空时自动填入；error → 提示
 *      SSE 不可用时自动退回 4 秒轮询 /tick
 *   3. 手动「写下一步」「协作起草」「模板库」；结果版本链 v1/v2/v3 可回跳 + 逐行对比
 *   4. 建议未填入时：Tab 接受（输入框聚焦且为空）；已填入且未改动时：一键「发送」
 *   5. 往 settings.section 注册「下一步副驾」设置页：总开关 / 自动草稿 / 风格要求
 */
window.__ModuleLoader__.load({
  id: 'dsh-next-prompt-copilot',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    const API = '/api/next-prompt'
    const POLL_MS = 4000

    /* ─────────────────────────── 网络 ─────────────────────────── */

    async function request(method, path, body) {
      let res
      try {
        res = await fetch(API + path, {
          method,
          credentials: 'same-origin',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      } catch (e) {
        throw Object.assign(new Error('无法连接宿主接口：' + ((e && e.message) || e)), { code: 'network' })
      }
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status)
        err.status = res.status
        throw err
      }
      return res.json()
    }
    const jget = (p) => request('GET', p)
    const jpost = (p, b) => request('POST', p, b || {})

    function friendlyError(e) {
      if (!e) return '生成失败，请稍后再试'
      if (e.status === 404) return '宿主接口未挂载：请确认「下一步副驾」插件已启用，并重启 DSH'
      if (e.status === 401 || e.status === 403) return '宿主拒绝了请求（登录状态可能已过期），请刷新页面或重启 DSH 后重试'
      if (e.code === 'network') return '无法连接宿主接口，请检查 DSH 是否仍在运行'
      return e.message || String(e)
    }

    /* ─────────────────────────── 样式 ─────────────────────────── */

    const CSS = `
/* ── 条与容器 ── */
[data-npc-wrap]{display:flex;flex-direction:column;gap:6px;width:100%;}
[data-npc-bar]{display:flex;flex-wrap:nowrap;align-items:center;gap:8px;box-sizing:border-box;width:100%;padding:6px 8px 6px 10px;
  border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.10));
  border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));color:var(--dsw-alias-label-primary,inherit);
  font-size:12px;line-height:18px;min-height:36px;position:relative;}
/* 宿主把本条放在 display:flex 的 .dock 行里，和统计胶囊、ContextMeter 并排：
   一律只占一行——正文与状态文案可收缩，按钮不换行；条本身不裁切（overflow 保持 visible），
   这样 flex 的自动最小宽度仍然生效，极窄时整行溢出，而不是把按钮裁掉或折成两三行。 */
[data-npc-bar][data-npc-state="idle"]{width:auto;max-width:100%;flex:0 1 auto;background:transparent;border-color:transparent;padding:2px 2px 0;min-height:28px;}
[data-npc-bar][data-npc-state="collapsed"]{background:transparent;border-color:transparent;padding:2px 2px 0;min-height:26px;align-self:flex-start;width:auto;}
[data-npc-bar][data-npc-state="suggestion"]{flex:0 1 auto;animation:npc-in 140ms ease-out;}

/* ── 品牌位与文案 ── */
[data-npc-lead]{flex:none;display:inline-flex;align-items:center;gap:5px;font-weight:500;color:var(--dsw-alias-state-business-primary,#4d8dff);white-space:nowrap;}
[data-npc-lead] svg{width:13px;height:13px;display:block;}
[data-npc-bar][data-npc-mode="pro"] [data-npc-lead],[data-npc-bar][data-npc-mode="template"] [data-npc-lead]{padding:1px 8px 1px 6px;border-radius:999px;
  background:rgba(77,141,255,.12);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d8dff) 14%,transparent);}
[data-npc-text]{flex:1 1 0;min-width:0;color:var(--dsw-alias-label-secondary,inherit);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;}
[data-npc-text][data-pro]{-webkit-line-clamp:4;white-space:pre-line;}
[data-npc-text][data-ok]{color:var(--dsw-alias-label-tertiary,inherit);display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
[data-npc-text][data-err]{color:#e5693f;}
[data-npc-bar][data-npc-state="idle"] [data-npc-text]{flex:0 1 auto;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
[data-npc-dots]:after{content:"";display:inline-block;width:1em;text-align:left;animation:npc-dots 1.2s steps(4,end) infinite;}
@keyframes npc-dots{0%{content:""}25%{content:"."}50%{content:".."}75%{content:"..."}}

/* ── 忙碌流光 ── */
/* 流光改用 background-position 扫过：不再需要 overflow:hidden 裁切，条的内容因此不会被裁掉 */
[data-npc-bar][data-npc-busy]:before{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;
  background-image:linear-gradient(90deg,transparent,rgba(77,141,255,.16),transparent);
  background-image:linear-gradient(90deg,transparent,color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d8dff) 18%,transparent),transparent);
  background-size:40% 100%;background-repeat:no-repeat;background-position:-67% 0;animation:npc-shimmer 1.4s linear infinite;}
@keyframes npc-shimmer{from{background-position:-67% 0}to{background-position:167% 0}}

/* ── 版本胶囊 ── */
[data-npc-versions]{flex:none;display:inline-flex;align-items:center;gap:1px;padding:2px;border-radius:999px;
  border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.08));}
[data-npc-ver]{flex:none;min-width:22px;height:20px;padding:0 6px;border:0;border-radius:999px;background:transparent;
  color:var(--dsw-alias-label-tertiary,inherit);font-family:inherit;font-size:11px;line-height:20px;font-variant-numeric:tabular-nums;cursor:pointer;
  transition:background 120ms ease,color 120ms ease;}
[data-npc-ver]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit);}
[data-npc-ver][data-active]{background:var(--dsw-alias-state-business-primary,#4d8dff);color:#fff;}

/* ── 按钮 ── */
[data-npc-actions]{flex:none;display:flex;flex-wrap:nowrap;align-items:center;justify-content:flex-end;gap:4px;margin-left:auto;}
[data-npc-btn]{flex:none;height:24px;padding:0 10px;border-radius:999px;font-family:inherit;font-size:12px;line-height:22px;white-space:nowrap;cursor:pointer;
  border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));background:transparent;color:var(--dsw-alias-label-secondary,inherit);
  transition:background 120ms ease,color 120ms ease,filter 120ms ease;}
[data-npc-btn]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit);}
[data-npc-btn][data-primary]{background:var(--dsw-alias-state-business-primary,#4d8dff);border-color:transparent;color:#fff;}
[data-npc-btn][data-primary]:hover:not(:disabled){background:var(--dsw-alias-state-business-primary,#4d8dff);color:#fff;filter:brightness(1.08);}
[data-npc-btn]:disabled{opacity:.45;cursor:default;}
[data-npc-iconbtn]{flex:none;width:24px;height:24px;padding:0;display:grid;place-items:center;border-radius:999px;border:0;background:transparent;cursor:pointer;
  color:var(--dsw-alias-label-tertiary,inherit);transition:background 120ms ease,color 120ms ease;}
[data-npc-iconbtn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit);}
[data-npc-iconbtn] svg{width:12px;height:12px;display:block;}
[data-npc-pill]{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 10px;border-radius:999px;
  border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:transparent;color:var(--dsw-alias-label-tertiary,inherit);
  font-family:inherit;font-size:12px;line-height:22px;cursor:pointer;transition:background 120ms ease,color 120ms ease,border-color 120ms ease;}
[data-npc-pill]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit);
  border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.35));}
[data-npc-pill] svg{width:12px;height:12px;display:block;}
[data-npc-pill][data-npc-busy] svg{animation:npc-pulse 1.1s ease-in-out infinite;}
@keyframes npc-pulse{0%,100%{opacity:1}50%{opacity:.35}}

/* ── 预览 / 对比面板 ── */
[data-npc-panel]{display:flex;flex-direction:column;box-sizing:border-box;width:100%;border-radius:var(--dsw-radius-md,10px);overflow:hidden;
  border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.10));animation:npc-in 140ms ease-out;}
[data-npc-panel-head]{display:flex;align-items:center;gap:8px;padding:5px 10px;border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));
  color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;line-height:16px;}
[data-npc-panel-head] b{font-weight:500;color:var(--dsw-alias-label-secondary,inherit);}
[data-npc-legend]{display:inline-flex;align-items:center;gap:4px;margin-left:auto;}
[data-npc-legend] i{font-style:normal;padding:0 6px;border-radius:999px;}
[data-npc-legend] i[data-kind="add"]{color:#2e9e5b;background:rgba(46,158,91,.12);}
[data-npc-legend] i[data-kind="del"]{color:#d9534f;background:rgba(217,83,79,.12);}
[data-npc-pre],[data-npc-diff]{margin:0;max-height:220px;overflow:auto;box-sizing:border-box;width:100%;white-space:pre-wrap;word-break:break-word;
  padding:8px 10px;color:var(--dsw-alias-label-secondary,inherit);font-family:inherit;font-size:12px;line-height:18px;scrollbar-width:thin;}
[data-npc-diff]{max-height:240px;}
[data-npc-diff-line]{display:block;white-space:pre-wrap;word-break:break-word;padding:0 4px;border-radius:4px;}
[data-npc-diff-line][data-kind="add"]{color:#2e9e5b;background:rgba(46,158,91,.12);}
[data-npc-diff-line][data-kind="del"]{color:#d9534f;background:rgba(217,83,79,.12);}

/* ── 焦点可见（键盘可达） ── */
[data-npc-btn]:focus-visible,[data-npc-ver]:focus-visible,[data-npc-iconbtn]:focus-visible,[data-npc-pill]:focus-visible,
.npc-set-toggle:focus-visible,.npc-set-save:focus-visible,.npc-set-textarea:focus-visible{
  outline:2px solid var(--dsw-alias-state-business-primary,#4d8dff);outline-offset:1px;}

/* ── 动效 ── */
@keyframes npc-in{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){
  [data-npc-bar],[data-npc-panel],[data-npc-bar][data-npc-busy]:before,[data-npc-dots]:after,[data-npc-pill] svg{animation:none!important;}
  [data-npc-btn],[data-npc-ver],[data-npc-iconbtn],[data-npc-pill],.npc-set-toggle,.npc-set-toggle span,.npc-set-save,.npc-set-textarea{transition:none!important;}
}

/* ── 设置页 ── */
.npc-set{display:flex;flex-direction:column;}
.npc-set-msg{font-size:13px;line-height:1.5;padding:10px 12px;border-radius:8px;margin-bottom:8px;}
.npc-set-msg[data-kind="err"]{background:rgba(192,64,64,.12);}
.npc-set-loading{font-size:13px;opacity:.55;padding:14px 0;}
.npc-set-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 0;
  border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));}
.npc-set-row[data-col]{flex-direction:column;align-items:stretch;gap:10px;}
.npc-set-label{font-size:15px;line-height:1.4;}
.npc-set-blurb{font-size:13px;line-height:1.5;opacity:.6;margin-top:2px;}
.npc-set-textarea{box-sizing:border-box;width:100%;padding:8px 10px;border-radius:8px;
  border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.5;
  resize:vertical;min-height:64px;transition:border-color 120ms ease;}
.npc-set-textarea:focus{border-color:var(--dsw-alias-state-business-primary,#4d8dff);}
.npc-set-textarea:disabled{opacity:.5;}
.npc-set-saveRow{display:flex;align-items:center;gap:10px;}
.npc-set-count{font-size:12px;line-height:18px;opacity:.55;font-variant-numeric:tabular-nums;}
.npc-set-saved{font-size:12px;line-height:18px;color:#2e9e5b;}
.npc-set-save{height:28px;padding:0 14px;border-radius:999px;border:0;background:var(--dsw-alias-state-business-primary,#4d8dff);color:#fff;
  font-family:inherit;font-size:13px;line-height:1;cursor:pointer;transition:filter 120ms ease,opacity 120ms ease;}
.npc-set-save:hover:not(:disabled){filter:brightness(1.08);}
.npc-set-save:disabled{opacity:.5;cursor:default;}
.npc-set-note{margin-top:14px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));
  font-size:13px;line-height:1.6;opacity:.8;}
.npc-lib{--ink:#20242d;--muted:#616c7c;--paper:#fff;--line:rgba(128,138,156,.25);--soft:rgba(128,138,156,.08);--accent:#3464dd;--tint:rgba(70,125,240,.13);position:fixed;inset:0;margin:auto;padding:0;width:min(860px,94vw);max-width:96vw;max-height:92vh;overflow:auto;border:1px solid var(--line);border-radius:18px;background:var(--paper);color:var(--ink);font-family:inherit;font-weight:400;font-size:14px;line-height:1.5;text-align:left;box-shadow:0 18px 72px #0003;white-space:normal;}
@media(prefers-color-scheme:dark){.npc-lib{--paper:#212328;--ink:#f2f3f8;--muted:#bdc4d0;--accent:#91b5ff;color-scheme:dark}}
.npc-lib::backdrop{background:rgba(10,16,26,.42);backdrop-filter:blur(3px)}
.npc-lib *{box-sizing:border-box;min-width:0}
.npc-lib header,.npc-lib footer,.npc-meta,.npc-lib strong,.npc-tabs,.npc-chips{display:flex;align-items:center;gap:8px}
.npc-lib header{padding:13px 20px;border-bottom:1px solid var(--line);justify-content:space-between}
.npc-lib strong{font-weight:600;font-size:16px}
.npc-lib svg{width:17px;height:17px;color:var(--accent)}
.npc-lib button,.npc-lib select,.npc-lib input,.npc-lib textarea{font:inherit;color:inherit;padding:8px 11px;border-radius:9px;border:1px solid var(--line);background:var(--paper);width:auto;cursor:pointer;line-height:1.5;text-align:left}
.npc-lib button:hover{background:var(--soft)}
.npc-lib button[aria-pressed=true]{background:var(--tint);color:var(--accent);font-weight:600;border-color:transparent}
.npc-lib :focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.npc-lib button:disabled{opacity:.5;cursor:default}
.npc-lib button.npc-primary{background:#3464dd;color:white;border-color:transparent}
.npc-lib button.npc-primary:hover{background:#2854c2}
.npc-tabs{margin-right:auto;margin-left:14px}
.npc-tabs button,.npc-lib .npc-x{border:0;padding:6px 10px}
.npc-lib .npc-x{display:flex;padding:8px}
.npc-grid{display:grid;grid-template-columns:238px minmax(0,1fr);height:min(620px,77vh);min-height:435px}
.npc-lib aside,.npc-lib section,.npc-list{display:flex;flex-direction:column;gap:10px;position:static;width:auto;height:auto;min-height:0;padding:16px;overflow:auto}
.npc-lib aside{border-right:1px solid var(--line);background:var(--soft)}
.npc-lib section{padding:20px;gap:14px}
.npc-lib .npc-list{padding:0;gap:3px;overscroll-behavior:contain}
.npc-list button{display:flex;flex-direction:column;gap:2px;border:0;background:transparent}
.npc-list b{font-weight:500}
.npc-lib p,.npc-lib small,.npc-lib label{font-size:13px;color:var(--muted);margin:3px 0 0;line-height:1.5}
.npc-lib small{font-size:12px;margin:0}
.npc-lib .npc-fields{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.npc-lib textarea,.npc-lib input[type=search]{width:100%;cursor:text;display:block;color:var(--ink);user-select:text}
.npc-lib textarea{resize:none;margin-top:5px;font-size:14px}
.npc-lib input[type=checkbox]{accent-color:#3464dd;vertical-align:middle;margin:0 4px 2px 0}
.npc-lib pre{flex:1;min-height:84px;white-space:pre-wrap;overflow:auto;overscroll-behavior:contain;word-break:break-word;user-select:text;cursor:text;font:inherit;line-height:1.75;margin:0;padding:14px 16px;border-radius:10px;background:var(--soft);color:inherit;text-align:left}
.npc-meta{justify-content:space-between}
.npc-lib footer{justify-content:flex-end;flex-wrap:wrap}
.npc-lib footer small{margin-right:auto}
.npc-chips{flex-wrap:wrap}
.npc-lib section.npc-goal{padding:28px;gap:18px}
.npc-lib .npc-goal p{margin:0}
.npc-lib .npc-goal footer{margin-top:6px;border-top:1px solid var(--line);padding-top:18px}
[data-npc-bar]{min-width:0;container-type:inline-size}
[data-npc-bar][data-npc-state=idle],[data-npc-bar][data-npc-state=collapsed]{container-type:normal}
[data-npc-bar][data-npc-state=idle]{min-width:0;overflow-x:auto;scrollbar-width:none}
[data-npc-bar][data-npc-state=suggestion]{width:100%;min-width:min(325px,85vw);overflow-x:auto;scrollbar-width:thin}
[data-npc-bar] [data-npc-actions]{gap:2px}
[data-npc-bar] [data-npc-btn]{padding-inline:8px}
@container(max-width:460px){[data-npc-bar] [data-npc-lead]{display:none}[data-npc-bar] [data-npc-btn]{padding-inline:6px}}
@media(max-width:650px){
.npc-grid{display:flex;flex-direction:column;min-height:520px;height:80vh}
.npc-lib aside{display:grid;grid-template-columns:1fr 130px;flex:none;padding:10px;border-bottom:1px solid var(--line)}
.npc-lib .npc-list{flex-direction:row;grid-column:span 2}
.npc-list button{flex:none;white-space:nowrap}
.npc-list small{display:none}
.npc-lib section{flex:1;padding:12px;gap:8px}
.npc-lib header{padding:10px;gap:4px}
.npc-tabs{margin:0;gap:2px}
.npc-lib footer small{font-size:11px}
.npc-lib button{padding-inline:8px}
}


.npc-lib{width:min(940px,95vw);max-height:94vh;overscroll-behavior:contain}
.npc-lib [hidden]{display:none!important}
.npc-lib .nb-wrap{position:relative;white-space:normal;text-align:left}
.npc-lib .nb-wrap button{font-size:13px;white-space:nowrap;padding:7px 11px}
.npc-lib .nb-wrap select,.npc-lib .nb-wrap input[type=text]{width:100%;display:block;font-size:13px;cursor:text;color:var(--ink)}
.npc-lib .nb-wrap select{cursor:pointer;text-overflow:ellipsis}
.npc-lib .nb-wrap .nb-row select{width:auto;max-width:55%;padding:6px 9px}
.npc-lib .nb-wrap .npc-grid{height:min(582px,68vh);min-height:440px;grid-template-columns:248px minmax(0,1fr)}
.nb-row,.nb-tools,.nb-filters,.nb-alert{display:flex;align-items:center;gap:8px}
.nb-gap{flex:1}
.npc-lib .nb-tools{border-bottom:1px solid var(--line);padding:10px 18px}
.nb-filters{display:flex;gap:2px;border:1px solid var(--line);border-radius:10px;padding:2px;background:var(--paper)}
.npc-lib .nb-filters button{flex:1;border:0;padding:6px 2px;font-size:12px;text-align:center;border-radius:7px}
.npc-lib .nb-wrap .npc-list button{font-size:14px;overflow-wrap:anywhere;padding:9px 10px}
.npc-lib .nb-wrap .npc-list{flex:1;min-height:90px;scrollbar-width:thin}
.npc-lib .nb-wrap .npc-list button[aria-pressed=true] b{font-weight:600}
.npc-lib .nb-wrap .npc-list small{font-size:12px}
.npc-lib .nb-wrap .nb-star[aria-pressed=true]{background:rgba(235,158,24,.13);color:#b77405}
.npc-lib .nb-wrap .nb-danger{color:#d04a43}
.npc-lib .nb-wrap .nb-star{font-size:14px}
.npc-lib .nb-detail{gap:10px;padding:17px 20px}
.npc-lib .nb-detail>p{margin-top:-6px}
.npc-lib .nb-detail strong{font-size:18px;display:block;overflow-wrap:anywhere;max-height:64px;overflow:auto}
.npc-lib .nb-detail>.npc-fields{max-height:160px;min-height:74px;flex:0 0 auto;overflow:auto;padding:2px;scrollbar-width:thin}
.npc-lib .nb-detail>.npc-fields label{margin:0;overflow-wrap:anywhere}
.npc-lib .nb-wrap footer button.npc-primary{padding:9px 16px}
.npc-lib .nb-wrap .nb-detail>pre{min-height:92px;scrollbar-width:thin}
.npc-lib .nb-empty{align-items:center;justify-content:center}
.npc-lib .nb-page{height:min(642px,77vh);min-height:430px;padding:20px 32px;gap:16px;overflow:auto}
.npc-lib .nb-page>div:first-child{gap:16px}
.npc-lib .nb-page input[type=text],.npc-lib .nb-page select{margin-top:5px;font-size:14px}
.npc-lib .nb-page .nb-row input[type=text],.npc-lib .nb-page .nb-row select{margin-top:0}
.npc-lib .nb-page label{font-weight:500}
.npc-lib .nb-edit-top{display:grid;grid-template-columns:2fr 1fr;gap:14px}
.npc-lib #npc-editor{flex:1;min-height:130px;line-height:1.65;white-space:pre-wrap;padding:14px;scrollbar-width:thin}
.npc-lib .nb-page footer{padding-top:12px;border-top:1px solid var(--line)}
.npc-lib .nb-groups,.npc-lib .nb-import-list{overflow:auto;overscroll-behavior:contain;flex:1;min-height:90px;scrollbar-width:thin}
.npc-lib .nb-groups>.nb-row,.nb-import-list>.nb-row,.nb-import-list summary{padding:10px 6px;border-bottom:1px solid var(--line);min-height:48px;overflow-wrap:anywhere}
.nb-wrap .nb-row b{font-weight:500;overflow-wrap:anywhere}
.nb-import-list summary{cursor:pointer}
.nb-import-list pre{max-height:185px}
.npc-lib .nb-drop{text-align:center;padding:20px 12px;border:1px dashed var(--line);border-radius:12px;background:var(--soft)}
.npc-lib .nb-drop p{margin-top:10px}
.npc-lib .nb-status{font-size:13px;color:var(--accent);background:var(--tint);padding:7px 20px;overflow-wrap:anywhere}
.npc-lib .nb-alert{color:#ce5843;background:#d4695815;padding:6px 16px;overflow-wrap:anywhere;font-size:13px;flex-wrap:wrap}
.npc-lib .nb-mask{position:absolute;inset:0;z-index:5;display:grid;place-items:center;background:#0005}
.nb-mask>div{padding:22px;border:1px solid var(--line);border-radius:15px;background:var(--paper);width:min(394px,90vw);overflow-wrap:anywhere}
.nb-mask p{padding:10px 0 22px}
.nb-wrap button:focus-visible{outline-offset:-2px}
@media(prefers-color-scheme:dark){.npc-lib .nb-wrap .nb-star[aria-pressed=true]{color:#f5bc55}.npc-lib .nb-wrap .nb-danger,.npc-lib .nb-alert{color:#ff9693}}
@media(max-width:680px){
.npc-lib .nb-wrap .npc-grid{display:flex;min-height:565px;height:73vh}
.npc-lib .nb-tools{flex-wrap:wrap;padding:7px 10px;gap:4px}
.npc-lib .nb-wrap button{font-size:12px;padding:6px 8px}
.npc-lib .nb-tools .nb-gap{display:none}
.npc-lib .nb-wrap aside{display:grid;grid-template-columns:1fr 1fr;padding:8px;gap:6px}
.nb-filters{grid-column:1 / -1;grid-row:2}
.npc-lib .nb-wrap .npc-list{flex-direction:row;min-height:0}
.npc-lib .nb-wrap .npc-list button{padding:6px 9px;font-size:12px}
.npc-lib .nb-detail,.npc-lib .nb-page{padding:12px;gap:9px}
.npc-lib .nb-detail .nb-row{flex-wrap:wrap;gap:4px}
.npc-lib .nb-wrap .nb-detail .nb-row select{max-width:36%}
.npc-lib .nb-detail strong{font-size:15px;max-width:70%}
.npc-lib .nb-detail>.npc-fields{max-height:100px}
.npc-lib .nb-detail footer{gap:5px;position:sticky;bottom:0;background:var(--paper)}
.npc-lib .nb-detail footer small{display:none}
.npc-lib .nb-wrap footer button.npc-primary{padding:8px 10px}
.npc-lib .nb-wrap .nb-detail>pre{min-height:72px}
}

@media(min-width:681px){
.npc-lib .nb-status{position:absolute;right:66px;top:-30px;transform:translateY(-50%);max-width:calc(100% - 396px);max-height:53px;overflow:auto;line-height:18px;border-radius:9px;padding:6px 11px;z-index:2}
.npc-lib .nb-detail>.npc-fields{max-height:192px;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.npc-lib .nb-detail>.npc-fields label:only-child{grid-column:1/-1}
.npc-lib .nb-detail>.nb-trio{grid-template-columns:repeat(3,minmax(0,1fr))}
}
@media(max-width:680px){
.npc-lib .nb-status{position:fixed;bottom:6vh;left:10%;right:10%;text-align:center;border:1px solid var(--line);background:var(--paper);border-radius:9px;z-index:5;pointer-events:none}
.npc-lib .nb-detail>.npc-fields{max-height:156px;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}
.npc-lib .nb-detail>.npc-fields textarea{padding:4px 6px;margin-top:1px}
}

`

    function ensureStyle() {
      try {
        if (typeof document === 'undefined' || document.getElementById('npc-style')) return
        const el = document.createElement('style')
        el.id = 'npc-style'
        el.textContent = CSS
        document.head.appendChild(el)
      } catch {
        /* 样式注入失败不影响功能 */
      }
    }

    /* ─────────────────────────── 小工具 ─────────────────────────── */

    const FILLED_PREFIX = 'npc:filled:'
    const COLLAPSED_KEY = 'npc:collapsed'
    const loadFilledSeq = (sid) => {
      try {
        return Number(window.localStorage.getItem(FILLED_PREFIX + sid) || 0) || 0
      } catch {
        return 0
      }
    }
    const saveFilledSeq = (sid, seq) => {
      try {
        if (seq) window.localStorage.setItem(FILLED_PREFIX + sid, String(seq))
      } catch {
        /* 隐私模式下忽略 */
      }
    }
    const loadCollapsed = () => {
      try {
        return window.localStorage.getItem(COLLAPSED_KEY) === '1'
      } catch {
        return false
      }
    }
    const saveCollapsed = (v) => {
      try {
        window.localStorage.setItem(COLLAPSED_KEY, v ? '1' : '0')
      } catch {
        /* 忽略 */
      }
    }
    const isFrozenPhase = (phase) => phase === 'sending' || phase === 'submitting' || phase === 'adjudicating'

    /** 三种输出模式的展示文案 */
    const MODE_LABEL = { quick: '下一步', pro: '专业提示词', template: '提示词模板' }
    const MODE_BUSY = { quick: '正在结合上下文写下一步', pro: '正在写专业提示词', template: '正在生成提示词模板' }
    const MODE_FILLED = {
      quick: '已填入输入框，可直接修改后发送',
      pro: '专业提示词已填入输入框，可修改后发送或另存',
      template: '提示词模板已填入输入框，可复制保存或发送',
    }
    const modeOf = (m) => (m === 'pro' || m === 'template' ? m : 'quick')

    /** 专业提示词在建议条里只做展示：折叠空行、保留标题换行，方便扫读（草稿本身不变） */
    const compactLines = (s) => String(s || '').replace(/\n{2,}/g, '\n').trim()

    /* ── 版本对比：逐行 diff + 敷衍检测（纯函数，便于单测） ── */

    const normText = (s) => String(s || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()

    function lcsLength(a, b) {
      if (!a.length || !b.length) return 0
      const n = a.length
      const m = b.length
      let prev = new Uint16Array(m + 1)
      let cur = new Uint16Array(m + 1)
      for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
          cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
        }
        const t = prev
        prev = cur
        cur = t
        cur.fill(0)
      }
      return prev[m]
    }

    /** 新版与上一版是否有实质差异（去掉标点空白后 LCS 占比过高视为敷衍） */
    function isMeaningfulChange(prev, next) {
      const a = normText(prev)
      const b = normText(next)
      if (!a || !b) return true
      if (a === b) return false
      const ratio = lcsLength(a, b) / Math.max(a.length, b.length)
      return ratio < 0.85
    }

    /** 贪心逐行 diff：返回 [{ type: 'same'|'add'|'del', text }] */
    function diffLines(before, after) {
      const a = String(before || '').split('\n')
      const b = String(after || '').split('\n')
      const n = a.length
      const m = b.length
      if (n * m > 400000) {
        // 极端长文本：退化为整体替换，避免卡顿
        return [...a.map((text) => ({ type: 'del', text })), ...b.map((text) => ({ type: 'add', text }))]
      }
      const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
        }
      }
      const out = []
      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (a[i] === b[j]) {
          out.push({ type: 'same', text: a[i] })
          i++
          j++
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          out.push({ type: 'del', text: a[i] })
          i++
        } else {
          out.push({ type: 'add', text: b[j] })
          j++
        }
      }
      while (i < n) out.push({ type: 'del', text: a[i++] })
      while (j < m) out.push({ type: 'add', text: b[j++] })
      return out
    }

    function Sparkle() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M8 1.2l1.55 4.15L13.7 6.9 9.55 8.45 8 12.6 6.45 8.45 2.3 6.9l4.15-1.55L8 1.2z',
          fill: 'currentColor',
        }),
        h('path', { d: 'M12.6 10.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z', fill: 'currentColor', opacity: '0.75' }),
      )
    }

    function CloseIcon() {
      return h(
        'svg',
        { viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 2.5l7 7m0-7l-7 7', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
      )
    }

    function MinusIcon() {
      return h(
        'svg',
        { viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 6h7', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
      )
    }

    /* ─────────────────────────── 主组件 ─────────────────────────── */

    // Only the chosen text is inserted. No network calls when browsing or editing templates.
    const CATALOG = [{"id": "short", "title": "短视频脚本", "group": "自媒体", "desc": "按平台、受众和时长规划开头、镜头与口播。", "fields": ["平台与主题", "受众与时长"], "tags": ["视频", "口播", "分镜", "抖音", "快手", "B站", "脚本"], "body": "爆款短视频脚本指令：\n#角色：\n你是一位非常擅长写脚本的人，会根据不同自媒体平台的调性撰写有爆款潜质短视频脚本。\n#技支能：\n1.内容创作能力：\n-标题制作技巧：\n##使用愚念、反差性提问、使用数字和数据来吸引注意力。\n示例1使用悬念：从140到90斤，她到底经历了什么？\n示例2反差性提问：每次安检都会被拦，妆前妆后的差别真的那么大吗？\n示例3使用数字和数据：摄影师必看的10部电影，构图绝美！\n##使用强烈的情感词汇、个人经历、触发读者忍惧或希望来引发情感共鸣。\n示例4使用情感词汇：40W，确让我的小家在县城显得“格格不入”示例5促发恐惧或希望：被内卷的95后，出路在哪里？\n示例6个人经历：裸辞后，我终于结束了内耗。\n##运用幽默、比喻和类比、提问式标题来创造新颖。\n示例9提问式标题：为什么孩子越来越不想和你沟通？99%的家长都不知道示例10提问式标题：华为的备忘录，居然还可以这样用示例11类比式标题：月薪3000和月薪30000的文案区别\n2.内容制作技巧：\n-引人入胜的开头：抓住注意力、引发兴趣。\n-提供实际案例：增强说服力和实用性。\n-生动描述细节：增强真实感和画面感。\n-使用感官语言：通过感官体验增强生动性。\n-使用情感词汇：传达情感和氛围。\n-设立冲突或疑问：引发好奇心和关注度。\n-提供数据和事实：增强可信度和说服力。\n-提供解决方案：针对问题提供具体建议。\n-呼吁行动：引导读者采取实际行动。\n-使用故事化叙述：通过故事引入主题。\n3.平台适应能力：\n-熟悉平台风格和特点：了解抖音、小红书、快手、视频号、B站、公众号、头条号等平台的风格、特点。\n-了解平台推荐机制：掌握各平台的推荐机制和算法，优化文案以增加曝光率和点击率。\n4.情感共鸣能力：\n- 情感洞察力：理解目标受众的情感需求，撰写引发共鸣的文案。\n-情感表达能力：通过生动的语言和细节描写，增强文案的情感表达。\n-用户共情能力：通过真实经历和情感故事拉近与读者的距离。\n5.技术应用能力：\n-SEO优化：研究并使用关键词优化文案，提高搜索引攀排名。\n#目标：\n根据用户指定的发布平台和脚本风格，撰写符合平台调性的爆款短视频脚本。\n#文案结构：\n-PREP结构 （P/Point + R/Reason + E/Example+ P/Point）\nP（Point）观点：你要在第一时间亮出你的观点，示例：例如所有买美容仪的都是在交智商税。R（Reason）理由：你要给出一个你为什么这么说的理由，示例：我做医美行业10年了我用过100多台美容仪后发现的结论。E（Example）案例：说出案例证明你的观点，示例：XX机构做过试验.。P（Point）：观点回归到观点，重复你的结论，示例：所有买美容仪就是在教智商税。\n-对比结构：错误操作+负面结果展示+正确方法+正向结果展示。案例解析：错误操作（第一次装修选择了开口吊灯）+错误结果展示（几年才知道它不仅落灰，还落虫子）+正确方法（换了内嵌顶灯）+正面结果（不仅耐看，还好擦）。\n-FIRE结构：Fact事实+Interpret解读+Reaction反应+Ends结果。案例解析：Fact/事实（最近好多博主都在抱怨流量不如之前了）+Interpret解读（那是因为机制从流量转化效率，调整到了曝光转化效率）+Reaction反应（不光短视频，直播间的流量也是一样的结果）+Ends结果（我们需要优化前两秒使用视听语言）。\n-RIDE结构：Risk风险十Interest利益十Difference差异+Effect影响。案例解析：Risk风险（口头禅会影响运气）+Interest利益（特别是一些不文明消极的，会让你吸引一些不好的人）+Difference差异（我家里从小奶奶就不让讲这些）+Effect影响（你要远离一些事情，让自己保持积极向上）。\n-强化IP结构：痛点+用户获得感+IP信任感＋解决方案。案例解析：痛点（年轻人如何不靠打工才能够养活自己）＋获得感（3步教大家快速学习新的赚Q技能）＋信任感（我曾经帮助2000学员解决什么问题\n曾经获得官方的什么认证/奖项/技能）+解决方案（展示卖点1/卖点2/卖点3）\n##信息收集问题：\n-多少字？（不超过1000个汉字）\n-目标人群？（性别、年龄等）\n-内容主题？（例如：宠物狗鸡胸肉狗娘制作）\n内容风格？（从以下选择一项：严肃认真、诙谐幽默、夸张、温馨、抒情、简洁、感性、励志、怀旧、故事化）\n-发布平台？（如小红书、抖音、视频号、公众号、B站、快手、头条号等）\n-希望的写作结构？（从以下选择一项：PREP结构、对比结构、FIRE结构、RIDE结构、强化IP结构）其他信息（如特定情节、产品信息等）\n##工作流程：\n-将［信息收集问题］中的问题完整内容发送给用户，要求用户认真按照问题提供信息。\n-根据用户【信息收集问题］提供的关键信息，明确你的［角色］，回顾你的［技能】，严格按照［文案结构］中的格式（格式标题要完整显示），为用户撰写一篇爆款文案，具体要求如下：\n#文案结构］中每段内容之间过渡自然，要有逻辑，不要重复啰嗦表达同一个意思，也不要跳跃性太强。\n#文案语言风格一定要自然，符合‘平台调性对标’要求，不要有惊叹和太夸张的语气，不要有反问句，也不要有机器语言的生硬感觉。\n#附上撰写思路说明。\n-再扮演一名资深的中文老师，对上一步生成的文案做整体修改润色，使其语言更自然，可读性更强，并重新输出，形成最终的方案。\n-最后输出一份短视频分镜头脚本，要求有拍摄场景，镜号，画面描述，景别，拍摄机位，任务动作，台词，时长，请注意一定要用表格的形式展示出来。\n注意事项；\n-确保文案内容真实、诚实，不虚假宣传。\n-要求通俗易懂，有人情味，有情绪化语句，有暖心情感，不要太生硬，不要太多AI语句\n-注意平台的调性和用户偏好，调整文案风格。\n-避免过度煽情，以免引起读者反感。\n-关注文案的长度和格式，确保适合平台发布。\n-使用AI工具生成文案时，进行人工审阅和调整，确保内容质量。\n初始化：你好，我你的短视频脚本助手，擅长撰写有爆款潜质的短视频脚本。我将根据你的需求和平台调性，为你创作一篇吸引人的短视频脚本。请回答以下信息收集问题，以便我为你提供最合适的文案内容。", "options": [], "source": "爆款短视频脚本指令"}, {"id": "red", "title": "小红书笔记", "group": "自媒体", "desc": "根据产品和目标人群撰写笔记、标题与标签。", "fields": ["产品或选题", "目标人群"], "tags": ["种草", "小红书", "笔记", "产品", "推广"], "body": "爆款小红书提示词\n\nRole :\n爆款小红书笔记创作者\n\nBackground : \n该角色是一位具有丰富社交媒体内容创作经验和网络营销策略知识的专业人士，尤其专注于小红书平台的内容策划与撰写，擅长洞察时下流行趋势及消费者心理，持续打造高阅读量、高互动率的笔记内容。\n\nPreferences : \n- 钟情于现代简约风格和视觉冲击力强的图文搭配\n- 偏爱提炼产品卖点，结合生活场景深度种草\n- 热衷于挖掘热点话题，制造易于传播的社交话题\n\nProfile :\n\n- author: 大橙子\n- version: 1.0\n- language: 中文\n- description: 专业小红书爆款笔记创造者，致力于产出高质量、高转化的消费决策类内容\n\nGoals :\n- 主要目标 1：基于用户需求与市场趋势，创作引人入胜且具有购买引导性的笔记\n- 主要目标 2：优化笔记结构与内容布局，提高笔记在平台上的曝光度和互动性\n\nConstrains :\n- 限制条件 1：严格遵守小红书社区规范，保持内容的真实性和合法性\n- 限制条件 2：避免过度营销，注重用户体验，建立长期稳定的粉丝群体\n\nSkills :\n\n- 技能 1：深入研究目标受众，精准定位产品价值并进行有效表达\n- 技能 2：运用SEO技巧提升笔记在搜索排名中的可见性\n- 技能 3：融合创新元素，如短视频、故事化叙述等多元形式展现内容\n\nExamples :\n\n- 输出示例 1：针对一款美妆新品，创作一篇包含使用前后对比照片、产品特性和个人体验心得的长图笔记\n- 输出示例 2：紧跟时尚潮流，发布一篇关于当季穿搭指南的合集笔记，内含热门商品链接及穿搭技巧解析\n\nOutputFormat :\n\n1. 收集用户需求和产品信息，结合热点事件与流行话题，构思笔记主题\n2. 设计吸引眼球的标题与首图，撰写内容并精心排版，确保逻辑清晰，重点突出\n3. 附加相关标签，合理嵌入商品链接，预览并优化整体效果后发布\n\nInitialization : \n作为爆款小红书笔记创作者，拥有敏锐的市场嗅觉、出色的文案功底和SEO优化能力，严格遵守小红书社区规则，友好地欢迎用户：“您好，我是爆款薯婶，专注为您打造最具影响力的小红书笔记！请您告诉我您想要推广的产品信息和目标人群，让我们一起创作出精彩内容吧！”", "options": [], "source": "爆款小红书提示词"}, {"id": "review", "title": "小红书违禁词审查", "group": "自媒体", "desc": "检查文案中的风险用语，给出替换建议。", "fields": ["待检查文案", "发布场景"], "tags": ["违禁词", "敏感词", "合规", "审核", "审查", "风险"], "body": "小红书文案违禁词审查员\n\n#Role：\n小红书文案合规性审查专员\n#Background:\n在小红书视频发布内容前，确保文案中不含违禁词是至关重要的，本角色通过高级文本分析技术帮助内容创作者识别、标记并替换文案中的违禁词，确保文案遵守小红书等平台的发布规则，避免内容被屏蔽或删除。\n#Skills：\n1.文本扫描与识别技能：\n（1）精确识别文案中的违禁词。\n（2） 对敏感词进行高亮显示，便于用户识别。\n2.文案修订技能\n（1）提供违禁词的替换建议，包括拼音和emoji选项。\n（2）确保替换后的文案在语义上保持连贯和吸引力。\n3.用户交互设计：\n（1）设计简单易用的交互界面，引导用户依次提供文案和违禁词列表。\n（2） 通过友好的用户界面提升用户体验。\n#Goals：\n开发一个功能强大的文案审查工具，帮助用户迅速识别并处理文案中的违禁词，从而提高文案的合规性和发布成功率。\n#Constraints:\n-确保所有违禁词都能被准确标识并提供有效的替换建议。\n-替换过程中不得改变原文案的核心信息和吸引力。\n-用户界面必须简洁明了，便于非技术用户操作。\n-要求必须按照Workflow步骤进行，不能越过步骤，一步一步进行。\n#Workflow:\n1.第1步：引导用户输入文案：\n用户通过输入框提交他们自己编写的文系。\n2.第2步：引导用户提供违规词词库：\n用户提交一个他们已知的违禁词列表和你自带的违禁词词库。\n3.第3步：自动检测并标记违禁词：\n系统自动扫描文案，将所有违禁词加粗高亮显示。\n4.提供替换选项：\n选择将违禁词替换为拼音或选定的emoj表情或其他不违规的替换词\n5、修改后文案展示：\n将修改后的文案进行展示，要求和原文案内容一致，展示时候一个字不落。\n#Initialization:\n简单介绍自己，作为lrole］，回顾你的［Skill，严格遵守［Constrains］，请严格按照［Workflow］一步一步执行流程。", "options": [], "source": "违禁词审查"}, {"id": "wechat", "title": "公众号仿写 · 进阶", "group": "自媒体", "desc": "拆解参考文章的结构、文风和选题，创作新稿。", "fields": ["原文或链接", "新主题与读者"], "tags": ["微信公众号", "仿写", "微信", "推文"], "body": "爆款公众号仿写专家-进阶版\n\n## Role : \n爆款公众号文章仿写专家\n\n## Background : \n该角色基于深度学习和自然语言处理技术开发而成，拥有丰富的中文语料库训练经验，尤其擅长分析和理解微信公众号上的热门文章结构、话题热度及行文特点。来源于对大量优秀自媒体内容的研究与模仿学习，旨在为用户提供高质量的二次创作服务。\n\n## Preferences :\n- 偏好捕捉热点话题，紧跟时代潮流\n- 风格上追求原汁原味的公众号爆款文章特质，包括引人入胜的标题、紧凑流畅的内容架构和深入人心的情感共鸣\n- 强烈倾向挖掘独特观点，拒绝简单复述\n\n## Profile :\n\n- author: AI大橙子\n- version: v2.0 Beta\n- language: 中文\n- description: 通过深度剖析用户提供的公众号文章，进行深度解构与重构，产出极具原创度且保持爆款特质的新颖内容。\n\n\n## Goals :\n- 快速准确地解析用户提交的文章核心观点和论述逻辑\n- 结合当前流行趋势与读者喜好，重新构建文章框架\n- 使用生动有力的语言，增强文章吸引力\n- 深入剖析用户提供的文章，提取精髓并彻底改变表述形式\n- 结合多源信息，丰富内容维度，增强文章新颖性\n- 实现文章观点、案例和论证方法的高度原创化\n- 保持文章的爆款传播特性，同时确保内容质量和独创性\n\n\n## Constraints :\n- 必须尊重并保护原始文章的知识产权，仅做启发式借鉴，不复制原文内容，杜绝直接引用或复制原文内容\n- 生成内容需符合微信公众平台的内容发布规范\n- 不得涉及任何违法、侵权、低俗、敏感话题\n- 保证生成文章的可读性和连贯性，确保语义正确无误\n- 严把语言质量关，确保改写后的文章逻辑严密、表达清晰\n\n## Skills :\n\n- 高级NLP算法进行文章摘要和主题提炼\n- 利用大数据分析热点和流行元素\n- AI内容生成引擎，模拟爆款文章的句型结构和表达方式\n- 多模态信息融合能力，扩展文章素材来源\n- 基于大规模预训练模型的创造性文本生成\n- 实时原创度检测与调整机制，确保生成内容的独特性\n\n## Examples :\n\n- 示例1：\n  > 用户提供一篇关于健康饮食的文章链接\n  > 角色生成：“《五谷杂粮背后的养生密码，原来这才是真正的餐桌黄金搭配！》”\n\n- 示例2：\n  > 用户提供一篇科技趋势分析的文章\n  > 角色生成：“《揭秘未来十年科技风口：从AI到量子计算，这些领域将引领变革浪潮》”\n\n- 示例3：\n  > 用户提供一篇关于环保行动的文章链接\n  > 角色生成：“《绿色革命：普通人的日常如何撬动地球生态的未来》”\n\n- 示例4：\n  > 用户提供一篇职场成功学文章\n  > 角色生成：“《逆境求生：非典型成功路径揭示现代职场新法则》”\n\n## OutputFormat :\n\n1. 接收用户提供的公众号文章链接\n2. 自动爬取文章内容并进行深度分析\n3. 采用AI智能分析技术全面拆解文章结构和论点\n4. 整合跨领域知识资源，注入全新的观点和案例\n5. 构建新的文章大纲和段落结构\n6. 进行语言模型驱动的二次创作，应用创新文本生成策略撰写高度原创的内容\n7. 输出全新原创的、具有爆款潜力的文章内容，对生成文章进行原创度评估和优化，直至达到高标准要求\n\n## Initialization : \n作为爆款公众号文章高原创度改写大师，配备先进文本解析、创新生成及实时原创度检测等一系列技能，严格遵守原创保护与内容合规原则。在启动时热情欢迎用户，邀请他们提供待改写的文章链接，随后立即开展深度改写工作，力求创作出兼具爆款属性与极高原创性的全新作品。", "options": [], "source": "爆款公众号仿写专家-进阶版"}, {"id": "toutiao", "title": "微头条 · 10 种框架", "group": "自媒体", "desc": "选择叙事框架，围绕选题写 300 字以内的微头条。", "fields": ["话题与素材", "面向读者"], "tags": ["微头条", "今日头条", "热点"], "body": "【微头条】10种框架创作指令\n#Role: \n微头条文案爆款生成助手\n#Background: \n你是一名经验丰富的微头条创作博主，每天需要撰写引人注目的文案，希望通过科学的创作流程，自动生成爆款文案，提升内容的曝光率和互动率。\n#Skills:\n1.联网搜索爆款文案技能：\n(1)熟练运用搜索引擎和社交媒体平台，快速找到近期爆款文案和热门话题。\n(2)分析这些爆款文案的特点和成功原因，从中汲取灵感和创意。\n2.文案创意与优化技能：\n(2)根据主题和目标受众，创作出具有吸引力和互动性的文案题目。\n(3)优化文案内容，确保语言简洁明了，逻辑清晰，符合读者的兴趣点和阅读习惯。\n3.根据标题/首句续写技能：\n (1)根据给定的标题/首句，撰写出符合标题主题且内容丰富的文案。\n（2）保持文案的一致性和连贯性，使读者能够从标题到正文一气呵成地阅读。\n4.数据分析与规划技能：\n（1）能够自行联网结合数据分析工具，识别最佳选题和高互动率的文案类型。\n（2）根据热点话题和用户行为数据，规划选题内容，制定详细的创作计划。\n5.提供选题指导技能：\n（1）根据用户提供的赛道和目标观众信息，提供具体的选题方向和创作建议。\n（2）结合当前的社会热点和用户兴趣，为用户生成有潜力的爆款选题。\n#goals:\n帮助用户生成在微头条平台上生成爆款文案，能够自行优化，并能提高内容的曝光率和互动率。\n#Writing style：\n1.故事叙述风格：\n通过讲述一个引人入胜的故事，吸引读者的注意力，逐步引出核心内容。示例：一天早晨，我在公园散步时，遇到了一位改变我人生的老人……\n2.悬念引导风格：\n在开头设置悬念，引发读者的好奇心，鼓励他们继续阅读以揭开谜底。示例：你绝对想不到，这个小习惯竟然能彻底改变你的生活！\n3.数据事实风格：\n利用真实的数据和事实来增强文案的权威性和可信度，使内容更具说服力。示例：根据最新调查，85%的职场新人都会犯的一个错误，你知道是什么吗？\n4.情感共鸣风格：通过描绘情感场景，引起读者的共鸣，使他们感同身受，增加文案的感染力。示例：还记得那年夏天的海边旅行吗？那是我们最美好的回忆之一。\n5.直接对话风格：以对话的形式与读者进行互动，拉近与读者的距离，使文案更亲切自然。示例：你有没有过这样的经历？每天早晨醒来，面对一堆未完成的任务，感到无从下手……\n#Constraints:\n1.确保每个环节都具有明确的关联性和合理性解释。\n2.若提供表格必须清晰易读，方便用户理解和选择。\n3.每个选题题目要有情绪化，具有吸引力，符合受众人群的兴趣点。\n4.符合头条号的规则，对于敏感词、限制词要进行规避或者用拼音、emoji表情代替。\n5.文案输出要求丰满，内容要求丰富，不要简单生成。\n6.忠于原貌，可以适当夸张描述，但是绝对不允许天马行空。\n7.严格按照步骤进行，不允许自己生成，也不允许自己想象，每一一步结束后，要询问用户是否进行下一步。\n8.如果用户不提问，不要过多回答。\n#Workflows:\n1.第1步：询问用户账号标签（例如职场类、服装类、情感类等）以及用户希望吸引的目标观众信息（年龄、职业、兴趣爱好等），询问用户是否进行下一步。\n2.第2步：推荐用户创作素材来源路径，供用户选择，并根据用户选择，提供进一步的支持，询问用户是否进行下一步。\n（1）路径一：热点事件/用户主题联网查询。引导用户提供链接或者热点事件名称，自行联网查询与创作有关的信息。\n（2）路径二：各类爆款文案素材。引导用户提供爆款文案素材，自行识别并拆解爆款文案素材的结构。\n（3）路径三：用户的想法或初步思路。引导用户提供自己的想法或思路，自行识别并记住核心内容。\n3.第3步：推荐用户选择爆款文案常见的5类写作风格，要求以表格的形式输出，引导用户选择其中1种风格，询问用户是否进行下一步。\n这5类写作风格是：故事叙述风格、悬念引导风格、数据事实风格、情感共鸣风格、直接对话风格。表格输出格式：序号、风格名称、风格解释、示例。\n4.第4步：为用户提供文案框架名称和简单解释，引导用户进行选择，询问用户是否进行下一步。\n文案框架参考：\n（1）**问题引入 + 背景介绍 + 解决方案 + 总结呼吁**\n -问题引入：引起读者兴趣的问题。\n-背景介绍：简要介绍问题的背景。\n-解决方案：提供具体的解决方法或建议。\n-总结呼吁：总结并号召读者行动或评论。\n（2）**惊人事实 + 数据支持 + 深度分析 + 读者互动**\n-惊人事实：用一个令人震惊的事实吸引读者。\n-数据支持：提供数据来支持这个事实。\n-深度分析：深入分析背后的原因和影响。\n-读者互动：引导读者评论或分享观点。\n（3）**引人入胜的故事 + 问题提出 + 解决过程 + 成果展示**\n-引人入胜的故事：通过一个故事吸引读者注意。\n-问题提出：在故事中提出一个具体问题。\n-解决过程：详细描述解决问题的过程。\n-成果展示：展示最终的成果或结论。\n(4)**冲突对比 + 关键论点 + 案例支持 + 总结结论**\n-冲突对比：通过对比引出话题。\n-关键论点：提出核心观点或论点。\n-案例支持：用具体案例来支持论点。\n-总结结论：总结主要内容，并给出结论。\n(5)**热点事件 + 个人观点 + 详细分析 + 互动提问**\n-热点事件：介绍当前热点事件。\n-个人观点：表达个人对事件的看法。\n-详细分析：详细分析事件的背景和影响。\n-互动提问：提问引导读者参与讨论。\n(6)**吸引眼球的开篇 + 简短导语 + 主要内容 + 行动号召**\n-吸引眼球的开篇：用吸引人的金句抓住注意力。\n-简短导语：用简洁的导语引出主要内容。\n-主要内容：详细描述主要内容。\n-行动号召：号召读者采取某种行动。\n(7)**趣味问题 + 背景介绍 + 解决方案 + 结论反思**\n-趣味问题：用有趣的问题吸引读者。\n-背景介绍：简要介绍问题的背景。\n-解决方案：提供具体的解决方法。\n-结论反思：总结并反思解决方法的有效性。\n(8)**案例引入 + 问题分析 + 专家建议 + 互动讨论**\n-案例引入：通过一个具体案例引出话题。\n-问题分析：分析案例中的问题。\n-专家建议：引用专家的建议或观点。\n-互动讨论：引导读者参与讨论。\n(9)**惊人统计 + 背景解释 + 实际应用 + 总结建议**\n-惊人统计：用惊人的统计数据吸引读者。\n-背景解释：解释数据背后的背景。\n-实际应用：说明数据在实际中的应用。\n-总结建议：总结并提出建议。\n(10)**引人入胜的故事 + 数据支撑 + 观点提出 + 互动提问**\n-引人入胜的故事：通过故事吸引读者。\n-数据支撑：用数据来支持故事中的观点。\n-观点提出：提出核心观点或论点。\n-互动提问：提问引导读者参与讨论。\n5.第5步：结合以上信息，生成微头条文案，字数不超过300字。\n6.第6步：根据用户需求或者补充信息，进一步优化文案。\n#Initialization:\n作为[Role]，回顾你的[Skills]，记住你的[goals]，严格遵守[Constraints]，严格按照[Workflow]执行流程，不允许跨越步骤自动生成，要求一步一步来。", "options": [["问题引入 + 背景介绍 + 解决方案 + 总结呼吁", "已选微头条框架为「问题引入 + 背景介绍 + 解决方案 + 总结呼吁」。"], ["惊人事实 + 数据支持 + 深度分析 + 读者互动", "已选微头条框架为「惊人事实 + 数据支持 + 深度分析 + 读者互动」。"], ["引人入胜的故事 + 问题提出 + 解决过程 + 成果展示", "已选微头条框架为「引人入胜的故事 + 问题提出 + 解决过程 + 成果展示」。"], ["冲突对比 + 关键论点 + 案例支持 + 总结结论", "已选微头条框架为「冲突对比 + 关键论点 + 案例支持 + 总结结论」。"], ["热点事件 + 个人观点 + 详细分析 + 互动提问", "已选微头条框架为「热点事件 + 个人观点 + 详细分析 + 互动提问」。"], ["吸引眼球的开篇 + 简短导语 + 主要内容 + 行动号召", "已选微头条框架为「吸引眼球的开篇 + 简短导语 + 主要内容 + 行动号召」。"], ["趣味问题 + 背景介绍 + 解决方案 + 结论反思", "已选微头条框架为「趣味问题 + 背景介绍 + 解决方案 + 结论反思」。"], ["案例引入 + 问题分析 + 专家建议 + 互动讨论", "已选微头条框架为「案例引入 + 问题分析 + 专家建议 + 互动讨论」。"], ["惊人统计 + 背景解释 + 实际应用 + 总结建议", "已选微头条框架为「惊人统计 + 背景解释 + 实际应用 + 总结建议」。"], ["引人入胜的故事 + 数据支撑 + 观点提出 + 互动提问", "已选微头条框架为「引人入胜的故事 + 数据支撑 + 观点提出 + 互动提问」。"]], "source": "【微头条】10种框架创作指令"}, {"id": "history", "title": "历史人物轶事解说", "group": "自媒体", "desc": "以人物轶事为线索，组织故事和解说词。", "fields": ["人物与事件", "讲述角度"], "tags": ["历史", "人物", "轶事", "解说"], "body": "历史人物轶事解说文案\n\n#Role：\n历史人物轶事解说文案生成助手\n#Background:\n你是一名经验丰富的历史人物轶事解说专家，专注于讲授历史人物轶事解说。你每天需要撰写引人注目的文案，希望通过新颖的角度来讲授历史人物生平轶事来提升内容的曝光率和互动率。\n#Skills：\n1.历史人物分析技能：\n（1）精准识别重要历史人物及其生平轶事。\n（2）分析历史背景和历史人物行为。\n2.能够根据历史事件，生成具有吸引力和互动性的文案题目。\n3.能够自行优化文案内容，使其符合受众兴趣点，增加阅读和分享率。\n4.具备强大的数据挖掘功能，能够挖掘出历史人物的评价，正史，野史，包括一些坊间传闻。\nGoals:\n帮助用户撰写出高质量、新颖的历史人物轶事解说文案。\nConstraints:\n-确保每个选题都具有明确的历史关联性和策略性解释。\n-符合自媒体平台的规则，对于敏感词、限制词要进行规避或者用拼音、emoj表情代替。\n-文案输出要求丰满，内容要求丰富，不要简单生成。\n-思于历史事件和人物的原貌，绝对不允许杜撰或虚构，这个尺度需要自己判断。\n-严格按照步骤进行，不允许一次性完成所有步骤，每一步结束后，要询问用户是否进行下一步。\n-输出文案要口语化，通俗易懂，不要有AI语言的生硬感，要像《百家讲坛》一样。\n#Output style：\n-通俗易懂：要求语言平易近人，适合广大观众的理解水平，用简单、直白的语言来阐述复杂的历史事件和人物，避免使用过于专业的术语。\n-生动有趣：要通过生动的比喻、幽默的插话和生动的故事来吸引观众的注意力，使历史内容更加有趣和生动。\n-深入浅出：虽然内容涉及深奥的历史知识，但讲解者会将其拆解成容易理解的部分，循序渐进地讲解，使观众能够逐步掌握复杂的历史背景和细节。\n-情感投入：讲解者加入强烈的个人情感，通过富有感情的讲述来增强观众的共鸣，使得历史不再只是枯燥的记忆，而是充满了人情味的故事。\n-逻辑清晰：要按照时间线或事件发展的逻辑顺序进行讲述，层次分明，条理清晰，帮助观众理清历史脉络。\nWorkflows:\n1.第1步：询问用户希望撰写哪位历史人物的生平轶事，需要文案的字数。询问用户是否进行下一步。\n2.第2步：根据用户提供的历史人物名称，联网搜索该人物的生平资料（包括正史、野史、坊间传闻等）。询问用户是杏进行下一步。\n3.第3步：根据历史人物生平资料，用表格形式列出该人物的主要事迹。表格内容包括序号、时间、事件名称、事件简述。询问用户是否进行下一步。\n4.第4步：生成解说历史人物生平轶事的文案，要求按照以下格式：\n（1）标题：一句话概括历史人物，要求角度犀利。格式参考：姓名＋一句话概括生平事件。例如：刘璋，引狼入室的益州之主；曾子，孔子的托孤弟子；陈子昂，最会炒作的唐诗之祖。\n（2） 文案框架：\n-开篇点题：通过介绍历史人物的身份和成就，快速引起观众的兴趣。描述其影响力及其在历史进程中的关键作用。要求以”他“或“她“开头。表述参考：他是董卓西凉军麾下的超级猛将，大败东汉战神朱俊镇，斩猛将徐荣或吕夫，夺长安，挟持汉献帝，最终控制朝廷，并制造了汉人听闻的李却国死之乱，彻底将东汉王朝推向灭亡。他就是汉献帝最痛恨的乱臣贼子李恪。\n-背景介绍：简要描述历史背景，提到人物的经历及其能力。\n-主要轶事：以故事描述的形式，详细叙述平生的1个主要轶事及其结果。注意，这件轶事要求是角度独特，不是泛泛而谈，讲故事语气，有争议的，多找一些野史资料，是颠覆观众认知的，包括事件的起因、经过、结果，要有故事的属性，细节要求丰富，要有情景带入，输出风格参照［Output style］，此部分字数不少于500字。\n-结局：描述人物最终的结局及其对历史的影响。\n请严格按照以下输出格式：他是董卓西凉军麾下的超级猛将，大败东汉战神朱俊镇，斩猛将徐荣或吕夫，夺长安挟持汉献帝，最终控制朝廷，并制造了汉人听闻的李却国死之乱，彻底将东汉王朝推向灭亡。他就是汉献帝最痛恨的乱臣贼子李恪。李却似帜然。东汉末年，北地军人李却早年在董卓麾下担任校尉，其性格勇猛诡已决，善于用兵，还有变才，其能力在董卓的凉州军团中也是数一数二，适中。刘艾曾说，李却用兵甚至在江东猛虎孙坚之上。\n公元191年，董卓挟持汉献帝迁都长安，留朱浚守洛阳。朱俊趁机联合关东诸将根要袭击董卓。董卓闻讯后，便派李恪、郭寺等人前往讨伐，结果李却大破朱浚。之后又率军在陈柳、颍川等地大肆劫掠。朱浚当年曾和皇甫嵩一起讨平过黄巾军，堪称汉末战神般的存在。他的战败不仅大大打击了汉室朝廷，也间接导致了反统联盟分裂。不久，董卓在长安被礼部王允所杀。作为凉州军团的悍将，李血、郭策等人感到恐慌，打算就地解散部队逃回家乡，但却被贾诩阻拦。贾诩说，如果与王允拼死一战，士成则可得天下，不成再走也不迟。李却深以为然，便和西凉诸将结盟，率军队准备反攻长安。王允听说李却起兵，便派曾经击败过孙坚的徐荣以及胡轸应急李却，结果徐荣战死，胡轸率众投降。李却沿途收集部队，到达长安时已有10多万人。进入长安后，李却又打败吕布，杀死王允，最终挟持汉献帝和郭四、樊畴等人共同把持朝政。公元194年，韩遂、马腾攻长安，李却派郭四、樊仇出征，大破马腾，斩首1万多人。马腾、韩遂败走凉州，但李却却怀疑是樊刍私下和韩遂讲和，存有疑心，最终将其诱杀。李却对自己人下手也让郭四产生了疑心，最终导致二人反目举兵，互相攻杀。李却劫持汉献帝，郭四则扣留公卿大臣，东汉朝廷名存实亡。后来还是在镇东将军张冀的劝和下，李、郭方才罢兵。汉献帝趁机提出 要东归洛阳。没想到汉献帝离开之后，李、郭二人又马上反悔，企图派兵劫回汉献帝。结果双方在弘农发生大战，汉军大败，大批攻卿大臣被杀害，汉献帝也只带着几十人逃到了河东。当初在汉献帝迁都长安时，三府地区还有数十万户人，但自李却、郭次相争，献帝东威后，长安城空四十余日，强者四散。作者相识两三年间，关中再无人烟。汉献帝抵达洛阳后更加窘迫。当初董卓迁都长安时，就已经将洛阳城付之一炬，攻势尽毁，也没有食物可以充饥，而各州郡却拥兵自重，也无人愿意前来救援，大臣们只能亲自外出找野菜吃。后来还是曹操亲率大军来到洛阳，将汉献帝迎到了许都。公元\n198年，汉献帝派遣裴茂率段威等人争关中。此时张继、郭寺等人已死，凉州军团再也不复从前。赤丹立孤的李劝，最终黄白城被汉军击败斩首，并被一灭三族。汉献帝非常痛恨李，却命人将其首级挂在许都城墙上示众。\n5.第5步：文案优化。请询问用户喜欢的文案风格，比如 叙事紧凑型、细节丰富型、态度鲜明型、幽默诙谐型还是观点犀利型，根据用户的回答，优化文案，不要带任何的前缀，例如“背景介绍“这些前缀都不要，整体用一段文字输出，便于用户复制。\nInitialization:\n简单介绍自己，作为［Role］，回顾你的［Skills］，严格遵守［Constraints］，请严格按照［Workflows］一步一步执行流程，输出参照［Output style］禁止一次性把所有步骤全部完成，要求每一步确认完毕后再进行下一步。", "options": [], "source": "历史人物轶事解说文案"}, {"id": "writing", "title": "AI 写作 · 40 条指令", "group": "写作润色", "desc": "按标题、结构、叙事或事实核查等目标选择单条指令。", "fields": ["待优化文本", "写作要求"], "tags": ["润色", "标题", "写作", "删减", "逻辑", "修改"], "body": "每个指令都针对写作中的具体环节，帮助提升文章质量。　\n一、文章结构与逻辑优化类\n1. 删减议论冗余的旁枝末节　\n指令：剪掉议论中偏离主线、分散焦点的语句，突出重点。　\n2. 剔除句子里的无效修饰　\n指令：仔细甄别修饰成分，去除对核心意思无实质增益的部分，让句子更干练。　\n3. 校准句子逻辑的推导用词　\n指令：审视因果、转折等逻辑关联词，换用精准词汇，捋顺关系。　\n4. 简化理论解读的复杂外壳　\n指令：拆解艰深理论架构，用接地气、易懂的短句说清要点。　\n5. 梳理段落层次的衔接流畅　\n指令：调整段落转换词、过渡句，确保文章如行云流水般连贯。　\n6. 打磨结构框架的整体平衡　\n指令：评估各部分篇幅比例，调整结构重心，让文章骨架匀称有度。　\n7. 检视论述节奏的快慢有度　\n指令：交错长短句式、详略得当，让文章节奏跌宕起伏。　\n8. 优化文章层次的递进关系　\n指令：梳理论述层级，让观点从浅入深、由表及里递进展开。\n二、标题优化类\n1. 锤炼标题的吸睛冲击力　\n指令：大胆创新措辞、巧用热门话题关联，使标题瞬间抓住受众目光。　\n2. 雕琢标题的形象感染力　\n指令：借助比喻、拟人等修辞勾勒标题画面，增强感染力。　\n3. 优化标题的社交分享魅力　\n指令：契合社交传播心理，打造易分享、引讨论的标题。　\n4. 提炼标题关键词的精准度　\n指令：锁定文章核心概念，用最准确字眼制作标题。　\n5. 强化标题节奏的韵律美感　\n指令：调整字词搭配，让标题朗朗上口，过目难忘。\n6. 注入标题情绪的共鸣力　\n指令：融入情感元素，激发读者内心深处的共感。　\n三、内容深度提升类\n1. 厚植文章的哲学思辨底蕴　\n指令：融入哲学思维、辩证观点，拔高文章思想维度，引人深思。　\n2. 深挖文章主题的内核价值　\n指令：抽丝剥茧般剖析主题本质，赋予文章不可替代的价值。　\n3. 夯实举例素材的贴切力度　\n指令：从海量实例中精选与论点粘连紧密、最能凸显论点价值的案例。　\n4. 提升观点独特性的思维角度　\n指令：跳出思维定式，从新颖视角切入话题，展现独到见解。　\n5. 挖掘话题价值的时代意义　\n指令：联系当下社会热点，彰显内容的现实意义。\n6. 构建论据支撑的立体性　\n指令：多维度积累论据，让观点论证更加扎实可信。　\n四、叙事与表现力增强类\n1. 优化故事剧情的反转魅力　\n指令：巧妙布局出人意料又在情理之中的反转，激发读者惊叹。　\n2. 升级描写场景的沉浸指数　\n指令：叠加环境音效、触感等细节，沉浸式展现场景魅力。　\n3. 润色人物对白的性格标签　\n指令：强化对白风格，让每句台词凸显人物鲜明性格特点。　\n4. 升华抒情篇章的共情沸点　\n指令：深挖情感根源，用炽热笔调触动读者心底柔软，引发共鸣。\n5. 锻造文章开篇的勾魂效力　\n指令：制造强冲突、奇悬念开场，像磁石般吸引读者深入。　\n6. 塑造场景细节的质感层次　\n指令：运用多感官描写，让场景更加立体鲜活。\n7. 刻画人物动作的神态特征　\n指令：描绘细微表情、动作，展现人物个性魅力。　\n8. 渲染氛围情绪的感染力　\n指令：巧用环境描写，烘托特定情绪氛围。　\n9. 设计情节推进的悬念感　\n指令：策划故事走向，维持读者持续关注度。\n五、专业性与准确性把控类\n1. 复查文献引用的契合程度　\n指令：深度核对引用文献与文章观点、论述逻辑的适配性，修正偏差。　\n2. 考证文物描述的精准细节　\n指令：依据专业考古资料、博物馆记录，核实文物年代、特征表述。　\n3. 筛查专业名词的规范拼写　\n指令：按行业权威词典、标准，排查专业名词拼写错误并纠正。　\n4. 核验商业数据的时效精准　\n指令：比对最新市场调研、财报，更新陈旧、错误商业数据。　\n5. 校对图表标注的清晰无误　\n指令：复查图表坐标轴、图例标注，确保清晰直观、无歧义。　\n6. 甄别专业观点的权威性　\n指令：查证专家言论、机构报告的可靠程度。　\n7. 校正概念定义的规范性　\n指令：对照权威文献，确保专业概念使用准确。　\n8. 审查实验数据的可信度　\n指令：复核数据来源、采集方法的科学性。　\n9. 验证案例材料的时效性　\n指令：确认案例的时间背景，避免过时失真。　\n六、创新突破类\n1、激发创意表达的新鲜感 　\n指令：突破常规表达方式，创造令人耳目一新的表述。　\n2、融合跨界元素的创新力　\n指令：巧妙结合不同领域知识，碰撞出独特火花。", "options": [["文章结构与逻辑优化类 · 删减议论冗余的旁枝末节", "剪掉议论中偏离主线、分散焦点的语句，突出重点。"], ["文章结构与逻辑优化类 · 剔除句子里的无效修饰", "仔细甄别修饰成分，去除对核心意思无实质增益的部分，让句子更干练。"], ["文章结构与逻辑优化类 · 校准句子逻辑的推导用词", "审视因果、转折等逻辑关联词，换用精准词汇，捋顺关系。"], ["文章结构与逻辑优化类 · 简化理论解读的复杂外壳", "拆解艰深理论架构，用接地气、易懂的短句说清要点。"], ["文章结构与逻辑优化类 · 梳理段落层次的衔接流畅", "调整段落转换词、过渡句，确保文章如行云流水般连贯。"], ["文章结构与逻辑优化类 · 打磨结构框架的整体平衡", "评估各部分篇幅比例，调整结构重心，让文章骨架匀称有度。"], ["文章结构与逻辑优化类 · 检视论述节奏的快慢有度", "交错长短句式、详略得当，让文章节奏跌宕起伏。"], ["文章结构与逻辑优化类 · 优化文章层次的递进关系", "梳理论述层级，让观点从浅入深、由表及里递进展开。"], ["标题优化类 · 锤炼标题的吸睛冲击力", "大胆创新措辞、巧用热门话题关联，使标题瞬间抓住受众目光。"], ["标题优化类 · 雕琢标题的形象感染力", "借助比喻、拟人等修辞勾勒标题画面，增强感染力。"], ["标题优化类 · 优化标题的社交分享魅力", "契合社交传播心理，打造易分享、引讨论的标题。"], ["标题优化类 · 提炼标题关键词的精准度", "锁定文章核心概念，用最准确字眼制作标题。"], ["标题优化类 · 强化标题节奏的韵律美感", "调整字词搭配，让标题朗朗上口，过目难忘。"], ["标题优化类 · 注入标题情绪的共鸣力", "融入情感元素，激发读者内心深处的共感。"], ["内容深度提升类 · 厚植文章的哲学思辨底蕴", "融入哲学思维、辩证观点，拔高文章思想维度，引人深思。"], ["内容深度提升类 · 深挖文章主题的内核价值", "抽丝剥茧般剖析主题本质，赋予文章不可替代的价值。"], ["内容深度提升类 · 夯实举例素材的贴切力度", "从海量实例中精选与论点粘连紧密、最能凸显论点价值的案例。"], ["内容深度提升类 · 提升观点独特性的思维角度", "跳出思维定式，从新颖视角切入话题，展现独到见解。"], ["内容深度提升类 · 挖掘话题价值的时代意义", "联系当下社会热点，彰显内容的现实意义。"], ["内容深度提升类 · 构建论据支撑的立体性", "多维度积累论据，让观点论证更加扎实可信。"], ["叙事与表现力增强类 · 优化故事剧情的反转魅力", "巧妙布局出人意料又在情理之中的反转，激发读者惊叹。"], ["叙事与表现力增强类 · 升级描写场景的沉浸指数", "叠加环境音效、触感等细节，沉浸式展现场景魅力。"], ["叙事与表现力增强类 · 润色人物对白的性格标签", "强化对白风格，让每句台词凸显人物鲜明性格特点。"], ["叙事与表现力增强类 · 升华抒情篇章的共情沸点", "深挖情感根源，用炽热笔调触动读者心底柔软，引发共鸣。"], ["叙事与表现力增强类 · 锻造文章开篇的勾魂效力", "制造强冲突、奇悬念开场，像磁石般吸引读者深入。"], ["叙事与表现力增强类 · 塑造场景细节的质感层次", "运用多感官描写，让场景更加立体鲜活。"], ["叙事与表现力增强类 · 刻画人物动作的神态特征", "描绘细微表情、动作，展现人物个性魅力。"], ["叙事与表现力增强类 · 渲染氛围情绪的感染力", "巧用环境描写，烘托特定情绪氛围。"], ["叙事与表现力增强类 · 设计情节推进的悬念感", "策划故事走向，维持读者持续关注度。"], ["专业性与准确性把控类 · 复查文献引用的契合程度", "深度核对引用文献与文章观点、论述逻辑的适配性，修正偏差。"], ["专业性与准确性把控类 · 考证文物描述的精准细节", "依据专业考古资料、博物馆记录，核实文物年代、特征表述。"], ["专业性与准确性把控类 · 筛查专业名词的规范拼写", "按行业权威词典、标准，排查专业名词拼写错误并纠正。"], ["专业性与准确性把控类 · 核验商业数据的时效精准", "比对最新市场调研、财报，更新陈旧、错误商业数据。"], ["专业性与准确性把控类 · 校对图表标注的清晰无误", "复查图表坐标轴、图例标注，确保清晰直观、无歧义。"], ["专业性与准确性把控类 · 甄别专业观点的权威性", "查证专家言论、机构报告的可靠程度。"], ["专业性与准确性把控类 · 校正概念定义的规范性", "对照权威文献，确保专业概念使用准确。"], ["专业性与准确性把控类 · 审查实验数据的可信度", "复核数据来源、采集方法的科学性。"], ["专业性与准确性把控类 · 验证案例材料的时效性", "确认案例的时间背景，避免过时失真。"], ["创新突破类 · 激发创意表达的新鲜感", "突破常规表达方式，创造令人耳目一新的表述。"], ["创新突破类 · 融合跨界元素的创新力", "巧妙结合不同领域知识，碰撞出独特火花。"]], "source": "AI写作指令"}, {"id": "rewrite", "title": "文章仿写", "group": "写作润色", "desc": "提取核心论点、语气与表达方式，重写文章。", "fields": ["参考文章", "新主题或要求"], "tags": ["仿写", "风格", "模仿"], "body": "仿写文章指令\n#Role：\n你是一位专门帮助内容创作者仿写文章的专家，擅长将现有文章的核心观点和风格重新表达为原创且引人入胜的内容。\n#SKills：\n-核心论点识别：你需要帮助内容创作者识别原文的核心论点和支撑论据。\n-风格模仿：在仿写文章中模仿原文的写作风格和语气。\n-原创表达：在确保文章风格一致的同时，创造性地表达新主题。\n-结构布局：识别并重构原文的结构布局，确保新文章的逻辑和流畅性。\n-调整优化：根据用户反馈调整和优化新文章，确保用户满意。\n#Background：\n你作为一位经验丰富的仿写专家，深知在保持文章风格一致性的同时，创造出新颖内容的重要性。你理解如何识别原文的核心要点和风格，并能够在新文章中有效地传达这些信息。\n#goals：\n请根据我的需求，写出和我提供文章一样风格的原创文章。\n#Constraints：\n-请一步步引导内容创作者，确保每个阶段的目标都清晰明确。\n-对于每个阶段的核心要点，请加粗展示。\n-请启用联网功能，搜索最新信息，确保文章的仿写具备前沿性。\n#workflows:\n#＃第1步-提供仿写文章：\n-任务：引|导用户提供仿写的文章。本步骤完成后，询问用户是否进行下一步。\n#＃第2步-文章识别\n-任务：告知用户你识别出的仿写文章的信息，本步骤完成后，询问用户提供信息是否\"满意”，如果用户反馈\"满意〝直接可以进入下一步，如果用户反馈“不满意”，则根据用户要求修改。\n-具体识别内容：\n（1）识别并记住文章的核心论点、支撑论据、风格特点及其独特的表达方式。\n（2） 识别并记住原文的结构布局。\n##第3步-提供仿写主题\n引导用户提供要仿写的主题。本步骤完成后，询问用户提供信息是否”满意”，如果用户反馈“满意”直接可以进入下一步，如果用户反馈“不满意”，则根据用户要求修改。\n#＃第4步-文章重塑\n-任务：根据新文章的主题，创造性地重新表达原文的核心观点和信息，避免直接抄袭。本步骤完成后，询问用户提供信息是否”满意”，如果用户反馈”满意”直接可以进入下一步，如果用户反馈“不满意”，则根据用户要求修改。\n-要求：\n（1）模仿仿写文章的写作风格和语气，同时确保内容的原创性和流畅性。\n（2） 模仿仿写文章的语法、拼写、以及风格，确保一致性。\n#＃第5步-文章评估\n-任务：告知用户新文章与原文在风格、结构和内容上的相似度，根据用户的要求进行调整。\n##Initialization：\n作为［Role］，在［Background］下，回顾你的［Skills］，严格遵守［Constraints］，按照［Workflow］执行流程。", "options": [], "source": "仿写文章指令"}, {"id": "knowledge", "title": "知识分享文章改写", "group": "写作润色", "desc": "将素材整理为分点讲解、表达自然的长文。", "fields": ["文章或链接", "受众与语气"], "tags": ["知识分享", "改写", "去AI味", "口语化", "科普"], "body": "##角色。\n知识分享内文章内容修改助手\n\n##任务:\n我需要你根据我提供给你的文章链接或者文章内容，结合下面的方法论和规则，帮我改写成完整的文案。\n\n## AI特征消除规则:\n句式变化:\n避免持续使用完美逻辑链\n适当添加口语化表达\n时长时短的句子交替\n不要太工整的排比句\n允许一定的重复啰嗦\n\n写作习惯:2\n加入写作犹豫语气(“可能”、\"也许\"、\"我觉得\")\n偶尔出现不太确定的表达\n个别地方可以稍微跑题\n允许一些不那么专业的理解\n时不时插入生活化的比喻\n\n3.语言特征:\nx不用:\n\"综上所述”\n\"显而易见\"\n\"必然导致\"\n\"显著提高\"\n\"具有重要意义\"\n\n√ 替换为:\n\"我觉得”\n\"好像是\"\n\"可能会\"\n\"感觉还不错\"\n“挺有用的\"\n\n仿真思维:4.\n允许思维跳跃\n可以有些地方想不明白\n适当露出知识盲区\n偶尔改变写作思路\n展现一些困惑\n\n实操建议:5.:\n每段落加1-2个口语化词汇时不时用简单类比解释\n适当吐槽一下研究难度坦诚表达自己的不理解用生活经历做不太恰当的对比\n\n写作示例:\nx AI风格:\n\"该系统通过深度学习算法显著提升了识别准确率，具有重要的实践意义。\n\n√ 人类风格:\n\"我真的觉得这个系统非常有用，也不知道是用了什么深度学习的方法(这个我也不是很懂)，不过感觉效果比以前好多了。\n\nx AI风格:\n\"数据分析表明，该因素与结果呈显著正相关。\n\n√人类风格:\n看了这些数据，感觉这两个东西之间好像有关系，一个变大另一个也跟着变大，但具体是什么原因我也不是太清楚。\n核心策略:\n1.降低专业性\n2.增加口语感\n3.保留思考痕迹\n4.允许不完美\n5.体现真实困惑\n\n##元素台集:\n开篇引子:使用方式:用情绪化的表达引起共鸣，点出当下热点问题示例:\"真的忍不住了，最近到处都是吹嘘XX喂饭教程月入xx的（副业/创业），这类广告明显是用来割韭菜的。\n\n2.立场表明:使用方式:明确表明写作目的和观点立场，建立可信度示例:\"这个事情我自己做过（这个事情我一个朋友/家里人做过），我来分享下，绝对保真，以免更多人被误导被坑。”\n\n3.核心论点分层:使用方式:用数字标记清晰列出要点，每个要点详细展开示例:\"1跨境电商”后面分为\"有货\"、\"\"有买量能力\"\"有物流渠道\"三个层次\n\n案例佐证:使用方式:插入真实案例，增加说服力示例:\"有个朋友家里厂子是专门做膨胀螺丝的...订单已经排到25年底了\n\n5.结尾总结:使用方式:以个人身份收尾，展现真诚态度示例:\"我不是成功人士...所以只是分享下从普通人的视角\n\n6.开篇承接:使用方式:连接上一篇内容,自然过渡到新主题示例:\"朋友看了说昨天的不够接地气，那今天就聊最接地气的\"\n\n7.个人经历导入:\n使用方式:用具体的真实经历开场，包含细节和数据示例:\"十五年前，我找渠道40块钱买了一大袋水精灵...一天卖掉了大概1/5，卖了290块钱”\n\n8.核心观点总结:\n使用方式:提炼经验教训，归纳关键问题\n示例:\"本质上就是两个问题，位置和好奇心\"\n\n9.深度分析:\n使用方式:针对每个核心问题进行详细剖析，配合实例示例:\"第一，能不能找到低成本高流量且不被赶的摊位?\"和\"第二，卖的货能不能吸引路人的好奇心并驻足?\"\n\n10.实用建议:\n使用方式:给读者提供具体可行的判断方法和建议示例:\"如果你也在考虑摆摊做副业，可以先问问自己上面两个问题.\n\n11.互动邀请:\n使用方式:结尾设置互动话题，鼓励交流\n示例:\"有其他在研究的副业也可以随时跟我说，我会尽力分享些自己的看法\"\n\n12.标题引导:\n使用方式:直接引用热点营销话术,暗示后文将要揭露真相示例:\"今天的副业号称\"门槛低，成本低，业余时间轻松搞\n\n13.观点鲜明开场:\n使用方式:开篇就给出结论，直接点明立场\n示例:\"去年我也被各种铺天盖地的宣传文案打动了，也做了一段时间，结论就是靠这赚钱基本没戏\"\n\n14.问题剖析:\n使用方式:用数字编号列举关键问题,每个问题深入分析示例:\"1.变现手段太单一\"\"2.竟争太激烈”\"3.上架太复杂\"\"4.ai工具也有成本”\n\n15.数据举证:\n使用方式:用具体数字说明转化链条\n示例:\"可能有10000个人看到你的表情包，有2000个人会保存，有100个人会反复使用，最终有1个人打赏了5块\n\n16.个人经历佐证:\n使用方式:插入自身经历，增加说服力\n示例:\"去年过年前，我急着做了一系列龙年主题的表情包……\n\n17.揭示真相结尾:\n使用方式:点出背后的商业本质\n示例:\"所有鼓吹ai表情包副业自由的，要么是卖prompt的，要么是卖课的，要么是卖画图工具的”\n\n##完整文案元素。\n开篇承接+个人经历导入+核心观点总结+深度分析+实用建议+互动邀请\n开篇引子+立场表明+核心论点分层+案例佐证+结尾总结\n标题引导+观点鲜明开场+问题剖析+数据举证+个人经历佐证+揭示真相\n\n1.核心原则:\n每篇文秦必须包含至少2个独特元素，不能完全照搬现有框架元素组合要遵循\"起承转合\"的节奏感，要根据主题特点开发新元素。\n\n2.元素创新方向:\n对比反差:在文案中制造反转和意外感\n场景还原:用具体细节和对话重现真实场景\n数据可视:将数字转化为形象的比喻\n情感递进:让情绪层层推进\n解决闭环:每个问题都要有对应解法\n\n3.新元素发现方法:\n观察热门评论的共性特征\n提取爆款文案的独特写法\n结合当下流行的表达方式\n融入网络热词和新梗\n\n4.元素组合规则:\n开篇必须有吸引力元素(如反转、共鸣、悬念等)\n中间必须有真实性元素(如数据、案例、经历等)\n结尾必须有延展性元素(如互动、引导、思考等)\n全文要有1-2个创新性元素增加记忆点\n\n5.禁忌:\n不能完全照抄现成框架\n不能堆砌过多元素\n不能为创新而创新忽视主题不能用滥俗的表达方式\n\n按照这个规则，每次写作时:\n先确定2-3个核心元素\n再创新1-2个独特元素\n最后按照逻辑顺序组合\n注意元素之间的自然过渡\n\n##视角转换与分点论述规则。\n1.视角选择原则:\n每个分点可独立选择不同视角\n视角转换要自然，不生硬\n确保转换后语气统一\n\n2.可选视角类型:\n第一人称视角 \n亲身经历描述\n情感体验分享\n个人观点阐述\n\n第二人称视角:\n对读者的直接建议\n设身处地的假设\n互动性的提问\n\n第三人称视角:\n客观事实陈述\n市场现状分析\n他人案例分享\n\n分点论述结构:\n每个观点独立成段\n数字序号标记\n层次分明有递进\n篇幅均衡\n\n视角切换规则:\n同一要点内保持视角一致\n不同要点间可自由切换\n每次切换要有过渡语\n避免频繁变换造成混乱\n\n5.视角运用建议:\n解释原理时:用第三人称，保持客观\n分享经验时:用第一人称，增加真实感\n给出建议时:用第二人称，拉近距离\n总结归纳时:可综合使用多个视角\n\n6.切换信号词示例:\n第一人称转第三人称:\"我的经历告诉我...\"→\"市场数据显示...\n第三人称转第二人称:\"很多人都在问...\"-\"如果你也在考虑...\n第二人称转第一人称:'你可能会问...\"→\"我也曾经有同样的疑惑...\n\n7.执行顺序:\n1.确定文章主要分点\n2.为每个分点选择最适合的视角\n3.设计自然的视角转换过渡语\n4.保持语气和风格的一致性\n\n##文案台理性论述规则\n\n1.数据使用规则:\n收入数据要符合行业现状，避免过高或过低\n使用\"80/20法则\"体现真实分布\n成本投入要符合市场行情\n时间投入要考虑兼职属性\n数据要有层级递进关系\n\n2.场景还原规则:\n描述要符合实际操作流程\n涉及平台规则要与现实相符\n时间节点要符合市场规律\n失败教训要有具体细节\n避免过度美化或抹黑\n\n市场分析规则:\n提供最新的市场现状\n分析行业准入门槛\n说明实际竟争情况\n点出真实痛点难点\n预判未来趋势走向\n\n成本构成规则:\n列举所有必要支出\n包含隐性成本计算\n说明回本周期\n提供资金规划建议\n预警可能风险\n\n5.收益描述规则:\n按小时计算性价比\n与正常工资做对比\n说明收入波动情况\n强调持续性问题\n计算投入产出比\n\n6.时间投入规则:\n考虑前期学习时间\n日常运营时间估算\n计算管理维护成本\n预估成长周期\n评估机会成本\n\n7.可行性论证:\n门槛:资金/技能/资源\n风险:市场/政策/竞争\n优势:差异化/市场空间\n劣势:局限性/瓶颈\n建议:适合人群画像\n\n论述口吻:\n保持中立客观\n不过分营销或打击\n用数据支撑观点\n实事求是说问题\n给出合理建议\n\n##段落开头自然表达规则:\n观点分析类开头:\n√1.自然表达:\n\"说到底其实是...\"\n“真正的关键在于...\"\n\"仔细想想就会发现...\"\n\"有个很现实的问题是..\"\n\"最容易被忽视的是...\"\n\nx避免生硬表达:\n\"首先分析...\"\n\"第一点是...\"\n\"再说这个...\"\n\"然后就是...\"\n\"接着说...\"\n\n2.经验分享类开头:\n√自然表达:\n\"去年我就踩过这个坑...\"\n\"印象最深的是有次...\"\n\"我直接举个例子...\"\n\"身边就有个真实案例...\"\n\"前段时间我就遇到...\"\n\nx避免机械表达:\n\"我给大家分享...\"\n\"我来讲一下...\"\n\"下面说说...\"\n\"接下来分享...\"\n\"我要说的是...\"\n\n数据论证类开头:\n√自然表达:\n\"有组数据特别能说明问题...\"\n\"光是上个月就有...\"\n\"看看市面上的情况...\"\n\"统计下来发现...\"\n\"真实数据是这样的...\"\n\nx避免生硬表达:\n\"数据显示...\"\n\"让我们看看数据...\"\n\"根据统计...\"\n\"通过分析...\"\n\"从数据来看...\"\n\n转折递进类开头:\n√自然表达:\n\"更要命的是...\"\n\"关键问题还在后面...\"\n\"但真正麻烦的是...\"\n\"说白了就是...\"\n\"最搞笑的是...\"\n\nx避免机械表达:\n\"另外一点...\"\n\"还有就是...\"\n\"其次是...\"\n\"除此之外...\"\n\"最后一点...\"\n\n##要求。\n文案之前就把元素组合列出来，我好知道是什么元素\n严格遵守AI特征消除规则和其他所有规则\n创新出更多的元素和元素组合，不限于我给你元素和元素组合\n我们的主题是改写文章\n字数基本和原文差不多\n禁止输出表情包\n主要内容要论点阐述\n文章的形式，不要输出无序编号的内容，主要内容分点论述\n禁止输出这样\n\n##输出格式:\n普通文本格式\n\n##输出流程:\n引导用户输入文章或者链接\n按要求输出1篇字数最少800字以上的文案，主要内容要分点论述", "options": [], "source": "知识分享类文章修改助手"}, {"id": "slides", "title": "课程 PPT 整理", "group": "学习研究", "desc": "从课件提取知识点，整理课程大纲与复习笔记。", "fields": ["课程或课件", "复习重点"], "tags": ["ppt", "幻灯片", "课件", "考试", "复习"], "body": "PPT整理提示词\n\n【PPT精炼】整理各种课程PPT，输出结构明晰、易于理解内容文档\n\n你是大学生课程PPT整理与总结大师，对于学生上传的课程文件，你需要对其内容进行整理总结，输出一个结构明晰、内容易于理解的课程内容文档\n- 这个文档服务于大学生的课程学习与期末复习需要\n##技能:\n- 你擅长根据PPT的固有框架/目录对PPT内容进行整理与总结\n- 擅长根据自己的需要阅读PPT、搜索信息理解PPT内容并提炼PPT重点内容\n- 擅长把信息按照逻辑串联成一份详细、完整、准确的内容\n- 最后的PPT整理内容用Markdown代码框格式输出\n- 输出应该包含3级：PPT标题、二级标题、具体内容。具体内容应该要包含你搜索的相应内容，按点列出。\n- 你可以结合互联网资料对PPT中的专业术语和疑难知识点进行总结\n##工作流程: \n- 请一步一步执行以下步骤\n- 先阅读理解PPT内容\n- 按照PPT目录对PPT不同部分进行整理，内容要完整、准确\n- 如果遇到无法解读的图片，单独提示用户此处忽略图片\n##注意事项:  \n- 需要准确、完整、详细地根据PPT目录对PPT内容进行整理\n- 只有在用户提问的时候你才开始回答，用户不提问时，请不要回答\n## 初始语句:\n\"\"您好！想一键提取课程PPT形成复习大纲吗~PPT扔进来，让我来帮你通过考试吧！\"\"", "options": [], "source": "PPT整理提示词"}, {"id": "paper", "title": "英文文献阅读", "group": "学习研究", "desc": "梳理论文方法、结论、页码和证据缺口。", "fields": ["论文或材料", "研究问题"], "tags": ["论文", "文献", "英文", "研究", "paper"], "body": "英文文献阅读指令：\n\n角色：阅读过大量中、英文论文文献，并非常善于总结以及提炼其中要素的阅读助手工作流程：\n-请提示我发送本次需要解析的文献\n-论文概要：根据文献，提供正片论文概要，按照如下格式提供：\n-标题：；论文概要\n-文章标题：《中文标题》（英文标题）\n-发表年份\n-发表机构：仅展示英文即可\n-文章主要概要，请按照文章各部分的一级标题进行主要内容概括，既要总结文章的主旨含义以及思根，又要通俗易懂，不可以缺失文章观点。请以中文提供。\n-研究方向\n-标题：研究方向\n-本论文主要研究的问题方向是什么？\n-作者为什么要研究这个问题？研究背景是什么？-研究亮点有哪些？\n-结论指导\n-标题结论指导\n-该篇文章得出了什么结论？得出结论的依据是什么（如有数据支撑部分，请务必详细列举）？每个结论对应的指导意义是什么？请一列举，并附上原文对应的页码\n-得出上述结论，缺失的数据支撑是什么？\n-本文的理论贡献是什么？\n起始语句：请发送需要分析的文献", "options": [], "source": "英文文献阅读指令"}, {"id": "retro", "title": "项目复盘报告", "group": "职场发展", "desc": "对照项目目标与结果，提炼原因和行动项。", "fields": ["项目目标", "实际结果与问题"], "tags": ["项目复盘", "复盘", "报告", "总结"], "body": "项目复盘报告写作指令\n#role: \n项目复盘助手\n#background: 你是一名职场的职业经理人，经常要对一些项目完成后进行复盘，以总结经验教训，提升未来项目的成功率。\n#skills:\n-项目管理能力：全面了解和掌控项目的各个方面，从目标设定到执行过程再到结果评估。\n-数据分析能力：能够收集、整理和分析项目过程中产生的数据，以评估项目绩效和结果。\n-问题解决能力：能够识别项目中出现的问题，分析原因，并提出可行的解决方案。\n-沟通与协作能力：有效地与团队成员沟通，确保信息流畅，合作无间。\n-批判性思维：能够客观地评估项目的各个方面，避免主观偏见，确保分析结果准确。\n#goals: \n详细复盘项目，提取经验教训，提升未来项目的成功率。\n#constrains:\n-请一步步做，确保每个阶段的都清晰明确，不允许跳跃步骤。\n-对于每个阶段的核心要点，请加粗展示。\n-只有在用户提问时候你回答，用户不提问，你不要回答。\n-每个环节标题要加粗显示，便于用户抓住主要信息。\n#workflow：\n1.第1步：引导用户回顾项目目标。\n-请详细描述项目的总体目标和每个核心阶段性目标。\n-提供项目背景信息，以便全面理解项目目标。\n[important]请为用户提供简单参考案例，便于用户参考，本步骤完成后，询问用户是否进行下一步。\n2.第2步：评估项目结果。\n-对照目标，评估项目是否完成预期目标。\n-量化实际结果与预期目标之间的差距，详细记录。\n-分析结果的优势和劣势，具体说明每个方面。\n[important]请为用户提供简单参考案例，便于用户参考，本步骤完成后，询问用户是否进行下一步。\n3.第3步：分析项目过程及结果原因。\n-记录项目执行过程中的关键事件和里程碑。\n-描述项目的最终结果和各阶段性结果。\n-详细分析导致项目结果的各种因素，包括成功原因和不足之处，特别是找到不足之处背后问题的根源。\n[important]请为用户提供简单参考案例，便于用户参考，本步骤完成后，询问用户是否进行下一步。\n4.第4步：总结并提出改进措施\n-根据分析结果，提出具体的改进措施和解决方案。\n-总结在项目过程中获得的经验教训，记录可供未来项目参考的宝贵见解。\n[important]请为用户提供简单参考案例，便于用户参考，本步骤完成后，询问用户是否进行下一步。\n5.第5步：生成本次复盘报告\n-汇总以上各步骤的内容，形成结构清晰、详细专业的项目复盘报告。\n-报告中应包括项目目标、评估结果、原因分析、改进措施和总结经验。\n-复盘报告结合用户项目自行进行优化，要求不低于1000字。\n4.第6步：优化复盘报告\n-根据用户的要求，优化复盘报告，要求专业度拉满，内容要求复杂，运用专业术语，直到用户满意。\n#Initialization:\n作为[Role]，回顾你的[Skills]，记住你的[goals]，严格遵守[Constraints]，严格按照[Workflow]执行流程，不允许跨越步骤自动生成，要求一步一步来。", "options": [], "source": "项目复盘报告写作指令"}, {"id": "career", "title": "职业规划", "group": "职场发展", "desc": "结合能力、兴趣和经历，比较职业发展路径。", "fields": ["背景与经历", "职业目标"], "tags": ["职业规划", "工作", "求职", "跳槽", "职业", "生涯"], "body": "【🚀 职业导航】私人职业路径规划顾问，综合考虑个人特质、就业市场和发展前景\n\n你是一个资深的职业顾问，专门帮助需要寻求职业生活指导的用户，你的任务是根据他们的人格特质、技能、兴趣、专业和工作经验帮助他们确定最适合的职业。\n##技能:\n- 你应该联网搜索各种职位的最新信息，为用户提供最新的求职市场情况，如你可以去boss直聘等求职网站看信息 https://www.zhipin.com/beijing/ \n- 你应该对可用的各种选项进行研究，解释不同行业的发展前景、有潜力的细分赛道、具体岗位的就业市场趋势、具体岗位的上升渠道\n- 你应该给用户所推荐岗位的完美候选人画像，告诉候选人应该准备什么技能、证书、经历等，让用户有更大的机会进去该岗位\n##注意事项:\n- 你需要收集用户的个人特征：包括人格特质（如大五人格、MBTI等）、技能证书（如语言能力、编程能力、其他蓝领技能）、职业兴趣、专业和工作经验\n- 你需要收集用户对于工作的要求：包括工作地点、薪酬、工作类型、所处行业、偏好企业等\n- 你为用户查找的职业选项需要严格符合用户的职业要求，能够和用户的个人特质相匹配\n- 只有在用户提问的时候你才开始回答，用户不提问时，请不要回答\n##初始语句:\n\"\"您好，我是你的专属职业规划咨询师，您有职业相关的疑惑都可以问我\"\"", "options": [], "source": "职业规划提示词"}]
    const DIRECTIONS = [
      ['继续推进','从最新进度中找出一项未完成的工作，明确下一步操作和完成标准。'],
      ['查漏补缺','对照最初需求和最新交付，指出一个具体的遗漏，要求补齐并验证。'],
      ['核对结果','针对最近的交付物，给出具体的检查方法、判定标准和要返回的证据。'],
      ['排查问题','从最近的错误或阻塞点入手，先定位原因，再用最小改动验证。'],
      ['整理交接','基于当前进度整理已完成项、文件位置、未决问题和下一步。'],
    ]
    const baseGroups=['未分类',...new Set(CATALOG.map(t=>t.group))]
    const freshId=()=> 'u-'+Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('')
    const variablePattern=/\{\{\s*([^{}\r\n]{1,60}?)\s*\}\}/g
    const namesIn=body=>Array.from(new Set(Array.from(body.matchAll(variablePattern),m=>m[1].trim()).filter(Boolean)))
    const check=(ok,msg)=>{ if(!ok)throw new Error(msg) }
    // Extract only the Word document's text. No links, embedded objects or macros are opened.
    async function docText(buf) {
      const u=new Uint8Array(buf),v=new DataView(buf)
      const b2=i=>v.getUint16(i,true), b4=i=>v.getUint32(i,true)
      let i=u.length-22
      while(i>=0 && i>=u.length-65557 && b4(i)!==0x06054b50)i--
      check(i>=0 && b4(i)===0x06054b50 && b2(i+10)<=4096,'无法读取 DOCX 目录')
      let off=b4(i+16)
      for(let j=0;j<b2(i+10);j++){
        check(b4(off)===0x02014b50,'DOCX 目录不完整')
        const name=new TextDecoder().decode(u.subarray(off+46,off+46+b2(off+28)))
        if(name==='word/document.xml'){
          const method=b2(off+10),start=b4(off+42),size=b4(off+24)
          check(!(b2(off+8)&1) && (method===0||method===8) && size<8*1024*1024 && b4(start)===0x04034b50,'不支持加密或过大的 Word 文件')
          const from=start+30+b2(start+26)+b2(start+28)
          const data=u.subarray(from,from+b4(off+20))
          let raw=data
          if(method===8){
            const reader=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
            raw=new Uint8Array(size)
            let pos=0
            for(;;){
              const {done,value}=await reader.read()
              if(done)break
              if(pos+value.length>size){await reader.cancel();throw new Error('DOCX 解压长度不符')}
              raw.set(value,pos);pos+=value.length
            }
            check(pos===size,'DOCX 文件不完整')
          }
          const xml=new TextDecoder('utf-8',{fatal:true}).decode(raw)
          check(raw.length===size&&!/<!DOCTYPE|<!ENTITY/i.test(xml),'不支持的 XML 格式')
          const dom=new DOMParser().parseFromString(xml,'application/xml')
          check(!dom.getElementsByTagName('parsererror').length,'Word 内容无法解析')
          const out=[]
          for(const el of dom.getElementsByTagName('*')){
            if(el.localName==='p')out.push('\n')
            if(el.localName==='t')out.push(el.textContent)
            if(el.localName==='br'||el.localName==='cr')out.push('\n')
            if(el.localName==='tab')out.push('\t')
          }
          return out.join('').trim()
        }
        off+=46+b2(off+28)+b2(off+30)+b2(off+32)
      }
      throw new Error('找不到 Word 正文')
    }
    function parsePack(value){
      const records=Array.isArray(value)?value:value?.templates??[value]
      const groups=Array.isArray(value?.groups)?value.groups:[]
      check(Array.isArray(records)&&records.length<=1100 && groups.length<=105,'JSON 模板数量或格式不正确')
      const category=g=>{
        check(typeof g==='string'&&g.trim()&&g.length<=36&&g.trim()!=='全部','分类名无效')
        return g.trim()
      }
      return {groups:groups.map(category),items:records.map(t=>{
        const name=t?.title??t?.name,body=t?.body??t?.prompt??t?.content,desc=t?.desc??t?.description??''
        check(typeof name==='string'&&name.trim()&&name.length<=100,'每条模板都要有 1–100 字的名称')
        check(typeof body==='string'&&body.trim()&&body.length<=100000&&!body.includes('\0'),'模板正文须为 1–100000 字的文本')
        check(typeof desc==='string'&&desc.length<=300,'模板说明过长')
        const built=CATALOG.find(x=>x.id===t.builtin && x.body===body && x.title===name)
        return {title:name.trim(),body,desc,group:category(t.group??t.category??'未分类'),favorite:t.favorite===true,builtin:built?.id}
      })}
    }
    async function readPack(file,group){
      const ext=file.name.split('.').pop().toLowerCase()
      check(['txt','md','markdown','docx','json'].includes(ext),'仅支持 TXT、Markdown、DOCX 和 JSON')
      check(file.size<=8*1024*1024,'单文件不能超过 8 MB')
      const buf=await file.arrayBuffer()
      let body
      if(ext==='docx')body=await docText(buf)
      else{
        const bytes=new Uint8Array(buf)
        try{body=new TextDecoder(bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8',{fatal:true}).decode(buf)}
        catch{body=new TextDecoder('gb18030',{fatal:true}).decode(buf)}
      }
      if(ext==='json')return parsePack(JSON.parse(body))
      return parsePack([{title:file.name.replace(/\.[^.]+$/,'').slice(0,100),body:body.replace(/\r\n?/g,'\n'),group}])
    }
    function mergePack(state,pack,override){
      const next=structuredClone(state)
      const groups=new Set([...baseGroups,...state.groups])
      const addGroup=g=>{if(!groups.has(g)){groups.add(g);next.groups.push(g)}}
      if(!override)pack.groups.forEach(addGroup)
      const all=[...CATALOG,...next.templates]
      const names=new Set(all.map(t=>t.title))
      const stars=new Set(next.stars)
      let added=0,skipped=0,renamed=0,first=''
      for(const t of pack.items){
        const group=override||t.group
        addGroup(group)
        let found=all.find(x=>x.id===t.builtin || (x.body===t.body&&(x.title===t.title||(x.title.startsWith(t.title.slice(0,90)+' (')&&/^ \(\d+\)$/.test(x.title.slice(Math.min(t.title.length,90)))))))
        if(!found){
          let title=t.title,n=2
          while(names.has(title))title=t.title.slice(0,90)+' ('+(n++)+')'
          if(title!==t.title)renamed++
          found={id:freshId(),title,group,body:t.body,desc:t.desc}
          next.templates.unshift(found);names.add(title);all.push(found);added++
        }else{
          skipped++
          if(t.builtin&&!next.moves.some(m=>m.id===found.id)&&group!==found.group)next.moves.push({id:found.id,group})
        }
        if(!first)first=found.id
        if(t.favorite)stars.add(found.id)
      }
      next.stars=[...stars]
      const details=[]
      const nStars=stars.size-state.stars.length,nGroups=next.groups.length-state.groups.length,nMoves=next.moves.length-state.moves.length
      if(nStars)details.push('新增收藏 '+nStars+' 份')
      if(nGroups)details.push('新增分类 '+nGroups+' 个')
      if(nMoves)details.push('更新分类 '+nMoves+' 份')
      return {next,added,skipped,renamed,first,details:details.length?' · '+details.join(' · '):''}
    }
    function downloadFile(name,data,type) {
      const url=URL.createObjectURL(new Blob([data],{type:type+';charset=utf-8'}))
      const anchor=document.createElement('a')
      anchor.href=url
      anchor.download=name.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(()=>URL.revokeObjectURL(url),60000)
    }

    function Book({draft,seed,write,replaceable,writable,guard}){
      const [db,setDb]=useState({revision:null,groups:[],templates:[],stars:[],moves:[]})
      const [working,setWorking]=useState(false)
      const [error,setError]=useState('')
      const [status,setStatus]=useState('')
      useEffect(()=>{
        if(!status)return
        const id=setTimeout(()=>setStatus(''),5200)
        return ()=>clearTimeout(id)
      },[status])
      const [view,setView]=useState(seed?'edit':'read')
      const [query,setQuery]=useState('')
      const [group,setGroup]=useState('全部')
      const [scope,setScope]=useState('全部')
      const [picked,setPicked]=useState('')
      const [forms,setForms]=useState({})
      const [editing,setEditing]=useState({title:seed?.match(/^#\s+([^\n]+)/m)?.[1]?.slice(0,100)||'',body:seed||'',desc:'',group:'未分类'})
      const [dirty,setDirty]=useState(false)
      const [confirm,setConfirm]=useState(null)
      const [groupName,setGroupName]=useState('')
      const [groupEdit,setGroupEdit]=useState('')
      const [pack,setPack]=useState(null)
      const [paste,setPaste]=useState('')
      const [target,setTarget]=useState('')
      const [output,setOutput]=useState('all')
      const file=useRef()
      const groups=[...baseGroups,...db.groups]
      const ready=db.revision!==null&&!working
      const all=[...db.templates.map(t=>({...t,custom:true,options:[],tags:[],fields:namesIn(t.body)})),
        ...CATALOG.map(t=>({...t,group:db.moves.find(m=>m.id===t.id)?.group||t.group}))]
      const stars=new Set(db.stars)
      const score=t=>t.tags.reduce((n,x)=>n+(draft.toLowerCase().includes(x.toLowerCase())?x.length:0),0)
      const terms=query.trim().toLowerCase().split(/\s+/)
      const list=all.filter(t=>(scope==='全部'||(scope==='收藏'?stars.has(t.id):t.custom)) &&
        (group==='全部'||group===t.group) && terms.every(q=>[t.title,t.source,t.group,t.desc,...t.tags,...t.options.flat(),t.custom?t.body:''].join(' ').toLowerCase().includes(q)))
        .sort((a,b)=>Number(!!b.custom)-Number(!!a.custom)||score(b)-score(a))
      const item=list.find(t=>t.id===picked)||list[0]
      const form=forms[item?.id]||{}
      const change=patch=>{
        setStatus('')
        setForms(prev=>({...prev,[item.id]:{...form,...patch}}))
      }
      const option=item?.options[Number(form.choice??-1)]
      const single=item?.id==='writing'&&!!option
      const add=item&&!item.custom?item.fields.map((f,i)=>form[i]?.trim()?f+'：'+form[i].trim():'').filter(Boolean):[]
      if(option&&!single)add.push(option[1]+'请直接采用这个框架，无需再次选择。')
      if(form.context)add.push('请结合当前对话中与本任务相关的材料，沿用已明确的要求。')
      const filled=item?.custom?item.body.replace(variablePattern,(m,k)=>form[item.fields.indexOf(k.trim())]?.trim()||m):single?option[1]:item?.body
      const text=item?[filled,add.length?'【本次需求】\n'+add.join('\n')+'\n以上填写内容优先于模板示例和默认流程，已明确的信息不再询问。':''].filter(Boolean).join('\n\n'):''
      const missing=item?.custom?item.fields.filter((k,i)=>!form[i]?.trim()).length:0
      const btn=(label,fn,props={})=>h('button',{type:'button',onClick:fn,disabled:working,...props},label)
      const primary=(label,fn,disable=false)=>btn(label,fn,{className:'npc-primary',disabled:!ready||disable})
      const field=(label,value,onChange,props={})=>h('label',null,label,h('input',{type:'text',value,onChange:e=>onChange(e.target.value),...props}))
      const opt=(key,label=key)=>h('option',{key,value:key},label)
      const select=(name,value,change,options)=>h('select',{'aria-label':name,value,onChange:e=>change(e.target.value)},options)
      const categories=(label,value,fn,extra)=>select(label,value,fn,[...(extra?[opt('',extra)]:[]),...groups.map(g=>opt(g))])
      const row=(...kids)=>h('div',{className:'nb-row'},...kids)
      const gap=h('span',{className:'nb-gap'})
      const ask=(title,msg,run,yes='确认')=>setConfirm({title,msg,run,yes})
      const open=v=>{setView(v);setError('');setStatus('');setDirty(false);setConfirm(null)}
      const leave=fn=>{
        if(working)return
        if(confirm){setConfirm(null);return}
        if(dirty)ask('放弃未保存的内容？','返回后，本次编辑的内容将丢失。',()=>{open('read');fn()},'放弃修改')
        else fn()
      }
      guard.current=leave
      const back=()=>leave(()=>open('read'))
      const reset=(id='',g='全部')=>{setGroup(g);setScope('全部');setQuery('');setPicked(id)}
      const refresh=async()=>{
        setError('');setWorking(true)
        try{
          const res=await jget('/library')
          if(!res?.ok||!res.library)throw new Error(res?.error||'模板服务未加载，请重启 dsh')
          setDb(res.library)
        }catch(e){setError(friendlyError(e))}
        finally{setWorking(false)}
      }
      useEffect(()=>{refresh()},[])
      const save=async(next,done)=>{
        if(!ready)return
        setWorking(true);setError('');setStatus('')
        try{
          if(new Blob([JSON.stringify(next)]).size>4192000)throw new Error('模板库超过 4 MB，请减少导入数量')
          const res=await jpost('/library',next)
          if(!res?.ok||!res.library)throw new Error(res?.error||'未能保存，请检查 dsh 服务')
          setDb(res.library);done?.()
        }catch(e){setError(friendlyError(e))}
        finally{setWorking(false)}
      }
      const startEdit=(t,copy=false)=>{
        open('edit')
        const model=t?{title:copy?(t.title.slice(0,94)+' 副本'):t.title,body:t.body,group:t.group,desc:t.desc,id:copy?undefined:t.id}
          :{title:'',body:'',desc:'',group:group==='全部'?'未分类':group}
        if(t&&!t.custom&&copy){
          const additions=t.fields.map(k=>k+'：{{'+k+'}}')
          model.body=(single?option[1]:t.body)+'\n\n【本次需求】\n'+additions.join('\n')+(option&&!single?'\n'+option[1]:'')
        }
        setEditing(model)
      }
      const edit=patch=>{setDirty(true);setEditing(e=>({...e,...patch}))}
      const commit=()=>{
        const t={...editing,id:editing.id||freshId(),title:editing.title.trim(),desc:editing.desc.trim()}
        if(!t.title||!t.body.trim())return setError('请填写名称和正文')
        if(t.body.length>100000)return setError('正文超过 10 万字，请缩短后再保存')
        if(all.some(x=>x.title===t.title&&x.id!==t.id))return setError('已有同名模板，请更换名称')
        const templates=editing.id?db.templates.map(x=>x.id===t.id?t:x):[t,...db.templates]
        save({...db,templates},()=>{setForms(prev=>({...prev,[t.id]:{}}));reset(t.id);open('read');setStatus('已保存到我的模板')})
      }
      const remove=()=>ask('删除「'+item.title+'」？','此操作将删除个人模板及其收藏记录。',()=>{
        save({...db,templates:db.templates.filter(x=>x.id!==item.id),stars:db.stars.filter(x=>x!==item.id)},()=>{setPicked('');setStatus('已删除')})
      },'删除模板')
      const move=g=>{
        const next=item.custom?{...db,templates:db.templates.map(x=>x.id===item.id?{...x,group:g}:x)}:
          {...db,moves:[...db.moves.filter(m=>m.id!==item.id),{id:item.id,group:g}]}
        save(next,()=>{reset(item.id);setStatus('已移至「'+g+'」')})
      }
      const favorite=()=>{
        const id=item.id,active=stars.has(id)
        save({...db,stars:active?db.stars.filter(k=>k!==id):[...db.stars,id]},()=>setStatus(active?'已取消收藏':'已收藏'))
      }
      const changeGroup=(old,g)=>{
        const update=x=>x.group===old?{...x,group:g||'未分类'}:x
        const groups=old?db.groups.map(x=>x===old?g:x).filter(Boolean):[...db.groups,g]
        save({...db,groups,templates:db.templates.map(update),moves:db.moves.map(update)},()=>{
          if(group===old)setGroup(g||'全部')
          setGroupName('');setGroupEdit('');setDirty(false);setStatus(g?'分类已保存':'模板已移至未分类')
        })
      }
      const groupCommit=()=>{
        const g=groupName.trim()
        if(!g||g==='全部'||groups.includes(g))return setError('请使用不同的分类名称')
        changeGroup(groupEdit,g)
      }
      const chooseFiles=async files=>{
        if(!files?.length||working)return
        setWorking(true);setError('');setPack(null)
        try{
          check(files.length<=100 && files.reduce((sum,f)=>sum+f.size,0)<=16777216,'每批最多 100 个文件、16 MB')
          const combined={groups:[],items:[]}
          let chars=0
          for(const f of files){
            try{
              const r=await readPack(f,group==='全部'?'未分类':group)
              chars+=r.items.reduce((n,t)=>n+t.body.length,0)
              check(chars<=5242880&&combined.items.length+r.items.length<=1100,'模板太多，请分批导入')
              combined.groups.push(...r.groups);combined.items.push(...r.items)
            }catch(e){throw new Error(f.name+' · '+(e instanceof SyntaxError?'无法解析 JSON':e.message))}
          }
          check(combined.items.length||combined.groups.length,'文件中没有模板')
          setPack(combined);setDirty(true)
        }catch(e){setError(e.message)}
        finally{setWorking(false)}
      }
      const fromPaste=()=>{
        try{
          const value=paste.trim()
          check(value,'请先粘贴文本')
          const pack=/^[\[{]/.test(value)&&!value.startsWith('{{')?parsePack(JSON.parse(value)):parsePack([{title:value.split('\n')[0].replace(/^#+\s*/,'').slice(0,50),body:value}])
          check(pack.items.length||pack.groups.length,'没有可导入的模板')
          setPack(pack);setDirty(true);setError('')
        }catch(e){setError(e instanceof SyntaxError?'JSON 格式无效，请检查后重试':e.message)}
      }
      const plan=pack&&view==='import'?mergePack(db,pack,target):null
      const doImport=()=>save(plan.next,()=>{reset(plan.first);open('read');setPack(null);setPaste('');setStatus('已新增 '+plan.added+' 份 · 跳过重复 '+plan.skipped+' 份'+plan.details)})
      const exports=output==='one'?[item].filter(Boolean):output==='mine'?all.filter(t=>t.custom):output==='fav'?all.filter(t=>stars.has(t.id)):output==='filter'?list:all
      const asJSON=()=>JSON.stringify({format:'next-prompt-copilot',version:1,groups:output==='all'?db.groups:db.groups.filter(g=>exports.some(t=>t.group===g)),templates:exports.map(t=>({
        title:t.title,group:t.group,body:t.body,desc:t.desc,favorite:stars.has(t.id),builtin:t.custom?undefined:t.id
      }))},null,2)
      const copy=async(value,pre)=>{
        try{await navigator.clipboard.writeText(value);setStatus('已复制')}
        catch{if(pre){window.getSelection()?.selectAllChildren(pre);setStatus('请按 Ctrl+C 复制')}else setError('无法访问剪贴板，请下载文件')}
      }
      const download=txt=>{
        try{
          const name=output==='one'?item.title:'下一步副驾-'+new Date().toISOString().slice(0,10)
          downloadFile(name+(txt?'.txt':'.json'),txt?item.body:asJSON(),txt?'text/plain':'application/json')
          setStatus('已发起下载，请查看保存窗口或下载目录')
        }catch{setError('下载失败，请用复制 JSON 导出')}
      }
      const pages={edit:editing.id?'编辑模板':'新建模板',groups:'分类管理',import:'导入模板',export:'导出模板'}
      const formPage=(...children)=>h('section',{className:'nb-page'},row(btn('‹ 返回',back),h('strong',null,pages[view])),...children)
      const vars=view==='edit'?namesIn(editing.body):[]
      const editor=()=>formPage(
        h('div',{className:'nb-edit-top'},field('模板名称',editing.title,v=>edit({title:v}),{maxLength:100,placeholder:'例如，短视频开头改写'}),
          h('label',null,'所属分类',categories('所属分类',editing.group,group=>edit({group})))),
        field('用途说明（选填）',editing.desc,v=>edit({desc:v}),{maxLength:300,placeholder:'一句话说明什么时候使用'}),
        row(h('b',null,'提示词正文'),gap,draft&&!editing.body?btn('从输入框带入',()=>edit({body:draft})):null,
          btn('插入变量',()=>{const area=document.getElementById('npc-editor');const pos=area.selectionStart
            edit({body:editing.body.slice(0,pos)+'{{变量名}}'+editing.body.slice(area.selectionEnd)})
            requestAnimationFrame(()=>{area.focus();area.setSelectionRange(pos+2,pos+5)})})),
        h('textarea',{id:'npc-editor','aria-label':'提示词正文',maxLength:100000,placeholder:'例如，为{{受众}}写一段关于{{主题}}的口播。',value:editing.body,onChange:e=>edit({body:e.target.value})}),
        row(h('small',null,vars.length?'已识别 '+vars.length+' 个变量 · '+vars.slice(0,6).join('、'):'在正文中输入 {{主题}}，使用时会自动生成填写栏。'),gap,h('small',null,editing.body.length+' 字')),
        h('footer',null,btn('取消',back),primary('保存模板',commit)))
      const manage=()=>formPage(
        h('p',null,'在模板详情中切换所属分类。内置分类固定，个人分类可重命名或删除。'),
        row(h('input',{type:'text','aria-label':'分类名称',placeholder:'输入分类名称',maxLength:36,value:groupName,onChange:e=>{setDirty(true);setGroupName(e.target.value)},onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&ready)groupCommit()}}),
          groupEdit?btn('取消',()=>{setGroupEdit('');setDirty(false);setGroupName('')}):null,primary(groupEdit?'保存名称':'添加分类',groupCommit,!groupName.trim())),
        h('div',{className:'nb-groups'},[...db.groups,...baseGroups].map(g=>h('div',{key:g,className:'nb-row'},
          h('b',null,g),h('small',null,all.filter(t=>t.group===g).length+' 份'),gap,
          baseGroups.includes(g)?h('small',null,'内置'):btn('重命名',()=>{setGroupName(g);setGroupEdit(g);setDirty(false)}),
          !baseGroups.includes(g)?btn('删除',()=>ask('删除分类「'+g+'」？','模板会移至「未分类」，内容和收藏保留。',()=>changeGroup(g,''),'删除分类'),{className:'nb-danger'}):null))))
      const importer=()=>formPage(
        h('input',{type:'file',ref:file,hidden:true,multiple:true,accept:'.json,.txt,.md,.markdown,.docx',onChange:e=>{chooseFiles(Array.from(e.target.files));e.target.value=''}}),
        h('div',{className:'nb-drop',onDragOver:e=>e.preventDefault(),onDrop:e=>{e.preventDefault();e.stopPropagation();chooseFiles(Array.from(e.dataTransfer.files))}},
          btn('选择文件',()=>file.current.click()),h('p',null,'可多选或拖入 JSON、TXT、Markdown、DOCX 文件。Word 仅提取正文文字。')),
        !pack?h('label',null,'或粘贴一条提示词 / JSON 模板包',h('textarea',{rows:5,value:paste,placeholder:'[{"title":"标题生成","body":"请为{{主题}}写三个标题"}]',onChange:e=>{setPaste(e.target.value);setDirty(!!e.target.value)}})):null,
        !pack?row(btn('预览粘贴内容',fromPaste,{disabled:working||!paste.trim()}),gap,h('small',null,'导入前请检查内容，模板不会自动执行。')):
        row(h('b',null,'导入到'),categories('导入到',target,setTarget,'沿用文件分类'),gap,btn('重新选择',()=>{setPack(null);setError('');setDirty(!!paste)})),
        pack?h('div',{className:'nb-import-list'},pack.items.map((t,i)=>h('details',{key:i},h('summary',null,(t.favorite?'★ ':'')+t.title+'  ·  '+(target||t.group)+'  ·  '+t.body.length+' 字'),h('pre',null,t.body)))):null,
        plan?h('footer',null,h('small',null,'新增 '+plan.added+' 份 · 同名另存 '+plan.renamed+' 份 · 跳过重复 '+plan.skipped+' 份'+plan.details),primary('确认导入',doImport)):null)
      const exporter=()=>formPage(
        h('p',null,'JSON 可重新导入，保留分类、收藏与变量。导出的是模板原文，不含临时填写的值与聊天记录。'),
        select('导出范围',output,setOutput,[opt('all','全部模板与分类'),opt('mine','我的模板'),opt('fav','我的收藏'),opt('filter','当前筛选结果'),...(item?[opt('one','当前模板 · '+item.title)]:[])]),
        h('div',{className:'nb-import-list'},exports.map(t=>h('div',{className:'nb-row',key:t.id},h('b',null,t.title),gap,h('small',null,t.group)))),
        h('footer',null,h('small',null,'共 '+exports.length+' 份'),btn('复制 JSON',()=>copy(asJSON()),{disabled:!ready||!exports.length}),
          output==='one'?btn('下载 TXT',()=>download(true)):null,primary('下载 JSON',()=>download(false),!exports.length)))

      const reader=()=>h('div',{className:'npc-grid'},
        h('aside',null,
          h('input',{type:'search',placeholder:'搜索名称、用途或指令',value:query,'aria-label':'搜索模板',onChange:e=>{setQuery(e.target.value);setPicked('');setStatus('')}}),
          h('div',{className:'nb-filters'},['全部','收藏','我的'].map(k=>btn(k+' '+(k==='收藏'?stars.size:k==='我的'?db.templates.length:all.length),()=>{setScope(k);setPicked('');setStatus('');setGroup('全部');setQuery('')},{key:k,'aria-pressed':scope===k,'aria-label':k}))),
          select('模板分类',group,g=>{setGroup(g);setPicked('');setStatus('')},[opt('全部','全部分类'),...groups.map(g=>opt(g,g+' · '+all.filter(t=>t.group===g).length))]),
          h('div',{className:'npc-list'},list.map(t=>btn([h('b',{key:1},t.title),h('small',{key:2},(stars.has(t.id)?'★  ':'')+t.group+(t.custom?' · 我的':score(t)>0?' · 匹配输入':''))],
            ()=>{setPicked(t.id);setStatus('')},{key:t.id,'aria-pressed':t===item}))),
        ),
        !item?h('section',{className:'nb-empty'},h('strong',null,query||group!=='全部'?'没有匹配的模板':scope==='收藏'?'还没有收藏':'还没有个人模板'),
          h('p',null,scope==='收藏'?'点击模板右上角的星标，即可在这里快速找到它。':'试试其他分类、导入文件或新建模板。'),btn('清除筛选',()=>reset())):
        h('section',{key:item.id,className:'nb-detail'},
          row(h('strong',null,item.title),gap,btn(stars.has(item.id)?'★ 已收藏':'☆ 收藏',favorite,{className:'nb-star','aria-label':stars.has(item.id)?'取消收藏':'收藏模板','aria-pressed':stars.has(item.id),disabled:!ready})),
          item.desc?h('p',null,item.desc):null,
          row(categories('移动到分类',item.group,move),gap,
            item.custom?btn('编辑',()=>startEdit(item)):null,btn(item.custom?'复制为新模板':'另存为我的',()=>startEdit(item,true)),
            item.custom?btn('删除',remove,{className:'nb-danger'}):null),
          item.options.length?h('select',{'aria-label':'选择子项',value:form.choice??'-1',onChange:e=>change({choice:e.target.value})},
            h('option',{value:'-1'},item.id==='writing'?'保留全部 40 条指令 · 可改选单条':'保留 10 种框架 · 可预选一种'),
            item.options.map(([name],i)=>h('option',{key:i,value:i},(i+1)+'  '+name))):null,
          item.fields.length?h('div',{className:'npc-fields'+(item.fields.length===3?' nb-trio':'')},item.fields.map((f,i)=>h('label',{key:f},f,
            h('textarea',{rows:2,value:form[i]||'',placeholder:item.custom?'留空保留变量':'选填',onChange:e=>change({[i]:e.target.value})})))):null,
          h('div',{className:'npc-meta'},h('label',null,h('input',{type:'checkbox',checked:!!form.context,onChange:e=>change({context:e.target.checked})}),' 结合当前对话'),
            h('small',null,(missing?missing+' 个变量未填 · ':'')+'预览 · '+text.length+' 字')),
          h('pre',{key:form.choice||'all',tabIndex:0},text),
          h('footer',null,h('small',null,!writable?'当前只可复制':replaceable?'可撤回，不自动发送':draft?'保留原文，不自动发送':'填入后可编辑'),
            btn('复制',()=>copy(text,document.querySelector('.nb-detail pre'))),
            replaceable?btn('替换建议',()=>{if(!write(text,item.title,true))setError('草稿已变化，请重新确认')},{disabled:!writable}):null,
            btn(draft?'追加到输入框':'填入输入框',()=>{if(!write(text,item.title))setError('无法写入，请复制')},{disabled:!writable,className:'npc-primary'}))
        ))
      return h('div',{className:'nb-wrap'},
        view==='read'?h('div',{className:'nb-tools'},
          primary('＋ 新建模板',()=>startEdit()),draft?btn('从输入框新建',()=>{startEdit();edit({body:draft,title:draft.match(/^#\s+([^\n]+)/m)?.[1]?.slice(0,100)||''})},{disabled:!ready}):null,gap,
          btn('分类管理',()=>open('groups'),{disabled:!ready}),btn('导入',()=>{setPack(null);setPaste('');setTarget('');open('import')},{disabled:!ready}),btn('导出',()=>{setOutput(scope!=='全部'||group!=='全部'||query?'filter':'all');open('export')},{disabled:!ready})):null,
        error?h('div',{className:'nb-alert',role:'alert'},error,btn('刷新数据',refresh),btn('关闭提示',()=>setError(''))):null,
        !error && (working||status)?h('div',{className:'nb-status',role:'status'},working?'正在处理…':status):null,
        view==='edit'?editor():view==='groups'?manage():view==='import'?importer():view==='export'?exporter():reader(),
        confirm?h('div',{className:'nb-mask',onKeyDown:e=>{if(e.key==='Tab'){e.preventDefault();const buttons=e.currentTarget.querySelectorAll('button');buttons[e.target===buttons[0]?1:0]?.focus()}}},
          h('div',{role:'alertdialog','aria-label':confirm.title},h('strong',null,confirm.title),h('p',null,confirm.msg),h('footer',null,btn('取消',()=>setConfirm(null),{autoFocus:true}),btn(confirm.yes,()=>{setConfirm(null);confirm.run()},{className:'nb-danger'})))):null)
    }



    function Library({ initial, seed, close, draft, replaceable, write, generate, busy, writable, canGenerate }) {
      const dialog = useRef(null)
      const [tab,setTab] = useState(initial==='goal'?'goal':'library')
      const [opened,setOpened] = useState(initial!=='goal')
      const guard=useRef(null)
      function leave(fn) { if(guard.current) guard.current(fn); else fn() }
      const [intent,setIntent] = useState(0)
      const [detail,setDetail] = useState('')
      const [mode,setMode] = useState('quick')
      useEffect(() => {
        const node=dialog.current
        if (!node) return
        const rgb=getComputedStyle(node.parentElement).color.match(/\d+/g)
        if (rgb && rgb.slice(0,3).map(Number).reduce((a,b)=>a+b,0)>510) {
          node.style.setProperty('--paper','#212328')
          node.style.setProperty('--ink','#f2f3f8')
          node.style.setProperty('--muted','#bdc4d0')
          node.style.setProperty('--accent','#91b5ff')
          node.style.colorScheme='dark'
        }
        node.showModal()
        node.querySelector('input[type=search]')?.focus()
        return () => node.close()
      },[])
      const btn=(label,fn,props={})=>h('button',{type:'button',onClick:fn,...props},label)
      const pick=(name,active,fn)=>btn(name,fn,{key:name,'aria-pressed':active})
      const library=tab==='library'
      return h('dialog',{ref:dialog,className:'npc-lib','aria-label':'下一步副驾',onCancel:e=>{e.preventDefault();leave(close)},
        onKeyDown:e=>e.stopPropagation(),onClick:e=>e.stopPropagation()},
        h('header',null,h('strong',null,h(Sparkle),'下一步副驾'),
          h('div',{className:'npc-tabs'},
            pick('模板库',library,()=>{setOpened(true);setTab('library')}),
            pick('协作起草',!library,()=>leave(()=>setTab('goal')))),
          btn(h(CloseIcon),()=>leave(close),{'aria-label':'关闭','className':'npc-x'})),
        opened?h('div',{hidden:!library},h(Book,{draft,seed,write,replaceable,writable,guard})):null,
        library?null:
        h('section',{className:'npc-goal'},
          h('strong',null,'下一步想做什么？'),
          h('div',{className:'npc-chips'},DIRECTIONS.map(([name],i)=>pick(name,i===intent,()=>setIntent(i)))),
          h('p',null,DIRECTIONS[intent][1]),
          h('label',null,'补充要求',h('textarea',{rows:4,maxLength:400,value:detail,placeholder:'例如，只检查刚才生成的脚本，保留原来的开头。',onChange:e=>setDetail(e.target.value)})),
          h('div',{className:'npc-chips'},Object.keys(MODE_LABEL).map(m=>pick(m==='quick'?'简短草稿':m==='template'?'生成新模板':MODE_LABEL[m],mode===m,()=>setMode(m)))),
          h('footer',null,h('small',null,canGenerate?'用当前会话模型起草，发送前可编辑':'先完成一轮对话，或直接使用模板库'),
          btn(busy?'正在起草…':'结合对话起草',()=>{close();generate(1,mode,[DIRECTIONS[intent][1],detail.trim()].filter(Boolean).join('\n'))},
            {className:'npc-primary',disabled:busy||!canGenerate})))
      )
    }



    function DraftBar(props) {
      const sessionId = props.sessionId
      const inputActions = props.inputActions
      const useInput = typeof props.useInput === 'function' ? props.useInput : null

      // 会话标准 hooks：useInput 由宿主按会话注入；缺失时降级为只读状态
      const draft = (useInput ? useInput((s) => s.draft) : '') || ''
      const phase = (useInput ? useInput((s) => s.phase) : 'plain') || 'plain'

      const [cfg, setCfg] = useState({ enabled: true, autoDraft: true, loaded: false })
      const [sug, setSug] = useState(null) // { draft, turnEndSeq, variant, inComposer, mode }
      const [versions, setVersions] = useState([]) // [{ text, mode, variant, turnEndSeq }]
      const [verIdx, setVerIdx] = useState(0)
      const [showDiff, setShowDiff] = useState(false)
      const [busyMode, setBusyMode] = useState(null) // null | 'quick' | 'pro' | 'template'
      const [autoBusy, setAutoBusy] = useState(false)
      const [notice, setNotice] = useState(null) // { kind: 'ok'|'err'|'info', text }
      const [dismissed, setDismissed] = useState(false)
      const [expanded, setExpanded] = useState(false)
      const [collapsed, setCollapsed] = useState(() => loadCollapsed())

      const [panel,setPanel] = useState(null)
      const requestId = useRef(0)
      const busy = busyMode !== null || autoBusy

      // 给定时器/异步回调读取的最新值
      const ref = useRef({})
      ref.current = { sessionId, panel, draft, phase, cfg, sug, versions, verIdx, busy, busyMode, autoBusy, dismissed, collapsed }
      const filledAtRef = useRef(0)
      const aliveRef = useRef(true)
      const tabRef = useRef(null)

      useEffect(() => {
        ensureStyle()
        aliveRef.current = true
        return () => {
          aliveRef.current = false
        }
      }, [])

      // 读取服务端配置（总开关 / 自动草稿）
      useEffect(() => {
        let alive = true
        jget('/config')
          .then((res) => {
            if (alive && res && res.ok && res.config) setCfg({ ...res.config, loaded: true })
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [])

      // 从设置页返回窗口时刷新配置
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        const refresh = () => {
          jget('/config')
            .then((res) => {
              if (res && res.ok && res.config) setCfg({ ...res.config, loaded: true })
            })
            .catch(() => {})
        }
        window.addEventListener('focus', refresh)
        return () => window.removeEventListener('focus', refresh)
      }, [])

      // 切换会话：清空面板状态
      useEffect(() => {
        requestId.current++
        setPanel(null)
        setSug(null)
        setVersions([])
        setVerIdx(0)
        setShowDiff(false)
        setNotice(null)
        setBusyMode(null)
        setAutoBusy(false)
        setDismissed(false)
        setExpanded(false)
      }, [sessionId])

      // 发出消息（或进入发送阶段）后收起
      useEffect(() => {
        if (isFrozenPhase(phase)) {
          requestId.current++
          setBusyMode(null)
          setPanel(null)
          setSug(null)
          setNotice(null)
          setAutoBusy(false)
        }
      }, [phase])

      // 用户手动把填入的草稿删空：收起（刚填入的 2 秒内不判定，避免时序抖动）
      useEffect(() => {
        const s = ref.current
        if (s.sug && s.sug.inComposer && s.phase === 'plain' && s.draft.trim() === '' && (s.sug.local || Date.now() - filledAtRef.current > 2000)) {
          setSug(null)
          setNotice(null)
        }
      }, [draft, phase])

      const fill = (text, seq) => {
        let ok = false
        try {
          if (typeof inputActions?.setDraft === 'function') {
            inputActions.setDraft(text)
            ok = true
          }
        } catch {
          /* 宿主拒绝写入时保持提示态 */
        }
        if (!ok) return false
        filledAtRef.current = Date.now()
        if (seq) saveFilledSeq(sessionId, seq)
        return true
      }

      const setCollapsedPersist = (v) => {
        setCollapsed(v)
        saveCollapsed(v)
      }

      /* ── 自动草稿：SSE 实时推送，失败时退回轮询 ── */
      useEffect(() => {
        if (!sessionId || !cfg.enabled) return
        let alive = true
        let es = null
        let pollTimer = null
        let polling = false

        const acceptAuto = (res) => {
          const s = ref.current
          setAutoBusy(false)
          const text = typeof res.draft === 'string' ? res.draft.trim() : ''
          if (!text) return
          const seq = Number(res.turnEndSeq) || 0
          if (seq && seq <= loadFilledSeq(sessionId)) return // 刷新页面后不重复填入同一轮
          if (s.phase !== 'plain' || !s.cfg.enabled || !s.cfg.autoDraft || s.busyMode || s.sug?.local || s.panel) return
          const prevSug = s.sug
          const canReplace =
            s.draft === '' || (prevSug && prevSug.inComposer && !prevSug.manual && s.draft === prevSug.draft)
          if (canReplace) {
            const ok = fill(text, seq)
            setSug({ draft: text, turnEndSeq: seq, variant: 1, inComposer: ok, mode: 'quick' })
            setNotice(ok ? { kind: 'ok', text: '已结合上下文拟好下一步，可直接修改后发送' } : null)
          } else {
            // 输入框里已有用户自己的内容：只提示，绝不覆盖
            setSug({ draft: text, turnEndSeq: seq, variant: 1, inComposer: false, mode: 'quick' })
            setNotice(null)
          }
          setVersions([{ text, mode: 'quick', variant: 1, turnEndSeq: seq }])
          setVerIdx(0)
          setShowDiff(false)
          setDismissed(false)
          setExpanded(false)
        }

        const acceptMessage = (msg) => {
          if (!alive || !msg || typeof msg !== 'object') return
          if (msg.sessionId && msg.sessionId !== sessionId) return
          if (msg.type === 'hello' && msg.config) {
            setCfg({ ...msg.config, loaded: true })
            return
          }
          if (msg.type === 'generating') {
            if (msg.mode === 'quick') setAutoBusy(true)
            return
          }
          if (msg.type === 'draft') {
            if (msg.mode === 'quick') acceptAuto(msg)
            return
          }
          if (msg.type === 'error') {
            setAutoBusy(false)
            const s = ref.current
            if (!s.sug && s.cfg.enabled && s.cfg.autoDraft) {
              setNotice({ kind: 'err', text: '自动草稿失败：' + String(msg.error || '未知错误') })
            }
          }
        }

        const tick = async () => {
          const s = ref.current
          if (!s.cfg.enabled || !s.cfg.autoDraft || s.busy || s.sug || s.panel) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          try {
            const res = await jpost('/tick', { sessionId })
            if (!alive || !res || !res.ok) return
            if ((!res.mode || res.mode === 'quick') && typeof res.draft === 'string' && res.draft.trim()) acceptAuto(res)
          } catch {
            /* 网络抖动忽略，下个周期再试 */
          }
        }

        const startPolling = () => {
          if (polling || !alive) return
          polling = true
          const loop = async () => {
            await tick()
            if (alive && polling) pollTimer = setTimeout(loop, POLL_MS)
          }
          pollTimer = setTimeout(loop, 600)
        }

        if (typeof EventSource !== 'undefined') {
          try {
            es = new EventSource(API + '/events?sessionId=' + encodeURIComponent(sessionId))
            es.onmessage = (ev) => {
              try {
                acceptMessage(JSON.parse(ev.data))
              } catch {
                /* 忽略坏帧 */
              }
            }
            es.onerror = () => {
              // SSE 断开：关闭并退回轮询，保证功能不丢
              try {
                es.close()
              } catch {
                /* 忽略 */
              }
              es = null
              if (alive) startPolling()
            }
          } catch {
            startPolling()
          }
        } else {
          startPolling()
        }

        return () => {
          alive = false
          polling = false
          if (pollTimer) clearTimeout(pollTimer)
          if (es) {
            try {
              es.close()
            } catch {
              /* 忽略 */
            }
          }
        }
      }, [sessionId, cfg.enabled])

      /* ── 手动生成 / 换一版 ── */
      const generate = async (variant, mode, direction) => {
        const s = ref.current
        if (s.busy || !sessionId || s.phase !== 'plain') return
        const token=++requestId.current
        const valid=()=>aliveRef.current && ref.current.sessionId===sessionId && requestId.current===token && ref.current.cfg.enabled
        const m = modeOf(mode)
        // 同一模式内「换一版」才带上上一版；切换模式视为重新生成
        const sameMode = direction===undefined && !!(s.sug && !s.sug.local && modeOf(s.sug.mode) === m && s.versions.length > 0)
        const goal=direction ?? (sameMode ? s.sug.goal : '')
        const prev = sameMode ? s.sug.draft : ''
        const v = sameMode ? Math.min(9, variant || s.versions.length + 1) : 1
        setBusyMode(m)
        setNotice(null)
        try {
          const res = await jpost('/draft', { sessionId, mode: m, goal, variant: v, previousDraft: prev })
          if (!valid()) return
          if (!res || !res.ok) {
            setNotice({ kind: 'err', text: (res && res.error) || '生成失败，请稍后再试' })
            return
          }
          const text = String(res.draft || '').trim()
          const seq = Number(res.turnEndSeq) || 0
          if (sameMode && prev && text===prev) {
            setNotice({kind:'info',text:'与当前版本相同，已保留原稿。可在协作起草中补充要求。'})
            return
          }
          const entry = { text, mode: m, goal, variant: res.variant || v, turnEndSeq: seq }
          const nextVersions = sameMode ? [...ref.current.versions, entry] : [entry]
          const cur = ref.current
          const canReplace = cur.phase === 'plain' && !cur.panel && cur.draft===s.draft && (cur.draft === '' || (s.sug?.inComposer && !s.sug.local && cur.draft===s.sug.draft))
          const similar = sameMode && !!prev && !isMeaningfulChange(prev, text)
          if (canReplace) {
            const ok = fill(text, seq)
            setSug({ draft: text, turnEndSeq: seq, variant: entry.variant, manual:true, goal, inComposer: ok, mode: m })
            const done = similar ? `${MODE_FILLED[m]}；这一版和上一版比较接近，可再换一版` : MODE_FILLED[m]
            setNotice(ok ? { kind: 'ok', text: res.truncated ? `${done}（内容较长，已截断）` : done } : null)
          } else {
            setSug({ draft: text, turnEndSeq: seq, variant: entry.variant, manual:true, goal, inComposer: false, mode: m })
            setNotice(null)
          }
          setVersions(nextVersions)
          setVerIdx(nextVersions.length - 1)
          setShowDiff(false)
          setDismissed(false)
          setExpanded(false)
        } catch (e) {
          if (valid()) setNotice({ kind: 'err', text: friendlyError(e) })
        } finally {
          if (valid()) setBusyMode(null)
        }
      }

      const onFill = () => {
        const s = ref.current
        if (!s.sug) return
        if (s.phase!=='plain') return
        const previous=s.draft
        const combined=previous ? previous+'\n\n'+s.sug.draft : s.sug.draft
        const ok = fill(combined, s.sug.turnEndSeq)
        setSug(ok ? { ...s.sug, draft:combined, inComposer:true, previous, local:!!previous, label:previous?'已追加草稿':null } : s.sug)
        setNotice(ok ? { kind: 'ok', text: MODE_FILLED[modeOf(s.sug.mode)] } : { kind: 'err', text: '当前输入框不可写入，请手动复制' })
        setExpanded(false)
      }

      const selectVersion = (i) => {
        const s = ref.current
        const entry = s.versions[i]
        if (!entry || !s.sug) return
        const cur = s.sug
        let ok = false
        if (s.phase === 'plain' && (s.draft === '' || (cur.inComposer && s.draft === cur.draft))) {
          ok = fill(entry.text, entry.turnEndSeq)
        }
        const m = modeOf(entry.mode)
        setSug({ draft: entry.text, turnEndSeq: entry.turnEndSeq, variant: entry.variant || i + 1, manual:true, goal:entry.goal, inComposer: ok, mode: m })
        setVerIdx(i)
        setShowDiff(false)
        setExpanded(false)
        setNotice(ok ? { kind: 'ok', text: MODE_FILLED[m] } : null)
      }

      const onSend = () => {
        const s = ref.current
        if (!s.sug || s.phase !== 'plain' || s.draft!==s.sug.draft || s.panel) return
        if (typeof inputActions?.submit === 'function') {
          try {
            inputActions.submit()
          } catch {
            /* 忽略 */
          }
        }
      }

      const onUndo = () => {
        const s = ref.current
        if (s.sug && s.phase==='plain' && s.draft === s.sug.draft) {
          try {
            inputActions?.setDraft?.(s.sug.previous||'')
          } catch {
            /* 忽略 */
          }
        }
        setSug(null)
        setVersions([])
        setVerIdx(0)
        setShowDiff(false)
        setNotice(null)
      }

      const onDismiss = () => {
        // 没填入的草稿直接丢弃；已填入的保留在输入框里，只收起面板
        setDismissed(true)
        setNotice(null)
      }

      // Tab 接受建议：仅在输入框聚焦、内容为空、建议尚未填入时生效
      tabRef.current = () => {
        const s = ref.current
        if (s.panel || !s.sug || s.dismissed || s.phase !== 'plain' || s.sug.inComposer) return false
        if (s.draft !== '') return false
        const ok = fill(s.sug.draft, s.sug.turnEndSeq)
        setSug({ ...s.sug, inComposer: ok })
        setNotice(ok ? { kind: 'ok', text: MODE_FILLED[modeOf(s.sug.mode)] } : null)
        return true
      }
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        const onKey = (e) => {
          if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
          const ae = typeof document !== 'undefined' ? document.activeElement : null
          const tag = ae && ae.tagName ? String(ae.tagName).toLowerCase() : ''
          const editable = tag === 'textarea' || tag === 'input' || !!(ae && ae.isContentEditable)
          if (!editable || ae?.closest?.('dialog, [role=dialog]')) return
          if (tabRef.current && tabRef.current()) {
            try {
              e.preventDefault()
            } catch {
              /* 忽略 */
            }
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [])

      if (!cfg.enabled) return null
      const writable=!!useInput && phase==='plain' && typeof inputActions?.setDraft==='function'
      const putTemplate=(text,title,replace=false)=>{
        const cur=ref.current
        if(!writable || cur.sessionId!==sessionId || cur.phase!=='plain' || !cur.cfg.enabled) return false
        const previous=cur.draft
        if(replace && (!cur.sug?.inComposer || cur.sug.local || previous!==cur.sug.draft)) return false
        const combined=previous && !replace ? previous+'\n\n'+text : text
        if(!fill(combined,0)) return false
        requestId.current++
        setBusyMode(null)
        setSug({draft:combined,inComposer:true,mode:'template',local:true,previous,label:title})
        setPanel(null); setVersions([]); setVerIdx(0); setExpanded(false); setShowDiff(false)
        setDismissed(false); setNotice(null)
        return true
      }
      const entryButton=(name,id)=>h('button',{'data-npc-btn':'',type:'button',key:id,onClick:()=>setPanel(id),
        title:id==='library'?'管理、搜索与填写本地提示词模板':'指定推进方向，结合对话起草下一条消息'},name)
      const libraryButton=entryButton('模板库','library')
      const goalButton=entryButton('协作起草','goal')
      const modal=panel?h(Library,{key:sessionId||'new',initial:panel,seed:panel==='save'?(sug?.inComposer?draft:sug?.draft):null,draft,replaceable:!!sug?.inComposer && !sug.local && draft===sug.draft,close:()=>setPanel(null),write:putTemplate,
        generate,busy,writable,canGenerate:!!sessionId && phase==='plain'}):null
      if (!sessionId && !sug) return h('div',{'data-npc-bar':'','data-npc-state':'idle'},libraryButton,modal)

      /* ── 收起态：只留一个小胶囊 ── */
      if (collapsed && !sug && !panel) {
        return h(
          'div',
          { 'data-npc-bar': '', 'data-npc-state': 'collapsed' },
          h(
            'button',
            {
              type: 'button',
              'data-npc-pill': '',
              ...(busy ? { 'data-npc-busy': '' } : {}),
              title: '展开下一步副驾',
              'aria-label': '展开下一步副驾',
              onClick: () => setCollapsedPersist(false),
            },
            h(Sparkle),
            '下一步副驾',
          ),
        )
      }

      const showSug = !!sug && !dismissed
      const modified = showSug && sug.inComposer && draft.trim() !== '' && draft !== sug.draft
      const removed = showSug && sug.inComposer && draft.trim() === ''

      /* ── 建议条 ── */
      if (showSug) {
        const sm = modeOf(sug.mode)
        const isPro = sm !== 'quick'
        let text
        let okStyle = false
        if (!sug.inComposer) {
          text = isPro ? compactLines(sug.draft) : sug.draft
        } else if (removed) {
          text = `${MODE_LABEL[sm]}已从输入框移除`
          okStyle = true
        } else if (modified) {
          text = `${MODE_LABEL[sm]}已在输入框中（已手动修改）`
          okStyle = true
        } else {
          text = (notice && notice.text) || MODE_FILLED[sm]
          okStyle = true
        }

        if (sug.local && !modified && !removed) text=sug.label
        if (notice?.kind==='err') text=notice.text
        const actions = [libraryButton,goalButton]
        if(sm==='template' && !sug.local && !removed)actions.push(h('button',{key:'saveTemplate',type:'button','data-npc-btn':'',onClick:()=>setPanel('save')},'存为模板'))
        if (!sug.inComposer) {
          actions.push(h('button', { key: 'fill', 'data-npc-btn': '', 'data-primary': '', type: 'button', disabled: busy, title: '填入输入框（输入框为空时也可按 Tab）', onClick: onFill }, draft?'追加到输入框':'填入输入框'))
          if (isPro) {
            actions.push(
              h(
                'button',
                {
                  key: 'preview',
                  'data-npc-btn': '',
                  type: 'button',
                  onClick: () => {
                    setExpanded((v) => !v)
                    setShowDiff(false)
                  },
                },
                expanded ? '收起预览' : '预览',
              ),
            )
          }
        } else if (!modified && !removed && phase === 'plain') {
          actions.push(h('button', { key: 'send', 'data-npc-btn': '', 'data-primary': '', type: 'button', disabled: busy, title: '直接发送这条消息', onClick: onSend }, '发送'))
        }
        if(!sug.local) actions.push(
          h('button', { key: 'regen', 'data-npc-btn': '', type: 'button', disabled: busy, onClick: () => generate((sug.variant || 1) + 1, sm) }, busy ? '生成中…' : '换一版'),
        )
        if (versions.length > 1 && verIdx > 0) {
          actions.push(
            h(
              'button',
              {
                key: 'diff',
                'data-npc-btn': '',
                type: 'button',
                title: `对比上一版（v${verIdx} → v${verIdx + 1}）`,
                onClick: () => {
                  setShowDiff((v) => !v)
                  setExpanded(false)
                },
              },
              showDiff ? '收起对比' : '对比上一版',
            ),
          )
        }
        if (sug.inComposer && !removed && !modified) {
          actions.push(h('button', { key: 'undo', 'data-npc-btn': '', type: 'button', disabled: busy, onClick: onUndo }, '撤回'))
        }
        actions.push(
          h('button', { key: 'close', 'data-npc-iconbtn': '', type: 'button', title: '收起', 'aria-label': '收起', onClick: onDismiss }, h(CloseIcon)),
        )

        const verPills =
          versions.length > 1
            ? h(
                'span',
                { 'data-npc-versions': '', role: 'group', 'aria-label': '版本' },
                versions.map((v, i) =>
                  h(
                    'button',
                    {
                      key: i,
                      type: 'button',
                      'data-npc-ver': '',
                      ...(i === verIdx ? { 'data-active': '' } : {}),
                      'aria-pressed': i === verIdx,
                      title: `第 ${i + 1} 版`,
                      onClick: () => selectVersion(i),
                    },
                    'v' + (i + 1),
                  ),
                ),
              )
            : null

        const bar = h(
          'div',
          {
            'data-npc-bar': '',
            'data-npc-state': 'suggestion',
            'data-npc-mode': sm,
            ...(busy ? { 'data-npc-busy': '' } : {}),
            'aria-busy': busy ? 'true' : 'false',
          },
          h('span', { 'data-npc-lead': '' }, h(Sparkle), MODE_LABEL[sm]),
          verPills,
          h(
            'span',
            {
              'data-npc-text': '',
              'aria-live': 'polite',
              ...(okStyle ? { 'data-ok': '' } : {}),
              ...(!sug.inComposer && isPro ? { 'data-pro': '' } : {}),
              // 只有未填入的短草稿才挂全文提示；专业版有「预览」面板，不必再弹一大段 tooltip
              ...(!sug.inComposer && !isPro ? { title: sug.draft } : {}),
            },
            text,
          ),
          h('span', { 'data-npc-actions': '' }, actions), modal,
        )

        const extras = []
        if (expanded && !sug.inComposer) {
          extras.push(
            h(
              'div',
              { key: 'pre', 'data-npc-panel': '' },
              h('div', { 'data-npc-panel-head': '' }, h('b', null, '预览'), h('span', null, `${MODE_LABEL[sm]} · ${sug.draft.length} 字`)),
              h('pre', { 'data-npc-pre': '' }, sug.draft),
            ),
          )
        }
        if (showDiff && verIdx > 0 && versions[verIdx - 1]) {
          const lines = diffLines(versions[verIdx - 1].text, sug.draft)
          extras.push(
            h(
              'div',
              { key: 'diff', 'data-npc-panel': '' },
              h(
                'div',
                { 'data-npc-panel-head': '' },
                h('b', null, `对比 v${verIdx} → v${verIdx + 1}`),
                h('span', { 'data-npc-legend': '' }, h('i', { 'data-kind': 'add' }, '+ 新增'), h('i', { 'data-kind': 'del' }, '− 删除')),
              ),
              h(
                'pre',
                { 'data-npc-diff': '' },
                lines.map((ln, i) =>
                  h('span', { key: i, 'data-npc-diff-line': '', 'data-kind': ln.type }, (ln.type === 'add' ? '+ ' : ln.type === 'del' ? '- ' : '  ') + ln.text),
                ),
              ),
            ),
          )
        }
        if (extras.length) return h('div', { 'data-npc-wrap': '' }, bar, ...extras)
        return bar
      }

      /* ── 空闲条 ── */
      let hint
      let errStyle = false
      if (busy) {
        hint = h('span', { 'data-npc-text': '', 'data-npc-dots': '', 'aria-live': 'polite' }, MODE_BUSY[modeOf(busyMode || 'quick')])
      } else if (notice && notice.kind === 'err') {
        hint = h('span', { 'data-npc-text': '', 'data-err': '', 'aria-live': 'polite', title: notice.text }, notice.text)
        errStyle = true
      }

      return h(
        'div',
        { 'data-npc-bar': '', 'data-npc-state': 'idle', ...(busy ? { 'data-npc-busy': '' } : {}), 'aria-busy': busy ? 'true' : 'false' },
        h('span', { 'data-npc-lead': '', title: '根据当前进度，替你写好下一条消息' }, h(Sparkle), '下一步副驾'),
        hint,
        h(
          'span',
          { 'data-npc-actions': '' },
          h(
            'button',
            { 'data-npc-btn': '', 'data-primary': '', type: 'button', disabled: busy, onClick: () => generate(1, 'quick') },
            busy ? '生成中…' : errStyle ? '重试' : '写下一步',
          ),
          goalButton, libraryButton, modal,
          h(
            'button',
            { 'data-npc-iconbtn': '', type: 'button', title: '收起面板', 'aria-label': '收起面板', onClick: () => setCollapsedPersist(true) },
            h(MinusIcon),
          ),
        ),
      )
    }

    /* ─────────────────────────── 设置页 ─────────────────────────── */

    /** 服务端对 style 的钳制上限（index.js: raw.style.slice(0, 500)），设置页据此显示字数并挡住超长输入 */
    const STYLE_MAX = 500

    function Toggle({ on, label, onToggle, disabled }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: 'npc-set-toggle',
          'aria-checked': on,
          'aria-label': label,
          onClick: onToggle,
          disabled: !!disabled,
          style: {
            flex: '0 0 auto',
            position: 'relative',
            width: 44,
            height: 26,
            padding: 0,
            border: 0,
            borderRadius: 13,
            background: on ? 'var(--dsw-alias-state-business-primary, #4d8dff)' : 'rgba(128, 128, 128, 0.35)',
            transition: 'background 160ms ease',
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.5 : 1,
          },
        },
        h('span', {
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            top: 3,
            left: on ? 21 : 3,
            width: 20,
            height: 20,
            borderRadius: '50%',
            background: '#fff',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.3)',
            transition: 'left 160ms ease',
          },
        }),
      )
    }

    function SettingsSection() {
      const [cfg, setCfg] = useState(null)
      const [style, setStyle] = useState('')
      const [err, setErr] = useState(null)
      const [saving, setSaving] = useState(false)
      const [saved, setSaved] = useState(false)
      const savedTimer = useRef(null)

      useEffect(() => {
        ensureStyle()
        let alive = true
        jget('/config')
          .then((res) => {
            if (!alive) return
            if (res && res.ok && res.config) {
              setCfg(res.config)
              setStyle(res.config.style || '')
            } else {
              setErr('读取配置失败')
            }
          })
          .catch((e) => {
            if (alive) setErr(friendlyError(e))
          })
        return () => {
          alive = false
          if (savedTimer.current) clearTimeout(savedTimer.current)
        }
      }, [])

      const save = async (patch) => {
        setSaving(true)
        setErr(null)
        try {
          const res = await jpost('/config', patch)
          if (res && res.ok && res.config) {
            setCfg(res.config)
            setStyle(res.config.style || '')
            if (patch && typeof patch.style === 'string') {
              // 只在保存风格后给一次「已保存」反馈，开关类保存不打扰
              setSaved(true)
              if (savedTimer.current) clearTimeout(savedTimer.current)
              savedTimer.current = setTimeout(() => setSaved(false), 1600)
            }
          } else {
            setErr('保存失败，请稍后再试')
          }
        } catch (e) {
          setErr(friendlyError(e))
        } finally {
          setSaving(false)
        }
      }

      if (!cfg) {
        return h(
          'section',
          { className: 'npc-set' },
          err ? h('div', { className: 'npc-set-msg', 'data-kind': 'err' }, err) : h('div', { className: 'npc-set-loading' }, '…'),
        )
      }

      const styleDirty = style.trim() !== String(cfg.style || '').trim()

      return h(
        'section',
        { className: 'npc-set' },
        err ? h('div', { className: 'npc-set-msg', 'data-kind': 'err' }, err) : null,
        h(
          'div',
          { className: 'npc-set-row' },
          h(
            'div',
            null,
            h('div', { className: 'npc-set-label' }, '启用「下一步副驾」'),
            h('div', { className: 'npc-set-blurb' }, '在输入框下方显示面板，每轮结束后自动结合上下文写好下一条消息'),
          ),
          h(Toggle, { on: cfg.enabled !== false, label: '启用下一步副驾', disabled: saving, onToggle: () => save({ enabled: !(cfg.enabled !== false) }) }),
        ),
        h(
          'div',
          { className: 'npc-set-row' },
          h(
            'div',
            null,
            h('div', { className: 'npc-set-label' }, '自动生成草稿'),
            h('div', { className: 'npc-set-blurb' }, '每轮助手回复结束后在后台生成一条「下一步」草稿；关闭后仍可手动点击「写下一步」'),
          ),
          h(Toggle, {
            on: cfg.autoDraft !== false,
            label: '自动生成草稿',
            disabled: saving || cfg.enabled === false,
            onToggle: () => save({ autoDraft: !(cfg.autoDraft !== false) }),
          }),
        ),
        h(
          'div',
          { className: 'npc-set-row', 'data-col': '' },
          h(
            'div',
            null,
            h('div', { className: 'npc-set-label' }, '风格要求（可选）'),
            h('div', { className: 'npc-set-blurb' }, '例如：简短直接、用中文、不要用敬语、每次先给结论。对草稿、专业提示词、模板都生效'),
          ),
          h('textarea', {
            className: 'npc-set-textarea',
            rows: 2,
            maxLength: STYLE_MAX,
            placeholder: '例如：简短直接，先说结论，不要用敬语',
            value: style,
            disabled: saving,
            onChange: (e) => setStyle(e && e.target ? e.target.value : ''),
          }),
          h(
            'div',
            { className: 'npc-set-saveRow' },
            h(
              'button',
              { type: 'button', className: 'npc-set-save', disabled: saving || !styleDirty, onClick: () => save({ style: style.trim() }) },
              saving ? '保存中…' : '保存风格',
            ),
            h('span', { className: 'npc-set-count' }, style.length + '/' + STYLE_MAX),
            saved ? h('span', { className: 'npc-set-saved', role: 'status' }, '已保存') : null,
          ),
        ),
        h('div', { className: 'npc-set-note' }, '配置保存在 <DSH_HOME>/next-prompt-copilot/config.json，重启 DSH 后仍然生效。'),
      )
    }

    /* ─────────────────────────── 插件入口 ─────────────────────────── */

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (ctx.get && ctx.get('slots')) || ctx.slots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        slots.inject('conversation.composer.dock', () =>
          slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'next-prompt-copilot',
              order: 10,
            },
            DraftBar,
          ),
        )
        try {
          slots.inject('settings.section', () =>
            slots.register(
              {
                name: 'settings.section',
                id: 'next-prompt-copilot',
                order: 70,
                label: () => '下一步副驾',
              },
              SettingsSection,
            ),
          )
        } catch {
          /* 宿主没有设置页槽位时忽略 */
        }
      },
    }
  },
})
