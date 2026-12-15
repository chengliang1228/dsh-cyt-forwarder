'use strict';
/**
 * 拖车费估算：按「货物所在地 → 起运港」真实距离 × 单价/km。
 * 距离来源优先级：手动传入 manualKm > 高德地图真实驾车距离 > 港口坐标表兜底。
 * 无任何真实来源时抛 trucking_no_distance（前端提示人工填写），绝不返回虚构距离。
 */
const httpError = (code, msg) => Object.assign(new Error(msg || code), { status: code, code });

const _rate = Number(process.env.TRUCK_RATE_PER_KM || 8);
if (!Number.isFinite(_rate) || _rate <= 0) {
  throw new Error('TRUCK_RATE_PER_KM 必须是大于 0 的有限数字，当前值：' + JSON.stringify(process.env.TRUCK_RATE_PER_KM));
}
const TRUCK_RATE_PER_KM = _rate; // 默认 8 元/km，可在 .env 覆盖；无效配置直接阻止启动，避免算出负费/空费
const AMAP_KEY = process.env.AMAP_KEY || '';

// 常见中国港口经纬度（公开地理数据，非业务虚构），用于无 key 时做坐标兜底
const PORT_COORDS = {
  '上海': '121.4737,31.2304', '上海港': '121.4737,31.2304', '港口': '122.0653,30.6256', '港口': '122.0653,30.6256',
  '宁波': '121.5500,29.8750', '宁波舟山': '121.5500,29.8750', '舟山': '122.2072,29.9850',
  '深圳': '114.0579,22.5431', '盐田': '114.2710,22.5900', '蛇口': '113.9060,22.4850',
  '广州': '113.2644,23.1291', '南沙': '113.6000,22.7500',
  '青岛': '120.3826,36.0671', '天津': '117.1902,39.1256', '北京': '116.4074,39.9042',
  '厦门': '118.0894,24.4798', '大连': '121.6186,38.9140', '连云港': '119.2216,34.5967',
  '福州': '119.2965,26.0745', '泉州': '118.5890,24.9080', '香港': '114.1694,22.3193'
};

function isCoord(s) { return /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(s); }

async function amapGeocode(text) {
  if (!AMAP_KEY) return null;
  if (isCoord(text)) return text.trim();
  try {
    const url = 'https://restapi.amap.com/v3/geocode/geo?key=' + encodeURIComponent(AMAP_KEY)
      + '&address=' + encodeURIComponent(text) + '&city=';
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch(url, { signal: ctrl.signal }); clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    if (j.status === '1' && Array.isArray(j.geocodes) && j.geocodes[0]) return j.geocodes[0].location;
    return null;
  } catch (e) { return null; }
}

async function amapDistanceKm(coordFrom, coordTo) {
  const url = 'https://restapi.amap.com/v3/distance?key=' + encodeURIComponent(AMAP_KEY)
    + '&origins=' + encodeURIComponent(coordFrom) + '&destination=' + encodeURIComponent(coordTo) + '&type=1';
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 5000);
  const r = await fetch(url, { signal: ctrl.signal }); clearTimeout(t);
  if (!r.ok) throw httpError(502, 'amap_distance_failed');
  const j = await r.json();
  if (j.status !== '1' || !Array.isArray(j.results) || !j.results[0]) throw httpError(502, 'amap_distance_empty');
  const meters = Number(j.results[0].distance);
  if (!meters || meters <= 0) throw httpError(502, 'amap_distance_zero');
  return meters / 1000;
}

/**
 * @param {{origin?:string, port?:string, manualKm?:number}} arg
 * @returns {Promise<{distanceKm:number,provider:string,ratePerKm:number,fee:number,currency:string,originCoord?:string,destCoord?:string}>}
 */
async function estimateTrucking(arg) {
  arg = arg || {};
  let distanceKm = 0, provider = 'manual', originCoord = null, destCoord = null;
  const manualProvided = !(arg.manualKm === undefined || arg.manualKm === null || (typeof arg.manualKm === 'string' && arg.manualKm.trim() === ''));
  if (manualProvided) {
    if ((typeof arg.manualKm !== 'number' && typeof arg.manualKm !== 'string') || typeof arg.manualKm === 'boolean') {
      throw httpError(422, 'invalid_trucking_distance');
    }
    const mk = Number(arg.manualKm);
    if (!Number.isFinite(mk) || mk <= 0) throw httpError(422, 'invalid_trucking_distance');
    distanceKm = mk; provider = 'manual';
  } else {
    originCoord = await amapGeocode(arg.origin || '');
    destCoord = PORT_COORDS[arg.port] || await amapGeocode(arg.port || '');
    if (AMAP_KEY && originCoord && destCoord) {
      distanceKm = await amapDistanceKm(originCoord, destCoord); provider = 'amap';
    } else {
      throw httpError(422, 'trucking_no_distance'); // 无真实距离来源，前端应提示人工填写
    }
  }
  const fee = Math.round(distanceKm * TRUCK_RATE_PER_KM);
  if (!Number.isFinite(fee) || fee < 0) throw httpError(422, 'invalid_trucking_fee');
  return {
    distanceKm: Math.round(distanceKm * 10) / 10,
    provider, ratePerKm: TRUCK_RATE_PER_KM, fee, currency: 'CNY',
    originCoord, destCoord
  };
}

module.exports = { estimateTrucking, PORT_COORDS, TRUCK_RATE_PER_KM };
