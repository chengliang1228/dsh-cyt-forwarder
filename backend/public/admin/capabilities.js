'use strict';
/* ==========================================================================
 * 辰运通 · Agent 时代能力模块（前端外挂层）
 * --------------------------------------------------------------------------
 * 为什么是外挂文件而不是写进 index.html：
 *   admin/index.html 已 654KB 的单体，继续往里堆 render 函数会让每次改动都在
 *   巨型文件里做字符串手术。这里只向宿主注入两样东西：侧栏入口 + 页面渲染表，
 *   其余全部复用宿主的 API()/$/esc/toast/money 等既有全局，保持单一实现。
 *
 * 依赖的宿主全局：API(p,m,body)、$(sel)、$$(sel)、esc(s)、toast(msg,isErr)、
 *                 money(v)、num(v)、ALL_MODULES、SUB_ASSIGNABLE、MODULE_LABELS、
 *                 canSeeModule(key)、applyNavPermissions()
 * 注入点：index.html 底部 <script src="capabilities.js">
 *         与 route() 内 `}[page] || renderDashboard)(arg)` 前的 __CAP_PAGES 分支
 * ========================================================================== */
(function () {
  if (typeof window === 'undefined') return;

  // ---------- 模块键注册：刻意**不**塞进子账户可勾选集 ----------
  // 【2026-10-29】原 CAP_KEYS 数组已删除：它全文只被定义、从没被任何代码读取，
  // 而注释里"把这 13 个能力键推进 ALL_MODULES"的历史做法也早已取消（见下方口径）。
  // 留着一个无人消费的数组，会让后来者误以为"在这里加一个键就完成了能力注册"。
  // 旧版把这 13 个能力键推进 ALL_MODULES / SUB_ASSIGNABLE，主账户在「编辑权限」里能勾，
  // 后果有两个：① 后端白名单不认这些键 → 整单 400 invalid_module，勾了永远存不下来；
  // ② 就算存下来也没有任何代码按这些键判权限（工具箱按 mod / mainOnly 判），是个假开关。
  // 正确的口径：工具箱每一项只对**真实生效的业务模块**负责——
  //   垫资红线 → finance，海外代理网络 → customers，单证存证 → documents，白牌站 → 主账户专属。
  // 所以权限勾选表里只会出现 finance/customers/documents 这类真开关，不再有勾了不生效的项。
  // （后端 routes-accounts.js 的 EXT_MODULES 仍保留这些键的宽容校验，用于历史数据与 API 兼容。）

  // ================= 通用小工具 =================
  function el(html) { var d = document.createElement('div'); d.innerHTML = html; return d.firstElementChild; }

  /* ================= 视觉工作台样式（按需注入一次）=================
   * 只复用 index.html 既有 token（--primary/--green/--orange/--red、.card/.btn/.badge/.stat），
   * 不引入新色系、不引框架。id 守卫保证多次 render 不会重复插 <style>。
   * 目标：大数字、大按钮、步骤化、少文字墙，用户一眼知道下一步点哪里。 */
  function capVisualStyle() {
    if (typeof document === 'undefined' || document.getElementById('capVisualStyle')) return;
    var s = document.createElement('style');
    s.id = 'capVisualStyle';
    s.textContent = [
      /* 页头：标题 + 一句人话 + 一个主按钮 */
      '.cv-hero{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:14px}',
      '.cv-hero h2{margin:0;font-size:20px;font-weight:800;letter-spacing:.2px}',
      '.cv-hero .cv-sub{color:var(--muted,#8b97ad);font-size:13px;margin-top:6px;line-height:1.7}',
      '.cv-hero .cv-act{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.cv-hero .btn{padding:10px 18px;font-size:14px;font-weight:700;border-radius:10px}',
      /* 大数字统计卡：复用 .stat-grid 的四列骨架，放大 ic/n/t */
      '.cv-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:14px}',
      '@media(max-width:900px){.cv-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '.cv-stat{display:flex;align-items:center;gap:12px;padding:14px 16px;border:1px solid var(--line,#e6ebf5);border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(24,34,54,.04)}',
      '.cv-stat .ic{width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:21px;flex:0 0 auto;background:var(--primary-l,#eef3ff);color:var(--primary,#2b5cff)}',
      '.cv-stat.g .ic{background:#e5f7ee;color:var(--green,#0fa968)}',
      '.cv-stat.o .ic{background:#fef3e2;color:var(--orange,#f59a23)}',
      '.cv-stat.r .ic{background:#fdecec;color:var(--red,#e5484d)}',
      '.cv-stat .n{font-size:26px;font-weight:800;line-height:1.1}',
      '.cv-stat .t{font-size:12px;color:var(--muted,#8b97ad);margin-top:2px}',
      /* 步骤化流程：一条横向 1→2→3 带 */
      '.cv-steps{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px}',
      '.cv-step{display:flex;align-items:center;gap:8px;padding:8px 14px;border:1px solid var(--line,#e6ebf5);border-radius:999px;background:#fff;font-size:13px;color:var(--muted,#8b97ad)}',
      '.cv-step b{display:inline-flex;width:22px;height:22px;border-radius:50%;background:var(--primary-l,#eef3ff);color:var(--primary,#2b5cff);align-items:center;justify-content:center;font-size:12px;font-weight:800}',
      '.cv-step.on{border-color:var(--primary,#2b5cff);color:var(--primary,#2b5cff);font-weight:700;box-shadow:0 0 0 3px rgba(43,92,255,.08)}',
      '.cv-step.on b{background:var(--primary,#2b5cff);color:#fff}',
      '.cv-arrow{color:var(--muted,#8b97ad);font-weight:700}',
      /* 卡片分区：标题 + 大号动作 */
      '.cv-card{margin-bottom:14px}',
      '.cv-card h3{margin:0 0 10px}',
      '.cv-card .cv-lead{color:var(--muted,#8b97ad);font-size:13px;margin:-2px 0 10px;line-height:1.7}',
      '.cv-big{display:inline-flex;align-items:center;gap:8px;padding:12px 20px;border-radius:10px;font-size:15px;font-weight:700;border:1px solid var(--primary,#2b5cff);background:var(--primary,#2b5cff);color:#fff;cursor:pointer}',
      '.cv-big:hover:not(:disabled){background:var(--primary-d,#1e46d5)}',
      '.cv-big.ghost{background:#fff;color:var(--primary,#2b5cff)}',
      /* 检索式 / 线索 / 话术：每条形似一张小卡，动作按钮在右下 */
      '.cv-item{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;padding:12px 0;border-top:1px solid var(--line,#e6ebf5)}',
      '.cv-item:first-of-type{border-top:0}',
      '.cv-item .cv-body{flex:1;min-width:180px}',
      '.cv-item .cv-kw{font-size:14px;font-weight:700;word-break:break-word}',
      '.cv-item .cv-acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      /* 审批队列卡：状态徽章 + 一键放行 */
      '.cv-queue{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}',
      '.cv-tile{border:1px solid var(--line,#e6ebf5);border-radius:12px;padding:12px 14px;background:#fff}',
      '.cv-tile .cv-t{font-size:14px;font-weight:700;margin-bottom:6px}',
      '.cv-tile .cv-m{font-size:12px;color:var(--muted,#8b97ad);line-height:1.7}',
      '.cv-tile .cv-acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}',
      /* 今日作战清单视觉增强（不替换结构，仅加层次） */
      '.db-card .db-item{background:rgba(255,255,255,.5);border:1px solid var(--line,#e6ebf5);border-radius:10px;padding:10px 12px;margin-bottom:8px}',
      '.db-card h3{font-size:16px}',
      '.cv-count{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:22px;padding:0 6px;border-radius:11px;font-size:12px;font-weight:800;background:var(--primary-l,#eef3ff);color:var(--primary,#2b5cff)}',
      /* 一键工作台：把「搜索/复制/粘贴」压成一次点击，检索词墙默认折叠 */
      '.db-focus{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:13px 15px;border-radius:12px;background:linear-gradient(120deg,var(--primary-l,#eef3ff),#f7f9ff);border:1px solid var(--primary,#2b5cff);margin-bottom:10px}',
      '.db-focus .db-focus-t{font-size:15px;font-weight:800;line-height:1.5}',
      '.db-focus .db-focus-s{font-size:12px;color:var(--muted,#8b97ad);margin-top:3px}',
      '.db-focus .db-focus-act{display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}',
      '.db-more{cursor:pointer;color:var(--primary,#2b5cff);font-size:12.5px;font-weight:700;user-select:none;padding:4px 0}',
      '.db-fold{display:none}.db-fold.open{display:block}',
      '.db-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;background:#fff;border:1px solid var(--line,#e6ebf5);font-size:12.5px;font-weight:600;color:var(--text,#182236);margin:0 6px 6px 0}',
      '.db-chip b{color:var(--primary,#2b5cff)}'
    ].join('\n');
    document.head.appendChild(s);
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso); if (isNaN(d.getTime())) return String(iso);
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function fmtDate(iso) { return iso ? String(iso).slice(0, 10) : '—'; }
  /* 本地日，不能用 toISOString().slice(0,10)：那是 UTC 日，GMT+8 早上 8 点前是昨天，
     会让刚发布的「今天」档期被 listSlots 的 includePast 过滤掉（表现为发布成功却查不到）。 */
  function today() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  /* 2026-11-06：外挂层此前自带一个只返回 e.message 的 errMsg，遮蔽了宿主
     index.html 的中文错误码映射（ERR_MSG / P10_ERR_CN / ERR_MSG3 合计 337 键），
     13 个能力页 toast 出来的是 invalid_parties 这类裸英文码。
     现在统一走宿主 errMsg（若宿主尚未加载则退回本层的中文兜底），
     并补一张增量表收口后端尚未收录的码。 */
  function capErrCn(code) {
    var EXTRA = {
      manual_not_found: '未找到对应的操作说明',
      agent_disabled: 'Agent 服务未启用，请检查内部令牌配置',
      invalid_parties: '参与方信息不完整或格式不正确',
      too_many_parties: '参与方数量超出上限',
      too_many_costs: '费用条目数量超出上限',
      hs_classify_failed: 'HS 编码归类失败，请稍后重试或手工填写',
      step_not_confirmable: '该流程节点当前不可确认',
      too_many_attachments: '附件数量超出上限',
      task_cancelled: '任务已取消',
      internal_error: '服务内部错误，请稍后重试',
      gateway_not_implemented: '在线支付通道尚未开通，请联系客服线下办理',
      gatewayNotImplemented: '在线支付通道尚未开通，请联系客服线下办理',
      rate_limited: '操作过于频繁，请稍后再试',
      module_denied: '无该模块权限，请联系主账户开通',
      unauthorized: '登录状态已失效，请重新登录',
      forbidden: '没有权限执行该操作',
      not_found: '未找到对应记录',
      fetch_failed: '外部数据获取失败，请稍后重试',
      invalid_param: '请求参数不正确',
      invalid_status: '状态值不合法',
      status_transition_not_allowed: '当前状态不允许这样流转',
      job_not_found: '未找到该任务',
      invalid_worker: '执行器标识无效',
      unknown_skill: '未注册的 Agent 技能',
      invalid_params: '任务参数过大或格式不正确',
      invalid_result: '技能结果过大或格式不正确'
    };
    return EXTRA[code] || '';
  }
  function errMsg(e) {
    if (e && e.bodyMessage) return e.bodyMessage; // 后端中文说明最优先
    var raw = (e && e.message) ? e.message : String(e || '');
    if (!raw) return '未知错误，请稍后重试';
    var extra = capErrCn(raw);
    if (extra) return extra;
    // 宿主 p10Err 覆盖 P10_ERR_CN + ERR_MSG 两张表；errMsg 覆盖 ERR_MSG。
    // capabilities.js 由 index.html 底部引入，宿主此时已加载；仍留 try 兜底。
    var host = (typeof window !== 'undefined') && (window.p10Err || window.errMsg);
    if (typeof host === 'function') {
      try {
        var cn = host({ message: raw });
        if (cn && cn !== raw) return cn;
      } catch (e2) { /* 宿主映射不可用，落到下面的通用兜底 */ }
    }
    // 未收录的码不要裸奔给用户：保留原码供排查，但补一句中文。
    return raw + '（操作未成功，请重试或联系管理员）';
  }
  /* guard：保留各调用点约定的 fallback 形状，**不改变返回形状**。
     20+ 处传 null 且调用点用 `if (!r || !r.ticket)` 判空；若把返回值对象化，
     它们会误判为「取到了数据」并渲染错值，比原来的 null 更危险。
     因此只在对象 fallback 上附加 __err，并统一弹一次去重提示：
     此前失败被静默降级成空数组/空对象，界面与「真的没数据」完全一致，用户零感知。
     同一渲染里常有 2-4 个 guard，用 3 秒窗口对相同文案去重，避免刷屏。 */
  var _lastGuardErr = { msg: '', at: 0 };
  function guardNotice(msg) {
    var now = Date.now();
    if (_lastGuardErr.msg === msg && (now - _lastGuardErr.at) < 3000) return;
    _lastGuardErr = { msg: msg, at: now };
    if (typeof toast === 'function') { try { toast('数据加载失败：' + msg, true); } catch (e2) {} }
  }
  function guard(promise, fallback) {
    return Promise.resolve(promise).catch(function (e) {
      var msg = errMsg(e);
      guardNotice(msg);
      if (fallback === undefined) return { __err: msg };
      if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
        return Object.assign({}, fallback, { __err: msg });
      }
      return fallback;
    });
  }
  function options(list, valKey, nameKey, cur) {
    return (list || []).map(function (x) {
      var v = typeof x === 'string' ? x : x[valKey];
      var n = typeof x === 'string' ? x : (x[nameKey] !== undefined ? x[nameKey] : x[valKey]);
      return '<option value="' + esc(v) + '"' + (String(v) === String(cur) ? ' selected' : '') + '>' + esc(n) + '</option>';
    }).join('');
  }
  function sevBadge(s) {
    var map = { CRITICAL: 'red', HIGH: 'warn', MEDIUM: 'prog', LOW: 'gray', BLOCKING: 'red', WARN: 'warn', INFO: 'gray' };
    return '<span class="badge badge-' + (map[s] || 'gray') + '">' + esc(s || '—') + '</span>';
  }
  function pct(v) { return (v == null) ? '—' : (Math.round(num(v) * 10) / 10) + '%'; }

  /** 通用弹层：mask + 卡片，返回根节点；点遮罩关闭 */
  function modal(title, bodyHtml, width) {
    var old = document.getElementById('capMask'); if (old) old.remove();
    var m = el('<div id="capMask" class="modal-mask" style="position:fixed;inset:0;background:rgba(4,9,20,.62);z-index:1200;display:flex;align-items:flex-start;justify-content:center;padding:36px 16px;overflow:auto">'
      + '<div class="card" style="width:' + (width || 720) + 'px;max-width:100%;background:var(--card,#131a2b);border-radius:12px;padding:18px 20px">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px"><h3 style="margin:0">' + esc(title) + '</h3>'
      + '<button class="btn btn-ghost btn-sm" id="capMaskX">关闭</button></div>'
      + '<div id="capBody">' + bodyHtml + '</div></div></div>');
    document.body.appendChild(m);
    m.querySelector('#capMaskX').onclick = function () { m.remove(); };
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });
    return m;
  }
  function closeModal() { var m = document.getElementById('capMask'); if (m) m.remove(); }

  function field(label, inputHtml, hint) {
    return '<label style="display:block;margin:0 0 10px"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:4px">'
      + esc(label) + '</div>' + inputHtml
      + (hint ? '<div style="font-size:11px;color:var(--muted,#8b97ad);margin-top:3px">' + esc(hint) + '</div>' : '') + '</label>';
  }
  function inp(id, val, ph) {
    return '<input id="' + id + '" class="inp" style="width:100%" value="' + esc(val == null ? '' : val) + '" placeholder="' + esc(ph || '') + '">';
  }

  // ================= 1. 港口情报 pulse =================
  async function renderPulse() {
    var c = $('#content');
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var schema = await guard(fetchJSON('/api/open/v1/pulse/schema'), { types: [], places: [], stateValues: [], reporterRoles: [] });
    var board = await guard(fetchJSON('/api/open/v1/pulse/board?includeEmpty=1'), { rows: [], total: 0, asOf: '' });
    var digest = await guard(fetchJSON('/api/open/v1/pulse/digest'), { hasSignal: false, text: '' });
    var rep = await guard(API('/pulse/my-reputation'), {});

    // 注意：'+' 优先级高于 '?:'，写成 a + cond ? x : y 会变成 (a+cond) ? x : y —— 永远走 x 分支。
    var banner = digest.hasSignal
      ? '<div style="padding:10px 12px;border-radius:8px;background:rgba(229,72,77,.12);color:#ff8b8f;margin-bottom:14px">⚠ ' + esc(digest.text) + '</div>'
      : '<div style="padding:10px 12px;border-radius:8px;background:rgba(120,140,170,.12);color:#aeb9c9;margin-bottom:14px">' + esc(digest.text || '当前无有效异常情报上报。') + '</div>';

    var html = '<div class="card"><h3 style="margin:0 0 4px">港口本地实时情报</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">闸口拥堵 / 堆场有箱 / 查验排期 / 大桥错峰 / 码头变更。'
      + '情报带时间衰减与上报者信誉加权，无人上报即显示「无数据」——系统不编。</div>'
      + banner;

    html += '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
      + '<button class="btn btn-primary btn-sm" id="pReport">+ 上报一条现场情报</button>'
      + '<button class="btn btn-sm" id="pSub">订阅提醒</button>'
      + '<span class="muted" style="align-self:center;font-size:12px">我的信誉：'
      + (rep.reputation != null ? '<b>' + rep.reputation + '</b> / 100（确认 ' + rep.confirms + ' · 被反驳 ' + rep.disputes + ' · 样本 ' + rep.sample + '）' : '—')
      + '</span></div>';

    html += '<table><thead><tr><th>地点</th><th>情报类型</th><th>当前结论</th><th>置信度</th><th>样本</th><th>更新</th></tr></thead><tbody>';
    var rows = board.rows || [];
    if (!rows.length) {
      html += '<tr><td colspan="6"><div class="empty">还没有任何上报。情报系统前三个月的价值取决于覆盖率——建议先让自己合作的 1–2 家车队与 1 家报关行开始上报。</div></td></tr>';
    } else {
      rows.forEach(function (r) {
        var ok = r.status === 'ok';
        html += '<tr><td>' + esc(r.placeName || r.place) + '</td><td>' + esc(r.typeName || r.type) + '</td>'
          + '<td>' + (ok ? '<b>' + esc(r.valueText) + '</b>' : '<span class="muted">数据不足</span>') + '</td>'
          + '<td>' + (ok ? pct(r.confidence) : '—') + '</td><td>' + (r.sampleSize || 0) + '</td>'
          + '<td>' + fmtTime(r.asOf) + '</td></tr>';
      });
    }
    html += '</tbody></table></div>';

    c.innerHTML = html;
    $('#pReport').onclick = function () { pulseReportModal(schema); };
    $('#pSub').onclick = function () { pulseSubModal(schema); };
  }

  function pulseReportModal(schema) {
    var types = schema.types || [], places = schema.places || [];
    var body = field('情报类型', '<select id="pfType" class="inp" style="width:100%">' + options(types, 'key', 'name') + '</select>')
      + field('地点', '<select id="pfPlace" class="inp" style="width:100%">' + options(places, 'key', 'name') + '</select>')
      + field('数值 / 状态', inp('pfVal', '', '拥堵填分钟数；状态型在下方选'), '填数字表示程度；状态型情报请填 CLEAR / SLOW / BLOCKED')
      + field('现场说明', '<textarea id="pfNote" class="inp" style="width:100%;height:64px" placeholder="例：一期闸口排队约 40 分钟，外集卡占了 3 条道"></textarea>')
      + field('我的现场角色', '<select id="pfRole" class="inp" style="width:100%">' + options(schema.reporterRoles || ['FLEET', 'CUSTOMS', 'FORWARDER', 'YARD', 'OTHER'], null, null) + '</select>', '谁在现场，谁才有资格上报什么——角色决定权重')
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="pfOk">提交上报</button></div>';
    var m = modal('上报现场情报', body, 620);
    m.querySelector('#pfOk').onclick = async function () {
      try {
        var r = await API('/pulse/report', 'POST', {
          type: m.querySelector('#pfType').value,
          place: m.querySelector('#pfPlace').value,
          value: m.querySelector('#pfVal').value,
          note: m.querySelector('#pfNote').value,
          reporterRole: m.querySelector('#pfRole').value
        });
        toast('已上报：置信度 ' + r.confidence + '，严重度 ' + r.severity);
        closeModal(); renderPulse();
      } catch (e) { toast('上报失败：' + errMsg(e), true); }
    };
  }

  function pulseSubModal(schema) {
    var body = field('订阅类型', '<select id="psType" class="inp" style="width:100%"><option value="">全部类型</option>' + options(schema.types || [], 'key', 'name') + '</select>')
      + field('订阅地点', '<select id="psPlace" class="inp" style="width:100%"><option value="">全部地点</option>' + options(schema.places || [], 'key', 'name') + '</select>')
      + field('最低严重度', '<select id="psSev" class="inp" style="width:100%"><option value="MEDIUM">中及以上</option><option value="HIGH">高及以上</option><option value="CRITICAL">仅紧急</option></select>')
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="psOk">订阅</button></div>';
    var m = modal('订阅情报提醒', body, 520);
    m.querySelector('#psOk').onclick = async function () {
      try {
        await API('/pulse/subscribe', 'POST', {
          type: m.querySelector('#psType').value || undefined,
          place: m.querySelector('#psPlace').value || undefined,
          minSeverity: m.querySelector('#psSev').value
        });
        toast('已订阅'); closeModal();
      } catch (e) { toast('订阅失败：' + errMsg(e), true); }
    };
  }

  // ================= 2. 救急工单 sos =================
  var SOS_STATUS_NAME = { OPEN: '待派单', DISPATCHED: '已派单', ACKED: '已接单', ON_SITE: '已到场', RESOLVED: '已解决', CLOSED: '已关闭', CANCELLED: '已取消', EXPIRED: '已超时' };
  var SOS_STATUS_BADGE = { OPEN: 'red', DISPATCHED: 'warn', ACKED: 'prog', ON_SITE: 'prog', RESOLVED: 'done', CLOSED: 'gray', CANCELLED: 'gray', EXPIRED: 'red' };

  async function renderSos(el) {
    var c = el || $('#content');
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var schema = await guard(fetchJSON('/api/open/v1/sos/schema'), { types: [] });
    var bd = await guard(API('/sos/board'), { tickets: [], total: 0 });

    var html = '<div class="card"><h3 style="margin:0 0 4px">救急工单</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">截关抢修 / 进港被拒 / 车辆故障 / 查验陪同……'
      + '每类异常都有可对外承诺的响应与到场时限；需到场的类型没有留证不许结案。</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
      + '<button class="btn btn-primary btn-sm" id="sNew">+ 开救急单</button>'
      + '<button class="btn btn-sm" id="sSla">看 SLA 承诺表</button></div>';

    var list = bd.tickets || [];
    html += '<table><thead><tr><th>单号</th><th>类型</th><th>严重度</th><th>状态</th><th>地点</th><th>开单时长</th><th>响应</th><th>承接方</th><th>操作</th></tr></thead><tbody>';
    if (!list.length) html += '<tr><td colspan="9"><div class="empty">当前没有进行中的救急工单</div></td></tr>';
    list.forEach(function (t) {
      html += '<tr><td><b>' + esc(t.sosNo) + '</b></td><td>' + esc(t.typeName || t.type) + '</td>'
        + '<td>' + sevBadge(t.severity) + '</td>'
        + '<td><span class="badge badge-' + (SOS_STATUS_BADGE[t.status] || 'gray') + '">' + esc(SOS_STATUS_NAME[t.status] || t.status) + '</span></td>'
        + '<td>' + esc(t.place || '—') + '</td>'
        + '<td>' + (t.ageMin != null ? t.ageMin + ' 分钟' : '—') + '</td>'
        + '<td>' + (t.responseMin != null ? t.responseMin + ' 分钟' : '—')
        + (t.responseMet === false ? ' <span class="badge badge-red">超时</span>' : (t.responseMet ? ' <span class="badge badge-done">达标</span>' : '')) + '</td>'
        + '<td>' + esc(t.acceptedProviderName || '—') + '</td>'
        + '<td class="nowrap"><button class="btn btn-ghost btn-sm" data-sos="' + esc(t.ticketId) + '">处理</button></td></tr>';
    });
    html += '</tbody></table></div>';
    c.innerHTML = html;
    $('#sNew').onclick = function () { sosNewModal(schema); };
    $('#sSla').onclick = function () { sosSlaModal(schema); };
    c.querySelectorAll('[data-sos]').forEach(function (b) { b.onclick = function () { sosDetail(b.dataset.sos); }; });
  }

  function sosNewModal(schema) {
    var types = schema.types || [];
    var body = field('异常类型', '<select id="sfType" class="inp" style="width:100%">'
      + types.map(function (t) { return '<option value="' + esc(t.key) + '">' + esc(t.name) + '（响应 ' + t.responseMin + ' 分钟'
        + (t.onsiteMin ? ' / 到场 ' + t.onsiteMin + ' 分钟' : '') + '）</option>'; }).join('') + '</select>')
      + field('现场地点', inp('sfPlace', '', '例：港口一期闸口 / 芦潮港堆场'))
      + field('情况描述', '<textarea id="sfDesc" class="inp" style="width:100%;height:64px" placeholder="例：柜还没进港，距截关 2 小时，司机说闸口排队 1 小时"></textarea>')
      + field('需要多久内解决（分钟）', inp('sfNeed', '60', ''))
      + field('现场联系人', inp('sfName', '', '')) + field('联系电话', inp('sfPhone', '', ''))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="sfOk">开单</button></div>';
    var m = modal('开救急工单', body, 620);
    m.querySelector('#sfOk').onclick = async function () {
      try {
        var r = await API('/sos', 'POST', {
          type: m.querySelector('#sfType').value, place: m.querySelector('#sfPlace').value,
          desc: m.querySelector('#sfDesc').value, needByMin: Number(m.querySelector('#sfNeed').value) || undefined,
          contactName: m.querySelector('#sfName').value, contactPhone: m.querySelector('#sfPhone').value
        });
        toast('已开单 ' + r.sosNo); closeModal(); renderSos(el);
      } catch (e) { toast('开单失败：' + errMsg(e), true); }
    };
  }

  function sosSlaModal(schema) {
    var types = schema.types || [];
    var rows = types.map(function (t) {
      return '<tr><td>' + esc(t.name) + '</td><td>' + sevBadge(t.severity) + '</td>'
        + '<td>' + t.responseMin + ' 分钟</td><td>' + (t.onsiteMin ? t.onsiteMin + ' 分钟' : '不需要到场') + '</td>'
        + '<td>' + (t.onsiteRequired ? '必须留证' : '—') + '</td></tr>';
    }).join('');
    modal('SLA 承诺表（对外公开）',
      '<table><thead><tr><th>异常类型</th><th>严重度</th><th>响应时限</th><th>到场时限</th><th>结案条件</th></tr></thead><tbody>' + rows + '</tbody></table>'
      + '<div class="muted" style="font-size:12px;margin-top:10px">这张表是对外公开的（/api/open/v1/sos/schema）。敢写出来才叫服务承诺，藏着就只是口号。</div>', 720);
  }

  async function sosDetail(id) {
    var r = await guard(API('/sos/' + id), null);
    if (!r || !r.ticket) { toast('工单不存在或无权查看', true); return; }
    var t = r.ticket, tm = r.timing || {}, offers = await guard(API('/sos/' + id + '/offers'), { offers: [] });
    var html = '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px">'
      + '<span class="badge badge-' + (SOS_STATUS_BADGE[t.status] || 'gray') + '">' + esc(SOS_STATUS_NAME[t.status] || t.status) + '</span>'
      + '<b>' + esc(t.sosNo) + '</b><span>' + esc(t.typeName || '') + '</span>' + sevBadge(t.severity) + '</div>'
      + '<div class="muted" style="margin-bottom:10px">' + esc(t.desc || '') + (t.place ? '（' + esc(t.place) + '）' : '') + '</div>'
      + '<table><tbody>'
      + '<tr><td>开单</td><td>' + fmtTime(new Date(t.createdAt).toISOString()) + '</td></tr>'
      + '<tr><td>响应</td><td>' + (tm.responseMin != null ? tm.responseMin + ' 分钟' : '—') + (tm.responseMet === false ? ' <span class="badge badge-red">超时</span>' : '') + '</td></tr>'
      + '<tr><td>到场</td><td>' + (t.onSiteAt ? fmtTime(new Date(t.onSiteAt).toISOString()) : '—') + (tm.onsiteMin != null ? '（用时 ' + tm.onsiteMin + ' 分钟）' : '') + '</td></tr>'
      + '<tr><td>留证</td><td>' + ((t.evidence || []).length) + ' 条</td></tr>'
      + '</tbody></table>';

    var offs = offers.offers || [];
    html += '<h4 style="margin:14px 0 6px">报价与承接</h4>';
    if (!offs.length) html += '<div class="muted">还没有资源方报价</div>';
    else {
      html += '<table><thead><tr><th>资源方</th><th>ETA</th><th>报价</th><th>状态</th><th></th></tr></thead><tbody>'
        + offs.map(function (o) {
          return '<tr><td>' + esc(o.providerName || o.providerId) + '</td><td>' + (o.etaMin != null ? o.etaMin + ' 分钟' : '—') + '</td>'
            + '<td>' + (o.quoteAmount != null ? money(o.quoteAmount) : '—') + '</td><td>' + esc(o.status || '') + '</td>'
            + '<td>' + (o.status === 'OFFERED' ? '<button class="btn btn-primary btn-sm" data-accept="' + esc(o.id) + '">选他</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
    }

    html += '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">'
      + (['OPEN', 'DISPATCHED'].indexOf(t.status) >= 0 ? '<button class="btn btn-sm" id="sdDispatch">派单</button>' : '')
      + (['ACKED', 'ON_SITE'].indexOf(t.status) >= 0 || t.status === 'DISPATCHED' ? '<button class="btn btn-sm" id="sdOnsite">标记到场（带留证）</button>' : '')
      + (['ACKED', 'ON_SITE'].indexOf(t.status) >= 0 ? '<button class="btn btn-sm" id="sdResolve">结案</button>' : '')
      + (t.status === 'RESOLVED' ? '<button class="btn btn-sm" id="sdClose">关闭</button>' : '')
      + (['CLOSED', 'CANCELLED', 'EXPIRED'].indexOf(t.status) < 0 ? '<button class="btn btn-ghost btn-sm" id="sdCancel">取消</button>' : '')
      + '</div>';
    var m = modal('救急工单处理', html, 780);
    var b;
    if ((b = m.querySelector('#sdDispatch'))) b.onclick = function () { sosDispatch(id); };
    if ((b = m.querySelector('#sdOnsite'))) b.onclick = function () { sosOnsite(id); };
    if ((b = m.querySelector('#sdResolve'))) b.onclick = function () { sosResolve(id); };
    /* 2026-11-06：关闭 / 取消工单此前点击即发 POST，无二次确认，且不可逆、
       关系到外部服务商的到场调度。与宿主 index.html 的 confirmX 规范对齐。
       （派单、结案本来就有各自的确认弹窗，不重复加。） */
    var capConfirm = function (title, text, okTxt) {
      if (typeof window !== 'undefined' && typeof window.confirmX === 'function') {
        return window.confirmX(title, text, okTxt);
      }
      return Promise.resolve(window.confirm(title + '\n\n' + text));
    };
    if ((b = m.querySelector('#sdClose'))) b.onclick = async function () {
      var yes = await capConfirm('关闭工单', '关闭后该工单不可再派单或结案，且会同步影响外部服务商的调度记录。确认关闭？', '确认关闭');
      if (!yes) return;
      try { await API('/sos/' + id + '/close', 'POST', {}); toast('已关闭'); closeModal(); renderSos(el); } catch (e) { toast(errMsg(e), true); }
    };
    if ((b = m.querySelector('#sdCancel'))) b.onclick = async function () {
      var yes = await capConfirm('取消工单', '取消后该工单终止，不可恢复；已派单的资源方会看到取消状态。确认取消？', '确认取消');
      if (!yes) return;
      try { await API('/sos/' + id + '/cancel', 'POST', { note: '工作台取消' }); toast('已取消'); closeModal(); renderSos(el); } catch (e) { toast(errMsg(e), true); }
    };
    m.querySelectorAll('[data-accept]').forEach(function (x) {
      x.onclick = async function () {
        try { var r2 = await API('/sos/' + id + '/accept', 'POST', { offerId: x.dataset.accept }); toast('已选定 ' + r2.providerName); closeModal(); renderSos(el); }
        catch (e) { toast(errMsg(e), true); }
      };
    });
  }

  async function sosDispatch(id) {
    var sup = await guard(API('/suppliers'), { suppliers: [] });
    var list = sup.suppliers || sup || [];
    var body = '<div class="muted" style="font-size:12px;margin-bottom:8px">勾选要广播的资源方（可多选）。被选中方会收到派单通知并可带报价回应。</div>'
      + (list.length ? list.map(function (s) {
        return '<label style="display:block;padding:5px 0"><input type="checkbox" class="sdP" value="' + esc(s.id) + '"> ' + esc(s.name || s.id) + '</label>';
      }).join('') : '<div class="empty">还没有供应商档案，先在「供应商」里录入车队/报关行</div>')
      + '<div style="text-align:right;margin-top:10px"><button class="btn btn-primary" id="sdOk">发出派单</button></div>';
    var m = modal('派单', body, 520);
    m.querySelector('#sdOk').onclick = async function () {
      var ids = Array.prototype.map.call(m.querySelectorAll('.sdP:checked'), function (x) { return x.value; });
      if (!ids.length) { toast('至少选一个资源方', true); return; }
      try { await API('/sos/' + id + '/dispatch', 'POST', { providerIds: ids }); toast('已派单'); closeModal(); renderSos(el); }
      catch (e) { toast(errMsg(e), true); }
    };
  }

  function sosOnsite(id) {
    var body = field('留证方式', '<select id="soKind" class="inp" style="width:100%"><option value="GPS">GPS 定位</option><option value="PHOTO">现场照片</option><option value="SIGN">签收单</option></select>',
      '到场必须带留证——这是「到场」这条记录能被信任的唯一依据')
      + field('纬度', inp('soLat', '', '例：30.6278')) + field('经度', inp('soLng', '', '例：122.0655'))
      + field('凭据/说明', inp('soRef', '', '照片链接或签收单号'))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="soOk">确认到场</button></div>';
    var m = modal('标记到场', body, 520);
    m.querySelector('#soOk').onclick = async function () {
      try {
        await API('/sos/' + id + '/onsite', 'POST', {
          kind: m.querySelector('#soKind').value,
          lat: Number(m.querySelector('#soLat').value) || undefined,
          lng: Number(m.querySelector('#soLng').value) || undefined,
          ref: m.querySelector('#soRef').value
        });
        toast('已记录到场'); closeModal(); renderSos(el);
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function sosResolve(id) {
    var body = field('处理结果说明', '<textarea id="srNote" class="inp" style="width:100%;height:72px" placeholder="例：改走二期闸口，14:20 进港成功"></textarea>')
      + '<div class="muted" style="font-size:12px">需到场的异常类型若没有到场留证，系统会拒绝结案——防止「远程结案」造假。</div>'
      + '<div style="text-align:right;margin-top:10px"><button class="btn btn-primary" id="srOk">结案</button></div>';
    var m = modal('工单结案', body, 520);
    m.querySelector('#srOk').onclick = async function () {
      try { await API('/sos/' + id + '/resolve', 'POST', { note: m.querySelector('#srNote').value }); toast('已结案'); closeModal(); renderSos(el); }
      catch (e) { toast(errMsg(e), true); }
    };
  }

  // ================= 3. 车队档期 capacity =================
  var CAP_TAB = 'market';
  async function renderCapacity(el) {
    /* el 由流程节点传入时渲染进节点面板；不传则整页渲染（兼容旧入口） */
    var c = el || $('#content');
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var schema = await guard(fetchJSON('/api/open/v1/capacity/schema'), { areas: [], containerTypes: [], fulfillments: {} });
    renderCapacityInner(schema, el);
  }
  async function renderCapacityInner(schema, el) {
    var c = el || $('#content');
    var dateEl = document.getElementById('capDate');
    var date = dateEl ? dateEl.value : today();
    var me = (typeof ME !== 'undefined' && ME) || window.ME || {};
    var mine = me.id || me.userId || '';
    var slots, demands = { demands: [] };
    if (CAP_TAB === 'mine') slots = await guard(API('/capacity/slots?dateFrom=' + date + '&providerId=' + encodeURIComponent(mine)), { slots: [] });
    else slots = await guard(API('/capacity/slots?dateFrom=' + date), { slots: [] });
    if (CAP_TAB === 'demand') demands = await guard(API('/capacity/demands?date=' + date), { demands: [] });

    var html = '<div class="card"><h3 style="margin:0 0 4px">车队档期市场</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">车队把明天的空档挂出来，货代直接预订；预订即生成拖车任务，不是意向。'
      + '履约结果沉淀成车队履约分——好车队凭记录拿溢价。</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px">'
      + '<input type="date" id="capDate" class="inp" value="' + esc(date) + '">'
      + ['market', 'mine', 'demand'].map(function (k) {
        return '<button class="btn btn-sm ' + (CAP_TAB === k ? 'btn-primary' : 'btn-ghost') + '" data-cap="' + k + '">'
          + ({ market: '可订档期', mine: '我发布的', demand: '需求与抢单' }[k]) + '</button>';
      }).join('')
      + '<button class="btn btn-primary btn-sm" id="capPub">+ 发布档期</button>'
      + (CAP_TAB === 'demand' ? '<button class="btn btn-sm" id="capDem">+ 发布用车需求</button>' : '')
      + '</div>';

    if (CAP_TAB === 'demand') {
      var dl = demands.demands || [];
      html += '<table><thead><tr><th>日期</th><th>区域</th><th>需要车次</th><th>箱型</th><th>价格上限</th><th>起点→终点</th><th>状态</th><th>投标</th></tr></thead><tbody>';
      if (!dl.length) html += '<tr><td colspan="8"><div class="empty">该日期暂无用车需求</div></td></tr>';
      dl.forEach(function (d) {
        html += '<tr><td>' + fmtDate(d.date) + '</td><td>' + esc(d.areaName || d.area) + '</td><td>' + d.needSlots + '</td>'
          + '<td>' + esc((d.containerTypes || []).join('/')) + '</td><td>' + (d.priceCap != null ? money(d.priceCap) : '不限') + '</td>'
          + '<td>' + esc(d.from || '—') + ' → ' + esc(d.to || '—') + '</td><td>' + esc(d.status) + '</td>'
          + '<td>' + ((d.bids || []).length) + ' 个</td></tr>';
      });
    } else {
      var sl = slots.slots || [];
      html += '<table><thead><tr><th>日期</th><th>车队</th><th>区域</th><th>箱型</th><th>余量</th><th>单价</th><th>备注</th><th>操作</th></tr></thead><tbody>';
      if (!sl.length) html += '<tr><td colspan="8"><div class="empty">该日期暂无可用档期</div></td></tr>';
      sl.forEach(function (s) {
        var isMine = mine && s.providerId === mine;
        html += '<tr><td>' + fmtDate(s.date) + '</td><td>' + esc(s.providerName || '') + (isMine ? ' <span class="badge badge-prog">我</span>' : '') + '</td>'
          + '<td>' + esc(s.areaName || s.area) + '</td><td>' + esc((s.containerTypes || []).join('/')) + '</td>'
          + '<td><b>' + s.available + '</b> / ' + s.slots + '</td><td>' + (s.pricePerTrip != null ? money(s.pricePerTrip) : '面议') + '</td>'
          + '<td>' + esc(s.note || '—') + '</td>'
          + '<td class="nowrap">' + (isMine ? '<button class="btn btn-ghost btn-sm" data-ful="' + esc(s.id) + '">标记履约</button>'
            : '<button class="btn btn-primary btn-sm" data-book="' + esc(s.id) + '">预订</button>') + '</td></tr>';
      });
    }
    html += '</tbody></table></div>';
    c.innerHTML = html;

    var de = document.getElementById('capDate');
    if (de) de.onchange = function () { renderCapacityInner(schema); };
    c.querySelectorAll('[data-cap]').forEach(function (b) { b.onclick = function () { CAP_TAB = b.dataset.cap; renderCapacityInner(schema); }; });
    var pb = document.getElementById('capPub'); if (pb) pb.onclick = function () { capPublishModal(schema, renderCapacity); };
    var db = document.getElementById('capDem'); if (db) db.onclick = function () { capDemandModal(schema, renderCapacity); };
    c.querySelectorAll('[data-book]').forEach(function (b) { b.onclick = function () { capBook(b.dataset.book, renderCapacity); }; });
    c.querySelectorAll('[data-ful]').forEach(function (b) { b.onclick = function () { capFulfill(b.dataset.ful, renderCapacity); }; });
  }

  function capPublishModal(schema, done) {
    var body = field('日期', '<input type="date" id="csDate" class="inp" value="' + today() + '">')
      + field('可接车次', '<input id="csSlots" class="inp" type="number" min="1" max="99" value="3">')
      + field('区域', '<select id="csArea" class="inp" style="width:100%">' + options(schema.areas || [], 'key', 'name') + '</select>')
      + field('箱型（可多选）', (schema.containerTypes || []).map(function (t) {
        return '<label style="display:inline-block;margin-right:12px"><input type="checkbox" class="csCt" value="' + esc(t) + '"> ' + esc(t) + '</label>';
      }).join(''))
      + field('单趟价格（元）', inp('csPrice', '', '留空表示面议'))
      + field('备注', inp('csNote', '', '例：只做港口一二期，含等待 2 小时'))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="csOk">发布</button></div>';
    var m = modal('发布车队档期', body, 620);
    m.querySelector('#csOk').onclick = async function () {
      var cts = Array.prototype.map.call(m.querySelectorAll('.csCt:checked'), function (x) { return x.value; });
      var price = m.querySelector('#csPrice').value;
      try {
        await API('/capacity/slots', 'POST', {
          date: m.querySelector('#csDate').value, slots: Number(m.querySelector('#csSlots').value) || 1,
          area: m.querySelector('#csArea').value, containerTypes: cts,
          pricePerTrip: price === '' ? null : Number(price), note: m.querySelector('#csNote').value
        });
        toast('档期已发布'); closeModal(); done && done();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function capBook(slotId, done) {
    var body = field('预订车次', '<input id="cbN" class="inp" type="number" min="1" value="1">')
      + field('关联订单号（可选）', inp('cbPid', '', '填了才会把拖车任务挂到该订单下'))
      + '<div class="muted" style="font-size:12px">预订即时生成拖车任务。爽约会自动把运力还回市场，并记入车队履约记录。</div>'
      + '<div style="text-align:right;margin-top:10px"><button class="btn btn-primary" id="cbOk">确认预订</button></div>';
    var m = modal('预订档期', body, 480);
    m.querySelector('#cbOk').onclick = async function () {
      try {
        await API('/capacity/slots/' + slotId + '/book', 'POST', {
          count: Number(m.querySelector('#cbN').value) || 1, projectId: m.querySelector('#cbPid').value || undefined
        });
        toast('已预订，拖车任务已生成'); closeModal(); done && done();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  /* 履约必须落到「哪一趟」上（bookingId）——车队可能同一档期被订了多趟，
     只写「这档期完成了」会让履约分失去意义。所以先拉预订列表再选。 */
  async function capFulfill(slotId, done) {
    var r = await guard(API('/capacity/slots/' + slotId), { slot: null });
    var bks = (r.slot && r.slot.bookings) || [];
    if (!bks.length) { toast('该档期还没有被预订', true); return; }
    var body = field('选择这一趟', '<select id="cfB" class="inp" style="width:100%">'
      + bks.map(function (b) {
        return '<option value="' + esc(b.id) + '">' + esc(b.bookingNo || b.id) + ' · '
          + (b.count || 1) + ' 车 · ' + esc(b.buyerName || b.companyId || '') + (b.fulfillment ? '（已记 ' + esc(b.fulfillment) + '）' : '') + '</option>';
      }).join('') + '</select>')
      + field('履约结果', '<select id="cfR" class="inp" style="width:100%"><option value="ONTIME">准时完成</option><option value="LATE">迟到完成</option><option value="NOSHOW">爽约未到</option></select>')
      + '<div class="muted" style="font-size:12px">履约记录决定车队的档期可信度。填爽约会立刻把该档期余量还回市场。</div>'
      + '<div style="text-align:right;margin-top:10px"><button class="btn btn-primary" id="cfOk">提交</button></div>';
    var m = modal('标记履约', body, 480);
    m.querySelector('#cfOk').onclick = async function () {
      try {
        await API('/capacity/slots/' + slotId + '/fulfill', 'POST', {
          bookingId: m.querySelector('#cfB').value, result: m.querySelector('#cfR').value
        });
        toast('已记录'); closeModal(); done && done();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function capDemandModal(schema, done) {
    var body = field('用车日期', '<input type="date" id="cdDate" class="inp" value="' + today() + '">')
      + field('需要车次', '<input id="cdN" class="inp" type="number" min="1" value="1">')
      + field('区域', '<select id="cdArea" class="inp" style="width:100%">' + options(schema.areas || [], 'key', 'name') + '</select>')
      + field('起点', inp('cdFrom', '', '例：松江工厂')) + field('终点', inp('cdTo', '', '例：港口一期'))
      + field('价格上限（元/趟）', inp('cdCap', '', '留空不限'))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="cdOk">发布需求</button></div>';
    var m = modal('发布用车需求', body, 560);
    m.querySelector('#cdOk').onclick = async function () {
      var cap = m.querySelector('#cdCap').value;
      try {
        await API('/capacity/demands', 'POST', {
          date: m.querySelector('#cdDate').value, needSlots: Number(m.querySelector('#cdN').value) || 1,
          area: m.querySelector('#cdArea').value, from: m.querySelector('#cdFrom').value, to: m.querySelector('#cdTo').value,
          priceCap: cap === '' ? null : Number(cap)
        });
        toast('需求已发布，等待车队投标'); closeModal(); done && done();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  // ================= 4. 单单一致 crossdoc =================
  var CD_FIELDS = [
    ['goodsName', '品名'], ['packages', '件数'], ['grossWeight', '毛重(kg)'], ['netWeight', '净重(kg)'],
    ['amount', '金额'], ['currency', '币种'], ['consignee', '收货人'], ['hsCode', 'HS 编码'],
    ['containerNo', '箱号'], ['containerType', '箱型']
  ];
  async function renderCrossdoc() {
    var c = $('#content');
    var schema = await guard(fetchJSON('/api/open/v1/crossdoc/schema'), { docTypes: [] });
    var dts = schema.docTypes || [];
    var docRows = [
      { docType: 'INVOICE', refNo: 'INV-1' }, { docType: 'PACKING', refNo: 'PK-1' }, { docType: 'DECL', refNo: 'DEC-1' }
    ];
    function rowsHtml() {
      return docRows.map(function (d, i) {
        return '<div style="border:1px solid var(--border,#22304a);border-radius:8px;padding:10px;margin-bottom:10px">'
          + '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">'
          + '<select class="inp cdType" data-i="' + i + '">' + options(dts, 'key', 'name', d.docType) + '</select>'
          + '<input class="inp cdRef" data-i="' + i + '" value="' + esc(d.refNo) + '" placeholder="单号" style="width:140px">'
          + '<button class="btn btn-ghost btn-sm cdDel" data-i="' + i + '">删除</button></div>'
          + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px">'
          + CD_FIELDS.map(function (f) {
            return '<div><div style="font-size:11px;color:var(--muted,#8b97ad);margin-bottom:2px">' + esc(f[1]) + '</div>'
              + '<input class="inp cdf" data-i="' + i + '" data-f="' + f[0] + '" style="width:100%" value="' + esc(d[f[0]] || '') + '"></div>';
          }).join('') + '</div></div>';
      }).join('');
    }
    var html = '<div class="card"><h3 style="margin:0 0 4px">单单一致校验</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">在<b>接单环节</b>就比对发票 / 装箱单 / 托书 / 报关单的品名、件数、毛净重、金额、收货人、HS、箱号。'
      + '单单不一致是查验与改单费最主要的来源，而改单费通常是货代自己吞。'
      + '40HQ 超重阈值 ' + (schema.overweight40HQKg || 30480) + ' kg。</div>'
      + '<div id="cdRows">' + rowsHtml() + '</div>'
      + '<div style="display:flex;gap:8px;margin-bottom:14px"><button class="btn btn-sm" id="cdAdd">+ 加一份单据</button>'
      + '<button class="btn btn-primary" id="cdRun">开始校验</button></div>'
      + '<div id="cdOut"></div></div>';
    c.innerHTML = html;

    function bind() {
      c.querySelectorAll('.cdDel').forEach(function (b) {
        b.onclick = function () { docRows.splice(Number(b.dataset.i), 1); c.querySelector('#cdRows').innerHTML = rowsHtml(); bind(); };
      });
      c.querySelectorAll('.cdType').forEach(function (s) { s.onchange = function () { docRows[Number(s.dataset.i)].docType = s.value; }; });
      c.querySelectorAll('.cdRef').forEach(function (s) { s.oninput = function () { docRows[Number(s.dataset.i)].refNo = s.value; }; });
      c.querySelectorAll('.cdf').forEach(function (s) { s.oninput = function () { docRows[Number(s.dataset.i)][s.dataset.f] = s.value; }; });
    }
    bind();
    document.getElementById('cdAdd').onclick = function () {
      docRows.push({ docType: (dts[3] || dts[0] || {}).key, refNo: 'DOC-' + (docRows.length + 1) });
      c.querySelector('#cdRows').innerHTML = rowsHtml(); bind();
    };
    document.getElementById('cdRun').onclick = async function () {
      var docs = docRows.map(function (d) {
        var fields = {};
        CD_FIELDS.forEach(function (f) { if (d[f[0]] !== '' && d[f[0]] != null) fields[f[0]] = (f[0] === 'packages' || f[0] === 'grossWeight' || f[0] === 'netWeight' || f[0] === 'amount') ? Number(d[f[0]]) : d[f[0]]; });
        return { docType: d.docType, refNo: d.refNo, fields: fields };
      }).filter(function (d) { return Object.keys(d.fields).length; });
      if (!docs.length) { toast('至少填一份单据', true); return; }
      var out = document.getElementById('cdOut');
      out.innerHTML = '<div class="empty">校验中…</div>';
      var r = await guard(fetchJSON('/api/open/v1/crossdoc/check', 'POST', { docs: docs }), null);
      if (!r || r.__err) { out.innerHTML = '<div class="empty">' + esc((r && r.__err) || '校验失败') + '</div>'; return; }
      var head = '<div style="padding:10px 12px;border-radius:8px;margin-bottom:10px;'
        + (r.passed ? 'background:rgba(36,161,89,.14);color:#3ecf8e' : 'background:rgba(229,72,77,.14);color:#ff8b8f') + '">'
        + (r.passed ? '✓ ' : '✗ ') + esc(r.summary || '') + '</div>';
      var tb = '<table><thead><tr><th>严重度</th><th>规则</th><th>说明</th></tr></thead><tbody>'
        + ((r.issues || []).length ? r.issues.map(function (i) {
          return '<tr><td>' + sevBadge(i.severity) + '</td><td>' + esc(i.rule) + '</td><td>' + esc(i.message) + '</td></tr>';
        }).join('') : '<tr><td colspan="3"><div class="empty">未发现不一致</div></td></tr>') + '</tbody></table>';
      out.innerHTML = head + tb;
    };
  }

  // ================= 5. 执行链 chain =================
  async function renderChain() {
    var c = $('#content');
    var schema = await guard(fetchJSON('/api/open/v1/chain/schema'), { roles: [], statuses: {} });
    var html = '<div class="card"><h3 style="margin:0 0 4px">执行链</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">一票货到底是谁在干：货代 / 一代 / 车队 / 报关行 / 仓库，每环留痕并附哈希。'
      + '对外查询<b>不泄露联系方式</b>——否则货主会跳过货代，链上就再没人登记真实信息了。</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:14px">'
      + '<div style="flex:1 1 260px"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:4px">订单号 / 提单号</div>'
      + '<input id="chRef" class="inp" style="width:100%" placeholder="例：ORD-2026-0012"></div>'
      + '<button class="btn btn-primary btn-sm" id="chGo">查询</button>'
      + '<button class="btn btn-sm" id="chAdd">登记环节</button>'
      + '<button class="btn btn-sm" id="chSync">从作业数据自动补全</button></div>'
      + '<div id="chOut"><div class="empty">输入单号查询该票货的执行链</div></div></div>';
    c.innerHTML = html;
    async function load() {
      var ref = (document.getElementById('chRef').value || '').trim();
      if (!ref) { toast('请填订单号', true); return; }
      var out = document.getElementById('chOut');
      out.innerHTML = '<div class="empty">查询中…</div>';
      var pv = await guard(API('/chain/' + encodeURIComponent(ref)), null);
      var gap = await guard(API('/chain/' + encodeURIComponent(ref) + '/gap'), null);
      // 判空要看 total（publicView 对任何单号都会回 orderRef），否则未登记时渲染一张空表，
      // 看上去像「查到了，只是没内容」，比明确说没登记更容易误导。
      if (!pv || !pv.total) { out.innerHTML = '<div class="empty">该单号尚未登记执行链。点「从作业数据自动补全」可以让系统从拖车任务与报关数据自动生成。</div>'; return; }
      var h = '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px">'
        + '<span>共 ' + pv.total + ' 环</span><span>执行方 <b>' + pv.providerCount + '</b> 家</span>'
        + '<span>直连度 <b>' + (pv.directness != null ? pv.directness + '%' : '—') + '</b></span>'
        + (pv.subcontractors && pv.subcontractors.length ? '<span>转包：' + esc(pv.subcontractors.join('、')) + '</span>' : '<span>无转包</span>')
        + '</div>';
      if (gap && gap.status === 'ok') {
        h += '<div style="padding:9px 12px;border-radius:8px;margin-bottom:10px;'
          + (gap.complete ? 'background:rgba(36,161,89,.12);color:#3ecf8e' : 'background:rgba(229,72,77,.12);color:#ff8b8f') + '">'
          + (gap.complete ? '✓ 必填环节齐全，责任真空度 ' + gap.accountability + '%'
            : '⚠ 缺少环节：' + esc(gap.missingRoleNames.join('、')) + '（责任真空度 ' + gap.accountability + '%）'
              + (gap.uncertifiedCount ? '；另有 ' + gap.uncertifiedCount + ' 环未认证：' + esc(gap.uncertifiedRoles.join('、')) : ''))
          + '</div>';
      }
      h += '<table><thead><tr><th>环节</th><th>执行方</th><th>认证</th><th>状态</th><th>开始</th><th>完成</th><th>哈希</th></tr></thead><tbody>'
        + (pv.links || []).map(function (l) {
          return '<tr><td>' + esc(l.roleName || l.role) + '</td><td><b>' + esc(l.providerName || '—') + '</b></td>'
            + '<td>' + (l.certified ? '<span class="badge badge-done">已认证</span>' : '<span class="badge badge-warn">未认证</span>') + '</td>'
            + '<td>' + esc(l.status || '') + '</td><td>' + fmtTime(l.startedAt) + '</td><td>' + fmtTime(l.doneAt) + '</td>'
            + '<td class="muted" style="font-size:11px">' + esc(String(l.hash || '').slice(0, 10)) + '…</td></tr>';
        }).join('') + '</tbody></table>'
        + '<div class="muted" style="font-size:12px;margin-top:10px">链哈希 ' + esc(String(pv.chainHash || '').slice(0, 16)) + '… · ' + esc(pv.note || '') + '</div>';
      out.innerHTML = h;
      document.getElementById('chSync').dataset.ref = ref;
    }
    document.getElementById('chGo').onclick = load;
    document.getElementById('chAdd').onclick = function () {
      var ref = (document.getElementById('chRef').value || '').trim();
      chainAddModal(schema, ref, load);
    };
    document.getElementById('chSync').onclick = async function () {
      var ref = (document.getElementById('chRef').value || '').trim();
      if (!ref) { toast('先填订单号', true); return; }
      try { var r = await API('/chain/' + encodeURIComponent(ref) + '/sync', 'POST', {}); toast('已补全 ' + ((r.added || []).length) + ' 环'); load(); }
      catch (e) { toast(errMsg(e), true); }
    };
  }

  function chainAddModal(schema, ref, done) {
    var body = field('订单号', inp('chARef', ref || '', ''))
      + field('环节', '<select id="chARole" class="inp" style="width:100%">' + options(schema.roles || [], 'key', 'name') + '</select>')
      + field('执行方名称', inp('chAName', '', '例：沪A车队 / 浦东报关行'))
      + '<label style="display:block;margin-bottom:10px"><input type="checkbox" id="chACert"> 该执行方已通过我方认证</label>'
      + field('说明', inp('chADetail', '', '例：车牌沪B12345，司机老王'))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="chAOk">登记</button></div>';
    var m = modal('登记执行环节', body, 560);
    m.querySelector('#chAOk').onclick = async function () {
      try {
        await API('/chain', 'POST', {
          orderRef: m.querySelector('#chARef').value, role: m.querySelector('#chARole').value,
          providerName: m.querySelector('#chAName').value, certified: m.querySelector('#chACert').checked,
          detail: m.querySelector('#chADetail').value
        });
        toast('已登记'); closeModal(); done && done();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  // ================= 6. 信用与垫资 credit =================
  async function renderCredit() {
    var c = $('#content');
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var ex = await guard(API('/credit/exposure'), null);
    var st = await guard(API('/credit/settings'), null);
    var ps = await guard(API('/credit/profiles'), { profiles: [] });
    var profiles = ps.profiles || [];

    var statusName = { SAFE: '安全', NEAR: '接近红线', EXCEEDED: '已越红线', unknown: '未设红线' };
    var statusBadge = { SAFE: 'done', NEAR: 'warn', EXCEEDED: 'red', unknown: 'gray' };
    var s = ex ? ex.redLineStatus : 'unknown';

    var html = '<div class="card"><h3 style="margin:0 0 4px">垫资红线</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">货代唯一会突然死掉的原因不是没生意，是垫资垫穿。'
      + '净垫资 = 已付应付 − 已收应收。<b>红线未配置流动资金时显示「未设红线」而不是假装安全。</b></div>'
      + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:14px">'
      + '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04)"><div class="muted" style="font-size:12px">净垫资</div><div style="font-size:20px;font-weight:700">' + (ex ? money(ex.advance) : '—') + '</div></div>'
      + '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04)"><div class="muted" style="font-size:12px">红线</div><div style="font-size:20px;font-weight:700">' + (ex ? money(ex.advanceRedLine) : '—') + '</div></div>'
      + '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04)"><div class="muted" style="font-size:12px">占红线</div><div style="font-size:20px;font-weight:700">' + (ex && ex.advanceRatio != null ? pct(ex.advanceRatio * 100) : '—') + '</div></div>'
      + '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04)"><div class="muted" style="font-size:12px">应收未收</div><div style="font-size:20px;font-weight:700">' + (ex ? money(ex.arOutstanding) : '—') + '</div></div>'
      + '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04)"><div class="muted" style="font-size:12px">状态</div><div><span class="badge badge-' + (statusBadge[s] || 'gray') + '">' + esc(statusName[s] || s) + '</span></div></div>'
      + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
      + '<button class="btn btn-sm" id="crSet">红线设置</button>'
      + '<button class="btn btn-primary btn-sm" id="crAdd">+ 客户信用档案</button>'
      + '<button class="btn btn-sm" id="crCheck">接单体检</button></div>';

    html += '<h4 style="margin:16px 0 6px">客户信用档案</h4>';
    html += '<table><thead><tr><th>客户</th><th>额度</th><th>账期</th><th>评级</th><th>黑名单</th><th>操作</th></tr></thead><tbody>';
    if (!profiles.length) html += '<tr><td colspan="6"><div class="empty">还没有客户信用档案。建了之后，接单时能自动拦截超额订单。</div></td></tr>';
    profiles.forEach(function (p) {
      html += '<tr><td><b>' + esc(p.customerName) + '</b></td><td>' + money(p.limit) + '</td><td>' + (p.termDays || '—') + ' 天</td>'
        + '<td>' + esc(p.grade || '—') + '</td><td>' + (p.blacklist ? '<span class="badge badge-red">是</span>' : '—') + '</td>'
        + '<td class="nowrap"><button class="btn btn-ghost btn-sm" data-crp="' + esc(p.id) + '">编辑</button> '
        + '<button class="btn btn-ghost btn-sm" data-crv="' + esc(p.customerName) + '">看表现</button></td></tr>';
    });
    html += '</tbody></table></div>';
    c.innerHTML = html;

    document.getElementById('crSet').onclick = function () { creditSettingsModal(st || {}); };
    document.getElementById('crAdd').onclick = function () { creditProfileModal(null); };
    document.getElementById('crCheck').onclick = function () { creditCheckModal(); };
    c.querySelectorAll('[data-crp]').forEach(function (b) {
      b.onclick = function () { creditProfileModal(profiles.filter(function (p) { return p.id === b.dataset.crp; })[0]); };
    });
    c.querySelectorAll('[data-crv]').forEach(function (b) {
      b.onclick = async function () {
        var r = await guard(API('/credit/customer/' + encodeURIComponent(b.dataset.crv)), null);
        if (!r || r.__err) { toast('暂无该客户数据', true); return; }
        modal('客户表现 · ' + b.dataset.crv,
          '<table><tbody>' + Object.keys(r).filter(function (k) { return typeof r[k] !== 'object'; }).map(function (k) {
            return '<tr><td>' + esc(k) + '</td><td>' + esc(r[k]) + '</td></tr>';
          }).join('') + '</tbody></table>', 560);
      };
    });
  }

  function creditSettingsModal(st) {
    var body = field('流动资金（元）', inp('csWc', st.workingCapital || '', '用于计算垫资红线的基数'))
      + field('垫资上限比例', inp('csRatio', st.maxAdvanceRatio != null ? st.maxAdvanceRatio : 0.5, '0.5 = 净垫资不得超过流动资金的一半'))
      + '<div class="muted" style="font-size:12px">不填流动资金 = 不设红线，系统会把状态显示为「未设红线」而不是「安全」——没设红线不等于没风险。</div>'
      + '<div style="text-align:right;margin-top:10px"><button class="btn btn-primary" id="csOk">保存</button></div>';
    var m = modal('垫资红线设置', body, 480);
    m.querySelector('#csOk').onclick = async function () {
      try {
        await API('/credit/settings', 'PUT', {
          workingCapital: Number(m.querySelector('#csWc').value) || 0,
          maxAdvanceRatio: Number(m.querySelector('#csRatio').value) || 0.5
        });
        toast('已保存'); closeModal(); renderCredit();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function creditProfileModal(p) {
    var body = field('客户名称', inp('cpName', p ? p.customerName : '', ''))
      + field('信用额度（元）', inp('cpLimit', p ? p.limit : '', ''))
      + field('账期（天）', inp('cpTerm', p ? p.termDays : 30, ''))
      + field('评级', '<select id="cpGrade" class="inp" style="width:100%">'
        + ['A', 'B', 'C', 'D'].map(function (g) { return '<option value="' + g + '"' + (p && p.grade === g ? ' selected' : '') + '>' + g + '</option>'; }).join('') + '</select>')
      + '<label style="display:block;margin-bottom:10px"><input type="checkbox" id="cpBlack"' + (p && p.blacklist ? ' checked' : '') + '> 列入黑名单（接单直接拦截）</label>'
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="cpOk">保存</button></div>';
    var m = modal(p ? '编辑信用档案' : '新建信用档案', body, 520);
    m.querySelector('#cpOk').onclick = async function () {
      try {
        await API('/credit/profiles', 'PUT', {
          customerName: m.querySelector('#cpName').value, limit: Number(m.querySelector('#cpLimit').value) || 0,
          termDays: Number(m.querySelector('#cpTerm').value) || 30, grade: m.querySelector('#cpGrade').value,
          blacklist: m.querySelector('#cpBlack').checked
        });
        toast('已保存'); closeModal(); renderCredit();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function creditCheckModal() {
    var body = field('客户名称', inp('ckName', '', ''))
      + field('本单应收（元）', inp('ckAr', '', ''))
      + field('本单需垫付（元）', inp('ckAd', '', '需要你先掏钱的部分'))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="ckOk">体检</button></div>';
    var m = modal('接单前信用体检', body, 480);
    m.querySelector('#ckOk').onclick = async function () {
      var r = await guard(API('/credit/check-order', 'POST', {
        customerName: m.querySelector('#ckName').value,
        cnyAmount: Number(m.querySelector('#ckAr').value) || 0,
        advanceCnyAmount: Number(m.querySelector('#ckAd').value) || 0
      }), null);
      var box = m.querySelector('#capBody');
      if (!r || r.__err) { toast((r && r.__err) || '体检失败', true); return; }
      box.innerHTML = '<div style="padding:10px 12px;border-radius:8px;margin-bottom:10px;'
        + (r.allowed ? 'background:rgba(36,161,89,.14);color:#3ecf8e' : 'background:rgba(229,72,77,.14);color:#ff8b8f') + '">'
        + (r.allowed ? '✓ ' : '✗ ') + esc(r.summary || '') + '</div>'
        + '<table><thead><tr><th>级别</th><th>代码</th><th>说明</th></tr></thead><tbody>'
        + ((r.reasons || []).map(function (x) { return '<tr><td>' + sevBadge(x.severity) + '</td><td>' + esc(x.code) + '</td><td>' + esc(x.message) + '</td></tr>'; }).join('')
          || '<tr><td colspan="3"><div class="empty">未触发任何风险项</div></td></tr>') + '</tbody></table>'
        + '<div style="text-align:right;margin-top:10px"><button class="btn btn-ghost btn-sm" id="ckClose">关闭</button></div>';
      box.querySelector('#ckClose').onclick = closeModal;
    };
  }

  // ================= 7. 白牌站与分销 whitelabel =================
  async function renderWhitelabel() {
    var c = $('#content');
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var br = await guard(API('/brand'), { brand: {} });
    var b = br.brand || {};
    var rs = await guard(API('/resellers'), { resellers: [] });
    var plans = await guard(fetchJSON('/api/open/v1/plans'), { plans: [] });
    var base = location.origin;

    var html = '<div class="card"><h3 style="margin:0 0 4px">白牌站与同行分销</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">给你的每个客户（或你自己）一个<b>服务端渲染</b>的独立站点：'
      + 'AI 爬虫不执行 JS，纯前端 SPA 对 agent 等于不存在。站点进 sitemap，可被搜索与引用。</div>';

    html += '<div style="padding:12px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:14px">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">'
      + '<div><b>' + esc(b.brandName || '未设置品牌') + '</b> '
      + (b.slug ? '<span class="badge ' + (b.enabled ? 'badge-done' : 'badge-gray') + '">' + (b.enabled ? '已启用' : '未启用') + '</span>'
        : '<span class="badge badge-warn">未设置站点地址</span>')
      + '<div class="muted" style="font-size:12px;margin-top:4px">'
      + (b.slug ? '访问地址：<a href="/s/' + esc(b.slug) + '" target="_blank" style="color:var(--primary)">' + esc(base + '/s/' + b.slug) + '</a>' : '设置品牌后自动生成站点')
      + '</div></div>'
      + '<button class="btn btn-primary btn-sm" id="wlEdit">品牌设置</button></div></div>';

    html += '<h4 style="margin:16px 0 6px">套餐</h4><table><thead><tr><th>套餐</th><th>价格</th><th>说明</th></tr></thead><tbody>'
      + (plans.plans || []).map(function (p) {
        return '<tr' + (b.plan === p.key ? ' style="background:rgba(11,95,255,.08)"' : '') + '><td>' + esc(p.name) + (b.plan === p.key ? ' <span class="badge badge-done">当前</span>' : '') + '</td>'
          + '<td>' + (p.price ? money(p.price) + (p.unit ? ' / ' + esc(p.unit) : '') : '免费') + '</td><td>' + esc(p.desc) + '</td></tr>';
      }).join('') + '</tbody></table>';

    html += '<h4 style="margin:16px 0 6px">分销</h4>'
      + '<div class="muted" style="font-size:12px;margin-bottom:8px">把你这套系统卖给同行：登记分销关系与成交，系统自动算分成。</div>'
      + '<div style="margin-bottom:10px"><button class="btn btn-sm" id="wlRs">+ 登记分销商</button></div>'
      + '<table><thead><tr><th>分销商</th><th>分成比例</th><th>状态</th><th>操作</th></tr></thead><tbody>'
      + ((rs.resellers || []).length ? rs.resellers.map(function (r) {
        return '<tr><td>' + esc(r.resellerCompanyId || r.name || '—') + '</td><td>' + (r.commissionRate != null ? pct(r.commissionRate * 100) : '—') + '</td>'
          + '<td>' + esc(r.status || '') + '</td><td class="nowrap"><button class="btn btn-ghost btn-sm" data-wld="' + esc(r.id) + '">记一笔成交</button> '
          + '<button class="btn btn-ghost btn-sm" data-wls="' + esc(r.id) + '">看汇总</button></td></tr>';
      }).join('') : '<tr><td colspan="4"><div class="empty">还没有分销关系</div></td></tr>')
      + '</tbody></table></div>';
    c.innerHTML = html;

    document.getElementById('wlEdit').onclick = function () { wlBrandModal(b); };
    document.getElementById('wlRs').onclick = function () { wlResellerModal(); };
    c.querySelectorAll('[data-wld]').forEach(function (x) {
      x.onclick = function () { wlDealModal(x.dataset.wld); };
    });
    c.querySelectorAll('[data-wls]').forEach(function (x) {
      x.onclick = async function () {
        var r = await guard(API('/resellers/' + x.dataset.wls + '/summary'), null);
        if (!r || r.__err) { toast('暂无数据', true); return; }
        modal('分销汇总', '<table><tbody>' + Object.keys(r).filter(function (k) { return typeof r[k] !== 'object'; })
          .map(function (k) { return '<tr><td>' + esc(k) + '</td><td>' + esc(r[k]) + '</td></tr>'; }).join('') + '</tbody></table>', 520);
      };
    });
  }

  function wlBrandModal(b) {
    var body = field('品牌名称', inp('wbName', b.brandName || '', '例：宁波某某国际物流'))
      + field('站点地址（英文/数字/连字符）', inp('wbSlug', b.slug || '', '例：nb-logistics → /s/nb-logistics'))
      + field('一句话标语', inp('wbTag', b.tagline || '', '例：港口出口拖车报关，当天响应'))
      + field('主色', '<input id="wbColor" class="inp" type="color" value="' + esc(b.primaryColor || '#0b5fff') + '">')
      + field('联系电话', inp('wbPhone', b.contactPhone || '', ''))
      + field('优势航线（逗号分隔）', inp('wbLanes', (b.serviceLanes || []).join('、'), '例：东南亚、欧洲、美西'))
      + '<label style="display:block;margin-bottom:10px"><input type="checkbox" id="wbOn"' + (b.enabled ? ' checked' : '') + '> 启用站点（不启用则 /s/地址 返回 404）</label>'
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="wbOk">保存</button></div>';
    var m = modal('白牌站设置', body, 620);
    m.querySelector('#wbOk').onclick = async function () {
      try {
        await API('/brand', 'PUT', {
          brandName: m.querySelector('#wbName').value, slug: m.querySelector('#wbSlug').value,
          tagline: m.querySelector('#wbTag').value, primaryColor: m.querySelector('#wbColor').value,
          contactPhone: m.querySelector('#wbPhone').value,
          serviceLanes: m.querySelector('#wbLanes').value.split(/[,、，]/).map(function (s) { return s.trim(); }).filter(Boolean),
          enabled: m.querySelector('#wbOn').checked
        });
        toast('已保存'); closeModal(); renderWhitelabel();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function wlResellerModal() {
    var body = field('分成比例（0–1）', inp('wrRate', '0.2', '例：0.2 = 成交额的 20%'))
      + field('备注', inp('wrNote', '', ''))
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="wrOk">登记</button></div>';
    var m = modal('登记分销商', body, 460);
    m.querySelector('#wrOk').onclick = async function () {
      try {
        await API('/resellers', 'POST', { commissionRate: Number(m.querySelector('#wrRate').value) || 0, note: m.querySelector('#wrNote').value });
        toast('已登记'); closeModal(); renderWhitelabel();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  function wlDealModal(rid) {
    var body = field('成交客户', inp('wdName', '', ''))
      + field('成交金额（元）', inp('wdAmt', '', ''))
      + field('套餐', '<select id="wdPlan" class="inp" style="width:100%"><option value="PRO">专业版</option><option value="TEAM">团队版</option><option value="AGENCY">同行版</option></select>')
      + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" id="wdOk">记录</button></div>';
    var m = modal('记录一笔分销成交', body, 460);
    m.querySelector('#wdOk').onclick = async function () {
      try {
        await API('/resellers/' + rid + '/deals', 'POST', {
          customerName: m.querySelector('#wdName').value, amount: Number(m.querySelector('#wdAmt').value) || 0, plan: m.querySelector('#wdPlan').value
        });
        toast('已记录'); closeModal(); renderWhitelabel();
      } catch (e) { toast(errMsg(e), true); }
    };
  }

  // ================= 免登录 JSON 取数（公开端点不带 token） =================
  /* 2026-11-06：此前只 `fetch().then(r=>r.json())`，不判 r.ok、无超时、不解析错误码。
     33 处调用里，后端 4xx 的 {error:'...'} 会被当成正常数据 resolve，随后 guard
     再降级成空数组 —— 接口挂了和「真的没数据」界面完全一样，用户零提示。
     这里对齐宿主 API() 的错误语义，但不做 401 跳登录（这些是公开端点）。 */
  function fetchJSON(path, method, body) {
    var opt = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
    // 2026-12-09 修：本函数原本只给「公开端点」用、刻意不带登录态，但 renderPromise /
    // renderAgentnet 拿它调了需登录接口（/api/promise/list|check_terms|issue|settle、
    // /api/agentnet/agents|deals）→ 一律 401 → 页面弹「登录状态已失效」，其实登录好好的。
    // 现在带上 ysf_token（与宿主 API() 同一凭据）：公开端点忽略该头，需登录端点恢复正常；
    // 真过期时仍按原设计只提示不跳登录（公开页场景不打断）。
    try {
      var _tk = localStorage.getItem('ysf_token');
      if (_tk) opt.headers['Authorization'] = 'Bearer ' + _tk;
    } catch (e) { /* 无 localStorage 环境：按原公开端点行为走 */ }
    if (body !== undefined) opt.body = JSON.stringify(body);
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    if (ctrl) opt.signal = ctrl.signal;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 15000) : null;
    return fetch(path, opt).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json().catch(function () {
        var e = new Error('网络响应格式异常'); e.status = r.status; throw e;
      }).then(function (j) {
        if (!r.ok || (j && j.error)) {
          var e = new Error((j && j.error) || ('http_' + r.status));
          e.status = r.status;
          if (j && j.message) e.bodyMessage = j.message;
          throw e;
        }
        return j;
      });
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') throw new Error('请求超时：服务响应过慢，请稍后重试');
      if (e && e.status) throw e;
      throw new Error('网络异常：无法连接云端服务器，请确认服务已启动');
    });
  }

  // ================= 8. 目的港费用与免箱期 dest =================
  // 前三期全部止于装船。船一开，系统就瞎了——而行业 72.3% 的投诉恰恰发生在船开之后。
  // 这一页把目的港要收的钱、超期的算法、以及收货人本来就有的抗辩权搬进工作台。
  var DEST_TABS = [['est', '费用估算'], ['dd', 'D&D 计算'], ['watch', '到期预警'], ['bill', '账单反查']];

  async function renderDest(el) {
    var c = el || $('#content');
    var tab = 'est';
    var ports = (await guard(fetchJSON('/api/open/v1/dest/ports'), { ports: [] })).ports || [];
    var portOpts = ports.map(function (p) { return '<option value="' + esc(p.code) + '">' + esc(p.name) + '</option>'; }).join('');

    function head() {
      return '<div class="card"><h3 style="margin:0 0 4px">目的港费用与免箱期</h3>'
        + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
        + '行业里最典型的手法叫「低价揽货、目的港高收」：国内报一个好看的全包价，货到港后收货人被收 DTHC、换单费、'
        + '清关费，柜子多躺几天再滚出一笔滞港费。<b>这笔钱跟海运费高低一点关系都没有。</b>'
        + '本页把市场区间公开出来——敢公开它，等于主动交出灰色收入。'
        + '<br><b>免堆期自卸船日起算，不是到港日；免箱期自提柜日起算；海关扣货与港口拥堵都不停表。</b></div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">'
        + DEST_TABS.map(function (t) {
          return '<button class="btn btn-sm dstTab' + (tab === t[0] ? ' btn-primary' : '') + '" data-t="' + t[0] + '">' + t[1] + '</button>';
        }).join('') + '</div><div id="dstBody"></div></div>';
    }

    function estBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">目的港</div>'
        + '<select id="dstPort" class="inp" style="width:100%">' + portOpts + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">箱型</div>'
        + '<select id="dstCtn" class="inp" style="width:100%"><option>40HQ</option><option>40GP</option><option>20GP</option><option>LCL</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">箱数</div>'
        + '<input id="dstQty" class="inp" type="number" min="1" step="1" style="width:100%" value="1"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">拼箱运费吨 RT（仅 LCL）</div>'
        + '<input id="dstRt" class="inp" type="number" min="0.01" step="any" style="width:100%" placeholder="LCL 必填，如 3.5"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">贸易条款</div>'
        + '<select id="dstTerm" class="inp" style="width:100%"><option value="">未指定</option>'
        + ['FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'EXW'].map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">货值 USD</div>'
        + '<input id="dstVal" class="inp" type="number" min="0" step="any" style="width:100%" value="0"></div></div>'
        + '<div style="display:flex;gap:8px;margin:12px 0"><button class="btn btn-primary btn-sm" id="dstRun">估算</button></div>'
        + '<div id="dstOut"></div>';
    }

    function ddBbody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">目的港</div>'
        + '<select id="ddPort" class="inp" style="width:100%">' + portOpts + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">船公司</div>'
        + '<select id="ddCar" class="inp" style="width:100%"><option value="">区域基准</option>'
        + '<option value="MAERSK">马士基</option><option value="MSC">MSC</option><option value="CMA">达飞</option>'
        + '<option value="COSCO">中远</option><option value="HPL">赫伯罗特</option><option value="ONE">ONE</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">箱型</div>'
        + '<select id="ddCtn" class="inp" style="width:100%"><option>40HQ</option><option>20GP</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">卸船日（起算点）</div>'
        + '<input id="ddDis" class="inp" type="date" style="width:100%"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">提柜离港日</div>'
        + '<input id="ddGate" class="inp" type="date" style="width:100%"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">还空箱日</div>'
        + '<input id="ddRet" class="inp" type="date" style="width:100%"></div></div>'
        + '<div style="display:flex;gap:8px;margin:12px 0"><button class="btn btn-primary btn-sm" id="ddRun">计算</button></div>'
        + '<div id="dstOut"></div>';
    }

    function watchBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">目的港</div>'
        + '<select id="wPort" class="inp" style="width:100%">' + portOpts + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">船公司</div>'
        + '<select id="wCar" class="inp" style="width:100%"><option value="">区域基准</option>'
        + '<option value="MAERSK">马士基</option><option value="MSC">MSC</option><option value="CMA">达飞</option>'
        + '<option value="COSCO">中远</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">箱型</div>'
        + '<select id="wCtn" class="inp" style="width:100%"><option>40HQ</option><option>20GP</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">卸船日</div>'
        + '<input id="wDis" class="inp" type="date" style="width:100%"></div></div>'
        + '<div style="display:flex;gap:8px;margin:12px 0"><button class="btn btn-primary btn-sm" id="wRun">查剩余天数</button></div>'
        + '<div id="dstOut"></div>';
    }

    function billBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-bottom:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">目的港</div>'
        + '<select id="bPort" class="inp" style="width:100%">' + portOpts + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">箱型</div>'
        + '<select id="bCtn" class="inp" style="width:100%"><option>40HQ</option><option>20GP</option></select></div></div>'
        + field('账单明细（每行一项，格式 费用代码:金额）',
          '<textarea id="bItems" class="inp" rows="6" style="width:100%;font-family:monospace">DTHC:300&#10;DO:100&#10;CUSTOMS:200</textarea>',
          '代码：DTHC / DO / CUSTOMS / MANIFEST / ISPS / DELIVERY / FUMIGATION / INSPECTION / PIERPASS / MPF / HMF')
        + '<div style="display:flex;gap:8px;margin:10px 0"><button class="btn btn-primary btn-sm" id="bRun">核对</button></div>'
        + '<div id="dstOut"></div>';
    }

    function draw() {
      c.innerHTML = head();
      var b = c.querySelector('#dstBody');
      if (tab === 'est') b.innerHTML = estBody();
      else if (tab === 'dd') b.innerHTML = ddBbody();
      else if (tab === 'watch') b.innerHTML = watchBody();
      else b.innerHTML = billBody();
      c.querySelectorAll('.dstTab').forEach(function (btn) {
        btn.onclick = function () { tab = btn.dataset.t; draw(); };
      });
      var run = c.querySelector('#dstRun'); if (run) run.onclick = doEst;
      run = c.querySelector('#ddRun'); if (run) run.onclick = doDD;
      run = c.querySelector('#wRun'); if (run) run.onclick = doWatch;
      run = c.querySelector('#bRun'); if (run) run.onclick = doBill;
    }

    async function doEst() {
      var out = c.querySelector('#dstOut');
      var qtyEl = c.querySelector('#dstQty'), valEl = c.querySelector('#dstVal'), rtEl = c.querySelector('#dstRt');
      var qtyRaw = String(qtyEl.value || '').trim(), valRaw = String(valEl.value || '').trim(), rtRaw = String(rtEl.value || '').trim();
      var errs = [];
      if (qtyEl.validity && qtyEl.validity.badInput || !qtyRaw || !isFinite(Number(qtyRaw)) || Number(qtyRaw) < 1 || Math.floor(Number(qtyRaw)) !== Number(qtyRaw)) {
        errs.push('箱数必须是大于等于 1 的整数。');
      }
      if (valEl.validity && valEl.validity.badInput || valRaw === '' || !isFinite(Number(valRaw)) || Number(valRaw) < 0) {
        errs.push('货值必须是大于等于 0 的数字；不知道可填 0。');
      }
      var isLcl = c.querySelector('#dstCtn').value === 'LCL';
      if (isLcl && (rtEl.validity && rtEl.validity.badInput || !rtRaw || !isFinite(Number(rtRaw)) || Number(rtRaw) <= 0)) {
        errs.push('选择 LCL 拼箱时必须填写运费吨 RT；目的港拼箱费用按 RT 计算，不能默认按 1。');
      }
      if (errs.length) {
        out.innerHTML = '<div class="note badbox"><b>先改这几处再估算：</b><br>' + errs.map(function (e) { return '· ' + esc(e); }).join('<br>') + '</div>';
        return;
      }
      var payload = {
        destPort: c.querySelector('#dstPort').value, containerType: c.querySelector('#dstCtn').value,
        containerQty: Number(qtyRaw), tradeTerm: c.querySelector('#dstTerm').value,
        declaredValueUsd: Number(valRaw)
      };
      if (isLcl) payload.revenueTons = Number(rtRaw);
      var r = await guard(fetchJSON('/api/open/v1/dest/estimate', 'POST', payload), null);
      if (!r || r.error) { out.innerHTML = '<div class="note badbox">估算失败：' + esc((r && (r.message || r.error)) || 'unknown') + '</div>'; return; }
      out.innerHTML = '<div class="card" style="margin-top:12px"><b>USD ' + r.totalLow + ' – ' + r.totalHigh + '</b>　'
        + esc(r.borneByText) + '<table class="tbl" style="margin-top:10px"><thead><tr><th>费用项</th><th>收取方</th><th>低</th><th>高</th></tr></thead><tbody>'
        + (r.items || []).map(function (i) {
          return '<tr><td>' + esc(i.name) + '</td><td class="muted">' + esc(i.who) + '</td><td>' + i.low + '</td><td>' + i.high + '</td></tr>';
        }).join('') + '</tbody></table>'
        + (r.warnings || []).map(function (w) { return '<div class="muted" style="font-size:12px;margin-top:6px">· ' + esc(w) + '</div>'; }).join('')
        + '<div class="muted" style="font-size:12px;margin-top:8px">不含：' + esc((r.excludes || []).join('、')) + '</div></div>';
    }

    async function doDD() {
      var out = c.querySelector('#dstOut');
      var r = await guard(fetchJSON('/api/open/v1/dest/dd_calc', 'POST', {
        destPort: c.querySelector('#ddPort').value, carrier: c.querySelector('#ddCar').value,
        containerType: c.querySelector('#ddCtn').value,
        dischargeAt: c.querySelector('#ddDis').value, gateOutAt: c.querySelector('#ddGate').value || null,
        emptyReturnAt: c.querySelector('#ddRet').value || null
      }), null);
      if (!r || r.error) { out.innerHTML = '<div class="note badbox">' + esc((r && (r.message || (r.error === 'discharge_required' ? '必须先填卸船日——免堆期起算点是卸船日' : r.error))) || 'unknown') + '</div>'; return; }
      out.innerHTML = '<div class="card" style="margin-top:12px"><b>合计 USD ' + r.total + '</b>　滞港 ' + r.demurrage.billableDays
        + ' 天 / 滞箱 ' + r.detention.billableDays + ' 天'
        + '<div class="muted" style="font-size:12px;margin-top:6px">' + esc(r.demurrage.clockText) + '<br>' + esc(r.detention.clockText) + '</div>'
        + '<div class="muted" style="font-size:12px;margin-top:4px">费率来源：' + esc(r.tariffNote) + '</div>'
        + (r.notices || []).map(function (n) { return '<div style="font-size:12px;margin-top:6px;color:#e5a23c">· ' + esc(n) + '</div>'; }).join('') + '</div>';
    }

    async function doWatch() {
      var out = c.querySelector('#dstOut');
      var r = await guard(fetchJSON('/api/open/v1/dest/dd_watch', 'POST', {
        destPort: c.querySelector('#wPort').value, carrier: c.querySelector('#wCar').value,
        containerType: c.querySelector('#wCtn').value, dischargeAt: c.querySelector('#wDis').value
      }), null);
      if (!r || r.error) { out.innerHTML = '<div class="note badbox">' + esc((r && (r.message || r.error)) || 'unknown') + '</div>'; return; }
      out.innerHTML = '<div class="card" style="margin-top:12px">' + sevBadge(r.level === 'OVERDUE' ? 'HIGH' : r.level === 'CRITICAL' ? 'MEDIUM' : 'LOW')
        + '　免堆期至 <b>' + esc(r.demurrage.lastFreeDate) + '</b>，剩余 <b>' + r.demurrage.daysLeft + '</b> 天'
        + '<div class="muted" style="font-size:12px;margin-top:6px">超期首日费率约 USD ' + r.demurrage.dailyRate + '/天'
        + '；免箱期 ' + r.detention.freeDays + ' 天' + (r.detention.lastFreeDate ? '，至 ' + esc(r.detention.lastFreeDate) : '（未提柜，未起算）') + '</div>'
        + (r.actions || []).map(function (a) { return '<div style="font-size:12px;margin-top:6px">· ' + esc(a) + '</div>'; }).join('') + '</div>';
    }

    async function doBill() {
      var out = c.querySelector('#dstOut');
      var errs = [];
      var items = String(c.querySelector('#bItems').value).split('\n').map(function (s, idx) {
        if (!s.trim()) return null;
        var p = s.split(':');
        var key = (p[0] || '').trim().toUpperCase(), raw = p.slice(1).join(':').trim();
        if (!key) { errs.push('第 ' + (idx + 1) + ' 行缺费用代码。'); return null; }
        if (!raw || !isFinite(Number(raw))) { errs.push('第 ' + (idx + 1) + ' 行「' + key + '」的金额不是数字。格式应为 ' + key + ':300'); return null; }
        return { key: key, amount: Number(raw) };
      }).filter(Boolean);
      if (errs.length) {
        out.innerHTML = '<div class="note badbox"><b>先改账单明细：</b><br>' + errs.map(function (e) { return '· ' + esc(e); }).join('<br>') + '</div>';
        return;
      }
      var r = await guard(fetchJSON('/api/open/v1/dest/bill_check', 'POST', {
        destPort: c.querySelector('#bPort').value, containerType: c.querySelector('#bCtn').value, items: items
      }), null);
      if (!r || r.error) { out.innerHTML = '<div class="note badbox">' + esc((r && (r.message || r.error)) || 'unknown') + '</div>'; return; }
      out.innerHTML = '<div class="card" style="margin-top:12px"><b>' + (r.verdict === 'ACCEPTABLE' ? '未发现超收' : '发现可抗辩项') + '</b>'
        + '<table class="tbl" style="margin-top:10px"><thead><tr><th>费用项</th><th>实收</th><th>市场区间</th><th>判定</th></tr></thead><tbody>'
        + (r.findings || []).map(function (f) {
          return '<tr><td>' + esc(f.name) + '</td><td>' + f.amount + '</td>'
            + '<td class="muted">' + (f.market ? f.market[0] + '–' + f.market[1] : '—') + '</td>'
            + '<td>' + sevBadge(f.level === 'BLOCK' ? 'BLOCKING' : f.level === 'WARN' ? 'WARN' : 'INFO') + '</td></tr>';
        }).join('') + '</tbody></table>'
        + '<div class="muted" style="font-size:12px;margin-top:8px">' + esc(r.summary) + '</div></div>';
    }

    draw();
  }

  // ================= 9. 承诺 promise =================
  // 统计说「这家去年怎么样」，承诺说「这一票出了问题我赔多少」。
  // 这一页让货代能签发一份可验证的承诺，也让自己的兑现率被看见。
  var PRM_TABS = [['mine', '我的承诺'], ['issue', '签发承诺'], ['rate', '兑现率']];

  async function renderPromise(el) {
    var c = el || $('#content');
    var tab = 'mine';
    var types = (await guard(fetchJSON('/api/open/v1/promise/types'), { types: [] })).types || [];

    function head() {
      return '<div class="card"><h3 style="margin:0 0 4px">承诺与兑现</h3>'
        + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
        + '行业里 72.3% 的投诉涉及隐形收费与责任推诿，根子是同一件事：<b>没有一句承诺是可追责的</b>。'
        + '今天货代说的话几乎全是「尽力」「尽快」「应该没问题」。敢承诺是有成本的——'
        + '它要求你真的有合约舱位、算得准目的港费用、单证一次过，所以坏货代签不出来。'
        + '<br>含「尽力/原则上/视情况/实报实销/概不负责」的条款<b>会被拒绝签发</b>：'
        + '不具备可追责性的承诺比没有承诺更消耗信任。</div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">'
        + PRM_TABS.map(function (t) {
          return '<button class="btn btn-sm prmTab' + (tab === t[0] ? ' btn-primary' : '') + '" data-t="' + t[0] + '">' + t[1] + '</button>';
        }).join('') + '</div><div id="prmBody"></div></div>';
    }

    async function draw() {
      c.innerHTML = head();
      var b = c.querySelector('#prmBody');
      c.querySelectorAll('.prmTab').forEach(function (btn) {
        btn.onclick = function () { tab = btn.dataset.t; draw(); };
      });
      if (tab === 'mine') {
        var list = await guard(fetchJSON('/api/promise/list?limit=50'), { promises: [] });
        b.innerHTML = '<div style="margin-top:6px">' + ((list.promises || []).length ? '<table class="tbl"><thead><tr>'
          + '<th>编号</th><th>类型</th><th>标的</th><th>状态</th><th>签发</th><th></th></tr></thead><tbody>'
          + list.promises.map(function (p) {
            return '<tr><td><b>' + esc(p.promiseNo) + '</b></td><td>' + esc(p.typeName) + '</td>'
              + '<td class="muted">' + esc(p.subject || '—') + '</td>'
              + '<td>' + sevBadge(p.status === 'BROKEN' ? 'BLOCKING' : p.status === 'KEPT' ? 'LOW' : 'WARN') + '</td>'
              + '<td class="muted">' + esc(fmtDate(new Date(p.issuedAt).toISOString())) + '</td>'
              + '<td>' + (p.status === 'OPEN'
                ? '<button class="btn btn-sm btn-primary prmSettle" data-no="' + esc(p.promiseNo) + '">判定</button>'
                : '<a class="btn btn-sm btn-ghost" href="/promise/' + esc(p.promiseNo) + '" target="_blank">公开页</a>') + '</td></tr>';
          }).join('') + '</tbody></table>'
          : '<div class="muted">还没有签发任何承诺。承诺是本系统生产的最硬的一类质量信号——它自带时间戳，事后可验证。</div>')
          + '</div>';
        c.querySelectorAll('.prmSettle').forEach(function (btn) { btn.onclick = function () { settleModal(btn.dataset.no); }; });
      } else if (tab === 'issue') {
        b.innerHTML = '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px">'
          + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">承诺类型</div>'
          + '<select id="prType" class="inp" style="width:100%">'
          + types.map(function (t) { return '<option value="' + esc(t.key) + '">' + esc(t.name) + '</option>'; }).join('') + '</select></div>'
          + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">标的（订单号/航线）</div>'
          + '<input id="prSub" class="inp" style="width:100%" placeholder="如 ORD-2026-001 上海→鹿特丹"></div></div>'
          + '<div id="prFields" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;margin-top:10px"></div>'
          + field('承诺条款', '<textarea id="prTerms" class="inp" rows="6" style="width:100%"></textarea>',
            '必须写明：承诺什么、什么情况算违约、违约怎么办。含「尽力/原则上/视情况/实报实销/概不负责」会被拒绝签发。')
          + '<div style="display:flex;gap:8px;margin:10px 0">'
          + '<button class="btn btn-sm" id="prTpl">载入标准模板</button>'
          + '<button class="btn btn-sm" id="prCheck">条款自检</button>'
          + '<button class="btn btn-primary btn-sm" id="prIssue">签发</button></div>'
          + '<div id="prOut"></div>';
        function selectedPromiseType() {
          var key = c.querySelector('#prType').value;
          return types.filter(function (x) { return x.key === key; })[0] || null;
        }
        function drawPromiseFields(loadTemplate) {
          var t = selectedPromiseType();
          var host = c.querySelector('#prFields');
          var defs = t && t.fieldDefs || [];
          host.innerHTML = defs.map(function (d) {
            var inputType = d.type === 'date' ? 'date' : (d.type === 'number' || d.type === 'integer' ? 'number' : 'text');
            var min = d.min !== undefined ? ' min="' + d.min + '"' : (d.minExclusive !== undefined ? ' min="' + (d.minExclusive + 0.01) + '"' : '');
            var step = d.type === 'integer' ? ' step="1"' : (d.type === 'number' ? ' step="any"' : '');
            var value = d.type === 'currency' ? ' value="CNY"' : '';
            return '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">' + esc(d.label || d.key) + ' <b style="color:#e5484d">*</b></div>'
              + '<input class="inp prPayload" data-field="' + esc(d.key) + '" data-kind="' + esc(d.type || 'text') + '" type="' + inputType + '"'
              + min + step + value + ' style="width:100%" placeholder="' + esc(d.placeholder || '') + '"></div>';
          }).join('');
          if (loadTemplate && t) c.querySelector('#prTerms').value = t.defaultTerms || '';
        }
        c.querySelector('#prType').onchange = function () { drawPromiseFields(true); };
        drawPromiseFields(true);
        c.querySelector('#prTpl').onclick = function () {
          var t = types.filter(function (x) { return x.key === c.querySelector('#prType').value; })[0];
          if (t) c.querySelector('#prTerms').value = t.defaultTerms;
        };
        c.querySelector('#prCheck').onclick = async function () {
          var q = await guard(fetchJSON('/api/promise/check_terms', 'POST', { terms: c.querySelector('#prTerms').value }), null);
          c.querySelector('#prOut').innerHTML = '<div class="card" style="margin-top:10px">'
            + (q && q.ok ? '<b style="color:#3fb950">条款可签发</b>' : '<b style="color:#e5484d">不可签发</b>')
            + (q && (q.issues || []).map(function (i) { return '<div class="muted" style="font-size:12px;margin-top:4px">· ' + esc(i.name) + '：' + esc(i.text) + '</div>'; }).join(''))
            + '</div>';
        };
        c.querySelector('#prIssue').onclick = async function () {
          var payload = {}, errs = [];
          c.querySelectorAll('.prPayload').forEach(function (inp) {
            var fieldName = inp.dataset.field, kind = inp.dataset.kind || 'text';
            var raw = String(inp.value == null ? '' : inp.value).trim();
            var label = inp.parentNode && inp.parentNode.firstElementChild ? inp.parentNode.firstElementChild.textContent.replace('*', '').trim() : fieldName;
            if (inp.validity && inp.validity.badInput || !raw) { errs.push('「' + label + '」必填且格式要正确。'); return; }
            if (kind === 'number' || kind === 'integer') {
              var n = Number(raw);
              if (!isFinite(n) || (kind === 'integer' && Math.floor(n) !== n) || n < 0) { errs.push('「' + label + '」必须是有效的非负数字。'); return; }
              if (kind === 'number' && n <= 0) { errs.push('「' + label + '」必须大于 0。'); return; }
              payload[fieldName] = n;
            } else {
              payload[fieldName] = kind === 'currency' ? raw.toUpperCase() : raw;
            }
          });
          var o = c.querySelector('#prOut');
          if (errs.length) {
            o.innerHTML = '<div class="note badbox"><b>先填齐关键约定：</b><br>' + errs.map(function (e) { return '· ' + esc(e); }).join('<br>') + '</div>';
            return;
          }
          var r = await guard(fetchJSON('/api/promise/issue', 'POST', {
            type: c.querySelector('#prType').value, subject: c.querySelector('#prSub').value,
            terms: c.querySelector('#prTerms').value, payload: payload
          }), null);
          if (!r || r.error) {
            o.innerHTML = '<div class="card" style="margin-top:10px;color:#e5484d">签发失败：'
              + esc((r && (r.message || r.error)) || 'unknown') + (r && r.issues ? '<br>' + r.issues.map(function (i) { return '· ' + esc(i.name); }).join('<br>') : '') + '</div>';
            return;
          }
          o.innerHTML = '<div class="card" style="margin-top:10px"><b>已签发 ' + esc(r.promiseNo) + '</b>'
            + '<div class="muted" style="font-size:12px;margin-top:6px">把编号给货主，对方打开 <code>/promise/' + esc(r.promiseNo) + '</code> 即可独立核签名，不需要账号。</div>'
            + '<div style="margin-top:8px"><a class="btn btn-sm btn-ghost" href="/promise/' + esc(r.promiseNo) + '" target="_blank">打开公开页</a></div></div>';
          tab = 'mine'; draw();
        };
      } else {
        var kr = await guard(fetchJSON('/api/open/v1/promise/keep_rate'), null);
        b.innerHTML = '<div class="card" style="margin-top:6px">'
          + (kr && kr.status === 'ok'
            ? '<b style="font-size:24px">' + kr.rate + '%</b>　兑现率<div class="muted" style="font-size:12px;margin-top:6px">'
              + esc(kr.summary) + '</div>'
            : '<b>样本不足</b><div class="muted" style="font-size:12px;margin-top:6px">' + esc((kr && kr.summary) || '尚未签发承诺') + '</div>')
          + '<div class="muted" style="font-size:12px;margin-top:10px">口径：兑现 ÷（兑现 + 违约）。<b>撤销数单独披露、不计入分母</b>——'
          + '否则「签 100 单违约 90 单、再把那 90 单撤掉」就能把兑现率洗成 100%。洗白能被看见，就不算洗白。</div>'
          + '<div style="margin-top:8px"><a class="btn btn-sm btn-ghost" href="/promise" target="_blank">公开兑现率榜</a></div></div>';
      }
    }

    function settleModal(no) {
      modal('判定承诺 ' + no,
        field('结论', '<select id="smRes" class="inp" style="width:100%"><option value="KEPT">已兑现</option>'
          + '<option value="BROKEN">已违约</option><option value="REVOKED">撤销</option></select>')
        + field('证据 / 理由（必填，系统会拒绝无依据的结论）',
          '<textarea id="smEv" class="inp" rows="4" style="width:100%" placeholder="如：提单 COSU123456789 已按时装船"></textarea>')
        + '<button class="btn btn-primary btn-sm" id="smOk">提交</button>', 560);
      document.getElementById('smOk').onclick = async function () {
        var r = await guard(fetchJSON('/api/promise/settle', 'POST', {
          promiseNo: no, result: document.getElementById('smRes').value,
          evidence: document.getElementById('smEv').value
        }), null);
        closeModal();
        if (r && r.error) toast('判定失败：' + r.error, true); else toast('已记录：' + (r && r.status));
        draw();
      };
    }

    draw();
  }

  // ================= 10. 目的港交付与货权 release =================
  // 第四期解决了「船开之后要收多少钱」，这一页是另一半：**谁有权决定把货交给谁**。
  // 出错的代价是全额货款。用法是客服在给货主做发货前自检时逐项过一遍。
  var REL_LEVEL = { BLOCK: ['红线', '#c0392b'], CRITICAL: ['高危', '#c0392b'], WARN: ['注意', '#b7791f'], INFO: ['提示', '#5b6b82'] };

  async function renderRelease(el) {
    var c = el || $('#content');
    var tax = await guard(fetchJSON('/api/open/v1/release/taxonomy'), null);
    var modes = (tax && tax.deliveryModes) || [];
    var pays = (tax && tax.settlements) || [];
    var cons = (tax && tax.consigneeForms) || [];
    var juris = (tax && tax.riskJurisdictions) || [];

    function head() {
      return '<div class="card"><h3 style="margin:0 0 4px">目的港交付与货权</h3>'
        + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
        + '目的港风险有两半：一半是要收多少钱（见「目的港费用」），另一半是<b>谁有权决定把货交给谁</b>。'
        + '这一半出错的代价是全额货款，且<b>只能在发货前拦</b>——事后跨国诉讼 1–3 年、执行困难。'
        + '<br><b>判定核心只有一列：交付方式是否为物权凭证。</b>不是物权凭证的任何方式，'
        + '在全款到账之前使用，都等于把货送出去再要钱。</div></div>';
    }

    function form() {
      return '<div class="card"><h3 style="margin:0 0 10px">发货前自检</h3>'
        + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">目的国</div>'
        + '<select id="rlDest" class="inp" style="width:100%">'
        + juris.map(function (j) { return '<option value="' + esc(j.key) + '">' + esc(j.name) + '</option>'; }).join('')
        + '<option value="DE">德国</option><option value="NL">荷兰</option><option value="US">美国</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">交付方式</div>'
        + '<select id="rlMode" class="inp" style="width:100%">'
        + modes.map(function (m) {
          return '<option value="' + esc(m.key) + '"' + (m.key === 'ORIGINAL' ? ' selected' : '') + '>'
            + esc(m.short) + (m.documentOfTitle ? '' : '（非物权凭证）') + '</option>';
        }).join('') + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">结算方式</div>'
        + '<select id="rlPay" class="inp" style="width:100%">'
        + pays.map(function (p) { return '<option value="' + esc(p.key) + '">' + esc(p.name) + '</option>'; }).join('')
        + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">提单收货人栏</div>'
        + '<select id="rlCon" class="inp" style="width:100%">'
        + cons.map(function (x) { return '<option value="' + esc(x.key) + '">' + esc(x.name) + '</option>'; }).join('')
        + '</select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">贸易条款</div>'
        + '<select id="rlTerm" class="inp" style="width:100%"><option value="">未指定</option>'
        + ['FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'EXW'].map(function (t) { return '<option>' + t + '</option>'; }).join('')
        + '</select></div>'
        + '<div style="display:flex;align-items:flex-end;font-size:13px">'
        + '<label><input type="checkbox" id="rlNom"> 买方指定货代（FOB 高危）</label></div></div>'
        + '<div style="display:flex;gap:8px;margin:12px 0">'
        + '<button class="btn btn-primary btn-sm" id="rlRun">检查</button>'
        + '<a class="btn btn-sm btn-ghost" href="/release" target="_blank">对外页（免登录）</a></div>'
        + '<div id="rlOut"></div></div>';
    }

    function render(r) {
      if (!r || r.error) return '<div class="muted" style="font-size:13px">检查失败：' + esc((r && r.error) || '未知错误') + '</div>';
      var rows = (r.risks || []).map(function (x) {
        var lv = REL_LEVEL[x.level] || ['提示', '#5b6b82'];
        return '<tr><td><b style="color:' + lv[1] + '">' + lv[0] + '</b></td>'
          + '<td><b>' + esc(x.name) + '</b><div class="muted" style="font-size:12px">' + esc(x.why) + '</div></td>'
          + '<td style="font-size:13px">' + esc(x.action) + '</td></tr>';
      }).join('') || '<tr><td colspan="3" class="muted">没有命中风险规则。</td></tr>';
      var lic = ((r.license && r.license.checks) || []).map(function (x) {
        return '<tr><td><b>' + esc(x.country) + '</b></td><td style="font-size:13px">' + esc(x.howToVerify) + '</td>'
          + '<td style="font-size:13px">' + (x.bonds || []).map(function (b) {
            return esc(b.name) + '：' + (b.amountUsd ? 'USD ' + b.amountUsd.toLocaleString('en-US') : 'CNY ' + b.amountCny.toLocaleString('en-US'));
          }).join('<br>') + '</td></tr>';
      }).join('') || '<tr><td colspan="3" class="muted">该航线未纳入核验库（现仅覆盖美国 FMC OTI 与中国无船承运提单登记）。</td></tr>';
      return '<div class="note" style="margin:10px 0"><b>' + esc(r.summary) + '</b></div>'
        + '<table><thead><tr><th style="width:60px">级别</th><th>风险</th><th>怎么办</th></tr></thead><tbody>' + rows + '</tbody></table>'
        + '<h4 style="margin:14px 0 6px">必做</h4><div class="muted" style="font-size:13px">'
        + (r.mustDo || []).map(function (m) { return '· ' + esc(m); }).join('<br>') + '</div>'
        + '<h4 style="margin:14px 0 6px">绝不能做</h4><div class="muted" style="font-size:13px;color:#c0392b">'
        + (r.neverDo || []).map(function (m) { return '· ' + esc(m); }).join('<br>') + '</div>'
        + '<h4 style="margin:14px 0 6px">资质核验（免费公开）</h4>'
        + '<table><thead><tr><th style="width:60px">国家</th><th>怎么查</th><th style="width:200px">保证金</th></tr></thead><tbody>' + lic + '</tbody></table>'
        + '<div class="muted" style="font-size:12px;margin-top:8px">' + esc(r.note) + '</div>';
    }

    c.innerHTML = head() + form();
    $('#rlRun').onclick = async function () {
      $('#rlOut').innerHTML = '<div class="muted" style="font-size:13px">检查中…</div>';
      var body = {
        destCountry: $('#rlDest').value,
        deliveryMode: $('#rlMode').value,
        settlement: $('#rlPay').value,
        consigneeForm: $('#rlCon').value,
        tradeTerm: $('#rlTerm').value || undefined,
        buyerNominated: $('#rlNom').checked,
        originCountry: 'CN'
      };
      var r = await guard(fetchJSON('/api/open/v1/release/checklist', 'POST', body), null);
      $('#rlOut').innerHTML = render(r);
    };
  }

  // ================= 10.5 订舱履约异常 disruption =================
  // 货代日常最痛的不是报价算错，是柜子没上船。这一页给客服两件事：
  // ① 甩柜发生当下立刻能答「谁的责任、走哪条路、什么时候过期」；
  // ② 改配改港改单之前先看时点成本，别拖到开船后才发现贵了 5–10 倍。
  async function renderDisruption(el) {
    var c = el || $('#content');
    var tab = 'roll';
    var tax = await guard(fetchJSON('/api/open/v1/disruption/taxonomy'), null);
    var causes = (tax && tax.causes) || [];
    var rels = (tax && tax.contractRelations) || [];
    var stages = (tax && tax.stages) || [];
    var items = (tax && tax.changeItems) || [];

    function head() {
      return '<div class="card"><h3 style="margin:0 0 4px">甩柜与订舱变更</h3>'
        + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
        + '船公司常态放出 <b>110%–150%</b> 的舱位，超出的必然被甩，而<b>被甩的顺序不是随机的</b>——'
        + '利润率低、没有约价关系、单证有瑕疵、进场晚的先被甩。'
        + '<br>甩柜发生当下的三个问题：<b>谁的责任、走哪条路、什么时候过期</b>。'
        + '第二条最常被答错——已进港且已放行的非危险品柜可以走「漏装」，不必二次报关，'
        + '约 90% 的常规甩柜适用，但大多数人直接走了最贵的退关重报。'
        + '<br><b>时效一年，自「应当交付之日」起算，不是从发现被甩那天起算</b>——这是唯一错过就归零的东西。</div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">'
        + '<button class="btn btn-sm dsTab btn-primary" data-t="roll">甩柜定责</button>'
        + '<button class="btn btn-sm dsTab" data-t="cost">变更费用</button>'
        + '<button class="btn btn-sm dsTab" data-t="risk">风险自评</button>'
        + '<a class="btn btn-sm btn-ghost" href="/disruption" target="_blank">对外页（免登录）</a>'
        + '</div><div id="dsBody"></div></div>';
    }

    function rollBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px">'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">甩柜原因</div>'
        + '<select id="dsCause" class="inp" style="width:100%">'
        + causes.map(function (x) {
          var lv = x.liable === 'CARRIER' ? '船公司' : (x.liable === 'SHIPPER' ? '托运人' : '法定免责');
          return '<option value="' + esc(x.id) + '">' + esc(x.name) + '（' + lv + '）</option>';
        }).join('') + '</select></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="dsGated" checked> 已进港</label></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="dsCleared" checked> 已报关放行</label></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="dsDG"> 危险品</label></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="dsDep"> 船已离港</label></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">距开船小时数</div>'
        + '<input id="dsHours" class="inp" style="width:100%" placeholder="如 5"></div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">订舱路径</div>'
        + '<select id="dsRel" class="inp" style="width:100%">'
        + rels.map(function (r) { return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>'; }).join('')
        + '</select></div></div>'
        + '<div style="margin:12px 0"><button class="btn btn-primary btn-sm" id="dsRun">判定</button></div>'
        + '<div id="dsOut"></div>';
    }

    function costBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px">'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">操作节点</div>'
        + '<select id="dsStage" class="inp" style="width:100%">'
        + stages.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>'; }).join('')
        + '</select></div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">变更项</div>'
        + items.map(function (i) {
          return '<label style="display:inline-block;margin-right:14px;font-size:13px">'
            + '<input type="checkbox" class="dsCh" value="' + esc(i.id) + '"> ' + esc(i.name) + '</label>';
        }).join('') + '</div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">季节</div>'
        + '<select id="dsSeason" class="inp" style="width:100%"><option value="NORMAL">淡季</option><option value="PEAK">旺季</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">海运费 USD</div>'
        + '<input id="dsFreight" class="inp" style="width:100%" placeholder="如 2000"></div></div>'
        + '<div style="margin:12px 0"><button class="btn btn-primary btn-sm" id="dsCost">估算</button></div>'
        + '<div id="dsOut"></div>';
    }

    function riskBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">季节</div>'
        + '<select id="rsSeason" class="inp" style="width:100%"><option value="NORMAL">淡季</option><option value="PEAK">旺季</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">运价类型</div>'
        + '<select id="rsRate" class="inp" style="width:100%"><option value="CONTRACT">约价</option><option value="SPOT">即期</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">航线</div>'
        + '<select id="rsLane" class="inp" style="width:100%"><option value="OTHER">其他</option><option value="US">美线</option><option value="EU">欧线</option></select></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">进场安排</div>'
        + '<select id="rsGate" class="inp" style="width:100%"><option value="EARLY">早进场</option><option value="LATE">晚进场</option></select></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="rsDocs" checked> 单证已备妥</label></div>'
        + '<div style="font-size:13px"><label><input type="checkbox" id="rsDG"> 危险品</label></div></div>'
        + '<div style="margin:12px 0"><button class="btn btn-primary btn-sm" id="rsRun">评估</button></div>'
        + '<div id="dsOut"></div>';
    }

    function renderRoll(r) {
      if (!r || r.error) return '<div class="muted" style="font-size:13px">判定失败：' + esc((r && r.error) || '未知错误') + '</div>';
      var LV = { CARRIER: '船公司', SHIPPER: '托运人一方', NONE: '法定免责' };
      var rem = (r.remedies || []).map(function (x) {
        var tag = x.feasible ? (r.recommended && x.id === r.recommended.id ? '建议' : '可行') : '不可行';
        var color = x.feasible ? (tag === '建议' ? '#1e9e6a' : '#5b6b82') : '#c0392b';
        return '<tr><td><b style="color:' + color + '">' + tag + '</b></td>'
          + '<td><b>' + esc(x.name) + '</b><div class="muted" style="font-size:12px">' + esc(x.why) + '</div></td>'
          + '<td style="font-size:13px">' + esc(x.cost) + '</td>'
          + '<td style="font-size:13px">' + (x.blockedBy && x.blockedBy.length
            ? x.blockedBy.map(function (b) { return '· ' + esc(b); }).join('<br>')
            : esc(x.note || '')) + '</td></tr>';
      }).join('');
      var cl = (r.claim && r.claim.claimable || []).map(function (x) {
        return '<tr><td><b>' + esc(x.item) + '</b></td><td style="font-size:13px">' + esc(x.ask) + '</td>'
          + '<td style="font-size:13px">' + esc(x.strength) + '</td></tr>';
      }).join('') || '<tr><td colspan="3" class="muted">本情形下无可主张的赔偿项。</td></tr>';
      return '<div class="note" style="margin:10px 0"><b>' + esc(r.summary) + '</b></div>'
        + '<h4 style="margin:14px 0 6px">补救路径（排序即推荐顺序）</h4>'
        + '<table><thead><tr><th style="width:60px">状态</th><th>路径</th><th style="width:22%">成本</th><th style="width:28%">说明 / 不可行原因</th></tr></thead><tbody>' + rem + '</tbody></table>'
        + '<h4 style="margin:14px 0 6px">能主张什么</h4>'
        + '<table><thead><tr><th style="width:30%">项目</th><th>主张</th><th style="width:22%">力度</th></tr></thead><tbody>' + cl + '</tbody></table>'
        + '<h4 style="margin:14px 0 6px">不能主张什么</h4>'
        + '<div class="muted" style="font-size:13px;color:#c0392b">'
        + ((r.claim && r.claim.neverPayable) || []).map(function (x) {
          return '· <b>' + esc(x.item) + '</b>：' + esc(x.why);
        }).join('<br>') + '</div>'
        + (r.contractRelation
          ? '<h4 style="margin:14px 0 6px">找谁索赔</h4><div class="muted" style="font-size:13px">'
            + '<b>' + esc(r.contractRelation.name) + '</b><br>' + esc(r.contractRelation.conclusion)
            + '<br>' + esc(r.contractRelation.leverage) + '</div>'
          : '')
        + (r.deadlineNote
          ? '<h4 style="margin:14px 0 6px">关于「明确约定的期限」</h4>'
            + '<div class="muted" style="font-size:13px">' + esc(r.deadlineNote) + '</div>'
          : '')
        + '<h4 style="margin:14px 0 6px">时效</h4>'
        + '<div class="muted" style="font-size:13px;color:#c0392b"><b>' + esc(r.limitation.period) + '</b>，'
        + esc(r.limitation.from) + '（' + esc(r.limitation.article) + '）。追偿只有 ' + esc(r.limitation.recourse) + '。</div>';
    }

    function renderCost(r) {
      if (!r || r.error) return '<div class="muted" style="font-size:13px">估算失败：' + esc((r && r.error) || '未知错误') + '</div>';
      var rows = (r.items || []).map(function (i) {
        return '<tr><td><b>' + esc(i.name) + '</b></td><td>' + esc(i.unit) + '</td>'
          + '<td>' + (i.low === i.high ? esc(String(i.low)) : esc(i.low + '–' + i.high)) + '</td>'
          + '<td style="font-size:13px">' + esc(i.note) + '</td></tr>';
      }).join('') || '<tr><td colspan="4" class="muted">未识别到有效的变更项。</td></tr>';
      return '<div class="note" style="margin:10px 0"><b>' + esc(r.summary) + '</b></div>'
        + '<table><thead><tr><th>变更项</th><th>计价</th><th style="width:14%">金额</th><th>说明</th></tr></thead><tbody>' + rows + '</tbody></table>'
        + (r.crossCurrencyNote ? '<div class="muted" style="font-size:13px;color:#c0392b;margin-top:8px">' + esc(r.crossCurrencyNote) + '</div>' : '')
        + (r.seasonEstimate ? '<h4 style="margin:14px 0 6px">另一口径：按运费比例</h4><div class="muted" style="font-size:13px">'
          + esc(r.seasonEstimate.season) + '：USD ' + r.seasonEstimate.low + '–' + r.seasonEstimate.high + ' '
          + esc(r.seasonEstimate.unit) + '</div>' : '');
    }

    function renderRisk(r) {
      if (!r || r.error) return '<div class="muted" style="font-size:13px">评估失败：' + esc((r && r.error) || '未知错误') + '</div>';
      var COL = { HIGH: '#c0392b', MEDIUM: '#d68910', LOW: '#1e9e6a' };
      var TXT = { HIGH: '高', MEDIUM: '中', LOW: '低' };
      var rows = (r.triggers || []).map(function (t) {
        return '<tr><td><b>' + esc(t.name) + '</b></td><td>' + esc(String(t.weight)) + '</td>'
          + '<td style="font-size:13px">' + esc(t.mitigation) + '</td></tr>';
      }).join('') || '<tr><td colspan="3" class="muted">当前条件下未触发风险因子。</td></tr>';
      return '<div class="note" style="margin:10px 0">甩柜风险档位：<b style="color:' + (COL[r.level] || '#5b6b82') + '">'
        + (TXT[r.level] || r.level) + '</b>（触发 ' + (r.triggers || []).length + ' 项因子，权重合计 ' + r.score + '）</div>'
        + '<table><thead><tr><th style="width:26%">触发因子</th><th style="width:60px">权重</th><th>现在还能做什么</th></tr></thead><tbody>' + rows + '</tbody></table>'
        + '<div class="muted" style="font-size:12px;margin-top:8px">' + esc(r.note) + '</div>';
    }

    function draw() {
      var b = $('#dsBody');
      if (tab === 'roll') {
        b.innerHTML = rollBody();
        $('#dsRun').onclick = async function () {
          $('#dsOut').innerHTML = '<div class="muted" style="font-size:13px">判定中…</div>';
          var h = $('#dsHours').value;
          var body = {
            cause: $('#dsCause').value,
            gated: $('#dsGated').checked,
            customsCleared: $('#dsCleared').checked,
            isDG: $('#dsDG').checked,
            vesselDeparted: $('#dsDep').checked,
            hoursToEtd: h === '' ? undefined : Number(h),
            contractRelation: $('#dsRel').value
          };
          var r = await guard(fetchJSON('/api/open/v1/disruption/roll_check', 'POST', body), null);
          $('#dsOut').innerHTML = renderRoll(r);
        };
      } else if (tab === 'cost') {
        b.innerHTML = costBody();
        $('#dsCost').onclick = async function () {
          $('#dsOut').innerHTML = '<div class="muted" style="font-size:13px">估算中…</div>';
          var ch = Array.prototype.slice.call(document.querySelectorAll('.dsCh:checked')).map(function (x) { return x.value; });
          var f = $('#dsFreight').value;
          var body = {
            stage: $('#dsStage').value, changes: ch, season: $('#dsSeason').value,
            freightUsd: f === '' ? undefined : Number(f)
          };
          var r = await guard(fetchJSON('/api/open/v1/disruption/change_cost', 'POST', body), null);
          $('#dsOut').innerHTML = renderCost(r);
        };
      } else {
        b.innerHTML = riskBody();
        $('#rsRun').onclick = async function () {
          $('#dsOut').innerHTML = '<div class="muted" style="font-size:13px">评估中…</div>';
          var q = '/api/open/v1/disruption/roll_risk?season=' + $('#rsSeason').value
            + '&rate=' + $('#rsRate').value + '&lane=' + $('#rsLane').value
            + '&gate=' + $('#rsGate').value + '&docs=' + ($('#rsDocs').checked ? 1 : 0)
            + '&dg=' + ($('#rsDG').checked ? 1 : 0);
          var r = await guard(fetchJSON(q), null);
          $('#dsOut').innerHTML = renderRisk(r);
        };
      }
      Array.prototype.slice.call(document.querySelectorAll('.dsTab')).forEach(function (btn) {
        btn.onclick = function () {
          tab = btn.getAttribute('data-t');
          Array.prototype.slice.call(document.querySelectorAll('.dsTab')).forEach(function (x) {
            x.classList.remove('btn-primary');
          });
          btn.classList.add('btn-primary');
          draw();
        };
      });
    }

    c.innerHTML = head();
    draw();
  }

  // ================= 11. 海外代理网络 agentnet =================
  // 全网唯一全文档空白的环节。找海外代理今天靠展会、熟人和会员名录，评估靠打听。
  // 这一页让货代能登记代理、记合作留痕，并核一遍代理自报的费率经不经得起市场区间对照。
  async function renderAgentnet(el) {
    var c = el || $('#content');
    var tab = 'list';
    var facts = await guard(fetchJSON('/api/open/v1/agentnet/facts'), null);
    var services = (facts && facts.services) || [];
    var licTypes = (facts && facts.licenseTypes) || [];

    function head() {
      return '<div class="card"><h3 style="margin:0 0 4px">海外代理网络</h3>'
        + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
        + '把「有哪些代理」搬上网是黄页，通用 agent 几小时就能复制。值钱的是另外三件事：'
        + '<b>① 自报费率必须与市场区间对照</b>；<b>② 价值来自合作留痕不是档案</b>；'
        + '<b>③ 不给评分、不排名</b>——可信度取决于独立来源数，不是记录条数。'
        + '<br>留痕必须带提单号，同一（代理 + 提单号）只能记一次；样本不足 '
        + ((facts && facts.minSample) || 3) + ' 条不给汇总率。</div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">'
        + '<button class="btn btn-sm agTab' + (tab === 'list' ? ' btn-primary' : '') + '" data-t="list">名录</button>'
        + '<button class="btn btn-sm agTab' + (tab === 'add' ? ' btn-primary' : '') + '" data-t="add">登记代理</button>'
        + '<button class="btn btn-sm agTab' + (tab === 'deal' ? ' btn-primary' : '') + '" data-t="deal">记合作留痕</button>'
        + '</div><div id="agBody"></div></div>';
    }

    async function listBody() {
      var r = await guard(fetchJSON('/api/open/v1/agents'), { agents: [], total: 0 });
      var rows = (r.agents || []).map(function (a) {
        return '<tr><td><b>' + esc(a.name) + '</b><div class="muted" style="font-size:12px">'
          + esc((a.ports || []).join(' / ')) + '</div></td>'
          + '<td>' + esc(a.country || '') + '</td>'
          + '<td style="font-size:13px">' + esc((a.services || []).map(function (s) { return s.name; }).join('、') || '—') + '</td>'
          + '<td class="num">' + (a.hasRateQuote ? '<span class="pill pill-g">已自报</span>' : '<span class="pill pill-n">未报</span>') + '</td>'
          + '<td class="num">' + (a.dealCount || 0) + '</td>'
          + '<td><button class="btn btn-sm btn-ghost agView" data-id="' + esc(a.id) + '">详情</button></td></tr>';
      }).join('') || '<tr><td colspan="6" class="muted">还没有代理被登记。这里刻意留空——编一份好看的名录，比空着更糟。</td></tr>';
      return '<table><thead><tr><th>代理</th><th>国家</th><th>服务</th><th class="num">费率自报</th><th class="num">合作记录</th><th></th></tr></thead><tbody>'
        + rows + '</tbody></table><div id="agDetail"></div>';
    }

    function addBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px">'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">代理名称</div>'
        + '<input id="agName" class="inp" style="width:100%" placeholder="Rotterdam Cargo BV"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">国家 ISO2</div>'
        + '<input id="agCountry" class="inp" style="width:100%" placeholder="NL" maxlength="2"></div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">覆盖港（逗号分隔，如 NLRTM,DEHAM）</div>'
        + '<input id="agPorts" class="inp" style="width:100%"></div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">服务范围</div>'
        + services.map(function (s) {
          return '<label style="margin-right:12px;font-size:13px"><input type="checkbox" class="agSvc" value="' + esc(s.key) + '"> ' + esc(s.name) + '</label>';
        }).join('') + '</div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">登记资质</div>'
        + licTypes.map(function (l) {
          return '<label style="margin-right:12px;font-size:13px"><input type="checkbox" class="agLic" value="' + esc(l.key) + '"> ' + esc(l.name) + '</label>';
        }).join('') + '</div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">自报 DTHC（USD，选填——报了就会被拿去跟市场区间对照）</div>'
        + '<input id="agDthcL" class="inp" placeholder="低" style="width:90px"> — <input id="agDthcH" class="inp" placeholder="高" style="width:90px"></div>'
        + '<div style="grid-column:1/-1"><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">联系方式（仅自己可见，不对匿名访客公开）</div>'
        + '<input id="agContact" class="inp" style="width:100%"></div></div>'
        + '<div style="margin:12px 0"><button class="btn btn-primary btn-sm" id="agSave">登记</button></div>'
        + '<div id="agAddOut"></div>';
    }

    function dealBody() {
      return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px">'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">代理 ID</div>'
        + '<input id="agDealId" class="inp" style="width:100%" placeholder="ag_xxxx"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">提单号（必填，可核对）</div>'
        + '<input id="agBl" class="inp" style="width:100%" placeholder="COSU1234567"></div>'
        + '<div><div style="font-size:12px;color:var(--muted,#8b97ad);margin-bottom:3px">放货天数</div>'
        + '<input id="agDays" class="inp" style="width:100%" type="number" min="0"></div>'
        + '<div style="grid-column:1/-1;font-size:13px;display:flex;gap:16px;flex-wrap:wrap">'
        + '<label><input type="checkbox" id="agDocs"> 单证一次通过</label>'
        + '<label><input type="checkbox" id="agFee"> 实际费用与申报一致</label>'
        + '<label><input type="checkbox" id="agDispute"> 发生了争议</label></div></div>'
        + '<div style="margin:12px 0"><button class="btn btn-primary btn-sm" id="agDealSave">记录</button></div>'
        + '<div id="agDealOut"></div>'
        + '<div class="muted" style="font-size:12px;margin-top:10px">'
        + '留痕字段只允许事实（天数 / 是否），不允许自由评分——评分会被刷，事实不会。</div>';
    }

    async function draw() {
      var b = $('#agBody');
      if (tab === 'list') {
        b.innerHTML = '<div class="muted" style="font-size:13px">加载中…</div>';
        b.innerHTML = await listBody();
        b.querySelectorAll('.agView').forEach(function (btn) {
          btn.onclick = async function () {
            var id = btn.dataset.id;
            var sc = await guard(fetchJSON('/api/open/v1/agents/' + encodeURIComponent(id) + '/score'), null);
            var rv = await guard(fetchJSON('/api/open/v1/agents/' + encodeURIComponent(id) + '/rate_review'), null);
            var rows = ((rv && rv.findings) || []).map(function (f) {
              return '<tr><td>' + esc(f.name || f.key) + '</td><td>' + f.quotedLow + '–' + f.quotedHigh + '</td>'
                + '<td class="muted">' + (f.marketLow != null ? f.marketLow + '–' + f.marketHigh : '—') + '</td>'
                + '<td>' + esc(f.level) + '</td><td style="font-size:13px">' + esc(f.text) + '</td></tr>';
            }).join('') || '<tr><td colspan="5" class="muted">未自报费率或该港未纳入基准。</td></tr>';
            $('#agDetail').innerHTML = '<h4 style="margin:14px 0 6px">合作记录汇总</h4>'
              + '<div class="note">' + esc((sc && sc.summary) || '—') + '</div>'
              + '<div class="muted" style="font-size:12px">独立来源数 ' + ((sc && sc.independentPartners) || 0)
              + '（10 单来自同一家，不如 3 单来自 3 家）</div>'
              + '<h4 style="margin:14px 0 6px">自报费率 × 市场区间对照</h4>'
              + '<table><thead><tr><th>费用项</th><th>自报</th><th>市场区间</th><th>判定</th><th>说明</th></tr></thead><tbody>' + rows + '</tbody></table>';
          };
        });
      } else if (tab === 'add') {
        b.innerHTML = addBody();
        $('#agSave').onclick = async function () {
          var body = {
            name: $('#agName').value, country: $('#agCountry').value,
            ports: ($('#agPorts').value || '').split(',').map(function (s) { return s.trim().toUpperCase(); }).filter(Boolean),
            services: Array.prototype.map.call(document.querySelectorAll('.agSvc:checked'), function (x) { return x.value; }),
            licenses: Array.prototype.map.call(document.querySelectorAll('.agLic:checked'), function (x) { return x.value; }),
            contact: $('#agContact').value
          };
          var l = Number($('#agDthcL').value), h = Number($('#agDthcH').value);
          if (isFinite(l) && isFinite(h) && h >= l) body.rateQuote = { DTHC: { low: l, high: h } };
          var r = await guard(fetchJSON('/api/agentnet/agents', 'POST', body), null);
          $('#agAddOut').innerHTML = r && r.id
            ? '<div class="note">已登记：' + esc(r.name) + '（' + esc(r.id) + '）</div>'
            : '<div class="note" style="color:#c0392b">登记失败：' + esc((r && r.error) || '未知错误') + '</div>';
        };
      } else {
        b.innerHTML = dealBody();
        $('#agDealSave').onclick = async function () {
          var r = await guard(fetchJSON('/api/agentnet/deals', 'POST', {
            agentId: $('#agDealId').value, blNo: $('#agBl').value,
            releaseDays: $('#agDays').value === '' ? undefined : Number($('#agDays').value),
            docsFirstPass: $('#agDocs').checked, feeMatchedQuote: $('#agFee').checked, dispute: $('#agDispute').checked
          }), null);
          $('#agDealOut').innerHTML = r && r.id
            ? '<div class="note">已记录：提单 ' + esc(r.blNo) + '</div>'
            : '<div class="note" style="color:#c0392b">记录失败：' + esc((r && r.error) || '未知错误') + '</div>';
        };
      }
    }

    c.innerHTML = head();
    c.querySelectorAll('.agTab').forEach(function (b2) {
      b2.onclick = function () { tab = b2.dataset.t; c.querySelectorAll('.agTab').forEach(function (x) { x.className = 'btn btn-sm agTab'; }); b2.className = 'btn btn-sm agTab btn-primary'; draw(); };
    });
    draw();
  }

  // ================= 侧栏入口注入 =================
  // 【2026-10-27 导航精简】用户明确要求：左侧导航项目太多太乱，凡属于「具体订单流程」的功能
  // 一律收进订单流程节点，不再占左侧一栏。
  //   已收编进流程节点的：目的港费用 / 交付与货权 / 救急工单 / 车队档期 / 甩柜与变更 / 承诺与兑现 / 执行链
  //   已并入其它页面的：垫资红线 → 财务管理；白牌站 / 子账户 → 左下角 ⚙️ 设置
  //   工作台级情报：港口情报 → 工作台快捷卡
  // 页面本身仍保留（hash 可达、节点内嵌可用），只是不再作为左侧独立导航项。
  // 【2026-10-29】原 `var NAV_DEF = []` 已删除：空数组且从未被 injectNav 读取，
  // 只是把"侧栏可以注入"这个已经废弃的设计意图留在源码里。

  // ================= 工具箱入口 =================
  // 为什么需要这一段：下面这 10 个能力页早就注册进了 __CAP_PAGES（也就是说
  // 手动敲 `#/pulse`、`#/promise` 这类 hash 是能打开的），但侧栏和顶部菜单里
  // **没有任何一个入口指向它们**。结果就是"agent 看得见、人看不见"这个问题
  // 到今天还留着一半——功能存在，但一个正常用户永远点不到，等于不存在。
  //
  // 处理办法：不往侧栏继续塞第 8、第 9 个图标项（那会让导航越来越长，违背"简洁"），
  // 而是收进顶部一个「工具箱」下拉里。侧栏保持 7 项不变，工具照样一点就到。
  // mod 字段 = 打开这个工具所需的权限。**刻意复用既有模块键、不新增键**：
  // 新增键要前后端 ALL_MODULES 同步维护，一旦漏改就会出现「前端能勾、后端不认」。
  //   · mod: null      → 纯工具，对所有登录角色开放（同 HS 归类助手的定位）
  //   · mod: 'finance'  → 垫资红线暴露的是客户授信与资金敞口，属财务口径
  //   · mod: 'customers'→ 海外代理是渠道资源，属客户/渠道口径
  //   · mainOnly: true  → 白牌站是转售给同行的定价策略，只给主账户/平台管理员
  // group 字段（2026-10-31 增补）：工具箱下拉里按业务语义分组，避免 10 个工具平铺一屏扫不完。
  //   分组不是新权限维度——canSeeTool 仍按 mod / mainOnly 判可见性，分组只在渲染层聚合。
  var TOOLBOX = [
    { key: 'compare', title: '多家比价', hint: '把不同口径的报价拉到同一把尺子', mod: null, group: '比价·风控' },
    { key: 'coload', title: '拼舱分摊', hint: '几家凑一箱，各自摊多少', mod: null, group: '比价·风控' },
    { key: 'credit', title: '垫资红线', hint: '货代唯一会突然死掉的原因', mod: 'finance', group: '比价·风控' },
    { key: 'promise', title: '承诺与兑现', hint: '签发可验证承诺，累积兑现率', mod: null, group: '比价·风控' },
    { key: 'chain', title: '执行链', hint: '这票货经过哪几双手，每环附哈希', mod: null, group: '协同·存证' },
    { key: 'notary', title: '单证存证', hint: '把单证内容哈希存证，对外出示可独立核验', mod: 'documents', group: '协同·存证' },
    { key: 'pulse', title: '港口情报', hint: '闸口拥堵 / 堆场空箱 / 查验排队', mod: null, group: '情报·渠道' },
    { key: 'capacity', title: '车队档期', hint: '按日期找车、发布自有档期', mod: null, group: '情报·渠道' },
    // 2026-11-30：海外代理网络从工具箱迁至顶部「企业资源」下拉——它是渠道资源，不是日常工具。
    // renderAgentnet / __CAP_PAGES 注册 / 到港节点折叠（arrive）全部保留，只是不再出现在工具箱。
    // 需求雷达已并入「客户开发」模块（作为该页 Tab），不再单独出现在工具箱。
    // 渲染函数仍保留在 __CAP_PAGES / __CAP_MOUNT，hash 直达与节点内嵌不受影响。
    { key: 'whitelabel', title: '白牌站', hint: '卖给同行的入场券', mainOnly: true, group: '情报·渠道' },
    // 回收站刻意 mod: null 全员可见：每个人只看得到自己权限范围内的记录（后端按实体逐个判权限），
    // 但恰恰是新手最容易误删，不能让权限把它藏起来。
    { key: 'trash', title: '回收站', hint: '删掉的订单/账单/单证都能一键还原', mod: null, group: '数据维护' },
    // 任务中心准入（2026-12-09 产品决策「除套餐/积分外功能一致」）：read+create+审批+执行
    // 全部放宽为 adminOnly（公司主账户或平台管理员），与前端 mainOnly 口径一致；
    // 严格模式（仅平台管理员）可设环境变量 AGENT_STRICT_ADMIN=1 收回。
    { key: 'agentops', title: 'Agent 任务中心', hint: '任务状态、人工审批闸门与对外动作台账', mainOnly: true, group: '数据维护' },
    // 数字员工（2026-12-09）：岗位工作流一键启动 → 引擎自动逐步推进 → 只有
    // 「对外动作待放行」或「步骤失败」才停下来找人。与 Agent 任务中心同权限口径。
    // 2026-12-10 用户要求：入口移到「工作台」首屏快捷卡（tile），不再出现在工具箱，
    // 避免同一功能两处入口造成认知重复。__CAP_PAGES.dstaff 仍保留，hash 直达照常可用。
  ];
  function canSeeTool(t) {
    // 宿主函数由 index.html 提供；外挂脚本拿不到时按「不拦截」降级，避免整块工具箱消失
    if (t.platformOnly) return typeof isPlatformAdmin === 'function' ? isPlatformAdmin() : true;
    if (t.mainOnly) return typeof isCompanyAdmin === 'function' ? isCompanyAdmin() : true;
    if (!t.mod) return true;
    return typeof canSeeModule === 'function' ? canSeeModule(t.mod) : true;
  }
  // 工具箱分组渲染（2026-10-31）：按 group 聚合并输出组标题，组标题非 .ud-item 不影响权限收敛与点击绑定
  function groupToolbox() {
    var visible = TOOLBOX.filter(canSeeTool);
    // 2026-12-14：按一人货代使用频率重排——常用在前，低频沉底。
    // 高频：回收站（误删高频）、比价、港口情报、车队档期；低频：存证/承诺/白牌/任务中心。
    var FREQ = { trash: 0, compare: 1, pulse: 2, capacity: 3, chain: 4, coload: 5,
      credit: 6, notary: 7, promise: 8, whitelabel: 9, agentops: 10 };
    visible = visible.slice().sort(function (a, b) { return (FREQ[a.key] == null ? 99 : FREQ[a.key]) - (FREQ[b.key] == null ? 99 : FREQ[b.key]); });
    var groups = [];
    visible.forEach(function (t) {
      var g = t.group || '其他工具';
      var found = groups.filter(function (x) { return x.name === g; })[0];
      if (!found) { found = { name: g, items: [] }; groups.push(found); }
      found.items.push(t);
    });
    return groups.map(function (g) {
      return '<div class="ud-grp" style="padding:5px 14px 3px;font-size:11px;color:#8b97ad;font-weight:600;letter-spacing:.5px">' + esc(g.name) + '</div>'
        + g.items.map(function (t) {
            return '<div class="ud-item" data-route="' + t.key + '" title="' + esc(t.hint) + '">' + esc(t.title) + '</div>';
          }).join('');
    }).join('');
  }
  /* P1-A 权限就绪后重绘工具箱：工具箱在 DOMContentLoaded 就注入了，那时 /accounts/me（mePerm）
     还没回来，canSeeTool 按「未就绪」口径算 —— 主账户（role=FORWARDER+isMain，非 ADMIN）的
     mainOnly 工具（白牌站/Agent 任务中心）会被 isCompanyAdmin() 误判隐藏；子账户则因 canSeeModule
     「未就绪不拦截」而看到 finance/customers/documents 等越权入口。
     宿主在 showApp() 拿到 /accounts/me 后调用本函数，用当前 mePerm() 重算 #dropTools 菜单内容，
     让最终可见性与真实权限一致。菜单外壳与触发器已在 injectToolbox 建好，这里只换内部项并重新绑定点击。 */
  function refreshToolbox() {
    var menu = document.querySelector('#dropTools .topdrop-menu');
    if (!menu) return;                       // 工具箱尚未注入（极端时序）则跳过，不报错
    menu.innerHTML = groupToolbox();
    menu.querySelectorAll('.ud-item').forEach(function (it) {
      it.onclick = function (e) {
        e.stopPropagation();
        menu.classList.remove('open');
        if (it.dataset.route) location.hash = '#/' + it.dataset.route;
      };
    });
  }
  window.__refreshToolbox = refreshToolbox;
  function injectToolbox() {
    var actions = document.querySelector('.top-actions');
    if (!actions || document.getElementById('dropTools')) return;

    var dd = document.createElement('div');
    dd.className = 'topdrop';
    dd.id = 'dropTools';
    dd.innerHTML = '<button class="topdrop-trigger" type="button">工具箱<span class="caret">▾</span></button>'
      + '<div class="topdrop-menu">'
      + groupToolbox()
      + '</div>';
    // 插到「企业资源」之前：工具是日常高频动作，不该埋在三个下拉最后面
    var first = actions.querySelector('.topdrop');
    if (first) actions.insertBefore(dd, first); else actions.appendChild(dd);

    // 顶部下拉的点击处理在 index.html 里是**初始化时直接绑定**的（不是事件委托），
    // 所以动态插入的这一组必须自己绑，否则点了没反应。
    var trig = dd.querySelector('.topdrop-trigger'), menu = dd.querySelector('.topdrop-menu');
    function closeAll() {
      // 2026-11-05：左下角 ⚙️ 设置（.side-set-menu）也是下拉，必须一起关，
      // 否则「先点 ⚙️ 再点工具箱」会出现两个菜单同时开着。
      Array.prototype.forEach.call(document.querySelectorAll('.topdrop-menu, .user-drop, .side-set-menu'), function (m) { m.classList.remove('open'); });
    }
    trig.onclick = function (e) {
      e.stopPropagation();
      closeAll();
      menu.classList.toggle('open');
    };
    menu.querySelectorAll('.ud-item').forEach(function (it) {
      it.onclick = function (e) {
        e.stopPropagation();
        menu.classList.remove('open');
        if (it.dataset.route) location.hash = '#/' + it.dataset.route;
      };
    });
    document.addEventListener('click', function (e) {
      // 点左下角设置区内不误关自己的菜单（与宿主 setupTopDrops 的判定口径一致）
      if (!e.target.closest('.topdrop') && !e.target.closest('.user-menu') && !e.target.closest('.side-set')) closeAll();
    });
  }

  function injectNav() {
    // 先注入工具箱，再让宿主统一收敛侧栏与其它下拉。
    //
    // 关于顺序，这里踩过一次坑，记下来免得有人再改回去：
    // 宿主 applyNavPermissions 会扫描 .topdrop .ud-item[data-route]。工具箱是新插入的 DOM，
    // 所以「先收敛、后注入」= 工具箱完全逃脱过滤（子账户看得到未授权模块）；
    // 而「先注入、后收敛」= 被扫到，但宿主按 data-route 判权限，工具箱的页面键（credit）
    // 和它的权限口径（finance）不同名，会被过度拦截。
    // 正解是两条一起做：① 这里先注入；② 宿主那侧跳过 #dropTools，由 injectToolbox
    // 按业务口径（canSeeTool）自行判定。下方那次收敛只负责工具箱以外的一切。
    try { injectToolbox(); } catch (e) { /* 顶部结构不在（如纯移动端抽屉）时静默降级 */ }
    if (typeof applyNavPermissions === 'function') applyNavPermissions();
  }

  // ================= 注册到宿主路由 =================
  // ================= 第九期 · 多家比价 QuoteCompare =================
  // 货代自己也要比价：车队报的拖车费、报关行报的通关价、同行转过来的舱位价，
  // 口径各不相同（有的 ALL-IN、有的裸价 + 实报实销、有的报美元）。
  // 这个页面把后端的严格口径引擎接到工作台上——同一个 agent 在用的那把尺子，
  // 人在后台里也能直接用。
  //
  // 关键设计：**不可比时不给结论**。市面上所有"智能比价"都在假装不同口径可比，
  // 而"假装可比"给出的低价推荐正是踩坑的起点。这里的做法是把缺口清单列出来，
  // 让用户拿回去让各家重报，而不是自己编一个数补上。
  function cmpName(k) {
    var m = { BASE: '海运费', SURCHARGE: '附加费', LOCAL: '起运港本地费', DEST: '目的港费用', SERVICE: '货代服务费', UNKNOWN: '未分类' };
    return m[k] || String(k || '');
  }
  function cmpParse(text) {
    return String(text || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) {
      var m = l.match(/^(.*?)[\s,，\t]+(-?\d+(?:\.\d+)?)\s*$/);
      if (m) return { label: m[1].trim(), amount: parseFloat(m[2]) };
      var m2 = l.match(/^(-?\d+(?:\.\d+)?)[\s,，\t]+(.*)$/);
      if (m2) return { label: m2[2].trim(), amount: parseFloat(m2[1]) };
      return null;
    }).filter(Boolean);
  }
  function cmpQuoteRow(i) {
    return '<div class="cmpq" data-i="' + i + '" style="border:1px solid var(--line,#2b3a4a);border-radius:8px;padding:12px;margin-bottom:10px">'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">'
      + '<input class="inp cmp-name" placeholder="报价方名称（如「老王车队」）" style="flex:1;min-width:140px">'
      + '<select class="inp cmp-cur"><option value="CNY">人民币 CNY</option><option value="USD">美元 USD</option><option value="EUR">欧元 EUR</option></select>'
      + '<button class="btn btn-ghost btn-sm cmp-del" type="button">删除</button></div>'
      + '<textarea class="inp cmp-raw" rows="4" placeholder="每行一条：费用名称 金额&#10;例如：&#10;拖车费 2000&#10;码头操作费 THC 1200"></textarea></div>';
  }
  function renderCompare() {
    var c = $('#content');
    c.innerHTML = '<div class="card">'
      + '<h3 style="margin:0 0 4px">多家比价</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:14px">'
      + '把几家（车队 / 报关行 / 同行 / 船司）的报价拉到同一把尺子上比。'
      + '各家口径不同（ALL-IN、裸价实报实销、报美元）时，工具会<b>先告诉你「不能比」</b>并列出要补齐的缺口——'
      + '而不是硬算一个假的低价给你。这是它和外面那些"智能比价"唯一的区别，也是最值钱的区别。</div>'
      + '<div class="muted" style="font-size:13px;margin-bottom:12px">每行一条费用，格式：<code>费用名称 金额</code>（空格或逗号均可）。</div>'
      + '<div id="cmpList"></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 16px">'
      + '<button class="btn btn-sm" id="cmpAdd" type="button">＋ 再加一家</button>'
      + '<button class="btn btn-ghost btn-sm" id="cmpDemo" type="button">填入示例</button></div>'
      + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-bottom:14px">'
      + '<div><label class="muted" style="font-size:12px">统一折算为</label><select class="inp" id="cmpBase"><option>CNY</option><option>USD</option><option>EUR</option></select></div>'
      + '<div><label class="muted" style="font-size:12px">比对口径</label><select class="inp" id="cmpScope">'
      + '<option value="ORIGIN">起运港口径</option><option value="DOOR">门到门口径</option><option value="ALL">全部列明项</option></select></div>'
      + '<div><label class="muted" style="font-size:12px">1 USD = ?</label><input class="inp" id="cmpFxUsd" value="7.10"></div>'
      + '<div><label class="muted" style="font-size:12px">1 EUR = ?</label><input class="inp" id="cmpFxEur" value="7.80"></div></div>'
      + '<div class="muted" style="font-size:12px;margin-bottom:14px">'
      + '汇率请你自己填今天实际结汇的价——<b>引擎刻意不内置默认汇率</b>，因为内置值会让结论看起来确定，实际是我们编的。</div>'
      + '<button class="btn btn-primary" id="cmpRun" type="button">开始比价</button>'
      + '<div id="cmpOut" style="margin-top:16px"></div></div>';

    var list = document.getElementById('cmpList');
    var seq = 0;
    function addRow(name, cur, raw) {
      seq++;
      var wrap = document.createElement('div');
      wrap.innerHTML = cmpQuoteRow(seq);
      var node = wrap.firstElementChild;
      node.querySelector('.cmp-name').value = name || '';
      node.querySelector('.cmp-cur').value = cur || 'CNY';
      node.querySelector('.cmp-raw').value = raw || '';
      list.appendChild(node);
    }
    function rowsHtml() { return Array.prototype.slice.call(list.querySelectorAll('.cmpq')); }
    document.getElementById('cmpList').addEventListener('click', function (e) {
      if (e.target && e.target.classList && e.target.classList.contains('cmp-del')) {
        var box = e.target.closest('.cmpq');
        if (rowsHtml().length <= 2) { toast('至少保留 2 家才能比价', true); return; }
        box.remove();
      }
    });
    document.getElementById('cmpAdd').onclick = function () { addRow('', 'CNY', ''); };
    document.getElementById('cmpDemo').onclick = function () {
      list.innerHTML = '';
      addRow('老王车队（ALL-IN）', 'CNY', '拖车费 2000\n码头操作费 THC 1200\n文件费 500\n铅封费 100');
      addRow('李师傅车队（裸价）', 'CNY', '拖车费 1700');
      addRow('报关行报关价', 'CNY', '报关费 300\n文件费 500');
    };
    // 默认给两行空的，用户不用先点"添加"才知道怎么用
    addRow('', 'CNY', '');
    addRow('', 'CNY', '');

    document.getElementById('cmpRun').onclick = async function () {
      var quotes = rowsHtml().map(function (b, i) {
        var items = cmpParse(b.querySelector('.cmp-raw').value);
        if (!items.length) return null;
        return {
          id: 'q' + (i + 1),
          name: (b.querySelector('.cmp-name').value || '').trim() || ('第 ' + (i + 1) + ' 家'),
          currency: b.querySelector('.cmp-cur').value,
          items: items
        };
      }).filter(Boolean);
      if (quotes.length < 2) { toast('至少需要 2 家有内容的报价', true); return; }

      var base = document.getElementById('cmpBase').value;
      var btn = this; btn.disabled = true; btn.textContent = '比价中…';
      try {
        var r = await guard(API('/quote/compare', 'POST', {
          quotes: quotes, baseCurrency: base,
          fx: { USD: parseFloat(document.getElementById('cmpFxUsd').value) || 0, EUR: parseFloat(document.getElementById('cmpFxEur').value) || 0 },
          scope: document.getElementById('cmpScope').value
        }), null);
        if (r && r.__err) { toast('比价失败：' + errMsg(r.__err), true); return; }
        cmpRender((r && r.compare) || null, base);
      } finally { btn.disabled = false; btn.textContent = '开始比价'; }
    };
  }
  function cmpRender(res, base) {
    var out = document.getElementById('cmpOut');
    if (!res) { out.innerHTML = ''; return; }
    var h = '';
    if (!res.comparable) {
      h += '<div class="empty" style="text-align:left;border-left:3px solid #e5484d;padding:12px 14px;background:rgba(229,72,77,.06)">'
        + '<b>这几份报价现在不能比，因此没有给你推荐。</b><br>'
        + '缺项少的那家当然便宜——这种低价是废话，我们不输出。</div>';
      (res.blockers || []).forEach(function (b) {
        h += '<div class="empty" style="text-align:left;border-left:3px solid #e5484d;padding:12px 14px;margin-top:8px">'
          + '<b>' + esc(b.code) + '</b><br>' + esc(b.message) + '</div>';
        if (b.detail) {
          h += '<table style="margin-top:8px"><thead><tr><th>报价方</th><th>需补齐后重报</th></tr></thead><tbody>';
          b.detail.forEach(function (d) {
            var all = [].concat(d.missingItems || [], d.missingCategories || []).filter(Boolean);
            h += '<tr><td>' + esc(d.name) + '</td><td>' + (all.length ? all.map(function (x) { return esc(cmpName(x)); }).join('、') : '齐全') + '</td></tr>';
          });
          h += '</tbody></table>';
        }
      });
      h += '<div class="muted" style="margin-top:10px">把上面的清单发回给各家，让他们按同一口径重报，再比一次。</div>';
    } else {
      h += '<div class="empty" style="text-align:left;border-left:3px solid #30a46c;padding:12px 14px;background:rgba(48,164,108,.06)">'
        + '<b>口径一致，可以比。</b>　最低：<b>' + esc(res.verdict.winnerName) + '</b> '
        + money(res.verdict.winnerSubtotal) + ' ' + esc(base)
        + '　价差 ' + money(res.verdict.spread) + '（' + res.verdict.spreadPct + '%）</div>';
      h += '<table style="margin-top:12px"><thead><tr><th>#</th><th>报价方</th><th>合计</th><th>健康度</th><th>说明</th></tr></thead><tbody>';
      (res.ranking || []).forEach(function (x) {
        h += '<tr><td>' + x.rank + '</td><td><b>' + esc(x.name) + '</b>'
          + (x.isLowest ? ' <span class="badge badge-done">最低</span>' : '') + '</td>'
          + '<td>' + money(x.subtotal) + ' ' + esc(base) + '</td>'
          + '<td><span class="badge ' + (x.highRiskCount ? 'badge-red' : x.riskGrade === 'A' ? 'badge-done' : 'badge-gray') + '">'
          + esc(x.riskGrade) + '</span>' + (x.highRiskCount ? ' <span class="badge badge-red">' + x.highRiskCount + ' 高风险</span>' : '') + '</td>'
          + '<td class="muted" style="font-size:12px">' + esc(x.caveat || '—') + '</td></tr>';
      });
      h += '</tbody></table>';
      h += '<div class="muted" style="font-size:12px;margin-top:8px">'
        + '⚠ 金额是<b>已列明项合计的下限</b>，不是最终要付的钱；各家共同缺失的费用不参与差异计算，但会实际发生。</div>';
    }

    h += '<h4 style="margin:16px 0 6px">各家明细与缺口</h4><table><thead><tr><th>报价方</th><th>项数</th><th>合计（' + esc(base) + '）</th><th>缺失</th></tr></thead><tbody>';
    (res.quotes || []).forEach(function (q) {
      h += '<tr><td><b>' + esc(q.name) + '</b></td><td>' + q.lineCount + '</td><td>' + money(q.subtotal) + '</td>'
        + '<td>' + ((q.missingItems && q.missingItems.length)
          ? '<span class="badge badge-red">缺 ' + q.missingItems.length + ' 项</span> ' + esc(q.missingItems.join('、'))
          : '<span class="badge badge-done">齐全</span>') + '</td></tr>';
    });
    h += '</tbody></table>';
    out.innerHTML = h;
  }

  // ================= 第十期 · 拼舱分摊 CoLoad =================
  // 先做「分摊计算器」而不做「拼舱撮合板」：撮合有冷启动死穴（板上没货就是空页面），
  // 而「这几家凑一箱装不装得下、各自摊多少」是单人当下就要算的账。
  var CL_BOXES = [['20GP', '20 尺普箱 · 28 m³ / 28 t'], ['40GP', '40 尺普箱 · 58 m³ / 26 t'],
    ['40HQ', '40 尺高箱 · 68 m³ / 26 t'], ['45HQ', '45 尺高箱 · 78 m³ / 27 t']];
  var CL_TYPES = ['普货', '敏感货', '超限货', '危险品', '冷冻货'];

  function clCostRow() {
    return '<div class="clcost" style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap">'
      + '<input class="inp cl-c-label" placeholder="费用名称，如「海运费」" style="flex:2;min-width:130px">'
      + '<input class="inp cl-c-amt" type="number" min="0" step="any" placeholder="金额" style="width:110px">'
      + '<button class="btn btn-ghost btn-sm cl-c-del" type="button">删除</button></div>';
  }
  function clPartyRow() {
    return '<div class="clp" style="border:1px solid var(--line,#2b3a4a);border-radius:8px;padding:12px;margin-bottom:10px">'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">'
      + '<input class="inp cl-name" placeholder="参与方名称，如「老王家具」" style="flex:1;min-width:130px">'
      + '<select class="inp cl-type" style="width:110px">'
      + CL_TYPES.map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select>'
      + '<button class="btn btn-ghost btn-sm cl-del" type="button">删除</button></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
      + '<input class="inp cl-cbm" type="number" min="0" step="any" placeholder="体积 m³" style="width:110px">'
      + '<input class="inp cl-kg" type="number" min="0" step="any" placeholder="毛重 kg" style="width:110px">'
      + '<input class="inp cl-own" type="number" min="0" step="any" placeholder="自付费用（拖车/报关）" style="width:170px"></div></div>';
  }
  function renderCoload() {
    var c = $('#content');
    c.innerHTML = '<div class="card">'
      + '<h3 style="margin:0 0 4px">拼舱分摊</h3>'
      + '<div class="muted" style="font-size:13px;margin-bottom:12px">'
      + '几家凑一个整箱时，按<b>运费吨（RT ＝ 体积 m³ 与毛重吨取大）</b>把「按箱收取的费用」摊到各家。'
      + '拼箱（LCL）常是「海运费低、目的港费高」的坑——目的港 CFS、洗箱按运费吨计收还带最低收费；'
      + '拼成整箱是规避这类费用的直接办法。而拼舱最容易扯皮的就是钱怎么摊，这里给一把可复算的尺子。</div>'
      + '<div class="muted" style="font-size:12px;margin-bottom:14px">'
      + '两条硬边界：<b>装不下就不给分摊数</b>（超体积 / 超重）；'
      + '<b>危险品、冷冻货与普货混拼直接拒绝计算</b>——这是安全红线，不是提醒。</div>'
      + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:14px">'
      + '<div><label class="muted" style="font-size:12px">箱型</label><select class="inp" id="clBox">'
      + CL_BOXES.map(function (b) { return '<option value="' + b[0] + '">' + b[1] + '</option>'; }).join('')
      + '</select></div>'
      + '<div><label class="muted" style="font-size:12px">结算币种</label><select class="inp" id="clCur">'
      + '<option>CNY</option><option>USD</option><option>EUR</option></select></div>'
      + '<div><label class="muted" style="font-size:12px">1 USD = ?</label><input class="inp" id="clFxUsd" value="7.10"></div>'
      + '<div><label class="muted" style="font-size:12px">1 EUR = ?</label><input class="inp" id="clFxEur" value="7.80"></div></div>'
      + '<div style="font-size:13px;margin:4px 0 8px"><b>按箱收取的费用</b>（海运费、THC、文件费、铅封——这些要各家分摊）</div>'
      + '<div id="clCosts"></div>'
      + '<button class="btn btn-sm" id="clAddCost" type="button" style="margin-bottom:16px">＋ 加一项费用</button>'
      + '<div style="font-size:13px;margin:4px 0 8px"><b>参与方</b>（至少 2 家）</div>'
      + '<div id="clParties"></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 16px">'
      + '<button class="btn btn-sm" id="clAddParty" type="button">＋ 再加一家</button>'
      + '<button class="btn btn-ghost btn-sm" id="clDemo" type="button">填入示例</button></div>'
      + '<button class="btn btn-primary" id="clRun" type="button">计算分摊</button>'
      + '<div id="clOut" style="margin-top:16px"></div></div>';

    var costBox = document.getElementById('clCosts'), partyBox = document.getElementById('clParties');
    function addCost(l, a) {
      var w = document.createElement('div'); w.innerHTML = clCostRow();
      var n = w.firstElementChild;
      if (l) n.querySelector('.cl-c-label').value = l;
      if (a != null) n.querySelector('.cl-c-amt').value = a;
      costBox.appendChild(n);
    }
    function addParty(nm, ty, cb, kg, own) {
      var w = document.createElement('div'); w.innerHTML = clPartyRow();
      var n = w.firstElementChild;
      if (nm) n.querySelector('.cl-name').value = nm;
      if (ty) n.querySelector('.cl-type').value = ty;
      if (cb != null) n.querySelector('.cl-cbm').value = cb;
      if (kg != null) n.querySelector('.cl-kg').value = kg;
      if (own != null) n.querySelector('.cl-own').value = own;
      partyBox.appendChild(n);
    }
    function wireDel(box, btn, min, msg) {
      box.addEventListener('click', function (e) {
        if (!e.target || !e.target.classList || !e.target.classList.contains(btn)) return;
        var rows = box.children.length;
        if (rows <= min) { if (typeof toast === 'function') toast(msg, true); return; }
        var row = e.target.closest('.' + (btn === 'cl-del' ? 'clp' : 'clcost'));
        if (row) row.parentNode.removeChild(row);
      });
    }
    wireDel(costBox, 'cl-c-del', 1, '至少要有一项按箱费用');
    wireDel(partyBox, 'cl-del', 2, '拼舱至少要 2 家');
    document.getElementById('clAddCost').onclick = function () { addCost(); };
    document.getElementById('clAddParty').onclick = function () { addParty(); };
    document.getElementById('clDemo').onclick = function () {
      costBox.innerHTML = ''; partyBox.innerHTML = '';
      addCost('海运费', 18000); addCost('码头操作费 THC', 1200); addCost('文件费', 500); addCost('铅封费', 100);
      addParty('A 家具', '普货', 22, 5000, 0);
      addParty('B 配件', '普货', 18, 8000, 2000);
      addParty('C 五金', '普货', 14, 10000, 0);
    };
    document.getElementById('clRun').onclick = function () {
      var out = document.getElementById('clOut');
      var base = document.getElementById('clCur').value;
      var fx = {};
      var u = parseFloat(document.getElementById('clFxUsd').value);
      var e2 = parseFloat(document.getElementById('clFxEur').value);
      if (u > 0) fx.USD = u;
      if (e2 > 0) fx.EUR = e2;
      // ---------- 前端预校验：绝不让"填错的值"静默变成 0 ----------
      // 原因（真实缺陷）：原先这里写 amount: parseFloat(v) || 0，
      // 于是用户填 "abc" / "三千" / "12,000" 一律被 parseFloat 吃成 NaN，
      // 再被 || 0 变成 0，最后被 .filter(x => x.amount > 0) **整条费用悄悄丢掉**。
      // 用户看到的是：总额少了一大截，页面却一点提示都没有——这比报错危险得多。
      // 体积/毛重同理：填错就按 0 算，该家少摊一大半钱。
      // 所以这里改成：能解析就解析，解析不了就**当场指名道姓报错并中止**，不猜、不丢。
      var errs = [];
      // 返回 {empty:bool, v:number|null}。注意 type=number 的输入框在用户填了无法识别的内容时，
      // .value 会是空串 —— 必须靠 validity.badInput 才能区分「没填」和「填了但invalid」，
      // 否则又变成静默丢弃。
      function readNum(input, label) {
        var raw = (input.value == null ? '' : String(input.value)).trim();
        var badInput = !!(input.validity && input.validity.badInput);
        if (raw === '' && !badInput) return { empty: true, v: null };
        if (badInput) {
          errs.push(label + '里填的内容不是有效数字（浏览器无法识别）。请只填数字，不要带单位、逗号或中文。');
          return { empty: false, v: null };
        }
        var n = Number(raw);
        if (!isFinite(n)) { errs.push(label + '填的不是数字：「' + raw + '」。请只填数字。'); return { empty: false, v: null }; }
        if (n < 0) { errs.push(label + '是负数（' + raw + '）。请检查是否多打了负号。'); return { empty: false, v: null }; }
        return { empty: false, v: n };
      }
      var costs = [];
      Array.prototype.slice.call(costBox.querySelectorAll('.clcost')).forEach(function (r) {
        var lb = (r.querySelector('.cl-c-label').value || '').trim() || '未命名';
        var a = readNum(r.querySelector('.cl-c-amt'), '费用「' + lb + '」的金额');
        if (a.v === null) {
          if (a.empty) errs.push('费用「' + lb + '」还没填金额。要分摊就填金额，不收这项就删掉这一行。');
          return;
        }
        if (a.v === 0) { errs.push('费用「' + lb + '」的金额是 0。要分摊就填金额，不收这项就删掉这一行。'); return; }
        costs.push({ label: lb, amount: a.v });
      });
      var parties = [];
      Array.prototype.slice.call(partyBox.querySelectorAll('.clp')).forEach(function (r, i) {
        var nm = (r.querySelector('.cl-name').value || '').trim() || ('第 ' + (i + 1) + ' 家');
        var cbm = readNum(r.querySelector('.cl-cbm'), '「' + nm + '」的体积');
        var kg = readNum(r.querySelector('.cl-kg'), '「' + nm + '」的毛重');
        var own = readNum(r.querySelector('.cl-own'), '「' + nm + '」的自付费用');
        parties.push({
          name: nm,
          cargoType: r.querySelector('.cl-type').value,
          cbm: cbm.v === null ? 0 : cbm.v,
          grossKg: kg.v === null ? 0 : kg.v,
          ownCosts: (own.v !== null && own.v > 0) ? [{ label: '自付费用', amount: own.v }] : []
        });
      });
      if (errs.length) {
        out.innerHTML = '<div class="note badbox"><b>先改这几处再算：</b><ul style="margin:8px 0 0 18px;padding:0">'
          + errs.map(function (m) { return '<li style="margin:3px 0">' + esc(m) + '</li>'; }).join('')
          + '</ul></div>';
        return;
      }
      if (!costs.length) { out.innerHTML = '<div class="note badbox">请至少填一项按箱收取的费用。</div>'; return; }
      clCompute({
        boxType: document.getElementById('clBox').value,
        baseCurrency: base, fx: fx, perBoxCosts: costs, parties: parties
      }, out);
    };
    addCost('海运费', 0); addParty(); addParty();
  }
  // 计算走后端公开接口：与 MCP / 开放 API 同一套引擎，避免前后端两套算法漂移。
  function clCompute(body, out) {
    out.innerHTML = '<div class="muted" style="font-size:13px">计算中…</div>';
    fetch('/api/open/v1/coload/quote', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (p) {
        if (!p.ok) {
          var e = p.j || {};
          // 优先显示后端给的人话（message）；没有 message 时退回 code + 针对性提示。
          // 只显示 invalid_amount 这类 code，小白不知道要改哪个格子。
          var tip = e.message || (e.error === 'fx_required'
            ? '费用币种与结算币种不一致时，请把汇率填全——引擎不内置汇率。' : '');
          out.innerHTML = '<div class="note badbox"><b>' + esc(e.error || 'internal_error') + '</b>'
            + (tip ? '<div style="margin-top:6px">' + esc(tip) + '</div>' : '') + '</div>';
          return;
        }
        out.innerHTML = clResultHtml(p.j.coload);
      }).catch(function () {
        out.innerHTML = '<div class="note badbox">计算失败，请检查网络后重试。</div>';
      });
  }
  function clResultHtml(r) {
    var h = '';
    if (!r.feasible) {
      h += '<div class="note badbox"><b>拼不成，未给出分摊结果。</b></div>';
      r.blockers.forEach(function (b) {
        h += '<div class="note badbox" style="margin-top:6px"><b>' + esc(b.code) + '</b>'
          + '<div style="margin-top:6px">' + esc(b.message) + '</div></div>';
      });
      h += '<div class="muted" style="font-size:12px;margin-top:8px">'
        + '合计 ' + r.totals.cbm + ' m³ / ' + r.totals.grossKg + ' kg'
        + '（箱型上限 ' + r.capacity.cbmLimit + ' m³ / ' + r.capacity.payloadKgLimit + ' kg）。</div>';
      return h;
    }
    var vu = r.totals.volumeUtilPct, wu = r.totals.weightUtilPct;
    h += '<div class="kpi"><b style="color:var(--good)">装得下</b>'
      + '<span>体积装载率 ' + vu + '%　·　载重利用率 ' + wu + '%</span></div>';
    h += '<div class="muted" style="font-size:12px;margin:8px 0 12px">'
      + '合计 ' + r.totals.cbm + ' m³ / ' + r.totals.grossKg + ' kg（RT ' + r.totals.rt + '）；'
      + '还可再装 ' + r.remaining.cbm + ' m³ / ' + r.remaining.kg + ' kg。分摊基准：' + esc(r.basis) + '</div>';
    h += '<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>'
      + '<th style="text-align:left;padding:6px">参与方</th><th>货类</th><th>RT</th><th>占比</th>'
      + '<th>分摊</th><th>自付</th><th>应付合计</th></tr></thead><tbody>';
    r.parties.forEach(function (p) {
      h += '<tr><td style="padding:6px"><b>' + esc(p.name) + '</b></td><td>' + esc(p.cargoType) + '</td>'
        + '<td>' + p.rt + '</td><td>' + p.sharePct + '%</td>'
        + '<td><b>' + p.shareAmount + '</b></td><td>' + (p.ownCostsTotal || '—') + '</td>'
        + '<td><b>' + (p.totalPayable != null ? p.totalPayable : p.shareAmount) + '</b></td></tr>';
    });
    h += '</tbody></table>';
    h += '<div class="muted" style="font-size:13px;margin-top:10px">按箱费用合计 <b>' + r.perBoxCostsTotal
      + ' ' + esc(r.baseCurrency) + '</b>'
      + (r.tailDiff ? '（四舍五入尾差 ' + r.tailDiff + '）' : '') + '</div>';
    // 尾差给一个默认归属建议：只报一个数字，用户会卡在「这 1 分钱算谁的」。
    // 引擎仍不自动改任何一家的金额——建议归建议，最终按各方约定调整。
    if (r.tailDiff && r.tailDiffCarrier) {
      h += '<div class="note" style="margin-top:8px">尾差 <b>' + r.tailDiff + ' ' + esc(r.baseCurrency)
        + '</b> 建议由 <b>' + esc(r.tailDiffCarrier.name) + '</b> 承担。'
        + '<div style="margin-top:6px">' + esc(r.tailDiffCarrier.reason) + '</div></div>';
    }
    if (r.warnings && r.warnings.length) {
      h += '<div style="margin-top:14px">';
      r.warnings.forEach(function (w) {
        h += '<div class="note" style="margin-top:6px">' + esc(w.message) + '</div>';
      });
      h += '</div>';
    }
    return h;
  }

  // ================= Agent 任务中心（平台管理员） =================
  // 2026-11-06：routes-agentops.js 早有 15 个管理端点，但 public/ 全目录零调用，
  // 人工审批闸门在界面上不可达 —— sideEffect=true 的任务完成后停在 WAIT_APPROVAL，
  // 而 agent-executor 只消费 APPROVED，管理员不点「通过」这些任务就永久挂起。
  // 这里把任务/审批/死信/动作台账接到工作台。端点由 requireAdmin 保护（role==='ADMIN'），
  // 准入策略（2026-11-08 放宽）：read+create 现对「公司主账户 + 平台管理员」开放，
  // 受后端 AGENT_ALLOW_COMPANY_ADMIN=1 开关控制（默认仍锁平台管理员），故入口与
  // __CAP_CAN_SEE 改为 mainOnly；但「通过/驳回/重试/取消/立即执行一轮」一律 requireAdmin，
  // 公司主账户不能触发任何对外动作（含审核闸门）。
  var AO_STATUS_CN = {
    QUEUED: '排队中', RUNNING: '执行中', WAIT_APPROVAL: '待人工审批', APPROVED: '已放行·待执行',
    SUCCEEDED: '已完成', FAILED: '失败', EXEC_FAILED: '执行失败', DEAD: '死信',
    REJECTED: '已驳回', CANCELLED: '已取消'
  };
  var AO_STATUS_BADGE = {
    QUEUED: 'gray', RUNNING: 'prog', WAIT_APPROVAL: 'warn', APPROVED: 'prog',
    SUCCEEDED: 'done', FAILED: 'red', EXEC_FAILED: 'red', DEAD: 'red',
    REJECTED: 'gray', CANCELLED: 'gray'
  };
  var AO_TAB = 'approvals';

  function aoJobRows(items) {
    if (!items || !items.length) return '<tr><td colspan="6" class="muted">暂无任务</td></tr>';
    return items.map(function (j) {
      var st = j.status || '—';
      var er = j.executorResult || {};
      // 老数据可能只有 status 没有 demo，两个信号都认。
      var demo = (er.demo === true || er.status === 'DEMO_RECORDED');
      // 关键：SUCCEEDED 但 demo=true 表示「仅登记动作计划、未对外发送」，
      // 不能显示成绿色「已完成」，否则管理员会以为消息真发出去了。
      var stLabel = (st === 'SUCCEEDED' && demo) ? '仅登记·未发送' : (AO_STATUS_CN[st] || st);
      var badge = (st === 'SUCCEEDED' && demo) ? 'warn' : (AO_STATUS_BADGE[st] || 'gray');
      var err = j.lastError ? '<div class="muted" style="font-size:12px">' + esc(String(j.lastError).slice(0, 100)) + '</div>' : '';
      // 开发信任务：审批前让管理员看清「发给谁 / 主题」，杜绝盲批群发
      var pv = '';
      if (j.skill === 'lead.outreach' && j.params && (j.params.to || j.params.subject)) {
        pv = '<div class="muted" style="font-size:12px">→ ' + esc(String(j.params.to || ''))
          + (j.params.subject ? (' · ' + esc(String(j.params.subject).slice(0, 40))) : '') + '</div>';
      }
      var acts = '';
      if (st === 'WAIT_APPROVAL') {
        acts = '<button class="btn btn-sm btn-primary ao-approve" data-id="' + esc(j.id) + '">通过</button> '
          + '<button class="btn btn-sm btn-ghost ao-reject" data-id="' + esc(j.id) + '">驳回</button>';
      } else if (['DEAD', 'FAILED', 'EXEC_FAILED', 'REJECTED', 'CANCELLED'].indexOf(st) >= 0) {
        acts = '<button class="btn btn-sm ao-retry" data-id="' + esc(j.id) + '">重试</button>';
      } else if (['QUEUED', 'RUNNING', 'WAIT_APPROVAL', 'APPROVED'].indexOf(st) >= 0) {
        acts = '<button class="btn btn-sm btn-ghost ao-cancel" data-id="' + esc(j.id) + '">取消</button>';
      }
      return '<tr><td class="nowrap"><b>' + esc(j.skill || '—') + '</b>' + pv + err + '</td>'
        + '<td><span class="badge badge-' + badge + '">' + esc(stLabel) + '</span></td>'
        + '<td class="muted nowrap">' + esc(j.sideEffect ? '对外动作' : '只读') + '</td>'
        + '<td class="muted nowrap">' + fmtTime(j.createdAt) + '</td>'
        + '<td class="muted nowrap">' + esc(String(j.attempts || 0)) + '/' + esc(String(j.maxAttempts || 3)) + '</td>'
        + '<td>' + acts + '</td></tr>';
    }).join('');
  }

  /* 视觉版任务卡：与 aoJobRows 同一套状态/动作判定，输出大徽章 + 一键动作卡。
   * aoJobRows 保留（表格兜底 + DEMO_RECORDED 判定契约），这里只换皮不换逻辑。 */
  function aoJobCards(items) {
    if (!items || !items.length) return '<div class="empty" style="padding:22px 0">这里还没有任务，点上方「新建任务」开始</div>';
    return '<div class="cv-queue">' + items.map(function (j) {
      var st = j.status || '—';
      var er = j.executorResult || {};
      var demo = (er.demo === true || er.status === 'DEMO_RECORDED');
      var stLabel = (st === 'SUCCEEDED' && demo) ? '仅登记·未发送' : (AO_STATUS_CN[st] || st);
      var badge = (st === 'SUCCEEDED' && demo) ? 'warn' : (AO_STATUS_BADGE[st] || 'gray');
      var pv = '';
      if (j.skill === 'lead.outreach' && j.params && (j.params.to || j.params.subject)) {
        pv = '<div class="cv-m">→ ' + esc(String(j.params.to || ''))
          + (j.params.subject ? (' · ' + esc(String(j.params.subject).slice(0, 40))) : '') + '</div>';
      }
      var err = j.lastError ? '<div class="cv-m" style="color:var(--red,#e5484d)">' + esc(String(j.lastError).slice(0, 100)) + '</div>' : '';
      var acts = '';
      if (st === 'WAIT_APPROVAL') {
        acts = '<button class="btn btn-sm btn-primary ao-approve" data-id="' + esc(j.id) + '">✅ 通过</button>'
          + '<button class="btn btn-sm btn-ghost ao-reject" data-id="' + esc(j.id) + '">驳回</button>';
      } else if (['DEAD', 'FAILED', 'EXEC_FAILED', 'REJECTED', 'CANCELLED'].indexOf(st) >= 0) {
        acts = '<button class="btn btn-sm ao-retry" data-id="' + esc(j.id) + '">🔁 重试</button>';
      } else if (['QUEUED', 'RUNNING', 'WAIT_APPROVAL', 'APPROVED'].indexOf(st) >= 0) {
        acts = '<button class="btn btn-sm btn-ghost ao-cancel" data-id="' + esc(j.id) + '">取消</button>';
      }
      return '<div class="cv-tile">'
        + '<div class="cv-t">' + esc(j.skill || '—')
        + ' <span class="badge badge-' + badge + '">' + esc(stLabel) + '</span></div>'
        + '<div class="cv-m">' + esc(j.sideEffect ? '对外动作' : '只读') + ' · ' + fmtTime(j.createdAt)
        + ' · 尝试 ' + esc(String(j.attempts || 0)) + '/' + esc(String(j.maxAttempts || 3)) + '</div>'
        + pv + err
        + '<div class="cv-acts">' + (acts || '<span class="muted" style="font-size:12px">进行中</span>') + '</div>'
        + '</div>';
    }).join('') + '</div>';
  }

  function aoCapConfirm(title, text, okTxt) {
    if (typeof window !== 'undefined' && typeof window.confirmX === 'function') return window.confirmX(title, text, okTxt);
    return Promise.resolve(window.confirm(title + '\n\n' + text));
  }

  async function renderAgentOps(el) {
    var c = el || $('#content');
    capVisualStyle();
    var AO_FORM_FIELDS = {
      'daily.digest': [], 'analytics.digest': [], 'brand.profile': [],
      'content.draft': [{ key: 'topic', label: '主题', type: 'text' }, { key: 'tone', label: '语气', type: 'select', options: ['朋友圈','公众号','案例','产品页'] }],
      'lead.outreach': [{ key: 'targetSegment', label: '目标客群', type: 'text' }, { key: 'count', label: '数量', type: 'number' }, { key: 'channel', label: '渠道', type: 'select', options: ['email','whatsapp','sms'] }, { key: 'message', label: '话术', type: 'textarea' }],
      'content.publish': [{ key: 'title', label: '标题', type: 'text' }, { key: 'body', label: '正文', type: 'textarea' }, { key: 'channels', label: '渠道(逗号分隔)', type: 'text' }],
      'finance.legal': [{ key: 'actionType', label: '动作类型', type: 'select', options: ['账单寄送','合规函件','申报提醒'] }, { key: 'subject', label: '事项', type: 'text' }]
    };
    var AO_RECURRING = ['daily.digest', 'analytics.digest'];
    c.innerHTML = '<div class="card"><div class="empty">加载中…</div></div>';
    var st = await guard(API('/agentops/stats'), { byStatus: {}, total: 0, dead: 0, pendingApproval: 0, execFailed: 0 });
    var skills = await guard(API('/agentops/skills'), { items: [] });
    var workers = await guard(API('/agentops/workers'), { items: [] });
    var listUrl = AO_TAB === 'approvals' ? '/agentops/approvals'
      : (AO_TAB === 'dead' ? '/agentops/dead' : '/agentops/jobs?limit=100');
    var listed = await guard(API(listUrl), { items: [] });
    var jobs = listed.items || [];
    if (AO_TAB === 'jobs' && listed.items) jobs = listed.items;
    var actions = await guard(API('/agentops/actions?limit=20'), { items: [], total: 0 });

    var bs = st.byStatus || {};
    var demoActions = (actions.items || []).filter(function (a) { return a.demo; }).length;
    var h = '<div class="card cv-hero">'
      + '<div>'
      + '<h2 style="margin:0">🤖 Agent 任务中心</h2>'
      + '<div class="cv-sub">审批通过后由执行器每 15 秒自动执行。未配通道凭证或缺收件地址时只登记动作计划、不对外发送，'
      + '状态显示为<b style="color:var(--orange,#f59a23)">「仅登记·未发送」</b>。'
      + '<details style="display:inline"><summary style="cursor:pointer;color:var(--primary,#2b5cff)"> 更多说明</summary>'
      + '<span class="muted" style="font-size:12px">执行器按 15 秒一轮消费已审批任务；对外动作需人工放行，只读技能自动出结果。</span></details>'
      + '</div></div>'
      + '<div class="cv-act">'
      + '<button class="btn" id="aoNew" style="padding:10px 18px;font-weight:700">➕ 新建任务</button>'
      + '<button class="btn btn-ghost" id="aoRun" style="padding:10px 18px;font-weight:700">⚡ 立即执行一轮</button>'
      + '<button class="btn btn-ghost" id="aoRefresh" title="刷新">🔄</button>'
      + '</div></div>'
      + '<div class="cv-stats">'
      + '<div class="cv-stat"><span class="ic">📋</span><div><div class="n">' + esc(String(st.total || 0)) + '</div><div class="t">任务总数</div></div></div>'
      + '<div class="cv-stat o"><span class="ic">⏳</span><div><div class="n">' + esc(String(st.pendingApproval || 0)) + '</div><div class="t">待人工审批</div></div></div>'
      + '<div class="cv-stat r"><span class="ic">☠️</span><div><div class="n">' + esc(String(st.dead || 0)) + '</div><div class="t">死信</div></div></div>'
      + '<div class="cv-stat g"><span class="ic">✅</span><div><div class="n">' + esc(String(bs.SUCCEEDED || 0)) + '</div><div class="t">已完成</div></div></div>'
      + '</div>'
      + '<div class="cv-steps" style="margin-bottom:14px">'
      + '<span class="cv-step"><b>' + esc(String(bs.EXEC_FAILED || 0)) + '</b> 执行失败</span>'
      + '<span class="cv-step"><b>' + esc(String(demoActions || 0)) + '</b> 仅登记动作</span>'
      + '<span class="cv-step" style="border:0;background:transparent;padding-left:0;color:var(--muted,#8b97ad)">审批 → 执行 → 台账，三步闭环</span>'
      + '</div>'
      + '<div class="tabs" style="margin-bottom:14px">'
      + '<button class="tab ao-tab' + (AO_TAB === 'approvals' ? ' active' : '') + '" data-t="approvals">⏳ 待审批 (' + esc(String(st.pendingApproval || 0)) + ')</button>'
      + '<button class="tab ao-tab' + (AO_TAB === 'jobs' ? ' active' : '') + '" data-t="jobs">📋 全部任务</button>'
      + '<button class="tab ao-tab' + (AO_TAB === 'dead' ? ' active' : '') + '" data-t="dead">☠️ 死信</button>'
      + '<span style="flex:1"></span>'
      + (AO_TAB === 'approvals' ? '<button class="btn btn-primary" id="aoBatchApprove" style="padding:9px 18px;font-weight:700">✅ 全部通过</button>' : '')
      + '</div>';

    h += '<div id="aoForm" class="card cv-card" style="display:none"><h3>➕ 新建任务 / 运行技能</h3>'
      + '<div class="cv-lead">选一个技能、填参数，点「运行技能」即可。对外动作会进入待审批，不直接发出。</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">'
      + '<select id="aoSkill" class="inp" style="min-width:220px"></select>'
      + '<span id="aoSkillHint" class="muted" style="font-size:12px"></span></div>'
      + '<div id="aoParams" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px;margin-bottom:10px"></div>'
      + '<div style="display:flex;gap:8px"><button class="btn btn-primary" id="aoSubmit" style="padding:10px 20px;font-weight:700">🚀 运行技能</button>'
      + '<button class="btn btn-ghost" id="aoCancelForm">取消</button></div>'
      + '<div id="aoFormMsg" class="muted" style="font-size:12px;margin-top:8px"></div></div>';

    h += '<div class="card cv-card"><h3>' + esc(AO_TAB === 'approvals' ? '⏳ 待人工审批' : (AO_TAB === 'dead' ? '☠️ 死信任务' : '📋 全部任务'))
      + ' <span class="cv-count">' + jobs.length + '</span></h3>'
      + '<div class="cv-lead">' + (AO_TAB === 'approvals' ? '对外动作必须人工放行，点卡片上的「通过」才会执行。' : '每张卡就是一个任务，状态与下一步动作都在卡上。') + '</div>'
      + aoJobCards(jobs) + '</div>';

    h += '<div class="card cv-card"><h3>📤 对外动作台账 <span class="muted" style="font-size:12px;font-weight:400">最近 20 条</span></h3>';
    if (!(actions.items || []).length) h += '<div class="empty" style="padding:18px 0">暂无动作记录</div>';
    else {
      h += '<div>' + actions.items.map(function (a) {
          var demo = !!a.demo;
          var tag = demo ? '<span class="badge badge-warn">仅登记·未发送</span>'
            : (a.status === 'DELIVERY_FAILED' ? '<span class="badge badge-red">投递失败</span>'
              : '<span class="badge badge-done">' + esc(a.status || '已发送') + '</span>');
          return '<div class="cv-item">'
            + '<div class="cv-body"><div class="cv-kw">' + esc(a.skill || '—') + ' <span class="muted" style="font-size:12px;font-weight:400">' + esc(a.channel || '—') + '</span></div>'
            + '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(String(a.reason || a.summary || '').slice(0, 120)) + '</div></div>'
            + '<div class="cv-acts">' + tag + '<span class="muted" style="font-size:12px">' + fmtTime(a.createdAt) + '</span></div>'
            + '</div>';
        }).join('') + '</div>';
    }
    h += '</div>';

    // 自动排程（数字员工）：只读技能由后台 worker 按日自动入队；这里只展示状态与最近产出。
    var aoRecurringHtml = AO_RECURRING.map(function (sk) {
      var rs = (jobs || []).filter(function (j) { return j.skill === sk; }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      var last = rs[0];
      var st = (last && last.status) ? (last.status === 'SUCCEEDED' ? '已产出' : last.status) : '暂无';
      var res = last && last.result ? last.result : null;
      var summ = res ? (res.quoteToOrderPct !== undefined ? ('报价成交 ' + res.quoteToOrderPct + '%') : (res.orders !== undefined ? ('订单 ' + res.orders) : '')) : '';
      return '<div class="cv-item">'
        + '<div class="cv-body"><div class="cv-kw">🔄 ' + esc(sk) + ' <span class="badge badge-gray">' + esc(st) + '</span></div>'
        + (last ? '<div class="muted" style="font-size:12px;margin-top:4px">最近 ' + fmtTime(last.createdAt) + (summ ? ' · ' + esc(summ) : '') + '</div>' : '') + '</div>'
        + '<div class="cv-acts"><button class="btn btn-sm btn-ghost ao-recur" data-sk="' + esc(sk) + '">▶ 立即运行</button></div></div>';
    }).join('');
    h += '<div class="card cv-card"><h3>🗓️ 自动排程（数字员工·只读）</h3>'
      + '<div class="cv-lead">每日自动生成日报/分析/草稿（只读，不出对外动作）；有对外动作的任务需人工审批。</div>'
      + aoRecurringHtml + '</div>';

    h += '<div class="card cv-card"><h3>🧩 已注册技能 / 执行器</h3>'
      + '<div class="cv-stats" style="grid-template-columns:repeat(2,minmax(0,1fr))">'
      + '<div class="cv-stat"><span class="ic">🧩</span><div><div class="n">' + esc(String((skills.items || []).length)) + '</div><div class="t">注册技能</div></div></div>'
      + '<div class="cv-stat g"><span class="ic">🟢</span><div><div class="n">' + esc(String((workers.items || []).length)) + '</div><div class="t">在线 worker</div></div></div>'
      + '</div><div style="margin-top:8px">'
      + (skills.items || []).map(function (s) {
          return '<span class="badge ' + (s.sideEffect ? 'badge-warn' : 'badge-gray') + '" style="margin:0 6px 6px 0">'
            + esc(s.name) + (s.sideEffect ? ' · 对外' : ' · 只读') + '</span>';
        }).join('') + '</div></div>';
    c.innerHTML = h;

    c.querySelectorAll('.ao-tab').forEach(function (b) {
      b.onclick = function () { AO_TAB = b.dataset.t; renderAgentOps(el); };
    });
    var refresh = c.querySelector('#aoRefresh');
    if (refresh) refresh.onclick = function () { renderAgentOps(el); };
    var run = c.querySelector('#aoRun');
    if (run) run.onclick = async function () {
      run.disabled = true; run.textContent = '执行中…';
      try {
        var r = await API('/agentops/executor/run', 'POST', {});
        toast('本轮执行 ' + (r.executed || 0) + ' 条，失败 ' + (r.failed || 0) + ' 条'
          + (r.skipped ? '（' + r.skipped + '）' : ''));
        renderAgentOps(el);
      } catch (e) { toast(errMsg(e), true); run.disabled = false; run.textContent = '⚡ 立即执行一轮'; }
    };
    c.querySelectorAll('.ao-approve').forEach(function (b) {
      b.onclick = async function () {
        var yes = await aoCapConfirm('审批放行', '通过后该任务会由执行器转为对外动作（发消息/发布等）。确认放行？', '确认放行');
        if (!yes) return;
        try { await API('/agentops/jobs/' + encodeURIComponent(b.dataset.id) + '/approve', 'POST', {}); toast('已放行'); renderAgentOps(el); }
        catch (e) { toast(errMsg(e), true); }
      };
    });
    var batchBtn = c.querySelector('#aoBatchApprove');
    if (batchBtn) batchBtn.onclick = async function () {
      var ids = (jobs || []).filter(function (j) { return j.status === 'WAIT_APPROVAL'; }).map(function (j) { return j.id; });
      if (!ids.length) { toast('当前没有待审批任务'); return; }
      var yes = await aoCapConfirm('批量放行', '将一次性通过 ' + ids.length + ' 个待审批的对外动作（执行器随后按通道投递）。确认？', '确认放行');
      if (!yes) return;
      batchBtn.disabled = true;
      try {
        var r = await API('/agentops/jobs/batch-approve', 'POST', { ids: ids });
        toast('已放行 ' + (r.approved || 0) + ' 条' + (r.skipped ? ('，跳过 ' + r.skipped) : ''));
        renderAgentOps(el);
      } catch (e) { toast(errMsg(e), true); batchBtn.disabled = false; }
    };
    c.querySelectorAll('.ao-reject').forEach(function (b) {
      b.onclick = async function () {
        var yes = await aoCapConfirm('驳回任务', '驳回后任务终止，可经「重试」重新入队。确认驳回？', '确认驳回');
        if (!yes) return;
        try { await API('/agentops/jobs/' + encodeURIComponent(b.dataset.id) + '/reject', 'POST', { reason: '管理端驳回' }); toast('已驳回'); renderAgentOps(el); }
        catch (e) { toast(errMsg(e), true); }
      };
    });
    c.querySelectorAll('.ao-retry, .ao-cancel').forEach(function (b) {
      b.onclick = async function () {
        var isCancel = b.classList.contains('ao-cancel');
        var yes = await aoCapConfirm(isCancel ? '取消任务' : '重试任务',
          isCancel ? '取消后任务终止，不可恢复。确认取消？' : '重试会把任务重新入队并清空尝试次数。确认重试？',
          isCancel ? '确认取消' : '确认重试');
        if (!yes) return;
        try {
          await API('/agentops/jobs/' + encodeURIComponent(b.dataset.id) + (isCancel ? '/cancel' : '/retry'), 'POST', {});
          toast(isCancel ? '已取消' : '已重新入队'); renderAgentOps(el);
        } catch (e) { toast(errMsg(e), true); }
      };
    });

    function renderAoParams(container, skill) {
      var box = container.querySelector('#aoParams'); if (!box) return;
      var hint = container.querySelector('#aoSkillHint');
      var meta = (skills.items || []).find(function (s) { return s.name === skill; }) || {};
      if (hint) hint.textContent = meta.sideEffect ? '对外动作：生成计划后需人工审批才会执行' : '只读：运行后自动出结果';
      box.innerHTML = '';
      (AO_FORM_FIELDS[skill] || []).forEach(function (f) {
        var wrap = document.createElement('div');
        var lab = document.createElement('label'); lab.className = 'muted'; lab.style.fontSize = '12px'; lab.textContent = f.label;
        var elx;
        if (f.type === 'select') {
          elx = document.createElement('select'); elx.className = 'inp';
          (f.options || []).forEach(function (o) { var op = document.createElement('option'); op.value = o; op.textContent = o; elx.appendChild(op); });
        } else if (f.type === 'textarea') {
          elx = document.createElement('textarea'); elx.className = 'inp'; elx.rows = 3;
        } else { elx = document.createElement('input'); elx.className = 'inp'; elx.type = (f.type === 'number' ? 'number' : 'text'); }
        elx.id = 'aop_' + f.key;
        wrap.appendChild(lab); wrap.appendChild(elx); box.appendChild(wrap);
      });
    }

    var aoNew = c.querySelector('#aoNew');
    if (aoNew) aoNew.onclick = function () {
      var f = c.querySelector('#aoForm'); if (!f) return;
      var hidden = f.style.display === 'none';
      f.style.display = hidden ? 'block' : 'none';
      if (hidden && !c.querySelector('#aoSkill').options.length) {
        // 用已拉取的 skills 填充下拉（renderAgentOps 开头已 await 过 /agentops/skills）
        var sel = c.querySelector('#aoSkill');
        (skills.items || []).forEach(function (s) {
          var o = document.createElement('option');
          o.value = s.name; o.textContent = s.name + (s.sideEffect ? ' · 对外(需审批)' : ' · 只读');
          sel.appendChild(o);
        });
        renderAoParams(c, sel.value);
      }
    };
    var aoSkill = c.querySelector('#aoSkill');
    if (aoSkill) aoSkill.onchange = function () { renderAoParams(c, aoSkill.value); };
    var aoCancelForm = c.querySelector('#aoCancelForm');
    if (aoCancelForm) aoCancelForm.onclick = function () { c.querySelector('#aoForm').style.display = 'none'; };
    var aoSubmit = c.querySelector('#aoSubmit');
    if (aoSubmit) aoSubmit.onclick = async function () {
      var sk = c.querySelector('#aoSkill').value;
      if (!sk) return;
      var params = {};
      (AO_FORM_FIELDS[sk] || []).forEach(function (f) {
        var elx = c.querySelector('#aop_' + f.key); if (!elx) return;
        var v = elx.value;
        if (f.type === 'number') v = v === '' ? undefined : Number(v);
        if (v !== undefined && v !== '') params[f.key] = v;
      });
      aoSubmit.disabled = true;
      try {
        var r = await API('/agentops/jobs', 'POST', { skill: sk, params: params });
        var jb = r && r.job; var se = !!(jb && jb.sideEffect);
        c.querySelector('#aoFormMsg').textContent = '已创建任务 ' + (jb ? jb.id : '') + (se ? '（对外动作，已进待审批）' : '（只读，稍后自动完成）');
        AO_TAB = se ? 'approvals' : 'jobs';
        renderAgentOps(el);
      } catch (e) { c.querySelector('#aoFormMsg').textContent = '创建失败：' + errMsg(e); aoSubmit.disabled = false; }
    };
    c.querySelectorAll('.ao-recur').forEach(function (b) {
      b.onclick = async function () {
        b.disabled = true;
        try { await API('/agentops/jobs', 'POST', { skill: b.dataset.sk, params: {} }); toast('已触发 ' + b.dataset.sk); renderAgentOps(el); }
        catch (e) { toast(errMsg(e), true); b.disabled = false; }
      };
    });
  }

  /* ================= 需求雷达（2026-12-01）=================
   * 用户诉求：「全平台搜索和自己货代相匹配的货主找货代的信息、评论，读取出来，解析，
   * 并写好回复，让货代人员可以直接复制粘贴。」
   *
   * 为什么不是「后台替你登录去抓」：平台条款禁止未授权抓取，账号会被限流封号，
   * 代价由用户承担。所以这里把三件费脑的事自动化，把「打开页面」留给用户：
   *   ① 按我方常走航线生成各平台检索式，一键打开（浏览器里本来就登录着）；
   *   ② 书签小工具一键抓当前页可见文本（等于用户自己复制），或直接粘贴；
   *   ③ 解析出「谁在找货代/在问价/在吐槽」，按匹配度排序，并写好评论版+私信版回复。
   * 界面遵守用户偏好：不堆文字引导，每步只留动作与结果。 */
  var RADAR_PLATFORMS = ['xiaohongshu', 'douyin', 'zhihu', 'fob', 'bilibili', 'weibo', 'baidu'];
  var RADAR_STATE = { queries: [], posts: [], platform: 'xiaohongshu', capture: null, stats: null };

  function radarScoreCls(n) {
    var s = Number(n) || 0;
    return s >= 70 ? 'badge badge-done' : (s >= 45 ? 'badge badge-prog' : 'badge badge-gray');
  }

  /* ================= 今日作战清单（数字员工 P0 / 2026-12-03）=================
   * 数据源：GET /api/radar/daily-brief，出参契约见《数字员工自动化方案》5.2①。
   * 合规：人发送、系统备料。这里的动作只有「去搜 / 复制 / 存为线索」，
   * 不出现任何替用户登录或替用户发消息的入口；AI 润色是 P1，首发禁用。
   * 首屏只放三卡 + 必要按钮，长说明收 <details>，不新增导航项或 Tab。
   */
  function radarBriefUrl(u) {
    var s = String(u == null ? '' : u).trim();
    return /^(https?:\/\/|\/)/i.test(s) ? s : '';   // 挡住 javascript: 等危险协议
  }

  function radarFollowUpComment(fu, replies) {
    if (fu && fu.comment) return String(fu.comment);
    var key = fu ? String(fu.postId || fu.id || '') : '';
    var list = Array.isArray(replies) ? replies : [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i] || {};
      if (key && String(r.postId || '') === key) return String(r.comment || '');
    }
    // 后端 B 卡已提供 comment/postId；有 comment 优先逐字复用对应草稿，仅在缺 comment 时才按当日唯一草稿兜底
    return list.length === 1 ? String(list[0].comment || '') : '';
  }

  /** 纯渲染：把 daily-brief 出参拼成三卡 HTML；所有后端字符串一律 esc()。 */
  function radarDailyBriefHtml(brief) {
    var b = brief || {};
    var cards = b.cards || {};
    var queries = Array.isArray(cards.queries) ? cards.queries : [];
    var followUps = Array.isArray(cards.followUps) ? cards.followUps : [];
    var replies = Array.isArray(cards.replies) ? cards.replies : [];
    var head = '<div class="card cv-hero" style="align-items:center">'
      + '<div>'
      + '<h2 style="margin:0;font-size:19px">🎯 今日作战清单 <span class="muted" style="font-size:12px;font-weight:400">' + esc(b.date || '') + '</span></h2>'
      + '<div class="cv-sub">人发送、系统备料：三张卡就是今天要做的三件事，复制后由你在平台里确认发布。<b style="color:var(--green,#0fa968)">零积分</b>。</div>'
      + '</div>'
      + '<div class="cv-act"><span class="badge badge-done">① 去搜</span><span class="badge badge-prog">② 跟进</span><span class="badge badge-gray">③ 回复</span></div>'
      + '</div>'
      + '<div class="cv-stats" style="grid-template-columns:repeat(3,minmax(0,1fr))">'
      + '<div class="cv-stat"><span class="ic">🔍</span><div><div class="n">' + queries.length + '</div><div class="t">A · 今日检索词</div></div></div>'
      + '<div class="cv-stat o"><span class="ic">👥</span><div><div class="n">' + followUps.length + '</div><div class="t">B · 待跟进线索</div></div></div>'
      + '<div class="cv-stat g"><span class="ic">✍️</span><div><div class="n">' + replies.length + '</div><div class="t">C · 待回复话术</div></div></div>'
      + '</div>';
    if (!queries.length && !followUps.length && !replies.length) {
      return head + '<div class="card"><div class="empty" style="padding:22px 0">今天的清单还没准备好，点下面按钮现场补一份（不扣积分）。'
        + '<div style="margin-top:10px"><button class="btn btn-primary btn-sm" data-db-regen>立即生成</button></div></div></div>';
    }
    // 一键工作台：默认只亮前 3 条重点，42 条检索词墙收进折叠区（点击量从 84 降到 3）。
    // 折叠区仍保留原 data-db-go / data-db-copyq 绑定与全部文案（回归契约不变）。
    var topQ = queries.slice(0, 3);
    var focusBar = '<div class="db-focus">'
      + '<div><div class="db-focus-t">今天先搜这 3 条就够了</div>'
      + '<div class="db-focus-s">按「最可能马上找货代」排好，点一下直接打开搜索页</div></div>'
      + '<div class="db-focus-act">'
      + '<button class="btn btn-primary btn-sm" data-db-open-top style="font-weight:700">🔍 一键打开重点</button>'
      + '<button class="btn btn-ghost btn-sm" data-db-copyall>📋 复制全部</button>'
      + '</div></div>';
    var topChips = topQ.map(function (q, i) {
      q = q || {};
      return '<span class="db-chip">' + esc(q.platformName || q.platform || '') + ' <b>' + esc(q.kw || '') + '</b></span>';
    }).join('');
    var foldRows = queries.map(function (q, i) {
      q = q || {};
      var url = radarBriefUrl(q.url);
      return '<div class="db-item" data-db-q="' + i + '">'
        + '<div class="muted" style="font-size:12px">' + esc(q.platformName || q.platform || '') + '</div>'
        + '<div class="db-kw" style="font-size:13px;font-weight:600">' + esc(q.kw || '') + '</div>'
        + (q.why ? '<div class="muted" style="font-size:12px">' + esc(q.why) +'</div>' : '')
        + '<div class="db-actions">'
        + (url ? '<button class="btn btn-primary btn-sm" data-db-go="' + i + '">去搜</button>' : '')
        + '<button class="btn btn-ghost btn-sm" data-db-copyq="' + i + '">复制词</button>'
        + '</div></div>';
    }).join('');
    var cardA = '<section class="card db-card"><h3 style="margin:0 0 8px">🔍 A · 今日检索词 <span class="badge badge-prog">' + queries.length + '</span></h3>'
      + (queries.length
        ? focusBar + '<div>' + topChips + '</div>'
          + '<div class="db-more" data-db-fold-toggle>展开全部 ' + queries.length + ' 条 ▾</div>'
          + '<div class="db-fold" data-db-fold>' + foldRows + '</div>'
        : '<div class="muted" style="font-size:12.5px">今天没有检索词</div>')
      + '</section>';

    var cardB = '<section class="card db-card"><h3 style="margin:0 0 8px">👥 B · 待跟进线索 <span class="badge badge-warn">' + followUps.length + '</span></h3>'
      + (followUps.length ? '<div class="db-focus" style="margin-bottom:10px"><div><div class="db-focus-t">一键存全部线索</div>'
          + '<div class="db-focus-s">已按意向排序，重复公司自动跳过</div></div>'
          + '<div class="db-focus-act"><button class="btn btn-primary btn-sm" data-db-saveall style="font-weight:700">💾 全部存为线索</button></div></div>' : '')
      + (followUps.length ? followUps.map(function (fu, i) {
        fu = fu || {};
        var reasons = Array.isArray(fu.reasons) ? fu.reasons.join(' · ') : (fu.reasons ? String(fu.reasons) : '');
        return '<div class="db-item" data-db-f="' + i + '">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<b style="font-size:13px">' + esc(fu.company || '') + '</b>'
          + '<span class="' + radarScoreCls(fu.score) + '">' + esc(fu.score == null ? '—' : fu.score) + ' 分</span>'
          + (fu.intentLabel ? '<span class="muted" style="font-size:12px">' + esc(fu.intentLabel) + '</span>' : '')
          + '</div>'
          + (reasons ? '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(reasons) + '</div>' : '')
          + '<div class="db-actions">'
          + '<button class="btn btn-ghost btn-sm" data-db-copyc="' + i + '">复制评论</button>'
          + '<button class="btn btn-ghost btn-sm" data-db-lead="' + i + '">存为线索</button>'
          + '</div></div>';
      }).join('') : '<div class="muted" style="font-size:12.5px">今天没有待跟进线索</div>')
      + '</section>';

    var cardC = '<section class="card db-card"><h3 style="margin:0 0 8px">✍️ C · 待回复话术 <span class="badge badge-done">' + replies.length + '</span></h3>'
      + (replies.length ? replies.map(function (r, i) {
        r = r || {};
        return '<div class="db-item" data-db-r="' + i + '">'
          + (r.postId ? '<div class="muted" style="font-size:12px">来源 ' + esc(r.postId) + '</div>' : '')
          + '<div style="font-size:13px;line-height:1.7">' + esc(r.comment || '') + '</div>'
          + '<div class="db-actions">'
          + '<button class="btn btn-ghost btn-sm" data-db-copyr="' + i + '">复制</button>'
          + '<button class="btn btn-ghost btn-sm" disabled title="P1 开放">AI 润色（P1 开放）</button>'
          + '</div></div>';
      }).join('') : '<div class="muted" style="font-size:12.5px">今天没有回复草稿</div>')
      + '</section>';

    return head
      + '<div class="db-grid" style="margin-bottom:14px">' + cardA + cardB + cardC + '</div>'
      + '<details class="db-note"><summary>这份清单怎么来的</summary>'
      + '<div style="padding-top:6px">每天 07:00 按你的优势航线整理，规则生成、零积分。点「复制」代表你确认这条值得回，'
      + '真正的发布仍在平台里由你手动完成；没有官方通道的平台只提供一键打开官网，发布需人工处理。</div></details>';
  }

  /** 渲染 + 事件绑定：只操作 #rdDailyBrief 容器，路由切走后节点消失即静默退出。 */
  function drawRadarDailyBrief(c, brief) {
    var box = c && c.querySelector ? c.querySelector('#rdDailyBrief') : null;
    if (!box) return;
    box.innerHTML = radarDailyBriefHtml(brief);
    var cards = (brief && brief.cards) || {};
    var queries = Array.isArray(cards.queries) ? cards.queries : [];
    var followUps = Array.isArray(cards.followUps) ? cards.followUps : [];
    var replies = Array.isArray(cards.replies) ? cards.replies : [];
    var copy = function (text, msg) {
      if (typeof window.copyText === 'function') window.copyText(text || '', msg);
      else toast('复制功能不可用，请手动选择文本', true);
    };
    // 一键：同时打开前 3 条重点检索词（浏览器可能拦截第 2/3 个弹窗，提示用户放行）
    var openTop = box.querySelector('[data-db-open-top]');
    if (openTop) openTop.onclick = function () {
      var urls = queries.slice(0, 3).map(function (q) { return radarBriefUrl((q || {}).url); }).filter(Boolean);
      if (!urls.length) { toast('重点检索词没有可打开的链接', true); return; }
      var blocked = 0;
      urls.forEach(function (u) { if (!window.open(u, '_blank', 'noopener')) blocked++; });
      if (blocked) toast('已打开 ' + (urls.length - blocked) + ' 个，浏览器拦截了 ' + blocked + ' 个请放行弹窗', true);
      else toast('已打开 ' + urls.length + ' 个搜索页');
    };
    var copyAll = box.querySelector('[data-db-copyall]');
    if (copyAll) copyAll.onclick = function () {
      var text = queries.map(function (q, i) { return (i + 1) + '. ' + ((q || {}).kw || ''); }).join('\n');
      copy(text, '全部检索词已复制');
    };
    var fold = box.querySelector('[data-db-fold]');
    var foldToggle = box.querySelector('[data-db-fold-toggle]');
    if (foldToggle && fold) foldToggle.onclick = function () {
      var open = fold.classList.toggle('open');
      foldToggle.textContent = open ? '收起检索词 ▴' : '展开全部 ' + queries.length + ' 条 ▾';
    };
    box.querySelectorAll('[data-db-go]').forEach(function (b) {
      b.onclick = function () {
        var q = queries[Number(b.dataset.dbGo)] || {};
        var url = radarBriefUrl(q.url);
        if (!url) { toast('该平台暂无网页搜索链接', true); return; }
        var w = window.open(url, '_blank', 'noopener');
        if (!w) toast('浏览器拦截了弹窗，请允许本站弹窗', true);
      };
    });
    box.querySelectorAll('[data-db-copyq]').forEach(function (b) {
      b.onclick = function () { copy(((queries[Number(b.dataset.dbCopyq)] || {}).kw) || '', '检索词已复制'); };
    });
    box.querySelectorAll('[data-db-copyc]').forEach(function (b) {
      b.onclick = function () {
        var fu = followUps[Number(b.dataset.dbCopyc)] || {};
        var comment = radarFollowUpComment(fu, replies);
        if (!comment) { toast('这条暂时没有话术草稿', true); return; }
        copy(comment, '评论已复制，去平台粘贴');
      };
    });
    box.querySelectorAll('[data-db-copyr]').forEach(function (b) {
      b.onclick = function () { copy(((replies[Number(b.dataset.dbCopyr)] || {}).comment) || '', '话术已复制'); };
    });
    // 一键：整批存入线索池（后端去重 + 公司隔离；重复公司会自动跳过）
    var saveAll = box.querySelector('[data-db-saveall]');
    if (saveAll) saveAll.onclick = async function () {
      var items = followUps.filter(function (fu) { return fu && fu.company; }).map(function (fu) {
        var reasons = Array.isArray(fu.reasons) ? fu.reasons.join(' · ') : (fu.reasons ? String(fu.reasons) : '');
        return {
          company: fu.company, platform: fu.source || RADAR_STATE.platform, score: fu.score || 0,
          note: [fu.intentLabel || '', reasons || '', radarFollowUpComment(fu, replies) || ''].filter(Boolean).join(' · ') || '今日作战清单线索',
          raw: radarFollowUpComment(fu, replies) || reasons
        };
      });
      if (!items.length) { toast('没有可存的线索', true); return; }
      saveAll.disabled = true; saveAll.textContent = '存入中…';
      try {
        var r = await API('/radar/leads/batch', 'POST', { items: items });
        toast('已存 ' + (r.created || 0) + ' 条' + (r.skipped ? '，跳过重复 ' + r.skipped + ' 条' : ''));
        saveAll.textContent = '已存 ✓';
      } catch (e) {
        toast(errMsg(e), true);
        saveAll.disabled = false; saveAll.textContent = '💾 全部存为线索';
      }
    };
    box.querySelectorAll('[data-db-lead]').forEach(function (b) {
      b.onclick = async function () {
        var fu = followUps[Number(b.dataset.dbLead)] || {};
        var reasons = Array.isArray(fu.reasons) ? fu.reasons.join(' · ') : (fu.reasons ? String(fu.reasons) : '');
        var note = [fu.intentLabel || '', reasons || '', radarFollowUpComment(fu, replies) || ''].filter(Boolean).join(' · ');
        b.disabled = true;
        try {
          await API('/radar/leads', 'POST', {
            name: '', company: fu.company || '', platform: fu.source || RADAR_STATE.platform,
            score: fu.score || 0, note: note || '今日作战清单线索',
            raw: radarFollowUpComment(fu, replies) || reasons
          });
          toast('已存入客户开发线索池');
          b.textContent = '已存';
        } catch (e) { toast(errMsg(e), true); b.disabled = false; }
      };
    });
    var regen = box.querySelector('[data-db-regen]');
    if (regen) regen.onclick = function () { loadRadarDailyBrief(c); };
  }

  /** GET daily-brief：后端未命中会懒生成兜底；失败也给空态 + 重试入口。 */
  async function loadRadarDailyBrief(c) {
    var box = c && c.querySelector ? c.querySelector('#rdDailyBrief') : null;
    if (!box) return;
    box.innerHTML = '<div class="card"><div class="muted" style="font-size:12.5px">正在整理今天的清单…</div></div>';
    try {
      var brief = await API('/radar/daily-brief');
      drawRadarDailyBrief(c, brief || {});
    } catch (e) {
      drawRadarDailyBrief(c, null);
      toast('今日清单暂时不可用，可点「立即生成」重试', true);
    }
  }

  async function renderRadar(el) {
    var c = el || $('#content');
    capVisualStyle();
    c.innerHTML = '<div class="empty">加载中…</div>';
    var cfg;
    try { cfg = await API('/radar/config'); }
    catch (e) { c.innerHTML = '<div class="empty">需求雷达加载失败：' + esc(errMsg(e)) + '</div>'; return; }
    RADAR_STATE.queries = cfg.queries || [];

    var chips = (cfg.platforms || []).map(function (p) {
      var on = RADAR_PLATFORMS.indexOf(p.key) >= 0;
      return '<span class="tab' + (on ? ' active' : '') + '" data-rpf="' + esc(p.key) + '" title="' + esc(p.note || '') + '">' + esc(p.name) + '</span>';
    }).join('');

    var prof = cfg.profile || {};
    var profText = (prof.originPorts || []).join('/') + ' → ' + (prof.destPorts || []).join('/') +
      '　' + (prof.containers || []).join('/');
    var profNote = prof.fromOrders
      ? '按你近半年订单自动识别'
      : '还没足够订单，先用默认（上海/宁波 → 洛杉矶/汉堡）';

    var qCount = (cfg.queries || []).length;
    var pCount = (cfg.platforms || []).length;
    c.innerHTML = ''
      + '<div class="card cv-hero">'
      +   '<div>'
      +     '<h2 style="margin:0">📡 需求雷达</h2>'
      +     '<div class="cv-sub">你登录着平台，我们负责<b>搜什么、看哪条、怎么回</b>。'
      +       '优势航线：<b style="color:var(--primary,#2b5cff)">' + esc(profText) + '</b>（' + esc(profNote) + '）</div>'
      +   '</div>'
      +   '<div class="cv-act"><button class="btn btn-ghost" id="rdHow">❓ 怎么用</button></div>'
      + '</div>'
      + '<div class="cv-stats">'
      +   '<div class="cv-stat"><span class="ic">🌐</span><div><div class="n">' + pCount + '</div><div class="t">覆盖平台</div></div></div>'
      +   '<div class="cv-stat g"><span class="ic">🔑</span><div><div class="n">' + qCount + '</div><div class="t">现成检索词</div></div></div>'
      +   '<div class="cv-stat o"><span class="ic">🎯</span><div><div class="n">零</div><div class="t">解析积分消耗</div></div></div>'
      +   '<div class="cv-stat r"><span class="ic">⚡</span><div><div class="n">3 步</div><div class="t">搜 → 粘 → 回</div></div></div>'
      + '</div>'
      + '<div class="cv-steps">'
      +   '<span class="cv-step on"><b>1</b> 去平台搜</span><span class="cv-arrow">→</span>'
      +   '<span class="cv-step"><b>2</b> 粘贴内容</span><span class="cv-arrow">→</span>'
      +   '<span class="cv-step"><b>3</b> 解析并回复</span>'
      + '</div>'

      // 今日作战清单：三卡首屏，懒加载；不新增导航项 / Tab
      + '<div id="rdDailyBrief" style="margin-bottom:14px"></div>'

      // ① 检索式
      + '<div class="card cv-card">'
      +   '<h3>① 去平台搜 <span class="cv-count">' + qCount + '</span></h3>'
      +   '<div class="cv-lead">点「去搜」直接打开搜索结果页（你已登录，看到的就是全量）。</div>'
      +   '<div class="tabs" style="margin:0 0 10px;flex-wrap:wrap">' + chips + '</div>'
      +   '<div id="rdQueries"></div>'
      + '</div>'

      // ② 抓取 / 粘贴
      + '<div class="card cv-card">'
      +   '<h3>② 把搜到的内容弄进来</h3>'
      +   '<div class="cv-lead">两种方式任选：<b>粘贴</b>你复制的内容；或装一次<b>抓取书签</b>，在平台页面点一下就传回来。</div>'
      +   '<div class="row2" style="margin-bottom:10px;flex-wrap:wrap">'
      +     '<button class="btn btn-ghost btn-sm" id="rdBookmark">🔖 复制抓取书签</button>'
      +     '<button class="btn btn-ghost btn-sm" id="rdReadCapture">📥 读取最新抓取</button>'
      +     '<span class="muted" style="font-size:12px" id="rdCaptureMsg"></span>'
      +   '</div>'
      +   '<textarea id="rdText" class="inp" rows="6" placeholder="把平台搜索结果、帖子、评论粘到这里（可一次粘多页）"></textarea>'
      +   '<div class="row2" style="margin-top:12px;align-items:center">'
      +     '<button class="btn btn-primary" id="rdScan" style="padding:11px 22px;font-size:15px;font-weight:700;border-radius:10px">🚀 开始解析</button>'
      +     '<button class="btn btn-ghost" id="rdClear">清空</button>'
      +     '<span class="badge badge-done">解析不扣积分</span>'
      +   '</div>'
      + '</div>'

      // ③ 结果
      + '<div class="card cv-card"><h3>③ 解析结果 <span class="muted" style="font-size:12px;font-weight:400">按「谁最可能马上要货代」排序</span></h3>'
      +   '<div id="rdResult"><div class="empty" style="padding:26px 0">粘贴内容并点「开始解析」，这里会出现按匹配度排好的线索与话术</div></div></div>';

    // 平台筛选
    c.querySelectorAll('[data-rpf]').forEach(function (t) {
      t.onclick = function () {
        c.querySelectorAll('[data-rpf]').forEach(function (x) { x.classList.remove('active'); });
        t.classList.add('active');
        RADAR_STATE.platform = t.dataset.rpf;
        drawRadarQueries(c);
      };
    });
    c.querySelector('#rdHow').onclick = radarHowModal;
    c.querySelector('#rdClear').onclick = function () { c.querySelector('#rdText').value = ''; };
    c.querySelector('#rdBookmark').onclick = function () {
      if (typeof window.copyText === 'function') window.copyText(cfg.bookmarklet, '书签已复制：新建书签，地址粘贴进去即可');
      else toast('请手动复制书签代码', true);
    };
    c.querySelector('#rdReadCapture').onclick = async function () {
      var msg = c.querySelector('#rdCaptureMsg');
      try {
        var r = await API('/radar/capture/latest');
        if (!r.capture) { msg.textContent = '还没有抓取记录'; return; }
        c.querySelector('#rdText').value = r.capture.text || '';
        msg.textContent = '已读取 ' + (r.capture.chars || 0) + ' 字（' + fmtTime(r.capture.at) + '）';
      } catch (e) { msg.textContent = errMsg(e); }
    };
    c.querySelector('#rdScan').onclick = async function () {
      var btn = c.querySelector('#rdScan');
      var text = (c.querySelector('#rdText').value || '').trim();
      if (text.length < 10) { toast('先粘贴或抓取平台内容', true); return; }
      btn.disabled = true; btn.textContent = '解析中…';
      try {
        var r = await API('/radar/scan', 'POST', { text: text, platform: RADAR_STATE.platform });
        RADAR_STATE.posts = r.posts || [];
        RADAR_STATE.stats = r.stats || {};
        drawRadarResult(c, r);
      } catch (e) { toast(errMsg(e), true); }
      btn.disabled = false; btn.textContent = '开始解析';
    };
    drawRadarQueries(c);
    loadRadarDailyBrief(c);
  }

  function drawRadarQueries(c) {
    var box = c.querySelector('#rdQueries');
    if (!box) return;
    var rows = RADAR_STATE.queries.filter(function (q) { return q.platform === RADAR_STATE.platform; });
    if (!rows.length) { box.innerHTML = '<div class="muted" style="font-size:13px">该平台暂无检索式</div>'; return; }
    box.innerHTML = rows.map(function (q, i) {
      return '<div class="cv-item">'
        + '<div class="cv-body"><code class="cv-kw" style="background:var(--primary-l,#eef3ff);border:1px solid var(--primary,#2b5cff);border-radius:8px;padding:6px 10px;font-size:13px;color:var(--primary,#2b5cff)">' + esc(q.kw) + '</code>'
        + '<div class="muted" style="font-size:12px;margin-top:5px">' + esc(q.why) + '</div></div>'
        + '<div class="cv-acts">'
        + (q.url
          ? '<button class="btn btn-primary btn-sm" data-rgo="' + i + '">去搜</button>'
          : '<span class="muted" style="font-size:12px">该平台无网页搜索</span>')
        + '<button class="btn btn-ghost btn-sm" data-rcopy="' + i + '">复制词</button>'
        + '</div></div>';
    }).join('');
    box.querySelectorAll('[data-rgo]').forEach(function (b) {
      b.onclick = function () {
        var q = rows[Number(b.dataset.rgo)];
        var w = window.open(q.url, '_blank', 'noopener');
        if (!w) toast('浏览器拦截了弹窗，请允许本站弹窗', true);
      };
    });
    box.querySelectorAll('[data-rcopy]').forEach(function (b) {
      b.onclick = function () {
        var q = rows[Number(b.dataset.rcopy)];
        if (typeof window.copyText === 'function') window.copyText(q.kw, '检索词已复制');
      };
    });
  }

  function drawRadarResult(c, r) {
    var box = c.querySelector('#rdResult');
    if (!box) return;
    var posts = r.posts || [], st = r.stats || {};
    if (!posts.length) { box.innerHTML = '<div class="empty" style="padding:26px 0">没解析出内容，换一段再试</div>'; return; }
    var head = '<div class="cv-stats" style="grid-template-columns:repeat(4,minmax(0,1fr))">'
      + '<div class="cv-stat"><span class="ic">📊</span><div><div class="n">' + (st.total || posts.length) + '</div><div class="t">共解析</div></div></div>'
      + '<div class="cv-stat g"><span class="ic">🎯</span><div><div class="n">' + (st.seek || 0) + '</div><div class="t">明确找货代</div></div></div>'
      + '<div class="cv-stat o"><span class="ic">💬</span><div><div class="n">' + (st.askPrice || 0) + '</div><div class="t">问价线索</div></div></div>'
      + '<div class="cv-stat r"><span class="ic">🔥</span><div><div class="n">' + (st.hot || 0) + '</div><div class="t">高匹配</div></div></div>'
      + '</div>';
    var cards = posts.map(function (p, i) {
      var sig = p.signals || {};
      var lane = (sig.originPorts || []).join('/') + ((sig.destPorts || []).length ? ' → ' + sig.destPorts.join('/') : '');
      return '<div class="cv-tile" style="margin-bottom:10px;border-left:4px solid var(--primary,#2b5cff)">'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">'
        +   '<span class="' + radarScoreCls(p.score) + '" style="font-size:13px;font-weight:800">' + p.score + ' 分</span>'
        +   '<b style="font-size:15px">' + esc(p.intentLabel) + '</b>'
        +   (lane ? '<span class="muted" style="font-size:12px">' + esc(lane) + '</span>' : '')
        +   '<span style="flex:1"></span>'
        +   '<button class="btn btn-ghost btn-sm" data-rlead="' + i + '">存为线索</button>'
        + '</div>'
        + '<div class="muted" style="font-size:12px;margin-bottom:6px">' + esc((p.reasons || []).join(' · ')) + '</div>'
        + '<div style="font-size:13px;line-height:1.7;background:#fafbfd;border-radius:8px;padding:8px 10px;max-height:96px;overflow:auto">' + esc(p.raw) + '</div>'
        + '<div style="margin-top:8px"><b style="font-size:12.5px">评论版</b>'
        +   '<div style="font-size:13px;line-height:1.7;margin:4px 0 6px" data-rcomment="' + i + '">' + esc((p.reply || {}).comment || '') + '</div>'
        +   '<button class="btn btn-primary btn-sm" data-rcopyc="' + i + '" style="font-weight:700">📋 复制评论</button>'
        +   '<button class="btn btn-ghost btn-sm" data-rdm="' + i + '">💬 看私信版</button>'
        +   '<span class="muted" style="font-size:12px" data-rdmmsg="' + i + '"></span>'
        + '</div>'
        + '</div>';
    }).join('');
    box.innerHTML = head + cards;

    box.querySelectorAll('[data-rcopyc]').forEach(function (b) {
      b.onclick = function () {
        var p = posts[Number(b.dataset.rcopyc)];
        if (typeof window.copyText === 'function') window.copyText((p.reply || {}).comment || '', '评论已复制，去平台粘贴');
      };
    });
    box.querySelectorAll('[data-rdm]').forEach(function (b) {
      b.onclick = async function () {
        var i = Number(b.dataset.rdm), p = posts[i];
        var msg = box.querySelector('[data-rdmmsg="' + i + '"]');
        var boxEl = box.querySelector('[data-rcomment="' + i + '"]');
        if (p._dm) {
          boxEl.textContent = p._dm;
          b.textContent = '复制私信';
          b.onclick = function () { if (typeof window.copyText === 'function') window.copyText(p._dm, '私信已复制'); };
          msg.textContent = p._dmSource === 'ai' ? '' : '（规则模板）';
          return;
        }
        b.disabled = true; msg.textContent = '生成中…';
        try {
          var r2 = await API('/radar/reply', 'POST', { post: p.raw, platform: RADAR_STATE.platform });
          p._dm = r2.dm || '';
          p._dmSource = r2.source;
          boxEl.textContent = p._dm;
          b.textContent = '复制私信';
          b.onclick = function () { if (typeof window.copyText === 'function') window.copyText(p._dm, '私信已复制'); };
          msg.textContent = r2.source === 'ai' ? '' : (r2.note || '（规则模板）');
          if (r2.comment && r2.source === 'ai') {
            var cEl = box.querySelector('[data-rcomment="' + i + '"]');
            if (cEl) cEl.textContent = r2.comment;
          }
        } catch (e) { msg.textContent = errMsg(e); }
        b.disabled = false;
      };
    });
    box.querySelectorAll('[data-rlead]').forEach(function (b) {
      b.onclick = async function () {
        var p = posts[Number(b.dataset.rlead)];
        b.disabled = true;
        try {
          await API('/radar/leads', 'POST', {
            name: '', company: '', platform: RADAR_STATE.platform, score: p.score,
            note: (p.intentLabel || '') + ' · ' + (p.reasons || []).join(' · '), raw: p.raw
          });
          toast('已存入客户开发线索池');
          b.textContent = '已存';
        } catch (e) { toast(errMsg(e), true); b.disabled = false; }
      };
    });
  }

  function radarHowModal() {
    var m = modal('<h3>需求雷达怎么用</h3>'
      + '<div style="font-size:13px;line-height:1.95">'
      + '<b>为什么不是全自动</b>：平台条款禁止第三方未授权抓取，账号会被限流封号——代价是你的，这个决定我不替你做。'
      + '所以流程是：<b>你打开页面（已登录），我们负责判断和写话术</b>。<br><br>'
      + '<b>三步</b><br>'
      + '1　选平台 → 点「去搜」，搜索结果页会直接打开；<br>'
      + '2　把结果页内容<b>复制粘贴</b>进来，或先「复制抓取书签」（浏览器书签栏新建一个书签，地址粘进去），'
      + '在平台页面点一下书签，内容就传回来了；<br>'
      + '3　点「开始解析」→ 按匹配度排序 → 复制评论/私信去回。<br><br>'
      + '<b>回复会扣积分吗</b>：解析不扣；点「看私信版」才用 AI 生成（固定 3 分/闲时、6 分/峰时），'
      + '积分不足或 AI 未配置时自动用规则模板，不会失败。'
      + '</div>'
      + '<div class="modal-actions"><button class="btn btn-primary" id="rdHowOk">知道了</button></div>');
    m.querySelector('#rdHowOk').onclick = closeModal;
  }


  // ================= 数字员工（岗位工作流，2026-12-09）=================
  // 用户诉求：「每个岗位点一下启动就自动开始干活，只有数字员工解决不了时才弹给用户」。
  // 后端 routes-digital-staff.js：overview / roles/:id/start / start-all / runs / cancel / retry。
  // 自动推进由主进程引擎驱动，前端只负责展示与三类人工介入：
  //   ① 对外动作待放行（安全闸门，一键通过/驳回）；② 步骤失败（一键继续/重试）；③ 停止运行。
  // 有活跃运行时 2.5s 轮询一次；全部终态即停表，不空转请求。
  var DS_STATUS_CN = { RUNNING: '进行中', WAITING_USER: '需要你确认', NEEDS_HELP: '需要你处理', DONE: '已完成', CANCELLED: '已取消' };
  var DS_STATUS_BADGE = { RUNNING: 'prog', WAITING_USER: 'warn', NEEDS_HELP: 'red', DONE: 'done', CANCELLED: 'gray' };
  var DS_STEP_CN = { PENDING: '未开始', RUNNING: '执行中', WAIT_APPROVAL: '待确认', DONE: '完成', FAILED: '失败' };
  var DS_STEP_BADGE = { PENDING: 'gray', RUNNING: 'prog', WAIT_APPROVAL: 'warn', DONE: 'done', FAILED: 'red' };
  var DS_TIMER = null;
  var DS_BUSY = false;
  // 启动防抖（UI 测试 2026-12-09 缺陷①）：连点「全部启动/启动」会在上一轮
  // 秒级跑完后立刻又起一整轮，运行列表出现重复条目。2.5s 内的重复启动请求直接忽略。
  var DS_LAST_START = 0;
  function dsStartGuard() {
    var now = Date.now();
    if (now - DS_LAST_START < 2500) { toast('启动请求已发出，稍等一下～'); return false; }
    DS_LAST_START = now;
    return true;
  }

  function dsStopTimer() { if (DS_TIMER) { clearInterval(DS_TIMER); DS_TIMER = null; } }

  function dsStepLine(s) {
    var icon = s.status === 'DONE' ? '✅' : (s.status === 'FAILED' ? '❌'
      : (s.status === 'WAIT_APPROVAL' ? '✋' : (s.status === 'RUNNING' ? '⏳' : '○')));
    var extra = '';
    if (s.error) extra = '<div class="cv-m" style="color:var(--red,#e5484d)">' + esc(String(s.error).slice(0, 160)) + '</div>';
    else if (s.status === 'DONE' && s.result && Array.isArray(s.result.tips) && s.result.tips.length) {
      extra = '<div class="cv-m">' + esc(String(s.result.tips[0]).slice(0, 140)) + '</div>';
    }
    return '<div style="display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-bottom:1px dashed rgba(128,128,128,.18)">'
      + '<span style="flex:0 0 auto">' + icon + '</span>'
      + '<div style="flex:1;min-width:0"><b>' + esc(s.title) + '</b> '
      + '<span class="badge badge-' + (DS_STEP_BADGE[s.status] || 'gray') + '">' + esc(DS_STEP_CN[s.status] || s.status) + '</span>'
      + (s.kind === 'job' ? ' <span class="muted" style="font-size:11px">技能任务</span>' : ' <span class="muted" style="font-size:11px">盘点任务</span>')
      + extra + '</div></div>';
  }

  function dsRoleCard(role) {
    var run = role.activeRun || role.lastRun || null;
    var st = run ? run.status : '';
    var doneN = run ? run.steps.filter(function (x) { return x.status === 'DONE'; }).length : 0;
    var total = role.steps.length;
    var pct = run ? Math.round(doneN * 100 / Math.max(1, total)) : 0;
    // 2026-12-14：子账号只读视角——隐藏所有写操作按钮，只看产出与状态
    var canManage = (typeof isCompanyAdmin !== 'function') || isCompanyAdmin();
    var acts;
    if (!canManage) {
      acts = '<span class="badge badge-gray" style="font-size:11px">只读</span>';
    } else if (run && (run.status === 'RUNNING' || run.status === 'WAITING_USER')) {
      acts = '<button class="btn btn-sm btn-ghost ds-cancel" data-id="' + esc(run.id) + '">⏸️ 停止</button>';
    } else if (run && run.status === 'NEEDS_HELP') {
      acts = '<button class="btn btn-sm btn-primary ds-retry" data-id="' + esc(run.id) + '">🔁 继续</button>'
        + '<button class="btn btn-sm btn-ghost ds-cancel" data-id="' + esc(run.id) + '">停止</button>';
    } else {
      acts = '<button class="btn btn-sm btn-primary ds-start" data-role="' + esc(role.id) + '">▶️ 启动</button>';
    }
    var cur = '';
    if (run && run.status === 'RUNNING') {
      var cs = run.steps[run.current];
      if (cs && cs.status !== 'DONE') cur = '<div class="cv-m">当前：' + esc(cs.title) + '</div>';
    } else if (run && run.status === 'WAITING_USER' && run.helpReason) {
      cur = '<div class="cv-m" style="color:var(--amber,#b7791f)">' + esc(run.helpReason) + '</div>';
    } else if (run && run.status === 'NEEDS_HELP' && run.helpReason) {
      cur = '<div class="cv-m" style="color:var(--red,#e5484d)">' + esc(run.helpReason) + '</div>';
    }
    var stepsHtml = (run ? run.steps : role.steps.map(function (s) {
      return { key: s.key, title: s.title, kind: s.kind, status: 'PENDING', error: '', result: null };
    })).map(dsStepLine).join('');
    return '<div class="cv-tile" style="display:flex;flex-direction:column;gap:6px">'
      + '<div class="cv-t">' + role.icon + ' ' + esc(role.name)
      + (run ? ' <span class="badge badge-' + (DS_STATUS_BADGE[st] || 'gray') + '">' + esc(DS_STATUS_CN[st] || st) + '</span>' : '')
      + '</div>'
      + '<div class="cv-m">' + esc(role.desc) + '</div>'
      + '<div style="background:rgba(128,128,128,.15);border-radius:6px;height:8px;overflow:hidden">'
      + '<div style="height:100%;width:' + pct + '%;background:var(--green,#2f9e44);transition:width .4s"></div></div>'
      + '<div class="cv-m">' + (run ? (doneN + '/' + total + ' 步完成 · ' + (run.startedAt ? fmtTime(run.startedAt) : '')) : (total + ' 步工作流 · 尚未运行') ) + '</div>'
      + cur
      + '<details' + (run && (run.status === 'RUNNING' || run.status === 'WAITING_USER' || run.status === 'NEEDS_HELP') ? ' open' : '') + '>'
      + '<summary class="muted" style="font-size:12px;cursor:pointer">工作流步骤</summary>'
      + '<div style="margin-top:4px">' + stepsHtml + '</div></details>'
      + '<div class="cv-acts">' + acts + '</div>'
      + '</div>';
  }

  function dsHelpSection(ov) {
    var appr = (ov.help && ov.help.approvals) || [];
    var fails = (ov.help && ov.help.failures) || [];
    if (!appr.length && !fails.length) return '';
    var h = '<div class="card cv-card" style="border-color:rgba(229,143,50,.55)">'
      + '<h3>🚨 需要你处理（' + (appr.length + fails.length) + '）</h3>'
      + '<div class="cv-lead">数字员工自动干活，只有这两类事会停下来等你：对外动作放行、步骤失败。</div>';
    appr.forEach(function (a) {
      h += '<div class="cv-tile" style="margin-top:8px">'
        + '<div class="cv-t">✋ ' + esc(a.stepTitle) + ' <span class="badge badge-warn">待放行</span></div>'
        + '<div class="cv-m">岗位：' + esc(a.roleId) + ' · 技能：' + esc(a.skill || '') + ' · ' + fmtTime(a.createdAt) + '</div>'
        + '<div class="cv-m">放行后由独立执行器登记执行；驳回则该步骤转为失败、运行等你重试。</div>'
        + '<div class="cv-acts">'
        + '<button class="btn btn-sm btn-primary ds-approve" data-id="' + esc(a.jobId) + '">✅ 通过</button> '
        + '<button class="btn btn-sm btn-ghost ds-reject" data-id="' + esc(a.jobId) + '">驳回</button> '
        + '<a class="btn btn-sm btn-ghost" href="#/agentops">去任务中心</a>'
        + '</div></div>';
    });
    fails.forEach(function (f) {
      h += '<div class="cv-tile" style="margin-top:8px">'
        + '<div class="cv-t">❌ ' + esc(f.stepTitle || '步骤') + ' <span class="badge badge-red">失败</span></div>'
        + '<div class="cv-m">岗位：' + esc(f.roleId) + '</div>'
        + '<div class="cv-m" style="color:var(--red,#e5484d)">' + esc(f.reason || '') + '</div>'
        + '<div class="cv-acts"><button class="btn btn-sm btn-primary ds-retry" data-id="' + esc(f.runId) + '">🔁 继续执行</button></div>'
        + '</div>';
    });
    return h + '</div>';
  }

  function dsHistorySection(items) {
    if (!items || !items.length) return '';
    var h = '<div class="card cv-card"><h3>🕘 最近运行</h3><div class="cv-queue">';
    items.forEach(function (r) {
      h += '<div class="cv-tile">'
        + '<div class="cv-t">' + esc(r.roleId) + ' <span class="badge badge-' + (DS_STATUS_BADGE[r.status] || 'gray') + '">'
        + esc(DS_STATUS_CN[r.status] || r.status) + '</span></div>'
        + '<div class="cv-m">' + fmtTime(r.startedAt) + ' · ' + r.steps.length + ' 步 · '
        + r.steps.filter(function (x) { return x.status === 'DONE'; }).length + ' 步完成</div>'
        + (r.helpReason ? '<div class="cv-m">' + esc(r.helpReason) + '</div>' : '')
        + '</div>';
    });
    return h + '</div></div>';
  }

  /* ---------- 2026-12-15：AI 自动执行台 ----------
   * 一人货代每天 10 票的核心页：把在途订单按「当前步骤归谁 + 有没有数据」分成三类，
   * 人只看中间那类（需要你填），两边交给 AI 或等外部回传。
   * 三类口径由后端 ai-ops.buildPlan() 统一给出，前端只负责展示与触发。 */
  var AIOPS_BUSY = false;
  async function renderAiOps(el) {
    var c = el || $('#content');
    if (AIOPS_BUSY) return;
    AIOPS_BUSY = true;
    try {
      capVisualStyle();
      if (!document.getElementById('aiopsRoot')) {
        c.innerHTML = '<div id="aiopsRoot"><div class="card"><div class="empty">加载中…</div></div></div>';
      }
      var root = document.getElementById('aiopsRoot') || c;
      var plan = await guard(API('/ai-ops/plan'), { counts: {}, autoReady: [], needsYou: [], waiting: [], allDone: [], tips: [] });
      var st = await guard(API('/ai-ops/status'), { enabled: false, lastRun: {}, intervalMin: 5 });
      var counts = plan.counts || {};
      var isAdmin = (typeof isCompanyAdmin === 'function') ? isCompanyAdmin() : false;
      var nAuto = Number(counts.autoReady || 0);

      var h = '<div class="card"><div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between">'
        + '<div><h2 style="margin:0">⚡ AI 自动执行</h2>'
        + '<div class="cv-lead">已回填数据的步骤由 AI 自动推进并留痕，<b>可一键撤销</b>；'
        + '需要你填的步骤不会被碰，对外动作仍走审批。</div></div>'
        + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
        + (isAdmin && nAuto ? '<button class="btn btn-primary" id="aiopsRun">⚡ 推进 ' + nAuto + ' 步</button>' : '')
        + '<button class="btn" id="aiopsRefresh">🔄 刷新</button>'
        + '</div></div>'
        + '<div class="cv-stats" style="margin-top:10px">'
        + '<div class="cv-stat g"><div class="ic">⚡</div><div><div class="n">' + nAuto + '</div><div class="t">可自动推进</div></div></div>'
        + '<div class="cv-stat o"><div class="ic">✋</div><div><div class="n">' + Number(counts.needsYou || 0) + '</div><div class="t">等你处理</div></div></div>'
        + '<div class="cv-stat"><div class="ic">⏳</div><div><div class="n">' + Number(counts.waiting || 0) + '</div><div class="t">等外部回传</div></div></div>'
        + '<div class="cv-stat"><div class="ic">✅</div><div><div class="n">' + Number(counts.allDone || 0) + '</div><div class="t">主轴已完成</div></div></div>'
        + '</div>'
        + (plan.tips && plan.tips.length ? '<div class="cv-m" style="margin-top:8px">' + esc(plan.tips.join(' · ')) + '</div>' : '')
        + '<div class="cv-m muted" style="margin-top:6px;font-size:12px">'
        + (st.enabled ? '⏱ 自动执行已开启：每 ' + esc(String(st.intervalMin)) + ' 分钟扫一次' : '⏸ 自动执行未开启，可手动点上面按钮')
        + (st.lastRun && st.lastRun.at ? ' · 上次 ' + esc(String(new Date(st.lastRun.at).toLocaleString())) + ' 推进 ' + esc(String(st.lastRun.advanced || 0)) + ' 步' : '')
        + '</div></div>';

      h += aiopsList('⚡ 可自动推进（AI 处理，你不用管）', plan.autoReady || [], 'g', isAdmin ? 'aiopsRunOne' : '');
      h += aiopsList('✋ 需要你处理（缺回填数据，球在你手上）', plan.needsYou || [], 'o', '');
      h += aiopsList('⏳ 等外部回传（客户 / 车队 / 报关行，不用管）', plan.waiting || [], '', '');

      root.innerHTML = h;
      var rr = document.getElementById('aiopsRun');
      if (rr) rr.onclick = function () { aiopsRun(null, rr, renderAiOps); };
      var rf = document.getElementById('aiopsRefresh');
      if (rf) rf.onclick = function () { renderAiOps(el); };
      Array.prototype.forEach.call(document.querySelectorAll('[data-aiops-one]'), function (b) {
        b.onclick = function () { aiopsRun([b.getAttribute('data-aiops-one')], b, renderAiOps); };
      });
    } finally { AIOPS_BUSY = false; }
  }

  function aiopsList(title, items, tone, btnCls) {
    var color = tone === 'g' ? 'var(--green,#0fa968)' : tone === 'o' ? 'var(--orange,#f59a23)' : 'var(--primary)';
    var rows = (items || []).map(function (x) {
      return '<tr><td><b>' + esc(x.name || x.projectId) + '</b>'
        + '<div class="muted" style="font-size:11.5px">' + esc(x.customer || '—')
        + (x.orderNo ? ' · ' + esc(x.orderNo) : '') + '</div></td>'
        + '<td class="nowrap muted">' + esc(x.stepTitle || '—') + '</td>'
        + '<td class="nowrap"><span class="badge ' + (tone === 'g' ? 'badge-done' : tone === 'o' ? 'badge-warn' : 'badge-prog') + '">'
        + (x.role === 'ADMIN' ? '我方' : x.role === 'CLIENT' ? '客户' : x.role === 'FLEET' ? '车队' : x.role || '—') + '</span></td>'
        + '<td class="nowrap" style="text-align:right">'
        + '<a class="btn btn-ghost btn-sm" href="#/orders/' + encodeURIComponent(x.projectId) + '" style="font-size:11px;padding:3px 8px">打开</a>'
        + (btnCls && x.stepId ? '<button class="btn btn-primary btn-sm" style="font-size:11px;padding:3px 8px;margin-left:6px" data-aiops-one="'
            + esc(x.projectId) + '">推进</button>' : '')
        + '</td></tr>';
    }).join('');
    return '<div class="card"><h3 style="margin-top:0;color:' + color + '">' + esc(title)
      + ' <span class="muted" style="font-weight:400">(' + (items || []).length + ')</span></h3>'
      + (rows
          ? '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse">'
            + '<tr class="muted" style="font-size:11.5px;text-align:left"><th>订单</th><th>当前步骤</th><th>归属</th><th></th></tr>'
            + rows + '</table></div>'
          : '<div class="empty" style="padding:14px">暂无</div>')
      + '</div>';
  }

  function aiopsRun(projectIds, btn, redraw) {
    if (btn) { btn.disabled = true; btn.textContent = '推进中…'; }
    API('/ai-ops/auto-advance', 'POST', projectIds ? { projectIds: projectIds } : {})
      .then(function (r) {
        toast('已自动推进 ' + (r.ok || 0) + ' 步' + (r.skipped && r.skipped.length ? '，跳过 ' + r.skipped.length + ' 步' : ''));
        if (redraw) redraw();
      })
      .catch(function (e) {
        toast('推进失败：' + ((e && (e.bodyMessage || e.message)) || e), true);
        if (btn) { btn.disabled = false; btn.textContent = '推进'; }
      });
  }

  async function renderDigitalStaff(el) {
    var c = el || $('#content');
    if (DS_BUSY) return;
    DS_BUSY = true;
    try {
      capVisualStyle();
      if (!document.getElementById('dsRoot')) {
        // 外层只做挂载点（不套 card），内部 h 本身自带 card，避免卡片套卡片。
        c.innerHTML = '<div id="dsRoot"><div class="card"><div class="empty">加载中…</div></div></div>';
      }
      var root = document.getElementById('dsRoot') || c;
      var ov = await guard(API('/digital-staff/overview'), { roles: [], counts: {}, help: { approvals: [], failures: [] }, configIssues: [] });
      var hist = await guard(API('/digital-staff/runs?limit=8'), { items: [] });
      var counts = ov.counts || {};
      var issues = (ov.configIssues && ov.configIssues.length)
        ? '<div class="cv-m" style="color:var(--red,#e5484d)">配置问题：' + esc(ov.configIssues.join('、')) + '</div>' : '';
      var h = '<div class="card"><div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between">'
        + '<div><h2 style="margin:0">🤖 数字员工 · 岗位工作流</h2>'
        + '<div class="cv-lead">点「启动」后由引擎自动逐步推进，无需你一步步操作；只有'
        + '<b>对外动作待放行</b>或<b>步骤失败</b>才会停下来找你。</div></div>'
        + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
        + '<span class="badge badge-prog">进行中 ' + esc(String(counts.active || 0)) + '</span>'
        + '<span class="badge badge-warn">待确认 ' + esc(String(counts.waitingUser || 0)) + '</span>'
        + '<span class="badge badge-red">需处理 ' + esc(String(counts.needsHelp || 0)) + '</span>'
        + (typeof isCompanyAdmin === 'function' && isCompanyAdmin() ? '<button class="btn btn-primary" id="dsStartAll">▶️ 全部启动</button>' : '')
        + '<button class="btn" id="dsCollect" style="margin-left:6px">🔍 立即巡检社媒</button>'
        + '</div></div>' + issues + '</div>';
      h += dsHelpSection(ov);
      // 真实成果（2026-12-10）：社媒情报抓到的线索 / 待你确认的回复 / 已发回执，直接可见。
      try {
        var oo = await guard(API('/agent-outcomes/overview'), { total:0, leads:0, replies:0, needsHuman:0, keywords:[] });
        var ol = await guard(API('/agent-outcomes/list?limit=12'), { items:[] });
        h += '<div class="card cv-card"><h3>🎯 真实成果 · 社媒情报</h3>'
          + '<div class="cv-lead">' + (oo.connected
              ? '✅ 已连接 ' + esc(String((oo.connectedPlatforms||[]).length)) + ' 个社媒登录态——全量扫描 + 评论区检查已开启。'
              : '⚠️ 未连接社媒登录态，当前只能扫 B 站公开搜索（拿不到评论）。')
            + ' 只保留最近 ' + esc(String(oo.maxAgeDays||2)) + ' 天的信息。回复草稿需你确认后才发送，绝不冒充“已回复”。</div>'
          + '<div class="cv-stats"><div class="cv-stat"><div class="ic">📥</div><div><div class="n">' + esc(String(oo.leads||0)) + '</div><div class="t">线索候选</div></div></div>'
          + '<div class="cv-stat o"><div class="ic">✋</div><div><div class="n">' + esc(String(oo.needsHuman||0)) + '</div><div class="t">待你确认</div></div></div>'
          + '<div class="cv-stat g"><div class="ic">✅</div><div><div class="n">' + esc(String(oo.replies||0)) + '</div><div class="t">已发送</div></div></div></div>'
          // 平台覆盖表：哪些能扫、哪些要登录，一目了然
          + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin:8px 0">'
          + (oo.platforms||[]).map(function(p){
              var on = p.connected;
              var tip = on ? '已连接登录态：全量扫描 + 评论区'
                : (p.publicSearch ? '无需登录即可扫描（抓公开内容）' : '需连接登录态才能抓取');
              return '<span class="badge ' + (on ? 'badge-done' : (p.publicSearch ? 'badge-prog' : 'badge-gray')) + '" title="' + esc(tip) + '">'
                + esc(p.label) + (on ? ' ✓' : (p.publicSearch ? ' ·可扫' : ' 🔒需登录')) + '</span>';
            }).join('')
          + '</div>'
          // 2026-12-14：用户反馈「写着要粘贴 Cookie，但找不到粘的地方」。
          // 这里给一个直接跳转按钮，并说明具体步骤，不用再去工具箱里翻。
          + '<div class="cv-m" style="font-size:12px;margin-bottom:6px">'
          +   '<b>·可扫</b> = 不用登录就能抓公开内容；<b>🔒需登录</b> = 要粘贴 Cookie 才能抓。'
          +   '福步论坛、B站属于前者，已自动在扫描。'
          +   ((oo.connectedPlatforms||[]).length < (oo.platforms||[]).length
              ? ' <button class="btn" id="dsGoConnect" style="font-size:12px;padding:3px 10px;margin-left:4px">去连接需登录的平台 →</button>'
              : '')
          + '</div>'
          // 通道健康（2026-12-11）：平台接口改版时会静默失效，这里显式暴露状态
          + (function(){
              var hh = oo.health;
              if (!hh || !hh.results) return '<div class="cv-m" style="font-size:12px;margin-bottom:6px">'
                + '<button class="btn" id="dsHealth" style="font-size:12px;padding:4px 10px">检查抓取通道</button>'
                + ' <span class="muted">接口改版时会失效，建议偶尔点一下</span></div>';
              var bad = [];
              var good = [];
              Object.keys(hh.results).forEach(function(k){
                var r = hh.results[k];
                if (r.ok) good.push(r.label + '(' + r.items + ')');
                else if (r.error !== 'need_login') bad.push(r.label + '：' + r.error);
              });
              var when = hh.at ? new Date(hh.at).toLocaleString('zh-CN',{hour12:false}) : '';
              return '<div class="cv-m" style="font-size:12px;margin-bottom:6px">'
                + '<b>通道状态</b>（' + esc(when) + '）：'
                + (good.length ? '<span style="color:#0f9d58">正常 ' + esc(good.join('、')) + '</span>' : '')
                + (bad.length ? '<span style="color:#b42318;margin-left:8px">异常 ' + esc(bad.join('；')) + '</span>' : '')
                + (bad.length ? ' <span class="muted">（平台接口可能已改版，需重新适配）</span>' : '')
                + ' <button class="btn" id="dsHealth" style="font-size:12px;padding:4px 10px;margin-left:6px">重新检查</button>'
                + '</div>';
            })();
        // 2026-12-11 修复（列表被"待办"冲淡）：原来 lead 和它的 NEEDS_HUMAN 待办各占一行，
        // 8 条里只有 4 条是真实线索，用户看到的全是重复标题。
        // 现在：只渲染 lead 行，"已处理"按钮直接挂在 lead 卡上（用 relatedId 找到对应待办）。
        var allItems = ol.items || [];
        // 建立 relatedId -> 待办 的索引，供 lead 卡上的"已处理"按钮使用
        var taskByRelated = {};
        allItems.forEach(function(x){ if (x.kind === 'task' && x.relatedId) taskByRelated[x.relatedId] = x; });
        var its = allItems.filter(function(x){ return x.kind === 'lead'; }).slice(0, 8);
        if (its.length) {
          // 2026-12-11：线索卡改为「能直接用」——显示完整回复草稿 + 一键复制 + 时效。
          // 原来只截 120 字、没有复制按钮，用户还得自己选中复制，等于没做完。
          function ageTxt(ts) {
            if (!ts) return '';
            var h2 = (Date.now() - ts) / 3600000;
            if (h2 < 1) return Math.round(h2 * 60) + ' 分钟前';
            if (h2 < 24) return h2.toFixed(1) + ' 小时前';
            return Math.round(h2 / 24) + ' 天前';
          }
          h += its.map(function(x){
            var url = x.sourceUrl ? '<a href="' + esc(x.sourceUrl) + '" target="_blank" rel="noopener">查看原帖 →</a>' : '';
            var age = x.publishedAt ? '<span class="cv-count" title="发布时间">' + esc(ageTxt(x.publishedAt)) + '</span>' : '';
            var srcTag = x.source ? '<span class="badge badge-gray" style="font-size:11px">' + esc(x.source) + '</span>' : '';
            // 回复草稿：lead 才有；完整显示（最多 300 字），并给复制按钮
            var draftHtml = '';
            var draftText = '';
            if (x.kind === 'lead' && x.replyDraft) {
              var rd = x.replyDraft;
              if (typeof rd === 'string' && rd.charAt(0) === '{') {
                try { var o = JSON.parse(rd); draftText = o.comment || o.dm || ''; } catch (e) { draftText = rd; }
              } else { draftText = String(rd); }
              draftHtml = '<div class="cv-m" style="margin-top:6px;background:#f7f9ff;border-radius:8px;padding:8px;white-space:pre-wrap;font-size:12.5px">'
                + esc(String(draftText).slice(0, 300)) + '</div>';
            }
            return '<div class="cv-item"><div class="cv-body">'
              + '<div class="cv-kw">' + esc(x.title || '需求') + ' ' + age + ' ' + srcTag + '</div>'
              + '<div class="cv-m">' + esc(String(x.detail || '').slice(0, 160)) + '</div>' + draftHtml + '</div>'
              + '<div class="cv-acts">'
              + (draftText ? '<button class="btn btn-primary ds-copy" data-txt="' + esc(String(draftText).slice(0, 300)) + '">复制回复</button>' : '')
              // "已处理"按钮：lead 本身不是待办，对应待办在 taskByRelated 里（用 relatedId 关联）
              + (function(){
                  var tk = taskByRelated[x.id];
                  return tk ? '<button class="btn ds-handle" data-id="' + esc(tk.id) + '">已处理</button>' : '';
                })()
              + url + '</div></div>';
          }).join('');
        } else { h += '<div class="empty">还没有情报。点上方「立即巡检社媒」抓一轮。</div>'; }
        h += '</div>';
      } catch (e) { /* 成果区失败不影响岗位工作流主界面 */ }
      h += '<div class="card cv-card"><h3>👥 岗位（' + ((ov.roles || []).length) + '）</h3>'
        + '<div class="cv-queue" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px">'
        + (ov.roles || []).map(dsRoleCard).join('') + '</div></div>';
      h += dsHistorySection(hist.items);
      root.innerHTML = h;

      // ---- 事件绑定 ----
      // 跳到连接器页（2026-12-14）：用户看到"需登录"却不知道去哪操作，给直达入口
      var gc = document.getElementById('dsGoConnect');
      if (gc) gc.onclick = function () {
        location.hash = '#/integration';
        toast('在连接器页找到对应平台，点「+」→ 选「粘贴 Cookie 连接」');
      };
      // 通道健康检查（2026-12-11）：手动触发一次，把真实可用性显示出来
      var dh = document.getElementById('dsHealth');
      if (dh) dh.onclick = async function () {
        dh.disabled = true; dh.textContent = '检查中…';
        try {
          var r = await API('/agent-outcomes/health', 'POST', {});
          var res = r.results || {};
          var bad = Object.keys(res).filter(function(k){ return !res[k].ok && res[k].error !== 'need_login'; });
          toast(bad.length ? (bad.length + ' 个通道异常，详见页面提示') : '全部通道正常', bad.length > 0);
        } catch (e) { toast(errMsg(e), true); }
        renderDigitalStaff(c);
      };
      var dc = document.getElementById('dsCollect');
      if (dc) dc.onclick = async function () {
        dc.disabled = true; dc.textContent = '巡检中…';
        try {
          var r = await API('/agent-outcomes/collect', 'POST', {});
          toast('巡检完成：扫描 ' + (r.scanned||0) + ' 条，新增线索 ' + (r.leads||0) + ' 条'
            + ((r.errors&&r.errors.length) ? '（' + r.errors.length + ' 项失败，见台账）' : ''));
        } catch (e) { toast(errMsg(e), true); }
        dc.disabled = false; dc.textContent = '🔍 立即巡检社媒';
        renderDigitalStaff(c);
      };
      // 一键复制回复草稿（2026-12-11）：优先用 navigator.clipboard，失败退回 execCommand。
      root.querySelectorAll('.ds-copy').forEach(function (b) {
        b.onclick = async function () {
          var txt = b.dataset.txt || '';
          if (!txt) return;
          var okCopy = false;
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              await navigator.clipboard.writeText(txt); okCopy = true;
            }
          } catch (e) { okCopy = false; }
          if (!okCopy) {
            try {
              var ta = document.createElement('textarea');
              ta.value = txt; ta.style.position = 'fixed'; ta.style.left = '-9999px';
              document.body.appendChild(ta); ta.select();
              okCopy = document.execCommand('copy');
              document.body.removeChild(ta);
            } catch (e2) { okCopy = false; }
          }
          toast(okCopy ? '回复已复制，去原帖粘贴即可' : '复制失败，请手动选中复制', !okCopy);
        };
      });
      root.querySelectorAll('.ds-handle').forEach(function (b) {
        b.onclick = async function () {
          b.disabled = true;
          try { await API('/agent-outcomes/' + encodeURIComponent(b.dataset.id) + '/handle', 'POST', { status:'DONE' }); toast('已标记处理'); }
          catch (e) { toast(errMsg(e), true); }
          renderDigitalStaff(c);
        };
      });
      var sa = document.getElementById('dsStartAll');
      if (sa) sa.onclick = async function () {
        if (!dsStartGuard()) return;
        sa.disabled = true;
        try {
          var r = await API('/digital-staff/start-all', 'POST', {});
          toast('已启动 ' + (r.started || []).length + ' 个岗位' + ((r.skipped || []).length ? '（' + r.skipped.length + ' 个已在运行）' : ''));
        } catch (e) { toast(errMsg(e), true); }
        sa.disabled = false;
        renderDigitalStaff(c);
      };
      root.querySelectorAll('.ds-start').forEach(function (b) {
        b.onclick = async function () {
          if (!dsStartGuard()) return;
          b.disabled = true;
          try {
            await API('/digital-staff/roles/' + encodeURIComponent(b.dataset.role) + '/start', 'POST', {});
            toast('已启动，数字员工开始干活');
          } catch (e) { toast(errMsg(e), true); }
          renderDigitalStaff(c);
        };
      });
      root.querySelectorAll('.ds-cancel').forEach(function (b) {
        b.onclick = async function () {
          var yes = await aoCapConfirm('停止运行？', '当前步骤会被取消，已完成的步骤结果保留。', '停止');
          if (!yes) return;
          try { await API('/digital-staff/runs/' + encodeURIComponent(b.dataset.id) + '/cancel', 'POST', {}); toast('已停止'); }
          catch (e) { toast(errMsg(e), true); }
          renderDigitalStaff(c);
        };
      });
      root.querySelectorAll('.ds-retry').forEach(function (b) {
        b.onclick = async function () {
          b.disabled = true;
          try { await API('/digital-staff/runs/' + encodeURIComponent(b.dataset.id) + '/retry', 'POST', {}); toast('已继续执行'); }
          catch (e) { toast(errMsg(e), true); }
          renderDigitalStaff(c);
        };
      });
      root.querySelectorAll('.ds-approve').forEach(function (b) {
        b.onclick = async function () {
          b.disabled = true;
          try {
            await API('/agentops/jobs/' + encodeURIComponent(b.dataset.id) + '/approve', 'POST', {});
            toast('已放行，数字员工将继续下一步');
          } catch (e) { toast(errMsg(e), true); b.disabled = false; }
          renderDigitalStaff(c);
        };
      });
      root.querySelectorAll('.ds-reject').forEach(function (b) {
        b.onclick = async function () {
          var yes = await aoCapConfirm('驳回这个对外动作？', '驳回后该步骤视为失败，运行会停下等你处理。', '驳回');
          if (!yes) return;
          try {
            await API('/agentops/jobs/' + encodeURIComponent(b.dataset.id) + '/reject', 'POST', { reason: '数字员工面板驳回' });
            toast('已驳回');
          } catch (e) { toast(errMsg(e), true); }
          renderDigitalStaff(c);
        };
      });

      // ---- 轮询：有活跃运行才续表，全部终态自动停 ----
      // 退出条件必须同时看「容器还在」与「当前路由仍是 #/dstaff」：
      // #content 是跨路由复用的容器，离开本页后它依然 isConnected，只判容器会让
      // 定时器把别的页面盖回数字员工页（UI 测试 2026-12-09 缺陷③）。
      dsStopTimer();
      var busy = (counts.active || 0) > 0 || (counts.waitingUser || 0) > 0;
      if (busy) {
        DS_TIMER = setInterval(function () {
          if (!c.isConnected || (location.hash || '').indexOf('#/dstaff') !== 0) { dsStopTimer(); return; }
          renderDigitalStaff(c);
        }, 2500);
      }
    } finally {
      DS_BUSY = false;
    }
  }

  /* 2026-11-06：dest/release/sos/disruption 此前只在 __CAP_TITLES 与 __CAP_MOUNT 里，
     __CAP_PAGES 无此 4 键。手敲 #/dest 时宿主 route() 会显示标题「目的港费用」
     却落到 renderDashboard，书签/链接标题与内容错位。
     这些 render 的签名是 (容器)，而宿主分发表调用时传的是 arg（hash 第二段），
     直接注册会把字符串当 DOM 容器导致 c.innerHTML 报错，故统一包一层忽略 arg、
     显式传 #content。侧栏入口由 injectNav 独立控制，这样只修 hash 直达、不新增导航项，
     符合「能力埋进流程节点、避免功能重叠」的既有偏好。 */
  function asPage(fn) {
    return function () { return fn($('#content')); };
  }
  window.__CAP_PAGES = {
    pulse: renderPulse,
    capacity: renderCapacity,
    chain: renderChain,
    credit: renderCredit,
    whitelabel: renderWhitelabel,
    agentnet: renderAgentnet,
    promise: renderPromise,
    compare: renderCompare,
    coload: renderCoload,
    agentops: renderAgentOps,
    dstaff: renderDigitalStaff,
    aiops: renderAiOps,
    dest: asPage(renderDest),
    release: asPage(renderRelease),
    sos: asPage(renderSos),
    disruption: asPage(renderDisruption),
    radar: renderRadar
  };
  /* P1-1 能力页权限判定：供 index.html 的 route() 在渲染能力页前调用，
     防止子账户手敲 hash（如 #/whitelabel）绕过侧栏/工具箱隐藏直达能力页。
     口径与上方工具箱 canSeeTool 完全一致：
       · mod: null      → 纯工具，全员可见；
       · mod: '模块键'  → 走宿主 canSeeModule（如 finance / customers / documents）；
       · 'mainOnly'     → 只给主账户 / 平台管理员（isCompanyAdmin）。
     键名刻意与 __CAP_PAGES 对齐；不在本表的页一律按「不拦截」放行（交给既有路由/MAIN_ONLY 逻辑）。 */
  var CAP_PERM = {
    pulse: null, capacity: null, chain: null, promise: null, compare: null, coload: null,
    dest: null, release: null, sos: null, disruption: null,
    credit: 'finance', agentnet: 'customers', whitelabel: 'mainOnly',
    // 数字员工/Agent任务中心：mainOnly（公司主账户或真平台管理员），后端按公司隔离
    agentops: 'mainOnly',
    dstaff: null,   // 2026-12-14：所有登录用户可看产出；启动/配置按钮按 isAdmin 隐藏
    aiops: 'orders', // 2026-12-15：AI 自动执行属订单域；执行按钮另按 isAdmin 收口
    // 需求雷达产出的是客户线索，按客户口径管控（与客户开发一致）
    radar: 'customers'
  };
  window.__CAP_CAN_SEE = function (page) {
    var m = CAP_PERM[page];
    if (m === undefined) return false;                                 // 未登记能力页默认拒绝（2026-12-09 收口）
    if (m === 'platformOnly') return typeof isPlatformAdmin === 'function' ? isPlatformAdmin() : true;
    if (m === 'mainOnly') return typeof isCompanyAdmin === 'function' ? isCompanyAdmin() : true;
    if (!m) return true;                                               // mod:null → 全员可见
    return typeof canSeeModule === 'function' ? canSeeModule(m) : true;
  };
  // 这四个能力不再作为左侧独立导航项；改为在对应流程节点内挂载（"埋进流程节点"）。
  // index.html 的节点面板通过 window.__CAP_MOUNT 调用，并传入挂载容器，使其渲染在节点内而非整页。
  window.__CAP_MOUNT = {
    dest: renderDest, release: renderRelease, disruption: renderDisruption, sos: renderSos,
    capacity: renderCapacity, agentnet: renderAgentnet, promise: renderPromise,
    // 需求雷达并入「客户开发」模块作为 Tab（不再单独出现在工具箱）
    radar: renderRadar
  };
  // 这些能力不再作为左侧独立导航项，改为「埋进」对应流程节点内（用户要求：并入流程，避免功能重叠）。
  // key = 流程节点稳定键；value = 该节点面板内嵌的能力页列表。
  //   arrive（到港/目的港）→ 目的港费用 + 交付与货权 + 海外代理
  //   dispatch（派车/车队调度）→ 救急工单 + 车队档期
  //   load_bl（装船交单）→ 承诺与兑现（甩柜/变更在本节点以「本步事件」折叠，不嵌整页）
  //   单单一致不设独立页：单证区出现 ≥2 份单证时自动复验并就地告警。
  window.__CAP_MOUNT_BY_KEY = {
    arrive: ['dest', 'release', 'agentnet'],
    dispatch: ['sos', 'capacity'],
    load_bl: ['disruption', 'promise']
  };
  window.__CAP_TITLES = {
    compare: '多家比价', coload: '拼舱分摊',
    pulse: '港口情报', capacity: '车队档期',
    chain: '执行链', credit: '垫资红线', whitelabel: '白牌站',
    agentnet: '海外代理', promise: '承诺与兑现', agentops: 'Agent 任务中心',
    dstaff: '数字员工',
    aiops: 'AI 自动执行',
    dest: '目的港费用', release: '交付与货权', sos: '救急工单',
    disruption: '甩柜与变更 · 定责与变更成本测算',
    radar: '需求雷达'
  };
  window.__CAP_NAV = injectNav;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectNav);
  else injectNav();
})();
