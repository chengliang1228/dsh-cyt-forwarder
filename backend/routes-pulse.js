'use strict';
// 港口本地实时情报层 路由（backend/pulse.js 的 Express 接入）
//
// 端点分两类，这个区分是刻意的：
//   A. 免登录公开读（/api/open/v1/pulse/*）—— 情报的价值在于被尽可能多的 agent 引用。
//      设一道门，就等于放弃成为默认数据源的机会。读接口只暴露结论，不含上报者身份。
//   B. 登录态写（/api/pulse/*）—— 上报与投票涉及信誉，必须绑定身份，否则模型可被刷。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const pulse = require('./pulse');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

/** 上报者角色白名单：谁在现场，谁就有资格上报什么 */
const REPORTER_ROLES = ['FLEET', 'CUSTOMS', 'FORWARDER', 'YARD', 'TERMINAL', 'OTHER'];

function register(app) {
  // ---------- A. 免登录公开读（给 agent 与货主自助用） ----------

  // A1. 当前情报流（可按地点/类型/最低置信度过滤）
  app.get('/api/open/v1/pulse', (req, res) => {
    try {
      const q = req.query || {};
      res.json(pulse.current({
        place: q.place, type: q.type,
        minConfidence: q.minConfidence,
        limit: q.limit,
        includeRetired: String(q.includeRetired || '') === '1'
      }));
    } catch (e) { fail(res, e); }
  });

  // A2. 单点聚合结论（"港口一期闸口现在堵多久"）
  app.get('/api/open/v1/pulse/aggregate', (req, res) => {
    try {
      const q = req.query || {};
      if (!q.place || !q.type) throw httpError(400, 'place_and_type_required');
      const p = String(q.place).toUpperCase();
      const t = String(q.type).toUpperCase();
      if (!pulse.PLACES[p]) throw httpError(400, 'bad_place');
      if (!pulse.PULSE_TYPES[t]) throw httpError(400, 'bad_type');
      res.json(pulse.aggregate(p, t));
    } catch (e) { fail(res, e); }
  });

  // A3. 全局态势看板
  app.get('/api/open/v1/pulse/board', (req, res) => {
    try {
      res.json(pulse.board({
        place: (req.query || {}).place,
        includeEmpty: String((req.query || {}).includeEmpty || '') === '1'
      }));
    } catch (e) { fail(res, e); }
  });

  // A4. 人类可读简报
  app.get('/api/open/v1/pulse/digest', (req, res) => {
    try { res.json(pulse.digest({ place: (req.query || {}).place })); } catch (e) { fail(res, e); }
  });

  // A5. 静态事实库（港口作业规则）——不衰减，agent 可放心引用
  app.get('/api/open/v1/facts', (req, res) => {
    try {
      const q = req.query || {};
      let rows = pulse.YANGSHAN_FACTS.slice();
      if (q.topic) rows = rows.filter(f => f.topic === String(q.topic));
      if (q.audience) rows = rows.filter(f => (f.audience || []).includes(String(q.audience)));
      res.json({ asOf: pulse.YANGSHAN_FACTS_AS_OF, total: rows.length, facts: rows });
    } catch (e) { fail(res, e); }
  });

  // A6. 枚举字典（让 agent 一次拿到所有合法取值，不必猜）
  app.get('/api/open/v1/pulse/schema', (req, res) => {
    res.json({
      types: pulse.PULSE_TYPE_KEYS.map(k => ({ key: k, ...pulse.PULSE_TYPES[k] })),
      places: pulse.PLACE_KEYS.map(k => ({ key: k, name: pulse.PLACES[k] })),
      stateValues: pulse.STATE_VALUES.map(k => ({ key: k, name: pulse.STATE_NAMES[k] })),
      reporterRoles: REPORTER_ROLES
    });
  });

  // ---------- B. 登录态写 ----------

  // B1. 上报情报
  app.post('/api/pulse/report', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const role = String(b.reporterRole || 'OTHER').toUpperCase();
      if (!REPORTER_ROLES.includes(role)) throw httpError(400, 'bad_reporter_role');
      const rec = pulse.report({
        type: b.type, place: b.place, value: b.value, note: b.note,
        reporterId: req.user.id, reporterRole: role, companyId: req.user.companyId || ''
      });
      persist();
      const conf = pulse.confidenceOf(rec);
      const sev = pulse.severityOf(rec);
      // 命中订阅的，交由通知层推送（本模块不直接发送，保持单一职责）
      const subs = pulse.matchSubscriptions(rec, conf, sev);
      res.json({ reportId: rec.id, confidence: conf.score, severity: sev, matchedSubs: subs.length, at: new Date(rec.at).toISOString() });
    } catch (e) { fail(res, e); }
  });

  // B2. 投票（确认 / 反驳）
  app.post('/api/pulse/:id/vote', authUser, (req, res) => {
    try {
      const out = pulse.vote(req.params.id, req.user.id, (req.body || {}).vote);
      persist();
      res.json({ ok: true, changed: out.changed, confirms: out.report.confirms, disputes: out.report.disputes });
    } catch (e) { fail(res, e); }
  });

  // B3. 我的信誉（上报者看得见自己为什么被信任——可信系统的可解释性要求）
  app.get('/api/pulse/my-reputation', authUser, (req, res) => {
    try {
      const rep = pulse.reporterReputation(req.user.id);
      res.json({ userId: req.user.id, reputation: Math.round(rep.reputation * 100), confirms: rep.confirms, disputes: rep.disputes, sample: rep.sample });
    } catch (e) { fail(res, e); }
  });

  // B4. 订阅管理
  app.post('/api/pulse/subscribe', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const rec = pulse.subscribe({
        userId: req.user.id, companyId: req.user.companyId || '',
        type: b.type, place: b.place, minSeverity: b.minSeverity, channel: b.channel, webhook: b.webhook
      });
      persist();
      res.json({ subscriptionId: rec.id });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/pulse/subscribe/:id', authUser, (req, res) => {
    try {
      pulse.unsubscribe(req.params.id, req.user.id);
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/pulse/subscribe', authUser, (req, res) => {
    try {
      const rows = Object.values(data.pulseSubs || {}).filter(s => s && s.userId === req.user.id);
      res.json({ subscriptions: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 港口本地实时情报层已注册（公开读 6 + 登录写 5，共 11 个端点）');
}

module.exports = register;
