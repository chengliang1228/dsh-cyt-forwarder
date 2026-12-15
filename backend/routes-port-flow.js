// 端点组：港口差异化流程（site-spec-port-flow.md §7，A1–A8 共 8 个端点）
// 由 server.js 末尾 require("./routes-port-flow")(app) 注入（紧跟 routes-incoterm.js）。
// 范式照 routes-masters.js：本地 fail / authUser / adminOnly / notify.requireModule / logOp。
// 约束：公开接口 A3 逐字段白名单构造，禁止整体 Object.assign；任何密钥/内部备注不得进公开响应。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, adminOnly } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const pf = require('./port-flow');

const DISCLAIMER = '「以上为作业排程建议，以船公司订舱确认与码头公告为准。」';
const BUILTIN_CODES = Object.keys(pf.BUILTIN_PORT_FLOW_RULES);

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function codeOf(v) { return str(v, 10).toUpperCase(); }
function validCode(c) { return /^[A-Z]{5}$/.test(c); }
function flagOf(v) {
  if (v === true) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'true';
}
function rules() { if (!data.portFlowRules) data.portFlowRules = {}; return data.portFlowRules; }

/** 规则视图：内置港口展示合并后的生效值；落库记录的 builtIn 恒 false（§7.5） */
function ruleView(code) {
  const stored = rules()[code];
  const builtin = !!pf.BUILTIN_PORT_FLOW_RULES[code];
  const active = stored && !stored.deleted ? stored : null;
  const r = pf.resolvePortFlow(code);
  const base = active || (builtin ? pf.BUILTIN_PORT_FLOW_RULES[code] : {});
  return {
    portCode: code,
    name: base.name || r.name || code,
    aliases: Array.isArray(base.aliases) ? base.aliases.slice() : [],
    builtIn: builtin,
    source: active ? (builtin ? 'override' : (active.source || 'custom')) : (builtin ? 'builtin' : 'custom'),
    configurable: active ? active.configurable !== false : (base.configurable !== false),
    enabled: active ? active.enabled !== false : (base.enabled !== false),
    version: active && Number.isInteger(active.version) ? active.version : (base.version || 1),
    stepOps: r.stepOps || {},
    baseOverrides: r.baseOverrides || {},
    docs: { required: (r.docs && r.docs.required || []).slice(), conditional: (r.docs && r.docs.conditional || []).slice() },
    timeAnchors: Object.assign({}, r.timeAnchors || {}),
    siteTips: (r.siteTips || []).slice(),
    publicSummary: r.publicSummary || '',
    internalNote: active ? (active.internalNote || '') : '',
    deleted: !!(stored && stored.deleted),
    updatedAt: active ? (active.updatedAt || 0) : 0,
    updatedBy: active ? (active.updatedBy || '') : ''
  };
}

function register(app) {
  // A1 GET /api/port-flow/rules —— 列表（masters 模块权限 + 管理员）。
  // ruleView 输出 internalNote/updatedBy 内部字段，非管理员一律拒绝（比脱敏更彻底的越权防护）。
  app.get('/api/port-flow/rules', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const includeDeleted = String(req.query.includeDeleted || '') === '1';
      const qc = codeOf(req.query.portCode || '');
      const codes = BUILTIN_CODES.slice();
      Object.keys(rules()).forEach(c => { if (codes.indexOf(c) < 0) codes.push(c); });
      const list = codes.filter(c => includeDeleted || !(rules()[c] && rules()[c].deleted))
        .filter(c => !qc || c === qc)
        .map(ruleView);
      res.json({ ok: true, rules: list, total: list.length, builtinCodes: BUILTIN_CODES.slice() });
    } catch (e) { fail(res, e); }
  });

  // A2 GET /api/port-flow/resolve —— 建单/询价实时解析预览（orders 模块权限）
  app.get('/api/port-flow/resolve', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const portCode = codeOf(req.query.portCode || '');
      const originPortText = str(req.query.originPortText, 120);
      if (portCode && !validCode(portCode)) throw httpError(400, 'invalid_port_code');
      if (!portCode && !originPortText) throw httpError(400, 'missing_port_code');
      const profile = pf.composeFlow({
        portCode: portCode || null,
        originPortText: originPortText || portCode,
        tradeTerm: str(req.query.tradeTerm, 10) || 'FOB',
        flags: {
          needTruck: flagOf(req.query.needTruck),
          needCustoms: flagOf(req.query.needCustoms),
          needInsurance: flagOf(req.query.needInsurance)
        }
      });
      res.json({ ok: true, profile, diffFromDefault: profile.diffFromDefault });
    } catch (e) { fail(res, e); }
  });

  // A3 GET /api/open/v1/port-flow —— 公开只读，逐字段白名单（禁止泄露 internalNote/updatedBy/金额）
  app.get('/api/open/v1/port-flow', (req, res) => {
    try {
      const qc = codeOf(req.query.portCode || '');
      if (qc && !validCode(qc)) throw httpError(400, 'invalid_port_code');
      let codes = BUILTIN_CODES.slice();
      Object.keys(rules()).forEach(c => {
        const r = rules()[c];
        if (r && !r.deleted && r.enabled !== false && codes.indexOf(c) < 0) codes.push(c);
      });
      if (qc) codes = codes.filter(c => c === qc);
      const ports = codes.map(c => {
        const p = pf.composeFlow({ portCode: c, tradeTerm: 'FOB', flags: {}, now: Date.now() });
        // ↓ 显式白名单对象：不展开 rule / profile，任何内部字段都进不来
        return {
          portCode: c,
          name: p.portName,
          steps: p.steps.map(s => ({ key: s.key, title: s.title, toRole: s.toRole })),
          docs: { required: p.docs.required.slice(), conditional: p.docs.conditional.slice() },
          anchors: {
            bookingLeadDays: p.timeAnchors.bookingLeadDays,
            siCutoffH: p.timeAnchors.siCutoffH,
            vgmCutoffH: p.timeAnchors.vgmCutoffH,
            gateCutoffH: p.timeAnchors.gateCutoffH,
            cyCutoffH: p.timeAnchors.cyCutoffH,
            gateApptLeadH: p.timeAnchors.gateApptLeadH,
            bargeLeadH: p.timeAnchors.bargeLeadH
          },
          tips: p.siteTips.slice(),
          summary: p.publicSummary
        };
      });
      res.json({ asOf: new Date().toISOString(), disclaimer: DISCLAIMER, ports, total: ports.length });
    } catch (e) { fail(res, e); }
  });

  // A4 POST /api/port-flow/rules —— 新增（管理员，保存即生效，无审批流）
  app.post('/api/port-flow/rules', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const v = pf.validateRuleInput(b, { partial: false });
      if (rules()[v.portCode] && !rules()[v.portCode].deleted) throw httpError(409, 'duplicate_port_rule');
      const builtin = !!pf.BUILTIN_PORT_FLOW_RULES[v.portCode];
      const now = Date.now();
      const rec = {
        portCode: v.portCode, name: v.name, aliases: v.aliases,
        builtIn: false, source: builtin ? 'override' : 'custom', configurable: v.configurable,
        enabled: v.enabled, version: 1,
        stepOps: v.stepOps, baseOverrides: v.baseOverrides, docs: v.docs,
        timeAnchors: v.timeAnchors, siteTips: v.siteTips, publicSummary: v.publicSummary,
        internalNote: v.internalNote || '', deleted: false,
        createdAt: now, updatedAt: now, updatedBy: req.user.id
      };
      rules()[v.portCode] = rec;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'PORT_FLOW_RULE', entityId: v.portCode,
        summary: '新建港口流程规则 ' + v.name + '（' + v.portCode + '）',
        detail: { portCode: v.portCode, source: rec.source }
      });
      persist();
      res.status(201).json({ ok: true, rule: ruleView(v.portCode) });
    } catch (e) { fail(res, e); }
  });

  // A5 PUT /api/port-flow/rules/:portCode —— 编辑（version 乐观锁）
  app.put('/api/port-flow/rules/:portCode', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const code = codeOf(req.params.portCode);
      if (!validCode(code)) throw httpError(400, 'invalid_port_code');
      const builtin = !!pf.BUILTIN_PORT_FLOW_RULES[code];
      const found = rules()[code];
      const cur = found && !found.deleted ? found : null;
      // 内置港口尚无覆盖记录时也允许 PUT：把内置值当作当前版本，保存后升版并落库为 override
      if (!cur && !builtin) throw httpError(404, 'rule_not_found');
      const b = req.body || {};
      if (b.portCode !== undefined && codeOf(b.portCode) !== code) throw httpError(400, 'invalid_port_code');
      const currentVersion = cur ? cur.version : pf.BUILTIN_PORT_FLOW_RULES[code].version;
      if (!Number.isInteger(b.version) || b.version !== currentVersion) throw httpError(409, 'version_conflict');
      const merged = Object.assign({}, cur || pf.BUILTIN_PORT_FLOW_RULES[code]);
      ['name', 'aliases', 'enabled', 'configurable', 'stepOps', 'baseOverrides', 'docs',
        'timeAnchors', 'siteTips', 'publicSummary', 'internalNote'].forEach(k => {
        if (b[k] !== undefined) merged[k] = b[k];
      });
      const v = pf.validateRuleInput(merged, { partial: false });
      const rec = cur || Object.assign({}, merged, { createdAt: Date.now() });
      Object.assign(rec, v);
      rec.portCode = code;
      rec.builtIn = false;
      rec.source = builtin ? 'override' : 'custom';
      rec.configurable = true; // 自定义规则恒 true（§7.3）
      rec.deleted = false;
      rec.version = b.version + 1;
      rec.updatedAt = Date.now();
      rec.updatedBy = req.user.id;
      rules()[code] = rec;
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'PORT_FLOW_RULE', entityId: code,
        summary: '修改港口流程规则 ' + rec.name + '（' + code + '）→ v' + rec.version,
        detail: { portCode: code, version: rec.version }
      });
      persist();
      res.json({ ok: true, rule: ruleView(code) });
    } catch (e) { fail(res, e); }
  });

  // A6 DELETE /api/port-flow/rules/:portCode —— 内置=恢复默认；自定义=软删
  app.delete('/api/port-flow/rules/:portCode', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const code = codeOf(req.params.portCode);
      if (!validCode(code)) throw httpError(400, 'invalid_port_code');
      const cur = rules()[code];
      if (!cur || cur.deleted) throw httpError(404, 'rule_not_found');
      const builtin = !!pf.BUILTIN_PORT_FLOW_RULES[code];
      let restored;
      if (builtin) { delete rules()[code]; restored = 'builtin'; }
      else { cur.deleted = true; cur.updatedAt = Date.now(); restored = 'deleted'; }
      persist();
      logOp(req.user, {
        action: 'DELETE', entity: 'PORT_FLOW_RULE', entityId: code,
        summary: builtin ? '恢复内置港口流程默认 ' + code : '删除自定义港口流程规则 ' + code,
        detail: { portCode: code, restored }
      });
      persist();
      res.json({ ok: true, restored, portCode: code });
    } catch (e) { fail(res, e); }
  });

  // A7 POST /api/port-flow/snapshot —— 显式固化港口流程快照（orders 模块权限 + 项目成员）
  app.post('/api/port-flow/snapshot', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const b = req.body || {};
      const pid = str(b.pid, 40);
      if (!pid) throw httpError(400, 'missing_fields');
      const p = data.projects[pid];
      if (!p || p.deleted) throw httpError(404, 'project_not_found');
      if (!notify.canAccessProject(req.user, pid)) throw httpError(403, 'forbidden');
      const explicit = codeOf(b.portCode || '');
      if (explicit && !validCode(explicit)) throw httpError(400, 'invalid_port_code');
      const originPortText = str(b.originPortText || explicit || (data.shipments[pid] || {}).origin, 120);
      const term = str(b.tradeTerm || p.tradeTerm, 10) || 'FOB';
      const flags = {
        needTruck: flagOf(b.needTruck), needCustoms: flagOf(b.needCustoms), needInsurance: flagOf(b.needInsurance)
      };
      const code = pf.resolvePortCode(explicit || originPortText);
      const now = Date.now();
      let profile;
      if (code) {
        profile = pf.reconcilePortSteps(pid, { portCode: code, originPortText, tradeTerm: term, flags, now });
      } else {
        // 未知港口：不建任何港口步，但仍落 fallback 快照供详情提示「未识别港口」。
        // A7 孤儿步修复：同时清空既存 source:'port' 步，保证 profile 与 data.steps 一致，
        // 前端时间轴不再渲染上一次识别出的旧港口步。
        pf.clearPortSteps(pid, now);
        profile = pf.composeFlow({ originPortText, tradeTerm: term, flags, now });
        const ship = data.shipments[pid] || { projectId: pid, updatedAt: now };
        ship.portFlowProfile = profile;
        ship.updatedAt = now;
        data.shipments[pid] = ship;
        persist();
      }
      logOp(req.user, {
        action: 'UPDATE', entity: 'SHIPMENT', entityId: pid, projectId: pid,
        summary: '固化港口流程快照 ' + (profile.portCode || '未识别港口') + '（' + profile.steps.length + ' 步）',
        detail: { portCode: profile.portCode, fallback: profile.fallback }
      });
      persist();
      if (global.__broadcast) global.__broadcast(pid, { type: 'changed', projectId: pid, at: now });
      res.json({ ok: true, profile });
    } catch (e) { fail(res, e); }
  });

  // A8 GET /api/port-flow/usage —— 规则变更影响面（只读计数，不触发任何改写）
  app.get('/api/port-flow/usage', authUser, notify.requireModule('masters'), (req, res) => {
    try {
      const code = codeOf(req.query.portCode || '');
      if (!code) throw httpError(400, 'missing_port_code');
      if (!validCode(code)) throw httpError(400, 'invalid_port_code');
      const snapshotCount = Object.values(data.shipments || {}).filter(s =>
        !s.deleted && s.portFlowProfile && s.portFlowProfile.portCode === code).length;
      res.json({ ok: true, portCode: code, snapshotCount, asOf: Date.now() });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 港口差异化流程路由已注册（A1–A8，共 8 个端点）');
}

module.exports = register;
module.exports.resolvePortFlow = pf.resolvePortFlow;
module.exports.resolvePortCode = pf.resolvePortCode;
module.exports.composeFlow = pf.composeFlow;
