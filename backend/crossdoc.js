'use strict';
// 第二期 · 可信层加固：单单一致校验引擎（CrossDoc Consistency）
//
// 为什么做这个（docs/research-industry-painpoints.md 第一章第 3 条）：
//   「报关四件套要求品名、数量、重量、金额互相吻合且与实物一致，
//    而这几张单由不同的人填（工厂填发票、货代填托书、报关行录单），错配是结构性的。」
//   后果链是确定的：不一致 → 查验 / 退单 / 改单费，且改单费通常由货代自己吸收。
//   手册同时点明：「装箱了才发现出不了」的坑（带电池/带磁/带液体/木包装需 IPPC）
//   **本可在接单环节被规则引擎拦截** —— 本模块就是那个引擎。
//
// 为什么它特别值钱（也特别难被抄）：
//   校验规则本身不稀奇，稀奇的是「什么时候校验」。
//   放在报关后 = 事后发现，损失已发生；放在接单时 = 零成本拦截。
//   而要能在接单时校验，必须让系统同时持有发票、装箱单、托书、报关单、VGM 的字段快照——
//   这要求先把单据结构化（docFacts 集合），这正是本模块顺带完成的事。
//
// 设计取舍：
//   - 不做 OCR。OCR 是另一个战场（竞品已做成 99.3% 并单独卖钱），
//     本模块的输入是「已结构化的字段」，无论它是人工填的、OCR 来的、还是 agent 传来的。
//   - 每条问题都必须能被解释（agent 要能向货主交代"为什么这票不能走"）。
//   - 港口专属规则（40HQ 超重阈值）直接引用港口事实库常量，不另立一套口径。
//
// 集合依赖：docFacts / crossdocRuns（写）；不读业务单据，输入由调用方给全

const crypto = require('crypto');
const { data, newId } = require('./store');

// 单据类型：一套单据里各张单的角色不同，可比对的字段也不同
const DOC_TYPES = {
  INVOICE: '商业发票',
  PACKING: '装箱单',
  BOOKING: '托运单/托书',
  SI:      '补料 SI',
  DECL:    '报关单',
  BL:      '提单',
  VGM:     'VGM 重量证明',
  CUSTOMS: '报关资料'
};
const DOC_TYPE_KEYS = Object.keys(DOC_TYPES);

// 可比对字段及其元数据
const FIELDS = {
  goodsName:    { name: '品名',     type: 'text' },
  packages:     { name: '件数',     type: 'int' },
  grossWeight:  { name: '毛重(kg)', type: 'num' },
  netWeight:    { name: '净重(kg)', type: 'num' },
  volume:       { name: '体积(m³)', type: 'num' },
  amount:       { name: '金额',     type: 'num' },
  currency:     { name: '币种',     type: 'enum' },
  consignee:    { name: '收货人',   type: 'text' },
  shipper:      { name: '发货人',   type: 'text' },
  containerNo:  { name: '箱号',     type: 'text' },
  hsCode:       { name: 'HS 编码',  type: 'text' },
  containerType:{ name: '箱型',     type: 'enum' },
  blNo:         { name: '提单号',   type: 'text' },
  vesselName:   { name: '船名',     type: 'text' },
  vesselVoyage: { name: '航次',     type: 'text' }
};
const FIELD_KEYS = Object.keys(FIELDS);

// 港口超重阈值（与 pulse.js 静态事实库同一口径，避免系统里出现两套数字）
const OVERWEIGHT_40HQ_KG = 30480;
const REJECT_WEIGHT_KG = 28000;
// 单件重上限：超过这个数普通叉车/人工装卸做不了，港口现场会要求特种作业
const PIECE_WEIGHT_LIMIT_KG = 1500;

function num(v) { const n = Number(v); return isFinite(n) ? n : null; }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/** 文本归一化：全角转半角、去空白与标点、小写。中文品名最常见的"不一致"其实是空格和标点 */
function normText(s) {
  return String(s == null ? '' : s)
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\u3000]/g, '')
    .replace(/[、，,。.;；:：'"“”‘’()（）\/\\-_]/g, '')
    .toLowerCase();
}

/** 二元组 Dice 相似度：区分"详略不同"与"完全不同的货" */
function similarity(a, b) {
  const A = normText(a), B = normText(b);
  if (!A && !B) return 1;
  if (!A || !B) return 0;
  if (A === B) return 1;
  if (A.includes(B) || B.includes(A)) return 0.95; // 一方是另一方的详略写法
  const bg = s => { const out = []; for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2)); return out; };
  const x = bg(A), y = bg(B);
  if (!x.length || !y.length) return 0;
  const pool = new Map();
  x.forEach(g => pool.set(g, (pool.get(g) || 0) + 1));
  let hit = 0;
  y.forEach(g => { if (pool.get(g)) { pool.set(g, pool.get(g) - 1); hit++; } });
  return (2 * hit) / (x.length + y.length);
}

// ================= 字段快照 =================
/** 存一份单据字段快照（供后续校验与留痕）。同名同 refNo 覆盖更新。 */
function putFacts(orderRef, docType, fields, opts) {
  opts = opts || {};
  const dt = String(docType || '').toUpperCase();
  if (!DOC_TYPES[dt]) throw Object.assign(new Error('bad_doc_type'), { code: 'bad_doc_type', status: 400 });
  if (!orderRef) throw Object.assign(new Error('order_ref_required'), { code: 'order_ref_required', status: 400 });
  const clean = {};
  FIELD_KEYS.forEach(k => {
    if (fields && fields[k] != null && String(fields[k]).trim() !== '') clean[k] = fields[k];
  });
  if (!data.docFacts) data.docFacts = {};
  const exist = Object.values(data.docFacts).find(f => f && !f.deleted && f.orderRef === orderRef && f.docType === dt && (f.refNo || '') === String(opts.refNo || ''));
  const id = exist ? exist.id : newId('dfact');
  const rec = {
    id, orderRef, docType: dt, docTypeName: DOC_TYPES[dt],
    refNo: String(opts.refNo || ''),
    fields: clean,
    updatedBy: opts.updatedBy || '',
    updatedAt: Date.now(), deleted: false
  };
  data.docFacts[id] = rec;
  return rec;
}

function getFacts(orderRef) {
  return Object.values(data.docFacts || {}).filter(f => f && !f.deleted && f.orderRef === orderRef);
}

// ================= 校验 =================
/**
 * 核心校验。输入可为：
 *   A. docs: [{docType, refNo, fields}] 直接给（适合 agent / 一次性校验）
 *   B. orderRef: 从 docFacts 取已存快照（适合系统内校验）
 * @returns {passed, blocking, warn, issues[], summary, evidenceHash}
 */
function check(input) {
  const b = input || {};
  let docs = [];
  if (Array.isArray(b.docs) && b.docs.length) {
    docs = b.docs.map(d => ({
      docType: String(d.docType || '').toUpperCase(),
      docTypeName: DOC_TYPES[String(d.docType || '').toUpperCase()] || d.docType,
      refNo: String(d.refNo || ''),
      fields: d.fields || {}
    }));
  } else if (b.orderRef) {
    docs = getFacts(b.orderRef).map(f => ({ docType: f.docType, docTypeName: f.docTypeName, refNo: f.refNo, fields: f.fields || {} }));
  }
  if (docs.length === 0) {
    return { passed: true, status: 'insufficient_data', blocking: 0, warn: 0, issues: [], summary: '没有可校验的单据。', evidenceHash: sha256('empty') };
  }

  const issues = [];
  const push = (rule, severity, msg, detail) => issues.push({
    rule, severity, message: msg,
    docs: (detail && detail.docs) || [],
    field: (detail && detail.field) || '',
    values: (detail && detail.values) || [],
    suggestion: (detail && detail.suggestion) || ''
  });

  // ---- 1. 必填缺失（按整票看：任何一张单缺关键字段都提示，但只在所有单都缺时才判 blocking）----
  const REQUIRED = ['goodsName', 'packages', 'grossWeight'];
  REQUIRED.forEach(f => {
    const missing = docs.filter(d => d.fields[f] == null);
    const present = docs.filter(d => d.fields[f] != null);
    if (missing.length && present.length === 0) {
      push('MISSING_FIELD', 'HIGH', '全部单据都缺少「' + FIELDS[f].name + '」，无法完成报关一致性校验。', { field: f, docs: docs.map(d => d.docTypeName), suggestion: '补齐后再校验' });
    } else if (missing.length) {
      push('MISSING_FIELD', 'LOW', '有 ' + missing.length + ' 张单据缺「' + FIELDS[f].name + '」。', { field: f, docs: missing.map(d => d.docTypeName), suggestion: '补齐以避免退单' });
    }
  });

  // ---- 2. 逐字段交叉比对 ----
  ['goodsName', 'packages', 'grossWeight', 'netWeight', 'amount', 'currency', 'consignee', 'containerNo', 'hsCode', 'blNo'].forEach(f => {
    const vals = docs.map(d => ({ doc: d.docTypeName, v: d.fields[f] })).filter(x => x.v != null && String(x.v).trim() !== '');
    if (vals.length < 2) return;
    const meta = FIELDS[f];

    if (meta.type === 'num') {
      const nums = vals.map(x => ({ doc: x.doc, v: num(x.v) })).filter(x => x.v != null);
      if (nums.length < 2) return;
      const min = Math.min(...nums.map(x => x.v));
      const max = Math.max(...nums.map(x => x.v));
      if (min === max) return;
      // 容差：重量类允许 1% 或 5kg（磅/公斤换算与磅差是行业常态，卡死会全是误报）
      const tol = f === 'grossWeight' || f === 'netWeight' ? Math.max(max * 0.01, 5) : (f === 'amount' ? Math.max(max * 0.005, 0.01) : 0);
      const diff = max - min;
      if (diff <= tol) return;
      const sev = (f === 'amount') ? 'HIGH' : (f === 'grossWeight' ? 'HIGH' : 'MEDIUM');
      push('FIELD_MISMATCH', sev, '「' + meta.name + '」在各单据间不一致：' + nums.map(x => x.doc + ' ' + x.v).join(' / '), {
        field: f, docs: nums.map(x => x.doc), values: nums.map(x => x.v),
        suggestion: '以报关单/提单为准统一修正，差异 ' + (Math.round(diff * 100) / 100)
      });
      return;
    }

    if (meta.type === 'int') {
      const ints = vals.map(x => ({ doc: x.doc, v: Math.round(num(x.v)) })).filter(x => x.v != null);
      if (ints.length < 2) return;
      const set = new Set(ints.map(x => x.v));
      if (set.size === 1) return;
      push('FIELD_MISMATCH', 'HIGH', '「' + meta.name + '」不一致：' + ints.map(x => x.doc + ' ' + x.v).join(' / '), {
        field: f, docs: ints.map(x => x.doc), values: ints.map(x => x.v),
        suggestion: '件数是海关查验的高频核对项，必须完全一致'
      });
      return;
    }

    // 文本 / 枚举
    if (meta.type === 'enum') {
      const set = new Set(vals.map(x => String(x.v).toUpperCase()));
      if (set.size === 1) return;
      push('FIELD_MISMATCH', f === 'currency' ? 'HIGH' : 'MEDIUM', '「' + meta.name + '」不一致：' + vals.map(x => x.doc + ' ' + x.v).join(' / '), {
        field: f, docs: vals.map(x => x.doc), values: vals.map(x => x.v), suggestion: '统一取值'
      });
      return;
    }

    // 文本型：用相似度区分"详略不同"与"货都不一样"
    const base = vals[0];
    const bad = [];
    for (let i = 1; i < vals.length; i++) {
      const sim = similarity(base.v, vals[i].v);
      if (sim >= 0.95) continue;          // 同一件事的不同写法
      if (sim >= 0.6) { bad.push({ doc: vals[i].doc, v: vals[i].v, sim, kind: 'VAGUE' }); }
      else { bad.push({ doc: vals[i].doc, v: vals[i].v, sim, kind: 'DIFF' }); }
    }
    if (!bad.length) return;
    const hasDiff = bad.some(x => x.kind === 'DIFF');
    const sev = f === 'containerNo' ? 'CRITICAL' : (f === 'goodsName' ? (hasDiff ? 'CRITICAL' : 'MEDIUM') : 'MEDIUM');
    const rule = f === 'containerNo' ? 'CONTAINER_MISMATCH' : (f === 'goodsName' ? 'GOODS_NAME_MISMATCH' : 'FIELD_MISMATCH');
    push(rule, sev, '「' + meta.name + '」不一致：' + vals.map(x => x.doc + '「' + x.v + '」').join(' / '), {
      field: f, docs: bad.map(x => x.doc), values: bad.map(x => x.v),
      suggestion: hasDiff ? '这是两个不同的值，不是写法差异，必须核实后统一' : '疑为详略写法不同，建议统一为报关单口径'
    });
  });

  // ---- 3. 单证内部逻辑（不需要多张单比对，一张单自己就能错）----
  docs.forEach(d => {
    const gw = num(d.fields.grossWeight), nw = num(d.fields.netWeight);
    if (gw != null && nw != null && nw > gw) {
      push('NET_GT_GROSS', 'CRITICAL', d.docTypeName + '：净重(' + nw + ') 大于毛重(' + gw + ')。', { docs: [d.docTypeName], field: 'netWeight', suggestion: '净重必小于毛重，属必退单项' });
    }
    const pk = num(d.fields.packages);
    if (gw != null && pk != null && pk > 0) {
      const per = gw / pk;
      if (per > PIECE_WEIGHT_LIMIT_KG) {
        push('PIECE_WEIGHT_ABNORMAL', 'MEDIUM', d.docTypeName + '：单件均重 ' + Math.round(per) + ' kg，超过 ' + PIECE_WEIGHT_LIMIT_KG + ' kg。', { docs: [d.docTypeName], suggestion: '单件超限需特种装卸与加固方案，否则现场装不了' });
      }
    }
    const vol = num(d.fields.volume);
    if (vol != null && pk != null && pk > 0) {
      const perVol = vol / pk;
      if (perVol > 80) push('VOLUME_RATIO', 'LOW', d.docTypeName + '：单件均体积 ' + (Math.round(perVol * 100) / 100) + ' m³ 偏大，请确认体积录入单位。', { docs: [d.docTypeName], suggestion: '常见错误是把 cm 当 m 录入' });
    }
  });

  // ---- 4. 港口专属：40HQ 超重（直接触发超重费与拒装）----
  const ctHolder = docs.find(d => d.fields && d.fields.containerType);
  const ct = (ctHolder && ctHolder.fields.containerType) || (docs[0].fields && docs[0].fields.containerType) || '';
  const gwVals = docs.map(d => num(d.fields.grossWeight)).filter(v => v != null);
  if (gwVals.length) {
    const maxGw = Math.max(...gwVals);
    if (String(ct || '').toUpperCase() === '40HQ') {
      if (maxGw > OVERWEIGHT_40HQ_KG) {
        push('OVERWEIGHT_40HQ', 'CRITICAL', '40\'HQ 毛重 ' + maxGw + ' kg，超过港口 ' + OVERWEIGHT_40HQ_KG + ' kg 阈值。', { field: 'grossWeight', values: [maxGw], suggestion: '需交超重费（约 832 元/柜）；若超 ' + REJECT_WEIGHT_KG + ' kg 可能直接拒装，须改配。建议提前改配而非等到闸口' });
      } else if (maxGw > REJECT_WEIGHT_KG) {
        push('OVERWEIGHT_RISK', 'HIGH', '40\'HQ 毛重 ' + maxGw + ' kg，已超 ' + REJECT_WEIGHT_KG + ' kg，接近拒装线。', { field: 'grossWeight', values: [maxGw], suggestion: '港口对超重零容忍，建议复核磅单' });
      }
    }
  }

  // ---- 5. VGM 与实际毛重差（VGM 错罚款 5000–50000）----
  // 基线必须排除 VGM 自己，否则「拿 VGM 比 VGM」永远差 0，这条规则形同虚设。
  const vgmDoc = docs.find(d => d.docType === 'VGM');
  if (vgmDoc) {
    const v = num(vgmDoc.fields.grossWeight);
    const others = docs.filter(d => d !== vgmDoc).map(d => num(d.fields.grossWeight)).filter(x => x != null);
    if (v != null && others.length) {
      const maxGw = Math.max(...others);
      if (Math.abs(v - maxGw) > Math.max(maxGw * 0.05, 100)) {
        push('VGM_MISMATCH', 'HIGH', 'VGM 申报重量(' + v + ' kg) 与单据毛重(' + maxGw + ' kg) 差异超过 5%。', { docs: ['VGM 重量证明'], field: 'grossWeight', values: [v, maxGw], suggestion: 'VGM 申报错误罚款 5000–50000 元，截单前必须改对' });
      }
    }
  }

  // ---- 6. HS 与品名的粗校验（HS 前两位 = 章节，用章节关键词做反向提示）----
  const hsDoc = docs.find(d => d.fields.hsCode);
  const nameDoc = docs.find(d => d.fields.goodsName);
  if (hsDoc && nameDoc) {
    const hs = String(hsDoc.fields.hsCode).replace(/\D/g, '');
    const name = normText(nameDoc.fields.goodsName);
    if (hs.length >= 2 && name) {
      const ch = hs.slice(0, 2);
      const hint = HS_CHAPTER_HINTS[ch];
      if (hint && !hint.keywords.some(k => name.includes(k))) {
        push('HS_SUSPECT', 'MEDIUM', 'HS 编码 ' + hs + '（第 ' + ch + ' 章：' + hint.name + '）与品名「' + nameDoc.fields.goodsName + '」看不出关联。', {
          docs: [hsDoc.docTypeName], field: 'hsCode', values: [hs],
          suggestion: 'HS 错 = 税率错 + 监管条件错，必查验/退单。建议报关行复核'
        });
      }
    }
  }

  // ---- 7. 敏感货关键词（手册 8 个坑：装箱了才发现出不了）----
  if (nameDoc) {
    const name = normText(nameDoc.fields.goodsName);
    SENSITIVE_HINTS.forEach(h => {
      if (h.keywords.some(k => name.includes(k))) {
        push('SENSITIVE_HINT', 'HIGH', '品名命中敏感类别「' + h.name + '」：' + h.need, { docs: [nameDoc.docTypeName], field: 'goodsName', suggestion: h.action });
      }
    });
  }

  // ---- 汇总 ----
  const blocking = issues.filter(i => ['CRITICAL', 'HIGH'].includes(i.severity));
  const warn = issues.filter(i => !['CRITICAL', 'HIGH'].includes(i.severity));
  const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const passed = blocking.length === 0;

  let summary;
  if (issues.length === 0) summary = docs.length + ' 张单据交叉校验通过，未发现不一致。';
  else if (passed) summary = docs.length + ' 张单据无阻断性问题，有 ' + warn.length + ' 条提醒：' + warn.slice(0, 2).map(i => i.message).join('；') + '。';
  else summary = '发现 ' + blocking.length + ' 条阻断性问题，报关前必须修正：' + blocking.slice(0, 3).map(i => i.message).join('；') + '。';

  const run = {
    id: newId('cdoc'),
    orderRef: b.orderRef || '',
    docCount: docs.length,
    docTypes: docs.map(d => d.docType),
    passed, blocking: blocking.length, warn: warn.length,
    issues, summary,
    evidenceHash: sha256(docs.map(d => d.docType + JSON.stringify(d.fields)).join('|')),
    at: Date.now()
  };
  if (b.orderRef) {
    if (!data.crossdocRuns) data.crossdocRuns = {};
    data.crossdocRuns[run.id] = run;
  }
  return {
    passed, status: docs.length ? 'ok' : 'insufficient_data',
    blocking: blocking.length, warn: warn.length,
    issues, summary, docCount: docs.length,
    evidenceHash: run.evidenceHash, runId: run.id, at: new Date(run.at).toISOString()
  };
}

// HS 章节 → 典型关键词（只做反向提示，不做归类裁定——归类权在报关行/海关）
const HS_CHAPTER_HINTS = {
  '84': { name: '核反应堆、锅炉、机器机械', keywords: ['机器', '机械', '设备', '泵', '阀', '发动机', '电机', '轴承', '机床', '模具'] },
  '85': { name: '电机、电气设备及其零件', keywords: ['电子', '电器', '电池', '锂电', '线路板', 'pcb', '电缆', '变压器', '开关', '灯', '充电', '马达', '电机'] },
  '61': { name: '针织服装', keywords: ['针织', '毛衣', 't恤', '内衣', '袜子', '卫衣'] },
  '62': { name: '非针织服装', keywords: ['服装', '衬衫', '裤子', '外套', '裙子', '夹克', '西装'] },
  '64': { name: '鞋靴', keywords: ['鞋', '靴', '拖鞋', '运动鞋'] },
  '94': { name: '家具、灯具', keywords: ['家具', '沙发', '床', '桌', '椅', '柜', '灯', '床垫'] },
  '95': { name: '玩具、运动用品', keywords: ['玩具', '游戏', '运动', '健身', '球'] },
  '39': { name: '塑料及其制品', keywords: ['塑料', '塑胶', 'pvc', 'pe', 'pp', '注塑', '薄膜'] },
  '73': { name: '钢铁制品', keywords: ['钢', '铁', '五金', '螺丝', '螺栓', '管件', '法兰', '钢丝'] },
  '87': { name: '车辆及其零件', keywords: ['汽车', '摩托车', '自行车', '车', '轮', '刹车', '配件'] }
};

// 敏感货提示（手册环节①与 8 个坑：带电池/带磁/带液体/木包装需 IPPC）
const SENSITIVE_HINTS = [
  { name: '含电池', keywords: ['电池', '锂电', '蓄电池', '锂电池'], need: '属危险品/敏感货，需 MSDS、危包证与正确申报', action: '接单即确认能否出运，瞒报后果由货主与货代共同承担' },
  { name: '带磁性', keywords: ['磁铁', '磁性', '扬声器', '喇叭', '电机'], need: '需磁检报告，空运尤其严格', action: '提前做磁检并留存报告' },
  { name: '含液体/粉末', keywords: ['液体', '粉末', '涂料', '油漆', '胶水', '化学品', '溶剂'], need: '需 MSDS 与运输鉴定', action: '确认是否属危险品，切勿按普货申报' },
  { name: '木制包装', keywords: ['木箱', '木包装', '木托盘', '木架'], need: '需 IPPC 熏蒸标识', action: '确认木包装有 IPPC 标识，否则目的港会被退回或销毁' },
  { name: '品牌/侵权风险', keywords: ['仿牌', '品牌', 'logo'], need: '涉及知识产权，海关重点查验', action: '确认有品牌授权，否则会被扣货' }
];

module.exports = {
  DOC_TYPES, DOC_TYPE_KEYS, FIELDS, FIELD_KEYS,
  OVERWEIGHT_40HQ_KG, REJECT_WEIGHT_KG, PIECE_WEIGHT_LIMIT_KG,
  HS_CHAPTER_HINTS, SENSITIVE_HINTS,
  putFacts, getFacts, check, normText, similarity
};
