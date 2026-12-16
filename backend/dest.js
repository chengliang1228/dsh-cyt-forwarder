'use strict';
// ==========================================================================
// 第四期 · 目的港费用与免箱期/免堆期（Destination Charges & Demurrage/Detention）
// --------------------------------------------------------------------------
// 为什么做这个：
//   前三期把「出口这一半」做完了——港口情报、截关守卫、单单一致、执行链，全部止于装船。
//   船一开，系统就瞎了。而行业里 72.3% 的投诉（隐形收费/责任推诿）**恰恰发生在船开之后**。
//   调研原文把「低价揽货、目的港高收」列为典型手法的第一条：
//   国内报一个 ¥18000 的全包价，到港后收货人被收 $800 的 DTHC、$500 的换单费、
//   然后柜子在码头多躺五天，滞港费再滚 $1000。这笔钱跟海运费高低一点关系都没有。
//
//   这是继港口情报之后第二个「全网没有结构化版本、行业靠口口相传」的事实域：
//   - 目的港各项费用的市场区间，今天散落在货代论坛、微信群的截图里；
//   - 免堆/免箱的起算规则，连做了十年外贸的人都会搞错（起算点是卸船日，不是到港日）；
//   - FMC 2026 生效的开票规则给了收货人**法定拒付权**，但几乎没人知道怎么用。
//
//   Collison 说 agent 会「饥渴地收集质量信号」，也说真杠杆是「未设门的事实」。
//   这一块两者都占：它是可引用的事实，也是能让货主少交真金白银的东西。
//
// 立场声明（写进代码而不是只写文档，因为文档会没人看）：
//   本模块的立场是**站在收货人/货主一边**。它回答的是「收我这么多钱对不对」，
//   不是「货代怎么在目的港多赚点」。这与 QuoteXRay 是同一个选择——
//   敢把目的港费用基准公开，等于主动交出「目的港高收」这块灰色收入，换取可信度。
//   坏货代不会用这个接口，这本身就是筛选。
//
// 刻意不做的：
//   1. 不做关税/增值税测算——它由 HS 编码与各国税率决定，是另一个专业域，
//      我们给的是「哪些是代理自己定的费」，两者混在一起会让货主误以为能算准落地成本。
//   2. 不接任何承运商私有 API——这些费率是公示费规，本就是公开信息，不需要付费源。
//   3. 不承诺精度。所有输出都给区间 + 数据出处 + 更新时间，绝不给单点估计值。
// ==========================================================================

const crypto = require('crypto');
const { data } = require('./store');

const CURRENCY = 'USD';
// 费率快照时点：这些是公示费规，会变。必须在每个响应里带上，否则 agent 会把过期费率当事实引用。
const TARIFF_AS_OF = '2026-10';

// ==========================================================================
// 一、区域与港口
// ==========================================================================
// 区域是费用口径的第一个分水岭：同一个 DTHC，美西 40HQ 能到 $1000，东南亚只要 $120。
// 不分层就给不出有意义区间，等于没给。
const REGIONS = {
  USWC: { name: '美国西岸', country: 'US', note: '洛杉矶/长滩/奥克兰。全球 D&D 最贵，另有美西独有的 Pier Pass。' },
  USEC: { name: '美国东岸', country: 'US', note: '纽约/萨凡纳/查尔斯顿。免期通常比美西多 1–3 天。' },
  USGC: { name: '美国墨西哥湾', country: 'US', note: '休斯顿/新奥尔良。' },
  EU: { name: '西北欧', country: 'EU', note: '鹿特丹/汉堡/安特卫普/勒阿弗尔/费力克斯托。2026 年拥堵未实质缓解，堆存与内陆卡车等待持续上行。' },
  MED: { name: '地中海', country: 'EU', note: '热那亚/巴塞罗那/比雷埃夫斯。' },
  UK: { name: '英国', country: 'GB', note: '脱欧后清关复杂度明显高于欧盟，清关代理费普遍更高。' },
  SEA: { name: '东南亚', country: 'SG', note: '新加坡/巴生/林查班/胡志明。费用最低，但免期也最短（3–5 天）。' },
  JP: { name: '日本', country: 'JP', note: '东京/大阪/名古屋。' },
  KR: { name: '韩国', country: 'KR', note: '釜山/仁川。' },
  IN: { name: '印度', country: 'IN', note: '那瓦西瓦/蒙德拉/钦奈。**滞港与滞箱会同时计收**，与美欧的顺序计收不同，总成本因此被推高。' },
  ME: { name: '中东', country: 'AE', note: '杰贝阿里/达曼/苏哈尔。' },
  AU: { name: '澳洲', country: 'AU', note: '悉尼/墨尔本/布里斯班。检疫严格，木质包装熏蒸几乎是必收项。' },
  LATAM: { name: '中南美', country: 'BR', note: '桑托斯/曼萨尼约/卡亚俄。清关与派送波动大。' },
  AF: { name: '非洲', country: 'ZA', note: '德班/拉各斯/蒙巴萨。目的港费用高且透明度低。' },
  CA: { name: '加拿大', country: 'CA', note: '温哥华/蒙特利尔/多伦多。' }
};
const REGION_KEYS = Object.keys(REGIONS);

// 港口：只列中国出口高频目的港。港口进区域后即继承区域费率，
// 港口自己只带「只有它才有的费用」（如美西 Pier Pass 由区域继承）。
const PORTS = {
  USLAX: { name: '洛杉矶 Los Angeles', region: 'USWC' },
  USLGB: { name: '长滩 Long Beach', region: 'USWC' },
  USOAK: { name: '奥克兰 Oakland', region: 'USWC' },
  USNYC: { name: '纽约 New York', region: 'USEC' },
  USSAV: { name: '萨凡纳 Savannah', region: 'USEC' },
  USCHS: { name: '查尔斯顿 Charleston', region: 'USEC' },
  USHOU: { name: '休斯顿 Houston', region: 'USGC' },
  NLRTM: { name: '鹿特丹 Rotterdam', region: 'EU' },
  DEHAM: { name: '汉堡 Hamburg', region: 'EU' },
  BEANR: { name: '安特卫普 Antwerp', region: 'EU' },
  FRLEH: { name: '勒阿弗尔 Le Havre', region: 'EU' },
  GBFXT: { name: '费力克斯托 Felixstowe', region: 'UK' },
  GBSOU: { name: '南安普顿 Southampton', region: 'UK' },
  ITGOA: { name: '热那亚 Genoa', region: 'MED' },
  ESBCN: { name: '巴塞罗那 Barcelona', region: 'MED' },
  GRPIR: { name: '比雷埃夫斯 Piraeus', region: 'MED' },
  SGSIN: { name: '新加坡 Singapore', region: 'SEA' },
  MYPKG: { name: '巴生 Port Klang', region: 'SEA' },
  THLCH: { name: '林查班 Laem Chabang', region: 'SEA' },
  VNSGN: { name: '胡志明 Ho Chi Minh', region: 'SEA' },
  JPTYO: { name: '东京 Tokyo', region: 'JP' },
  JPUKB: { name: '大阪 Osaka', region: 'JP' },
  KRPUS: { name: '釜山 Busan', region: 'KR' },
  INNSA: { name: '那瓦西瓦 Nhava Sheva', region: 'IN' },
  INMUN: { name: '蒙德拉 Mundra', region: 'IN' },
  AEJEA: { name: '杰贝阿里 Jebel Ali', region: 'ME' },
  SADMM: { name: '达曼 Dammam', region: 'ME' },
  AUSYD: { name: '悉尼 Sydney', region: 'AU' },
  AUMEL: { name: '墨尔本 Melbourne', region: 'AU' },
  BRSSZ: { name: '桑托斯 Santos', region: 'LATAM' },
  MXZLO: { name: '曼萨尼约 Manzanillo', region: 'LATAM' },
  ZADUR: { name: '德班 Durban', region: 'AF' },
  CAVAN: { name: '温哥华 Vancouver', region: 'CA' }
};
const PORT_KEYS = Object.keys(PORTS);

// ==========================================================================
// 二、目的港费用项
// ==========================================================================
// 单位口径：
//   PER_CTN      按箱收（区分 20/40）
//   PER_SHIPMENT 按票收（与箱数无关）
//   PER_VALUE    按货值比例收（美线法定税费）
//   PER_RT       按运费吨收（拼箱专属）
const DEST_ITEMS = {
  DTHC: { name: '目的港码头操作费 DTHC', unit: 'PER_CTN', mandatory: true, who: '码头/船公司代收', note: '卸船、堆存、吊柜的基础操作费。美西 40HQ 显著高于其它区域。' },
  DO: { name: '换单费 D/O', unit: 'PER_SHIPMENT', mandatory: true, who: '船公司/目的港代理', note: '凭提单换提货单，每票一次。' },
  CUSTOMS: { name: '进口清关代理费', unit: 'PER_SHIPMENT', mandatory: true, who: '报关行', note: '申报、审单、查验配合、放行。敏感货/食品/化妆品更高。' },
  MANIFEST: { name: '舱单申报费 ENS/AMS/ISF', unit: 'PER_SHIPMENT', mandatory: false, who: '报关行代录', note: '欧线 ENS、美线 AMS+ISF。**漏报会被海关罚款**，不是可选项。' },
  ISPS: { name: '港口安保费 ISPS', unit: 'PER_SHIPMENT', mandatory: false, who: '政府定价项目', note: '固定收取，属政府定价，通常无可议价空间。' },
  DELIVERY: { name: '目的港派送/拖车', unit: 'PER_SHIPMENT', mandatory: false, who: '车行', note: '码头至收货人。偏远地区加收 50%–200%。' },
  FUMIGATION: { name: '木质包装熏蒸费', unit: 'PER_CTN', mandatory: false, who: '检疫', note: '实木包装未做 IPPC 处理则在港强制熏蒸。本可在起运地花几十元解决。' },
  INSPECTION: { name: '海关查验辅助费', unit: 'PER_CTN', mandatory: false, who: '码头/查验场', note: '吊柜移位、拆箱、仓储看管。查验率高的品类需预留。' },
  PIERPASS: { name: 'Pier Pass 清洁卡车费', unit: 'PER_CTN', mandatory: false, who: '港方', note: '美西洛杉矶/长滩特有。' },
  LCL_CFS: { name: '拆箱分拨费 CFS', unit: 'PER_SHIPMENT', mandatory: false, who: '目的港货运站', note: '拼箱专属。有最低收费，小票货的费率最不划算。' },
  LCL_WASH: { name: '拼箱洗箱费', unit: 'PER_RT', mandatory: false, who: '货运站', note: '拼箱专属，按运费吨。' },
  MPF: { name: 'MPF 货值处理费', unit: 'PER_VALUE', mandatory: false, who: '美国海关', note: '美线法定，按 CIF 货值 0.3464%，最低约 USD 31.67。' },
  HMF: { name: 'HMF 港口维护费', unit: 'PER_VALUE', mandatory: false, who: '美国海关', note: '美线法定，按货值 0.125%。海运进口必有。' }
};
const DEST_ITEM_KEYS = Object.keys(DEST_ITEMS);

// 区域 × 费用项 → [20尺低, 20尺高, 40尺低, 40尺高]（PER_CTN）或 [低, 高]（其它单位）
// 来源是 2026 年各家公开费率资料与货代行业公开整理的区间，取交集保守值。
const REGION_RATES = {
  USWC: { DTHC: [250, 450, 400, 1000], FUMIGATION: [100, 200, 100, 200], INSPECTION: [500, 2000, 500, 2000], PIERPASS: [50, 100, 50, 100], DO: [80, 150], CUSTOMS: [150, 300], MANIFEST: [55, 130], ISPS: [15, 30], DELIVERY: [250, 600] },
  USEC: { DTHC: [250, 450, 400, 900], FUMIGATION: [100, 200, 100, 200], INSPECTION: [500, 2000, 500, 2000], DO: [80, 150], CUSTOMS: [150, 300], MANIFEST: [55, 130], ISPS: [15, 30], DELIVERY: [250, 600] },
  USGC: { DTHC: [250, 450, 400, 900], FUMIGATION: [100, 200, 100, 200], INSPECTION: [500, 2000, 500, 2000], DO: [80, 150], CUSTOMS: [150, 300], MANIFEST: [55, 130], ISPS: [15, 30], DELIVERY: [250, 600] },
  EU: { DTHC: [150, 250, 250, 400], FUMIGATION: [100, 200, 100, 200], INSPECTION: [400, 1500, 400, 1500], DO: [50, 120], CUSTOMS: [100, 250], MANIFEST: [25, 40], ISPS: [10, 30], DELIVERY: [150, 400] },
  MED: { DTHC: [150, 250, 250, 400], FUMIGATION: [100, 200, 100, 200], INSPECTION: [400, 1500, 400, 1500], DO: [50, 120], CUSTOMS: [100, 250], MANIFEST: [25, 40], ISPS: [10, 30], DELIVERY: [150, 400] },
  UK: { DTHC: [150, 250, 250, 400], FUMIGATION: [100, 200, 100, 200], INSPECTION: [400, 1500, 400, 1500], DO: [60, 130], CUSTOMS: [150, 300], MANIFEST: [25, 45], ISPS: [10, 30], DELIVERY: [150, 400] },
  SEA: { DTHC: [80, 200, 120, 300], FUMIGATION: [80, 150, 80, 150], INSPECTION: [200, 800, 200, 800], DO: [40, 100], CUSTOMS: [60, 150], MANIFEST: [20, 35], ISPS: [10, 25], DELIVERY: [80, 250] },
  JP: { DTHC: [120, 250, 180, 350], FUMIGATION: [100, 180, 100, 180], INSPECTION: [300, 1000, 300, 1000], DO: [50, 110], CUSTOMS: [100, 220], MANIFEST: [20, 35], ISPS: [10, 25], DELIVERY: [150, 400] },
  KR: { DTHC: [120, 250, 180, 350], FUMIGATION: [100, 180, 100, 180], INSPECTION: [300, 1000, 300, 1000], DO: [50, 110], CUSTOMS: [100, 220], MANIFEST: [20, 35], ISPS: [10, 25], DELIVERY: [150, 400] },
  IN: { DTHC: [100, 200, 150, 300], FUMIGATION: [80, 150, 80, 150], INSPECTION: [300, 1000, 300, 1000], DO: [50, 120], CUSTOMS: [80, 200], MANIFEST: [20, 35], ISPS: [10, 25], DELIVERY: [100, 300] },
  ME: { DTHC: [120, 250, 180, 350], FUMIGATION: [80, 150, 80, 150], INSPECTION: [300, 1000, 300, 1000], DO: [50, 120], CUSTOMS: [80, 200], MANIFEST: [20, 35], ISPS: [10, 25], DELIVERY: [100, 300] },
  AU: { DTHC: [180, 320, 280, 480], FUMIGATION: [100, 200, 100, 200], INSPECTION: [400, 1500, 400, 1500], DO: [60, 130], CUSTOMS: [120, 280], MANIFEST: [25, 45], ISPS: [10, 30], DELIVERY: [150, 450] },
  LATAM: { DTHC: [200, 400, 300, 600], FUMIGATION: [80, 150, 80, 150], INSPECTION: [300, 1200, 300, 1200], DO: [60, 140], CUSTOMS: [120, 300], MANIFEST: [25, 45], ISPS: [10, 30], DELIVERY: [150, 450] },
  AF: { DTHC: [200, 400, 300, 600], FUMIGATION: [80, 150, 80, 150], INSPECTION: [300, 1200, 300, 1200], DO: [60, 140], CUSTOMS: [120, 320], MANIFEST: [25, 45], ISPS: [10, 30], DELIVERY: [150, 450] },
  CA: { DTHC: [200, 380, 320, 550], FUMIGATION: [100, 200, 100, 200], INSPECTION: [400, 1500, 400, 1500], DO: [70, 140], CUSTOMS: [130, 280], MANIFEST: [30, 60], ISPS: [10, 30], DELIVERY: [200, 500] }
};

// 美线法定：按货值比例，与区域无关，只有美国有
const US_STATUTORY = {
  MPF: { rate: 0.003464, min: 31.67, name: 'MPF 货值处理费' },
  HMF: { rate: 0.00125, min: 0, name: 'HMF 港口维护费' }
};
// 拼箱专属费率：拼箱的目的港费用是「低海运费 + 高目的港费」的重灾区，单独给
const LCL_RATES = { LCL_CFS: [48, 150], LCL_WASH: [9, 9] };

// ==========================================================================
// 三、免堆期 / 免箱期与阶梯费率（D&D）
// ==========================================================================
// 这是本模块里最值钱也最容易搞错的一块。
// 三个反直觉的事实，任何一条搞错都是几千美元：
//   1. **免堆期起算点是卸船日，不是到港日，也不是靠泊日**。船 1 号到港、排队 5 天、
//      6 号卸船，免费期从 6 号（或 7 号）才起算。排队卸船的时间**不计入**——
//      但反过来，绝大多数船司对港口拥堵**也不顺延**免费期。
//   2. **滞港与滞箱是两笔钱，起算点不同**：滞港算到提柜为止，滞箱从提柜起算。
//      提离码头那一刻，滞港停表、滞箱起表。
//   3. **海关扣货不停表**。柜子被海关扣着，绝大多数船司照样计滞港。
//      这条每年吃掉外贸人最多的钱，因为他们以为「不是我的错就不用付」。
const DD_CLOCK_RULES = [
  { id: 'DEM_START', text: '滞港（Demurrage）免费期自**卸船当日或次日**起算，不是到港日，也不是靠泊日。船到港后排队等泊的时间不计入。' },
  { id: 'DET_START', text: '滞箱（Detention）免费期自**提柜离港（gate-out）次日**起算，到还空箱为止。' },
  { id: 'SPLIT', text: '滞港与滞箱可叠加但时序衔接：提离码头 → 滞港停表、滞箱起表。美欧通常顺序计收。' },
  { id: 'IN_BOTH', text: '**印度例外**：滞港与滞箱会同时计收，总成本控制难度高于美欧。' },
  { id: 'CUSTOMS_HOLD', text: '**海关扣货不停表**：绝大多数船司在海关查验/扣货期间照常计滞港，须另行申请豁免（waiver）。' },
  { id: 'CONGESTION', text: '**港口拥堵不顺延**：免费期是固定额度，不因拥堵自动延长。仅罢工/天灾有官方公告顺延时才可能豁免，且需主动申请。' },
  { id: 'CALENDAR', text: '多数按自然日计算（周末与法定假日照计）；MSC 部分港口按工作日。这一条能造成 0 与 2 个计费日的差别。' },
  { id: 'COMBINED', text: '部分船司提供 Combined D&D（总免费期不分滞港滞箱），以合约或提单注记为准，与分段计收结果差异很大。' }
];

// 承运商美西 40HC 公示费规（D&D 全球最贵的区域，把它单独列出是因为它是争议高发地）。
// 阶梯写法：[起算日, 截止日(null 表示到底), 20尺日费率, 40尺日费率]
// 20 尺未在公开费表中逐项公示的，按 40 尺的 60% 折算并标 derived20，避免假装有精确数据源。
const DERIVED_20_FACTOR = 0.6;
const DD_CARRIER_TARIFF_USWC = {
  MAERSK: {
    name: '马士基 Maersk', free: { dem: 4, det: 7 }, basis: 'free-time basis: calendar days; clock starts 00:01 day after available-for-pickup',
    dem: [[5, 8, 180, 300], [9, 13, 207, 345], [14, null, 237, 395]],
    det: [[5, 8, 126, 210], [9, 12, 156, 260], [13, null, 174, 290]],
    derived20: true
  },
  MSC: {
    name: '地中海航运 MSC', free: { dem: 4, det: 7 }, basis: '免堆按工作日计（4 working days），与多数船司按自然日不同',
    dem: [[5, 9, 48, 80], [10, null, 90, 150]],
    det: [[5, 8, 111, 185], [9, 11, 126, 210], [12, null, 150, 250]],
    derived20: true
  },
  CMA: {
    name: '达飞 CMA CGM', free: { dem: 4, det: 7 },
    dem: [[5, 9, 171, 285], [10, 14, 207, 345], [15, null, 231, 385]],
    det: [[5, 9, 156, 260], [10, null, 195, 325]],
    derived20: true
  },
  COSCO: {
    name: '中远海运 COSCO', free: { dem: 4, det: 7 },
    dem: [[5, 8, 141, 235], [9, 12, 183, 305], [13, null, 213, 355]],
    det: [[5, 8, 123, 205], [9, null, 165, 275]],
    derived20: true
  },
  HPL: {
    name: '赫伯罗特 Hapag-Lloyd', free: { dem: 5, det: 7 },
    dem: [[6, 10, 147, 245], [11, null, 237, 395]],
    det: [[6, 9, 111, 185], [10, null, 156, 260]],
    derived20: true
  },
  ONE: {
    name: '海洋网联 ONE', free: { dem: 5, det: 7 },
    dem: [[6, 10, 150, 250], [11, null, 231, 385]],
    det: [[6, 9, 110, 185], [10, null, 155, 260]],
    derived20: true
  }
};
const DD_CARRIER_KEYS = Object.keys(DD_CARRIER_TARIFF_USWC);

// 区域默认免期与阶梯（未指定船司 / 船司不在上表时用）。
// 阶梯取区域公开区间中位，输出时会被标注为区域基准而非某船司公示价。
const DD_REGION_DEFAULT = {
  USWC: { free: { dem: 4, det: 5 }, dem: [[5, 8, 150, 250], [9, null, 250, 400]], det: [[6, 10, 110, 185], [11, null, 165, 275]] },
  USEC: { free: { dem: 5, det: 7 }, dem: [[6, 9, 120, 200], [10, null, 200, 320]], det: [[8, 12, 90, 150], [13, null, 135, 225]] },
  USGC: { free: { dem: 5, det: 7 }, dem: [[6, 9, 120, 200], [10, null, 200, 320]], det: [[8, 12, 90, 150], [13, null, 135, 225]] },
  EU: { free: { dem: 5, det: 7 }, dem: [[6, 9, 100, 170], [10, null, 170, 280]], det: [[8, 12, 75, 130], [13, null, 120, 200]] },
  MED: { free: { dem: 5, det: 7 }, dem: [[6, 9, 100, 170], [10, null, 170, 280]], det: [[8, 12, 75, 130], [13, null, 120, 200]] },
  UK: { free: { dem: 5, det: 7 }, dem: [[6, 9, 105, 175], [10, null, 175, 290]], det: [[8, 12, 80, 135], [13, null, 125, 210]] },
  SEA: { free: { dem: 3, det: 3 }, dem: [[4, 7, 50, 90], [8, null, 80, 140]], det: [[4, 7, 35, 60], [8, null, 55, 95]] },
  JP: { free: { dem: 5, det: 5 }, dem: [[6, 10, 90, 150], [11, null, 150, 250]], det: [[6, 10, 60, 100], [11, null, 100, 170]] },
  KR: { free: { dem: 5, det: 5 }, dem: [[6, 10, 90, 150], [11, null, 150, 250]], det: [[6, 10, 60, 100], [11, null, 100, 170]] },
  IN: { free: { dem: 4, det: 4 }, dem: [[5, 8, 75, 130], [9, null, 130, 220]], det: [[5, 8, 60, 100], [9, null, 100, 170]] },
  ME: { free: { dem: 4, det: 5 }, dem: [[5, 8, 70, 120], [9, null, 120, 200]], det: [[6, 10, 50, 85], [11, null, 85, 140]] },
  AU: { free: { dem: 5, det: 7 }, dem: [[6, 10, 110, 180], [11, null, 180, 300]], det: [[8, 12, 80, 140], [13, null, 130, 220]] },
  LATAM: { free: { dem: 4, det: 5 }, dem: [[5, 8, 90, 150], [9, null, 150, 250]], det: [[6, 10, 60, 100], [11, null, 100, 170]] },
  AF: { free: { dem: 4, det: 5 }, dem: [[5, 8, 90, 150], [9, null, 150, 250]], det: [[6, 10, 60, 100], [11, null, 100, 170]] },
  CA: { free: { dem: 5, det: 7 }, dem: [[6, 10, 120, 200], [11, null, 200, 330]], det: [[8, 12, 90, 150], [13, null, 140, 230]] }
};

const CONTAINER_KEYS = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];

// ==========================================================================
// 四、收货人的法定抗辩权（本模块最被低估的一块）
// ==========================================================================
// 美国 FMC 关于 D&D 开票的规则 2026 年已全面生效，且 2026-01 因法院判决移除了其中一部分。
// 这意味着：**知道规则的人能合法拒付，不知道的人只能照付**。
// 这是典型的「未设门的事实」——它写在联邦法规里，但没有货运软件会告诉你。
const DISPUTE_RIGHTS = {
  US: {
    authority: 'FMC（美国联邦海事委员会）',
    status: '2026 年已进入完整执行期；2026-01 因法院判决移除了规则的一部分，使用前请核对现行版本',
    rights: [
      { id: 'INVOICE_30D', text: '承运人/码头必须在费用发生后 **30 日历日内**开票。逾期开票会实质性削弱其收款能力。', how: '收到账单先看开票日期与费用发生日期，超 30 天即书面提出抗辩。' },
      { id: 'BILLED_PARTY', text: '**只能向合同方**（提单上记载的托运人或货代）**或收货人**开票。承运人无权向与这批货无关的第三方开票。', how: '如果你不是提单合同方也不是收货人，可直接退回账单。' },
      { id: 'INVOICE_CONTENT', text: '每张 D&D 发票必须包含：**箱号、免费期起止日期、适用费率、计费依据**。', how: '缺任一项 → 被开票方无付款义务。这是最常用也最有效的一条。' },
      { id: 'TIMESTAMP_EVIDENCE', text: '留存所有 gate-in/gate-out 时间戳、免费期约定与承运人沟通记录。', how: '争议发生时，举证责任在主张费用的一方。' }
    ]
  },
  EU: {
    authority: '无统一机构，由成员国分散监管',
    status: '无欧盟统一开票标准，各国差异大',
    rights: [
      { id: 'TARIFF_REQUEST', text: '要求承运人出示**公示费率表（tariff）**并说明适用条款。', how: '拿不到公示依据的费用项可要求撤销。' },
      { id: 'CONTRACT_FREEDAYS', text: '有年度合约的客户通常可谈得比公示费率更多的免费天数。', how: '订舱前谈，货到后再谈基本无效。' }
    ]
  },
  IN: {
    authority: '无 FMC 对等机构',
    status: '滞港与滞箱同时计收，争议需通过当地代理协调',
    rights: [
      { id: 'SIMULTANEOUS', text: '印度允许滞港与滞箱**同时**计收，总成本高于美欧。', how: '订舱前务必确认合并免费期（Combined D&D）是否可用。' }
    ]
  },
  DEFAULT: {
    authority: '当地港方/承运人公示费率',
    status: '以当地公示费规为准',
    rights: [
      { id: 'TARIFF_REQUEST', text: '要求出示公示费率表与计费依据，无依据的「操作费/管理费/加急费」可拒付。', how: '书面要求，保留往来记录。' }
    ]
  }
};

// 常见的目的港乱收费手法（与起运地 QuoteXRay 的检测互补：XRay 管起运港，这里管目的港）
const OVERCHARGE_PATTERNS = [
  { id: 'DUP_CHARGE', name: '重复收费', desc: 'DTHC 收两次、文件费同时按票与按柜收', action: '直接拒付重复项，要求提供唯一计费依据' },
  { id: 'BUNDLED_FEE', name: '打包杂费', desc: '「操作费 / 管理费 / 加急费 / 系统费」等无官方依据的虚构费项', action: '要求逐项出具公示依据，拿不出即拒付' },
  { id: 'INFLATED_RATE', name: '虚高费率', desc: 'DTHC、清关费高于市场区间 20% 以上', action: '用本接口的基准区间对照，超出部分要求说明' },
  { id: 'FORCED_BROKER', name: '强制捆绑', desc: '不选用其指定清关行就加价', action: '书面拒绝捆绑条款，自行指定清关行' },
  { id: 'LCL_TRAP', name: '拼箱低收高收', desc: '拼箱海运费报极低、目的港按 CBM 高价回收', action: '订舱前要求目的港 CFS 费率与最低收费书面确认' }
];

// ==========================================================================
// 工具函数
// ==========================================================================
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d === undefined ? 0 : d); }
function round2(n) { return Math.round(n * 100) / 100; }

/**
 * 业务数值的严格入口。
 * `num(v, default)` 只适合读取历史数据/非关键展示；金额、箱量、运费吨一律走这里，
 * 否则 Number('')===0、Number([])===0、Number([5000])===5000 会把坏输入伪装成正常数据。
 */
function strictNumber(v, path, opts) {
  const o = opts || {};
  const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  if (empty) {
    if (o.required) {
      const e = new Error(path + ' 必填，请填写数字。'); e.status = 422; e.code = o.requiredCode || 'number_required';
      e.extra = { path, received: v }; throw e;
    }
    return o.defaultValue;
  }
  if ((typeof v !== 'number' && typeof v !== 'string') || typeof v === 'boolean') {
    const e = new Error(path + ' 不是有效数字（收到 ' + JSON.stringify(v) + '）。请只填写数字，不要传数组、布尔值或对象。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v }; throw e;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) {
    const e = new Error(path + ' 不是有效数字（收到 ' + JSON.stringify(v) + '）。请不要带单位、千分位逗号或中文数字。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v }; throw e;
  }
  if (o.integer && !Number.isInteger(n)) {
    const e = new Error(path + ' 必须是整数（收到 ' + JSON.stringify(v) + '）。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v }; throw e;
  }
  if (o.min !== undefined && n < o.min) {
    const e = new Error(path + ' 不能小于 ' + o.min + '（收到 ' + n + '）。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v, min: o.min }; throw e;
  }
  if (o.exclusiveMin !== undefined && n <= o.exclusiveMin) {
    const e = new Error(path + ' 必须大于 ' + o.exclusiveMin + '（收到 ' + n + '）。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v, exclusiveMin: o.exclusiveMin }; throw e;
  }
  if (o.max !== undefined && n > o.max) {
    const e = new Error(path + ' 不能大于 ' + o.max + '（收到 ' + n + '）。');
    e.status = 422; e.code = o.code || 'invalid_number'; e.extra = { path, received: v, max: o.max }; throw e;
  }
  return n;
}

// 解析日期：接受 ISO 字符串 / 时间戳 / YYYY-MM-DD，返回 UTC 天序号（整数）。
// 为什么按 UTC 天而不是毫秒：免费期按自然日算，跨时区用毫秒差会出现 0.9 天算成 0 天、
// 1.1 天算成 1 天的边界抖动。取整到天是行业口径，也避免了「同一票货在不同时区算出不同钱数」。
function dayIndex(v) {
  if (v == null || v === '') return null;
  let ms;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    ms = v;
  } else if (/^\d+$/.test(String(v))) {
    ms = Number(v);
    if (!Number.isFinite(ms)) return null;
  } else {
    const s = String(v).trim();
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      const y = Number(m[1]), mon = Number(m[2]), day = Number(m[3]);
      const t = Date.UTC(y, mon - 1, day);
      const d = new Date(t);
      // Date.UTC 会把 2026-02-30 自动滚成 03-02；业务日期不能让运行时替用户猜。
      if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mon - 1 || d.getUTCDate() !== day) return null;
      return Math.floor(t / 86400000);
    }
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return null;
    ms = t;
  }
  return Math.floor(ms / 86400000);
}
function readDayField(o, key, label, required) {
  const raw = o[key];
  const empty = raw === undefined || raw === null || raw === '';
  if (empty) {
    if (!required) return null;
    const e = new Error(label + '必填，请按 YYYY-MM-DD 填写。');
    e.status = key === 'dischargeAt' ? 400 : 422; e.code = key === 'dischargeAt' ? 'discharge_required' : 'date_required';
    e.extra = key === 'dischargeAt'
      ? { path: key, received: raw, hint: '免堆期起算点是卸船日，不是到港日也不是靠泊日。请传 dischargeAt（YYYY-MM-DD）' }
      : { path: key, received: raw };
    throw e;
  }
  const day = dayIndex(raw);
  if (day == null) {
    const e = new Error(label + '不是有效日期（收到 ' + JSON.stringify(raw) + '）。请按 YYYY-MM-DD 填写真实存在的日期。');
    e.status = 422; e.code = 'invalid_date'; e.extra = { path: key, received: raw }; throw e;
  }
  return day;
}
function dateOrderError(message, extra) {
  const e = new Error(message); e.status = 422; e.code = 'invalid_date_order'; e.extra = extra || {}; return e;
}
function dayIndexToStr(i) {
  if (i == null) return null;
  return new Date(i * 86400000).toISOString().slice(0, 10);
}

function normContainerType(t) {
  const s = String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return '40HQ';
  if (s.indexOf('LCL') >= 0) return 'LCL';
  if (s.indexOf('45') >= 0) return '45HQ';
  if (s.indexOf('20') >= 0) return '20GP';
  return '40HQ';
}
function is40(t) { return t === '40GP' || t === '40HQ' || t === '45HQ'; }

function resolvePort(p) {
  if (!p) return null;
  const key = String(p).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (PORTS[key]) return { code: key, name: PORTS[key].name, region: PORTS[key].region };
  // 允许直接传中文/英文港口名或区域码，方便 agent 与人工都能用
  const byName = PORT_KEYS.find(k => PORTS[k].name.indexOf(String(p)) >= 0 || String(p).indexOf(PORTS[k].name) >= 0);
  if (byName) return { code: byName, name: PORTS[byName].name, region: PORTS[byName].region };
  const rk = String(p).toUpperCase();
  if (REGIONS[rk]) return { code: rk, name: REGIONS[rk].name, region: rk };
  // 国别兜底：只传了国家名也能落到区域
  const byCountry = REGION_KEYS.find(k => REGIONS[k].country === rk);
  if (byCountry) return { code: byCountry, name: REGIONS[byCountry].name, region: byCountry };
  return null;
}

// 贸易条款 → 目的港费用由谁承担。
// 这条决定 DDP/DDU 报价会不会亏：卖方在 DAP 下要承担到目的地交货前的一切费用，
// 却**不承担进口关税**——很多人报 DDP 时忘了这一条，把关税也包进去了。
const TERM_PAYER = {
  EXW: 'CONSIGNEE', FCA: 'CONSIGNEE', FOB: 'CONSIGNEE',
  CFR: 'CONSIGNEE', 'C&F': 'CONSIGNEE', CIF: 'CONSIGNEE',
  CPT: 'CONSIGNEE', CIP: 'CONSIGNEE',
  DAP: 'SELLER', DDU: 'SELLER', DDP: 'SELLER'
};
const TERM_KEYS = Object.keys(TERM_PAYER);

function normTerm(t) {
  const s = String(t || '').toUpperCase().replace(/\s/g, '');
  if (s === 'C+F' || s === 'CF' || s === 'CNF') return 'CFR';
  return TERM_PAYER[s] ? s : null;
}

// ==========================================================================
// 五、目的港费用预估
// ==========================================================================
/**
 * 预估一票货在目的港要花多少钱。
 * 输出永远是区间 + 逐项依据，不给单点值——单点值会让货主拿它去签合同，那是误用。
 */
function estimate(opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  if (!port) {
    const e = new Error('unknown_port'); e.status = 400; e.code = 'unknown_port';
    e.extra = { knownPorts: PORT_KEYS.length, knownRegions: REGION_KEYS.length, hint: '可传港口代码（NLRTM）、港口名（鹿特丹）或区域码（EU）' };
    throw e;
  }
  const region = port.region;
  const mode = String(o.containerMode || (normContainerType(o.containerType) === 'LCL' ? 'LCL' : 'FCL')).toUpperCase() === 'LCL' ? 'LCL' : 'FCL';
  const ctn = mode === 'LCL' ? 'LCL' : normContainerType(o.containerType);
  const qty = strictNumber(o.containerQty, '箱数 containerQty', { defaultValue: 1, integer: true, min: 1, max: 999, code: 'invalid_container_qty' });
  const term = normTerm(o.tradeTerm);
  const payer = term ? TERM_PAYER[term] : null;
  const toDoor = o.delivery !== false && o.delivery !== 'false'; // 默认问到门，因为不派送也要提货，差别只在费用项
  const rr = REGION_RATES[region] || REGION_RATES.EU;
  const isUS = ['USWC', 'USEC', 'USGC'].indexOf(region) >= 0;

  const items = [];
  let low = 0, high = 0;

  function add(key, lo, hi, extra) {
    if (lo == null || hi == null) return;
    const meta = DEST_ITEMS[key];
    const it = Object.assign({
      key, name: meta ? meta.name : key, unit: meta ? meta.unit : 'PER_SHIPMENT',
      who: meta ? meta.who : '', low: round2(lo), high: round2(hi), currency: CURRENCY,
      basis: 'REGION', mandatory: meta ? !!meta.mandatory : false
    }, extra || {});
    items.push(it);
    low += lo; high += hi;
  }

  if (mode === 'LCL') {
    // 拼箱：目的港费用按票/按运费吨，不是按箱。RT 缺失时绝不能偷偷按 1 计算，
    // 否则 8 RT 的货会拿到一份看起来完整、实际少算数倍的落地成本。
    const hasRt = !(o.revenueTons === undefined || o.revenueTons === null || String(o.revenueTons).trim() === '');
    const hasVolume = !(o.volume === undefined || o.volume === null || String(o.volume).trim() === '');
    if (!hasRt && !hasVolume) {
      const e = new Error('拼箱费用按运费吨计收，请填写 revenueTons（没有运费吨时可填体积 volume，单位 m³）。');
      e.status = 422; e.code = 'revenue_tons_required'; e.extra = { path: 'revenueTons' }; throw e;
    }
    const rt = hasRt
      ? strictNumber(o.revenueTons, '拼箱运费吨 revenueTons', { required: true, exclusiveMin: 0, code: 'invalid_revenue_tons' })
      : strictNumber(o.volume, '拼箱体积 volume（m³）', { required: true, exclusiveMin: 0, code: 'invalid_revenue_tons' });
    add('DO', LCL_RATES.LCL_CFS[0] * 0 + rr.DO[0], rr.DO[1], { name: '换单费 D/O', unit: 'PER_SHIPMENT' });
    add('CUSTOMS', rr.CUSTOMS[0], rr.CUSTOMS[1]);
    if (isUS) add('MANIFEST', rr.MANIFEST[0], rr.MANIFEST[1]);
    add('LCL_CFS', LCL_RATES.LCL_CFS[0], Math.max(LCL_RATES.LCL_CFS[1], LCL_RATES.LCL_CFS[0] * rt * 0.35), { note: '按 CBM/重量分摊，有最低收费 ' + CURRENCY + ' ' + LCL_RATES.LCL_CFS[0] });
    add('LCL_WASH', LCL_RATES.LCL_WASH[0] * rt, LCL_RATES.LCL_WASH[0] * rt, { note: '按运费吨 ' + CURRENCY + ' ' + LCL_RATES.LCL_WASH[0] + '/RT' });
    if (toDoor) add('DELIVERY', rr.DELIVERY[0] * 0.5, rr.DELIVERY[1] * 0.5, { note: '拼箱按 CBM/重量分摊后的派送部分' });
  } else {
    const idx = is40(ctn) ? 2 : 0;
    add('DTHC', rr.DTHC[idx] * qty, rr.DTHC[idx + 1] * qty, { note: '区域区间 × ' + qty + ' 箱' });
    add('DO', rr.DO[0], rr.DO[1]);
    add('CUSTOMS', rr.CUSTOMS[0] * qty, rr.CUSTOMS[1] * qty, { note: '按票收，多票需乘票数' });
    if (isUS) add('MANIFEST', rr.MANIFEST[0] * qty, rr.MANIFEST[1] * qty, { note: '美线 AMS + ISF，**漏报会被海关罚款**' });
    else if (rr.MANIFEST) add('MANIFEST', rr.MANIFEST[0], rr.MANIFEST[1], { basis: 'REGION', mandatory: false });
    add('ISPS', rr.ISPS[0] * qty, rr.ISPS[1] * qty, { note: '政府定价，无可议价空间' });
    if (region === 'USWC') add('PIERPASS', rr.PIERPASS[0] * qty, rr.PIERPASS[1] * qty, { note: '美西洛杉矶/长滩特有' });
    if (toDoor) add('DELIVERY', rr.DELIVERY[0] * qty, rr.DELIVERY[1] * qty, { note: '偏远地区另加 50%–200%' });
    if (o.woodPackage) add('FUMIGATION', rr.FUMIGATION[idx] * qty, rr.FUMIGATION[idx + 1] * qty, { note: '实木包装未做 IPPC 处理则强制熏蒸；起运地处理只要几十元' });
    if (o.inspectionExpected) add('INSPECTION', rr.INSPECTION[idx] * qty, rr.INSPECTION[idx + 1] * qty, { note: '查验为概率事件，敏感品类需预留' });
  }

  // 美线法定税费按货值计，与箱数无关。用户显式填写却填错时必须拒绝，
  // 不能把「abc」吞成 0 后漏算 MPF/HMF，还给出一份看起来正常的总价。
  const declared = strictNumber(o.declaredValueUsd, '申报货值 declaredValueUsd（USD）', { defaultValue: 0, min: 0, code: 'invalid_declared_value' });
  if (isUS && declared > 0) {
    const mpf = Math.max(declared * US_STATUTORY.MPF.rate, US_STATUTORY.MPF.min);
    const hmf = declared * US_STATUTORY.HMF.rate;
    add('MPF', mpf, mpf, { basis: 'REGULATORY', note: 'CIF 货值 0.3464%，最低 ' + CURRENCY + ' ' + US_STATUTORY.MPF.min, mandatory: true });
    add('HMF', hmf, hmf, { basis: 'REGULATORY', note: '货值 0.125%', mandatory: true });
  }

  // 谁付钱：这是 DDP 报价盈亏的分水岭
  const sellerPays = payer === 'SELLER';
  const warnings = [];
  if (term === 'DAP' || term === 'DDU') warnings.push('DAP/DDU 下卖方承担到目的地交货前的目的港费用，但**不含进口关税与增值税**——除非合同另有约定。报 DDP 时若把关税也包进去，这单大概率亏。');
  if (term === 'DDP') warnings.push('DDP 下卖方还要承担进口关税与增值税。本接口不含税费测算，税费须另按 HS 编码与目的国税率单独核。');
  if (!term) warnings.push('未提供贸易条款，无法判断费用由谁承担。建议按 FOB 口径默认由收货人承担。');
  if (mode === 'LCL') warnings.push('拼箱的目的港费用常高于整箱，且多按 CBM/运费吨计收、有最低收费。海运费低不代表落地成本低。');
  if (region === 'IN') warnings.push('印度港口滞港与滞箱会**同时**计收，与美欧的顺序计收不同，超期成本上升更快。');
  if (isUS) warnings.push('美线 ISF 须在装船前 24 小时申报，漏报会被海关罚款且通常在目的港才被发现。');

  return {
    destPort: port.code, destPortName: port.name, region, regionName: REGIONS[region] ? REGIONS[region].name : region,
    containerType: ctn, containerMode: mode, containerQty: qty, tradeTerm: term || null,
    currency: CURRENCY, asOf: TARIFF_AS_OF,
    items,
    totalLow: round2(low), totalHigh: round2(high),
    // 落在这票货头上的钱取决于贸易条款：DDP 是卖方的成本，FOB 是收货人的账单
    borneBy: sellerPays ? 'SELLER' : 'CONSIGNEE',
    borneByText: sellerPays
      ? '按 ' + term + ' 条款，这些费用由**卖方**承担（报价时必须计入成本）'
      : (term ? '按 ' + term + ' 条款，这些费用由**收货人**承担（卖方报价可不含）' : '未提供贸易条款，默认由收货人承担'),
    excludes: ['进口关税', '增值税/消费税/GST', '仓储费（超期）', '滞港费 Demurrage', '滞箱费 Detention', '查验导致的额外费用'],
    warnings,
    // 给 agent 的一句话结论
    summary: port.name + ' 目的港费用约 ' + CURRENCY + ' ' + Math.round(low) + '–' + Math.round(high)
      + '（' + (mode === 'LCL' ? '拼箱' : ctn + ' ×' + qty) + '，含' + (toDoor ? '派送' : '不派送') + '，不含关税与 D&D）'
      + (sellerPays ? '，由卖方承担' : '，由收货人承担') + '。'
  };
}

// ==========================================================================
// 六、滞港 / 滞箱计算
// ==========================================================================
function pickTariff(carrier, region) {
  const r = REGION_RATES[region] ? region : 'EU';
  const ck = String(carrier || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  let carrierKey = null;
  if (ck) {
    if (ck.indexOf('MAERSK') >= 0 || ck === 'MAEU') carrierKey = 'MAERSK';
    else if (ck.indexOf('MSC') >= 0) carrierKey = 'MSC';
    else if (ck.indexOf('CMA') >= 0) carrierKey = 'CMA';
    else if (ck.indexOf('COSCO') >= 0) carrierKey = 'COSCO';
    else if (ck.indexOf('HAPAG') >= 0 || ck === 'HPL' || ck.indexOf('HL') === 0) carrierKey = 'HPL';
    else if (ck.indexOf('ONE') >= 0) carrierKey = 'ONE';
  }
  // 美西有逐家公示费规；其它区域用区域基准（诚实标注，不假装有逐家数据）
  if (carrierKey && r === 'USWC') {
    const t = DD_CARRIER_TARIFF_USWC[carrierKey];
    return {
      source: 'CARRIER', carrierKey, carrierName: t.name, region: r,
      free: t.free, dem: t.dem, det: t.det, basis: t.basis, derived20: !!t.derived20,
      note: '美西 40HC 公示费规' + (t.derived20 ? '；20 尺按 40 尺的 ' + DERIVED_20_FACTOR + ' 折算（公开费表未逐项公示，已标注为折算值）' : '')
    };
  }
  const d = DD_REGION_DEFAULT[r] || DD_REGION_DEFAULT.EU;
  return {
    source: 'REGION', carrierKey: carrierKey, carrierName: carrierKey ? (DD_CARRIER_TARIFF_USWC[carrierKey] || {}).name || carrierKey : null,
    region: r, free: d.free, dem: d.dem, det: d.det, basis: '区域公开费规区间',
    note: carrierKey ? '该船司在' + r + '区域无逐家公示数据，改用区域基准区间' : '未指定船司，使用区域基准区间'
  };
}

function tierSum(tiers, billableDays, is40ft) {
  if (billableDays <= 0) return { amount: 0, tiers: [] };
  const used = [];
  let amount = 0;
  // 阶梯按「绝对日」匹配：第 1 个超期日对应 tiers[0].fromDay，
  // 而不是把超期天数当 1 去匹配（那样会把第 5 天当成第 1 档之外的低价）。
  const startAbs = tiers[0][0];
  for (let d = 1; d <= billableDays; d++) {
    const abs = startAbs + d - 1;
    const hit = tiers.find(x => abs >= x[0] && (x[1] == null || abs <= x[1]));
    const rate = hit ? (is40ft ? hit[3] : hit[2]) : (is40ft ? tiers[tiers.length - 1][3] : tiers[tiers.length - 1][2]);
    amount += rate;
    const u = used.find(x => x.from === (hit ? hit[0] : null) && x.to === (hit ? hit[1] : null));
    if (u) { u.days += 1; u.amount = round2(u.amount + rate); }
    else used.push({ from: hit ? hit[0] : null, to: hit ? hit[1] : null, rate: round2(rate), days: 1, amount: round2(rate) });
  }
  return { amount: round2(amount), tiers: used };
}

/**
 * 滞港 + 滞箱计算。
 * 三个输入日期：卸船日（必）、提柜离港日（可空 = 还没提）、还空箱日（可空 = 还没还）。
 * 未提/未还时用 asOf 当天续算 —— 只算已发生的部分，不预测未来（避免给出「预计还要交多少」的假安心）。
 */
function ddCalc(opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  const region = port ? port.region : 'EU';
  const ctn = normContainerType(o.containerType);
  const is40ft = is40(ctn);
  const qty = strictNumber(o.containerQty, '箱数 containerQty', { defaultValue: 1, integer: true, min: 1, max: 999, code: 'invalid_container_qty' });
  const t = pickTariff(o.carrier, region);

  const discharge = readDayField(o, 'dischargeAt', '卸船日 dischargeAt', true);
  const gateOut = readDayField(o, 'gateOutAt', '提柜离港日 gateOutAt', false);
  const emptyReturn = readDayField(o, 'emptyReturnAt', '还空箱日 emptyReturnAt', false);
  const asOfInput = readDayField(o, 'asOf', '计算截止日 asOf', false);
  const asOf = asOfInput == null ? Math.floor(Date.now() / 86400000) : asOfInput;

  if (asOf < discharge) throw dateOrderError('计算截止日不能早于卸船日。', { dischargeAt: o.dischargeAt, asOf: o.asOf });
  if (gateOut != null && gateOut < discharge) throw dateOrderError('提柜离港日不能早于卸船日。', { dischargeAt: o.dischargeAt, gateOutAt: o.gateOutAt });
  if (gateOut != null && gateOut > asOf) throw dateOrderError('提柜离港日不能晚于计算截止日。', { gateOutAt: o.gateOutAt, asOf: o.asOf || dayIndexToStr(asOf) });
  if (emptyReturn != null && gateOut == null) throw dateOrderError('填写还空箱日之前，必须先填写提柜离港日。', { emptyReturnAt: o.emptyReturnAt });
  if (emptyReturn != null && emptyReturn < gateOut) throw dateOrderError('还空箱日不能早于提柜离港日。', { gateOutAt: o.gateOutAt, emptyReturnAt: o.emptyReturnAt });
  if (emptyReturn != null && emptyReturn > asOf) throw dateOrderError('还空箱日不能晚于计算截止日。', { emptyReturnAt: o.emptyReturnAt, asOf: o.asOf || dayIndexToStr(asOf) });

  // 滞港：起算 = 卸船次日为第 1 天；计到提柜日（未提则计到 asOf）
  const demEnd = gateOut == null ? asOf : gateOut;
  const demElapsed = Math.max(0, demEnd - discharge); // 从卸船日到结束日的自然日差
  const demBillable = Math.max(0, demElapsed - t.free.dem);

  // 滞箱：起算 = 提柜次日；未提柜则还没有滞箱
  let detBillable = 0;
  if (gateOut != null) {
    const detEnd = emptyReturn == null ? asOf : emptyReturn;
    detBillable = Math.max(0, (detEnd - gateOut) - t.free.det);
  }

  const dem = tierSum(t.dem, demBillable, is40ft);
  const det = tierSum(t.det, detBillable, is40ft);
  const total = round2((dem.amount + det.amount) * qty);

  const notices = [];
  if (gateOut == null) notices.push('尚未提柜：滞港仍在累积（已计至 ' + dayIndexToStr(asOf) + '）。**提离码头之前滞箱不起算**。');
  if (emptyReturn == null && gateOut != null) notices.push('尚未还空箱：滞箱仍在累积（已计至 ' + dayIndexToStr(asOf) + '）。');
  if (demBillable > 0) notices.push('已被海关扣货或遇港口拥堵？**绝大多数船司在此期间照常计滞港且不自动顺延**，需另行申请 waiver。');
  if (region === 'IN') notices.push('印度：滞港与滞箱可**同时**计收，本结果已分别计算，实际账单可能同时出现。');
  if (demBillable + detBillable >= 15) notices.push('超期已超 15 天，累计费用常见超过 ' + CURRENCY + ' 2000/柜；超 21 天常见超过 ' + CURRENCY + ' 5000/柜，可能超过货值。此时应评估弃货与转栈的成本。');

  return {
    destPort: port ? port.code : null, destPortName: port ? port.name : null, region,
    regionName: REGIONS[region] ? REGIONS[region].name : region,
    carrier: t.carrierKey, carrierName: t.carrierName, tariffSource: t.source, tariffNote: t.note,
    containerType: ctn, containerQty: qty, currency: CURRENCY, asOf: TARIFF_AS_OF,
    free: { demurrageDays: t.free.dem, detentionDays: t.free.det, combined: null },
    demurrage: {
      billableDays: demBillable, elapsedDays: demElapsed,
      amount: round2(dem.amount * qty), tiers: dem.tiers,
      clockText: '起算：卸船日 ' + (dayIndexToStr(discharge) || '—') + ' 次日起 ' + t.free.dem + ' 天免费'
    },
    detention: {
      billableDays: detBillable,
      elapsedDays: gateOut == null ? 0 : Math.max(0, (emptyReturn == null ? asOf : emptyReturn) - gateOut),
      amount: round2(det.amount * qty), tiers: det.tiers,
      clockText: gateOut == null ? '未提柜，滞箱未起算' : ('起算：提柜日 ' + dayIndexToStr(gateOut) + ' 次日起 ' + t.free.det + ' 天免费')
    },
    total, totalPerContainer: round2(dem.amount + det.amount),
    notices,
    clockRules: DD_CLOCK_RULES.map(r => ({ id: r.id, text: r.text })),
    summary: '滞港 ' + demBillable + ' 天（' + CURRENCY + ' ' + round2(dem.amount * qty) + '）+ 滞箱 ' + detBillable
      + ' 天（' + CURRENCY + ' ' + round2(det.amount * qty) + '）= ' + CURRENCY + ' ' + total
      + '。费率来源：' + (t.source === 'CARRIER' ? t.carrierName + ' 美西公示费规' : '区域基准区间') + '。'
  };
}

/**
 * 到期预警：还没超期时最有用。告诉用户「还有几天、从哪天开始计费」。
 * 这是本模块唯一一个主动型功能——其余都是用户来查。
 * 放在这里是因为：滞港费是典型的「知道的时候已经发生了」的钱。
 */
function ddWatch(opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  const region = port ? port.region : 'EU';
  const ctn = normContainerType(o.containerType);
  const is40ft = is40(ctn);
  const t = pickTariff(o.carrier, region);
  const discharge = readDayField(o, 'dischargeAt', '卸船日 dischargeAt', true);
  const asOfInput = readDayField(o, 'asOf', '预警截止日 asOf', false);
  const asOf = asOfInput == null ? Math.floor(Date.now() / 86400000) : asOfInput;
  const gateOut = readDayField(o, 'gateOutAt', '提柜离港日 gateOutAt', false);
  if (asOf < discharge) throw dateOrderError('预警截止日不能早于卸船日。', { dischargeAt: o.dischargeAt, asOf: o.asOf });
  if (gateOut != null && gateOut < discharge) throw dateOrderError('提柜离港日不能早于卸船日。', { dischargeAt: o.dischargeAt, gateOutAt: o.gateOutAt });
  if (gateOut != null && gateOut > asOf) throw dateOrderError('提柜离港日不能晚于预警截止日。', { gateOutAt: o.gateOutAt, asOf: o.asOf || dayIndexToStr(asOf) });

  const demLastFree = discharge + t.free.dem;          // 滞港最后免费日
  const demDaysLeft = demLastFree - asOf;
  const detLastFree = gateOut == null ? null : gateOut + t.free.det;
  const detDaysLeft = detLastFree == null ? null : detLastFree - asOf;

  const firstTier = t.dem[0];
  const demDaily = is40ft ? firstTier[3] : firstTier[2];
  const detFirst = t.det[0];
  const detDaily = is40ft ? detFirst[3] : detFirst[2];

  const level = demDaysLeft < 0 ? 'OVERDUE' : (demDaysLeft <= 1 ? 'CRITICAL' : (demDaysLeft <= 3 ? 'WARN' : 'OK'));
  const actions = [];
  if (level === 'OVERDUE') actions.push('已超期，立即办理提柜；同时向承运人书面申请 waiver（拥堵/罢工/海关扣货各有不同口径）');
  else if (level === 'CRITICAL') actions.push('最后免费日将至：优先安排拖车与清关，清关资料提前预审');
  else if (level === 'WARN') actions.push('启动清关预审，确认收货人已备齐资料；预约拖车');
  else actions.push('按计划推进；到港前 3 天开始跟踪卸船时间');

  return {
    destPort: port ? port.code : null, destPortName: port ? port.name : null, region,
    carrier: t.carrierKey, carrierName: t.carrierName, tariffSource: t.source,
    containerType: ctn, currency: CURRENCY, asOf: TARIFF_AS_OF,
    asOfDate: dayIndexToStr(asOf),
    demurrage: {
      freeDays: t.free.dem, lastFreeDate: dayIndexToStr(demLastFree), daysLeft: demDaysLeft,
      chargeFromDate: dayIndexToStr(demLastFree + 1), dailyRate: round2(demDaily)
    },
    detention: {
      freeDays: t.free.det,
      lastFreeDate: detLastFree == null ? null : dayIndexToStr(detLastFree),
      daysLeft: detDaysLeft,
      chargeFromDate: detLastFree == null ? null : dayIndexToStr(detLastFree + 1),
      dailyRate: round2(detDaily),
      note: gateOut == null ? '尚未提柜，滞箱未起算' : null
    },
    level, actions,
    costIfOneWeekLate: round2((demDaily * 7) + (gateOut == null ? 0 : detDaily * 7)),
    summary: '滞港免费期至 ' + dayIndexToStr(demLastFree) + '，剩余 ' + demDaysLeft + ' 天（'
      + (level === 'OVERDUE' ? '已超期' : level === 'CRITICAL' ? '紧急' : level === 'WARN' ? '需关注' : '充裕')
      + '）。超期首日费率约 ' + CURRENCY + ' ' + round2(demDaily) + '/天。'
  };
}

// ==========================================================================
// 七、账单反查：收到的目的港账单对不对
// ==========================================================================
// 这是「敢被穿透」在目的港侧的兑现：货主拿到账单后逐项对照市场区间。
// 与起运港的 QuoteXRay 分工明确——XRay 管「报价会不会加钱」，这里管「账单是不是收多了」。
function billCheck(opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  const region = port ? port.region : 'EU';
  const rr = REGION_RATES[region] || REGION_RATES.EU;
  const ctn = normContainerType(o.containerType);
  const idx = is40(ctn) ? 2 : 0;
  const items = Array.isArray(o.items) ? o.items : [];
  if (!items.length) {
    const e = new Error('items_required'); e.status = 400; e.code = 'items_required';
    throw e;
  }

  const seen = {};
  const findings = [];
  let total = 0, overTotal = 0;

  items.forEach((it, itemIndex) => {
    const key = String(it.key || it.name || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
    const amount = strictNumber(it.amount, '账单第 ' + (itemIndex + 1) + ' 项（' + (key || '未命名') + '）金额', {
      required: true, code: 'invalid_bill_amount'
    });
    const meta = DEST_ITEMS[key] || null;
    total += amount;

    if (seen[key]) {
      findings.push({ key, level: 'BLOCK', pattern: 'DUP_CHARGE', name: '重复收费', amount, text: '同一费用项出现多次，只应收取一次' });
      overTotal += amount;
    }
    seen[key] = (seen[key] || 0) + 1;

    if (!meta) {
      // 认不出的费用项：行业里「操作费/管理费/加急费/系统费」几乎都是无依据的虚构项
      findings.push({ key: key || 'UNKNOWN', level: 'WARN', pattern: 'BUNDLED_FEE', name: '无法归类的费用项', amount, text: '该费用不在目的港常规收费项内。若为「操作费/管理费/加急费/系统费」，属无官方依据的打包杂费，可要求出具公示依据，拿不出即可拒付' });
      return;
    }

    let lo = null, hi = null;
    if (meta.unit === 'PER_CTN' && rr[key]) { lo = rr[key][idx]; hi = rr[key][idx + 1]; }
    else if (meta.unit !== 'PER_CTN' && rr[key]) { lo = rr[key][0]; hi = rr[key][1]; }
    if (lo == null || hi == null) return;

    if (amount > hi * 1.2) {
      findings.push({
        key, level: 'BLOCK', pattern: 'INFLATED_RATE', name: meta.name + ' 高于市场区间 20% 以上', amount,
        market: [lo, hi], currency: CURRENCY,
        text: '实收 ' + CURRENCY + ' ' + round2(amount) + '，该区域市场区间 ' + CURRENCY + ' ' + lo + '–' + hi + '。超出部分 ' + CURRENCY + ' ' + round2(amount - hi) + '，可要求说明'
      });
      overTotal += (amount - hi);
    } else if (amount < lo * 0.5) {
      findings.push({ key, level: 'INFO', pattern: 'LOW', name: meta.name + ' 低于市场区间下限', amount, market: [lo, hi], text: '明显低于市场价时须警惕：可能是起运港低价揽货、目的港在别处补回。请核对整单总成本' });
    } else {
      findings.push({ key, level: 'OK', pattern: null, name: meta.name, amount, market: [lo, hi], text: '在市场区间内' });
    }
  });

  const blocking = findings.filter(f => f.level === 'BLOCK');
  // 无法归类的费用项单独计数：它是乱收费的头号手法（「操作费/管理费/加急费」），
  // 之所以不判 BLOCK 而只算可疑，是因为确实存在少数合理但冷门的费项——
  // 误判 BLOCK 会让货主拿着这份结果去闹，反而损害工具的可信度。
  const unknown = findings.filter(f => f.pattern === 'BUNDLED_FEE');
  return {
    destPort: port ? port.code : null, destPortName: port ? port.name : null, region,
    containerType: ctn, currency: CURRENCY, asOf: TARIFF_AS_OF,
    itemCount: items.length, total: round2(total),
    findings,
    blocking: blocking.length, unknownCount: unknown.length, suspiciousAmount: round2(overTotal),
    verdict: blocking.length ? 'DISPUTABLE' : (unknown.length ? 'REVIEW' : 'ACCEPTABLE'),
    patterns: OVERCHARGE_PATTERNS,
    summary: [
      blocking.length
        ? '发现 ' + blocking.length + ' 项可抗辩问题，涉及金额约 ' + CURRENCY + ' ' + round2(overTotal) + '，建议书面异议。'
        : '未发现明显超收。',
      unknown.length
        ? '另有 ' + unknown.length + ' 项无法归类到目的港常规收费项：若为「操作费/管理费/加急费/系统费」，属无官方依据的打包杂费，可要求出具公示依据。'
        : '',
      '共 ' + items.length + ' 项，合计 ' + CURRENCY + ' ' + round2(total) + '。'
    ].filter(Boolean).join(' ')
  };
}

// ==========================================================================
// 八、抗辩权与乱收费手法清单
// ==========================================================================
function dispute(opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  const region = port ? port.region : null;
  const country = o.country ? String(o.country).toUpperCase()
    : (region ? REGIONS[region].country : (o.destPort ? null : null));
  const key = country === 'US' ? 'US' : (country === 'IN' ? 'IN' : (region && ['EU', 'MED', 'UK'].indexOf(region) >= 0 ? 'EU' : 'DEFAULT'));
  const r = DISPUTE_RIGHTS[key] || DISPUTE_RIGHTS.DEFAULT;
  return {
    scope: key, destPort: port ? port.code : null, destPortName: port ? port.name : null,
    authority: r.authority, status: r.status, rights: r.rights,
    overchargePatterns: OVERCHARGE_PATTERNS,
    asOf: TARIFF_AS_OF,
    note: '本清单是抗辩依据，**不构成法律意见**。美国 FMC 规则 2026-01 因法院判决有部分变动，使用前请核对现行版本。'
  };
}

// ==========================================================================
// 九、静态事实库（可被 agent 直接引用的条目）
// ==========================================================================
// 与港口事实库（pulse.js）是同一类产品：散落在老师傅脑子里的规则，全网没有结构化版本。
// 区别是港口那条是出口，这条是目的港。
const DEST_FACTS = [
  { id: 'F1', topic: '免期起算', text: '免堆期（Demurrage Free Time）自**卸船当日或次日**起算，不是到港日，也不是靠泊日。船到港后排队等泊的时间不计入免费期。', audience: ['货主', '货代'], impact: '搞错起算点会误判剩余天数，直接导致超期' },
  { id: 'F2', topic: '免期起算', text: '免箱期（Detention Free Time）自**提柜离港（gate-out）次日**起算。提离码头那一刻，滞港停表、滞箱起表。', audience: ['货主', '货代'] },
  { id: 'F3', topic: '不停表规则', text: '**海关扣货不停表**：绝大多数船司在海关查验/扣货期间照常计滞港，须另行申请 waiver。', audience: ['货主'], impact: '最常导致天价滞港费的一条' },
  { id: 'F4', topic: '不停表规则', text: '**港口拥堵不顺延**：免费期是固定额度，不因船舶排队或码头拥堵自动延长。仅罢工/天灾有官方公告时才可能豁免，且需主动申请。', audience: ['货主', '货代'] },
  { id: 'F5', topic: '费率', text: '美西 40HC 免堆期通常 4 天，滞港第 5–8 天约 USD 300/天、9–13 天约 USD 345/天、14 天以上约 USD 395/天（马士基公示口径）。', audience: ['货主', '货代'] },
  { id: 'F6', topic: '费率', text: '全球滞港费平均约 USD 100–150/柜/天，北美最高（约 USD 138/天）；美欧港口的日费率是亚洲可比港口的 10–20 倍。', audience: ['货主'] },
  { id: 'F7', topic: '累计成本', text: '超期 7 天起开始产生费用；超 14 天常见累计超过 USD 2000/柜；超 21 天常见累计超过 USD 5000/柜，可能超过货值本身。', audience: ['货主'], impact: '这是「弃货」决策的真实触发线' },
  { id: 'F8', topic: '法定抗辩权', text: '美国 FMC 规则：承运人须在费用发生后 30 日历日内开票；只能向合同方或收货人开票；发票必须含箱号、免费期起止、适用费率与计费依据，**缺项则被开票方无付款义务**。', audience: ['货主'], impact: '这是收货人最有效、也最少被使用的抗辩工具' },
  { id: 'F9', topic: '区域差异', text: '印度允许滞港与滞箱**同时**计收（美欧为顺序计收），超期总成本上升更快。', audience: ['货代', '货主'] },
  { id: 'F10', topic: '目的港费用', text: '目的港码头操作费（DTHC）：20GP 约 USD 150–250、40HQ 约 USD 250–400；美西 40HQ 可达 USD 1000 以上。', audience: ['货主', '货代'] },
  { id: 'F11', topic: '美线法定', text: '美线进口法定税费：MPF 按 CIF 货值 0.3464%（最低约 USD 31.67）、HMF 按货值 0.125%。这两项与海运费高低无关。', audience: ['货主'] },
  { id: 'F12', topic: '拼箱', text: '拼箱（LCL）是「低海运费、高目的港费」的重灾区：目的港按 CBM/运费吨计收且有最低收费（常见 USD 48/提单起）。海运费低不等于落地成本低。', audience: ['货主'] },
  { id: 'F13', topic: '木质包装', text: '实木包装未做 IPPC 处理会在目的港强制熏蒸，费用约 USD 100–200/柜；在起运地处理只要几十元人民币。', audience: ['货主', '货代'], impact: '最典型的「省小钱花大钱」' },
  { id: 'F14', topic: '贸易条款', text: 'DAP/DDU 下卖方承担到目的地交货前的目的港费用，但**不含进口关税与增值税**；DDP 下卖方还要承担关税。报 DDP 时若把关税也包进去，该单大概率亏损。', audience: ['货代'], impact: 'DDP 报价亏损的头号原因' },
  { id: 'F15', topic: '美线申报', text: '美线 ISF 须在装船前 24 小时申报，漏报会被海关罚款，且通常在目的港才被发现。', audience: ['货主', '货代'] }
];
const DEST_FACT_TOPICS = ['免期起算', '不停表规则', '费率', '累计成本', '法定抗辩权', '区域差异', '目的港费用', '美线法定', '拼箱', '木质包装', '贸易条款', '美线申报'];

function facts(opts) {
  const o = opts || {};
  let rows = DEST_FACTS.slice();
  if (o.topic) rows = rows.filter(f => f.topic === o.topic);
  if (o.audience) rows = rows.filter(f => f.audience.indexOf(o.audience) >= 0);
  return { asOf: TARIFF_AS_OF, topics: DEST_FACT_TOPICS, count: rows.length, facts: rows };
}

// ==========================================================================
// 十、目的港费用上限承诺（与 promise.js 协作）
// ==========================================================================
// 为什么要有这个：DDP 报价的死穴是目的港费用估不准。
// 货代敢承诺上限，货主才敢报 DDP；承诺要可验证，否则等于没说。
// dest.js 只负责**算出承诺内容与口径**，签名交给 promise.js——避免两处各实现一套 HMAC。
function capPayload(opts) {
  const o = opts || {};
  const est = estimate(o);
  const capAmount = strictNumber(o.capAmountUsd, '目的港费用承诺上限 capAmountUsd（USD）', {
    required: true, exclusiveMin: 0, requiredCode: 'cap_required', code: 'cap_required'
  });
  const capHigh = est.totalHigh;
  // 承诺上限低于自身预估上限 = 承诺了一个自己都可能亏的价，要明确警告而不是默默接受
  const risky = capAmount < capHigh;
  return {
    kind: 'DESTCAP',
    destPort: est.destPort, destPortName: est.destPortName, region: est.region,
    currency: CURRENCY, capAmount: round2(capAmount),
    estimatedLow: est.totalLow, estimatedHigh: est.totalHigh,
    containerType: est.containerType, containerMode: est.containerMode, containerQty: est.containerQty,
    tradeTerm: est.tradeTerm, asOf: TARIFF_AS_OF,
    headroom: round2(capAmount - capHigh),
    risky,
    warning: risky
      ? '承诺上限（' + CURRENCY + ' ' + round2(capAmount) + '）低于本系统按市场区间估出的上限（' + CURRENCY + ' ' + capHigh + '）。这不是不能承诺，而是**一旦超支要按承诺赔付**。建议上调上限或明确排除项。'
      : null,
    // 承诺必须写清排除项，否则「上限」会被解释成什么都包
    excludes: ['进口关税与增值税', '因收货人原因导致的滞港费', '因收货人原因导致的滞箱费', '海关查验产生的费用', '收货人变更产生的额外费用'],
    note: '承诺口径：仅限本系统列出的常规目的港费用项，且以收货人按时提供清关资料为前提。'
  };
}

// ==========================================================================
// 十一、登录态留存（目的港成本台账）
// ==========================================================================
// 只有把实际发生的目的港费用记下来，这台机器才有复利：
// 每记一票，这个港口的区间就多一个样本，未来能给出「这家货代在这个港的实际均值」。
function recordActual(companyId, opts) {
  const o = opts || {};
  const port = resolvePort(o.destPort || o.port || o.region);
  if (!port) {
    const e = new Error('unknown_port'); e.status = 400; e.code = 'unknown_port'; throw e;
  }
  const id = 'dsta_' + crypto.randomUUID().slice(0, 8);
  const rec = {
    id, companyId, orderRef: o.orderRef ? String(o.orderRef) : null,
    destPort: port.code, destPortName: port.name, region: port.region,
    containerType: normContainerType(o.containerType),
    containerQty: strictNumber(o.containerQty, '箱数 containerQty', { defaultValue: 1, integer: true, min: 1, max: 999, code: 'invalid_container_qty' }),
    currency: CURRENCY,
    total: round2(strictNumber(o.totalUsd, '目的港实际总额 totalUsd（USD）', { required: true, min: 0, code: 'invalid_actual_amount' })),
    ddDays: strictNumber(o.ddDays, '滞港滞箱天数 ddDays', { defaultValue: 0, integer: true, min: 0, max: 365, code: 'invalid_dd_days' }),
    ddAmount: round2(strictNumber(o.ddAmountUsd, '滞港滞箱金额 ddAmountUsd（USD）', { defaultValue: 0, min: 0, code: 'invalid_actual_amount' })),
    note: o.note ? String(o.note).slice(0, 500) : '',
    createdAt: Date.now()
  };
  if (!data.destActuals) data.destActuals = {};
  data.destActuals[id] = rec;
  return rec;
}

function listActuals(companyId, opts) {
  const o = opts || {};
  let rows = Object.values(data.destActuals || {}).filter(r => r && (!companyId || r.companyId === companyId));
  if (o.destPort) {
    const p = resolvePort(o.destPort);
    if (p) rows = rows.filter(r => r.destPort === p.code);
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  const total = rows.length;
  const money = rows.reduce((s, r) => s + r.total, 0);
  const dd = rows.reduce((s, r) => s + r.ddAmount, 0);
  return {
    total, records: rows.slice(0, num(o.limit, 50)),
    sumTotal: round2(money), sumDD: round2(dd),
    // 样本不足时不给均值——与 TrustScore 同一条铁律
    avgTotal: total >= 3 ? round2(money / total) : null,
    note: total >= 3 ? null : '样本少于 3 票，不给出平均值。平均值在小样本下会被一票异常值带偏，那不是数据，是误导。'
  };
}

module.exports = {
  CURRENCY, TARIFF_AS_OF, DERIVED_20_FACTOR,
  REGIONS, REGION_KEYS, PORTS, PORT_KEYS, REGION_RATES,
  DEST_ITEMS, DEST_ITEM_KEYS, DEST_FACTS, DEST_FACT_TOPICS,
  DD_CLOCK_RULES, DD_CARRIER_TARIFF_USWC, DD_CARRIER_KEYS, DD_REGION_DEFAULT,
  DISPUTE_RIGHTS, OVERCHARGE_PATTERNS, TERM_KEYS,
  estimate, ddCalc, ddWatch, billCheck, dispute, facts, capPayload,
  recordActual, listActuals, resolvePort, pickTariff
};
