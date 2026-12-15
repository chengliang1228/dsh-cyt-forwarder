// 通知中心（site-spec 第 8/9 节：变量字典 + 发送语义）
// 同时承载跨模块共享工具（logOp / httpError / 数据范围 / 分页 / 日期金额助手）——
// 原因：server.js 与 store.js 只允许约定内的少量改动，无法新增 common.js；
// 依赖方向保持单向（numbering/status/fin/各路由 -> notify，notify 不反向依赖），无循环 require。
const { data, persist, newId } = require('./store');

// ================= 共享工具 =================

/** 带 HTTP 状态与错误码的错误；extra 会合并进响应体（如 invalid_transition 的 message） */
function httpError(status, code, extra) {
  const e = new Error(code);
  e.status = status;
  e.code = code;
  if (extra) e.extra = extra;
  return e;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function todayStr() { const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function dayOf(ts) { const d = new Date(ts == null ? Date.now() : ts); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function fmtDateTime(ts) {
  const d = new Date(ts == null ? Date.now() : ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** YYYY-MM-DD 且是真实存在的日期 */
function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00');
  return !isNaN(d.getTime()) && dayOf(d.getTime()) === s;
}

/**
 * 数据范围过滤（site-spec-v5-accounts-delta §4.2）：返回可见 projectId 集合；null = 不过滤。
 *
 * P5 新增语义（向后兼容，老数据缺省走原逻辑）：
 *   'ALL'  → 公司全部项目（companyId 下的所有用户所拥有/参与的项目）；无 companyId 时退化为 null
 *   'OWN'  → 仅 ownerId===本人 或 members 中含本人的项目（P5 语义；原 own 只看 owner）
 *   'dept' → 保留 P1 语义不变（owner 同 dept）
 *   其它/缺省 → null（不过滤，主账户即走这里）
 * 注：dataScope 先做大小写归一化再比较——routes-system.js 历史上下发的是小写
 *     own/dept/all，不归一化会落到「不过滤」分支，多公司部署下等于越权可见全库。
 */
/**
 * AQ-5：一次性构建 projectId → 成员索引，供 GET /api/projects 的可见性判定与角色回写复用。
 * 原实现每个项目都 Object.values(data.members).some/find 一遍，P 单 × M 成员 = O(P×M)；
 * 2000 单实测 1088ms。构建一次索引后两处都变 O(1) 查表。
 * 三个集合职责分开，避免把「曾是该成员（含软删）」和「当前有效成员」混为一谈：
 *   · userIds    —— 当前有效成员 userId（visibleProjectIds 用，排除 deleted）
 *   · roles      —— 当前有效成员的 roleInProject（getProjectRole 用）
 *   · anyUserIds —— 含软删的历史成员（everMember 用，老数据跨端归档语义）
 * 预置所有项目（含无成员项目），调用方拿到 index 后可完全信任它、不再逐单全表扫描。
 */
function buildProjectMemberIndex() {
  const idx = new Map();
  Object.values(data.projects || {}).forEach(p => {
    if (p && p.id) idx.set(p.id, { userIds: new Set(), roles: new Map(), anyUserIds: new Set() });
  });
  Object.values(data.members || {}).forEach(m => {
    if (!m || !m.projectId) return;
    let e = idx.get(m.projectId);
    if (!e) { e = { userIds: new Set(), roles: new Map(), anyUserIds: new Set() }; idx.set(m.projectId, e); }
    if (m.userId) e.anyUserIds.add(m.userId);
    if (!m.deleted && m.userId) {
      e.userIds.add(m.userId);
      e.roles.set(m.userId, m.roleInProject); // 原 getProjectRole 原样返回（含 undefined），此处不裁剪
    }
  });
  return idx;
}

function visibleProjectIds(user, includeDeleted, index) {
  if (!user) return null;
  // 统一缺省（2026-12-09）：未设置 dataScope 时主账户 ALL、非主账户 OWN；
  // 不再以 'all' 兜底（老数据子账户会被误放全公司项目）。
  const scopeRaw = String(user.dataScope || '').trim().toUpperCase();
  const scope = (scopeRaw === 'ALL' || scopeRaw === 'OWN' || scopeRaw === 'DEPT') ? scopeRaw : (user.isMain ? 'ALL' : 'OWN');
  const skipDel = p => { if (!p) return true; if (!includeDeleted && p.deleted) return true; return false; };
  // 有索引 → O(1) 取该项目的有效成员；无索引 → 保持原逐条扫描语义（其他调用方行为不变）。
  const activeMemberIds = pid => {
    const e = index ? index.get(pid) : null;
    if (e) return e.userIds;
    const s = new Set();
    Object.values(data.members).forEach(m => {
      if (m && !m.deleted && m.projectId === pid && m.userId) s.add(m.userId);
    });
    return s;
  };
  if (scope === 'ALL') {
    if (!user.companyId) return null; // 老数据未迁移：不过滤，保持既有行为
    const members = new Set([user.companyId]);
    Object.values(data.users).forEach(u => { if (u && !u.deleted && u.companyId === user.companyId) members.add(u.id); });
    const ids = new Set();
    Object.values(data.projects).forEach(p => {
      if (skipDel(p)) return;
      if (members.has(p.ownerId)) { ids.add(p.id); return; }
      for (const uid of activeMemberIds(p.id)) {
        if (members.has(uid)) { ids.add(p.id); break; }
      }
    });
    return ids;
  }
  if (scope === 'OWN') {
    const ids = new Set();
    Object.values(data.projects).forEach(p => {
      if (skipDel(p)) return;
      if (p.ownerId === user.id) { ids.add(p.id); return; }          // 本人 owner
      if (activeMemberIds(p.id).has(user.id)) ids.add(p.id);          // 或本人是成员
    });
    return ids;
  }
  if (scope !== 'DEPT') {
    // 未知 scope 一律按 OWN 收口，绝不返回 null 全放行
    const idsU = new Set();
    Object.values(data.projects).forEach(p => {
      if (skipDel(p)) return;
      if (p.ownerId === user.id || activeMemberIds(p.id).has(user.id)) idsU.add(p.id);
    });
    return idsU;
  }
  const ids = new Set();
  const myDept = user.dept || '';
  // 2026-12-15：DEPT 分支补公司边界。原先只比对 dept 自由文本（routes-accounts.js:447 截 50 字，
  // 同名/空值概率高），A 公司「操作部」会直接看到 B 公司同名部门的项目 → canAccessProject 及其
  // 全部下游守卫（单证/账单/claim/现场事件）在跨公司场景下失效。
  // 与 ALL 分支同口径：先圈定本公司成员 id 集合，再要求 owner 属于本公司。
  let companyMembers = null;
  if (user.companyId) {
    companyMembers = new Set([user.id]);
    Object.values(data.users).forEach(u => { if (u && !u.deleted && u.companyId === user.companyId) companyMembers.add(u.id); });
  }
  Object.values(data.projects).forEach(p => {
    if (skipDel(p)) return;
    const o = data.users[p.ownerId];             // dept → owner 同 dept
    if (!o) return;                              // owner 已注销 → 不放行
    if (companyMembers) {
      if (o.companyId !== user.companyId) return;   // 跨公司一律排除
      if (!companyMembers.has(p.ownerId)) return;   // owner 必须是本公司成员
    }
    if ((o.dept || '') !== myDept) return;
    ids.add(p.id);
  });
  return ids;
}

function isMember(userId, projectId) {
  return Object.values(data.members).some(m => m.userId === userId && m.projectId === projectId && !m.deleted);
}

/** 分页参数：page≥1 默认 1；pageSize 1–100 默认 20 */
function parsePage(query) {
  let page = parseInt(query && query.page, 10);
  let pageSize = parseInt(query && query.pageSize, 10);
  if (!(page >= 1)) page = 1;
  if (!(pageSize >= 1)) pageSize = 20;
  if (pageSize > 100) pageSize = 100;
  return { page, pageSize };
}

/**
 * 操作日志（site-spec 5.2⑧）：detail JSON 截断 2000 字符；
 * 插入后超 5000 条按 at 升序删最旧（防 data.json 无限膨胀）。
 * 注意：只写内存，由调用方 persist()。
 */
function logOp(user, info) {
  if (!data.opLogs) data.opLogs = {};
  const detailRaw = (info.detail === undefined || info.detail === null) ? '' : JSON.stringify(info.detail);
  const id = newId('opl');
  data.opLogs[id] = {
    id,
    at: Date.now(),
    userId: (user && user.id) || '',
    userName: (user && user.name) || '',
    userRole: (user && user.role) || '',
    companyId: (user && user.companyId) || '',
    action: info.action || 'UPDATE',
    entity: info.entity || '',
    entityId: info.entityId || '',
    projectId: info.projectId === undefined ? null : info.projectId,
    summary: info.summary || '',
    detail: detailRaw.length > 2000 ? detailRaw.slice(0, 2000) : detailRaw
  };
  const logs = Object.values(data.opLogs);
  if (logs.length > 5000) {
    logs.sort((a, b) => a.at - b.at);
    const excess = logs.length - 5000;
    for (let i = 0; i < excess; i++) delete data.opLogs[logs[i].id];
  }
  return data.opLogs[id];
}

// ================= 变量字典（site-spec 第 8 节） =================

/** 读取某项目某步骤的结构化回填字段（fieldsJson） */
function stepFields(pid, stepIndex) {
  const st = Object.values(data.steps).find(s => s.projectId === pid && s.stepIndex === stepIndex && !s.deleted);
  if (!st || !st.fieldsJson) return {};
  try { return JSON.parse(st.fieldsJson) || {}; } catch (e) { return {}; }
}

/**
 * 全部事件通用变量：orderNo/orderName/customerName/operator/opTime/portalUrl/
 * companyName/soNo/vesselName/voyage/blNo（soNo/vessel/voyage 取第⑤步订舱，blNo 取第⑩步交单）。
 * orderNo 为空时退化为项目名；未知调用方（如无 req）时 origin 兜底 SITE_ORIGIN 环境变量。
 */
function baseVars(project, user, origin) {
  const f4 = stepFields(project.id, 4);
  const f9 = stepFields(project.id, 9);
  const owner = data.users[project.ownerId] || {};
  const base = String(origin || process.env.SITE_ORIGIN || '').replace(/\/+$/, '');
  return {
    orderNo: project.orderNo || project.name || '',
    orderName: project.name || '',
    customerName: project.customerName || '',
    operator: (user && user.name) || '',
    opTime: fmtDateTime(Date.now()),
    portalUrl: base ? base + '/p/' + (project.shareCode || '') : '',
    companyName: owner.companyName || '',
    soNo: f4.soNo || '',
    vesselName: f4.vessel || f4.vesselName || '',
    voyage: f4.voyage || '',
    blNo: f9.blNo || ''
  };
}

// ================= 模板渲染 =================

/** {{ }} 转义还原为字面量 { }；{var} 未知变量置空（不报错、不中断） */
function render(tpl, vars) {
  if (tpl === undefined || tpl === null) return '';
  let s = String(tpl);
  // 私用区字符做占位符：\u0000/\u0001 是用户输入可能携带的控制字符，会被 171 行错误还原
  const OPEN = '\uE000', CLOSE = '\uE001';
  s = s.replace(/\{\{/g, OPEN).replace(/\}\}/g, CLOSE);
  s = s.replace(/\{([A-Za-z0-9_]+)\}/g, (m, name) => {
    const v = vars ? vars[name] : undefined;
    return (v === undefined || v === null) ? '' : String(v);
  });
  return s.split(OPEN).join('{').split(CLOSE).join('}');
}

// ================= 发送 =================

const https = require('https');
const WECOM_TIMEOUT_MS = 5000;

/** POST 企业微信 markdown；5s 超时；成败返回布尔（失败静默，不阻塞主流程） */
async function postMarkdown(url, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WECOM_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: text } }),
      signal: ctrl.signal
    });
    return resp.ok;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return 'unknown'; }
}

// ================= 邮件通道（通知中心 EMAIL）=================
/**
 * 轻量邮件发送：调外部 HTTP 邮件 API（node 内置 https，零 npm 依赖）。
 * 为什么不复用 routes-files.js 的 sendEmail：notify 被 server.js 最先 require，
 * 若在顶层 require routes-files，会与「routes-files → notify」形成加载期循环
 * （routes-files 加载时会从尚未完成导出的 notify 解构 httpError/requireModule，得到 undefined）。
 * 故按同一 env 约定（EMAIL_API_URL / EMAIL_API_KEY）与同一 demo 降级语义在此复刻：
 *   未配置 / URL 非法 → {ok:false, demo:true}（不实际发送，调用方安全降级）；
 *   请求异常 / 非 2xx → {ok:false}（调用方记 failed，不 throw）。
 */
const EMAIL_TIMEOUT_MS = 10000; // 邮件 API 响应超时（ms），对齐企微通道 postMarkdown 的 5s 量级并放宽到 10s

function sendEmailNotify({ to, subject, text }) {
  const url = process.env.EMAIL_API_URL;
  const key = process.env.EMAIL_API_KEY;
  if (!url) return Promise.resolve({ ok: false, demo: true, note: 'EMAIL_API_URL 未配置，邮件通道处于 demo（不实际发送）' });
  let u;
  try { u = new URL(url); } catch (e) { return Promise.resolve({ ok: false, demo: true, note: 'EMAIL_API_URL 非法' }); }
  const body = JSON.stringify({ to, subject, text });
  const opts = {
    method: 'POST',
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(key ? { 'Authorization': 'Bearer ' + key } : {})
    }
  };
  return new Promise((resolve) => {
    // 2026-12-15：邮件 API 必须有超时。原实现只有 end/error 两个 settle 出口，
    // 对端挂起时 Promise 永不 settle → 通知链被拖死。10s 未响应即结算失败并销毁连接；
    // settled 守卫保证 end/error/timeout 三路只结算一次。
    let settled = false, timer = null;
    const done = (v) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(v); };
    const req = https.request(opts, (r) => {
      let buf = '';
      r.on('data', (c) => { buf += c; });
      r.on('end', () => done({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: buf.slice(0, 500) }));
    });
    timer = setTimeout(() => { done({ ok: false, demo: false, error: 'email_timeout' }); try { req.destroy(); } catch (e) {} }, EMAIL_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    req.on('error', (e) => done({ ok: false, demo: false, error: String(e.message || e) }));
    req.write(body);
    req.end();
  });
}

/** 项目 owner（保留导出兼容；收件人已改为 projectRecipients 的多方口径） */
function projectOwner(pid) {
  const p = pid ? data.projects[pid] : null;
  return p ? (data.users[p.ownerId] || null) : null;
}

/**
 * 【2026-11-25 AC-3】项目全部通知收件人 = owner + participants 中有联系方式的角色。
 * - 外部参与方（客户/车队/报关/海外货代）常无 data.users 记录，手机号/邮箱直接挂在
 *   participant 上，故两条来源都要取：先 participant 自带，再回落其 userId 对应的用户；
 * - removed 参与方跳过；手机号、邮箱各自去重，避免 owner 同时是 participant 时重复发送；
 * - 只返回候选值，格式校验（CN_MOBILE_RE / EMAIL_RE）由各通道负责——空值绝不发空短信。
 */
function projectRecipients(pid) {
  const p = pid ? data.projects[pid] : null;
  const phones = [], emails = [];
  const seenPhone = new Set(), seenEmail = new Set();
  const addPhone = v => {
    const s = String(v == null ? '' : v).trim();
    if (s && !seenPhone.has(s)) { seenPhone.add(s); phones.push(s); }
  };
  const addEmail = v => {
    const s = String(v == null ? '' : v).trim();
    if (s && !seenEmail.has(s)) { seenEmail.add(s); emails.push(s); }
  };
  if (!p) return { phones, emails };
  const owner = data.users[p.ownerId] || null;
  if (owner) { addPhone(owner.phone); addEmail(owner.email); }
  const parts = Array.isArray(p.participants) ? p.participants : [];
  parts.forEach(part => {
    if (!part || part.removed) return;
    const u = part.userId ? (data.users[part.userId] || null) : null;
    addPhone(part.phone || (u && u.phone));
    addEmail(part.email || (u && u.email));
  });
  return { phones, emails };
}

/** 手机号掩码：只留前 3 后 4，禁止全量落日志 */
function maskPhone(phone) {
  const s = String(phone || '');
  return s.length <= 7 ? '****' : (s.slice(0, 3) + '****' + s.slice(-4));
}
const CN_MOBILE_RE = /^1[3-9]\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 发送通知：
 * - 按 event 过滤启用模板；STATUS_CHANGED  additionally 受 toKeys 限制（空数组=任意节点）；
 * - WECOM_WEBHOOK = ① 项目级 webhooks（data.webhooks）② 项目 owner 个人 webhook（修复遗留死字段）；
 * - FEED = 写 data.feed（role:'SYSTEM'、stepIndex:-1、tplId）；
 * - SMS = owner + 全部有效参与方手机号收件（去重、无手机号跳过），经 integrations 适配器发「通用通知短信」
 *   （TENCENT_SMS_NOTIFY_TEMPLATE_ID 未配置 → demo 降级记 degraded + warn；发送失败 → 记 failed + warn；均不 throw）；
 * - EMAIL = owner + 全部有效参与方邮箱收件（去重、无邮箱跳过），经 sendEmailNotify 发外部邮件 API
 *   （EMAIL_API_URL 未配置 → demo 降级记 degraded + warn；发送失败 → 记 failed + warn）；
 * - 每次发送写 opLogs（action='NOTIFY'，detail 含 {event, channels, failed, degraded}）；
 *   demo 降级绝不再伪装成「通知已发送」——degraded 非空即表示通道实际未投递；
 * - 本函数不对外抛错（webhook 失败静默）。
 */
async function send(event, vars, ctx) {
  ctx = ctx || {};
  const pid = ctx.pid || (ctx.project && ctx.project.id) || null;
  if (!data.notifyTemplates) data.notifyTemplates = {};
  const templates = Object.values(data.notifyTemplates).filter(t =>
    t && t.enabled && t.event === event &&
    (event !== 'STATUS_CHANGED' || !t.toKeys || t.toKeys.length === 0 || (ctx.toKey && t.toKeys.indexOf(ctx.toKey) >= 0))
  );
  for (const tpl of templates) {
    const title = render(tpl.title, vars);
    const body = render(tpl.body, vars);
    const text = title ? (body ? title + '\n' + body : title) : body;
    const channels = Array.isArray(tpl.channels) ? tpl.channels : [];
    const failed = [];
    // 【2026-11-25 AC-2】demo 降级与真实失败分开记：degraded 非空 = 通道根本没投递，
    // 不再让 opLog 显示成「通知已发送」；与 EMAIL 分支同口径。
    const degraded = [];
    for (const ch of channels) {
      if (ch === 'FEED') {
        const fid = newId('fdd');
        data.feed[fid] = {
          id: fid, projectId: pid, stepIndex: -1, text,
          role: 'SYSTEM', tplId: tpl.id, createdAt: Date.now(), deleted: false
        };
      } else if (ch === 'WECOM_WEBHOOK') {
        const targets = [];
        Object.values(data.webhooks || {}).forEach(w => {
          if (w.projectId === pid && !w.deleted && w.url) targets.push(w.url);
        });
        const project = pid ? data.projects[pid] : null;
        const owner = project ? data.users[project.ownerId] : null;
        if (owner && owner.webhook) targets.push(owner.webhook); // 遗留死字段本期起真正生效
        const uniq = Array.from(new Set(targets));
        for (const url of uniq) {
          const ok = await postMarkdown(url, text);
          if (!ok) failed.push('WECOM_WEBHOOK@' + hostOf(url)); // 只记主机名，不落含令牌的完整地址
        }
      } else if (ch === 'SMS') {
        // 短信通道：收件人 = owner + 全部有效参与方手机号（去重；无手机号者不发空短信）。
        // 渲染后的 text 作为模板参数。任何失败/降级都只记 failed/degraded + warn，绝不 throw。
        const { phones } = projectRecipients(pid);
        const valid = phones.filter(p => CN_MOBILE_RE.test(p));
        if (!valid.length) {
          failed.push('SMS@no_recipient');
          console.warn('[notify] SMS 通道无有效收件手机号（pid=' + pid + '），已跳过');
        } else {
          for (const phone of valid) {
            try {
              // 延迟 require：notify 被 server.js 最先加载，顶层 require integrations 会形成
              // 「integrations → notify」加载期循环；运行时（模块均已加载完）再取，安全。
              const { sms } = require('./integrations');
              const r = await sms.sendNotice(phone, text);
              if (r && r.demo) {
                // 【AC-2】sendNotice 缺 TENCENT_SMS_NOTIFY_TEMPLATE_ID 时返回 {ok:true,demo:true}，
                // 此前未判 demo → opLog 谎报「已发送」。现在记 degraded + warn，与 EMAIL 同口径。
                degraded.push('SMS@demo');
                console.warn('[notify] SMS 通道 demo 降级（未实际发送，pid=' + pid + '，phone=' + maskPhone(phone) + '）');
              } else if (!r || !r.ok) {
                failed.push('SMS@' + maskPhone(phone));
                console.warn('[notify] SMS 通道发送失败（已降级，不阻断主流程）：', (r && (r.error || r.status)) || 'unknown');
              }
            } catch (e) {
              failed.push('SMS@' + maskPhone(phone)); // 掩码，不全量落日志
              console.warn('[notify] SMS 通道发送失败（已降级，不阻断主流程）：', (e && e.code) || (e && e.message) || e);
            }
          }
        }
      } else if (ch === 'EMAIL') {
        // 邮件通道：收件人 = owner + 全部有效参与方邮箱（去重；无邮箱者跳过）。
        // subject = 渲染后的标题，text = 渲染后的正文。
        // 未配置 EMAIL_API_URL（demo）记 degraded + warn；请求异常/非 2xx 记 failed。同样绝不 throw。
        const { emails } = projectRecipients(pid);
        const valid = emails.filter(e => EMAIL_RE.test(e));
        if (!valid.length) {
          failed.push('EMAIL@no_recipient');
          console.warn('[notify] EMAIL 通道无有效收件邮箱（pid=' + pid + '），已跳过');
        } else {
          for (const to of valid) {
            try {
              const r = await sendEmailNotify({ to, subject: title || '订单通知', text });
              if (r && r.demo) {
                degraded.push('EMAIL@demo');
                console.warn('[notify] EMAIL 通道 demo 降级（不实际发送）：' + (r.note || ''));
              } else if (!r || !r.ok) {
                failed.push('EMAIL@' + to.slice(to.indexOf('@') + 1));
                console.warn('[notify] EMAIL 通道发送失败（已降级，不阻断主流程）：', (r && (r.error || r.status)) || 'unknown');
              }
            } catch (e) {
              failed.push('EMAIL@' + to.slice(to.indexOf('@') + 1));
              console.warn('[notify] EMAIL 通道异常（已降级，不阻断主流程）：', (e && e.message) || e);
            }
          }
        }
      }
    }
    persist();
    logOp(ctx.user || null, {
      action: 'NOTIFY', entity: 'PROJECT', entityId: pid,
      projectId: pid,
      summary: '通知发送：' + event + (tpl.name ? '（' + tpl.name + '）' : '') + (degraded.length ? '（部分通道降级未实际投递）' : ''),
      detail: { event, tplId: tpl.id, tplName: tpl.name || '', channels, failed, degraded }
    });
    persist();
  }
}

// ================= 种子模板 =================

const EVENTS = ['ORDER_CREATED', 'STATUS_CHANGED', 'BILL_CREATED', 'INVOICE_ISSUED', 'WRITEOFF_DONE'];

function seedTemplates() {
  const now = Date.now();
  const mk = (name, event, title, body) => ({
    id: newId('ntp'), name, event, toKeys: [],
    channels: ['WECOM_WEBHOOK', 'FEED'], title, body,
    enabled: true, createdAt: now, updatedAt: now
  });
  const list = [
    mk('订单创建通知', 'ORDER_CREATED', '【新订单】{orderNo}',
      '订单 {orderNo}（{orderName}）已创建，客户：{customerName}。操作人：{operator}，时间：{opTime}。'),
    mk('订单状态变更通知', 'STATUS_CHANGED', '【订单状态】{orderNo} {statusFromCn} → {statusToCn}',
      '订单 {orderNo}（{orderName}）状态由 {statusFromCn} 变更为 {statusToCn}。船名：{vesselName}，航次：{voyage}，SO：{soNo}。操作人：{operator}，时间：{opTime}。'),
    mk('账单生成通知', 'BILL_CREATED', '【账单】{billNo}',
      '订单 {orderNo} 生成账单 {billNo}：{partyName}，{billDirectionCn} {currency} {billAmount}，到期日 {dueDate}。'),
    mk('核销完成通知', 'WRITEOFF_DONE', '【核销】{writeOffNo}',
      '账单 {billNo} 登记核销 {writeOffNo}：{writeOffDirectionCn} {currency} {writeOffAmount}（{method}，结算日 {settledAt}）。账单状态：{billStatusCn}。')
  ];
  const out = {};
  list.forEach(t => { out[t.id] = t; });
  return out;
}

/** 启动种子：集合为空时写入 4 条模板 */
function ensureTemplates() {
  if (!data.notifyTemplates) data.notifyTemplates = {};
  if (Object.keys(data.notifyTemplates).length === 0) {
    data.notifyTemplates = seedTemplates();
    persist();
    console.log('[seed] 已写入 4 条通知模板');
  }
}

/** 建单通知（POST /api/projects 后调用，ORDER_CREATED） */
async function sendOrderCreated(project, user, origin) {
  const vars = baseVars(project, user, origin);
  await send('ORDER_CREATED', vars, { pid: project.id, project, user, origin });
}

/** 订单详情内的子 tab 是否对当前用户可见（site-spec-v5 §4.1：inquiry/documents/trucking/customs/warehouse） */
function isOrderTabVisible(user, tab) {
  return hasModule(user, tab);
}

/** 当前用户是否可用某模块：主账户全量；子账户看 user.modules（site-spec-v5 §4.2） */
function hasModule(user, m) {
  if (!user) return false;
  if (user.isMain) return true;                       // 主账户忽略 modules 字段（全量）
  return Array.isArray(user.modules) && user.modules.indexOf(m) >= 0;
}

/**
 * 中间件工厂：要求当前用户持有模块 m，否则 403 module_denied（site-spec-v5 §4.2）。
 * 放在 notify.js 是因为 server.js 与各 routes-* 都要用，而它们都已依赖 notify。
 * 用法：app.get('/api/x', authUser, notify.requireModule('orders'), handler)
 */
function requireModule(m) {
  return function (req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'unauthorized' });
    if (!hasModule(req.user, m)) return res.status(403).json({ error: 'module_denied' });
    next();
  };
}

/** P1-6：项目级访问统一判据。走 visibleProjectIds（已按 dataScope + companyId 收口）；
 *  仅当返回 null（老数据无 companyId 的主账户，不过滤）时退回 isMember，保持既有行为不误伤。
 *  取代散落各路由的 isMember 访问守卫，修「同公司主账户列表看得见、详情/子资源却 403」。
 *  跨公司隔离由 visibleProjectIds 的 companyId 收口保证，与本函数无关。 */
function canAccessProject(user, pid) {
  if (!user) return false;
  const vis = visibleProjectIds(user);
  if (vis === null) return isMember(user.id, pid);
  return vis.has(pid);
}

/**
 * 项目级执行记录的「按 ID 变更」归属判据（2026-11-05）。
 * 供 routes-ops / routes-claims / routes-documents 共用，避免三份各写一套、
 * 也避免「列表按 data.members 过滤、详情按 id 直接放行」的 IDOR 错配。
 *
 * 三条语义必须与这些模块的列表过滤保持一致：
 *   · 记录没有 projectId：沿用既有「全员可见」语义（老数据与独立记录兼容）。
 *     **不能**写成 canAccessProject(user, '')——它会恒 false，把正常作业全挡掉。
 *   · 平台管理员：与列表一致，看全部。
 *   · 有 projectId：走 canAccessProject 的 companyId / dataScope 收口。
 *
 * 调用方在判定为 false 时应返回 404（而非 403），不泄露资源是否存在。
 * @param {object} user req.user
 * @param {{projectId?:string, deleted?:boolean}} rec 目标记录
 */
function canMutateProjectRecord(user, rec) {
  // 平台管理员恒放行（真平台判定，见 auth.isTruePlatformAdmin）
  if (!user || !rec || rec.deleted) return false;
  if (!rec.projectId) {
    // 2026-12-15：无归属的记录不能全员可改。原 return true 让任何登录用户都能改无 projectId
    // 的历史单证/账单/核销，与「PUT 可改 projectId」组合成完整的跨租户写原语。
    // 收口为：创建者本人或真平台管理员（沿用下方 fail-closed 口径）。
    try {
      if (require('./auth').isTruePlatformAdmin(user)) return true;
    } catch (e) {
      console.warn('[notify] isTruePlatformAdmin 判定异常，按拒绝处理：' + ((e && e.message) || e));
      return false;
    }
    return rec.createdBy === user.id;
  }
  // 2026-12-14 修复：权限判定异常必须 fail-closed（拒绝），不能静默降级到普通判定，
  // 否则循环依赖/数据异常时可能让管理员被误判或造成越权。
  try {
    if (require('./auth').isTruePlatformAdmin(user)) return true;
  } catch (e) {
    console.warn('[notify] isTruePlatformAdmin 判定异常，按拒绝处理：' + ((e && e.message) || e));
    return false;
  }
  return canAccessProject(user, rec.projectId);
}

/**
 * async 路由包装器：把 handler 返回的 rejected Promise 转交 next(err)。
 *
 * 背景：Express 4 只捕获**同步** throw。async handler 里被 throw / rejected 的 Promise
 * 不会进入错误中间件，而是变成 unhandledRejection —— Node 15+ 默认
 * `--unhandled-rejections=throw`，进程直接退出。也就是说：一个 async 写接口里
 * 一次磁盘写失败，就能让整台服务器宕机（而不是只让这一个请求失败）。
 *
 * 用法：app.post('/x', authUser, wrapAsync(async (req, res) => { ... }))
 * 放在所有 async 路由上，确保任何异常都走全局错误中间件回 JSON 500。
 */
function wrapAsync(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  // 共享工具
  httpError, logOp, todayStr, dayOf, fmtDateTime, round2, validDate,
  visibleProjectIds, buildProjectMemberIndex, isMember, canAccessProject, canMutateProjectRecord, parsePage, baseVars, stepFields,
  wrapAsync,
  // 账户体系（P5）
  hasModule, requireModule, isOrderTabVisible,
  // 通知
  EVENTS, render, send, ensureTemplates, sendOrderCreated,
  sendEmailNotify, projectOwner, projectRecipients
};
