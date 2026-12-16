'use strict';
// connector-auth.js — 连接器授权状态与凭证（2026-12-01）
//
// 目标：像 WorkBuddy 连接器那样「+ 添加 → 授权 → 已连接 → 可直接调用」。
//
// 合规边界（绝不夸大）：
//   - auto（A 档真 API）：凭证验证通过后，Agent 可直接调用（发邮件/查企业等）。
//   - assist（B 档辅助）：平台禁止自动私信，绑定账号只用于「一键打开该账号 + 内容回填」，
//     发送必须人工执行。绑定不等于自动发送。
//   - link（C 档/交易平台）：只保存账号引用，一键跳到对应平台操作。
//
// 安全铁律：
//   1. 凭证（apiKey/token）按【公司隔离】存 data.connectorAuths，明文只写入内存落盘，
//      所有读接口只回掩码；绝不进日志、不进前端源码、不进错误 message。
//   2. 只有公司主账户/管理员能增删连接（与集成中心 adminOnly 同口径）。
//   3. 连通测试只用凭证做一次轻量校验，不把凭证拼进 URL 查询串（防日志泄露）。

const { data, persist, newId } = require('./store');
const { adminOnly } = require('./auth');
const credits = require('./ai-credits');
const connectors = require('./connectors');

const STATUS = { DISCONNECTED: 'DISCONNECTED', CONNECTED: 'CONNECTED', FAILED: 'FAILED' };

function coll() {
  if (!data.connectorAuths) data.connectorAuths = {};
  return data.connectorAuths;
}
function cid(req) { return (req.user && req.user.companyId) || ''; }

function mask(secret) {
  const s = String(secret || '');
  if (!s) return '';
  return s.length <= 8 ? '****' : '****' + s.slice(-4);
}

/** 公司视角的连接列表（只读白名单，凭证只回掩码） */
function list(companyId) {
  const byKey = {};
  Object.values(coll()).forEach(r => {
    if (r && r.companyId === companyId) byKey[r.connectorKey] = {
      connectorKey: r.connectorKey,
      status: r.status,
      mode: r.mode,
      provider: r.provider || '',
      oauth: !!r.provider,
      expiresAt: r.expiresAt || 0,
      credentialMasked: mask(r.credential),
      accountLabel: r.accountLabel || '',
      lastTestAt: r.lastTestAt || 0,
      lastTestOk: r.lastTestOk == null ? null : !!r.lastTestOk,
      lastError: r.lastError || '',
      createdAt: r.createdAt, updatedAt: r.updatedAt
    };
  });
  return byKey;
}

/** 取连接凭证（仅供服务端调用方使用，绝不外发）。
 *  2026-12-11 修复：原实现只在 status===CONNECTED 时返回凭证，导致「一次连通测试失败」
 *  把凭证也一并作废（状态变 FAILED），后续抓取/调用全部拿不到凭证。
 *  FAILED 的语义只是「上次测试没通过」，不等于「凭证不存在」——凭证该用还得用，
 *  由调用方按实际请求结果判断。这里改为：只要有凭证就返回。 */
function credential(companyId, connectorKey) {
  const row = Object.values(coll()).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  if (!row) return '';
  return row.credential || '';
}
/** 是否已连接。
 *  2026-12-11 修复：原实现要求 status===CONNECTED，但「凭证验证失败」会把状态改成 FAILED，
 *  于是用户明明保存了凭证、系统里也有凭证，接口却回「未连接」——语义错乱。
 *  FAILED 的真实含义是「上次验证没通过」，连接关系本身仍然存在。
 *  这里改为：只要存在该连接记录（且不是被显式断开删除）就算已连接，
 *  具体能不能用由 lastTestOk / credential 判断，由调用方决定。 */
function isConnected(companyId, connectorKey) {
  const row = Object.values(coll()).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  return !!row;
}

/** 轻量凭证校验：只验证「非空 + 格式合理」，不发起外部请求（外部 API 连通性由适配器 test 端点负责）。
 *  真实平台凭证千差万别，这里只做通用守门，具体鉴权留给调用时的平台 API。 */
function validateCredential(mode, raw) {
  const s = String(raw || '').trim();
  if (s.length < 6) return { ok: false, error: '凭证至少 6 位' };
  if (s.length > 4096) return { ok: false, error: '凭证过长' };
  // 拒绝控制字符与换行注入（防日志/响应污染）
  if (/[\x00-\x1f\x7f]/.test(s)) return { ok: false, error: '凭证含非法字符' };
  return { ok: true };
}

function connect(companyId, connectorKey, mode, credentialRaw, accountLabel, userId) {
  const def = connectors.byKey(connectorKey);
  if (!def) { const e = new Error('连接器不存在'); e.code = 'not_found'; e.status = 404; throw e; }
  // 模式必须与连接器能力匹配：A 档可 auto，B/C 档只能 assist/link（平台规则不允许自动触达）
  const allowed = def.tier === 'A' ? ['auto', 'assist', 'link'] : ['assist', 'link'];
  if (allowed.indexOf(mode) < 0) { const e = new Error('该连接器不支持此授权模式'); e.code = 'invalid_mode'; e.status = 400; throw e; }
  // link（快捷入口）不需要凭证：它只表示「我在这个平台有账号」，用于一键打开与内容回填。
  // 2026-12-01：+ 号不再要求用户填 API Key——没有 OAuth 通道的平台走这里，凭证留空即可。
  const needsCredential = mode !== 'link';
  if (needsCredential || String(credentialRaw || '').trim()) {
    const v = validateCredential(mode, credentialRaw);
    if (!v.ok) { const e = new Error(v.error); e.code = 'invalid_credential'; e.status = 400; throw e; }
  }
  const store = coll();
  let row = Object.values(store).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  const now = Date.now();
  if (!row) {
    const id = newId('ca');
    row = { id, companyId, connectorKey, createdAt: now };
    store[id] = row;
  }
  row.status = STATUS.CONNECTED;
  row.mode = mode;
  row.provider = '';
  row.expiresAt = 0;
  row.credential = String(credentialRaw || '').trim();
  row.accountLabel = String(accountLabel || '').trim().slice(0, 80);
  row.lastTestAt = 0; row.lastTestOk = null; row.lastError = '';
  row.updatedBy = userId || '';
  row.updatedAt = now;
  persist();
  return row;
}

/**
 * OAuth 授权成功后写入连接（2026-12-01）。
 * 令牌整包 JSON 落库、只在服务端使用；列表接口只回掩码与账号标识。
 * A 档平台（有官方 API）授权后即可自动调用；B/C 档仍只做辅助，不因"授权"而越界。
 */
function connectOauth(companyId, connectorKey, provider, token, accountLabel, userId) {
  const def = connectors.byKey(connectorKey);
  if (!def) { const e = new Error('连接器不存在'); e.code = 'not_found'; e.status = 404; throw e; }
  const store = coll();
  let row = Object.values(store).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  const now = Date.now();
  if (!row) {
    const id = newId('ca');
    row = { id, companyId, connectorKey, createdAt: now };
    store[id] = row;
  }
  const expiresAt = token && token.expires_at
    ? Number(token.expires_at) * 1000
    : (token && token.expires_in ? now + Number(token.expires_in) * 1000 : 0);
  row.status = STATUS.CONNECTED;
  row.mode = def.tier === 'A' ? 'auto' : 'assist';
  row.provider = String(provider || '');
  row.expiresAt = expiresAt || 0;
  row.credential = JSON.stringify(Object.assign({}, token, { provider, obtainedAt: now }));
  row.accountLabel = String(accountLabel || '').trim().slice(0, 80);
  row.lastTestAt = now; row.lastTestOk = true; row.lastError = '';
  row.updatedBy = userId || '';
  row.updatedAt = now;
  persist();
  return row;
}

/** 解析已连接行的 OAuth 令牌（仅服务端调用；无令牌返回 null） */
function oauthToken(companyId, connectorKey) {
  const row = Object.values(coll()).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  if (!row || !row.provider || !row.credential) return null;
  try { return JSON.parse(row.credential); } catch (e) { return null; }
}

function disconnect(companyId, connectorKey) {
  const store = coll();
  const hit = Object.values(store).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  if (!hit) { const e = new Error('未连接'); e.code = 'not_found'; e.status = 404; throw e; }
  delete store[hit.id];
  persist();
}

function markTest(companyId, connectorKey, ok, error) {
  const row = Object.values(coll()).find(r => r && r.companyId === companyId && r.connectorKey === connectorKey);
  if (!row) return;
  row.lastTestAt = Date.now();
  row.lastTestOk = !!ok;
  row.lastError = ok ? '' : String(error || '').slice(0, 200);
  if (!ok) row.status = STATUS.FAILED;
  else row.status = STATUS.CONNECTED;
  persist();
}

module.exports = {
  STATUS, list, credential, isConnected, connect, connectOauth, oauthToken, disconnect, markTest, mask, validateCredential, adminOnly, cid
};
