/* 辰运通 Agent 工作台 — DSH 原生客户端。页面完全在 Harness 内打开，不开外部浏览器、不用 iframe。 */
window.__ModuleLoader__.load({
  id: 'dsh-cyt-forwarder',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback, useMemo } = React;

    const NS = 'dsh-cyt-forwarder';
    const PAGE_ID = 'dsh-cyt-forwarder';
    const TAB_KIND = 'dsh-cyt-forwarder';
    const DICT_ZH = { panel: '辰运通', panelTitle: '辰运通 Agent 工作台', guideDesc: '在 Harness 内打开辰运通工作台：指挥舱、智能问数、数字员工、工具箱、任务审批。', connectFailed: '连接插件后台失败', restartHint: '请重启 DeepSeek Harness 后重试', rpcFail: '后台调用失败', stopped: '已停止' };
    const DICT_EN = { panel: 'CYT Studio', panelTitle: 'CYT Agent Studio', guideDesc: 'Open CYT Agent Studio inside Harness.', connectFailed: 'Cannot reach backend', restartHint: 'Restart DeepSeek Harness and retry', rpcFail: 'Backend call failed', stopped: 'Stopped' };
    let CTX = null;

    function revealInRight() {
      try { const s = CTX && CTX.sidebarRight ? CTX.sidebarRight : (CTX && CTX.get ? CTX.get('sidebarRight') : null); if (s && typeof s.openTab === 'function') { s.openTab(TAB_KIND); return; } } catch (e) { void e; }
      try { const l = CTX && CTX.layout ? CTX.layout : (CTX && CTX.get ? CTX.get('layout') : null); if (l && typeof l.selectPanel === 'function') l.selectPanel(PAGE_ID); } catch (e) { void e; }
    }

    function safeErr(e, prefix) {
      const m = String((e && e.message) || e || '');
      if (/Failed to fetch|NetworkError|ECONNREFUSED|Load failed/i.test(m)) return prefix + '：' + DICT_ZH.connectFailed + '，' + DICT_ZH.restartHint;
      return prefix + '：' + (m || DICT_ZH.rpcFail);
    }
    function shown(v) {
      if (v === null || v === undefined || v === '') return '—';
      if (typeof v === 'object') { try { return JSON.stringify(v); } catch (e) { void e; return '—'; } }
      return String(v);
    }
    function numText(v) { const n = Number(v); return Number.isFinite(n) ? String(n) : '—'; }
    function timeText(v) { if (!v) return '—'; const d = new Date(v); return isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false }); }

    async function hostRpc(method, args) {
      let res;
      try {
        res = await fetch('/dsh-cyt-forwarder/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: method, args: args || {} }) });
      } catch (e) { throw new Error(safeErr(e, DICT_ZH.connectFailed)); }
      const raw = await res.text();
      let body = null;
      try { body = JSON.parse(raw); } catch (e) { void e; }
      if (!body) throw new Error(DICT_ZH.restartHint);
      if (!res.ok || body.ok === false) throw new Error(String(body.error || body.message || (DICT_ZH.rpcFail + ' HTTP ' + res.status)));
      return body;
    }

    async function streamAgent(payload, handlers) {
      const hs = handlers || {};
      let internal = null;
      let signal = hs.signal;
      if (!signal && typeof AbortController !== 'undefined') { internal = new AbortController(); signal = internal.signal; }
      if (typeof hs.onAbort === 'function') hs.onAbort(function () { if (typeof hs.abort === 'function') hs.abort(); else if (internal) internal.abort(); });
      let res;
      try {
        res = await fetch('/dsh-cyt-forwarder/api/agent-stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}), signal: signal || undefined });
      } catch (e) {
        if (signal && signal.aborted) { const err = new Error(DICT_ZH.stopped); err.name = 'AbortError'; throw err; }
        throw new Error(safeErr(e, DICT_ZH.connectFailed));
      }
      if (!res.ok || !res.body) throw new Error((await res.text()).slice(0, 300) || DICT_ZH.rpcFail);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let final = null;
      let failed = null;
      let textAcc = '';
      for (;;) {
        const rd = await reader.read();
        if (rd.done) break;
        buf += decoder.decode(rd.value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = frame.split('\n').map(function (s) { return s.replace(/\r$/, ''); }).find(function (s) { return s.indexOf('data:') === 0; });
          if (!line) continue;
          let msg = null;
          try { msg = JSON.parse(line.replace(/^data:\s*/, '')); } catch (e) { void e; continue; }
          if (!msg || !msg.t) continue;
          const d = msg.d;
          if (msg.t === 'attempt') { if (hs.onAttempt) hs.onAttempt(d); if (hs.onReasoning) hs.onReasoning(''); }
          else if (msg.t === 'r') { if (hs.onReasoning) hs.onReasoning(String(d == null ? '' : d)); }
          else if (msg.t === 'x') { const s = String(d == null ? '' : d); textAcc += s; if (hs.onText) hs.onText(s); }
          else if (msg.t === 'step') { if (hs.onStep) hs.onStep(d); }
          else if (msg.t === 'tool') { if (hs.onTool) hs.onTool(d); }
          else if (msg.t === 'done') { final = d; if (hs.onDone) hs.onDone(d); }
          else if (msg.t === 'fail') { failed = String(d || DICT_ZH.rpcFail); }
        }
      }
      // 收尾：flush TextDecoder（处理跨块 UTF-8 多字节字符）并处理没有以空行结尾的尾帧，
      // 否则服务端最后一个 done/fail 事件可能被静默丢弃，界面误以为成功但只显示半截文本。
      buf += decoder.decode();
      if (buf.trim()) {
        const line = buf.split('\n').map(function (s) { return s.replace(/\r$/, ''); }).find(function (s) { return s.indexOf('data:') === 0; });
        if (line) {
          let msg = null;
          try { msg = JSON.parse(line.replace(/^data:\s*/, '')); } catch (e) { void e; }
          if (msg && msg.t) {
            const d = msg.d;
            if (msg.t === 'x') { const s = String(d == null ? '' : d); textAcc += s; if (hs.onText) hs.onText(s); }
            else if (msg.t === 'done') { final = d; if (hs.onDone) hs.onDone(d); }
            else if (msg.t === 'fail') { failed = String(d || DICT_ZH.rpcFail); }
          }
        }
      }
      if (failed) throw new Error(failed);
      if (signal && signal.aborted) { const err = new Error(DICT_ZH.stopped); err.name = 'AbortError'; throw err; }
      return final === null || final === undefined ? { text: textAcc } : final;
    }
    const CSS = `
.dshcyt-app{--dshcyt-accent:var(--dsw-alias-brand-primary);position:relative;display:flex;width:100%;min-height:100%;box-sizing:border-box;overflow:hidden;font-family:var(--dsw-font-family);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);container:dshcyt-app / inline-size;animation:dshcyt-in .28s ease both}
.dshcyt-app *{box-sizing:border-box}
.dshcyt-aurora{position:absolute;inset:0;pointer-events:none;background:radial-gradient(900px 420px at 82% -12%,rgba(79,124,255,.16),transparent 70%),radial-gradient(760px 380px at 6% 108%,rgba(138,92,255,.13),transparent 72%)}
.dshcyt-rail{position:relative;z-index:2;width:214px;flex:none;display:flex;flex-direction:column;gap:14px;padding:16px 12px;border-right:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dshcyt-brand{display:flex;align-items:center;gap:10px;padding:4px 6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dshcyt-logo{width:36px;height:36px;flex:none;border-radius:var(--dsw-radius-md);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:13px;letter-spacing:.5px;background:linear-gradient(140deg,#4f7cff,#8a5cff);box-shadow:0 6px 18px rgba(79,124,255,.28)}
.dshcyt-brand-txt{min-width:0;display:flex;flex-direction:column;gap:2px}
.dshcyt-brand-txt b{font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshcyt-brand-txt span{font-size:10px;color:var(--dsw-alias-label-tertiary)}
.dshcyt-nav{display:flex;flex-direction:column;gap:3px;flex:1;min-height:0}
.dshcyt-nav-item{display:flex;align-items:center;gap:10px;width:100%;padding:9px 11px;border:1px solid transparent;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left;transition:background .18s ease,color .18s ease,border-color .18s ease,transform .18s ease}
.dshcyt-nav-item:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);transform:translateX(2px)}
.dshcyt-nav-item.dshcyt-on{color:var(--dshcyt-accent);border-color:color-mix(in srgb,var(--dshcyt-accent) 32%,transparent);background:color-mix(in srgb,var(--dshcyt-accent) 12%,transparent);box-shadow:inset 3px 0 0 var(--dshcyt-accent)}
.dshcyt-nav-badge{margin-left:auto;font-size:10px;padding:1px 6px;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-2)}
.dshcyt-rail-foot{border-top:1px solid var(--dsw-alias-border-l1);padding:12px 8px 2px;font-size:10.5px;color:var(--dsw-alias-label-tertiary);display:flex;flex-direction:column;gap:6px}
.dshcyt-main{position:relative;z-index:1;flex:1;min-width:0;display:flex;flex-direction:column}
.dshcyt-topbar{display:flex;align-items:center;gap:12px;min-height:62px;padding:12px 20px;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 86%,transparent);backdrop-filter:blur(8px)}
.dshcyt-top-title{display:flex;flex-direction:column;gap:2px;min-width:0;margin-right:auto}
.dshcyt-top-title b{font-size:15px;font-weight:700;letter-spacing:.2px}
.dshcyt-top-title span{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dshcyt-badge{display:inline-flex;align-items:center;gap:6px;max-width:270px;padding:5px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshcyt-badge i{width:6px;height:6px;flex:none;border-radius:50%;background:var(--dshcyt-accent)}
.dshcyt-led{display:inline-flex;align-items:center;gap:7px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dshcyt-led i{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent)}
.dshcyt-led.dshcyt-ok i{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,transparent);animation:dshcyt-pulse 2.4s ease-in-out infinite}
.dshcyt-led.dshcyt-wait i{background:var(--dsw-alias-state-warn-primary);animation:dshcyt-pulse 1.2s ease-in-out infinite}
.dshcyt-scroll{flex:1;min-height:0;overflow:auto;padding:18px 20px 30px;scrollbar-width:thin}
.dshcyt-page{display:flex;flex-direction:column;gap:14px;max-width:1440px;margin:0 auto;width:100%}
.dshcyt-heading{display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap}
.dshcyt-heading h2{margin:0;font-size:18px;font-weight:700;letter-spacing:.2px}
.dshcyt-heading p{margin:0;color:var(--dsw-alias-label-tertiary);font-size:11.5px}
.dshcyt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.dshcyt-grid.dshcyt-two{grid-template-columns:minmax(0,1.35fr) minmax(280px,.85fr)}
.dshcyt-card{position:relative;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);box-shadow:0 6px 22px color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent);min-width:0;overflow:hidden;transition:border-color .2s ease,box-shadow .2s ease,transform .2s ease}
.dshcyt-card:hover{border-color:color-mix(in srgb,var(--dshcyt-accent) 28%,var(--dsw-alias-border-l2));box-shadow:0 10px 28px color-mix(in srgb,var(--dshcyt-accent) 10%,transparent)}
.dshcyt-card-hd{display:flex;align-items:center;gap:10px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dshcyt-card-title{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:13px;font-weight:650}
.dshcyt-card-hint{font-size:10.5px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dshcyt-card-actions{margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.dshcyt-card-bd{padding:15px 16px;min-width:0}
.dshcyt-kpi{position:relative;padding:16px 17px;overflow:hidden}
.dshcyt-kpi:before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,var(--dshcyt-accent),transparent)}
.dshcyt-kpi-top{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:11.5px}
.dshcyt-kpi-num{margin-top:8px;font-size:30px;line-height:1.05;font-weight:750;font-variant-numeric:tabular-nums;letter-spacing:-.5px}
.dshcyt-kpi-foot{margin-top:8px;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dshcyt-kpi-ico{width:28px;height:28px;display:flex;align-items:center;justify-content:center;border-radius:var(--dsw-radius-md);color:var(--dshcyt-accent);background:color-mix(in srgb,var(--dshcyt-accent) 11%,transparent)}
.dshcyt-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer;transition:background .18s ease,border-color .18s ease,transform .18s ease,opacity .18s ease;white-space:nowrap}
.dshcyt-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:color-mix(in srgb,var(--dshcyt-accent) 38%,var(--dsw-alias-border-l2));transform:translateY(-1px)}
.dshcyt-btn:active:not(:disabled){transform:translateY(0)}
.dshcyt-btn:disabled{opacity:.42;cursor:not-allowed}
.dshcyt-btn.dshcyt-primary{background:var(--dshcyt-accent);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
.dshcyt-btn.dshcyt-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 34%,transparent)}
.dshcyt-btn.dshcyt-ghost{background:transparent}
.dshcyt-btn.dshcyt-sm{padding:4px 8px;font-size:10.5px}
.dshcyt-chip{padding:5px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;transition:all .18s ease}
.dshcyt-chip:hover{border-color:color-mix(in srgb,var(--dshcyt-accent) 45%,transparent);color:var(--dshcyt-accent)}
.dshcyt-chip.dshcyt-on{background:color-mix(in srgb,var(--dshcyt-accent) 14%,transparent);border-color:color-mix(in srgb,var(--dshcyt-accent) 40%,transparent);color:var(--dshcyt-accent)}
.dshcyt-empty{padding:26px 14px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.dshcyt-error{padding:10px 12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 34%,transparent);border-radius:var(--dsw-radius-md);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary);font-size:11.5px;line-height:1.55}
.dshcyt-hint{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.dshcyt-skel{height:12px;border-radius:var(--dsw-radius-sm);background:linear-gradient(90deg,var(--dsw-alias-bg-layer-2),var(--dsw-alias-interactive-bg-hover),var(--dsw-alias-bg-layer-2));background-size:200% 100%;animation:dshcyt-shimmer 1.5s linear infinite}
.dshcyt-spin{width:13px;height:13px;flex:none;border-radius:50%;border:2px solid color-mix(in srgb,var(--dshcyt-accent) 25%,transparent);border-top-color:var(--dshcyt-accent);animation:dshcyt-spin .75s linear infinite;display:inline-block}
.dshcyt-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshcyt-col{display:flex;flex-direction:column;gap:10px;min-width:0}
.dshcyt-list{display:flex;flex-direction:column;gap:8px;max-height:330px;overflow:auto}
.dshcyt-list-row{display:flex;align-items:center;gap:10px;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);transition:background .18s ease,border-color .18s ease}
.dshcyt-list-row:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:color-mix(in srgb,var(--dshcyt-accent) 24%,var(--dsw-alias-border-l2))}
.dshcyt-list-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}
.dshcyt-list-main b{font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshcyt-list-main span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dshcyt-dot{width:7px;height:7px;flex:none;border-radius:50%;background:var(--dshcyt-accent)}
.dshcyt-time{font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dshcyt-chart{display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.dshcyt-legend{display:flex;flex-direction:column;gap:8px;flex:1;min-width:150px}
.dshcyt-legend-row{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dshcyt-legend-row i{width:8px;height:8px;flex:none;border-radius:2px}
.dshcyt-legend-row b{margin-left:auto;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dshcyt-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);overflow:hidden;margin-top:5px}
.dshcyt-bar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#4f7cff,#8a5cff);transition:width .5s cubic-bezier(.2,.8,.2,1)}
.dshcyt-quick{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.dshcyt-quick button{display:flex;align-items:center;gap:9px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer;transition:all .2s ease}
.dshcyt-quick button:hover{border-color:color-mix(in srgb,var(--dshcyt-accent) 45%,transparent);background:color-mix(in srgb,var(--dshcyt-accent) 9%,transparent);transform:translateY(-2px)}
.dshcyt-chat{flex:1;min-height:0;display:flex;flex-direction:column;gap:12px}
.dshcyt-msgs{flex:1;min-height:220px;max-height:52vh;overflow:auto;display:flex;flex-direction:column;gap:12px;padding-right:4px}
.dshcyt-msg{display:flex;gap:10px;animation:dshcyt-up .24s ease both}
.dshcyt-msg.dshcyt-me{flex-direction:row-reverse}
.dshcyt-avatar{width:28px;height:28px;flex:none;display:flex;align-items:center;justify-content:center;border-radius:var(--dsw-radius-sm);font-size:11px;font-weight:700;color:var(--dsw-alias-label-primary-foreground);background:var(--dshcyt-accent)}
.dshcyt-msg.dshcyt-me .dshcyt-avatar{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary)}
.dshcyt-bubble{max-width:min(760px,88%);padding:11px 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:1.7;min-width:0;overflow-wrap:anywhere}
.dshcyt-msg.dshcyt-me .dshcyt-bubble{background:color-mix(in srgb,var(--dshcyt-accent) 10%,var(--dsw-alias-bg-layer-2));border-color:color-mix(in srgb,var(--dshcyt-accent) 24%,transparent)}
.dshcyt-reason{margin-bottom:9px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:7px 9px;background:var(--dsw-alias-bg-layer-1)}
.dshcyt-reason summary{cursor:pointer;font-size:10.5px;color:var(--dsw-alias-label-secondary);outline:none}
.dshcyt-reason-body{margin-top:7px;max-height:180px;overflow:auto;font-size:11px;line-height:1.65;color:var(--dsw-alias-label-tertiary);white-space:pre-wrap}
.dshcyt-composer{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
.dshcyt-input{width:100%;resize:vertical;min-height:62px;max-height:180px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.6;outline:none;transition:border-color .18s ease,box-shadow .18s ease}
.dshcyt-input:focus{border-color:color-mix(in srgb,var(--dshcyt-accent) 60%,transparent);box-shadow:0 0 0 2px color-mix(in srgb,var(--dshcyt-accent) 14%,transparent)}
.dshcyt-input::placeholder{color:var(--dsw-alias-label-tertiary)}
.dshcyt-select,.dshcyt-field{width:100%;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;outline:none}
.dshcyt-select:focus,.dshcyt-field:focus{border-color:color-mix(in srgb,var(--dshcyt-accent) 55%,transparent)}
.dshcyt-md{font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.dshcyt-md-h{font-weight:700;margin:10px 0 5px;color:var(--dsw-alias-label-primary)}
.dshcyt-md-h1{font-size:16px}.dshcyt-md-h2{font-size:14px}.dshcyt-md-h3,.dshcyt-md-h4{font-size:12.5px}
.dshcyt-md-p{margin:0 0 6px}
.dshcyt-md ul{margin:4px 0 8px;padding-left:20px}
.dshcyt-md li{margin:2px 0}
.dshcyt-md code{padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-3);font-family:var(--dsw-font-family-mono);font-size:11px}
.dshcyt-md pre{padding:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);overflow:auto;font-family:var(--dsw-font-family-mono);font-size:11px}
.dshcyt-md-gap{height:4px}
.dshcyt-rolegrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:12px}
.dshcyt-role{position:relative;text-align:left;padding:15px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;transition:all .22s cubic-bezier(.2,.8,.2,1);overflow:hidden}
.dshcyt-role:hover{transform:translateY(-3px);border-color:color-mix(in srgb,var(--dshcyt-accent) 45%,transparent);box-shadow:0 12px 26px color-mix(in srgb,var(--dshcyt-accent) 12%,transparent)}
.dshcyt-role.dshcyt-on{border-color:color-mix(in srgb,var(--dshcyt-accent) 60%,transparent);background:color-mix(in srgb,var(--dshcyt-accent) 8%,var(--dsw-alias-bg-layer-1))}
.dshcyt-role-ico{width:34px;height:34px;display:flex;align-items:center;justify-content:center;border-radius:var(--dsw-radius-md);color:#fff;background:linear-gradient(140deg,#4f7cff,#8a5cff);margin-bottom:10px}
.dshcyt-role b{display:block;font-size:13px;font-weight:680}
.dshcyt-role p{margin:6px 0 0;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);min-height:34px}
.dshcyt-steps{display:flex;flex-direction:column;gap:9px;position:relative}
.dshcyt-step{display:flex;align-items:flex-start;gap:9px;font-size:11.5px;line-height:1.55;animation:dshcyt-up .2s ease both}
.dshcyt-step-mark{width:17px;height:17px;flex:none;display:flex;align-items:center;justify-content:center;border-radius:50%;border:1px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-tertiary);font-size:10px;margin-top:1px}
.dshcyt-step.dshcyt-running .dshcyt-step-mark{border-color:color-mix(in srgb,var(--dshcyt-accent) 50%,transparent);color:var(--dshcyt-accent)}
.dshcyt-step.dshcyt-done .dshcyt-step-mark{background:var(--dsw-alias-state-success-primary);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
.dshcyt-toolgroup{margin-bottom:16px}
.dshcyt-toolgroup h4{margin:0 0 9px;font-size:11px;font-weight:650;color:var(--dsw-alias-label-tertiary);letter-spacing:.4px;text-transform:uppercase}
.dshcyt-toolcards{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px}
.dshcyt-toolcard{padding:13px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);text-align:left;font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;transition:all .2s ease}
.dshcyt-toolcard:hover{border-color:color-mix(in srgb,var(--dshcyt-accent) 42%,transparent);transform:translateY(-2px)}
.dshcyt-toolcard.dshcyt-on{border-color:var(--dshcyt-accent);background:color-mix(in srgb,var(--dshcyt-accent) 10%,transparent)}
.dshcyt-toolcard b{font-size:12px;font-weight:650}
.dshcyt-toolcard p{margin:5px 0 0;font-size:10.5px;color:var(--dsw-alias-label-tertiary);line-height:1.55}
.dshcyt-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}
.dshcyt-fieldlabel{display:flex;flex-direction:column;gap:5px;font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.dshcyt-json{display:flex;flex-direction:column;gap:5px;font-size:11px}
.dshcyt-json-row{display:flex;gap:10px;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);overflow-wrap:anywhere}
.dshcyt-json-key{flex:0 0 140px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-family-mono);font-size:10.5px}
.dshcyt-json-val{flex:1;min-width:0;color:var(--dsw-alias-label-primary)}
.dshcyt-table{width:100%;border-collapse:collapse;font-size:11.5px}
.dshcyt-table th{text-align:left;padding:9px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-weight:600;font-size:10.5px;white-space:nowrap}
.dshcyt-table td{padding:9px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:middle}
.dshcyt-table tr:hover td{background:var(--dsw-alias-interactive-bg-hover)}
.dshcyt-status{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:999px;font-size:10px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);white-space:nowrap}
.dshcyt-status.dshcyt-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 34%,transparent)}
.dshcyt-status.dshcyt-bad{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 34%,transparent)}
.dshcyt-status.dshcyt-wait{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 34%,transparent)}
.dshcyt-modal{position:fixed;z-index:9999;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1);backdrop-filter:blur(4px);animation:dshcyt-in .18s ease both}
.dshcyt-modal-box{width:min(820px,100%);max-height:82vh;display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-shadow-lv3)}
.dshcyt-modal-hd{display:flex;align-items:center;gap:10px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:13px;font-weight:650}
.dshcyt-modal-bd{padding:16px;overflow:auto;font-size:12px;line-height:1.7}
.dshcyt-toast{position:fixed;z-index:10000;right:22px;bottom:22px;padding:10px 14px;border:1px solid color-mix(in srgb,var(--dshcyt-accent) 40%,transparent);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:11.5px;box-shadow:var(--dsw-shadow-lv2);animation:dshcyt-up .22s ease both}
.dshcyt-conv{padding:10px;display:flex;flex-direction:column;gap:9px;font-family:var(--dsw-font-family);color:var(--dsw-alias-label-primary)}
.dshcyt-conv h4{margin:0;font-size:12px;font-weight:700}
.dshcyt-conv-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.dshcyt-conv-kpi{padding:7px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);text-align:center}
.dshcyt-conv-kpi b{display:block;font-size:15px;font-variant-numeric:tabular-nums}
.dshcyt-conv-kpi span{font-size:9.5px;color:var(--dsw-alias-label-tertiary)}
.dshcyt-divider{height:1px;background:var(--dsw-alias-border-l1);margin:2px 0}
@keyframes dshcyt-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes dshcyt-up{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes dshcyt-spin{to{transform:rotate(360deg)}}
@keyframes dshcyt-pulse{0%,100%{opacity:1}50%{opacity:.45}}
@keyframes dshcyt-shimmer{to{background-position:-200% 0}}
@container dshcyt-app (max-width:1000px){.dshcyt-rail{width:62px;padding:12px 8px}.dshcyt-brand-txt,.dshcyt-nav-label,.dshcyt-nav-badge,.dshcyt-rail-foot{display:none}.dshcyt-brand{justify-content:center;padding:4px 0 12px}.dshcyt-nav-item{justify-content:center;padding:10px}.dshcyt-scroll{padding:14px}.dshcyt-top-title span{display:none}}
@container dshcyt-app (max-width:640px){.dshcyt-grid.dshcyt-two{grid-template-columns:1fr}.dshcyt-kpi-num{font-size:23px}.dshcyt-json-key{flex-basis:92px}.dshcyt-topbar{padding:10px 12px}.dshcyt-badge{max-width:130px}}
@media (prefers-reduced-motion:reduce){.dshcyt-app *{animation:none!important;transition:none!important}}
.dshcyt-full{display:flex;flex-direction:column;gap:10px;min-height:calc(100vh - 160px)}
.dshcyt-full-bar{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}
.dshcyt-full-bar.dshcyt-quiet{opacity:.42;transition:opacity .2s ease}
.dshcyt-full-bar.dshcyt-quiet:hover,.dshcyt-full-bar.dshcyt-quiet:focus-within{opacity:1}
.dshcyt-full-warn{padding:10px 14px;border-radius:10px;background:rgba(240,158,59,.16);border:1px solid rgba(240,158,59,.45);font-size:13px}
.dshcyt-full-frame{flex:1 1 auto;width:100%;min-height:calc(100vh - 220px);border:1px solid var(--dsw-alias-border, rgba(127,127,127,.30));border-radius:12px;background:var(--dsw-alias-bg, #fff)}
@container dshcyt-app (max-width:1000px){.dshcyt-full{min-height:calc(100vh - 120px)}.dshcyt-full-frame{min-height:calc(100vh - 180px)}}
`;

    const ICONS = {
      dashboard: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
      ask: 'M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z',
      agents: 'M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 20v-2a4 4 0 0 0-3-3.87M16 2.13a4 4 0 0 1 0 7.75',
      tools: 'M14.7 6.3a5 5 0 0 0-6.6 6.6L3 18l3 3 5.1-5.1a5 5 0 0 0 6.6-6.6l-3 3-3-3z',
      jobs: 'M12 2 4 5v6c0 5 3.4 9.2 8 11 4.6-1.8 8-6 8-11V5zM9 12l2 2 4-4',
      ops: 'M3 12h4l3-7 4 14 3-7h4',
      collab: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
      key: 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4',
      settings: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-4v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.6V3h4v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.6 1H21v4h-.1a1.7 1.7 0 0 0-1.5 1z',
      play: 'M8 5v14l11-7z',
      stop: 'M7 7h10v10H7z',
      refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6',
      view: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
      check: 'M5 12l4 4L19 6',
      close: 'M6 6l12 12M18 6L6 18',
      retry: 'M20 11a8 8 0 1 0-2 5.3M20 5v6h-6'
    };

    function Icon(props) {
      return h('svg', { viewBox: '0 0 24 24', width: props.size || 16, height: props.size || 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: ICONS[props.name] || ICONS.dashboard }));
    }
    function Btn(props) {
      const cls = 'dshcyt-btn' + (props.variant ? ' dshcyt-' + props.variant : '') + (props.small ? ' dshcyt-sm' : '') + (props.className ? ' ' + props.className : '');
      return h('button', { type: 'button', className: cls, onClick: props.onClick, disabled: !!props.disabled, title: props.title || props.label }, props.icon ? h(Icon, { name: props.icon, size: props.small ? 12 : 14 }) : null, props.label);
    }
    function Card(props) {
      return h('section', { className: 'dshcyt-card' + (props.className ? ' ' + props.className : '') }, (props.title || props.actions) ? h('div', { className: 'dshcyt-card-hd' }, h('div', { className: 'dshcyt-card-title' }, props.title || '', props.hint ? h('span', { className: 'dshcyt-card-hint' }, props.hint) : null), props.actions ? h('div', { className: 'dshcyt-card-actions' }, props.actions) : null) : null, h('div', { className: 'dshcyt-card-bd' }, props.children));
    }
    function Empty(props) { return h('div', { className: 'dshcyt-empty' }, props.text || '暂无数据'); }
    function ErrorBox(props) { return props.text ? h('div', { className: 'dshcyt-error' }, props.text) : null; }
    function Led(props) {
      const cls = props.loading ? 'dshcyt-wait' : (props.ok ? 'dshcyt-ok' : '');
      const txt = props.loading ? '检测中' : (props.ok ? '后台运行中' : '后台未连接');
      return h('span', { className: 'dshcyt-led ' + cls, title: props.detail || txt }, h('i'), txt);
    }

    function inlineMd(text) {
      const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
      return parts.map(function (p, i) {
        if (p.indexOf('**') === 0 && p.lastIndexOf('**') === p.length - 2) return h('strong', { key: i }, p.slice(2, -2));
        if (p.indexOf('`') === 0 && p.lastIndexOf('`') === p.length - 1) return h('code', { key: i }, p.slice(1, -1));
        return p;
      });
    }
    function Markdown(props) {
      const lines = String(props.text || '').split(/\r?\n/);
      const out = [];
      let list = null;
      let code = null;
      const flush = function () { if (list) { out.push(h('ul', { key: 'ul' + out.length }, list)); list = null; } };
      lines.forEach(function (line, i) {
        if (line.indexOf('```') === 0) {
          if (code) { out.push(h('pre', { key: 'pre' + i }, h('code', null, code.join('\n')))); code = null; }
          else { flush(); code = []; }
          return;
        }
        if (code) { code.push(line); return; }
        const li = line.match(/^\s*[-*]\s+(.*)$/);
        if (li) { (list || (list = [])).push(h('li', { key: i }, inlineMd(li[1]))); return; }
        flush();
        const hd = line.match(/^(#{1,4})\s+(.*)$/);
        if (hd) { out.push(h('div', { key: i, className: 'dshcyt-md-h dshcyt-md-h' + hd[1].length }, inlineMd(hd[2]))); return; }
        if (!line.trim()) { out.push(h('div', { key: i, className: 'dshcyt-md-gap' })); return; }
        out.push(h('p', { key: i, className: 'dshcyt-md-p' }, inlineMd(line)));
      });
      flush();
      if (code) out.push(h('pre', null, h('code', null, code.join('\n'))));
      return h('div', { className: 'dshcyt-md' }, out.length ? out : h('div', { className: 'dshcyt-empty' }, '暂无内容'));
    }
    function JsonView(props) {
      const v = props.value;
      if (v === null || v === undefined) return h('span', { className: 'dshcyt-json-key' }, '—');
      if (typeof v !== 'object') return h('span', null, String(v));
      const entries = Array.isArray(v) ? v.map(function (x, i) { return [String(i), x]; }) : Object.keys(v).map(function (k) { return [k, v[k]]; });
      if (!entries.length) return h('div', { className: 'dshcyt-empty' }, '暂无数据');
      return h('div', { className: 'dshcyt-json' }, entries.map(function (e) {
        return h('div', { className: 'dshcyt-json-row', key: e[0] }, h('span', { className: 'dshcyt-json-key' }, e[0]), h('span', { className: 'dshcyt-json-val' }, e[1] && typeof e[1] === 'object' ? h(JsonView, { value: e[1] }) : String(e[1])));
      }));
    }
    function Donut(props) {
      const vals = props.values || [];
      const total = vals.reduce(function (a, x) { return a + (Number(x.v) || 0); }, 0);
      const colors = ['#4f7cff', '#8a5cff', '#25b39b', '#f0a13a'];
      let acc = 0;
      const C = 2 * Math.PI * 46;
      const arcs = total > 0 ? vals.map(function (x, i) {
        const n = Number(x.v) || 0;
        const len = C * n / total;
        const el = h('circle', { key: i, cx: 60, cy: 60, r: 46, fill: 'none', stroke: colors[i % colors.length], strokeWidth: 14, strokeDasharray: len + ' ' + (C - len), strokeDashoffset: -acc, transform: 'rotate(-90 60 60)' });
        acc += len;
        return el;
      }) : null;
      return h('div', { className: 'dshcyt-chart' },
        h('svg', { width: 120, height: 120, viewBox: '0 0 120 120', 'aria-hidden': 'true' },
          h('circle', { cx: 60, cy: 60, r: 46, fill: 'none', stroke: 'var(--dsw-alias-bg-layer-3)', strokeWidth: 14 }),
          arcs,
          h('text', { x: 60, y: 57, textAnchor: 'middle', fill: 'var(--dsw-alias-label-primary)', fontSize: 19, fontWeight: 700 }, total > 0 ? String(total) : '—'),
          h('text', { x: 60, y: 74, textAnchor: 'middle', fill: 'var(--dsw-alias-label-tertiary)', fontSize: 10 }, props.center || '总计')
        ),
        h('div', { className: 'dshcyt-legend' }, vals.map(function (x, i) {
          return h('div', { className: 'dshcyt-legend-row', key: i }, h('i', { style: { background: colors[i % colors.length] } }), x.k, h('b', null, numText(x.v)));
        }))
      );
    }

    const SECTIONS = [
      { key: 'dashboard', label: '指挥舱', icon: 'dashboard' },
      { key: 'ask', label: '智能问数', icon: 'ask' },
      { key: 'agents', label: '数字员工', icon: 'agents' },
      { key: 'tools', label: '工具箱', icon: 'tools' },
      { key: 'biz', label: '业务管理', icon: 'ops' },
      { key: 'collab', label: '多方协同', icon: 'collab' },
      { key: 'jobs', label: '任务审批', icon: 'jobs' },
      { key: 'ops', label: '订单执行', icon: 'ops' },
      { key: 'full', label: '完整界面', icon: 'view' },
      { key: 'license', label: '授权与订阅', icon: 'key' },
      { key: 'settings', label: '设置', icon: 'settings' },
    ];

    function PanelIcon() {
      return h('button', { type: 'button', className: 'dshcyt-nav-item dshcyt-panel-entry', title: DICT_ZH.panelTitle, onClick: revealInRight },
        h(Icon, { name: 'ops', size: 18 }), h('span', { className: 'dshcyt-nav-label' }, DICT_ZH.panel));
    }
    function PaneTitle() { return h('span', { className: 'dshcyt-pane-tab-title' }, DICT_ZH.panel); }

    function Dashboard(props) {
      const ov = props.overview || {};
      const metrics = ov.metrics || {};
      const recent = Array.isArray(ov.recent) ? ov.recent : [];
      const ping = props.ping || {};
      const backend = ping.backend || {};
      const errs = props.errors || {};
      const errText = Object.keys(errs).map(function (k) { return errs[k]; }).join('；');
      const kpis = [
        { k: 'orders', label: '订单', icon: 'ops' },
        { k: 'quotes', label: '报价', icon: 'dashboard' },
        { k: 'tasks', label: '任务', icon: 'agents' },
        { k: 'approvals', label: '待审批', icon: 'jobs' },
      ];
      const bars = [
        { k: '订单', v: numText(metrics.orders) },
        { k: '报价', v: numText(metrics.quotes) },
        { k: '任务', v: numText(metrics.tasks) },
        { k: '执行中', v: numText(metrics.jobs) },
      ];
      const max = Math.max(1, bars.reduce(function (a, b) { const n = Number(b.v) || 0; return Math.max(a, n); }, 0));
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '指挥舱'), h('p', null, '业务全景 · 数据来自后台真实快照，缺失项显示「—」')),
        backend.running !== true ? h(Card, { title: '尚未连接业务引擎', hint: '一步即可连上' },
          h('div', { className: 'dshcyt-col' },
            h('div', { className: 'dshcyt-hint' }, shown(backend.error === undefined ? '' : backend.error) || '当前未连接，完整工作台与业务工具不可用。'),
            h('div', { className: 'dshcyt-row' },
              h(Btn, { label: '一键连接 / 体检', icon: 'play', variant: 'primary', small: true, onClick: function () { props.go('diagnose'); } }),
              h(Btn, { label: '重新检测', icon: 'refresh', small: true, onClick: props.reload }))))
          : null,
        h('div', { className: 'dshcyt-grid' }, kpis.map(function (x) {
          return h('div', { className: 'dshcyt-card dshcyt-kpi', key: x.k },
            h('div', { className: 'dshcyt-kpi-top' }, x.label, h('span', { className: 'dshcyt-kpi-ico' }, h(Icon, { name: x.icon, size: 15 }))),
            h('div', { className: 'dshcyt-kpi-num' }, numText(metrics[x.k])),
            h('div', { className: 'dshcyt-kpi-foot' }, metrics[x.k] === undefined ? '后台未提供该指标' : '实时统计'));
        })),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: '业务分布', hint: '待审批 / 任务 / 执行中' },
            h(Donut, { values: [{ k: '待审批', v: metrics.approvals }, { k: '任务', v: metrics.tasks }, { k: '执行中', v: metrics.jobs }], center: '任务概览' })),
          h(Card, { title: '规模对比' }, bars.map(function (b) {
            return h('div', { key: b.k, style: { marginBottom: '10px' } }, h('div', { className: 'dshcyt-row', style: { justifyContent: 'space-between' } }, h('span', { className: 'dshcyt-hint' }, b.k), h('b', { style: { fontSize: '12px' } }, b.v)), h('div', { className: 'dshcyt-bar' }, h('i', { style: { width: ((Number(b.v) || 0) / max * 100) + '%' } })));
          }))
        ),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: '最近活动', hint: recent.length + ' 条', actions: h(Btn, { label: '刷新', icon: 'refresh', small: true, onClick: props.reload }) },
            recent.length ? h('div', { className: 'dshcyt-list' }, recent.slice(0, 12).map(function (r, i) {
              return h('div', { className: 'dshcyt-list-row', key: i }, h('i', { className: 'dshcyt-dot' }), h('div', { className: 'dshcyt-list-main' }, h('b', null, shown(r.title || r.name || r.action || r.id)), h('span', null, shown(r.summary || r.detail || r.status || '—'))), h('span', { className: 'dshcyt-time' }, timeText(r.createdAt || r.at || r.time)));
            })) : h(Empty, { text: '后台暂无活动记录' })),
          h('div', { className: 'dshcyt-col' },
            h(Card, { title: '快捷操作' }, h('div', { className: 'dshcyt-quick' }, [
              { k: 'ask', label: '智能问数', icon: 'ask' }, { k: 'agents', label: '数字员工', icon: 'agents' },
              { k: 'jobs', label: '任务审批', icon: 'jobs' }, { k: 'ops', label: '订单执行', icon: 'ops' },
              { k: 'diagnose', label: '一键体检', icon: 'check' }, { k: 'full', label: '完整界面', icon: 'view' },
            ].map(function (x) { return h('button', { key: x.k, onClick: function () { props.go(x.k); } }, h(Icon, { name: x.icon, size: 15 }), x.label); }))),
            h(Card, { title: '后端状态', hint: '数据源透明', actions: h(Led, { ok: backend.running === true, loading: props.loading, detail: ping.version || '' }) },
              h('div', { className: 'dshcyt-col' },
                h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '版本'), h('b', { style: { fontSize: '12px' } }, shown(ping.version))),
                h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '端口'), h('b', { style: { fontSize: '12px' } }, shown(backend.port))),
                h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '数据文件'), h('b', { style: { fontSize: '12px', overflowWrap: 'anywhere' } }, shown(backend.dataFile))),
                h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '后台快照'), h('b', { style: { fontSize: '12px' } }, ov.sources && ov.sources.backend ? '已连接' : '未连接')),
                h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '数据来源'), h('b', { style: { fontSize: '12px' } }, ov.sources && ov.sources.remote ? ('服务器 ' + shown(ov.sources.origin)) : '本机 data.json')),
                ov.sources && ov.sources.dataWarning ? h('div', { className: 'dshcyt-hint' }, '⚠ ' + shown(ov.sources.dataWarning)) : null,
                h('div', { className: 'dshcyt-hint' }, '生成时间：' + timeText(ov.generatedAt))
              ))
          )
        ),
        errText ? h(ErrorBox, { text: errText }) : null
      );
    }

    function AskPanel(props) {
      const [text, setText] = useState('');
      const [msgs, setMsgs] = useState([]);
      const [busy, setBusy] = useState(false);
      const stopRef = useRef(null);
      const copyText = async function (t) {
        try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(t); (props.notify || function () {})('已复制回答'); return; } } catch (e) { void e; }
        (props.notify || function () {})('复制失败，请手动选中文本');
      };
      const patch = function (fn) { setMsgs(function (old) { if (!old.length) return old; const next = old.slice(); next[next.length - 1] = fn(next[next.length - 1]); return next; }); };
      const examples = ['近一周订单量趋势如何？', '哪些报价还没转成订单？', '列出待审批任务并说明风险', '帮我总结今天的业务异常'];
      const send = async function (q0) {
        const q = String(q0 || text).trim();
        if (!q || busy) return;
        setText(''); setBusy(true);
        setMsgs(function (old) { return old.concat([{ role: 'me', text: q }, { role: 'ai', text: '', reason: '', attempt: false }]); });
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        try {
          await streamAgent({ kind: 'ask', question: q, provider: props.model.provider, model: props.model.model }, {
            signal: ctl ? ctl.signal : undefined, abort: ctl ? function () { ctl.abort(); } : null, onAbort: function (fn) { stopRef.current = fn; },
            onAttempt: function () { patch(function (m) { return Object.assign({}, m, { attempt: true }); }); },
            onReasoning: function (s) { patch(function (m) { return Object.assign({}, m, { reason: m.reason + s }); }); },
            onText: function (s) { patch(function (m) { return Object.assign({}, m, { text: m.text + s, attempt: false }); }); }
          });
          patch(function (m) { return Object.assign({}, m, { attempt: false }); });
        } catch (e) {
          const tail = e && e.name === 'AbortError' ? '（已停止）' : safeErr(e, DICT_ZH.rpcFail);
          patch(function (m) { return Object.assign({}, m, { text: m.text + '\n' + tail, attempt: false }); });
        } finally { stopRef.current = null; setBusy(false); }
      };
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '智能问数'), h('p', null, '基于业务快照，由 Harness 当前模型作答')),
        h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-badge' }, h('i'), '模型：', shown(props.model.provider || '—'), ' / ', shown(props.model.model || '—')), props.llmOptions && props.llmOptions.resolved ? h('span', { className: 'dshcyt-hint' }, '已解析默认模型') : h('span', { className: 'dshcyt-hint' }, '未解析默认模型，请在设置中选择')),
        h(Card, { title: '对话', hint: '回车发送 · Shift+回车换行', actions: h('div', { className: 'dshcyt-row' }, busy ? h(Btn, { label: '停止', icon: 'stop', variant: 'danger', small: true, onClick: function () { if (stopRef.current) stopRef.current(); } }) : null, msgs.length ? h(Btn, { label: '复制最新回答', icon: 'view', small: true, disabled: busy, onClick: function () { for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].role === 'ai' && msgs[i].text) { copyText(msgs[i].text); return; } } } }) : null, h(Btn, { label: '清空', icon: 'close', small: true, onClick: function () { setMsgs([]); } })) },
          h('div', { className: 'dshcyt-chat' },
            h('div', { className: 'dshcyt-msgs' }, msgs.length ? msgs.map(function (m, i) {
              return h('div', { className: 'dshcyt-msg ' + (m.role === 'me' ? 'dshcyt-me' : ''), key: i },
                h('div', { className: 'dshcyt-avatar' }, m.role === 'me' ? '我' : 'AI'),
                h('div', { className: 'dshcyt-bubble' },
                  m.role === 'ai' && m.reason ? h('details', { className: 'dshcyt-reason', open: false }, h('summary', null, '思考过程'), h('div', { className: 'dshcyt-reason-body' }, m.reason)) : null,
                  m.role === 'ai' && m.attempt && !m.text ? h('div', { className: 'dshcyt-row' }, h('i', { className: 'dshcyt-spin' }), '正在思考…') : null,
                  m.role === 'ai' ? h('div', null, h(Markdown, { text: m.text }), m.text ? h('div', { className: 'dshcyt-row', style: { marginTop: 6, justifyContent: 'flex-end' } }, h(Btn, { label: '复制', small: true, onClick: function () { copyText(m.text); } })) : null) : m.text
                )
              );
            }) : h(Empty, { text: '还没有对话。试试下面的示例问题。' })),
            h('div', { className: 'dshcyt-composer' },
              h('div', { className: 'dshcyt-row' }, examples.map(function (x) { return h('button', { type: 'button', className: 'dshcyt-chip', key: x, disabled: busy, onClick: function () { send(x); } }, x); })),
              h('textarea', { className: 'dshcyt-input', value: text, placeholder: '输入业务问题，回车发送，Shift+回车换行…', onChange: function (e) { setText(e.target.value); }, onKeyDown: function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } } }),
              h('div', { className: 'dshcyt-row', style: { justifyContent: 'flex-end' } }, h(Btn, { label: busy ? '生成中…' : '发送', icon: busy ? 'refresh' : 'play', variant: 'primary', disabled: busy || !text.trim(), onClick: function () { send(); } }))
            )
          )
        ),
        props.error ? h(ErrorBox, { text: props.error }) : null
      );
    }

    function AgentsPanel(props) {
      const roles = Array.isArray(props.roles) ? props.roles : [];
      const [active, setActive] = useState(roles[0] || null);
      const [inputText, setInputText] = useState('');
      const [steps, setSteps] = useState([]);
      const [report, setReport] = useState('');
      const [busy, setBusy] = useState(false);
      const [artifacts, setArtifacts] = useState([]);
      const [viewing, setViewing] = useState(null);
      const [error, setError] = useState('');
      const stopRef = useRef(null);
      const loadArtifacts = useCallback(function (roleId) {
        return hostRpc('artifacts', roleId ? { roleId: roleId } : {}).then(function (r) { setArtifacts(Array.isArray(r.items) ? r.items : []); }).catch(function (e) { void e; setArtifacts([]); });
      }, []);
      useEffect(function () { loadArtifacts(null); }, [loadArtifacts]);
      useEffect(function () { if (!active && roles.length) setActive(roles[0]); }, [roles, active]);
      useEffect(function () {
        const onKey = function (e) { if (e.key === 'Escape') setViewing(null); };
        window.addEventListener('keydown', onKey);
        return function () { window.removeEventListener('keydown', onKey); };
      }, []);
      const run = async function () {
        if (!active || busy) return;
        setBusy(true); setError(''); setReport('');
        setSteps((active.steps || []).map(function (s) { return { text: s, status: 'wait' }; }));
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let idx = 0;
        try {
          await streamAgent({ kind: 'role', roleId: active.id, input: inputText, provider: props.model.provider, model: props.model.model }, {
            signal: ctl ? ctl.signal : undefined, abort: ctl ? function () { ctl.abort(); } : null, onAbort: function (fn) { stopRef.current = fn; },
            onStep: function (d) { const t = shown(d && (d.text || d.title || d.step || d)); setSteps(function (old) { const next = old.slice(); if (idx < next.length) { next[idx] = { text: t, status: 'done' }; idx++; } else next.push({ text: t, status: 'done' }); return next; }); },
            onTool: function (d) { setSteps(function (old) { return old.concat([{ text: '工具：' + shown(d && (d.name || d.tool || d)), status: 'done' }]); }); },
            onText: function (s) { setReport(function (old) { return old + s; }); }
          });
          setSteps(function (old) { return old.map(function (s) { return s.status === 'wait' ? { text: s.text, status: 'done' } : s; }); });
          await loadArtifacts(active.id);
        } catch (e) {
          setError(e && e.name === 'AbortError' ? '运行已停止' : safeErr(e, DICT_ZH.rpcFail));
        } finally { stopRef.current = null; setBusy(false); }
      };
      const openArtifact = async function (id) {
        try {
          const r = await hostRpc('artifactGet', { id: id });
          const hit = artifacts.find(function (a) { return a.id === id; });
          setViewing({ title: (hit && hit.title) || id, content: shown(r.content) });
        } catch (e) { setError(safeErr(e, DICT_ZH.rpcFail)); }
      };
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '数字员工'), h('p', null, roles.length + ' 个岗位 · 步骤串行执行，结果为真实模型输出')),
        roles.length ? h('div', { className: 'dshcyt-rolegrid' }, roles.slice(0, 6).map(function (r, i) {
          return h('button', { type: 'button', key: r.id || i, className: 'dshcyt-role' + (active && active.id === r.id ? ' dshcyt-on' : ''), onClick: function () { setActive(r); setInputText(''); setReport(''); setError(''); setSteps([]); } },
            h('span', { className: 'dshcyt-role-ico' }, h(Icon, { name: ['ops', 'ask', 'jobs', 'tools', 'agents', 'dashboard'][i % 6], size: 17 })),
            h('b', null, shown(r.name || r.id)), h('p', null, shown(r.description || '暂无岗位说明')),
            Array.isArray(r.steps) && r.steps.length ? h('span', { className: 'dshcyt-hint' }, r.steps.length + ' 个步骤') : null
          );
        })) : h(Empty, { text: '后台未提供岗位列表，数字员工暂不可用。' }),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: active ? '执行 · ' + shown(active.name || active.id) : '执行', hint: '工作流', actions: busy ? h(Btn, { label: '停止', icon: 'stop', variant: 'danger', small: true, onClick: function () { if (stopRef.current) stopRef.current(); } }) : h(Btn, { label: '运行', icon: 'play', variant: 'primary', small: true, disabled: !active || busy, onClick: run }) },
            active ? h('div', { className: 'dshcyt-col' },
              h('textarea', { className: 'dshcyt-input', value: inputText, placeholder: '输入交给该员工的任务与目标…', onChange: function (e) { setInputText(e.target.value); } }),
              steps.length ? h('div', { className: 'dshcyt-steps' }, steps.map(function (s, i) {
                return h('div', { className: 'dshcyt-step ' + (s.status === 'running' ? 'dshcyt-running' : s.status === 'done' ? 'dshcyt-done' : ''), key: i },
                  h('span', { className: 'dshcyt-step-mark' }, s.status === 'done' ? '✓' : (s.status === 'running' ? h('i', { className: 'dshcyt-spin' }) : String(i + 1))), h('span', null, s.text));
              })) : h(Empty, { text: '尚未运行。选择一个岗位后点击「运行」。' })
            ) : h(Empty, { text: '请先选择一位数字员工' })),
          h(Card, { title: '产物报告', hint: '已落盘', actions: report ? h(Btn, { label: '复制报告', icon: 'view', small: true, onClick: function () { try { navigator.clipboard.writeText(report); (props.notify || function () {})('已复制报告'); } catch (e) { (props.notify || function () {})('复制失败'); } } }) : null }, report ? h(Markdown, { text: report }) : h(Empty, { text: '运行完成后在此显示完整 Markdown 报告' }))
        ),
        h(Card, { title: '产物库', hint: artifacts.length + ' 项', actions: h(Btn, { label: '刷新', icon: 'refresh', small: true, onClick: function () { loadArtifacts(null); } }) },
          artifacts.length ? h('div', { className: 'dshcyt-list' }, artifacts.map(function (a, i) {
            return h('div', { className: 'dshcyt-list-row', key: a.id || i }, h('div', { className: 'dshcyt-list-main' }, h('b', null, shown(a.title || a.roleId || a.id)), h('span', null, timeText(a.createdAt) + ' · ' + shown(a.preview).slice(0, 90))), h(Btn, { label: '查看', icon: 'view', small: true, onClick: function () { openArtifact(a.id); } }));
          })) : h(Empty, { text: '暂无已保存的报告' })),
        ErrorBox({ text: error }),
        viewing ? h('div', { className: 'dshcyt-modal', onClick: function () { setViewing(null); } }, h('div', { className: 'dshcyt-modal-box', onClick: function (e) { e.stopPropagation(); } }, h('div', { className: 'dshcyt-modal-hd' }, shown(viewing.title), h('div', { style: { marginLeft: 'auto' } }, h(Btn, { label: '关闭', small: true, onClick: function () { setViewing(null); } }))), h('div', { className: 'dshcyt-modal-bd' }, h(Markdown, { text: viewing.content })))) : null
      );
    }


    // 多方协同面板：货代主操作；货主 / 车队 / 报关行 / 海外代理 通过分享码门户与免登录现场链接协同。
    function CollabPanel(props) {
      const [projects, setProjects] = useState([]);
      const [pid, setPid] = useState('');
      const [detail, setDetail] = useState(null);
      const [stakeholders, setStakeholders] = useState([]);
      const [tasks, setTasks] = useState([]);
      const [decls, setDecls] = useState([]);
      const [links, setLinks] = useState({});
      const [view, setView] = useState(null);
      const [msg, setMsg] = useState('');
      const [err, setErr] = useState('');
      const [busy, setBusy] = useState(false);
      const [newSh, setNewSh] = useState({ type: 'CLIENT', name: '', phone: '' });
      const port = (props.ping && props.ping.backend && props.ping.backend.port) || 3001;
      const configured = props.settings && props.settings.publicBaseUrl ? String(props.settings.publicBaseUrl).replace(/\/+$/, '') : '';
      const base = configured || ('http://127.0.0.1:' + port);
      const call = async function (id, args) { const r = await hostRpc('toolRun', { id: id, args: args || {} }); return r.result === undefined ? r : r.result; };

      useEffect(function () {
        let alive = true;
        (async function () {
          try { const r = await call('projectList', {}); if (!alive) return; const list = Array.isArray(r.projects) ? r.projects : []; setProjects(list); if (list.length) setPid(function (old) { return old || list[0].id; }); }
          catch (e) { if (alive) setErr(safeErr(e, DICT_ZH.rpcFail)); }
        })();
        return function () { alive = false; };
      }, []);

      const loadAll = useCallback(async function (id) {
        if (!id) return;
        setErr(''); setView(null); setLinks({});
        try {
          const r = await Promise.all([call('projectGet', { pid: id }), call('collabStakeholders', { pid: id }), call('collabTruckingList', { projectId: id }), call('collabCustomsList', { projectId: id })]);
          setDetail(r[0].project || null);
          setStakeholders(Array.isArray(r[1].stakeholders) ? r[1].stakeholders : []);
          setTasks(Array.isArray(r[2].tasks) ? r[2].tasks : []);
          setDecls(Array.isArray(r[3].decls) ? r[3].decls : []);
        } catch (e) { setErr(safeErr(e, DICT_ZH.rpcFail)); }
      }, []);
      useEffect(function () { if (pid) loadAll(pid); }, [pid, loadAll]);

      const runAct = async function (id, args) {
        setBusy(true); setMsg(''); setErr('');
        try { await call(id, args); setMsg('已执行：' + id); await loadAll(pid); }
        catch (e) { setErr(safeErr(e, DICT_ZH.rpcFail)); }
        finally { setBusy(false); }
      };
      const makeLink = async function (kind, id) {
        try { const r = await call(kind === 'truck' ? 'collabTruckerLink' : 'collabCustomsLink', { id: id }); setLinks(function (old) { const n = Object.assign({}, old); n[kind + id] = base + (r.url || ''); return n; }); }
        catch (e) { setErr(safeErr(e, DICT_ZH.rpcFail)); }
      };
      const copy = function (text) {
        try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); setMsg('已复制：' + text); return; } } catch (e) { void e; }
        setMsg(text);
      };
      const share = detail && detail.shareCode;
      const revoked = !!(detail && detail.shareCodeRevokedAt);
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '多方协同'), h('p', null, '货主/车队/报关行/海外代理凭分享码或免登录链接协同')),
        !configured ? h('div', { className: 'dshcyt-hint' }, '⚠ 当前链接为 127.0.0.1，只有本机能打开。要发给外部客户/车队/报关行，请在「设置 → 业务写操作认证 → 协同外网地址」填入公网或局域网地址（如 https://你的域名）。') : null,
        h(Card, { title: '选择订单', hint: projects.length + ' 单' },
          projects.length ? h('select', { className: 'dshcyt-select', value: pid, onChange: function (e) { setPid(e.target.value); } }, projects.map(function (p) { return h('option', { key: p.id, value: p.id }, shown(p.name || p.id) + ' · ' + shown(p.customerName || '') + ' · ' + shown(p.status || '')); })) : h(Empty, { text: '暂无订单，请先在「业务管理 → 订单管理」新建' })
        ),
        detail ? h(Card, { title: '客户门户（货主自助填单）', hint: revoked ? '已吊销' : (share ? '分享码 ' + share : '无分享码') },
          h('div', { className: 'dshcyt-col' },
            h('div', { className: 'dshcyt-hint' }, '链接：' + (share ? base + '/p/' + share : '（该订单无分享码）')),
            detail.shareCodeExpiresAt ? h('div', { className: 'dshcyt-hint' }, '有效期至 ' + timeText(detail.shareCodeExpiresAt)) : null,
            h('div', { className: 'dshcyt-row' },
              h(Btn, { label: '复制门户链接', small: true, icon: 'view', onClick: function () { if (share) copy(base + '/p/' + share); } }),
              h(Btn, { label: '续期 90 天', small: true, icon: 'refresh', disabled: busy, onClick: function () { runAct('collabShareRenew', { pid: pid, days: 90 }); } }),
              h(Btn, { label: '吊销分享码', small: true, icon: 'close', disabled: busy, onClick: function () { runAct('collabShareRevoke', { pid: pid }); } })
            ),
            h('div', { className: 'dshcyt-hint' }, '客户打开链接免注册填写接单清单、回传资料、确认报价与提单。')
          )
        ) : null,
        detail ? h(Card, { title: '干系人（货主 / 车队 / 报关行 / 海外代理）', hint: stakeholders.length + ' 人' },
          h('div', { className: 'dshcyt-col' },
            stakeholders.length ? h('table', { className: 'dshcyt-table' }, h('thead', null, h('tr', null, h('th', null, '姓名'), h('th', null, '类型'), h('th', null, '手机'), h('th', null, '备注'))), h('tbody', null, stakeholders.map(function (s, i) { return h('tr', { key: s.id || i }, h('td', null, shown(s.name)), h('td', null, shown(s.type)), h('td', null, shown(s.phone)), h('td', null, shown(s.note))); }))) : h(Empty, { text: '暂无干系人' }),
            h('div', { className: 'dshcyt-row' },
              h('select', { className: 'dshcyt-select', value: newSh.type, onChange: function (e) { setNewSh(Object.assign({}, newSh, { type: e.target.value })); } }, ['CLIENT', 'FLEET', 'CUSTOMS', 'OVERSEAS', 'OTHER'].map(function (t) { return h('option', { key: t, value: t }, t); })),
              h('input', { className: 'dshcyt-field', value: newSh.name, placeholder: '姓名', onChange: function (e) { setNewSh(Object.assign({}, newSh, { name: e.target.value })); } }),
              h('input', { className: 'dshcyt-field', value: newSh.phone, placeholder: '手机号', onChange: function (e) { setNewSh(Object.assign({}, newSh, { phone: e.target.value })); } }),
              h(Btn, { label: '添加干系人', small: true, icon: 'play', disabled: busy || !newSh.name.trim(), onClick: async function () { await runAct('collabStakeholderAdd', { pid: pid, type: newSh.type, name: newSh.name, phone: newSh.phone }); setNewSh({ type: newSh.type, name: '', phone: '' }); } })
            )
          )
        ) : null,
        detail ? h(Card, { title: '拖车任务 → 司机免登录收件链接', hint: tasks.length + ' 个任务' },
          tasks.length ? h('div', { className: 'dshcyt-list' }, tasks.map(function (t, i) {
            const lk = links['truck' + t.id];
            return h('div', { className: 'dshcyt-list-row', key: t.id || i },
              h('div', { className: 'dshcyt-list-main' }, h('b', null, shown(t.title || t.taskNo || t.id)), h('span', null, shown(t.status) + ' · 司机 ' + shown(t.driver || '—') + ' · 车牌 ' + shown(t.truckNo || '—'))),
              h('div', { className: 'dshcyt-row' }, h(Btn, { label: lk ? '复制司机链接' : '生成司机链接', small: true, onClick: function () { if (lk) copy(lk); else makeLink('truck', t.id); } }), lk ? h('span', { className: 'dshcyt-hint' }, shown(lk).slice(0, 80)) : null)
            );
          })) : h(Empty, { text: '暂无拖车任务' })
        ) : null,
        detail ? h(Card, { title: '报关任务 → 报关行免登录收件链接', hint: decls.length + ' 个任务' },
          decls.length ? h('div', { className: 'dshcyt-list' }, decls.map(function (d, i) {
            const lk = links['decl' + d.id];
            return h('div', { className: 'dshcyt-list-row', key: d.id || i },
              h('div', { className: 'dshcyt-list-main' }, h('b', null, shown(d.goodsName || d.declNo || d.id)), h('span', null, shown(d.status) + ' · HS ' + shown(d.hsCode || '—') + ' · 报关行 ' + shown(d.customsBroker || '—'))),
              h('div', { className: 'dshcyt-row' }, h(Btn, { label: lk ? '复制报关行链接' : '生成报关行链接', small: true, onClick: function () { if (lk) copy(lk); else makeLink('decl', d.id); } }), lk ? h('span', { className: 'dshcyt-hint' }, shown(lk).slice(0, 80)) : null)
            );
          })) : h(Empty, { text: '暂无报关任务' })
        ) : null,
        detail ? h(Card, { title: '多角色协同泳道', hint: '按角色裁剪的协作视图' },
          h('div', { className: 'dshcyt-col' },
            h('div', { className: 'dshcyt-row' }, h(Btn, { label: '查看协同泳道', small: true, onClick: async function () { try { const v = await call('collabMultiroleView', { id: pid }); setView(v); } catch (e) { setErr(safeErr(e, DICT_ZH.rpcFail)); } } })),
            view ? h(JsonView, { value: view }) : null
          )
        ) : null,
        msg ? h('div', { className: 'dshcyt-hint' }, msg) : null,
        ErrorBox({ text: err })
      );
    }

    // 业务管理面板：按手册章节分组展示全部业务工具，点选后填参执行（数据驱动，与工具箱同源）。
    const BIZ_CHAPTERS = [
      { key: '主数据', label: '① 主数据', hint: '港口 / 船公司 / 海外代理 / 汇率 / 费用规则' },
      { key: '询价报价', label: '②④ 询价报价', hint: '询价→比价→生成报价→转订单' },
      { key: '订单管理', label: '⑤ 订单管理', hint: '建单 / 状态 / 步骤 / 运单 / 费用 / 订舱' },
      { key: '单证', label: '⑦ 单证校验', hint: '单单一致（报关四件套交叉校验）' },
      { key: '单证中心', label: '⑧ 单证中心', hint: '新建 / 编辑 / 流转 / 删除' },
      { key: '财务管理', label: '⑨ 财务管理', hint: '账单→发票→核销→报表' },
      { key: '仓储库存', label: '⑪ 仓储库存', hint: '仓库 / 出入库流水' },
      { key: '异常理赔', label: '⑫ 异常理赔', hint: '理赔建案 / 流转 / 结案' },
      { key: '统计报表', label: '⑬ 统计报表', hint: '经营 KPI / 订单明细 / 现金流 / 对账单' },
      { key: '待办审批', label: '⑭ 待办审批', hint: '待办 / 审批单' },
      { key: '系统设置', label: '⑰ 系统设置', hint: '编号规则 / 状态节点 / 通知模板' },
      { key: '对外接口', label: '⑯ 对外接口', hint: '白牌站点 / 套餐方案' },
      { key: '同行协同', label: '⑱ 同行协同', hint: '甩货板 / 联防统计' },
      { key: '报价', label: '③ 报价前必查', hint: '报价穿透 / 信誉 / 目的港费用 / 风控' },
      { key: '风控', label: '⑦ 出单前把关', hint: '单单一致 / 执行链' },
      { key: '情报', label: '⑥ 执行协同', hint: '港口情报 / 车队档期 / 事实库' },
      { key: '目的港', label: '⑩ 目的港之后', hint: '费用 / 滞箱 / 账单反查' },
      { key: '信用', label: '⑩ 承诺与信用', hint: '承诺核验 / 企业信誉' },
      { key: '资源', label: '⑥ 资源', hint: '车队档期 / 履约分' },
      { key: '操作', label: '⑦ 执行链', hint: '时间轴守卫 / 执行链查询' },
    ];

    function BizPanel(props) {
      const tools = Array.isArray(props.tools) ? props.tools : [];
      const byGroup = useMemo(function () {
        const m = {}; tools.forEach(function (t) { const g = t.group || '其他'; (m[g] = m[g] || []).push(t); }); return m;
      }, [tools]);
      const [chapter, setChapter] = useState(BIZ_CHAPTERS[0] && BIZ_CHAPTERS[0].key);
      const [query, setQuery] = useState('');
      const [lastArgs, setLastArgs] = useState({});
      const [selected, setSelected] = useState(null);
      const [values, setValues] = useState({});
      const [result, setResult] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [confirmed, setConfirmed] = useState(false);
      const chapterDef = BIZ_CHAPTERS.find(function (c) { return c.key === chapter; }) || BIZ_CHAPTERS[0];
      const items = (byGroup[chapter] || []);
      const licState = (props.license && props.license.state) || null;
      const tierRank = { free: 0, basic: 1, pro: 2, enterprise: 3 };
      const tierName = { free: '免费', basic: '基础版', pro: '专业版', enterprise: '企业版' };
      // 与 lib/license.js 的 TRIAL_MAX_TIER 保持一致：试用最高到专业版，企业版不随试用白送。
      const TRIAL_MAX_TIER = 'pro';
      // 用 hasOwnProperty 取档位：plan 为 "__proto__" 时 tierRank['__proto__'] 返回 Object.prototype
      // （truthy），旧写法 (tierRank[plan] || 0) >= need 会把未知套餐当高权限放行。
      const rankOf = function (v) { return Object.prototype.hasOwnProperty.call(tierRank, v) ? tierRank[v] : 0; };
      const canUse = function (t) {
        if (!licState) return true;   // 仅影响界面置灰；真正的拦截在 runTool 的 tierAllowed
        const have = licState.source === 'trial' ? rankOf(TRIAL_MAX_TIER) : rankOf(licState.plan);
        return have >= rankOf(t.tier || 'free');
      };
      const pick = function (t) { setSelected(t); setValues(lastArgs[t.id] || {}); setResult(null); setError(''); setConfirmed(false); };
      const args = function () { const a = {}; (selected.fields || []).forEach(function (f) { const v = values[f.key]; if (v !== undefined && v !== '') a[f.key] = v; }); if (selected.danger) a.__confirm = true; return a; };
      const missingRequired = function () {
        return (selected.fields || []).filter(function (f) { return f.required && (values[f.key] === undefined || values[f.key] === ''); }).map(function (f) { return f.label || f.key; });
      };
      const run = async function () {
        if (!selected || busy) return;
        if (selected.danger && !confirmed) { setError('这是危险操作：请先勾选「我确认执行该危险操作」'); return; }
        const miss = missingRequired();
        if (miss.length) { setError('请先填写必填参数：' + miss.join('、')); return; }
        const a = args();
        setLastArgs(function (old) { const n = Object.assign({}, old); n[selected.id] = a; return n; });
        setBusy(true); setError(''); setResult(null);
        try { const r = await hostRpc('toolRun', { id: selected.id, args: a }); setResult(r.result === undefined ? r : r.result); }
        catch (e) { setError(safeErr(e, DICT_ZH.rpcFail)); } finally { setBusy(false); }
      };
      const chaptersWithTools = BIZ_CHAPTERS.filter(function (c) { return (byGroup[c.key] || []).length; });
      const q = String(query || '').trim().toLowerCase();
      const searchHits = q ? tools.filter(function (t) { return (t.id + ' ' + (t.name || '') + ' ' + (t.description || '') + ' ' + (t.group || '')).toLowerCase().indexOf(q) >= 0; }) : [];
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '业务管理'), h('p', null, '按手册 ①-⑱ 组织的完整业务闭环 · 共 ' + tools.length + ' 个工具 · 写操作走本地管理员鉴权')),
        h('div', { className: 'dshcyt-row' },
          h('input', { className: 'dshcyt-field', value: query, placeholder: '跨章节搜索业务工具（如：核销、订舱、提单、分享码）…', onChange: function (e) { setQuery(e.target.value); } }),
          query ? h(Btn, { label: '清空', icon: 'close', small: true, onClick: function () { setQuery(''); } }) : null,
          q ? h('span', { className: 'dshcyt-hint' }, searchHits.length + ' 个匹配') : null),
        q ? h(Card, { title: '搜索结果', hint: searchHits.length + ' 项' }, searchHits.length ? h('div', { className: 'dshcyt-toolcards' }, searchHits.map(function (t, i) {
          return h('button', { type: 'button', key: t.id || i, className: 'dshcyt-toolcard' + (selected && selected.id === t.id ? ' dshcyt-on' : ''), onClick: function () { pick(t); } }, h('b', null, shown(t.name || t.id)), h('p', null, shown(t.group || '') + ' · ' + shown(t.description || '').slice(0, 70)));
        })) : h(Empty, { text: '没有匹配的工具，换个关键词试试' })) : null,
        h('div', { className: 'dshcyt-row', style: { flexWrap: 'wrap', gap: '6px', marginBottom: '12px' } }, chaptersWithTools.map(function (c) {
          return h('button', { type: 'button', key: c.key, className: 'dshcyt-chip' + (chapter === c.key ? ' dshcyt-on' : ''), onClick: function () { setChapter(c.key); setSelected(null); setResult(null); setError(''); } }, c.label);
        })),
        h(Card, { title: (chapterDef && chapterDef.label) || chapter, hint: (chapterDef && chapterDef.hint) || '' },
          items.length ? h('div', { className: 'dshcyt-toolcards' }, items.map(function (t, i) {
            return h('button', { type: 'button', key: t.id || i, className: 'dshcyt-toolcard' + (selected && selected.id === t.id ? ' dshcyt-on' : ''), onClick: function () { pick(t); } }, h('b', null, shown(t.name || t.id) + ' ', h('span', { style: { fontSize: '10px', opacity: 0.65, fontWeight: 400 } }, (tierName[t.tier || 'free'] || t.tier) + (canUse(t) ? '' : ' 🔒'))), h('p', null, shown(t.description || '').slice(0, 80)));
          })) : h(Empty, { text: '本章节暂无可用工具' })
        ),
        selected ? h(Card, { title: '运行 · ' + shown(selected.name || selected.id), hint: selected.group },
          (selected.fields || []).length ? h('div', { className: 'dshcyt-form' }, selected.fields.map(function (f) {
            const opts = Array.isArray(f.options) ? f.options : [];
            const onVal = function (v) { setValues(Object.assign({}, values, { [f.key]: v })); };
            const control = f.type === 'boolean'
              ? h('select', { className: 'dshcyt-select', value: values[f.key] === true || values[f.key] === 'true' ? 'true' : (values[f.key] === false || values[f.key] === 'false' ? 'false' : ''), onChange: function (e) { onVal(e.target.value === '' ? '' : e.target.value === 'true'); } },
                  h('option', { value: '' }, '— 未选择 —'), h('option', { value: 'true' }, '是'), h('option', { value: 'false' }, '否'))
              : opts.length ? h('select', { className: 'dshcyt-select', value: values[f.key] || '', onChange: function (e) { onVal(e.target.value); } }, opts.map(function (o) { const val = typeof o === 'object' ? (o.value || o.id || o.key) : o; const lab = typeof o === 'object' ? (o.label || o.name || val) : o; return h('option', { key: String(val), value: String(val) }, String(lab)); }))
              : h('input', { className: 'dshcyt-field', type: f.type === 'number' ? 'number' : 'text', value: values[f.key] || '', placeholder: f.required ? '必填' : '可选', onChange: function (e) { onVal(e.target.value); } });
            return h('label', { className: 'dshcyt-fieldlabel', key: f.key }, f.label || f.key, control);
          })) : h('div', { className: 'dshcyt-hint' }, '该工具无需参数'),
          selected.danger ? h('label', { className: 'dshcyt-fieldlabel', style: { flexDirection: 'row', alignItems: 'center', gap: '8px', marginTop: '10px' } }, h('input', { type: 'checkbox', checked: confirmed, onChange: function (e) { setConfirmed(e.target.checked); } }), '⚠ 危险操作：我确认执行（删除后不可直接恢复）') : null,
          !canUse(selected) ? h('div', { className: 'dshcyt-hint', style: { marginTop: '8px' } }, '🔒 需要「' + (tierName[selected.tier] || selected.tier) + '」授权（当前：' + (licState ? licState.planName : '未知') + '）。请到「授权与订阅」页输入授权码。') : null,
          h('div', { className: 'dshcyt-row', style: { marginTop: '12px' } }, h(Btn, { label: '执行', icon: 'play', variant: 'primary', disabled: busy || (selected.danger && !confirmed) || !canUse(selected), onClick: run }), h(Btn, { label: '重置参数', icon: 'refresh', small: true, disabled: busy, onClick: function () { setValues({}); setResult(null); setError(''); setConfirmed(false); } }))
        ) : null,
        ErrorBox({ text: error }),
        result !== null ? h(Card, { title: '执行结果', hint: 'JSON', actions: h(Btn, { label: '复制 JSON', icon: 'view', small: true, onClick: function () { try { navigator.clipboard.writeText(JSON.stringify(result, null, 2)); (props.notify || function () {})('已复制结果'); } catch (e) { (props.notify || function () {})('复制失败'); } } }) }, h(JsonView, { value: result })) : null
      );
    }

    function ToolsPanel(props) {
      const tools = Array.isArray(props.tools) ? props.tools : [];
      const [query, setQuery] = useState('');
      const [lastArgs, setLastArgs] = useState({});
      const [selected, setSelected] = useState(null);
      const [values, setValues] = useState({});
      const [result, setResult] = useState(null);
      const [error, setError] = useState('');
      const [explain, setExplain] = useState('');
      const [busy, setBusy] = useState(false);
      const stopRef = useRef(null);
      const groups = useMemo(function () { const g = []; tools.forEach(function (t) { const name = t.group || '其他'; let hit = g.find(function (x) { return x.name === name; }); if (!hit) { hit = { name: name, items: [] }; g.push(hit); } hit.items.push(t); }); return g; }, [tools]);
      const filtered = useMemo(function () {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return tools;
        return tools.filter(function (t) { return (t.id + ' ' + (t.name || '') + ' ' + (t.description || '') + ' ' + (t.group || '')).toLowerCase().indexOf(q) >= 0; });
      }, [tools, query]);
      const filteredGroups = useMemo(function () { const g = []; filtered.forEach(function (t) { const name = t.group || '其他'; let hit = g.find(function (x) { return x.name === name; }); if (!hit) { hit = { name: name, items: [] }; g.push(hit); } hit.items.push(t); }); return g; }, [filtered]);
      const pick = function (t) { setSelected(t); setValues(lastArgs[t.id] || {}); setResult(null); setExplain(''); setError(''); };
      const args = function () { const a = {}; (selected.fields || []).forEach(function (f) { const v = values[f.key]; if (v !== undefined && v !== '') a[f.key] = v; }); return a; };
      const missingRequired = function () {
        return (selected.fields || []).filter(function (f) { return f.required && (values[f.key] === undefined || values[f.key] === ''); }).map(function (f) { return f.label || f.key; });
      };
      const runTool = async function () {
        if (!selected || busy) return;
        const miss = missingRequired();
        if (miss.length) { setError('请先填写必填参数：' + miss.join('、')); return; }
        const a = args();
        setLastArgs(function (old) { const n = Object.assign({}, old); n[selected.id] = a; return n; });
        setBusy(true); setError(''); setResult(null);
        try { const r = await hostRpc('toolRun', { id: selected.id, args: a }); setResult(r.result === undefined ? r : r.result); }
        catch (e) { setError(safeErr(e, DICT_ZH.rpcFail)); } finally { setBusy(false); }
      };
      const explainTool = async function () {
        if (!selected || busy) return;
        const miss = missingRequired();
        if (miss.length) { setError('请先填写必填参数：' + miss.join('、')); return; }
        setBusy(true); setError(''); setExplain('');
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        try {
          await streamAgent({ kind: 'tool', toolId: selected.id, toolArgs: args(), provider: props.model.provider, model: props.model.model }, {
            signal: ctl ? ctl.signal : undefined, abort: ctl ? function () { ctl.abort(); } : null, onAbort: function (fn) { stopRef.current = fn; },
            onText: function (s) { setExplain(function (old) { return old + s; }); }
          });
        } catch (e) { setError(e && e.name === 'AbortError' ? '已停止' : safeErr(e, DICT_ZH.rpcFail)); } finally { stopRef.current = null; setBusy(false); }
      };
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '工具箱'), h('p', null, tools.length + ' 个工具 · 执行走后台白名单，解读走 Harness 模型')),
        h('div', { className: 'dshcyt-row' },
          h('input', { className: 'dshcyt-field', value: query, placeholder: '搜索工具名、用途或分组（如：滞箱、报价、目的港）…', onChange: function (e) { setQuery(e.target.value); } }),
          query ? h(Btn, { label: '清空', icon: 'close', small: true, onClick: function () { setQuery(''); } }) : null,
          h('span', { className: 'dshcyt-hint' }, filtered.length + ' / ' + tools.length)),
        filteredGroups.map(function (g) {
          return h('div', { className: 'dshcyt-toolgroup', key: g.name }, h('h4', null, g.name), h('div', { className: 'dshcyt-toolcards' }, g.items.map(function (t, i) {
            return h('button', { type: 'button', key: t.id || i, className: 'dshcyt-toolcard' + (selected && selected.id === t.id ? ' dshcyt-on' : ''), onClick: function () { pick(t); } }, h('b', null, shown(t.name || t.id)), h('p', null, shown(t.description || '暂无说明')));
          })));
        }),
        !filteredGroups.length ? h(Empty, { text: query ? '没有匹配的工具，换个关键词试试' : '后台未提供工具列表。' }) : null,
        selected ? h(Card, { title: '运行 · ' + shown(selected.name || selected.id), hint: selected.group || '', actions: busy ? h(Btn, { label: '停止', icon: 'stop', variant: 'danger', small: true, onClick: function () { if (stopRef.current) stopRef.current(); } }) : null },
          (selected.fields || []).length ? h('div', { className: 'dshcyt-form' }, selected.fields.map(function (f) {
            const opts = Array.isArray(f.options) ? f.options : [];
            const onVal = function (v) { setValues(Object.assign({}, values, { [f.key]: v })); };
            const control = f.type === 'boolean'
              ? h('select', { className: 'dshcyt-select', value: values[f.key] === true || values[f.key] === 'true' ? 'true' : (values[f.key] === false || values[f.key] === 'false' ? 'false' : ''), onChange: function (e) { onVal(e.target.value === '' ? '' : e.target.value === 'true'); } },
                  h('option', { value: '' }, '— 未选择 —'), h('option', { value: 'true' }, '是'), h('option', { value: 'false' }, '否'))
              : opts.length ? h('select', { className: 'dshcyt-select', value: values[f.key] || '', onChange: function (e) { onVal(e.target.value); } }, opts.map(function (o) { const val = typeof o === 'object' ? (o.value || o.id || o.key) : o; const lab = typeof o === 'object' ? (o.label || o.name || val) : o; return h('option', { key: String(val), value: String(val) }, String(lab)); }))
              : h('input', { className: 'dshcyt-field', type: f.type === 'number' ? 'number' : 'text', value: values[f.key] || '', placeholder: f.required ? '必填' : '可选', onChange: function (e) { onVal(e.target.value); } });
            return h('label', { className: 'dshcyt-fieldlabel', key: f.key }, f.label || f.key, control);
          })) : h('div', { className: 'dshcyt-hint' }, '该工具无需参数'),
          h('div', { className: 'dshcyt-row', style: { marginTop: '12px' } }, h(Btn, { label: '执行工具', icon: 'play', variant: 'primary', disabled: busy, onClick: runTool }), h(Btn, { label: '让模型解读', icon: 'ask', disabled: busy, onClick: explainTool }), h(Btn, { label: '重置参数', icon: 'refresh', small: true, disabled: busy, onClick: function () { setValues({}); setResult(null); setExplain(''); setError(''); } }))
        ) : null,
        ErrorBox({ text: error }),
        result !== null ? h(Card, { title: '执行结果', hint: 'JSON', actions: h(Btn, { label: '复制 JSON', icon: 'view', small: true, onClick: function () { try { navigator.clipboard.writeText(JSON.stringify(result, null, 2)); (props.notify || function () {})('已复制结果'); } catch (e) { (props.notify || function () {})('复制失败'); } } }) }, h(JsonView, { value: result })) : null,
        explain ? h(Card, { title: '模型解读' }, h(Markdown, { text: explain })) : null
      );
    }

    function JobsPanel(props) {
      const [jobs, setJobs] = useState([]);
      const [filter, setFilter] = useState('全部');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const online = props.ping && props.ping.backend && props.ping.backend.running === true;
      const load = useCallback(function () {
        return hostRpc('jobs', {}).then(function (r) { setJobs(Array.isArray(r.jobs) ? r.jobs : []); setError(''); }).catch(function (e) { setJobs([]); setError(safeErr(e, DICT_ZH.rpcFail)); });
      }, []);
      useEffect(function () { load(); }, [load]);
      const statuses = useMemo(function () { const s = []; jobs.forEach(function (j) { if (j.status && s.indexOf(String(j.status)) < 0) s.push(String(j.status)); }); return ['全部'].concat(s); }, [jobs]);
      const shownJobs = filter === '全部' ? jobs : jobs.filter(function (j) { return String(j.status) === filter; });
      const act = async function (id, action) {
        if (action === 'reject' && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确定驳回该任务？驳回后不可直接撤销。')) return;
        setBusy(true); setError('');
        try { await hostRpc('jobAction', { id: id, action: action }); await load(); }
        catch (e) { setError(safeErr(e, DICT_ZH.rpcFail)); } finally { setBusy(false); }
      };
      const actions = [{ a: 'approve', l: '通过', s: true }, { a: 'reject', l: '驳回', s: false }, { a: 'retry', l: '重试', s: false }, { a: 'cancel', l: '取消', s: false }];
      const canAct = function (status, action) {
        const s = String(status || '').toLowerCase();
        if (action === 'approve' || action === 'reject') return /pending|wait|待|approval|need/.test(s);
        if (action === 'retry') return /fail|error|reject|失败|驳回/.test(s);
        if (action === 'cancel') return /queued|running|pending|wait|待|队列中|执行中/.test(s);
        return false;
      };
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '任务审批'), h('p', null, '任务来自后台 data.json 的 agentRuns，不需要登录')),
        h(Card, { title: '任务列表', hint: shownJobs.length + ' 条', actions: h('div', { className: 'dshcyt-row' }, statuses.map(function (s) { return h('button', { type: 'button', key: s, className: 'dshcyt-chip' + (filter === s ? ' dshcyt-on' : ''), onClick: function () { setFilter(s); } }, s); }), h(Btn, { label: '刷新', icon: 'refresh', small: true, onClick: load })) },
          !online ? h('div', { className: 'dshcyt-hint', style: { marginBottom: '10px' } }, '后台未连接，审批操作不可用。请确认业务引擎正在运行。') : null,
          shownJobs.length ? h('table', { className: 'dshcyt-table' }, h('thead', null, h('tr', null, h('th', null, '任务'), h('th', null, '状态'), h('th', null, '时间'), h('th', null, '操作'))), h('tbody', null, shownJobs.map(function (j, i) {
            const st = String(j.status || '—');
            const cls = /完成|approved|done|success/.test(st) ? 'dshcyt-ok' : /失败|rejected|fail|error/.test(st) ? 'dshcyt-bad' : /待|pending|wait/.test(st) ? 'dshcyt-wait' : '';
            return h('tr', { key: j.id || i },
              h('td', null, h('div', { style: { fontWeight: 600 } }, shown(j.title || j.name || j.id)), h('div', { className: 'dshcyt-hint' }, shown(j.summary || j.roleId || '—').slice(0, 100))),
              h('td', null, h('span', { className: 'dshcyt-status ' + cls }, st)),
              h('td', null, h('span', { className: 'dshcyt-time' }, timeText(j.createdAt || j.at || j.updatedAt))),
              h('td', null, h('div', { className: 'dshcyt-row' }, actions.filter(function (x) { return canAct(st, x.a); }).map(function (x) { return h(Btn, { key: x.a, label: x.l, small: true, variant: x.s ? 'primary' : '', disabled: !online || busy || !j.id, onClick: function () { act(j.id, x.a); } }); })))
            );
          }))) : h(Empty, { text: '暂无符合条件的任务' })
        ),
        ErrorBox({ text: error })
      );
    }

    function OpsPanel(props) {
      const [info, setInfo] = useState(null);
      const [tried, setTried] = useState('');
      const [missing, setMissing] = useState(false);
      const [jobs, setJobs] = useState([]);
      useEffect(function () {
        let alive = true;
        (async function () {
          const methods = ['aiOpsStatus', 'opsStatus', 'orderOpsStatus'];
          for (const m of methods) {
            try { const r = await hostRpc(m, {}); if (alive) { setInfo(r); setTried(m); setMissing(false); } return; } catch (e) { void e; }
          }
          if (alive) { setMissing(true); try { const r = await hostRpc('jobs', {}); if (alive) setJobs(Array.isArray(r.jobs) ? r.jobs.slice(0, 10) : []); } catch (e) { void e; } }
        })();
        return function () { alive = false; };
      }, []);
      const metrics = (props.overview && props.overview.metrics) || {};
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '订单执行'), h('p', null, '真实执行任务与指标 · 不编造计划或进度')),
        h('div', { className: 'dshcyt-grid' }, [
          { k: 'jobs', l: '执行中任务' }, { k: 'orders', l: '订单' }, { k: 'approvals', l: '待审批' },
        ].map(function (x) { return h('div', { className: 'dshcyt-card dshcyt-kpi', key: x.k }, h('div', { className: 'dshcyt-kpi-top' }, x.l), h('div', { className: 'dshcyt-kpi-num' }, numText(metrics[x.k]))); })),
        info ? h(Card, { title: 'AI Ops 状态', hint: tried || '后台返回' }, h(JsonView, { value: info })) : null,
        missing ? h(Card, { title: '最近执行任务', hint: '真实数据 · ' + jobs.length + ' 条', actions: h('div', { className: 'dshcyt-row' }, h(Btn, { label: '去工具箱', icon: 'tools', small: true, onClick: function () { props.go('tools'); } }), h(Btn, { label: '任务审批', icon: 'jobs', small: true, onClick: function () { props.go('jobs'); } })) },
          jobs.length ? h('div', { className: 'dshcyt-list' }, jobs.map(function (j, i) {
            return h('div', { className: 'dshcyt-list-row', key: j.id || i }, h('div', { className: 'dshcyt-list-main' }, h('b', null, shown(j.skill || j.title || j.id)), h('span', null, shown(j.status || '—') + (j.lastError ? ' · ' + shown(j.lastError).slice(0, 80) : ''))), h('span', { className: 'dshcyt-time' }, timeText(j.createdAt || j.updatedAt)));
          })) : h(Empty, { text: '暂无执行任务；完整订单操作请进入网页端工作台。' })) : null,
        !info && !missing ? h(Card, { title: '状态检测', hint: '请稍候' }, h('div', { className: 'dshcyt-row' }, h('i', { className: 'dshcyt-spin' }), '正在查询 Host 是否实现订单执行接口…')) : null
      );
    }

    const ACCENTS = { brand: 'var(--dsw-alias-brand-primary)', success: 'var(--dsw-alias-state-success-primary)', warn: 'var(--dsw-alias-state-warn-primary)', business: 'var(--dsw-alias-state-business-primary)' };
    // 授权与订阅：离线 Ed25519 授权码 + 14 天试用 + 三档套餐。
    function LicensePanel(props) {
      const info = props.license || {};
      const st = info.state || { plan: 'free', planName: '免费版', source: 'free' };
      const plans = Array.isArray(info.plans) ? info.plans : [];
      const counts = info.tierCounts || {};
      const [key, setKey] = useState('');
      const [msg, setMsg] = useState('');
      const [busy, setBusy] = useState(false);
      const [purl, setPurl] = useState(info.purchaseUrl || 'https://chenyuntong.cn');
      const srcLabel = st.source === 'license' ? '授权码' : (st.source === 'trial' ? '试用中' : '免费版');
      const activate = async function () {
        if (!key.trim()) { setMsg('请先粘贴授权码'); return; }
        setBusy(true); setMsg('');
        try { const r = await hostRpc('licenseActivate', { key: key.trim() }); setMsg('授权成功：' + ((r.state && r.state.planName) || '')); setKey(''); props.reload(); }
        catch (e) { setMsg(safeErr(e, '授权失败')); }
        finally { setBusy(false); }
      };
      const remove = async function () {
        setBusy(true);
        try { await hostRpc('licenseRemove', {}); setMsg('已移除授权码，回到免费版'); props.reload(); }
        catch (e) { setMsg(safeErr(e, '操作失败')); }
        finally { setBusy(false); }
      };
      const saveUrl = async function () { try { await hostRpc('settingsSet', { settings: { purchaseUrl: purl.trim() } }); setMsg('购买地址已保存'); props.reload(); } catch (e) { setMsg(safeErr(e, '保存失败')); } };
      const copy = function (t) { try { navigator.clipboard.writeText(t); setMsg('已复制'); } catch (e) { setMsg(t); } };
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '授权与订阅'), h('p', null, '离线授权码（Ed25519 签名）· 首次使用自动开始 ' + (info.trialDays || 14) + ' 天全功能试用')),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: '当前授权', hint: srcLabel },
            h('div', { className: 'dshcyt-col' },
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '套餐'), h('b', null, st.planName || st.plan)),
              st.source === 'trial' ? h('div', { className: 'dshcyt-hint' }, '试用剩余 ' + st.trialDaysLeft + ' 天' + (st.expiresAt ? '（至 ' + timeText(st.expiresAt) + '）' : '')) : null,
              st.source === 'license' ? h('div', { className: 'dshcyt-hint' }, '到期：' + (st.expiresAt || '长期') + (st.to ? ' · 授权给 ' + st.to : '')) : null,
              st.licenseError ? h('div', { className: 'dshcyt-hint' }, '⚠ 授权码无效：' + st.licenseError) : null,
              h('div', { className: 'dshcyt-hint' }, '工具分级：免费 ' + (counts.free || 0) + ' · 基础版 ' + (counts.basic || 0) + ' · 专业版 ' + (counts.pro || 0))
            )
          ),
          h(Card, { title: '输入授权码', hint: 'CYT1.…' },
            h('div', { className: 'dshcyt-col' },
              h('textarea', { className: 'dshcyt-input', value: key, placeholder: '粘贴授权码 CYT1.xxxxx.yyyyy', onChange: function (e) { setKey(e.target.value); } }),
              h('div', { className: 'dshcyt-row' },
                h(Btn, { label: '激活授权', icon: 'check', variant: 'primary', small: true, disabled: busy, onClick: activate }),
                st.source === 'license' ? h(Btn, { label: '移除授权', icon: 'close', small: true, disabled: busy, onClick: remove }) : null,
                info.licenseTail ? h(Btn, { label: '复制授权尾号', small: true, onClick: function () { copy(info.licenseTail); } }) : null
              ),
              h('div', { className: 'dshcyt-hint' }, '授权码离线校验，插件不联网、不上传任何数据。')
            )
          )
        ),
        h(Card, { title: '套餐价格', hint: '与官网一致，人民币/年' },
          h('table', { className: 'dshcyt-table' },
            h('thead', null, h('tr', null, h('th', null, '版本'), h('th', null, '价格'), h('th', null, '子账号'), h('th', null, '存盘'), h('th', null, '内容'))),
            h('tbody', null, plans.map(function (p) {
              return h('tr', { key: p.key }, h('td', null, h('b', null, p.name)), h('td', null, p.price == null ? p.period : ('¥' + p.price + ' / ' + p.period)), h('td', null, shown(p.seats || '—')), h('td', null, shown(p.quota || '—')), h('td', null, p.summary || (p.features || []).join('；')));
            }))
          )
        ),
        h(Card, { title: '购买 / 续费', hint: '官方渠道' },
          h('div', { className: 'dshcyt-col' },
            h('div', { className: 'dshcyt-hint' }, '购买地址：' + (info.purchaseUrl || 'https://chenyuntong.cn')),
            h('div', { className: 'dshcyt-row' },
              h('input', { className: 'dshcyt-field', value: purl, placeholder: '购买/续费链接', onChange: function (e) { setPurl(e.target.value); } }),
              h(Btn, { label: '保存', small: true, onClick: saveUrl }),
              h(Btn, { label: '复制链接', small: true, onClick: function () { copy(info.purchaseUrl || purl); } })
            ),
            h('div', { className: 'dshcyt-hint' }, '流程：官网/微信付款 → 开发者用 tools/license-issue.mjs 签发授权码 → 粘贴到上方激活。')
          )
        ),
        msg ? h('div', { className: 'dshcyt-hint' }, msg) : null
      );
    }

    function SettingsPanel(props) {
      const llm = props.llmOptions || {};
      const providers = Array.isArray(llm.providers) ? llm.providers : [];
      const [memItems, setMemItems] = useState([]);
      const [relay, setRelay] = useState(null);
      const [agentBridge, setAgentBridge] = useState(null);
      const [memId, setMemId] = useState('');
      const [memTitle, setMemTitle] = useState('');
      const [memBody, setMemBody] = useState('');
      const [msg, setMsg] = useState('');
      const settings = props.settings || {};
      const ping = props.ping || {};
      const backend = ping.backend || {};
      const [authPhone, setAuthPhone] = useState(settings.authPhone || '');
      const [authPassword, setAuthPassword] = useState(settings.authPassword || '');
      const [pubUrl, setPubUrl] = useState(settings.publicBaseUrl || '');
      const [serverUrl, setServerUrl] = useState(settings.serverUrl || '');
      useEffect(function () {
        setAuthPhone(settings.authPhone || '');
        setAuthPassword(settings.authPassword || '');
        setPubUrl(settings.publicBaseUrl || '');
        setServerUrl(settings.serverUrl || '');
      }, [settings.authPhone, settings.authPassword, settings.publicBaseUrl, settings.serverUrl]);
      const saveAuth = async function () {
        try { await hostRpc('settingsSet', { settings: { authPhone: authPhone.trim(), authPassword: authPassword, publicBaseUrl: pubUrl.trim() } }); setMsg('业务写操作认证已保存'); }
        catch (e) { setMsg(safeErr(e, DICT_ZH.rpcFail)); }
      };
      const saveServer = async function () {
        const u = serverUrl.trim();
        if (u && !/^https?:\/\//i.test(u) && !/^[a-z0-9.-]+(:\d+)?$/i.test(u)) { setMsg('服务器地址必须是 http(s) 链接或域名，例如 https://chenyuntong.cn'); return; }
        try { await hostRpc('settingsSet', { settings: { serverUrl: u } }); setMsg(u ? '已切换到远程服务器，正在重新检测连接…' : '已切回本地模式，正在重新检测连接…'); props.reload(); }
        catch (e) { setMsg(safeErr(e, '保存服务器地址失败')); }
      };
      // 极简工作流：一次保存服务器地址 + 管理员账号密码并立即探测连接，替代原来的两次保存+手动刷新。
      const saveAndConnect = async function () {
        const u = serverUrl.trim();
        if (u && !/^https?:\/\//i.test(u) && !/^[a-z0-9.-]+(:\d+)?$/i.test(u)) { setMsg('服务器地址必须是 http(s) 链接或域名，例如 https://chenyuntong.cn'); return; }
        const patch = { serverUrl: u, authPhone: authPhone.trim(), publicBaseUrl: pubUrl.trim() };
        if (authPassword && authPassword !== '******') patch.authPassword = authPassword;
        try {
          const r = await hostRpc('quickConnect', patch);
          setMsg(r.text || (r.ok ? '已保存并连接' : '设置已保存，但未连上业务引擎'));
          (props.notify || function () {})(r.text || '设置已保存');
          props.reload();
        } catch (e) { setMsg(safeErr(e, '保存并连接失败')); }
      };
      useEffect(function () { hostRpc('memoryList', {}).then(function (r) { setMemItems(Array.isArray(r.items) ? r.items : []); }).catch(function (e) { void e; setMemItems([]); }); }, []);
      useEffect(function () { hostRpc('harnessRelayStatus', {}).then(function (r) { setRelay(r); }).catch(function (e) { void e; }); }, []);
      useEffect(function () { hostRpc('agentBridgeStatus', {}).then(function (r) { setAgentBridge(r); }).catch(function (e) { void e; }); }, []);
      const rl = relay || {};
      const relayText = rl.running === true
        ? ('运行中 · 已处理 ' + (rl.processed || 0) + ' · 失败 ' + (rl.errors || 0) + (rl.failStreak ? ' · 退避中 ' + Math.round((rl.nextPollMs || 0) / 1000) + 's' : '') + (rl.inFlight ? ' · 处理中 ' + rl.inFlight : ''))
        : (settings.serverUrl ? ('未启动' + (rl.lastError ? '：' + rl.lastError : '')) : '本地模式未启用');
      const loadMem = async function (id) {
        if (!id) return;
        try { const r = await hostRpc('memoryGet', { id: id }); setMemId(id); setMemBody(shown(r.content)); const hit = memItems.find(function (x) { return x.id === id; }); setMemTitle(hit ? shown(hit.title) : id); }
        catch (e) { setMsg(safeErr(e, DICT_ZH.rpcFail)); }
      };
      const saveMem = async function () {
        if (!memId.trim()) { setMsg('请填写记忆 ID'); return; }
        try { await hostRpc('memorySet', { id: memId, title: memTitle, content: memBody }); setMsg('已保存：' + memId); const r = await hostRpc('memoryList', {}); setMemItems(Array.isArray(r.items) ? r.items : []); }
        catch (e) { setMsg(safeErr(e, DICT_ZH.rpcFail)); }
      };
      const modelList = providers.find(function (p) { return p.id === props.model.provider; });
      const models = modelList && Array.isArray(modelList.models) ? modelList.models : [];
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '设置'), h('p', null, '模型、后端、记忆与主题')),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: '模型选择', hint: '使用 Harness 已配置的供应商' },
            h('div', { className: 'dshcyt-col' },
              h('label', { className: 'dshcyt-fieldlabel' }, '供应商', h('select', { className: 'dshcyt-select', value: props.model.provider || '', onChange: function (e) { const p = e.target.value; const first = (providers.find(function (x) { return x.id === p; }) || {}).models || []; props.onModel(p, first[0] ? String(first[0].id || first[0]) : ''); } }, h('option', { value: '' }, '— 未选择 —'), providers.map(function (p) { return h('option', { key: p.id, value: p.id }, p.name || p.id); }))),
              h('label', { className: 'dshcyt-fieldlabel' }, '模型', h('select', { className: 'dshcyt-select', value: props.model.model || '', onChange: function (e) { props.onModel(props.model.provider, e.target.value); } }, h('option', { value: '' }, '— 未选择 —'), models.map(function (m) { return h('option', { key: m.id, value: m.id }, m.name || m.id); }))),
              h('div', { className: 'dshcyt-hint' }, '当前：' + shown(props.model.provider) + ' / ' + shown(props.model.model) + '（自动打开：' + (settings.autoOpen === undefined ? '—' : String(settings.autoOpen)) + '）')
            )
          ),
          h(Card, { title: '后端与数据', hint: '来自 ping / settingsGet' },
            h('div', { className: 'dshcyt-col' },
              h('div', { className: 'dshcyt-hint' }, '远程模式：填写服务器地址后本机不再启动业务引擎，直接连接服务器；留空则使用本地模式。'),
              h('div', { className: 'dshcyt-row' },
                h('input', { className: 'dshcyt-field', value: serverUrl, placeholder: '服务器地址，如 https://chenyuntong.cn（留空=本地模式）', onChange: function (e) { setServerUrl(e.target.value); } }),
                h(Btn, { label: '仅保存地址', icon: 'check', small: true, onClick: saveServer })),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '运行状态'), h(Led, { ok: backend.running === true })),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '版本'), h('b', null, shown(ping.version))),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '端口'), h('b', null, shown(backend.port || settings.port))),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '数据文件'), h('b', { style: { overflowWrap: 'anywhere' } }, shown(backend.dataFile || settings.dataFile))),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, '中继轮询'), h('b', { style: { fontSize: '12px' } }, relayText)),
              h('div', { className: 'dshcyt-row' }, h('span', { className: 'dshcyt-hint' }, 'Agent 执行桥'), h('b', { style: { fontSize: '12px' } }, agentBridge
                ? (agentBridge.available ? ('就绪 · 运行中 ' + (agentBridge.active || 0) + ' / ' + agentBridge.maxConcurrent + '（真实 DSH Agent + 电脑操作）') : '未启用（缺少 dsh-agent-loop）')
                : '检测中…')),
              h(Btn, { label: '刷新状态', icon: 'refresh', small: true, onClick: props.reload })
            )
          ),
          h(Card, { title: '业务写操作认证', hint: '仅本机 127.0.0.1' },
            h('div', { className: 'dshcyt-col' },
              h('div', { className: 'dshcyt-hint' }, settings.serverUrl
                ? '远程模式：必须填写服务器管理员手机号与密码 —— 中继轮询、业务调用与完整界面 iframe 都用它登录，不使用内置默认口令尝试远程服务器。'
                : '业务写接口需登录。默认用后端种子管理员 13800000000；如改过密码，请在此填写本机管理员手机号与密码。'),
              h('input', { className: 'dshcyt-field', value: authPhone, placeholder: '管理员手机号', onChange: function (e) { setAuthPhone(e.target.value); } }),
              h('input', { className: 'dshcyt-field', type: 'password', value: authPassword, placeholder: '管理员密码', onChange: function (e) { setAuthPassword(e.target.value); } }),
              h('input', { className: 'dshcyt-field', value: pubUrl, placeholder: '协同外网地址（可选，如 https://你的域名）', onChange: function (e) { setPubUrl(e.target.value); } }),
              h('div', { className: 'dshcyt-hint' }, '外网地址用于拼出客户门户 / 司机 / 报关行链接；留空则用 http://127.0.0.1:端口（只有本机能打开）。'),
              h('div', { className: 'dshcyt-row' },
                h(Btn, { label: '保存并连接', icon: 'play', variant: 'primary', small: true, onClick: saveAndConnect }),
                h(Btn, { label: '仅保存认证', icon: 'check', small: true, onClick: saveAuth }),
                h(Btn, { label: '一键体检', icon: 'check', small: true, onClick: function () { props.go('diagnose'); } }))
            )
          )
        ),
        h('div', { className: 'dshcyt-grid dshcyt-two' },
          h(Card, { title: '记忆管理', hint: memItems.length + ' 条' },
            h('div', { className: 'dshcyt-col' },
              h('div', { className: 'dshcyt-row' }, h('select', { className: 'dshcyt-select', value: memId, onChange: function (e) { loadMem(e.target.value); } }, h('option', { value: '' }, '— 选择记忆 —'), memItems.map(function (x) { return h('option', { key: x.id, value: x.id }, x.title || x.id); })), h(Btn, { label: '新建', small: true, onClick: function () { setMemId(''); setMemTitle(''); setMemBody(''); } })),
              h('input', { className: 'dshcyt-field', value: memTitle, placeholder: '标题', onChange: function (e) { setMemTitle(e.target.value); } }),
              h('input', { className: 'dshcyt-field', value: memId, placeholder: '记忆 ID', onChange: function (e) { setMemId(e.target.value); } }),
              h('textarea', { className: 'dshcyt-input', value: memBody, placeholder: '记忆内容…', onChange: function (e) { setMemBody(e.target.value); } }),
              h('div', { className: 'dshcyt-row' }, h(Btn, { label: '保存记忆', icon: 'check', variant: 'primary', onClick: saveMem }), msg ? h('span', { className: 'dshcyt-hint' }, msg) : null)
            )
          ),
          h(Card, { title: '主题强调色', hint: '仅使用 Harness 主题令牌' },
            h('div', { className: 'dshcyt-col' },
              Object.keys(ACCENTS).map(function (k) { return h('button', { type: 'button', key: k, className: 'dshcyt-chip' + (props.accentKey === k ? ' dshcyt-on' : ''), onClick: function () { props.onAccent(k); } }, ({ brand: '品牌蓝', success: '成功绿', warn: '警示橙', business: '商务青' })[k]); }),
              h('div', { className: 'dshcyt-hint' }, '主题随 Harness 亮/暗模式自动适配；强调色映射到对应的 --dsw-alias-* 令牌。')
            )
          )
        )
      );
    }

    // 一键体检：一次看清后端/账号/模型/授权/Agent/中继健康状态，并给出最短修复路径。
    function DiagnosePanel(props) {
      const [info, setInfo] = useState(null);
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState('');
      const run = async function () {
        setBusy(true); setMsg('');
        try { setInfo(await hostRpc('diagnose', {})); }
        catch (e) { setMsg(safeErr(e, DICT_ZH.rpcFail)); }
        finally { setBusy(false); }
      };
      useEffect(function () { run(); }, []);
      const quickConnect = async function () {
        setBusy(true); setMsg('');
        try {
          // 不覆盖用户已配置的服务器地址，避免"一键修复"把自建服务器改成默认地址
          const target = (info && info.serverUrl) || 'https://chenyuntong.cn';
          const r = await hostRpc('quickConnect', { serverUrl: target });
          setMsg(r.text || '已完成'); await run(); props.reload();
        } catch (e) { setMsg(safeErr(e, '一键连接失败')); }
        finally { setBusy(false); }
      };
      const checks = (info && info.checks) || [];
      return h('div', { className: 'dshcyt-page' },
        h('div', { className: 'dshcyt-heading' }, h('h2', null, '一键体检'), h('p', null, '一次检查全部关键链路，异常自动给出最短修复动作')),
        h(Card, { title: '体检结果', hint: info ? ((info.allOk ? '全部正常' : (info.issues.length + ' 项待处理')) + ' · ' + (info.mode === 'remote' ? '远程模式' : '本地模式')) : '检测中',
          actions: h('div', { className: 'dshcyt-row' },
            h(Btn, { label: '重新体检', icon: 'refresh', small: true, disabled: busy, onClick: run }),
            info && !info.allOk ? h(Btn, { label: info.serverUrl ? '重新连接当前服务器' : '一键连接推荐服务器', icon: 'play', variant: 'primary', small: true, disabled: busy, onClick: quickConnect }) : null) },
          !info ? h('div', { className: 'dshcyt-row' }, h('i', { className: 'dshcyt-spin' }), '正在检查后端、账号、模型、授权与 Agent…')
            : h('div', { className: 'dshcyt-col' },
                checks.map(function (c) {
                  return h('div', { className: 'dshcyt-row', key: c.key, style: { justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
                    h('span', null, h('b', { style: { color: c.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-warn-primary)' } }, c.ok ? '✓ ' : '✗ '), c.label, h('span', { className: 'dshcyt-hint' }, ' · ' + c.detail)),
                    !c.ok && c.fix ? h('span', { className: 'dshcyt-hint' }, c.fix) : null);
                }),
                info.suggested ? h('div', { className: 'dshcyt-hint' }, '建议：' + info.suggested) : null,
                h('div', { className: 'dshcyt-row' }, h(Btn, { label: '返回网页端', icon: 'view', small: true, onClick: function () { props.go('full'); } }), h(Btn, { label: '设置', icon: 'settings', small: true, onClick: function () { props.go('settings'); } }))
              ))
        ,
        msg ? h('div', { className: 'dshcyt-hint' }, msg) : null
      );
    }

    function FullUi(props) {
      const ping = props.ping || {};
      const b = ping.backend || {};
      const base = String(b.origin || '').replace(/\/+$/, '');
      const [reloadKey, setReloadKey] = useState(0);
      const [blocked, setBlocked] = useState(false);
      const [agentReady, setAgentReady] = useState(null);
      const frameRef = useRef(null);
      const [connectUrl, setConnectUrl] = useState((props.settings && props.settings.serverUrl) || 'https://chenyuntong.cn');
      const [connecting, setConnecting] = useState(false);
      const [connectMsg, setConnectMsg] = useState('');
      const doQuickConnect = async function () {
        setConnecting(true); setConnectMsg('');
        try {
          const r = await hostRpc('quickConnect', { serverUrl: connectUrl.trim() });
          setConnectMsg(r.text || (r.ok ? '已连接' : '连接失败'));
          if (r.ok) props.reload();
        } catch (e) { setConnectMsg(safeErr(e, '连接失败')); }
        finally { setConnecting(false); }
      };
      useEffect(function () {
        hostRpc('agentBridgeStatus', {}).then(function (r) { setAgentReady(!!(r && r.available)); }).catch(function (e) { void e; setAgentReady(false); });
      }, []);
      // token 过期时 iframe 内 API() 会请求新 token；方案 A 另接受网页端的 Agent 任务请求。
      // 仅接受同源且来自本 iframe 的消息，绝不响应第三方页面。
      useEffect(function () {
        let targetOrigin = '';
        try { targetOrigin = new URL(base).origin; } catch (e) { return undefined; }
        function onMsg(e) {
          if (e.origin !== targetOrigin) return;
          if (!e.data || typeof e.data !== 'object') return;
          if (!frameRef.current || e.source !== frameRef.current.contentWindow) return;
          const d = e.data;
          const reply = function (payload) {
            if (frameRef.current && frameRef.current.contentWindow) {
              frameRef.current.contentWindow.postMessage(payload, targetOrigin);
            }
          };
          if (d.type === 'CYT_REQUEST_AUTH_TOKEN') {
            hostRpc('authToken').then(function (r) {
              const token = r && r.token;
              if (token) reply({ type: 'CYT_AUTH_TOKEN', token: token });
            }).catch(function () {});
          } else if (d.type === 'CYT_AGENT_TASK_REQUEST') {
            const id = d.id || ('t' + Date.now());
            hostRpc('agentTask', { task: d.task || d.question, context: d.context, capabilities: d.capabilities, timeoutMs: d.timeoutMs }).then(function (r) {
              reply({ type: 'CYT_AGENT_TASK_RESULT', id: id, ok: !!(r && r.ok), text: (r && (r.text || r.error)) || '（无返回）', toolCalls: (r && r.toolCalls) || 0 });
            }).catch(function (err) {
              reply({ type: 'CYT_AGENT_TASK_RESULT', id: id, ok: false, text: 'Agent 任务失败：' + ((err && err.message) || String(err)) });
            });
          }
        }
        window.addEventListener('message', onMsg);
        return function () { window.removeEventListener('message', onMsg); };
      }, [base]);
      if (!base || !b.running) {
        return h('div', { className: 'dshcyt-full' },
          h(Card, { title: '一步连接辰运通', hint: '填地址即可进入完整工作台' },
            h('div', { className: 'dshcyt-col' },
              h('div', { className: 'dshcyt-hint' }, '输入服务器地址后点「一键连接」，插件会自动保存并探测连接，无需手动改多处设置。'),
              h('div', { className: 'dshcyt-row' },
                h('input', { className: 'dshcyt-field', value: connectUrl, placeholder: 'https://chenyuntong.cn', onChange: function (e) { setConnectUrl(e.target.value); } }),
                h(Btn, { label: connecting ? '连接中…' : '一键连接', icon: 'play', variant: 'primary', disabled: connecting || !connectUrl.trim(), onClick: doQuickConnect })),
              connectMsg ? h('div', { className: 'dshcyt-hint' }, connectMsg) : null,
              h('div', { className: 'dshcyt-row' },
                h(Btn, { label: '重新检测', icon: 'refresh', small: true, onClick: props.reload }),
                h(Btn, { label: '一键体检', icon: 'check', small: true, onClick: function () { props.go('diagnose'); } }),
                h(Btn, { label: '高级设置', icon: 'settings', small: true, onClick: function () { props.go('settings'); } }))
            ))
          );
      }
      const src = base + '/admin/?from=plugin';
      return h('div', { className: 'dshcyt-full' },
        h('div', { className: 'dshcyt-full-bar' },
          h('span', { className: 'dshcyt-hint' }, '辰运通网页端 · ' + base + '/admin' + ' · Agent：' + (agentReady === null ? '检测中' : (agentReady ? '就绪（可操控电脑）' : '未启用'))),
          h('div', { className: 'dshcyt-row' },
             h(Btn, { label: '一键体检', icon: 'check', small: true, onClick: function () { props.go('diagnose'); } }),
             h(Btn, { label: '重新加载', icon: 'refresh', small: true, onClick: function () { setReloadKey(function (n) { return n + 1; }); } }),
             h(Btn, { label: '新窗口打开', icon: 'view', small: true, onClick: function () { window.open(src, '_blank', 'noopener'); } }),
             h(Btn, { label: '设置', icon: 'settings', small: true, onClick: function () { props.go('settings'); } }))
          ),
        blocked ? h('div', { className: 'dshcyt-full-warn' }, '当前 Harness 页面的 CSP 阻止了内嵌（frame-src）。点上面的「新窗口打开」即可进入与网页端完全一致的界面。') : null,
        h('iframe', {
          ref: frameRef, key: reloadKey, className: 'dshcyt-full-frame', src: src, title: '辰运通完整界面', allow: 'clipboard-read; clipboard-write',
          onLoad: function (e) {
            const f = e && e.currentTarget;
            if (!f) return;
            let href = '';
            // 跨域 iframe 读取 location 会抛 SecurityError：这不是 CSP 拦截，而是正常的远程服务器模式。
            try { href = String((f.contentWindow && f.contentWindow.location && f.contentWindow.location.href) || ''); setBlocked(!href || href.indexOf('about:') === 0); }
            catch (err) { setBlocked(false); }
            try {
              const targetOrigin = new URL(base).origin;
              hostRpc('authToken').then(function (r) {
                const token = r && r.token;
                if (!token || !f.contentWindow) return;
                f.contentWindow.postMessage({ type: 'CYT_AUTH_TOKEN', token: token }, targetOrigin);
              }).catch(function () { /* 静默 */ });
            } catch (err) { void err; }
          }
        })
      );
    }

    function StudioApp(props) {
      const compact = !!(props && props.compact);
      const [section, setSection] = useState('full');
      const [tick, setTick] = useState(0);
      const [data, setData] = useState({ overview: null, llmOptions: null, roles: null, tools: null, ping: null, settings: null, errors: {} });
      const [loading, setLoading] = useState(true);
      const [model, setModel] = useState({ provider: '', model: '' });
      const [accentKey, setAccentKey] = useState('brand');
      const [toast, setToast] = useState('');
      useEffect(function () {
        let alive = true;
        setLoading(true);
        const call = function (m) { return hostRpc(m, {}).catch(function (e) { return { error: String((e && e.message) || e) }; }); };
        Promise.all([call('overview'), call('llmOptions'), call('roles'), call('tools'), call('ping'), call('settingsGet'), call('licenseStatus')]).then(function (r) {
          if (!alive) return;
          const errors = {};
          ['overview', 'llmOptions', 'roles', 'tools', 'ping', 'settingsGet', 'licenseStatus'].forEach(function (k, i) { if (r[i] && r[i].error) errors[k] = r[i].error; });
          const next = { overview: r[0] && r[0].error ? null : r[0], llmOptions: r[1] && r[1].error ? null : r[1], roles: r[2] && r[2].error ? null : r[2], tools: r[3] && r[3].error ? null : r[3], ping: r[4] && r[4].error ? null : r[4], settings: r[5] && r[5].error ? null : r[5], license: r[6] && r[6].error ? null : r[6], errors: errors };
          setData(next); setLoading(false);
          const saved = next.settings && next.settings.settings;
          const res = next.llmOptions && next.llmOptions.resolved;
          if (saved && saved.provider) setModel({ provider: saved.provider || '', model: saved.model || '' });
          else if (res && (res.provider || res.model)) setModel({ provider: res.provider || '', model: res.model || '' });
          const acc = next.settings && next.settings.settings && next.settings.settings.themeAccent;
          if (acc && ACCENTS[acc]) setAccentKey(acc);
        });
        return function () { alive = false; };
      }, [tick]);
      useEffect(function () { if (!toast) return; const t = setTimeout(function () { setToast(''); }, 2600); return function () { clearTimeout(t); }; }, [toast]);
      const reload = function () { setTick(function (n) { return n + 1; }); };
      const changeModel = function (p, m) { setModel({ provider: p, model: m }); hostRpc('settingsSet', { settings: { provider: p, model: m } }).catch(function (e) { setToast('模型设置保存失败：' + safeErr(e, DICT_ZH.rpcFail)); reload(); }); };
      const changeAccent = function (k) { setAccentKey(k); hostRpc('settingsSet', { settings: { themeAccent: k } }).catch(function (e) { setToast('主题设置保存失败：' + safeErr(e, DICT_ZH.rpcFail)); reload(); }); };
      const common = { overview: data.overview, llmOptions: data.llmOptions, roles: data.roles && data.roles.roles, tools: data.tools && data.tools.tools, ping: data.ping, settings: data.settings && data.settings.settings, license: data.license, model: model, loading: loading, error: '', errors: data.errors, notify: setToast, reload: reload, go: setSection, onModel: changeModel, onAccent: changeAccent, accentKey: accentKey };
      let page = null;
      if (section === 'ask') page = h(AskPanel, common);
      else if (section === 'agents') page = h(AgentsPanel, common);
      else if (section === 'tools') page = h(ToolsPanel, common);
      else if (section === 'biz') page = h(BizPanel, common);
      else if (section === 'collab') page = h(CollabPanel, common);
      else if (section === 'jobs') page = h(JobsPanel, common);
      else if (section === 'ops') page = h(OpsPanel, common);
      else if (section === 'full') page = h(FullUi, common);
      else if (section === 'diagnose') page = h(DiagnosePanel, common);
      else if (section === 'license') page = h(LicensePanel, common);
      else if (section === 'settings') page = h(SettingsPanel, common);
      else page = h(Dashboard, common);
      const badge = (model.provider || '—') + ' / ' + (model.model || '—');
      return h('div', { className: 'dshcyt-app' + (compact ? ' dshcyt-compact' : ''), style: { '--dshcyt-accent': ACCENTS[accentKey] || ACCENTS.brand } },
        h('div', { className: 'dshcyt-aurora', 'aria-hidden': 'true' }),
        // 方案 A：网页端是唯一业务 UI，原生 11 页侧栏不再展示；仅设置/授权/诊断等辅助页保留返回入口。
        section === 'full' ? null : h('header', { className: 'dshcyt-topbar' },
          h('div', { className: 'dshcyt-top-title' }, h('b', null, DICT_ZH.panelTitle), h('span', null, '设置与诊断')),
          h('span', { className: 'dshcyt-badge', title: '当前模型' }, h('i'), badge),
          h(Led, { ok: !!(data.ping && data.ping.backend && data.ping.backend.running), loading: loading }),
          h(Btn, { label: '返回网页端', icon: 'view', small: true, onClick: function () { setSection('full'); } }),
          h(Btn, { label: '刷新', icon: 'refresh', small: true, onClick: reload })
        ),
        h('div', { className: 'dshcyt-main' },
          h('div', { className: 'dshcyt-scroll' }, page)
        ),
        toast ? h('div', { className: 'dshcyt-toast' }, toast) : null
      );
    }

    function ConversationView(props) {
      const [ov, setOv] = useState(null);
      const [ping, setPing] = useState(null);
      useEffect(function () {
        let alive = true;
        Promise.all([hostRpc('overview', {}).catch(function () { return null; }), hostRpc('ping', {}).catch(function () { return null; })]).then(function (r) { if (!alive) return; setOv(r[0]); setPing(r[1]); });
        return function () { alive = false; };
      }, []);
      const m = (ov && ov.metrics) || {};
      const ok = !!(ping && ping.backend && ping.backend.running);
      const cards = [{ k: '订单', v: m.orders }, { k: '报价', v: m.quotes }, { k: '任务', v: m.tasks }, { k: '待审批', v: m.approvals }];
      return h('div', { className: 'dshcyt-conv' },
        h('div', { className: 'dshcyt-row' }, h('h4', null, '辰运通工作台'), h('div', { style: { marginLeft: 'auto' } }, h(Led, { ok: ok }))),
        h('div', { className: 'dshcyt-divider' }),
        h('div', { className: 'dshcyt-conv-kpis' }, cards.map(function (c) { return h('div', { className: 'dshcyt-conv-kpi', key: c.k }, h('b', null, numText(c.v)), h('span', null, c.k)); })),
        h('div', { className: 'dshcyt-hint' }, ok ? '后台已连接，可在工作台内查看完整业务视图。' : '后台未连接，数据为真实返回状态（未连接）。'),
        h(Btn, { label: '打开完整工作台', icon: 'view', variant: 'primary', onClick: revealInRight })
      );
    }

    return {
      name: 'dsh-cyt-forwarder',
      inject: ['slots'],
      apply(ctx) {
        CTX = ctx;
        try { const l = ctx.get && ctx.get('locale'); if (l && typeof l.register === 'function') ctx.effect(function () { return l.register(NS, { zh: DICT_ZH, en: DICT_EN }); }, 'dsh-cyt-forwarder: dictionaries'); } catch (e) { void e; }
        ctx.effect(function () {
          const el = document.createElement('style');
          el.id = 'dsh-cyt-styles';
          el.textContent = CSS;
          document.head.appendChild(el);
          return function () { if (el.parentNode) el.parentNode.removeChild(el); };
        }, 'dsh-cyt-forwarder: styles');
        function reg(name, def, Comp) {
          try { return ctx.slots.inject(name, function () { try { return ctx.slots.register(def, Comp); } catch (e) { void e; return null; } }); } catch (e) { void e; return null; }
        }
        function keep(off) { return function () { try { if (typeof off === 'function') off(); } catch (e) { void e; } }; }
        ctx.effect(function () { return keep(reg('sidebar.panellist', { name: 'sidebar.panellist', id: PAGE_ID, order: 100, label: function () { return DICT_ZH.panel; }, locale: NS }, PanelIcon)); }, 'dsh-cyt-forwarder: icon entry');
        ctx.effect(function () { return keep(reg('main', { name: 'main', key: PAGE_ID, locale: NS }, function () { return h(StudioApp); })); }, 'dsh-cyt-forwarder: main page');
        ctx.effect(function () { return keep(reg('conversation.view', { name: 'conversation.view', id: 'dsh-cyt-forwarder', order: 20, locale: NS, label: function () { return DICT_ZH.panel; } }, ConversationView)); }, 'dsh-cyt-forwarder: conversation tab');
        try {
          ctx.effect(function () {
            const a = reg('sidebar.right.pane.tab', { name: 'sidebar.right.pane.tab', key: PAGE_ID, locale: NS }, function () { return h(StudioApp, { compact: true }); });
            const b = reg('sidebar.right.pane.tab.title', { name: 'sidebar.right.pane.tab.title', key: PAGE_ID, locale: NS }, PaneTitle);
            return function () { keep(a)(); keep(b)(); };
          }, 'dsh-cyt-forwarder: right pane tab');
        } catch (e) { void e; }
        try {
          const svc = ctx.get && ctx.get('sidebarRightTabs');
          if (svc && typeof svc.register === 'function') {
            ctx.effect(function () { return svc.register({ id: PAGE_ID, kind: TAB_KIND, multiple: false, title: function () { return DICT_ZH.panel; }, guide: [{ id: 'open', order: 30, title: function () { return DICT_ZH.panel; }, description: function () { return DICT_ZH.guideDesc; }, icon: PanelIcon }] }); }, 'dsh-cyt-forwarder: tab kind');
          }
        } catch (e) { void e; }
      }
    };
  }
});
