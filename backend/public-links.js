'use strict';
/**
 * 外部交易深链配置 —— 询价费用卡「一键下单」的权威配置源。
 *
 * 设计原则（务必保持）：
 *  1. 纯数据 + 纯函数：不读文件、不发请求、不依赖 process.env，require 即用、单测可直测。
 *  2. 只给「能真正下单交易」的平台（船东电商 / 订舱订车报关投保平台）——那里的价是真实
 *     可成交价，且后续订舱/订拖车/报关/投保就在该平台完成。**不给只能查参考价的资讯站**
 *     （运费查询网 yunfeichaxun、搜运费 souyunfei 之类已被用户明确否定）。
 *  3. 不臆造数值：本模块只产出链接，不产出任何费用金额。
 *  4. 防注入：base URL 取自本表白名单，ctx 里的值一律 encodeURIComponent 后才拼进查询串。
 *
 * 前端 backend/public/admin/index.html 内联了一份同名镜像（PUBLIC_LINKS / buildPublicLink），
 * 因为单文件 SPA 的费用区是同步 render，内联可避免首帧无链接的竞态。改配置请两处同步。
 */

const LINKS = {
  // 订舱：船东电商 / 在线订舱平台，价格实时可成交、下单即出 SO
  ocean: [
    { name: '中远海运 SynconHub', url: 'https://synconhub.coscoshipping.com', note: '船东电商·实时报价+即时订舱+拖车+报关' },
    { name: '马士基 Maersk', url: 'https://www.maersk.com', note: '官网在线订舱·Spot 锁价' },
    { name: '搜航网', url: 'https://www.sofreight.com', note: '在线比价+订舱' },
    { name: '维运网', url: 'https://www.weiyun001.com', note: '船期+订舱+拖车资源' },
    { name: '运去哪', url: 'https://www.yqn.com', note: '海运整箱在线查价订舱' }
  ],

  // 订拖车：能在线下单的集装箱拖车交易平台，下单价即真实成本
  truck: [
    { name: '拖车易·交易平台', url: 'https://www.tuochee.com/home/transactionplatform', note: '货主自主定价·线上下单·司机抢单' },
    { name: '运去哪·拖车', url: 'https://www.yqn.com', note: '拖车在线查价下单' },
    { name: '中远 SynconHub 拖车', url: 'https://synconhub.coscoshipping.com', note: '船东平台进出口拖车下单' },
    { name: '阿里一达通集港拖车', url: 'https://onetouch.alibaba.com/logistics.htm', note: '查询报价→下单→结算' }
  ],

  // 报关：可在线申报/下单的官方或平台入口
  customs: [
    { name: '中国国际贸易单一窗口', url: 'https://www.singlewindow.cn', note: '官方报关/舱单申报' },
    { name: '中远 SynconHub', url: 'https://synconhub.coscoshipping.com', note: '在线报关下单' },
    { name: '运去哪·报关', url: 'https://www.yqn.com', note: '报关在线下单' }
  ],

  // 保险：可在线投保的货运险平台
  insurance: [
    { name: '运去哪·保险', url: 'https://www.yqn.com', note: '货运保险在线投保' },
    { name: '中远 SynconHub·Coscare', url: 'https://synconhub.coscoshipping.com', note: '船东货物保险在线投保' }
  ],

  fx: [
    { name: '中国银行外汇牌价', url: 'https://www.boc.cn/sourcedb/whpj/', note: '美元/欧元等现汇买入卖出价（可查结果）' }
  ],

  tracking: [
    { name: '船讯网', url: 'https://www.shipxy.com', note: '船舶实时位置与轨迹' },
    { name: '17TRACK', url: 'https://www.17track.net/zh-cn', note: '集装箱/提单号全程追踪' }
  ],

  hs: [
    { name: 'HS 编码查询', url: 'https://www.hsbianma.com', note: '品名匹配 HS 编码' }
  ]
};

/** 高德 from/to 兼容 ctx.origin/ctx.dest 写法；其余 kind 不受影响 */
function normalizeCtx(ctx) {
  const c = Object.assign({}, (ctx && typeof ctx === 'object') ? ctx : {});
  if ((c.from == null || c.from === '') && c.origin != null && c.origin !== '') c.from = c.origin;
  if ((c.to == null || c.to === '') && c.dest != null && c.dest !== '') c.to = c.dest;
  // 搜索关键词缺省用目的港/地址兜底，避免调用方漏传就生成空 keyword 的无效搜索链接
  if (c.keyword == null || c.keyword === '') {
    if (c.to != null && c.to !== '') c.keyword = c.to;
    else if (c.from != null && c.from !== '') c.keyword = c.from;
  }
  return c;
}

/** 把 params 里的 {{key}} 占位符换成 ctx 值；缺值的占位符整项跳过，不产出空参数 */
function buildParamUrl(baseUrl, params, ctx) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const raw = params[key];
    const m = (typeof raw === 'string') ? /^\{\{([A-Za-z0-9_]+)\}\}$/.exec(raw) : null;
    let val;
    if (m) {
      val = ctx[m[1]];
      if (val == null || val === '') continue;
      val = (typeof val === 'object') ? JSON.stringify(val) : String(val);
    } else {
      if (raw == null || raw === '') continue;
      val = String(raw);
    }
    parts.push(key + '=' + encodeURIComponent(val));
  }
  if (!parts.length) return baseUrl;
  return baseUrl + (baseUrl.indexOf('?') >= 0 ? '&' : '?') + parts.join('&');
}

/**
 * @param {string} kind LINKS 的分组键（ocean/truck/fx/tracking/hs/customs）
 * @param {object} [ctx] 可含 origin/dest/from/to/containerType/keyword
 * @returns {Array<{name:string,url:string,note:string}>} 未知 kind 返回空数组
 */
function buildLink(kind, ctx) {
  const defs = LINKS[kind];
  if (!Array.isArray(defs)) return [];
  const c = normalizeCtx(ctx);
  const out = [];
  for (const d of defs) {
    // 参数深链站点必需参数缺失时直接跳过：宁可少给一个链接，也不给打开后无效的链接
    if (Array.isArray(d.requires) && d.requires.some(k => c[k] == null || c[k] === '')) continue;
    // 互斥项：所有指定参数都有值时跳过（如已有完整坐标就不再给搜索链接）
    if (Array.isArray(d.unlessAll) && d.unlessAll.every(k => c[k] != null && c[k] !== '')) continue;
    out.push({
      name: String(d.name || ''),
      url: d.params ? buildParamUrl(d.url, d.params, c) : String(d.url),
      note: String(d.note || '')
    });
  }
  return out;
}

/** 供配置面板/文档列出当前支持的种类（只读） */
function listKinds() {
  return Object.keys(LINKS).map(k => ({ kind: k, count: LINKS[k].length }));
}

module.exports = { LINKS, buildLink, listKinds };
