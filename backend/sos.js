'use strict';
// Agent 时代 · 第二期：救急工单（Yangshan Emergency Desk）
//
// 为什么做这个（直接来自 docs/research-industry-painpoints.md）：
//   货主痛点第 5 条「异常突发无人兜底」——超重改配、截关抢修、查验陪同，
//   「留给你的时间以小时计，且需要有人现场拍板」。
//   【差异化】抓手 4 的原话是：「救急一次胜过报价十次。」
//   而调研同时确认：这个最重要的问题「当前靠个人关系和老板手机解决，无系统支撑」。
//   这是 C2 类能力（应急救急）——物理到场 + 现场拍板，agent 短期打不掉。
//
// 本模块把「救急」从老板人脉变成四件可被系统承载的事：
//   1. 可调度 —— 派单广播给可用资源，谁先接谁上，不再靠翻通讯录
//   2. 可计时 —— 响应时长 / 到场时长全程留痕，"30 分钟响应"从口号变成可验证承诺
//   3. 可计价 —— 报价随派单一起走，救急是能直接收钱的服务项，不是人情
//   4. 可留证 —— 到场时间、位置、照片归档，事后理赔与责任划分直接调证据
//
// 与 TrustScore 的关系：救急响应时效是本系统能生产的最硬的质量信号之一
// （自带时间戳且事后可验证），将来汇入信任分。本模块只负责产出原始数据。
//
// 集合依赖：sosTickets / sosOffers（写）；projects / users / suppliers / companies（只读）

const crypto = require('crypto');
const { data, newId } = require('./store');

// ================= 异常类型与默认 SLA =================
// SLA 单位：分钟。responseMin = 开单→有人接单；onsiteMin = 接单→现场到场。
// 定为「承诺值」而非「目标值」——对外可承诺才叫服务，否则只是工单。
const SOS_TYPES = {
  MISS_CUTOFF:     { name: '截关抢修', responseMin: 10, onsiteMin: 60,  onsiteRequired: true,  severity: 'CRITICAL' },
  TRUCK_BREAKDOWN: { name: '车辆故障', responseMin: 10, onsiteMin: 60,  onsiteRequired: true,  severity: 'CRITICAL' },
  GATE_REJECT:     { name: '进港被拒', responseMin: 10, onsiteMin: 45,  onsiteRequired: true,  severity: 'CRITICAL' },
  OVERWEIGHT:      { name: '超重改配', responseMin: 15, onsiteMin: 90,  onsiteRequired: true,  severity: 'HIGH' },
  YARD_NO_BOX:     { name: '堆场无箱', responseMin: 15, onsiteMin: 60,  onsiteRequired: true,  severity: 'HIGH' },
  CUSTOMS_INSPECT: { name: '查验陪同', responseMin: 20, onsiteMin: 120, onsiteRequired: true,  severity: 'HIGH' },
  VGM_ERROR:       { name: 'VGM 差错', responseMin: 15, onsiteMin: 0,   onsiteRequired: false, severity: 'HIGH' },
  DOC_FIX:         { name: '改单急办', responseMin: 20, onsiteMin: 0,   onsiteRequired: false, severity: 'MEDIUM' },
  OTHER:           { name: '其他异常', responseMin: 30, onsiteMin: 120, onsiteRequired: false, severity: 'MEDIUM' }
};
const SOS_TYPE_KEYS = Object.keys(SOS_TYPES);

// 状态机：只允许沿箭头前进 + 两条终态旁支（CANCELLED / EXPIRED）
const STATUS_FLOW = {
  OPEN:       ['DISPATCHED', 'CANCELLED', 'EXPIRED'],
  DISPATCHED: ['ACKED', 'CANCELLED', 'EXPIRED'],
  ACKED:      ['ON_SITE', 'RESOLVED', 'CANCELLED', 'EXPIRED'],
  ON_SITE:    ['RESOLVED', 'CANCELLED'],
  RESOLVED:   ['CLOSED'],
  CLOSED:     [],
  CANCELLED:  [],
  EXPIRED:    []
};

function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/** 工单编号：SOS-YYMMDD-XXXX（人可读、可在微信里直接引用） */
function nextSosNo() {
  const d = new Date();
  const stamp = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const n = Object.values(data.sosTickets || {}).filter(t => t && String(t.sosNo || '').indexOf('SOS-' + stamp) === 0).length + 1;
  return 'SOS-' + stamp + '-' + String(n).padStart(4, '0');
}

// ================= 开单 =================
function create(b) {
  b = b || {};
  const type = String(b.type || '').toUpperCase();
  const def = SOS_TYPES[type];
  if (!def) throw Object.assign(new Error('bad_type'), { code: 'bad_type', status: 400 });
  if (!b.companyId) throw Object.assign(new Error('company_required'), { code: 'company_required', status: 400 });
  const desc = String(b.desc || '').trim();
  if (desc.length < 4) throw Object.assign(new Error('desc_too_short'), { code: 'desc_too_short', status: 400 });

  const now = Date.now();
  const needByMin = Math.max(1, Math.min(1440, num(b.needByMin, def.onsiteMin || 60)));
  const id = newId('sos');
  const rec = {
    id,
    sosNo: nextSosNo(),
    type, typeName: def.name,
    severity: String(b.severity || def.severity).toUpperCase(),
    companyId: b.companyId,
    projectId: b.projectId || '',
    place: String(b.place || '').toUpperCase(),
    desc: desc.slice(0, 500),
    contactName: String(b.contactName || '').slice(0, 60),
    contactPhone: String(b.contactPhone || '').slice(0, 40),
    needByMin,
    sla: { responseMin: def.responseMin, onsiteMin: def.onsiteMin, onsiteRequired: !!def.onsiteRequired },
    status: 'OPEN',
    createdBy: b.createdBy || '',
    createdAt: now,
    dispatchedAt: null, ackedAt: null, onSiteAt: null, resolvedAt: null, closedAt: null,
    acceptedOfferId: '', acceptedProviderId: '', acceptedProviderName: '',
    acceptedQuote: null, acceptedCurrency: 'CNY',
    evidence: [],
    timeline: [{ at: now, from: null, to: 'OPEN', by: b.createdBy || '', note: '开单' }],
    deleted: false
  };
  if (!data.sosTickets) data.sosTickets = {};
  data.sosTickets[id] = rec;
  return rec;
}

// ================= 派单与接单 =================
function dispatch(ticketId, providerIds, by) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (!STATUS_FLOW[t.status].includes('DISPATCHED')) {
    throw Object.assign(new Error('bad_status_transition'), { code: 'bad_status_transition', status: 409, extra: { from: t.status } });
  }
  const ids = Array.isArray(providerIds) ? providerIds.filter(Boolean) : [];
  if (ids.length === 0) throw Object.assign(new Error('no_provider'), { code: 'no_provider', status: 400 });

  if (!data.sosOffers) data.sosOffers = {};
  const now = Date.now();
  const offers = ids.map(pid => {
    const oid = newId('soffer');
    const o = {
      id: oid, ticketId, providerId: pid,
      providerName: String((data.suppliers && data.suppliers[pid] && data.suppliers[pid].name) || (data.users && data.users[pid] && data.users[pid].name) || pid),
      status: 'PENDING', etaMin: null, quoteAmount: null, currency: 'CNY',
      createdAt: now, ackedAt: null, rejectedAt: null, note: ''
    };
    data.sosOffers[oid] = o;
    return o;
  });
  transition(t, 'DISPATCHED', by, '派单给 ' + ids.length + ' 个资源');
  return { ticket: t, offers };
}

/**
 * 某资源应标（报 ETA 与报价）。这是"可计价"的落点：
 * 救急不是人情，是明码标价的即时服务。
 */
function offer(ticketId, providerId, input) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (!['OPEN', 'DISPATCHED'].includes(t.status)) {
    throw Object.assign(new Error('not_open_for_offers'), { code: 'not_open_for_offers', status: 409 });
  }
  const b = input || {};
  if (!data.sosOffers) data.sosOffers = {};
  const oid = newId('soffer');
  const o = {
    id: oid, ticketId, providerId,
    providerName: String(b.providerName || (data.suppliers && data.suppliers[providerId] && data.suppliers[providerId].name) || providerId),
    status: 'PENDING',
    etaMin: b.etaMin == null ? null : Math.max(0, Math.min(1440, num(b.etaMin))),
    quoteAmount: b.quoteAmount == null ? null : Math.max(0, num(b.quoteAmount)),
    currency: String(b.currency || 'CNY').toUpperCase(),
    createdAt: Date.now(), ackedAt: null, rejectedAt: null,
    note: String(b.note || '').slice(0, 200)
  };
  data.sosOffers[oid] = o;
  if (t.status === 'OPEN') transition(t, 'DISPATCHED', providerId, '收到应标，转为派单中');
  return o;
}

/** 选定某个应标：记录 ackedAt —— 响应时长从此刻开始可计算 */
function accept(ticketId, offerId, by) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (t.status !== 'DISPATCHED') throw Object.assign(new Error('bad_status_transition'), { code: 'bad_status_transition', status: 409, extra: { from: t.status } });
  const o = data.sosOffers && data.sosOffers[offerId];
  if (!o || o.ticketId !== ticketId) throw Object.assign(new Error('offer_not_found'), { code: 'offer_not_found', status: 404 });
  // 落选者标记但保留记录：谁应了标谁没接，是将来选择资源的依据
  Object.values(data.sosOffers || {}).forEach(x => {
    if (x && x.ticketId === ticketId && x.status === 'PENDING' && x.id !== offerId) { x.status = 'REJECTED'; x.rejectedAt = Date.now(); }
  });
  o.status = 'ACCEPTED'; o.ackedAt = Date.now();
  t.acceptedOfferId = offerId;
  t.acceptedProviderId = o.providerId;
  t.acceptedProviderName = o.providerName;
  t.acceptedQuote = o.quoteAmount;
  t.acceptedCurrency = o.currency;
  t.ackedAt = o.ackedAt;
  transition(t, 'ACKED', by, '接受 ' + o.providerName + ' 的应标' + (o.etaMin != null ? '（ETA ' + o.etaMin + ' 分钟）' : ''));
  return { ticket: t, offer: o };
}

// ================= 状态推进 =================
function transition(t, to, by, note) {
  if (!STATUS_FLOW[t.status] || !STATUS_FLOW[t.status].includes(to)) {
    throw Object.assign(new Error('bad_status_transition'), { code: 'bad_status_transition', status: 409, extra: { from: t.status, to } });
  }
  const now = Date.now();
  const from = t.status;
  t.status = to;
  if (to === 'DISPATCHED' && !t.dispatchedAt) t.dispatchedAt = now;
  if (to === 'ON_SITE') t.onSiteAt = now;
  if (to === 'RESOLVED') t.resolvedAt = now;
  if (to === 'CLOSED') t.closedAt = now;
  t.timeline = t.timeline || [];
  t.timeline.push({ at: now, from, to, by: by || '', note: String(note || '').slice(0, 200) });
  return t;
}

/** 到场：必须带留证，否则这张工单事后无法用于理赔举证 */
function markOnSite(ticketId, by, evidence) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (t.status !== 'ACKED') throw Object.assign(new Error('bad_status_transition'), { code: 'bad_status_transition', status: 409, extra: { from: t.status } });
  const ev = normalizeEvidence(evidence);
  if (!ev.kind) throw Object.assign(new Error('evidence_required'), { code: 'evidence_required', status: 400 });
  ev.by = by || '';
  t.evidence = t.evidence || [];
  t.evidence.push(ev);
  transition(t, 'ON_SITE', by, '到场：' + ev.kind);
  return t;
}

function normalizeEvidence(e) {
  e = e || {};
  const kind = String(e.kind || '').toUpperCase();
  if (!['GPS', 'PHOTO', 'SIGN', 'DOC', 'NOTE'].includes(kind)) return {};
  return {
    kind,
    lat: e.lat == null ? null : num(e.lat),
    lng: e.lng == null ? null : num(e.lng),
    ref: String(e.ref || '').slice(0, 300),
    text: String(e.text || '').slice(0, 300),
    at: Date.now(),
    by: e.by || ''
  };
}

function addEvidence(ticketId, by, evidence) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const ev = normalizeEvidence(evidence);
  if (!ev.kind) throw Object.assign(new Error('evidence_required'), { code: 'evidence_required', status: 400 });
  ev.by = by || '';
  t.evidence = t.evidence || [];
  t.evidence.push(ev);
  return t;
}

function resolve(ticketId, by, note) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (!STATUS_FLOW[t.status].includes('RESOLVED')) {
    throw Object.assign(new Error('bad_status_transition'), { code: 'bad_status_transition', status: 409, extra: { from: t.status } });
  }
  // 需要到场却没到场记录，不允许直接结案 —— 否则"到场承诺"可以空口兑现
  if (t.sla && t.sla.onsiteRequired && !t.onSiteAt && String(note || '').indexOf('远程') !== 0) {
    throw Object.assign(new Error('onsite_evidence_required'), { code: 'onsite_evidence_required', status: 409 });
  }
  transition(t, 'RESOLVED', by, note || '已解决');
  return t;
}

function close(ticketId, by) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  transition(t, 'CLOSED', by, '结案');
  return t;
}

function cancel(ticketId, by, note) {
  const t = data.sosTickets && data.sosTickets[ticketId];
  if (!t || t.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  transition(t, 'CANCELLED', by, note || '取消');
  return t;
}

// ================= 时效计算与评分 =================
/**
 * 一张工单的时效账。这是本模块对外最有价值的输出：
 * 它把「这家货代救急快不快」从印象变成有时间戳的数字。
 */
function timing(t, now) {
  now = now || Date.now();
  const res = {
    ticketId: t.id, sosNo: t.sosNo, type: t.type, typeName: t.typeName, status: t.status,
    sla: t.sla,
    responseMin: null, onsiteMin: null, resolveMin: null,
    responseMet: null, onsiteMet: null,
    overdueMin: 0
  };
  if (t.ackedAt) {
    res.responseMin = Math.round((num(t.ackedAt) - num(t.createdAt)) / 60000);
    res.responseMet = res.responseMin <= num(t.sla && t.sla.responseMin);
  } else {
    res.responseMin = Math.round((now - num(t.createdAt)) / 60000); // 还没人接，已过多久
  }
  if (t.onSiteAt && t.ackedAt) {
    res.onsiteMin = Math.round((num(t.onSiteAt) - num(t.ackedAt)) / 60000);
    res.onsiteMet = res.onsiteMin <= Math.max(1, num(t.sla && t.sla.onsiteMin));
  }
  if (t.resolvedAt) res.resolveMin = Math.round((num(t.resolvedAt) - num(t.createdAt)) / 60000);
  if (!t.resolvedAt && !t.closedAt && now > num(t.createdAt) + num(t.needByMin) * 60000) {
    res.overdueMin = Math.round((now - num(t.createdAt)) / 60000) - num(t.needByMin);
  }
  return res;
}

/** 单张工单时效得分 0–100：响应占 60%、到场占 40%（响应是货主最能感知的一段） */
function scoreTicket(t) {
  const tm = timing(t);
  if (tm.responseMin == null) return { score: null, status: 'insufficient_data' };
  let s = 0;
  const rTarget = Math.max(1, num(t.sla && t.sla.responseMin));
  s += 60 * Math.max(0, Math.min(1, rTarget / Math.max(rTarget, tm.responseMin)));
  if (t.sla && t.sla.onsiteRequired) {
    if (tm.onsiteMin == null) {
      s = s * 0.5; // 已接单未到场：只给响应分的一半权重，避免"接了不来"拿高分
    } else {
      const oTarget = Math.max(1, num(t.sla.onsiteMin));
      s += 40 * Math.max(0, Math.min(1, oTarget / Math.max(oTarget, tm.onsiteMin)));
    }
  } else {
    s += 40;
  }
  return { score: Math.round(s), status: 'ok', timing: tm };
}

/** 某公司的救急能力画像。样本不足给 insufficient_data —— 与 TrustScore 同一条铁律：不编造。 */
function profile(companyId, opts) {
  opts = opts || {};
  const minSample = num(opts.minSample, 3);
  const tickets = Object.values(data.sosTickets || {}).filter(t =>
    t && !t.deleted && t.companyId === companyId && ['RESOLVED', 'CLOSED'].includes(t.status));
  if (tickets.length < minSample) {
    return { companyId, status: 'insufficient_data', sampleSize: tickets.length, minSample };
  }
  const scores = [], resps = [], onsites = [];
  let met = 0;
  tickets.forEach(t => {
    const s = scoreTicket(t);
    if (s.status !== 'ok') return;
    scores.push(s.score);
    if (s.timing.responseMin != null) resps.push(s.timing.responseMin);
    if (s.timing.onsiteMin != null) onsites.push(s.timing.onsiteMin);
    if (s.timing.responseMet) met++;
  });
  if (scores.length === 0) return { companyId, status: 'insufficient_data', sampleSize: 0, minSample };
  const avg = a => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  const med = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  return {
    companyId, status: 'ok',
    sampleSize: scores.length,
    score: Math.round(scores.reduce((x, y) => x + y, 0) / scores.length),
    avgResponseMin: resps.length ? avg(resps) : null,
    medianResponseMin: resps.length ? med(resps) : null,
    medianOnsiteMin: onsites.length ? med(onsites) : null,
    responseMetRate: Math.round(100 * met / scores.length),
    byType: SOS_TYPE_KEYS.map(k => {
      const sub = tickets.filter(t => t.type === k);
      return { type: k, typeName: SOS_TYPES[k].name, count: sub.length };
    }).filter(x => x.count > 0),
    evidenceHash: sha256(tickets.map(t => t.id + t.status).join('|'))
  };
}

/** 某资源方（车队/报关行）的接单表现——给派单决策用 */
function providerProfile(providerId) {
  const offers = Object.values(data.sosOffers || {}).filter(o => o && o.providerId === providerId);
  if (offers.length === 0) return { providerId, status: 'insufficient_data', sampleSize: 0 };
  const accepted = offers.filter(o => o.status === 'ACCEPTED');
  const tickets = accepted.map(o => data.sosTickets[o.ticketId]).filter(t => t && !t.deleted);
  const timings = tickets.map(t => timing(t)).filter(x => x.onsiteMin != null);
  return {
    providerId,
    status: accepted.length > 0 ? 'ok' : 'no_completed',
    offers: offers.length,
    accepted: accepted.length,
    acceptRate: Math.round(100 * accepted.length / offers.length),
    completed: tickets.filter(t => ['RESOLVED', 'CLOSED'].includes(t.status)).length,
    medianOnsiteMin: timings.length ? timings.map(x => x.onsiteMin).sort((a, b) => a - b)[Math.floor(timings.length / 2)] : null,
    onsiteMetRate: timings.length ? Math.round(100 * timings.filter(x => x.onsiteMet).length / timings.length) : null
  };
}

/** 待办看板：只看还活着的，按超时程度排序 */
function activeBoard(companyId) {
  const now = Date.now();
  const rows = [];
  Object.values(data.sosTickets || {}).forEach(t => {
    if (!t || t.deleted) return;
    if (companyId && t.companyId !== companyId) return;
    if (['CLOSED', 'CANCELLED'].includes(t.status)) return;
    const tm = timing(t, now);
    rows.push({
      ticketId: t.id, sosNo: t.sosNo, type: t.type, typeName: t.typeName,
      severity: t.severity, status: t.status, place: t.place, desc: t.desc,
      ageMin: Math.round((now - num(t.createdAt)) / 60000),
      overdueMin: tm.overdueMin,
      responseMin: tm.responseMin, responseMet: tm.responseMet,
      acceptedProviderName: t.acceptedProviderName || ''
    });
  });
  const rank = { OPEN: 0, DISPATCHED: 1, ACKED: 2, ON_SITE: 3, RESOLVED: 4 };
  rows.sort((a, b) => (b.overdueMin - a.overdueMin) || (rank[a.status] - rank[b.status]));
  return { asOf: new Date(now).toISOString(), total: rows.length, tickets: rows };
}

module.exports = {
  SOS_TYPES, SOS_TYPE_KEYS, STATUS_FLOW,
  create, dispatch, offer, accept, markOnSite, addEvidence, resolve, close, cancel, transition,
  timing, scoreTicket, profile, providerProfile, activeBoard, nextSosNo
};
