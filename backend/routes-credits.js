'use strict';
// routes-credits.js — 积分余额 / 明细 / 积分包购买 / 管理端汇总（2026-11-30）
const { data, persist, newId } = require('./store');
const { authUser, requireNonPlatformOwner } = require('./auth');
const credits = require('./ai-credits');
const ledger = require('./ai-ledger');
const aiClient = require('./ai-client');
const gateway = require('./payment-gateway');

function cid(req) { return (req.user && req.user.companyId) || ''; }

/** 平台身份闸门：不用 requirePlatformOperator（其 role==='ADMIN' 会被租户提权绕过）。
 *  只认平台手机号白名单 或 平台自有公司主账户，与 isCreditsUnlimited 同口径。 */
function requireAiPlatform(req, res, next) {
  if (credits.isPlatformPhone(req.user)) return next();
  if (req.user && req.user.isOwner === true && req.user.isMain === true) return next();
  return res.status(403).json({ error: 'platform_only' });
}

/** 对外错误：只回白名单业务错误码的 message，内部异常（persist_failed 含绝对路径等）一律脱敏 */
const SAFE_MESSAGE_CODES = new Set([
  'invalid_channel', 'invalid_package', 'invalid_credits', 'not_found', 'forbidden',
  'credits_exceeded', 'order_expired', 'company_required'
]);
function fail(res, e) {
  const code = (e && e.code) || 'bad_request';
  const body = {
    error: code,
    message: SAFE_MESSAGE_CODES.has(code) ? (e && e.message) : undefined,
    available: e && e.available, need: e && e.need
  };
  res.status((e && e.status) || 400).json(body);
}

module.exports = function register(app) {
  // 余额与套餐赠送
  app.get('/api/ai/credits', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      res.json({
        view: ledger.view(cid),
        unlimited: credits.isCreditsUnlimited(req.user),
        config: { configured: aiClient.configured(), fingerprint: aiClient.keyFingerprint() },
        packs: credits.CREDIT_PACKS,
        pricePerCreditCents: credits.CREDIT_PRICE_CENTS_PER,
        // 固定档位价格表 + 当前是否高峰：前端生成框右下角角标据此显示「本次消耗 N 积分」，
        // 与后端扣费同一权威来源，不会出现「标 3 扣 6」。
        pricing: { fixed: credits.FIXED_PRICE, peakNow: credits.isPeak(Date.now()) },
        channels: gateway.CHANNELS,
        channelNames: gateway.CHANNEL_NAMES
      });
    } catch (e) { fail(res, e); }
  });

  // 明细（本人公司）
  app.get('/api/ai/credits/ledger', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const rows = Object.values(data.aiCreditLedger || {})
        // 冻结/释放是内部在途标记（delta=0），不进用户流水，否则账面看着吵闹
        .filter(r => r && r.companyId === cid && Number(r.delta) !== 0)
        .sort((a, b) => b.at - a.at).slice(0, 200)
        .map(r => ({ id: r.id, delta: r.delta, reason: r.reason, at: r.at, detail: r.detail || {} }));
      res.json({ rows, total: (ledger.view(cid).used || 0) });
    } catch (e) { fail(res, e); }
  });

  // 用量明细（本人公司）
  app.get('/api/ai/credits/usage', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const all = Object.values(data.aiUsage || {}).filter(r => r && r.companyId === cid);
      const rows = all
        .sort((a, b) => b.at - a.at).slice(0, 200)
        .map(r => ({
          id: r.id, at: r.at, model: r.model, peak: r.peak, purpose: r.purpose,
          jobId: r.jobId || '', tokens: r.tokens, costYuan: r.costYuan, credits: r.credits,
          breakdown: r.breakdown || {}   // 缓存命中监控：分项成本（前端不算钱，只展示命中率）
        }));
      // 全量统计（不只前 200 条）：缓存命中率是核心指标，命中率骤降说明提示词前缀被破坏
      res.json({
        rows, totalCredits: rows.reduce((s, r) => s + (r.credits || 0), 0),
        cacheStats: credits.cacheStats(all.map(r => ({
          tokens: r.tokens, model: r.model, breakdown: r.breakdown
        })))
      });
    } catch (e) { fail(res, e); }
  });

  // 积分包下单（复用支付网关）；平台自有公司不充值，普通账号须关联公司否则买了也无处入账
  app.post('/api/ai/credits/orders', authUser, requireNonPlatformOwner, (req, res) => {
    try {
      if (!cid(req)) throw Object.assign(new Error('company_required'), { code: 'company_required', status: 403 });
      const b = req.body || {};
      const channel = String(b.channel || '').trim();
      if (gateway.CHANNELS.indexOf(channel) < 0) throw Object.assign(new Error('invalid_channel'), { code: 'invalid_channel' });
      const packageId = String(b.packageId || '').trim();
      let amount, n;
      if (packageId) {
        const pack = credits.CREDIT_PACKS[packageId];
        if (!pack) throw Object.assign(new Error('invalid_package'), { code: 'invalid_package' });
        amount = pack.credits; n = pack.priceCents;
      } else {
        n = Number(b.credits);
        if (!Number.isInteger(n) || n < credits.CREDIT_PACK_MIN || n > credits.CREDIT_PACK_MAX) {
          throw Object.assign(new Error('invalid_credits'), { code: 'invalid_credits' });
        }
        amount = n; n = Math.round(n * credits.CREDIT_PRICE_CENTS_PER);
      }
      const id = newId('aip');
      const order = {
        id, orderNo: 'CYT-AI-' + String(Date.now()).slice(-8) + '-' + id.slice(-4),
        companyId: cid(req), userId: req.user.id,
        type: 'CREDIT', credits: amount, packageId: packageId || '',
        amountCents: n, channel, status: 'PENDING_PAY',
        title: 'AI 积分包 · ' + amount.toLocaleString() + ' 积分',
        createdAt: Date.now(), expiresAt: Date.now() + 30 * 60 * 1000
      };
      if (!data.aiCreditPacks) data.aiCreditPacks = {};
      data.aiCreditPacks[id] = order;
      const charge = gateway.createCharge({ order, channel });
      order.charge = charge;
      persist();
      res.json({ ok: true, order: Object.assign({}, order, { charge: undefined }), charge });
    } catch (e) { fail(res, e); }
  });

  // 支付确认（成功后入账）
  app.post('/api/ai/credits/orders/:id/confirm', authUser, (req, res) => {
    try {
      const order = (data.aiCreditPacks || {})[req.params.id];
      if (!order) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      // 越权防护：只能确认本人公司的订单（与项目其他写端点的公司隔离口径一致）
      if (order.companyId !== cid(req)) throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
      if (order.status === 'PAID') return res.json({ ok: true, alreadyPaid: true, order });
      if (order.expiresAt && order.expiresAt <= Date.now()) { order.status = 'EXPIRED'; persist(); throw Object.assign(new Error('order_expired'), { code: 'order_expired', status: 409 }); }
      const charge = gateway.confirmCharge({ order, channel: order.channel, payload: req.body || {} });
      if (!charge.paid) return res.status(402).json({ error: 'payment_not_confirmed', reason: charge.reason, demo: !!charge.demo });
      order.status = 'PAID'; order.paidAt = Date.now(); order.demo = !!charge.demo; order.transactionId = charge.transactionId || '';
      ledger.addPurchased(order.companyId, order.credits, order.userId, order.packageId || 'CUSTOM');
      persist();
      res.json({ ok: true, order, view: ledger.view(order.companyId) });
    } catch (e) { fail(res, e); }
  });

  // 订单列表
  app.get('/api/ai/credits/orders', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const rows = Object.values(data.aiCreditPacks || {})
        .filter(o => o && o.companyId === cid)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(o => Object.assign({}, o, { charge: undefined }));
      res.json({ rows });
    } catch (e) { fail(res, e); }
  });

  // 平台管理端：跨公司汇总（严格平台身份闸门，租户自提 ADMIN 不得越过）
  app.get('/api/ai/credits/admin/overview', authUser, requireAiPlatform, (req, res) => {
    try {
      const accounts = Object.values(data.aiCreditAccounts || {});
      const summary = accounts.map(a => ({
        companyId: a.companyId,
        companyName: ((data.companies || {})[a.companyId] || {}).name || '',
        balance: a.balance, granted: a.granted, purchased: a.purchased, used: a.used, plan: a.grantPlan
      })).sort((x, y) => y.used - x.used);
      const totalUsed = summary.reduce((s, r) => s + r.used, 0);
      res.json({ summary, totalUsed, totalCompanies: summary.length });
    } catch (e) { fail(res, e); }
  });
};
