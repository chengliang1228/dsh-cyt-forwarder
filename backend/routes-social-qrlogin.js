'use strict';
// routes-social-qrlogin.js — 扫码登录端点（2026-12-14）
// 对小白最友好的连接方式：点 + 号 → 屏幕出现二维码 → 手机扫一下 → 自动连好。
// 端点：
//   GET  /api/connectors/qr/supported        哪些平台支持扫码
//   POST /api/connectors/:key/qr/start       生成二维码
//   GET  /api/connectors/:key/qr/poll?sid=   轮询状态（成功后自动落库+验证）
const { authUser, adminOnly } = require('./auth');
const auth = require('./connector-auth');
const connectors = require('./connectors');
const qr = require('./social-qrlogin');
const socialFetch = require('./social-fetch');

module.exports = function register(app) {
  app.get('/api/connectors/qr/supported', authUser, (req, res) => {
    res.json({ supported: qr.supported(), ttlMs: qr.SESSION_TTL_MS });
  });

  app.post('/api/connectors/:key/qr/start', authUser, adminOnly, async (req, res) => {
    const key = String(req.params.key || '').trim();
    const def = connectors.byKey(key);
    if (!def) return res.status(404).json({ error: 'not_found', message: '连接器不存在' });
    const platformKey = key.replace(/^social-/, '');
    if (!qr.isSupported(platformKey)) {
      return res.status(400).json({
        error: 'qr_not_supported',
        message: '该平台暂不支持扫码登录，请用「一键提取」或手动粘贴。'
      });
    }
    try {
      const r = await qr.createSession(platformKey, { companyId: auth.cid(req), userId: req.user && req.user.id, key });
      if (!r.ok) return res.status(502).json({ error: r.error || 'generate_failed', message: '二维码生成失败，请重试' });
      // 服务端渲染二维码 SVG（前端无打包工具，不能引第三方库）。
      // qrcode-generator 是项目既有依赖，零新增。渲染失败不影响主流程，前端有兜底。
      let svg = '';
      try {
        const qrgen = require('qrcode-generator');
        const q = qrgen(0, 'M');
        q.addData(r.content);
        q.make();
        svg = q.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
      } catch (e) { svg = ''; }
      res.json({ ok: true, sessionId: r.sessionId, content: r.content, svg, image: !!r.image, platform: r.platform, ttlMs: qr.SESSION_TTL_MS });
    } catch (e) {
      res.status(500).json({ error: 'qr_error', message: String((e && e.message) || e) });
    }
  });

  app.get('/api/connectors/:key/qr/poll', authUser, adminOnly, async (req, res) => {
    const key = String(req.params.key || '').trim();
    const sid = String(req.query.sid || '').trim();
    if (!sid) return res.status(400).json({ error: 'missing_sid' });
    try {
      const r = await qr.pollSession(sid);
      if (r.state !== 'success') {
        return res.json({ state: r.state, error: r.error || '' });
      }
      // 扫码成功：落库 + 立即真实验证
      const platformKey = key.replace(/^social-/, '');
      const companyId = auth.cid(req);
      auth.connect(companyId, key, 'assist', r.cookie, '', req.user && req.user.id);
      let verify = { ok: false, message: '已保存，未验证' };
      try {
        const cred = socialFetch.parseCredential(r.cookie);
        const v = await socialFetch.verifyLogin(platformKey, cred);
        if (v.ok) {
          auth.markTest(companyId, key, true, '');
          const fr = await socialFetch.fetchPlatform(platformKey, '货代', cred);
          const n = fr.ok ? (fr.items || []).length : 0;
          verify = { ok: true, user: v.user || '', items: n,
            message: '扫码登录成功' + (v.user ? '（' + v.user + '）' : '') + '，已能抓到 ' + n + ' 条内容。' };
        } else {
          auth.markTest(companyId, key, false, v.error || 'verify_failed');
          verify = { ok: false, message: '已保存，但验证未通过：' + (v.error === 'cookie_invalid' ? '登录信息无效' : (v.error || '未知')) };
        }
      } catch (e) { verify = { ok: false, message: '已保存，验证异常' }; }
      res.json({ state: 'success', verify });
    } catch (e) {
      res.status(500).json({ error: 'poll_error', message: String((e && e.message) || e) });
    }
  });

  console.log('[routes] 社媒扫码登录已注册（3 端点，支持 ' + qr.supported().join(',') + '）');
};
