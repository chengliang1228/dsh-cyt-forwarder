// 账户级 API Key（连接器凭证）管理路由
// 设计基线：每个账号一个唯一 Key；明文仅在「生成/重生成」响应里出现一次，其余接口只回掩码或存在性。
// 本文件只管「查看 / 重生成 / 吊销 / 主账户代子账户重置」，哈希与比对逻辑在 auth.js。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;

// 重生成频率限制：每账号每小时至多 5 次（防误刷导致自己锁死在外）
const REGEN_WINDOW_MS = 60 * 60 * 1000;
const REGEN_MAX = 5;
const regenHits = Object.create(null); // userId -> [ts,...]

function regenAllowed(userId) {
  const now = Date.now();
  const arr = (regenHits[userId] || []).filter(t => now - t < REGEN_WINDOW_MS);
  regenHits[userId] = arr;
  if (arr.length >= REGEN_MAX) return false;
  arr.push(now);
  return true;
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {

  // ---------- 当前账号自助：查看掩码 ----------
  app.get('/api/account/api-key', authUser, (req, res) => {
    try {
      res.json({ exists: !!req.user.apiKeyHash, masked: req.user.apiKeyMasked || '' });
    } catch (e) { fail(res, e); }
  });

  // ---------- 当前账号自助：重生成（返回明文一次） ----------
  app.post('/api/account/api-key/regenerate', authUser, (req, res) => {
    try {
      if (!regenAllowed(req.user.id)) {
        throw httpError(429, 'rate_limited', { reason: 'regenerate_too_frequent', retryAfter: Math.ceil(REGEN_WINDOW_MS / 1000) });
      }
      const raw = auth.assignApiKey(req.user);
      persist();
      logOp(req.user, { action: 'GENERATE', entity: 'API_KEY', entityId: req.user.id, summary: '重置当前账号 API Key（连接器凭证）' });
      persist();
      res.json({ apiKey: raw, masked: req.user.apiKeyMasked });
    } catch (e) { fail(res, e); }
  });

  // ---------- 当前账号自助：吊销 ----------
  app.delete('/api/account/api-key', authUser, (req, res) => {
    try {
      auth.revokeApiKey(req.user);
      persist();
      logOp(req.user, { action: 'REVOKE', entity: 'API_KEY', entityId: req.user.id, summary: '吊销当前账号 API Key' });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 主账户代子账户重置（返回明文一次） ----------
  app.post('/api/accounts/subs/:id/api-key/regenerate', authUser, requireMain, (req, res) => {
    try {
      const u = data.users[req.params.id];
      if (!u || u.deleted || u.companyId !== req.user.companyId || u.isMain) throw httpError(404, 'not_found');
      if (!regenAllowed(u.id)) {
        throw httpError(429, 'rate_limited', { reason: 'regenerate_too_frequent', retryAfter: Math.ceil(REGEN_WINDOW_MS / 1000) });
      }
      const raw = auth.assignApiKey(u);
      persist();
      logOp(req.user, { action: 'GENERATE', entity: 'API_KEY', entityId: u.id, summary: '主账户重置子账户 ' + (u.phone || u.id) + ' 的 API Key' });
      persist();
      res.json({ apiKey: raw, masked: u.apiKeyMasked });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 账户 API Key 管理路由已注册（查看/重生成/吊销 + 主账户代子账户重置）');
}

module.exports = register;
