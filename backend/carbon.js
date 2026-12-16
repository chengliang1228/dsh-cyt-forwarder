'use strict';
// 蓝海 B2 · EU ETS 碳费测算 领域逻辑（docs/site-spec-blueocean-ets.md）
// 集合：data.carbonFactors（公司覆盖记录）/ data.carbonQuotaPrices（配额价）
// 设计要点：
//   · 内置默认（BUILTIN_*）为模块级常量，不落库、只读；公司覆盖优先，回落内置；
//   · 所有 companyId 一律从传入 user 派生（user.companyId），绝不信任客户端；
//   · 复用 fin.resolveFx 做 EUR→目标币种折算（取 AR 价，与财务同口径）；
//   · 复用 notify 的 httpError / round2 / logOp / validDate / isMember。
const { data, persist, newId } = require('./store');
const fin = require('./fin');
const notify = require('./notify');
const { httpError, round2, logOp, todayStr, validDate, isMember, canAccessProject } = notify;

const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', 'LCL'];
const FACTOR_UNITS = ['PER_BOX', 'PER_RTON'];
const CURRENCY_RE = /^[A-Z]{3}$/;

// ================= 内置静态默认（不落库，只读） =================
const BUILTIN_FACTORS = [
  // 欧线主力航线 × 整箱（示例值，单位 吨CO₂/箱；正式落地前由业务校准）
  { laneKey: 'CNSHA→NLRTM', laneLabel: '上海 → 鹿特丹', containerType: '20GP', factor: 1.15, factorUnit: 'PER_BOX', version: '2026Q1' },
  { laneKey: 'CNSHA→NLRTM', laneLabel: '上海 → 鹿特丹', containerType: '40GP', factor: 1.55, factorUnit: 'PER_BOX', version: '2026Q1' },
  { laneKey: 'CNSHA→NLRTM', laneLabel: '上海 → 鹿特丹', containerType: '40HQ', factor: 1.85, factorUnit: 'PER_BOX', version: '2026Q1' },
  { laneKey: 'CNSHA→NLRTM', laneLabel: '上海 → 鹿特丹', containerType: 'LCL', factor: 0.95, factorUnit: 'PER_RTON', version: '2026Q1' },
  // 其它欧线港口（DEHAM 汉堡 / BEANR 安特卫普）可在此扩充，原则同
  { laneKey: 'CNSHA→DEHAM', laneLabel: '上海 → 汉堡', containerType: '40HQ', factor: 1.78, factorUnit: 'PER_BOX', version: '2026Q1' },
  { laneKey: 'CNNGB→NLRTM', laneLabel: '宁波 → 鹿特丹', containerType: '40HQ', factor: 1.82, factorUnit: 'PER_BOX', version: '2026Q1' },
];
const BUILTIN_QUOTA_PRICES = [
  { version: 'ETS-2026', priceEur: 78, effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31', note: '2026 预估均价（内置默认，可改）' },
];

// ================= 通用助手 =================

function reverseLane(laneKey) {
  const i = laneKey.indexOf('→');
  if (i < 0) return laneKey;
  return laneKey.slice(i + 1).trim() + '→' + laneKey.slice(0, i).trim();
}

// 记录是否在 asOf 生效：effectiveFrom 空=无起始限制；effectiveTo 空=至今
function isEffective(rec, asOf) {
  if (rec.effectiveFrom && rec.effectiveFrom > asOf) return false;
  if (rec.effectiveTo && rec.effectiveTo < asOf) return false;
  return true;
}

// 在候选列表里按 asOf 选生效版本（effectiveFrom 最大者优先）
function pickEffective(list, asOf) {
  const eff = list.filter(r => isEffective(r, asOf)).sort((a, b) =>
    (a.effectiveFrom || '') < (b.effectiveFrom || '') ? 1 : (a.effectiveFrom || '') > (b.effectiveFrom || '') ? -1 : 0);
  return eff.length ? eff[0] : null;
}

// ================= 因子 / 配额价 解析（公司优先 → 内置 → 反向回落） =================

// 返回 { rec, source }；source ∈ {company,builtin}；无匹配返回 null
function resolveFactor(companyId, laneKey, containerType, asOf) {
  const list = Object.values(data.carbonFactors || {})
    .filter(r => r && !r.deleted && r.companyId === companyId && r.containerType === containerType);
  let rec = pickEffective(list.filter(r => r.laneKey === laneKey), asOf)
    || pickEffective(list.filter(r => r.laneKey === reverseLane(laneKey)), asOf);
  if (rec) return { rec, source: 'company' };
  const bl = BUILTIN_FACTORS.filter(f => f.containerType === containerType);
  rec = bl.find(f => f.laneKey === laneKey) || bl.find(f => f.laneKey === reverseLane(laneKey));
  if (rec) return { rec, source: 'builtin' };
  return null;
}

function resolveQuota(companyId, asOf) {
  const list = Object.values(data.carbonQuotaPrices || {})
    .filter(r => r && !r.deleted && r.companyId === companyId);
  let rec = pickEffective(list, asOf);
  if (rec) return { rec, source: 'company' };
  rec = pickEffective(BUILTIN_QUOTA_PRICES.map(b => Object.assign({}, b)), asOf);
  if (rec) return { rec, source: 'builtin' };
  return null;
}

// ================= B1 · 估算 =================

function estimate(input, user) {
  if (!input || typeof input !== 'object') input = {};
  const companyId = user.companyId || '';
  const asOfRaw = input.asOf || todayStr();
  if (!validDate(asOfRaw)) throw httpError(400, 'invalid_date');
  const asOf = asOfRaw;

  // 港口 / 箱型：projectId 自动取（存在性 + 归属校验），显式参数覆盖
  let originPort = String(input.originPort || '').trim().toUpperCase();
  let destPort = String(input.destPort || '').trim().toUpperCase();
  let containerType = input.containerType !== undefined ? String(input.containerType) : undefined;
  let quantity = input.quantity !== undefined ? Number(input.quantity) : undefined;

  if (input.projectId) {
    const proj = data.projects[input.projectId];
    const ship = data.shipments[input.projectId];
    if (!proj || proj.deleted || !ship) throw httpError(404, 'not_found');
    // 归属校验：与 projectGuard 同口径（isMember = 项目可见性）
    if (!canAccessProject(user, input.projectId)) throw httpError(404, 'not_found');
    if (!originPort) originPort = String(ship.origin || '').trim().toUpperCase();
    if (!destPort) destPort = String(ship.destPort || '').toUpperCase();
    if (containerType === undefined) containerType = String(ship.containerType || '');
  }

  if (containerType !== undefined) {
    if (!CONTAINER_TYPES.includes(containerType)) throw httpError(400, 'invalid_container_type');
  } else {
    containerType = '40HQ'; // 缺省箱型（与示例主力口径）
  }
  if (quantity !== undefined && (Number.isNaN(quantity) || !(quantity > 0))) throw httpError(400, 'invalid_quantity');
  quantity = quantity || 1;

  if (!originPort || !destPort) throw httpError(400, 'invalid_ports');
  const laneKey = originPort + '→' + destPort;

  // 因子
  const f = resolveFactor(companyId, laneKey, containerType, asOf);
  if (!f) throw httpError(404, 'no_factor');
  const factor = Number(f.rec.factor);
  const factorUnit = f.rec.factorUnit;
  const laneLabel = f.rec.laneLabel || laneKey;
  const factorSource = f.source;

  // 排放吨
  let emissionsTons;
  if (factorUnit === 'PER_RTON') {
    const w = input.weightTon !== undefined ? Number(input.weightTon) : undefined;
    const v = input.volumeCbm !== undefined ? Number(input.volumeCbm) : undefined;
    if ((w === undefined || Number.isNaN(w)) && (v === undefined || Number.isNaN(v))) {
      throw httpError(400, 'missing_lcl_tonnage', { incomplete: true });
    }
    const wt = Number.isFinite(w) ? w : 0;
    const vt = Number.isFinite(v) ? v : 0;
    if (wt < 0 || vt < 0) throw httpError(400, 'invalid_lcl_tonnage'); // 负吨位会算出负排放/负碳费，显式拒绝
    const chargeable = Math.max(wt, vt); // 海运 1 CBM ≈ 1 RT
    emissionsTons = factor * chargeable;
  } else {
    emissionsTons = factor * quantity;
  }
  emissionsTons = round2(emissionsTons);

  // 配额价
  const q = resolveQuota(companyId, asOf);
  if (!q) throw httpError(404, 'no_quota_price');
  const quotaPriceEur = Number(q.rec.priceEur);
  const quotaVersion = q.rec.version;
  const quotaSource = q.source;

  const carbonFeeEur = round2(emissionsTons * quotaPriceEur);

  // 币种折算：resolveFx 语义为「CNY→币种」（如 1 USD = arRate CNY）；
  // 规格 §4.3 要求 EUR→目标币种，故用交叉汇率 = (CNY→目标) / (CNY→EUR)（取 AR 价，与财务同口径）
  const reqCur = input.currency !== undefined ? String(input.currency).toUpperCase() : undefined;
  if (reqCur && !CURRENCY_RE.test(reqCur)) throw httpError(400, 'invalid_currency');
  const currency = reqCur || 'EUR';
  let carbonFeeCur = null, fxRate = 1, fxDate = asOf, incomplete = false, note = '';
  if (currency === 'EUR') {
    carbonFeeCur = carbonFeeEur;
  } else {
    let tgt = null, eur = null;
    try { tgt = fin.resolveFx(currency, asOf, 'AR'); } catch (e) { /* 目标币种无汇率 */ }
    try { eur = fin.resolveFx('EUR', asOf, 'AR'); } catch (e) { /* EUR 无汇率则无法折算 */ }
    if (tgt && eur && eur.rate > 0) {
      fxRate = round2(tgt.rate / eur.rate * 10000) / 10000; // EUR→目标，4 位小数
      fxDate = asOf; // 以估算日期 asOf 为折算基准日（对齐 §5.2 B1 出参示例）
      carbonFeeCur = round2(carbonFeeEur * fxRate);
    } else {
      carbonFeeCur = null; incomplete = true; note = 'no_fx_rate'; // 不阻塞，仍返回 € 值
    }
  }

  return {
    estimate: {
      laneKey, laneLabel, containerType, quantity,
      factor, factorUnit, factorSource, emissionsTons,
      quotaPriceEur, quotaVersion, quotaSource, carbonFeeEur,
      currency, carbonFeeCur, fxRate, fxDate, asOf, incomplete, note
    }
  };
}

// ================= 因子 CRUD（公司隔离） =================

function validateFactorFields(b, requireAll) {
  const out = {};
  const laneKey = String(b.laneKey || '').trim();
  const laneLabel = String(b.laneLabel || '').trim();
  const containerType = String(b.containerType || '').trim();
  if (requireAll || laneKey) {
    if (!laneKey) throw httpError(400, 'invalid_lane');
    out.laneKey = laneKey;
  }
  if (requireAll || laneLabel) out.laneLabel = laneLabel;
  if (requireAll || containerType) {
    if (!CONTAINER_TYPES.includes(containerType)) throw httpError(400, 'invalid_container_type');
    out.containerType = containerType;
  }
  if (b.factor !== undefined) {
    const fv = Number(b.factor);
    if (Number.isNaN(fv) || !(fv > 0)) throw httpError(400, 'invalid_factor');
    out.factor = fv;
  } else if (requireAll) {
    throw httpError(400, 'invalid_factor');
  }
  if (b.factorUnit !== undefined) {
    if (!FACTOR_UNITS.includes(String(b.factorUnit))) throw httpError(400, 'invalid_factor');
    out.factorUnit = String(b.factorUnit);
  } else if (requireAll) {
    throw httpError(400, 'invalid_factor');
  }
  if (b.version !== undefined) out.version = String(b.version || '').trim();
  if (b.effectiveFrom !== undefined) {
    const s = String(b.effectiveFrom || '').trim();
    if (s && !validDate(s)) throw httpError(400, 'invalid_date');
    out.effectiveFrom = s;
  }
  if (b.effectiveTo !== undefined) {
    const s = String(b.effectiveTo || '').trim();
    if (s && !validDate(s)) throw httpError(400, 'invalid_date');
    out.effectiveTo = s;
  }
  if (b.source !== undefined) out.source = String(b.source || '').trim();
  if (out.effectiveFrom && out.effectiveTo && out.effectiveFrom > out.effectiveTo) throw httpError(400, 'invalid_range');
  return out;
}

function listFactors(user, q) {
  q = q || {};
  let list = Object.values(data.carbonFactors || {})
    .filter(r => r && !r.deleted && r.companyId === user.companyId);
  if (q.laneKey) list = list.filter(r => r.laneKey === String(q.laneKey));
  if (q.containerType) list = list.filter(r => r.containerType === String(q.containerType));
  if (q.keyword) {
    const k = String(q.keyword).trim().toLowerCase();
    list = list.filter(r =>
      (r.laneKey || '').toLowerCase().includes(k) || (r.laneLabel || '').toLowerCase().includes(k));
  }
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const total = list.length;
  const { page, pageSize } = notify.parsePage(q || {});
  const items = list.slice((page - 1) * pageSize, page * pageSize);
  const builtin = BUILTIN_FACTORS.map(f => Object.assign({}, f, { builtin: true })).slice(0, 50);
  return { factors: items, builtin, total, page, pageSize };
}

function findFactor(user, fid) {
  const r = data.carbonFactors[fid];
  if (!r || r.deleted || r.companyId !== user.companyId) throw httpError(404, 'not_found');
  return r;
}

function saveFactor(user, b) {
  const fields = validateFactorFields(b, true);
  const now = Date.now();
  const id = newId('cfc');
  const rec = Object.assign({ id, companyId: user.companyId, builtin: false, createdBy: user.id, createdAt: now, updatedAt: now, deleted: false }, fields);
  data.carbonFactors[id] = rec;
  persist();
  logOp(user, { action: 'CREATE', entity: 'CARBON_FACTOR', entityId: id, summary: '新增排放因子：' + rec.laneKey + ' / ' + rec.containerType });
  return rec;
}

function updateFactor(user, fid, b) {
  const r = findFactor(user, fid);
  const patch = validateFactorFields(b, false);
  Object.assign(r, patch, { updatedAt: Date.now() });
  persist();
  logOp(user, { action: 'UPDATE', entity: 'CARBON_FACTOR', entityId: fid, summary: '更新排放因子：' + r.laneKey + ' / ' + r.containerType });
  return r;
}

function deleteFactor(user, fid) {
  const r = findFactor(user, fid);
  r.deleted = true; r.updatedAt = Date.now();
  persist();
  logOp(user, { action: 'DELETE', entity: 'CARBON_FACTOR', entityId: fid, summary: '软删排放因子：' + r.laneKey + ' / ' + r.containerType });
  return true;
}

// ================= 配额价 CRUD（公司隔离，版本化） =================

function validateQuotaFields(b, requireAll) {
  const out = {};
  if (b.priceEur !== undefined) {
    const p = Number(b.priceEur);
    if (Number.isNaN(p) || !(p > 0)) throw httpError(400, 'invalid_price');
    out.priceEur = p;
  } else if (requireAll) {
    throw httpError(400, 'invalid_price');
  }
  if (b.version !== undefined) {
    const v = String(b.version || '').trim();
    if (requireAll && !v) throw httpError(400, 'invalid_price');
    out.version = v;
  } else if (requireAll) {
    throw httpError(400, 'invalid_price');
  }
  if (b.effectiveFrom !== undefined) {
    const s = String(b.effectiveFrom || '').trim();
    if (!s || !validDate(s)) throw httpError(400, 'invalid_date');
    out.effectiveFrom = s;
  } else if (requireAll) {
    throw httpError(400, 'invalid_date');
  }
  if (b.effectiveTo !== undefined) {
    const s = String(b.effectiveTo || '').trim();
    if (s && !validDate(s)) throw httpError(400, 'invalid_date');
    out.effectiveTo = s;
  }
  if (b.note !== undefined) out.note = String(b.note || '').slice(0, 200);
  if (out.effectiveFrom && out.effectiveTo && out.effectiveFrom > out.effectiveTo) throw httpError(400, 'invalid_range');
  return out;
}

function listQuotaPrices(user, q) {
  q = q || {};
  let list = Object.values(data.carbonQuotaPrices || {})
    .filter(r => r && !r.deleted && r.companyId === user.companyId);
  if (q.version) list = list.filter(r => r.version === String(q.version));
  if (q.keyword) {
    const k = String(q.keyword).trim().toLowerCase();
    list = list.filter(r => (r.version || '').toLowerCase().includes(k) || (r.note || '').toLowerCase().includes(k));
  }
  list.sort((a, b) => (b.effectiveFrom || '').localeCompare(a.effectiveFrom || ''));
  const total = list.length;
  const { page, pageSize } = notify.parsePage(q || {});
  const items = list.slice((page - 1) * pageSize, page * pageSize);
  const builtin = BUILTIN_QUOTA_PRICES.map(p => Object.assign({}, p, { builtin: true }));
  return { prices: items, builtin, total, page, pageSize };
}

function findQuotaPrice(user, qid) {
  const r = data.carbonQuotaPrices[qid];
  if (!r || r.deleted || r.companyId !== user.companyId) throw httpError(404, 'not_found');
  return r;
}

function saveQuotaPrice(user, b) {
  const fields = validateQuotaFields(b, true);
  const now = Date.now();
  const id = newId('cqp');
  const rec = Object.assign({ id, companyId: user.companyId, builtin: false, createdBy: user.id, createdAt: now, updatedAt: now, deleted: false }, fields);
  data.carbonQuotaPrices[id] = rec;
  persist();
  logOp(user, { action: 'CREATE', entity: 'CARBON_QUOTA', entityId: id, summary: '新增 ETS 配额价：' + rec.version + ' €' + rec.priceEur });
  return rec;
}

function updateQuotaPrice(user, qid, b) {
  const r = findQuotaPrice(user, qid);
  const patch = validateQuotaFields(b, false);
  Object.assign(r, patch, { updatedAt: Date.now() });
  persist();
  logOp(user, { action: 'UPDATE', entity: 'CARBON_QUOTA', entityId: qid, summary: '更新 ETS 配额价：' + r.version + ' €' + r.priceEur });
  return r;
}

function deleteQuotaPrice(user, qid) {
  const r = findQuotaPrice(user, qid);
  r.deleted = true; r.updatedAt = Date.now();
  persist();
  logOp(user, { action: 'DELETE', entity: 'CARBON_QUOTA', entityId: qid, summary: '软删 ETS 配额价：' + r.version });
  return true;
}

module.exports = {
  BUILTIN_FACTORS, BUILTIN_QUOTA_PRICES, CONTAINER_TYPES, FACTOR_UNITS,
  estimate, listFactors, findFactor, saveFactor, updateFactor, deleteFactor,
  listQuotaPrices, findQuotaPrice, saveQuotaPrice, updateQuotaPrice, deleteQuotaPrice, resolveFactor, resolveQuota
};
