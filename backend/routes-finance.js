// 端点组 D/E/F/G/H/I（site-spec 6.1 #16-34）：账单 / 发票 / 核销 / 汇率 / 财务汇总 / 导出
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, isTruePlatformAdmin } = auth;
const fin = require('./fin');
const trash = require('./trash');
const exportXml = require('./export-xml');
const xlsx = require('./xlsx-lite');
const notify = require('./notify');
const { httpError, logOp, visibleProjectIds, parsePage, validDate, dayOf, fmtDateTime } = notify;

// ---------- 通用 ----------
// 鉴权中间件：与 server.js 的 authUser 同逻辑（authUser 未从 server.js 导出，
// 按 contract-routes.js 既有模式本地复用，避免改动 server.js 主体）。
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function isMember(userId, projectId) {
  return Object.values(data.members).some(m => m.userId === userId && m.projectId === projectId && !m.deleted);
}
/** 项目守卫：项目不存在/已删 → 404；非成员 → 403 */
function memberGuard(req, res, pid) {
  const p = data.projects[pid];
  if (!p || p.deleted) { res.status(404).json({ error: 'not found' }); return null; }
  if (!notify.canAccessProject(req.user, pid)) { res.status(403).json({ error: 'forbidden' }); return null; }
  return p;
}
function reqOrigin(req) {
  return req.headers.origin || (req.protocol + '://' + req.get('host'));
}
/** 从账单取项目并做成员校验 */
function billGuard(req, res, bid) {
  const bill = data.bills[bid];
  if (!bill || bill.deleted) { res.status(404).json({ error: 'not found' }); return null; }
  const p = memberGuard(req, res, bill.projectId);
  if (!p) return null;
  return bill;
}
function exportCtx(req, project) {
  const owner = data.users[project.ownerId] || {};
  // 公司信息统一走企业资料收敛点（本人 → 主账户），避免子账户/旧注册名导致账单类导出本方名为空或过时
  const profile = auth.resolveCompanyProfile(owner) || {};
  return {
    companyName: profile.companyName || '',
    companyCode: profile.companyCode || '',
    companyAddr: profile.companyAddr || '',
    companyPhone: profile.companyPhone || '',
    companyContact: profile.companyContact || '',
    exporterName: req.user.name || '',
    exportedAt: fmtDateTime(Date.now())
  };
}

module.exports = function register(app) {

  // ================= D 组：账单 =================

  // 16. GET /api/bills —— 按数据范围先过滤可见项目，再按 query 过滤；updatedAt 倒序
  app.get('/api/bills', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const q = req.query || {};
      if (q.direction !== undefined && q.direction !== '' && fin.DIRECTIONS.indexOf(q.direction) < 0) {
        throw httpError(400, 'invalid_direction');
      }
      if (q.status !== undefined && q.status !== '' &&
          ['UNINVOICED', 'INVOICED', 'WRITEOFF'].indexOf(q.status) < 0) {
        throw httpError(400, 'invalid_status');
      }
      if (q.from !== undefined && q.from !== '' && !validDate(q.from)) throw httpError(400, 'invalid_date');
      if (q.to !== undefined && q.to !== '' && !validDate(q.to)) throw httpError(400, 'invalid_date');

      const vis = visibleProjectIds(req.user);
      let bills = Object.values(data.bills).filter(b => b && !b.deleted);
      if (vis) bills = bills.filter(b => vis.has(b.projectId));
      if (q.projectId) bills = bills.filter(b => b.projectId === q.projectId);
      if (q.direction) bills = bills.filter(b => b.direction === q.direction);
      if (q.status) bills = bills.filter(b => b.status === q.status);
      if (q.currency) bills = bills.filter(b => b.currency === String(q.currency).toUpperCase());
      if (q.keyword) {
        const kw = String(q.keyword).toLowerCase();
        bills = bills.filter(b =>
          String(b.billNo || '').toLowerCase().indexOf(kw) >= 0 ||
          String(b.partyName || '').toLowerCase().indexOf(kw) >= 0);
      }
      if (q.from) bills = bills.filter(b => dayOf(b.createdAt) >= q.from);
      if (q.to) bills = bills.filter(b => dayOf(b.createdAt) <= q.to);
      bills.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

      const { page, pageSize } = parsePage(q);
      const total = bills.length;
      res.json({ bills: bills.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  // 17. POST /api/bills —— 手工建单
  app.post('/api/bills', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const b = req.body || {};
      if (!b.projectId) throw httpError(404, 'not found');
      if (!memberGuard(req, res, b.projectId)) return;
      const bill = fin.createBillManual(b.projectId, b, req.user, reqOrigin(req));
      res.json({ bill });
    } catch (e) { fail(res, e); }
  });

  // 18. POST /api/projects/:pid/bills/generate —— 从报价生成
  app.post('/api/projects/:pid/bills/generate', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      if (!memberGuard(req, res, req.params.pid)) return;
      const bill = fin.createBillFromQuotes(req.params.pid, req.body || {}, req.user, reqOrigin(req));
      res.json({ bill });
    } catch (e) { fail(res, e); }
  });

  // 19. GET /api/bills/:bid —— 账单 + 发票 + 核销（后两者不含 deleted）
  app.get('/api/bills/:bid', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      res.json({
        bill,
        invoices: fin.invoicesOfBill(bill.id),
        writeOffs: fin.writeOffsOfBill(bill.id)
      });
    } catch (e) { fail(res, e); }
  });

  // 20. PUT /api/bills/:bid —— 改单
  app.put('/api/bills/:bid', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      if (!isTruePlatformAdmin(req.user) && bill.createdBy !== req.user.id) return res.status(403).json({ error: 'forbidden' });
      const updated = fin.updateBill(bill.id, req.body || {}, req.user);
      res.json({ bill: updated });
    } catch (e) { fail(res, e); }
  });

  // 21. POST /api/bills/:bid/invoices —— 录入发票
  app.post('/api/bills/:bid/invoices', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      const r = fin.addInvoice(bill.id, req.body || {}, req.user, reqOrigin(req));
      res.json({ invoice: r.invoice, bill: r.bill });
    } catch (e) { fail(res, e); }
  });

  // 22. POST /api/bills/:bid/writeoffs —— 登记核销
  app.post('/api/bills/:bid/writeoffs', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      const r = fin.addWriteOff(bill.id, req.body || {}, req.user, reqOrigin(req));
      res.json({ writeOff: r.writeOff, bill: r.bill });
    } catch (e) { fail(res, e); }
  });

  // 23. GET /api/bills/:bid/export?tpl=DEBIT_NOTE|BILL_DETAIL
  app.get('/api/bills/:bid/export', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      const tpl = String(req.query.tpl || '');
      if (tpl !== 'DEBIT_NOTE' && tpl !== 'BILL_DETAIL') throw httpError(400, 'tpl_invalid');
      const project = data.projects[bill.projectId];
      const ctx = exportCtx(req, project);
      const xml = tpl === 'DEBIT_NOTE'
        ? exportXml.buildDebitNoteXml(bill, project, ctx)
        : exportXml.buildBillDetailXml(bill, project, ctx);
      const fname = bill.billNo + '_' + tpl;
      logOp(req.user, {
        action: 'EXPORT', entity: 'BILL', entityId: bill.id, projectId: bill.projectId,
        summary: '导出单证 ' + bill.billNo + '（' + tpl + '）',
        detail: { billNo: bill.billNo, tpl }
      });
      persist();
      // 真·xlsx（原 HTML 伪装 .xls 会被 Excel/WPS 判格式不匹配）
      xlsx.sendXlsx(res, xlsx.toXlsx(xml, tpl === 'DEBIT_NOTE' ? 'DebitNote' : '账单明细'), fname);
    } catch (e) { fail(res, e); }
  });

  // 24. DELETE /api/bills/:bid —— 软删（status≠UNINVOICED 或已有发票/核销 → bill_locked）
  app.delete('/api/bills/:bid', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const bill = billGuard(req, res, req.params.bid);
      if (!bill) return;
      if (!isTruePlatformAdmin(req.user) && bill.createdBy !== req.user.id) return res.status(403).json({ error: 'forbidden' });
      const r = fin.deleteBill(bill.id, req.user);
      trash.mark('bill', bill.id, req.user, { projectId: bill.projectId });
      persist();
      res.json(r);
    } catch (e) { fail(res, e); }
  });

  // ================= E 组：发票 =================

  // 25. GET /api/invoices —— 按数据范围过滤；issuedAt 倒序
  app.get('/api/invoices', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const q = req.query || {};
      if (q.from !== undefined && q.from !== '' && !validDate(q.from)) throw httpError(400, 'invalid_date');
      if (q.to !== undefined && q.to !== '' && !validDate(q.to)) throw httpError(400, 'invalid_date');
      const vis = visibleProjectIds(req.user);
      let list = Object.values(data.invoices).filter(i => i && !i.deleted);
      if (vis) list = list.filter(i => vis.has(i.projectId));
      if (q.projectId) list = list.filter(i => i.projectId === q.projectId);
      if (q.billId) list = list.filter(i => i.billId === q.billId);
      if (q.keyword) {
        const kw = String(q.keyword).toLowerCase();
        list = list.filter(i =>
          String(i.invoiceNo || '').toLowerCase().indexOf(kw) >= 0 ||
          String(i.title || '').toLowerCase().indexOf(kw) >= 0 ||
          String(i.taxNo || '').toLowerCase().indexOf(kw) >= 0);
      }
      if (q.from) list = list.filter(i => String(i.issuedAt || '') >= q.from);
      if (q.to) list = list.filter(i => String(i.issuedAt || '') <= q.to);
      list.sort((a, b) => {
        const d = String(b.issuedAt || '').localeCompare(String(a.issuedAt || ''));
        return d !== 0 ? d : (b.createdAt || 0) - (a.createdAt || 0);
      });
      const { page, pageSize } = parsePage(q);
      const total = list.length;
      res.json({ invoices: list.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  // 26. DELETE /api/invoices/:iid —— 软删 + 回退账单状态
  app.delete('/api/invoices/:iid', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const invoice = data.invoices[req.params.iid];
      if (!invoice || invoice.deleted) throw httpError(404, 'not found');
      const bill = data.bills[invoice.billId];
      if (!bill || bill.deleted) throw httpError(404, 'not found');
      if (!memberGuard(req, res, bill.projectId)) return;
      if (!isTruePlatformAdmin(req.user) && invoice.createdBy !== req.user.id) return res.status(403).json({ error: 'forbidden' });
      const r = fin.deleteInvoice(invoice.id, req.user);
      trash.mark('invoice', invoice.id, req.user, { projectId: invoice.projectId || (bill && bill.projectId) });
      persist();
      res.json({ bill: r.bill });
    } catch (e) { fail(res, e); }
  });

  // ================= F 组：核销 =================

  // 27. GET /api/writeoffs —— 按数据范围过滤；settledAt 倒序
  app.get('/api/writeoffs', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const q = req.query || {};
      const vis = visibleProjectIds(req.user);
      let list = Object.values(data.writeOffs).filter(w => w && !w.deleted);
      if (vis) list = list.filter(w => vis.has(w.projectId));
      if (q.dateFrom && !validDate(q.dateFrom)) throw httpError(400, 'invalid_date');
      if (q.dateTo && !validDate(q.dateTo)) throw httpError(400, 'invalid_date');
      if (q.projectId) list = list.filter(w => w.projectId === q.projectId);
      if (q.billId) list = list.filter(w => w.billId === q.billId);
      if (q.type) list = list.filter(w => w.type === q.type); // RECEIPT|PAYMENT，非法值自然无结果
      // 2026-12-15：补齐日期区间与关键字筛选（此前只有 projectId/billId/type，
      // 按结算日对账、按核销号/凭证号检索只能全量拉回前端过滤）。与 bills 列表口径对齐。
      if (q.dateFrom) list = list.filter(w => String(w.settledAt || '') >= q.dateFrom);
      if (q.dateTo) list = list.filter(w => String(w.settledAt || '') <= q.dateTo);
      const kwStr = q.kw || q.keyword;
      if (kwStr) {
        const kw = String(kwStr).toLowerCase();
        list = list.filter(w =>
          String(w.writeOffNo || '').toLowerCase().indexOf(kw) >= 0 ||
          String(w.voucherNo || '').toLowerCase().indexOf(kw) >= 0 ||
          String(w.billId || '').toLowerCase().indexOf(kw) >= 0);
      }
      list.sort((a, b) => {
        const d = String(b.settledAt || '').localeCompare(String(a.settledAt || ''));
        return d !== 0 ? d : (b.createdAt || 0) - (a.createdAt || 0);
      });
      const { page, pageSize } = parsePage(q);
      const total = list.length;
      res.json({ writeOffs: list.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  // 28. DELETE /api/writeoffs/:wid —— ADMIN 或创建人本人
  app.delete('/api/writeoffs/:wid', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const writeOff = data.writeOffs[req.params.wid];
      if (!writeOff || writeOff.deleted) throw httpError(404, 'not found');
      if (!isTruePlatformAdmin(req.user) && writeOff.createdBy !== req.user.id) {
        throw httpError(403, 'forbidden');
      }
      const r = fin.deleteWriteOff(writeOff.id, req.user);
      trash.mark('writeOff', writeOff.id, req.user, { projectId: writeOff.projectId });
      persist();
      res.json({ bill: r.bill });
    } catch (e) { fail(res, e); }
  });

  // ================= G 组：汇率 =================

  // 29. GET /api/exchange-rates?quote= —— startDate 倒序
  // 响应额外带 autoRefresh（最近一次自动取价状态），供前端如实显示「上次更新时间 / 数据来源 / 是否降级」——
  // 用户抱怨「汇率不是实时的」，根因是默认走演示常量；只有把来源与时间暴露出来，界面才不能说谎。
  app.get('/api/exchange-rates', authUser, notify.requireModule('finance'), (req, res) => {
    const q = req.query || {};
    let list = Object.values(data.exchangeRates).filter(r => r && !r.deleted);
    if (q.quote) list = list.filter(r => r.quote === String(q.quote).toUpperCase());
    list.sort((a, b) => {
      const d = String(b.startDate || '').localeCompare(String(a.startDate || ''));
      return d !== 0 ? d : (b.createdAt || 0) - (a.createdAt || 0);
    });
    res.json({ rates: list, autoRefresh: data.fxAutoRefresh || null });
  });

  // 汇率入参校验（POST/PUT 共用；excludeId 用于 PUT 排除自身）
  function checkRateInput(b, excludeId) {
    const quote = String(b.quote == null ? '' : b.quote).toUpperCase();
    if (!/^[A-Z]{3}$/.test(quote) || quote === 'CNY') throw httpError(400, 'invalid_quote');
    const arRate = Number(b.arRate);
    const apRate = Number(b.apRate);
    if (!isFinite(arRate) || arRate <= 0 || !isFinite(apRate) || apRate <= 0) {
      throw httpError(400, 'invalid_rate');
    }
    const startDate = String(b.startDate == null ? '' : b.startDate);
    const endDate = String(b.endDate == null ? '' : b.endDate);
    if (!validDate(startDate) || !validDate(endDate)) throw httpError(400, 'invalid_date');
    if (endDate < startDate) throw httpError(400, 'invalid_range');
    // 2026-12-15：auto 行不参与冲突校验。自动刷新将 auto 行 endDate 开放到远未来
    // （见 autoRefreshExchangeRates），若计入重叠会让该币种手工汇率永远 409、录不进去。
    // 手工录入与 auto 行重叠时靠 resolveFx 的手工优先排序取手工值。
    const overlap = Object.values(data.exchangeRates).some(r =>
      r && !r.deleted && r.id !== excludeId && r.quote === quote && String(r.source || '') !== 'auto' &&
      r.startDate <= endDate && startDate <= r.endDate);
    if (overlap) throw httpError(409, 'rate_overlap');
    return { quote, arRate, apRate, startDate, endDate, source: b.source == null ? '' : String(b.source) };
  }

  // 30. POST /api/exchange-rates（ADMIN）
  app.post('/api/exchange-rates', authUser, notify.requireModule('finance'), adminOnly, (req, res) => {
    try {
      const v = checkRateInput(req.body || {}, null);
      const now = Date.now();
      const id = newId('fxr');
      const rate = {
        id, base: 'CNY', quote: v.quote, arRate: v.arRate, apRate: v.apRate,
        startDate: v.startDate, endDate: v.endDate, source: v.source,
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.exchangeRates[id] = rate;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'EXCHANGE_RATE', entityId: id,
        summary: '新增汇率 ' + v.quote + '（' + v.startDate + ' ~ ' + v.endDate + '）',
        detail: { quote: v.quote, arRate: v.arRate, apRate: v.apRate, startDate: v.startDate, endDate: v.endDate }
      });
      persist();
      res.json({ rate });
    } catch (e) { fail(res, e); }
  });

  // 31. PUT /api/exchange-rates/:rid（ADMIN）
  app.put('/api/exchange-rates/:rid', authUser, notify.requireModule('finance'), adminOnly, (req, res) => {
    try {
      const rate = data.exchangeRates[req.params.rid];
      if (!rate || rate.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      const merged = {
        quote: b.quote !== undefined ? b.quote : rate.quote,
        arRate: b.arRate !== undefined ? b.arRate : rate.arRate,
        apRate: b.apRate !== undefined ? b.apRate : rate.apRate,
        startDate: b.startDate !== undefined ? b.startDate : rate.startDate,
        endDate: b.endDate !== undefined ? b.endDate : rate.endDate,
        source: b.source !== undefined ? b.source : rate.source
      };
      const v = checkRateInput(merged, rate.id);
      Object.assign(rate, {
        quote: v.quote, arRate: v.arRate, apRate: v.apRate,
        startDate: v.startDate, endDate: v.endDate, source: v.source,
        updatedAt: Date.now()
      });
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'EXCHANGE_RATE', entityId: rate.id,
        summary: '修改汇率 ' + v.quote,
        detail: { quote: v.quote, arRate: v.arRate, apRate: v.apRate, startDate: v.startDate, endDate: v.endDate }
      });
      persist();
      res.json({ rate });
    } catch (e) { fail(res, e); }
  });

  // 32. DELETE /api/exchange-rates/:rid（ADMIN）—— 软删
  app.delete('/api/exchange-rates/:rid', authUser, notify.requireModule('finance'), adminOnly, (req, res) => {
    try {
      const rate = data.exchangeRates[req.params.rid];
      if (!rate || rate.deleted) throw httpError(404, 'not_found');
      rate.deleted = true;
      rate.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'DELETE', entity: 'EXCHANGE_RATE', entityId: rate.id,
        summary: '删除汇率 ' + rate.quote, detail: { quote: rate.quote }
      });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ================= H 组：财务汇总 =================

  // 33. GET /api/finance/summary —— 按数据范围过滤
  app.get('/api/finance/summary', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const q = req.query || {};
      if (q.from !== undefined && q.from !== '' && !validDate(q.from)) throw httpError(400, 'invalid_date');
      if (q.to !== undefined && q.to !== '' && !validDate(q.to)) throw httpError(400, 'invalid_date');
      const vis = visibleProjectIds(req.user);
      res.json(fin.financeSummary({ from: q.from || '', to: q.to || '', projectId: q.projectId || '' }, vis));
    } catch (e) { fail(res, e); }
  });

  // ================= I 组：项目导出 =================

  // 34. GET /api/projects/:pid/export?tpl=FEE_LIST
  app.get('/api/projects/:pid/export', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const project = memberGuard(req, res, req.params.pid);
      if (!project) return;
      const tpl = String(req.query.tpl || '');
      if (tpl !== 'FEE_LIST') throw httpError(400, 'tpl_invalid');
      const quotes = Object.values(data.quotes)
        .filter(q => q.projectId === project.id && !q.deleted)
        .sort((a, b) => String(a.key || '').localeCompare(String(b.key || '')));
      const shipment = data.shipments[project.id] || null;
      const ctx = exportCtx(req, project);
      const xml = exportXml.buildFeeListXml(project, quotes, shipment, ctx);
      const fname = (project.name || project.id) + '_费用清单';
      logOp(req.user, {
        action: 'EXPORT', entity: 'PROJECT', entityId: project.id, projectId: project.id,
        summary: '导出费用清单（' + (project.name || '') + '）',
        detail: { tpl, quoteCount: quotes.length }
      });
      persist();
      xlsx.sendXlsx(res, xlsx.toXlsx(xml, '费用清单'), fname);
    } catch (e) { fail(res, e); }
  });

  // 33. POST /api/exchange-rates/auto-refresh（ADMIN）—— 汇率每日自动更新（手动触发）
  // 与 server.js 的每日定时任务共用 autoRefreshExchangeRoutes（见本模块底部导出）：
  // 取价来自集成层 fx 适配器（port_reference/fx：real 模式走管理员配置的 endpoint，否则演示数据），
  // 折算成 arRate=apRate upsert 到汇率表；手工条目（source!=auto）优先，当天命中即跳过不覆盖。
  app.post('/api/exchange-rates/auto-refresh', authUser, notify.requireModule('finance'), adminOnly, (req, res) => {
    autoRefreshExchangeRates(req.user).then(r => {
      logOp(req.user, {
        action: 'UPDATE', entity: 'EXCHANGE_RATE', entityId: '',
        summary: '汇率自动更新：新增 ' + r.created.length + ' / 更新 ' + r.updated.length + ' / 跳过 ' + r.skipped.length,
        detail: r
      });
      persist();   // 2026-12-15：logOp 只改内存，必须紧跟 persist 才落盘（#11 审计丢失）
      res.json(r);
    }).catch(e => fail(res, e));
  });

  console.log('[routes] 财务/导出路由已注册（D/E/F/G/H/I 组，20 个端点）');
};

/**
 * 汇率每日自动更新核心（HTTP 端点与 server.js 定时任务共用）。
 * - 取价：integrations.dispatchFx()，取价源优先级 ① 环境变量 FX_API_URL（内置公开免费源）
 *   ② 集成中心 port_reference 的 real 模式 ③ 集成中心 demo 模式（演示数据，标 degraded）；
 * - 折算：fx 语义为「1 USD = rate 个单位 code」（base=USD）→ 记账口径「1 单位 quote = ? CNY」：
 *     code=CNY → quote=USD，arRate = rate；其余 code → arRate = 1/rate；
 * - 覆盖策略：当天已有 source!=auto 的手工生效记录 → 跳过（手工优先）；否则更新/新建当日 auto 记录
 *     （生效窗口收紧为当天 [today, today]，避免与未来手工录入产生区间重叠 409）；
 * - 取价元数据写入 data.fxAutoRefresh（at/source/provider/degraded/ok/message），GET /api/exchange-rates 如实回传，
 *   避免界面把演示常量伪装成"实时汇率"；
 * - opts.logUser：仅在手动触发时落 opLog，定时任务不写审计噪声。
 */
async function autoRefreshExchangeRates(user, opts) {
  const integrations = require('./integrations');
  const sysUser = user || { id: 'system', role: 'ADMIN' };
  const r = await integrations.dispatchFx(sysUser);
  // 用 notify.todayStr()（本地日）而不是 toISOString().slice(0,10)（UTC 日）：
  // 全系统的日期口径都是本地日（todayStr/dayOf/fin.js 取汇率也走 todayStr）。
  // GMT+8 在早上 8 点前 UTC 仍是前一天，自动刷新会把今天的汇率记成昨天，
  // 于是报价时 resolveFx(currency, todayStr()) 取不到当天汇率——只在上午出现的取价失败。
  const d = notify.todayStr();
  const all = Object.values(data.exchangeRates || {});
  const byQuote = {};
  for (const x of (r.data || [])) {
    const code = String(x.code || '').toUpperCase();
    const rate = Number(x.rate);
    if (!/^[A-Z]{3}$/.test(code) || !(rate > 0)) continue;
    if (code === 'CNY') byQuote.USD = rate;          // fx 的 CNY 项即 USD→CNY
    else byQuote[code] = 1 / rate;                    // 其余为「每 USD 多少单位」→ 倒数
  }
  const usdCny = byQuote.USD; // CNY per USD（fx 的 CNY 项）
  const created = [], updated = [], skipped = [];
  for (const quote of Object.keys(byQuote)) {
    if (quote === 'CNY') continue;
    // byQuote[quote] 的单位：USD 项为 CNY/USD；其余为 USD/quote。
    // 统一折算成「1 quote = ? CNY」：非 USD 必须再乘 USD→CNY，否则少乘一个美元汇率（严重偏差）。
    let perCny = byQuote[quote];
    if (quote !== 'USD') {
      if (!(usdCny > 0)) continue; // 缺 USD→CNY 时无法换算非美元币种，跳过而非写错值
      perCny = perCny * usdCny;
    }
    const arRate = Math.round(perCny * 10000) / 10000;
    if (!(arRate > 0)) continue;
    const manualToday = all.find(x => !x.deleted && x.quote === quote && String(x.source || '') !== 'auto'
      && x.startDate <= d && (!x.endDate || x.endDate >= d));
    if (manualToday) { skipped.push(quote); continue; }
    let rec = all.find(x => !x.deleted && x.quote === quote && String(x.source || '') === 'auto' && x.startDate === d);
    let isNew = false;
    if (!rec) {
      rec = all.filter(x => !x.deleted && x.quote === quote && String(x.source || '') === 'auto')
        .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')))[0];
    }
    if (!rec) {
      const now = Date.now();
      rec = {
        id: newId('fxr'), base: 'CNY', quote, arRate, apRate: arRate, startDate: d, endDate: '9999-12-31',
        source: 'auto', createdBy: (user && user.id) || 'system', createdAt: now, updatedAt: now, deleted: false
      };
      data.exchangeRates[rec.id] = rec;
      all.push(rec);
      isNew = true;
    } else {
      rec.arRate = arRate; rec.apRate = arRate;
      // 2026-12-15：自动汇率决定 [startDate, endDate] 区间内的取价（fin.js resolveFx 是严格回落）
      // —— 把窗口收缩到 [今天,今天] 会让历史日期、以及明天之后的日期一律 miss →
      // 历史核销 400 fx_not_found。正确语义是「从今天起生效、持续到下次更新」，
      // 故保留 startDate（供起点回落判定次序），把 endDate 开放到远未来。
      rec.endDate = '9999-12-31';
      rec.source = 'auto'; rec.updatedAt = Date.now();
    }
    (isNew ? created : updated).push({ quote, arRate });
  }
  // 取价元数据：让界面能如实显示"上次更新时间 / 数据来源（实时 or 演示）/ 是否降级"。
  // demo 数据同样写进去并标 degraded=true——把演示常量当实时汇率展示才是用户投诉的根因。
  data.fxAutoRefresh = {
    at: Date.now(),
    source: r.source === 'live' ? 'live' : 'demo',
    provider: r.provider || '',
    degraded: !!r.degraded,
    ok: true,
    message: r.note || ''
  };
  persist();
  const result = { ok: true, date: d, created, updated, skipped, source: r.source, degraded: !!r.degraded, provider: r.provider };
  if (opts && opts.logUser) {
    logOp(opts.logUser, {
      action: 'UPDATE', entity: 'EXCHANGE_RATE', entityId: '',
      summary: '汇率自动更新：新增 ' + created.length + ' / 更新 ' + updated.length + ' / 跳过 ' + skipped.length,
      detail: result
    });
    persist();   // 2026-12-15：同上，logOp 后补落盘（#11 审计丢失）
  }
  return result;
}
module.exports.autoRefreshExchangeRates = autoRefreshExchangeRates;
