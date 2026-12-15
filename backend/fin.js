// 财务领域（site-spec 第 7.3 节汇率解析 + 账单/发票/核销状态机）
// 集合：data.bills / data.invoices / data.writeOffs / data.exchangeRates
const { data, persist, newId } = require('./store');
const numbering = require('./numbering');
const notify = require('./notify');
const { httpError, todayStr, round2, validDate, logOp, baseVars } = notify;

const DIRECTIONS = ['AR', 'AP'];
const METHODS = ['BANK', 'WECHAT', 'ALIPAY', 'CASH', 'CHECK', 'OTHER'];
const METHOD_CN = { BANK: '银行', WECHAT: '微信', ALIPAY: '支付宝', CASH: '现金', CHECK: '票据', OTHER: '其他' };
const CURRENCY_RE = /^[A-Z]{3}$/;

function billStatusCn(bill) {
  if (bill.status === 'WRITEOFF') return '已核销';
  if (bill.status === 'INVOICED') return (bill.paidAmount || 0) > 0 ? '已开票（部分核销）' : '已开票（未核销）';
  return '未开票';
}

// ================= 汇率解析（7.3） =================

/**
 * resolveFx(currency, dateStr, direction)：
 * CNY 恒为 1；否则取 startDate<=dateStr<=endDate 中 startDate 最大的一条；
 * AR 取 arRate、AP 取 apRate；无生效记录抛 no_fx_rate。
 * 2026-12-15：同 startDate 时手工录入（source!=='auto'）优先于自动刷新行——
 * 自动行 endDate 开放到远未来、与手工行窗口重叠时也必须先取手工值。
 */
function resolveFx(currency, dateStr, direction) {
  if (currency === 'CNY') return { rate: 1, fxDate: dateStr };
  const hits = Object.values(data.exchangeRates || {})
    .filter(r => r && !r.deleted && r.quote === currency &&
      r.startDate <= dateStr && dateStr <= r.endDate)
    .sort((a, b) => {
      if (a.startDate < b.startDate) return 1;
      if (a.startDate > b.startDate) return -1;
      const am = String(a.source || '') === 'auto' ? 1 : 0;
      const bm = String(b.source || '') === 'auto' ? 1 : 0;
      return am - bm;   // 同一天：手工行(0) 在前、auto 行(1) 在后
    });
  const pick = hits[0];
  if (!pick) throw httpError(400, 'no_fx_rate');
  const rate = Number(direction === 'AR' ? pick.arRate : pick.apRate);
  // 2026-12-15：命中行费率非法（<=0/NaN，存量或导入数据介入）必须在此拦截，
  // 否则 createBillManual / 核销会静默生成 fxRate<=0、cnyAmount<=0 的错账。
  // quotes 建单路径在 :142 另有同样口径的守卫，两处一致。
  if (!(rate > 0)) throw httpError(400, 'invalid_fx');
  return { rate, fxDate: pick.startDate };
}

// ================= 查询助手 =================

function invoicesOfBill(bid) {
  return Object.values(data.invoices || {}).filter(i => i && i.billId === bid && !i.deleted);
}
function writeOffsOfBill(bid) {
  return Object.values(data.writeOffs || {}).filter(w => w && w.billId === bid && !w.deleted);
}

// ================= 通知变量（账单/发票/核销事件） =================

function notifyBill(event, bill, project, user, origin, extra) {
  const vars = baseVars(project, user, origin);
  vars.billNo = bill.billNo || '';
  vars.billDirectionCn = bill.direction === 'AR' ? '应收' : '应付';
  vars.billAmount = bill.amount;
  vars.currency = bill.currency || '';
  vars.partyName = bill.partyName || '';
  vars.dueDate = bill.dueDate || '';
  vars.billStatusCn = billStatusCn(bill);
  if (extra) Object.assign(vars, extra);
  return notify.send(event, vars, { pid: project.id, project, user, origin });
}

// ================= 入参校验 =================

function checkDirection(direction) {
  if (DIRECTIONS.indexOf(direction) < 0) throw httpError(400, 'invalid_direction');
}
function checkCurrency(currency) {
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) throw httpError(400, 'invalid_currency');
  return currency;
}
function checkItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw httpError(400, 'empty_items');
  return items.map(it => {
    const key = it && it.key != null ? String(it.key) : '';
    const label = it && it.label != null ? String(it.label) : '';
    if (!key || !label) throw httpError(400, 'empty_items');
    const amount = Number(it && it.amount);
    if (!isFinite(amount) || amount < 0) throw httpError(400, 'invalid_amount');
    return { key, label, amount, note: it && it.note != null ? String(it.note) : '' };
  });
}

// ================= 建单 =================

/** 从报价生成账单（快照 quotes、锁汇率、取 BILL 号，触发 BILL_CREATED 通知） */
function createBillFromQuotes(pid, input, user, origin) {
  input = input || {};
  checkDirection(input.direction);
  const partyName = String(input.partyName || '').trim();
  if (!partyName) throw httpError(400, 'empty_party');
  const currency = checkCurrency(String(input.currency || '').trim().toUpperCase());
  if (input.dueDate !== undefined && input.dueDate !== '' && !validDate(input.dueDate)) throw httpError(400, 'invalid_date');

  const allQuotes = Object.values(data.quotes || {}).filter(q => q && q.projectId === pid && !q.deleted);
  // 排除已开过账单的报价项（防重复开单/应收翻倍）；账单已删则可重新开
  const quotes = allQuotes.filter(q => {
    if (!q.billedBillId) return true;
    const b = data.bills[q.billedBillId];
    return !b || b.deleted;
  });
  const filtered = (Array.isArray(input.itemKeys) && input.itemKeys.length > 0)
    ? quotes.filter(q => input.itemKeys.indexOf(q.key) >= 0) : quotes;
  if (filtered.length === 0) {
    // 两种「没有可开单的明细」必须说不同的话：
    //   真的没录报价 → 让人去录；报价都已开过单 → 让人去删旧账单重开。
    // 统一回一句「暂无报价明细」会让人以为系统没记住自己录过的报价，进而重复录一遍。
    const billed = allQuotes.filter(q => q.billedBillId && data.bills[q.billedBillId] && !data.bills[q.billedBillId].deleted).length;
    const reason = billed > 0 ? 'all_billed' : 'no_quote_items';
    const message = billed > 0
      ? '本单 ' + billed + ' 条报价都已开过账单了，没有可开单的明细。要重开请先删除对应账单。'
      : '本单还没有报价明细，请先到订单「报价」标签生成或录入报价。';
    throw httpError(400, 'no_quotes', { message, reason, billed });
  }

  // 报价恒为 CNY（server.js/routes-quote.js 强制 currency:'CNY'），但账单币种可选 USD/EUR。
  // 因此报价金额是「人民币源额」：非 CNY 账单必须 ÷ 汇率折成账单币种，
  // 否则 CNY 金额会被直接当成外币金额，且 cnyAmount = amount×rate 被放大 ~7 倍（双重错账）。
  // label 为空的报价行照原样丢进账单会出现「金额为 800、名称一片空白」的费用行，
  // 客户拿到手根本对不上账；但直接拒绝又会因为少填一个名字就开不出单。
  // 折中：占位命名、金额照计——钱不会凭空消失，空白也一眼看得见。
  const rawItems = filtered.map(q => ({
    key: q.key || '', label: String(q.label == null ? '' : q.label).trim() || '(未命名费用)',
    amount: Number(q.amount) || 0, note: q.note || ''
  }));
  const sumCny = round2(rawItems.reduce((s, it) => s + it.amount, 0));
  const fx = resolveFx(currency, todayStr(), input.direction); // 先锁汇率再取号：失败不烧号
  let items, amount;
  if (currency === 'CNY') {
    items = rawItems;
    amount = sumCny;
  } else {
    if (!(fx.rate > 0)) throw httpError(400, 'invalid_fx');
    items = rawItems.map(it => ({ key: it.key, label: it.label, amount: round2(it.amount / fx.rate), note: it.note }));
    amount = round2(items.reduce((s, it) => s + it.amount, 0));
  }
  const { docNo } = numbering.next('BILL');

  const now = Date.now();
  const id = newId('bil');
  const bill = {
    id, billNo: docNo, projectId: pid,
    direction: input.direction, partyName, currency,
    amount, fxRate: fx.rate, fxDate: fx.fxDate, cnyAmount: round2(amount * fx.rate),
    items, source: 'QUOTES',
    status: 'UNINVOICED', paidAmount: 0, invoiceNos: [],
    dueDate: input.dueDate || '', remark: input.remark || '',
    createdBy: user.id, createdAt: now, updatedAt: now, deleted: false
  };
  data.bills[id] = bill;
  filtered.forEach(q => { q.billedBillId = id; }); // 标记已开单，防止重复生成账单
  persist();
  notifyBill('BILL_CREATED', bill, data.projects[pid], user, origin);
  logOp(user, {
    action: 'CREATE', entity: 'BILL', entityId: id, projectId: pid,
    summary: '生成账单 ' + docNo + '（' + (input.direction === 'AR' ? '应收' : '应付') + ' ' + currency + ' ' + amount + '）',
    detail: { billNo: docNo, direction: input.direction, currency, amount, fxRate: fx.rate, fxDate: fx.fxDate, source: 'QUOTES' }
  });
  persist();
  return bill;
}

/** 手工建单（items 至少 1 条；amount 服务端 Σ 计算） */
function createBillManual(pid, input, user, origin) {
  input = input || {};
  checkDirection(input.direction);
  const partyName = String(input.partyName || '').trim();
  if (!partyName) throw httpError(400, 'empty_party');
  if (partyName.length > 100) throw httpError(400, 'empty_party');
  const currency = checkCurrency(String(input.currency || '').trim().toUpperCase());
  if (input.dueDate !== undefined && input.dueDate !== '' && !validDate(input.dueDate)) throw httpError(400, 'invalid_date');

  const items = checkItems(input.items);
  const amount = round2(items.reduce((s, it) => s + it.amount, 0));
  const fx = resolveFx(currency, todayStr(), input.direction);
  const { docNo } = numbering.next('BILL');

  const now = Date.now();
  const id = newId('bil');
  const bill = {
    id, billNo: docNo, projectId: pid,
    direction: input.direction, partyName, currency,
    amount, fxRate: fx.rate, fxDate: fx.fxDate, cnyAmount: round2(amount * fx.rate),
    items, source: 'MANUAL',
    status: 'UNINVOICED', paidAmount: 0, invoiceNos: [],
    dueDate: input.dueDate || '', remark: input.remark || '',
    createdBy: user.id, createdAt: now, updatedAt: now, deleted: false
  };
  data.bills[id] = bill;
  persist();
  notifyBill('BILL_CREATED', bill, data.projects[pid], user, origin);
  logOp(user, {
    action: 'CREATE', entity: 'BILL', entityId: id, projectId: pid,
    summary: '手工建单 ' + docNo + '（' + (input.direction === 'AR' ? '应收' : '应付') + ' ' + currency + ' ' + amount + '）',
    detail: { billNo: docNo, direction: input.direction, currency, amount, fxRate: fx.rate, fxDate: fx.fxDate, source: 'MANUAL' }
  });
  persist();
  return bill;
}

// ================= 改单 =================

/** 改单：status≠UNINVOICED 时禁改 items（bill_locked）；替换后重算 amount/cnyAmount */
function updateBill(bid, patch, user) {
  patch = patch || {};
  const bill = data.bills[bid];
  if (!bill || bill.deleted) throw httpError(404, 'not found');

  // 已全额核销的账单：不允许再改对方名称/账期（否则 credit 敞口会挪到别的客户名下、逾期判定失真）
  const fullySettled = bill.status === 'WRITEOFF';
  if (patch.partyName !== undefined) {
    if (fullySettled) throw httpError(409, 'bill_locked');
    const partyName = String(patch.partyName || '').trim();
    if (!partyName || partyName.length > 100) throw httpError(400, 'empty_party');
    bill.partyName = partyName;
  }
  if (patch.dueDate !== undefined) {
    if (fullySettled) throw httpError(409, 'bill_locked');
    if (patch.dueDate !== '' && !validDate(patch.dueDate)) throw httpError(400, 'invalid_date');
    bill.dueDate = patch.dueDate;
  }
  if (patch.remark !== undefined) bill.remark = String(patch.remark || '');
  if (patch.items !== undefined) {
    // 锁判据不能只看 status：部分核销后 status 仍是 UNINVOICED，但已收过款就不能再改金额
    const locked = bill.status !== 'UNINVOICED' || (bill.paidAmount || 0) > 0 ||
      invoicesOfBill(bill.id).length > 0 || writeOffsOfBill(bill.id).length > 0;
    if (locked) throw httpError(409, 'bill_locked');
    const items = checkItems(patch.items);
    const newAmount = round2(items.reduce((s, it) => s + it.amount, 0));
    if (newAmount < round2(bill.paidAmount || 0)) throw httpError(400, 'amount_below_paid');
    bill.items = items;
    bill.amount = newAmount;
    bill.cnyAmount = round2(bill.amount * bill.fxRate); // 按已锁定汇率重算
  }
  bill.updatedAt = Date.now();
  persist();
  logOp(user, {
    action: 'UPDATE', entity: 'BILL', entityId: bid, projectId: bill.projectId,
    summary: '修改账单 ' + bill.billNo,
    detail: { billNo: bill.billNo, changed: Object.keys(patch) }
  });
  persist();
  return bill;
}

// ================= 发票 =================

/** 录入发票：UNINVOICED→INVOICED、invoiceNos 去重追加、触发 INVOICE_ISSUED 通知 */
function addInvoice(bid, input, user, origin) {
  input = input || {};
  const bill = data.bills[bid];
  if (!bill || bill.deleted) throw httpError(404, 'not found');
  if (bill.status === 'WRITEOFF') throw httpError(409, 'bill_writeoff');
  // 币种兜底（与 addWriteOff 一致）：前端录发票时币种锁死不可改、大概率不传该字段，
  // 未传/空串/null 时默认取账单币种；仅当显式传入且不一致才报错。
  const currency = input.currency === undefined || input.currency === '' || input.currency === null
    ? bill.currency : String(input.currency).trim().toUpperCase();
  if (currency !== bill.currency) throw httpError(400, 'currency_mismatch');

  const invoiceNo = String(input.invoiceNo || '').trim();
  if (!invoiceNo || invoiceNo.length > 50) throw httpError(400, 'invalid_invoice_no');
  const amount = Number(input.amount);
  if (!isFinite(amount) || amount <= 0) throw httpError(400, 'invalid_amount');
  if (!validDate(input.issuedAt)) throw httpError(400, 'invalid_date');

  // 超额开票校验：本账单已开票额 + 本次 ≤ 账单额（防开票金额超过账单）
  const alreadyInvoiced = invoicesOfBill(bid).reduce((s, inv) => s + (Number(inv.amount) || 0), 0);
  if (round2(alreadyInvoiced + amount) > round2(bill.amount)) throw httpError(400, 'invoice_exceeded');
  // 发票号全局唯一（跨账单），避免重号
  if (Object.values(data.invoices || {}).some(x => x && !x.deleted && x.invoiceNo === invoiceNo)) throw httpError(409, 'invoice_no_dup');

  const now = Date.now();
  const id = newId('inv');
  const invoice = {
    id, invoiceNo, billId: bid, projectId: bill.projectId,
    type: bill.direction === 'AR' ? 'OUTPUT' : 'INPUT', // 销项/进项由方向推导
    amount, currency: bill.currency, issuedAt: input.issuedAt,
    taxNo: input.taxNo != null ? String(input.taxNo) : '',
    title: input.title != null ? String(input.title) : '',
    fileNote: input.fileNote != null ? String(input.fileNote) : '',
    createdBy: user.id, createdAt: now, updatedAt: now, deleted: false
  };
  data.invoices[id] = invoice;

  if (bill.status === 'UNINVOICED') bill.status = 'INVOICED';
  if (!Array.isArray(bill.invoiceNos)) bill.invoiceNos = [];
  if (bill.invoiceNos.indexOf(invoiceNo) < 0) bill.invoiceNos.push(invoiceNo); // 去重追加
  bill.updatedAt = now;
  persist();

  notifyBill('INVOICE_ISSUED', bill, data.projects[bill.projectId], user, origin,
    { invoiceNo, invoiceAmount: amount });
  logOp(user, {
    action: 'CREATE', entity: 'INVOICE', entityId: id, projectId: bill.projectId,
    summary: '录入发票 ' + invoiceNo + '（' + bill.currency + ' ' + amount + '）',
    detail: { invoiceNo, billNo: bill.billNo, amount, currency: bill.currency, issuedAt: input.issuedAt }
  });
  persist();
  return { invoice, bill };
}

/** 删除发票：软删 → invoiceNos 移除该号 → 无剩余发票回退 UNINVOICED；账单已核销禁删（invoice_locked） */
function deleteInvoice(iid, user) {
  const invoice = data.invoices[iid];
  if (!invoice || invoice.deleted) throw httpError(404, 'not found');
  const bill = data.bills[invoice.billId];
  // 有核销（含部分核销，此时 status 仍 INVOICED）即锁票，防止删票回退状态导致账实不符
  if (bill && !bill.deleted && (bill.status === 'WRITEOFF' || (bill.paidAmount || 0) > 0 || writeOffsOfBill(bill.id).length > 0)) throw httpError(409, 'invoice_locked');

  invoice.deleted = true;
  invoice.updatedAt = Date.now();
  if (bill && !bill.deleted) {
    bill.invoiceNos = (bill.invoiceNos || []).filter(n => n !== invoice.invoiceNo);
    if (invoicesOfBill(bill.id).length === 0 && bill.status === 'INVOICED') {
      bill.status = 'UNINVOICED';
    }
    bill.updatedAt = Date.now();
  }
  persist();
  logOp(user, {
    action: 'DELETE', entity: 'INVOICE', entityId: iid,
    projectId: bill ? bill.projectId : null,
    summary: '删除发票 ' + invoice.invoiceNo,
    detail: { invoiceNo: invoice.invoiceNo, billNo: bill ? bill.billNo : '' }
  });
  persist();
  return { bill };
}

// ================= 核销 =================

/** 登记核销：按 settledAt 重取汇率；paidAmount 累加；满额 → WRITEOFF；触发 WRITEOFF_DONE 通知 */
function addWriteOff(bid, input, user, origin) {
  input = input || {};
  const bill = data.bills[bid];
  if (!bill || bill.deleted) throw httpError(404, 'not found');

  const method = String(input.method || '');
  if (METHODS.indexOf(method) < 0) throw httpError(400, 'invalid_method');

  const amount = round2(Number(input.amount)); // 入库前统一两位小数，避免与 paidAmount 口径差 0.01
  if (!isFinite(amount) || amount <= 0) throw httpError(400, 'invalid_amount');
  const balance = round2((bill.amount || 0) - (bill.paidAmount || 0));
  if (round2(amount) > balance) throw httpError(400, 'amount_exceeded');

  const currency = input.currency === undefined || input.currency === '' || input.currency === null
    ? bill.currency : String(input.currency).trim().toUpperCase();
  if (currency !== bill.currency) throw httpError(400, 'currency_mismatch');
  if (!validDate(input.settledAt)) throw httpError(400, 'invalid_date');

  const fx = resolveFx(currency, input.settledAt, bill.direction); // 核销日汇率，允许与账单锁定汇率不同
  const { docNo } = numbering.next('WRITEOFF');

  const now = Date.now();
  const id = newId('wrf');
  const writeOff = {
    id, writeOffNo: docNo, billId: bid, projectId: bill.projectId,
    direction: bill.direction,
    type: bill.direction === 'AR' ? 'RECEIPT' : 'PAYMENT', // 已收/已付
    amount, currency,
    fxRate: fx.rate, fxDate: fx.fxDate, cnyAmount: round2(amount * fx.rate),
    method, settledAt: input.settledAt,
    voucherNo: input.voucherNo != null ? String(input.voucherNo) : '',
    remark: input.remark != null ? String(input.remark) : '',
    createdBy: user.id, createdAt: now, deleted: false
  };
  data.writeOffs[id] = writeOff;

  bill.paidAmount = round2((bill.paidAmount || 0) + amount);
  if (round2(bill.paidAmount) >= round2(bill.amount)) bill.status = 'WRITEOFF'; // 满额自动核销
  bill.updatedAt = now;
  persist();

  notifyBill('WRITEOFF_DONE', bill, data.projects[bill.projectId], user, origin, {
    writeOffNo: docNo,
    writeOffDirectionCn: writeOff.type === 'RECEIPT' ? '已收' : '已付',
    writeOffAmount: amount,
    method: METHOD_CN[method] || method,
    settledAt: input.settledAt
  });
  logOp(user, {
    action: 'CREATE', entity: 'WRITEOFF', entityId: id, projectId: bill.projectId,
    summary: '登记核销 ' + docNo + '（' + writeOff.type + ' ' + currency + ' ' + amount + '）',
    detail: { writeOffNo: docNo, billNo: bill.billNo, amount, currency, method, settledAt: input.settledAt, fxRate: fx.rate, fxDate: fx.fxDate }
  });
  persist();
  return { writeOff, bill };
}

/** 删除核销：paidAmount 扣减；未满额时状态回退（有剩余发票→INVOICED，否则 UNINVOICED） */
function deleteWriteOff(wid, user) {
  const writeOff = data.writeOffs[wid];
  if (!writeOff || writeOff.deleted) throw httpError(404, 'not found');
  if (!require('./auth').isTruePlatformAdmin(user) && writeOff.createdBy !== user.id) throw httpError(403, 'forbidden');

  const bill = data.bills[writeOff.billId];
  writeOff.deleted = true;
  writeOff.updatedAt = Date.now();
  if (bill && !bill.deleted) {
    bill.paidAmount = round2(Math.max(0, (bill.paidAmount || 0) - writeOff.amount));
    if (round2(bill.paidAmount) < round2(bill.amount)) {
      bill.status = invoicesOfBill(bill.id).length > 0 ? 'INVOICED' : 'UNINVOICED';
    }
    bill.updatedAt = Date.now();
  }
  persist();
  logOp(user, {
    action: 'DELETE', entity: 'WRITEOFF', entityId: wid,
    projectId: bill ? bill.projectId : null,
    summary: '删除核销 ' + writeOff.writeOffNo,
    detail: { writeOffNo: writeOff.writeOffNo, billNo: bill ? bill.billNo : '', amount: writeOff.amount }
  });
  persist();
  return { bill };
}

// ================= 删除账单 =================

/** 软删账单：status≠UNINVOICED 或已有发票/核销 → bill_locked */
function deleteBill(bid, user) {
  const bill = data.bills[bid];
  if (!bill || bill.deleted) throw httpError(404, 'not found');
  if (bill.status !== 'UNINVOICED' ||
      invoicesOfBill(bid).length > 0 || writeOffsOfBill(bid).length > 0) {
    throw httpError(409, 'bill_locked');
  }
  bill.deleted = true;
  bill.updatedAt = Date.now();
  // 释放已开单标记，允许这些报价项重新开单
  Object.values(data.quotes || {}).forEach(q => { if (q && q.billedBillId === bid) { delete q.billedBillId; } });
  persist();
  logOp(user, {
    action: 'DELETE', entity: 'BILL', entityId: bid, projectId: bill.projectId,
    summary: '删除账单 ' + bill.billNo,
    detail: { billNo: bill.billNo }
  });
  persist();
  return { ok: true };
}

// ================= 财务汇总（契约 #33） =================

/**
 * 多币种汇总 + CNY 折算：
 * - 各币种段用记录的 amount/paidAmount 汇总；
 * - cny 段 = 各记录锁定的 cnyAmount 之和（已收/已付按 writeOff.cnyAmount 计入）；
 * - 不含软删记录；visIds 为可见项目集合（null=不过滤）。
 */
function financeSummary(filters, visIds) {
  filters = filters || {};
  let bills = Object.values(data.bills || {}).filter(b => b && !b.deleted);
  if (visIds) bills = bills.filter(b => visIds.has(b.projectId));
  if (filters.projectId) bills = bills.filter(b => b.projectId === filters.projectId);
  if (filters.from) bills = bills.filter(b => notify.dayOf(b.createdAt) >= filters.from);
  if (filters.to) bills = bills.filter(b => notify.dayOf(b.createdAt) <= filters.to);

  const billIds = new Set(bills.map(b => b.id));
  const wos = Object.values(data.writeOffs || {})
    .filter(w => w && !w.deleted && billIds.has(w.billId))
    // 指定区间时，已收/已付按核销日过滤，避免区间外的款混进本期
    .filter(w => {
      if (filters.from && String(w.settledAt || '') < filters.from) return false;
      if (filters.to && String(w.settledAt || '') > filters.to) return false;
      return true;
    });

  const byCurrency = {};
  const cny = { arTotal: 0, arReceived: 0, arBalance: 0, apTotal: 0, apPaid: 0, apBalance: 0 };
  // 已收/已付统一从「区间内 wos」推导（而非 bill.paidAmount 全量快照），保证：
  //  ① 区间查询时明细已收随区间过滤，byCurrency 之和 = cny 汇总（不再打架）；
  //  ② cny 段按「账单锁定汇率」折算（与 cny.arTotal 同口径），汇率波动不会制造虚假余额。
  const paidCur = {};   // billId -> 账单币种已收/已付（区间内）
  const paidCny = {};   // billId -> 本币已收/已付（区间内，按账单锁定汇率）
  wos.forEach(w => {
    const b = data.bills[w.billId];
    if (!b) return;
    const cur = round2(w.amount || 0);
    paidCur[w.billId] = round2((paidCur[w.billId] || 0) + cur);
    paidCny[w.billId] = round2((paidCny[w.billId] || 0) + round2(cur * (b.fxRate || 1)));
  });
  bills.forEach(b => {
    const c = b.currency || 'CNY';
    const g = byCurrency[c] || (byCurrency[c] = {
      currency: c, arTotal: 0, arReceived: 0, arBalance: 0, apTotal: 0, apPaid: 0, apBalance: 0
    });
    const paid = paidCur[b.id] || 0;
    if (b.direction === 'AP') {
      g.apTotal = round2(g.apTotal + (b.amount || 0));
      g.apPaid = round2(g.apPaid + paid);
      cny.apTotal = round2(cny.apTotal + (b.cnyAmount || 0));
      cny.apPaid = round2(cny.apPaid + (paidCny[b.id] || 0));
    } else {
      g.arTotal = round2(g.arTotal + (b.amount || 0));
      g.arReceived = round2(g.arReceived + paid);
      cny.arTotal = round2(cny.arTotal + (b.cnyAmount || 0));
      cny.arReceived = round2(cny.arReceived + (paidCny[b.id] || 0));
    }
  });
  Object.values(byCurrency).forEach(g => {
    g.arBalance = round2(g.arTotal - g.arReceived);
    g.apBalance = round2(g.apTotal - g.apPaid);
  });
  cny.arBalance = round2(cny.arTotal - cny.arReceived);
  cny.apBalance = round2(cny.apTotal - cny.apPaid);

  return {
    byCurrency: Object.values(byCurrency).sort((a, b) => a.currency.localeCompare(b.currency)),
    cny,
    generatedAt: Date.now()
  };
}

/** 回收站恢复核销 / 发票后，把账单的已收额与状态按现存记录重算一遍。
 *  为什么必须重算：删除核销时会回退 paidAmount 与状态、删除发票时会摘掉发票号；
 *  恢复时若只把那条记录置回 deleted=false，账单就还停在「扣掉之后」的样子——
 *  记录回来了、账上没回来，正是最伤人的那种账实不符。 */
function resyncBillAfterRestore(bid) {
  const bill = data.bills[bid];
  if (!bill || bill.deleted) return null;
  bill.paidAmount = round2(writeOffsOfBill(bid).reduce((s, w) => s + (Number(w.amount) || 0), 0));
  const invs = invoicesOfBill(bid);
  bill.invoiceNos = invs.map(i => i.invoiceNo);
  // 只在这三个已知状态之间纠正，避免把人工置过的状态（如作废）改回去
  if (['UNINVOICED', 'INVOICED', 'WRITEOFF'].indexOf(bill.status) >= 0) {
    if ((bill.amount || 0) > 0 && round2(bill.paidAmount) >= round2(bill.amount)) bill.status = 'WRITEOFF';
    else bill.status = invs.length > 0 ? 'INVOICED' : 'UNINVOICED';
  }
  bill.updatedAt = Date.now();
  return bill;
}

module.exports = {
  DIRECTIONS, METHODS, METHOD_CN,
  resolveFx, billStatusCn,
  invoicesOfBill, writeOffsOfBill,
  createBillFromQuotes, createBillManual, updateBill,
  addInvoice, deleteInvoice,
  addWriteOff, deleteWriteOff,
  deleteBill, financeSummary, resyncBillAfterRestore
};
