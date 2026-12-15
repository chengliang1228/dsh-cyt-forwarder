'use strict';
// oauth-server.js —— 辰运通作为 MCP 授权服务器（OAuth 2.1 · Authorization Code + PKCE）
//
// 为什么要有这个文件（2026-12-01）：
//   之前把辰运通接进 WorkBuddy，用户得先到后台「生成 API Key」，再到 WorkBuddy 里填
//   「账号 + API Key」两个框。对货代老板来说这一步等于劝退：他不知道为什么要把一串乱码
//   贴到另一个软件里，也不知道泄露了会怎样。WorkBuddy 官方连接器的体验是「点 + → 浏览器
//   打开网站 → 登录 → 授权完成」，本项目要对齐的正是这条路径。
//   做法：把辰运通同时变成 OAuth 2.1 授权服务器，WorkBuddy 发现 401 → 读 /.well-known →
//   动态注册 → 打开本站登录页 → 用户输手机号密码 → 302 带 code 回 WorkBuddy → 换 token。
//   用户全程只做一件事：在自己的网站登录。没有 API Key，没有复制粘贴。
//
// 协议要求（对照 MCP 授权规范 + 桌面客户端实测）：
//   · 资源服务器 /mcp 无凭证时返回 401，并在 WWW-Authenticate 里给 resource_metadata；
//   · /.well-known/oauth-protected-resource(/mcp) 与 /.well-known/oauth-authorization-server；
//   · POST /register 动态客户端注册（public client，token_endpoint_auth_method=none）；
//   · /authorize 必须原样校验 redirect_uri 与 PKCE S256；
//   · /token 用 authorization_code 换 access/refresh，授权码一次性、短 TTL。
//
// 安全铁律（不得放宽）：
//   1. 回调地址严格白名单：https 任意站 + http 仅回环（127.0.0.1/localhost/[::1]）+
//      自定义 scheme 只认固定几个桌面客户端 scheme。绝不「看起来差不多就放行」。
//   2. 授权码/令牌落盘只存 SHA-256 哈希；明文只在响应里出现一次。
//   3. 令牌绑定具体 userId，MCP 工具按该用户公司范围取数——不设共享管理员身份，
//      身份丢失时直接 401，绝不回退成任何人。
//   4. 所有集合有 TTL 与容量上限，避免长期运行内存/文件无限增长。

const crypto = require('crypto');
const { data, persist } = require('./store');
const { visibleProjectIds } = require('./notify');

// ---------- 常量 ----------
const CLIENT_TTL_MS = 90 * 24 * 3600 * 1000;   // 动态注册客户端 90 天未用即回收
const CODE_TTL_MS = 60 * 1000;                  // 授权码 60 秒
const ACCESS_TTL_MS = 60 * 60 * 1000;           // 访问令牌 1 小时
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;   // 刷新令牌 30 天
const REQUEST_TTL_MS = 10 * 60 * 1000;          // 待授权请求 10 分钟
const MAX_CLIENTS = 500;
const MAX_CODES = 2000;
const MAX_ACCESS = 5000;
const MAX_REFRESH_PER_USER = 20;
const ACCESS_PREFIX = 'cya_';
const REFRESH_PREFIX = 'cyr_';
const ALLOWED_CUSTOM_SCHEMES = ['workbuddy', 'claude', 'cursor', 'vscode', 'codebuddy'];
const SCOPES = ['mcp', 'offline_access'];

/** 站点基地址（含协议与端口）。测试用 SITE_BASE_URL 指向临时端口，生产指向 chenyuntong.cn。 */
function issuer() {
  const raw = process.env.SITE_BASE_URL || process.env.PUBLIC_BASE_URL || 'https://chenyuntong.cn';
  return String(raw).replace(/\/+$/, '');
}
function resourceUrl() { return issuer() + '/mcp'; }

// ---------- 集合 ----------
function coll(name) {
  if (!data[name] || typeof data[name] !== 'object') data[name] = {};
  return data[name];
}
const clients = () => coll('oauthClients');
const codes = () => coll('oauthCodes');
const tokens = () => coll('oauthTokens');

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function rand(n) { return crypto.randomBytes(n).toString('base64url'); }
function nowMs() { return Date.now(); }

/** 统一裁剪：过期项删除；超容量按最久未用淘汰。幂等，可在每次写操作前调用。 */
function prune() {
  const now = nowMs();
  const c = clients();
  Object.keys(c).forEach(k => {
    const r = c[k];
    if (!r) return;
    const last = r.lastUsedAt || r.createdAt || 0;
    if (now - last > CLIENT_TTL_MS) delete c[k];
  });
  // 客户端超容量：删最久未用的（不删仍有活跃令牌的，避免把在用连接踢掉）
  const cKeys = Object.keys(c);
  if (cKeys.length > MAX_CLIENTS) {
    const activeClientIds = new Set(Object.values(tokens()).filter(t => t && t.kind === 'refresh' && t.expiresAt > now).map(t => t.clientId));
    cKeys.sort((a, b) => (c[a].lastUsedAt || 0) - (c[b].lastUsedAt || 0))
      .filter(k => !activeClientIds.has(c[k].clientId))
      .slice(0, cKeys.length - MAX_CLIENTS)
      .forEach(k => delete c[k]);
  }
  const cd = codes();
  Object.keys(cd).forEach(k => { const r = cd[k]; if (!r || r.expiresAt <= now) delete cd[k]; });
  const cdKeys = Object.keys(cd);
  if (cdKeys.length > MAX_CODES) {
    cdKeys.sort((a, b) => (cd[a].createdAt || 0) - (cd[b].createdAt || 0))
      .slice(0, cdKeys.length - MAX_CODES).forEach(k => delete cd[k]);
  }
  const tk = tokens();
  Object.keys(tk).forEach(k => { const r = tk[k]; if (!r || r.expiresAt <= now) delete tk[k]; });
  const tkKeys = Object.keys(tk).filter(k => tk[k].kind === 'access');
  if (tkKeys.length > MAX_ACCESS) {
    tkKeys.sort((a, b) => (tk[a].createdAt || 0) - (tk[b].createdAt || 0))
      .slice(0, tkKeys.length - MAX_ACCESS).forEach(k => delete tk[k]);
  }
}

// ---------- 回调地址白名单 ----------
/** 返回 '' 表示合法；否则返回中文错误原因。 */
function checkRedirectUri(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 512) return '回调地址为空或过长';
  if (s.indexOf('#') >= 0) return '回调地址不能带 fragment';
  let u;
  try { u = new URL(s); } catch (e) { return '回调地址不是合法 URL'; }
  if (u.username || u.password) return '回调地址不能带用户名密码';
  const proto = u.protocol.toLowerCase();
  if (proto === 'https:') return '';
  if (proto === 'http:') {
    const h = u.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1') return '';
    return 'http 回调只允许本机回环地址（127.0.0.1 / localhost）';
  }
  const scheme = proto.replace(/:$/, '');
  if (ALLOWED_CUSTOM_SCHEMES.indexOf(scheme) >= 0) return '';
  return '不支持的回调协议：' + scheme;
}

// ---------- 动态客户端注册 ----------
/**
 * @returns {{ok:true, body:object}|{ok:false, error:string}}
 */
function registerClient(body) {
  prune();
  const b = body || {};
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(x => String(x || '').trim()) : [];
  if (!uris.length) return { ok: false, error: 'invalid_redirect_uri', detail: 'redirect_uris 必填' };
  if (uris.length > 5) return { ok: false, error: 'invalid_redirect_uri', detail: 'redirect_uris 最多 5 个' };
  for (const u of uris) {
    const bad = checkRedirectUri(u);
    if (bad) return { ok: false, error: 'invalid_redirect_uri', detail: bad };
  }
  const name = String(b.client_name || '').trim().slice(0, 80) || '未命名客户端';
  const id = 'cyc_' + rand(16);
  const now = nowMs();
  clients()[id] = {
    clientId: id, clientName: name, redirectUris: uris,
    createdAt: now, lastUsedAt: now
  };
  persist();
  return {
    ok: true,
    body: {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPES.join(' ')
    }
  };
}

function findClient(clientId) {
  const c = clients()[String(clientId || '')];
  return c || null;
}

// ---------- 待授权请求（内存，10 分钟 TTL） ----------
const pending = new Map();
function prunePending() {
  const now = nowMs();
  pending.forEach((v, k) => { if (!v || v.expiresAt <= now) pending.delete(k); });
}
/**
 * 校验 /authorize 入参并登记待授权请求。
 * @returns {{ok:true, id:string, request:object}|{ok:false, error:string, detail?:string}}
 */
function createAuthRequest(params) {
  prunePending();
  const p = params || {};
  if (String(p.response_type || '') !== 'code') return { ok: false, error: 'unsupported_response_type' };
  const client = findClient(p.client_id);
  if (!client) return { ok: false, error: 'invalid_client', detail: 'client_id 未注册或已过期' };
  const redirectUri = String(p.redirect_uri || '').trim();
  if (client.redirectUris.indexOf(redirectUri) < 0) {
    // 绝不重定向到未登记地址——否则等于开放重定向
    return { ok: false, error: 'invalid_redirect_uri', detail: '回调地址与注册值不一致' };
  }
  const method = String(p.code_challenge_method || '').toUpperCase();
  const challenge = String(p.code_challenge || '');
  if (!challenge || method !== 'S256') return { ok: false, error: 'invalid_request', detail: '必须使用 PKCE（code_challenge_method=S256）' };
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return { ok: false, error: 'invalid_request', detail: 'code_challenge 格式非法' };
  const id = rand(18);
  const request = {
    id,
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge: challenge,
    state: String(p.state || '').slice(0, 512),
    scope: String(p.scope || 'mcp').split(/\s+/).filter(s => SCOPES.indexOf(s) >= 0).join(' ') || 'mcp',
    resource: String(p.resource || '').slice(0, 300),
    createdAt: nowMs(),
    expiresAt: nowMs() + REQUEST_TTL_MS
  };
  pending.set(id, request);
  if (pending.size > 1000) { // 容量上限：删最旧
    const arr = Array.from(pending.values()).sort((a, b) => a.createdAt - b.createdAt);
    arr.slice(0, arr.length - 1000).forEach(r => pending.delete(r.id));
  }
  return { ok: true, id, request };
}
function getAuthRequest(id) {
  const r = pending.get(String(id || ''));
  if (!r) return null;
  if (r.expiresAt <= nowMs()) { pending.delete(r.id); return null; }
  return r;
}
function dropAuthRequest(id) { pending.delete(String(id || '')); }

// ---------- 授权码 ----------
function issueCode(request, user) {
  prune();
  const code = 'cyx_' + rand(24);
  codes()[sha256(code)] = {
    clientId: request.clientId,
    userId: user.id,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    scope: request.scope,
    resource: request.resource,
    createdAt: nowMs(),
    expiresAt: nowMs() + CODE_TTL_MS
  };
  persist();
  return code;
}

function newTokenPair(clientId, user, scope) {
  const now = nowMs();
  const access = ACCESS_PREFIX + rand(32);
  const refresh = REFRESH_PREFIX + rand(32);
  const tk = tokens();
  tk[sha256(access)] = {
    kind: 'access', clientId, userId: user.id, scope,
    createdAt: now, expiresAt: now + ACCESS_TTL_MS, lastUsedAt: now
  };
  tk[sha256(refresh)] = {
    kind: 'refresh', clientId, userId: user.id, scope,
    createdAt: now, expiresAt: now + REFRESH_TTL_MS, lastUsedAt: now
  };
  // 单用户刷新令牌上限：超了删最旧的，避免一台机器反复授权把库撑大
  const mine = Object.keys(tk).filter(k => tk[k].kind === 'refresh' && tk[k].userId === user.id);
  if (mine.length > MAX_REFRESH_PER_USER) {
    mine.sort((a, b) => (tk[a].createdAt || 0) - (tk[b].createdAt || 0))
      .slice(0, mine.length - MAX_REFRESH_PER_USER).forEach(k => delete tk[k]);
  }
  const c = clients()[clientId];
  if (c) c.lastUsedAt = now;
  persist();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TTL_MS / 1000),
    refresh_token: refresh,
    scope
  };
}

/**
 * authorization_code 换令牌。任何一项不符即 invalid_grant（不透露具体哪项错，防探测）。
 * @returns {{ok:true, body:object}|{ok:false, error:string}}
 */
function exchangeCode(p) {
  prune();
  const raw = String((p && p.code) || '');
  if (!raw) return { ok: false, error: 'invalid_request' };
  const key = sha256(raw);
  const row = codes()[key];
  if (!row) return { ok: false, error: 'invalid_grant' };
  delete codes()[key]; // 一次性：先消费，后续校验失败也不可重放
  persist();
  if (row.expiresAt <= nowMs()) return { ok: false, error: 'invalid_grant' };
  if (String(p.client_id || '') !== row.clientId) return { ok: false, error: 'invalid_grant' };
  if (String(p.redirect_uri || '') !== row.redirectUri) return { ok: false, error: 'invalid_grant' };
  const verifier = String(p.code_verifier || '');
  if (!/^[A-Za-z0-9_\-\.~]{43,128}$/.test(verifier)) return { ok: false, error: 'invalid_grant' };
  const calc = crypto.createHash('sha256').update(verifier).digest('base64url');
  if (calc !== row.codeChallenge) return { ok: false, error: 'invalid_grant' };
  const user = data.users && data.users[row.userId];
  if (!user || user.deleted) return { ok: false, error: 'invalid_grant' };
  if (user.status === 'DISABLED' || user.status === 'PENDING') return { ok: false, error: 'invalid_grant' };
  return { ok: true, body: newTokenPair(row.clientId, user, row.scope) };
}

/** refresh_token 换新令牌（轮换：旧刷新令牌立即失效） */
function refreshToken(p) {
  prune();
  const raw = String((p && p.refresh_token) || '');
  if (!raw) return { ok: false, error: 'invalid_request' };
  const key = sha256(raw);
  const row = tokens()[key];
  if (!row || row.kind !== 'refresh') return { ok: false, error: 'invalid_grant' };
  if (row.expiresAt <= nowMs()) { delete tokens()[key]; persist(); return { ok: false, error: 'invalid_grant' }; }
  if (p.client_id && String(p.client_id) !== row.clientId) return { ok: false, error: 'invalid_grant' };
  const user = data.users && data.users[row.userId];
  if (!user || user.deleted) return { ok: false, error: 'invalid_grant' };
  if (user.status === 'DISABLED' || user.status === 'PENDING') return { ok: false, error: 'invalid_grant' };
  delete tokens()[key]; // 轮换
  return { ok: true, body: newTokenPair(row.clientId, user, row.scope) };
}

/**
 * 校验 Bearer 访问令牌 → 返回 {user, clientId, scope} 或 null。
 * 只认 access 类型；refresh 令牌不能当访问令牌用。
 */
function verifyAccess(raw) {
  const s = String(raw || '');
  if (!s || s.indexOf(ACCESS_PREFIX) !== 0) return null;
  const tk = tokens();
  const key = sha256(s);
  const row = tk[key];
  if (!row || row.kind !== 'access') return null;
  if (row.expiresAt <= nowMs()) { delete tk[key]; persist(); return null; }
  const user = data.users && data.users[row.userId];
  if (!user || user.deleted) return null;
  if (user.status === 'DISABLED' || user.status === 'PENDING') return null;
  // 使用痕迹（节流落盘：60 秒一次，避免每个工具调用都写文件）
  if (!row.lastUsedAt || nowMs() - row.lastUsedAt > 60000) { row.lastUsedAt = nowMs(); persist(); }
  return { user, clientId: row.clientId, scope: row.scope || 'mcp' };
}

/** MCP 上下文：与 API Key 路径等价，但身份来自当前登录用户，数据范围按该用户公司隔离。 */
function mcpCtxFor(user) {
  return {
    apiKeyValid: true,
    hasScope: () => true,
    visibleProjectIds: () => visibleProjectIds(user),
    companyId: (user && user.companyId) || '',
    via: 'oauth'
  };
}

// ---------- 授权管理（用户在后台看/断开已授权应用） ----------
function listGrants(userId) {
  prune();
  const byClient = {};
  const tk = tokens();
  Object.values(tk).forEach(t => {
    if (!t || t.userId !== userId) return;
    const g = byClient[t.clientId] || (byClient[t.clientId] = {
      clientId: t.clientId, clientName: (clients()[t.clientId] || {}).clientName || '未知应用',
      createdAt: t.createdAt, lastUsedAt: t.lastUsedAt || t.createdAt, kinds: []
    });
    if (g.kinds.indexOf(t.kind) < 0) g.kinds.push(t.kind);
    g.createdAt = Math.min(g.createdAt, t.createdAt);
    g.lastUsedAt = Math.max(g.lastUsedAt, t.lastUsedAt || t.createdAt);
  });
  return Object.values(byClient)
    .map(g => ({ clientId: g.clientId, clientName: g.clientName, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt }))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/** 撤销某用户对某应用的全部令牌；返回撤销条数。 */
function revokeGrant(userId, clientId) {
  const tk = tokens();
  let n = 0;
  Object.keys(tk).forEach(k => {
    if (tk[k] && tk[k].userId === userId && tk[k].clientId === clientId) { delete tk[k]; n++; }
  });
  if (n) persist();
  return n;
}

module.exports = {
  issuer, resourceUrl, SCOPES, ACCESS_PREFIX, REFRESH_PREFIX,
  CLIENT_TTL_MS, CODE_TTL_MS, ACCESS_TTL_MS, REFRESH_TTL_MS, REQUEST_TTL_MS,
  prune, checkRedirectUri, registerClient, findClient,
  createAuthRequest, getAuthRequest, dropAuthRequest,
  issueCode, exchangeCode, refreshToken, verifyAccess, mcpCtxFor,
  listGrants, revokeGrant
};
