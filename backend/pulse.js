'use strict';
// Agent 时代 · 第二期核心：港口本地实时情报层（Yangshan Pulse）
//
// 为什么这是第一优先级（战略依据，来自 docs/research-industry-painpoints.md 第五章）：
//   行业信息不对称分三类，被 agent 摧毁的难易度完全不同。
//   A 类（纯数据：运价、箱态、HS、船期）会被通用 agent 几小时内抹平，做它等于做人人可做的活。
//   C 类（物理/关系型）短期打不掉，其中 C1「本地实时情报」列第一：
//   「闸口拥堵、堆场有箱、查验排期、大桥错峰——无公开数据接口，靠人脉」。
//   调研第 4.1 节确认：连最完整的竞品海管家都没做这块。这是全行业最大空位。
//
// 本模块把 C1 从「人脉和微信群」变成「结构化、可订阅、可验证、Agent 免登录可读」的数据流。
// 它同时是 Collison 长文里最值钱的那句话的落地：
//   「Agents will hungrily collect signals about quality... information about product quality
//     becomes more valuable.」
//   一个货主的 agent 想回答「现在港口进港堵不堵」，今天它查不到任何地方。谁先提供，谁就是默认数据源。
//
// 两条设计铁律（与 TrustScore 同源，决定这套数据有没有人信）：
//   1. 没有上报就返回 insufficient_data，绝不编造。会承认「不知道」的数据源才配被 agent 引用。
//   2. 情报会过期——必须显式衰减。一条 8 小时前的「闸口堵 90 分钟」是噪音，不是情报。
//      不衰减的实时情报系统，第三天就会变成垃圾场并被所有人弃用。
//
// 集合依赖：pulseReports / pulseVotes / pulseSubs（只读 users 取上报者身份，不读业务数据）

const crypto = require('crypto');
const { data, newId } = require('./store');

// ================= 情报类型 =================
// decayMin = 半衰期（分钟）：情报置信度衰减到一半所需时间。
// 按「这条信息多久会自然失真」定，不是拍脑袋：
//   闸口拥堵变化最快（一辆事故车就能改变），半衰期 45 分钟；
//   堆场空箱半天内基本稳定；码头/截关变更以天计。
const PULSE_TYPES = {
  GATE_CONGESTION:  { name: '闸口拥堵',   unit: '分钟', decayMin: 45,  numeric: true,  desc: '进港闸口排队等待时长' },
  YARD_EMPTY:       { name: '堆场空箱',   unit: '个',   decayMin: 240, numeric: true,  desc: '某堆场可提空箱数量' },
  INSPECTION_QUEUE: { name: '查验排队',   unit: '票',   decayMin: 120, numeric: true,  desc: '查验点待查票数' },
  BRIDGE_WINDOW:    { name: '大桥通行',   unit: '状态', decayMin: 90,  numeric: false, desc: '东海大桥错峰/管制/畅通' },
  TERM_CHANGE:      { name: '码头变更',   unit: '状态', decayMin: 360, numeric: false, desc: '截关提前/爆舱/退关等码头侧变更' },
  WEATHER_CLOSE:    { name: '天气封港',   unit: '状态', decayMin: 180, numeric: false, desc: '大风/大雾导致的停止作业' },
  CUSTOMS_SYSTEM:   { name: '通关系统',   unit: '状态', decayMin: 120, numeric: false, desc: '海关/单一窗口系统异常或查验率异常' }
};
const PULSE_TYPE_KEYS = Object.keys(PULSE_TYPES);

// 港口作业地点白名单。不收自由文本地点——自由文本会让「同一个闸口」出现十种写法，
// 直接导致聚合失效（这是众包数据最常见的死法）。
const PLACES = {
  YS1:  '港口一期',
  YS2:  '港口二期',
  YS3:  '港口三期',
  YS4:  '港口四期（自动化）',
  DH:   '东海大桥',
  LCH:  '芦潮港辅助作业区',
  WGQ:  '外高桥',
  CFS:  '港口周边堆场/仓库'
};
const PLACE_KEYS = Object.keys(PLACES);

// 非数值型情报的取值白名单（防止自由文本污染聚合）
const STATE_VALUES = ['CLEAR', 'SLOW', 'BLOCKED', 'UNKNOWN']; // 畅通 / 缓慢 / 中断 / 不明
const STATE_NAMES = { CLEAR: '畅通', SLOW: '缓慢', BLOCKED: '中断', UNKNOWN: '不明' };

// ================= 静态事实库（不会衰减，agent 可放心引用）=================
// 这一块和上面的众包情报性质完全不同，但价值同样大：
//   众包情报回答「现在怎么样」，静态事实回答「规则是什么」。
//   港口有一批硬规则（进港顺序与外高桥相反、超重阈值、VGM 罚则、截关补救窗口），
//   它们今天散落在老师傅的脑子里和手册的角落里，全网没有一个结构化、可被 agent 引用的版本。
//   Collison 说「未设门的事实」才是真杠杆——这就是。
// 全部标注 source，是会过期的就写 asOf，不做假精确。
const YANGSHAN_FACTS_AS_OF = '2026-10';
const YANGSHAN_FACTS = [
  {
    key: 'GATE_SEQUENCE',
    topic: '进港顺序',
    claim: '港口进港顺序为「先一放 → 进港落箱 → 二放」，与外高桥「先进港 → 后报关」相反。搞反顺序等于白跑一趟。',
    source: '《外贸物流港口创业实操全手册》环节⑥⑦',
    audience: ['货主', '车队', '报关行']
  },
  {
    key: 'WEIGHT_LIMIT_40HQ',
    topic: '超重阈值',
    claim: '港口对超重零容忍：40\'HQ 总重超过约 30480 kg 需交超重费（约 832 元/柜），超过 28 吨可能直接拒装，需改配。',
    source: '《外贸物流港口创业实操全手册》环节⑤',
    audience: ['货主', '车队']
  },
  {
    key: 'VGM_PENALTY',
    topic: 'VGM 罚则',
    claim: 'VGM 申报错误罚款 5000–50000 元，且港口对超重零容忍。VGM 必须在截单前提交。',
    source: '《外贸物流港口创业实操全手册》环节⑤',
    audience: ['货主', '货代']
  },
  {
    key: 'ROLLOVER_WINDOW',
    topic: '甩柜补救窗口',
    claim: '错过截关被甩柜后，3 天内可申请改配最近船期；超过 3 天需等 1–2 周后的舱位，并产生改配费。',
    source: '《外贸物流港口创业实操全手册》环节⑧',
    audience: ['货主']
  },
  {
    key: 'BOOKING_LEAD',
    topic: '订舱提前期',
    claim: '订舱需提前 10–14 天（旺季 15–30 天）',
    source: '《外贸物流港口创业实操全手册》环节③',
    audience: ['货主', '货代']
  },
  {
    key: 'BRIDGE_OFFPEAK',
    topic: '东海大桥错峰',
    claim: '东海大桥集卡错峰时段为 6–9 时与 18–24 时；需大桥通行证，且有限速与车辆要求。',
    source: '《外贸物流港口创业实操全手册》环节⑦',
    audience: ['车队']
  },
  {
    key: 'TIMELINE_REDLINES',
    topic: '三条硬红线',
    claim: '截单 SI / 截关 CY / 开船 ETD 三条红线全部写在 SO 上，迟到即甩柜、改配或罚款。',
    source: '《外贸物流港口创业实操全手册》环节⑧',
    audience: ['货主', '货代', '车队']
  },
  {
    key: 'PORT_THROUGHPUT',
    topic: '港口吞吐底数',
    claim: '上海港 2025 年 5506 万 TEU；其中港口 2870.6 万 TEU，占全港 52.1%，同比 +10.4%。北侧港区 2026 年投产，新增 1160 万 TEU 能力。',
    source: '《外贸物流行业竞争与前景分析》第一节',
    audience: ['货主', '货代']
  }
];

// ================= 通用助手 =================
function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function clamp01(x) { return Math.max(0, Math.min(1, x)); }
function r1(x) { return Math.round(x * 10) / 10; }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/** 贝叶斯平滑的上报者信誉：新人从 0.5 起步，不会因一两条数据被封死，也不会刷几条就封神 */
function bayesian(confirms, disputes) {
  return (confirms + 1) / (confirms + disputes + 2);
}

/** 某个上报者的历史信誉（用他名下所有已被投票的情报统计） */
function reporterReputation(userId) {
  let c = 0, d = 0;
  Object.values(data.pulseReports || {}).forEach(r => {
    if (!r || r.reporterId !== userId) return;
    c += num(r.confirms); d += num(r.disputes);
  });
  return { reputation: bayesian(c, d), confirms: c, disputes: d, sample: c + d };
}

// ================= 情报上报 =================
/**
 * 上报一条情报。
 * 校验刻意偏紧：类型/地点/取值必须是白名单内的枚举值 —— 众包数据的价值全在可聚合，
 * 一旦放行自由文本，后期无法聚合，整个模块报废。
 */
function report(input) {
  const b = input || {};
  const type = String(b.type || '').toUpperCase();
  if (!PULSE_TYPES[type]) throw Object.assign(new Error('bad_type'), { code: 'bad_type', status: 400 });
  const place = String(b.place || '').toUpperCase();
  if (!PLACES[place]) throw Object.assign(new Error('bad_place'), { code: 'bad_place', status: 400 });

  const def = PULSE_TYPES[type];
  let value;
  if (def.numeric) {
    value = num(b.value, NaN);
    if (!isFinite(value) || value < 0) throw Object.assign(new Error('bad_value'), { code: 'bad_value', status: 400 });
    // 物理上限护栏：闸口等 900 分钟、堆场 10 万个空箱，都是录入错误而非情报。
    // 宁可拒收也不让脏数据进入聚合（脏数据一旦进了，置信度模型会被带偏且无法回溯）。
    if (type === 'GATE_CONGESTION' && value > 600) throw Object.assign(new Error('value_out_of_range'), { code: 'value_out_of_range', status: 400 });
    if (type === 'YARD_EMPTY' && value > 5000) throw Object.assign(new Error('value_out_of_range'), { code: 'value_out_of_range', status: 400 });
    if (type === 'INSPECTION_QUEUE' && value > 500) throw Object.assign(new Error('value_out_of_range'), { code: 'value_out_of_range', status: 400 });
  } else {
    value = String(b.value || '').toUpperCase();
    if (!STATE_VALUES.includes(value)) throw Object.assign(new Error('bad_value'), { code: 'bad_value', status: 400 });
  }

  const now = Date.now();
  const id = newId('pulse');
  const rec = {
    id,
    type, typeName: def.name,
    place, placeName: PLACES[place],
    value, unit: def.unit,
    note: String(b.note || '').slice(0, 200),
    reporterId: b.reporterId || '',
    reporterRole: String(b.reporterRole || 'UNKNOWN').toUpperCase(), // FLEET/CUSTOMS/FORWARDER/YARD/OTHER
    companyId: b.companyId || '',
    at: now,
    expireAt: now + def.decayMin * 4 * 60000, // 4 个半衰期后彻底失效（那时置信度已衰减到 6%）
    confirms: 0, disputes: 0,
    deleted: false
  };
  // 上报者的自我确认：不能给自己的情报刷票，但记为 1 个「有目击者」
  rec.evidenceHash = sha256([rec.type, rec.place, rec.value, rec.at, rec.reporterId].join('|'));
  if (!data.pulseReports) data.pulseReports = {};
  data.pulseReports[id] = rec;
  return rec;
}

/** 对一条情报投票（确认 / 反驳）。一人一票，改票以最后一次为准。 */
function vote(reportId, userId, voteType) {
  const r = data.pulseReports && data.pulseReports[reportId];
  if (!r || r.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const v = String(voteType || '').toUpperCase();
  if (!['CONFIRM', 'DISPUTE'].includes(v)) throw Object.assign(new Error('bad_vote'), { code: 'bad_vote', status: 400 });
  if (!data.pulseVotes) data.pulseVotes = {};
  // 不能给自己的上报投票（否则信誉模型可被自刷）
  if (r.reporterId && r.reporterId === userId) {
    throw Object.assign(new Error('cannot_vote_own'), { code: 'cannot_vote_own', status: 400 });
  }
  const exist = Object.values(data.pulseVotes).find(x => x && x.reportId === reportId && x.voterId === userId);
  if (exist) {
    if (exist.vote === v) return { changed: false, report: r };
    if (exist.vote === 'CONFIRM') r.confirms = Math.max(0, num(r.confirms) - 1);
    else r.disputes = Math.max(0, num(r.disputes) - 1);
    exist.vote = v; exist.at = Date.now();
  } else {
    const vid = newId('pv');
    data.pulseVotes[vid] = { id: vid, reportId, voterId: userId, vote: v, at: Date.now() };
  }
  if (v === 'CONFIRM') r.confirms = num(r.confirms) + 1;
  else r.disputes = num(r.disputes) + 1;
  return { changed: true, report: r };
}

// ================= 置信度模型（本模块的灵魂）=================
/**
 * 一条情报现在还值不值得信。
 * 三个因子相乘/加权，且每个因子都可被外部解释（agent 需要能向货主交代依据）：
 *   freshness   —— 时间衰减，2^(-age/halfLife)，半衰期由类型决定
 *   reputation  —— 上报者历史准确率（贝叶斯平滑）
 *   corroboration —— 本条情报被多少人确认/反驳
 */
function confidenceOf(r, now) {
  now = now || Date.now();
  const def = PULSE_TYPES[r.type] || { decayMin: 120 };
  const ageMin = Math.max(0, (now - num(r.at)) / 60000);
  const freshness = Math.pow(0.5, ageMin / def.decayMin);
  const rep = r.reporterId ? reporterReputation(r.reporterId).reputation : 0.4; // 匿名上报信任度更低
  const corrob = clamp01(0.5 + 0.15 * (num(r.confirms) - num(r.disputes)));
  const score = 100 * freshness * (0.45 + 0.35 * rep + 0.20 * corrob);
  return {
    score: Math.max(0, Math.min(100, r1(score))),
    freshness: r1(freshness * 100),
    reputation: r1(rep * 100),
    corroboration: r1(corrob * 100),
    ageMin: Math.round(ageMin)
  };
}

/** 情报状态：DISPUTED（被多数反驳）> RETIRED（过期）> STALE（衰减过半）> ACTIVE */
function statusOf(r, conf, now) {
  now = now || Date.now();
  if (num(r.disputes) > num(r.confirms) && num(r.disputes) >= 2) return 'DISPUTED';
  if (num(r.expireAt) && now > num(r.expireAt)) return 'RETIRED';
  if (conf.score < 25) return 'STALE';
  return 'ACTIVE';
}

/** 数值型情报的严重度：按该类型经验区间分档，供看板排序与告警用 */
function severityOf(r) {
  if (r.type === 'GATE_CONGESTION') {
    const v = num(r.value);
    if (v >= 120) return 'CRITICAL';
    if (v >= 60) return 'HIGH';
    if (v >= 30) return 'MEDIUM';
    return 'LOW';
  }
  if (r.type === 'INSPECTION_QUEUE') {
    const v = num(r.value);
    if (v >= 60) return 'CRITICAL';
    if (v >= 30) return 'HIGH';
    if (v >= 10) return 'MEDIUM';
    return 'LOW';
  }
  if (r.type === 'YARD_EMPTY') {
    const v = num(r.value);
    return v === 0 ? 'HIGH' : 'LOW'; // 没箱才是问题
  }
  if (r.value === 'BLOCKED') return 'CRITICAL';
  if (r.value === 'SLOW') return 'MEDIUM';
  return 'LOW';
}

// ================= 查询与聚合 =================
/**
 * 当前有效情报流。
 * @param {object} opts { place, type, minConfidence, limit, includeRetired }
 */
function current(opts) {
  opts = opts || {};
  const now = Date.now();
  const minConf = num(opts.minConfidence, 0);
  const place = opts.place ? String(opts.place).toUpperCase() : '';
  const type = opts.type ? String(opts.type).toUpperCase() : '';
  const out = [];
  Object.values(data.pulseReports || {}).forEach(r => {
    if (!r || r.deleted) return;
    if (place && r.place !== place) return;
    if (type && r.type !== type) return;
    const conf = confidenceOf(r, now);
    const status = statusOf(r, conf, now);
    if (status === 'RETIRED' && !opts.includeRetired) return;
    if (conf.score < minConf) return;
    out.push({
      id: r.id,
      type: r.type, typeName: r.typeName,
      place: r.place, placeName: r.placeName,
      value: r.value, unit: r.unit,
      valueText: PULSE_TYPES[r.type] && !PULSE_TYPES[r.type].numeric ? (STATE_NAMES[r.value] || r.value) : String(r.value) + ' ' + r.unit,
      severity: severityOf(r),
      status,
      confidence: conf.score,
      breakdown: { freshness: conf.freshness, reputation: conf.reputation, corroboration: conf.corroboration },
      ageMin: conf.ageMin,
      confirms: num(r.confirms), disputes: num(r.disputes),
      reporterRole: r.reporterRole,
      note: r.note,
      at: new Date(num(r.at)).toISOString(),
      evidenceHash: r.evidenceHash
    });
  });
  const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  out.sort((a, b) => (rank[a.severity] - rank[b.severity]) || (b.confidence - a.confidence));
  const limit = Math.max(1, Math.min(200, num(opts.limit, 50)));
  return {
    asOf: new Date(now).toISOString(),
    total: out.length,
    signals: out.slice(0, limit)
  };
}

/**
 * 某一类情报在一个地点的聚合结论。
 * 取有效情报的「置信度加权中位数」——不取平均，因为一条离谱的上报不该拖垮结论。
 */
function aggregate(place, type) {
  const res = current({ place, type, includeRetired: false, limit: 200 });
  const active = res.signals.filter(s => s.status !== 'DISPUTED' && s.confidence >= 20);
  if (active.length === 0) {
    return { place, placeName: PLACES[place] || place, type, typeName: (PULSE_TYPES[type] || {}).name || type, status: 'insufficient_data', sampleSize: 0 };
  }
  const def = PULSE_TYPES[type] || {};
  let value = null;
  if (def.numeric) {
    // 加权中位数：按置信度降序累加权重，取权重达到一半时对应的值
    const arr = active.slice().sort((a, b) => b.confidence - a.confidence);
    const totalW = arr.reduce((s, x) => s + x.confidence, 0);
    let acc = 0;
    for (const x of arr) { acc += x.confidence; if (acc >= totalW / 2) { value = num(x.value); break; } }
  } else {
    // 状态型：置信度最高的那条说了算（状态不可插值）
    value = active.slice().sort((a, b) => b.confidence - a.confidence)[0].value;
  }
  const avgConf = r1(active.reduce((s, x) => s + x.confidence, 0) / active.length);
  return {
    place, placeName: PLACES[place] || place,
    type, typeName: def.name || type,
    status: 'ok',
    value,
    valueText: def.numeric ? String(value) + ' ' + def.unit : (STATE_NAMES[value] || value),
    unit: def.unit,
    confidence: avgConf,
    sampleSize: active.length,
    reporters: new Set(active.map(s => s.reporterRole)).size,
    asOf: new Date().toISOString(),
    evidenceHash: sha256(active.map(s => s.id + s.confidence).join('|'))
  };
}

/** 港口全局态势（给看板与 agent 的一句话入口）：每个地点 × 每类情报的当前结论 */
function board(opts) {
  opts = opts || {};
  const places = opts.place ? [String(opts.place).toUpperCase()] : PLACE_KEYS;
  const rows = [];
  places.forEach(p => {
    PULSE_TYPE_KEYS.forEach(t => {
      const a = aggregate(p, t);
      if (a.status === 'insufficient_data' && !opts.includeEmpty) return;
      rows.push(a);
    });
  });
  return { asOf: new Date().toISOString(), total: rows.length, rows };
}

/**
 * 人类可读简报（对应调研里提到的《港口动态简报》周报——那是留客钩子）。
 * 只写「有结论的事」，没数据的不编。
 */
function digest(opts) {
  const b = board(opts);
  const lines = [];
  const critical = b.rows.filter(r => r.status === 'ok' && (r.value === 'BLOCKED' || (r.type === 'GATE_CONGESTION' && num(r.value) >= 60) || (r.type === 'INSPECTION_QUEUE' && num(r.value) >= 30)));
  critical.sort((x, y) => (num(y.confidence) - num(x.confidence)));
  critical.slice(0, 5).forEach(r => {
    lines.push(r.placeName + '·' + r.typeName + '：' + r.valueText + '（置信度 ' + r.confidence + '，' + r.sampleSize + ' 条上报）');
  });
  if (lines.length === 0) {
    return { hasSignal: false, text: '当前无有效异常情报上报。', asOf: b.asOf, sampleSize: b.total };
  }
  return {
    hasSignal: true,
    text: '港口动态：' + lines.join('；') + '。',
    asOf: b.asOf,
    sampleSize: b.total,
    items: critical.slice(0, 5)
  };
}

// ================= 订阅 =================
function subscribe(input) {
  const b = input || {};
  const id = newId('psub');
  const rec = {
    id,
    userId: b.userId || '',
    companyId: b.companyId || '',
    type: b.type ? String(b.type).toUpperCase() : '',   // 空 = 全部类型
    place: b.place ? String(b.place).toUpperCase() : '', // 空 = 全部地点
    minSeverity: String(b.minSeverity || 'MEDIUM').toUpperCase(),
    channel: String(b.channel || 'INAPP').toUpperCase(), // INAPP / WEBHOOK / WS
    webhook: String(b.webhook || '').slice(0, 500),
    enabled: true,
    createdAt: Date.now()
  };
  if (!data.pulseSubs) data.pulseSubs = {};
  data.pulseSubs[id] = rec;
  return rec;
}

function unsubscribe(id, userId) {
  const s = data.pulseSubs && data.pulseSubs[id];
  if (!s) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (userId && s.userId && s.userId !== userId) throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
  s.enabled = false;
  return s;
}

/** 某条新情报命中哪些订阅（供通知层调用，本模块不负责发送） */
function matchSubscriptions(report, conf, severity) {
  const out = [];
  Object.values(data.pulseSubs || {}).forEach(s => {
    if (!s || !s.enabled) return;
    if (s.type && s.type !== report.type) return;
    if (s.place && s.place !== report.place) return;
    const rank = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };
    if (rank[severity] < rank[s.minSeverity || 'MEDIUM']) return;
    out.push(s);
  });
  return out;
}

module.exports = {
  PULSE_TYPES, PULSE_TYPE_KEYS, PLACES, PLACE_KEYS, STATE_VALUES, STATE_NAMES,
  YANGSHAN_FACTS, YANGSHAN_FACTS_AS_OF,
  report, vote, confidenceOf, statusOf, severityOf,
  current, aggregate, board, digest,
  subscribe, unsubscribe, matchSubscriptions,
  reporterReputation, bayesian
};
