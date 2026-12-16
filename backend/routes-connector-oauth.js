'use strict';
// routes-connector-oauth.js — 「点 + 号 → 登录平台 → 即授权」的连接端点（2026-12-01）
//
// 为什么要有它：用户原话「需要和 workbuddy 一样的用法，点击 + 号，直接登录对应的应用即默认授权」。
// 之前的 + 号弹「填凭证 / API Key」表单，把平台开放者的活推给了货代老板。
//
// 现在的统一行为（前端只需要 window.open 一次）：
//   ① POST /api/connectors/:key/connect-ticket  → 拿一次性票据（5 分钟、单次）
//   ② GET  /api/connectors/connect?ticket=…     → 平台已登记应用：302 到平台自己的登录/授权页
//                                                 平台未登记：给出「打开平台 + 完成连接」页
//   ③ GET  /api/connectors/oauth/callback       → 换令牌、写连接、回传结果给后台窗口
//   ④ POST /api/connectors/connect/:ticket/confirm → 无 OAuth 通道时，登录完点一下就记为已连接
//
// 安全：票据是能力凭证（单次、短 TTL、绑定公司+用户+连接器），因此 confirm 不需要 JWT；
//       令牌只落服务端、只回掩码；回调 state 单次有效并校验公司与连接器。

const crypto = require('crypto');
const { authUser, adminOnly } = require('./auth');
const auth = require('./connector-auth');
const connectors = require('./connectors');
const oauth = require('./connector-oauth');

// 2026-12-11 修复：原 TTL 5 分钟太短。用户点「打开平台登录」后要在新窗口登录、
// 有时还要注册/找回密码，回到本页往往已超 5 分钟 → 点「我已登录」报「连接失败」。
// 连接说明页本身不是安全敏感操作（它只登记快捷入口，不涉及任何凭证），
// 因此放宽到 30 分钟；OAuth 分支仍在跳转前显式消费票据，不受影响。
const TICKET_TTL_MS = 30 * 60 * 1000;
const MAX_TICKETS = 500;
const tickets = new Map();

function nowMs() { return Date.now(); }

function pruneTickets() {
  const now = Date.now();
  tickets.forEach((v, k) => { if (!v || v.expiresAt <= now) tickets.delete(k); });
}
function newTicket(v) {
  pruneTickets();
  const t = crypto.randomBytes(18).toString('base64url');
  tickets.set(t, Object.assign({ ticket: t, createdAt: nowMs(), expiresAt: nowMs() + TICKET_TTL_MS }, v));
  if (tickets.size > MAX_TICKETS) {
    Array.from(tickets.values()).sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, tickets.size - MAX_TICKETS).forEach(x => tickets.delete(x.ticket));
  }
  return t;
}
function peekTicket(t) {
  const v = tickets.get(String(t || ''));
  if (!v || v.expiresAt <= nowMs()) return null;
  return v;
}

function siteBase(req) {
  const env = String(process.env.SITE_BASE_URL || '').trim();
  const base = env || (req.protocol + '://' + req.get('host'));
  return base.replace(/\/+$/, '');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 结果页：postMessage 给后台窗口后自动关闭；弹窗被拦时也能看明白发生了什么 */
function resultPage(ok, title, detail, connectorKey, mode) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f7fb;color:#12181f}
.card{max-width:380px;width:100%;background:#fff;border:1px solid #e6ebf5;border-radius:16px;padding:26px;text-align:center;
box-shadow:0 8px 28px rgba(18,24,31,.06)}
.ico{width:52px;height:52px;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:26px}
.ok{background:#e5f7ee;color:#0f9d58}.bad{background:#fdecec;color:#b42318}
h1{font-size:18px;margin:0 0 8px}p{color:#5b6678;font-size:13px;margin:0 0 16px;line-height:1.7}
a{display:inline-block;padding:10px 18px;background:#0b5fff;color:#fff;border-radius:10px;text-decoration:none;font-size:14px}
</style></head><body><div class="card">
<div class="ico ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '!'}</div>
<h1>${esc(title)}</h1><p>${esc(detail)}</p>
<a href="/admin#/integration">返回「API · 连接器」</a>
</div>
<script>
(function(){
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({ type:'cyt-connector', ok:${ok ? 'true' : 'false'}, key:${JSON.stringify(String(connectorKey || ''))}, mode:${JSON.stringify(String(mode || ''))} }, location.origin);
      setTimeout(function(){ window.close(); }, 700);
    }
  } catch (e) {}
})();
</script></body></html>`;
}

/** 无 OAuth 通道时的连接页：打开平台登录 → 回来点一下 → 记为已连接（快捷入口） */
function manualPage(ticket, row, def) {
  const platformUrl = (def && def.url) || '';
  // 最终用户页绝不暴露 CLIENT_ID 等环境变量名：配置是管理员路径，不是用户任务。
  const envHint = oauth.supportsOauth(row.key)
    ? '如需自动读取/发送，请联系管理员开通官方应用；开通后这里会自动变成「点一下直接登录授权」。'
    : '该平台没有个人自助的业务数据授权通道，连接后只用于一键打开与内容回填，发布仍由你操作。';
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>连接 ${esc(row.name)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f7fb;color:#12181f;line-height:1.7}
.card{max-width:420px;width:100%;background:#fff;border:1px solid #e6ebf5;border-radius:16px;padding:26px;box-shadow:0 8px 28px rgba(18,24,31,.06)}
h1{font-size:18px;margin:0 0 6px}p.sub{color:#5b6678;font-size:13px;margin:0 0 16px}
.step{display:flex;gap:10px;font-size:13px;color:#4a5568;margin-bottom:10px}
.n{flex:0 0 20px;height:20px;border-radius:50%;background:#eef3ff;color:#0b5fff;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center}
.btn{display:block;width:100%;padding:12px;font-size:15px;font-weight:600;border-radius:10px;border:0;cursor:pointer;margin-top:10px}
.primary{background:#0b5fff;color:#fff}.ghost{background:#f3f6fb;color:#1d2740}
.tip{font-size:12px;color:#7c8698;margin-top:14px}
</style></head><body><div class="card">
<h1>连接 ${esc(row.name)}</h1>
<p class="sub">当前仅记录<b>快捷入口</b>：这只是登录，不会自动读取邮件、不会自动读取消息，也不会代你发送。</p>
<div class="step"><span class="n">1</span><div>在新窗口打开 <b>${esc(row.name)}</b>，用你自己的账号登录。</div></div>
<div class="step"><span class="n">2</span><div>回到本页点「我已登录，继续记录」，只保存一个可一键打开的入口。</div></div>
<button class="btn primary" id="go">打开 ${esc(row.name)} 登录</button>
<button class="btn ghost" id="done">我已登录，继续记录</button>
<div class="tip">${esc(envHint)}</div>
</div>
<script>
document.getElementById('go').onclick = function () {
  ${platformUrl ? 'window.open(' + JSON.stringify(platformUrl) + ', "_blank", "noopener");' : 'alert("该平台没有可打开的网址");'}
};
document.getElementById('done').onclick = async function () {
  var b = this; b.disabled = true; b.textContent = '连接中…';
  try {
    var r = await fetch('/api/connectors/connect/' + encodeURIComponent(${JSON.stringify(ticket)}) + '/confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    if (!r.ok) throw new Error('failed');
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type:'cyt-connector', ok:true, key:${JSON.stringify(row.key)}, mode:'link' }, location.origin);
        setTimeout(function(){ window.close(); }, 600);
        return;
      }
    } catch (e) {}
    location.href = '/admin#/integration';
  } catch (e) {
    b.disabled = false; b.textContent = '我已完成登录，连接';
    alert('连接失败，请重试或联系管理员');
  }
};
</script></body></html>`;
}

module.exports = function register(app) {
  // ---------- ① 申请一次性连接票据 ----------
  app.post('/api/connectors/:key/connect-ticket', authUser, adminOnly, (req, res) => {
    const key = String(req.params.key || '').trim();
    const def = connectors.byKey(key);
    if (!def) return res.status(404).json({ error: 'not_found', message: '连接器不存在' });
    const companyId = auth.cid(req);
    // 邮件开发信的特殊路径：平台自己的邮件通道已配置（EMAIL_API_URL）时，无需任何用户授权，
    // 点一下就启用——这是唯一一个「连点都不用点第二次」的连接器，不要给它加多余的窗口。
    if (key === 'social-email' && String(process.env.EMAIL_API_URL || '').trim()) {
      try {
        auth.connect(companyId, key, 'auto', 'platform-email-channel', '平台邮件通道', req.user && req.user.id);
        return res.json({ ok: true, instant: true, message: '已启用平台邮件通道，可直接发开发信' });
      } catch (e) {
        return res.status(400).json({ error: (e && e.code) || 'connect_failed', message: e && e.message });
      }
    }
    const ticket = newTicket({ key, companyId, userId: req.user && req.user.id });
    const picked = oauth.pickProvider(key);
    const channel = oauth.channelInfo(key, picked);
    res.json({
      ok: true,
      url: '/api/connectors/connect?ticket=' + encodeURIComponent(ticket),
      oauth: !!picked,
      supportsOauth: oauth.supportsOauth(key),
      providerLabel: picked ? picked.label : '',
      channelStatus: channel.status,
      channelNote: channel.note
    });
  });

  // ---------- ② 票据 → 平台授权页 / 连接说明页 ----------
  app.get('/api/connectors/connect', (req, res) => {
    // 注意：这里只 peek 不消费——无 OAuth 通道时用户还要在说明页上点「完成连接」，
    // 票据得留到那一步；真 OAuth 分支在跳转前显式消费，避免被重放。
    const t = peekTicket(req.query.ticket);
    if (!t) return res.status(400).type('html').send(resultPage(false, '连接已过期', '这次连接超过 5 分钟或已经用过，请回到后台重新点「+」。', ''));
    const def = connectors.byKey(t.key);
    if (!def) return res.status(404).type('html').send(resultPage(false, '连接器不存在', '该连接器已下线，请刷新页面后重试。', ''));
    const picked = oauth.pickProvider(t.key);
    if (picked) {
      // 真 OAuth：直接跳到平台自己的登录/授权页
      const redirectUri = siteBase(req) + oauth.CALLBACK_PATH;
      const { verifier, challenge } = oauth.pkcePair();
      const state = oauth.putState({
        companyId: t.companyId, userId: t.userId, connectorKey: t.key,
        provider: picked.provider, verifier, redirectUri
      });
      let url;
      try {
        url = oauth.authorizeUrl(picked.provider, { redirectUri, state, challenge });
      } catch (e) {
        return res.status(500).type('html').send(resultPage(false, '授权地址生成失败', '服务端配置异常，请联系管理员检查 ' + picked.provider.toUpperCase() + '_CLIENT_ID。', t.key));
      }
      tickets.delete(t.ticket);
      return res.redirect(302, url);
    }
    // 无 OAuth 通道（或未配置应用）：给出「打开平台 + 完成连接」页
    res.type('html').send(manualPage(req.query.ticket, { key: t.key, name: def.name }, def));
  });

  // ---------- ③ OAuth 回调 ----------
  app.get('/api/connectors/oauth/callback', async (req, res) => {
    const q = req.query || {};
    const st = oauth.takeState(q.state);
    if (!st) return res.status(400).type('html').send(resultPage(false, '授权已过期', '这次授权超过 10 分钟或已经用过，请回到后台重新连接。', ''));
    if (q.error) {
      return res.type('html').send(resultPage(false, '授权未完成', '平台返回：' + String(q.error_description || q.error).slice(0, 120), st.connectorKey));
    }
    const code = String(q.code || '');
    if (!code) return res.type('html').send(resultPage(false, '授权未完成', '平台没有返回授权码，请重试。', st.connectorKey));
    try {
      const token = await oauth.exchangeCode(st.provider, { code, redirectUri: st.redirectUri, verifier: st.verifier });
      const label = await oauth.fetchIdentity(st.provider, token.access_token);
      const def = connectors.byKey(st.connectorKey);
      auth.connectOauth(st.companyId, st.connectorKey, st.provider, token, label || (def ? def.name : ''), st.userId);
      res.type('html').send(resultPage(true, '已连接', (def ? def.name : '该应用') + ' 已授权' + (label ? '（' + label + '）' : '') + '，可以关掉本页了。', st.connectorKey, 'auto'));
    } catch (e) {
      const detail = e && e.detail ? ('平台返回：' + String(e.detail).slice(0, 120)) : '换取令牌失败，请重试或联系管理员。';
      res.type('html').send(resultPage(false, '授权失败', detail, st.connectorKey));
    }
  });

  // ---------- ④ 无 OAuth 通道：登录后确认连接（票据即凭证） ----------
  app.post('/api/connectors/connect/:ticket/confirm', (req, res) => {
    const t = peekTicket(req.params.ticket);
    if (!t) {
      return res.status(400).json({
        error: 'ticket_expired',
        message: '这次连接已过期（超过 30 分钟或服务重启过）。请回到后台重新点「+ 连接」，或用「粘贴 Cookie 连接」——后者不受时效影响。'
      });
    }
    const def = connectors.byKey(t.key);
    if (!def) return res.status(404).json({ error: 'not_found' });
    try {
      auth.connect(t.companyId, t.key, 'link', '', req.body && req.body.accountLabel, t.userId);
      tickets.delete(t.ticket);
      res.json({ ok: true, mode: 'link' });
    } catch (e) {
      res.status(400).json({ error: (e && e.code) || 'connect_failed', message: e && e.message });
    }
  });
};
