// 端点组：询价报价（P4，方案文档 §3 P4）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 访问控制：所有端点需登录（authUser）；询价单为公司级销售数据，全员可读可写（运营人员登记）。
const { data, persist, newId, genShareCode } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const ex = require('./export-xml');        // 报价单表格骨架（输出 HTML，再由 xlsx-lite 转真 xlsx）
const xlsx = require('./xlsx-lite');       // 零依赖真·XLSX 生成器
const numbering = require('./numbering');  // 转订单时取 ORDER 号
const trash = require('./trash');          // 删除进回收站，误删可恢复
const price = require('./price');          // 算价引擎（生成基础报价单）
const containerSpecs = require('./container-specs'); // 箱型参数（最大载重/内体积/损耗率，可在参数设置里改）
const bookingApi = require('./booking-api'); // 外部舱位 API + 协同池真实兜底
const trucking = require('./trucking');    // 拖车费估算（真实距离 × 单价）
const multirole = require('./roles-multirole'); // 多方协同：泳道种子 + 客户自动开户
const storage = require('./storage');           // 附件落盘：条款切换软删泳道时清掉磁盘孤儿字节
const { httpError, logOp } = notify;

// 全流程 10 步（与 server.js WORKFLOW 对齐，用于转订单时种子步骤）
const WORKFLOW = [
  { key: 'intake', title: '① 接单 · 发接单清单' },
  { key: 'quote', title: '② 报价 · 自动生成报价单' },
  { key: 'shipping_order', title: '③ 托运单 · 自动生成托书' },
  { key: 'review', title: '④ 审核 · HS编码/监管证件' },
  { key: 'booking', title: '⑤ 订舱 · 拿 SO' },
  { key: 'dispatch', title: '⑥ 派单 · 派车队/报关行/仓库' },
  { key: 'pickup_load', title: '⑦ 提箱装箱 · 报 VGM' },
  { key: 'customs', title: '⑧ 报关 · 一放/二放' },
  { key: 'arrive', title: '⑨ 运抵港口' },
  { key: 'load_bl', title: '⑩ 装船交单 · 出提单' }
];

// ===== 贸易条款权威枚举（6 项，与 routes-incoterm.js INCO_PROFILES / mcp.js / demand.js 对齐）=====
const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];

// 箱型档位（容量/载重）不再写死在这里，改为读「设置中心 › 参数设置 › 箱型设置」里的
// data.containerSpecs（见 container-specs.js）。三项可调：最大载重量、最大载货体积、体积损耗率；
// 推荐算法一律用「实际可用体积 = 内体积 × (1 - 损耗率)」。
// 以前 28/58/68/78 这几个"经验容量"是焊在代码里的，运营既看不见也改不了；
// 现在按自己的货类（纸箱/托盘/机械设备）调折损，推荐结果会跟着变。
const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];

// 多柜组合规划：密度感知 + 成本最优。
// 旧实现把体积与重量**各自独立**扣减（45HQ 一次扣掉 78CBM 又扣 27t），于是 30CBM/30t 被推成
// 「45HQ + 20GP」——106CBM/48t 的配置去装 30CBM/30t，体积超配三倍多，是典型的"看着像配柜、
// 其实在浪费钱"。根因是它把「一个柜能装 78CBM」和「一个柜能装 27t」当成两件互不相干的事。
//
// 正确模型：货物有密度 ρ = w/v。同一柜里体积与载重**同时**受限，某柜型实际可装体积
// = min(cbm, ton/ρ)。于是「可行」= 存在一组柜子把 v 装完，判据用密度感知贪心（按载重降序、
// 按容积降序各试一次，任一成功即可行）。再在可行组合里按总成本（海运费+THC+VGM）选优。
const MAX_BOXES = 8; // 单次推荐最多 8 柜；再多属于分批/项目型方案，不是"选箱型"能回答的

// 判断一组柜子（实例数组）能否装下 v(CBM) / w(t)。体积与载重同时给定时按密度联合约束。
function boxesFeasible(boxes, v, w) {
  if (!boxes.length) return false;
  if (v <= 0 && w <= 0) return true;               // 无约束：任选一柜都算可行
  if (v > 0 && w > 0) {
    const rho = w / v;                             // 吨/立方米
    const fill = (arr) => {
      let rv = v;
      for (let i = 0; i < arr.length; i++) {
        const cap = Math.min(arr[i].cbm, arr[i].ton / rho); // 该柜装这批货的体积上限
        rv -= Math.min(cap, rv);
        if (rv <= 1e-9) return true;
      }
      return rv <= 1e-9;
    };
    const byTon = boxes.slice().sort((a, b) => b.ton - a.ton || b.cbm - a.cbm);
    const byCbm = boxes.slice().sort((a, b) => b.cbm - a.cbm || b.ton - a.ton);
    return fill(byTon) || fill(byCbm);
  }
  if (v > 0) { let rv = v; for (let i = 0; i < boxes.length; i++) { rv -= Math.min(boxes[i].cbm, rv); if (rv <= 1e-9) return true; } return rv <= 1e-9; }
  let rw = w; for (let i = 0; i < boxes.length; i++) { rw -= Math.min(boxes[i].ton, rw); if (rw <= 1e-9) return true; } return rw <= 1e-9;
}

// 枚举 1..MAX_BOXES 柜的全部多重集，返回按「成本→柜数→剩余容积→箱型种数」升序的前 limit 个方案
// tiers：来自 container-specs.tiers()，cbm 已是「实际可用体积」（内体积扣掉损耗率）
function planOptimal(v, w, limit, tiers) {
  const n = tiers.length;
  const cands = [];
  const counts = new Array(n).fill(0);
  const walk = (idx, total) => {
    if (idx === n) {
      if (total === 0) return;
      const boxes = [];
      let scbm = 0, ston = 0, cost = 0, typesUsed = 0;
      for (let i = 0; i < n; i++) {
        const c = counts[i];
        if (!c) continue;
        typesUsed++;
        for (let k = 0; k < c; k++) boxes.push(tiers[i]);
        scbm += tiers[i].cbm * c;
        ston += tiers[i].ton * c;
        cost += price.containerTotalCost(tiers[i].type) * c;
      }
      if (scbm < v - 1e-9 || ston < w - 1e-9) return;   // 粗筛：总量都不够，直接排除
      if (!boxesFeasible(boxes, v, w)) return;          // 精筛：密度联合约束
      cands.push({ counts: counts.slice(), scbm, ston, cost, total, typesUsed });
      return;
    }
    for (let c = 0; c <= MAX_BOXES - total; c++) { counts[idx] = c; walk(idx + 1, total + c); }
    counts[idx] = 0;
  };
  walk(0, 0);
  cands.sort((a, b) => (a.cost - b.cost) || (a.total - b.total) || (a.scbm - b.scbm) || (a.typesUsed - b.typesUsed));
  return cands.slice(0, limit || 3);
}

// 方案 counts → [{type,qty}]，主箱型排前（柜数降序，同数按容积降序）
function countsToMix(counts, tiers) {
  return tiers.map((t, i) => ({ type: t.type, qty: counts[i], cbm: t.cbm }))
    .filter(x => x.qty > 0)
    .sort((a, b) => b.qty - a.qty || b.cbm - a.cbm)
    .map(x => ({ type: x.type, qty: x.qty }));
}

// 多柜组合归一化：只保留合法箱型 + 正整数箱量；空/非法 → null
function normalizeContainerMix(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  arr.forEach(x => {
    if (!x) return;
    const type = String(x.type || '').toUpperCase();
    if (CONTAINER_TYPES.indexOf(type) < 0) return;
    let qty = Number(x.qty);
    if (!isFinite(qty) || qty <= 0) return;
    qty = Math.min(99, Math.floor(qty));
    out.push({ type, qty });
  });
  return out.length ? out.slice(0, 10) : null;
}

// 贸易条款 → 订单流程步骤集（convert 时种子步骤以此为准）。
// ★ 键名唯一权威口径 = P9 routes-incoterm.js（已上线不可回退）：到岸三键 delivery / import_customs / duty。
//   本文件早期版本自建过 destination_delivery / destination_clearance，与 P9 前端渲染口径冲突，已统一。
// EXW 仅①②报价；FOB/CFR/CIF 全 10 步；DAP 追加目的地派送(delivery)；DDP 追加目的港清关完税(import_customs+duty+delivery)；缺省全 10 步
const STEP_SETS = {
  EXW: ['intake', 'quote'],
  FOB: ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl'],
  CFR: ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl'],
  CIF: ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl'],
  DAP: ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl', 'delivery'],
  DDP: ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl', 'import_customs', 'duty', 'delivery']
};
const STEP_TITLES = {
  intake: '① 接单 · 发接单清单',
  quote: '② 报价 · 自动生成报价单',
  shipping_order: '③ 托运单 · 自动生成托书',
  review: '④ 审核 · HS编码/监管证件',
  booking: '⑤ 订舱 · 拿 SO',
  dispatch: '⑥ 派单 · 派车队/报关行/仓库',
  pickup_load: '⑦ 提箱装箱 · 报 VGM',
  customs: '⑧ 报关 · 一放/二放',
  arrive: '⑨ 运抵港口',
  load_bl: '⑩ 装船交单 · 出提单',
  // 到岸三键（与 P9 routes-incoterm.js EXTRA_STEP_META 的 idx 10/11/12 对齐）
  import_customs: '⑪ 目的港进口清关',
  duty: '⑫ 缴纳进口关税',
  delivery: '⑬ 目的地派送'
};

/** 贸易条款归一 + 校验：空 → null；非 6 项权威枚举 → 400 invalid_trade_term */
function normalizeTradeTerm(v) {
  if (v === undefined || v === null || v === '') return null;
  const t = String(v).trim().toUpperCase();
  if (TRADE_TERMS.indexOf(t) < 0) throw httpError(400, 'invalid_trade_term');
  return t;
}

/** 询价精确选港：能在本系统规则集里解析出港口代码才落库（别名归一到主代码）；
 *  老版前端传来的无效代码静默留空，不抛 400，convert 再按 originPort 文本兜底。 */
function normalizeInquiryPortCode(v) {
  const raw = str(v, 10).toUpperCase();
  if (!raw) return '';
  try { return require('./port-flow').resolvePortCode(raw) || ''; }
  catch (e) { return ''; }
}

/** 纯函数：按体积(CBM)/重量(t)推箱型，返回按「最经济」排序的方案 options。
 *  前端据此把推荐做成可点选的箱型建议；点选即回填箱型要求（多柜方案会填主箱型+追加箱型行）。 */
function recommendBox(input) {
  // 解析：未提供（undefined/null/空）→ 视为 0；提供但非数字 → 400 invalid_box_input
  const parseNum = (x) => {
    if (x === undefined || x === null || x === '') return { provided: false, val: NaN };
    const n = Number(x);
    if (isNaN(n)) throw httpError(400, 'invalid_box_input');
    return { provided: true, val: n };
  };
  const pv = parseNum(input && input.volumeCbm), pw = parseNum(input && input.weightTon);
  if (!pv.provided && !pw.provided) throw httpError(400, 'invalid_box_input');
  const v = pv.provided ? pv.val : 0, w = pw.provided ? pw.val : 0;
  if (v < 0 || w < 0) throw httpError(400, 'invalid_box_input');
  const vol = pv.provided ? v : null, ton = pw.provided ? w : null;

  // 箱型档位一律取「箱型设置」里的配置（实际可用体积已扣损耗率）
  const tiers = containerSpecs.tiers();

  // 拼箱阈值是**业务阈值**（"货太少，不值得占一个柜"），不是物理容量，所以不跟箱型设置联动。
  // 早前把它写成 20GP 的容量：一旦运营把 20GP 内体积调大，反而会有更多货被判成"太小走拼箱"，
  // 越调越倒退。这里固定 28CBM/21t（约等于 20GP 的常规可用量级），语义稳定。
  const LCL_ENTRY_CBM = 28, LCL_ENTRY_TON = 21;

  // 拼箱阈值：体积与载重同时低于该阈值 → 拼箱更经济
  if (v < LCL_ENTRY_CBM && w < LCL_ENTRY_TON) {
    return {
      containerType: 'LCL', mode: 'LCL', cost: 0, multi: null,
      reason: '货量 ' + v + 'CBM/' + w + 't 未达整箱(20GP≈' + LCL_ENTRY_CBM + 'CBM/' + LCL_ENTRY_TON + 't)装载阈值，建议拼箱(LCL)运输更经济',
      options: [{ type: 'LCL', mode: 'LCL', rank: 1, primary: true, cost: 0,
        reason: '货量未达整箱装载阈值，拼箱(LCL)最经济' }],
      volumeCbm: vol, weightTon: ton
    };
  }

  // 一、单柜可行：列出所有装得下的整箱，按「总成本」升序（不是按容量升序——容量小不等于便宜）
  const singles = tiers
    .filter(b => boxesFeasible([b], v, w))
    .map(b => ({ b: b, cost: price.containerTotalCost(b.type) }))
    .sort((x, y) => (x.cost - y.cost) || (x.b.cbm - y.b.cbm));
  if (singles.length) {
    const options = singles.map((x, i) => ({
      type: x.b.type, mode: 'FCL', rank: i + 1, primary: i === 0, cost: x.cost,
      reason: '货量 ' + v + 'CBM/' + w + 't 适配 ' + x.b.type + ' 可用容量(' + x.b.cbm + 'CBM/' + x.b.ton + 't)，'
        + (i === 0 ? '为最经济整箱（海运+港杂约 ¥' + x.cost + '）' : '可作备选整箱（约 ¥' + x.cost + '）')
    }));
    return {
      containerType: options[0].type, mode: 'FCL', reason: options[0].reason,
      options: options, multi: null, cost: options[0].cost, volumeCbm: vol, weightTon: ton
    };
  }

  // 二、单柜装不下：按密度联合约束 + 成本最优给出多柜组合（前 3 个方案供点选）
  const plans = planOptimal(v, w, 3, tiers);
  if (!plans.length) {
    return {
      containerType: 'LCL', mode: 'LCL', cost: 0, multi: null,
      reason: '货量 ' + v + 'CBM/' + w + 't 超过 ' + MAX_BOXES + ' 柜可承载范围，建议拼箱(LCL)或分批发运',
      options: [{ type: 'LCL', mode: 'LCL', rank: 1, primary: true, cost: 0,
        reason: '超出常规整箱配柜范围，建议拼箱或分批' }],
      volumeCbm: vol, weightTon: ton
    };
  }
  const maxTon = Math.max.apply(null, tiers.map(b => b.ton));
  const maxCbm = Math.max.apply(null, tiers.map(b => b.cbm));
  const binding = (w > maxTon && v > maxCbm) ? '体积与载重均超单柜上限'
    : (w > maxTon ? '载重（单柜最大 ' + maxTon + 't，本单 ' + w + 't）'
      : (v > maxCbm ? '体积（单柜最大 ' + maxCbm + 'CBM，本单 ' + v + 'CBM）' : '体积'));
  const options = plans.map((p, i) => {
    const mix = countsToMix(p.counts, tiers);
    const label = mix.map(m => m.qty + '×' + m.type).join(' + ');
    return {
      type: mix[0].type, mode: 'FCL', rank: i + 1, primary: i === 0, multi: mix, cost: p.cost, label: label,
      reason: '货量 ' + v + 'CBM/' + w + 't 受' + binding + '限制，需 ' + p.total + ' 柜；'
        + '组合 ' + label + ' 合计 ' + p.scbm + 'CBM/' + p.ston + 't，海运+港杂约 ¥' + p.cost
        + (i === 0 ? '（最经济）' : '（备选）')
    };
  });
  return {
    containerType: options[0].type, mode: 'FCL', reason: options[0].reason,
    options: options, multi: options[0].multi, cost: options[0].cost,
    volumeCbm: vol, weightTon: ton
  };
}

/** convert 时按贸易条款重算项目步骤集：集合外的步骤软删、集合内缺失步骤补建(TODO)、保留既有步骤状态 */
function applyTradeTermSteps(pid, tradeTerm, now) {
  const set = STEP_SETS[String(tradeTerm || '').toUpperCase()] || STEP_SETS.FOB; // 缺省全 10 步
  const setKeys = new Set(set);
  // source:'port' 步不属于条款步骤集：换条款时不得当「集合外」软删、
  // 也不得进 byKey 参与重排，否则随后 reconcilePortSteps 会重建为 TODO/note 清空，
  // 丢失港口步已完成的 status/note/generatedDoc。港口步只交给 reconcilePortSteps 管。
  const existing = Object.values(data.steps).filter(s => s.projectId === pid && !s.deleted && s.source !== 'port');
  // 按 key 分组（同一 key 可能有多条历史记录：换条款重算或旧版本遗留）。
  // 保留第一条作为「主记录」参与重排，其余同键记录一律软删——否则它们既不在集合内被删、
  // 也不被重排，会变成流程时间轴上的幽灵节点。
  const byKey = {}; const dupKeys = {};
  existing.forEach(s => {
    if (!byKey[s.key]) { byKey[s.key] = s; return; }
    if (!dupKeys[s.key]) dupKeys[s.key] = [];
    dupKeys[s.key].push(s);
  });
  Object.keys(dupKeys).forEach(k => {
    dupKeys[k].forEach(s => { s.deleted = true; s.updatedAt = now; });
  });
  existing.forEach(s => { if (!setKeys.has(s.key)) { s.deleted = true; s.updatedAt = now; } });
  set.forEach((k, i) => {
    const s = byKey[k];
    if (s) { s.stepIndex = i; s.title = STEP_TITLES[k] || s.title; s.updatedAt = now; }
    else {
      const sid = newId('stp');
      data.steps[sid] = { id: sid, projectId: pid, stepIndex: i, key: k, title: STEP_TITLES[k] || k,
        status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false };
    }
  });
  // §5 条款切换双向联动泳道：DAP/DDP 补种 o_* 节点，切回 FOB/CFR/CIF/EXW 则软删 o_*（幂等）。
  // 主轴 data.steps 的重算在上文已完成，此处只动 data.laneSteps，不破坏 10/13 步契约。
  // roles-multirole.js 是零副作用纯函数，只返回待删相对路径；磁盘字节的物理删除在此调用方执行，
  // 避免软删节点残留孤儿 .bin 文件占磁盘。remove() 对不存在/非法路径返回 false 不抛，不阻断条款切换。
  const adj = multirole.adjustLaneStepsForTerm(pid, String(tradeTerm || '').toUpperCase(), now);
  (adj && Array.isArray(adj.clearedPaths) ? adj.clearedPaths : []).forEach(rel => {
    try { storage.remove(rel); } catch (e) { /* 清盘失败不阻断条款切换，数据层已软删 */ }
  });
}

/** ①② 接单/报价由询价报价流程自动完成，转化时标 DONE */
function markQuoteStepsDone(pid, now) {
  Object.values(data.steps).forEach(s => {
    if (s.projectId === pid && !s.deleted && (s.key === 'intake' || s.key === 'quote')) {
      s.status = 'DONE'; s.note = '由询价报价流程自动完成'; s.updatedAt = now;
    }
  });
}

// 询价状态与流转枚举
const INQ_STATUS = ['OPEN', 'QUOTED', 'AWARDED', 'EXPIRED', 'CLOSED', 'CONVERTED'];
const INQ_STATUS_NAMES = { OPEN: '待报价', QUOTED: '已报价', AWARDED: '已定标', EXPIRED: '已过期', CLOSED: '已关闭', CONVERTED: '已转订单' };
// 状态流转：AWARDED / EXPIRED / CLOSED / CONVERTED 为终态
const NEXT_STATUS = {
  OPEN: ['QUOTED', 'CLOSED'],
  QUOTED: ['AWARDED', 'EXPIRED', 'CLOSED', 'CONVERTED'],
  AWARDED: ['CONVERTED'],
  EXPIRED: [],
  CLOSED: [],
  CONVERTED: []
};
const CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'JPY'];

function fail(res, e) {
  const status = (e && e.status) || 500;
  const body = { error: (e && e.code) || 'internal_error' };
  if (status < 500 && e && e.message && e.message !== e.code) body.message = e.message;
  if (e && e.extra) Object.assign(body, e.extra);
  res.status(status).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function genInquiryNo() {
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const ymd = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate());
  const rand = n => Math.random().toString(36).slice(2, 2 + n).toUpperCase();
  // 4 位 base36 ≈ 167 万空间，同日多单有碰撞概率（生日悖论：同日 100 单约 0.3%），且原实现无唯一性校验——
  // 查重后重生成；仍冲突则加长随机后缀到 8 位。
  const taken = new Set(Object.values(data.inquiries || {}).map(i => i && i.inquiryNo));
  let no = 'INQ-' + ymd + '-' + rand(4);
  let tries = 0;
  while (taken.has(no) && tries < 10) { no = 'INQ-' + ymd + '-' + rand(4); tries++; }
  if (taken.has(no)) no = 'INQ-' + ymd + '-' + rand(8);
  return no;
}
// 规整供应商报价数组（来自请求体）
function normalizeQuotes(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(q => {
    const o = q || {};
    const price = Number(o.price);
    const currency = String(o.currency || 'CNY').toUpperCase();
    if (CURRENCIES.indexOf(currency) < 0) throw httpError(400, 'invalid_currency');
    if (!isFinite(price) || price < 0) throw httpError(400, 'invalid_quote_price');
    const carrierId = str(o.carrierId, 40);
    let carrierName = str(o.carrierName, 60);
    // 若给了 carrierId 且能从主数据解析出船公司名，则以主数据为准
    if (carrierId && data.carriers) {
      const c = data.carriers[carrierId];
      if (c && !c.deleted) carrierName = carrierName || c.name;
    }
    return {
      carrierId: carrierId || null,
      carrierName: carrierName || null,
      price, currency,
      validUntil: o.validUntil ? String(o.validUntil) : null,
      note: str(o.note, 300),
      createdAt: Date.now()
    };
  }).slice(0, 30);
}

// 拖车费估算快照归一化（来自请求体 truckEstimate）：
// 只保留可核对的数值/来源字段，防止前端回传任意对象污染询价单。
// 背景：弹窗里点「估算拖车费」拿到的结果此前只存在内存，保存时又只回传 truckKm，
// 导致重开弹窗估算结果消失、手工改报价重算毛利时也取不到拖车成本（毛利被高估）。
function normalizeTruckEstimate(v) {
  if (!v || typeof v !== 'object') return null;
  const distanceKm = Number(v.distanceKm);
  const ratePerKm = Number(v.ratePerKm);
  const fee = Number(v.fee);
  if (!isFinite(distanceKm) || distanceKm < 0) return null;
  if (!isFinite(ratePerKm) || ratePerKm < 0) return null;
  if (!isFinite(fee) || fee < 0 || fee > 1e9) return null;  // 上界防护：防止异常/恶意大值污染成本计算（P2-14）
  return {
    distanceKm: Math.round(distanceKm * 10) / 10,
    provider: str(v.provider, 20) || 'manual',
    ratePerKm,
    fee: Math.round(fee * 100) / 100,
    currency: String(v.currency || 'CNY').toUpperCase().slice(0, 3),
    originCoord: str(v.originCoord, 80) || null,
    destCoord: str(v.destCoord, 80) || null
  };
}

// 客户报价明细行归一化（来自请求体 quoteItems）：每行 {label, unit, qty, price, currency, note}
function normalizeQuoteItems(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(o => {
    o = o || {};
    const label = str(o.label, 60);
    if (!label) throw httpError(400, 'invalid_item_label');
    const unit = str(o.unit, 20);
    let qty = 1;
    if (o.qty !== undefined && o.qty !== null && o.qty !== '') qty = Number(o.qty);
    if (!isFinite(qty) || qty < 0) throw httpError(400, 'invalid_item_qty');
    const price = Number(o.price);
    if (!isFinite(price) || price < 0) throw httpError(400, 'invalid_item_price');
    let currency = String(o.currency || 'CNY').toUpperCase();
    if (CURRENCIES.indexOf(currency) < 0) throw httpError(400, 'invalid_currency');
    const note = str(o.note, 200);
    // 稳定 id：转化后「我方报价单」与「订单费用清单」据此双向联动；老数据/前端新行缺失时自动补发
    const id = str(o.id, 40) || newId('qi');
    return { id, label, unit, qty, price, currency, note };
  }).slice(0, 40);
}

// 货值（保险估算用）：空 → null；否则必须是非负有限数
function parseCargoValue(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!isFinite(n) || n < 0) throw httpError(400, 'invalid_cargo_value');
  return n;
}

// 比价视图：按价格升序，并在同币种内标记最低价 isBest
function buildCompare(inquiry) {
  const quotes = (inquiry.supplierQuotes || []).slice().sort((a, b) => a.price - b.price);
  const minByCur = {};
  quotes.forEach(q => { if (minByCur[q.currency] === undefined || q.price < minByCur[q.currency]) minByCur[q.currency] = q.price; });
  return quotes.map(q => Object.assign({}, q, { isBest: q.price === minByCur[q.currency] }));
}

// 统一折算为 CNY（用户口径：所有报价/成本统一折 CNY）。CNY=1；USD 默认 7.2（COST_FX_USD_CNY 可覆盖）；
// 其它币种需配置 COST_FX_<CUR>_CNY，否则返回 null（不臆造汇率，宁可不折算也不给假数字）。
function cnyRateFor(cur) {
  const c = String(cur || 'CNY').toUpperCase();
  if (c === 'CNY') return 1;
  // 优先用财务维护的汇率表（当天生效、AR 记账口径），与账单/财务同源，避免"报价按 7.2、账单按维护价"两套价打架
  try {
    const d = notify.todayStr();
    const hits = Object.values(data.exchangeRates || {})
      .filter(r => r && !r.deleted && r.quote === c && r.startDate <= d && (!r.endDate || d <= r.endDate))
      .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')));
    const v = hits[0] ? Number(hits[0].arRate) : 0;
    if (v > 0) return v;
  } catch (e) { /* ignore */ }
  const env = Number(process.env['COST_FX_' + c + '_CNY']);
  if (env > 0) return env;
  if (c === 'USD') return (Number(process.env.COST_FX_USD_CNY) > 0) ? Number(process.env.COST_FX_USD_CNY) : 7.2;
  return null;
}
function toCnyAmount(amt, cur) { const r = cnyRateFor(cur); return r == null ? null : amt * r; }

// 改进1+2：基于供应商报价(成本)计算成本版明细与建议毛利
// 供应商 quote.price 视为「海运费成本」(与销售侧海运费同口径)；本地费成本取自费用字典固定项。
function buildCostFromSupplier(inq, salesItems, truckFee) {
  const rules = data.priceRules;
  // 选最低价供应商。两点必须改对，否则成本与毛利都是假的：
  //  1) 必须按**数值**比。原写法 a.price - b.price 在 price 是字符串时靠 JS 隐式转换，
  //     一旦某条填了非数字（手填"待定"、空串），比较结果是 NaN，排序错乱，
  //     "最低价"可能根本不是最低的那家——成本算错，毛利跟着错。
  //  2) 价格非数字/留空的供应商**排到最后**，绝不能因为 NaN 比较而侥幸排到第一被当成最低价。
  //     特别地：空串 '' 会被 Number() 转成 0 —— 一条"还没报价"的供应商会因此变成
  //     "最低价 0 元"，海运费成本算成 0，毛利虚高一截。留空必须视为"没报价"，不是"报价 0"。
  const priceNum = (q) => {
    const raw = q && q.price;
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const quotes = (inq.supplierQuotes || []).slice().sort((a, b) => {
    const na = priceNum(a), nb = priceNum(b);
    return (na === null ? Number.POSITIVE_INFINITY : na) - (nb === null ? Number.POSITIVE_INFINITY : nb);
  });
  const best = (quotes[0] && priceNum(quotes[0]) !== null) ? quotes[0] : null;
  // USD→CNY 折算。默认 7.2，但可用 COST_FX_USD_CNY 覆盖。
  // 为什么必须显式标出来：本平台其它算钱的地方（coload / quotecompare）一律坚持
  // 「不内置汇率，没给就拒绝」。这里却悄悄乘一个固定值，成本与毛利就会带一个
  // 没人说明过的误差。改不掉汇率来源之前，至少让它是可配的、并且写明是折算值。
  const FX = (Number(process.env.COST_FX_USD_CNY) > 0) ? Number(process.env.COST_FX_USD_CNY) : 7.2;
  // 内联一份 toCny（与模块级 cnyRateFor 同源），因单测按源码片段隔离求值，不能依赖模块作用域
  const todayLocal = (function () { const t = new Date(); const p = n => String(n).padStart(2, '0'); return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()); })();
  const toCny = (amt, cur) => {
    const c = String(cur || 'CNY').toUpperCase();
    if (c === 'CNY') return amt;
    // 优先财务汇率表（与 cnyRateFor 同源；单测沙箱 data 无 exchangeRates 时自动回落到 env/FX）
    try {
      const hits = Object.values((data && data.exchangeRates) || {})
        .filter(r => r && !r.deleted && r.quote === c && r.startDate <= todayLocal && (!r.endDate || todayLocal <= r.endDate))
        .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')));
      const v = hits[0] ? Number(hits[0].arRate) : 0;
      if (v > 0) return amt * v;
    } catch (e) { /* ignore */ }
    const env = Number(process.env['COST_FX_' + c + '_CNY']);
    if (env > 0) return amt * env;
    if (c === 'USD') return amt * FX;
    return null;
  };
  // 本地费成本：按柜项(thc/vgm)×箱量、按票项(doc/service/customs)×1；
  // 保险费在字典里是「货值×费率」，绝不能把费率(0.003)当金额累加，否则成本≈0、毛利虚高。
  const qty = Math.max(1, Number(inq.quantity) || 1);
  let localCost = 0;
  ['thc', 'vgm_fee'].forEach(k => { if (rules[k]) localCost += (Number(rules[k].defaultAmount) || 0) * qty; });
  ['doc_fee', 'service_fee', 'customs_fee'].forEach(k => { if (rules[k]) localCost += Number(rules[k].defaultAmount) || 0; });
  const insRate = rules.insurance_fee ? (Number(rules.insurance_fee.defaultAmount) || 0) : 0;
  const cargoVal = Number(inq.cargoValue) || 0;
  if (insRate > 0 && cargoVal > 0) localCost += Math.round(cargoVal * insRate);
  const bestCny = best ? toCny(priceNum(best), best.currency) : null;
  const hasSupplierCost = !!best && bestCny !== null;
  const oceanCost = hasSupplierCost ? bestCny * qty : 0; // 供应商报价按柜，成本要×箱量
  const truckCost = Number(truckFee) || 0;
  const costTotal = Math.round((oceanCost + localCost + truckCost) * 100) / 100;
  const salesTotal = (salesItems || []).reduce((s, it) => s + (Number(it.amount) || 0), 0);
  // 无供应商成本时不计算毛利：否则 oceanCost=0 会让「毛利 ≈ 销售额」，等于把销售额当利润，
  // 是典型的虚高陷阱。宁可显示「未录成本、无法算毛利」，也不给一个假数字。
  const margin = hasSupplierCost ? Math.round((salesTotal - costTotal) * 100) / 100 : null;
  const marginPct = (hasSupplierCost && salesTotal > 0) ? Math.round((margin / salesTotal) * 10000) / 100 : null;
  const items = [];
  // 始终给出海运费成本行（无供应商时价格 0 并标注），避免下游 find('cost_ocean') 取空；
  // 但毛利在无供应商成本时置 null，不给虚高数字。
  items.push({ key: 'cost_ocean', label: '海运费成本' + (best ? '（' + (best.carrierName || best.carrierId || '供应商') + '）' : '（未录供应商报价）'), price: Math.round(oceanCost * 100) / 100, currency: 'CNY' });
  items.push({ key: 'cost_local', label: '本地费成本(THC/文件/VGM/操作/报关等)', price: Math.round(localCost * 100) / 100, currency: 'CNY' });
  if (truckCost > 0) items.push({ key: 'cost_truck', label: '拖车成本', price: Math.round(truckCost * 100) / 100, currency: 'CNY' });
  // 把折算依据一并交出去：成本与毛利是按哪个汇率折出来的，必须让用户/agent 看得见，
  // 否则这两个数字看着精确，实际带着一个没人说明过的假设。
  const fxNote = '非 CNY 的供应商报价按 1 USD = ' + FX + ' CNY 折算（'
    + (process.env.COST_FX_USD_CNY ? '来自 COST_FX_USD_CNY 配置' : '内置默认值，可用环境变量 COST_FX_USD_CNY 覆盖')
    + '）。这是折算值，不是实时汇率；据此看毛利时请留意汇率偏差。';
  return {
    items, margin, marginPct, bestSupplier: best, hasSupplierCost: hasSupplierCost,
    costTotal: Math.round(costTotal * 100) / 100,
    salesTotal: Math.round(salesTotal * 100) / 100,
    fxUsdCny: FX,
    fxNote: fxNote,
    hasFxExposure: !!(best && String(best.currency || 'CNY').toUpperCase() !== 'CNY')
  };
}

// 转化后「我方报价单」(inquiry.quoteItems) 与「订单费用清单」(data.quotes, source:'inquiry') 双向联动：
// 把询价报价明细对账到已转化的订单——更新已链接行、为新增行建链接行、软删被删行。
// 仅对关联项目已激活为 ORDER 的询价生效；订单侧独立新增的费用行（source!=='inquiry'）不受影响。
function syncInquiryQuoteToOrder(inq, opts) {
  const p = inq.projectId ? data.projects[inq.projectId] : null;
  if (!p || p.deleted) return;
  // 默认只对已激活为 ORDER 的项目生效；opts.force 供「订单侧生成报价」显式调用时使用
  if (!(opts && opts.force) && p.stage !== 'ORDER') return;
  const now = Date.now();
  const items = inq.quoteItems || [];
  const seen = {};
  items.forEach(it => {
    if (!it || !it.id) return;
    // 数量语义与前端一致：未填按 1，明确填 0 就是 0（旧写法把 0 改成 1，订单侧金额被放大）
    const amount = round2((Number(it.price) || 0) * (it.qty === '' || it.qty == null ? 1 : (Number(it.qty) || 0)));
    const linked = Object.values(data.quotes).find(q => !q.deleted && q.projectId === p.id && q.sourceInquiryId === inq.id && q.sourceInquiryItemId === it.id);
    if (linked) {
      linked.label = it.label || '';
      linked.amount = amount;
      // 链接行 unitPrice=''、ratioPct=100，计费额恒等于 amount；同步以保持订单侧自洽（billingAmount 只在写时重算，读时不重算）
      linked.billingAmount = amount;
      linked.currency = it.currency || 'CNY';
      linked.note = it.note || '';
      linked.updatedAt = now;
    } else {
      const qid = newId('q');
      data.quotes[qid] = {
        id: qid, projectId: p.id, key: '', label: it.label || '', amount, basisUrl: '',
        editable: true, source: 'inquiry', sourceInquiryId: inq.id, sourceInquiryItemId: it.id,
        containerType: '', unitPrice: '', ratioPct: 100, minAmount: '', maxAmount: '',
        currency: it.currency || 'CNY', serviceKind: '', billingAmount: amount, note: it.note || '',
        updatedAt: now, deleted: false
      };
    }
    seen[it.id] = true;
  });
  // 询价中已删除的报价行 → 对应订单链接行软删，保持两处一致。
  // 另外：订单侧早先由「按运价规则自动生成」建出来的行（autoGen）在询价报价单成为权威之后必须让位，
  // 否则订单里会同时挂着"自动生成行 + 询价链接行"两套费用清单——用户看到的
  // 「询价的报价单和订单里放到下面的报价不一致」正是这么来的。用户手工加的行没有 autoGen 标记，不动。
  Object.values(data.quotes).forEach(q => {
    if (q.deleted || q.projectId !== p.id) return;
    if (q.sourceInquiryId === inq.id && q.sourceInquiryItemId) {
      if (!seen[q.sourceInquiryItemId]) { q.deleted = true; q.updatedAt = now; }
      return;
    }
    if (q.autoGen) { q.deleted = true; q.updatedAt = now; }
  });
}

// 供 server.js 的「订单侧生成报价」复用：让订单费用清单始终由 inquiry.quoteItems 派生，
// 而不是订单侧再自己算一套（两套算法 = 两个结果 = 两处报价对不上）。
// 供 server.js 的「订单侧生成报价」复用：让订单费用清单始终由 inquiry.quoteItems 派生，
// 而不是订单侧再自己算一套（两套算法 = 两个结果 = 两处报价对不上）。
// 注意：必须挂在文件末尾——本文件下方还有 `module.exports = function register(app){…}`，
// 那行会整体覆盖 module.exports，写在它前面会被冲掉（这个坑已经踩过一次）。

module.exports = function register(app) {

  // 1. GET /api/inquiries —— 列表（全员可读，支持 status/projectId/cargo/inquirer 过滤）
  app.get('/api/inquiries', authUser, notify.requireModule('inquiry'), (req, res) => {
    // P1-7 公司隔离：仅当能确定创建者属于「别的」公司时才挡（两边 companyId 均具备且不同）；
    // 无创建者或 companyId 缺失时宽松放行，避免误伤历史/测试数据。
    const myCo = req.user.companyId;
    const crossCo = (createdBy) => { const cr = createdBy && data.users[createdBy]; return !!(cr && cr.companyId && myCo && cr.companyId !== myCo); };
    let list = Object.values(data.inquiries || {}).filter(c => !c.deleted && !crossCo(c.createdBy));
    const qs = String(req.query.status || ''); if (qs) list = list.filter(c => c.status === qs);
    const qp = String(req.query.projectId || ''); if (qp) list = list.filter(c => c.projectId === qp);
    const qc = String(req.query.cargo || '').toLowerCase(); if (qc) list = list.filter(c => (c.cargoDesc || '').toLowerCase().indexOf(qc) >= 0);
    const qi = String(req.query.inquirer || '').toLowerCase(); if (qi) list = list.filter(c => (c.inquirer || '').toLowerCase().indexOf(qi) >= 0);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      inquiries: list,
      statuses: INQ_STATUS.map(k => ({ key: k, name: INQ_STATUS_NAMES[k] })),
      currencies: CURRENCIES
    });
  });

  // 2. GET /api/inquiries/:id —— 详情（含供应商报价对比视图 + 我方报价单 + priceRules 参考）
  app.get('/api/inquiries/:id', authUser, notify.requireModule('inquiry'), (req, res) => {
    const inq = data.inquiries[req.params.id];
    if (!inq || inq.deleted) return res.status(404).json({ error: 'not_found' });
    // P1-7 公司隔离：非本公司创建的询价单按 not_found（不暴露存在性）；companyId 缺失时宽松放行
    if (inq.createdBy) { const _c = data.users[inq.createdBy]; if (_c && _c.companyId && req.user.companyId && _c.companyId !== req.user.companyId) return res.status(404).json({ error: 'not_found' }); }
    res.json({
      inquiry: inq,
      quotes: buildCompare(inq),
      quoteItems: inq.quoteItems || [],
      priceRules: Object.values(data.priceRules || {}).slice(0, 50),
      statuses: INQ_STATUS.map(k => ({ key: k, name: INQ_STATUS_NAMES[k] })),
      currencies: CURRENCIES
    });
  });

  // 3. POST /api/inquiries —— 新建（OPEN）
  app.post('/api/inquiries', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const b = req.body || {};
      const inquirer = str(b.inquirer, 120);
      if (!inquirer) throw httpError(400, 'invalid_inquirer');
      const portCode = normalizeInquiryPortCode(b.portCode); // 精确选港；无效值静默留空
      // 货品/航线/箱量改为选填：客户经「采集链接」回传后自动填入，无需建档时手敲
      const cargoDesc = str(b.cargoDesc, 300);
      const originPort = str(b.originPort, 60);
      const destPort = str(b.destPort, 60);
      const containerMix = normalizeContainerMix(b.containerMix);
      const containerType = containerMix ? containerMix[0].type : str(b.containerType, 40);
      let quantity = Number(b.quantity);
      if (containerMix) quantity = containerMix.reduce((s, x) => s + x.qty, 0); // 多柜组合以组合箱量为准
      if (!isFinite(quantity) || quantity <= 0) quantity = 1;
      const validUntil = b.validUntil ? String(b.validUntil) : null;
      const cargoValue = parseCargoValue(b.cargoValue);
      const tradeTerm = normalizeTradeTerm(b.tradeTerm); // 6 项权威枚举校验；空 → null
      // 保险类别：与采集端（price.normalizeInsuranceType）同一口径，非法/空一律 FPA，NONE 原样存。
      // 后台建档/编辑必须能写入该字段，否则货代核对过的 AR 等在保存时被静默丢弃。
      const insuranceType = price.normalizeInsuranceType(b.insuranceType);
      const originCity = str(b.originCity, 200);
      let truckKm = null;
      if (b.truckKm != null && b.truckKm !== '') {
        truckKm = Number(b.truckKm);
        if (!isFinite(truckKm) || truckKm < 0) throw httpError(400, 'invalid_trucking_distance');
      }
      const selectedBooking = (b.selectedBooking && typeof b.selectedBooking === 'object') ? b.selectedBooking : null;
      const now = Date.now();
      const id = newId('inq');
      const inq = {
        id,
        inquiryNo: str(b.inquiryNo, 60) || genInquiryNo(),
        projectId: str(b.projectId, 40),
        inquirer, portCode, cargoDesc, originPort, destPort, containerType, containerMix,
        quantity, validUntil, status: 'OPEN',
        cargoReadyDate: b.cargoReadyDate ? String(b.cargoReadyDate) : null,  // 货好日期
        expectedEta: b.expectedEta ? String(b.expectedEta) : null,          // 期望到港(ETA)，订舱时按此筛选舱位
        originCity: originCity || null,          // 货物所在地（起运地城市/地址），用于拖车距离估算
        selectedBooking: selectedBooking,        // 订舱查询选中的真实舱位（含海运费）
        truckKm: truckKm,                        // 手动录入的真实拖车距离(km)，无高德 key 时兜底
        truckEstimate: normalizeTruckEstimate(b.truckEstimate), // 拖车费估算快照（距离/来源/单价/金额）
        supplierQuotes: normalizeQuotes(b.supplierQuotes),
        quoteItems: normalizeQuoteItems(b.quoteItems),
        cargoValue, tradeTerm, insuranceType,
        volume: b.volume != null ? Number(b.volume) : null,        // 体积(CBM)：弹窗「体积(CBM)」录入，供箱型推荐回显与 generate-quote 体积维度算价
        grossWeight: b.grossWeight != null ? Number(b.grossWeight) : null, // 毛重(kg)
        note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.inquiries[id] = inq;
      // 建后台项目：承载分享码 + 门户采集 + 10 步流程。stage='QUOTE' = 报价草稿，
      // 不进「订单管理/看板/统计」，转化后才激活为正式订单（stage='ORDER'）。
      const bpid = newId('prj');
      const shareCode = genShareCode();
      data.projects[bpid] = {
        id: bpid, name: str((cargoDesc || inquirer) + (destPort ? ' → ' + destPort : ''), 120), customerName: inquirer,
        ownerId: req.user.id, shareCode, stage: 'QUOTE', inquiryId: id,
        createdAt: now, updatedAt: now, deleted: false, serviceTypes: []
      };
      const bmid = newId('mem');
      data.members[bmid] = { id: bmid, userId: req.user.id, projectId: bpid, roleInProject: 'OWNER', joinedAt: now, deleted: false };
      WORKFLOW.forEach((w, i) => {
        const sid = newId('stp');
        data.steps[sid] = { id: sid, projectId: bpid, stepIndex: i, key: w.key, title: w.title, status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false };
      });
      // 多方协同：为新建委托补齐各角色泳道步骤（客户/车队始终；海外仅到门/完税条款）
      multirole.seedLaneSteps(bpid, now, tradeTerm);
      inq.projectId = bpid;
      inq.shareCode = shareCode;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'INQUIRY', entityId: id,
        summary: '新建询价 ' + inquiryNo_display(inq) + '（' + inquirer + '）', detail: { originPort, destPort, containerType, quantity }
      });
      persist();
      res.json({ inquiry: inq, shareCode });
    } catch (e) { fail(res, e); }
  });

  // 4. PUT /api/inquiries/:id —— 更新（status 走专用流转端点，此处不接受；可整体覆盖 supplierQuotes）
  app.put('/api/inquiries/:id', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.inquirer !== undefined) { const v = str(b.inquirer, 120); if (!v) throw httpError(400, 'invalid_inquirer'); inq.inquirer = v; }
      // 货品描述是选填项（新建时也允许空，客户回传后自动填入）：更新时同样允许清空，
      // 否则用户把弹窗里留空的询价一保存就整单 400 invalid_cargo——保存被一个空字段卡死。
      if (b.cargoDesc !== undefined) inq.cargoDesc = str(b.cargoDesc, 300);
      if (b.originPort !== undefined) inq.originPort = str(b.originPort, 60);
      if (b.portCode !== undefined) inq.portCode = normalizeInquiryPortCode(b.portCode); // 编辑回显/更新精确选港
      if (b.destPort !== undefined) inq.destPort = str(b.destPort, 60);
      if (b.containerType !== undefined) inq.containerType = str(b.containerType, 40);
      if (b.quantity !== undefined) { const q = Number(b.quantity); if (!isFinite(q) || q <= 0) throw httpError(400, 'invalid_quantity'); inq.quantity = q; }
      // 多柜组合：以组合为准反推总箱量与主箱型（放在 quantity 之后，避免被单项覆盖）
      if (b.containerMix !== undefined) {
        inq.containerMix = normalizeContainerMix(b.containerMix);
        if (inq.containerMix) { inq.quantity = inq.containerMix.reduce((s, x) => s + x.qty, 0); inq.containerType = inq.containerMix[0].type; }
      }
      if (b.validUntil !== undefined) inq.validUntil = b.validUntil ? String(b.validUntil) : null;
      if (b.cargoReadyDate !== undefined) inq.cargoReadyDate = b.cargoReadyDate ? String(b.cargoReadyDate) : null;  // 货好日期
      if (b.expectedEta !== undefined) inq.expectedEta = b.expectedEta ? String(b.expectedEta) : null;            // 期望到港(ETA)
      if (b.originCity !== undefined) inq.originCity = b.originCity ? str(b.originCity, 200) : null;               // 货物所在地（拖车距离）
      if (b.truckKm !== undefined) {                                                                              // 手动真实拖车距离(km)
        if (b.truckKm == null || b.truckKm === '') inq.truckKm = null;
        else {
          const km = Number(b.truckKm);
          if (!isFinite(km) || km < 0) throw httpError(400, 'invalid_trucking_distance');
          inq.truckKm = km;
        }
      }
      // 拖车费估算快照：弹窗点「估算拖车费」后随保存一起落库，重开弹窗/重算毛利都能取到
      if (b.truckEstimate !== undefined) inq.truckEstimate = normalizeTruckEstimate(b.truckEstimate);
      if (b.selectedBooking !== undefined) inq.selectedBooking = (b.selectedBooking && typeof b.selectedBooking === 'object') ? b.selectedBooking : null; // 选中真实舱位
      if (b.projectId !== undefined) inq.projectId = str(b.projectId, 40);
      if (b.note !== undefined) inq.note = str(b.note, 500);
      if (b.supplierQuotes !== undefined) inq.supplierQuotes = normalizeQuotes(b.supplierQuotes);
      if (b.quoteItems !== undefined) inq.quoteItems = normalizeQuoteItems(b.quoteItems);
      if (b.cargoValue !== undefined) inq.cargoValue = parseCargoValue(b.cargoValue);
      if (b.tradeTerm !== undefined) inq.tradeTerm = normalizeTradeTerm(b.tradeTerm); // 6 项权威枚举校验
      if (b.insuranceType !== undefined) inq.insuranceType = price.normalizeInsuranceType(b.insuranceType); // 保险类别（非法归一 FPA，与采集端一致）
      if (b.volume !== undefined) inq.volume = b.volume != null ? Number(b.volume) : null;        // 体积(CBM)
      if (b.grossWeight !== undefined) inq.grossWeight = b.grossWeight != null ? Number(b.grossWeight) : null; // 毛重(kg)
      // 手动改报价单后重算成本/毛利，避免界面仍显示上次「生成报价」时的旧毛利
      if (b.quoteItems !== undefined && (inq.supplierQuotes || []).length) {
        try {
          const salesItems = (inq.quoteItems || []).map(it => ({ amount: (Number(it.price) || 0) * (it.qty === '' || it.qty == null ? 1 : (Number(it.qty) || 0)) }));
          const truckFee = inq.truckEstimate && inq.truckEstimate.fee != null ? Number(inq.truckEstimate.fee) : null;
          const cost = buildCostFromSupplier(inq, salesItems, truckFee);
          inq.costItems = cost.items; inq.margin = cost.margin; inq.marginPct = cost.marginPct; inq.bestSupplier = cost.bestSupplier;
        } catch (e) { /* 成本重算失败不阻断保存 */ }
      }
      if (b.quoteItems !== undefined) syncInquiryQuoteToOrder(inq);
      inq.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'INQUIRY', entityId: inq.id, summary: '修改询价 ' + inquiryNo_display(inq) });
      persist();
      res.json({ inquiry: inq });
    } catch (e) { fail(res, e); }
  });

  // 4.4 GET /api/inquiries/:id/booking-options —— 订舱查询入口：外部真实舱位 + 协同池真实挂牌兜底
  // 不虚构：外部 API 未配置或解析为空时返回空；协同池也是真实存在的挂牌。
  app.get('/api/inquiries/:id/booking-options', authUser, notify.requireModule('inquiry'), wrapAsync(async (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      if (inq.createdBy) { const _c = data.users[inq.createdBy]; if (_c && _c.companyId && req.user.companyId && _c.companyId !== req.user.companyId) throw httpError(404, 'not_found'); }
      const eta = inq.expectedEta ? String(inq.expectedEta).slice(0, 10) : undefined;
      const q = {
        originPort: inq.originPort, destPort: inq.destPort,
        etaBefore: eta, containerType: inq.containerType,
        quantity: Number(inq.quantity) || undefined
      };
      const [ext, pool] = await Promise.all([
        bookingApi.queryExternalCabins(q),
        Promise.resolve(bookingApi.queryPool(q))
      ]);
      res.json({
        external: ext, pool,
        inquiry: { originPort: inq.originPort, destPort: inq.destPort, expectedEta: inq.expectedEta, containerType: inq.containerType, quantity: inq.quantity }
      });
    } catch (e) { fail(res, e); }
  }));

  // 4.4b GET /api/inquiries/:id/trucking-estimate —— 拖车费估算（真实距离 × 单价）
  // 距离来源：manualKm > 高德真实驾车距离 > 港口坐标表；均无则 422 trucking_no_distance（前端提示人工填）。
  app.get('/api/inquiries/:id/trucking-estimate', authUser, notify.requireModule('inquiry'), wrapAsync(async (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      const manualKm = req.query.manualKm != null ? req.query.manualKm : (inq.truckKm || undefined);
      const r = await trucking.estimateTrucking({ origin: inq.originCity || '', port: inq.originPort, manualKm });
      res.json(r);
    } catch (e) { fail(res, e); }
  }));

  // 4.5 POST /api/inquiries/:id/generate-quote —— 按询价信息生成基础报价单
  // 不依赖「接单后才有 shipment」：用询价自身字段合成最小 shipment 喂给 price.computeQuote，
  // 产出 海运费/THC/文件费/… 等报价行写回 inquiry.quoteItems（status: OPEN→QUOTED），
  // 用户随后在「编辑询价 → 编辑报价单」里只需微调个别项。已转化订单则同步费用清单。
  app.post('/api/inquiries/:id/generate-quote', authUser, notify.requireModule('inquiry'), wrapAsync(async (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      if (inq.createdBy) { const _c = data.users[inq.createdBy]; if (_c && _c.companyId && req.user.companyId && _c.companyId !== req.user.companyId) throw httpError(404, 'not_found'); }
      const ct = inq.containerType || '';
      const isLCL = String(ct).toUpperCase() === 'LCL';
      // 服务标志必须与订单侧同源（price.resolveQuoteFlags 取 INCO_PROFILES 的条款矩阵），
      // 否则询价报价单和订单里放到下面的报价会出现"一个有拖车费、一个没有"这种对不上的情况。
      // 旧实现写成 `tradeTerm === 'EXW' || !!originCity`：EXW 反而加拖车、FOB/CIF 没填起运地就不加，
      // 正是用户报的「生成报价里缺拖车费」。
      const flags = price.resolveQuoteFlags({
        tradeTerm: inq.tradeTerm, originCity: inq.originCity, cargoValue: inq.cargoValue
      });
      const s = {
        containerType: ct,
        containerMode: isLCL ? 'LCL' : 'FCL',
        quantity: Number(inq.quantity) || 1, // 按柜费用需按箱量计，否则多柜只报 1 柜的钱
        containerMix: Array.isArray(inq.containerMix) ? inq.containerMix : undefined, // 多柜组合：分箱型计海运费
        volume: inq.volume != null ? Number(inq.volume) : undefined,
        cargoValue: inq.cargoValue != null ? Number(inq.cargoValue) : undefined,
        destPort: inq.destPort || '',
        // 险种必须随报价快照下传：客户选「暂不投保(NONE)」时 computeQuote 不出保费行，
        // FPA/WPA/AR 按各自档位费率估算；不传就会退回老口径，NONE 仍被收费。
        insuranceType: inq.insuranceType,
        needTruck: flags.needTruck,
        needCustoms: flags.needCustoms,
        needInsurance: flags.needInsurance
      };
      const ttUp = String(inq.tradeTerm || '').toUpperCase();
      // DAP 只含「送达指定地」，进口清关/关税/目的港 THC 仍由收货人承担 → 目的港费不并入我方报价
      const includeDestination = ['CIF', 'DDP'].indexOf(ttUp) >= 0;
      const provider = await price.getProviderRates(s);
      const items = price.computeQuote(s, provider, {
        surchargeKeys: price.surchargeKeysFor(inq.destPort), // 改进5：按航线带出附加费（字典配了金额才出现）
        includeDestination
      });

      // 缺项审计：把「本该出现、却被开关/缺货值/未配金额挡掉」的费用项列清楚，
      // 免得用户只能凭感觉说"好像少了几项"却查不出少在哪。
      const skippedItems = [];
      if (!flags.needTruck) skippedItems.push({ key: 'truck_fee', label: '拖车费', reason: '贸易条款(' + (ttUp || '未指定') + ')不含起运地拖车，且未填写「货物所在地」' });
      if (!flags.needCustoms) skippedItems.push({ key: 'customs_fee', label: '报关费', reason: '贸易条款未包含出口报关' });
      if (!flags.needInsurance) skippedItems.push({ key: 'insurance_fee', label: '保险费', reason: '未填写货值，无法估算保费（填了货值即自动带出）' });
      if (isLCL && !(Number(inq.volume) > 0)) skippedItems.push({ key: 'ocean_freight', label: '海运费', reason: '拼箱(LCL)未填体积，无法按 CBM 计海运费，请补填体积后重新生成' });
      ['baf', 'lss', 'caf', 'pss', 'ams'].forEach(k => {
        const r = data.priceRules && data.priceRules[k];
        if (r && !(Number(r.defaultAmount) > 0)) skippedItems.push({ key: k, label: r.label || k, reason: '费用字典未配置金额（在「参数设置›费用设置」填默认价后自动带出）' });
      });

      // —— 复用订舱查询选中的真实舱位：用其海运费覆盖基础报价里的海运费（统一折 CNY）——
      const sb = (req.body && req.body.selectedBooking) || inq.selectedBooking;
      if (sb && sb.pricePerTeu) {
        const qty = Number(inq.quantity) || 1;
        const ocean = items.find(it => it.key === 'ocean_freight');
        const perCny = toCnyAmount(Number(sb.pricePerTeu), sb.currency);
        if (perCny != null) {
          const amt = Math.round(perCny * qty * 100) / 100;
          const rate = cnyRateFor(sb.currency);
          const curNote = String(sb.currency || 'CNY').toUpperCase() === 'CNY' ? '' : ('（' + sb.currency + ' ' + sb.pricePerTeu + ' × ' + rate + ' 折 CNY）');
          if (ocean) {
            ocean.amount = amt; ocean.source = 'booking';
            ocean.price = perCny; ocean.qty = qty; // 2026-11-06：金额=单价×箱量，数量/单价同步，编辑报价才精确
            if (!/柜|箱/.test(String(ocean.unit || ''))) ocean.unit = '柜';
            ocean.note = '舱位 ' + (sb.carrier || '') + ' ' + (sb.vessel || '') + ' ' + (sb.voyage || '')
              + ' | ETA ' + (sb.eta || '') + ' | 来源 ' + (sb.source === 'pool' ? '协同池' : '外部API') + curNote;
          } else {
            const lbl = (data.priceRules && data.priceRules.ocean_freight && data.priceRules.ocean_freight.label) || '海运费';
            items.unshift({ key: 'ocean_freight', label: lbl, amount: amt, qty: qty, price: perCny, unit: '柜', basisUrl: null, editable: true, source: 'booking', note: '舱位 ' + (sb.carrier || '') + ' ' + (sb.voyage || '') + curNote });
          }
        }
      }

      // —— 拖车费：按真实距离 × 单价估算（选了货物所在地才算）——
      let truckFee = null;
      if (req.body && req.body.trucking && req.body.trucking.fee != null) truckFee = Number(req.body.trucking.fee);
      else if (inq.originCity) {
        try {
          const tr = await trucking.estimateTrucking({ origin: inq.originCity, port: inq.originPort, manualKm: inq.truckKm });
          truckFee = tr.fee;
          inq.truckEstimate = tr; // 留痕：距离/来源/单价
        } catch (e) { /* 无真实距离来源时不强算，留待人工填 */ }
      }
      if (truckFee != null) {
        const ti = items.find(it => it.key === 'truck_fee');
        if (ti) { ti.amount = truckFee; ti.price = truckFee; ti.source = 'trucking'; ti.note = '按真实距离×单价估算'; }
        else items.push({ key: 'truck_fee', label: '拖车费', amount: truckFee, qty: 1, price: truckFee, unit: (data.priceRules && data.priceRules.truck_fee && data.priceRules.truck_fee.unit) || '元/趟', basisUrl: null, editable: true, source: 'trucking', note: '按真实距离×单价估算' });
      }

      // 改进1+2：供应商成本比价 → 成本版明细 + 建议毛利
      const cost = buildCostFromSupplier(inq, items, truckFee);

      // 改进7：目的港费用披露（CIF/DDP/DAP 由发货人付；其余通常收货人到付）
      const dstToPay = !includeDestination;
      inq.destinationDisclosure = {
        tradeTerm: ttUp || null,
        toPayByConsignee: dstToPay,
        note: dstToPay
          ? '目的港费用（THC/清关/送货等）通常由收货人承担（到付），本报价未包含。'
          : '目的港费用已计入本报价（' + (ttUp || '') + '）。'
      };

      const now = Date.now();
      // 2026-11-06 修复：此前每行硬编码 qty:1/unit:'箱'——总额虽已按柜数算对，
      // 但编辑报价里多柜货显示「1 箱 × 总价」，单位也不分按柜/按票/按趟。
      // 现在按 computeQuote 带出的计价基准如实落库：qty×price 严格等于原总额。
      inq.quoteItems = items.map(it => ({
        id: newId('qi'),
        key: it.key || '',
        source: it.source || 'manual',
        label: it.label || '',
        qty: Number(it.qty) > 0 ? Number(it.qty) : 1,
        unit: it.unit || '票',
        price: Math.round((Number(it.price != null ? it.price : it.amount) || 0) * 100) / 100,
        currency: 'CNY',
        note: it.note || ''
      }));
      // 改进1+2：成本版与毛利落库
      inq.costItems = cost.items;
      inq.margin = cost.margin;
      inq.marginPct = cost.marginPct;
      inq.bestSupplier = cost.bestSupplier;
      // 汇率依据一并落库：毛利是"按哪个汇率折出来的"必须能追溯到，
      // 否则事后对账时没人说得清这个数是怎么来的。
      inq.costFxUsdCny = cost.fxUsdCny;
      inq.costFxNote = cost.fxNote;
      inq.costHasFxExposure = cost.hasFxExposure;
      if (inq.status === 'OPEN') inq.status = 'QUOTED';
      inq.updatedAt = now;
      const p = inq.projectId ? data.projects[inq.projectId] : null;
      if (p && p.stage === 'ORDER') syncInquiryQuoteToOrder(inq);
      persist();
      logOp(req.user, { action: 'GEN_QUOTE', entity: 'INQUIRY', entityId: inq.id, summary: '生成基础报价 ' + inquiryNo_display(inq) });
      res.json({
        inquiry: inq,
        items: inq.quoteItems,
        costItems: inq.costItems,
        skippedItems: skippedItems, // 缺项审计：哪些费用项被开关/缺货值/未配金额挡掉了
        flags: { needTruck: flags.needTruck, needCustoms: flags.needCustoms, needInsurance: flags.needInsurance },
        margin: inq.margin, marginPct: inq.marginPct,
        bestSupplier: inq.bestSupplier,
        destinationDisclosure: inq.destinationDisclosure,
        validUntil: inq.validUntil || null,
        expired: inq.validUntil ? now > Date.parse(String(inq.validUntil)) : false
      });
    } catch (e) { fail(res, e); }
  }));

  // 5. POST /api/inquiries/:id/status —— 状态流转
  app.post('/api/inquiries/:id/status', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      const to = String((req.body || {}).to || '');
      if (INQ_STATUS.indexOf(to) < 0) throw httpError(400, 'invalid_status');
      const allowed = NEXT_STATUS[inq.status] || [];
      if (allowed.indexOf(to) < 0) throw httpError(409, 'status_transition_not_allowed');
      const prev = inq.status;
      inq.status = to;
      inq.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'INQUIRY_STATUS', entity: 'INQUIRY', entityId: inq.id,
        summary: '询价状态 ' + (INQ_STATUS_NAMES[prev] || prev) + ' → ' + (INQ_STATUS_NAMES[to] || to),
        detail: { from: prev, to }
      });
      persist();
      res.json({ inquiry: inq });
    } catch (e) { fail(res, e); }
  });

  // 6. DELETE /api/inquiries/:id —— 软删
  app.delete('/api/inquiries/:id', authUser, notify.requireModule('inquiry'), (req, res) => {
    const inq = data.inquiries[req.params.id];
    if (!inq || inq.deleted) return res.status(404).json({ error: 'not_found' });
    inq.deleted = true; inq.updatedAt = Date.now();
    // 若后台项目仍是报价草稿（未转订单），一并软删其项目与步骤，避免孤儿草稿
    const bp = inq.projectId ? data.projects[inq.projectId] : null;
    // 连带删掉的报价草稿项目与步骤也要进批次，否则恢复出来的询价会挂在一个不存在的草稿上
    let children = [];
    if (bp && !bp.deleted && bp.stage === 'QUOTE') {
      bp.deleted = true; bp.updatedAt = Date.now();
      children = children.concat(trash.collect(Object.values(data.steps).filter(s => s.projectId === bp.id), 'steps'))
        .concat([{ coll: 'projects', id: bp.id }]);
    }
    persist();
    trash.mark('inquiry', inq.id, req.user, { projectId: inq.projectId, children });
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'INQUIRY', entityId: inq.id, summary: '删除询价 ' + inquiryNo_display(inq) });
    persist();
    res.json({ ok: true });
  });

  // 7. GET /api/inquiries/:id/export —— 导出报价单 Excel（给客户）
  app.get('/api/inquiries/:id/export', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      const items = inq.quoteItems || [];
      // 真·xlsx（OOXML）：历史上这里是「HTML 表格包 .xls」，Excel 必弹格式不匹配、WPS 直接拒开，
      // 用户反馈「导出报价单打不开」即此原因。改用 xlsx-lite 生成标准工作簿，零警告打开。
      // 本方名称取企业资料（本人 → 主账户），不用注册时的公司旧名；其余公司字段一并代入抬头
      const html = ex.buildQuoteXls(inq, items, auth.resolveCompanyProfile(req.user));
      const buf = xlsx.toXlsx(html, '报价单');
      xlsx.sendXlsx(res, buf, '报价单_' + (inq.inquiryNo || inq.id));
      logOp(req.user, { action: 'EXPORT', entity: 'INQUIRY', entityId: inq.id, summary: '导出报价单 ' + (inq.inquiryNo || inq.id) });
      persist();
    } catch (e) { fail(res, e); }
  });

  // 8. POST /api/inquiries/:id/convert —— 转化为订单（激活后台项目；第①②步已在报价流程完成，订单流程从③开始）
  app.post('/api/inquiries/:id/convert', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const inq = data.inquiries[req.params.id];
      if (!inq || inq.deleted) throw httpError(404, 'not_found');
      const now = Date.now();
      // 港口差异化流程（site-spec-port-flow.md §8.2）：applyTradeTermSteps 保持条款唯一权威，
      // 这里只在其后叠加港口步对账；解析/对账失败只告警，不阻断转单。pfApplied 保证三处分支只执行一次。
      let pfApplied = false;
      const applyPortFlowOnConvert = (pid, inquiry, project, ship) => {
        if (pfApplied) return;
        pfApplied = true;
        try {
          const pf = require('./port-flow');
          const code = pf.resolvePortCode(inquiry.portCode || inquiry.originPort || (ship && ship.origin));
          if (code) pf.reconcilePortSteps(pid, {
            portCode: code, tradeTerm: project.tradeTerm || inquiry.tradeTerm, flags: inquiry, now
          });
        } catch (e) { console.warn('[port-flow] 转单套用港口流程失败（不影响转单）:', (e && e.code) || e); }
      };
      let p = (inq.projectId && data.projects[inq.projectId] && !data.projects[inq.projectId].deleted)
        ? data.projects[inq.projectId] : null;
      // 幂等：已是正式订单则原样返回
      // ★ 但若询价的贸易条款与订单当前条款不一致（已转单后又改了条款），需按新条款重算步骤集：
      //   否则订单流程节点会停留在旧条款的形态（如 DDP 改了 FOB 后仍留 3 个到岸节点）。
      //   幂等保护的是「不重复建项目/不重复取号/不重复建报价行」，不是「条款永不重算」。
      if (p && p.stage === 'ORDER') {
        const wantTerm = normalizeTradeTerm(inq.tradeTerm);
        const curTerm = normalizeTradeTerm(p.tradeTerm);
        const termChanged = !!(wantTerm && wantTerm !== curTerm);
        // 改出口港口后重新 convert 也要重算港口步：旧分支只在条款变化时进重算，
        // 仅改 portCode 时直接走幂等返回，步骤会停在旧港口（CNNGB→CNSHA 仍是 terminal_confirm）。
        // 判定口径与 applyPortFlowOnConvert 一致：优先精确选港 portCode，其次归一 originPort，再退运单 origin；
        // resolvePortCode 解析不出有效港口时返回 null —— 视为「无变化」，不动既有港口步。
        // 现状来源：运单 portFlowProfile.portCode，老数据退而取任一存活 source:'port' 步骤的 portCode。
        let portChanged = false;
        try {
          const pf = require('./port-flow');
          const shipNow = data.shipments[p.id] || {};
          const wantPort = pf.resolvePortCode(inq.portCode || inq.originPort || shipNow.origin);
          const oldPort = (shipNow.portFlowProfile && shipNow.portFlowProfile.portCode)
            || (Object.values(data.steps).find(s => s.projectId === p.id && !s.deleted && s.source === 'port' && s.portCode) || {}).portCode
            || null;
          portChanged = !!(wantPort && wantPort !== oldPort);
        } catch (e) { console.warn('[port-flow] 识别港口变化失败（不影响转单）:', (e && e.code) || e); }
        if (termChanged || portChanged) {
          // 条款变化才重算条款步 + 补种泳道；纯港口变化不得调 applyTradeTermSteps，
          // 否则条款步会被误软删/重建（港口步只交给 reconcilePortSteps 管）。
          if (termChanged) {
            applyTradeTermSteps(p.id, wantTerm, now);
            // §5 改条款后再幂等补种一次泳道：保证新增节点（如 c_customs_docs / o_*）存在；
            // seedLaneSteps 内部按 key 去重，不会重复建（与 :1122 转单补种同源）。
            multirole.seedLaneSteps(p.id, now, wantTerm);
            p.tradeTerm = wantTerm;
            if (!data.shipments[p.id]) data.shipments[p.id] = { projectId: p.id, updatedAt: now };
            data.shipments[p.id].tradeTerm = wantTerm;
            data.shipments[p.id].updatedAt = now;
          }
          // 港口变化（或条款变化附带）都要跑港口对账：软删旧港口步、补新港口步、对齐 profile。
          applyPortFlowOnConvert(p.id, inq, p, data.shipments[p.id]);
          p.updatedAt = now;
          inq.updatedAt = now;
          persist();
          logOp(req.user, {
            action: 'UPDATE', entity: 'INQUIRY', entityId: inq.id, projectId: p.id,
            summary: termChanged
              ? '已转单询价改贸易条款 ' + (curTerm || '未指定') + ' → ' + wantTerm + '，按新条款重算流程节点'
              : '已转单询价改出口港口 → ' + ((data.projects[p.id] && data.projects[p.id].portCode) || '') + '，按新港口重算流程节点'
          });
          persist();
          try { if (global.__broadcast) global.__broadcast(p.id, { type: 'changed', projectId: p.id, at: now }); } catch (e) { /* ignore */ }
        }
        return res.json({ project: p, shareCode: p.shareCode, orderNo: p.orderNo || '', deduped: true });
      }
      if (!p) {
        // 兼容无后台项目的老询价：现场新建项目 + 预填（第①②步直接 DONE）
        const pid = newId('prj');
        const shareCode = genShareCode();
        const orderName = str((inq.cargoDesc ? inq.cargoDesc + (inq.destPort ? ' → ' + inq.destPort : '') : '新订单'), 120);
        p = { id: pid, name: orderName, customerName: inq.inquirer || '', ownerId: req.user.id, shareCode, stage: 'ORDER', inquiryId: inq.id, createdAt: now, updatedAt: now, deleted: false, serviceTypes: [] };
        data.projects[pid] = p;
        const memId = newId('mem');
        data.members[memId] = { id: memId, userId: req.user.id, projectId: pid, roleInProject: 'OWNER', joinedAt: now, deleted: false };
        // 按贸易条款种子步骤（EXW 仅①②；DAP/DDP 追加到门/清关；缺省全 10 步），①②由报价流程标 DONE
        applyTradeTermSteps(pid, inq.tradeTerm, now);
        markQuoteStepsDone(pid, now);
        const s = { projectId: pid };
        if (inq.cargoDesc) s.cargoNameCn = inq.cargoDesc;
        if (inq.originPort) s.origin = inq.originPort;
        if (inq.destPort) s.destPort = inq.destPort;
        if (inq.containerType) s.containerType = inq.containerType;
        if (inq.quantity) s.quantity = inq.quantity;
        if (inq.containerMix) s.containerMix = inq.containerMix; // 多柜组合随单转入运单
        if (inq.cargoValue != null) s.cargoValue = inq.cargoValue;
        s.updatedAt = now; data.shipments[pid] = s;
        applyPortFlowOnConvert(pid, inq, p, s);
      } else if (p.stage !== 'ORDER') {
        // 激活后台项目为正式订单；按贸易条款重算步骤集（EXW 仅①②；DAP/DDP 追加到门/清关；缺省全 10 步），①②标 DONE
        p.stage = 'ORDER';
        applyTradeTermSteps(p.id, inq.tradeTerm, now);
        markQuoteStepsDone(p.id, now);
      }
      // 贸易条款落 project.tradeTerm（前端流程节点联动 / 单据条款说明依据）；同步运单 tradeTerm 保持一致
      p.tradeTerm = normalizeTradeTerm(inq.tradeTerm) || p.tradeTerm || null;
      // 运单兜底：正常询价建档时只建了 project+steps，没有 shipment，转单走「激活已有项目」分支时
      // shipment 缺失导致 tradeTerm / 回传字段无处落库。此处按需补建（幂等，不覆盖已有）。
      if (!data.shipments[p.id]) {
        const s0 = { projectId: p.id };
        if (inq.cargoDesc) s0.cargoNameCn = inq.cargoDesc;
        if (inq.originPort) s0.origin = inq.originPort;
        if (inq.destPort) s0.destPort = inq.destPort;
        if (inq.containerType) s0.containerType = inq.containerType;
        if (inq.quantity) s0.quantity = inq.quantity;
        if (inq.containerMix) s0.containerMix = inq.containerMix; // 多柜组合随单转入运单
        if (inq.cargoValue != null) s0.cargoValue = inq.cargoValue;
        s0.updatedAt = now;
        data.shipments[p.id] = s0;
      }
      if (data.shipments[p.id]) data.shipments[p.id].tradeTerm = p.tradeTerm;
      applyPortFlowOnConvert(p.id, inq, p, data.shipments[p.id]);
      // 改进3：订舱查询选中的真实舱位（船公司/船名/航次/开船日）直接预填到新订单的订舱步骤，
      // 转化后进入「⑤ 订舱 · 拿 SO」即可看到，无需再手填。仅在目标字段为空时回填，避免覆盖既有值。
      if (data.shipments[p.id] && inq.selectedBooking && typeof inq.selectedBooking === 'object') {
        const sb = inq.selectedBooking, ship = data.shipments[p.id];
        if (sb.carrier) ship.carrier = ship.carrier || sb.carrier;
        if (sb.vessel) ship.vessel = ship.vessel || sb.vessel;
        if (sb.voyage) ship.voyage = ship.voyage || sb.voyage;
        if (sb.etd) ship.etd = ship.etd || sb.etd;
        ship.updatedAt = now;
      }
      // 联动：把询价「我方报价单」明细固化为订单费用清单（source:'inquiry' 且带反向链接）。
      // 两条分支汇合后统一执行，确保「正常带后台项目的询价」与「无后台项目的老询价」转化后都会生成链接行；
      // 幂等：本询价已存在链接行则跳过，防止重复建行。
      if (!Object.values(data.quotes).some(q => !q.deleted && q.sourceInquiryId === inq.id)) {
        (inq.quoteItems || []).forEach(it => {
          if (!it.id) it.id = newId('qi');
          // 数量语义与前端一致：未填按 1，明确填 0 就是 0（旧写法把 0 改成 1，订单侧金额被放大）
    const amount = round2((Number(it.price) || 0) * (it.qty === '' || it.qty == null ? 1 : (Number(it.qty) || 0)));
          const qid = newId('q');
          data.quotes[qid] = {
            id: qid, projectId: p.id, key: '', label: it.label || '', amount, basisUrl: '',
            editable: true, source: 'inquiry', sourceInquiryId: inq.id, sourceInquiryItemId: it.id,
            containerType: '', unitPrice: '', ratioPct: 100, minAmount: '', maxAmount: '',
            currency: it.currency || 'CNY', serviceKind: '', billingAmount: amount, note: it.note || '',
            createdAt: now, updatedAt: now, deleted: false
          };
        });
      }
      // 自动把客户回传的干系人（发货人/收货人）写入订单干系人，避免订单管理里再手工重复录入
      (function () {
        const ship = data.shipments[p.id];
        if (!ship) return;
        const addShk = function (type, name, phone, note) {
          if (!name) return;
          const exist = Object.values(data.stakeholders).some(st => !st.deleted && st.projectId === p.id && st.type === type && st.name === String(name));
          if (exist) return;
          const sid = newId('shk');
          data.stakeholders[sid] = { id: sid, projectId: p.id, type: type, name: String(name), wechat: '', phone: String(phone || ''), note: String(note || ''), updatedAt: now, deleted: false };
        };
        addShk('SHIPPER', ship.shipperName, ship.shipperPhone, ship.shipperAddr);
        addShk('CONSIGNEE', ship.consigneeName, ship.consigneePhone, ship.consigneeAddr);
      })();
      // 多方协同：转单即补齐各角色泳道步骤（幂等）
      multirole.seedLaneSteps(p.id, now, p.tradeTerm);
      // 转单即给客户自动开户：优先取运单发货人手机号，其次询价人手机号
      (function autoRegCustomer() {
        const sp = data.shipments[p.id];
        const phone = (sp && sp.shipperPhone) || inq.inquirerPhone || '';
        const name = (sp && sp.shipperName) || inq.inquirer || '';
        if (phone && /^1[3-9]\d{9}$/.test(String(phone).trim())) {
          try { multirole.ensureParticipant(p.id, 'CUSTOMER', name, String(phone).trim(), p.customerName || ''); }
          catch (e) { /* 降级 */ }
        }
      })();
      if (!p.orderNo) {
        try { p.orderNo = numbering.next('ORDER').docNo; }
        catch (e) { if (!e || e.code !== 'no_rule') console.warn('[numbering] ORDER 取号失败:', (e && e.code) || e); }
      }
      p.updatedAt = now;
      inq.projectId = p.id; inq.shareCode = inq.shareCode || p.shareCode;
      inq.status = 'CONVERTED'; inq.updatedAt = now;
      persist();
      try { if (global.__broadcast) global.__broadcast(p.id, { type: 'changed', projectId: p.id, at: now }); } catch (e) { /* ignore */ }
      logOp(req.user, { action: 'CONVERT', entity: 'INQUIRY', entityId: inq.id, summary: '询价转订单 ' + (inq.inquiryNo || inq.id) + ' → ' + (p.orderNo || p.name) });
      persist();
      res.json({ project: p, shareCode: p.shareCode, orderNo: p.orderNo || '', inquiry: inq });
    } catch (e) { fail(res, e); }
  });

  // 9. GET /api/box-recommend —— 按体积(CBM)/重量(t)推最经济箱型（纯函数 recommendBox，档位取自「箱型设置」）
  app.get('/api/box-recommend', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const rec = recommendBox({
        volumeCbm: req.query.volumeCbm !== undefined ? req.query.volumeCbm : null,
        weightTon: req.query.weightTon !== undefined ? req.query.weightTon : null
      });
      res.json(Object.assign({ ok: true }, rec));
    } catch (e) { fail(res, e); }
  });
  // 10. POST /api/box-recommend —— 同 GET，支持 JSON 体（与 GET 共用纯函数 recommendBox）
  app.post('/api/box-recommend', authUser, notify.requireModule('inquiry'), (req, res) => {
    try {
      const b = req.body || {};
      const rec = recommendBox({ volumeCbm: b.volumeCbm, weightTon: b.weightTon });
      res.json(Object.assign({ ok: true }, rec));
    } catch (e) { fail(res, e); }
  });

  // 11. POST /api/projects/:pid/booking/submit —— 改进8：订舱提交（生成订舱委托书 SI 后提交船公司/订舱代理）
  //     记录提交留痕，并预留外部订舱提交 API 钩子（.env BOOKING_SUBMIT_URL）；未配置则不外发，仅留痕。
  app.post('/api/projects/:pid/booking/submit', authUser, notify.requireModule('orders'), wrapAsync(async (req, res) => {
    try {
      const pid = req.params.pid;
      const p = data.projects[pid];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      const u = req.user;
      const canSee = p.ownerId === u.id || Object.values(data.members || {}).some(m => m && !m.deleted && m.projectId === pid && m.userId === u.id);
      if (!canSee) throw httpError(404, 'not_found');
      if (!data.shipments[pid]) data.shipments[pid] = { projectId: pid, updatedAt: Date.now() };
      const sh = data.shipments[pid];
      const b = req.body || {};
      // 提交时以表单当前值为准（用户可能尚未点「保存」），避免留痕/外发用旧值
      if (b.carrier) sh.carrier = b.carrier;
      if (b.vessel) sh.vessel = b.vessel;
      if (b.voyage) sh.voyage = b.voyage;
      if (b.soNo) sh.soNo = b.soNo;
      sh.bookingSubmittedAt = Date.now();
      sh.bookingSubmittedTo = String(b.submitTo || sh.carrier || '').slice(0, 60) || null;
      sh.bookingSubmittedBy = u.id;
      sh.bookingNote = String(b.note || '').slice(0, 500);
      sh.updatedAt = Date.now();
      // 预留外部订舱提交 API 钩子：配置 BOOKING_SUBMIT_URL 时，将订舱报文外发（fire-and-forget，失败不阻断）
      let external = false;
      const SUBMIT_URL = process.env.BOOKING_SUBMIT_URL || '';
      if (SUBMIT_URL) {
        try {
          const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
          await fetch(SUBMIT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (process.env.BOOKING_SUBMIT_KEY || '') },
            body: JSON.stringify({
              projectId: pid, orderNo: p.orderNo || '', carrier: sh.carrier || '',
              vessel: sh.vessel || '', voyage: sh.voyage || '', soNo: sh.soNo || '', submittedAt: sh.bookingSubmittedAt
            }),
            signal: ctrl.signal
          });
          clearTimeout(t); external = true;
        } catch (e) { external = false; }
      }
      persist();
      logOp(u, { action: 'BOOKING_SUBMIT', entity: 'PROJECT', entityId: pid, summary: '提交订舱 ' + (p.orderNo || pid) + (external ? '（外发API）' : '（仅留痕）') });
      res.json({ ok: true, submittedAt: sh.bookingSubmittedAt, submittedTo: sh.bookingSubmittedTo, external });
    } catch (e) { fail(res, e); }
  }));

  console.log('[routes] 询价报价路由已注册（11 个端点：列表/详情/新建/更新/流转/删除/导出/转订单/箱型推荐×2/订舱提交）');
};

function inquiryNo_display(inq) { return inq.inquiryNo || inq.id; }

/**
 * 2026-11-06 历史报价明细「数量/单位」迁移（幂等，启动时执行一次）。
 * 背景：旧落库把每行硬编码成 qty:1 / unit:'箱' / price=总额（金额算对但展示失真，
 * 多柜货在编辑报价里显示「1 箱 × 总价」、单位与费用设置脱节）；新代码按计价基准落库。
 * 规则（只在金额可精确还原时改写）：
 *   ① 仅处理 unit==='箱' 且 key 命中费用字典的行（自定义行 key='' 不动，避免改掉用户手填单位）；
 *   ② 按柜项（字典 unit 含 柜/箱）且 qty===1 且箱量>1：qty=箱量、price=round2(总额/箱量)，
 *      且必须 round2(price×qty)===原总额 才落笔（手工改过总额等无法整除的场景保持原样）；
 *   ③ 其余命中字典的行：仅把硬编码的 '箱' 改成字典单位（元/票、元/趟、货值×0.3%…），金额不动；
 *   ④ 已是新形状（unit ≠ '箱'）的行自动跳过 → 幂等。
 * 订单费用清单（data.quotes）只存派生 amount、无数量/单位列，金额不受影响，无需迁移。
 */
function ensureQuoteItemUnitMigration() {
  const rules = data.priceRules || {};
  let changed = 0, guarded = 0, touchedInquiries = 0;
  Object.values(data.inquiries || {}).forEach(inq => {
    if (!inq || inq.deleted || !Array.isArray(inq.quoteItems) || !inq.quoteItems.length) return;
    const mix = Array.isArray(inq.containerMix) ? inq.containerMix.filter(m => m && m.type && Number(m.qty) > 0) : null;
    const boxCount = (mix && mix.length) ? mix.reduce((a, m) => a + (Number(m.qty) || 0), 0) : Math.max(1, Number(inq.quantity) || 1);
    let dirty = false;
    inq.quoteItems.forEach(it => {
      if (!it || it.unit !== '箱') return;
      const r = it.key ? rules[it.key] : null;
      if (!r) return; // 无字典依据（自定义行/历史脏 key）→ 不碰
      const perBox = /柜|箱/.test(String(r.unit || ''));
      if (perBox && it.qty === 1 && boxCount > 1) {
        const total = Math.round((Number(it.price) || 0) * 100) / 100;
        const unitP = Math.round((total / boxCount) * 100) / 100;
        if (Math.round(unitP * boxCount * 100) / 100 === total) {
          it.qty = boxCount; it.price = unitP;
        } else { guarded++; } // 金额无法整除还原（如手工改过总额）→ 保持原样，宁可不精确也不能改错钱
      }
      it.unit = String(r.unit || '') || '票';
      changed++; dirty = true;
    });
    if (dirty) { inq.updatedAt = Date.now(); touchedInquiries++; }
  });
  if (touchedInquiries) {
    persist();
    console.log('[migrate] 报价明细数量/单位迁移完成：改写 ' + changed + ' 行（涉及 ' + touchedInquiries + ' 条询价），金额护栏拦截 ' + guarded + ' 行保持原样');
  }
  return { changed, guarded, touchedInquiries };
}

// 挂在 register 赋值之后，才能挂到最终的 module.exports 上（见上方注释）。
module.exports.syncInquiryQuoteToOrder = syncInquiryQuoteToOrder;
module.exports.recommendBox = recommendBox;
module.exports.ensureQuoteItemUnitMigration = ensureQuoteItemUnitMigration;
