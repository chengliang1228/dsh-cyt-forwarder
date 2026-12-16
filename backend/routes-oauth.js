'use strict';
// routes-oauth.js —— OAuth 2.1 授权端点 + Streamable HTTP MCP 端点（2026-12-01）
//
// 一次完整连接的链路（WorkBuddy 侧看不到「账号 / API Key」两个输入框）：
//   1. POST /mcp                               → 401 + WWW-Authenticate: Bearer resource_metadata=…
//   2. GET  /.well-known/oauth-protected-resource/mcp → 200（告诉客户端资源在哪、谁来授权）
//   3. GET  /.well-known/oauth-authorization-server   → 200（授权端点清单）
//   4. POST /register                          → 201（动态注册，public client + PKCE）
//   5. GET  /authorize                         → 302 到本站登录页
//   6. GET  /oauth/login                       → 200 登录页（辰运通自己的界面）
//   7. POST /oauth/login                       → 302 回 /authorize（登录即授权）
//   8. GET  /authorize                         → 302 到客户端回调，带 code + state
//   9. POST /token                             → 200 access_token / refresh_token
//  10. POST /mcp (Bearer)                      → 200 工具清单与调用结果
//
// 说明：第 7 步「登录即授权」是刻意简化的——货代老板不该为了用一个连接器再点一次
// 「同意」。授权范围、授权对象、可随时断开三件事在登录页上写清楚，比多一次点击更有用。

const express = require('express');
const crypto = require('crypto');
const { data } = require('./store');
const auth = require('./auth');
const rl = require('./ratelimit');
const mcp = require('./mcp');
const oauth = require('./oauth-server');
const { wrapAsync } = require('./notify');

const SESSION_COOKIE = 'cyt_oauth';
const SESSION_TTL_MS = 15 * 60 * 1000;   // 授权会话 15 分钟（只用于走完这一次授权）

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------- 授权会话 cookie（HMAC 签名，httpOnly） ----------
function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', auth.JWT_SECRET).update(body).digest('base64url');
  return body + '.' + mac;
}
function readSession(req) {
  const raw = String(req.headers.cookie || '');
  const hit = raw.split(';').map(s => s.trim()).find(s => s.indexOf(SESSION_COOKIE + '=') === 0);
  if (!hit) return null;
  const val = hit.slice(SESSION_COOKIE.length + 1);
  const dot = val.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = val.slice(0, dot), mac = val.slice(dot + 1);
  const expect = crypto.createHmac('sha256', auth.JWT_SECRET).update(body).digest('base64url');
  if (mac.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!p || !p.uid || !p.exp || p.exp <= Date.now()) return null;
  const u = data.users && data.users[p.uid];
  if (!u || u.deleted) return null;
  return u;
}
function setSessionCookie(res, user) {
  const val = signSession({ uid: user.id, exp: Date.now() + SESSION_TTL_MS });
  res.set('Set-Cookie', SESSION_COOKIE + '=' + val +
    '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) +
    (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
}
function clearSessionCookie(res) {
  res.set('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

// ---------- 公共页面外壳 ----------
function pageShell(title, inner) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · 辰运通</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
 font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
 color:#12181f;background:#f5f7fb;line-height:1.7}
.card{width:100%;max-width:420px;background:#fff;border:1px solid #e6ebf5;border-radius:16px;
 padding:28px 26px;box-shadow:0 8px 28px rgba(18,24,31,.06)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}
.brand b{font-size:16px;letter-spacing:.3px}
.brand span{font-size:12px;color:#7c8698}
h1{font-size:20px;margin:0 0 6px}
.sub{color:#5b6678;font-size:13px;margin:0 0 18px}
.fld{margin-bottom:14px}
label{display:block;font-size:13px;color:#4a5568;margin-bottom:6px}
input{width:100%;padding:11px 13px;font-size:15px;border:1px solid #d8dfeb;border-radius:10px;outline:none;background:#fff}
input:focus{border-color:#0b5fff;box-shadow:0 0 0 3px rgba(11,95,255,.12)}
button{width:100%;padding:12px;font-size:15px;font-weight:600;color:#fff;background:#0b5fff;border:0;
 border-radius:10px;cursor:pointer;margin-top:4px}
button:disabled{opacity:.6;cursor:default}
.meta{background:#f7f9fd;border:1px solid #e6ebf5;border-radius:12px;padding:12px 14px;font-size:13px;color:#4a5568;margin-bottom:18px}
.meta div+div{margin-top:6px}
.meta b{color:#12181f}
.err{background:#fff2f0;border:1px solid #ffd6d0;color:#b3261e;border-radius:10px;padding:10px 12px;
 font-size:13px;margin-bottom:14px}
.tip{font-size:12px;color:#7c8698;margin-top:14px}
.tip a{color:#0b5fff;text-decoration:none}
</style></head><body><div class="card">
<div class="brand"><svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="2" y="6" width="20" height="12" rx="2.5" stroke="#0b5fff" stroke-width="1.8"/><path d="M2 10h20" stroke="#0b5fff" stroke-width="1.8"/></svg><b>辰运通</b><span>ChenyunTong</span></div>
${inner}
</div></body></html>`;
}

function errorPage(title, msg, hint) {
  return pageShell(title, `<h1>${esc(title)}</h1>
<p class="sub">${esc(msg)}</p>
${hint ? '<div class="meta"><div>' + esc(hint) + '</div></div>' : ''}
<div class="tip">需要帮助？联系辰运通：<a href="tel:15000103029">15000103029</a></div>`);
}

/** 拼接回调地址：保留原 query，追加 code/state */
function appendQuery(uri, params) {
  const q = Object.keys(params).filter(k => params[k] !== undefined && params[k] !== '')
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  if (!q) return uri;
  return uri + (uri.indexOf('?') >= 0 ? '&' : '?') + q;
}

function register(app) {
  // ---------- 发现层：受保护资源元数据 ----------
  function protectedResource(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=600');
    res.json({
      resource: oauth.resourceUrl(),
      authorization_servers: [oauth.issuer()],
      scopes_supported: oauth.SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: '辰运通 · 货代业务 MCP',
      resource_documentation: oauth.issuer() + '/llms.txt'
    });
  }
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  // ---------- 发现层：授权服务器元数据 ----------
  function asMeta(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=600');
    const base = oauth.issuer();
    res.json({
      issuer: base,
      authorization_endpoint: base + '/authorize',
      token_endpoint: base + '/token',
      registration_endpoint: base + '/register',
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: oauth.SCOPES,
      service_documentation: base + '/llms.txt',
      ui_locales_supported: ['zh-CN']
    });
  }
  app.get('/.well-known/oauth-authorization-server', asMeta);
  app.get('/.well-known/oauth-authorization-server/mcp', asMeta);

  // ---------- 动态客户端注册（RFC 7591） ----------
  app.post('/register', express.json({ limit: '16kb' }), (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    const r = oauth.registerClient(req.body || {});
    if (!r.ok) {
      return res.status(400).json({ error: r.error, error_description: r.detail || '注册失败' });
    }
    res.status(201).json(r.body);
  });
  app.options('/register', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
  });

  // ---------- 授权端点 ----------
  // 两种入口：
  //   · 客户端首次带全套 OAuth 参数来（response_type/client_id/redirect_uri/PKCE）→ 登记请求；
  //   · 登录成功后带 request=<id> 回来续走（此时只认已登记的请求，不再接受外部参数）。
  app.get('/authorize', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const q = req.query || {};
    let request = null;
    if (q.request) {
      request = oauth.getAuthRequest(String(q.request));
      if (!request) {
        return res.status(400).type('html').send(errorPage('授权请求已过期',
          '这次连接已经超过 10 分钟，为了安全需要重新发起。',
          '请回到 WorkBuddy，在连接器里重新点击「连接」即可。'));
      }
    } else {
      const r = oauth.createAuthRequest(q);
      if (!r.ok) {
        // 错误绝不重定向到未登记地址（防开放重定向），只在本站提示
        return res.status(400).type('html').send(errorPage('无法发起授权',
          r.detail || '授权请求参数不合法。',
          '请回到 WorkBuddy 的连接器页面重新点击「连接」。'));
      }
      request = r.request;
    }
    const user = readSession(req);
    if (!user) {
      return res.redirect(302, '/oauth/login?request=' + encodeURIComponent(request.id));
    }
    // 已登录：直接发码并回调——这就是「登录即授权」
    const code = oauth.issueCode(request, user);
    oauth.dropAuthRequest(request.id);
    const target = appendQuery(request.redirectUri, { code, state: request.state });
    res.redirect(302, target);
  });

  // ---------- 登录页（辰运通自己的界面） ----------
  app.get('/oauth/login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const requestId = String(req.query.request || '');
    const request = oauth.getAuthRequest(requestId);
    if (!request) {
      return res.status(400).type('html').send(errorPage('授权请求已过期',
        '这次连接已经超过 10 分钟，为了安全需要重新发起。',
        '请回到 WorkBuddy，在连接器里重新点击「连接」即可。'));
    }
    let host = '';
    try { host = new URL(request.redirectUri).host || request.redirectUri; } catch (e) { host = request.redirectUri; }
    const clientLabel = request.clientName || '外部 AI 助手';
    const body = `<h1>登录后即可连接</h1>
<p class="sub">用你的辰运通账号登录，授权 <b>${esc(clientLabel)}</b> 读取你的业务数据。</p>
<div class="meta">
  <div>授权对象：<b>${esc(clientLabel)}</b></div>
  <div>回调地址：<b>${esc(host)}</b></div>
  <div>可读取：本公司的订单、报价、单证、履约分（只读为主，不会代你改价或发消息）</div>
  <div>随时可断开：系统管理 → API · 连接器 → 已授权应用</div>
</div>
<form method="post" action="/oauth/login" autocomplete="on">
  <input type="hidden" name="request" value="${esc(requestId)}" />
  <div class="fld"><label for="phone">手机号</label>
    <input id="phone" name="phone" inputmode="numeric" autocomplete="username" placeholder="注册时使用的手机号" required /></div>
  <div class="fld"><label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" placeholder="登录密码" required /></div>
  <button type="submit" id="go">登录并授权</button>
</form>
<div class="tip">登录即代表同意授权；不想授权可关闭本页，什么都不会发生。<br>
还没有账号？<a href="/admin" target="_blank" rel="noopener">去注册辰运通</a>（注册完成后回到 WorkBuddy 重新连接）</div>
<script>
document.querySelector('form').addEventListener('submit', function () {
  var b = document.getElementById('go');
  b.disabled = true; b.textContent = '正在登录…';
});
</script>`;
    res.type('html').send(pageShell('授权登录', body));
  });

  app.post('/oauth/login', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    const requestId = String((req.body && req.body.request) || '');
    const request = oauth.getAuthRequest(requestId);
    if (!request) {
      return res.status(400).type('html').send(errorPage('授权请求已过期',
        '这次连接已经超过 10 分钟，为了安全需要重新发起。',
        '请回到 WorkBuddy，在连接器里重新点击「连接」即可。'));
    }
    const phone = String((req.body && req.body.phone) || '').trim();
    const password = String((req.body && req.body.password) || '');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';

    const ipHit = rl.loginIpLimiter.hit('oauth-ip:' + ip);
    const failPeek = rl.loginFailLimiter.peek('oauth-phone:' + phone);
    let errMsg = '';
    if (!ipHit.allowed) errMsg = '尝试过于频繁，请稍后再试。';
    else if (!failPeek.allowed) errMsg = '该手机号尝试次数过多，请稍后再试。';
    else {
      const user = auth.findUserByPhone(phone);
      if (!user || !user.passwordHash || !auth.verifyPassword(password, user.passwordHash)) {
        rl.loginFailLimiter.hit('oauth-phone:' + phone);
        auth.logLogin({ phone, ok: false, ip, ua: req.headers['user-agent'] || '' });
        errMsg = '手机号或密码不正确。';
      } else if (user.status === 'DISABLED' || user.status === 'PENDING') {
        errMsg = '该账号当前不可用，请联系公司管理员。';
      } else {
        auth.logLogin({ phone, userId: user.id, ok: true, ip, ua: req.headers['user-agent'] || '' });
        setSessionCookie(res, user);
        // 回到 /authorize 发码：保持发码只有一条代码路径，重复提交也只会重复跳转
        return res.redirect(302, '/authorize?request=' + encodeURIComponent(requestId));
      }
    }
    // 失败：重渲染登录页（保留请求上下文，不清 cookie）
    let host = '';
    try { host = new URL(request.redirectUri).host || request.redirectUri; } catch (e) { host = request.redirectUri; }
    res.status(401).type('html').send(pageShell('授权登录', `<h1>登录后即可连接</h1>
<p class="sub">授权 <b>${esc(request.clientName || '外部 AI 助手')}</b> 读取你的业务数据（回调 ${esc(host)}）。</p>
<div class="err">${esc(errMsg)}</div>
<form method="post" action="/oauth/login" autocomplete="on">
  <input type="hidden" name="request" value="${esc(requestId)}" />
  <div class="fld"><label for="phone">手机号</label>
    <input id="phone" name="phone" inputmode="numeric" autocomplete="username" value="${esc(phone)}" required /></div>
  <div class="fld"><label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required /></div>
  <button type="submit" id="go">登录并授权</button>
</form>
<div class="tip">忘记密码？请联系公司主账户在「团队与权限」里重置。</div>`));
  });

  // ---------- 令牌端点 ----------
  const tokenBody = [express.json({ limit: '16kb' }), express.urlencoded({ extended: false, limit: '16kb' })];
  app.post('/token', ...tokenBody, (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    const b = req.body || {};
    const grant = String(b.grant_type || '');
    let r;
    if (grant === 'authorization_code') r = oauth.exchangeCode(b);
    else if (grant === 'refresh_token') r = oauth.refreshToken(b);
    else return res.status(400).json({ error: 'unsupported_grant_type' });
    if (!r.ok) return res.status(400).json({ error: r.error, error_description: '授权码或刷新令牌无效' });
    res.json(r.body);
  });
  app.options('/token', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
  });

  // ---------- MCP 资源端点（Streamable HTTP） ----------
  const buckets = new Map();
  function rateOk(id) {
    const now = Date.now();
    const b = buckets.get(id);
    if (!b || now - b.start >= 60000) { buckets.set(id, { start: now, count: 1 }); return true; }
    if (b.count >= (Number(process.env.MCP_RATE_PER_MIN) || 120)) return false;
    b.count += 1;
    return true;
  }
  setInterval(() => {
    const now = Date.now();
    buckets.forEach((v, k) => { if (now - v.start >= 60000) buckets.delete(k); });
  }, 60000).unref();

  function challenge(res, invalid) {
    const meta = oauth.issuer() + '/.well-known/oauth-protected-resource/mcp';
    res.set('WWW-Authenticate',
      'Bearer resource_metadata="' + meta + '"' + (invalid ? ', error="invalid_token"' : ''));
    return res.status(401).json({
      jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'unauthorized' }
    });
  }

  app.post('/mcp', wrapAsync(async (req, res) => {
    const h = String(req.headers.authorization || '');
    const raw = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
    if (!raw) return challenge(res, false);
    const v = oauth.verifyAccess(raw);
    if (!v) return challenge(res, true);
    if (!rateOk('u:' + v.user.id)) {
      res.set('Retry-After', '60');
      return res.status(429).json({ jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate_limited' } });
    }
    const ctx = oauth.mcpCtxFor(v.user);
    const body = req.body;
    try {
      if (Array.isArray(body)) {
        if (body.length > 20) return res.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch too large (max 20)' } });
        const out = [];
        for (const m of body) out.push(await mcp.handleMessage(m, ctx));
        return res.json(out);
      }
      const out = await mcp.handleMessage(body, ctx);
      if (out === null || out === undefined) return res.status(204).end();
      res.json(out);
    } catch (e) {
      res.json({ jsonrpc: '2.0', id: (body && body.id) || null, error: { code: -32603, message: 'Internal error' } });
    }
  }));

  // 无状态传输：不提供服务端 SSE 流，GET 明确 405（客户端据此走 POST）
  app.get('/mcp', (req, res) => {
    res.set('Allow', 'POST, DELETE');
    res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method Not Allowed（本端点用 POST）' } });
  });
  app.delete('/mcp', (req, res) => res.status(204).end());

  // ---------- 已授权应用管理（后台「API · 连接器」页用） ----------
  app.get('/api/oauth/grants', auth.authUser, (req, res) => {
    res.json({
      grants: oauth.listGrants(req.user.id),
      mcpUrl: oauth.resourceUrl(),
      issuer: oauth.issuer(),
      publicTools: mcp.TOOLS.filter(t => t.public).length,
      privateTools: mcp.TOOLS.filter(t => !t.public).length
    });
  });
  app.delete('/api/oauth/grants/:clientId', auth.authUser, (req, res) => {
    const n = oauth.revokeGrant(req.user.id, String(req.params.clientId || ''));
    if (!n) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, revoked: n });
  });

  console.log('[routes] MCP OAuth 授权端点已注册（/mcp、/authorize、/token、/register + /.well-known 元数据）');
}

module.exports = register;
