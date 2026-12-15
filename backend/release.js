'use strict';
// ==========================================================================
// 第五期 · 目的港交付与货权（Release & Title Risk）
// --------------------------------------------------------------------------
// 为什么做这个：
//   第四期解决了「船开之后要收多少钱」，但钱只是目的港风险的一半。
//   另一半是**货权**：货到了港，谁有权决定把它交给谁。
//
//   调研里最刺眼的一组事实（外贸日报/百运网/航逸，2026）：
//   - 无单放货是外贸最高发的物流纠纷，后果是钱货两空；
//   - FOB 条款 + 买方指定货代，是无单放货的第一高发场景：
//     货代与买方勾结，凭收货人保函直接放货，发货人手里的正本提单形同废纸；
//   - **海运单不是物权凭证**——收货人证明身份即可提货，根本不需要正本提单；
//   - 巴西、委内瑞拉、安哥拉等国法律下，**记名提单无需正本即可提货**；
//   - 收货人弃货时，订舱人对目的港堆存费、滞箱费、销毁费承担连带责任，
//     「货我不要了」并不能让费用消失。
//
//   这些事实今天散落在经验帖和律师文章里。它们有共同特征：
//   ① 全部是**组合条件**下的风险（交付方式 × 结算方式 × 目的国 × 谁指定货代），
//      单一变量没有意义，所以没人能写成一个清单；
//   ② 出错的代价是全额货款，不是几百块的杂费；
//   ③ 出错之后跨国诉讼 1–3 年、执行困难——所以只能在发货前拦。
//
//   这一模块把「组合条件 → 风险 → 必做动作」结构化。货主的 agent 只需要问一句
//   「我发巴西、FOB、买方指定货代、30% 预付，有什么风险」就能拿到可执行的答案。
//
// 立场声明（写进代码，因为文档会没人看）：
//   本模块站在**发货人一边**。它回答的是「我怎么才能不被钱货两空」，
//   不是「货代怎么在放货环节留后手」。这与 QuoteXRay、dest.js 是同一个选择。
//
// 刻意不做的：
//   1. 不给法律结论，只给判断维度 + 已公开的判例方向。各国海商法差异极大且持续变动，
//      打包成「结论」会害人。每一条都带依据与「需核对现行版本」提示。
//   2. 不托管提单、不做电放执行。这是操作行为，不是信息系统该替人做的决定。
//   3. 不替任何货代或代理背书，也不提供「推荐代理」排名（见 agentnet.js 的处理方式）。
// ==========================================================================

// 费率/规则快照时点。与 dest.js 同一口径：必须在响应里带上，否则 agent 会当永久事实引用。
const AS_OF = '2026-10';

function err(code, status, extra) {
  const e = new Error(code);
  e.status = status || 400;
  e.code = code;
  if (extra) e.extra = extra;
  return e;
}

// ==========================================================================
// 一、交付方式：是否物权凭证，是全部风险的起点
// ==========================================================================
// documentOfTitle=false 意味着「谁证明自己是收货人，货就是谁的」。
// 这是整个模块最重要的一列：它决定了结算方式能不能兜住货款。
const DELIVERY_MODES = {
  ORIGINAL: {
    name: '正本提单（Original B/L）',
    short: '正本提单',
    documentOfTitle: true,
    releaseBy: '凭全套正本提单放货，需发货人背书转让',
    risk: 'LOW',
    note: '唯一能靠单据本身控住货权的方式。代价是单证流转慢，近洋航线常出现「货先到、单后到」。'
  },
  TELEX: {
    name: '电放（Telex Release / Surrendered B/L）',
    short: '电放',
    documentOfTitle: false,
    releaseBy: '凭电放保函 + 发货人书面指令放货，正本提单交回或作废',
    risk: 'MEDIUM',
    note: '电放后发货人**彻底丧失货权控制**，无法再拦截。必须全款到账后再申请，且只在起运港操作。'
  },
  WAYBILL: {
    name: '海运单（Sea Waybill）',
    short: '海运单',
    documentOfTitle: false,
    releaseBy: '收货人证明身份即可提货，无需任何正本单据',
    risk: 'HIGH',
    note: '**海运单不是物权凭证**。它适合跨国公司内部调拨或已全款预付的货，'
      + '不适合任何「货到再收款」的场景——用它的那一刻起，货就不归你控制了。'
  },
  STRAIGHT: {
    name: '记名提单（Straight B/L）',
    short: '记名提单',
    documentOfTitle: true,
    releaseBy: '收货人栏直接写死收货人公司名，通常凭身份证明放货',
    risk: 'HIGH',
    note: '在中国法下仍是物权凭证，但**部分国家（巴西、委内瑞拉、安哥拉等）法律允许承运人'
      + '直接放货给记名收货人、无需正本**。发这些国家时用记名提单等于放弃了货权保护。'
  }
};
const DELIVERY_MODE_KEYS = Object.keys(DELIVERY_MODES);

// ==========================================================================
// 二、提单收货人栏形式
// ==========================================================================
const CONSIGNEE_FORMS = {
  TO_ORDER: {
    name: '凭指示（To Order / To Order of Shipper）',
    risk: 'LOW',
    note: '需发货人背书才能转让货权，是控货的标准写法。'
  },
  TO_ORDER_BANK: {
    name: '凭银行指示（To Order of [Bank]）',
    risk: 'LOW',
    note: '信用证下的常见写法，货权经银行控制，多一层保障。'
  },
  STRAIGHT: {
    name: '记名收货人（直接写客户公司名）',
    risk: 'HIGH',
    note: '配合记名提单时，在部分法域承运人可直接放货给该收货人，无需正本。'
  }
};
const CONSIGNEE_FORM_KEYS = Object.keys(CONSIGNEE_FORMS);

// ==========================================================================
// 三、结算方式：决定「发货时是否已经安全」
// ==========================================================================
const SETTLEMENTS = {
  TT_100_PRE: { name: '100% 前 T/T（发货前全额到账）', safeBeforeRelease: true, risk: 'LOW', note: '最安全。钱已到手，放货方式不再是风险点。' },
  DEPOSIT_BL_COPY: { name: '定金 + 尾款见提单副本支付', safeBeforeRelease: false, risk: 'MEDIUM', note: '行业最常用。红线是：**尾款未到账，绝不寄正本、绝不申请电放、绝不出海运单。**' },
  LC: { name: '不可撤销信用证 L/C', safeBeforeRelease: false, risk: 'LOW', note: '银行信用替代商业信用，但严格受「单单一致、单证一致」约束，不符点会被拒付。' },
  DP: { name: 'D/P 付款交单', safeBeforeRelease: false, risk: 'MEDIUM', note: '付款后才交单，比 D/A 安全，但仍依赖买方履约意愿。' },
  DA: { name: 'D/A 承兑交单', safeBeforeRelease: false, risk: 'HIGH', note: '**买方承兑即可拿单提货，货款是赊账**。与海运单/电放叠加等于主动放弃全部保障。' },
  OA: { name: '赊销 O/A（货到付款 / 后 T/T）', safeBeforeRelease: false, risk: 'HIGH', note: '最高风险。发货人先交货、后收款，一旦放货即失去全部谈判筹码。' }
};
const SETTLEMENT_KEYS = Object.keys(SETTLEMENTS);

// ==========================================================================
// 四、高风险法域
// ==========================================================================
// 判定依据不是「这个国家乱」，而是两个具体法律特征：
//   ① 记名提单下承运人可无正本放货（straightBlNoOriginal）；
//   ② 当地法律/海关偏向本土买方，境外诉讼成本高（buyerFavoring）。
// 只列具备明确公开依据的，不搞主观「高风险国家排行榜」。
const RISK_JURISDICTIONS = {
  BR: { name: '巴西', straightBlNoOriginal: true, buyerFavoring: true, note: '记名提单无需正本即可提货；本土买方保护强，境外追偿困难。' },
  VE: { name: '委内瑞拉', straightBlNoOriginal: true, buyerFavoring: true, note: '记名提单可无正本放货，汇兑与清关波动极大。' },
  AO: { name: '安哥拉', straightBlNoOriginal: true, buyerFavoring: true, note: '记名提单可无正本放货。' },
  AR: { name: '阿根廷', straightBlNoOriginal: false, buyerFavoring: true, note: '清关与进口管制波动大，弃货与滞港高发。' },
  SA: { name: '沙特', straightBlNoOriginal: false, buyerFavoring: true, note: '单证要求严格（SASO/SABER），不符即退运。' },
  NG: { name: '尼日利亚', straightBlNoOriginal: false, buyerFavoring: true, note: '目的港费用高且透明度低，弃货高发。' },
  ID: { name: '印尼', straightBlNoOriginal: false, buyerFavoring: true, note: '清关复杂，红色通道查验频繁。' },
  IN: { name: '印度', straightBlNoOriginal: false, buyerFavoring: true, note: '滞港与滞箱**同时计收**（与美欧顺序计收不同），弃货成本高。' },
  RU: { name: '俄罗斯', straightBlNoOriginal: false, buyerFavoring: true, note: '结算与清关不确定性高。' },
  AE: { name: '阿联酋', straightBlNoOriginal: false, buyerFavoring: false, note: '中转放货纠纷有公开案例，建议只在起运港电放。' },
  CN: { name: '中国', straightBlNoOriginal: false, buyerFavoring: false, note: '出口方所在地，作为参照基线。' }
};
const RISK_JURISDICTION_KEYS = Object.keys(RISK_JURISDICTIONS);

// ==========================================================================
// 五、无单放货的六类高发场景
// ==========================================================================
// 每一条都给「怎么发生的」而不是「要小心」——可执行的规避动作必须挂在具体场景上。
const RELEASE_RISKS = [
  {
    id: 'FOB_NOMINATED',
    name: 'FOB 买方指定货代',
    level: 'CRITICAL',
    why: '货代由买方指定、事实上对收货人负责。买卖双方一有纠纷，货代可能听买方指令放货或扣单；'
      + '更坏的情况是与买方串通，凭收货人保函直接放货，发货人手里的正本提单形同废纸。',
    action: '指定货代必须核验资质（美国线查 FMC OTI 牌照与 bond 状态，中国线查无船承运提单登记），'
      + '并要求出具书面保函承诺凭正本提单放货。能改 CIF/CFR 自主订舱就改。'
  },
  {
    id: 'TELEX_BEFORE_PAYMENT',
    name: '尾款未到账就电放',
    level: 'CRITICAL',
    why: '电放之后发货人彻底丧失货权，无法再拦截。收货人提货后拒付尾款，发货人没有任何单据筹码。',
    action: '全款到账后再申请电放；申请前再核一次收货人信息，避免错放。'
  },
  {
    id: 'WAYBILL_OPEN_CREDIT',
    name: '赊销/后 T/T 下使用海运单',
    level: 'CRITICAL',
    why: '海运单不是物权凭证，收货人证明身份即可提货。与赊销叠加，等于先交货、后收款，且交完就没有任何控制力。',
    action: '海运单只用于全款预付或跨国公司内部调拨。任何「货到再收款」的场景一律不用。'
  },
  {
    id: 'STRAIGHT_BL_NO_ORIGINAL',
    name: '记名提单发往可无正本放货的国家',
    level: 'CRITICAL',
    why: '巴西、委内瑞拉、安哥拉等法域下，承运人可以直接放货给记名收货人，无需正本提单。',
    action: '收货人栏改填 TO ORDER 凭指示（需发货人背书才能提货），避免记名提单。'
  },
  {
    id: 'OFFSHORE_TELEX',
    name: '异地电放 / 目的港代理处放货',
    level: 'HIGH',
    why: '客户要求在目的港代理处电放、异地放货，绕开了起运港的控制环节，发货人无法确认指令真伪。',
    action: '一律拒绝异地电放与异地放货，所有电放只在起运港完成；口头指令无法律效力，全部留邮件盖章文件。'
  },
  {
    id: 'UNLICENSED_NVOCC',
    name: '无资质货代 / 未备案 NVOCC 出具分提单',
    level: 'HIGH',
    why: '无资质的货代出具的分提单在法律上可能无效，发生放货纠纷无法追责；'
      + '信用证下银行也可能拒受其提单。',
    action: '优先索要船公司正本 MBL；必须用 HBL 时，核验货代资质（FMC OTI / 无船承运提单登记）。'
  }
];

// ==========================================================================
// 六、扣单（压单/卡单）的合法性边界
// ==========================================================================
// 这一节必须格外克制：给它的是「判断维度 + 公开判例方向」，不是「你这么做合法」。
// 同一行为在不同事实下结论相反，写成结论会害人。
const HOLD_RULES = [
  {
    id: 'OWN_FREIGHT_UNPAID',
    name: '本票运费/杂费确实未付清',
    position: 'LIKELY_LAWFUL',
    text: '货代为保障回款暂时不放单，若**本票费用确实拖欠**且货代**已提前告知**、在合理期限内，'
      + '实务中通常被认可。依据方向：《民法典》委托合同受托人的费用偿还请求权，以及 FIATA 示范法对垫付必要费用的追索。',
    caveat: '前提是「本票」且「已告知」。把别人的欠费算到你头上不成立。'
  },
  {
    id: 'CHAIN_DEBT',
    name: '上一手货代欠费，本票货主被连坐',
    position: 'LIKELY_UNLAWFUL',
    text: '层层转委托中，上一家货代拖欠船公司或另一货代费用，导致该货代代理的全部提单被扣。'
      + '**未经货主同意的转委托，第二家货代不能以其与第一家的扣单约定扣押货主提单**——但实务中仍会先扣了再说。',
    caveat: '法律上不成立 ≠ 实务中不会发生。这就是为什么要在订舱时问清「谁是一代、会不会转委托」（见 chain 模块）。'
  },
  {
    id: 'EXTORT',
    name: '以扣单为筹码二次加价、索要押金',
    position: 'UNLAWFUL',
    text: '约定全包价后单方加收、以扣留其他货物相挟，已有判例认定为**胁迫**，须返还；'
      + '亦有判决认定「卡单索要押金无合法依据」须返还。',
    caveat: '留证是关键：报价单、聊天记录、付款凭证全部留存，这是后续主张胁迫的证据基础。'
  },
  {
    id: 'BUYER_INSTRUCTED',
    name: 'FOB 下指定货代听买方指令扣单',
    position: 'CONTRACTUAL',
    text: 'FOB 下货代由买方指定、对收货人负责。买卖双方产生纠纷时，货代可能听买方指令扣押提单或拒绝放货，使卖方被动。',
    caveat: '这属于商业与合约层面的风险，不是违法；规避方式是改贸易条款或改自主订舱。'
  },
  {
    id: 'COVER_RELEASE',
    name: '为掩盖无单放货而拖延/拒签提单',
    position: 'UNLAWFUL',
    text: '有案例中被申请人长期扣留正本提单，甚至要求退还已无单放货的全套正本提单以逃避责任。',
    caveat: '发现提单被异常扣留时，第一时间书面发函并留存凭证，同时向船公司核实放货状态。'
  }
];

// ==========================================================================
// 七、弃货的连带责任（最容易误解的一条）
// ==========================================================================
// 常见误解：「客户不要货了，大不了我货也不要了，没损失」。
// 实际上订舱人对目的港费用承担连带责任，弃货不免除。
const ABANDON = {
  myth: '收货人弃货后，发货人只要声明放弃货物就不再产生费用。',
  fact: '按国际海运惯例，**订舱人需对目的港产生的堆存费、滞箱费、货物销毁费承担连带责任**。'
    + '收货人弃货时船公司先向订舱的货代追偿，货代再转向货主。即使明确放弃货物，'
    + '已经发生和继续累积的费用也不会凭空消失，最终可能被船公司起诉，并影响后续在所有船公司的订舱信用。',
  costComponents: [
    { item: '滞港费 Demurrage', note: '自卸船日起算，弃货期间照常累积，且海关扣货与港口拥堵均不停表（见 dest.js）。' },
    { item: '滞箱费 Detention', note: '柜子被占用期间的日费，通常阶梯递增。' },
    { item: '堆存费 Storage', note: '码头或海关监管仓按日计费。' },
    { item: '退运运费 / 销毁费', note: '退运需另付海运费并办进口国退运手续；销毁需当地许可并付费，且仍需先结清前述费用。' }
  ],
  actions: [
    '弃货一旦发生，越早处置成本越低——滞期是按天滚的，拖一个月成本可能翻数倍。',
    '同步向船公司申请滞期减免（waiver），部分船司对首次弃货有减免政策。',
    '保留与收货人的全部催收记录，这是后续向其追偿的基础。'
  ]
};

// ==========================================================================
// 八、资质核验：美国 FMC OTI 与 中国无船承运提单登记
// ==========================================================================
// 这是全网最缺的一块结构化数据：中国出口商发美国线时，
// 美国侧要查 FMC OTI，中国侧要查无船承运提单登记——两边今天几乎没人系统核查。
//
// 美国：46 CFR 515.21（FMC Form FMC-48），公开可查 fmc.gov OTI License Search。
// 中国：《中华人民共和国国际海运条例》第七、八条（2019 年放管服后由审批制转备案制）。
const LICENSE_REQUIREMENTS = {
  US: {
    country: 'US',
    name: '美国 · FMC 海运中介（OTI）',
    authority: 'U.S. Federal Maritime Commission (FMC)',
    regulation: '46 CFR 515.21 · Shipping Act of 1984',
    howToVerify: 'fmc.gov → OTI License Search，按公司名或牌照号查询，'
      + '可看到牌照状态（Active / Suspended / Revoked）、牌照类型、bond 担保公司与金额。',
    bonds: [
      { type: 'US_NVOCC', name: '美国本土 NVOCC', amountUsd: 75000, note: '另需指定 Qualifying Individual（QI），须有 3 年以上美国 OTI 从业经验。' },
      { type: 'FOREIGN_NVOCC', name: '注册外国 NVOCC', amountUsd: 150000, note: '境外 NVOCC 经营美国航线，保证金为本土的两倍。' },
      { type: 'FREIGHT_FORWARDER', name: '海运货代（Ocean Freight Forwarder）', amountUsd: 50000, note: '法律角色是托运人的代理人，不是承运人，不承担承运人责任。' },
      { type: 'BRANCH_SURCHARGE', name: '每增设一个非独立法人分支办公室', amountUsd: 10000, note: '在基础保证金之外叠加。' }
    ],
    mustPublishTariff: true,
    tariffNote: '持牌 NVOCC 必须公布运价本（tariff）或使用协商运价安排（NRA），通常委托 DPI / BlueTiger 等第三方发布。',
    unlicensedRisk: [
      '无 bond 担保：货代跑路或破产时，没有 FMC 背书的财务救济渠道。',
      '费率争议无法执行：没有公布运价本，报价不受监管保护。',
      '无明确美国管辖：向无美国实体的境外主体追偿极其困难。',
      '单证风险：无牌 NVOCC 的提单可能被银行在信用证下质疑，或被目的港海关不认可。'
    ]
  },
  CN: {
    country: 'CN',
    name: '中国 · 无船承运业务（NVOCC）',
    authority: '中华人民共和国交通运输部',
    regulation: '《中华人民共和国国际海运条例》第七条、第八条（2019 年放管服后由审批制转备案制）',
    howToVerify: '交通运输部政府网站公布已办理提单登记的无船承运业务经营者名称及其提单样本；'
      + '另需在开业之日起 15 日内向省级交通运输主管部门备案（2025 年起纳入水路运输信用核查重点领域）。',
    bonds: [
      { type: 'NVOCC_BASE', name: '提单登记保证金', amountCny: 800000, note: '保证金须向中国境内银行开立专门账户交存，用于清偿不履行承运人义务所产生的债务及支付罚款。' },
      { type: 'BRANCH_SURCHARGE', name: '每设立一个分支机构', amountCny: 200000, note: '在基础保证金之外叠加。' }
    ],
    mustPublishTariff: true,
    tariffNote: '经营者须按规定格式备案运价，含公布运价与协议运价。',
    unlicensedRisk: [
      '未办理提单登记、未交纳保证金擅自经营的，由交通主管部门责令停止经营并处罚款。',
      '未履行备案手续的，责令限期补办；逾期不补办处 1 万元以上 5 万元以下罚款，并可撤销相应资格。',
      '其签发的提单在追责时可能不被认定为有效承运人单证。'
    ]
  }
};
const LICENSE_COUNTRY_KEYS = Object.keys(LICENSE_REQUIREMENTS);

// ==========================================================================
// 九、双清包税（DDP 灰色清关）风险
// ==========================================================================
const GREY_CUSTOMS = {
  name: '双清包税 / 到门包税渠道',
  what: '货代承诺「付一笔运费，清关、交税、末端派送全包」，多用于跨境电商卖家。',
  howItWorks: '利润来自低申报、拆分货值、套用他人税号等灰色操作——不这样做，包税价覆盖不了真实税负。',
  risk: '目的港海关一旦开展专项稽查，货物不仅被没收，还可能产生高额罚款，并追究税务连带责任。'
    + '有公开案例：2026 年 4 月一批发往英国的电商货物，因货代使用的清关税号涉及走私被稽查，'
    + '32 个卖家的近千万货物全部被扣，货代直接注销公司跑路，卖家连维权对接人都找不到。',
  actions: [
    '包税渠道的风险不在运费高低，在**清关主体是谁的税号**——用他人税号等于把税务责任绑在别人身上。',
    '要求货代书面说明清关主体与税号归属；拒绝提供的一律不做。',
    '高货值货物走正规 DDP/DDU 并自行申报，不要用包税渠道。'
  ]
};

// ==========================================================================
// 十、可引用事实库（给 agent 直接引用，每条带依据与受众）
// ==========================================================================
const RELEASE_FACTS = [
  { id: 'F1', topic: '物权凭证', claim: '海运单（Sea Waybill）不是物权凭证，收货人证明身份即可提货，无需任何正本单据。', source: '外贸日报/百运网行业调研（2026）', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F2', topic: '物权凭证', claim: '电放（Telex Release）之后发货人彻底丧失货权控制，无法再拦截货物。', source: '外贸日报/百运网行业调研（2026）', audience: ['SHIPPER'] },
  { id: 'F3', topic: '法域差异', claim: '巴西、委内瑞拉、安哥拉等法域下，记名提单无需正本提单即可放货给记名收货人。', source: '百运网无单放货风险调研（2026）', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F4', topic: '高发场景', claim: 'FOB 条款 + 买方指定货代是无单放货的第一高发场景：货代可能与买方串通，凭收货人保函直接放货。', source: '百运网/航逸国际（2026）', audience: ['SHIPPER'] },
  { id: 'F5', topic: '操作红线', claim: '所有电放操作应只在起运港完成；异地电放与目的港代理处放货应一律拒绝，口头指令无法律效力。', source: '百运网无单放货规避方案（2026）', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F6', topic: '单证写法', claim: '提单收货人栏填写 TO ORDER（凭指示）需发货人背书才能提货，比记名提单更能保住货权。', source: '百运网无单放货规避方案（2026）', audience: ['SHIPPER'] },
  { id: 'F7', topic: '弃货', claim: '收货人弃货时，订舱人需对目的港堆存费、滞箱费、销毁费承担连带责任；声明放弃货物不能免除已发生的费用。', source: '航逸国际货代纠纷调研（2026）', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F8', topic: '扣单', claim: '未经货主同意的转委托，第二家货代不能以其与第一家货代的扣单约定扣押货主提单——但实务中仍会先扣了再说。', source: '外贸日报货代拖延放单分析（2026）', audience: ['SHIPPER'] },
  { id: 'F9', topic: '扣单', claim: '约定全包价后单方加收、以扣留货物相要挟，已有判例认定为胁迫须返还；卡单索要押金无合法依据亦须返还。', source: '公开判例（外贸日报整理，2026）', audience: ['SHIPPER'] },
  { id: 'F10', topic: '资质', claim: '美国 FMC OTI 保证金（46 CFR 515.21）：海运货代 USD 50,000、美国本土 NVOCC USD 75,000、注册外国 NVOCC USD 150,000，每增设一个非独立法人分支办公室另加 USD 10,000。', source: '46 CFR 515.21 / FMC Form FMC-48', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F11', topic: '资质', claim: '中国无船承运业务须向交通运输部办理提单登记并交纳保证金 80 万元人民币，每设立一个分支机构增加 20 万元。', source: '《中华人民共和国国际海运条例》第七条、第八条', audience: ['FORWARDER'] },
  { id: 'F12', topic: '资质', claim: 'FMC 牌照状态可在 fmc.gov 公开查询，含 Active/Suspended/Revoked 状态与 bond 担保金额；bond 失效即不应视为持牌经营。', source: 'fmc.gov OTI License Search', audience: ['SHIPPER', 'FORWARDER'] },
  { id: 'F13', topic: '灰色清关', claim: '双清包税渠道多靠低申报、拆分货值、套用他人税号运作；稽查后货物可能被没收并追究税务连带责任。', source: '航逸国际货代纠纷调研（2026）', audience: ['SHIPPER'] },
  { id: 'F14', topic: '资质', claim: '无牌外国货代经营美国航线时，其提单可能在信用证下被银行质疑，且无 FMC bond 提供财务救济。', source: 'FMC OTI 核验实务（IFT/Integrated Global Logistics，2026）', audience: ['SHIPPER'] },
  { id: 'F15', topic: '结算', claim: 'D/A 承兑交单下买方承兑即可拿单提货，货款实为赊账；与电放或海运单叠加等于主动放弃全部保障。', source: '百运网无单放货规避方案（2026）', audience: ['SHIPPER'] }
];

// ==========================================================================
// 十一、主入口：交付前检查清单
// ==========================================================================
// 这是货主的 agent 唯一需要调的函数：把「发哪里、什么条款、怎么放货、怎么收款」
// 四个变量丢进来，拿到分级风险 + 必做动作 + 绝不能做的事。
//
// 设计原则：规则是**声明式**的（when → risk），不是 if 堆砌。
// 加一条新风险只需要在 RELEASE_RULES 里加一项，不用改判定流程。
const RELEASE_RULES = [
  {
    id: 'R1_NO_TITLE_OPEN_CREDIT',
    level: 'BLOCK',
    when: i => DELIVERY_MODES[i.deliveryMode] && DELIVERY_MODES[i.deliveryMode].documentOfTitle === false
      && SETTLEMENTS[i.settlement] && SETTLEMENTS[i.settlement].safeBeforeRelease === false,
    name: '非物权凭证 + 未收款就放货',
    why: '交付方式不控货权（电放/海运单），而货款尚未到账。放货那一刻起，你既没有货也没有筹码。',
    action: '改成正本提单（TO ORDER）等尾款到账再放；或把结算改成 100% 前 T/T / 不可撤销 L/C。'
  },
  {
    id: 'R2_STRAIGHT_BL_NO_ORIGINAL_JURISDICTION',
    level: 'BLOCK',
    when: i => i.consigneeForm === 'STRAIGHT' && RISK_JURISDICTIONS[i.destCountry]
      && RISK_JURISDICTIONS[i.destCountry].straightBlNoOriginal,
    name: '记名提单发往可无正本放货的法域',
    why: '该法域下承运人可直接放货给记名收货人，无需正本提单。你手里的正本提单没有约束力。',
    action: '收货人栏改填 TO ORDER（凭指示），需发货人背书才能提货。'
  },
  {
    id: 'R3_FOB_NOMINATED',
    level: 'CRITICAL',
    when: i => i.tradeTerm === 'FOB' && i.buyerNominated === true,
    name: 'FOB + 买方指定货代',
    why: '货代事实上对收货人负责。纠纷发生时它可能听买方指令放货或扣单，极端情况与买方串通无单放货。',
    action: '核资质（美国线查 FMC OTI 与 bond 状态）+ 索取书面凭正本放货保函；能改 CIF/CFR 自主订舱就改。'
  },
  {
    id: 'R4_HIGH_RISK_OPEN_CREDIT',
    level: 'CRITICAL',
    when: i => ['DA', 'OA'].indexOf(i.settlement) >= 0
      && RISK_JURISDICTIONS[i.destCountry] && RISK_JURISDICTIONS[i.destCountry].buyerFavoring,
    name: '赊销发往买方偏向型法域',
    why: '先交货后收款，且当地法律与海关偏向本土买方；一旦对方不付款，境外诉讼 1–3 年、执行困难。',
    action: '改 100% 预付或不可撤销 L/C；高货值赊销订单投保出口信用保险，并购买卖方利益险。'
  },
  {
    id: 'R5_ORIGINAL_BL_OPEN_CREDIT',
    level: 'WARN',
    when: i => i.deliveryMode === 'ORIGINAL' && SETTLEMENTS[i.settlement]
      && SETTLEMENTS[i.settlement].safeBeforeRelease === false,
    name: '正本提单 + 尾款未到账',
    why: '正本提单能控货权，但前提是**单据在你手里**。寄出正本或交回电放前必须确认尾款到账。',
    action: '尾款不到账绝不寄正本、绝不申请电放；提单副本可以先给，正本不行。'
  },
  {
    id: 'R6_BUYER_FAVORING_JURISDICTION',
    level: 'WARN',
    when: i => RISK_JURISDICTIONS[i.destCountry] && RISK_JURISDICTIONS[i.destCountry].buyerFavoring,
    name: '目的国为买方偏向型法域',
    why: '当地法律或海关实践偏向本土买方，一旦发生纠纷，境外维权成本高、周期长。',
    action: '合同写明无单放货视为买方违约、由买方承担全部货款与滞港诉讼损失；全套沟通记录留证。'
  },
  {
    id: 'R7_ABANDON_EXPOSURE',
    level: 'INFO',
    when: i => true,
    name: '弃货连带责任（每票都有，不看条件）',
    why: ABANDON.fact,
    action: '到港前 3 天主动催收尾款；对方拖延立刻发书面拦截保函通知船公司冻结放货——拦截成本远低于弃货损失。'
  }
];

const LEVEL_ORDER = { BLOCK: 0, CRITICAL: 1, WARN: 2, INFO: 3 };

/**
 * 交付前检查清单。
 * @param {object} i - { tradeTerm, destCountry, deliveryMode, consigneeForm, settlement,
 *                       buyerNominated, cargoValueUsd }
 */
function checklist(i) {
  const input = i || {};
  if (!input.destCountry) throw err('dest_country_required', 400, { hint: '填目的国 ISO2 代码，如 BR / US / DE' });
  if (!input.deliveryMode) throw err('delivery_mode_required', 400, { allowed: DELIVERY_MODE_KEYS });
  if (!DELIVERY_MODES[input.deliveryMode]) throw err('bad_delivery_mode', 400, { allowed: DELIVERY_MODE_KEYS });
  if (!input.settlement) throw err('settlement_required', 400, { allowed: SETTLEMENT_KEYS });
  if (!SETTLEMENTS[input.settlement]) throw err('bad_settlement', 400, { allowed: SETTLEMENT_KEYS });

  const consigneeForm = input.consigneeForm || 'TO_ORDER';
  const full = Object.assign({}, input, { consigneeForm });

  const risks = [];
  for (const rule of RELEASE_RULES) {
    let hit = false;
    try { hit = !!rule.when(full); } catch (e) { hit = false; }
    if (!hit) continue;
    risks.push({ level: rule.level, id: rule.id, name: rule.name, why: rule.why, action: rule.action });
  }
  risks.sort((a, b) => (LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]));

  const top = risks.length ? risks[0].level : 'INFO';
  const blocking = risks.filter(r => r.level === 'BLOCK').length;
  const critical = risks.filter(r => r.level === 'CRITICAL').length;

  const summary = blocking
    ? '有 ' + blocking + ' 条红线：这样发出去，货权在放货那一刻就不归你了。'
    : critical
      ? '有 ' + critical + ' 条高危项，需要先处理再发货。'
      : '没有红线项。仍建议按下面的必做动作留证——纠纷时证据就是筹码。';

  // 必做动作：按风险等级取，去重
  const mustDo = [];
  const seen = {};
  for (const r of risks) {
    if (seen[r.action]) continue;
    seen[r.action] = 1; mustDo.push(r.action);
  }

  // 资质核验：目的国为美国时必须查 FMC OTI
  const license = licenseCheck({ destCountry: input.destCountry, originCountry: input.originCountry || 'CN' });

  return {
    asOf: AS_OF,
    input: {
      tradeTerm: input.tradeTerm || null, destCountry: input.destCountry,
      deliveryMode: input.deliveryMode, deliveryModeName: DELIVERY_MODES[input.deliveryMode].short,
      documentOfTitle: DELIVERY_MODES[input.deliveryMode].documentOfTitle,
      consigneeForm, settlement: input.settlement, settlementName: SETTLEMENTS[input.settlement].name,
      buyerNominated: !!input.buyerNominated
    },
    level: top,
    blockingCount: blocking,
    criticalCount: critical,
    summary,
    risks,
    mustDo,
    neverDo: [
      '尾款未到账就寄正本提单、申请电放或出具海运单。',
      '在目的港代理处做「异地电放」「异地放货」。',
      '仅凭口头指令安排放货——口头沟通无法律效力，全部留邮件盖章文件。'
    ],
    license,
    note: '本清单是发货前的自检依据，**不构成法律意见**。各国海商法差异大且持续变动，'
      + '涉及诉讼或大额争议时请以当地执业律师意见为准。'
  };
}

// ==========================================================================
// 十二、交付方式风险矩阵
// ==========================================================================
// 单独暴露出来，是因为 agent 常常只想问一句「这几种放货方式哪个安全」，
// 不需要填完整清单。
function modeRisk(input) {
  const i = input || {};
  const rows = DELIVERY_MODE_KEYS.map(k => {
    const m = DELIVERY_MODES[k];
    const openCredit = SETTLEMENTS[i.settlement] && SETTLEMENTS[i.settlement].safeBeforeRelease === false;
    let verdict = 'OK';
    let text = m.note;
    if (!m.documentOfTitle && openCredit) {
      verdict = 'BLOCK';
      text = '不控货权 + 货款未到账 —— 放货即失去全部筹码。' + m.note;
    } else if (!m.documentOfTitle) {
      verdict = 'CAUTION';
      text = '不控货权，仅在全款已到账时才可用。' + m.note;
    } else if (m.risk === 'HIGH') {
      verdict = 'CAUTION';
      text = m.note;
    }
    return { key: k, name: m.name, short: m.short, documentOfTitle: m.documentOfTitle, verdict, text };
  });
  return {
    asOf: AS_OF,
    settlement: i.settlement || null,
    settlementName: i.settlement ? SETTLEMENTS[i.settlement].name : null,
    modes: rows,
    note: '判定核心只有一列：documentOfTitle（是否为物权凭证）。'
      + '非物权凭证的任何方式，在全款到账之前使用，都等于把货送出去再要钱。'
  };
}

// ==========================================================================
// 十三、资质核验要求
// ==========================================================================
function licenseCheck(input) {
  const i = input || {};
  const out = { asOf: AS_OF, checks: [], note: '' };
  const dest = String(i.destCountry || '').toUpperCase();
  const origin = String(i.originCountry || 'CN').toUpperCase();

  if (dest === 'US') {
    const r = LICENSE_REQUIREMENTS.US;
    out.checks.push({
      country: 'US', name: r.name, authority: r.authority, regulation: r.regulation,
      howToVerify: r.howToVerify, bonds: r.bonds, mustPublishTariff: r.mustPublishTariff,
      tariffNote: r.tariffNote, unlicensedRisk: r.unlicensedRisk,
      why: '目的国是美国 —— 承运方/签单方须持 FMC OTI 牌照，可在 fmc.gov 免费核验。'
    });
  }
  if (origin === 'CN') {
    const r = LICENSE_REQUIREMENTS.CN;
    out.checks.push({
      country: 'CN', name: r.name, authority: r.authority, regulation: r.regulation,
      howToVerify: r.howToVerify, bonds: r.bonds, mustPublishTariff: r.mustPublishTariff,
      tariffNote: r.tariffNote, unlicensedRisk: r.unlicensedRisk,
      why: '起运国是中国 —— 签发提单的一方须办理无船承运提单登记并交纳保证金。'
    });
  }
  out.note = out.checks.length
    ? '两项核验都是**免费公开**的，几分钟就能查完。今天几乎没人在订舱前做这一步，'
      + '这也是无资质货代能长期存在的原因。'
    : '该航线当前未纳入本模块的资质核验库（现仅覆盖美国 FMC OTI 与中国无船承运提单登记）。'
      + '未覆盖不等于不需要核验——请按当地主管机关要求另行核实。';
  out.covered = LICENSE_COUNTRY_KEYS;
  return out;
}

// ==========================================================================
// 十四、扣单合法性边界
// ==========================================================================
function holdCheck(input) {
  const i = input || {};
  const id = i.situation;
  const list = id ? HOLD_RULES.filter(r => r.id === id) : HOLD_RULES;
  if (id && !list.length) throw err('unknown_situation', 400, { allowed: HOLD_RULES.map(r => r.id) });
  return {
    asOf: AS_OF,
    rules: list,
    note: '给的是**判断维度与公开判例方向**，不是法律结论。同一行为在不同事实下结论可能相反；'
      + '留证（报价单、聊天记录、付款凭证、书面函件）在所有情形下都是主张权利的前提。'
  };
}

// ==========================================================================
// 十五、弃货成本
// ==========================================================================
function abandon() {
  return {
    asOf: AS_OF,
    myth: ABANDON.myth,
    fact: ABANDON.fact,
    costComponents: ABANDON.costComponents,
    actions: ABANDON.actions,
    note: '滞期按天滚，越早处置越便宜。具体金额用 dest.js 的滞港/滞箱阶梯按实际天数计算。'
  };
}

// ==========================================================================
// 十六、事实库
// ==========================================================================
function facts(q) {
  const query = q || {};
  let rows = RELEASE_FACTS.slice();
  if (query.topic) rows = rows.filter(f => f.topic === String(query.topic));
  if (query.audience) rows = rows.filter(f => (f.audience || []).indexOf(String(query.audience)) >= 0);
  const topics = [];
  RELEASE_FACTS.forEach(f => { if (topics.indexOf(f.topic) < 0) topics.push(f.topic); });
  return {
    asOf: AS_OF, total: rows.length, topics, facts: rows,
    note: '每条都带依据。引用时请连依据一起引用——没有出处的行业「常识」会在纠纷时消失。'
  };
}

module.exports = {
  AS_OF,
  DELIVERY_MODES, DELIVERY_MODE_KEYS,
  CONSIGNEE_FORMS, CONSIGNEE_FORM_KEYS,
  SETTLEMENTS, SETTLEMENT_KEYS,
  RISK_JURISDICTIONS, RISK_JURISDICTION_KEYS,
  RELEASE_RISKS, HOLD_RULES, ABANDON,
  LICENSE_REQUIREMENTS, LICENSE_COUNTRY_KEYS,
  GREY_CUSTOMS, RELEASE_FACTS,
  checklist, modeRisk, licenseCheck, holdCheck, abandon, facts
};
