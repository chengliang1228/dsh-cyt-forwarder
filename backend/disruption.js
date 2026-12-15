'use strict';
// ==========================================================================
// 第六期 · 订舱履约异常与变更（Booking Disruption: Roll / Amendment / Claim）
// --------------------------------------------------------------------------
// 为什么做这个：
//   前五期把「报价、目的港费用、货权、代理」都结构化了，但货代日常最痛的
//   **不是报价算错，是柜子没上船**。
//
//   调研里最刺眼的一组事实（外贸日报/百运网/仓评网，2026；上港代订舱平台公示费率）：
//   - **船公司常态超订**：放出 110%–150% 的舱位，超出的部分必然被甩；
//     被甩的顺序不是随机的——利润率低、没有约价关系、单证有瑕疵、进场晚的先被甩。
//   - 甩柜后绝大多数人直接走「退关重报」，多花几千块还多耽误一周；
//     而**已进港且已报关放行的柜子可以走「漏装」**，不必二次报关，
//     约 90% 的常规甩柜本可以走这条路。
//   - 船公司提单背面几乎都写着「有权在任何时间更换船舶、航程或港口」，
//     所以**直接向船公司索赔货物损失几乎不可能**，能争的只有操作费用减免；
//     但通过货代（NVOCC）订舱时，货代没保住舱位属于违约，**可以找货代索赔**。
//   - **新修订《中华人民共和国海商法》自 2026 年 5 月 1 日起施行**：
//     第五十一条把「迟延交付」写成了可索赔的独立请求权——
//     承运人过错致迟延，即使货物没有灭失损坏，**其他经济损失也要赔**；
//     且明定期限届满 60 日未交付的，可以认为货物已经灭失。
//     第五十二条列了 12 项免责，但承运人主张免责要自己举证（火灾除外）。
//     第二百八十四条：海上货物运输赔偿请求权**时效一年**，自应当交付之日起算。
//
//   这些事实的共同特征，和前几期一样：
//   ① 全是**组合条件**下的结论（原因 × 是否已进港 × 是否已报关 × 是否危险品 × 合同关系）；
//   ② 一年时效是硬的——**错过就没有了**，而它从「应当交付之日」起算，
//      不是从「你发现被甩那天」起算；
//   ③ 唯一能改变结果的动作发生在甩柜**之前**（成为保护柜、早进场、晚截单），
//      而不是之后。
//
// 立场声明（写进代码，因为文档会没人看）：
//   本模块站在**托运人/货主一边**。它回答的是「我怎么才能不被甩、被甩后怎么把钱要回来」，
//   不是「船公司怎么把责任撇干净」。这与 QuoteXRay、dest.js、release.js 是同一个选择。
//
// 与承诺引擎的闭环（这一期最重要的设计）：
//   《海商法》第五十一条的赔偿前提是「货物未能在**明确约定的期限内**交付」。
//   货代口头说的「大概下周开」不构成明确约定，所以索赔时第一道坎就是「约定期限在哪」。
//   四期的 promise.js 的 ETD 承诺，签了就有编号、有有效期、内容不可改、可独立重算签名——
//   它正是把「明确约定的期限」固定下来的工具。
//   所以 rollCheck 会在 CARRIER 担责时明确提示：有 ETD 承诺编号的，把它作为期限依据。
//
// 刻意不做的：
//   1. 不给法律结论，只给判断维度 + 已公开的法条与依据链接 + 「需核对现行版本」提示。
//      同一行为在不同事实下结论可能相反（比如晚进场是谁造成的），打包成结论会害人。
//   2. 不预测「这条船一定会甩你」。超订是常态但哪家柜子被甩不可预测，
//      给确定结论是撒谎；只给**风险档位 + 触发因子 + 可降险动作**。
//   3. 不代办索赔、不代发律师函。这一模块产出的是**索赔依据清单**，不是索赔服务。
// ==========================================================================

// 费率/规则快照时点。与 dest.js / release.js 同一口径：必须在响应里带上，
// 否则 agent 会把 2026-10 的公示费率当成永久事实引用。
const AS_OF = '2026-10';

// 法律版本快照。新海商法 2026-05-01 施行——这是会变的，必须显式标注生效日。
const LAW = {
  name: '中华人民共和国海商法（2025 修订）',
  effectiveFrom: '2026-05-01',
  asOf: AS_OF,
  source: '全国人大常委会公报 / 四川省商务厅转载全文 / 芜湖市司法局转载全文'
};

function err(code, status, extra) {
  const e = new Error(code);
  e.status = status || 400;
  e.code = code;
  if (extra) e.extra = extra;
  return e;
}

// ==========================================================================
// 一、甩柜原因 → 责任方
// ==========================================================================
// liable 是这一模块的主干字段：它决定后面「找谁要钱」。
// FORCE_MAJEURE 的 liable 是 NONE 而不是 CARRIER——台风罢工属于法定免责，
// 写成 CARRIER 会让人去做一场必输的索赔。
const ROLL_CAUSES = {
  OVERBOOK: {
    id: 'OVERBOOK', name: '舱位超售 / 爆舱', liable: 'CARRIER',
    why: '船公司为追求满载放出 110%–150% 的舱位，实际货物超出运力时必然有柜子上不了船。',
    action: '要船公司书面甩柜证明；要求免费改配并减免滞箱堆存费。'
  },
  VESSEL_CHANGE: {
    id: 'VESSEL_CHANGE', name: '船舶临时调整 / 换船 / 跳港', liable: 'CARRIER',
    why: '航线调整、换船或跳港导致已配载的柜子被腾出。',
    action: '确认新船名航次与 ETD，书面确认改配费由船公司承担。'
  },
  MECHANICAL: {
    id: 'MECHANICAL', name: '船舶故障 / 机械原因', liable: 'CARRIER',
    why: '船舶故障导致减载或延误。承运人通常会先主张第五十二条第（十一）项「经谨慎处理仍不能发现的船舶潜在缺陷」免责。',
    action: '要求船公司说明故障是否属于开航前谨慎处理可发现的范围——这一条举证责任在承运人。'
  },
  LATE_GATE_IN: {
    id: 'LATE_GATE_IN', name: '晚进港（未赶上进港截关）', liable: 'SHIPPER',
    why: '货物晚于港区截港时间进港，船公司按未按时备货处理。',
    action: '费用自担；立即改配最近航次并压缩滞留时长。'
  },
  DOC_LATE: {
    id: 'DOC_LATE', name: '晚截单 / VGM 晚交 / 单证错误', liable: 'SHIPPER',
    why: '补料（SI）、VGM 或报关资料晚提交或有误，属于托运人一方瑕疵。',
    action: '费用自担；这是最便宜的一类问题——提前 48 小时提交即可避免。'
  },
  CUSTOMS_HOLD: {
    id: 'CUSTOMS_HOLD', name: '海关查验 / 扣留未放行', liable: 'SHIPPER',
    why: '货物未取得放行，无法装船。',
    action: '配合查验；如查验非因申报错误引起，可主张部分费用减免。'
  },
  MISDECLARED: {
    id: 'MISDECLARED', name: '瞒报 / 超重 / 品名不符', liable: 'SHIPPER',
    why: '申报与实际不符，承运人有权拒绝装船且不承担责任。',
    action: '费用全额自担；如实申报是唯一出路，瞒报还可能面临行政处罚。'
  },
  DG_REJECT: {
    id: 'DG_REJECT', name: '危险品 / 违禁品被判退运', liable: 'SHIPPER',
    why: '承运人判定货物为危险品或违禁品，直接甩柜没商量。',
    action: '费用自担且可能面临追责；危险品必须按 DG 流程单独订舱申报。'
  },
  FORCE_MAJEURE: {
    id: 'FORCE_MAJEURE', name: '不可抗力（台风 / 罢工 / 战争 / 港口关闭）', liable: 'NONE',
    why: '《海商法》第五十二条第（三）（四）（六）项明确列为承运人免责事由。',
    action: '改配费可协商减免，但法律上不构成索赔基础；走保险与合同条款。'
  }
};

// 被甩优先级：不是随机的。这一列的价值在于——它全部是**可改变的**。
// 关系、价格、进场时间、单证状态，四项里三项在订舱时就决定了。
const ROLL_PRIORITY = [
  { factor: '低运价 / 无约价关系', note: '利润率低的柜子最先被腾出；长期约价客户相对靠后。' },
  { factor: '无稳定出货记录（非保护柜）', note: '船公司销售会优先保护有量、有利润的客户。' },
  { factor: '单证有瑕疵', note: '补料晚、VGM 晚、资料错，给了船公司一个不需要解释的理由。' },
  { factor: '进场晚', note: '晚进港的柜子在配载排序里天然靠后。' },
  { factor: '旺季 / 热门航线', note: '6–8 月、11–12 月及美线欧线旺季，超订比例和甩柜概率同步上升。' }
];

// ==========================================================================
// 二、补救路径：漏装 / 同航次加载 / 退关改配 / 取消重订
// ==========================================================================
// 排序就是推荐顺序。绝大多数人踩的坑是：满足条件却直接走了最贵的退关重报。
// feasible 由入参动态判定——危险品不能漏装，这条硬约束必须写死在代码里。
const REMEDIES = [
  {
    id: 'OMIT_LOAD', name: '漏装（转下一航次，不二次报关）', rank: 1,
    why: '货物已进港且报关放行的，可在系统中变更航次，放行凭证持续有效，不必删单重报。',
    requires: ['已进港', '已报关放行', '非危险品', '船公司支持漏装操作'],
    blocks: [
      { when: 'isDG', reason: '危险品柜通常不能漏装，必须走退关 + 移箱改配。' },
      { when: 'notGated', reason: '尚未进港，无舱单可变更。' },
      { when: 'notCleared', reason: '尚未报关放行，放行凭证不存在，漏装无从变更。' }
    ],
    cost: '几乎无二次报关成本，仅少量单证操作费（上港公示：单证费 CNY 450/票）。',
    costLevel: 'LOW',
    note: '约 90% 的常规甩柜可以走这条路——它是默认值，不是特例。'
  },
  {
    id: 'RELOAD', name: '同航次紧急加载（抢应急舱位）', rank: 2,
    why: '船舶尚未离港时，部分船舶预留应急舱位，可申请加载替补。',
    requires: ['船舶尚未离港', '通常距开船 4–6 小时内', '有应急舱位', '与船公司有深度合作资源'],
    blocks: [
      { when: 'vesselDeparted', reason: '船已离港，同航次加载窗口已关闭。' }
    ],
    cost: '加载加急费（金额不定，需现场谈）。',
    costLevel: 'LOW',
    note: '窗口期极短，仅适用于刚收到甩柜通知、船未离港的情形。'
  },
  {
    id: 'REBOOK', name: '退关 + 移箱改配 + 重新申报', rank: 3,
    why: '无法漏装时的唯一路径：注销原报关单、重新订舱、移箱、重新申报。',
    requires: ['向船代申请未上船证明', '报关行办理删单退关', '重新订舱并二次集港'],
    blocks: [],
    cost: '退关费 + 改单费 + 二次拖车费 + 删单重报费 + 码头堆存费（上港公示：退关费 CNY 350/票、更改费 CNY 400/票、晚进港费 CNY 300/票）。',
    costLevel: 'HIGH',
    note: '每一步都在产生费用且都在消耗时间，必须压缩滞留时长、选间隔最短的航次。'
  },
  {
    id: 'CANCEL', name: '取消原订舱重新订舱', rank: 4,
    why: '货物尚未进港、尚未报关时，直接取消重订最简单。',
    requires: ['货物未进港', '尚未报关'],
    blocks: [
      { when: 'isGated', reason: '已进港，取消需先移箱出场，成本高于改配。' }
    ],
    cost: '通常只承担少量改配费或退关费，不产生滞港费。',
    costLevel: 'LOW',
    note: '这是唯一一种「还没开始花钱就可以掉头」的情形。'
  }
];

// ==========================================================================
// 三、变更费用：操作节点 × 变更类型
// ==========================================================================
// 同一件事在不同节点做，成本差 5–10 倍。这张表的作用不是「告诉你收多少」，
// 而是让你在改之前就知道——**拖到船开后再改，价格是截单前的数倍且可能改不动**。
const CHANGE_STAGES = {
  BEFORE_SI: { id: 'BEFORE_SI', name: '截单前', note: '基本都能改，只要新船期有舱位。' },
  AFTER_SI_BEFORE_ETD: { id: 'AFTER_SI_BEFORE_ETD', name: '截单后 — 开船前', note: '可改，但需重做舱单提单，旺季可能无舱位。' },
  AFTER_ETD: { id: 'AFTER_ETD', name: '开船后', note: '原则上不能改船期；只能目的港改港或弃货，成本极高。' }
};

// 金额为市场调研区间（人民币/柜或/票，mixed 表示该项按票收）。
// 同时给出上港代订舱平台 CMA/CNC 2026-10-09 公示费率作为可核对的锚点。
const CHANGE_ITEMS = {
  REBOOK: {
    id: 'REBOOK', name: '改配 / 改船期', unit: 'CNY/柜',
    stages: {
      BEFORE_SI: { low: 300, high: 800, note: '改配费主体；另加新船期运费差价（补高不退低）。' },
      AFTER_SI_BEFORE_ETD: { low: 1000, high: 3000, note: '改配费 + 差价 + 滞箱/堆存/拖车 + 删单重报。' },
      AFTER_ETD: { low: 5000, high: 10000, note: '只能目的港改港或弃货重发。' }
    }
  },
  CHANGE_POD: {
    id: 'CHANGE_POD', name: '改目的港', unit: 'USD/柜',
    stages: {
      BEFORE_SI: { low: 100, high: 300, note: '需船公司审批，不能改到不同航线。' },
      AFTER_SI_BEFORE_ETD: { low: 100, high: 300, note: '同上，旺季审批更严。' },
      AFTER_ETD: { low: 300, high: 800, note: '需船/中转/目的港三方同意；翻柜再加 USD 200–500/柜。' }
    }
  },
  AMEND_BL: {
    id: 'AMEND_BL', name: '改单（收货人/通知人/目的港/品名）', unit: 'mixed',
    stages: {
      BEFORE_SI: { low: 500, high: 1000, unitOverride: 'CNY/票', note: '上港公示更改费 CNY 400/票；改品名或 HS 编码更贵。' },
      AFTER_SI_BEFORE_ETD: { low: 500, high: 1000, unitOverride: 'CNY/票', note: '同上。' },
      AFTER_ETD: { low: 100, high: 200, unitOverride: 'USD/票', note: '船开后改单费用翻倍，量级从人民币跳到美元。' }
    }
  },
  DELETE_REDECLARE: {
    id: 'DELETE_REDECLARE', name: '删单重报', unit: 'CNY/票',
    stages: {
      BEFORE_SI: { low: 100, high: 300, note: '尚未报关时不发生。' },
      AFTER_SI_BEFORE_ETD: { low: 100, high: 300, note: '已报关需删单重报；若海关已放行，删单更麻烦。' },
      AFTER_ETD: { low: 100, high: 300, note: '同上，且可能涉及退税已出的处理。' }
    }
  },
  SPLIT_MERGE: {
    id: 'SPLIT_MERGE', name: '并单 / 分单', unit: 'CNY/票',
    stages: {
      BEFORE_SI: { low: 450, high: 450, note: '上港公示分/并单 CNY 450/票（单一公示价，非区间）。' },
      AFTER_SI_BEFORE_ETD: { low: 450, high: 450, note: '同上。' },
      AFTER_ETD: { low: 450, high: 450, note: '同上，开船后通常不再受理。' }
    }
  },
  WITHDRAW: {
    id: 'WITHDRAW', name: '退关', unit: 'CNY/票',
    stages: {
      BEFORE_SI: { low: 350, high: 350, note: '上港公示退关费 CNY 350/票。' },
      AFTER_SI_BEFORE_ETD: { low: 350, high: 350, note: '同上。' },
      AFTER_ETD: { low: 350, high: 350, note: '同上，另计滞港与堆存。' }
    }
  }
};

// 季节系数：旺季改期费可达运费 15%–20%，淡季 5%–10%。
const SEASON_FACTOR = {
  PEAK: { id: 'PEAK', name: '旺季（6–8 月、11–12 月及美线欧线旺季）', freightRatio: [0.15, 0.20] },
  NORMAL: { id: 'NORMAL', name: '淡季', freightRatio: [0.05, 0.10] }
};

// ==========================================================================
// 四、可索赔清单与「绝对不赔」
// ==========================================================================
// claimable 与 neverPayable 分开列，是为了避免「甩柜 = 能赔」的错觉。
// 真相是：船公司几乎不会赔现金，能争的几乎只有费用减免。
const CLAIM_LIST = {
  CARRIER: {
    liable: 'CARRIER',
    claimable: [
      { item: '订舱费 / 文件费 / THC', ask: '全额退还或抵扣下一航次', strength: '强（船司原因甩柜时行业普遍认可）' },
      { item: '改配费 / 漏装费', ask: '免费改配到最近下一班船；不得收取改单费、改船费', strength: '强' },
      { item: '海运费差价', ask: '新航次运费上涨部分由船公司承担', strength: '中（行业灰色但通行的规则，需强势沟通）' },
      { item: '滞箱费 / 堆存费', ask: '申请减免，并要求船公司向码头出具免堆保函', strength: '强（凭甩柜证明）' },
      { item: '迟延交付的经济损失', ask: '《海商法》第五十一条：承运人过错致迟延，即使货物未灭失损坏，其他经济损失也应赔偿', strength: '中（需证明「明确约定的期限」与承运人过错）' }
    ],
    neverPayable: [
      { item: '空运差价、客户索赔等间接损失', why: '需依合同条款个案主张，船公司极少接受，且多数提单条款已排除间接损失。' }
    ],
    whoToClaim: '按合同关系定（见 CONTRACT_RELATIONS）',
    commonOutcome: '船公司很少赔现金，常见结果是海运费抵扣券或后续几票的优先配舱权。'
  },
  SHIPPER: {
    liable: 'SHIPPER',
    claimable: [],
    neverPayable: [
      { item: '改配费、滞箱费、堆存费、空运差价等全部额外费用', why: '责任在托运人一方，费用自担。' }
    ],
    whoToClaim: '无（费用自担）',
    commonOutcome: '唯一可做的是尽早改配，压缩滞留时长以减少费用累积。'
  },
  NONE: {
    liable: 'NONE',
    claimable: [
      { item: '改配费', ask: '可协商减免（商业层面，非法律义务）', strength: '弱（取决于合作关系）' }
    ],
    neverPayable: [
      { item: '迟延交付赔偿', why: '《海商法》第五十二条第（三）（四）（六）项：天灾、战争、罢工属法定免责。' }
    ],
    whoToClaim: '保险与合同条款，而非向承运人索赔',
    commonOutcome: '走保险与不可抗力条款，不是索赔路径。'
  }
};

// 合同关系决定「找谁」——这是最容易被搞错的一步。
// 直接订舱和通过货代订舱，法律路径完全不同。
const CONTRACT_RELATIONS = {
  DIRECT: {
    id: 'DIRECT', name: '直接向船公司订舱（有约价 / 直客）',
    path: '看提单背面的承运人责任条款。绝大多数船公司条款写明「有权在任何时间更换船舶、航程或港口」，据此主张不承担责任。',
    conclusion: '直接向船公司索赔货物损失几乎不可能，能争取的只有操作费用的减免。',
    leverage: '拿甩柜证明去争费用减免与下航次优先配舱，而不是主张赔偿。'
  },
  VIA_NVOCC: {
    id: 'VIA_NVOCC', name: '通过货代 / NVOCC 订舱',
    path: '你与货代之间是运输合同关系。货代没保住你的舱位，属于违约。',
    conclusion: '可以理直气壮向货代索赔；货代再自行向船公司追偿。',
    leverage: '这一条是这一模块最实用的一句话：订舱路径决定了你能找谁。'
  }
};

// ==========================================================================
// 五、法律：时效与举证
// ==========================================================================
// 一年时效是这一模块里唯一「错过就归零」的东西，所以单独成块并置顶披露。
const LAW_POINTS = [
  {
    id: 'DELAY', article: '第五十一条',
    claim: '货物未能在明确约定的期限内、在约定的卸货港交付的，构成迟延交付；除法定免责情形外，因承运人过错致货物迟延交付而遭受其他经济损失的，承运人应当承担赔偿责任（货物未灭失损坏的也赔）。',
    why: '迟延交付是独立的赔偿请求权，不以货物灭失损坏为前提。',
    action: '订舱时把交付期限写成明确的日期并留痕——口头「大概下周开」不构成明确约定。'
  },
  {
    id: 'DEEMED_LOST', article: '第五十一条第三款',
    claim: '承运人未能在本条第一款规定的期限届满六十日内交付货物的，有权对货物灭失提出赔偿请求的人可以认为货物已经灭失。',
    why: '60 日是迟延交付升级为「视为灭失」的法定节点，索赔性质在此改变。',
    action: '自约定期限届满起算第 60 日，是必须重新评估索赔主张的时点。'
  },
  {
    id: 'EXEMPTIONS', article: '第五十二条',
    claim: '迟延交付由十二项法定事由之一造成的，承运人不承担赔偿责任；承运人主张免责的，除火灾外应当承担举证责任。',
    why: '举证责任在承运人——这一条是被甩方唯一的结构性优势。',
    action: '不要替对方找免责理由；要求承运人说明并举证其免责事由。'
  },
  {
    id: 'LIMITATION', article: '第二百八十四条',
    claim: '海上货物运输赔偿请求权的时效期间为一年，自承运人交付或者应当交付货物之日起计算；被认定为负有责任的人向第三人追偿的，时效期间为九十日。',
    why: '一年从「应当交付之日」起算，不是从你发现被甩那天起算——这是最容易被错过的一条。',
    action: '在「应当交付之日」起一年内提出；追偿只有 90 日。'
  }
];

// ==========================================================================
// 六、证据清单
// ==========================================================================
// 「必须邮件留证，不要电话沟通」——这条来自实务经验，代价极低的动作，
// 但漏掉之后几乎所有主张都会变成口说无凭。
const EVIDENCE_LIST = [
  { item: '订舱确认单（S/O / Booking Confirmation）', why: '证明舱位确实存在过，是「约定期限」的载体。' },
  { item: '进港回执 / 集港凭证', why: '证明按时进港，排除「晚进港」这一甩柜理由。' },
  { item: '报关放行单', why: '证明已放行，是走「漏装」而非「退关重报」的前提。' },
  { item: '船公司书面甩柜通知 / 舱位取消证明', why: '后续所有费用减免申请都要凭这一份。' },
  { item: '邮件往来记录（不要用电话）', why: '口头沟通无法举证。收到甩柜通知后应立刻邮件回复并声明保留索赔权利。' },
  { item: '费用账单与票据', why: '索赔金额的依据。' },
  { item: 'ETD 承诺编号（如签发过）', why: '四期 promise.js 签发的承诺可独立重算签名，是「明确约定期限」的最强证据。' }
];

// ==========================================================================
// 七、甩柜风险前置评估
// ==========================================================================
// 不预测会不会被甩（那不可预测），只给风险档位与可降险动作。
// 每个 factor 都配一个 mitigation——只报风险不给动作等于没说。
const RISK_FACTORS = [
  {
    id: 'PEAK_SEASON', name: '旺季订舱', weight: 2,
    when: 'season === PEAK',
    mitigation: '旺季提前 7–10 天订舱，并同时锁定备选航次。'
  },
  {
    id: 'SPOT_LOW', name: '低价即期 / 无约价关系', weight: 2,
    when: "rateType === 'SPOT' || hasContract === false",
    mitigation: '低运价柜最先被腾出。与船公司签长约或约价，或至少固定合作一家。'
  },
  {
    id: 'NO_VOLUME', name: '无稳定出货记录（非保护柜）', weight: 2,
    when: 'hasVolumeRecord === false',
    mitigation: '集中出货量到少数船公司，成为其销售眼中的「保护柜」。'
  },
  {
    id: 'LATE_GATE', name: '进场时间晚', weight: 2,
    when: 'gateInPlan === "LATE"',
    mitigation: '早进场。配载排序里晚进港的柜子天然靠后。'
  },
  {
    id: 'DOC_RISK', name: '单证可能晚交或有瑕疵', weight: 3,
    when: 'docsReady === false',
    mitigation: '补料（SI）与 VGM 提前 48 小时提交。上港公示 SI/VGM 晚发费 CNY 450/票——这是全部费用里最便宜的一类。'
  },
  {
    id: 'DG', name: '危险品 / 特种箱', weight: 1,
    when: 'isDG === true',
    mitigation: '危险品必须单独订舱申报；且危险品柜通常不能漏装，被甩后只能退关改配，成本更高。'
  },
  {
    id: 'HOT_LANE', name: '热门航线（美线 / 欧线）', weight: 1,
    when: 'lane === "US" || lane === "EU"',
    mitigation: '热门航线超订比例更高，提前量要更大。'
  }
];

// ==========================================================================
// 八、事实库（每条带依据，没出处的不写进来）
// ==========================================================================
const DISRUPTION_FACTS = [
  {
    id: 'F1', audience: 'BOTH', topic: '超订',
    claim: '船公司为追求满载，常态放出 110%–150% 的订舱量，超出运力的部分必然会被甩。',
    source: '仓评网《船公司甩柜了，这口锅谁来背》；百运网《跨境物流甩箱原因》'
  },
  {
    id: 'F2', audience: 'BOTH', topic: '被甩顺序',
    claim: '被甩的优先顺序是：利润率低、关系不够硬、文件出错、进场晚的柜子。',
    source: '仓评网《船公司甩柜了，这口锅谁来背》'
  },
  {
    id: 'F3', audience: 'BOTH', topic: '漏装',
    claim: '货物已进港且已报关放行的，可走「漏装」转下一航次，无需删单重报、无需二次报关；约 90% 的常规甩柜适用。',
    source: '外贸日报《船公司甩柜了该如何操作》；百运网《甩柜稳妥补救办法》'
  },
  {
    id: 'F4', audience: 'BOTH', topic: '漏装例外',
    claim: '危险品柜通常不能办理漏装，必须走退关 + 移箱改配，流程更复杂。',
    source: '外贸日报《船公司甩柜了该如何操作》'
  },
  {
    id: 'F5', audience: 'BOTH', topic: '加载窗口',
    claim: '距开船还有 4–6 小时、船舶尚未完成装船时，可申请同航次紧急加载替补舱位，窗口期极短。',
    source: '百运网《甩柜稳妥补救办法》'
  },
  {
    id: 'F6', audience: 'BOTH', topic: '合同关系',
    claim: '直接向船公司订舱的，受提单背面承运人责任条款约束（多数写明有权更换船舶）；通过货代/NVOCC 订舱的，货代未保住舱位属于违约，可向货代索赔。',
    source: '仓评网《船公司甩柜了，这口锅谁来背》'
  },
  {
    id: 'F7', audience: 'BOTH', topic: '费用减免',
    claim: '船公司原因甩柜时，可要求订舱费、文件费、THC 全额退还或抵扣下航次，免费改配，减免滞箱堆存费并要求出具免堆保函。',
    source: '外贸日报《被甩柜怎么办，费用谁来买单》；仓评网'
  },
  {
    id: 'F8', audience: 'BOTH', topic: '不赔情形',
    claim: '不可抗力、托运人自身文件问题（晚截单、VGM 晚交、报关资料错误）、危险品或违禁品被判退运，这三种情形船公司不赔。',
    source: '仓评网《船公司甩柜了，这口锅谁来背》'
  },
  {
    id: 'F9', audience: 'BOTH', topic: '补偿形式',
    claim: '船公司很少赔现金，常见补偿是海运费抵扣券或后续几票货的优先配舱权。',
    source: '仓评网《船公司甩柜了，这口锅谁来背》'
  },
  {
    id: 'F10', audience: 'BOTH', topic: '迟延交付',
    claim: '《海商法》第五十一条：货物未能在明确约定的期限内交付构成迟延交付；因承运人过错致迟延，即使货物没有灭失损坏，其他经济损失也应赔偿。',
    source: '《中华人民共和国海商法》（2025 修订，2026-05-01 施行）第五十一条'
  },
  {
    id: 'F11', audience: 'BOTH', topic: '视为灭失',
    claim: '《海商法》第五十一条第三款：约定期限届满六十日内未交付的，有权索赔的人可以认为货物已经灭失。',
    source: '《中华人民共和国海商法》（2025 修订）第五十一条第三款'
  },
  {
    id: 'F12', audience: 'BOTH', topic: '免责与举证',
    claim: '《海商法》第五十二条列十二项免责事由；承运人主张免责的，除火灾外应当承担举证责任。',
    source: '《中华人民共和国海商法》（2025 修订）第五十二条'
  },
  {
    id: 'F13', audience: 'BOTH', topic: '时效',
    claim: '海上货物运输赔偿请求权的时效期间为一年，自承运人交付或者应当交付货物之日起计算；追偿请求权仅九十日。',
    source: '《中华人民共和国海商法》（2025 修订）第二百八十四条'
  },
  {
    id: 'F14', audience: 'BOTH', topic: '改单成本',
    claim: '改单费船开前约 CNY 500–1000/票，船开后翻倍至 USD 100–200/票；改目的港开船前 USD 100–300/柜，开船后 USD 300–800/柜，翻柜再加 USD 200–500/柜。',
    source: '百运网《海运整柜的费用构成》《订舱后可以改船期吗》；外贸日报'
  },
  {
    id: 'F15', audience: 'FORWARDER', topic: '公示费率',
    claim: '上港代订舱平台公示 CMA/CNC 上海口岸费率（2026-10-09）：更改费 CNY 400/票、退关费 CNY 350/票、分/并单 CNY 450/票、单证费 CNY 450/票、晚进港费 CNY 300/票、SI/VGM 晚发费 CNY 450/票。',
    source: '上港代订舱平台 CMA/CNC 达飞/正利费率明细（2026/10/09 发布）'
  }
];

// ==========================================================================
// 九、函数
// ==========================================================================

/**
 * 甩柜定责与处置：一条入参出「谁的责任 / 走哪条路 / 能要什么 / 什么时候过期」。
 */
function rollCheck(q) {
  q = q || {};
  const cause = q.cause;
  if (!cause) throw err('cause_required', 400);
  const c = ROLL_CAUSES[cause];
  if (!c) throw err('unknown_cause', 400);

  const isDG = q.isDG === true;
  const gated = q.gated === true;
  const cleared = q.customsCleared === true;
  const departed = q.vesselDeparted === true;
  const hoursToEtd = Number.isFinite(q.hoursToEtd) ? q.hoursToEtd : null;

  // 逐条判定补救路径可行性。危险品的硬约束在这里生效，不在前端。
  const remedies = REMEDIES.map(r => {
    const blockedBy = [];
    r.blocks.forEach(b => {
      if (b.when === 'isDG' && isDG) blockedBy.push(b.reason);
      if (b.when === 'notGated' && !gated) blockedBy.push(b.reason);
      if (b.when === 'notCleared' && !cleared) blockedBy.push(b.reason);
      if (b.when === 'isGated' && gated) blockedBy.push(b.reason);
      if (b.when === 'vesselDeparted' && departed) blockedBy.push(b.reason);
    });
    // 同航次加载还有一层时间窗口：只有给了 hoursToEtd 且落在 0–6 小时才可能。
    if (r.id === 'RELOAD' && blockedBy.length === 0) {
      if (hoursToEtd === null) {
        blockedBy.push('未提供距开船小时数，无法判断加载窗口是否仍在（通常 4–6 小时）。');
      } else if (hoursToEtd <= 0 || hoursToEtd > 6) {
        blockedBy.push('距开船 ' + hoursToEtd + ' 小时，不在同航次加载窗口内（通常 4–6 小时）。');
      }
    }
    return {
      id: r.id, name: r.name, rank: r.rank, why: r.why,
      requires: r.requires, cost: r.cost, costLevel: r.costLevel, note: r.note,
      feasible: blockedBy.length === 0,
      blockedBy: blockedBy
    };
  });

  const feasible = remedies.filter(r => r.feasible).sort((a, b) => a.rank - b.rank);
  const recommended = feasible.length ? feasible[0] : null;

  const claim = CLAIM_LIST[c.liable];
  const relation = q.contractRelation && CONTRACT_RELATIONS[q.contractRelation]
    ? CONTRACT_RELATIONS[q.contractRelation] : null;

  // CARRIER 担责时，把「明确约定期限」这件事说清楚——这是与承诺引擎的闭环点。
  const deadlineNote = c.liable === 'CARRIER'
    ? '《海商法》第五十一条的赔偿以「明确约定的期限」为前提。若订舱时让货代签发了 ETD 承诺（/promise），'
      + '该承诺有编号、内容不可改、签名可独立重算，是「明确约定期限」最强的证据；'
      + '口头说的「大概下周开」不构成明确约定。'
    : null;

  return {
    asOf: AS_OF,
    law: LAW,
    cause: { id: c.id, name: c.name, why: c.why, action: c.action },
    liable: c.liable,
    liableText: c.liable === 'CARRIER' ? '船公司' : (c.liable === 'SHIPPER' ? '托运人 / 货主一方' : '无（法定免责）'),
    urgentFirst: [
      '向货代索要船公司出具的书面甩柜通知或舱位取消证明（后续所有减免申请都要凭这一份）。',
      '确认柜子状态为「未上船（Not Loaded / Omit）」。',
      '同步海外收货人，说明延误时长，避免拒收与违约金。'
    ],
    recommended: recommended,
    remedies: remedies,
    claim: claim,
    contractRelation: relation,
    deadlineNote: deadlineNote,
    limitation: {
      period: '一年',
      from: '自承运人交付或者应当交付货物之日起计算（不是从你发现被甩那天）',
      recourse: '追偿请求权九十日',
      article: '第二百八十四条'
    },
    evidence: EVIDENCE_LIST,
    summary: '责任方：' + (c.liable === 'CARRIER' ? '船公司' : (c.liable === 'SHIPPER' ? '托运人一方' : '法定免责'))
      + '。' + (recommended
        ? '建议路径：' + recommended.name + '。'
        : '当前条件下四条路径均不可行，需与船公司/货代确认实际操作方式。')
  };
}

/**
 * 补救路径：只按货物状态判定，不依赖原因。
 */
function remedies(q) {
  q = q || {};
  const isDG = q.isDG === true;
  const gated = q.gated === true;
  const cleared = q.customsCleared === true;
  const departed = q.vesselDeparted === true;
  const hoursToEtd = Number.isFinite(q.hoursToEtd) ? q.hoursToEtd : null;

  const list = REMEDIES.map(r => {
    const blockedBy = [];
    r.blocks.forEach(b => {
      if (b.when === 'isDG' && isDG) blockedBy.push(b.reason);
      if (b.when === 'notGated' && !gated) blockedBy.push(b.reason);
      if (b.when === 'notCleared' && !cleared) blockedBy.push(b.reason);
      if (b.when === 'isGated' && gated) blockedBy.push(b.reason);
      if (b.when === 'vesselDeparted' && departed) blockedBy.push(b.reason);
    });
    if (r.id === 'RELOAD' && blockedBy.length === 0) {
      if (hoursToEtd === null) blockedBy.push('未提供距开船小时数，无法判断加载窗口。');
      else if (hoursToEtd <= 0 || hoursToEtd > 6) blockedBy.push('不在加载窗口内（通常 4–6 小时）。');
    }
    return {
      id: r.id, name: r.name, rank: r.rank, why: r.why, requires: r.requires,
      cost: r.cost, costLevel: r.costLevel, note: r.note,
      feasible: blockedBy.length === 0, blockedBy: blockedBy
    };
  });
  const feasible = list.filter(r => r.feasible).sort((a, b) => a.rank - b.rank);
  return {
    asOf: AS_OF,
    remedies: list,
    feasibleCount: feasible.length,
    recommended: feasible.length ? feasible[0] : null,
    note: '排序即推荐顺序。已进港且已报关放行的非危险品柜，漏装优先于退关重报——'
      + '后者要多付退关费、改单费、二次拖车费与堆存费，还要多等一个航次。'
  };
}

/**
 * 变更费用：节点 × 变更类型 → 金额区间。
 * 同时给出旺季/淡季按运费比例的另一种口径（改期费可达运费 15%–20%）。
 */
function changeCost(q) {
  q = q || {};
  const stage = q.stage || 'BEFORE_SI';
  if (!CHANGE_STAGES[stage]) throw err('unknown_stage', 400);
  const changes = Array.isArray(q.changes) ? q.changes : (q.change ? [q.change] : []);
  if (!changes.length) throw err('changes_required', 400);

  const items = [];
  let low = 0, high = 0;
  const unknown = [];
  changes.forEach(id => {
    const def = CHANGE_ITEMS[id];
    if (!def) { unknown.push(id); return; }
    const s = def.stages[stage];
    if (!s) { unknown.push(id); return; }
    items.push({
      id: def.id, name: def.name,
      unit: s.unitOverride || def.unit,
      low: s.low, high: s.high, note: s.note
    });
    // 币种不同就不相加——把「人民币/票」和「美元/柜」加在一起是算错，不是估算。
    const unit = s.unitOverride || def.unit;
    if (unit.indexOf('CNY') === 0) { low += s.low; high += s.high; }
  });

  const season = SEASON_FACTOR[q.season] || SEASON_FACTOR.NORMAL;
  const freightUsd = Number.isFinite(q.freightUsd) ? q.freightUsd : null;
  const seasonEstimate = freightUsd === null ? null : {
    basis: '改期费按海运费比例',
    season: season.name,
    low: Math.round(freightUsd * season.freightRatio[0]),
    high: Math.round(freightUsd * season.freightRatio[1]),
    unit: 'USD/柜',
    note: '旺季改期费可达运费 15%–20%，淡季 5%–10%。这是与上表并列的另一种口径，不是叠加项。'
  };

  return {
    asOf: AS_OF,
    stage: { id: stage, name: CHANGE_STAGES[stage].name, note: CHANGE_STAGES[stage].note },
    items: items,
    totalCny: low === high ? { low: low, high: high, unit: 'CNY/票', exact: true }
      : { low: low, high: high, unit: 'CNY' },
    seasonEstimate: seasonEstimate,
    crossCurrency: items.some(i => i.unit.indexOf('USD') === 0),
    crossCurrencyNote: items.some(i => i.unit.indexOf('USD') === 0)
      ? '清单里同时有人民币项与美元项，totalCny 只累加了人民币项。美元项需按当期汇率自行折算——把两种币种直接相加会算错。'
      : null,
    unknown: unknown,
    reference: {
      name: '上港代订舱平台公示费率（CMA/CNC，上海口岸）',
      publishedAt: '2026-10-09',
      items: [
        { name: '更改费', amount: 'CNY 400/票' },
        { name: '退关费', amount: 'CNY 350/票' },
        { name: '分/并单', amount: 'CNY 450/票' },
        { name: '单证费', amount: 'CNY 450/票' },
        { name: '晚进港费', amount: 'CNY 300/票' },
        { name: 'SI / VGM 晚发费', amount: 'CNY 450/票' }
      ],
      note: '公示价是可核对的锚点；市场区间来自调研，两者可能对不上，以实际船公司/货代报价为准。'
    },
    summary: CHANGE_STAGES[stage].name + '：' + items.length + ' 项变更，'
      + (low === high ? '约 CNY ' + low : '约 CNY ' + low + '–' + high)
      + (items.some(i => i.unit.indexOf('USD') === 0) ? '（另有美元项未计入）' : '')
  };
}

/**
 * 甩柜风险前置评估：只给档位 + 触发因子 + 可降险动作，不预测会不会被甩。
 */
function rollRisk(q) {
  q = q || {};
  const triggers = [];
  RISK_FACTORS.forEach(f => {
    let hit = false;
    // 显式求值而不是 eval——条件只在本文件里定义，不接受外部表达式。
    if (f.id === 'PEAK_SEASON') hit = q.season === 'PEAK';
    else if (f.id === 'SPOT_LOW') hit = q.rateType === 'SPOT' || q.hasContract === false;
    else if (f.id === 'NO_VOLUME') hit = q.hasVolumeRecord === false;
    else if (f.id === 'LATE_GATE') hit = q.gateInPlan === 'LATE';
    else if (f.id === 'DOC_RISK') hit = q.docsReady === false;
    else if (f.id === 'DG') hit = q.isDG === true;
    else if (f.id === 'HOT_LANE') hit = q.lane === 'US' || q.lane === 'EU';
    if (hit) triggers.push({ id: f.id, name: f.name, weight: f.weight, mitigation: f.mitigation });
  });

  const score = triggers.reduce((s, t) => s + t.weight, 0);
  let level = 'LOW';
  if (score >= 6) level = 'HIGH';
  else if (score >= 3) level = 'MEDIUM';

  return {
    asOf: AS_OF,
    level: level,
    score: score,
    triggers: triggers,
    priority: ROLL_PRIORITY,
    note: '这不是「会不会被甩」的预测——超订是常态，但哪家柜子被甩不可预测。'
      + '这里给的是风险档位与每一项**你现在还能改变**的因子。',
    summary: '甩柜风险档位：' + LEVEL_TEXT[level] + '（触发 ' + triggers.length + ' 项因子）。'
  };
}

const LEVEL_TEXT = { HIGH: '高', MEDIUM: '中', LOW: '低' };

/**
 * 索赔依据清单：按责任方与合同关系给出「找谁要什么」。
 */
function claim(q) {
  q = q || {};
  const liable = q.liable || 'CARRIER';
  const cl = CLAIM_LIST[liable];
  if (!cl) throw err('unknown_liable', 400);
  const relation = q.contractRelation && CONTRACT_RELATIONS[q.contractRelation]
    ? CONTRACT_RELATIONS[q.contractRelation] : null;
  return {
    asOf: AS_OF,
    law: LAW,
    liable: liable,
    claimable: cl.claimable,
    neverPayable: cl.neverPayable,
    whoToClaim: cl.whoToClaim,
    commonOutcome: cl.commonOutcome,
    contractRelation: relation,
    contractRelations: Object.keys(CONTRACT_RELATIONS).map(k => ({
      id: CONTRACT_RELATIONS[k].id, name: CONTRACT_RELATIONS[k].name,
      conclusion: CONTRACT_RELATIONS[k].conclusion
    })),
    lawPoints: LAW_POINTS,
    evidence: EVIDENCE_LIST,
    note: '本清单是索赔依据，不构成法律意见。'
      + LAW.name + '自 ' + LAW.effectiveFrom + ' 起施行，引用前请核对现行版本。'
  };
}

/**
 * 时效与法律要点。单独成块是因为一年时效是唯一「错过就归零」的东西。
 */
function law() {
  return {
    asOf: AS_OF,
    law: LAW,
    points: LAW_POINTS,
    evidence: EVIDENCE_LIST,
    note: '以下为法条原文要点摘录与实务动作，不构成法律意见。'
      + LAW.name + '自 ' + LAW.effectiveFrom + ' 起施行，具体适用请核对现行版本并咨询专业人士。'
  };
}

/**
 * 事实库（可按受众过滤）。
 */
function facts(q) {
  q = q || {};
  const aud = q.audience;
  const topic = q.topic;
  let list = DISRUPTION_FACTS.slice();
  if (aud) list = list.filter(f => f.audience === aud || f.audience === 'BOTH');
  if (topic) list = list.filter(f => f.topic === topic);
  return {
    asOf: AS_OF,
    total: list.length,
    topics: Array.from(new Set(DISRUPTION_FACTS.map(f => f.topic))),
    facts: list
  };
}

/**
 * 取值表：给前端与 agent 先拉表再填参，避免猜枚举。
 */
function taxonomy() {
  return {
    asOf: AS_OF,
    law: LAW,
    causes: Object.keys(ROLL_CAUSES).map(k => ({
      id: ROLL_CAUSES[k].id, name: ROLL_CAUSES[k].name, liable: ROLL_CAUSES[k].liable
    })),
    contractRelations: Object.keys(CONTRACT_RELATIONS).map(k => ({
      id: CONTRACT_RELATIONS[k].id, name: CONTRACT_RELATIONS[k].name
    })),
    stages: Object.keys(CHANGE_STAGES).map(k => ({
      id: CHANGE_STAGES[k].id, name: CHANGE_STAGES[k].name, note: CHANGE_STAGES[k].note
    })),
    changeItems: Object.keys(CHANGE_ITEMS).map(k => ({
      id: CHANGE_ITEMS[k].id, name: CHANGE_ITEMS[k].name, unit: CHANGE_ITEMS[k].unit
    })),
    seasons: Object.keys(SEASON_FACTOR).map(k => ({ id: SEASON_FACTOR[k].id, name: SEASON_FACTOR[k].name })),
    remedies: REMEDIES.map(r => ({ id: r.id, name: r.name, rank: r.rank, costLevel: r.costLevel }))
  };
}

module.exports = {
  AS_OF: AS_OF,
  LAW: LAW,
  ROLL_CAUSES: ROLL_CAUSES,
  ROLL_PRIORITY: ROLL_PRIORITY,
  REMEDIES: REMEDIES,
  CHANGE_STAGES: CHANGE_STAGES,
  CHANGE_ITEMS: CHANGE_ITEMS,
  SEASON_FACTOR: SEASON_FACTOR,
  CLAIM_LIST: CLAIM_LIST,
  CONTRACT_RELATIONS: CONTRACT_RELATIONS,
  LAW_POINTS: LAW_POINTS,
  EVIDENCE_LIST: EVIDENCE_LIST,
  RISK_FACTORS: RISK_FACTORS,
  DISRUPTION_FACTS: DISRUPTION_FACTS,
  rollCheck: rollCheck,
  remedies: remedies,
  changeCost: changeCost,
  rollRisk: rollRisk,
  claim: claim,
  law: law,
  facts: facts,
  taxonomy: taxonomy
};
