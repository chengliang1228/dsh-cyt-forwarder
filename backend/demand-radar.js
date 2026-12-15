'use strict';
// demand-radar.js — 需求雷达：把「全平台搜货主找货代的帖子/评论」变成可复制的开发动作（2026-12-01）
//
// 用户诉求（原话）：「是否可以做到自动登录对应的应用之后，全平台搜索和自己货代相匹配的
// 货主找货代的信息、评论等，然后读取出来，解析，并写好回复，让货代人员可以直接复制粘贴。」
//
// 诚实边界（写在最前面，改代码前先读）：
//   1. 我们**不做**在后台替用户登录抖音/小红书去抓数据。原因不是技术做不到，而是：
//      平台条款明确禁止未授权抓取，账号会被限流或封号——代价由用户承担，这是不能替用户做的决定。
//   2. 我们做的是把「搜什么、看哪条、怎么回」这三件最费脑的事自动化，把「打开页面、复制」留给用户：
//      ① 按你自己的优势航线生成各平台检索式，一键打开（浏览器里你本来就登录着，搜出来就是全量结果）；
//      ② 一键抓当前页可见文本（书签小工具，在你已登录的页面里执行，等于你自己复制）；
//      ③ 粘贴/抓回来的内容自动切条、判意向、算匹配度、写回复，回复可直接复制。
//   3. 判意向与打分是**规则**（可解释、零成本、离线可测）；写回复优先用 AI，AI 不可用时用
//      规则模板兜底，且模板只填已抽取到的字段，绝不编造公司名/价格/时效。
//
// 本模块纯数据 + 纯函数：不读文件、不发请求、不依赖 process.env，require 即用、单测可直测。

// ---------- 平台与检索入口 ----------
// searchUrl 用各平台**公开搜索页**的 URL 结构（不涉及登录态抓取）。拿不到网页搜索的平台
// （视频号只在微信内）只给检索词，不给链接——不给死链。
const PLATFORMS = [
  {
    key: 'xiaohongshu', name: '小红书', tone: '避坑/经验帖',
    searchUrl: kw => 'https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(kw) + '&source=web_search_result_notes',
    note: '货主问「海运怎么选/被坑了/求推荐」最多，评论区就是线索池'
  },
  {
    key: 'douyin', name: '抖音', tone: '求助/吐槽',
    searchUrl: kw => 'https://www.douyin.com/search/' + encodeURIComponent(kw) + '?type=general',
    note: '工厂/外贸老板发「出货求助」视频，评论区常留需求'
  },
  {
    key: 'zhihu', name: '知乎', tone: '长文问答',
    searchUrl: kw => 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent(kw),
    note: '「出口海运流程/货代怎么选」类问题下，提问者就是货主'
  },
  {
    key: 'bilibili', name: 'B站', tone: '中长视频',
    searchUrl: kw => 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(kw),
    note: '评论区问「能不能带我一个/报价多少」的往往是中小卖家'
  },
  {
    key: 'weibo', name: '微博', tone: '短帖',
    searchUrl: kw => 'https://s.weibo.com/weibo?q=' + encodeURIComponent(kw),
    note: '外贸/跨境话题下的吐槽帖，适合找有即时出货需求的人'
  },
  {
    key: 'fob', name: '福步外贸论坛', tone: '同行/货主混杂',
    // 论坛自带搜索入口历史上换过好几次参数，直接用站内搜索当稳定入口，避免给用户死链
    searchUrl: kw => 'https://www.baidu.com/s?wd=' + encodeURIComponent('site:bbs.fobshanghai.com ' + kw),
    note: '同行转介绍与货主答疑的主渠道，帖子信息密度最高'
  },
  {
    key: 'baidu', name: '百度', tone: '全网兜底',
    searchUrl: kw => 'https://www.baidu.com/s?wd=' + encodeURIComponent(kw),
    note: '兜底：把「找货代」类需求帖一网打尽，注意甄别过期信息'
  },
  {
    key: 'channels', name: '微信视频号', tone: '私域',
    searchUrl: null,
    note: '没有网页搜索，只能在微信里搜；用下面的检索词在视频号搜索框手动搜'
  }
];

function platformByKey(k) {
  return PLATFORMS.filter(p => p.key === k)[0] || null;
}

// ---------- 港口词典（用于从帖子文本里认出货主在说哪条线） ----------
// 只收海运常见口岸；别名用于匹配口语写法（LA / 洛杉矶 / Los Angeles 都算）。
const PORTS = [
  ['上海', ['上海', 'shanghai', '沪']], ['宁波', ['宁波', 'ningbo', '北仑', '宁波舟山']],
  ['深圳', ['深圳', 'shenzhen', '盐田', '蛇口', '大铲湾']], ['广州', ['广州', 'guangzhou', '南沙']],
  ['青岛', ['青岛', 'qingdao']], ['天津', ['天津', 'tianjin', '新港']],
  ['厦门', ['厦门', 'xiamen']], ['大连', ['大连', 'dalian']],
  ['连云港', ['连云港', 'lianyungang']], ['太仓', ['太仓', 'taicang']],
  ['义乌', ['义乌', 'yiwu']], ['南京', ['南京', 'nanjing']],
  ['福州', ['福州', 'fuzhou']], ['汕头', ['汕头', 'shantou']],
  ['佛山', ['佛山', 'foshan']], ['东莞', ['东莞', 'dongguan']],
  ['洛杉矶', ['洛杉矶', 'los angeles', 'losangeles', 'la ', '美西', '长滩', 'long beach']],
  ['纽约', ['纽约', 'new york', 'nyc', '美东']],
  ['萨凡纳', ['萨凡纳', 'savannah']], ['休斯顿', ['休斯顿', 'houston']],
  ['西雅图', ['西雅图', 'seattle']], ['温哥华', ['温哥华', 'vancouver']],
  ['多伦多', ['多伦多', 'toronto']],
  ['汉堡', ['汉堡', 'hamburg']], ['鹿特丹', ['鹿特丹', 'rotterdam']],
  ['安特卫普', ['安特卫普', 'antwerp']], ['费利克斯托', ['费利克斯托', 'felixstowe']],
  ['热那亚', ['热那亚', 'genoa']], ['巴塞罗那', ['巴塞罗那', 'barcelona']],
  ['瓦伦西亚', ['瓦伦西亚', 'valencia']], ['勒阿弗尔', ['勒阿弗尔', 'le havre']],
  ['迪拜', ['迪拜', 'dubai', '杰贝阿里', 'jebel ali']],
  ['新加坡', ['新加坡', 'singapore']], ['巴生', ['巴生', 'port klang', 'klang']],
  ['胡志明', ['胡志明', 'ho chi minh', 'hcm']], ['海防', ['海防', 'haiphong']],
  ['曼谷', ['曼谷', 'bangkok', '林查班', 'laem chabang']],
  ['雅加达', ['雅加达', 'jakarta']], ['马尼拉', ['马尼拉', 'manila']],
  ['釜山', ['釜山', 'busan']], ['东京', ['东京', 'tokyo']], ['大阪', ['大阪', 'osaka']],
  ['悉尼', ['悉尼', 'sydney']], ['墨尔本', ['墨尔本', 'melbourne']],
  ['圣保罗', ['圣保罗', 'santos', '桑托斯', 'sao paulo']],
  ['蒙巴萨', ['蒙巴萨', 'mombasa']], ['拉各斯', ['拉各斯', 'lagos']],
  ['德班', ['德班', 'durban']], ['亚历山大', ['亚历山大', 'alexandria']]
];

const CN_PORTS = ['上海', '宁波', '深圳', '广州', '青岛', '天津', '厦门', '大连', '连云港', '太仓', '义乌', '南京', '福州', '汕头', '佛山', '东莞'];

// 订单里存的是港口代码（与 dest.js 同口径），帖子/检索式里人要的是中文。
// 这里做一层「代码→中文」归一，避免生成「CNSHA 海运 找货代 / NLRTM 报价」这种没人会搜的词。
const PORT_CODE_CN = {
  CNSHA: '上海', CNNGB: '宁波', CNSZX: '深圳', CNGZG: '广州', CNTAO: '青岛', CNTSN: '天津',
  CNXMN: '厦门', CNDLC: '大连', CNLYG: '连云港', CNTSA: '太仓', CNYIW: '义乌', CNNKG: '南京',
  CNFOC: '福州', CNSWA: '汕头', USLAX: '洛杉矶', USLGB: '洛杉矶', USOAK: '奥克兰',
  USNYC: '纽约', USSAV: '萨凡纳', USCHS: '查尔斯顿', USHOU: '休斯顿', NLRTM: '鹿特丹',
  DEHAM: '汉堡', BEANR: '安特卫普', FRLEH: '勒阿弗尔', GBFXT: '费利克斯托', GBSOU: '南安普顿',
  ITGOA: '热那亚', ESBCN: '巴塞罗那', GRPIR: '比雷埃夫斯', SGSIN: '新加坡', MYPKG: '巴生',
  THLCH: '曼谷', VNSGN: '胡志明', JPTYO: '东京', JPUKB: '大阪', KRPUS: '釜山',
  INNSA: '那瓦西瓦', INMUN: '蒙德拉', AEJEA: '迪拜', SADMM: '达曼', AUSYD: '悉尼',
  AUMEL: '墨尔本', BRSSZ: '圣保罗', MXZLO: '曼萨尼约', ZADUR: '德班', CAVAN: '温哥华'
};

/** 港口代码/别名/中文名 → 统一中文名；认不出来就原样返回，不擅自翻译成假港口。 */
function normPort(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const code = s.toUpperCase();
  if (PORT_CODE_CN[code]) return PORT_CODE_CN[code];
  const low = s.toLowerCase();
  for (const [name, aliases] of PORTS) {
    if (name.toLowerCase() === low || aliases.some(a => low.indexOf(String(a).toLowerCase()) >= 0)) return name;
  }
  return s;
}

// ---------- 意向与信号 ----------
// 2026-12-07：口径修正——「舱位」是货主询价的高频词，此前被 PEER 抢走，
// 导致「有没有上海到汉堡的舱位」被判成同行合作（实测 58 分 PEER），话术与排序全错。
// 现在：舱位/订舱/拖车/报关都算「找货代」的强信号；PEER 只保留真正的同行自述与共舱。
const INTENT_RULES = [
  { key: 'SEEK', label: '明确找货代', score: 42, re: /(找|求|有没有|哪家|推荐|靠谱|介绍|需要).{0,10}(货代|代理|船代|物流|订舱|报关|拖车|舱位|海运|空运)|(货代|代理).{0,4}(推荐|介绍)|谁家(能|可以|做)|求(舱位|订舱)/ },
  { key: 'ASK_PRICE', label: '问价/比价', score: 30, re: /(报价|价格|多少钱|运费|费用|便宜|贵|比价|询价|什么价|怎么收)/ },
  { key: 'COMPLAIN', label: '被坑/踩雷', score: 22, re: /(被坑|踩雷|甩柜|延误|退单|乱收费|隐形收费|加价|清关不了|扣货|丢货|投诉|太慢)/ },
  { key: 'PEER', label: '同行/渠道合作', score: 12, re: /(我是|我们是|本公司).{0,6}(货代|物流|报关行)|同行|拼箱|合作|代理资源|共舱/ },
  // 2026-12-11 新增「采购/求购」：福步「紧急采购」版这类帖（求购户外家具 / 找瓶盖厂家）
  // 是真实货主——他们买完货就要发运，正是货代的上游客户。旧规则只认「找货代」，
  // 这类内容全被判 NOISE 漏掉（实测 124 条近期内容 0 条线索）。
  { key: 'BUYING', label: '采购/求购（潜在出货需求）', score: 34,
    re: /(求购|采购|寻找|找|需要|有没有|有做|有卖|求推荐|哪家|谁能做|寻源|货源).{0,20}(厂家|工厂|供应商|货源|产品|批发|现货|合作|出口|家具|服装|鞋|机械|设备|电子|汽配|化工|食品|玩具|灯具|陶瓷|塑料|钢材|铝材|板材|纸箱|光伏|电池|花草|瓶盖|插排|洗车)/ }
];
// 箱型抽取：按「长模式优先」排列，保证「40尺高柜」整体命中而不是拆成 40尺 + 高柜。
// 只认能落到标准枚举（20GP/40GP/40HQ/45HQ + FCL/LCL）的写法，认不出的宁可不抽，绝不臆造箱型。
const CONTAINER_RE = new RegExp([
  '(?:20|40|45)\\s*(?:GP|HQ|HC)\\b',                              // ① 40HQ / 45HC / 20GP（冷藏 RH、开顶 OT、框架 FR 不在枚举内，宁可不抽）
  '(?:20|40|45)\\s*(?:尺|呎)?\\s*(?:高柜|平柜|普柜|小柜|大柜|干货柜|柜)', // ② 40尺高柜 / 40高柜 / 20尺平柜
  '(?:高柜|平柜|普柜|小柜|大柜|干货柜)',                               // ③ 只写柜型：高柜 / 平柜
  '(?:整柜|整箱|拼箱|LCL|FCL)',                                       // ④ 整箱 / 拼箱（运输方式）
  '(?:20|40|45)\\s*(?:尺|呎)'                                        // ⑤ 只写尺寸：40尺
].join('|'), 'gi');
// 「今天天气不错」不能算急货：时间词必须和出货动作连在一起才算时效压力
const URGENT_RE = /(急|尽快|这两天|本周(内|要|得|出|发)?|下周(内|要|得|出|发)?|月底前|马上|今天(就|要|出|发|订)|明天(就|要|出|发|订))/;
const CONTACT_RE = /(私信|联系我|微信|vx|VX|电话|手机号|1[3-9]\d{9})/;
// 货品抽取（2026-12-11 扩充）：长词优先，避免「鞋服」被截成「鞋」、「户外家具」只取「家具」。
// 顺序即优先级——正则按此顺序匹配，更具体的词排在更泛的词前面。
const CARGO_HINT = /(户外家具|家具|鞋服|服装|鞋|箱包|机械|设备|电子|家电|空调|汽配|化工|食品|玩具|灯具|陶瓷|塑料|钢材|铝材|板材|纸箱|光伏|电池|新能源|玻璃|瓶盖|插排|花草|仿真|洗车|五金|建材|医疗器械|日用品|礼品|文具|运动器材)/;

/**
 * 箱型归一：一切写法收敛到后端标准枚举 20GP / 40GP / 40HQ / 45HQ（+ FCL / LCL）。
 * 规则只做「有依据的近似」，不做猜测：
 *   · 45 尺只有高柜规格 → 45HQ；
 *   · 20 尺没有量产高柜 → 统一 20GP（20HQ 也落这里）；
 *   · 40 尺按有无高柜语义分 40GP / 40HQ（HQ/HC/RH/高柜/大柜 都算高柜口径）；
 *   · 只写尺寸不写柜型：40 尺默认 40GP；只写「高柜/大柜」按最常见的 40HQ；
 *   · 整箱/拼箱是运输方式，不是箱型，优先识别。
 */
function normContainer(s) {
  const t = String(s || '').toUpperCase().replace(/\s+/g, '');
  if (!t) return '';
  if (/LCL|拼箱/.test(t)) return 'LCL';
  if (/FCL|整柜|整箱/.test(t)) return 'FCL';

  // 纯代码写法（如 40HP / 40RF）若不在枚举内，直接判为认不出，避免被下面的默认值兜成 40GP
  const mCode = t.match(/^(20|40|45)([A-Z]{1,2})$/);
  if (mCode && !/^(GP|HQ|HC)$/.test(mCode[2])) return '';

  const size = /45/.test(t) ? '45' : /40/.test(t) ? '40' : /20/.test(t) ? '20' : '';
  // HQ=高柜、HC=高柜、RH=冷高箱，语义上都属于「高柜口径」；大柜是行业对大箱的俗称
  const highCube = /HQ|HC|RH|高柜|大柜|干货高柜/.test(t);

  if (size === '45') return '45HQ';
  if (size === '40') return highCube ? '40HQ' : '40GP';
  if (size === '20') return '20GP';
  if (highCube) return '40HQ';
  if (/平柜|普柜|干货柜|小柜|柜/.test(t)) return /小柜/.test(t) ? '20GP' : '40GP';
  return '';
}

/** 从一段文本里抽信号（纯规则，可解释、零成本） */
function extractSignals(text) {
  const s = String(text || '');
  const low = s.toLowerCase();
  const ports = [];
  PORTS.forEach(([name, aliases]) => {
    if (aliases.some(a => low.indexOf(String(a).toLowerCase()) >= 0)) ports.push(name);
  });
  // 兼容从系统里复制出来的港口代码（CNSHA / NLRTM），与 deriveProfile 同一套归一口径
  Object.keys(PORT_CODE_CN).forEach(code => {
    if (!new RegExp('(^|[^A-Za-z0-9])' + code + '([^A-Za-z0-9]|$)', 'i').test(s)) return;
    const name = PORT_CODE_CN[code];
    if (ports.indexOf(name) < 0) ports.push(name);
  });
  const containers = [];
  let m;
  CONTAINER_RE.lastIndex = 0;
  while ((m = CONTAINER_RE.exec(s))) {
    const c = normContainer(m[0]);
    if (c && containers.indexOf(c) < 0) containers.push(c);
  }
  const cargo = (s.match(CARGO_HINT) || [])[0] || '';
  const weight = (s.match(/(\d+(?:\.\d+)?)\s*(吨|kg|KG|公斤|方|立方|CBM)/) || [])[0] || '';
  return {
    ports,
    originPorts: ports.filter(p => CN_PORTS.indexOf(p) >= 0),
    destPorts: ports.filter(p => CN_PORTS.indexOf(p) < 0),
    containers,
    cargo,
    weight,
    urgent: URGENT_RE.test(s),
    hasContact: CONTACT_RE.test(s)
  };
}

function detectIntent(text) {
  const s = String(text || '');
  for (const r of INTENT_RULES) {
    if (r.re.test(s)) return { key: r.key, label: r.label, score: r.score };
  }
  return { key: 'NOISE', label: '信息不足', score: 0 };
}

/**
 * 单条帖子的分析：意向 + 匹配度 + 理由（理由要能让人一眼判断"这条值不值得回"）
 * @param {string} text
 * @param {{originPorts:string[],destPorts:string[],containers:string[]}} profile
 */
function analyzePost(text, profile) {
  const p = profile || {};
  const sig = extractSignals(text);
  const intent = detectIntent(text);
  let score = intent.score;
  const reasons = [];
  if (intent.key !== 'NOISE') reasons.push(intent.label);

  const myOrigins = Array.isArray(p.originPorts) ? p.originPorts : [];
  const myDests = Array.isArray(p.destPorts) ? p.destPorts : [];
  const myContainers = Array.isArray(p.containers) ? p.containers : [];

  const originHit = sig.originPorts.filter(x => myOrigins.indexOf(x) >= 0);
  if (originHit.length) { score += 20; reasons.push('起运港对口（' + originHit.join('/') + '）'); }
  else if (sig.originPorts.length) { score += 4; reasons.push('起运港 ' + sig.originPorts.join('/') + '（非你常走）'); }

  const destHit = sig.destPorts.filter(x => myDests.indexOf(x) >= 0);
  if (destHit.length) { score += 16; reasons.push('目的港对口（' + destHit.join('/') + '）'); }
  else if (sig.destPorts.length) { score += 3; reasons.push('目的港 ' + sig.destPorts.join('/')); }

  const cHit = sig.containers.filter(x => myContainers.indexOf(x) >= 0);
  if (cHit.length) { score += 10; reasons.push('箱型对口（' + cHit.join('/') + '）'); }
  else if (sig.containers.length) { score += 2; reasons.push('箱型 ' + sig.containers.join('/')); }

  if (sig.urgent) { score += 10; reasons.push('有时效压力（优先回）'); }
  if (sig.hasContact) { score += 5; reasons.push('帖子里留了联系方式'); }
  if (sig.cargo) { score += 3; reasons.push('货品：' + sig.cargo); }

  score = Math.max(0, Math.min(100, Math.round(score)));
  return {
    intent: intent.key, intentLabel: intent.label, score, reasons, signals: sig
  };
}

/**
 * 规则兜底回复：只填已抽取到的字段，缺什么就说得模糊，绝不编价格/时效/公司资质。
 * 两版：comment 评论区短回（≤90 字），dm 私信版（≤200 字）。
 */
function replyFallback(analysis, profile, companyName) {
  const a = analysis || {};
  const sig = a.signals || {};
  const p = profile || {};
  // 允许外部直接传 {signals:{}} 的精简分析结果（例如单测/老数据），缺字段一律当空，绝不抛错
  const sigOrigins = Array.isArray(sig.originPorts) ? sig.originPorts : [];
  const sigDests = Array.isArray(sig.destPorts) ? sig.destPorts : [];
  const sigContainers = Array.isArray(sig.containers) ? sig.containers : [];
  // 2026-12-11 修复（编造信息 bug）：原实现把 container 回落到「你自己偏好的箱型」，
  // 于是「求购户外家具」这种帖也会被写成「看到你在找 40HQ」——帖子里根本没提箱型，
  // 这是凭空捏造，违反「绝不编造」铁律，也会让对方一眼看出是群发。
  // 新口径：只用**帖子原文里真的出现**的信息（起运港/目的港/箱型/时效/货品），
  // 帖子里没提的，一律不提；宁可问，也不替对方编。
  const origin = sigOrigins[0] || '';                    // 只认帖子里的，不回落偏好
  const dest = sigDests[0] || '';                        // 同上
  const container = sigContainers[0] || '';              // 同上：不再回落 profile
  const cargo = String(sig.cargo || '').trim();          // 帖子提到的货品
  const lane = (origin ? origin + '出' : '') + (dest ? '→' + dest : '');
  const who = String(companyName || '').trim() || '我们是做海运的';

  // 开头只陈述「帖子里确实提到的」内容，避免任何臆断
  const seenBits = [];
  if (cargo) seenBits.push('「' + cargo + '」');
  if (lane) seenBits.push(lane);
  if (container) seenBits.push(container);
  const sawWhat = seenBits.length ? ('看到你提到 ' + seenBits.join(' ')) : '看到你在找货运方面的人';

  // 有具体信号时问得更精准；完全没信号时把报价要素列全，引导对方提供（不瞎猜航线）。
  const askBits = seenBits.length
    ? '把 货名/件重体/大概出货时间 发我'
    : '把 起运港/目的港/箱型/大概出货时间 发我';
  const comment = sawWhat + '。' + (sig.urgent ? '急货也能安排，' : '') +
    askBits + '，我按实价给你报，含本地费和目的港费用明细，不含糊。';

  const dm = sawWhat + '。\n' +
    who + '，' + (lane ? '这条线我们常走。' : '主做海运整柜与拼箱。') + '\n' +
    '给我三个信息就能出实价：① 货名与件数/毛重/体积 ② 起运港与目的港 ③ 大概什么时候出货。\n' +
    '报价会拆开写：海运费、起运港本地费、目的港费用，哪项可选、哪项必收都标清楚，方便你和别家对比。' +
    (sig.urgent ? '\n你提到比较急，如果这两天要订舱，我可以先帮你查舱位再谈价。' : '');

  return { comment: comment.slice(0, 180), dm: dm.slice(0, 400) };
}

// ---------- 文本切条 ----------
/** 把粘贴/抓取的一整页文本切成候选帖子（按空行、作者/点赞标记切） */
function splitPosts(text, max) {
  const limit = Number(max) || 30;
  const raw = String(text || '').replace(/\r/g, '');
  if (!raw.trim()) return [];
  let chunks = raw
    // 注意：这里必须用非捕获组。捕获组会让 String.split 把「小时/分钟/天」当独立片段塞进结果，
    // 后续 map 拿到 undefined 直接炸——2026-12-01 单测实测踩中。
    .split(/\n{2,}|(?=作者[:：])|(?=发布于)|(?=·\s*\d+\s*(?:小时|分钟|天)前)/)
    .filter(x => typeof x === 'string')
    .map(x => x.replace(/[ \t]+/g, ' ').trim())
    .filter(x => x.length >= 12);

  // 第二轮（2026-12-07）：列表页复制出来常常是「一条一行、没有空行」。
  // 此前这种文本会被整页当成 1 条，用户以为分析了全页，实际只出 1 条候选。
  // 判据：只切出 1 大块、但里面有 >=3 个够长的非空行 → 退化为按行切。
  const lineChunks = raw.split(/\n/).map(x => x.trim()).filter(x => x.length >= 12);
  if (chunks.length === 1 && lineChunks.length >= 3) chunks = lineChunks;

  const out = [];
  const seen = {};
  for (const c of chunks) {
    const key = c.slice(0, 40);
    if (seen[key]) continue;
    seen[key] = 1;
    out.push(c.slice(0, 600));
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- 检索式 ----------
/**
 * 按我方画像生成各平台检索式。
 * 思路：货主的真实表达是「我有一批货要出/找货代/报价太贵」，不是「海运物流服务采购」。
 * 所以每条检索式都用货主的说法，而不是行业术语。
 */
function buildQueries(profile, platformKeys) {
  const p = profile || {};
  // 再归一一次：调用方可能直接传订单原始代码，别把 CNSHA 写进检索式
  const origins = ((Array.isArray(p.originPorts) && p.originPorts.length) ? p.originPorts : ['上海', '宁波']).map(normPort);
  const dests = ((Array.isArray(p.destPorts) && p.destPorts.length) ? p.destPorts : ['洛杉矶', '汉堡']).map(normPort);
  const containers = (Array.isArray(p.containers) && p.containers.length) ? p.containers : ['40HQ'];
  const o = origins[0], d = dests[0], c = containers[0];

  // 货主口吻的检索式（按意向从强到弱）
  const base = [
    { kw: o + ' 海运 找货代', why: '最直接：正在找货代的人' },
    { kw: o + ' 到 ' + d + ' 海运 报价', why: '有明确航线需求的人' },
    { kw: o + ' 出口 订舱 ' + c, why: '已到订舱环节，离成交最近' },
    { kw: '海运 被坑 求推荐', why: '对现有货代不满，换供应商意愿最强' },
    { kw: '外贸 出货 物流 怎么选', why: '新手货主，需要有人带' },
    { kw: '货代 推荐 靠谱', why: '主动求推荐，评论区全是同类需求' }
  ];
  const keys = (Array.isArray(platformKeys) && platformKeys.length) ? platformKeys : PLATFORMS.map(x => x.key);
  const out = [];
  keys.forEach(k => {
    const pf = platformByKey(k);
    if (!pf) return;
    base.forEach(b => {
      out.push({
        platform: pf.key, platformName: pf.name, tone: pf.tone,
        kw: b.kw, why: b.why,
        url: pf.searchUrl ? pf.searchUrl(b.kw) : ''
      });
    });
  });
  return out;
}

// ---------- 我方画像（从真实订单推，不让用户填表） ----------
/**
 * @param {object} data store.data
 * @param {string} companyId
 * @param {number} [now]
 */
function deriveProfile(data, companyId, now) {
  const t = Number(now) || Date.now();
  const since = t - 180 * 24 * 3600 * 1000;
  const originCount = {}, destCount = {}, cCount = {};
  const ships = (data && data.shipments) || {};
  const projects = (data && data.projects) || {};
  const users = (data && data.users) || {};
  // 2026-12-07 修正（P0）：projects 表里【从来没有 companyId】——建单只写 ownerId
  //（server.js:531 / routes-inquiry.js:696 / routes-quote.js:56）。
  // 此前 `prj.companyId !== companyId` 恒为真，导致「按近半年订单识别优势航线」永远取默认值。
  // 口径改为与 trustscore.projectIdsOfCompany / notify.visibleProjectIds 一致：
  // 订单归属 = project.ownerId → user.companyId；老数据若确实带 companyId 也认。
  const ownerCompany = pid => {
    const prj = projects[pid];
    if (!prj) return '';
    if (prj.companyId) return prj.companyId;
    const u = users[prj.ownerId];
    return (u && u.companyId) || '';
  };
  Object.keys(ships).forEach(pid => {
    const s = ships[pid];
    const prj = projects[pid];
    if (!s || s.deleted || !prj || prj.deleted || ownerCompany(pid) !== companyId) return;
    if (Number(prj.createdAt || s.createdAt || 0) < since) return;
    const boxes = Array.isArray(s.boxes) ? s.boxes : [];
    const o = normPort(s.origin || s.originPort || prj.origin || prj.originPort || '');
    const d = normPort(s.destPort || s.destination || prj.destPort || '');
    const c = normContainer(s.containerType || (boxes[0] && boxes[0].containerType) || '');
    if (o) originCount[o] = (originCount[o] || 0) + 1;
    if (d) destCount[d] = (destCount[d] || 0) + 1;
    if (c) cCount[c] = (cCount[c] || 0) + 1;
  });
  const top = (obj, n, dft) => {
    const arr = Object.keys(obj).sort((a, b) => obj[b] - obj[a]).slice(0, n);
    return arr.length ? arr : dft;
  };
  return {
    originPorts: top(originCount, 3, ['上海', '宁波']),
    destPorts: top(destCount, 3, ['洛杉矶', '汉堡']),
    containers: top(cCount, 3, ['40HQ', '20GP']),
    fromOrders: Object.keys(originCount).length > 0
  };
}

/**
 * 今日作战清单组装（数字员工 P0，2026-12-02；规格卡 §3.4 / §5.2①）。
 * 纯规则、零积分、不调 AI、不读全局 data —— 调用方负责把已按 companyId 隔离过滤好的
 * profile / leads / captures 传进来，本函数绝不自己访问 store（这样跨公司入参天然隔离：
 * 传 A 的数据只会得到 A 的清单，传空就是空清单，不会串味）。
 *
 * @param {object} profile            radar.deriveProfile 产出的优势航线画像
 * @param {Array}  leads              昨日线索（已隔离）：{id,company,score,intentLabel,reasons,source,raw,...}；
 *                                    raw=原帖（evidence[0].text），用于与草稿精确匹配 postId/comment
 * @param {Array}  captures           未消费抓取（已隔离）：{id,text,title,at,platform...}
 * @param {string[]} platforms        要生成检索式的平台键；空/缺省用内置 8 个内容平台
 * @returns {{queries:Array, followUps:Array, replies:Array}} 三张卡
 */
function assembleDailyBrief(profile, leads, captures, platforms) {
  const pf = profile || {};
  // ---- A 卡：今日检索式（复用 buildQueries，字段白名单）----
  const keys = (Array.isArray(platforms) && platforms.length)
    ? platforms
    : ['xiaohongshu', 'douyin', 'zhihu', 'bilibili', 'weibo', 'fob', 'baidu'];
  const queries = buildQueries(pf, keys).map(q => ({
    platform: q.platform, platformName: q.platformName, tone: q.tone,
    kw: q.kw, why: q.why, url: q.url || ''
  }));

  // ---- C 卡：待回复话术（对未消费抓取切条→判意向→高分帖生成规则模板草稿）----
  // 顺序：意向强弱 → 匹配分；每帖只带 comment/dm 两段可复制草稿 + postId，零积分。
  // 内部保留 _raw（原帖）供 B 卡按原文精确匹配，对外投影时剔除——不进契约字段。
  const normKey = s => String(s || '').replace(/\s+/g, '');
  const repliesInternal = [];
  for (const cap of (Array.isArray(captures) ? captures : [])) {
    if (!cap || cap.used) continue;
    const text = String(cap.text || '').slice(0, 60000);
    if (text.trim().length < 10) continue;
    const posts = scanText(text, pf, String(cap.platform || ''));
    for (const p of posts) {
      if (p.intent === 'NOISE' || (p.score || 0) < 45) continue; // 噪音/低分不写话术
      repliesInternal.push({
        postId: String(cap.id || '') + ':' + String(p.id || ''),
        intentLabel: String(p.intentLabel || ''),
        score: p.score || 0,
        comment: String((p.reply && p.reply.comment) || '').slice(0, 180),
        dm: String((p.reply && p.reply.dm) || '').slice(0, 400),
        _raw: String(p.raw || '')
      });
    }
  }
  repliesInternal.sort((a, b) => (b.score - a.score) || String(a.postId).localeCompare(String(b.postId)));
  // 只在进清单的前 12 条里匹配，保证 B 卡 postId 必能在 replies 里找到对应项。
  const topInternal = repliesInternal.slice(0, 12);
  const topReplies = topInternal.map(r => ({
    postId: r.postId, intentLabel: r.intentLabel, score: r.score,
    comment: r.comment, dm: r.dm
  }));

  // ---- B 卡：待跟进线索（昨日入库 + 高分未跟进，按分数降序）----
  // 只认字段白名单；已转客户/已放弃的不再催跟进；最多 12 条，避免清单太长。
  // postId/comment：按线索原帖（evidence[0].text，由调用方作为 raw 传入）与 C 卡草稿
  // 精确匹配——对上就引用该草稿的 postId + comment（前端可逐条精确复制），对不上则
  // postId 留空、comment 用 replyFallback 现场生成规则模板草稿（零积分、不调 AI、不编造）。
  const DONE = { CONVERTED: 1, DROPPED: 1 };
  const followUps = (Array.isArray(leads) ? leads : [])
    .filter(l => l && !l.deleted && !DONE[String((l && l.status) || '').toUpperCase()])
    .map(l => {
      const raw = String(l.raw || '').slice(0, 600);
      const key = normKey(raw);
      let hit = null;
      if (key.length >= 20) {
        hit = topInternal.find(r => {
          const rk = normKey(r._raw);
          return rk.length >= 20 && (rk === key || rk.indexOf(key) >= 0 || key.indexOf(rk) >= 0);
        }) || null;
      }
      // 对不上草稿时也要给一段可复制评论：用线索原帖现算规则模板，绝不留空、不调 AI。
      const basis = raw || String(l.note || l.company || l.name || '');
      const comment = hit ? hit.comment
        : String(replyFallback(analyzePost(basis, pf), pf, '').comment || '').slice(0, 180);
      return {
        id: String(l.id || ''),
        company: String(l.company || l.name || '').slice(0, 120),
        score: Math.max(0, Math.min(100, Number(l.score) || 0)),
        intentLabel: String(l.intentLabel || l.intent || '线索').slice(0, 40),
        reasons: (Array.isArray(l.reasons) ? l.reasons : []).slice(0, 5).map(x => String(x).slice(0, 60)),
        source: String(l.source || l.platform || '').slice(0, 40),
        postId: hit ? hit.postId : '',
        comment
      };
    })
    .sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)))
    .slice(0, 12);

  return { queries, followUps, replies: topReplies };
}

/** 整段文本 → 排序后的候选线索（解析入口） */
function scanText(text, profile, platformKey) {
  // 2026-12-07：上限 30 → 60。界面写「可一次粘多页」，30 条会把后面的静默丢掉。
  const posts = splitPosts(text, 60);
  const rows = posts.map((raw, i) => {
    const a = analyzePost(raw, profile);
    return Object.assign({
      id: 'p' + (i + 1), raw, platform: platformKey || '',
      // 默认就带规则版评论，前端不用先调用 AI 也有东西可复制；路由层会用真实公司名再覆盖一次
      reply: replyFallback(a, profile, '')
    }, a);
  });
  // 排序：先按意向强度，再按匹配度；纯噪音沉底
  const order = { SEEK: 3, ASK_PRICE: 2, COMPLAIN: 1, PEER: 0, NOISE: -1 };
  rows.sort((x, y) => (order[y.intent] - order[x.intent]) || (y.score - x.score));
  return rows;
}

module.exports = {
  PLATFORMS, PORTS, CN_PORTS, PORT_CODE_CN, INTENT_RULES,
  platformByKey, extractSignals, detectIntent, analyzePost,
  replyFallback, splitPosts, buildQueries, deriveProfile, scanText, normContainer, normPort,
  assembleDailyBrief
};
