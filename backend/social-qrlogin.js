'use strict';
// social-qrlogin.js — 社媒扫码登录（2026-12-14）
//
// 用户诉求（原话）：「我要的是一个电脑小白都能会用的系统，只需要点一下加号，然后输入账号和密码，
// 剩下的事情你全都干掉，为什么这么难呢」。
//
// 结论：账号密码由服务端代填这条路被平台验证码堵死（实测 B站 -105 / 知乎 403），
// 但**扫码登录是平台官方支持的通道**，且对小白来说比输密码更简单——手机扫一下就行。
//
// 已实测可用：
//   · B站  passport.bilibili.com/x/passport-login/web/qrcode/generate → qrcode_key + url
//   · B站  passport.bilibili.com/x/passport-login/web/qrcode/poll     → 状态 + 成功后 Set-Cookie
//   状态码：86101 未扫码 / 86090 已扫码待确认 / 86038 已失效 / 0 成功
//
// 其它平台（知乎/小红书/抖音/微博）的扫码接口需要各自的应用凭证或逆向签名，
// 本模块对未实现的平台**如实返回 not_supported**，绝不假装能扫。
//
// 安全：会话状态存内存（单进程），5 分钟过期；成功后凭证落 connectorAuths（按公司隔离），
// 列表只回掩码；二维码 key 不落日志。

const https = require('https');
const http = require('http');
const { URL } = require('url');
const crypto = require('crypto');

const SESSION_TTL_MS = 5 * 60 * 1000;
const sessions = new Map();

function gc() {
  const now = Date.now();
  sessions.forEach((v, k) => { if (!v || v.expiresAt <= now) sessions.delete(k); });
}

function request(url, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    let u; try { u = new URL(url); } catch (e) { return resolve({ ok: false, error: 'bad_url' }); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Referer': u.origin + '/', 'Accept': 'application/json, text/plain, */*'
    }, opts.headers || {});
    let settled = false;
    const finish = r => { if (!settled) { settled = true; resolve(r); } };
    let req;
    try {
      req = lib.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method: opts.method || 'GET', headers }, res => {
        let body = ''; res.setEncoding('utf8');
        res.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
        res.on('end', () => {
          let json = null; try { json = JSON.parse(body); } catch (e) {}
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
            json, cookies: res.headers['set-cookie'] || [], error: '' });
        });
      });
    } catch (e) { return finish({ ok: false, error: String(e.message || e) }); }
    req.setTimeout(12000, () => { finish({ ok: false, error: 'timeout' }); req.destroy(); });
    req.on('error', e => finish({ ok: false, error: String(e.message || e) }));
    req.end();
  });
}

/** 从 Set-Cookie 数组拼出 Cookie 请求头。 */
function cookiesToHeader(setCookies) {
  return (setCookies || []).map(c => String(c).split(';')[0]).filter(Boolean).join('; ');
}

/** 从 B站 poll 成功响应的 data.url 里抽出 Cookie（query 参数形式）。 */
function cookiesFromBiliUrl(u) {
  try {
    const q = new URL(u).searchParams;
    const parts = [];
    ['DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'bili_jct'].forEach(k => {
      const v = q.get(k);
      if (v) parts.push(k + '=' + v);
    });
    return parts.join('; ');
  } catch (e) { return ''; }
}

// ===== 平台扫码适配 =====
const QR_PLATFORMS = {
  bilibili: {
    label: 'B站',
    async create() {
      const r = await request('https://passport.bilibili.com/x/passport-login/web/qrcode/generate');
      if (!r.ok || !r.json || r.json.code !== 0) return { ok: false, error: 'generate_failed' };
      const d = r.json.data || {};
      return { ok: true, key: d.qrcode_key, content: d.url };
    },
    async poll(key) {
      const r = await request('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key));
      if (!r.ok || !r.json || r.json.code !== 0) return { state: 'error', error: 'poll_failed' };
      const d = r.json.data || {};
      const c = Number(d.code);
      if (c === 86101) return { state: 'waiting' };
      if (c === 86090) return { state: 'scanned' };
      if (c === 86038) return { state: 'expired' };
      if (c === 0) {
        // 优先用 Set-Cookie；拿不到再从 data.url 解析
        let cookie = cookiesToHeader(r.cookies);
        if (!cookie && d.url) cookie = cookiesFromBiliUrl(d.url);
        if (!cookie) return { state: 'error', error: 'no_cookie_in_response' };
        return { state: 'success', cookie };
      }
      return { state: 'waiting' };
    }
  },
  // 微博（2026-12-14 实测可用）：login.sina.com.cn 返回 qrid + 二维码图片 URL。
  weibo: {
    label: '微博',
    async create() {
      const r = await request('https://login.sina.com.cn/sso/v2/qrcode/image?entry=miniblog&size=180');
      if (!r.ok || !r.json || r.json.retcode !== 20000000) return { ok: false, error: 'generate_failed' };
      const d = r.json.data || {};
      return { ok: true, key: d.qrid, content: d.image, image: true };
    },
    async poll(key) {
      // 微博轮询：checkqrcode 返回 retcode 50114001 未扫 / 50114002 已扫待确认 / 20000000 成功
      const r = await request('https://login.sina.com.cn/sso/v2/qrcode/check?entry=miniblog&qrid=' + encodeURIComponent(key));
      if (!r.ok) return { state: 'waiting' };
      const j = r.json || {};
      const rc = Number(j.retcode);
      if (rc === 20000000) {
        const cookie = cookiesToHeader(r.cookies);
        if (cookie) return { state: 'success', cookie };
        // 部分情况下 cookie 在 data 里
        const alt = j.data && j.data.redirect_url ? j.data.redirect_url : '';
        if (alt) {
          const r2 = await request(alt, { headers: { 'User-Agent': 'Mozilla/5.0' } });
          const c2 = cookiesToHeader(r2.cookies);
          if (c2) return { state: 'success', cookie: c2 };
        }
        return { state: 'error', error: 'no_cookie_in_response' };
      }
      if (rc === 50114001) return { state: 'waiting' };
      if (rc === 50114002) return { state: 'scanned' };
      return { state: 'waiting' };
    }
  }
  // 抖音/小红书/知乎：实测公开接口被封（抖音 error_code 22「非法应用」、
  // 小红书 406 需签名、知乎全部 404）。需各自开放平台应用凭证才能做，
  // 未实现前如实报 not_supported，绝不假装能扫。
};

function supported() { return Object.keys(QR_PLATFORMS); }
function isSupported(platformKey) { return !!QR_PLATFORMS[platformKey]; }

/**
 * 创建扫码会话。
 * @returns {Promise<{ok:boolean, sessionId?:string, content?:string, platform?:string, error?:string}>}
 */
async function createSession(platformKey, ctx) {
  const p = QR_PLATFORMS[platformKey];
  if (!p) return { ok: false, error: 'not_supported' };
  gc();
  const r = await p.create();
  if (!r.ok) return { ok: false, error: r.error || 'generate_failed' };
  const sessionId = crypto.randomBytes(16).toString('base64url');
  sessions.set(sessionId, {
    sessionId, platformKey, key: r.key, ctx: ctx || {},
    createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS, state: 'waiting'
  });
  return { ok: true, sessionId, content: r.content, platform: p.label, image: !!r.image };
}

/**
 * 轮询扫码状态。成功后会话作废并返回 cookie（只返回一次）。
 * @returns {Promise<{state:string, cookie?:string, error?:string}>}
 */
async function pollSession(sessionId) {
  const s = sessions.get(String(sessionId || ''));
  if (!s) return { state: 'expired', error: 'session_not_found' };
  if (s.expiresAt <= Date.now()) { sessions.delete(s.sessionId); return { state: 'expired', error: 'session_timeout' }; }
  const p = QR_PLATFORMS[s.platformKey];
  if (!p) { sessions.delete(s.sessionId); return { state: 'error', error: 'not_supported' }; }
  const r = await p.poll(s.key);
  s.state = r.state;
  if (r.state === 'success') {
    sessions.delete(s.sessionId);   // 单次使用
    return { state: 'success', cookie: r.cookie, ctx: s.ctx };
  }
  if (r.state === 'expired') sessions.delete(s.sessionId);
  return r;
}

module.exports = { createSession, pollSession, supported, isSupported, QR_PLATFORMS, SESSION_TTL_MS };
