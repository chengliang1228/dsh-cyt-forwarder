// 第六期 · 单证模板引擎（site-spec-p6-delta-doc-template）
// 端点：GET/POST/PUT/DELETE /api/doc-templates（主账户/sys）、POST /api/documents/:did/export?tplId=（渲染导出 Excel）
// 导出统一走 export-xml.js 的 tableXlsWrap / hEsc（HTML 表格 .xls，Excel/WPS 直接打开）。
const fs = require('fs');
const path = require('path');
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, resolveCompanyProfile } = auth;
const notify = require('./notify');
const { httpError, logOp, requireModule, baseVars } = notify;
const docRoutes = require('./routes-documents'); // 2026-11-26 P0：导出端点复用单证列表的可见判据
const mrRoutes = require('./routes-multirole');  // 项目导出端点复用跨租户项目守卫
const { docNotesFor, responsibilitiesFor } = require('./routes-incoterm'); // P9：单据条款说明（additive）
const ex = require('./export-xml');
const xlsx = require('./xlsx-lite');

// 内置模板（全局，builtin:true，不可改删；新模板在其上可增）
// 每个模板首行统一带「货代公司」抬头：导出的单证要能看出本方是谁，值来自 docVars.companyName
// （企业资料公司名，见 auth.resolveCompanyProfile）。只加行，不改既有行的字段名/顺序。
const BUILTINS = [
  { id: 'builtin:DEBIT_NOTE', name: '借记通知单（DEBIT NOTE）', docType: 'OTHER', tplKind: 'DEBIT_NOTE', builtin: true,
    sheetDef: { title: '借记通知单 DEBIT NOTE', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: 'Bill No', var: 'docNo' }, { label: '日期', var: 'opTime' }, { label: 'Order No', var: 'orderNo' },
      { label: '订单名', var: 'orderName' }, { label: '客户', var: 'customerName' }, { label: '币种', var: 'currency' }
    ] } },
  { id: 'builtin:BILL_DETAIL', name: '账单明细（BILL DETAIL）', docType: 'OTHER', tplKind: 'BILL_DETAIL', builtin: true,
    sheetDef: { title: '账单明细 BILL DETAIL', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: 'Order No', var: 'orderNo' }, { label: '客户', var: 'customerName' }, { label: '方向', var: 'direction' },
      { label: '锁定汇率', var: 'fxRate' }, { label: 'CNY 折算', var: 'cnyAmount' }, { label: '状态', var: 'status' }
    ] } },
  { id: 'builtin:FEE_LIST', name: '费用清单（FEE LIST）', docType: 'OTHER', tplKind: 'FEE_LIST', builtin: true,
    sheetDef: { title: '费用清单 FEE LIST', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: 'Order No', var: 'orderNo' }, { label: '订单名', var: 'orderName' }, { label: '客户', var: 'customerName' },
      { label: '起运港', var: 'originPort' }, { label: '目的港', var: 'destPort' }
    ], tableFrom: 'quotes' } },
  { id: 'builtin:BOOKING', name: '订舱委托书（BOOKING）', docType: 'BOOKING', tplKind: 'BOOKING', builtin: true,
    sheetDef: { title: '订舱委托书 BOOKING NOTE', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: '委托方', var: 'customerName' }, { label: '订单号', var: 'orderNo' }, { label: '船名/航次', var: 'vesselVoyage' },
      { label: '起运港', var: 'originPort' }, { label: '目的港', var: 'destPort' }, { label: '箱型', var: 'containerType' },
      { label: '件/毛重/体积', var: 'pkgGwVol' }, { label: '提单号', var: 'blNo' }
    ] } },
  { id: 'builtin:INOUT', name: '进出仓通知单（INOUT）', docType: 'INOUT', tplKind: 'INOUT', builtin: true,
    sheetDef: { title: '进出仓通知单', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: '委托方', var: 'customerName' }, { label: '订单号', var: 'orderNo' }, { label: '仓库', var: 'warehouse' },
      { label: '件/毛重/体积', var: 'pkgGwVol' }, { label: '到仓日期', var: 'opTime' }
    ] } },
  { id: 'builtin:INNER', name: '内装通知书（INNER）', docType: 'INNER', tplKind: 'INNER', builtin: true,
    sheetDef: { title: '内装通知书', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: '委托方', var: 'customerName' }, { label: '订单号', var: 'orderNo' }, { label: '工厂地址', var: 'factoryAddr' },
      { label: '装箱日期', var: 'opTime' }, { label: '箱型', var: 'containerType' }
    ] } },
  { id: 'builtin:BL_CONFIRM', name: '提单确认（BL CONFIRM）', docType: 'BL_CONFIRM', tplKind: 'BL_CONFIRM', builtin: true,
    sheetDef: { title: '提单确认 B/L CONFIRMATION', headRows: [
      { label: '货代公司', var: 'companyName' },
      { label: '委托方', var: 'customerName' }, { label: '订单号', var: 'orderNo' }, { label: '提单号', var: 'blNo' },
      { label: '船名/航次', var: 'vesselVoyage' }, { label: '目的港', var: 'destPort' }, { label: '收货人', var: 'consignee' }
    ] } }
];

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

// 单证变量字典：baseVars + 单证/船期/箱封/件重体
function docVars(doc, project, shipment, user, company) {
  const base = baseVars(project || { id: '', orderNo: '', name: '', customerName: '' }, user) || {};
  shipment = shipment || {};
  // authUser 放进 req.user 的就是 data.users 的落盘对象；这里再兜一层，防止调用方传入
  // 脱敏过的 publicUser（成员账户的 companyName 在脱敏层被删掉）时取不到企业资料。
  let fullUser = user;
  if (user && user.id && data.users && data.users[user.id] && !data.users[user.id].deleted) {
    fullUser = data.users[user.id];
  }
  const profile = resolveCompanyProfile(fullUser) || {};
  const vars = Object.assign({}, base, {
    docNo: doc ? (doc.refNo || '') : '', docTitle: doc ? (doc.title || '') : '',
    docIssuer: doc ? (doc.issuer || '') : '', docIssueTo: doc ? (doc.issueTo || '') : '',
    originPort: shipment.origin || '', destPort: shipment.destPort || '',
    containerType: shipment.containerType || '', vessel: shipment.vessel || '',
    voyage: shipment.voyage || '', vesselVoyage: [shipment.vessel, shipment.voyage].filter(x => x).join('/'),
    blNo: shipment.blNo || base.blNo || '', boxNo: shipment.boxNo || '', sealNo: shipment.sealNo || '',
    packages: shipment.packages || '', grossWeight: shipment.grossWeight || '', volume: shipment.volume || '',
    pkgGwVol: [shipment.packages, shipment.grossWeight, shipment.volume].filter(x => x).join(' / '),
    consignee: shipment.consignee || '', factoryAddr: shipment.factoryAddr || '', warehouse: shipment.warehouse || '',
    currency: (doc && doc.currency) || 'CNY', direction: (doc && doc.direction) || '', fxRate: (doc && doc.fxRate) || '',
    cnyAmount: (doc && doc.cnyAmount) || '', status: (doc && doc.status) || '',
    // 本方名称只认企业资料（本人 → 主账户）；company.name 是注册时的旧名，绝不再用。
    // profile 取不到时保留 baseVars 已有值，不用空串把 base 冲掉。
    companyName: profile.companyName || base.companyName || '',
    companyCode: profile.companyCode || (company && company.code) || ''
  });
  return vars;
}

// 按模板渲染单 sheet 工作簿（通用引擎：标题 + 头部键值行 + 可选 quotes 表）
// 统一为 HTML 表格 .xls（Excel/WPS 直接打开，避免 SpreadsheetML 被拒开）
//
// 【预览与导出同源】表格 HTML 构造抽成 buildTemplateTable()：预览接口拿它渲染"模板样子"，
// 导出接口拿它拼 .xls 外壳。两条路径共用同一段代码，所以"看到的就是导出的"——
// 否则用户看到的预览与实际导出不一致，比没有预览更糟。
function buildTemplateTable(tpl, vars, quotes) {
  const sd = tpl.sheetDef || {};
  const E = ex.hEsc;
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="4" align="center" style="font-size:15px;font-weight:bold">' + E(sd.title || tpl.name || '单证') + '</td></tr>';
  (sd.headRows || []).forEach(r => {
    const v = vars[r.var] !== undefined ? vars[r.var] : '';
    h += '<tr><td><b>' + E(r.label || '') + '</b></td><td colspan="3">' + E(v) + '</td></tr>';
  });
  if (sd.tableFrom === 'quotes' && quotes && quotes.length) {
    h += '<tr style="background:#DCE6F1"><td><b>序号</b></td><td><b>费用项目</b></td><td><b>金额</b></td><td><b>备注</b></td></tr>';
    let total = 0;
    quotes.forEach((q, i) => {
      const amt = Number(q.billingAmount || q.amount) || 0; total += amt;
      h += '<tr><td>' + (i + 1) + '</td><td>' + E(q.label || '') + '</td><td>' + E(amt) + '</td><td>' + E(q.note || '') + '</td></tr>';
    });
    h += '<tr><td colspan="2" align="right"><b>合计</b></td><td colspan="2"><b>' + E(total) + '</b></td></tr>';
  }
  h += '<tr><td colspan="4">导出时间：' + E(vars.opTime || '') + '</td></tr>';
  h += '</table>';
  return h;
}

function renderTemplateXml(tpl, vars, quotes) {
  return ex.tableXlsWrap(buildTemplateTable(tpl, vars, quotes));
}

// ===== sheetDef 形状校验（防畸形模板进库）=====
// 为什么要卡：sheetDef 是前端可写字段，畸形 headRows（非数组 / 缺 var / 非对象）会让
// renderTemplateXml 在导出时抛异常——用户是在"导出单证"这个最关键的动作上炸掉。
// 所以入口处（POST/PUT）就把形状钉死，错误码明确（invalid_sheetdef），不靠导出时兜底。
const SHEETDEF_MAX_TITLE = 120;
const SHEETDEF_MAX_HEADROWS = 40;
const SHEETDEF_MAX_LABEL = 60;
const SHEETDEF_MAX_VAR = 60;

/**
 * 校验并归一化 sheetDef：{ title: string, headRows: [{label,var}] }
 * 非法形状 → 400 invalid_sheetdef（附中文 message，前端可直接展示）。
 */
function validateSheetDef(sd, prev) {
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) {
    throw httpError(400, 'invalid_sheetdef', { message: 'sheetDef 必须是对象' });
  }
  const out = {};
  if (sd.title !== undefined && sd.title !== null) {
    if (typeof sd.title !== 'string') throw httpError(400, 'invalid_sheetdef', { message: 'sheetDef.title 必须是字符串' });
    out.title = sd.title.slice(0, SHEETDEF_MAX_TITLE);
  } else {
    out.title = (prev && prev.title) || '';
  }
  const rows = sd.headRows;
  if (rows === undefined || rows === null) {
    // 未提供 headRows：沿用原值（无原值则空数组）——只改标题不该把头部行清空
    out.headRows = (prev && Array.isArray(prev.headRows)) ? prev.headRows : [];
  } else if (!Array.isArray(rows)) {
    throw httpError(400, 'invalid_sheetdef', { message: 'sheetDef.headRows 必须是数组' });
  } else {
    if (rows.length > SHEETDEF_MAX_HEADROWS) {
      throw httpError(400, 'invalid_sheetdef', { message: 'sheetDef.headRows 最多 ' + SHEETDEF_MAX_HEADROWS + ' 行' });
    }
    out.headRows = rows.map((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        throw httpError(400, 'invalid_sheetdef', { message: 'headRows[' + i + '] 必须是 {label, var} 对象' });
      }
      const label = typeof r.label === 'string' ? r.label.trim() : '';
      const v = typeof r.var === 'string' ? r.var.trim() : '';
      if (!label) throw httpError(400, 'invalid_sheetdef', { message: 'headRows[' + i + '].label 必须是非空字符串' });
      if (!v) throw httpError(400, 'invalid_sheetdef', { message: 'headRows[' + i + '].var 必须是非空字符串' });
      if (label.length > SHEETDEF_MAX_LABEL) {
        throw httpError(400, 'invalid_sheetdef', { message: 'headRows[' + i + '].label 长度不能超过 ' + SHEETDEF_MAX_LABEL });
      }
      if (v.length > SHEETDEF_MAX_VAR) {
        throw httpError(400, 'invalid_sheetdef', { message: 'headRows[' + i + '].var 长度不能超过 ' + SHEETDEF_MAX_VAR });
      }
      return { label, var: v };
    });
  }
  // tableFrom（费用清单等模板用它挂报价表）：前端没传时沿用原值，避免编辑后报价表消失
  const tf = sd.tableFrom !== undefined ? sd.tableFrom : (prev && prev.tableFrom);
  if (tf !== undefined && tf !== null && tf !== '') {
    if (typeof tf !== 'string') throw httpError(400, 'invalid_sheetdef', { message: 'sheetDef.tableFrom 必须是字符串' });
    out.tableFrom = tf.slice(0, 40);
  }
  return out;
}

// ===== 预览用样例变量 =====
// 取不到真实订单时回落到这组写实样例——预览要"看起来像真的"，用户才能判断模板格式合不合用。
const SAMPLE_VARS = {
  docNo: 'YS2026-DN-0001', docTitle: '订舱委托书 BOOKING NOTE',
  docIssuer: '宁波华丰进出口有限公司', docIssueTo: '（企业公司名称）',
  orderNo: 'YS2026-0012', orderName: '宁波华丰 — 洛杉矶 海运出口', customerName: '宁波华丰进出口有限公司',
  operator: '王海', opTime: '2026-10-29 10:30', portalUrl: 'https://ysf.example.com/p/ABCD123456',
  companyName: '（企业公司名称）', companyCode: 'YSF-SH-001',
  soNo: 'MSCU1234567', vesselName: 'MSC ANNA', voyage: '026E', blNo: 'YSB20261029001',
  originPort: '上海 CNSHA', destPort: '洛杉矶 USLAX',
  containerType: '40HQ', vessel: 'MSC ANNA', vesselVoyage: 'MSC ANNA / 026E',
  boxNo: 'MSCU7654321', sealNo: 'CN88231',
  packages: '1,240', grossWeight: '18,600', volume: '58.4', pkgGwVol: '1,240 / 18,600 / 58.4',
  consignee: 'PACIFIC HARBOR TRADING INC.', factoryAddr: '浙江省宁波市北仑区临港工业园纬三路 88 号',
  warehouse: '宁波北仑港四期仓库',
  currency: 'USD', direction: 'AR', fxRate: '7.1150', cnyAmount: '132,339.00', status: 'ISSUED'
};
const SAMPLE_QUOTES = [
  { label: '海运费（40HQ × 2）', billingAmount: 18600, note: '直客协议价' },
  { label: '报关费', billingAmount: 450, note: '一般商品' },
  { label: '文件费（提单/舱单）', billingAmount: 320, note: '' }
];


function allTemplatesFor(user) {
  const own = Object.values(data.docTemplates || {}).filter(t => t && t.companyId === user.companyId);
  return BUILTINS.concat(own);
}

/** 按 id 取模板（内置 + 本公司自定义）；取不到 → null */
function findTemplateFor(user, id) {
  return allTemplatesFor(user).find(t => t.id === id) || null;
}

/** 对外模板视图：保留原有字段 + title / headRows（供前端直接渲染格式编辑器） */
function tplView(t) {
  const sd = t.sheetDef || {};
  return {
    id: t.id, name: t.name, docType: t.docType, tplKind: t.tplKind,
    builtin: !!t.builtin, enabled: t.enabled !== false, sheetDef: sd || null,
    title: sd.title || '', headRows: Array.isArray(sd.headRows) ? sd.headRows : []
  };
}

/** 是否有可用的格式定义（标题或头部行任一存在）；内置模板同样为 true——它有格式，只是不可直接改 */
function hasFormatOf(t) {
  const sd = t.sheetDef || {};
  return !!(sd.title || (Array.isArray(sd.headRows) && sd.headRows.length));
}

/* ============ 项目单据 Excel 导出（托运单/装箱单/VGM/报关数据包/提单）============
   网上常用模板样式，导出后可直接打印/下载；复用 export-xml.js 底层，零新依赖。 */
const TARE_REF = { '20GP': 2200, '40GP': 3800, '40HQ': 3900, '45HQ': 4800, '20RF': 2900, '40RF': 4800 };
function _blank(v) { return (v === undefined || v === null || v === '') ? '' : String(v); }
/* 8 列表单布局（A4 竖版）：标题/分区跨列合并，标签-值格子带边框，接近网上通用单据版式 */
function buildDocXml(type, ctx) {
  const { project, shipment: s, fieldOf, hsItems } = ctx;
  const bl = _blank;
  const E = ex.hEsc;
  // 统一 HTML 表格行构造（8 列网格，含跨列）
  // cell: [text, colspan, style]  style: 'b'=bold, 'h'=表头(蓝底), 'l'=标签(灰底加粗), 'c'=居中
  function hTr(cells) {
    let tr = '<tr>';
    cells.forEach(function (c) {
      const t = c[0]; const cs = c[1] || 1; const o = c[2] || '';
      let style = '';
      if (o.indexOf('h') >= 0) style = 'background:#DCE6F1;font-weight:bold;';
      else if (o.indexOf('l') >= 0) style = 'background:#F2F2F2;font-weight:bold;';
      else if (o.indexOf('b') >= 0) style = 'font-weight:bold;';
      const center = (o.indexOf('c') >= 0) ? ' align="center"' : '';
      const content = (o.indexOf('h') >= 0 || o.indexOf('l') >= 0 || o.indexOf('b') >= 0) ? '<b>' + E(t) + '</b>' : E(t);
      tr += '<td colspan="' + cs + '"' + (style ? ' style="' + style + '"' : '') + center + '>' + content + '</td>';
    });
    return tr + '</tr>';
  }
  const title = t => hTr([[t, 8, 'bc']]);
  // 制单公司抬头（2026-11-24）：本方货代公司名来自企业资料 resolveCompanyProfile，
  // 经 ctx.companyName 传入；无值时不显示假名/占位，保持向后兼容（旧调用方不传也能导出）。
  const makerRow = () => ctx.companyName
    ? [hTr([['制单公司（受托方）', 2, 'l'], [ctx.companyName, 6, '']])]
    : [];
  const meta = () => hTr([['单号：' + bl(project.orderNo), 1, ''], ['开单日期：' + new Date().toLocaleDateString('zh-CN'), 4, ''], ['', 1, ''], ['', 1, ''], ['', 1, '']]);
  const sec = t => hTr([[t, 8, 'h']]);
  const pair = (l1, v1, l2, v2) => hTr([[l1, 1, 'l'], [v1, 1, ''], [l2, 1, 'l'], [v2, 5, '']]);
  const triple = (l1, v1, l2, v2, l3, v3) => hTr([[l1, 1, 'l'], [v1, 1, ''], [l2, 1, 'l'], [v2, 1, ''], [l3, 1, 'l'], [v3, 3, '']]);
  const full = (l, v) => hTr([[l, 1, 'l'], [v, 7, '']]);
  const sign = (who) => pair(who + '签字：', '　　　　　　　　　　', '日　　期：', '　　　　年　　月　　日');
  function wrap(rows) {
    return ex.tableXlsWrap('<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">' + rows.join('') + '</table>');
  }
  // 订舱记录（第⑤步）：船公司/船名/航次/SO——托书、装箱单、VGM、提单按船公司版式自动带出
  const bkCar = fieldOf(4, 'carrier');
  const bkVessel = (fieldOf(4, 'vessel') + (fieldOf(4, 'voyage') ? ' / ' + fieldOf(4, 'voyage') : ''));
  const bkSo = fieldOf(4, 'soNo');

  if (type === 'BOOKING') {
    const incoNote = docNotesFor(s.tradeTerm, 'booking'); // P9：条款说明（空说明不输出空行）
    const r = [title('货 物 托 运 单（BOOKING NOTE）'), meta(), ...makerRow(), sec('一、托运人 / 收货人'),
      pair('托运人 Shipper', bl(s.shipperName || project.customerName), '电　　话', bl(s.shipperPhone)),
      pair('收货人 Consignee', bl(s.consigneeName), '电　　话', bl(s.consigneePhone)),
      full('收货人地址', bl(s.consigneeAddr)),
      full('通知人 Notify', bl(s.consigneeInfo) || '　—'),
      sec('二、运输信息'),
      pair('起运港 POL', bl(s.origin), '目的港 POD', bl(s.destPort)),
      pair('箱型 × 箱量', bl(s.containerType) + ' × ' + bl(s.quantity), '箱型方式', bl(s.containerMode) || '　—'),
      pair('船公司 / 承运人', bl(bkCar) || '　—', '订舱号 S/O', bl(bkSo) || '　—'),
      pair('货好日期', bl(s.goodsReadyDate), '期望船期', bl(s.expectedSailing)),
      sec('三、货物明细'),
      hTr([['货物品名', 3, 'h'], ['包装', 1, 'h'], ['件数', 1, 'h'], ['毛重(kg)', 1, 'h'], ['体积(CBM)', 1, 'h'], ['货值(元)', 1, 'h']]),
      hTr([[bl(s.cargoNameCn) + (s.cargoNameEn ? ' / ' + s.cargoNameEn : ''), 3, ''], [bl(s.cargoType) || '—', 1, ''], [bl(s.packages), 1, ''], [bl(s.grossWeight), 1, ''], [bl(s.volume), 1, ''], [s.cargoValue != null ? bl(s.cargoValue) : '—', 1, '']]),
      sec('四、运费与条款'),
      pair('运费条款', bl(s.tradeTerm), '保险费率', '货值 × 0.03%–0.1%'),
      full('运输协议 / 特殊要求', bl(s.specialReq) || '　无'),
      full('备　　注', '本托书依据托运人在线填报信息生成，请核对无误后签字/盖章回传。'),
      ...(incoNote ? [full('条款说明', incoNote)] : []),
      sign('托运人')];
    return wrap(r);
  }
  if (type === 'PACKING') {
    const r = [title('装 箱 单（PACKING LIST）'), meta(), ...makerRow(), sec('一、托运人 / 收货人'),
      pair('托运人 Shipper', bl(s.shipperName || project.customerName), '收货人 Consignee', bl(s.consigneeName)),
      pair('起运港', bl(s.origin), '目的港', bl(s.destPort)),
      pair('发票 / 单号', bl(project.orderNo), '箱型 × 箱量', bl(s.containerType) + ' × ' + bl(s.quantity)),
      pair('船公司 / 承运人', bl(bkCar) || '　—', '订舱号 S/O', bl(bkSo) || '　—'),
      full('船名 / 航次', bl(bkVessel) || '　—'),
      sec('二、货物/装箱明细'),
      hTr([['箱号', 3, 'h'], ['封号', 1, 'h'], ['件数', 1, 'h'], ['毛重(kg)', 1, 'h'], ['体积(CBM)', 1, 'h'], ['唛头', 1, 'h']])];
    (s.boxes || []).forEach(b => r.push(hTr([[bl(b.containerNo), 3, ''], [bl(b.sealNo), 1, ''], [bl(b.packages), 1, ''], [bl(b.grossWeight), 1, ''], [bl(b.volume), 1, ''], ['—', 1, '']])));
    if (!(s.boxes || []).length) r.push(hTr([['（逐箱明细见「运单信息 · 多箱明细」，补录后此处自动列出）', 8, '']]));
    // 合计优先按多箱明细求和；未录箱级数据时退回运单总申报值
    const bx = s.boxes || [];
    const sPk = bx.reduce((a, b) => a + (Number(b.packages) || 0), 0);
    const sGw = bx.reduce((a, b) => a + (Number(b.grossWeight) || 0), 0);
    const sVol = Math.round(bx.reduce((a, b) => a + (Number(b.volume) || 0), 0) * 100) / 100;
    const tPk = sPk > 0 ? sPk : (Number(s.packages) || 0);
    const tGw = sGw > 0 ? sGw : (Number(s.grossWeight) || 0);
    const tVol = sVol > 0 ? sVol : (Number(s.volume) || 0);
    r.push(sec('三、合计'),
      hTr([['合计毛重 (kg)', 1, 'l'], [bl(tGw), 1, ''], ['合计体积 (CBM)', 1, 'l'], [bl(tVol), 1, ''], ['合计件数', 1, 'l'], [bl(tPk), 3, '']]),
      sign('装箱人'));
    return wrap(r);
  }
  if (type === 'VGM') {
    const ctype = bl(s.containerType) || '40HQ';
    const tareOf = t => TARE_REF[t] || TARE_REF[ctype] || 3900;
    const boxes = s.boxes || [];
    const r = [title('VGM 申 报（VERIFIED GROSS MASS）'), meta(), ...makerRow(), sec('一、船舶 / 集装箱信息'),
      pair('订舱 / 单号', bl(project.orderNo), '船公司', bl(bkCar) || '　—'),
      pair('船名 / 航次', bl(bkVessel) || '　—', '箱　　型', ctype)];
    if (boxes.length) {
      // 分箱申报：VGM 优先用车队/仓的实际称重(vgmWeight)，未称则按 货重+皮重 计算
      r.push(hTr([['箱号', 3, 'h'], ['封号', 1, 'h'], ['箱型', 1, 'h'], ['皮重(kg)', 1, 'h'], ['货重(kg)', 1, 'h'], ['VGM(kg)', 1, 'h']]));
      let totVgm = 0;
      boxes.forEach(b => {
        const t = tareOf(bl(b.containerType) || ctype);
        const cargo = Math.round(Number(b.grossWeight) || 0);
        const vw = Number(b.vgmWeight) > 0 ? Math.round(Number(b.vgmWeight)) : cargo + t;
        totVgm += vw;
        r.push(hTr([[bl(b.containerNo) || '—', 3, ''], [bl(b.sealNo) || '—', 1, ''], [bl(b.containerType) || ctype, 1, ''], [t, 1, ''], [cargo, 1, ''], [vw, 1, '']]));
      });
      r.push(full('合 计 VGM（共 ' + boxes.length + ' 箱）', totVgm + ' kg'));
    } else {
      // 未录多箱明细时按“总重 / 箱量”估算
      const gw = Number(s.grossWeight) || 0;
      const qty = Number(s.quantity) || 1;
      const perCargo = qty ? Math.round(gw / qty) : 0;
      const vgm = perCargo + tareOf(ctype);
      r.push(pair('箱　　量', bl(qty), '单箱货重 (kg)', bl(perCargo)),
        pair('集装箱皮重 (kg)', bl(tareOf(ctype)), '单箱 VGM (kg)', String(vgm)));
    }
    r.push(sec('二、申报'),
      full('提交方式', '提交至船公司 VGM 入口（船公司官网 / 邮件 / EDI）；VGM = 货重 + 皮重'),
      full('申报人', bl(s.shipperName || project.customerName)),
      sign('申报人'));
    return wrap(r);
  }
  if (type === 'DECL') {
    const r = [title('报 关 数 据 包（供单一窗口 / 报关行）'), meta(), ...makerRow(), sec('一、收发货人 / 运输'),
      pair('境内发货人', bl(s.shipperName || project.customerName), '境外收货人', bl(s.consigneeName)),
      pair('起运港 / 离境口岸', bl(s.origin), '目的港 / 指运港', bl(s.destPort)),
      pair('贸易条款', bl(s.tradeTerm), '总毛重 (kg)', bl(s.grossWeight)),
      pair('总件数', bl(s.packages), '总体积 (CBM)', bl(s.volume)),
      sec('二、HS 申报明细'),
      hTr([['序号', 1, 'h'], ['品名', 5, 'h'], ['HS 编码', 1, 'h'], ['监管条件', 1, 'h']])];
    (hsItems || []).forEach((it, i) => r.push(hTr([[i + 1, 1, ''], [bl(it.name), 5, ''], [bl(it.hs), 1, ''], [bl(it.reg) || '—', 1, '']])));
    if (!(hsItems || []).length) r.push(hTr([['（HS 明细见「审核 · HS编码」步录入后此处自动列出）', 8, '']]));
    // P9：条款说明 + 出口/进口报关责任说明（additive；空说明不输出空行）
    const declResp = responsibilitiesFor(s.tradeTerm);
    const declNote = docNotesFor(s.tradeTerm, 'decl');
    const declDuty = (declResp.exportCustoms || declResp.importCustoms)
      ? '出口报关：' + (declResp.exportCustoms || '—') + '；进口清关：' + (declResp.importCustoms || '—') : '';
    r.push(sec('三、申报要素'),
      full('申报要素', (hsItems || []).map(it => bl(it.el)).filter(Boolean).join('；') || '　—'),
      ...(declNote ? [full('条款说明', declNote)] : []),
      ...(declDuty ? [full('报关责任', declDuty)] : []),
      sign('制单'));
    return wrap(r);
  }
  // P9：提单草稿追加运费预付/到付标识 + 条款说明（additive；EXW 等未列明条款不出标识行）
  const FREIGHT_MARK = { CIF: 'Freight Prepaid', CFR: 'Freight Prepaid', DDP: 'Freight Prepaid', DAP: 'Freight Prepaid', FOB: 'Freight Collect' };
  const freightMark = FREIGHT_MARK[String(s.tradeTerm == null ? '' : s.tradeTerm).trim().toUpperCase()] || '';
  const incoNoteBl = docNotesFor(s.tradeTerm, 'bl');
  const r = [title('提 单 草 稿（B/L DRAFT）'), meta(), ...makerRow(), sec('一、托运人 / 收货人 / 通知人'),
    pair('Shipper 托运人', bl(s.shipperName || project.customerName), 'Consignee 收货人', bl(s.consigneeName)),
    full('Notify 通知人', bl(s.consigneeInfo) || '　—'),
    sec('二、运输 / 货物'),
    pair('装货港', bl(s.origin), '卸货港', bl(s.destPort)),
    pair('船公司', bl(bkCar) || '　—', '订舱号 S/O', bl(bkSo) || '　—'),
    full('船名 / 航次', bl(bkVessel) || '　—'),
    pair('箱型 × 箱量', bl(s.containerType) + ' × ' + bl(s.quantity), '运费条款', bl(s.tradeTerm)),
    pair('货物品名', bl(s.cargoNameCn), '毛重 / 体积', bl(s.grossWeight) + ' kg / ' + bl(s.volume) + ' CBM'),
    sec('三、提单信息'),
    pair('提单号 B/L No.', bl(fieldOf(9, 'blNo')) || '　—', '放单方式', bl(fieldOf(9, 'releaseType')) || '正本提单'),
    full('备　　注', '本提单为草稿，核对无误并经收货人确认后交船公司出具正本。'),
    ...(freightMark ? [full('运费标识', freightMark)] : []),
    ...(incoNoteBl ? [full('条款说明', incoNoteBl)] : []),
    sign('货代')];
  return wrap(r);
}

function register(app) {
  // 模板 CRUD（主账户）
  // P1-9：列表读放开给 documents 模块用户（子账户导出需先能拉到模板下拉）。
  // allTemplatesFor 对任何人含 BUILTINS + 本公司模板，故放开安全；写操作（POST/PUT/DELETE）仍 requireMain。
  app.get('/api/doc-templates', authUser, requireModule('documents'), (req, res) => {
    try {
      const list = allTemplatesFor(req.user).map(t => {
        const v = tplView(t);
        v.hasFormat = hasFormatOf(t); // 是否有可编辑的格式（前端据此显示「调整格式」入口）
        return v;
      });
      res.json({ templates: list });
    } catch (e) { fail(res, e); }
  });

  // 预览模板（只读，documents 模块即可）：用户问「每个模板能不能点进去看模板的样子」
  // GET /api/doc-templates/:id/preview[?projectId=xxx]
  //   → { id, name, docType, tplKind, builtin, title, headRows, vars, html }
  // html 由 buildTemplateTable 生成 —— 与导出共用同一段渲染代码，保证「看到的就是导出的」。
  app.get('/api/doc-templates/:id/preview', authUser, requireModule('documents'), (req, res) => {
    try {
      const tpl = findTemplateFor(req.user, req.params.id);
      if (!tpl) throw httpError(404, 'not_found');
      const q = req.query || {};
      const pid = str(q.projectId, 60);
      let vars = null, quotes = [];
      // 优先用真实订单数据（?projectId=），取不到则回落到写实样例值
      if (pid) {
        const project = data.projects[pid];
        if (project && !project.deleted && notify.canAccessProject(req.user, pid)) {
          const shipment = data.shipments[pid] || {};
          const doc = Object.values(data.documents || {}).find(d => d && d.projectId === pid && !d.deleted) || null;
          const company = req.user.companyId ? (data.companies[req.user.companyId] || {}) : {};
          const real = docVars(doc, project, shipment, req.user, company);
          // 真实值优先，缺失的键回落到样例值（预览不至于大片空白）
          vars = Object.assign({}, SAMPLE_VARS);
          Object.keys(real).forEach(k => { if (real[k] !== '' && real[k] != null) vars[k] = real[k]; });
          quotes = Object.values(data.quotes || {}).filter(x => x && x.projectId === pid && !x.deleted);
        }
      }
      if (!vars) { vars = Object.assign({}, SAMPLE_VARS); quotes = SAMPLE_QUOTES.slice(); }
      const sd = tpl.sheetDef || {};
      res.json({
        id: tpl.id, name: tpl.name, docType: tpl.docType, tplKind: tpl.tplKind, builtin: !!tpl.builtin,
        title: sd.title || '', headRows: Array.isArray(sd.headRows) ? sd.headRows : [],
        vars, html: buildTemplateTable(tpl, vars, quotes)
      });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/doc-templates', authUser, requireMain, (req, res) => {
    try {
      const b = req.body || {};
      const name = str(b.name, 80); if (!name) throw httpError(400, 'missing_name');
      const id = newId('dtp');
      const tpl = {
        id, companyId: req.user.companyId, name, docType: str(b.docType, 20) || 'OTHER', tplKind: str(b.tplKind, 20) || b.docType || 'CUSTOM',
        // 同样校验 sheetDef 形状：畸形模板进库后，导出时 renderTemplateXml 会崩（用户最关键的动作炸掉）
        sheetDef: validateSheetDef(b.sheetDef && typeof b.sheetDef === 'object' ? b.sheetDef : { title: name, headRows: [] }),
        enabled: b.enabled !== false, builtin: false, createdAt: Date.now()
      };
      data.docTemplates[id] = tpl; persist();
      logOp(req.user, { action: 'CREATE', entity: 'DOC_TEMPLATE', entityId: id, summary: '新建单证模板 ' + name });
      persist();
      res.json({ template: tplView(tpl) });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/doc-templates/:id', authUser, requireMain, (req, res) => {
    try {
      const id = req.params.id;
      // 内置模板只读：PUT 内置 id → 409 builtin_readonly（提示可复制为自定义模板后再改）
      if (BUILTINS.some(t => t.id === id)) {
        throw httpError(409, 'builtin_readonly', { message: '内置模板不可修改，请先「复制为自定义模板」再编辑' });
      }
      const t = data.docTemplates[id];
      if (!t || t.companyId !== req.user.companyId) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) { const n = str(b.name, 80); if (!n) throw httpError(400, 'missing_name'); t.name = n; }
      if (b.docType !== undefined) t.docType = str(b.docType, 20) || t.docType;
      if (b.tplKind !== undefined) t.tplKind = str(b.tplKind, 20) || t.tplKind;
      // sheetDef 形状校验：非法 → 400 invalid_sheetdef（畸形模板绝不入库）
      if (b.sheetDef !== undefined) t.sheetDef = validateSheetDef(b.sheetDef, t.sheetDef);
      if (b.enabled !== undefined) t.enabled = !!b.enabled;
      t.updatedAt = Date.now(); persist();
      logOp(req.user, { action: 'UPDATE', entity: 'DOC_TEMPLATE', entityId: t.id, summary: '修改单证模板 ' + (t.name || '') });
      persist();
      res.json({ template: tplView(t) });
    } catch (e) { fail(res, e); }
  });

  // 复制模板为本公司自定义模板（内置模板亦可复制）——内置只读的正解：先复制再改
  app.post('/api/doc-templates/:id/duplicate', authUser, requireMain, (req, res) => {
    try {
      const src = findTemplateFor(req.user, req.params.id);
      if (!src) throw httpError(404, 'not_found');
      const id = newId('dtp');
      const sd = src.sheetDef || {};
      const tpl = {
        id, companyId: req.user.companyId,
        name: (str(src.name, 70) || '单证模板') + '（副本）',
        docType: str(src.docType, 20) || 'OTHER', tplKind: str(src.tplKind, 20) || 'CUSTOM',
        sheetDef: validateSheetDef({
          title: sd.title || src.name || '',
          headRows: Array.isArray(sd.headRows) ? sd.headRows : [],
          tableFrom: sd.tableFrom
        }),
        enabled: src.enabled !== false, builtin: false, createdAt: Date.now()
      };
      data.docTemplates[id] = tpl; persist();
      logOp(req.user, { action: 'CREATE', entity: 'DOC_TEMPLATE', entityId: id, summary: '复制单证模板 ' + (src.name || '') + ' 为自定义模板' });
      persist();
      res.json({ template: tplView(tpl) });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/doc-templates/:id', authUser, requireMain, (req, res) => {
    try {
      const t = data.docTemplates[req.params.id];
      // 内置模板不在 data.docTemplates 里 → 同样 404（删除语义与既有保持一致：内置不可删）
      if (!t || t.companyId !== req.user.companyId) throw httpError(404, 'not_found');
      delete data.docTemplates[t.id]; persist();
      logOp(req.user, { action: 'DELETE', entity: 'DOC_TEMPLATE', entityId: t.id, summary: '删除单证模板 ' + (t.name || '') });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 按模板渲染导出（authUser + documents 模块）
  app.post('/api/documents/:did/export', authUser, requireModule('documents'), (req, res) => {
    try {
      const doc = data.documents[req.params.did];
      if (!doc || doc.deleted) throw httpError(404, 'not_found');
      // 2026-11-26 P0：导出是完整数据出口，必须与单证列表共用可见判据。
      // 原来只查 requireModule('documents')（isMain 恒通过），外部参与方可凭 docId 导出别家单据。
      if (!docRoutes.canViewDoc(req.user, doc)) throw httpError(404, 'not_found');
      // canViewDoc 对 FORWARDER 恒放行（公司内部角色看全部单证的既定口径），但导出带完整数据，
      // 必须再过一层项目公司边界，堵住「列表能看但跨公司导出」——列表口径不变，仅导出收紧。
      if (doc.projectId) {
        const docProject = data.projects[doc.projectId];
        if (docProject && !mrRoutes.canAccessAttachmentProject(req.user, docProject)) throw httpError(403, 'cross_tenant_forbidden');
      }
      const tplId = String((req.query || {}).tplId || (req.body || {}).tplId || '');
      const tpl = allTemplatesFor(req.user).find(t => t.id === tplId);
      if (!tpl) throw httpError(400, 'tpl_not_found');
      const project = doc.projectId ? (data.projects[doc.projectId] || {}) : {};
      const shipment = doc.projectId ? (data.shipments[doc.projectId] || {}) : {};
      const company = req.user.companyId ? (data.companies[req.user.companyId] || {}) : {};
      const vars = docVars(doc, project, shipment, req.user, company);
      const quotes = doc.projectId ? Object.values(data.quotes).filter(q => q.projectId === doc.projectId && !q.deleted) : [];
      const xml = renderTemplateXml(tpl, vars, quotes);
      const fname = (tpl.name || 'doc').replace(/[\\/:*?"<>|]/g, '_');
      // 真·xlsx：原先 send(html) + vnd.ms-excel 会被 Excel/WPS 判为「格式与扩展名不匹配」
      xlsx.sendXlsx(res, xlsx.toXlsx(xml, tpl.name || '单证'), fname);
      logOp(req.user, { action: 'EXPORT', entity: 'DOCUMENT', entityId: doc.id, summary: '按模板《' + tpl.name + '》导出单证 ' + (doc.title || '') });
      persist();
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第六期单证模板路由已注册（doc-templates 4 + export 1，共 5 个端点）');
}

/* 项目单据 Excel 导出端点（托运单/装箱单/VGM/报关数据包/提单草稿） */
function registerDocExport(app) {
  app.get('/api/projects/:pid/export-doc', authUser, requireModule('documents'), (req, res) => {
    try {
      const pid = req.params.pid;
      const project = data.projects[pid];
      if (!project || project.deleted) throw httpError(404, 'not_found');
      // 2026-11-26 P0：整票单据导出是完整数据出口，原来只查 requireModule('documents')
      // （isMain 恒通过），任意登录用户可凭 pid 导出别家整票数据。分层判据：
      //   ADMIN 放行；FORWARDER 走公司边界（canAccessAttachmentProject）；
      //   外部角色须是该项目的参与方或成员，防止跨项目枚举。
      const u = req.user;
      if (!mrRoutes.canAccessAttachmentProject(u, project)) throw httpError(403, 'cross_tenant_forbidden');
      if (u.role !== 'ADMIN' && u.role !== 'FORWARDER') {
        const isParticipant = (project.participants || []).some(pt => !pt.removed && pt.userId === u.id);
        const isMember = Object.values(data.members || {}).some(m => !m.deleted && m.projectId === pid && m.userId === u.id);
        if (!isParticipant && !isMember) throw httpError(403, 'forbidden');
      }
      const shipment = data.shipments[pid] || {};
      const type = String(req.query.type || 'BOOKING').toUpperCase();
      if (['BOOKING', 'PACKING', 'VGM', 'DECL', 'BL'].indexOf(type) < 0) throw httpError(400, 'invalid_doc_type');
      const steps = Object.values(data.steps).filter(s => s.projectId === pid && !s.deleted);
      const fieldOf = (idx, k) => { const st = steps.find(s => s.stepIndex === idx); try { return (JSON.parse((st && st.fieldsJson) || '{}'))[k] || ''; } catch (e) { return ''; } };
      let hsItems = [];
      try { hsItems = JSON.parse((steps.find(s => s.stepIndex === 3) || {}).fieldsJson || '{}').items || []; } catch (e) { hsItems = []; }
      // 制单公司名取企业资料（主账户 profile），让托运单/装箱单/VGM/报关包/提单都带本方抬头
      const companyName = (resolveCompanyProfile(req.user) || {}).companyName || '';
      const xml = buildDocXml(type, { project, shipment, fieldOf, hsItems, companyName });
      const names = { BOOKING: '托运单(托书)', PACKING: '装箱单', VGM: 'VGM申报', DECL: '报关数据包', BL: '提单草稿' };
      const fname = (names[type] || '单据') + '_' + (project.orderNo || pid);
      xlsx.sendXlsx(res, xlsx.toXlsx(xml, names[type] || '单据'), fname);
      logOp(req.user, { action: 'EXPORT', entity: 'PROJECT', entityId: pid, summary: '导出' + (names[type] || type) });
      persist();
    } catch (e) { fail(res, e); }
  });
}
module.exports = register;
module.exports.registerDocExport = registerDocExport;
module.exports.buildDocXml = buildDocXml;
module.exports.renderTemplateXml = renderTemplateXml;
module.exports.docVars = docVars; // 供导出公司名回归测试直接断言变量字典（纯函数）
