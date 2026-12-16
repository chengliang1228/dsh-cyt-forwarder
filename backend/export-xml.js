// 单证导出：零依赖纯字符串生成。
// 早期版本用 SpreadsheetML 2003（下方 xm* / cell / row / sheetXml / workbookXml 等工具仍在，供兼容），
// 但现代 Excel/WPS 常拒绝打开该格式（"文件格式与扩展名不匹配"）。
// 现所有 .xls 导出统一改为「HTML <table> 包进 .xls 信封」方案（buildQuoteXls / buildDebitNoteXml /
// buildBillDetailXml / buildFeeListXml 经 tableXlsWrap 输出），Excel/WPS 可直接打开。
const SS_NS = 'urn:schemas-microsoft-com:office:spreadsheet';

/** XML 转义 + 剥离 XML 1.0 非法控制字符（防止 Excel 打开报"需要修复"） */
function xmlEscape(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

function numXml(v) {
  const n = Number(v);
  return isFinite(n) ? String(n) : '0';
}

/** 单元格：空值 → 空 Cell（占位保列序）；type='Number' → 数字单元格；merge=N → 向右跨 N 列合并（做表单标题/分区用） */
function cell(value, style, type, merge) {
  const sid = style ? ' ss:StyleID="' + xmlEscape(style) + '"' : '';
  const mg = (merge && merge > 0) ? ' ss:MergeAcross="' + merge + '"' : '';
  if (value === undefined || value === null || value === '') return '<Cell' + sid + mg + '/>';
  if (type === 'Number') return '<Cell' + sid + mg + '><Data ss:Type="Number">' + numXml(value) + '</Data></Cell>';
  return '<Cell' + sid + mg + '><Data ss:Type="String">' + xmlEscape(value) + '</Data></Cell>';
}

function row(cells) { return '<Row>' + cells.join('') + '</Row>'; }

const STYLES_XML = '<Styles>'
  + '<Style ss:ID="Normal" ss:Name="Normal"><Font ss:FontName="宋体" x:CharSet="134" ss:Size="11"/><Alignment ss:Vertical="Center"/></Style>'
  + '<Style ss:ID="sTitle"><Font ss:Bold="1" ss:Size="16" ss:FontName="宋体" x:CharSet="134"/><Alignment ss:Horizontal="Center" ss:Vertical="Center"/></Style>'
  + '<Style ss:ID="sHeader"><Font ss:Bold="1" ss:FontName="宋体" x:CharSet="134"/><Interior ss:Color="#DCE6F1" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sLabel"><Font ss:Bold="1" ss:FontName="宋体" x:CharSet="134"/><Alignment ss:Vertical="Center"/></Style>'
  + '<Style ss:ID="sSec"><Font ss:Bold="1" ss:FontName="宋体" x:CharSet="134"/><Interior ss:Color="#DCE6F1" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sL"><Font ss:Bold="1" ss:FontName="宋体" x:CharSet="134"/><Alignment ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sV"><Alignment ss:Vertical="Center" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sVC"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sVN"><NumberFormat ss:Format="#,##0.00"/><Alignment ss:Horizontal="Right" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '<Style ss:ID="sText"><Alignment ss:Vertical="Center" ss:WrapText="1"/></Style>'
  + '<Style ss:ID="sNum"><NumberFormat ss:Format="#,##0.00"/><Alignment ss:Horizontal="Right" ss:Vertical="Center"/></Style>'
  + '<Style ss:ID="sTotal"><Font ss:Bold="1" ss:FontName="宋体" x:CharSet="134"/><NumberFormat ss:Format="#,##0.00"/><Alignment ss:Horizontal="Right" ss:Vertical="Center"/><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>'
  + '</Styles>';

function sheetXml(name, colWidths, rowsXml) {
  const cols = '<Columns>' + colWidths.map(w => '<Column ss:Width="' + w + '"/>').join('') + '</Columns>';
  const table = '<Table ss:ExpandedColumnCount="' + colWidths.length + '" ss:ExpandedRowCount="' + rowsXml.length
    + '" x:FullColumns="1" x:FullRows="1">' + cols + rowsXml.join('') + '</Table>';
  return '<Worksheet ss:Name="' + xmlEscape(name) + '">' + table + '</Worksheet>';
}

function workbookXml(sheets) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<?mso-application progid="Excel.Sheet"?>\n'
    + '<Workbook xmlns="' + SS_NS + '" xmlns:o="urn:schemas-microsoft-com:office:office"'
    + ' xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="' + SS_NS + '"'
    + ' xmlns:html="http://www.w3.org/TR/REC-html40">'
    + STYLES_XML
    + sheets.join('')
    + '</Workbook>';
}

function billStatusCn(bill) {
  if (bill.status === 'WRITEOFF') return '已核销';
  if (bill.status === 'INVOICED') return (bill.paidAmount || 0) > 0 ? '已开票（部分核销）' : '已开票（未核销）';
  return '未开票';
}

/** 账单类版面共用骨架：标题 → 单据头 → 费用明细表 → 合计 → 公司信息块 → 脚注 */
function billSheetXml(bill, project, ctx, sheetName, extraHeadRows) {
  ctx = ctx || {};
  const W = [8, 30, 16, 46];
  const rows = [];
  rows.push(row([cell('借记通知单（DEBIT NOTE）', 'sTitle'), cell(''), cell(''), cell('')]));
  rows.push(row([cell(''), cell(''), cell(''), cell('')]));
  const head = [['Bill No', bill.billNo || '']];
  head.push(['日期', ctx.exportedAt ? String(ctx.exportedAt).slice(0, 10) : '']);
  head.push(['Order No', project.orderNo || '（未编号）']);
  head.push(['订单名', project.name || '']);
  head.push(['客户', bill.partyName || project.customerName || '']);
  head.push(['币种', bill.currency || '']);
  head.push(['到期日', bill.dueDate || '']);
  head.forEach(([k, v]) => rows.push(row([cell(k, 'sLabel'), cell(v, 'sText'), cell(''), cell('')])));
  (extraHeadRows || []).forEach(r => {
    rows.push(row([
      cell(r[0], 'sLabel'),
      r[2] === 'Number' ? cell(r[1], 'sNum', 'Number') : cell(r[1], 'sText'),
      cell(''), cell('')
    ]));
  });
  rows.push(row([cell(''), cell(''), cell(''), cell('')]));
  rows.push(row([cell('序号', 'sHeader'), cell('费用项目', 'sHeader'), cell('金额', 'sHeader'), cell('备注', 'sHeader')]));
  (bill.items || []).forEach((it, i) => {
    rows.push(row([
      cell(i + 1, null, 'Number'),
      cell(it.label || '', 'sText'),
      cell(it.amount, 'sNum', 'Number'),
      cell(it.note || '', 'sText')
    ]));
  });
  rows.push(row([cell(''), cell('合计', 'sTotal'), cell(bill.amount, 'sTotal', 'Number'), cell('')]));
  rows.push(row([cell(''), cell(''), cell(''), cell('')]));
  const company = [
    ['公司名称', ctx.companyName], ['公司代码', ctx.companyCode], ['地址', ctx.companyAddr],
    ['电话', ctx.companyPhone], ['联系人', ctx.companyContact]
  ];
  company.forEach(([k, v]) => rows.push(row([cell(k, 'sLabel'), cell(v || '', 'sText'), cell(''), cell('')])));
  rows.push(row([cell(''), cell(''), cell(''), cell('')]));
  rows.push(row([cell('导出人：' + (ctx.exporterName || '') + '　导出时间：' + (ctx.exportedAt || ''), 'sText'), cell(''), cell(''), cell('')]));
  return sheetXml(sheetName, W, rows);
}

/** DEBIT_NOTE 借记通知单（给客户）—— HTML 表格 .xls（现代 Excel/WPS 直接打开，无「修复」提示） */
function buildDebitNoteXml(bill, project, ctx) {
  ctx = ctx || {}; bill = bill || {}; project = project || {};
  const E = hEsc;
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="4" align="center" style="font-size:16px;font-weight:bold">借记通知单（DEBIT NOTE）</td></tr>';
  h += '<tr><td colspan="4"></td></tr>';
  const head = [
    ['Bill No', bill.billNo || ''],
    ['日期', (function () { if (!bill.createdAt) return ''; const t = new Date(bill.createdAt); const p = n => String(n).padStart(2, '0'); return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()); })()],
    ['Order No', project.orderNo || '（未编号）'],
    ['订单名', project.name || ''],
    ['客户', bill.partyName || project.customerName || ''],
    ['币种', bill.currency || ''],
    ['到期日', bill.dueDate || '']
  ];
  head.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="3">' + E(kv[1]) + '</td></tr>'; });
  h += '<tr><td colspan="4"></td></tr>';
  h += '<tr style="background:#DCE6F1"><td><b>序号</b></td><td><b>费用项目</b></td><td><b>金额</b></td><td><b>备注</b></td></tr>';
  (bill.items || []).forEach(function (it, i) {
    h += '<tr><td>' + (i + 1) + '</td><td>' + E(it.label || '') + '</td><td>' + E(it.amount) + '</td><td>' + E(it.note || '') + '</td></tr>';
  });
  h += '<tr><td></td><td align="right"><b>合计</b></td><td><b>' + E(bill.amount) + '</b></td><td></td></tr>';
  h += '<tr><td colspan="4"></td></tr>';
  const company = [
    ['公司名称', ctx.companyName], ['公司代码', ctx.companyCode], ['地址', ctx.companyAddr],
    ['电话', ctx.companyPhone], ['联系人', ctx.companyContact]
  ];
  company.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="3">' + E(kv[1] || '') + '</td></tr>'; });
  h += '<tr><td colspan="4">导出人：' + E(ctx.exporterName || '') + '　导出时间：' + E(ctx.exportedAt || '') + '</td></tr>';
  h += '</table>';
  return tableXlsWrap(h);
}

/** BILL_DETAIL 账单明细（内部）：DEBIT_NOTE 全部字段 + 方向/对方/锁定汇率/CNY 折算/已核销/未核余额/状态/发票号 */
function buildBillDetailXml(bill, project, ctx) {
  ctx = ctx || {}; bill = bill || {}; project = project || {};
  const E = hEsc;
  const extra = [
    ['方向', bill.direction === 'AP' ? '应付（AP）' : '应收（AR）'],
    ['对方名称', bill.partyName || ''],
    ['锁定汇率', bill.fxRate],
    ['汇率日', bill.fxDate || ''],
    ['CNY 折算额', bill.cnyAmount],
    ['已核销额', bill.paidAmount || 0],
    ['未核余额', round2((bill.amount || 0) - (bill.paidAmount || 0))],
    ['账单状态', billStatusCn(bill)],
    ['关联发票号', (bill.invoiceNos || []).join('、') || '无']
  ];
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="4" align="center" style="font-size:16px;font-weight:bold">账单明细（BILL DETAIL）</td></tr>';
  h += '<tr><td colspan="4"></td></tr>';
  const head = [
    ['Bill No', bill.billNo || ''],
    ['日期', (function () { if (!bill.createdAt) return ''; const t = new Date(bill.createdAt); const p = n => String(n).padStart(2, '0'); return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()); })()],
    ['Order No', project.orderNo || '（未编号）'],
    ['订单名', project.name || ''],
    ['客户', bill.partyName || project.customerName || ''],
    ['币种', bill.currency || ''],
    ['到期日', bill.dueDate || '']
  ];
  head.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="3">' + E(kv[1]) + '</td></tr>'; });
  extra.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="3">' + E(kv[1]) + '</td></tr>'; });
  h += '<tr><td colspan="4"></td></tr>';
  h += '<tr style="background:#DCE6F1"><td><b>序号</b></td><td><b>费用项目</b></td><td><b>金额</b></td><td><b>备注</b></td></tr>';
  (bill.items || []).forEach(function (it, i) {
    h += '<tr><td>' + (i + 1) + '</td><td>' + E(it.label || '') + '</td><td>' + E(it.amount) + '</td><td>' + E(it.note || '') + '</td></tr>';
  });
  h += '<tr><td></td><td align="right"><b>合计</b></td><td><b>' + E(bill.amount) + '</b></td><td></td></tr>';
  h += '<tr><td colspan="4"></td></tr>';
  const company = [
    ['公司名称', ctx.companyName], ['公司代码', ctx.companyCode], ['地址', ctx.companyAddr],
    ['电话', ctx.companyPhone], ['联系人', ctx.companyContact]
  ];
  company.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="3">' + E(kv[1] || '') + '</td></tr>'; });
  h += '<tr><td colspan="4">导出人：' + E(ctx.exporterName || '') + '　导出时间：' + E(ctx.exportedAt || '') + '</td></tr>';
  h += '</table>';
  return tableXlsWrap(h);
}

/** FEE_LIST 费用清单（按订单）—— HTML 表格 .xls */
function buildFeeListXml(project, quotes, shipment, ctx) {
  ctx = ctx || {}; shipment = shipment || {}; project = project || {};
  const E = hEsc;
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="5" align="center" style="font-size:16px;font-weight:bold">费用清单（FEE LIST）</td></tr>';
  h += '<tr><td colspan="5"></td></tr>';
  const head = [
    ['Order No', project.orderNo || '（未编号）'],
    ['订单名', project.name || ''],
    ['客户', project.customerName || ''],
    ['起运港', shipment.origin || ''],
    ['目的港', shipment.destPort || '']
  ];
  head.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="4">' + E(kv[1]) + '</td></tr>'; });
  h += '<tr><td colspan="5"></td></tr>';
  h += '<tr style="background:#DCE6F1"><td><b>序号</b></td><td><b>费用项目</b></td><td><b>金额</b></td><td><b>计费说明</b></td><td><b>依据链接</b></td></tr>';
  let total = 0;
  (quotes || []).forEach(function (q, i) {
    total = round2(total + (Number(q.amount) || 0));
    h += '<tr><td>' + (i + 1) + '</td><td>' + E(q.label || '') + '</td><td>' + E(q.amount) + '</td><td>' + E(q.note || '') + '</td><td>' + E(q.basisUrl || '') + '</td></tr>';
  });
  h += '<tr><td></td><td align="right"><b>合计</b></td><td><b>' + E(total) + '</b></td><td colspan="2"></td></tr>';
  h += '<tr><td colspan="5"></td></tr>';
  // 公司信息块（与 DEBIT_NOTE 同口径）：本方名称取企业资料，不写死注册旧名
  const company = [
    ['公司名称', ctx.companyName], ['公司代码', ctx.companyCode], ['地址', ctx.companyAddr],
    ['电话', ctx.companyPhone], ['联系人', ctx.companyContact]
  ];
  company.forEach(function (kv) { h += '<tr><td><b>' + E(kv[0]) + '</b></td><td colspan="4">' + E(kv[1] || '') + '</td></tr>'; });
  h += '<tr><td colspan="5">导出人：' + E(ctx.exporterName || '') + '　导出时间：' + E(ctx.exportedAt || '') + '</td></tr>';
  h += '</table>';
  return tableXlsWrap(h);
}

// 第三期报表中心复用基础拼装函数（site-spec-v3-delta 8.1-5）：函数体一行不改，仅导出
module.exports = {
  xmlEscape, cell, row, sheetXml, workbookXml,
  buildDebitNoteXml, buildBillDetailXml, buildFeeListXml, buildQuoteXls,
  tableXlsWrap, hEsc
};

// ==========================================================================
// 所有 .xls 导出统一走「HTML 表格包进 .xls 信封」方案（tableXlsWrap）。
// 背景：SpreadsheetML 2003 在部分 Excel/WPS 版本会被拒开（"文件格式与扩展名不匹配"）；
// HTML <table> 被 Excel/WPS 原生支持，可直接打开，无「修复」提示。
// ==========================================================================
function hEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '') // 剥离控制字符，否则 Excel 打开报“修复”
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/** 将若干 HTML <table> 包进 Excel/WPS 可直接打开的 .xls 信封（DOCTYPE + meta + body） */
function tableXlsWrap(innerHtml) {
  return '<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" '
    + 'xmlns:x="urn:schemas-microsoft-com:office:excel" '
    + 'xmlns="http://www.w3.org/TR/REC-html40"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>'
    + innerHtml + '</body></html>';
}
function buildQuoteXls(inq, items, ctx) {
  // 兼容两种传法：ctx 对象，或直接传公司名字符串（调用方只需传本方名时更省事）
  if (typeof ctx === 'string') ctx = { companyName: ctx };
  ctx = ctx || {};
  const head = [
    ['询价单号', inq.inquiryNo || inq.id],
    ['客户', inq.inquirer || ''],
    ['航线', (inq.originPort || '') + ' → ' + (inq.destPort || '')],
    ['箱型', inq.containerType || ''],
    ['货值（元，用于估算保险）', inq.cargoValue != null ? (inq.cargoValue + ' 元') : '未提供'],
    ['报价日期', new Date().toLocaleDateString('zh-CN')]
  ];
  let h = '<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;font-family:宋体">';
  h += '<tr><td colspan="8" align="center" style="font-size:16px;font-weight:bold">报价单（QUOTATION）</td></tr>';
  head.forEach(function (kv) {
    h += '<tr><td><b>' + hEsc(kv[0]) + '</b></td><td colspan="7">' + hEsc(kv[1]) + '</td></tr>';
  });
  h += '<tr style="background:#DCE6F1">'
    + '<td><b>序号</b></td><td><b>费用项目</b></td><td><b>数量</b></td><td><b>单位</b></td>'
    + '<td><b>单价</b></td><td><b>币种</b></td><td><b>金额</b></td><td><b>备注</b></td></tr>';
  const totals = {};
  (items || []).forEach(function (it, i) {
    // 数量语义与前端一致：只有「未填」按 1；明确填 0 就是 0（旧写法把 0 改成 1，金额虚增）
    const amt = round2((Number(it.price) || 0) * (it.qty === '' || it.qty == null ? 1 : (Number(it.qty) || 0)));
    const cur = it.currency || 'CNY';
    totals[cur] = round2((totals[cur] || 0) + amt);
    h += '<tr><td>' + (i + 1) + '</td>'
      + '<td>' + hEsc(it.label || '') + '</td>'
      + '<td>' + hEsc(isFinite(it.qty) ? it.qty : '') + '</td>'
      + '<td>' + hEsc(it.unit || '') + '</td>'
      + '<td>' + hEsc(isFinite(it.price) ? it.price : '') + '</td>'
      + '<td>' + hEsc(cur) + '</td>'
      + '<td>' + amt + '</td>'
      + '<td>' + hEsc(it.note || '') + '</td></tr>';
  });
  if (!items || !items.length) h += '<tr><td colspan="8">（暂无报价明细）</td></tr>';
  Object.keys(totals).forEach(function (cur) {
    h += '<tr><td colspan="6" align="right"><b>' + hEsc(cur) + ' 合计</b></td><td colspan="2"><b>' + totals[cur] + '</b></td></tr>';
  });
  // 公司信息块（与 DEBIT_NOTE 同口径）：本方名称来自企业资料，不写死注册旧名
  const company = [
    ['公司名称', ctx.companyName], ['公司代码', ctx.companyCode], ['地址', ctx.companyAddr],
    ['电话', ctx.companyPhone], ['联系人', ctx.companyContact]
  ];
  company.forEach(function (kv) {
    h += '<tr><td><b>' + hEsc(kv[0]) + '</b></td><td colspan="7">' + hEsc(kv[1] || '') + '</td></tr>';
  });
  h += '<tr><td colspan="8">导出时间：' + hEsc(new Date().toLocaleString('zh-CN')) + '</td></tr>';
  h += '</table>';
  return tableXlsWrap(h);
}
