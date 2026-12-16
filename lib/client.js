// dsh-yangshan-forwarder — Client 半部（DSH Web 端）。
// 形态照宿主约定：window.__ModuleLoader__.load({ id, factory })，React 来自平台模块表。
// 提供两处极简入口：侧栏底部胶囊（状态点 + 打开工作台）、设置页状态卡。
window.__ModuleLoader__.load({
  id: 'dsh-yangshan-forwarder',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const API = '/dsh-yangshan-forwarder/api';

    // 只用宿主主题变量（深浅色自适应），不引入外部资源、不读其它插件 DOM。
    const CSS = `
.ysf-cap{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 11px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));background:transparent;
  color:var(--dsw-alias-label-primary,inherit);font:600 12px/1 var(--dsw-font-family,system-ui);cursor:pointer;
  transition:background .15s ease,border-color .15s ease}
.ysf-cap:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));border-color:var(--dsw-alias-border-selected,#2b6cff)}
.ysf-led{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9aa4b5);
  box-shadow:0 0 0 3px rgba(43,108,255,.14)}
.ysf-led.on{background:#12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.2);animation:ysf-pulse 2.4s ease-in-out infinite}
.ysf-led.off{background:#e5484d;box-shadow:0 0 0 3px rgba(229,72,77,.18)}
@keyframes ysf-pulse{0%,100%{opacity:1}50%{opacity:.55}}
.ysf-card{border:.5px solid var(--dsw-alias-settings-card-stroke,rgba(127,127,127,.24));
  border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,transparent);padding:18px 20px;
  display:grid;gap:14px;font:13px/1.55 var(--dsw-font-family,system-ui);color:var(--dsw-alias-label-primary,inherit)}
.ysf-top{display:flex;align-items:center;gap:10px}
.ysf-logo{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;flex:0 0 auto;
  background:linear-gradient(135deg,#0b2b6b,#1d4ed8 55%,#3b82f6);color:#fff;font-weight:700;font-size:12px;letter-spacing:.03em}
.ysf-title{font-weight:650;font-size:14px}
.ysf-state{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);display:flex;align-items:center;gap:6px}
.ysf-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.ysf-cell{border-radius:12px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06))}
.ysf-cell b{display:block;font-size:16px;font-variant-numeric:tabular-nums;font-weight:650;line-height:1.3}
.ysf-cell span{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}
.ysf-go{justify-self:start;height:36px;padding:0 18px;border:0;border-radius:10px;cursor:pointer;
  background:linear-gradient(135deg,#1d4ed8,#3b82f6);color:#fff;font:600 12.5px/1 var(--dsw-font-family,system-ui)}
.ysf-go:disabled{opacity:.45;cursor:not-allowed}
`;

    function useStatus() {
      const [st, setSt] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const tick = () => fetch(API, { headers: { accept: 'application/json' } })
          .then(r => r.ok ? r.json() : Promise.reject(new Error('http ' + r.status)))
          .then(j => { if (alive) { setSt(j); } })
          .catch(() => { if (alive) setSt(null); });
        tick();
        const t = setInterval(tick, 6000);
        return () => { alive = false; clearInterval(t); };
      }, []);
      return st;
    }

    function openWorkbench(st) {
      const url = st && st.openUrl;
      if (url) window.open(url, '_blank', 'noopener');
    }

    // 侧栏底部胶囊：一个状态点 + 工作台名，点击直达工作台（文字极少）。
    function Capsule() {
      const st = useStatus();
      const ok = !!(st && st.started && st.started.ok);
      const bad = !!st && !ok;
      return h('button', {
        className: 'ysf-cap', type: 'button', title: '辰运通 · 打开工作台',
        onClick: () => openWorkbench(st)
      },
        h('span', { className: 'ysf-led ' + (ok ? 'on' : (bad ? 'off' : '')) }),
        '辰运通'
      );
    }

    // 设置页状态卡：状态 + 三个关键数字 + 直达按钮。
    function SettingsCard() {
      const st = useStatus();
      const started = st && st.started;
      const ok = !!(started && started.ok);
      const cfg = (st && st.config) || {};
      const ai = cfg.aiProvider === 'deepseek' ? '官方' : '免费';
      const models = st && Array.isArray(st.gatewayModelsHead) ? st.gatewayModelsHead.length : 0;
      return h('div', { className: 'ysf-card' },
        h('div', { className: 'ysf-top' },
          h('span', { className: 'ysf-logo' }, 'CYT'),
          h('span', { className: 'ysf-title' }, '辰运通货代工作台'),
          h('span', { className: 'ysf-state' },
            h('span', { className: 'ysf-led ' + (ok ? 'on' : (st ? 'off' : '')) }),
            ok ? '运行中' : (st ? '未启动' : '连接中'))),
        h('div', { className: 'ysf-grid' },
          h('div', { className: 'ysf-cell' }, h('b', null, ok ? (':' + started.port) : '—'), h('span', null, '服务')),
          h('div', { className: 'ysf-cell' }, h('b', null, ai), h('span', null, 'AI 通道' + (models && ai === '免费' ? ' · ' + models + ' 路' : ''))),
          h('div', { className: 'ysf-cell' }, h('b', null, started && started.dataFile ? '本机' : '—'), h('span', null, '数据'))),
        h('button', { className: 'ysf-go', type: 'button', disabled: !ok, onClick: () => openWorkbench(st) }, '打开工作台 →')
      );
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-ysf-style', '1');
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => { try { style.remove(); } catch (_) {} };
      });
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action', id: 'dsh-yangshan-forwarder-entry', order: 60,
        inject: () => ({})
      }, Capsule));
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'dsh-yangshan-forwarder', order: 220,
        label: () => '辰运通', inject: () => ({})
      }, SettingsCard));
    }

    return { name: 'dsh-yangshan-forwarder', inject: ['slots'], apply };
  }
});
