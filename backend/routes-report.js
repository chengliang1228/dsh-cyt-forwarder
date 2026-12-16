// 第三期路由 · 组 R 报表中心（注入式注册，不改动 server.js 主体）
//   R1 GET /api/reports/order-detail       订单明细报表（json / xls）
//   R2 GET /api/reports/bill-detail        账单明细报表（json / xls）
//   R3 GET /api/reports/cashflow           收付款流水报表（json / xls）
//   R4 GET /api/reports/customer-statement 客户对账单（json / xls，含期初 / 期末余额）
//
// 鉴权中间件按 contract-routes.js / routes-integration.js 既有模式本地复用（authUser 未从 server.js 导出）。
// 共享工具一律从 notify.js / stats.js / fin.js / export-xml.js 取，不新建 common.js。
//
// ⚠️ 决策 D1：利润字段裁剪**只**通过 stats.profitOrNull() 这一个出口，本文件不判 role、不读 PROFIT_ADMIN_ONLY。
//    这样 R1.profitCny 与 S1.kpi.snapshot.grossProfit、S2(metric=PROFIT).cny 口径必然一致，
//    不会出现「看板看不到但报表能看到」的漏洞（§5.3 R1 备注、§8.1-7）。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const stats = require('./stats');
const fin = require('./fin');
const exportXml = require('./export-xml');
const xlsx = require('./xlsx-lite');
const { httpError, logOp, visibleProjectIds, parsePage, dayOf, round2, validDate } = notify;

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ================= 共用入参（§5.3 四张报表共用约定）=================
const MAX_EXPORT_ROWS = stats.MAX_EXPORT_ROWS; // 5000（§6.7 常量集中在 stats.js）
const DAY_MS = 86400000;
const CURRENCY_RE = /^[A-Z]{3}$/;
const BILL_STATUSES = ['UNINVOICED', 'INVOICED', 'WRITEOFF'];
const CASHFLOW_TYPES = ['RECEIPT', 'PAYMENT'];

function pad2(n) { return String(n).padStart(2, '0'); }
/** 默认区间：当月 1 日往前推 11 个月 → 近 12 月（与 stats.js defaultRange 同口径） */
function defaultRange() {
  const d = new Date();
  let y = d.getFullYear(), m = d.getMonth() + 1;
  m -= 11;
  while (m < 1) { m += 12; y -= 1; }
  return { from: y + '-' + pad2(m) + '-01', to: dayOf(Date.now()) };
}
/** from / to：缺省近 12 月；非法格式或 from>to → 400 invalid_date */
function resolveRange(q) {
  const def = defaultRange();
  const from = q && q.from !== undefined && q.from !== '' ? String(q.from) : def.from;
  const to = q && q.to !== undefined && q.to !== '' ? String(q.to) : def.to;
  if (!validDate(from) || !validDate(to)) throw httpError(400, 'invalid_date');
  if (from > to) throw httpError(400, 'invalid_date');
  return { from, to };
}
/** format：只允许 json / xls。⚠️ 此处 invalid_format 是 P3 语境的「导出格式」，与 P1「编号格式模板」同码不同义（§5.6.1） */
function resolveFormat(q) {
  const f = q && q.format !== undefined && q.format !== '' ? String(q.format).toLowerCase() : 'json';
  if (f !== 'json' && f !== 'xls') throw httpError(400, 'invalid_format');
  return f;
}
/** page / pageSize：非法值显式报错，不静默兜底（与 S2 同一口径） */
function resolvePage(q) {
  if (q.page !== undefined && q.page !== '' && !(parseInt(q.page, 10) >= 1)) throw httpError(400, 'invalid_page');
  if (q.pageSize !== undefined && q.pageSize !== '') {
    const ps = parseInt(q.pageSize, 10);
    if (!(ps >= 1 && ps <= 100)) throw httpError(400, 'invalid_page');
  }
  return parsePage(q);
}
/** direction：空=全部（仅 R2）；R4 传空则落默认 AR。非法 → 400 invalid_direction */
function resolveDirection(q, defaultWhenEmpty) {
  const raw = q.direction;
  if (raw === undefined || raw === '') return defaultWhenEmpty === undefined ? '' : defaultWhenEmpty;
  const d = String(raw).toUpperCase();
  if (d !== 'AR' && d !== 'AP') throw httpError(400, 'invalid_direction');
  return d;
}
function inRange(dateStr, from, to) {
  const s = String(dateStr || '');
  return s >= from && s <= to; // YYYY-MM-DD 字典序即时间序
}

// ================= 维度助手 =================
function projectOf(pid) { return (data.projects || {})[pid] || {}; }
/** statusNodes 映射 statusKey → 中文名；缺失 → key 原值（§5.3 R1）。
 *  每次现算（对象仅几十条，成本可忽略）：模块级缓存会导致用户改了状态节点中文名后，
 *  报表在进程重启前一直返回旧名（statusCnCache 历史缺陷，2026-10-22 移除缓存）。 */
function statusCnOf(key) {
  const m = {};
  Object.values(data.statusNodes || {}).forEach(n => { if (n && !n.deleted) m[n.key] = n.cnName; });
  return m[key] || key || '';
}
function ownerNameOf(pid) {
  const p = projectOf(pid);
  const u = (data.users || {})[p.ownerId] || {};
  return u.name || u.phone || '';
}
/** 订单进度：已完成步数/总步数（steps 里 status==='DONE' 记为完成），如 3/10 */
function progressMap(visIds) {
  const map = {};
  Object.values(data.steps || {}).forEach(s => {
    if (!s || s.deleted) return;
    if (visIds && !visIds.has(s.projectId)) return;
    if (!map[s.projectId]) map[s.projectId] = { done: 0, total: 0 };
    map[s.projectId].total += 1;
    if (s.status === 'DONE') map[s.projectId].done += 1;
  });
  return map;
}
/** 按 projectId 归集账单金额：{ arCny, apCny, billCount } */
function billAggByProject(bills) {
  const map = {};
  bills.forEach(b => {
    if (!map[b.projectId]) map[b.projectId] = { arCny: 0, apCny: 0, billCount: 0 };
    const cny = Number(b.cnyAmount || 0);
    if (b.direction === 'AR') map[b.projectId].arCny += cny;
    else if (b.direction === 'AP') map[b.projectId].apCny += cny;
    map[b.projectId].billCount += 1;
  });
  Object.keys(map).forEach(k => {
    map[k].arCny = round2(map[k].arCny);
    map[k].apCny = round2(map[k].apCny);
  });
  return map;
}
/** 可见集合内的账单 / 核销（先剔 deleted，再按 dataScope 过滤 projectId） */
function collectBills(visIds) {
  return Object.values(data.bills || {}).filter(b => b && !b.deleted && (!visIds || visIds.has(b.projectId)));
}
function collectWriteOffs(visIds) {
  return Object.values(data.writeOffs || {}).filter(w => w && !w.deleted && (!visIds || visIds.has(w.projectId)));
}
function billCnBalance(b) { return stats.balanceCny(b); }

/** xls 导出行数上限（§5.3：xls 忽略分页、导出全部命中行，超 5000 抛 413） */
function assertExportSize(rows) {
  if (rows.length > MAX_EXPORT_ROWS) throw httpError(413, 'too_many_rows');
}

/** 导出响应：真·xlsx（原先是 HTML 表格伪装 .xls，Excel/WPS 会判「格式与扩展名不匹配」而打不开）。
 *  Content-Disposition 走 RFC 5987，前端 apiDownload() 取 filename* 得到中文名。 */
function sendXls(res, xml, filenameBase, logInfo) {
  const buf = xlsx.toXlsx(xml, filenameBase || '报表');
  if (logInfo) { logOp(logInfo.user, logInfo.op); persist(); }
  xlsx.sendXlsx(res, buf, filenameBase || '报表');
}
/** 报表导出的操作日志（entity 统一 REPORT，便于审计区分单证导出） */
function exportLog(req, entity, summary, detail) {
  return {
    user: req.user,
    op: { action: 'EXPORT', entity: 'REPORT', entityId: entity, projectId: null, summary, detail }
  };
}

// ================= 表格类 xls 版面（R1–R3 共用骨架）=================
/** 列定义：{ title, key, type }；统一输出 HTML 表格 .xls（Excel/WPS 直接打开，避免 SpreadsheetML 被拒开） */
function tableWorkbookXml(sheetName, cols, rows, title, ctx) {
  ctx = ctx || {};
  const E = exportXml.hEsc;
  const n = cols.length;
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="' + n + '" align="center" style="font-size:15px;font-weight:bold">' + E(title) + '</td></tr>';
  h += '<tr><td colspan="' + n + '">区间：' + E((ctx.from || '') + ' ~ ' + (ctx.to || '')) + '</td></tr>';
  if (ctx.head) {
    ctx.head.forEach(function (kv) {
      h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="' + (n - 1) + '">' + E(kv[1]) + '</td></tr>';
    });
  }
  h += '<tr>' + cols.map(function (c) { return '<td style="background:#DCE6F1;font-weight:bold">' + E(c.title) + '</td>'; }).join('') + '</tr>';
  rows.forEach(function (r) {
    h += '<tr>' + cols.map(function (c) {
      const v = r[c.key];
      return '<td>' + E(v == null ? '' : v) + '</td>';
    }).join('') + '</tr>';
  });
  h += '<tr><td colspan="' + n + '">导出人：' + E(ctx.exporterName || '') + '　导出时间：' + E(ctx.exportedAt || '') + '</td></tr>';
  h += '</table>';
  return exportXml.tableXlsWrap(h);
}

module.exports = function register(app) {

  // ===== R1：订单明细报表 =====
  // 区间按订单 createdAt 落入；arCny/apCny/profitCny 按 projectId 归集该订单**全部**账单（不受区间限制，
  // 与 §5.3「按 projectId 归集的账单 cnyAmount」一致：报表要看单票累计毛利，不是区间发生额）。
  app.get('/api/reports/order-detail', authUser, notify.requireModule('data'), (req, res) => {
    try {
      const q = req.query || {};
      const range = resolveRange(q);
      const format = resolveFormat(q);
      const { page, pageSize } = resolvePage(q);
      const visIds = visibleProjectIds(req.user);

      const statusFilter = q.status !== undefined && q.status !== '' ? String(q.status) : '';
      if (statusFilter) {
        // statusKey 必须是状态机里真实存在的节点，避免脏值静默返回空表
        const known = Object.values(data.statusNodes || {}).some(n => n && !n.deleted && n.key === statusFilter);
        if (!known) throw httpError(400, 'invalid_status');
      }
      const kw = String(q.keyword || '').trim().toLowerCase();

      const projects = Object.values(data.projects || {})
        .filter(p => p && !p.deleted && (!visIds || visIds.has(p.id)))
        .filter(p => inRange(dayOf(p.createdAt), range.from, range.to));
      const filtered = projects.filter(p => {
        if (statusFilter && String(p.statusKey || '') !== statusFilter) return false;
        if (!kw) return true;
        return String(p.orderNo || '').toLowerCase().indexOf(kw) >= 0
          || String(p.name || '').toLowerCase().indexOf(kw) >= 0
          || String(p.customerName || '').toLowerCase().indexOf(kw) >= 0;
      });
      filtered.sort((a, b) => (Number(b.createdAt || 0) - Number(a.createdAt || 0)) || String(a.id).localeCompare(String(b.id)));

      const agg = billAggByProject(collectBills(visIds));
      const prog = progressMap(visIds);
      const rows = filtered.map(p => {
        const a = agg[p.id] || { arCny: 0, apCny: 0, billCount: 0 };
        const pr = prog[p.id] || { done: 0, total: 0 };
        const types = Array.isArray(p.serviceTypes) ? p.serviceTypes.filter(s => typeof s === 'string' && s) : [];
        const profit = round2(a.arCny - a.apCny);
        return {
          orderNo: p.orderNo || '',
          orderName: p.name || '',
          customerName: p.customerName || '',
          serviceTypes: types,
          serviceTypeCn: types.length ? types.join('、') : '未指定',
          statusKey: p.statusKey || '',
          statusCn: statusCnOf(p.statusKey),
          ownerName: ownerNameOf(p.id),
          createdAt: dayOf(p.createdAt),
          statusAt: dayOf(p.statusAt || p.createdAt),
          progress: pr.done + '/' + pr.total,
          arCny: a.arCny,
          apCny: a.apCny,
          // ↓↓↓ 决策 D1 唯一裁剪出口（不判 role、不读常量）↓↓↓
          profitCny: stats.profitOrNull(profit, req.user),
          billCount: a.billCount
        };
      });

      const total = rows.length;
      if (format === 'xls') {
        assertExportSize(rows);
        const ctx = { from: range.from, to: range.to, exporterName: req.user.name || '', exportedAt: notify.fmtDateTime(Date.now()) };
        const cols = [
          { title: '订单号', key: 'orderNo', width: 110 }, { title: '订单名', key: 'orderName', width: 150 },
          { title: '客户', key: 'customerName', width: 130 }, { title: '服务类型', key: 'serviceTypeCn', width: 150 },
          { title: '状态', key: 'statusCn', width: 80 }, { title: '负责人', key: 'ownerName', width: 80 },
          { title: '进度', key: 'progress', width: 60 }, { title: '创建日', key: 'createdAt', width: 90 },
          { title: '状态日', key: 'statusAt', width: 90 },
          { title: '应收CNY', key: 'arCny', type: 'Number', width: 100 },
          { title: '应付CNY', key: 'apCny', type: 'Number', width: 100 },
          { title: '毛利CNY', key: 'profitCny', type: 'Number', width: 100 },
          { title: '账单数', key: 'billCount', type: 'Number', width: 60 }
        ];
        sendXls(res, tableWorkbookXml('订单明细报表', cols, rows, '订单明细报表', ctx),
          '订单明细报表_' + range.from + '_' + range.to,
          exportLog(req, 'order-detail', '导出订单明细报表（' + rows.length + ' 行）', { from: range.from, to: range.to, format, rows: rows.length }));
        return;
      }
      res.json({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, generatedAt: Date.now() });
    } catch (e) { fail(res, e); }
  });

  // ===== R2：账单明细报表 =====
  app.get('/api/reports/bill-detail', authUser, notify.requireModule('data'), (req, res) => {
    try {
      const q = req.query || {};
      const range = resolveRange(q);
      const format = resolveFormat(q);
      const { page, pageSize } = resolvePage(q);
      const visIds = visibleProjectIds(req.user);

      const direction = resolveDirection(q);
      const status = q.status !== undefined && q.status !== '' ? String(q.status).toUpperCase() : '';
      if (status && BILL_STATUSES.indexOf(status) < 0) throw httpError(400, 'invalid_status');
      const currency = q.currency !== undefined && q.currency !== '' ? String(q.currency).trim().toUpperCase() : '';
      if (currency && !CURRENCY_RE.test(currency)) throw httpError(400, 'invalid_currency');
      const party = String(q.partyName || '').trim().toLowerCase();

      const bills = collectBills(visIds).filter(b => inRange(dayOf(b.createdAt), range.from, range.to));
      const today = dayOf(Date.now());
      const rows = bills.filter(b => {
        if (direction && b.direction !== direction) return false;
        if (status && b.status !== status) return false;
        if (currency && String(b.currency || '') !== currency) return false;
        if (party && String(b.partyName || '').toLowerCase().indexOf(party) < 0) return false;
        return true;
      }).map(b => {
        const p = projectOf(b.projectId);
        const bal = billCnBalance(b);
        const cny = Number(b.cnyAmount || 0);
        let overdueDays = 0;
        if (b.dueDate) {
          const due = new Date(String(b.dueDate) + 'T00:00:00').getTime();
          const now = new Date(today + 'T00:00:00').getTime();
          overdueDays = Math.max(0, Math.floor((now - due) / DAY_MS));
        }
        return {
          billNo: b.billNo || '',
          orderNo: p.orderNo || '',
          orderName: p.name || '',
          direction: b.direction || '',
          directionCn: b.direction === 'AP' ? '应付' : '应收',
          partyName: b.partyName || '',
          currency: b.currency || '',
          amount: round2(b.amount || 0),
          cnyAmount: round2(cny),
          fxRate: Number(b.fxRate || 0),
          fxDate: b.fxDate || '',
          paidAmount: round2(b.paidAmount || 0),
          // 差额口径：与 S1 的 arReceived 同源，保证「账单合计 = 已核销 + 未核余额」自洽
          paidCny: round2(cny - bal),
          balanceCny: bal,
          status: b.status || '',
          statusCn: fin.billStatusCn(b),
          dueDate: b.dueDate || '',
          overdueDays,
          createdAt: dayOf(b.createdAt),
          invoiceNos: Array.isArray(b.invoiceNos) ? b.invoiceNos.slice() : []
        };
      });
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(a.billNo).localeCompare(String(b.billNo)));

      const total = rows.length;
      if (format === 'xls') {
        assertExportSize(rows);
        const ctx = { from: range.from, to: range.to, exporterName: req.user.name || '', exportedAt: notify.fmtDateTime(Date.now()) };
        const cols = [
          { title: '账单号', key: 'billNo', width: 110 }, { title: '订单号', key: 'orderNo', width: 110 },
          { title: '订单名', key: 'orderName', width: 140 }, { title: '方向', key: 'directionCn', width: 50 },
          { title: '往来单位', key: 'partyName', width: 140 }, { title: '币种', key: 'currency', width: 55 },
          { title: '原币金额', key: 'amount', type: 'Number', width: 95 },
          { title: '汇率', key: 'fxRate', type: 'Number', width: 70 },
          { title: '汇率日', key: 'fxDate', width: 90 },
          { title: 'CNY金额', key: 'cnyAmount', type: 'Number', width: 100 },
          { title: '已核销CNY', key: 'paidCny', type: 'Number', width: 100 },
          { title: '未核余额CNY', key: 'balanceCny', type: 'Number', width: 105 },
          { title: '状态', key: 'statusCn', width: 120 }, { title: '到期日', key: 'dueDate', width: 90 },
          { title: '逾期天数', key: 'overdueDays', type: 'Number', width: 70 },
          { title: '创建日', key: 'createdAt', width: 90 },
          { title: '关联发票号', key: 'invoiceNosText', width: 140 }
        ];
        const xrows = rows.map(r => Object.assign({}, r, { invoiceNosText: (r.invoiceNos || []).join('、') }));
        sendXls(res, tableWorkbookXml('账单明细报表', cols, xrows, '账单明细报表', ctx),
          '账单明细报表_' + range.from + '_' + range.to,
          exportLog(req, 'bill-detail', '导出账单明细报表（' + rows.length + ' 行）', { from: range.from, to: range.to, direction, status, currency, format, rows: rows.length }));
        return;
      }
      res.json({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, generatedAt: Date.now() });
    } catch (e) { fail(res, e); }
  });

  // ===== R3：收付款流水报表 =====
  app.get('/api/reports/cashflow', authUser, notify.requireModule('data'), (req, res) => {
    try {
      const q = req.query || {};
      const range = resolveRange(q);
      const format = resolveFormat(q);
      const { page, pageSize } = resolvePage(q);
      const visIds = visibleProjectIds(req.user);

      const type = q.type !== undefined && q.type !== '' ? String(q.type).toUpperCase() : '';
      if (type && CASHFLOW_TYPES.indexOf(type) < 0) throw httpError(400, 'invalid_param');
      const method = q.method !== undefined && q.method !== '' ? String(q.method).toUpperCase() : '';
      if (method && fin.METHODS.indexOf(method) < 0) throw httpError(400, 'invalid_method');
      const currency = q.currency !== undefined && q.currency !== '' ? String(q.currency).trim().toUpperCase() : '';
      if (currency && !CURRENCY_RE.test(currency)) throw httpError(400, 'invalid_currency');

      const writeOffs = collectWriteOffs(visIds).filter(w => inRange(w.settledAt, range.from, range.to));
      const rows = writeOffs.filter(w => {
        if (type && w.type !== type) return false;
        if (method && w.method !== method) return false;
        if (currency && String(w.currency || '') !== currency) return false;
        return true;
      }).map(w => {
        const bill = (data.bills || {})[w.billId] || {};
        const p = projectOf(w.projectId);
        const creator = (data.users || {})[w.createdBy] || {};
        return {
          writeOffNo: w.writeOffNo || '',
          billNo: bill.billNo || '',
          orderNo: p.orderNo || '',
          orderName: p.name || '',
          type: w.type || '',
          typeCn: w.type === 'PAYMENT' ? '付款' : '收款',
          method: w.method || '',
          methodCn: fin.METHOD_CN[w.method] || w.method || '',
          currency: w.currency || '',
          amount: round2(w.amount || 0),
          cnyAmount: round2(w.cnyAmount || 0),
          fxRate: Number(w.fxRate || 0),
          fxDate: w.fxDate || '',
          settledAt: w.settledAt || '',
          voucherNo: w.voucherNo || '',
          createdByName: creator.name || creator.phone || '',
          createdAt: dayOf(w.createdAt)
        };
      });
      rows.sort((a, b) => String(b.settledAt).localeCompare(String(a.settledAt)) || String(a.writeOffNo).localeCompare(String(b.writeOffNo)));

      const total = rows.length;
      if (format === 'xls') {
        assertExportSize(rows);
        const ctx = { from: range.from, to: range.to, exporterName: req.user.name || '', exportedAt: notify.fmtDateTime(Date.now()) };
        const cols = [
          { title: '核销号', key: 'writeOffNo', width: 110 }, { title: '账单号', key: 'billNo', width: 110 },
          { title: '订单号', key: 'orderNo', width: 110 }, { title: '订单名', key: 'orderName', width: 140 },
          { title: '类型', key: 'typeCn', width: 55 }, { title: '方式', key: 'methodCn', width: 65 },
          { title: '币种', key: 'currency', width: 55 },
          { title: '原币金额', key: 'amount', type: 'Number', width: 95 },
          { title: '汇率', key: 'fxRate', type: 'Number', width: 70 },
          { title: '汇率日', key: 'fxDate', width: 90 },
          { title: 'CNY金额', key: 'cnyAmount', type: 'Number', width: 100 },
          { title: '结算日', key: 'settledAt', width: 90 },
          { title: '凭证号', key: 'voucherNo', width: 90 },
          { title: '操作人', key: 'createdByName', width: 80 },
          { title: '登记日', key: 'createdAt', width: 90 }
        ];
        sendXls(res, tableWorkbookXml('收付款流水报表', cols, rows, '收付款流水报表', ctx),
          '收付款流水报表_' + range.from + '_' + range.to,
          exportLog(req, 'cashflow', '导出收付款流水报表（' + rows.length + ' 行）', { from: range.from, to: range.to, type, method, currency, format, rows: rows.length }));
        return;
      }
      res.json({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, generatedAt: Date.now() });
    } catch (e) { fail(res, e); }
  });

  // ===== R4：客户对账单 =====
  /**
   * 口径（§5.3 R4，逐条对应）：
   *  - openingCny = 所有 dayOf(createdAt) < from 的同方向账单 **balanceCny** 之和（未核销余额）
   *  - rows = 区间内生成的账单（BILL / +1）+ settledAt 落在区间的核销（RECEIPT|PAYMENT / −1）
   *  - 排序：date 升序，**同日期 BILL 优先**
   *  - balanceCny 从 openingCny 起逐行累加 sign × cnyAmount
   *  - closingCny = 最后一行 balanceCny；无行时 = openingCny
   * 排序稳定性：同日期同类型再按单号字典序，保证多次调用结果一致（Excel 打开不跳行）。
   */
  app.get('/api/reports/customer-statement', authUser, notify.requireModule('data'), (req, res) => {
    try {
      const q = req.query || {};
      const range = resolveRange(q);
      const format = resolveFormat(q);
      const visIds = visibleProjectIds(req.user);

      const partyName = String(q.partyName || '').trim();
      if (!partyName || partyName.length > 100) throw httpError(400, 'empty_party');
      const direction = resolveDirection(q, 'AR');

      const bills = collectBills(visIds).filter(b => b.direction === direction && String(b.partyName || '') === partyName);
      // 精准账龄（P4-7）：该往来单位应收/应付按 0-30/31-60/61-90/91-180/181+ 分档 + 按原币别拆分，以 range.to 为截止日
      const aging = stats.buildAging(direction, bills, range.to);

      // 期初：区间之前的账单，取其**未核销余额**
      let openingCny = 0;
      bills.forEach(b => { if (dayOf(b.createdAt) < range.from) openingCny += billCnBalance(b); });
      openingCny = round2(openingCny);

      const lines = [];
      bills.forEach(b => {
        const d = dayOf(b.createdAt);
        if (d < range.from || d > range.to) return;
        lines.push({
          date: d, kind: 'BILL', refNo: b.billNo || '',
          currency: b.currency || '', amount: round2(b.amount || 0),
          cnyAmount: round2(b.cnyAmount || 0), sign: 1
        });
      });
      collectWriteOffs(visIds).forEach(w => {
        const d = String(w.settledAt || '');
        if (d < range.from || d > range.to) return;
        // 核销本身不带 partyName，必须回溯其账单确认确属本往来单位、且方向一致
        const bill = (data.bills || {})[w.billId];
        if (!bill || bill.deleted) return;
        if (bill.direction !== direction) return;
        if (String(bill.partyName || '') !== partyName) return;
        lines.push({
          date: d, kind: w.type === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT', refNo: w.writeOffNo || '',
          currency: w.currency || '', amount: round2(w.amount || 0),
          cnyAmount: round2(w.cnyAmount || 0), sign: -1
        });
      });

      lines.sort((a, b) => String(a.date).localeCompare(String(b.date))
        || (a.kind === 'BILL' ? 0 : 1) - (b.kind === 'BILL' ? 0 : 1)
        || String(a.refNo).localeCompare(String(b.refNo)));

      let running = openingCny;
      const rows = lines.map(l => {
        running = round2(running + l.sign * l.cnyAmount);
        return { date: l.date, kind: l.kind, refNo: l.refNo, currency: l.currency, amount: l.amount, cnyAmount: l.cnyAmount, sign: l.sign, balanceCny: running };
      });
      const closingCny = rows.length ? rows[rows.length - 1].balanceCny : openingCny;

      if (format === 'xls') {
        assertExportSize(rows);
        const ctx = {
          from: range.from, to: range.to,
          head: [['往来单位', partyName], ['方向', direction === 'AP' ? '应付（AP）' : '应收（AR）']],
          exporterName: req.user.name || '', exportedAt: notify.fmtDateTime(Date.now())
        };
        const E = exportXml.hEsc;
        let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
        h += '<tr><td colspan="7" align="center" style="font-size:15px;font-weight:bold">客户对账单</td></tr>';
        ctx.head.forEach(([k, v]) => { h += '<tr><td><b>' + E(k) + '</b></td><td colspan="6">' + E(v) + '</td></tr>'; });
        h += '<tr><td><b>区间</b></td><td colspan="6">' + E(ctx.from + ' ~ ' + ctx.to) + '</td></tr>';
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td>期初余额</td><td></td><td></td><td></td><td></td><td></td><td>' + E(openingCny) + '</td></tr>';
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td>日期</td><td>类型</td><td>单号</td><td>币种</td><td>原币金额</td><td>CNY 金额</td><td>余额</td></tr>';
        const kindCn = k => (k === 'BILL' ? '账单' : (k === 'RECEIPT' ? '收款' : '付款'));
        rows.forEach(r => {
          h += '<tr><td>' + E(r.date) + '</td><td>' + E(kindCn(r.kind)) + '</td><td>' + E(r.refNo) + '</td><td>' + E(r.currency) + '</td><td>' + E(r.sign < 0 ? -r.amount : r.amount) + '</td><td>' + E(r.sign < 0 ? -r.cnyAmount : r.cnyAmount) + '</td><td>' + E(r.balanceCny) + '</td></tr>';
        });
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td>期末余额</td><td></td><td></td><td></td><td></td><td></td><td>' + E(closingCny) + '</td></tr>';
        // 精准账龄（P4-7）分布块：按 0-30/31-60/61-90/91-180/181+ 分档，并标注原币别构成
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td colspan="7">账龄分布（截至 ' + E(aging.asOf || '') + '）</td></tr>';
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td>账龄档</td><td>笔数</td><td>CNY 金额</td><td colspan="4">币种构成</td></tr>';
        aging.buckets.forEach(bk => {
          const curStr = Object.keys(bk.byCurrency).map(c =>
            c + ' ' + Number(bk.byCurrency[c].amount).toFixed(2) + ' (¥' + Number(bk.byCurrency[c].cny).toFixed(2) + ')').join(' / ') || '—';
          h += '<tr><td>' + E(bk.label) + '</td><td>' + E(bk.count) + '</td><td>' + E(bk.cny) + '</td><td colspan="4">' + E(curStr) + '</td></tr>';
        });
        h += '<tr style="background:#DCE6F1;font-weight:bold"><td>合计</td><td>' + E(aging.total.count) + '</td><td>' + E(aging.total.cny) + '</td><td colspan="4"></td></tr>';
        h += '<tr><td colspan="7">导出人：' + E(ctx.exporterName) + '　导出时间：' + E(ctx.exportedAt) + '</td></tr>';
        h += '</table>';
        sendXls(res, exportXml.tableXlsWrap(h),
          '客户对账单_' + partyName + '_' + range.from + '_' + range.to,
          exportLog(req, 'customer-statement', '导出客户对账单：' + partyName + '（' + direction + '，' + rows.length + ' 行）',
            { partyName, direction, from: range.from, to: range.to, format, rows: rows.length }));
        return;
      }
      res.json({
        partyName, direction, from: range.from, to: range.to,
        openingCny, rows, closingCny, aging, generatedAt: Date.now()
      });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第三期报表中心路由已注册（R 组，4 个端点）');
};

// 导出报表 xls 构建函数，供统一测试断言（输出 HTML 表格 .xls）
module.exports.tableWorkbookXml = tableWorkbookXml;
