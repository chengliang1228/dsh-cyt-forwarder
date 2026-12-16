// xlsx-lite.js —— 零依赖真·XLSX 生成器（OOXML + ZIP，仅用 Node 内置 zlib）
//
// 为什么需要它：
//   历史实现把所有「导出 Excel」做成了「HTML <table> 包进 .xls 信封」（见 export-xml.js 的 tableXlsWrap）。
//   该做法的后果是 —— Excel 打开必弹「文件格式与扩展名不匹配」，WPS 新版直接拒绝打开，
//   部分环境双击后变成网页。用户反馈「导出的 Excel 全都打不开」即由此而来。
//   本模块输出的是标准 ECMA-376 工作簿（zip 容器 + xl/worksheets/sheet1.xml），
//   Excel / WPS / Numbers / Google Sheets 均可无警告直接打开。
//
// 用法：
//   const { toXlsx, buildXlsx } = require('./xlsx-lite');
//   const buf = toXlsx(htmlString);            // 把导出现有的 HTML 表格转成 xlsx Buffer
//   const buf2 = buildXlsx([{ name:'报价单', rows:[[{v:'标题',s:'title'}]] }]);
//
// 设计取舍：不引入 exceljs / xlsx 等第三方包（项目承诺零原生依赖、零新依赖），
// 自己写 ZIP + OOXML。字符串一律用 inlineStr，省掉 sharedStrings 的复杂度。

const zlib = require('zlib');

/* ---------------- ZIP 容器 ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** files: [{ name: 'xl/workbook.xml', data: Buffer|string }] → ZIP Buffer（deflate 压缩） */
function zipSync(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  // DOS 时间戳：固定为 1980-01-01 00:00，避免不同机器时区导致的产物不一致
  const dosTime = 0;
  const dosDate = (1 << 5) | 1;

  files.forEach(f => {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // local file header signature
    local.writeUInt16LE(20, 4);           // version needed
    local.writeUInt16LE(0x0800, 6);       // flags: UTF-8 文件名
    local.writeUInt16LE(8, 8);            // method: deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, deflated);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);      // central directory signature
    cd.writeUInt16LE(20, 4);              // version made by
    cd.writeUInt16LE(20, 6);              // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(deflated.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);              // extra len
    cd.writeUInt16LE(0, 32);              // comment len
    cd.writeUInt16LE(0, 34);              // disk number
    cd.writeUInt16LE(0, 36);              // internal attrs
    cd.writeUInt32LE(0, 38);              // external attrs
    cd.writeUInt32LE(offset, 42);         // local header offset
    central.push(Buffer.concat([cd, nameBuf]));

    offset += local.length + nameBuf.length + deflated.length;
  });

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([Buffer.concat(chunks), centralBuf, end]);
}

/* ---------------- OOXML 片段 ---------------- */

/** XML 转义 + 剥离 XML 1.0 非法控制字符（否则 Excel 报「需要修复」） */
function xEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colName(n) { // 1 → A, 27 → AA
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/* 样式表：索引即 cellXfs 下标，与下面 STYLES 顺序严格对应 */
const STYLE_INDEX = { normal: 0, title: 1, header: 2, label: 3, text: 4, num: 5, total: 6, warn: 7 };

const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<fonts count="5">'
  + '<font><sz val="10.5"/><name val="宋体"/><charset val="134"/></font>'                                        // 0 常规
  + '<font><b/><sz val="16"/><name val="宋体"/><charset val="134"/></font>'                                      // 1 标题
  + '<font><b/><sz val="10.5"/><name val="宋体"/><charset val="134"/></font>'                                    // 2 粗体
  + '<font><sz val="9"/><color rgb="FF8A93A6"/><name val="宋体"/><charset val="134"/></font>'                    // 3 脚注
  + '<font><b/><sz val="10.5"/><color rgb="FFC0392B"/><name val="宋体"/><charset val="134"/></font>'             // 4 警示
  + '</fonts>'
  + '<fills count="5">'
  + '<fill><patternFill patternType="none"/></fill>'
  + '<fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFDCE6F1"/><bgColor indexed="64"/></patternFill></fill>' // 表头底
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFF4F6FA"/><bgColor indexed="64"/></patternFill></fill>' // 浅底
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFFDECEA"/><bgColor indexed="64"/></patternFill></fill>' // 警示底
  + '</fills>'
  + '<borders count="3">'
  + '<border><left/><right/><top/><bottom/><diagonal/></border>'
  + '<border><left style="thin"><color rgb="FFB7C0CF"/></left><right style="thin"><color rgb="FFB7C0CF"/></right>'
  + '<top style="thin"><color rgb="FFB7C0CF"/></top><bottom style="thin"><color rgb="FFB7C0CF"/></bottom><diagonal/></border>'
  + '<border><left/><right/><top style="thin"><color rgb="FF333333"/></top><bottom/><diagonal/></border>'
  + '</borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="8">'
  // 0 normal
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"><alignment vertical="center" wrapText="1"/></xf>'
  // 1 title
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"><alignment horizontal="center" vertical="center"/></xf>'
  // 2 header
  + '<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
  // 3 label
  + '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center" wrapText="1"/></xf>'
  // 4 text
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"><alignment vertical="center" wrapText="1"/></xf>'
  // 5 num
  + '<xf numFmtId="4" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"><alignment horizontal="right" vertical="center"/></xf>'
  // 6 total
  + '<xf numFmtId="4" fontId="2" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"><alignment horizontal="right" vertical="center"/></xf>'
  // 7 warn
  + '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center" wrapText="1"/></xf>'
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

function sheetXml(rows, opts) {
  opts = opts || {};
  const colWidths = opts.colWidths || [];
  const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 1);
  const merges = [];
  const xmlRows = rows.map((cells, ri) => {
    const r = ri + 1;
    const cs = cells.map((c, ci) => {
      const cell = (c && typeof c === 'object') ? c : { v: c };
      const ref = colName(ci + 1) + r;
      const styleIdx = typeof cell.s === 'number' ? cell.s : (STYLE_INDEX[cell.s] || 0);
      const sAttr = ' s="' + styleIdx + '"';
      const v = cell.v;
      if (v === undefined || v === null || v === '') return '<c r="' + ref + '"' + sAttr + '/>';
      const isNum = (cell.t === 'n') || (typeof v === 'number' && isFinite(v));
      if (isNum) return '<c r="' + ref + '"' + sAttr + '><v>' + (Number(v) || 0) + '</v></c>';
      // 长文本加首尾空格保护，避免 Excel 把前导 0 / 等号当公式
      const txt = String(v);
      return '<c r="' + ref + '"' + sAttr + ' t="inlineStr"><is><t xml:space="preserve">' + xEsc(txt) + '</t></is></c>';
    }).join('');
    return '<row r="' + r + '"' + (opts.rowHeights && opts.rowHeights[ri] ? ' ht="' + opts.rowHeights[ri] + '" customHeight="1"' : '') + '>' + cs + '</row>';
  }).join('');

  // 合并单元格：cell.merge = 向右跨列数
  rows.forEach((cells, ri) => {
    cells.forEach((c, ci) => {
      const cell = (c && typeof c === 'object') ? c : null;
      const span = cell && cell.merge;
      if (span > 0) merges.push(colName(ci + 1) + (ri + 1) + ':' + colName(ci + 1 + span) + (ri + 1));
    });
  });

  const cols = colWidths.length
    ? '<cols>' + colWidths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols>'
    : '';
  const mergeXml = merges.length ? '<mergeCells count="' + merges.length + '">' + merges.map(m => '<mergeCell ref="' + m + '"/>').join('') + '</mergeCells>' : '';

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
    + '<sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="18"/>'
    + cols
    + '<sheetData>' + xmlRows + '</sheetData>'
    + mergeXml
    + '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>'
    + '<pageSetup paperSize="9" orientation="' + (opts.landscape ? 'landscape' : 'portrait') + '" fitToWidth="1" fitToHeight="0"/>'
    + '</worksheet>';
}

/** sheets: [{ name, rows, colWidths, landscape }] → xlsx Buffer */
function buildXlsx(sheets) {
  sheets = (sheets && sheets.length) ? sheets : [{ name: 'Sheet1', rows: [['（空）']] }];
  const files = [];

  files.push({ name: '[Content_Types].xml', data:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>' });

  files.push({ name: '_rels/.rels', data:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>' });

  files.push({ name: 'xl/workbook.xml', data:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets>' + sheets.map((s, i) => '<sheet name="' + xEsc((s.name || ('Sheet' + (i + 1))).slice(0, 31)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets>'
    + '</workbook>' });

  files.push({ name: 'xl/_rels/workbook.xml.rels', data:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('')
    + '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>' });

  files.push({ name: 'xl/styles.xml', data: STYLES_XML });
  sheets.forEach((s, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(s.rows || [], s) }));

  return zipSync(files);
}

/* ---------------- HTML <table> → xlsx ---------------- */
// 现有导出代码全是拼 HTML 表格，为了「一处改、全站生效」，这里做一个够用的解析器：
// 只处理本仓库导出模板实际产生的标签（table/thead/tbody/tr/td/th/b/br/div），不做通用 HTML 解析。

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, g) => {
    if (g[0] === '#') {
      const code = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      return isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITY[g] !== undefined ? ENTITY[g] : m;
  });
}

function stripTags(s) {
  return decodeEntities(String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function parseAttr(attrs, name) {
  const m = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(attrs);
  return m ? m[1] : '';
}

/** 是否是「应当按数字写入」的文本。
 *  排除：空串、前导 0（电话/编号会被吃掉 0）、超长数字串（箱号/提单号精度会丢）。 */
function isNumericText(text) {
  if (text === '' || text === undefined || text === null) return false;
  const s = String(text);
  if (!/^-?[\d,]+(\.\d+)?$/.test(s)) return false;
  if (/^-?0\d/.test(s)) return false;            // 0139… 这类编号
  if (s.replace(/[^\d]/g, '').length > 15) return false;
  return true;
}

/** 从 td/th 的属性 + 内容推断样式 */
function inferStyle(attrs, inner, text, rowIndex) {
  const style = parseAttr(attrs, 'style');
  const bold = /<b>/i.test(inner) || /font-weight\s*:\s*(bold|[6-9]00)/i.test(style) || /<th/i.test(attrs);
  const fontSize = /font-size\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style);
  const px = fontSize ? parseFloat(fontSize[1]) : 0;
  const hasBg = /background(-color)?\s*:\s*(#|rgb)/i.test(style) || parseAttr(attrs, 'bgcolor');
  const isNum = isNumericText(text);
  const isWarn = /color\s*:\s*#(c0392b|b42318|e5484d)/i.test(style);

  if (isWarn) return 'warn';
  if (px >= 14 && bold) return 'title';
  if (hasBg && bold) return 'header';
  if (hasBg) return 'label';
  if (bold) return 'label';
  if (isNum) return 'num';
  return 'text';
}

/** 把一段 HTML（可含多个 table）解析为 [{name, rows, colWidths}] */
function htmlToSheets(html, sheetName) {
  const sheets = [];
  const tableRe = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tm, idx = 0;
  while ((tm = tableRe.exec(html))) {
    const body = tm[1];
    const rows = [];
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = rowRe.exec(body))) {
      const rowHtml = rm[1];
      const cells = [];
      const cellRe = /<(td|th)([^>]*)>([\s\S]*?)<\/\1>/gi;
      let cm;
      while ((cm = cellRe.exec(rowHtml))) {
        const attrs = cm[2] || '';
        const inner = cm[3] || '';
        const text = stripTags(inner);
        const colspan = parseInt(parseAttr(attrs, 'colspan') || '1', 10) || 1;
        const s = inferStyle(attrs, inner, text, rows.length);
        const numeric = isNumericText(text);
        cells.push({
          v: numeric ? Number(text.replace(/,/g, '')) : text,
          t: numeric ? 'n' : 's',
          s,
          merge: colspan > 1 ? colspan - 1 : 0
        });
        // colspan 占位：保证后续列的列号正确
        for (let k = 1; k < colspan; k++) cells.push({ v: '', s, t: 's' });
      }
      if (cells.length) rows.push(cells);
    }
    if (rows.length) {
      // 估算列宽：按每列最长文本长度（中文按 2 个字符宽）
      const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
      const widths = [];
      for (let c = 0; c < maxCols; c++) {
        let w = 8;
        rows.forEach(r => {
          const cell = r[c];
          if (!cell || cell.v === '' || cell.v === undefined) return;
          const t = String(cell.v);
          const len = t.split('').reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
          w = Math.max(w, Math.min(52, len + 2));
        });
        widths.push(w);
      }
      sheets.push({ name: (sheetName || 'Sheet') + (sheets.length ? String(sheets.length + 1) : ''), rows, colWidths: widths });
      idx++;
    }
  }
  return sheets;
}

/** 主入口：HTML 表格字符串 → xlsx Buffer。解析不到表格时退化为单格文本，绝不返回坏文件。 */
function toXlsx(html, sheetName) {
  const sheets = htmlToSheets(html, sheetName);
  if (!sheets.length) {
    return buildXlsx([{ name: sheetName || 'Sheet1', rows: [[{ v: stripTags(html) || '（无数据）', s: 'text' }]], colWidths: [40] }]);
  }
  return buildXlsx(sheets);
}

/** 统一写响应：文件名走 RFC 5987（中文名不乱码），扩展名 .xlsx */
function sendXlsx(res, buf, filenameBase) {
  const safe = String(filenameBase || 'export').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120);
  const fname = safe + '.xlsx';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="' + safe.replace(/[^\x20-\x7E]/g, '_') + '.xlsx"; filename*=UTF-8\'\'' + encodeURIComponent(fname));
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}

/* ---------------- 反向读取（仅供测试/排查） ---------------- */
/** 从 xlsx Buffer 中取出某个条目的解压文本；找不到返回 null。
 *  用途：自动化测试要验证「客户名里的 <script> 有没有被正确转义」，
 *  而现在产物是 zip 里的 XML，不能再用字符串 indexOf 检查整包。 */
function unzipEntry(buf, name) {
  try {
    // 从尾部找 End of Central Directory
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const cdCount = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < cdCount; n++) {
      if (buf.readUInt32LE(off) !== 0x02014b50) return null;
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const cmtLen = buf.readUInt16LE(off + 32);
      const localOff = buf.readUInt32LE(off + 42);
      const entryName = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
      if (entryName === name) {
        const lNameLen = buf.readUInt16LE(localOff + 26);
        const lExtraLen = buf.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const compSize = buf.readUInt32LE(off + 20);
        const raw = buf.slice(dataStart, dataStart + compSize);
        return zlib.inflateRawSync(raw).toString('utf8');
      }
      off += 46 + nameLen + extraLen + cmtLen;
    }
    return null;
  } catch (e) { return null; }
}
/** 便捷：取第一张工作表的 XML 文本 */
function sheetXmlText(buf) { return unzipEntry(buf, 'xl/worksheets/sheet1.xml') || ''; }

module.exports = { toXlsx, buildXlsx, sendXlsx, zipSync, htmlToSheets, STYLE_INDEX, unzipEntry, sheetXmlText };
