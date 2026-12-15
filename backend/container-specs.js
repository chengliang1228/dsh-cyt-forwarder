// 箱型参数（设置中心 › 参数设置 › 箱型设置）
// 三个可配置项：最大载重量(maxTon)、最大载货体积(maxCbm)、体积损耗率(lossPct)。
// 为什么要有「体积损耗率」：集装箱的内体积是理论值，实际装货一定装不满——纸箱之间有空隙、
// 托盘/垫木占位、货形不规整、门口留空。旧代码把这些折损**写死**在 28/58/68/78 这几个"经验容量"里，
// 运营既看不见也改不了。现在拆成「内体积 × (1 - 折损率)」两个显式参数，谁都能按自己的货类调。
//
// 默认值 = 真实内体积 + 由「行业经验装货量」反推出的损耗率：
//   20GP 33.2×84.3%=28.0　40GP 67.7×85.7%=58.0　40HQ 76.4×89.0%=68.0　45HQ 86.0×90.7%=78.0
// 也就是说**默认折算结果与改造前写死的 28/58/68/78 完全一致**——不会让既有报价和推荐突然变形。
// 损耗率之所以各箱型不同（小柜高、大柜低），是因为小柜的箱门/箱角/包装占位占比更大；
// 这也解释了以前那四个"经验容量"是怎么来的。运营可按自己的货类（纸箱/托盘/机械设备）再调。
const { data, persist } = require('./store');
const { httpError } = require('./notify');

const ORDER = ['20GP', '40GP', '40HQ', '45HQ'];

const DEFAULTS = {
  '20GP': { name: '20尺普柜', maxTon: 21, maxCbm: 33.2, lossPct: 15.7 },
  '40GP': { name: '40尺普柜', maxTon: 26, maxCbm: 67.7, lossPct: 14.3 },
  '40HQ': { name: '40尺高柜', maxTon: 26, maxCbm: 76.4, lossPct: 11.0 },
  '45HQ': { name: '45尺高柜', maxTon: 27, maxCbm: 86.0, lossPct: 9.3 }
};

// 合理区间：拦住"把 20GP 填成 200 吨"这类手误，同时留足调整空间
const LIMITS = {
  maxTon: { min: 0.1, max: 100, label: '最大载重量' },
  maxCbm: { min: 1, max: 300, label: '最大载货体积' },
  lossPct: { min: 0, max: 60, label: '体积损耗率' }
};

const round1 = (n) => Math.round(n * 10) / 10;

/** 实际可用体积 = 内体积 × (1 - 折损率)。推荐算法一律用这个值，不用内体积。 */
function usableCbmOf(maxCbm, lossPct) {
  const cbm = Number(maxCbm) || 0;
  const loss = Number(lossPct) || 0;
  return round1(cbm * (1 - loss / 100));
}

/** 首次访问/新增字段时补默认值（幂等，只有真缺字段才落盘） */
function ensure() {
  if (!data.containerSpecs || typeof data.containerSpecs !== 'object') data.containerSpecs = {};
  let dirty = false;
  ORDER.forEach(t => {
    const d = DEFAULTS[t];
    const cur = data.containerSpecs[t];
    if (!cur || typeof cur !== 'object') {
      data.containerSpecs[t] = { type: t, name: d.name, maxTon: d.maxTon, maxCbm: d.maxCbm, lossPct: d.lossPct };
      dirty = true;
      return;
    }
    // 老数据/半成品字段回填
    if (cur.name == null) { cur.name = d.name; dirty = true; }
    ['maxTon', 'maxCbm', 'lossPct'].forEach(k => {
      const v = Number(cur[k]);
      if (!isFinite(v) || cur[k] === null || cur[k] === '') { cur[k] = d[k]; dirty = true; }
    });
    if (cur.type !== t) { cur.type = t; dirty = true; }
  });
  // 清掉不在白名单里的脏键（箱型固定 4 种，不支持自定义新增）
  Object.keys(data.containerSpecs).forEach(k => {
    if (ORDER.indexOf(k) < 0) { delete data.containerSpecs[k]; dirty = true; }
  });
  if (dirty) persist();
}

/** 单个箱型的完整视图（含派生字段 usableCbm） */
function view(t) {
  const cur = data.containerSpecs[t];
  const maxTon = Number(cur.maxTon), maxCbm = Number(cur.maxCbm), lossPct = Number(cur.lossPct);
  return {
    type: t,
    name: cur.name || DEFAULTS[t].name,
    maxTon, maxCbm, lossPct,
    usableCbm: usableCbmOf(maxCbm, lossPct),
    usableTon: maxTon,
    default: Object.assign({}, DEFAULTS[t]) // 前端「恢复默认」用
  };
}

function list() {
  ensure();
  return ORDER.map(view);
}

/** 给推荐算法用的箱型档位：cbm 用「实际可用体积」，ton 用「最大载重量」 */
function tiers() {
  ensure();
  return ORDER.map(t => {
    const v = view(t);
    return { type: t, cbm: v.usableCbm, ton: v.usableTon };
  });
}

function sanitize(body) {
  body = body || {};
  const patch = {};
  Object.keys(LIMITS).forEach(k => {
    if (body[k] === undefined || body[k] === null || body[k] === '') return;
    const n = Number(body[k]);
    const lim = LIMITS[k];
    if (!isFinite(n)) throw httpError(400, 'invalid_spec', { message: lim.label + '必须是数字' });
    if (n < lim.min || n > lim.max) {
      throw httpError(400, 'invalid_spec', { message: lim.label + '需在 ' + lim.min + ' ~ ' + lim.max + ' 之间' });
    }
    patch[k] = k === 'lossPct' ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100;
  });
  if (!Object.keys(patch).length) throw httpError(400, 'invalid_spec', { message: '没有可更新的字段' });
  return patch;
}

function update(type, body) {
  ensure();
  const t = String(type || '').toUpperCase();
  if (ORDER.indexOf(t) < 0) throw httpError(404, 'not_found');
  const patch = sanitize(body);
  Object.assign(data.containerSpecs[t], patch);
  persist();
  return view(t);
}

function reset(type) {
  ensure();
  if (type) {
    const t = String(type).toUpperCase();
    if (ORDER.indexOf(t) < 0) throw httpError(404, 'not_found');
    data.containerSpecs[t] = { type: t, name: DEFAULTS[t].name, maxTon: DEFAULTS[t].maxTon, maxCbm: DEFAULTS[t].maxCbm, lossPct: DEFAULTS[t].lossPct };
  } else {
    ORDER.forEach(t => {
      data.containerSpecs[t] = { type: t, name: DEFAULTS[t].name, maxTon: DEFAULTS[t].maxTon, maxCbm: DEFAULTS[t].maxCbm, lossPct: DEFAULTS[t].lossPct };
    });
  }
  persist();
  return list();
}

module.exports = { ORDER, DEFAULTS, LIMITS, ensure, list, tiers, update, reset, usableCbmOf, view };
