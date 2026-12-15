'use strict';
// routes-cookie-capture.js — 「一键提取 Cookie」捕获端点（2026-12-14）
//
// 用户诉求（原话）：「我只需要点+号，和输入账号和密码，其他的你应该可以帮我自动化完成」。
//
// 为什么不能直接服务端账号密码登录（实测结论，不猜）：
//   · B站 passport 接口返回 {"code":-105,"message":"验证码错误"} —— 服务端登录被反自动化拦截；
//   · 知乎 /api/v3/oauth/sign_in 返回 403「请求参数异常」；
//   · 各平台登录都要过图形/滑块/短信验证码，且设备指纹、风控链路无法在服务端复现。
//   强行做等于绕过平台风控，账号会被封——代价由用户承担，不能替用户决定。
//
// 所以改成「把找 Cookie 这一步自动化」：
//   用户在自己的浏览器（已登录、有完整设备指纹与风控信任）里点一下书签，
//   书签读到 document.cookie，直接 POST 回本端点 —— 用户不用打开 F12、不用找那一行、不用复制粘贴。
//
// 安全设计（令牌式，非开放 CORS）：
//   1. 用户在后台点「一键提取」→ 后端发一次性 ticket（5 分钟、绑定公司+用户+连接器）。
//   2. 书签带着 ticket POST 过来，跨域提交（application/x-www-form-urlencoded + 简单请求，不触发预检）。
//   3. 校验 ticket 有效 → 落库凭证 → 立即真实验证登录态 → 用 HTML 结果页反馈（可自动关闭）。
//   4. 不接受无 ticket 的提交；ticket 单次使用；凭证只落服务端、只回掩码。

const crypto = require('crypto');
const { authUser, adminOnly } = require('./auth');
const auth = require('./connector-auth');
const connectors = require('./connectors');
const socialFetch = require('./social-fetch');

const TICKET_TTL_MS = 10 * 60 * 1000;
const tickets = new Map();

function newTicket(v) {
  const now = Date.now();
  tickets.forEach((x, k) => { if (!x || x.expiresAt <= now) tickets.delete(k); });
  const t = crypto.randomBytes(16).toString('base64url');
  tickets.set(t, Object.assign({ ticket: t, createdAt: now, expiresAt: now + TICKET_TTL_MS }, v));
  return t;
}
function takeTicket(t) {
  const v = tickets.get(String(t || ''));
  if (!v || v.expiresAt <= Date.now()) { tickets.delete(String(t || '')); return null; }
  tickets.delete(String(t || ''));   // 单次使用
  return v;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function resultPage(ok, title, detail) {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;'
    + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;'
    + 'background:#f5f7fb;color:#12181f}.card{max-width:400px;width:100%;background:#fff;border:1px solid #e6ebf5;'
    + 'border-radius:16px;padding:28px;text-align:center;box-shadow:0 8px 28px rgba(18,24,31,.06)}'
    + '.ico{width:54px;height:54px;border-radius:50%;display:flex;align-items:center;justify-content:center;'
    + 'margin:0 auto 16px;font-size:28px}.ok{background:#e5f7ee;color:#0f9d58}.bad{background:#fdecec;color:#b42318}'
    + 'h1{font-size:19px;margin:0 0 10px}p{color:#5b6678;font-size:13.5px;margin:0 0 18px;line-height:1.75}'
    + '</style></head><body><div class="card"><div class="ico ' + (ok ? 'ok' : 'bad') + '">' + (ok ? '✓' : '!') + '</div>'
    + '<h1>' + esc(title) + '</h1><p>' + esc(detail) + '</p>'
    + '<p style="font-size:12px;color:#9aa5b8">本页可关闭，回到后台查看结果。</p></div>'
    + '<script>setTimeout(function(){try{window.close()}catch(e){}},2200)</script></body></html>';
}

module.exports = function register(app) {
  // ① 申请提取票据（管理员）：返回一个可直接用的书签 URL
  app.post('/api/connectors/:key/capture-ticket', authUser, adminOnly, (req, res) => {
    const key = String(req.params.key || '').trim();
    const def = connectors.byKey(key);
    if (!def) return res.status(404).json({ error: 'not_found', message: '连接器不存在' });
    const t = newTicket({ key, companyId: auth.cid(req), userId: req.user && req.user.id });
    const base = (String(process.env.SITE_BASE_URL || '').trim() || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '');
    res.json({
      ok: true,
      ticket: t,
      captureUrl: base + '/api/connectors/capture?t=' + encodeURIComponent(t),
      // 书签代码：在平台页面执行，读 document.cookie 并提交回来。
      // 用 form 提交而非 fetch，是为了跨域时走「简单请求」不触发 CORS 预检。
      bookmarklet: 'javascript:(function(){'
        + 'var f=document.createElement("form");f.method="POST";'
        + 'f.action=' + JSON.stringify(base + '/api/connectors/capture') + ';'
        + 'f.target="_blank";f.style.display="none";'
        + 'var i=document.createElement("input");i.type="hidden";i.name="t";i.value=' + JSON.stringify(t) + ';f.appendChild(i);'
        + 'var c=document.createElement("input");c.type="hidden";c.name="cookie";'
        + 'c.value=document.cookie+"|UA="+encodeURIComponent(navigator.userAgent);f.appendChild(c);'
        + 'document.body.appendChild(f);f.submit();setTimeout(function(){f.remove()},3000);'
        + '})();',
      ttlMs: TICKET_TTL_MS,
      platformUrl: def.url || ''
    });
  });

  // ② 书签回传（无 JWT，靠 ticket 鉴权）：落库 + 真实验证 + 结果页
  app.post('/api/connectors/capture', require('express').urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
    const t = takeTicket(req.body && req.body.t);
    if (!t) {
      return res.status(400).type('html').send(resultPage(false, '提取链接已失效',
        '这次提取超过 10 分钟或已经用过。请回到后台重新点「一键提取」。'));
    }
    const cookie = String((req.body && req.body.cookie) || '').trim();
    if (!cookie || cookie.length < 8) {
      return res.status(400).type('html').send(resultPage(false, '没读到登录信息',
        '可能是你还没在该平台登录，或浏览器限制了 Cookie 读取。请先登录平台再点书签。'));
    }
    // 去掉我们附加的 UA 段，只保留 Cookie
    const cookieOnly = cookie.split('|UA=')[0].slice(0, 4096);

    let verify = { ok: false, message: '未验证' };
    try {
      auth.connect(t.companyId, t.key, 'assist', cookieOnly, '', t.userId);
      const platformKey = t.key.replace(/^social-/, '');
      const cred = socialFetch.parseCredential(cookieOnly);
      const v = await socialFetch.verifyLogin(platformKey, cred);
      if (v.ok) {
        auth.markTest(t.companyId, t.key, true, '');
        const r = await socialFetch.fetchPlatform(platformKey, '货代', cred);
        const n = r.ok ? (r.items || []).length : 0;
        verify = { ok: true, message: '验证成功' + (v.user ? '（账号：' + v.user + '）' : '') + '，已能抓到 ' + n + ' 条内容。' };
      } else {
        const why = v.error === 'cookie_invalid' ? '登录信息无效或已过期'
          : v.error === 'verify_not_supported' ? '该平台暂不支持自动验证，凭证已保存'
          : ('验证失败：' + v.error);
        auth.markTest(t.companyId, t.key, false, why);
        verify = { ok: false, message: why };
      }
    } catch (e) {
      verify = { ok: false, message: '保存失败：' + ((e && e.message) || e) };
    }

    res.type('html').send(resultPage(verify.ok,
      verify.ok ? '已自动连接' : '已保存，但验证未通过',
      verify.message));
  });
};
