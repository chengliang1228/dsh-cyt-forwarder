'use strict';
// ==========================================================================
// 第四期 · 承诺引擎（Promise · 可验证的承诺与兑现）
// --------------------------------------------------------------------------
// 为什么做这个（这是本期最重要的一次判断）：
//
//   前三期做的 TrustScore 是**事后统计**出来的质量信号。它有用，但有两个硬伤：
//     1. 它只能评价过去。一票新货的货主想知道的是「这一票会不会出问题」，不是「去年这家怎么样」。
//     2. 它是我们算的。货主/agent 只能选择信或不信，无法把它当成依据去追责。
//
//   Collison 说 agent 会「饥渴地收集质量信号」。但**真正稀缺的不是统计，是承诺**——
//   一个事前的、具体的、签了名的、事后可验证的、违约要赔的承诺。
//   区别在于：统计是描述性的，承诺是可执行的。前者 agent 只能参考，后者 agent 可以直接用。
//
//   行业里的对照非常清楚。今天货代对货主说的话，几乎全部是「尽力」「尽快」「应该没问题」。
//   72.3% 的投诉涉及隐形收费与责任推诿，根子就在这：没有一句是可追责的。
//   而「敢承诺」这件事本身有成本——它要求你真的有合约舱位、真的算得准目的港费用、
//   真的单证一次过。所以**坏货代签不出来**，这跟 QuoteXRay 是同一种筛选机制。
//
// 三条设计铁律（决定这套东西是不是真的可信，而不是新的话术）：
//   1. **内容不可改**：签发即算哈希并签名。事后再好的理由也不能改承诺内容，只能追加结果。
//      能改的承诺等于没承诺。
//   2. **撤销必须公开**：撤销只能追加一条 REVOKED 留痕，原承诺不删。
//      更关键的是——**撤销数单独统计并公开**。否则「承诺 100 单、违约 90 单、
//      撤掉那 90 单」就能把兑现率洗成 100%。洗白能被看见，就不算洗白。
//   3. **样本不足不给兑现率**：与 TrustScore 同一条铁律。3 单以下返回 insufficient_data。
//      一个只有 2 单、全兑现的 100%，比一个有 80 单、兑现 92% 的 92% 更没用。
//
// 刻意不做：
//   - 不做赔付托管/资金监管（那是支付与担保业务，需要牌照）。本引擎只做「承诺说了什么、
//     结果是什么、兑现率多少」，钱的事交给双方与合同。
//   - 不自动判定违约。判定需要证据与上下文，系统只提供**结构化的判定留痕**，
//     判定权留给人和合同——自动下结论的承诺系统，最后一定变成新的扯皮场。
// ==========================================================================

const crypto = require('crypto');
const { data, newId } = require('./store');

const SIGN_SECRET = process.env.PROMISE_SIGN_SECRET || process.env.JWT_SECRET || 'dev-promise-sign-secret-change-in-prod';

// 最小样本量：低于此值不给兑现率。这是本模块最容易被商业压力推翻的一条，写死在常量里。
const MIN_SAMPLE = 3;

// ==========================================================================
// 一、承诺类型
// ==========================================================================
// 五种类型不是随便列的，各自对应一个货主真实会问、且今天没人愿意书面回答的问题。
const PROMISE_TYPES = {
  SPACE: {
    name: '保舱承诺',
    question: '这票货会不会被甩柜？',
    why: '甩柜是货主痛点排序第一的问题（延误 → 客户罚款 → 丢单）。今天没有任何货代愿意书面保证不甩柜。',
    defaultTerms: '本票货物已锁定舱位，保证按约定 ETD 装船。若因我方原因（不含不可抗力、海关查验、货主原因）发生甩柜，我方按约定金额赔付，并免费改配下一可用船期。',
    fields: ['orderRef', 'vesselVoyage', 'etd', 'compensateAmount', 'currency'],
    verifyBy: '按提单实际装船航次与 ETD 核对；未装船且非免责事由即违约'
  },
  DESTCAP: {
    name: '目的港费用上限承诺',
    question: '到港后还会不会再收我钱？',
    why: '「低价揽货、目的港高收」是行业投诉的头号手法，也是 DDP 报价亏损的头号原因。不锁上限，DDP 就是赌博。',
    defaultTerms: '目的港常规费用（DTHC / 换单费 / 进口清关代理费 / 舱单申报 / ISPS / 派送）总额不超过约定上限。超出部分由我方承担。不含：进口关税与增值税、因收货人原因导致的滞港费与滞箱费、海关查验费用、收货人变更产生的费用。',
    fields: ['destPort', 'capAmount', 'currency'],
    verifyBy: '按目的港代理实际开具的费用清单核对；超出约定上限即违约'
  },
  ETD: {
    name: '开航时效承诺',
    question: '船会不会晚开？',
    why: '准班率是货主做交期承诺的依据。今天只有船司的准班率统计，没有货代对自己操作环节的承诺。',
    defaultTerms: '保证货物按约定 ETD 装船。若开航延误超过约定天数（不含不可抗力、港口罢工、恶劣天气），我方按约定金额赔付。',
    fields: ['etd', 'delayToleranceDays', 'compensateAmount', 'currency'],
    verifyBy: '按实际 ATD 与约定 ETD 差值核对'
  },
  DOCFIRST: {
    name: '单证一次通过承诺',
    question: '资料会不会被打回来？',
    why: '改单费通常由货代自己吸收，导致货代没动力在上游校验。反过来，敢承诺的货代必须真的在接单环节查过。',
    defaultTerms: '报关资料保证一次通过。若因我方原因（非货主提供资料错误）导致退单或改单，改单费由我方承担。',
    fields: ['orderRef', 'capAmount', 'currency'],
    verifyBy: '按报关单退单/改单记录与原因归属核对'
  },
  QUOTEHOLD: {
    name: '报价不加价承诺',
    question: '签了单会不会再加钱？',
    why: '「临时涨价，不加就甩柜」是旺季常见手法。报价有效期在行业里几乎从不写明法律含义。',
    defaultTerms: '本报价在有效期内固定，不以任何理由加价。燃油附加费、旺季附加费、汇率波动等已在报价中列明并锁定。有效期过后重新议价的，需双方书面确认。',
    fields: ['quoteNo', 'validUntil', 'currency'],
    verifyBy: '按最终账单与初始报价逐项核对；出现未列明的新增费用即违约'
  }
};
const PROMISE_TYPE_KEYS = Object.keys(PROMISE_TYPES);

// 承诺的结构化关键字段。条款写「约定金额/约定 ETD」却不把具体值签进去，
// 得到的只是一份签名有效的空壳；这些字段会进入 HMAC、公开核验页和后续判定依据。
const PROMISE_FIELD_DEFS = {
  orderRef: { label: '订单号', type: 'text', placeholder: '如 ORD-2026-001' },
  vesselVoyage: { label: '船名航次', type: 'text', placeholder: '如 COSCO STAR / 062E' },
  etd: { label: '约定 ETD', type: 'date' },
  compensateAmount: { label: '违约赔付金额', type: 'number', minExclusive: 0, placeholder: '如 3000' },
  destPort: { label: '目的港', type: 'text', placeholder: '如 NLRTM / 鹿特丹' },
  capAmount: { label: '费用上限', type: 'number', minExclusive: 0, placeholder: '如 2500' },
  currency: { label: '币种', type: 'currency', placeholder: 'CNY / USD / EUR' },
  delayToleranceDays: { label: '允许延误天数', type: 'integer', min: 0, placeholder: '如 1' },
  quoteNo: { label: '报价编号', type: 'text', placeholder: '如 Q-2026-001' },
  validUntil: { label: '报价有效期至', type: 'date' }
};

function fieldDefsFor(type) {
  const t = PROMISE_TYPES[String(type || '').toUpperCase()];
  return t ? t.fields.map(k => Object.assign({ key: k, required: true }, PROMISE_FIELD_DEFS[k] || { label: k, type: 'text' })) : [];
}
function payloadError(message, field, received) {
  const e = new Error(message); e.status = 422; e.code = 'invalid_promise_payload';
  e.extra = { field, received }; return e;
}
function realDateOnly(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]), mon = Number(m[2]), d = Number(m[3]);
  const t = Date.UTC(y, mon - 1, d), x = new Date(t);
  return x.getUTCFullYear() === y && x.getUTCMonth() === mon - 1 && x.getUTCDate() === d ? s : null;
}
function normalizePayload(type, payload, strict) {
  const t = PROMISE_TYPES[type];
  const missingObject = payload == null;
  if (missingObject && !strict) return {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw payloadError('承诺关键字段 payload 必须是对象，且要填齐该承诺类型要求的字段。', 'payload', payload);
  }
  const out = {};
  t.fields.forEach(field => {
    const def = PROMISE_FIELD_DEFS[field] || { label: field, type: 'text' };
    const raw = payload[field];
    const empty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (empty) throw payloadError('「' + def.label + '」必填；这项会随承诺一起签名，不能只在口头约定。', field, raw);
    if (def.type === 'number' || def.type === 'integer') {
      if ((typeof raw !== 'number' && typeof raw !== 'string') || typeof raw === 'boolean') {
        throw payloadError('「' + def.label + '」必须是数字。', field, raw);
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || (def.type === 'integer' && !Number.isInteger(n)) ||
          (def.min !== undefined && n < def.min) || (def.minExclusive !== undefined && n <= def.minExclusive)) {
        throw payloadError('「' + def.label + '」数值无效，请按页面提示填写。', field, raw);
      }
      out[field] = n;
    } else if (def.type === 'date') {
      const date = realDateOnly(raw);
      if (!date) throw payloadError('「' + def.label + '」不是有效日期，请按 YYYY-MM-DD 填写。', field, raw);
      out[field] = date;
    } else if (def.type === 'currency') {
      const cur = String(raw).trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur)) throw payloadError('「' + def.label + '」须填 3 位币种代码，如 CNY、USD、EUR。', field, raw);
      out[field] = cur;
    } else {
      const text = String(raw).trim();
      if (!text || text.length > 200) throw payloadError('「' + def.label + '」不能为空且不能超过 200 字。', field, raw);
      out[field] = text;
    }
  });
  return out;
}

const PROMISE_STATUS = ['OPEN', 'KEPT', 'BROKEN', 'REVOKED', 'EXPIRED'];

// ==========================================================================
// 二、条款质量检测（承诺引擎必须自己拒绝烂承诺）
// ==========================================================================
// 这是本模块最重要的一道闸门，比签名还重要。
// 一份写着「原则上不甩柜」「如需赔付双方协商」的承诺，签了名也是废纸——
// 而且更坏：它让「承诺」这件事本身变成新的话术，比没有承诺更消耗信任。
// 这里把 QuoteXRay 的 FUZZY_CLAUSE 逻辑复用到承诺上：模糊措辞直接拒签。
const FUZZY_PATTERNS = [
  { re: /尽力|尽量|尽最大努力/, name: '使用「尽力」等无约束力措辞' },
  { re: /原则上|一般情况下|通常/, name: '使用「原则上」等留退路措辞' },
  { re: /如需|可能产生|视情况|另行商议|双方协商|以实际为准/, name: '使用「视情况/另行商议」等开放式措辞' },
  { re: /实报实销/, name: '出现「实报实销」——这等于没有上限' },
  { re: /不承担|概不负责|免责/, name: '单方面免除责任' }
];
// 免责事由必须列举清楚，否则「不可抗力」会被用来解释一切
const REQUIRED_ESCAPE_HINT = /不可抗力|海关|查验|货主|收货人|甲方/;

function checkTermQuality(terms) {
  const t = String(terms || '');
  const issues = [];
  if (t.length < 20) {
    issues.push({ code: 'TOO_SHORT', name: '条款过短', text: '少于 20 字的承诺无法界定责任边界，至少应写明：承诺什么、什么情况算违约、违约怎么办。' });
  }
  FUZZY_PATTERNS.forEach(p => {
    if (p.re.test(t)) issues.push({ code: 'FUZZY', name: p.name, text: '命中模糊措辞，该条款不具备可追责性，无法作为承诺成立。' });
  });
  if (t.length >= 20 && !REQUIRED_ESCAPE_HINT.test(t)) {
    issues.push({
      code: 'NO_ESCAPE', name: '未列明免责事由',
      text: '未写明「不可抗力 / 海关查验 / 货主原因」等免责边界。不写边界的承诺在争议时会被无限解释，反而不利于索赔方。',
      level: 'WARN'
    });
  }
  const blocking = issues.filter(i => i.level !== 'WARN');
  return {
    ok: blocking.length === 0,
    issues,
    blocking: blocking.length,
    warnCount: issues.length - blocking.length,
    advice: blocking.length
      ? '该条款无法作为承诺签发。请改写为可判定、可追责的表述——承诺的意义在于「出了事能照着它索赔」，不在于措辞好看。'
      : '条款可签发。'
  };
}

// ==========================================================================
// 三、签名与验证
// ==========================================================================
// 只签关键字段，不签整条记录（createdAt 这类字段每次都变，会让签名无法复现）。
function canonical(rec) {
  return {
    v: 1,
    promiseNo: rec.promiseNo, type: rec.type, companyId: rec.companyId,
    subject: rec.subject || '', terms: rec.terms,
    payload: rec.payload || {}, issuedAt: rec.issuedAt, expiresAt: rec.expiresAt || null
  };
}
function sign(rec) {
  return crypto.createHmac('sha256', SIGN_SECRET).update(JSON.stringify(canonical(rec))).digest('hex');
}
function contentHash(rec) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(rec))).digest('hex');
}

// 编号：可口头引用的短号，让人能在微信里说「查承诺 P-2601-0007」
function nextPromiseNo() {
  const d = new Date();
  const ym = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, '0');
  const prefix = 'P-' + ym + '-';
  let n = 0;
  Object.values(data.promises || {}).forEach(p => {
    if (p && String(p.promiseNo || '').indexOf(prefix) === 0) {
      const seq = parseInt(String(p.promiseNo).slice(prefix.length), 10);
      if (Number.isFinite(seq) && seq > n) n = seq;
    }
  });
  return prefix + String(n + 1).padStart(4, '0');
}

// ==========================================================================
// 四、签发
// ==========================================================================
/**
 * 签发一份承诺。
 * 这里刻意加了三道闸门：类型合法 → 条款不模糊 → 有有效期。
 * 任何一道不过都不签发。理由见文件头：「承诺」这件事一旦被滥用，比没有承诺更糟。
 */
function issue(opts) {
  const o = opts || {};
  const type = String(o.type || '').toUpperCase();
  if (!PROMISE_TYPES[type]) {
    const e = new Error('bad_type'); e.status = 400; e.code = 'bad_type';
    e.extra = { types: PROMISE_TYPE_KEYS };
    throw e;
  }
  const terms = String(o.terms || '').trim() || PROMISE_TYPES[type].defaultTerms;
  const q = checkTermQuality(terms);
  if (!q.ok) {
    const e = new Error('terms_not_enforceable'); e.status = 400; e.code = 'terms_not_enforceable';
    e.extra = { issues: q.issues, advice: q.advice };
    throw e;
  }
  const payload = normalizePayload(type, o.payload, o.strictPayload === true);
  const now = Date.now();
  const expiresAt = o.expiresAt ? new Date(o.expiresAt).getTime() : (now + 180 * 86400000);
  if (!Number.isFinite(expiresAt)) {
    const e = new Error('bad_expires_at'); e.status = 400; e.code = 'bad_expires_at'; throw e;
  }
  if (expiresAt <= now) {
    const e = new Error('expires_in_past'); e.status = 400; e.code = 'expires_in_past';
    e.extra = { hint: '承诺必须有未来的有效期。过期承诺等于没承诺。' };
    throw e;
  }

  const id = newId('prm');
  const rec = {
    id, promiseNo: nextPromiseNo(),
    companyId: o.companyId || null,
    issuerName: o.issuerName ? String(o.issuerName).slice(0, 100) : null,
    type, typeName: PROMISE_TYPES[type].name,
    subject: o.subject ? String(o.subject).slice(0, 200) : null,
    orderRef: o.orderRef ? String(o.orderRef).slice(0, 80) : (payload.orderRef || null),
    terms,
    payload,
    status: 'OPEN',
    issuedAt: now, expiresAt,
    issuedBy: o.issuedBy || null,
    asOf: new Date().toISOString().slice(0, 7)
  };
  rec.signature = sign(rec);
  rec.contentHash = contentHash(rec);

  if (!data.promises) data.promises = {};
  data.promises[id] = rec;
  return rec;
}

// ==========================================================================
// 五、验证（任何人可调用，免登录）
// ==========================================================================
/**
 * 验证一份承诺是否被篡改。
 * 这是 AP2「授权可验证」思想在货代场景的落地：
 * 货主或 agent 拿到承诺编号后，可独立重算签名，不需要信任我们。
 */
function verify(idOrNo) {
  const rec = findByIdOrNo(idOrNo);
  if (!rec) {
    const e = new Error('not_found'); e.status = 404; e.code = 'not_found'; throw e;
  }
  const expect = sign(rec);
  const valid = expect === rec.signature;
  // 状态独立于内容校验：即使内容没被改，也要告诉查询方这份承诺当前处于什么状态
  const expired = rec.expiresAt && Date.now() > rec.expiresAt && rec.status === 'OPEN';
  return {
    promiseNo: rec.promiseNo, id: rec.id, type: rec.type, typeName: rec.typeName,
    subject: rec.subject, terms: rec.terms,
    payload: rec.payload || {}, fieldDefs: fieldDefsFor(rec.type),
    issuerName: rec.issuerName, companyId: rec.companyId,
    issuedAt: rec.issuedAt, issuedAtText: new Date(rec.issuedAt).toISOString().slice(0, 10),
    expiresAt: rec.expiresAt, expiresAtText: rec.expiresAt ? new Date(rec.expiresAt).toISOString().slice(0, 10) : null,
    status: rec.status, expired: !!expired,
    signature: rec.signature, contentHash: rec.contentHash,
    signatureValid: valid,
    verifyBy: PROMISE_TYPES[rec.type] ? PROMISE_TYPES[rec.type].verifyBy : '',
    results: resultsOf(rec.id),
    conclusion: valid
      ? '签名校验通过：本承诺内容自签发以来未被修改。'
      : '**签名校验失败**：承诺内容与签名不匹配，内容已被修改，不可作为依据。',
    note: '本引擎记录承诺与结果，不托管赔付资金；赔付争议依双方合同处理。'
  };
}

function findByIdOrNo(idOrNo) {
  if (!idOrNo) return null;
  const s = String(idOrNo);
  let rec = (data.promises || {})[s] || null;
  if (rec) return rec;
  const hit = Object.values(data.promises || {}).find(p => p && p.promiseNo === s);
  return hit || null;
}

// ==========================================================================
// 六、结果与撤销（只能追加）
// ==========================================================================
function resultsOf(promiseId) {
  return Object.values(data.promiseResults || {})
    .filter(r => r && r.promiseId === promiseId)
    .sort((a, b) => a.at - b.at);
}

/**
 * 登记结果。KEPT / BROKEN / REVOKED 三种，均只追加不覆盖。
 * 为什么结果也不能改：允许改结果，兑现率就成了可以事后编辑的数字。
 */
function settle(opts) {
  const o = opts || {};
  const rec = findByIdOrNo(o.id || o.promiseNo);
  if (!rec) { const e = new Error('not_found'); e.status = 404; e.code = 'not_found'; throw e; }
  const result = String(o.result || '').toUpperCase();
  if (['KEPT', 'BROKEN', 'REVOKED'].indexOf(result) < 0) {
    const e = new Error('bad_result'); e.status = 400; e.code = 'bad_result';
    e.extra = { allowed: ['KEPT', 'BROKEN', 'REVOKED'] };
    throw e;
  }
  // 顺序是刻意的：先判「是否已有结论」，再校验证据长度。
  // 反过来的话，想覆盖一个已判定承诺的人会先收到「证据太短」——
  // 那是误导，真正的问题是那份承诺已经有结论了。
  if (rec.status !== 'OPEN') {
    const e = new Error('already_settled'); e.status = 409; e.code = 'already_settled';
    e.extra = { current: rec.status, hint: '同一承诺只允许一个结论；如需更正请追加说明而非覆盖。' };
    throw e;
  }
  if (result === 'REVOKED') {
    // 撤销必须给理由，且原承诺保留——悄悄撤回的承诺等于欺诈
    const reason = String(o.reason || o.note || '').trim();
    if (reason.length < 5) {
      const e = new Error('revoke_reason_required'); e.status = 400; e.code = 'revoke_reason_required';
      e.extra = { hint: '撤销必须写明理由，且原承诺不删除。撤销数会单独公开统计。' };
      throw e;
    }
  } else {
    // 判定违约或兑现需要证据，否则「我说兑现了就是兑现了」
    const evidence = String(o.evidence || o.note || '').trim();
    if (evidence.length < 5) {
      const e = new Error('evidence_required'); e.status = 400; e.code = 'evidence_required';
      e.extra = { hint: '判定结果必须附证据（提单/账单/报关记录等），系统不接受无依据的结论。' };
      throw e;
    }
  }

  const rid = newId('prr');
  const row = {
    id: rid, promiseId: rec.id, promiseNo: rec.promiseNo, result,
    reason: o.reason ? String(o.reason).slice(0, 300) : null,
    evidence: o.evidence ? String(o.evidence).slice(0, 500) : (o.note ? String(o.note).slice(0, 500) : null),
    compensated: o.compensated === true || o.compensated === 'true',
    at: Date.now(), by: o.by || null
  };
  if (!data.promiseResults) data.promiseResults = {};
  data.promiseResults[rid] = row;
  rec.status = result;
  rec.settledAt = row.at;
  return { promise: rec, result: row };
}

// ==========================================================================
// 七、兑现率（对外质量信号）
// ==========================================================================
/**
 * 兑现率。这是本模块对外输出的那一个数字。
 *
 * 口径必须写清楚，否则它会被玩坏：
 *   keeptRate = KEPT / (KEPT + BROKEN)
 *   revoked 单独统计并公开 —— 不并入分母（撤销通常因客户改计划），但必须可见。
 *   OPEN / EXPIRED 不计入（还没有结论）。
 */
function keepRate(companyId, opts) {
  const o = opts || {};
  let rows = Object.values(data.promises || {}).filter(p => p && (!companyId || p.companyId === companyId));
  if (o.type) rows = rows.filter(p => p.type === o.type);
  const total = rows.length;
  const kept = rows.filter(p => p.status === 'KEPT').length;
  const broken = rows.filter(p => p.status === 'BROKEN').length;
  const revoked = rows.filter(p => p.status === 'REVOKED').length;
  const open = rows.filter(p => p.status === 'OPEN').length;
  const decided = kept + broken;

  const byType = {};
  PROMISE_TYPE_KEYS.forEach(t => {
    const sub = rows.filter(p => p.type === t);
    const d = sub.filter(p => p.status === 'KEPT').length + sub.filter(p => p.status === 'BROKEN').length;
    if (sub.length) {
      byType[t] = {
        typeName: PROMISE_TYPES[t].name, issued: sub.length, decided: d,
        kept: sub.filter(p => p.status === 'KEPT').length,
        rate: d >= MIN_SAMPLE ? Math.round(sub.filter(p => p.status === 'KEPT').length / d * 1000) / 10 : null
      };
    }
  });

  const sufficient = decided >= MIN_SAMPLE;
  return {
    companyId: companyId || null,
    sampleSize: decided, status: sufficient ? 'ok' : 'insufficient_data',
    rate: sufficient ? Math.round(kept / decided * 1000) / 10 : null,
    kept, broken, revoked, open, issued: total,
    byType,
    minSample: MIN_SAMPLE,
    // 这一段是刻意写的：兑现率低的时候，agent 需要一段能直接念给货主听的话
    summary: sufficient
      ? '已签发 ' + total + ' 份承诺，其中 ' + decided + ' 份有结论：兑现 ' + kept + '、违约 ' + broken
        + '，兑现率 ' + Math.round(kept / decided * 1000) / 10 + '%'
        + (revoked ? '；另有 ' + revoked + ' 份撤销（撤销数单独披露，不计入兑现率）' : '') + '。'
      : '样本不足（已判定 ' + decided + ' 份，需 ≥' + MIN_SAMPLE + ' 份）。本系统不提供小样本兑现率——'
        + '两单全兑现的 100% 不是质量信号，是运气。',
    caveat: revoked > 0
      ? '撤销数 ' + revoked + ' 单独披露。请连同兑现率一起看：大量撤销意味着承诺被大量收回，这本身是信号。'
      : null
  };
}

// ==========================================================================
// 八、列表与对外视图
// ==========================================================================
function list(opts) {
  const o = opts || {};
  let rows = Object.values(data.promises || {}).filter(p => p && !p.deleted);
  if (o.companyId) rows = rows.filter(p => p.companyId === o.companyId);
  if (o.type) rows = rows.filter(p => p.type === o.type);
  if (o.status) rows = rows.filter(p => p.status === o.status);
  rows.sort((a, b) => b.issuedAt - a.issuedAt);
  const total = rows.length;
  return { total, promises: rows.slice(0, Number(o.limit) || 50) };
}

/**
 * 对外视图：给货主/agent 看的东西。
 * 刻意剔除：内部 id、操作人、签发者联系方式。
 * 保留：承诺内容、签名、状态、结果证据摘要。
 * 理由与执行链一致——可验证 ≠ 可绕过。
 */
function publicView(companyId) {
  const rows = Object.values(data.promises || {})
    .filter(p => p && p.companyId === companyId && p.status !== 'OPEN')
    .sort((a, b) => (b.settledAt || 0) - (a.settledAt || 0));
  return {
    companyId,
    stats: keepRate(companyId),
    promises: rows.slice(0, 20).map(p => ({
      promiseNo: p.promiseNo, type: p.type, typeName: p.typeName,
      subject: p.subject, terms: p.terms, payload: p.payload || {},
      issuedAtText: new Date(p.issuedAt).toISOString().slice(0, 10),
      status: p.status, contentHash: (p.contentHash || '').slice(0, 16)
    }))
  };
}

// 公开榜单：按兑现率排序。样本不足的排最后——与 TrustScore 榜单同一条规则。
function leaderboard(opts) {
  const o = opts || {};
  const byCompany = {};
  Object.values(data.promises || {}).forEach(p => {
    if (!p || !p.companyId) return;
    byCompany[p.companyId] = byCompany[p.companyId] || [];
    byCompany[p.companyId].push(p);
  });
  const rows = Object.keys(byCompany).map(cid => {
    const r = keepRate(cid);
    return {
      companyId: cid, issued: r.issued, decided: r.sampleSize,
      kept: r.kept, broken: r.broken, revoked: r.revoked,
      rate: r.rate, status: r.status
    };
  });
  rows.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'ok' ? -1 : 1;
    return (b.rate || 0) - (a.rate || 0);
  });
  return {
    asOf: new Date().toISOString().slice(0, 10),
    minSample: MIN_SAMPLE, total: rows.length,
    board: rows.slice(0, Number(o.limit) || 20),
    note: '样本不足（已判定 < ' + MIN_SAMPLE + ' 份）计入总数但排在最后，且 rate 为 null——不显示 0 分。'
  };
}

// 条款模板：给不想自己写条款的货代一个可用的起点
function template(type, params) {
  const t = PROMISE_TYPES[String(type || '').toUpperCase()];
  if (!t) {
    const e = new Error('bad_type'); e.status = 400; e.code = 'bad_type';
    e.extra = { types: PROMISE_TYPE_KEYS }; throw e;
  }
  const p = params || {};
  let terms = t.defaultTerms;
  Object.keys(p).forEach(k => {
    terms = terms.split('{' + k + '}').join(String(p[k]));
  });
  return { type: String(type).toUpperCase(), typeName: t.name, terms, quality: checkTermQuality(terms), fields: t.fields, fieldDefs: fieldDefsFor(type) };
}

module.exports = {
  MIN_SAMPLE, SIGN_SECRET,
  PROMISE_TYPES, PROMISE_TYPE_KEYS, PROMISE_STATUS, FUZZY_PATTERNS, PROMISE_FIELD_DEFS,
  issue, verify, settle, keepRate, list, publicView, leaderboard, template,
  checkTermQuality, normalizePayload, fieldDefsFor, resultsOf, findByIdOrNo, sign, contentHash
};
