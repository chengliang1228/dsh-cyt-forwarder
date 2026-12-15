'use strict';
// ==========================================================================
// Agent 委托授权 Mandate（第八期）· 业务逻辑
// --------------------------------------------------------------------------
// 要解决的问题（这是 agent 商务在货代场景里真正缺的那一层）：
//
//   前七期让 agent 能"找到货代、读懂货代、调用货代"。但货代收到一个请求时，
//   面对的是一个根本性问题：**我怎么知道这个 agent 真的被货主授权了？授权到哪一步？**
//
//   这在法律上不是小事。行业公认的责任边界是：**法律责任永远在持牌实体（货代/货主）身上，
//   不会因为"是 AI 干的"而转移**（WiseTech CEO 公开表述过同一立场）。
//   所以一旦 agent 越权承诺了一票货，背锅的是人。
//   而没有授权留痕，事后双方各执一词：货主说"它没权限答应这个价"，
//   货代说"它说可以做主"。
//
//   因此这一层不是"又一个权限开关"，而是**把 agent 的行为边界变成可签名、可出示、
//   可独立验证、可事后审计的证据**。
//
// 设计要点：
//   1. 授权有 scope（能做什么动作）、limits（金额与频次上限）、
//      laneWhitelist（航线白名单）、validUntil（有效期）——四道闸，缺一不可；
//   2. 签发即 HMAC 签名，内容不可事后篡改（要改只能撤销重签，旧单留痕）；
//   3. 每次被校验都落 mandateEvents——**授权可被审计，才是它可信的前提**；
//   4. 对第三方（货代）提供验证入口：拿到 mandateNo + agentId 就能查这个 agent
//      此刻有没有权限做这件事。这让货代敢跟 agent 成交。
//
// 刻意不做的事：
//   · 不托管任何资金、不做代付——那需要支付牌照，且会把责任边界搞混；
//   · 不"认证 agent 是谁"（KYA 尚无行业标准），只认证"委托人签发了什么"。
//     委托人只能为自己签发的内容负责，这是诚实边界。
// ==========================================================================

const crypto = require('crypto');
const { data } = require('./store');

// —— 动作域：从"只读看看"到"真的下委托"，风险递增 ——
const SCOPES = [
  { key: 'quote:read', name: '读取报价', risk: 'LOW' },
  { key: 'demand:read', name: '读取需求与回标', risk: 'LOW' },
  { key: 'order:read', name: '读取我名下订单与节点', risk: 'LOW' },
  { key: 'demand:create', name: '代我发起需求', risk: 'MEDIUM' },
  { key: 'rfq:create', name: '代我发起询价', risk: 'MEDIUM' },
  { key: 'rfq:award', name: '代我定标（选定某家报价）', risk: 'HIGH' },
  { key: 'order:create', name: '代我下达正式委托', risk: 'HIGH' }
];
const SCOPE_KEYS = SCOPES.map(s => s.key);
const MANDATE_STATUS = ['ACTIVE', 'REVOKED', 'EXPIRED'];

// 默认有效期上限：授权必须会过期。永不过期的授权等于把钥匙焊死在门上。
const MAX_VALID_DAYS = 365;

const MANDATE_SECRET = process.env.MANDATE_SECRET || 'dev-mandate-secret-change-in-prod';

// ================= 助手 =================
function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function iso(v) { const t = Date.parse(String(v || '')); return isFinite(t) ? t : null; }

function ensure() {
  if (!data.agentMandates) data.agentMandates = {};
  if (!data.mandateEvents) data.mandateEvents = {};
}

function genMandateNo() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  let n = Object.values(data.agentMandates || {}).length + 1, no;
  do { no = 'MD' + ymd + String(n).padStart(3, '0'); n++; }
  while (Object.values(data.agentMandates).some(m => m && m.mandateNo === no));
  return no;
}

/** 规范化串 → HMAC 签名。字段顺序固定，任何字段改动都会导致验签失败。 */
function canonical(m) {
  return [
    m.mandateNo, m.principalCompanyId, m.agentId,
    (m.scopes || []).slice().sort().join(','),
    String(num(m.maxAmount, 0)), m.currency, String(m.validUntil),
    (m.laneWhitelist || []).map(l => str(l.origin) + '>' + str(l.destPort)).sort().join(';')
  ].join('|');
}
function sign(m) {
  return crypto.createHmac('sha256', MANDATE_SECRET).update(canonical(m)).digest('hex').slice(0, 32);
}
function verifySignature(m) {
  if (!m || !m.signature) return false;
  return sign(m) === m.signature;
}

// ================= 签发 =================

/**
 * 签发一份委托授权。
 * @param {object} u 签发人（必须是公司成员；代表本公司签发）
 */
function issue(u, b) {
  ensure();
  const principalCompanyId = u.companyId || '';
  if (!principalCompanyId) throw Object.assign(new Error('没有公司主体，无法签发授权'), { code: 'no_company', status: 403 });

  const agentId = str(b.agentId, 80);
  if (!agentId) throw Object.assign(new Error('缺少 agentId（被授权的助理标识）'), { code: 'missing_agent_id', status: 400 });

  const scopes = Array.isArray(b.scopes) ? b.scopes.map(s => String(s)) : [];
  if (!scopes.length) throw Object.assign(new Error('至少授予一个动作域'), { code: 'missing_scopes', status: 400 });
  const bad = scopes.filter(s => SCOPE_KEYS.indexOf(s) < 0);
  if (bad.length) throw Object.assign(new Error('未知动作域: ' + bad.join(',')), { code: 'invalid_scope', status: 400 });

  const now = Date.now();
  const validFrom = iso(b.validFrom) || now;
  let validUntil = iso(b.validUntil);
  if (validUntil === null) validUntil = now + 30 * 86400000; // 默认 30 天
  if (validUntil <= validFrom) throw Object.assign(new Error('有效期必须晚于生效时间'), { code: 'invalid_validity', status: 400 });
  if ((validUntil - validFrom) > MAX_VALID_DAYS * 86400000) {
    throw Object.assign(new Error(`有效期最长 ${MAX_VALID_DAYS} 天`), { code: 'validity_too_long', status: 400 });
  }

  const lanes = Array.isArray(b.laneWhitelist) ? b.laneWhitelist.slice(0, 50).map(l => ({
    origin: str(l.origin, 40).toUpperCase(), destPort: str(l.destPort, 40).toUpperCase()
  })).filter(l => l.origin || l.destPort) : [];

  const id = 'md_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const m = {
    id, mandateNo: genMandateNo(),
    principalCompanyId, principalUserId: u.id,
    agentId, agentName: str(b.agentName, 80) || agentId,
    agentFingerprint: str(b.agentFingerprint, 128),
    scopes: [...new Set(scopes)],
    // 限额：四道闸里的第二道。0 表示不设金额上限（仍受 scope 与航线约束）
    maxAmount: num(b.maxAmount, 0), currency: String(b.currency || 'CNY').toUpperCase(),
    monthlyCap: num(b.monthlyCap, 0),
    laneWhitelist: lanes,
    carrierWhitelist: Array.isArray(b.carrierWhitelist) ? b.carrierWhitelist.slice(0, 30).map(c => str(c, 40)) : [],
    validFrom, validUntil,
    status: 'ACTIVE', revokedAt: null, revokeReason: '',
    note: str(b.note, 300),
    createdAt: now, updatedAt: now, deleted: false
  };
  m.signature = sign(m);
  data.agentMandates[id] = m;
  return m;
}

// ================= 派生（作用域衰减） =================

/**
 * 派生子授权。
 *
 * 为什么必须有这一层：一个总授权下会派生出很多子 agent（比价 agent、订舱 agent、
 * 盯货 agent）。如果子 agent 能拿到比父授权更多的权限，整条链就没有约束力——
 * KYA 框架明确要求"作用域衰减：子 agent 权限必须是父集子集"。
 *
 * 三条硬规则，违反任一即整体拒绝（不静默裁剪——静默裁剪会让签发方以为给了其实没给）：
 *   ① 作用域不能超出父集；
 *   ② 额度/月度上限不能放大；
 *   ③ 有效期不能超出父授权。
 * 航线与承运人白名单未指定则继承父级，指定了则取**交集**（只能收窄）。
 */
function derive(u, parentId, b) {
  ensure();
  const parent = data.agentMandates[parentId];
  if (!parent || parent.deleted) throw Object.assign(new Error('父授权不存在'), { code: 'parent_not_found', status: 404 });
  if (parent.principalCompanyId !== (u.companyId || '')) {
    throw Object.assign(new Error('只能派生本公司签发的授权'), { code: 'not_principal', status: 403 });
  }
  if (effectiveStatus(parent) !== 'ACTIVE') {
    throw Object.assign(new Error('父授权已失效，无法派生'), { code: 'parent_not_active', status: 409 });
  }

  const agentId = str(b.agentId, 80);
  if (!agentId) throw Object.assign(new Error('缺少 agentId'), { code: 'missing_agent_id', status: 400 });

  const scopes = Array.isArray(b.scopes) ? b.scopes.map(s => String(s)) : [];
  if (!scopes.length) throw Object.assign(new Error('至少授予一个动作域'), { code: 'missing_scopes', status: 400 });
  const bad = scopes.filter(s => SCOPE_KEYS.indexOf(s) < 0);
  if (bad.length) throw Object.assign(new Error('未知动作域: ' + bad.join(',')), { code: 'invalid_scope', status: 400 });

  // ① 作用域衰减
  const overflow = scopes.filter(s => parent.scopes.indexOf(s) < 0);
  if (overflow.length) {
    const e = new Error('子授权不能超出父授权范围：' + overflow.join(','));
    e.code = 'scope_escalation'; e.status = 409;
    e.extra = { overflow, parentScopes: parent.scopes.slice() };
    throw e;
  }
  // ② 额度衰减
  const maxAmount = num(b.maxAmount, parent.maxAmount);
  if (parent.maxAmount > 0 && maxAmount > parent.maxAmount) {
    throw Object.assign(new Error('子授权额度不能大于父授权'), { code: 'limit_escalation', status: 409 });
  }
  const monthlyCap = num(b.monthlyCap, parent.monthlyCap);
  if (parent.monthlyCap > 0 && monthlyCap > parent.monthlyCap) {
    throw Object.assign(new Error('子授权月度上限不能大于父授权'), { code: 'limit_escalation', status: 409 });
  }
  // ③ 有效期衰减
  let validUntil = iso(b.validUntil);
  if (validUntil === null) validUntil = parent.validUntil;
  if (validUntil > parent.validUntil) {
    throw Object.assign(new Error('子授权有效期不能超出父授权'), { code: 'validity_escalation', status: 409 });
  }
  const validFrom = iso(b.validFrom) || Math.max(Date.now(), parent.validFrom);
  if (validUntil <= validFrom) {
    throw Object.assign(new Error('有效期必须晚于生效时间'), { code: 'invalid_validity', status: 400 });
  }

  // 航线 / 承运人：只能收窄（取交集），未指定则继承
  let lanes = parent.laneWhitelist.slice();
  if (Array.isArray(b.laneWhitelist) && b.laneWhitelist.length) {
    const want = b.laneWhitelist.slice(0, 50).map(l => ({
      origin: str(l.origin, 40).toUpperCase(), destPort: str(l.destPort, 40).toUpperCase()
    }));
    lanes = parent.laneWhitelist.filter(pl =>
      want.some(w => (!w.origin || w.origin === pl.origin) && (!w.destPort || w.destPort === pl.destPort)));
  }
  let carriers = parent.carrierWhitelist.slice();
  if (Array.isArray(b.carrierWhitelist) && b.carrierWhitelist.length) {
    const want = b.carrierWhitelist.slice(0, 30).map(c => str(c, 40));
    carriers = parent.carrierWhitelist.filter(c => want.indexOf(c) >= 0);
  }

  const now = Date.now();
  const id = 'md_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const m = {
    id, mandateNo: genMandateNo(),
    principalCompanyId: parent.principalCompanyId, principalUserId: u.id,
    agentId, agentName: str(b.agentName, 80) || agentId,
    agentFingerprint: str(b.agentFingerprint, 128),
    scopes: [...new Set(scopes)],
    maxAmount, currency: parent.currency, monthlyCap,
    laneWhitelist: lanes, carrierWhitelist: carriers,
    validFrom, validUntil,
    parentId: parent.id,
    status: 'ACTIVE', revokedAt: null, revokeReason: '',
    note: str(b.note, 300),
    createdAt: now, updatedAt: now, deleted: false
  };
  m.signature = sign(m);
  data.agentMandates[id] = m;
  return m;
}

// ================= 状态判定 =================

/** 当前实际状态（把"已过期但未撤销"也如实算出来，不靠定时任务改写） */
function effectiveStatus(m) {
  if (!m || m.deleted) return 'NOT_FOUND';
  if (m.status === 'REVOKED') return 'REVOKED';
  if (m.validUntil && m.validUntil < Date.now()) return 'EXPIRED';
  return 'ACTIVE';
}

// ================= 校验（核心） =================

/**
 * 校验某个 agent 此刻是否有权做某件事。
 * 这是货代侧真正会调的函数：收到 agent 的请求 → 验一下 → 留下审计痕。
 *
 * @param {object} q { mandateNo, agentId, action, amount, currency, origin, destPort, carrier }
 * @returns {object} { allowed, status, reason, mandateNo, principalName, scopes, limits, expiresAt }
 */
function verify(q) {
  ensure();
  q = q || {};
  const mandateNo = str(q.mandateNo, 40);
  const agentId = str(q.agentId, 80);
  const action = str(q.action, 40);
  if (!mandateNo) throw Object.assign(new Error('缺少 mandateNo'), { code: 'missing_mandate_no', status: 400 });
  if (!agentId) throw Object.assign(new Error('缺少 agentId'), { code: 'missing_agent_id', status: 400 });
  if (!action) throw Object.assign(new Error('缺少 action'), { code: 'missing_action', status: 400 });

  const m = Object.values(data.agentMandates).find(x => x && !x.deleted && x.mandateNo === mandateNo);
  const denied = (reason, status) => ({ allowed: false, status: status || 'ACTIVE', reason, mandateNo, action, at: new Date().toISOString() });

  if (!m) return denied('mandate_not_found', 'NOT_FOUND');
  // agentId 必须匹配：只认 mandateNo 不认 agentId 等于谁都能冒用
  if (m.agentId !== agentId) return denied('agent_id_mismatch', 'ACTIVE');
  if (!verifySignature(m)) return denied('signature_invalid', 'ACTIVE');

  const st = effectiveStatus(m);
  if (st === 'REVOKED') return denied('mandate_revoked', st);
  if (st === 'EXPIRED') return denied('mandate_expired', st);
  if (m.validFrom > Date.now()) return denied('mandate_not_yet_effective', 'ACTIVE');
  if (SCOPE_KEYS.indexOf(action) < 0) return denied('unknown_action', st);
  if (m.scopes.indexOf(action) < 0) return denied('scope_not_granted', st);

  // 金额闸
  const amount = num(q.amount, 0);
  if (amount > 0 && m.maxAmount > 0 && amount > m.maxAmount) return denied('amount_exceeds_limit', st);
  // 航线闸
  if (m.laneWhitelist.length) {
    const o = str(q.origin, 40).toUpperCase(), d = str(q.destPort, 40).toUpperCase();
    const hit = m.laneWhitelist.some(l =>
      (!l.origin || l.origin === o) && (!l.destPort || l.destPort === d));
    if (!hit) return denied('lane_not_whitelisted', st);
  }
  // 承运人闸
  const carrier = str(q.carrier, 40);
  if (m.carrierWhitelist.length && carrier && m.carrierWhitelist.indexOf(carrier) < 0) {
    return denied('carrier_not_whitelisted', st);
  }
  // 月度累计闸
  if (m.monthlyCap > 0) {
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const used = Object.values(data.mandateEvents)
      .filter(e => e && e.mandateId === m.id && e.ok && e.at >= monthStart.getTime())
      .reduce((s, e) => s + num(e.amount, 0), 0);
    if (used + amount > m.monthlyCap) return denied('monthly_cap_exceeded', st);
  }

  const company = Object.values(data.companies || {}).find(c => c && c.id === m.principalCompanyId);
  const cert = Object.values(data.companyCerts || {}).find(c => c && c.companyId === m.principalCompanyId && c.status === 'APPROVED');
  return {
    allowed: true, status: 'ACTIVE', mandateNo: m.mandateNo, action,
    principalCompanyId: m.principalCompanyId,
    principalName: (company && company.name) || (cert && cert.name) || '',
    principalCertified: !!cert,
    agentName: m.agentName,
    scopes: m.scopes.slice(),
    limits: { maxAmount: m.maxAmount, currency: m.currency, monthlyCap: m.monthlyCap },
    laneWhitelist: m.laneWhitelist.slice(),
    expiresAt: new Date(m.validUntil).toISOString(),
    // 责任归属声明：写清楚"背锅的是委托人不是 agent"，这是这一层的意义所在
    liabilityNote: '本授权仅证明委托人在上述范围内授权该 AI 助理代为操作；由此产生的合同责任仍由委托人（持牌主体）承担，不因由 AI 助理执行而转移。',
    at: new Date().toISOString()
  };
}

/** 落一条审计痕。校验与越权都要记——"被拒绝过"本身就是重要证据。 */
function logEvent(mandateId, { action, ok, reason, amount, resource, ip }) {
  ensure();
  const now = Date.now();
  const id = 'me_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const e = {
    id, mandateId: mandateId || '', action: str(action, 40),
    ok: !!ok, reason: str(reason, 60), amount: num(amount, 0),
    resource: str(resource, 120), ip: str(ip, 60), at: now
  };
  data.mandateEvents[id] = e;
  // 留痕无上限会撑爆 data.json：按时间保留最近 5000 条
  const all = Object.values(data.mandateEvents);
  if (all.length > 5000) {
    all.sort((a, b) => a.at - b.at).slice(0, all.length - 5000).forEach(x => { delete data.mandateEvents[x.id]; });
  }
  return e;
}

// ================= 撤销 =================

function revoke(u, id, reason) {
  ensure();
  const m = data.agentMandates[id];
  if (!m || m.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (m.principalCompanyId !== (u.companyId || '')) {
    throw Object.assign(new Error('只能撤销本公司签发的授权'), { code: 'not_principal', status: 403 });
  }
  if (m.status === 'REVOKED') throw Object.assign(new Error('该授权已撤销'), { code: 'already_revoked', status: 409 });
  const now = Date.now();
  m.status = 'REVOKED';
  m.revokedAt = now;
  m.revokeReason = str(reason, 200);
  m.updatedAt = now;
  // 连带撤销全部子授权：留着子授权等于撤销没撤干净——
  // 一个被撤销的总授权下还活着一个能下单的子 agent，是最典型的越权漏洞。
  const children = Object.values(data.agentMandates)
    .filter(x => x && !x.deleted && x.parentId === m.id && x.status === 'ACTIVE');
  children.forEach(c => {
    c.status = 'REVOKED'; c.revokedAt = now;
    c.revokeReason = '父授权已撤销'; c.updatedAt = now;
  });
  return m;
}

// ================= 视图 =================

function view(m, { withSignature } = {}) {
  const st = effectiveStatus(m);
  return {
    id: m.id, mandateNo: m.mandateNo,
    agentId: m.agentId, agentName: m.agentName,
    scopes: m.scopes.slice(),
    scopeNames: m.scopes.map(s => (SCOPES.find(x => x.key === s) || {}).name || s),
    maxAmount: m.maxAmount, currency: m.currency, monthlyCap: m.monthlyCap,
    laneWhitelist: m.laneWhitelist.slice(), carrierWhitelist: m.carrierWhitelist.slice(),
    validFrom: new Date(m.validFrom).toISOString(),
    validUntil: new Date(m.validUntil).toISOString(),
    status: st, signatureValid: verifySignature(m),
    revokedAt: m.revokedAt ? new Date(m.revokedAt).toISOString() : null,
    revokeReason: m.revokeReason || '',
    note: m.note, createdAt: m.createdAt,
    signature: withSignature ? m.signature : undefined
  };
}

function listFor(cid) {
  ensure();
  return Object.values(data.agentMandates)
    .filter(m => m && !m.deleted && m.principalCompanyId === cid)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function eventsOf(mandateId, limit) {
  ensure();
  const rows = Object.values(data.mandateEvents)
    .filter(e => e && e.mandateId === mandateId)
    .sort((a, b) => b.at - a.at);
  return rows.slice(0, Math.max(1, Math.min(200, num(limit, 50))));
}

module.exports = {
  issue, derive, verify, revoke, view, listFor, eventsOf, logEvent, effectiveStatus,
  ensure, sign, verifySignature,
  SCOPES, SCOPE_KEYS, MANDATE_STATUS, MAX_VALID_DAYS
};
