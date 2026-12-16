'use strict';
// routes-browser-login.js — 浏览器自动登录 + 自动读 Cookie（2026-12-14）
//
// 用户诉求（原话）：「cookie 提取的操作都是可以自动控制浏览器完成的吧，为什么不用这条路？
// 用这条路，我只需要点加号，再输入账号密码或者扫码就可以了」。
// 用户是对的。这里用 CDP 控制服务器上的 Edge：用户只管登录，读 Cookie 全自动。
//
// 端点：
//   POST /api/connectors/:key/browser/start  启动浏览器会话（返回会话 id）
//   GET  /api/connectors/:key/browser/poll?sid=   轮询登录状态（检测到 Cookie 自动落库）
//   POST /api/connectors/:key/browser/stop   停止会话
//
// 诚实边界：浏览器进程在受限沙箱里可能无法启动（本地实测 EXIT 2147483651），
// 这时 /start 会如实返回 browser_unavailable，不假装成功。生产 Windows Server 可用。

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { authUser, adminOnly } = require('./auth');
const auth = require('./connector-auth');
const connectors = require('./connectors');
const browser = require('./browser-cdp');
const socialFetch = require('./social-fetch');

const SESSION_TTL_MS = 10 * 60 * 1000;
const sessions = new Map();   // sid -> {proc, port, dir, platformKey, companyId, userId, key, expiresAt}

function gc() {
  const now = Date.now();
  sessions.forEach((s, id) => {
    if (s.expiresAt <= now) { stopSession(id); }
  });
}
function stopSession(sid) {
  const s = sessions.get(String(sid || ''));
  if (!s) return;
  try { if (s.proc) s.proc.kill(); } catch (e) {}
  try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch (e) {}
  sessions.delete(String(sid || ''));
}
function pickPort() { return 9400 + Math.floor(Math.random() * 400); }

module.exports = function register(app) {
  app.post('/api/connectors/:key/browser/start', authUser, adminOnly, async (req, res) => {
    const key = String(req.params.key || '').trim();
    const def = connectors.byKey(key);
    if (!def) return res.status(404).json({ error: 'not_found', message: '连接器不存在' });
    gc();

    const port = pickPort();
    const dir = path.join(os.tmpdir(), 'dsh-browser-' + crypto.randomBytes(6).toString('hex'));
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}

    const diag = await browser.diagnose(port, dir);
    if (!diag.ok) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
      return res.status(503).json({
        error: diag.error,
        message: diag.message + '。可改用扫码或粘贴 Cookie。'
      });
    }

    const sid = crypto.randomBytes(16).toString('base64url');
    sessions.set(sid, {
      sid, proc: diag.proc, port, dir, platformKey: key.replace(/^social-/, ''),
      key, companyId: auth.cid(req), userId: req.user && req.user.id,
      expiresAt: Date.now() + SESSION_TTL_MS,
      connectedAt: 0, lastCookie: ''
    });

    // 打开平台页面，用户只管登录
    try {
      const cdp = await browser.connectPage(port);
      if (cdp) {
        await browser.navigate(cdp, def.url || 'about:blank');
        cdp.close();
      }
    } catch (e) { /* 打开失败不影响会话，用户可手动导航 */ }

    res.json({ ok: true, sessionId: sid, platform: def.name,
      url: def.url || '', message: '浏览器已打开，请在里面登录；登录完成后本系统会自动读取登录状态。',
      ttlMs: SESSION_TTL_MS });
  });

  app.get('/api/connectors/:key/browser/poll', authUser, adminOnly, async (req, res) => {
    const key = String(req.params.key || '').trim();
    const sid = String(req.query.sid || '').trim();
    const s = sessions.get(sid);
    if (!s || s.key !== key) return res.status(400).json({ error: 'session_not_found' });
    if (s.expiresAt <= Date.now()) { stopSession(sid); return res.json({ state: 'expired' }); }

    try {
      const cdp = await browser.connectPage(s.port);
      if (!cdp) return res.json({ state: 'waiting', error: 'browser_unreachable' });

      // 自动读 Cookie：先 document.cookie，再 Network 请求头（含 HttpOnly）
      let cookie = await browser.readCookies(cdp);
      if (!cookie || cookie.length < 8) {
        cookie = await browser.captureCookieFromNetwork(cdp, 'https://' + ({
          bilibili: 'www.bilibili.com', zhihu: 'www.zhihu.com', xiaohongshu: 'www.xiaohongshu.com',
          douyin: 'www.douyin.com', weibo: 'weibo.com'
        }[s.platformKey] || 'www.bilibili.com'));
      }
      cdp.close();

      if (!cookie || cookie.length < 8) return res.json({ state: 'waiting' });

      // 判断这份 Cookie 是否已经登录成功
      const cred = socialFetch.parseCredential(cookie);
      const v = await socialFetch.verifyLogin(s.platformKey, cred);
      if (!v.ok) {
        return res.json({ state: 'waiting', hint: '已读到 Cookie，但还没检测到登录态，请在浏览器里完成登录' });
      }

      // 登录成功：落库 + 关闭浏览器
      auth.connect(s.companyId, s.key, 'assist', cookie, v.user || '', s.userId);
      auth.markTest(s.companyId, s.key, true, '');
      const fr = await socialFetch.fetchPlatform(s.platformKey, '货代', cred);
      const n = fr.ok ? (fr.items || []).length : 0;
      stopSession(sid);
      res.json({
        state: 'success',
        verify: { ok: true, user: v.user || '', items: n,
          message: '已自动读取登录状态' + (v.user ? '（' + v.user + '）' : '') + '并连接成功，已能抓到 ' + n + ' 条内容。' }
      });
    } catch (e) {
      res.json({ state: 'waiting', error: String((e && e.message) || e) });
    }
  });

  app.post('/api/connectors/:key/browser/stop', authUser, adminOnly, (req, res) => {
    const sid = String((req.body && req.body.sid) || req.query.sid || '');
    stopSession(sid);
    res.json({ ok: true });
  });

  console.log('[routes] 浏览器自动登录 + Cookie 自动捕获已注册（3 端点）');
};
