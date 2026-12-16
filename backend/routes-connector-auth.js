'use strict';
// routes-connector-auth.js — 连接器授权状态接口（2026-12-01）
// 列表：所有登录用户可读（获客向导要显示哪些渠道已连接）；增删：公司管理员。
const { authUser } = require('./auth');
const auth = require('./connector-auth');
const connectors = require('./connectors');
const oauth = require('./connector-oauth');
const notify = require('./notify');

const SAFE = new Set(['not_found', 'invalid_mode', 'invalid_credential', 'forbidden']);
function fail(res, e) {
  const code = (e && e.code) || 'bad_request';
  res.status((e && e.status) || 400).json({
    error: code,
    message: SAFE.has(code) ? (e && e.message) : undefined
  });
}

module.exports = function register(app) {
  // 已连接列表（掩码；所有登录用户可读）
  app.get('/api/connectors/auth', authUser, (req, res) => {
    try {
      res.json({
        connections: auth.list(auth.cid(req)),
        statusLabel: { DISCONNECTED: '未连接', CONNECTED: '已连接', FAILED: '连接异常' },
        modeLabel: { auto: '自动调用', assist: '辅助使用', link: '快捷入口' }
      });
    } catch (e) { fail(res, e); }
  });

  // 连接器清单 + 授权状态合并（集成中心一次拉取）
  // 2026-12-01：每个连接器附带「能不能一键授权登录」——前端据此决定 + 号是直接跳平台登录，
  // 还是走「打开平台 + 记录快捷入口」。oauthReady 为 false 时绝不假装能自动发送。
  app.get('/api/connectors/catalog', authUser, (req, res) => {
    try {
      const rows = connectors.listConnectors().map(c => {
        const picked = oauth.pickProvider(c.key);
        // 平台自带邮件通道已配置时，点一下直接启用；对用户等价于「已开通」
        const platformEmailReady = c.key === 'social-email' && !!String(process.env.EMAIL_API_URL || '').trim();
        const channel = platformEmailReady
          ? { status: 'READY', note: '平台邮件通道已就绪，点「一键连接」直接启用' }
          : oauth.channelInfo(c.key, picked);
        return {
          key: c.key, name: c.name, desc: c.desc, group: c.group, groupLabel: c.groupLabel,
          kind: c.kind, status: c.status, statusLabel: c.statusLabel, url: c.url, tier: c.tier,
          allowedModes: c.tier === 'A' ? ['auto', 'assist', 'link'] : ['assist', 'link'],
          supportsOauth: oauth.supportsOauth(c.key),
          oauthReady: !!picked || platformEmailReady,
          oauthProvider: picked ? picked.provider : '',
          oauthProviderLabel: picked ? picked.label : (platformEmailReady ? '平台邮件通道' : ''),
          channelStatus: channel.status,
          channelNote: channel.note
        };
      });
      res.json({ connectors: rows, groups: connectors.listGroups(), connections: auth.list(auth.cid(req)) });
    } catch (e) { fail(res, e); }
  });

  // 添加/更新授权（管理员）
  app.put('/api/connectors/auth/:key', authUser, auth.adminOnly, (req, res) => {
    try {
      const key = String(req.params.key || '').trim();
      const b = req.body || {};
      const row = auth.connect(auth.cid(req), key, String(b.mode || 'assist').trim(),
        b.credential, b.accountLabel, req.user && req.user.id);
      res.json({ ok: true, connection: {
        connectorKey: row.connectorKey, status: row.status, mode: row.mode,
        credentialMasked: auth.mask(row.credential), accountLabel: row.accountLabel,
        updatedAt: row.updatedAt
      } });
    } catch (e) { fail(res, e); }
  });

  // 粘贴凭证连接（2026-12-11 新增）：这是真正能让「自动抓取」生效的路径。
  // 用户从浏览器 F12 复制 Cookie，粘贴到这里；服务端按公司隔离存起来，
  // 之后抓取器就会用这个登录态去访问需要登录的接口（评论、搜索结果等）。
  app.post('/api/connectors/auth/:key/cookie', authUser, auth.adminOnly, async (req, res) => {
    try {
      const key = String(req.params.key || '').trim();
      const b = req.body || {};
      const raw = String(b.credential || b.cookie || '').trim();
      const companyId = auth.cid(req);
      if (!raw) return res.status(400).json({ error: 'empty_credential', message: '请粘贴 Cookie 或 Token' });

      // 先落库（mode=assist：有凭证、可抓取）
      auth.connect(companyId, key, 'assist', raw, String(b.accountLabel || '').trim(), req.user && req.user.id);

      // 立即做一次真实验证：用这份凭证去请求该平台，把真实结果告诉用户。
      // 验证失败不删凭证（可能是网络问题），但要如实回报，绝不谎称「连接成功」。
      let verify = { ok: false, message: '未验证' };
      try {
        const socialFetch = require('./social-fetch');
        const platformKey = key.replace(/^social-/, '');
        const cred = socialFetch.parseCredential(raw);
        // 2026-12-11 关键修复：必须用「需要登录才返回正确结果」的接口验证，
        // 不能用搜索接口——B站搜索不校验 Cookie，假 Cookie 也返回数据，会造成假成功。
        const v = await socialFetch.verifyLogin(platformKey, cred);
        if (v.ok) {
          // 登录态确认有效后，再抓一轮看实际能拿到多少
          const r = await socialFetch.fetchPlatform(platformKey, '货代', cred);
          const n = r.ok ? (r.items || []).length : 0;
          verify = { ok: true, user: v.user || '', items: n,
            message: '验证成功' + (v.user ? '（账号：' + v.user + '）' : '') + '：登录态有效，已抓到 ' + n + ' 条内容，可以自动抓取。' };
          auth.markTest(companyId, key, true, '');
        } else {
          const why = v.error === 'cookie_invalid' ? 'Cookie 无效或已过期，请重新从浏览器复制'
            : v.error === 'verify_not_supported' ? '该平台暂不支持自动验证，凭证已保存但无法确认是否有效'
            : ('验证失败：' + v.error);
          verify = { ok: false, message: '已保存，但验证未通过：' + why };
          auth.markTest(companyId, key, false, why);
        }
      } catch (e) {
        verify = { ok: false, message: '已保存，但验证异常：' + ((e && e.message) || e) };
      }

      const row = auth.list(companyId)[key] || {};
      res.json({
        ok: true, saved: true, verify,
        connection: { connectorKey: key, mode: row.mode, status: row.status,
          credentialMasked: row.credentialMasked, accountLabel: row.accountLabel }
      });
    } catch (e) { fail(res, e); }
  });

  // 断开（管理员）
  app.delete('/api/connectors/auth/:key', authUser, auth.adminOnly, (req, res) => {
    try {
      auth.disconnect(auth.cid(req), String(req.params.key || '').trim());
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 连接器可执行动作清单：告诉用户「连接后能直接做什么」，不夸大 B/C 档能力。
  app.get('/api/connectors/actions', authUser, (req, res) => {
    const list = connectors.listConnectors().map(c => {
      let actions;
      if (c.key === 'social-email') {
        actions = [{ key: 'send_email', label: '直接发开发信', auto: true }];
      } else if (c.kind === 'trade') {
        actions = [{ key: 'open_order', label: '一键打开平台下单页', auto: false }];
      } else if (c.tier === 'C') {
        actions = [{ key: 'screen', label: 'Agent 辅助筛企业 / 出话术', auto: false }];
      } else {
        actions = [{ key: 'draft', label: 'Agent 出检索式与内容，人工发布', auto: false }];
      }
      return { key: c.key, name: c.name, actions };
    });
    res.json({ actions: list });
  });

  // 真实调用：邮件开发信（唯一有现成真 API 通道的连接器）。
  // 走 notify.sendEmailNotify（EMAIL_API_URL/KEY），未配置返回 demo 标记，绝不假报发送成功。
  app.post('/api/connectors/invoke/send-email', authUser, auth.adminOnly, async (req, res) => {
    const companyId = auth.cid(req);
    if (!auth.isConnected(companyId, 'social-email')) {
      return res.status(403).json({ error: 'not_connected', message: '请先连接「邮件开发信」' });
    }
    const b = req.body || {};
    const to = String(b.to || '').trim();
    const subject = String(b.subject || '').slice(0, 200);
    const text = String(b.text || '').slice(0, 4000);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'invalid_email' });
    if (!text) return res.status(400).json({ error: 'invalid_body' });
    try {
      const r = await notify.sendEmailNotify({ to, subject: subject || '海运业务咨询', text });
      res.json({ ok: !!r.ok, demo: !!r.demo, note: r.note || '', message: r.ok ? '已发送' : (r.note || '发送失败') });
    } catch (e) { res.status(502).json({ error: 'invoke_failed' }); }
  });

  // 连通测试（管理员）：凭证格式校验 + 记录结果。真实 API 调用由各平台调用时验证。
  // 2026-12-11 修复：link（快捷入口）模式本就没有凭证，旧实现拿空串去校验必然失败，
  // 界面上显示「连接异常」——这是误报。快捷入口是合法状态，不该被判失败。
  app.post('/api/connectors/auth/:key/test', authUser, auth.adminOnly, async (req, res) => {
    try {
      const key = String(req.params.key || '').trim();
      const companyId = auth.cid(req);
      if (!auth.isConnected(companyId, key)) {
        const e = new Error('未连接'); e.code = 'not_found'; e.status = 404; throw e;
      }
      const row = auth.list(companyId)[key] || {};
      const cred = auth.credential(companyId, key);
      // 快捷入口（link）：没有凭证是正常的，不算失败，但明确告知「不能自动抓取」。
      if (row.mode === 'link' || !String(cred || '').trim()) {
        auth.markTest(companyId, key, true, '');
        return res.json({
          ok: true,
          mode: row.mode || 'link',
          canFetch: false,
          message: '已记录快捷入口（可一键打开平台）。该模式不保存登录凭证，因此无法自动抓取内容；如需自动抓取，请改为「粘贴 Cookie 连接」。'
        });
      }
      // 2026-12-11：这里也改用真实登录校验，与「粘贴 Cookie」端点同口径，
      // 避免「格式对但 Cookie 已失效」被误报为通过。
      let v = { ok: false, error: '' };
      try {
        const socialFetch = require('./social-fetch');
        const platformKey = key.replace(/^social-/, '');
        const cred2 = socialFetch.parseCredential(cred);
        const lv = await socialFetch.verifyLogin(platformKey, cred2);
        v = lv.ok ? { ok: true, error: '', user: lv.user } : { ok: false, error: lv.error };
      } catch (e) {
        const f = auth.validateCredential('', cred);
        v = { ok: f.ok, error: f.error || '' };
      }
      auth.markTest(companyId, key, v.ok, v.error);
      res.json({
        ok: v.ok, mode: row.mode || 'assist', canFetch: v.ok,
        message: v.ok
          ? ('登录态有效' + (v.user ? '（' + v.user + '）' : '') + '，可以自动抓取')
          : (v.error === 'cookie_invalid' ? 'Cookie 无效或已过期，请重新复制'
            : v.error === 'verify_not_supported' ? '该平台暂不支持自动验证，凭证已保存'
            : ('验证失败：' + (v.error || '未知')))
      });
    } catch (e) { fail(res, e); }
  });
};
