'use strict';
// connector-oauth.js — 第三方平台「点 + 号 → 登录 → 即授权」的 OAuth 引擎（2026-12-01）
//
// 用户诉求（原话）：「我要的是我的 agent 功能能连接上其他的应用……需要和 workbuddy 一样的
// 用法，点击 + 号，直接登录对应的应用即默认授权。」
//
// 之前 + 号弹的是「填凭证 / API Key」表单——那是把平台开放者的活推给了货代老板。这里改成：
// 点 + → 浏览器打开该平台自己的登录/授权页 → 用户登录 → 回调 → 已连接。
//
// 诚实边界（绝不含糊）：
//   1. 只有平台**提供**第三方 OAuth 授权时，才可能真的「登录即授权」。本模块内置了
//      Google / Microsoft / LinkedIn / Meta / TikTok / X 的标准端点，但每个平台都要求
//      **辰运通先在它那里登记一个应用**（拿到 client_id / client_secret）。没登记之前，
//      这些平台不会让任何第三方把用户登进去——这不是代码能绕过的。
//      因此配置缺失时本模块明确返回「未配置」，由前端降级为「打开平台 + 记录为快捷入口」，
//      绝不假装授权成功。
//   2. 企业微信（work.weixin.qq.com）没有面向普通 SaaS 的自助授权通道（需要企业微信服务商
//      资质与应用上架审核），所以内置映射为空——它走「打开 + 快捷入口」，不伪装成已授权。
//   3. 令牌按公司隔离存储、读接口只回掩码；令牌只在服务端使用，绝不回传前端。
//
// 配置方式（服务端环境变量，配一次全员可用）：
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
//   MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET
//   LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET
//   META_CLIENT_ID / META_CLIENT_SECRET
//   TIKTOK_CLIENT_ID / TIKTOK_CLIENT_SECRET
//   X_CLIENT_ID / X_CLIENT_SECRET
// 回调地址统一为：<站点>/api/connectors/oauth/callback

const crypto = require('crypto');
const { data, persist } = require('./store');

const CALLBACK_PATH = '/api/connectors/oauth/callback';
const STATE_TTL_MS = 10 * 60 * 1000;   // 授权过程 10 分钟
const MAX_STATES = 500;

const PROVIDERS = {
  google: {
    label: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    identityUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    defaultScopes: ['openid', 'email', 'profile'],
    labelFields: ['email', 'name', 'sub'],
    pkce: true,
    extraAuthParams: { access_type: 'offline', prompt: 'consent' }
  },
  microsoft: {
    label: 'Microsoft',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    identityUrl: 'https://graph.microsoft.com/v1.0/me',
    defaultScopes: ['openid', 'email', 'profile', 'offline_access', 'User.Read'],
    labelFields: ['mail', 'userPrincipalName', 'displayName', 'id'],
    pkce: true
  },
  linkedin: {
    label: 'LinkedIn',
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    identityUrl: 'https://api.linkedin.com/v2/userinfo',
    defaultScopes: ['openid', 'profile', 'email'],
    labelFields: ['email', 'name', 'sub'],
    pkce: false
  },
  meta: {
    label: 'Meta',
    authorizeUrl: 'https://www.facebook.com/v19.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v19.0/oauth/access_token',
    identityUrl: 'https://graph.facebook.com/me?fields=id,name',
    defaultScopes: ['public_profile'],
    labelFields: ['name', 'id'],
    pkce: false,
    tokenMethod: 'GET'
  },
  tiktok: {
    label: 'TikTok',
    authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    identityUrl: 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',
    defaultScopes: ['user.info.basic'],
    labelFields: ['display_name', 'open_id'],
    pkce: true,
    tokenMethod: 'POST'
  },
  x: {
    label: 'X',
    authorizeUrl: 'https://twitter.com/i/oauth2/authorize',
    tokenUrl: 'https://api.twitter.com/2/oauth2/token',
    identityUrl: 'https://api.twitter.com/2/users/me',
    defaultScopes: ['users.read', 'tweet.read'],
    labelFields: ['name', 'username', 'id'],
    pkce: true,
    basicAuth: true
  }
};

// 连接器 → 可用平台（按顺序取第一个「已配置」的）。空数组 = 该平台没有自助授权通道。
const CONNECTOR_PROVIDERS = {
  'social-email': ['google', 'microsoft'],   // 用你自己的邮箱发开发信
  'social-linkedin': ['linkedin'],
  'social-whatsapp': ['meta'],
  'social-facebook': ['meta'],
  'social-instagram': ['meta'],
  'social-youtube': ['google'],
  'social-tiktok': ['tiktok'],
  'social-x': ['x'],
  'social-wecom': []                          // 需企业微信服务商资质，暂不支持一键授权
};

function clientIdOf(name) {
  const p = PROVIDERS[name];
  if (!p) return '';
  return String(process.env[name.toUpperCase() + '_CLIENT_ID'] || '').trim();
}
function clientSecretOf(name) {
  const p = PROVIDERS[name];
  if (!p) return '';
  return String(process.env[name.toUpperCase() + '_CLIENT_SECRET'] || '').trim();
}
/**
 * 端点解析：默认用内置标准端点，允许 `<PROVIDER>_AUTHORIZE_URL` / `_TOKEN_URL` / `_IDENTITY_URL`
 * 覆盖。存在的理由有两个：① 私有化部署或区域化端点（如世纪互联版 Microsoft）；
 * ② 让回归测试能用本地假 IdP 跑完整授权链路，而不是只断言「URL 拼对了」。
 */
function endpointOf(name, field) {
  const p = PROVIDERS[name];
  if (!p) return '';
  const prop = { authorize: 'authorizeUrl', token: 'tokenUrl', identity: 'identityUrl' }[field];
  if (!prop) return '';
  const envKey = name.toUpperCase() + '_' + field.toUpperCase() + '_URL';
  return String(process.env[envKey] || p[prop] || '').trim();
}
/** 该平台是否已登记应用（有 client_id + secret 才算可用） */
function isConfigured(name) {
  return !!(clientIdOf(name) && clientSecretOf(name));
}

/**
 * 为连接器挑一个已配置的平台。
 * @returns {{provider:string, label:string}|null}
 */
function pickProvider(connectorKey) {
  const list = CONNECTOR_PROVIDERS[connectorKey] || [];
  for (const name of list) {
    if (isConfigured(name)) return { provider: name, label: PROVIDERS[name].label };
  }
  return null;
}

/** 该连接器是否支持一键授权（支持 ≠ 已配置；未配置时前端降级为「打开 + 快捷入口」） */
function supportsOauth(connectorKey) {
  return (CONNECTOR_PROVIDERS[connectorKey] || []).length > 0;
}

/**
 * 给用户看的「通道状态」——只说业务后果，不暴露环境变量。
 * READY              已开通官方授权，点一键连接直达官方页
 * CONFIRMING         用户高频诉求（QQ邮箱）但官方通道尚未确认，不能假装已支持
 * ADMIN_SETUP        平台有标准 OAuth，但管理员尚未登记应用
 * MANUAL             平台无个人自助业务数据授权，只做快捷入口
 */
function channelInfo(connectorKey, picked) {
  if (picked) return { status: 'READY', note: '已开通官方授权，点「一键连接」直达官方登录/授权页' };
  if (connectorKey === 'social-email') {
    return { status: 'CONFIRMING', note: 'QQ邮箱官方授权通道确认中；当前仅可打开邮箱并记录快捷入口，不会自动读取邮件或代发' };
  }
  if (!supportsOauth(connectorKey)) {
    return { status: 'MANUAL', note: '该平台没有个人自助的业务数据授权通道，连接仅作快捷入口，发布仍由你操作' };
  }
  return { status: 'ADMIN_SETUP', note: '需管理员开通官方应用后才能升级为登录授权；当前仅作快捷入口' };
}

function base64url(buf) { return Buffer.from(buf).toString('base64url'); }
function pkcePair() {
  const verifier = base64url(crypto.randomBytes(40));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// ---------- 授权过程状态（持久化，10 分钟 TTL） ----------
// 旧实现用内存 Map：服务重启或多实例部署时回调会全部失效，用户只看到「授权已过期」。
// 现在落 data.connectorOAuthStates（与业务数据同一份存储），仍然一次性、仍然短 TTL。
const STATE_STORE = 'connectorOAuthStates';
function stateStore() {
  if (!data[STATE_STORE]) data[STATE_STORE] = {};
  return data[STATE_STORE];
}
function pruneStates() {
  const store = stateStore();
  const now = Date.now();
  let changed = false;
  Object.keys(store).forEach(k => {
    const v = store[k];
    if (!v || !v.expiresAt || v.expiresAt <= now) { delete store[k]; changed = true; }
  });
  const keys = Object.keys(store);
  if (keys.length > MAX_STATES) {
    keys.sort((a, b) => (store[a].createdAt || 0) - (store[b].createdAt || 0))
      .slice(0, keys.length - MAX_STATES).forEach(k => { delete store[k]; changed = true; });
  }
  if (changed) persist();
}
function putState(v) {
  pruneStates();
  const state = base64url(crypto.randomBytes(18));
  const now = Date.now();
  stateStore()[state] = Object.assign({ state, createdAt: now, expiresAt: now + STATE_TTL_MS }, v);
  persist();
  return state;
}
function takeState(state) {
  const key = String(state || '');
  const store = stateStore();
  const v = store[key];
  if (!v) return null;
  delete store[key];                      // 一次性，先删再用
  persist();
  if (v.expiresAt <= Date.now()) return null;
  return v;
}

/** 构造平台授权地址 */
function authorizeUrl(name, { redirectUri, state, challenge }) {
  const p = PROVIDERS[name];
  if (!p) throw new Error('unknown_provider');
  const base = endpointOf(name, 'authorize');
  if (!base) throw new Error('unknown_provider');
  const u = new URL(base);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientIdOf(name));
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('state', state);
  const scopes = p.defaultScopes || [];
  if (scopes.length) u.searchParams.set('scope', scopes.join(' '));
  if (p.pkce && challenge) {
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
  }
  Object.keys(p.extraAuthParams || {}).forEach(k => u.searchParams.set(k, p.extraAuthParams[k]));
  return u.toString();
}

function tokenParams(name, { code, redirectUri, verifier }) {
  const p = PROVIDERS[name];
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code);
  body.set('redirect_uri', redirectUri);
  body.set('client_id', clientIdOf(name));
  if (p.pkce && verifier) body.set('code_verifier', verifier);
  return body;
}

async function readJson(r) {
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { ok: r.ok, status: r.status, json, text };
}

/** 用授权码换令牌。失败抛错（上层统一提示，不猜原因）。 */
async function exchangeCode(name, { code, redirectUri, verifier }) {
  const p = PROVIDERS[name];
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const body = tokenParams(name, { code, redirectUri, verifier });
  const tokenUrl = endpointOf(name, 'token');
  let url = tokenUrl;
  let init;
  if (p.tokenMethod === 'GET') {
    const q = new URLSearchParams(body);
    q.set('client_id', clientIdOf(name));
    q.set('client_secret', clientSecretOf(name));
    url = tokenUrl + (tokenUrl.indexOf('?') >= 0 ? '&' : '?') + q.toString();
    init = { method: 'GET', headers: { Accept: 'application/json' } };
  } else if (p.basicAuth) {
    headers.Authorization = 'Basic ' + Buffer.from(clientIdOf(name) + ':' + clientSecretOf(name)).toString('base64');
    init = { method: 'POST', headers, body: body.toString() };
  } else {
    body.set('client_secret', clientSecretOf(name));
    init = { method: 'POST', headers, body: body.toString() };
  }
  const r = await fetch(url, init);
  const out = await readJson(r);
  if (!out.ok || !out.json || !out.json.access_token) {
    const err = new Error('token_exchange_failed');
    err.status = out.status;
    err.detail = (out.json && (out.json.error_description || out.json.error)) || String(out.text || '').slice(0, 200);
    throw err;
  }
  return out.json;
}

/** 刷新访问令牌（有 refresh_token 时）。失败返回 null，由调用方决定是否置为需重新授权。 */
async function refreshAccessToken(name, refreshToken) {
  const p = PROVIDERS[name];
  if (!p || !refreshToken) return null;
  const body = new URLSearchParams();
  body.set('grant_type', 'refresh_token');
  body.set('refresh_token', refreshToken);
  body.set('client_id', clientIdOf(name));
  body.set('client_secret', clientSecretOf(name));
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (p.basicAuth) {
    headers.Authorization = 'Basic ' + Buffer.from(clientIdOf(name) + ':' + clientSecretOf(name)).toString('base64');
  }
  try {
    const r = await fetch(endpointOf(name, 'token'), { method: 'POST', headers, body: body.toString() });
    const out = await readJson(r);
    if (!out.ok || !out.json || !out.json.access_token) return null;
    return out.json;
  } catch (e) { return null; }
}

/** 取账号标识（只用于让用户认出「连的是哪个账号」；取不到就留空，不编造） */
async function fetchIdentity(name, accessToken) {
  const p = PROVIDERS[name];
  const url = endpointOf(name, 'identity');
  if (!p || !url || !accessToken) return '';
  try {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' } });
    const out = await readJson(r);
    if (!out.ok || !out.json) return '';
    const j = out.json;
    const bag = (j && j.data && j.data.user) ? j.data.user : j;
    for (const f of (p.labelFields || [])) {
      const v = bag && bag[f];
      if (v && typeof v === 'string') return v.slice(0, 80);
    }
    return '';
  } catch (e) { return ''; }
}

module.exports = {
  CALLBACK_PATH, PROVIDERS, CONNECTOR_PROVIDERS, STATE_TTL_MS,
  isConfigured, pickProvider, supportsOauth, channelInfo, clientIdOf, clientSecretOf,
  pkcePair, putState, takeState, authorizeUrl, exchangeCode, refreshAccessToken, fetchIdentity
};
