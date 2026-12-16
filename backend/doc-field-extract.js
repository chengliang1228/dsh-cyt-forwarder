'use strict';
// doc-field-extract.js — 从单证 OCR 全文中提取货代字段（规则引擎，2026-12-09）
//
// 为什么是规则而不是 AI：货代单证字段格式高度固定（箱型/重量/体积/港口/贸易条款），
// 规则引擎可解释、可测试、零延迟、零额外成本；AI 只用于兜底的语义模糊字段。
//
// 铁律：
//   1. 只提取「高置信度」字段——规则命中的才填，模糊的一律留空让用户填；
//   2. 每个字段带 evidence（证据原文），供前端标黄提示「来自单证原文：xxx」；
//   3. 绝不臆造数值——数字提取必须带单位或明确上下文。
//
// 输出字段对齐询价表单：inquirer/cargoDesc/originPort/destPort/containerType/
//   quantity/grossWeight/volume/cargoValue/tradeTerm/originCity

/** 从文本中提取字段。text: OCR 全文（多行）；返回 {field: {value, evidence, confidence}} */
function extract(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const joined = lines.join(' ');
  const out = {};

  function put(key, value, evidence, confidence) {
    if (value == null || value === '' || out[key]) return;
    out[key] = { value: String(value).trim(), evidence: String(evidence || '').slice(0, 80), confidence: confidence || 0.8 };
  }

  // ---- 贸易条款（最高置信：枚举匹配）----
  const terms = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'FCA', 'CPT', 'CIP', 'DAT'];
  for (const t of terms) {
    const re = new RegExp('(^|[^A-Z])(' + t + ')([^A-Z]|$)', 'i');
    const m = re.exec(joined);
    if (m) { put('tradeTerm', t, m[0].trim(), 0.95); break; }
  }

  // ---- 箱型（20GP/40GP/40HQ/45HQ 等）----
  const ctype = /(20\s*GP|20\s*FT|40\s*GP|40\s*FT|40\s*HQ|40\s*HC|45\s*HQ|45\s*HC|20\s*RF|40\s*RF|20\s*OT|40\s*OT)/i.exec(joined);
  if (ctype) {
    const raw = ctype[1].toUpperCase().replace(/\s+/g, '');
    const norm = raw.includes('HQ') || raw.includes('HC') ? (raw.startsWith('45') ? '45HQ' : '40HQ')
      : raw.includes('RF') ? (raw.startsWith('20') ? '20RF' : '40RF')
      : raw.includes('OT') ? (raw.startsWith('20') ? '20OT' : '40OT')
      : raw.startsWith('20') ? '20GP' : '40GP';
    put('containerType', norm, ctype[0], 0.9);
  }

  // ---- 件数（纸箱/箱数：需带单位）----
  const pk = /(\d+)\s*(?:纸箱|箱|件|CTNS?|CARTONS?|PKGS?)\b/i.exec(joined);
  if (pk) put('packages', pk[1], pk[0], 0.75);

  // ---- 毛重（kg / KGS / 毛重）----
  const gw = /(?:毛重|G\.?W\.?|GROSS\s*WEIGHT)[^\d]{0,12}([\d,]+(?:\.\d+)?)\s*(KGS?|KG|公斤)?/i.exec(joined);
  if (gw) put('grossWeight', gw[1].replace(/,/g, ''), gw[0], 0.9);
  else {
    const gw2 = /([\d,]+(?:\.\d+)?)\s*(KGS?|KG|公斤)/i.exec(joined);
    if (gw2) put('grossWeight', gw2[1].replace(/,/g, ''), gw2[0], 0.7);
  }

  // ---- 体积（CBM / 立方米 / 体积）----
  const vol = /(?:体积|MEASUREMENT|CBM|立方米)[^\d]{0,12}([\d,]+(?:\.\d+)?)/i.exec(joined);
  if (vol) put('volume', vol[1].replace(/,/g, ''), vol[0], 0.9);
  else {
    const vol2 = /([\d,]+(?:\.\d+)?)\s*(CBM|立方米)/i.exec(joined);
    if (vol2) put('volume', vol2[1].replace(/,/g, ''), vol2[0], 0.8);
  }

  // ---- 货值（金额：USD/CNY/RMB + 数字，或 "货值"）----
  const val = /(?:货值|总金额| TOTAL\s*AMOUNT|INVOICE\s*VALUE)[^\d]{0,12}(?:USD|CNY|RMB|\$)?\s*([\d,]+(?:\.\d+)?)/i.exec(joined);
  if (val) put('cargoValue', val[1].replace(/,/g, ''), val[0], 0.75);
  else {
    const val2 = /(?:USD|CNY|RMB|\$)\s*([\d,]+(?:\.\d+)?)/i.exec(joined);
    if (val2) put('cargoValue', val2[1].replace(/,/g, ''), val2[0], 0.55);
  }

  // ---- 港口（中文港名 / 常见英文港）----
  const ports = ['上海', '宁波', '深圳', '盐田', '青岛', '广州', '南沙', '天津', '大连', '厦门', '连云港'];
  for (const p of ports) {
    if (joined.indexOf(p) >= 0) {
      const ctx = lines.find(l => l.indexOf(p) >= 0) || p;
      put('originPort', p + '港', ctx, 0.6);   // 起运港低置信（可能目的港也是），需用户核对
      break;
    }
  }
  // 目的港：FROM ... TO ... 模式
  const fromTo = /FROM\s+(.+?)\s+TO\s+([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 ]{1,30}?)(?=\s+(?:Container|Packing|Gross|Measurement|Commodity|Term|NET|Total|\d)|$)/i.exec(joined);
  if (fromTo) {
    // 港口名限制长度与字符集，避免吞掉后面整行字段
    const op = fromTo[1].trim(), dp = fromTo[2].trim();
    if (op.length <= 30 && dp.length <= 30) {
      put('originPort', op, fromTo[0], 0.7);
      put('destPort', dp, fromTo[0], 0.7);
    }
  }

  // ---- 货物所在地（仓库/地址：含"地址/仓库/厂"）----
  const addr = lines.find(l => /(地址|仓库|工厂|厂区|ADDRESS|WAREHOUSE)/i.test(l));
  if (addr) put('originCity', addr.replace(/^(地址|仓库|ADDRESS|WAREHOUSE)[:：]?/i, '').trim(), addr, 0.6);

  // ---- 货品描述：取含"品名/货品/描述/DESCRIPTION/COMMODITY"那行的值 ----
  const desc = lines.find(l => /(品名|货品|货物描述|DESCRIPTION|COMMODITY)/i.test(l));
  if (desc) {
    const v = desc.replace(/^(品名|货品|货物描述|DESCRIPTION|COMMODITY)[:：]?/i, '').trim();
    if (v && v.length > 1) put('cargoDesc', v.slice(0, 200), desc, 0.6);
  }

  return out;
}

/** 可提取字段清单（供前端展示/测试） */
const FIELDS = ['inquirer', 'cargoDesc', 'originPort', 'destPort', 'containerType', 'quantity', 'grossWeight', 'volume', 'cargoValue', 'tradeTerm', 'originCity', 'packages'];


/** 环节专属字段提取：不同环节的 arrives 单证不同，提取的字段也不同。
 * @param {string} text OCR 全文
 * @param {string} step 环节：inquiry/booking/packing/customs/shipping/settlement
 * @returns {object} {field:{value,evidence,confidence}} */
function extractForStep(text, step) {
  const base = extract(text);
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const joined = lines.join(' ');
  const out = Object.assign({}, base);
  function put(key, value, evidence, confidence) {
    if (value == null || value === '' || out[key]) return;
    out[key] = { value: String(value).trim(), evidence: String(evidence || '').slice(0, 80), confidence: confidence || 0.7 };
  }

  // === 成交/信用证环节：L/C → 信用证号/装运期/银行/分批转运 ===
  if (step === 'trade') {
    Object.assign(out, extractTradeFields(text));
  }

  // === 订舱环节：托运单/SO → 船名/航次/提单号/截关/SI ===
  if (step === 'booking') {
    // 行定位：船名/航次/订舱号多在独立行，按行取更准，避免吞掉后面的字段名
    const vesselLine = lines.find(l => /(?:船名|VESSEL|V\/S)\s*[:：]/i.test(l));
    if (vesselLine) {
      const m = /(?:船名|VESSEL|V\/S)\s*[:：]?\s*(.+)$/i.exec(vesselLine);
      if (m) { let v = m[1].trim().replace(/\s+(?:Voyage|VOYAGE|VOY|航次)\b.*$/i, '').trim(); if (v) put('vessel', v, vesselLine, 0.85); }
    }
    const voyage = /(?:航次|VOYAGE|VOY\.?)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9\-]{1,20})/i.exec(joined);
    if (voyage) put('voyage', voyage[1].trim(), voyage[0], 0.85);
    const bl = /(?:提单号|B\/?L\s*(?:NO|NUMBER)|BILL\s*OF\s*LADING)\s*[:：]?\s*([A-Z0-9]{6,20})/i.exec(joined);
    if (bl) put('blNo', bl[1].trim().toUpperCase(), bl[0], 0.8);
    // 订舱号：SO NO / BOOKING NO 后必须跟编号（纯大写字母+数字），避免把标题 CONFIRMATION 当编号
    const so = /(?:订舱号|SO\s*NO\.?|BOOKING\s*NO\.?)\s*[:：]?\s*([A-Z0-9]{6,20})/i.exec(joined);
    if (so) put('bookingNo', so[1].trim().toUpperCase(), so[0], 0.8);
    const cutoff = /(?:截关|截港|CUT\s*OFF|CY\s*CUTOFF)\s*[:：]?\s*([0-9]{1,2}[月\/\-][0-9]{1,2}[日]?(?:[ \d:]{0,10})?)/i.exec(joined);
    if (cutoff) put('cyCutoff', cutoff[1].trim(), cutoff[0], 0.7);
  }

  // === 做箱环节：装箱单/EIR → 箱号/封条号 ===
  if (step === 'packing') {
    const ctn = /(?:箱号|集装箱号|CONTAINER\s*(?:NO|NUMBER)?)\s*[:：]?\s*([A-Z]{2,4}[UZ]\d{6,7})/i.exec(joined);
    if (ctn) put('containerNo', ctn[1].trim().toUpperCase(), ctn[0], 0.9);
    const seal = /(?:封条号|封号|SEAL\s*(?:NO|NUMBER)?)\s*[:：]?\s*([A-Z0-9]{6,15})/i.exec(joined);
    if (seal) put('sealNo', seal[1].trim().toUpperCase(), seal[0], 0.85);
  }

  // === 报关环节：报关单/发票 → HS编码/报关单号 ===
  if (step === 'customs') {
    const hs = /(?:HS\s*(?:CODE|编码)|商品编码|海关编码)\s*[:：]?\s*([0-9]{4,10}(?:\.[0-9]{1,2})?)/i.exec(joined);
    if (hs) put('hsCode', hs[1].trim(), hs[0], 0.85);
    const dec = /(?:报关单号|报关编号|DECLARATION\s*(?:NO)?)\s*[:：]?\s*([0-9]{10,18})/i.exec(joined);
    if (dec) put('declNo', dec[1].trim(), dec[0], 0.8);
  }

  // === 提单环节：B/L → 发货人/收货人/通知方/开航日 ===
  if (step === 'shipping') {
    const bl = /(?:提单号|B\/?L\s*(?:NO|NUMBER)|BILL\s*OF\s*LADING)\s*[:：]?\s*([A-Z0-9]{6,20})/i.exec(joined);
    if (bl) put('blNo', bl[1].trim().toUpperCase(), bl[0], 0.85);
    // 发货人/收货人：按行取（提单上各占一行），遇到下一个标签即停
    const shipperLine = lines.find(l => /(?:发货人|SHIPPER)\s*[:：]/i.test(l));
    if (shipperLine) { const m = /(?:发货人|SHIPPER)\s*[:：]?\s*(.+)$/i.exec(shipperLine); if (m) put('shipper', m[1].trim().slice(0,80), shipperLine, 0.7); }
    const consLine = lines.find(l => /(?:收货人|CONSIGNEE)\s*[:：]/i.test(l));
    if (consLine) { const m = /(?:收货人|CONSIGNEE)\s*[:：]?\s*(.+)$/i.exec(consLine); if (m) put('consignee', m[1].trim().slice(0,80), consLine, 0.7); }
    const notifyLine = lines.find(l => /(?:通知方|NOTIFY)\s*[:：]/i.test(l));
    if (notifyLine) { const m = /(?:通知方|NOTIFY)\s*[:：]?\s*(.+)$/i.exec(notifyLine); if (m) put('notifyParty', m[1].trim().slice(0,80), notifyLine, 0.65); }
    const etd = /(?:开航日期|开航|ETD|SAILING\s*DATE)\s*[:：]?\s*([0-9]{4}[\-/][0-9]{1,2}[\-/][0-9]{1,2}|[0-9]{1,2}[月\/\-][0-9]{1,2}[日]?)/i.exec(joined);
    if (etd) put('etd', etd[1].trim(), etd[0], 0.75);
    // 提单里船名航次也常见，复用 booking 规则
    const vesselLine2 = lines.find(l => /(?:VESSEL|船名)\s*[:：]/i.test(l));
    if (vesselLine2) { const m = /(?:VESSEL|船名)\s*[:：]?\s*(.+)$/i.exec(vesselLine2); if (m) { let v = m[1].trim().replace(/\s+(?:ETD|开航|SAILING).*$/i, '').trim(); if (v) put('vessel', v, vesselLine2, 0.8); } }
  }

  return out;
}

// 环节专属字段清单
// 贸易成交/信用证环节：L/C 专属字段（在 extractForStep 里调用）
function extractTradeFields(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const joined = lines.join(' ');
  const out = {};
  const put = (k, v, ev, c) => { if (v && !out[k]) out[k] = { value: String(v).trim(), evidence: String(ev || '').slice(0,80), confidence: c || 0.75 }; };
  // 信用证号
  const lc = /(?:信用证号|L\/C\s*NO\.?|CREDIT\s*NUMBER)\s*[:：]?\s*([A-Z0-9]{8,25})/i.exec(joined);
  if (lc) put('lcNo', lc[1].trim().toUpperCase(), lc[0], 0.9);
  // 最迟装运日
  const ship = /(?:最迟装运|LATEST\s*SHIPMENT|SHIPMENT\s*DATE)\s*[:：]?\s*([0-9]{4}[\-/][0-9]{1,2}[\-/][0-9]{1,2}|[0-9]{1,2}[月\/\-][0-9]{1,2}[日]?)/i.exec(joined);
  if (ship) put('latestShipment', ship[1].trim(), ship[0], 0.85);
  // 信用证有效期
  const exp = /(?:有效期|EXPIRY|EXPIRATION)\s*[:：]?\s*([0-9]{4}[\-/][0-9]{1,2}[\-/][0-9]{1,2}|[0-9]{1,2}[月\/\-][0-9]{1,2}[日]?)/i.exec(joined);
  if (exp) put('lcExpiry', exp[1].trim(), exp[0], 0.8);
  // 开证行/受益人/申请人
  const bank = lines.find(l => /(?:开证行|ISSUING\s*BANK)/i.test(l));
  if (bank) { const m = /(?:开证行|ISSUING\s*BANK)\s*[:：]?\s*(.+)$/i.exec(bank); if (m) put('issuingBank', m[1].trim().slice(0,60), bank, 0.8); }
  const benef = lines.find(l => /(?:受益人|BENEFICIARY)/i.test(l));
  if (benef) { const m = /(?:受益人|BENEFICIARY)\s*[:：]?\s*(.+)$/i.exec(benef); if (m) put('beneficiary', m[1].trim().slice(0,60), benef, 0.8); }
  const applicant = lines.find(l => /(?:申请人|APPLICANT)/i.test(l));
  if (applicant) { const m = /(?:申请人|APPLICANT)\s*[:：]?\s*(.+)$/i.exec(applicant); if (m) put('applicant', m[1].trim().slice(0,60), applicant, 0.8); }
  // 分批/转运
  const partial = /(不允许分批|PARTIAL\s*SHIPMENT\s*NOT\s*ALLOWED)/i.test(joined) ? '不允许'
    : /(允许分批|PARTIAL\s*SHIPMENT\s*ALLOWED)/i.test(joined) ? '允许' : '';
  if (partial) put('partialShipment', partial, 'L/C 分批条款', 0.85);
  const trans = /(允许转运|TRANSHIPMENT\s*ALLOWED)/i.test(joined) ? '允许'
    : /(禁止转运|TRANSHIPMENT\s*NOT\s*ALLOWED)/i.test(joined) ? '禁止' : '';
  if (trans) put('transhipment', trans, 'L/C 转运条款', 0.85);
  return out;
}

const STEP_FIELDS = {
  trade: ['lcNo','issuingBank','beneficiary','applicant','latestShipment','lcExpiry','partialShipment','transhipment'],
  booking: ['vessel','voyage','blNo','bookingNo','cyCutoff'],
  packing: ['containerNo','sealNo','packages','grossWeight','volume'],
  customs: ['hsCode','declNo','cargoDesc','cargoValue'],
  shipping: ['blNo','shipper','consignee','notifyParty','etd','vessel'],
  settlement: ['amount','currency']
};

module.exports = { extract, extractForStep, extractTradeFields, FIELDS, STEP_FIELDS };
