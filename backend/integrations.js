// 集成适配层（第二期）：可插拔外部 API 适配器框架
// 设计原点：舱单/EDI 等需资质的通道不硬刚资质 —— 做成可配置适配器：
//   mode='demo' 走内置演示数据（source:'demo'）；mode='real' 按 endpoint+apiKey 真实调用，
//   超时/异常按 retryMax 退避重试，仍失败则降级到 demo 并标记 degraded，绝不阻塞业务。
// 后续接船公司/舱单供应商只需：在 data.integrations 加一条配置（不改代码）。
const { data, persist, newId } = require('./store');
const notify = require('./notify');
const { httpError, logOp } = notify;

// ================= 工具 =================
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtTs(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
const RATE_UNIT = { '20GP': 'gp20', '40GP': 'gp40', '40HQ': 'hq40', 'LCL': 'wpm' };

// ================= 航运参考数据（P5：公开源真实调用，零 Key 可试接）=================
// 内置演示数据：真实调用失败时降级返回；管理员在「集成中心」配置 endpoint（如 https://api.shippingrates.org）+ 模式 real 即切换真实调用。
const DEMO_PORTS = [
  { code: 'CNSHA', name: '上海', country: '中国', countryCode: 'CN' },
  { code: 'CNNGB', name: '宁波', country: '中国', countryCode: 'CN' },
  { code: 'CNSZN', name: '深圳', country: '中国', countryCode: 'CN' },
  { code: 'CNGGZ', name: '广州', country: '中国', countryCode: 'CN' },
  { code: 'CNCQD', name: '青岛', country: '中国', countryCode: 'CN' },
  { code: 'CNNRT', name: '天津', country: '中国', countryCode: 'CN' },
  { code: 'HKHKG', name: '香港', country: '中国香港', countryCode: 'HK' },
  { code: 'SGSIN', name: '新加坡', country: '新加坡', countryCode: 'SG' },
  { code: 'DEHAM', name: '汉堡', country: '德国', countryCode: 'DE' },
  { code: 'NLRTM', name: '鹿特丹', country: '荷兰', countryCode: 'NL' },
  { code: 'BEANR', name: '安特卫普', country: '比利时', countryCode: 'BE' },
  { code: 'USLAX', name: '洛杉矶', country: '美国', countryCode: 'US' },
  { code: 'USLGB', name: '长滩', country: '美国', countryCode: 'US' },
  { code: 'USNYC', name: '纽约', country: '美国', countryCode: 'US' },
  { code: 'KRPUS', name: '釜山', country: '韩国', countryCode: 'KR' },
  { code: 'JPTYO', name: '东京', country: '日本', countryCode: 'JP' },
  { code: 'AEJEA', name: '杰贝阿里(迪拜)', country: '阿联酋', countryCode: 'AE' },
  { code: 'MYTPP', name: '巴生港', country: '马来西亚', countryCode: 'MY' },
  { code: 'VNSGN', name: '胡志明港', country: '越南', countryCode: 'VN' }
];
const DEMO_CARRIERS = ['MAERSK', 'MSC', 'COSCO', 'CMA-CGM', 'HAPAG-LLOYD', 'EVERGREEN', 'ONE', 'YANG-MING', 'HMM', 'ZIM'];
const DEMO_FX = [
  { code: 'CNY', name: '美元兑人民币', rate: 7.2 },
  { code: 'EUR', name: '美元兑欧元', rate: 0.92 },
  { code: 'JPY', name: '美元兑日元', rate: 150 },
  { code: 'GBP', name: '美元兑英镑', rate: 0.79 },
  { code: 'HKD', name: '美元兑港币', rate: 7.8 }
];

function demoPortReference(p) {
  const action = (p.action || 'lines');
  if (action === 'search') {
    const kw = (p.keyword || '').trim().toLowerCase();
    const list = kw ? DEMO_PORTS.filter(x => x.name.toLowerCase().includes(kw) || x.code.toLowerCase().includes(kw) || (x.country || '').toLowerCase().includes(kw)) : DEMO_PORTS;
    return list.map(x => ({ code: x.code, name: x.name, country: x.country, countryCode: x.countryCode }));
  }
  if (action === 'fx') return DEMO_FX.map(x => ({ code: x.code, name: x.name, rate: x.rate }));
  return DEMO_CARRIERS.map(c => ({ code: c, name: c }));
}

// ================= 汇率取价（fx）=====================
// 【口径 · 全局统一 · 勿改】返回项 rate 的语义 =「1 USD = rate 个目标币种」。
//   例：CNY=7.2 → 1 USD = 7.2 CNY；EUR=0.92 → 1 USD = 0.92 EUR；JPY=150 → 1 USD = 150 JPY。
//   routes-finance.js 的折算依赖这个口径：CNY 项直取为 USD→CNY，其余取倒数（USD→该币）后再乘 USD→CNY。
//   所以任何"1 目标币 = x USD"形状的源都必须先在下面换算到本口径再交给下游。
//
// 【内置公开免费源】设置环境变量 FX_API_URL=<完整 URL> 即启用，汇率自动更新**优先**走它（绕过集成中心）。
//   运维可指向任一免 Key 公开源，例如：
//     https://open.er-api.com/v6/latest/USD          → { result, base_code, rates }
//     https://api.frankfurter.app/latest?from=USD      → { amount, base, date, rates }
//   取价失败不抛错：自动降级到集成中心 port_reference（real→live），再降级到内置演示数据并标 degraded。
const FX_TIMEOUT_MS = 8000;

/** 环境变量 FX_API_URL：内置公开免费汇率源的完整 URL（未配置=空） */
function fxEnvUrl() { return String(process.env.FX_API_URL || '').trim(); }

/** 解析多种返回形状 → { base:'USD', rates:{CCY:rate} }；认不出来返回 null（调用方按 unexpected_shape 降级） */
function parseFxPayload(json) {
  if (!json || typeof json !== 'object') return null;
  const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
  // 兼容 {base,rates} / {rates} / {result,base_code,rates} / {conversion_rates} / {data:{rates}} / {data:{base,rates}}
  const cands = [json, isObj(json.data) ? json.data : null].filter(Boolean);
  for (const c of cands) {
    const rates = isObj(c.rates) ? c.rates : (isObj(c.conversion_rates) ? c.conversion_rates : null);
    if (!rates) continue;
    const base = c.base || c.base_code || c.baseCode || c.from || json.base || json.base_code || 'USD';
    return { base: String(base).toUpperCase(), rates };
  }
  // 裸汇率表：{ "CNY": 7.11, "EUR": 0.9, ... }（键必须是 3 位字母且值为数字）
  const keys = Object.keys(json);
  if (keys.length && keys.every(k => /^[A-Za-z]{3}$/.test(k) && isFinite(Number(json[k])))) {
    return { base: 'USD', rates: json };
  }
  return null;
}

/** 汇率表 → 统一口径条目数组 [{code,name,rate}]（1 USD = rate 个 code）；形状不可用则抛错（由上层降级） */
function fxItems(base, rawRates) {
  const src = {};
  Object.keys(rawRates || {}).forEach(k => {
    const code = String(k).toUpperCase();
    const v = Number(rawRates[k]);
    if (/^[A-Z]{3}$/.test(code) && isFinite(v) && v > 0) src[code] = v;
  });
  const b = String(base || 'USD').toUpperCase();
  let table;
  if (b === 'USD') {
    table = Object.assign({}, src);
  } else {
    // 非 USD 基准：src[X] = 每 1 基准币折合多少 X → 换算成"每 1 USD 折合多少 X"
    const perUsd = src.USD; // 1 基准币 = perUsd USD
    if (!(perUsd > 0)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
    table = {};
    Object.keys(src).forEach(code => { if (code !== 'USD') table[code] = src[code] / perUsd; });
    table[b] = 1 / perUsd; // 原基准币本身也要保留（下游靠 CNY 项取 USD→CNY）
  }
  delete table.USD;
  const items = Object.keys(table).map(code => ({ code, name: code, rate: table[code] }));
  if (!items.length) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
  return items;
}

/** 真实取价：GET url → 多形状解析 → 统一口径条目数组 */
async function fetchFxFromUrl(url, timeoutMs) {
  const resp = await fetchWithTimeout(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } }, timeoutMs || FX_TIMEOUT_MS);
  if (!resp.ok) throw httpError(502, 'fetch_failed', { status: resp.status });
  const json = await resp.json().catch(() => { throw httpError(502, 'fetch_failed', { reason: 'invalid_json' }); });
  const parsed = parseFxPayload(json);
  if (!parsed) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
  return fxItems(parsed.base, parsed.rates);
}

/**
 * 集成配置 → fx 请求 URL：
 *   ① 显式 fxPath 优先（绝对 URL 直接用，相对路径拼在 endpoint 后）；
 *   ② endpoint 本身已带路径（host 之后还有非空路径段）→ 按原样使用；
 *   ③ 否则才追加 '/api/fx'（ShippingRates 风格默认路径）。
 */
function resolveFxUrl(cfg) {
  const base = String(cfg.endpoint || '').replace(/\/+$/, '');
  const fp = String(cfg.fxPath || '').trim();
  if (fp) {
    if (/^https?:\/\//i.test(fp)) return fp;
    return base + (fp.charAt(0) === '/' ? fp : '/' + fp);
  }
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]+(\/.*)?$/i.exec(base);
  if (m && m[1] && String(m[1]).replace(/^\/+|\/+$/g, '') !== '') return base; // endpoint 自带路径 → 原样用
  return base + '/api/fx';
}

/**
 * 汇率取价调度（fx）：优先级 ① 环境变量 FX_API_URL（内置公开免费源）② 集成中心 port_reference 的 real 模式
 * ③ 集成中心 demo 模式（演示数据，标 degraded）。返回结构与 dispatch 一致：
 * {source:'live'|'demo', degraded, provider, data:[{code,name,rate}], elapsedMs, note}。
 */
async function dispatchFx(user) {
  const start = Date.now();
  const envUrl = fxEnvUrl();
  let envNote = '';
  if (envUrl) {
    try {
      const items = await fetchFxFromUrl(envUrl, FX_TIMEOUT_MS);
      const elapsed = Date.now() - start;
      logCall('port_reference', 'fx', 'env', envUrl, true, false, elapsed, '', items.length, user);
      persist();
      return { source: 'live', degraded: false, provider: 'fx_api_url', data: items, elapsedMs: elapsed,
        note: '实时汇率：内置公开源 FX_API_URL' };
    } catch (e) {
      envNote = '（内置公开源 FX_API_URL 取价失败：' + ((e && e.code) || 'fetch_failed') + '）';
      logCall('port_reference', 'fx', 'env', envUrl, false, true, Date.now() - start, (e && e.code) || 'fetch_failed', 0, user);
    }
  }
  const r = await dispatch('port_reference', { action: 'fx', keyword: '' }, user);
  const degraded = !!(r.degraded || r.source !== 'live');
  const note = r.source === 'live'
    ? '实时汇率：集成中心「航运参考数据」（real 模式）'
    : '演示汇率（非实时）：' + envNote + '未接入实时汇率源——请设置环境变量 FX_API_URL，或在集成中心把「航运参考数据」配成 real 模式';
  return Object.assign({}, r, { degraded, note });
}

/**
 * 真实调用（P5 参考数据）：公开源（如 ShippingRates）免费端点零 Key，按 action 路由子路径。
 *   search → GET {endpoint}/api/search?keyword=   → {results:[{port_code,port_name,country,country_code}]}
 *   lines  → GET {endpoint}/api/lines              → {lines:[...]}
 *   fx     → GET resolveFxUrl(cfg)                 → {base,rates:{CCY:rate}}（多形状容错，见 parseFxPayload）
 * 不写死供应商：endpoint 来自 data.integrations.port_reference.endpoint；fx 路径可由 fxPath 显式指定。
 * 任意异常/非预期结构 → 抛错，由 dispatch 捕获降级到 demo。
 */
async function realPortReference(cfg, p) {
  const base = (cfg.endpoint || '').replace(/\/+$/, '');
  const action = (p.action || 'lines');
  let url;
  if (action === 'search') url = base + '/api/search?keyword=' + encodeURIComponent(p.keyword || '');
  else if (action === 'fx') url = resolveFxUrl(cfg);
  else url = base + '/api/lines';
  const resp = await fetchWithTimeout(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } }, cfg.timeoutMs || 8000);
  if (!resp.ok) throw httpError(502, 'fetch_failed', { status: resp.status });
  const json = await resp.json().catch(() => { throw httpError(502, 'fetch_failed', { reason: 'invalid_json' }); });
  if (action === 'search') {
    if (!Array.isArray(json.results)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
    return json.results.map(r => ({ code: r.port_code || '', name: r.port_name || '', country: r.country || '', countryCode: r.country_code || '' }));
  }
  if (action === 'lines') {
    if (!Array.isArray(json.lines)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
    return json.lines.map(l => ({ code: String(l), name: String(l).toUpperCase() }));
  }
  // fx：多形状解析 → 统一口径（1 USD = rate 个目标币种）
  const parsed = parseFxPayload(json);
  if (!parsed) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
  return fxItems(parsed.base, parsed.rates);
}

// ================= Demo 适配器 =================
const CARRIER_POOL = [
  { carrier: 'COSCO', service: 'AEU1' }, { carrier: 'MAERSK', service: 'AE5' },
  { carrier: 'MSC', service: 'SILK' }, { carrier: 'EVERGREEN', service: 'CEM' },
  { carrier: 'OOCL', service: 'LL1' }, { carrier: 'HPL', service: 'CGX' }
];

function demoFreightRates(p) {
  const origin = (p.origin || '上海').trim();
  const dest = (p.destPort || '').trim();
  const ct = p.containerType || '40HQ';
  const unit = RATE_UNIT[ct] || 'hq40';
  const seed = hashStr(origin + '|' + dest + '|' + ct);
  const count = 3 + (seed % 3); // 3–5 家
  const base = 1800 + (seed % 1400); // 基础价基准
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = CARRIER_POOL[(seed + i * 7) % CARRIER_POOL.length];
    const jitter = ((seed >> (i * 3)) % 400) - 120; // 同输入稳定
    const price = base + jitter + i * 60;
    out.push({
      carrier: c.carrier, service: c.service,
      cut: '每周' + ['一', '二', '三', '四', '五'][(seed + i) % 5] + '截',
      vgm: '截 VGM ' + ['周三', '周四', '周五'][(seed + i) % 3],
      transitDays: 28 + ((seed + i * 5) % 18),
      gp20: unit === 'gp20' ? price : (unit === 'wpm' ? null : Math.round(price * 0.62)),
      gp40: unit === 'gp40' ? price : null,
      hq40: unit === 'hq40' ? price : null,
      wpm: unit === 'wpm' ? Math.round(price / 25) : null,
      currency: 'USD'
    });
  }
  // 去掉 null 字段，保持干净
  out.forEach(r => { ['gp20', 'gp40', 'hq40', 'wpm'].forEach(k => { if (r[k] == null) delete r[k]; }); });
  return out;
}

const BOX_NODES = ['提箱', '进场', '装船', '离港', '到达', '还空'];
function demoPortBox(p) {
  const cntr = (p.cntrNo || '').trim();
  const seed = hashStr((p.port || '') + '|' + (p.vessel || '') + '|' + cntr);
  const doneCount = 1 + (seed % 4); // 1–4 个已完成
  const now = Date.now();
  const day = 86400000;
  const nodes = BOX_NODES.map((node, i) => {
    const t = now - (BOX_NODES.length - i) * day - ((seed >> i) % day);
    if (i < doneCount) return { node, time: fmtTs(t), statusLight: 'green', desc: '已完成' };
    if (i === doneCount) return { node, time: fmtTs(now), statusLight: 'yellow', desc: '进行中' };
    return { node, time: '—', statusLight: 'gray', desc: '待处理' };
  });
  // demo 也填 vgm/bl 占位，便于前端展示
  return nodes;
}

// 运价真实响应归一化（provider 感知的可插拔解析点）：把供应商 rates 项规范成统一字段。
// 接新运价源（如 ShippingRates 付费 /api/rates）只需在此按源形状补充映射，无需改路由。
function normalizeFreightRates(rows, params) {
  return (rows || []).map(r => {
    const o = { carrier: r.carrier || '', service: r.service || '', currency: r.currency || 'USD' };
    ['gp20', 'gp40', 'hq40', 'wpm'].forEach(k => { o[k] = (r[k] != null ? Number(r[k]) : null); });
    if (r.transitDays != null) o.transitDays = Number(r.transitDays);
    if (r.cut) o.cut = r.cut;
    if (r.vgm) o.vgm = r.vgm;
    return o;
  });
}

/* ==========================================================================
 * 上海国际贸易「单一窗口」适配器（2026-06 起供应链服务专区开放标准 API）
 * --------------------------------------------------------------------------
 * 这条适配器和其它适配器的关键差别：它带 noDemo = true。
 *
 * 箱态、放行、查验这类「状态型」数据，一旦拿不到真数据就返回空并明确标注
 * unconfigured，绝不用演示数据顶上。原因很实在：运价是参考值，编一个最多报价偏；
 * 箱态是事实，编一个会让货代照着假状态去安排车和报关，错了是真金白银的损失。
 * 宁可让界面显示「未接入」，也不让用户以为系统知道。
 *
 * 另一条必须写进代码的边界：港航纵横（hb56）明确禁止技术手段抓取，有权封 IP
 * 并追究法律责任。任何「爬 hb56 拿箱态」的方案都要否掉，这不是保守，是合规。
 * ========================================================================== */

/** 明确禁止接入的数据源清单（避免后续有人重新提出这些方案） */
const SOURCE_POLICY = [
  {
    source: '港航纵横 hb56',
    verdict: '禁止',
    reason: '其服务条款明确禁止以技术手段抓取数据，并保留查封 IP 与追究法律责任的权利。',
    alternative: '改用上海国际贸易单一窗口官方 API，或走 Pulse 众包情报路线。'
  },
  {
    source: '码头/船司官网页面抓取',
    verdict: '不建议',
    reason: '页面结构无契约，随时变更；且多数站点同样在条款中限制自动化访问。',
    alternative: '优先单一窗口 API；舱位与运价另走有合同的付费数据源。'
  }
];

/** 单一窗口可查的状态类目（与 pulse 情报互补：一个是官方事实，一个是现场众包） */
const SINGLE_WINDOW_ACTIONS = {
  container_status: { name: '集装箱状态', desc: '进港/落箱/装船/离港等节点状态' },
  customs_release: { name: '海关放行', desc: '报关单放行状态与放行时间' },
  inspection: { name: '查验通知', desc: '是否被布控查验、查验类型与地点' },
  manifest: { name: '舱单回执', desc: '舱单申报回执与异常' }
};

function normalizeSingleWindow(rows, params) {
  return (rows || []).map(r => ({
    key: r.key || r.containerNo || r.blNo || r.declNo || '',
    node: r.node || r.status || '',
    nodeName: r.nodeName || r.statusName || '',
    at: r.at || r.time || r.operateTime || '',
    place: r.place || r.location || '',
    source: 'single-window',
    rawHash: hashStr(JSON.stringify(r))
  }));
}

async function realSingleWindow(cfg, p) {
  const base = (cfg.endpoint || '').replace(/\/+$/, '');
  const action = String(p.action || 'container_status');
  if (!SINGLE_WINDOW_ACTIONS[action]) throw httpError(400, 'bad_action');
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
  // 单一窗口的企业接入一般需要 appId/appSecret + 业务报文签名。这里把签名留给
  // 上层（endpoint 指向自有的签名网关），本模块不做签名实现——签名算法与证书
  // 绑定，写在通用适配层里既不安全也不可维护。
  if (cfg.appId) headers['X-App-Id'] = String(cfg.appId);
  const qs = new URLSearchParams(Object.assign({ action }, p.params || {}, {
    containerNo: p.containerNo || '', blNo: p.blNo || '', declNo: p.declNo || ''
  })).toString();
  const url = base + '/api/status?' + qs;
  const resp = await fetchWithTimeout(url, { method: 'GET', headers }, cfg.timeoutMs || 8000);
  if (!resp.ok) throw httpError(502, 'fetch_failed', { status: resp.status });
  const json = await resp.json().catch(() => { throw httpError(502, 'fetch_failed', { reason: 'invalid_json' }); });
  const arr = Array.isArray(json) ? json : (json.items || json.data || json.results);
  if (!Array.isArray(arr)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
  return arr;
}

/** 未接入时的「空实现」——返回空数组，配合 noDemo 让调用方明确看到未接入 */
function unconfiguredDemo() { return []; }

// 适配器注册表：key -> {category, demo(params), [real(cfg,params)], [normalize(rows,params)]}（real/normalize 可选，缺省走通用 callReal）
// noDemo=true：拿不到真数据就返回 unconfigured，不用演示数据顶替（状态型数据的硬性要求）
const ADAPTERS = {
  freight_rates: { category: 'freight', demo: demoFreightRates, normalize: normalizeFreightRates },
  port_box_data: { category: 'track', demo: demoPortBox },
  port_reference: { category: 'reference', demo: demoPortReference, real: realPortReference },
  single_window: {
    category: 'status',
    noDemo: true,
    unconfiguredNote: '未接入上海国际贸易单一窗口。箱态/放行/查验属状态型数据，本系统拒绝用演示数据顶替——请在集成中心配置 endpoint 与 apiKey 后使用。',
    demo: unconfiguredDemo,
    real: realSingleWindow,
    normalize: normalizeSingleWindow
  }
};

// ================= 短信适配器（第五期，site-spec-v5-accounts-delta §2）=================
// 与其它适配器同一模式：配置齐全 → real（腾讯云短信）；任一缺失 → demo（写日志 + 可选 devCode）。
// 走 env 而非 data.integrations：短信是账户体系的鉴权通道，不应由后台界面改配置。
const https = require('https');
const crypto = require('crypto');

const SMS_CFG = {
  secretId: String(process.env.TENCENT_SMS_SECRET_ID || '').trim(),
  secretKey: String(process.env.TENCENT_SMS_SECRET_KEY || '').trim(),
  sdkAppId: String(process.env.TENCENT_SMS_SDK_APP_ID || '').trim(),
  // 签名必须 trim：腾讯云要求与审核通过的签名逐字节一致。
  // .env 里手写时很容易留下行尾空格（或复制带入的不可见字符），
  // 带空格的签名会被判 FailedOperation.SignatureIncorrectOrUnapproved，
  // 而报错文案只说「签名未审核」，极难联想到是空格 —— 实测确认（2026-12-08）。
  // 顺带剥掉误填的方括号：腾讯云要求签名不含【】（那是短信里展示时的包裹符）。
  sign: String(process.env.TENCENT_SMS_SIGN || '').trim().replace(/^[【\[\s]+|[】\]\s]+$/g, ''),
  templateId: String(process.env.TENCENT_SMS_TEMPLATE_ID || '').trim()
};
/** 五项 env 全部非空才进 real；任一缺失 → demo（§2.2） */
function smsMode() {
  const need = [SMS_CFG.secretId, SMS_CFG.secretKey, SMS_CFG.sdkAppId, SMS_CFG.sign, SMS_CFG.templateId];
  return need.every(v => String(v).trim() !== '') ? 'real' : 'demo';
}
const SMS_HOST = 'sms.tencentcloudapi.com';
const SMS_SERVICE = 'sms';
const SMS_ACTION = 'SendSms';
const SMS_VERSION = '2021-01-11';
const SMS_REGION = 'ap-guangzhou';

/** 腾讯云 TC3-HMAC-SHA256 签名（node 内置 crypto 手写，零新依赖） */
function tc3Sign(secretId, secretKey, payload, timestamp) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10); // UTC 日期，如 2026-10-17
  const credentialScope = date + '/' + SMS_SERVICE + '/tc3_request';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = [
    'POST', '/', '',
    'content-type:application/json',
    'host:' + SMS_HOST, '',
    signedHeaders,
    crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
  ].join('\n');
  const stringToSign = [
    'TC3-HMAC-SHA256', String(timestamp), credentialScope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')
  ].join('\n');
  const kDate = crypto.createHmac('sha256', 'TC3' + secretKey).update(date).digest();
  const kService = crypto.createHmac('sha256', kDate).update(SMS_SERVICE).digest();
  const kSigning = crypto.createHmac('sha256', kService).update('tc3_request').digest();
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + credentialScope
    + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
}

/** 真实发送（TC3 公共部分）：templateId / TemplateParamSet 由调用方给出；HTTP!=200 或 Response.Error → 抛错（由端点转 502 sms_send_failed） */
function tencentSendSmsRaw(phone, templateId, templateParamSet) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      PhoneNumberSet: ['+86' + phone],
      SmsSdkAppId: SMS_CFG.sdkAppId,
      SignName: SMS_CFG.sign,
      TemplateId: templateId,
      TemplateParamSet: templateParamSet
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = {
      'Content-Type': 'application/json',
      // 必须显式 Content-Length：缺省会走 chunked 编码，腾讯云 API 挂起不回包 → 8s 超时（实测确认）
      'Content-Length': Buffer.byteLength(payload),
      Host: SMS_HOST,
      Authorization: tc3Sign(SMS_CFG.secretId, SMS_CFG.secretKey, payload, timestamp),
      'X-TC-Action': SMS_ACTION,
      'X-TC-Version': SMS_VERSION,
      'X-TC-Region': SMS_REGION,
      'X-TC-Timestamp': String(timestamp)
    };
    const req = https.request({ host: SMS_HOST, path: '/', method: 'POST', headers }, res => {
      let body = '';
      res.on('data', d => (body += d));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
        if (res.statusCode !== 200) return reject(httpError(502, 'sms_send_failed', { status: res.statusCode }));
        if (json && json.Response && json.Response.Error)
          return reject(httpError(502, 'sms_send_failed', { reason: json.Response.Error.Code || 'upstream_error' }));
        // 关键：腾讯云的「发送级失败」不在 Response.Error 里，而在 SendStatusSet[0].Code。
        // 签名不匹配/模板不匹配/手机号黑名单等都会走这条路：HTTP 200、无 Error，但短信没发出去。
        // 此前只看 Response.Error，导致这类失败被当成成功返回 {ok:true}，前端显示已发送、用户干等。
        const st = json && json.Response && Array.isArray(json.Response.SendStatusSet)
          ? json.Response.SendStatusSet[0] : null;
        if (st && st.Code && String(st.Code).toUpperCase() !== 'OK') {
          return reject(httpError(502, 'sms_send_failed', {
            reason: String(st.Code),
            detail: String(st.Message || '')
          }));
        }
        if (!st) return reject(httpError(502, 'sms_send_failed', { reason: 'no_send_status' }));
        resolve(json.Response);
      });
    });
    req.setTimeout(8000, () => { req.destroy(new Error('sms timeout')); });
    req.on('error', e => reject(httpError(502, 'sms_send_failed', { reason: e.message })));
    req.write(payload);
    req.end();
  });
}

/** 验证码短信：模板 = TENCENT_SMS_TEMPLATE_ID，参数 = 验证码（P5 账户体系，勿改语义） */
function tencentSendSms(phone, code) {
  return tencentSendSmsRaw(phone, SMS_CFG.templateId, [String(code)]);
}

// ================= 短信适配器：通用通知短信（通知中心 SMS 通道）=================
// 与验证码同一 TC3 通道、同一签名/SDKAppId，但用独立模板：
//   TENCENT_SMS_NOTIFY_TEMPLATE_ID —— 「通用通知」模板（单个参数 = 通知文本）。
// 该 env 未配置 → 通知短信视为不可用：demo 分支只记日志不真发，绝不抛错阻断主流程。
const SMS_NOTICE_MAX_LEN = 500; // 模板参数长度护栏：短信正文不宜过长，超长截断

/** 通知短信模式判定：验证码五项 env + 通知模板 ID 全部非空才进 real；任一缺失 → demo */
function smsNoticeMode() {
  const need = [SMS_CFG.secretId, SMS_CFG.secretKey, SMS_CFG.sdkAppId, SMS_CFG.sign,
    process.env.TENCENT_SMS_NOTIFY_TEMPLATE_ID || ''];
  return need.every(v => String(v).trim() !== '') ? 'real' : 'demo';
}

/** 通知短信真实发送：模板 = TENCENT_SMS_NOTIFY_TEMPLATE_ID，参数 = 渲染后的通知文本 */
function tencentSendSmsNotice(phone, text) {
  const t = String(text == null ? '' : text).slice(0, SMS_NOTICE_MAX_LEN);
  return tencentSendSmsRaw(phone, process.env.TENCENT_SMS_NOTIFY_TEMPLATE_ID, [t]);
}

/**
 * 短信适配器（§2.1）：
 *   send(phone, code, purpose) → {ok:true, devCode?}
 *   real：调腾讯云；失败抛错。
 *   demo：验证码写 server.log（不落库、不返回响应体，除非 ALLOW_DEV_SMS_CODE=1）——便于本地联调全流程。
 *   【2026-11-26 AJ-1】demo 日志一律脱敏：验证码只留后 2 位、手机号掩码、通知正文剔除分享码/入口 URL。
 *   完整验证码绝不写日志——server.log 可读即等于任何人可拿码登录注册/登录/认证链路。
 */
// 与 notify.js 的 maskPhone 同口径：只留前 3 后 4；短串一律全掩。
function maskPhoneForLog(phone) {
  const s = String(phone == null ? '' : phone);
  return s.length <= 7 ? '****' : (s.slice(0, 3) + '****' + s.slice(-4));
}
// 验证码只留后 2 位：运维仍可凭「尾号 + purpose + 时间」核对发码链路，但拿不到可用码。
function maskSmsCodeForLog(code) {
  const s = String(code == null ? '' : code);
  if (!s) return '(空)';
  return '*'.repeat(Math.max(0, s.length - 2)) + s.slice(-2);
}
// 通知短信的日志预览：剔除入口 URL 与分享码（routes-multirole.js 会把 shareCode 拼进正文，
// 旧实现 preview 取前 60 字符，短项目名时分享码直接落进日志 = 免登录入口泄露）。
function redactNoticeForLog(text) {
  return String(text == null ? '' : text)
    .replace(/https?:\/\/\S+/gi, '[入口已省略]')
    .replace(/(分享码|验证码|code)\s*[:：]?\s*[A-Za-z0-9_-]{4,}/gi, '$1[已省略]');
}
const smsAdapter = {
  mode: smsMode(),
  async send(phone, code, purpose) {
    if (smsMode() === 'real') {
      await tencentSendSms(phone, code);
      return { ok: true };
    }
    // demo 模式：**短信根本没有发出去**。
    // 此前这里返回 {ok:true} 与真实发送完全一致，上层无从区分——
    // 结果是「前端显示发送成功，用户永远收不到码，只能干等」。
    // 腾讯云五项 env（SECRET_ID / SECRET_KEY / SDK_APP_ID / SIGN / TEMPLATE_ID）只要缺一项就会走到这里，
    // 配置时漏配一个是很常见的失误，而这类静默失败极难排查：日志里只有一句"走演示模式"。
    // 所以改为：① 用 warn 而非 log；② 把后果直接写进日志；③ 返回体带 demo:true 让上层可区分。
    // 注意：保持 '[sms:demo] 验证码 …' 这个既有前缀不变——运维排查（以及 tests/test-accounts.js）
    // 依赖它识别「当前处于 demo 发码态」。AJ-1 起日志里只有尾 2 位 + 掩码号码，捞不到可用验证码；
    // 警示语一律放在后面，不要插进前缀里。
    console.warn('[sms:demo] 验证码 ' + maskSmsCodeForLog(code) + ' → ' + maskPhoneForLog(phone)
      + '（purpose=' + purpose + '）｜**短信未真实发送**：腾讯云五项 env 未配齐，当前是演示模式，'
      + '用户收不到任何短信但接口仍返回成功。'
      + '生产环境请检查 TENCENT_SMS_SECRET_ID / SECRET_KEY / SDK_APP_ID / SIGN / TEMPLATE_ID 五项是否都已设置。');
    return { ok: true, demo: true, devCode: String(code) };
  },
  /**
   * 通用通知短信（通知中心 SMS 通道调用）：
   *   real：调腾讯云 TC3（TENCENT_SMS_NOTIFY_TEMPLATE_ID 单参数模板）；失败抛错由调用方降级。
   *   demo：只记日志不真发（模板 env 未配置即不可用），返回 {ok:true, demo:true}。
   */
  async sendNotice(phone, text) {
    if (smsNoticeMode() === 'real') {
      await tencentSendSmsNotice(phone, text);
      return { ok: true };
    }
    const preview = redactNoticeForLog(text).replace(/\s+/g, ' ').slice(0, 60);
    console.log('[sms:demo] 通知短信 → ' + maskPhoneForLog(phone) + '（TENCENT_SMS_NOTIFY_TEMPLATE_ID 未配置，不实际发送）：' + preview);
    return { ok: true, demo: true };
  }
};

// ================= 调度（超时/重试/降级） =================
async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({ signal: ctrl.signal }, opts));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 真实调用：POST/GET endpoint，带上 apiKey。不同适配器期望响应字段不同：
 *   freight_rates → {rates:[...]}；port_box_data → {nodes:[...]}
 * 解析失败或请求异常 → 抛错，由 dispatch 捕获后降级。
 */
async function callReal(cfg, params) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
  const url = (cfg.endpoint || '').replace(/\/+$/, '');
  const category = (ADAPTERS[cfg.key] || {}).category;
  let resp;
  if (category === 'track') {
    const q = new URLSearchParams({
      cntrNo: params.cntrNo || '', vessel: params.vessel || '',
      voyage: params.voyage || '', blNo: params.blNo || '', key: cfg.apiKey || ''
    }).toString();
    resp = await fetchWithTimeout(url + (url.includes('?') ? '&' : '?') + q, { method: 'GET', headers }, cfg.timeoutMs || 8000);
  } else {
    resp = await fetchWithTimeout(url + '/rates', {
      method: 'POST', headers,
      body: JSON.stringify(Object.assign({}, params, { apiKey: cfg.apiKey || '' }))
    }, cfg.timeoutMs || 8000);
  }
  if (!resp.ok) throw httpError(502, 'fetch_failed', { status: resp.status });
  const json = await resp.json().catch(() => { throw httpError(502, 'fetch_failed', { reason: 'invalid_json' }); });
  const data = category === 'track' ? json.nodes : json.rates;
  if (!Array.isArray(data)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
  return data;
}

/**
 * 统一调度入口：返回 {source:'live'|'demo', degraded, data:[], provider, elapsedMs}
 */
async function dispatch(key, params, user) {
  const cfg = data.integrations[key];
  if (!cfg) throw httpError(404, 'key_not_found');
  const adapter = ADAPTERS[key];
  if (!adapter) throw httpError(404, 'key_not_found');
  const start = Date.now();
  const mode = cfg.mode === 'real' && cfg.endpoint ? 'real' : 'demo';
  let source = 'demo', degraded = false, provider = 'builtin-demo', outData = [], url = '', note = '';

  /* noDemo 适配器（状态型数据）：拿不到真数据就直接报 unconfigured，不降级到演示数据。
     这不是偷懒——箱态/放行编一个，货代就会照着假状态派车报关，损失是真金白银。 */
  if (adapter.noDemo && mode !== 'real') {
    const elapsed = Date.now() - start;
    logCall(key, 'query', mode, '', false, false, elapsed, 'unconfigured', 0, user);
    persist();
    return { source: 'unconfigured', degraded: false, data: [], provider: 'unconfigured', elapsedMs: elapsed,
      note: adapter.unconfiguredNote || '未接入外部数据源，且不提供演示数据。' };
  }

  try {
  if (mode === 'real') {
    let attempt = 0, lastErr = null;
    while (attempt <= (cfg.retryMax || 0)) {
      try {
        if (!adapter.real) url = (cfg.endpoint || '').replace(/\/+$/, '') + (adapter.category === 'track' ? '' : '/rates');
        outData = adapter.real ? await adapter.real(cfg, params) : await callReal(cfg, params);
        if (adapter.normalize) outData = adapter.normalize(outData, params) || outData;
        if (!Array.isArray(outData)) throw httpError(502, 'fetch_failed', { reason: 'unexpected_shape' });
        source = 'live'; provider = key; break;
      } catch (e) {
        lastErr = e; attempt++;
        if (attempt <= (cfg.retryMax || 0)) await new Promise(r => setTimeout(r, 1000 * attempt));
      }
    }
    if (source !== 'live') { // 降级
      degraded = true; source = 'demo'; provider = 'builtin-demo(fallback)';
      // noDemo 适配器连失败降级也不允许：失败即无数据，不能拿演示数据冒充状态
      outData = adapter.noDemo ? [] : adapter.demo(params);
      if (adapter.noDemo) { source = 'unavailable'; provider = 'unavailable'; note = adapter.unconfiguredNote || '外部数据源不可用，且不提供演示数据。'; }
    }
  } else {
    outData = adapter.demo(params);
  }
  } catch (e) {
    degraded = true; source = 'demo'; outData = adapter.demo(params); provider = 'builtin-demo(fallback)';
  }
  const elapsedMs = Date.now() - start;
  // 写调用日志（不阻塞）
  logCall(key, 'query', mode, url, source === 'live', degraded, elapsedMs, degraded ? 'degraded_to_demo' : '', outData.length, user);
  persist();
  return { source, degraded, data: outData, provider, elapsedMs, note };
}

function logCall(key, action, mode, url, success, degraded, durationMs, error, sampleCount, user) {
  if (!data.integrationLogs) data.integrationLogs = {};
  const id = newId('ilg');
  data.integrationLogs[id] = {
    id, key, action, mode, url: url || '', success: !!success, degraded: !!degraded,
    durationMs: durationMs || 0, error: error || '', sampleCount: sampleCount || 0,
    at: Date.now(), createdBy: (user && user.id) || ''
  };
  const logs = Object.values(data.integrationLogs);
  if (logs.length > 5000) {
    logs.sort((a, b) => a.at - b.at);
    const excess = logs.length - 5000;
    for (let i = 0; i < excess; i++) delete data.integrationLogs[logs[i].id];
  }
}

// ================= 种子配置 =================
function ensureIntegrations() {
  if (!data.integrations) data.integrations = {};
  const now = Date.now();
  const seed = [
    { key: 'freight_rates', name: '实时运价', desc: '对接船司/订舱平台获取航线参考运价，用于订舱步骤与报价生成', category: 'freight', mode: 'demo' },
    { key: 'port_box_data', name: '港区箱数据', desc: '按船名/航次/箱号查询集装箱港区动态，可一键引入订单', category: 'track', mode: 'demo' },
    { key: 'port_reference', name: '航运参考数据', desc: '港口模糊查/船司清单/汇率，对接公开源（如 ShippingRates）真实调用；默认演示数据，配置 endpoint 后实时', category: 'reference', mode: 'demo' },
    // 状态型数据：未接入时返回 unconfigured，绝不用演示数据顶替（见 ADAPTERS.single_window 注释）。
    // 官方渠道（2026-06 起供应链服务专区开放标准 API）优先于任何抓取方案。
    { key: 'single_window', name: '上海国际贸易单一窗口', desc: '箱态/海关放行/查验通知/舱单回执的官方数据。未接入时明确报未接入，不返回演示数据；禁止改用港航纵横抓取（其条款禁止技术手段抓取并保留追责权利）', category: 'status', mode: 'demo' }
  ];
  let changed = false;
  seed.forEach(s => {
    if (!data.integrations[s.key]) {
      data.integrations[s.key] = Object.assign({
        enabled: true, endpoint: '', apiKey: '', timeoutMs: 8000, retryMax: 2,
        lastTestAt: 0, lastTestOk: null, lastError: '', createdAt: now, updatedAt: now
      }, s);
      changed = true;
    }
  });
  // 条数改成动态统计：写死数字会在加新适配器后变成假日志（曾经就是写死的 3）
  if (changed) { persist(); console.log('[seed] 已写入 ' + Object.keys(data.integrations).length + ' 条集成适配器配置'); }
}

// ===== 启动自检：短信配置缺失要在部署时就喊出来，而不是等用户报「收不到验证码」=====
// 为什么单独加这一段：demo 模式与真实发送返回同样的 {ok:true}（已在上文改为带 demo 标记，
// 但上层业务代码未必去看），光靠运行时日志仍然要等到「有用户来注册」才会暴露。
// 生产环境一旦跑起来就该立刻知道，否则故障现象是「所有人都登录不了，而系统说发送成功」。
// 本地开发同样是 demo 模式，所以只在 NODE_ENV=production 时告警，避免天天刷屏让人麻木。
function smsStartupCheck() {
  try {
    if (String(process.env.NODE_ENV || '').toLowerCase() !== 'production') return;
    if (smsMode() === 'real') return;
    const missing = [];
    if (!SMS_CFG.secretId) missing.push('TENCENT_SMS_SECRET_ID');
    if (!SMS_CFG.secretKey) missing.push('TENCENT_SMS_SECRET_KEY');
    if (!SMS_CFG.sdkAppId) missing.push('TENCENT_SMS_SDK_APP_ID');
    if (!SMS_CFG.sign) missing.push('TENCENT_SMS_SIGN');
    if (!SMS_CFG.templateId) missing.push('TENCENT_SMS_TEMPLATE_ID');
    console.warn('\n' + '='.repeat(72));
    console.warn('[sms] 生产环境告警：短信处于**演示模式**，验证码不会真实发送！');
    console.warn('[sms] 用户点击「获取验证码」后接口会返回成功，但手机收不到任何短信，');
    console.warn('[sms] 表现为「所有人都无法登录／注册」，且从前端看不出异常。');
    console.warn('[sms] 缺失的环境变量：' + (missing.length ? missing.join('、') : '（未知，请核对）'));
    console.warn('[sms] 补齐后重启即可生效；确认无误可忽略本告警。');
    console.warn('='.repeat(72) + '\n');
  } catch (e) { /* 自检绝不能影响启动 */ }
}
smsStartupCheck();

module.exports = {
  ADAPTERS, dispatch, ensureIntegrations, logCall, sms: smsAdapter, smsMode, smsNoticeMode,
  smsStartupCheck, maskPhoneForLog,   // 供路由层在发送失败时打脱敏日志
  // 汇率取价（fx）：dispatchFx 走"FX_API_URL → 集成中心 real → demo"三级优先级；
  // parseFxPayload / fxItems / resolveFxUrl / fetchFxFromUrl 供单测与其它调用方复用。
  dispatchFx, parseFxPayload, fxItems, resolveFxUrl, fetchFxFromUrl, fxEnvUrl,
  // 数据源合规边界：写在代码里而不是只在文档里，避免后续有人重新提出被否掉的方案
  SOURCE_POLICY, SINGLE_WINDOW_ACTIONS
};
