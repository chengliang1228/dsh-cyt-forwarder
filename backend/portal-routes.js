// 客户端免注册协作门户（用分享码访问，无需登录）
//   GET  /p/:code                      客户协作网页
//   GET  /api/portal/:code             读取项目摘要（运单/步骤/合同）
//   POST /api/portal/:code/shipment    客户回填接单清单
//   POST /api/portal/:code/step/:idx/fields   第三方（车队/报关行）回填步骤字段
//   POST /api/portal/:code/step/:idx/confirm  第三方确认完成该步
//   POST /api/portal/:code/upload      上传照片/资料附件
//   POST /api/portal/:code/contract/sign      客户在线手写签名
//   POST /api/portal/:code/contract/upload    客户上传已签章合同
const fs = require('fs');
const path = require('path');
const { data, persist, newId, isShareCodeLive } = require('./store');
const { RateLimiter } = require('./ratelimit');
const multirole = require('./roles-multirole'); // 多方协同：录入联系人即自动开户并绑 participant

// 保险险种枚举（site-spec-doc-ownership §1）：非法/空值一律归一 FPA，NONE 原样存。
const INSURANCE_TYPES = ['FPA', 'WPA', 'AR', 'NONE'];
function normalizeInsuranceType(v) {
  const key = String(v == null ? '' : v).toUpperCase().trim();
  return INSURANCE_TYPES.indexOf(key) >= 0 ? key : 'FPA';
}

// ==== U 组（2026-11-25）门户写入口收口：与登录端同口径的数值校验 / 长度上限 / 条款归一 ====
// 数值字段集合与 server.js PUT /api/projects/:pid/shipment 的 NUM_SHIP_FIELDS 完全一致：
// 空值跳过、其余必须有限且 ≥ 0，否则 422 invalid_number（错误体也保持同口径）。
const NUM_SHIP_FIELDS = new Set(['grossWeight', 'volume', 'packages', 'quantity', 'cargoValue', 'containerQty', 'vgmWeight']);
const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];
const SHIP_TEXT_MAX = 2000;                    // 单个文本字段硬上限，防超长串撑爆 data.json
const CLIENT_ANSWERS_MAX_BYTES = 8 * 1024;     // clientAnswersJson 硬上限（字节）
const CLIENT_ANSWER_SUMMARY_FIELDS = ['cargoNameCn', 'cargoNameEn', 'cargoType', 'grossWeight', 'volume',
  'packages', 'quantity', 'cargoValue', 'origin', 'destCountry', 'destPort', 'tradeTerm', 'portCode',
  'insuranceType', 'shipperName', 'shipperPhone', 'consigneeName', 'consigneeInfo', 'specialReq'];

/** 贸易条款：6 项权威枚举，大小写/首尾空格/后缀文本（如 ' cif上海 '）均归一为大写权威值；
 *  无法识别的任意字符串归一为空，绝不原样落 shipment/inquiry。 */
function normalizeTradeTerm(v) {
  const raw = String(v == null ? '' : v).toUpperCase().trim();
  return TRADE_TERMS.find(t => raw.indexOf(t) >= 0) || '';
}

/** 文件名白名单收口：去控制字符（含 \x00-\x1f 与 DEL）与路径分隔符，截 120 字符。 */
function safePortalFileName(v) {
  const fallback = '上传_' + Date.now();
  const s = String(v == null || v === '' ? fallback : v)
    .replace(/[\x00-\x1f\x7f/\\]/g, '').trim().slice(0, 120);
  return s || fallback;
}

/** 客户原始回传留档：超限不再整包写入 data.json，改存关键字段摘要 + 原字节数标记。
 *  摘要每个值按字节截 200，避免 4 字节字符（emoji）把摘要再次撑过 8KB。 */
function buildClientAnswersJson(body) {
  const src = body && typeof body === 'object' ? body : {};
  let full = '';
  try { full = JSON.stringify(src); } catch (_) { full = ''; }
  const bytes = Buffer.byteLength(full, 'utf8');
  if (bytes <= CLIENT_ANSWERS_MAX_BYTES) return full;
  const summary = { _truncated: true, _originalBytes: bytes, fields: {} };
  CLIENT_ANSWER_SUMMARY_FIELDS.forEach(k => {
    if (src[k] === undefined || src[k] === null) return;
    const s = Buffer.from(String(src[k]), 'utf8').subarray(0, 200).toString('utf8');
    if (s.trim()) summary.fields[k] = s;
  });
  let out = JSON.stringify(summary);
  if (Buffer.byteLength(out, 'utf8') > CLIENT_ANSWERS_MAX_BYTES) {
    out = Buffer.from(out, 'utf8').subarray(0, CLIENT_ANSWERS_MAX_BYTES - 16).toString('utf8');
  }
  return out;
}

// P1-8：门户免登数据接口按 IP 固定窗口限流，挡分享码枚举/批量扫描。
// 分享码仅 6 位 base36（约 21 亿），无鉴权无限流时理论上可被扫出别家客户的运单/合同/报价。
const _envNum = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const portalIpLimiter = new RateLimiter({ windowMs: _envNum('PORTAL_RATE_WINDOW_MS', 10 * 60 * 1000), max: _envNum('PORTAL_RATE_MAX', 120) });
setInterval(() => portalIpLimiter.cleanup(), 5 * 60 * 1000).unref(); // 防 Map 随 IP 增长
/** 取限流/连接配额用的真实客户端 IP。
 *  绝不直接读 x-forwarded-for 头：客户端可任意伪造它，会让限流 key 每次请求都变，
 *  PORTAL_RATE_MAX 形同虚设。统一用 req.ip —— server.js 已按 TRUST_PROXY=1
 *  显式决定信任几层代理（默认 0 层，直接用 socket 地址），策略单点、不可被头注入绕过。 */
function portalClientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
}
function portalGuard(req, res, next) {
  const hit = portalIpLimiter.hit('portal:' + portalClientIp(req));
  if (!hit.allowed) {
    res.set('Retry-After', String(hit.retryAfter || 0)); // hit.retryAfter 单位是秒
    return res.status(429).json({ error: 'too_many_requests', retryAfter: hit.retryAfter });
  }
  next();
}

data.contracts = data.contracts || {};
data.contacts = data.contacts || {};

/* ========== 免登访客实时通道（SSE · 只推信号不推数据）==========
   背景：/api/ws 需 JWT token，门户访客（capability-URL 分享码）无 token，
   一直只能「打开/操作时被动拉快照」，不满足用户红线「几方信息实时互通」。
   设计要点（安全边界，改动时不得放宽）：
   1. 只推 `{type:'changed',at}` 一个信号，绝不含 projectId / 字段 / 附件 /
      联系方式 / 金额等任何业务数据；访客收到后自行重拉已裁剪的 /api/portal/:code，
      因此不新增任何泄露面，也无需 token。
   2. 连接按 projectId 分桶：只投给本项目分享码的连接，跨项目不串。
   3. 复用 portalGuard（IP 固定窗口限流，挡枚举）与 findProjectByCode（分享码校验）。
   4. 连接数上限 + 心跳 + close 清理，防长连接耗尽；心跳带注释行不触发前端 onmessage。
   5. 触发源是 server.js broadcast() 的全局钩子，覆盖门户/协同/报价/文件/状态全部写入。 */
const PORTAL_SSE_MAX_TOTAL = _envNum('PORTAL_SSE_MAX_TOTAL', 500);        // 全局连接上限
const PORTAL_SSE_MAX_PER_PROJECT = _envNum('PORTAL_SSE_MAX_PER_PROJECT', 20); // 单项目上限
const PORTAL_SSE_MAX_PER_IP = _envNum('PORTAL_SSE_MAX_PER_IP', 8);        // 单 IP 并发上限（防单源占槽）
const PORTAL_SSE_HEARTBEAT_MS = 25000;   // 心跳间隔（躲开常见反代 30s 空闲断开）
const PORTAL_SSE_TTL_MS = _envNum('PORTAL_SSE_TTL_MS', 10 * 60 * 1000); // 单连接最长存活，防半开无限占槽
const portalSseClients = new Map();      // projectId -> Set<entry>，entry={res,cleanup,write}
const portalSseByIp = new Map();         // ip -> 当前存活连接数
function portalSseCount() {
  let n = 0;
  portalSseClients.forEach(set => { n += set.size; });
  return n;
}
function sseIpCount(ip) { return portalSseByIp.get(ip) || 0; }
function sseIpAdd(ip) { portalSseByIp.set(ip, sseIpCount(ip) + 1); }
function sseIpDel(ip) {
  const n = sseIpCount(ip) - 1;
  if (n <= 0) portalSseByIp.delete(ip); else portalSseByIp.set(ip, n);
}
function sseReject(res, err) {
  res.set('Retry-After', '30');
  res.status(429).json({ error: err });
}
function registerPortalSse(app) {
  app.get('/api/portal/:code/events', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效或已失效' }); return; }
    const ip = portalClientIp(req);
    if (portalSseCount() >= PORTAL_SSE_MAX_TOTAL) { sseReject(res, 'too_many_connections'); return; }
    if (sseIpCount(ip) >= PORTAL_SSE_MAX_PER_IP) { sseReject(res, 'too_many_connections'); return; }
    let set = portalSseClients.get(p.id);
    if (set && set.size >= PORTAL_SSE_MAX_PER_PROJECT) { sseReject(res, 'too_many_connections'); return; }
    if (!set) { set = new Set(); portalSseClients.set(p.id, set); }

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'   // 禁 Nginx 缓冲，否则事件被攒着不下发
    });
    res.flushHeaders();

    let closed = false, hb = null, ttl = null;
    // 统一的幂等清理：只挂 res.on('close')。
    // 不挂 req.on('close')——Express 下它是 IncomingMessage 的 close，语义因版本而异
    // （可能在请求体读完即触发，也可能只在底层连接断开时触发），容易误清理存活连接。
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (hb) clearInterval(hb);
      if (ttl) clearTimeout(ttl);
      set.delete(entry);
      if (set.size === 0) portalSseClients.delete(p.id);
      sseIpDel(ip);
    };
    // 统一写入：失败或背压堆积时主动 destroy + 清理，避免半开连接永远占槽。
    // res.write() 在底层已断但 TCP 未发 FIN 时可能静默返回 false 而不抛，
    // 因此按「连续背压次数」判半开；heartbeat/业务推送都走这里。
    let backpressure = 0;
    const write = (chunk) => {
      if (closed) return false;
      try {
        const okWrite = res.write(chunk);
        backpressure = okWrite === false ? backpressure + 1 : 0;
        if (backpressure >= 3) { try { res.destroy(); } catch (e) {} cleanup(); return false; }
        return true;
      } catch (e) {
        try { res.destroy(); } catch (e2) {}
        cleanup();
        return false;
      }
    };
    const entry = { res, cleanup, write };
    set.add(entry);
    sseIpAdd(ip);
    write(': connected\n\n');            // 注释行：只建通道，不触发 onmessage

    hb = setInterval(() => write(': ping\n\n'), PORTAL_SSE_HEARTBEAT_MS);
    if (hb && typeof hb.unref === 'function') hb.unref();
    // 绝对 TTL：无论连接是否活跃，到点强制结束，客户端 EventSource 会自动重连。
    // 这是半开连接/客户端异常退出的最终兜底，也防止单个连接无限期占用配额。
    ttl = setTimeout(() => { try { res.end(); } catch (e) {} cleanup(); }, PORTAL_SSE_TTL_MS);
    if (ttl && typeof ttl.unref === 'function') ttl.unref();
    res.on('close', cleanup);
  });
}
/** 供 server.js broadcast() 调用：只推「有变更」信号，不推数据。 */
function notifyPortalVisitors(projectId) {
  const set = portalSseClients.get(projectId);
  if (!set || !set.size) return;
  const msg = 'data: ' + JSON.stringify({ type: 'changed', at: Date.now() }) + '\n\n';
  set.forEach(entry => entry.write(msg));
  // 项目被删除/分享码失效：主动驱逐本项目的存量连接，不再让前端挂着失效通道。
  const p = data.projects[projectId];
  if (!p || p.deleted) {
    Array.from(set).forEach(entry => {
      try { entry.res.end(); } catch (e) { /* 已断 */ }
      entry.cleanup();
    });
  }
}
/** 停服时显式关闭全部 SSE 长连接：否则它们不在 wss.close() 覆盖范围内，
    server.close() 会被挂住直到 10s force 超时，拖慢每次重启/部署。 */
function closeAllPortalSse() {
  let n = 0;
  portalSseClients.forEach(set => {
    Array.from(set).forEach(entry => {
      try { entry.res.end(); } catch (e) { /* 已断 */ }
      entry.cleanup();
      n++;
    });
  });
  portalSseByIp.clear();
  return n;
}
// 广播/关闭钩子由 server.js 在装配后读取；模块加载即可用，与 global.__broadcast 同模式。
try {
  global.__portalBroadcast = notifyPortalVisitors;
  global.__portalSseClose = closeAllPortalSse;
} catch (e) { /* ignore */ }

function findProjectByCode(code) {
  if (!code) return null;
  const c = String(code).toUpperCase();
  return Object.values(data.projects).find(p => isShareCodeLive(p) && p.shareCode === c) || null;
}
function stepsOf(pid) {
  // 与货代端/角色端同口径：优先 flowOrder（港口步按锚点插在中间），老记录退 stepIndex。
  // 原实现固定按 stepIndex，导致港口步 idx=20..25 恒排末尾，门户客户看到的顺序与后台不一致，
  // 违反「我方流程到哪里、客户也到哪里」的进度互通。纯展示排序，不改数据。
  return multirole.sortSpineSteps(Object.values(data.steps).filter(s => s.projectId === pid && !s.deleted));
}
function parseJson(s, fallback) {
  try { return JSON.parse(s || '') } catch (e) { return fallback; }
}
function broadcast(pid, entity) {
  try {
    // 字符串实体沿用原 changed 信号；对象透传（document 事件），SSE 仍只推信号不推数据。
    const payload = (entity && typeof entity === 'object')
      ? Object.assign({ projectId: pid, at: Date.now() }, entity)
      : { type: 'changed', projectId: pid, entity, id: pid, at: Date.now() };
    if (global.__broadcast) global.__broadcast(pid, payload);
  } catch (e) { /* ignore */ }
}

/* ===== §8.1 免登访客门户零角色隔离（P0-A）=====
   GET /api/portal/:code 只凭分享码即可访问，任何拿到链接的人（含被转发者）都是「零角色访客」。
   原实现把货代内部资料（订舱字段、base64 附件/合同章、内部步骤备注、报价依据 amount/note/source）
   一次性全量下发，违背用户红线「不该该角色知道的不显示」。
   以下为保守裁剪：不删顶层字段、不动任何写入端点，只收敛响应里字段的值。 */

// 键名黑名单：命中任一子串（大小写不敏感）的字段一律不下发，杜绝内部订舱/成本/联系方式外泄。
const VISITOR_FIELD_DENY_SUBSTR = [
  'cost', 'profit', 'margin', 'price', 'amount', '费用', '成本', '毛利', '底价', '佣金',
  'internal', '内部', 'soNo', 'vessel', 'voyage', 'carrier', 'cutOff', 'vgmCut', 'etd',
  'blNo', 'releaseType', 'statementNo', 'payStatus', 'archiveNo', 'companyStampPng',
  'legalSignPng', 'clientSignPng', 'clientStampPng', 'driverPhone', 'consigneePhone',
  'supplier', '供应商'
];
// 客户可见步骤：所有实际存在的步骤字段均下发给零角色访客，但统一做字段级黑名单过滤
// （VISITOR_FIELD_DENY_SUBSTR 已覆盖 soNo/vessel/cost/profit/margin/底价/供应商/driverPhone/
// consigneePhone/合同章等内部字段）。§8.9 裁决7：不按 stepIndex 整块清空，否则协作方在
// 重开 ?step=N 链接时看不到自己已填的值。
function visitorStepFields(stepFields, steps) {
  const existing = {};
  (steps || []).forEach(s => { existing[s.stepIndex] = true; });
  const out = {};
  Object.keys(stepFields || {}).forEach(k => {
    const idx = Number(k);
    // 只回 steps 中实际存在的步骤字段；不存在的步骤给空对象（避免越界）
    if (!existing[idx]) { out[k] = {}; return; }
    const src = stepFields[k] || {};
    // 对所有实际存在的步骤统一做字段级黑名单过滤
    const clean = {};
    Object.keys(src).forEach(f => {
      const low = String(f).toLowerCase();
      const denied = VISITOR_FIELD_DENY_SUBSTR.some(sub => low.indexOf(String(sub).toLowerCase()) >= 0);
      if (!denied) clean[f] = src[f];
    });
    out[k] = clean;
  });
  return out;
}

// §8.1 防御性收敛：访客门户返回 shipment/contract 整对象（接单清单与合同全文本就是链接持有者=
// 甲方客户自己的数据，按 capability-URL 模型全量下发是设计行为，不可删顶层字段、不可剔联系方式——
// 前端 renderIntake/renderContract 直接读这些字段做回填预填）。这里仅递归剔除任何 _ 前缀内部键，
// 防止后端未来误写入内部字段泄露给访客。
function stripInternalKeys(obj) {
  if (Array.isArray(obj)) return obj.map(stripInternalKeys);
  if (obj && typeof obj === 'object') {
    const out = {};
    Object.keys(obj).forEach(k => {
      if (String(k).charAt(0) === '_') return;
      out[k] = stripInternalKeys(obj[k]);
    });
    return out;
  }
  return obj;
}

/* 各步骤回填后，从字段里提取"联系人"并自动建档到通讯录。
   命名规则（用户约定）：xx项目客户-姓名 / xx项目车队-姓名 / xx项目报关行-姓名 */
const STEP_CONTACT_SPEC = {
  5: { category: 'FLEET', label: '车队', name: ['driverName'], phone: ['driverPhone'], company: ['truckCompany'] },
  6: { category: 'FLEET', label: '车队', name: [], phone: [], company: [] }, // 提箱装箱仅箱号/铅封/VGM，无新联系人（车队已在第5步建档）
  7: { category: 'CUSTOMS', label: '报关行', name: ['brokerName'], phone: ['brokerPhone'], company: ['brokerCompany'] },
  8: { category: 'FLEET', label: '车队', name: [], phone: [], company: [] }, // 运抵港口仅车牌/箱位，无新联系人；truckPlateIn 是车牌不是电话
  9: { category: 'CLIENT', label: '客户', name: ['contactName'], phone: ['contactPhone'], company: [] }
};

/** 幂等建联系人：同 owner+category+姓名 只建一次，重复回填只更新联系方式 */
function autoContact(p, category, label, realName, phone, company, address, note) {
  const nm = String(realName || '').trim();
  const ph = String(phone || '').trim();
  if (!nm && !ph) return null;                       // 没有姓名也没有电话，不建档
  const ownerId = p.ownerId || '';
  if (!ownerId) return null;
  const displayName = nm ? `${p.name}${label}-${nm}` : `${p.name}${label}-${ph}`;
  const now = Date.now();
  let cur = Object.values(data.contacts).find(c =>
    !c.deleted && c.ownerId === ownerId && c.category === category && c.displayName === displayName);
  if (!cur) {
    cur = { id: newId('ct'), ownerId, createdAt: now };
    data.contacts[cur.id] = cur;
  }
  cur.projectId = p.id;
  cur.category = category;
  cur.displayName = displayName;      // 通讯录里显示：xx项目客户-姓名
  cur.name = nm || displayName;        // 真实姓名
  if (ph) cur.phone = ph;
  if (company) cur.company = company;
  if (address) cur.address = address;
  if (note) cur.note = note;
  cur.updatedAt = now;
  cur.deleted = false;
  // 多方协同：录入联系人手机号即按角色自动开户并绑 participant。
  //   FLEET（车队）→ 自动开 FLEET 账号；CLIENT（客户/收货人）→ 自动开 CUSTOMER 账号；
  //   CUSTOMS（报关行）→ 自动开 CUSTOMS 账号（与「发账号」按钮同源，确保录入即开户）。
  //   失败静默降级：不影响原联系人建档主流程（见 multirole.ensureParticipant 内部校验）。
  try {
    const regRole = category === 'FLEET' ? 'FLEET'
      : (category === 'CLIENT' ? 'CUSTOMER' : (category === 'CUSTOMS' ? 'CUSTOMS' : null));
    if (regRole) multirole.ensureParticipant(p.id, regRole, nm, ph, company);
  } catch (e) { /* 降级：开户失败不阻断联系人建档 */ }
  return cur;
}

module.exports = function register(app, publicDir) {
  // ——— 网页 ———
  app.get('/p/:code', (req, res) => {
    const file = path.join(publicDir, 'portal.html');
    fs.readFile(file, 'utf8', (err, html) => {
      if (err) { res.status(500).send('portal.html not found'); return; }
      res.type('html').send(html);
    });
  });

  // 注：原 /h5/:code 移动采集页已移除（用户要求不保留手机端内容）；现场/报关节点改用 /p/:code（响应式网页，已支持 ?step=N）。

  // ——— 读取 ———
  // P1-8：/api/portal/* 数据接口统一按 IP 限流（/p/:code 网页本身不限）
  app.use('/api/portal', portalGuard);
  // 免登访客实时通道：挂在限流之后，SSE 连接同样受 IP 窗口约束（一次连接只算一次 hit）。
  registerPortalSse(app);
  app.get('/api/portal/:code', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效或已失效' }); return; }
    const steps = stepsOf(p.id);
    const stepFields = {}, attachments = {};
    steps.forEach(s => {
      stepFields[s.stepIndex] = parseJson(s.fieldsJson, {});
      // §8.1 附件只回展示元数据，剥掉 data/base64（合同章、内部照片等字节不外泄）；
      // 门户 renderFiles 只用 name，只回 {label,name,at} 不影响既有显示。
      attachments[s.stepIndex] = parseJson(s.attachmentsJson, []).map(a => {
        a = (a && typeof a === 'object') ? a : {};
        return { label: a.label || '', name: a.name || '', at: a.at || 0 };
      });
    });
    res.json({
      visitorView: true, // §8.1 标记：区分「零角色访客裁剪视图」与登录角色的完整视图
      project: { id: p.id, name: p.name, customerName: p.customerName, shareCode: p.shareCode },
      shipment: stripInternalKeys(data.shipments[p.id] || null), // §8.1 客户回填接单清单依赖 + 剔除 _ 内部键
      // generatedDoc 让"托运单/报关草稿"这类纯文档步骤也能在网页里给客户看
      // §8.1 steps[].note 多为货代内部备注（泳道自动同步/箱管驳回等），拿不准一律置空，门户前端本就不读 note
      steps: steps.map(s => ({
        stepIndex: s.stepIndex, title: s.title, status: s.status,
        note: '', generatedDoc: s.generatedDoc || ''
      })),
      stepFields: visitorStepFields(stepFields, steps), attachments,
      // §8.9 裁决6：quotes[].amount 是货代出具给客户确认的对外报价明细（非内部成本），必须保留；
      // 仅去掉 source（内部来源 booking/trucking 标记）与 note（可能含内部舱位/成本说明）。
      quotes: Object.values(data.quotes).filter(q => q.projectId === p.id && !q.deleted)
        .map(q => ({ label: q.label, amount: q.amount, basisUrl: q.basisUrl })),
      // 关联询价的「我方报价单」——客户点「发送报价单」链接（?view=quote）时以此为准。
      // §8.1 已核实 renderQuoteView 直接读本端点的 inquiry.quoteItems（用 label/qty/price/currency/note），
      // 故保留该集合但只回对外字段（不含成本/毛利列，也不含 id/key/source/unit 等内部字段）。
      inquiry: (() => {
        const inq = Object.values(data.inquiries || {}).find(q => !q.deleted && q.projectId === p.id);
        if (!inq) return null;
        return {
          id: inq.id, inquiryNo: inq.inquiryNo, status: inq.status,
          quoteItems: (inq.quoteItems || []).map(it => {
            it = it || {};
            return { label: it.label || '', qty: it.qty, price: it.price,
              currency: it.currency || 'CNY', note: it.note || '' };
          }),
          validUntil: inq.validUntil || null,
          tradeTerm: inq.tradeTerm || '', originPort: inq.originPort || '', destPort: inq.destPort || ''
        };
      })(),
      contract: stripInternalKeys(data.contracts[p.id] || null), // §8.1 客户签合同依赖 + 剔除 _ 内部键
      // R9 双向可见：让免登访客也能看到协作方泳道进行到哪（用户红线「我方流程进行到哪，客户也跟到哪」）。
      // 严格白名单投影：只回 lane/key/title/status 四个结构性字段，绝不回 fields / attachments /
      // note / participants / 联系方式 / 金额，与 §8.1 零角色隔离口径一致，不新增泄露面。
      laneProgress: (multirole.getCrossTrackProgress(p.id).laneProgress || []).map(x => ({
        lane: x.lane || null, key: x.key || '', title: x.title || '', status: x.status || 'TODO'
      }))
    });
  });

  // ——— 客户回填接单清单 ———
  app.post('/api/portal/:code/shipment', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const cur = data.shipments[p.id] || { projectId: p.id };
    const allow = ['cargoNameCn', 'cargoNameEn', 'cargoType', 'grossWeight', 'volume', 'packages', 'quantity',
      'origin', 'destCountry', 'destPort', 'tradeTerm', 'goodsReadyDate', 'expectedSailing',
      'containerMode', 'containerType', 'consigneeInfo', 'cargoValue',
      'shipperName', 'shipperPhone', 'shipperAddr',
      'consigneeName', 'consigneeAddr', 'consigneePhone', 'specialReq',
      'portCode', 'insuranceType'];
    const body = req.body || {};
    // U1：数值字段先「全量校验」再写 cur——与登录端 server.js 的 422 invalid_number 同口径。
    // 必须先校验后写：cur 是 data.shipments[p.id] 的引用，边校验边写会让 422 请求在内存里留下半写入。
    for (const k of allow) {
      if (!NUM_SHIP_FIELDS.has(k)) continue;
      const v = body[k];
      if (v === undefined || v === null || String(v).trim() === '') continue; // 空值仍按原逻辑跳过
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(422).json({ error: 'invalid_number', field: k,
          message: '字段 ' + k + ' 必须是非负数字（收到 ' + JSON.stringify(v) + '）' });
      }
    }
    // 空串不覆盖货代已核对的值（避免客户误清空）；
    // portCode / insuranceType 必须在写 cur 之前就归一并限长——这一步与「是否关联询价」无关，
    // 否则无关联询价时原始文本（如 'cns h a' / 'BOGUS' / 超长串）会原样落进 shipments。
    allow.forEach(k => {
      if (body[k] === undefined || body[k] === null || String(body[k]).trim() === '') return;
      let v = String(body[k]);
      if (NUM_SHIP_FIELDS.has(k)) {
        cur[k] = Number(v); // 与登录端一致存为 number，杜绝 'abc'/'-5' 之外的字符串数值继续下游传播
        return;
      }
      v = v.slice(0, SHIP_TEXT_MAX); // U2：shipperName/consigneeInfo/specialReq 等统一截 2000
      if (k === 'portCode') {
        v = String(require('./port-flow').resolvePortCode(v.toUpperCase().trim()) || '').slice(0, 40);
      } else if (k === 'insuranceType') {
        v = normalizeInsuranceType(v).slice(0, 40);
      }
      cur[k] = v;
    });
    // U3：条款归一与是否关联询价无关，先落回 cur，再让 inq 同步归一后的值。
    if (cur.tradeTerm !== undefined && String(cur.tradeTerm).trim() !== '') {
      cur.tradeTerm = normalizeTradeTerm(cur.tradeTerm);
    }
    // U2：整包留档改限额版（超限只保留关键字段摘要），避免单个 6MB 字段把 data.json 撑到 25MB。
    cur.clientAnswersJson = buildClientAnswersJson(body);
    cur.updatedAt = Date.now();
    data.shipments[p.id] = cur;
    // 第1步自动标记完成
    const s0 = stepsOf(p.id).find(s => s.stepIndex === 0);
    if (s0) { s0.status = 'DONE'; s0.updatedAt = Date.now(); }
    // 回填后自动建通讯录：发货人（委托人）为客户联系人，收货人另建一条
    autoContact(p, 'CLIENT', '客户', cur.shipperName, cur.shipperPhone,
      p.customerName || '', cur.shipperAddr || '', '接单清单回填');
    if (cur.consigneeName) {
      autoContact(p, 'CLIENT', '客户收货人', cur.consigneeName, cur.consigneePhone,
        '', cur.consigneeAddr || '', '收货人（做提单用）');
    }
    // 客户回填即时写回关联询价记录：让管理员「询价报价」列表/详情立即反映客户填写内容，
    // 无需手动打开并保存编辑弹窗。仅在非空时覆盖，避免清空既有值。
    // 2026-10-27 修复：原实现只同步 5 个字段（起运/目的/条款/箱型/品名），
    //   货值、毛重、体积、件数全部丢失 → 列表与编辑弹窗显示「—」，用户以为回传没生效。
    const inq = Object.values(data.inquiries || {}).find(q => !q.deleted && q.projectId === p.id);
    if (inq) {
      const nonEmpty = v => v !== undefined && v !== null && String(v).trim() !== '';
      if (nonEmpty(cur.origin)) inq.originPort = String(cur.origin).trim();
      // portCode 已在写 cur 前经 resolvePortCode 归一（见上），此处只把归一值同步给 inq。
      // 客户给了港口文本但无法解析时清空两侧，靠 inq.originPort 文本兜底，不抛 400。
      if (nonEmpty(cur.portCode)) {
        inq.portCode = cur.portCode;
      } else if (nonEmpty(body.portCode)) {
        inq.portCode = '';
        cur.portCode = '';
      }
      // 保险类别：仅客户本次回传非空才归一覆盖；空值（含客户误清空）不覆盖货代已核对的险种，
      // 新单尚无既有值时兜底 FPA。cur 侧只在非空时写入，空串不覆盖规则与上面其它字段一致。
      if (nonEmpty(cur.insuranceType)) {
        inq.insuranceType = normalizeInsuranceType(cur.insuranceType);
      } else {
        inq.insuranceType = inq.insuranceType || 'FPA';
      }
      if (nonEmpty(cur.destPort)) inq.destPort = String(cur.destPort).trim();
      // cur.tradeTerm 已在写 inq 之前统一归一（见上）；此处只同步归一后的权威值。
      if (nonEmpty(cur.tradeTerm)) inq.tradeTerm = cur.tradeTerm;
      if (nonEmpty(cur.containerType)) inq.containerType = String(cur.containerType).trim();
      if (nonEmpty(cur.cargoNameCn)) inq.cargoDesc = String(cur.cargoNameCn).trim();
      if (nonEmpty(cur.cargoValue)) {
        const n = Number(String(cur.cargoValue).replace(/[^\d.]/g, ''));
        if (isFinite(n) && n > 0) inq.cargoValue = n;
      }
      // 毛重/体积/件数：询价主档原先不存，导致「按重量体积推荐箱型」每次都要重填
      if (nonEmpty(cur.grossWeight)) inq.grossWeight = Number(cur.grossWeight) || inq.grossWeight;
      if (nonEmpty(cur.volume)) inq.volume = Number(cur.volume) || inq.volume;
      if (nonEmpty(cur.packages)) inq.packages = Number(cur.packages) || inq.packages;
      inq.updatedAt = Date.now();
    }
    persist();
    broadcast(p.id, 'shipment');
    res.json({ ok: true, shipment: cur });
  });

  // ——— 第三方回填步骤字段 ———
  app.post('/api/portal/:code/step/:idx/fields', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const idx = parseInt(req.params.idx, 10);
    const step = stepsOf(p.id).find(s => s.stepIndex === idx);
    if (!step) { res.status(404).json({ error: '步骤不存在' }); return; }
    const f = parseJson(step.fieldsJson, {});
    // 协作方只能回填自己的作业字段：拒绝内部/订舱字段被覆盖（soNo/vessel/cutOff/印章等），空串不覆盖已填值
    const DENY = ['soNo', 'vessel', 'voyage', 'carrier', 'cutOff', 'vgmCut', 'etd', 'status', 'blNo',
      'releaseType', 'statementNo', 'payStatus', 'archiveNo', 'companyStampPng', 'legalSignPng',
      'clientSignPng', 'clientStampPng', 'bookingSubmittedAt', 'bookingSubmittedTo', 'bookingNote'];
    Object.keys(req.body || {}).forEach(k => {
      if (DENY.indexOf(k) >= 0 || k.charAt(0) === '_') return;
      const v = req.body[k];
      if (v === undefined || v === null) return;
      const sv = String(v);
      if (sv.trim() === '') return; // 空串不覆盖
      f[k] = sv.slice(0, 2000);
    });
    step.fieldsJson = JSON.stringify(f);
    step.updatedAt = Date.now();
    // 该步骤若回传了联系方式，自动建通讯录
    const spec = STEP_CONTACT_SPEC[idx];
    if (spec) {
      const pick = (keys) => keys.map(k => f[k]).find(v => v && String(v).trim()) || '';
      autoContact(p, spec.category, spec.label,
        pick(spec.name), pick(spec.phone), pick(spec.company),
        f.packingAddr || f.packingPlace || '', `第${idx + 1}步回传`);
    }
    // 提箱装箱（第⑥步）车队回传的箱号/封号，写入运单多箱明细，使装箱单 / 提单自动带上真实箱号封号（仅按箱号合并，不覆盖既有货重/体积）
    if (idx === 6) {
      const cn = String((req.body && req.body.containerNo) || '').trim();
      if (cn) {
        const ship = data.shipments[p.id] || (data.shipments[p.id] = { projectId: p.id, boxes: [] });
        const boxes = Array.isArray(ship.boxes) ? ship.boxes : (ship.boxes = []);
        let b = boxes.find(x => x.containerNo === cn);
        if (!b) { b = { containerNo: cn }; boxes.push(b); }
        const seal = String((req.body && req.body.sealNo) || '').trim();
        if (seal) b.sealNo = seal.slice(0, 40);
        const vw = Number((req.body && req.body.vgmWeight));
        if (isFinite(vw) && vw > 0) b.vgmWeight = Math.round(vw); // 车队称重实重，VGM 申报优先采用
        ship.updatedAt = Date.now();
      }
    }
    persist();
    broadcast(p.id, 'step');
    res.json({ ok: true, fields: f });
  });

  // ——— 第三方/客户确认完成 ———
  app.post('/api/portal/:code/step/:idx/confirm', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const idx = parseInt(req.params.idx, 10);
    const step = stepsOf(p.id).find(s => s.stepIndex === idx);
    if (!step) { res.status(404).json({ error: '步骤不存在' }); return; }
    // 允许协作方确认的步骤与前端 STEP_SPEC 对齐（1/2/9 为「确认已阅」类，5/6/7/8 为作业步）；
    // 3/4 等货代内部步仍禁止。5/6/7/8 保留给 ?step=N 分发给车队/报关行的分享码设计用途。
    const PORTAL_CONFIRM_STEPS = [0, 1, 2, 5, 6, 7, 8, 9];
    if (PORTAL_CONFIRM_STEPS.indexOf(idx) < 0) { res.status(403).json({ error: 'step_not_confirmable' }); return; }
    // 作业步必须已回填内容才能确认，杜绝任何持码者空内容把作业步置 DONE（伪造进度）。
    // 0 由 /shipment 自动 DONE、1/2 是「确认已阅」，均不加此校验。
    const PORTAL_CONTENT_STEPS = [5, 6, 7, 8, 9];
    if (PORTAL_CONTENT_STEPS.indexOf(idx) >= 0) {
      const fields = parseJson(step.fieldsJson, {}) || {};
      const atts = parseJson(step.attachmentsJson, []) || [];
      const hasField = Object.keys(fields).some(k => String(fields[k] == null ? '' : fields[k]).trim() !== '');
      const hasAtt = atts.some(a => a && (a.attachmentId || a.data));
      if (!hasField && !hasAtt) { res.status(422).json({ error: 'step_content_required' }); return; }
    }
    step.status = 'DONE';
    const who = (req.body && req.body.who) ? req.body.who : '外部协作方';
    step.note = (step.note ? step.note + ' | ' : '') + who + ' 已确认 ' + new Date().toLocaleString('zh-CN');
    step.updatedAt = Date.now();
    persist();
    broadcast(p.id, 'step');
    res.json({ ok: true });
  });

  // ——— 上传附件（按步骤归档）———
  // 门户附件上限：与后台 routes-files.js 对齐（单文件 10MB、每步 20 条）。
  // 客户端 8MB 判断可被直接 POST 绕过，而全局 express.json 限额是 25mb——
  // 服务端不拦 = 25MB base64 进 steps.attachmentsJson，再经 persist() 全量写进 data.json（DoS）。
  const PORTAL_MAX_FILE_BYTES = 10 * 1024 * 1024;   // 同 routes-files.js 的 MAX_FILE_BYTES
  const PORTAL_MAX_PER_STEP = 20;
  function b64Bytes(b64) {
    const s = String(b64 == null ? '' : b64);
    const i = s.indexOf('base64,');
    return Math.floor((i >= 0 ? s.slice(i + 7) : s).length * 3 / 4);
  }
  app.post('/api/portal/:code/upload', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const { stepIndex, name, docId, data: b64 } = req.body || {};
    const step = stepsOf(p.id).find(s => s.stepIndex === parseInt(stepIndex, 10));
    if (!step) { res.status(404).json({ error: '步骤不存在' }); return; }
    if (!b64) { res.status(400).json({ error: '文件为空' }); return; }
    if (b64Bytes(b64) > PORTAL_MAX_FILE_BYTES) { res.status(413).json({ error: 'file_too_large' }); return; }
    const arr = parseJson(step.attachmentsJson, []);
    const rawDocId = docId == null || String(docId).trim() === '' ? null : String(docId).trim().slice(0, 40);
    // docId 必须命中「本项目 + 未删除」的单据才认领；伪造/跨项目 id 一律降级为未绑定。
    // 不抛 400：老客户端仍可传历史 docId，静默置 null 不影响上传主流程。
    const boundDoc = rawDocId && data.documents ? data.documents[rawDocId] : null;
    const safeDocId = (boundDoc && !boundDoc.deleted && boundDoc.projectId === p.id) ? rawDocId : null;
    // U2：文件名去控制字符/路径分隔符并截 120，避免同名覆盖失效、data.json 被超长名撑爆。
    const fileName = safePortalFileName(name);
    // 同 name（联合 docId）重复上传覆盖旧项而非累积：门户回传按钮常被重复点击/重试，
    // 原实现每次 arr.push 会让 count 1/2/3 递增、20 条上限被同名单据耗尽，且与多角色
    // upload 的「同 label 覆盖」语义不一致。替换保留新字节，旧元数据软删避免 data.attachments 膨胀。
    // 上限只约束「新增」条目：覆盖不占新名额，count 仍封顶 20。
    const idx = arr.findIndex(a => a && !a.deleted && a.name === fileName && (a.docId || null) === safeDocId);
    if (idx < 0 && arr.length >= PORTAL_MAX_PER_STEP) { res.status(413).json({ error: 'too_many_attachments' }); return; }
    // 免登上传身份固定 CUSTOMER：绝不接收客户端传入的 producerRole，杜绝冒充货代/报关行。
    const attId = newId('att');
    const ref = { attachmentId: attId, docId: safeDocId, producerRole: 'CUSTOMER', stepKey: step.key,
      name: fileName, data: b64, by: 'external', at: Date.now() };
    if (idx >= 0) {
      const old = arr[idx] || {};
      if (old.attachmentId && data.attachments && data.attachments[old.attachmentId]) {
        data.attachments[old.attachmentId].deleted = true;
      }
      arr[idx] = ref;
    } else {
      arr.push(ref);
    }
    // 元数据单独落 data.attachments（字节仍只在 step.attachmentsJson 存一份，避免 data.json 翻倍）；
    // 多角色附件端点按 canViewAttachment 鉴权后可经 legacy 引用回读到同一份字节。
    if (!data.attachments) data.attachments = {};
    // AQ-1：后台 GET /api/attachments 按 a.companyId === req.user.companyId（**公司ID**）过滤，
    // 旧实现写 p.id（项目ID）→ 货代永远看不到客户经分享码上传的单据。
    // 取项目 owner 的所属公司；免登客户可能无 users 记录 / 老数据 owner 缺失 → 回落空串，不抛。
    // 协同可见性（外部角色跨公司看附件）仍由 canViewAttachment / canAccessAttachmentProject
    // 走项目参与关系判定，与本字段无关，故此处只修正元数据归属。
    const ownerCompanyId = (data.users && data.users[p.ownerId] && data.users[p.ownerId].companyId) || '';
    data.attachments[attId] = {
      id: attId, companyId: ownerCompanyId, refType: 'laneStep', refId: step.id, projectId: p.id,
      docId: safeDocId, stepKey: step.key, producerRole: 'CUSTOMER',
      producerRef: 'share:' + String(req.params.code || '').toUpperCase(),
      fileName, mime: (/^data:(.*?);/.exec(String(b64)) || [])[1] || 'application/octet-stream',
      size: b64Bytes(b64), storage: 'step-ref', uploadedBy: 'external', createdAt: Date.now(), deleted: false
    };
    step.attachmentsJson = JSON.stringify(arr);
    step.updatedAt = Date.now();
    persist();
    broadcast(p.id, 'step');
    broadcast(p.id, { type: 'document', docId: safeDocId, stepKey: step.key, at: Date.now() });
    res.json({ ok: true, count: arr.length, attachmentId: attId, docId: safeDocId });
  });

  // ——— 客户补填甲方信息（可单独保存，不必等签名）———
  app.post('/api/portal/:code/contract/client-info', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const c = data.contracts[p.id] || {};
    const b = req.body || {};
    // 甲方（委托方）主体信息
    if (b.clientName !== undefined) c.clientName = String(b.clientName);
    if (b.clientCode !== undefined) c.clientCode = String(b.clientCode);
    if (b.clientAddr !== undefined) c.clientAddr = String(b.clientAddr);
    if (b.clientPhone !== undefined) c.clientPhone = String(b.clientPhone);
    if (b.clientContact !== undefined) c.clientContact = String(b.clientContact);
    c.projectId = p.id;
    c.clientInfoAt = Date.now();
    c.updatedAt = Date.now();
    data.contracts[p.id] = c;
    // 甲方联系人自动进通讯录
    autoContact(p, 'CLIENT', '客户', b.clientContact || b.clientName, b.clientPhone,
      b.clientName || p.customerName || '', b.clientAddr || '', '合同甲方联系人');
    persist();
    broadcast(p.id, 'contract');
    res.json({ ok: true, contract: c });
  });

  // ——— 客户在线签署合同（手写签名 和/或 盖章图片，附甲方补填信息）———
  app.post('/api/portal/:code/contract/sign', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const c = data.contracts[p.id] || {};
    if (!c.content) { res.status(400).json({ error: '货代尚未生成合同，请稍后再试' }); return; }
    const { name, signPng, stampPng, clientName, clientCode, clientAddr, clientPhone, clientContact } = req.body || {};
    if (!signPng && !stampPng) { res.status(400).json({ error: '请提供手写签名或盖章图片' }); return; }
    // 只接受 data:image 图片，防 javascript:/HTML 注入（存储型 XSS）
    if (signPng && !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(String(signPng))) { res.status(400).json({ error: 'invalid_image' }); return; }
    if (stampPng && !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(String(stampPng))) { res.status(400).json({ error: 'invalid_image' }); return; }
    if ((signPng && b64Bytes(signPng) > PORTAL_MAX_FILE_BYTES) || (stampPng && b64Bytes(stampPng) > PORTAL_MAX_FILE_BYTES)) {
      res.status(413).json({ error: 'file_too_large' }); return;
    }
    c.projectId = p.id;
    if (signPng) c.clientSignPng = signPng;
    if (stampPng) c.clientStampPng = stampPng;
    if (clientName) c.clientName = String(clientName);
    if (clientCode) c.clientCode = String(clientCode);
    if (clientAddr) c.clientAddr = String(clientAddr);
    if (clientPhone) c.clientPhone = String(clientPhone);
    if (clientContact) c.clientContact = String(clientContact);
    c.clientSignName = name || c.clientContact || '客户';
    c.clientSignedAt = Date.now();
    c.status = 'SIGNED';
    c.updatedAt = Date.now();
    data.contracts[p.id] = c;
    autoContact(p, 'CLIENT', '客户', c.clientContact || c.clientSignName, c.clientPhone,
      c.clientName || p.customerName || '', c.clientAddr || '', '合同签署人');
    persist();
    broadcast(p.id, 'contract');
    res.json({ ok: true, contract: c });
  });

  // ——— 客户上传已签章合同（扫描件/照片）———
  app.post('/api/portal/:code/contract/upload', (req, res) => {
    const p = findProjectByCode(req.params.code);
    if (!p) { res.status(404).json({ error: '链接无效' }); return; }
    const { name, data: dataUrl } = req.body || {};
    if (!dataUrl) { res.status(400).json({ error: '文件为空' }); return; }
    // 只接受 data:image 图片，防 javascript:/HTML 注入（存储型 XSS）
    if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(String(dataUrl))) { res.status(400).json({ error: 'invalid_image' }); return; }
    if (b64Bytes(dataUrl) > PORTAL_MAX_FILE_BYTES) { res.status(413).json({ error: 'file_too_large' }); return; }
    const c = data.contracts[p.id] || { projectId: p.id, content: '' };
    c.clientSignPng = dataUrl;                       // 直接存 data URL，网页端可直接 <img> 显示
    c.clientSignName = '（上传已签章合同：' + (name || '文件') + '）';
    c.clientSignedAt = Date.now();
    c.status = 'SIGNED';
    c.updatedAt = Date.now();
    data.contracts[p.id] = c;
    persist();
    broadcast(p.id, 'contract');
    res.json({ ok: true });
  });

  console.log('[routes] 客户端免注册门户已注册：/p/<分享码>');
};
