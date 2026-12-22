'use strict';
// Agent 时代 · L0 有面孔 + L1 可发现层（docs/agent-era-blueprint.md §3.1 / §3.2）
//
// 战略依据（Collison）：
//   「当 agent 开始替人找东西，靠需求路由（搜索/广告）赚钱的模式会变。」
//   一个货主的 agent 被要求「帮我找港口靠谱的货代」，如果系统对机器不可见，
//   它连进入候选池的资格都没有——不是因为不够好，是因为在机器眼里不存在。
//
// 本文件解决三件事：
//   1. 让站点有一个服务端渲染的对外面孔（AI 爬虫不执行 JS，SPA 等于隐形）；
//   2. 让 agent 能找到并理解我们的能力（llms.txt / agent-manifest / sitemap / JSON-LD）；
//   3. 让「质量信号」公开可查（TrustScore 公开页 + 结构化 API）——这是最值钱的部分。
//
// 诚实边界：llms.txt 目前并非主流搜索引擎的排名因子（Google 明确不使用）。
// 做它的理由是成本近零、方向正确、开发者向 agent 已在读；真正可靠的杠杆是
// 结构化数据与「未设门的事实」。此处不夸大其作用。
const path = require('path');
const fs = require('fs');
const { injectPublicContact, publicContactHtml } = require('./public-contact');
const { data } = require('./store');
const notary = require('./notary');
const trustscore = require('./trustscore');
const quotexray = require('./quotexray');
const quotecompare = require('./quotecompare');
const coload = require('./coload');
const rl = require('./ratelimit');
const auth = require('./auth');
const whitelabel = require('./whitelabel');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;

const SITE_DIR = path.join(__dirname, 'public', 'site');
const DEFAULT_BASE = process.env.SITE_BASE_URL || 'https://chenyuntong.cn';

/** 推导当前站点绝对地址：优先环境变量，其次反代头，最后兜底默认域名 */
function siteBase(req) {
  if (process.env.SITE_BASE_URL) return String(process.env.SITE_BASE_URL).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host) return proto + '://' + host;
  return DEFAULT_BASE;
}
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ================= 能力清单（agent-manifest）=================
// 这是 agent 决定「用不用你」的第一份材料。设计要点：
//   · capabilities 用动词短语 + 明确的 input/output schema；
//   · auth 写清楚「能不能自助获取凭证」——agent 做不了人工申请流程；
//   · data_boundary 是给同行货代看的定心丸：租户数据不出租户；
//   · freshness 让 agent 判断数据能不能用。
function agentManifest(base) {
  return {
    // 借鉴 UCP 的 /.well-known 能力发现机制与 AP2 的「授权可验证」思想
    manifest_version: '1.0',
    service: {
      name: '辰运通 · ChenyunTong',
      vendor: '辰运通',
      description: '面向国际货运代理的云端工作平台，覆盖接单至装船交单 10 步全流程；对外提供报价穿透与履约评分两类可验证信号。',
      url: base + '/',
      category: 'freight-forwarding',
      region: ['CN', '上海港']
    },
    // 给 agent 的接口入口
    endpoints: {
      mcp: base + '/api/mcp',
      // 2026-12-01：同一套工具现在也有 OAuth 版端点。客户端（如 WorkBuddy）连 /mcp 时若未带
      // 令牌会收到 401 + resource_metadata，随后按标准 OAuth 流程打开本站登录页即可——
      // 用户不需要生成/粘贴 API Key。旧 /api/mcp 保留给已有集成与匿名调用。
      mcp_oauth: base + '/mcp',
      rest_base: base + '/api/open/v1',
      docs: base + '/llms-full.txt',
      pricing: base + '/#price',
      directory: base + '/directory'
    },
    auth: {
      // 第四期已把 self_service 打开。这一条是前三期留下的最大摩擦点：
      // agent 读到「申请需人工流程」就只能放弃——它做不了这件事。
      // 自助通道只能拿到 public:read（不含任何租户数据），这是刻意的边界。
      type: 'api_key',
      header: 'X-Api-Key',
      oauth: {
        resource: base + '/mcp',
        authorization_server: base,
        protected_resource_metadata: base + '/.well-known/oauth-protected-resource/mcp',
        authorization_server_metadata: base + '/.well-known/oauth-authorization-server',
        flow: 'authorization_code + PKCE(S256)，动态注册（token_endpoint_auth_method=none）',
        note: '面向桌面客户端的「点连接 → 浏览器登录 → 授权完成」路径。令牌绑定具体用户，数据范围按该用户公司隔离。'
      },
      self_service: true,
      self_service_endpoint: base + '/api/open/v1/keys/apply',
      self_service_method: 'POST',
      // purpose 下限必须与 routes-openapi 的实际校验一致，否则 agent 照文档填了 5 个字被拒还不知道为什么
      self_service_body: { name: 'string(1-50)', contact: 'string（邮箱或域名）', purpose: 'string(>=8，需说清用途)', agree: true },
      self_service_grants: { scopes: ['public:read'], ratePerMin: 120, ttlDays: 30 },
      how_to_get: '免登录自助申请：POST ' + base + '/api/open/v1/keys/apply（即签即返回明文，30 天自动过期）。'
        + '租户数据（订单/账单/客户）的 Key 仍须由租户在后台「系统设置 → 对外数据服务」签发。',
      scopes: ['orders:read', 'bills:read', 'rates:read', 'public:read'],
      anonymous: '绝大多数公开工具**不带 Key 也可直接调用**，匿名按 IP 有额度限制（默认 300 次/分钟）。免登录是产品选择，不是疏漏。',
      note: '自助密钥只含 public:read，拿不到订单/账单/客户数据——自助申请无法验证身份，不给租户权限是刻意的。'
    },
    capabilities: [
      {
        id: 'freight.quote.request', name: '发起询价',
        description: '按结构化口径向货代发起海运询价（航线/箱型/货重/时效/是否保舱/贸易条款）。缺必填字段时拒绝受理，保证各家同口径可比。',
        input_schema: { type: 'object', required: ['origin', 'destPort', 'containerType'], properties: { origin: { type: 'string' }, destPort: { type: 'string' }, containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', 'LCL'] }, grossWeight: { type: 'number' }, volume: { type: 'number' }, tradeTerm: { type: 'string' }, spaceGuaranteed: { type: 'boolean' }, readyDate: { type: 'string' } } },
        output_schema: { type: 'object', properties: { rfqId: { type: 'string' }, status: { type: 'string' } } },
        auth_required: false, side_effect: true
      },
      {
        id: 'freight.quote.xray', name: '报价穿透',
        description: '把一份报价按海运费/附加费/本地费/目的港费/服务费分类，逐项标注是否有计价依据，并检测 9 类隐形收费风险，输出带签名的全包价上限。',
        input_schema: { type: 'object', required: ['items'], properties: { items: { type: 'array' }, tradeTerm: { type: 'string' }, containerMode: { type: 'string' }, currency: { type: 'string' }, validUntil: { type: 'string' } } },
        output_schema: { type: 'object', properties: { lines: { type: 'array' }, risks: { type: 'array' }, riskScore: { type: 'number' }, allIn: { type: 'object' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.trust.lookup', name: '履约评分查询',
        description: '查询某家货代的 TrustScore 六维分数。样本不足时返回 insufficient_data 而不编造分数；每个分数附可重算的证据哈希。',
        input_schema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string' } } },
        output_schema: { type: 'object', properties: { score: { type: 'number', nullable: true }, scoreStatus: { type: 'string' }, dimensions: { type: 'array' }, evidenceHash: { type: 'string' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.quote.compare', name: '多方案比价',
        description: '对多份报价做质量加权比价（价格 50% + 履约分 30% + 时效 20%），并给出可解释的推荐理由。',
        input_schema: { type: 'object', required: ['options'], properties: { options: { type: 'array' } } },
        output_schema: { type: 'object', properties: { ranked: { type: 'array' }, recommended: { type: 'object' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.deadline.guard', name: '港口硬时间轴守卫',
        description: '按港口硬时间轴判断一票货来不来得及：VGM/一放/进港/二放 四个节点 + 截单SI/截关CY/开船ETD 三条红线，校验港口特有顺序（先一放后进港，与外高桥相反），检查 40HQ 超重，提示缺失的船名航次提单号。',
        input_schema: { type: 'object', properties: { cutOffSi: { type: 'string' }, cutOffCy: { type: 'string' }, etd: { type: 'string' }, vgmSubmittedAt: { type: 'string' }, customsReleaseAt: { type: 'string' }, gateInAt: { type: 'string' }, customsRelease2At: { type: 'string' }, grossWeight: { type: 'number' }, containerType: { type: 'string' } } },
        output_schema: { type: 'object', properties: { level: { type: 'string' }, nextDeadline: { type: 'object' }, actions: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.carrier.reliability', name: '船司准班率基准',
        description: '返回主要承运商/联盟的准班率基准数据，用于判断某票货配的船司靠不靠谱。',
        input_schema: { type: 'object', properties: {} },
        output_schema: { type: 'object', properties: { asOf: { type: 'string' }, carriers: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      // ===== 第二期：C 类本地能力（通用 agent 复制不了的部分）=====
      {
        id: 'freight.pulse.query', name: '港口本地实时情报',
        description: '查询港口现场实时情报：闸口拥堵、堆场空箱、查验排队、大桥通行、码头变更、天气封港、通关系统异常。由现场车队/报关行/堆场人员众包上报，带时间衰减（半衰期 45–360 分钟）、上报者信誉加权与交叉确认，每条附置信度与证据哈希。这是没有任何公开数据接口、行业内靠人脉传递的信息。',
        input_schema: { type: 'object', properties: { place: { type: 'string', enum: ['YS1', 'YS2', 'YS3', 'YS4', 'DH', 'LCH', 'WGQ', 'CFS'] }, type: { type: 'string', enum: ['GATE_CONGESTION', 'YARD_EMPTY', 'INSPECTION_QUEUE', 'BRIDGE_WINDOW', 'TERM_CHANGE', 'WEATHER_CLOSE', 'CUSTOMS_SYSTEM'] }, minConfidence: { type: 'number' } } },
        output_schema: { type: 'object', properties: { total: { type: 'number' }, signals: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.facts.lookup', name: '港口作业规则事实库',
        description: '查询港口不随时间变化的硬性规则：进港顺序（先一放→进港→二放，与外高桥相反）、40HQ 超重 30480kg 与 28 吨拒装线、VGM 罚则 5000–50000 元、甩柜 3 天改配窗口、订舱提前期、大桥错峰、三条硬红线、吞吐底数。',
        input_schema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['货主', '货代', '车队', '报关行'] } } },
        output_schema: { type: 'object', properties: { asOf: { type: 'string' }, facts: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.crossdoc.check', name: '单单一致校验',
        description: '校验发票/装箱单/托书/报关单/提单/VGM 之间品名、件数、毛重、净重、金额、币种、箱号、HS 是否一致，并检测净重>毛重、40HQ 超重、单件超重、VGM 偏差、HS 与品名不匹配、敏感货（电池/磁性/液体/木包装 IPPC/品牌）。报关前拦截查验与退单风险。',
        input_schema: { type: 'object', required: ['docs'], properties: { docs: { type: 'array' } } },
        output_schema: { type: 'object', properties: { passed: { type: 'boolean' }, blocking: { type: 'number' }, issues: { type: 'array' }, summary: { type: 'string' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.chain.lookup', name: '执行链查询',
        description: '查询一票货每一环由哪家公司执行、是否具备资质、起止时间与可验证哈希，并给出转包层数、直连度与责任真空分析。把「谁在干我的活」从承诺变成可验证事实。',
        input_schema: { type: 'object', required: ['orderRef'], properties: { orderRef: { type: 'string' } } },
        output_schema: { type: 'object', properties: { links: { type: 'array' }, providerCount: { type: 'number' }, directness: { type: 'number' }, chainHash: { type: 'string' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.sos.profile', name: '救急能力画像',
        description: '查询某货代的历史救急响应能力（中位响应时长、中位到场时长、响应达标率、异常类型分布）。救急是货主最痛却最无系统支撑的环节。',
        input_schema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string' } } },
        output_schema: { type: 'object', properties: { status: { type: 'string' }, score: { type: 'number', nullable: true }, medianResponseMin: { type: 'number', nullable: true }, responseMetRate: { type: 'number' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.capacity.board', name: '车队档期总览',
        description: '查询某日各区域可用拖车档期（车次/车队数/价格区间），以及单个车队的履约分（准时率）。把旺季"排不上队靠人情"变成可查询的排期表。',
        input_schema: { type: 'object', properties: { date: { type: 'string' }, area: { type: 'string', enum: ['YS', 'PD', 'SJ', 'JD', 'FX', 'ZJ', 'JS'] } } },
        output_schema: { type: 'object', properties: { totalSlots: { type: 'number' }, providers: { type: 'number' }, priceMin: { type: 'number', nullable: true }, areas: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.order.track', name: '订单跟踪',
        description: '按订单号查询 10 步流程进度与关键节点时间。需 API Key 与 orders:read 权限。',
        input_schema: { type: 'object', required: ['orderNo'], properties: { orderNo: { type: 'string' } } },
        auth_required: true, scope: 'orders:read', side_effect: false
      },
      // ===== 第四期：目的港这一半 + 契约化那一步 =====
      {
        id: 'freight.dest.estimate', name: '目的港费用预估',
        description: '预估目的港要花多少钱：DTHC、换单费、进口清关代理费、舱单申报（ENS/AMS/ISF）、ISPS、派送、熏蒸、查验辅助，以及美线法定的 MPF(0.3464%)/HMF(0.125%)。逐项给区间与依据，并按贸易条款判断由谁承担（FOB/CFR/CIF 由收货人；DAP/DDU/DDP 由卖方）。不含关税与增值税。',
        input_schema: { type: 'object', required: ['destPort'], properties: { destPort: { type: 'string' }, containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] }, containerQty: { type: 'number' }, tradeTerm: { type: 'string' }, declaredValueUsd: { type: 'number' }, delivery: { type: 'boolean' }, woodPackage: { type: 'boolean' } } },
        output_schema: { type: 'object', properties: { items: { type: 'array' }, totalLow: { type: 'number' }, totalHigh: { type: 'number' }, borneBy: { type: 'string' }, excludes: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.dest.dd_calc', name: '滞港费与滞箱费计算',
        description: '按船司公示的阶梯费率逐日累加滞港费（Demurrage）与滞箱费（Detention）。美西 40HC 含马士基/MSC/达飞/中远/赫伯罗特/ONE 的公示费规。三条最易搞错的规则：免堆期自**卸船日**起算（非到港日）、免箱期自**提柜离港次日**起算、海关扣货与港口拥堵均不停表。',
        input_schema: { type: 'object', required: ['destPort', 'dischargeAt'], properties: { destPort: { type: 'string' }, carrier: { type: 'string' }, containerType: { type: 'string' }, dischargeAt: { type: 'string' }, gateOutAt: { type: 'string' }, emptyReturnAt: { type: 'string' } } },
        output_schema: { type: 'object', properties: { demurrage: { type: 'object' }, detention: { type: 'object' }, total: { type: 'number' }, clockRules: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.dest.dd_watch', name: '免箱期到期预警',
        description: '尚未超期时的主动预警：免堆期还剩几天、从哪天开始计费、超期首日费率。滞港费是典型的「知道的时候已经发生了」的钱。',
        input_schema: { type: 'object', required: ['destPort', 'dischargeAt'], properties: { destPort: { type: 'string' }, carrier: { type: 'string' }, containerType: { type: 'string' }, dischargeAt: { type: 'string' }, gateOutAt: { type: 'string' } } },
        output_schema: { type: 'object', properties: { level: { type: 'string' }, daysLeft: { type: 'number' }, lastFreeDate: { type: 'string' }, actions: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.dest.bill_check', name: '目的港账单反查',
        description: '把收到的目的港账单逐项与市场区间对照，识别重复收费（同一项收两次）、虚高费率（高于区间 20% 以上）、打包杂费（操作费/管理费/加急费等无官方依据的虚构项）。输出可直接用于书面异议。',
        input_schema: { type: 'object', required: ['destPort', 'items'], properties: { destPort: { type: 'string' }, containerType: { type: 'string' }, items: { type: 'array' } } },
        output_schema: { type: 'object', properties: { verdict: { type: 'string' }, blocking: { type: 'number' }, suspiciousAmount: { type: 'number' }, findings: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.dest.facts', name: '目的港规则事实库',
        description: '目的港侧的硬性规则：免堆/免箱起算点与不停表规则、美西 40HC 阶梯费率、超期 7/14/21 天的累计成本、印度滞港滞箱同时计收、美线法定税费、拼箱低收高收陷阱、DAP 与 DDP 的责任分界、美线 ISF 24 小时申报。**含美国 FMC 2026 生效的法定抗辩权**：承运人须在 30 天内开票、只能向合同方或收货人开票、发票缺必填项则被开票方无付款义务。',
        input_schema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['货主', '货代'] } } },
        output_schema: { type: 'object', properties: { asOf: { type: 'string' }, count: { type: 'number' }, facts: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.promise.verify', name: '承诺验证',
        description: '按承诺编号核一份货代承诺：原文、签发日期、有效期、当前状态（待判定/已兑现/已违约/已撤销）、结果留痕与依据，以及 HMAC 签名是否仍匹配。任何人可独立重算签名，不需要信任本服务；内容被改过会直接指出。承诺类型含保舱（赔甩柜）、目的港费用上限、开航时效、单证一次通过、报价不加价。',
        input_schema: { type: 'object', required: ['promiseNo'], properties: { promiseNo: { type: 'string', description: '形如 P-2610-0001' } } },
        output_schema: { type: 'object', properties: { promiseNo: { type: 'string' }, terms: { type: 'string' }, status: { type: 'string' }, signatureValid: { type: 'boolean' }, results: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.promise.keep_rate', name: '承诺兑现率',
        description: '查询某货代的承诺兑现率。兑现率 = 兑现 ÷(兑现 + 违约)；**撤销数单独披露**且不并入分母——否则「签 100 单、违约 90 单、撤掉那 90 单」就能把兑现率洗成 100%。样本不足（已判定 < 3 份）返回 insufficient_data 而不编造。',
        input_schema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string' }, type: { type: 'string', enum: ['SPACE', 'DESTCAP', 'ETD', 'DOCFIRST', 'QUOTEHOLD'] } } },
        output_schema: { type: 'object', properties: { status: { type: 'string' }, rate: { type: 'number', nullable: true }, kept: { type: 'number' }, broken: { type: 'number' }, revoked: { type: 'number' } } },
        auth_required: false, side_effect: false
      },
      // ===== 第五期：目的港交付与货权 =====
      {
        id: 'freight.release.checklist', name: '发货前货权风险检查',
        description: '把「发哪里、什么贸易条款、怎么放货、怎么收款、谁指定货代」五个变量丢进来，返回分级风险（红线/高危/注意/提示）+ 成因 + 必做动作 + 绝不能做的事。覆盖无单放货六类高发场景（FOB 买方指定货代、尾款未到账就电放、赊销用海运单、记名提单发巴西/委内瑞拉/安哥拉、异地电放、无资质货代出分单）与弃货连带责任，并自动附目的国/起运国的免费资质核验要求。**这是发货前唯一能拦住钱货两空的环节。不构成法律意见。**',
        input_schema: { type: 'object', required: ['destCountry', 'deliveryMode', 'settlement'], properties: { destCountry: { type: 'string' }, deliveryMode: { type: 'string', enum: ['ORIGINAL', 'TELEX', 'WAYBILL', 'STRAIGHT'] }, settlement: { type: 'string', enum: ['TT_100_PRE', 'DEPOSIT_BL_COPY', 'LC', 'DP', 'DA', 'OA'] }, consigneeForm: { type: 'string', enum: ['TO_ORDER', 'TO_ORDER_BANK', 'STRAIGHT'] }, tradeTerm: { type: 'string' }, buyerNominated: { type: 'boolean' }, originCountry: { type: 'string' } } },
        output_schema: { type: 'object', properties: { level: { type: 'string' }, blockingCount: { type: 'number' }, summary: { type: 'string' }, risks: { type: 'array' }, mustDo: { type: 'array' }, license: { type: 'object' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.release.modes', name: '放货方式风险矩阵',
        description: '四种放货方式（正本提单/电放/海运单/记名提单）在给定结算方式下的风险判定（BLOCK/CAUTION/OK）。判定核心只有一列：是否为物权凭证。**海运单不是物权凭证**，收货人证明身份即可提货。',
        input_schema: { type: 'object', properties: { settlement: { type: 'string', enum: ['TT_100_PRE', 'DEPOSIT_BL_COPY', 'LC', 'DP', 'DA', 'OA'] } } },
        output_schema: { type: 'object', properties: { modes: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.release.license', name: '货代资质核验要求',
        description: '按目的国/起运国给出**免费公开**的资质核验要求与保证金金额。美国线：FMC OTI 牌照（46 CFR 515.21）——海运货代 USD 50,000、美国本土 NVOCC USD 75,000、注册外国 NVOCC USD 150,000、每个非独立法人分支另加 USD 10,000，可在 fmc.gov 查牌照状态与 bond 是否失效。中国线：无船承运提单登记，保证金 CNY 800,000、每分支 +200,000（《国际海运条例》第七、八条）。',
        input_schema: { type: 'object', properties: { destCountry: { type: 'string' }, originCountry: { type: 'string' } } },
        output_schema: { type: 'object', properties: { checks: { type: 'array' }, covered: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.release.hold', name: '扣单合法性边界',
        description: '货代扣押提单（压单/卡单）的五类情形及判断：本票运费未付清（通常认可）、上一手欠费连坐本票货主（法律上不成立但实务仍发生）、以扣单为筹码二次加价（有判例认定胁迫须返还）、FOB 下听买方指令扣单（合约层面风险）、为掩盖无单放货而拖延。**给的是判断维度与公开判例方向，不是法律结论。**',
        input_schema: { type: 'object', properties: { situation: { type: 'string', enum: ['OWN_FREIGHT_UNPAID', 'CHAIN_DEBT', 'EXTORT', 'BUYER_INSTRUCTED', 'COVER_RELEASE'] } } },
        output_schema: { type: 'object', properties: { rules: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.release.abandon', name: '弃货连带责任',
        description: '收货人弃货时的成本构成与处置动作。关键事实：**订舱人需对目的港堆存费、滞箱费、销毁费承担连带责任**，声明放弃货物不能免除已发生费用，费用按天继续累积。',
        input_schema: { type: 'object', properties: {} },
        output_schema: { type: 'object', properties: { fact: { type: 'string' }, costComponents: { type: 'array' }, actions: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.release.facts', name: '货权与交付事实库',
        description: '可引用的货权/交付事实（每条带依据）：海运单不是物权凭证、电放后丧失货权、部分法域记名提单可无正本放货、FOB 指定货代是第一高发场景、异地电放一律拒绝、TO ORDER 优于记名、弃货连带责任、扣单边界判例、FMC 与中国无船承运保证金金额、双清包税灰色清关风险、D/A 叠加电放等于放弃保障。',
        input_schema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['SHIPPER', 'FORWARDER'] } } },
        output_schema: { type: 'object', properties: { asOf: { type: 'string' }, total: { type: 'number' }, facts: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.agentnet.lookup', name: '海外代理名录查询',
        description: '按国家/覆盖港/服务范围查海外代理。**刻意不是黄页**：不给评分、不排名、不含联系方式（公开联系方式会让货主直接跳过货代找代理，结果是链上再没人登记真实信息）。每条只给服务范围、登记资质、是否已自报费率、合作留痕数。',
        input_schema: { type: 'object', properties: { country: { type: 'string' }, port: { type: 'string' }, service: { type: 'string', enum: ['CUSTOMS', 'DO', 'DELIVERY', 'CFS', 'WAREHOUSE', 'DG', 'REEFER', 'BULK', 'RETURN', 'ABANDON'] } } },
        output_schema: { type: 'object', properties: { total: { type: 'number' }, agents: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.agentnet.score', name: '海外代理合作记录汇总',
        description: '汇总某个代理的合作留痕：放货天数中位数、单证一次通过率、费用与申报一致率、无争议率。**不是评分也不排名**：留痕由登记方自行录入、未经代理方确认，可信度来自 independentPartners（独立来源数）。合作记录不足 3 条返回 insufficient_data。',
        input_schema: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' } } },
        output_schema: { type: 'object', properties: { sampleSize: { type: 'number' }, independentPartners: { type: 'number' }, status: { type: 'string' }, releaseDaysMedian: { type: 'number', nullable: true }, docsFirstPassRate: { type: 'number', nullable: true } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.agentnet.rate_review', name: '代理自报费率 × 市场区间对照',
        description: '把代理自己报的目的港费率拿市场区间核一遍：高于区间上限 20% 标 REVIEW、50% 标 BLOCK。**只核高于、不核低于**——报价便宜不是问题，贵才是。允许自报，但偏离要公开写出来。',
        input_schema: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' }, destPort: { type: 'string' }, containerType: { type: 'string' } } },
        output_schema: { type: 'object', properties: { findings: { type: 'array' }, blockingCount: { type: 'number' }, reviewCount: { type: 'number' }, summary: { type: 'string' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.agentnet.facts', name: '海外代理网络口径说明',
        description: '六条设计约束：允许自报但必须与市场区间对照；留痕必须带提单号且不可重复；字段只允许事实不允许评分；样本 < 3 不给汇总率；不给推荐排名；联系方式不对匿名访客公开。附服务范围与资质类型枚举。',
        input_schema: { type: 'object', properties: {} },
        output_schema: { type: 'object', properties: { services: { type: 'array' }, licenseTypes: { type: 'array' }, design: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      // ---- 第六期：订舱履约异常与变更 ----
      {
        id: 'freight.disruption.roll_check', name: '甩柜定责与处置',
        description: '输入甩柜原因 + 货物状态 + 订舱路径，输出责任方（船公司/托运人/法定免责）、四条补救路径可行性、可主张与不可主张清单、找谁索赔、时效起算点、留证清单。已进港且已放行非危险品柜走「漏装」不必二次报关；不可抗力是法定免责不是船公司责任。',
        input_schema: {
          type: 'object', required: ['cause'],
          properties: {
            cause: { type: 'string', enum: ['OVERBOOK', 'VESSEL_CHANGE', 'MECHANICAL', 'LATE_GATE_IN', 'DOC_LATE', 'CUSTOMS_HOLD', 'MISDECLARED', 'DG_REJECT', 'FORCE_MAJEURE'] },
            gated: { type: 'boolean' }, customsCleared: { type: 'boolean' }, isDG: { type: 'boolean' },
            vesselDeparted: { type: 'boolean' }, hoursToEtd: { type: 'number' },
            contractRelation: { type: 'string', enum: ['DIRECT', 'VIA_NVOCC'] }
          }
        },
        output_schema: { type: 'object', properties: { liable: { type: 'string' }, recommended: { type: 'object' }, remedies: { type: 'array' }, claim: { type: 'object' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.disruption.remedies', name: '甩柜补救路径可行性',
        description: '只按货物状态判定漏装/同航次加载/退关改配/取消重订四条路径是否可行，排序即推荐顺序，给出成本量级与不可行的具体原因。',
        input_schema: { type: 'object', properties: { gated: { type: 'boolean' }, customsCleared: { type: 'boolean' }, isDG: { type: 'boolean' }, vesselDeparted: { type: 'boolean' }, hoursToEtd: { type: 'number' } } },
        output_schema: { type: 'object', properties: { feasibleCount: { type: 'number' }, recommended: { type: 'object', nullable: true } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.disruption.change_cost', name: '订舱变更费用按时机分档',
        description: '截单前/截单后开船前/开船后 × 改配/改港/改单/删单重报/并单分单/退关的费用区间。币种不同不相加，混币种时只累加人民币项并明确提示。附按运费比例的并列口径与上港公示费率锚点。',
        input_schema: {
          type: 'object', required: ['stage', 'changes'],
          properties: {
            stage: { type: 'string', enum: ['BEFORE_SI', 'AFTER_SI_BEFORE_ETD', 'AFTER_ETD'] },
            changes: { type: 'array', items: { type: 'string' } },
            season: { type: 'string', enum: ['PEAK', 'NORMAL'] }, freightUsd: { type: 'number' }
          }
        },
        output_schema: { type: 'object', properties: { totalCny: { type: 'object' }, crossCurrency: { type: 'boolean' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.disruption.roll_risk', name: '甩柜风险前置自评',
        description: '订舱前评估被甩风险档位 + 触发因子 + 每一项现在还能改变的降险动作。不预测会不会被甩（超订是常态但哪家柜子被甩不可预测）。附被甩优先顺序。',
        input_schema: { type: 'object', properties: { season: { type: 'string', enum: ['PEAK', 'NORMAL'] }, rateType: { type: 'string', enum: ['SPOT', 'CONTRACT'] }, hasContract: { type: 'boolean' }, hasVolumeRecord: { type: 'boolean' }, docsReady: { type: 'boolean' }, gateInPlan: { type: 'string', enum: ['EARLY', 'LATE'] }, isDG: { type: 'boolean' }, lane: { type: 'string', enum: ['US', 'EU', 'OTHER'] } } },
        output_schema: { type: 'object', properties: { level: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] }, score: { type: 'number' }, triggers: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.disruption.claim', name: '甩柜索赔依据与时效',
        description: '按责任方与订舱路径给出「找谁要什么」。船公司责任可主张费用减免与迟延交付经济损失（即使货物未灭失损坏）；不可抗力与托运人自身过错不赔。附《海商法》（2026-05-01 施行）四条要点与七项留证清单。',
        input_schema: { type: 'object', properties: { liable: { type: 'string', enum: ['CARRIER', 'SHIPPER', 'NONE'] }, contractRelation: { type: 'string', enum: ['DIRECT', 'VIA_NVOCC'] } } },
        output_schema: { type: 'object', properties: { claimable: { type: 'array' }, neverPayable: { type: 'array' }, lawPoints: { type: 'array' } } },
        auth_required: false, side_effect: false
      },
      {
        id: 'freight.disruption.facts', name: '甩柜与订舱变更事实库',
        description: '15 条可引用事实（每条带依据）：110%–150% 超订、被甩优先顺序、漏装适用率与危险品例外、加载窗口、合同关系决定索赔对象、三种不赔情形、补偿多为抵扣券、迟延交付与六十日视为灭失、十二项免责与举证责任、一年时效起算点、改单改港分档、上港公示费率。',
        input_schema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['SHIPPER', 'FORWARDER'] } } },
        output_schema: { type: 'object', properties: { asOf: { type: 'string' }, total: { type: 'number' }, facts: { type: 'array' } } },
        auth_required: false, side_effect: false
      }
    ],
    // 给同行货代的定心丸：接入之后，我的数据会不会被拿走？
    data_boundary: {
      tenant_isolation: 'STRICT',
      statement: '租户业务数据（订单/客户/账单/单证）绝不出租户，不用于训练，不向第三方共享。对外可见的仅有：能力清单、TrustScore 分数与公开榜单、以及货代主动发布的运价。',
      cross_tenant_leak_prevention: 'companyId 派生自登录态，服务端强制校验，不信任客户端传入的公司标识。'
    },
    freshness: {
      trust_score: '每次请求实时计算',
      carrier_reliability: '外部快照，asOf 字段明示时效（当前 ' + trustscore.CARRIER_RELIABILITY_AS_OF + '）',
      freight_rates: '取决于是否配置了外部运价 API；未配置时回退内置规则并在响应中标注 provider=manual',
      // 实时情报的时效性是它的生命线，必须显式声明，否则 agent 会拿过期情报当事实
      pulse: '众包上报，按类型半衰期 45–360 分钟衰减；每条情报自带 ageMin 与 confidence，过期自动 RETIRED',
      yangshan_facts: '静态规则库，asOf ' + '2026-10' + '；不随时间衰减',
      capacity: '车队按日发布档期，实时反映余量；爽约自动把运力还回市场',
      chain: '每环写入即留哈希，不可修改，只能追加更正',
      // 第四期：费率是会变的公示费规，必须明示快照时点，否则 agent 会拿过期费率当事实
      dest_rates: '公示费规快照，asOf 明示（当前 2026-10）；区域基准取公开资料交集保守值，不随市场实时波动',
      dest_dd_tariff: '美西六家 40HC 公示费规（20 尺按 0.6 折算并标注）；其余区域为区域基准区间',
      promise: '承诺一经签发内容不可改，结果只能追加；签名可独立重算',
      promise_keep_rate: '每次请求实时计算；样本不足返回 insufficient_data',
      // 第五期：法律与规则类数据的时效声明尤其重要，过期引用会害人
      release_rules: '规则与保证金金额快照，asOf 明示（当前 2026-10）；各国海商法与监管要求会变，引用前请按响应中的依据链接核对现行版本',
      agentnet: '代理档案由登记方维护，实时可读；合作留痕写入即不可改，只可追加；费率对照基准为 dest.js 的公示费规快照',
      // 第六期：法条会修订、公示费率会调价，两项都必须带时点
      disruption_rules: '甩柜处置规则与费用区间快照，asOf 明示（当前 2026-10）；法律依据为《海商法》（2025 修订，2026-05-01 施行），引用前请按响应中的条文核对现行版本',
      disruption_facts: '上港代订舱平台公示费率取 2026-10-09 发布版本；市场区间来自公开调研，两者可能对不上，以实际报价为准'
    },
    // 诚实声明：不夸大能力
    limitations: [
      '报价穿透是基于费用结构与条款文本的规则判定，不代表市场比价结论。',
      'TrustScore 依赖系统内历史数据，新接入方在样本积累前会返回 insufficient_data。',
      '个人微信无开放 API，消息推送仍依赖复制文案或企业微信机器人 webhook。',
      '实时运价需要自行申请第三方付费 API Key；未配置时回退内置定价规则。',
      '港口实时情报为众包数据，冷启动阶段覆盖率有限；无上报时返回 insufficient_data 而非估算值。',
      '救急工单与车队档期的可用性取决于接入的资源方数量，初期可能为空。',
      '执行链只记录执行方身份与资质，不含商业条款与价格；联系方式依商业边界不对外披露。',
      // 第四期新增的诚实声明
      '目的港费用与 D&D 费率是**公示费规快照**，会随船司调价与区域政策变动；所有响应带 asOf 字段，不是实时成交价。',
      '目的港费用预估**不含关税与增值税**——两者按 HS 编码与目的国税率计算，混在一起会让人误以为落地成本能算准。',
      '承诺引擎只记录承诺与结果，**不托管赔付资金**，也不自动判定违约；赔付争议依双方合同处理。',
      '承诺兑现率是历史记录，样本不足（已判定 < 3 份）返回 insufficient_data，不做估算。',
      '美国 FMC 的 D&D 开票规则 2026-01 因法院判决移除了其中一部分，本清单不构成法律意见，使用前请核对现行版本。',
      // 第五期新增的诚实声明
      '货权与交付检查是**发货前自检依据，不构成法律意见**：各国海商法差异极大且持续变动，同一行为在不同事实下结论可能相反。',
      '资质核验库当前仅覆盖美国 FMC OTI 与中国无船承运提单登记两项；**未覆盖不等于不需要核验**，其余航线请按当地主管机关要求另行核实。',
      '高风险法域清单只收录有明确公开法律依据的（记名提单可无正本放货 / 法律偏向本土买方），不是主观的「国家风险排行榜」。',
      '海外代理网络**不给评分、不排名**：留痕由登记方自行录入、未经代理方确认，可信度取决于独立来源数而非记录条数。',
      '海外代理名录**不对匿名访客公开联系方式**：可验证不等于可绕过，否则货主直接找代理，链上就再没人登记真实信息。',
      // 第六期新增的诚实声明
      '甩柜定责是**判断维度与实务动作，不构成法律意见**：同一行为在不同事实下结论可能相反（例如晚进场究竟是谁造成的）。所引《海商法》为 2025 修订版，自 2026-05-01 施行，引用前请核对现行版本。',
      '甩柜风险自评**不预测会不会被甩**——船公司超订是常态，但具体哪票被甩不可预测，给确定结论是撒谎；这里只给档位与你现在还能改变的因子。',
      '变更费用为**公开调研区间 + 上港公示费率锚点**，不是实时报价；同一变更项在不同船公司、不同季节差异很大。',
      '人民币项与美元项**不做跨币种相加**——清单混币种时只累加人民币项并明确提示，把两种币种直接相加是算错不是估算。',
      // 公开企业名录的诚实声明（官网询价/留资已于 2026-11-26 下线）
      '公开企业名录为企业 opt-in + 字段白名单，默认不公开，且不含任何第三方联系方式。',
      '官网不提供询价/留资表单；需要业务对接请通过站内注册 / 登录与货代联系。'
    ],
    protocols: { mcp: '1.0', a2a: 'agent-card-available', ucp_compatible: 'capability-manifest-only' },
    contact: {
      docs: base + '/llms-full.txt',
      support: base + '/admin'
    },
    generated_at: new Date().toISOString()
  };
}

// ================= llms.txt（精选，10–20 条）=================
function llmsTxt(base) {
  return `# 辰运通 · ChenyunTong

> 面向国际货运代理的云端工作平台，覆盖「接单 → 报价 → 托运 → 订舱 → 派单 → 装箱 → 报关 → 运抵港口 → 装船交单」10 步全流程。
> 对外提供两类行业里稀缺的可验证信号：报价穿透（QuoteXRay）与履约评分（TrustScore）。

## 核心能力

- [首页与能力总览](${base}/): 产品定位、价格表、常见问题（价格公开写在页面上；官网不提供询价/留资表单）
- [注册 / 登录](${base}/admin): 站内开户后与货代对接业务；系统不自动报价、不自动发消息
- [公开企业名录](${base}/directory): opt-in 公开的货代企业目录，仅含白名单字段，不含第三方联系方式
- [报价体检（免费工具，无需注册）](${base}/xray): 粘贴一份货代报价，在线检测 9 类隐形收费风险并给出全包价上限
- [报价比价（免费工具，无需注册）](${base}/compare): 把多份不同口径报价统一币种与口径横向比价；口径不一致时**明确不给结论**
- [履约评分榜](${base}/trust): 平台上各货代的 TrustScore 排行，样本不足者显示"样本不足"而非 0 分
- [报价穿透 QuoteXRay](${base}/#xray): 引擎原理、费用分类与风险规则
- [履约评分 TrustScore](${base}/#trust): 六维分数——报价命中率 30%、开航准点率 20%、单证质量 15%、理赔表现 15%、流转时效 10%、合规留痕 10%
- [港口实时情报](${base}/api/open/v1/pulse): 闸口拥堵/堆场空箱/查验排队/大桥通行，众包上报 + 时间衰减
- [港口作业规则](${base}/api/open/v1/facts): 进港顺序、超重阈值、VGM 罚则等硬性规则
- [港口情报墙（网页版）](${base}/pulse): 同上数据的服务端渲染页面，无 JS 也能读
- [港口规则事实库（网页版）](${base}/facts): 按主题分组，附出处与影响对象
- [单单一致校验（免费，免登录）](${base}/crossdoc): 发票/装箱单/托书/报关单横排比对，接单环节拦截查验与改单费
- [执行链查询（免登录）](${base}/chain): 按单号查这票货经过哪几双手，每环附哈希；不泄露联系方式
- [出口救急 SLA](${base}/sos): 九类异常的响应/到场时限承诺表，公开可核对
- [车队档期市场](${base}/capacity): 按日期查看港口各区域可订车次与单价区间
- [目的港费用与免箱期（免登录）](${base}/dest): DTHC/换单/清关的市场区间 + 滞港滞箱阶梯计算 + 账单反查
- [承诺与兑现](${base}/promise): 五类货代承诺与公开兑现率榜；拿到编号即可独立核签名
- [目的港交付与货权（免登录）](${base}/release): 发货前货权自检——无单放货六类场景、四种放货方式的物权属性、扣单边界、弃货连带责任、资质核验
- [海外代理网络（免登录）](${base}/agents): 代理自报费率 × 市场区间对照 + 合作留痕汇总；不给评分排名、不公开联系方式
- [甩柜与订舱变更（免登录）](${base}/disruption): 九类甩柜原因的责任归属、四条补救路径适用条件与代价、变更费用按时机分档、订舱前风险自评、索赔依据与一年时效
- [同行甩货板（免登录）](${base}/peerload): 货代之间的转单/甩舱/甩车挂牌。匿名挂牌、实名接单、返点留痕、履约回写信誉；**刻意不按价格排序**
- [同行甩货板 API](${base}/api/open/v1/peerload/board): 免登录读取当前挂牌（不含联系方式）
- [Agent 委托授权说明](${base}/api/open/v1/mandates/scopes): 货主可签发授权的动作域与限额定义
- [给 AI 助理的接口](${base}/#agent): MCP 端点与开放 API
- [价格](${base}/#price): 免费版 ¥0/年、基础版 ¥2,999/年（存盘 5GB）、专业版 ¥9,999/年（存盘 200GB）；扩容 ¥5/GB/年

## 给 Agent 的接口

- [能力清单](${base}/.well-known/agent-manifest.json): JSON 格式，含 capabilities / auth / data_boundary / limitations
- [MCP 端点（一键授权）](${base}/mcp): 推荐入口。客户端未带令牌会收到 401 + resource_metadata，按标准 OAuth 2.1（authorization_code + PKCE S256）打开 ${base}/authorize 登录页，登录即授权，无需生成或粘贴 API Key；令牌绑定登录用户，数据范围按该用户公司隔离
- [MCP 端点（API Key / 匿名）](${base}/api/mcp): JSON-RPC 2.0，工具含询价、比价、报价穿透、履约评分、船司准班率、港口实时情报、单单一致校验、执行链、救急画像、车队档期、**目的港费用预估/滞港滞箱计算/免箱期预警/账单反查/目的港规则事实库**、**承诺验证/兑现率**、**发货前货权检查/放货方式矩阵/资质核验/扣单边界/弃货责任**、**海外代理名录/合作记录汇总/自报费率对照**、**甩柜定责/补救路径可行性/变更费用分档/风险自评/索赔依据与时效**、**拼舱分摊（多家凑整箱的运费吨分摊与装箱可行性）**
- [自助申请 API Key](${base}/api/open/v1/keys/apply): POST 免登录自助签发，30 天自动过期，仅含 public:read
- [完整说明](${base}/llms-full.txt): 适合需要深读的 agent
- [站点地图](${base}/sitemap.xml)

## 可直接引用的事实

- 报价穿透可检测 9 类风险：裸价缺项、目的港未披露、模糊条款（"实报实销"）、附加费无依据、计费重比例异常、汇率敞口、重复收费、无有效期、未说明是否保舱。
- TrustScore 三条铁律：样本不足返回 insufficient_data 绝不编造；每分附 evidenceHash 可重算对账；分数由原始数据算出，被评对象不可直接修改。
- 行业背景：据中国国际货运代理协会 2026 年 3–7 月监测，72.3% 的跨境物流投诉涉及隐形收费、渠道掉包与责任推诿，其中近六成触发点是初期只比价选了最低价。
- 船司准班率基准（Sea-Intelligence GLP #178, 2026-04/05）：Gemini 91.4%、MSC 79.7%、Ocean Alliance 69.7%、Premier Alliance 54.0%。
- 港口进港顺序为「先一放 → 进港落箱 → 二放」，与外高桥「先进港 → 后报关」相反；搞反顺序等于白跑一趟。
- 港口 40'HQ 总重超过约 30480 kg 需交超重费（约 832 元/柜），超过 28 吨可能直接拒装；VGM 申报错误罚款 5000–50000 元。
- 错过截关被甩柜后，3 天内可申请改配最近船期；超过 3 天需等 1–2 周后的舱位，并产生改配费。
- 订舱需提前 10–14 天（旺季 15–30 天）；东海大桥集卡错峰时段为 6–9 时与 18–24 时。
- 上海港 2025 年 5506 万 TEU，其中港口 2870.6 万 TEU（占全港 52.1%，同比 +10.4%）。
- **免堆期（Demurrage）自卸船日起算（当日或次日，依船司），不是到港日，也不是靠泊日**；免箱期（Detention）自提柜离港次日起算。
- **海关扣货与港口拥堵都不停表**：绝大多数船司在此期间照常计滞港，须另行申请 waiver。这是目的港天价滞港费最常见的成因。
- 美西 40HC 免堆期通常 4 天；马士基公示阶梯为第 5–8 天 USD 300/天、9–13 天 USD 345/天、14 天以上 USD 395/天。
- 超期 7 天起产生费用；超 14 天常见累计超 USD 2000/柜；超 21 天常见累计超 USD 5000/柜，可能超过货值本身。
- **美国 FMC 规则（2026 生效）**：承运人须在费用发生后 30 日历日内开票；只能向合同方或收货人开票；发票必须含箱号、免费期起止、适用费率与计费依据，**缺项则被开票方无付款义务**。
- 美线进口法定税费：MPF 按 CIF 货值 0.3464%（最低约 USD 31.67）、HMF 按货值 0.125%。
- 目的港 DTHC：20GP 约 USD 150–250、40HQ 约 USD 250–400；美西 40HQ 可达 USD 1000 以上。
- **DAP/DDU 下卖方承担到目的地交货前的目的港费用，但不含进口关税与增值税**；DDP 下卖方还要承担关税。报 DDP 时把关税也包进去是该单亏损的头号原因。
- 拼箱（LCL）是「低海运费、高目的港费」的重灾区：目的港按 CBM/运费吨计收且有最低收费（常见 USD 48/提单起）。
- 实木包装未做 IPPC 处理会在目的港强制熏蒸（USD 100–200/柜），在起运地处理只要几十元人民币。
- **海运单（Sea Waybill）不是物权凭证**：收货人证明身份即可提货，无需任何正本单据；只适合全款预付或跨国公司内部调拨。
- **电放（Telex Release）之后发货人彻底丧失货权控制**，无法再拦截货物；尾款未到账绝不申请电放。
- **FOB + 买方指定货代是无单放货第一高发场景**：货代可能对收货人负责，甚至与买方串通凭保函直接放货。
- 巴西、委内瑞拉、安哥拉等法域下，**记名提单无需正本即可放货**给记名收货人；收货人栏应填 TO ORDER（凭指示）。
- **收货人弃货时订舱人承担连带责任**：目的港堆存费、滞箱费、销毁费照常累积，声明放弃货物不能免除。
- 美国 FMC OTI 保证金（46 CFR 515.21）：海运货代 USD 50,000、美国本土 NVOCC USD 75,000、注册外国 NVOCC USD 150,000、每个非独立法人分支另加 USD 10,000；牌照状态可在 fmc.gov 免费查询。
- 中国无船承运业务须办理提单登记并交纳保证金 CNY 800,000，每设一个分支机构增加 CNY 200,000（《国际海运条例》第七、八条）。
- **船公司为追求满载常态放出 110%–150% 的订舱量**，超出运力的部分必然被甩；被甩的优先顺序是：利润率低、关系不够硬、文件出错、进场晚。
- **已进港且已报关放行的柜子可以走「漏装」转下一航次，不必删单重报、不必二次报关**，约 90% 的常规甩柜适用；危险品柜通常不能漏装，只能退关改配。
- 甩柜后同航次加载的窗口极短，通常仅距开船 4–6 小时内；船已离港则该路径关闭。
- **合同关系决定向谁索赔**：直接向船公司订舱的受提单背面条款约束（多数写明有权更换船舶），索赔货物损失几乎不可能；通过货代/NVOCC 订舱的，货代未保住舱位属于违约，可向货代索赔。
- 船公司原因甩柜可要求：订舱费/文件费/THC 退还或抵扣、免费改配、海运费差价、滞箱堆存减免并出具免堆保函。**补偿常见形式是海运费抵扣券与优先配舱权，很少赔现金。**
- **三种情形不赔**：不可抗力（台风/罢工/战争）、托运人自身文件问题（晚截单/VGM 晚交/报关资料错误）、危险品或违禁品被判退运。
- **《海商法》第五十一条（2025 修订，2026-05-01 施行）**：货物未在明确约定期限内交付构成迟延交付；因承运人过错致迟延，即使货物没有灭失损坏，**其他经济损失也应赔偿**；期限届满 60 日未交付的，可以认为货物已经灭失。
- **《海商法》第五十二条列十二项免责事由，承运人主张免责的除火灾外应承担举证责任**——这是被甩方唯一的结构性优势。
- **《海商法》第二百八十四条：海上货物运输赔偿请求权时效一年，自承运人交付或者应当交付货物之日起计算**（不是从发现被甩那天）；追偿请求权只有 90 日。
- 改单费船开前约 CNY 500–1000/票，船开后翻倍至 USD 100–200/票；改目的港开船前 USD 100–300/柜、开船后 USD 300–800/柜（翻柜再加 USD 200–500/柜）；**同一件事拖到开船后改，成本差 5–10 倍**。
- 上港代订舱平台公示 CMA/CNC 上海口岸费率（2026-10-09）：更改费 CNY 400/票、退关费 CNY 350/票、分/并单 CNY 450/票、单证费 CNY 450/票、晚进港费 CNY 300/票、SI/VGM 晚发费 CNY 450/票。

## 边界（不要越权理解）

- 报价穿透是结构与条款的规则判定，不是市场比价结论；不替货代改价，定价权归货代。
- 实时运价需自行申请第三方付费 API Key，未配置时回退内置定价规则并在响应中标注 provider=manual。
- 个人微信无开放 API，消息推送依赖复制文案或企业微信机器人 webhook。
- 港口实时情报是众包数据，冷启动阶段覆盖率有限；没有上报就返回 insufficient_data，不做估算。
- 目的港费用与 D&D 费率是**公示费规快照**（asOf 明示），不是实时成交价；不含关税与增值税。
- 承诺引擎只记录承诺与结果，不托管赔付资金；兑现率样本不足时返回 insufficient_data。
- 美国 FMC 规则 2026-01 因法院判决移除了其中一部分，本站清单不构成法律意见。
- 货权与交付检查是**发货前自检依据，不构成法律意见**；各国海商法差异极大，同一行为在不同事实下结论可能相反。
- 资质核验库仅覆盖美国 FMC OTI 与中国无船承运提单登记；未覆盖的航线不等于不需要核验。
- 甩柜定责是**判断维度与实务动作，不构成法律意见**；所引《海商法》为 2025 修订版（2026-05-01 施行），引用前请核对现行版本。
- 甩柜风险自评**不预测会不会被甩**——超订是常态但具体哪票被甩不可预测，只给档位与现在还能改变的因子。
- 变更费用为公开调研区间 + 上港公示费率锚点，不是实时报价；人民币项与美元项不做跨币种相加。
- 报价穿透、履约评分、港口情报、单单一致、执行链、救急画像、车队档期、**目的港费用、承诺验证、货权检查、甩柜处置**十一类能力免登录可读；订单、账单、客户信用需 API Key。
- 绝大多数公开接口不带 Key 也能直接调用（匿名按 IP 有额度）；自助申请的 Key 仅含 public:read，拿不到租户数据。
- 执行链只记录执行方身份与资质，不含价格与联系方式；后者属于商业边界，不对外披露。
`;
}

// ================= llms-full.txt（给要深读的 agent）=================
function llmsFullTxt(base) {
  const dims = trustscore.DIMENSIONS.map(d =>
    `- ${d.name}（${d.key}）：权重 ${Math.round(d.weight * 100)}%，最小样本 ${d.minSample} 条`).join('\n');
  const risks = quotexray.RISK_RULES.map(r =>
    `- ${r.code}｜${r.severity}｜${r.name}：${r.why}`).join('\n');
  return `# 辰运通 · ChenyunTong —— 完整能力说明（llms-full.txt）

本文件是 ${base}/llms.txt 的完整版，供需要深读的 AI 助理使用。

## 1. 定位

面向国际货运代理（海运出口，覆盖国内主要港口）的云端工作平台。用户有三类：
1. 货代公司（内部协作：接单、报价、订舱、派单、报关、财务）；
2. 货主/外贸企业（客户门户：回填资料、看进度、签收、对账）；
3. 流程其他方（车队、报关行、仓库、海外代理）——通过门户与通知接入。

## 2. 全流程 10 步

① 接单 → ② 报价 → ③ 托运单 → ④ 审核（HS 编码/监管证件）→ ⑤ 订舱 →
⑥ 派单 → ⑦ 提箱装箱（报 VGM）→ ⑧ 报关（一放/二放）→ ⑨ 运抵港口 → ⑩ 装船交单

部分港口有专属节点（如港口的一放/二放、东海大桥、过磅）；贸易条款（EXW/FOB/CFR/CIF/DAP/DDP）驱动步骤显隐与责任矩阵。

## 3. 报价穿透 QuoteXRay

端点：POST ${base}/api/quote/xray（登录态）或 MCP 工具 freight.quote.xray（公开）

费用分类：${Object.keys(quotexray.CATEGORY_NAMES).map(k => k + '(' + quotexray.CATEGORY_NAMES[k] + ')').join('、')}

风险规则：
${risks}

输出：lines（逐项分类与溯源）、risks、riskScore、grade、allIn（含 HMAC 签名的全包价上限与条款文本）。

## 4. 履约评分 TrustScore

维度与权重：
${dims}

规则：
- 任一维样本数 < minSample → 该维 score=null, status=INSUFFICIENT_DATA，并给出 reason。
- 有效维度权重覆盖 < 50% → 不给总分（score=null），防止用单一维度的 90 分冒充整体优秀。
- 每个分数附 evidenceHash（${notary.ALGO}），输入为「公司 + 订单数 + 时间桶 + 各维分数」，第三方可重算对账。
- 分数由原始数据自动算出，被评对象只能补证据，不能直接改分。

## 4B. 第四期 · 目的港费用与免箱期（Dest）

前三期全部止于装船。船一开，系统就瞎了——而行业 72.3% 的投诉恰恰发生在船开之后。
目的港费用与免箱期是继港口情报之后，第二个「全网没有结构化版本、行业靠口口相传」的事实域。

公开接口（免登录）：
- GET/POST ${base}/api/open/v1/dest/estimate —— 目的港费用预估（DTHC/换单/清关/舱单/ISPS/派送/熏蒸/查验 + 美线 MPF/HMF）
- POST ${base}/api/open/v1/dest/dd_calc —— 滞港费与滞箱费阶梯计算
- POST ${base}/api/open/v1/dest/dd_watch —— 免箱期到期预警（还没超期时最有用）
- POST ${base}/api/open/v1/dest/bill_check —— 目的港账单反查（重复收费/虚高费率/打包杂费）
- GET ${base}/api/open/v1/dest/facts —— 目的港规则事实库（含 FMC 法定抗辩权）
- GET ${base}/api/open/v1/dest/tariff —— 免期与阶梯费率表
- GET ${base}/api/open/v1/dest/ports | /regions
- 服务端渲染页面：${base}/dest

三条最容易搞错、代价最高的事实：
1. 免堆期自**卸船日**起算，不是到港日，也不是靠泊日。
2. 免箱期自**提柜离港次日**起算；提离码头那一刻滞港停表、滞箱起表。
3. **海关扣货与港口拥堵都不停表**，须另行申请 waiver。

刻意不做：不含关税与增值税测算（按 HS 编码与目的国税率，是另一个专业域）；不给单点估计值（只给区间 + 出处 + 快照时点）。

## 4C. 第四期 · 承诺引擎（Promise）

TrustScore 是**事后统计**：描述过去、只能选择信或不信。
承诺是**事前可验证的**：具体、签名、事后可核、违约要赔。agent 能用后者做决定。

五类承诺：SPACE 保舱（赔甩柜）、DESTCAP 目的港费用上限、ETD 开航时效、DOCFIRST 单证一次通过、QUOTEHOLD 报价不加价。

公开接口（免登录）：
- GET ${base}/api/open/v1/promise/verify/:no —— 任何人可独立重算 HMAC 签名，内容被改过会直接指出
- GET ${base}/api/open/v1/promise/keep_rate?companyId= —— 承诺兑现率
- GET ${base}/api/open/v1/promise/leaderboard、/company/:companyId、/types
- 服务端渲染页面：${base}/promise、${base}/promise/P-2610-0001

三条铁律：
1. 内容不可改：签发即签名，只能追加结果。能改的承诺等于没承诺。
2. 撤销必须公开：撤销数单独披露、不并入分母——否则「违约 90 单撤掉 90 单」就能把兑现率洗成 100%。
3. 样本不足不给兑现率：已判定 < 3 份返回 insufficient_data。两单全兑现的 100% 不是质量信号，是运气。

**条款质量检测**：含「尽力/原则上/视情况/实报实销/概不负责」等措辞的承诺会被拒绝签发。
不具备可追责性的承诺比没有承诺更消耗信任——这一道闸门比签名更重要。

## 4D. 第五期 · 目的港交付与货权（Release）

第四期解决了「船开之后要收多少钱」。目的港风险还有另一半：**货到了港，谁有权决定把它交给谁**。
这一半出错的代价是全额货款，不是几百块的杂费，且只能在发货前拦——事后跨国诉讼 1–3 年、执行困难。

为什么值得结构化：这些规则全部是**组合条件**下的风险（交付方式 × 结算方式 × 目的国 × 谁指定货代），
单一变量没有意义，所以行业里至今只有散落的经验帖，没有人能写成一个清单。

公开接口（免登录）：
- GET ${base}/api/open/v1/release/taxonomy —— 入参取值表（agent 调 checklist 之前先取这个）
- GET/POST ${base}/api/open/v1/release/checklist —— **主入口**：五个变量进，分级风险 + 必做动作 + 绝不能做的事
- GET ${base}/api/open/v1/release/modes —— 四种放货方式的风险矩阵
- GET ${base}/api/open/v1/release/license —— 美国 FMC OTI / 中国无船承运提单登记的核验要求与保证金
- GET ${base}/api/open/v1/release/hold —— 扣单合法性边界（五类情形）
- GET ${base}/api/open/v1/release/abandon —— 弃货连带责任
- GET ${base}/api/open/v1/release/facts —— 15 条可引用事实
- GET ${base}/api/open/v1/release/grey_customs —— 双清包税灰色清关风险
- 服务端渲染页面：${base}/release

判定核心只有一列：**交付方式是否为物权凭证**。
1. 正本提单（ORIGINAL）—— 是物权凭证，凭全套正本放货，需发货人背书转让。
2. 电放（TELEX）—— 不是。放货后**彻底丧失货权控制**，无法拦截。全款到账后再申请，只在起运港操作。
3. 海运单（WAYBILL）—— 不是。**收货人证明身份即可提货**，连单据都不需要。只用于全款预付或公司内部调拨。
4. 记名提单（STRAIGHT）—— 中国法下仍是物权凭证，但**巴西、委内瑞拉、安哥拉等法域允许承运人无正本直接放货**给记名收货人。

无单放货六类高发场景：FOB 买方指定货代、尾款未到账就电放、赊销用海运单、
记名提单发往可无正本放货的法域、异地电放/目的港代理处放货、无资质货代出具分提单。

资质核验（**免费公开，几分钟可查完，今天几乎没人做**）：
- 美国线：FMC OTI 牌照，46 CFR 515.21。海运货代 USD 50,000 / 美国本土 NVOCC USD 75,000 /
  注册外国 NVOCC USD 150,000 / 每个非独立法人分支另加 USD 10,000。fmc.gov OTI License Search 可查状态与 bond 是否失效。
- 中国线：无船承运提单登记，保证金 CNY 800,000，每设一个分支机构增加 CNY 200,000（《国际海运条例》第七、八条）。

刻意不做：不给法律结论（各国海商法差异极大且持续变动，同一行为在不同事实下结论可能相反），
只给判断维度 + 已公开的判例方向 + 依据链接；不托管提单、不执行电放。

## 4E. 第五期 · 海外代理网络（AgentNet）

这是全网唯一一个**全文档空白**的环节：找海外代理今天靠展会、熟人和会员名录，
评估靠打听，报价靠邮件来回。它是典型的 C 类信息差（关系型）——
agent 会抹平 A 类（纯数据），但抹不掉「谁跟谁合作过、合作得怎么样」。

公开接口（免登录）：
- GET ${base}/api/open/v1/agents —— 名录（按 country / port / service 筛选）
- GET ${base}/api/open/v1/agents/:id —— 档案（联系方式仅对登记方可见）
- GET ${base}/api/open/v1/agents/:id/score —— 合作记录汇总
- GET ${base}/api/open/v1/agents/:id/rate_review —— 自报费率 × 市场区间对照
- GET ${base}/api/open/v1/agentnet/facts —— 口径说明
- 登录态：POST ${base}/api/agentnet/agents（登记）、POST ${base}/api/agentnet/deals（留痕）
- 服务端渲染页面：${base}/agents

三件事决定它不是黄页：
1. **费率自报必须与市场区间对照**：允许自己报，但高于 dest.js 区间上限 20% 标 REVIEW、
   50% 标 BLOCK。**只核高于、不核低于**——报价便宜不是问题，贵才是。
2. **价值来自合作留痕，不是档案**：档案谁都能写，合作过才算数。留痕必须带提单号，
   同一（代理 + 提单号）只能记一次；字段只允许事实（天数/是否），不允许自由评分。
3. **不给评分、不排名**：留痕由登记方自行录入、未经代理方确认，
   真正的可信度来自**独立来源数**——10 单来自同一家，不如 3 单来自 3 家。

样本不足（< 3 条）返回 insufficient_data，不给率。
联系方式不对匿名访客公开：**可验证不等于可绕过**，
否则货主直接跳过货代找代理，链上就再没人登记真实信息，这套工具自己会死。

## 4F. 第六期 · 订舱履约异常与变更（Disruption）

前五期把报价、目的港费用、货权、代理都结构化了，但货代日常最痛的**不是报价算错，是柜子没上船**。

公开接口（免登录）：
- GET/POST ${base}/api/open/v1/disruption/roll_check —— 主入口：原因 + 货物状态 → 责任方 / 补救路径 / 索赔清单 / 时效
- GET ${base}/api/open/v1/disruption/remedies —— 四条补救路径可行性（不依赖原因）
- GET/POST ${base}/api/open/v1/disruption/change_cost —— 变更费用按时机分档
- GET ${base}/api/open/v1/disruption/roll_risk —— 订舱前风险自评
- GET ${base}/api/open/v1/disruption/claim —— 索赔依据与时效
- GET ${base}/api/open/v1/disruption/law —— 《海商法》要点与留证清单
- GET ${base}/api/open/v1/disruption/facts —— 15 条可引用事实
- GET ${base}/api/open/v1/disruption/taxonomy —— 入参取值表（调用前先取）
- 服务端渲染页面：${base}/disruption

四条最关键的结论：
1. **船公司常态放出 110%–150% 的舱位**，超出的必然被甩。被甩的优先顺序不是随机的——
   利润率低、没有约价关系、单证有瑕疵、进场晚的先被甩。这四项里三项在订舱时就决定了。
2. **已进港且已报关放行的柜子可以走「漏装」**，不必删单重报、不必二次报关，约 90% 的常规甩柜适用。
   但大多数人直接走了最贵的退关重报——多花几千块，还多等一个航次。危险品通常不能漏装。
3. **合同关系决定向谁索赔**：直接向船公司订舱的受提单背面条款约束（多数写明有权在任何时间更换船舶），
   索赔货物损失几乎不可能，能争的只有费用减免；通过货代/NVOCC 订舱的，货代未保住舱位属于违约，可以找货代索赔。
4. **不可抗力是法定免责，不是船公司责任**。写成「船公司责任」会让人去做一场必输的索赔。

与承诺引擎的闭环：《海商法》第五十一条的赔偿前提是「货物未能在**明确约定的期限内**交付」。
口头说的「大概下周开」不构成明确约定。四期 promise.js 签发的 ETD 承诺有编号、内容不可改、
签名可独立重算——它正是把「明确约定的期限」固定下来的工具。

时效是这一模块里唯一「错过就归零」的东西：**一年，自承运人交付或者应当交付货物之日起计算**，
不是从发现被甩那天起算；追偿请求权只有 90 日。

刻意不做：不预测「这条船一定会甩你」（超订是常态但哪家柜子被甩不可预测，给确定结论是撒谎），
只给风险档位 + 触发因子 + 可降险动作；不给法律结论，只给判断维度、法条要点与实务动作；
不代办索赔。人民币项与美元项不做跨币种相加。

## 4G. 第九期 · 报价横向比价 QuoteCompare

接口：POST ${base}/api/open/v1/quote/compare（公开免登录）　工具：freight.quote.compare_strict

**要解决的是行业里没人补上的一环**：三家货代的报价口径天生不同——甲报「海运费 USD 1200 + 一坨人民币本地费」，
乙报「ALL-IN ¥18000」，丙报「海运费 ¥8500，其余实报实销」。口径、币种、包含范围全不一样，
agent 再聪明也加不出一个有意义的总数。个人 Agent 承诺的「替你比价」，在货代这一行会先撞上这堵墙。

本引擎做的事：按 scope（ORIGIN 起运港 / DOOR 门到门 / ALL 全部）统一口径、按 fx 表统一折算币种、
复用 XRay 同一套费用词表归类、检测各家缺失的起运港必发生项，**然后判断这几份到底能不能比**。

**四条刻意边界（请勿"优化"掉）**：

1. **不替任何一家估价**。缺项就是缺项（列在 missingItems），不猜价格、不套行业均值。
   一旦开始猜，输出就变成「又一份报价」，而这份报价没有任何人背书。
2. **输出的是已列明项合计的下限**（字段 lowerBoundOnly: true），不是最终应付金额。
   各家共同缺失的费用不参与差异计算，但会实际发生。
3. **各家缺口不一致时 comparable=false 且 winner=null**。
   「少列三项的那家当然便宜」——这时的低价是废话。宁可不给答案，也不给错答案。
   这是本引擎与市面上所有"智能比价"产品的根本区别。
4. **汇率必须由调用方显式提供**（body.fx），不内置默认值、不联网取数。
   汇率是事实不是配置；内置默认值会让结论看起来确定，实际是编的。

典型返回：{ comparable, blockers[code/message/detail], quotes[subtotal/lowerBoundOnly/missingItems],
ranking[按金额升序], verdict[winnerId/spread/spreadPct/confidence] }。

与 freight.quote.compare 的分工：**那个回答「综合履约分、时效、风险选哪家」（多维打分，必给推荐）；
这个回答「这几份能不能比、真实差多少钱、要先补齐什么」（不能比就不给）。**

## 4H. 第十期 · 拼舱分摊 CoLoad

接口：POST ${base}/api/open/v1/coload/quote（公开免登录）　工具：freight.coload.quote

**为什么不先做「拼舱撮合板」**：直觉方案是让各家把货挂上来、系统凑箱撮合。
但撮合型产品有绕不开的冷启动死穴——板上没货就是个空页面，而「有货」恰恰是它自己要解决的问题。
而「分摊怎么算」是**每一票拼舱当下就要解决、且单人就能用**的问题：
一家货代自己就能先把账算清楚，再拿结果去问同行拼不拼。所以先交付可复算的尺子。

行业背景：拼箱（LCL）是「低海运费、高目的港费」的重灾区——目的港 CFS 拆箱费、洗箱费
按 CBM / 运费吨计收且带最低收费，**海运费低不代表落地成本低**。拼成整箱是规避这类费用的直接办法。
而拼舱最容易扯皮的正是钱怎么摊：凭什么我摊这么多。

分摊基准：**RT（运费吨 = max(体积 m³, 毛重吨)）**，这是拼箱与拼舱的行业通用基准。
按箱收取的费用（海运费、THC、文件费、铅封）按各家 RT 占比分摊；各家自付的费用（报关、拖车）不参与分摊。

**四条刻意边界（请勿"优化"掉）**：

1. **装不下就是装不下**：超体积 / 超重时 feasible=false 且**不给出分摊金额**。
   按理想情况折算出来的数字只会让人以为能装得下。
2. **危险品 / 冷冻货与普货混拼是拒绝计算，不是给个警告了事**。这是安全红线，不是偏好。
   两家都是危险品同样拒绝——不同类别危险品之间的隔离要求更复杂，本引擎不具备判断能力，宁可拒绝。
3. **不内置任何费率与汇率**：baseCurrency 必填，币种不一致时必须显式给 fx，否则报 fx_required。
4. **装载率低只给数据提示，不替用户拍板该不该拼**。划不划算还取决于拼箱那边的目的港费率，
   而那一半数据本引擎看不到——看不到就不下结论。

典型返回：{ feasible, boxType, totals[cbm/grossKg/rt/volumeUtilPct/weightUtilPct], remaining,
perBoxCostsTotal, tailDiff, parties[rt/sharePct/shareAmount/ownCostsTotal/totalPayable],
blockers[code/message], warnings[code/message] }。

另：本计算只按体积与毛重合计判断，**不做实际配载可行性判断**（单件尺寸、重心、堆叠、港口限重均以实际为准），
这一点在 warnings 里也会明确告知。

## 5. 开放接口

- GET ${base}/api/open/v1/orders（scope orders:read）
- GET ${base}/api/open/v1/orders/:orderNo
- GET ${base}/api/open/v1/bills（scope bills:read）
- GET ${base}/api/open/v1/freight-rates（scope rates:read）
- GET ${base}/api/open/v1/trust/:companyId（公开，无需 Key）
- GET ${base}/api/open/v1/trust/leaderboard（公开）
- GET ${base}/api/open/v1/carrier-reliability（公开）
- GET/POST ${base}/api/open/v1/dest/*（公开，无需 Key）
- GET ${base}/api/open/v1/promise/*（公开，无需 Key）
- POST ${base}/api/open/v1/quote/xray（公开，无需 Key）
- POST ${base}/api/open/v1/quote/compare（公开，无需 Key）
- POST ${base}/api/open/v1/coload/quote（公开，无需 Key）
- POST ${base}/api/mcp（MCP，JSON-RPC 2.0）

鉴权：X-Api-Key 头。
- **自助申请（免登录）**：POST ${base}/api/open/v1/keys/apply，body {name, contact, purpose, agree:true}。
  即签即返回明文，30 天自动过期，scope 仅 public:read（拿不到订单/账单/客户等租户数据）。
- 租户数据 Key：由租户在后台「系统设置 → 对外数据服务」签发。
- 绝大多数公开接口**不带 Key 也能直接调用**，匿名按 IP 有额度（默认 300 次/分钟）。

### 5.1 站内对接 / 公开企业名录（对外开放能力）

- **站内对接**：官网询价/留资表单已于 2026-11-26 下线；请通过 ${base}/admin 注册 / 登录，与平台内货代对接。
  **系统不自动报价、不自动发送邮件/短信/消息**；官网页脚仅在环境变量配置时展示静态联系方式。
- **公开企业名录**：页面 ${base}/directory，端点 GET ${base}/api/open/v1/directory（公开、无需 Key）。
  企业 **opt-in + 字段白名单**，默认不公开，且不含任何第三方联系方式。
- 边界区分：执行链、海外代理名录、同行挂牌里的
  **第三方联系方式仍不对外披露**——可验证不等于可绕过。

## 6. 数据边界

租户业务数据（订单/客户/账单/单证）绝不出租户、不用于训练、不向第三方共享。
对外可见的仅有：能力清单、TrustScore 分数与公开榜单、货代主动发布的运价。

## 7. 已知限制（诚实清单）

- 报价穿透是规则判定，不是市场比价结论。
- TrustScore 有冷启动问题：新接入方在样本积累前返回 insufficient_data。
- 船司准班率为外部快照（asOf ${trustscore.CARRIER_RELIABILITY_AS_OF}），会过期。
- 实时运价需自行申请第三方付费 API Key。
- 个人微信无开放 API，推送依赖复制文案或企业微信机器人 webhook。
- 目的港费用与 D&D 费率是公示费规快照（asOf 明示），会随船司调价变动，不是实时成交价。
- 目的港费用预估不含关税与增值税。
- 承诺引擎只记录承诺与结果，不托管赔付资金，也不自动判定违约。
- 美国 FMC 的 D&D 开票规则 2026-01 因法院判决移除了其中一部分，本站清单不构成法律意见。
`;
}

// ================= TrustScore 公开页（HTML + JSON-LD）=================
function trustPageHtml(base, cid, s) {
  const company = Object.values(data.companies || {}).find(c => c && c.id === cid);
  const cert = Object.values(data.companyCerts || {}).find(c => c && c.companyId === cid && c.status === 'APPROVED');
  const name = (company && company.name) || (cert && cert.name) || (cid ? '未知企业' : '');
  const ok = s.scoreStatus === 'OK';
  const rows = s.dimensions.map(d => {
    const sc = d.score === null
      ? '<span class="muted">样本不足</span>'
      : '<b>' + d.score + '</b><span class="muted"> / 100</span>';
    return `<tr><td>${escapeHtml(d.name)}<div class="muted">权重 ${Math.round(d.weight * 100)}%</div></td>
      <td class="num">${sc}</td>
      <td class="num">${d.sampleSize}</td>
      <td>${d.score === null ? '<span class="pill pill-w">样本不足</span>' : (d.score >= 80 ? '<span class="pill pill-g">良好</span>' : d.score >= 60 ? '<span class="pill pill-y">一般</span>' : '<span class="pill pill-r">偏低</span>')}</td></tr>`;
  }).join('');
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product', name: '履约评分 · ' + name,
    description: '由辰运通系统根据订单、报价、账单、单证、理赔等原始数据自动算出的六维履约评分。',
    brand: { '@type': 'Organization', name: '辰运通' },
    additionalProperty: s.dimensions.map(d => ({ '@type': 'PropertyValue', name: d.name, value: d.score === null ? 'insufficient_data' : d.score }))
  };
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>履约评分 · ${escapeHtml(name)} · 辰运通</title>
<meta name="description" content="${escapeHtml(name)} 的货代履约评分：${ok ? s.score + ' 分（' + s.grade + ' 级）' : '样本不足，暂不评分'}。由系统原始数据自动算出，附可重算证据哈希。">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#12181f;background:#fff;line-height:1.7}
.wrap{max-width:820px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:60px;display:flex;align-items:center}
.logo{font-weight:700}.logo span{color:#0b5fff}
h1{font-size:26px;margin:32px 0 4px}
h2{font-size:19px;margin:36px 0 8px}
.muted{color:#66727f;font-size:13px}
table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}
th,td{border:1px solid #e3e8ee;padding:9px 11px;text-align:left}
th{background:#f7f9fb}
.num{text-align:right;font-variant-numeric:tabular-nums}
.pill{font-size:12px;padding:2px 8px;border-radius:20px}
.pill-g{background:#e6f5ef;color:#0a7f5a}.pill-y{background:#fdf1e0;color:#b06a00}
.pill-r{background:#fdeceb;color:#c0392b}.pill-w{background:#f1f3f6;color:#66727f}
.big{font-size:44px;font-weight:700;letter-spacing:-1px}
.card{border:1px solid #e3e8ee;border-radius:8px;padding:18px;margin:18px 0}
code{background:#f7f9fb;border:1px solid #e3e8ee;border-radius:4px;padding:1px 5px;font-size:13px;word-break:break-all}
footer{border-top:1px solid #e3e8ee;margin-top:56px;padding:22px 0;color:#66727f;font-size:13px}
</style></head><body>
<header><div class="wrap"><div class="logo">辰运通<span>·</span>履约评分</div></div></header>
<div class="wrap">
<h1>${escapeHtml(name)}</h1>
<p class="muted">企业 ID：${escapeHtml(cid)}　|　${cert ? '已完成企业认证' : '未认证'}　|　纳入统计订单：${s.orderCount}</p>
<div class="card">
  ${ok ? `<div class="big">${s.score} <span class="muted" style="font-size:18px">/ 100　${s.grade} 级</span></div>`
        : `<div class="big muted" style="font-size:22px">样本不足 · 暂不评分</div>
           <p class="muted" style="margin-top:10px">有效维度覆盖 ${Math.round(s.coverage * 100)}%（需 ≥ 50%）。宁可不给分，也不编造分数。</p>`}
</div>
<h2>六维明细</h2>
<table><thead><tr><th>维度</th><th class="num">得分</th><th class="num">样本数</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table>
<h2>证据与对账</h2>
<p class="muted">分数由系统原始数据自动算出，被评对象只能补充证据、不能直接改分。任何第三方可用下列哈希重算对账：</p>
<p><code>evidenceHash (${escapeHtml(s.evidenceAlgo)}): ${escapeHtml(s.evidenceHash)}</code></p>
<p class="muted">算法：取「企业 ID + 订单数 + 按小时归桶的时间 + 各维分数与样本数」组成规范串后取 ${escapeHtml(String(s.evidenceAlgo).toUpperCase())}。</p>
<h2>口径说明</h2>
<ul class="muted">
<li>报价命中率 = 1 − |最终应收账单 − 初始报价| / 初始报价。它直接量化「低价揽货、高价收尾」。</li>
<li>开航准点率 = 计划开航日与⑩装船交单实际完成日的偏差；缺计划日或未完成的不计入样本。</li>
<li>单证质量 = 1 −（作废数 + 滞留数×0.5）/ 单证总数。</li>
<li>理赔表现 = 理赔率得分×0.6 + 结案速度得分×0.4。</li>
<li>流转时效 = 订单到装船的中位耗时，对比内置基准 ${escapeHtml(String((s.dimensions.find(d => d.key === 'flowSpeed') || {}).baselineDays || '—'))} 天。</li>
<li>合规留痕 = 哈希存证覆盖度×0.6 + 制裁筛查覆盖度×0.4。</li>
</ul>
</div>
<footer><div class="wrap">辰运通 · ChenyunTong　|　<a href="${base}/">返回首页</a>　|　<a href="${base}/llms.txt">/llms.txt</a><br>${publicContactHtml()}<a href="https://beian.miit.gov.cn" target="_blank" rel="noopener">沪ICP备2026062434号-1</a></div></footer>
</body></html>`;
}

// ================= 路由注册 =================
function register(app) {
  // 域名所有权验证文件（微信外部链接申诉 / 搜索引擎站长验证）：
  // 平台要求 https://chenyuntong.cn/<token>.txt 直接返回指定字符串才算验证通过。
  // 文件统一放 backend/public/verify/；文件名严格限定 32 位十六进制 + .txt，
  // 只开放这一个固定目录，不把整个 public 挂到根路径，避免意外暴露后台文件。
  app.get(/^\/([0-9a-f]{32})\.txt$/i, (req, res) => {
    const file = path.join(__dirname, 'public', 'verify', req.params[0].toLowerCase() + '.txt');
    res.sendFile(file, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });
  // ---------- L0：对外面孔（服务端渲染，AI 爬虫不执行 JS，必须静态可解析）----------
  // 静态站点 HTML 本身不读 env：读取文件后把页脚占位符替换成当前配置的静态联系方式。
  // 询价/留资表单已下线，这里只输出文本，不生成任何 mailto:/tel: 链接。
  function sendSitePage(res, file) {
    try {
      const html = injectPublicContact(fs.readFileSync(path.join(SITE_DIR, file), 'utf8'));
      res.type('html').send(html);
    } catch (e) {
      if (!res.headersSent) res.status(500).type('text/plain').send('页面暂不可用');
    }
  }
  app.get('/', (req, res) => sendSitePage(res, 'index.html'));
  // /site/* 直链同样走注入，避免绕过页脚渲染通道看到占位符。
  app.get('/site/index.html', (req, res) => sendSitePage(res, 'index.html'));
  app.get('/site/xray.html', (req, res) => sendSitePage(res, 'xray.html'));
  app.get('/site/compare.html', (req, res) => sendSitePage(res, 'compare.html'));
  app.use('/site', require('express').static(SITE_DIR));
  // 报价体检：一个免费公开工具。它本身就是获客产品——货主和 agent 用完就直接理解我们在做什么。
  app.get('/xray', (req, res) => sendSitePage(res, 'xray.html'));
  // 第九期 · 报价横向比价：免费的第二个公开工具。补齐了 Agent 最后一公里的空白——
  // 现有所有"智能比价"都在假装不同口径可比，而"假装可比"给出的低价推荐正是货主踩坑的起点。
  // 比价页同样走页脚注入（地址/电话），避免直出静态文件时露出占位符
  app.get('/compare', (req, res) => sendSitePage(res, 'compare.html'));
  // 履约评分榜
  app.get('/trust', (req, res) => {
    const lb = trustscore.leaderboard({ limit: 50 });
    const rows = lb.rows.map(r =>
      `<tr><td><a href="/trust/${encodeURIComponent(r.companyId)}">${escapeHtml(r.companyName || r.companyId)}</a></td>` +
      `<td class="num">${r.score === null ? '<span class="pill pill-w">样本不足</span>' : '<b>' + r.score + '</b>'}</td>` +
      `<td class="num">${r.score === null ? '—' : r.grade}</td>` +
      `<td class="num">${r.orderCount}</td>` +
      `<td>${r.certified ? '<span class="pill pill-g">已认证</span>' : '<span class="pill pill-n">未认证</span>'}</td></tr>`
    ).join('');
    res.type('html').send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>货代履约评分榜 · 辰运通</title>
<meta name="description" content="辰运通平台上各货代的 TrustScore 六维履约评分排行。分数由系统原始数据自动算出，附可重算证据哈希；样本不足者不给分。">
<link rel="canonical" href="/trust">
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#12181f;background:#fff;line-height:1.7}
a{color:#0b5fff;text-decoration:none}.wrap{max-width:860px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:60px;display:flex;align-items:center}.logo{font-weight:700}.logo span{color:#0b5fff}
h1{font-size:26px;margin:32px 0 6px}.muted{color:#66727f;font-size:13px}
table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px}th,td{border:1px solid #e3e8ee;padding:9px 11px;text-align:left}th{background:#f7f9fb}
.num{text-align:right;font-variant-numeric:tabular-nums}
.pill{font-size:12px;padding:2px 8px;border-radius:20px}.pill-g{background:#e6f5ef;color:#0a7f5a}.pill-w{background:#f1f3f6;color:#66727f}.pill-n{background:#f1f3f6;color:#66727f}
.note{background:#f7f9fb;border-left:3px solid #0b5fff;padding:14px 16px;margin:18px 0;border-radius:0 6px 6px 0;font-size:14px;color:#3d4a58}
footer{border-top:1px solid #e3e8ee;margin-top:56px;padding:22px 0;color:#66727f;font-size:13px}</style></head><body>
<header><div class="wrap"><div class="logo"><a href="/">辰运通<span>·</span></a> 履约评分榜</div></div></header>
<div class="wrap">
<h1>货代履约评分榜</h1>
<p class="muted">共 ${lb.total} 家企业 · 数据截至 ${lb.asOf.slice(0, 10)}</p>
<div class="note">分数由订单、报价、账单、单证、理赔等原始数据<strong>自动算出</strong>，被评对象只能补充证据、不能直接修改。
样本不足的企业<strong>不给分</strong>（显示"样本不足"而非 0 分）——宁可承认不知道，也不编造分数。每个分数附可重算的证据哈希，点进详情可见。</div>
<table><thead><tr><th>企业</th><th class="num">TrustScore</th><th class="num">等级</th><th class="num">纳入订单</th><th>认证</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">暂无企业数据</td></tr>'}</tbody></table>
<p class="muted">口径：报价命中率 30% + 开航准点率 20% + 单证质量 15% + 理赔表现 15% + 流转时效 10% + 合规留痕 10%。
有效维度覆盖不足 50% 的不出总分。</p>
</div>
<footer><div class="wrap">辰运通 · ChenyunTong　|　<a href="/">首页</a> · <a href="/xray">报价体检</a> · <a href="/llms.txt">/llms.txt</a><br>${publicContactHtml()}<a href="https://beian.miit.gov.cn" target="_blank" rel="noopener">沪ICP备2026062434号-1</a></div></footer>
</body></html>`);
  });

  // ---------- L1：可发现性 ----------
  app.get('/robots.txt', (req, res) => {
    const base = siteBase(req);
    res.type('text/plain').send(
      '# 辰运通 · ChenyunTong\n' +
      '# 允许主流 AI 助理与检索爬虫访问（llms.txt 是我们给模型的精选说明）\n\n' +
      'User-agent: *\n' +
      'Allow: /\n' +
      'Disallow: /admin\n' +
      'Disallow: /api/\n' +
      'Disallow: /p/\n\n' +
      '# AI assistants\n' +
      'User-agent: GPTBot\nAllow: /\nDisallow: /admin\nDisallow: /api/\n\n' +
      'User-agent: OAI-SearchBot\nAllow: /\n\n' +
      'User-agent: ClaudeBot\nAllow: /\n\n' +
      'User-agent: PerplexityBot\nAllow: /\n\n' +
      'User-agent: Google-Extended\nAllow: /\n\n' +
      'Sitemap: ' + base + '/sitemap.xml\n'
    );
  });

  app.get('/llms.txt', (req, res) => {
    res.type('text/markdown; charset=utf-8').send(llmsTxt(siteBase(req)));
  });
  app.get('/llms-full.txt', (req, res) => {
    res.type('text/markdown; charset=utf-8').send(llmsFullTxt(siteBase(req)));
  });
  app.get('/sitemap.xml', (req, res) => {
    const base = siteBase(req);
    const cids = new Set();
    Object.values(data.users || {}).forEach(u => { if (u && u.companyId) cids.add(u.companyId); });
    const urls = [
      { loc: base + '/', priority: '1.0', changefreq: 'weekly' },
      { loc: base + '/xray', priority: '0.9', changefreq: 'monthly' },
      { loc: base + '/compare', priority: '0.9', changefreq: 'monthly' },
      { loc: base + '/trust', priority: '0.9', changefreq: 'daily' },
      { loc: base + '/#xray', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/#trust', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/#price', priority: '0.7', changefreq: 'monthly' },
      { loc: base + '/#faq', priority: '0.6', changefreq: 'monthly' },
      // 公开工具页：服务端渲染，免登录。pulse 每小时都可能变，给 daily+0.8。
      { loc: base + '/pulse', priority: '0.8', changefreq: 'daily' },
      { loc: base + '/crossdoc', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/chain', priority: '0.7', changefreq: 'monthly' },
      { loc: base + '/sos', priority: '0.7', changefreq: 'monthly' },
      { loc: base + '/capacity', priority: '0.7', changefreq: 'daily' },
      { loc: base + '/facts', priority: '0.7', changefreq: 'monthly' },
      // 第四期：目的港与承诺。/dest 内容随费规变动，给 monthly；/promise 是榜单性质，给 daily。
      { loc: base + '/dest', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/release', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/disruption', priority: '0.8', changefreq: 'monthly' },
      { loc: base + '/agents', priority: '0.6', changefreq: 'daily' },
      { loc: base + '/promise', priority: '0.7', changefreq: 'daily' },
      // 第八期：同行甩货板（挂牌随时增减，给 hourly 级别的新鲜度信号）
      { loc: base + '/peerload', priority: '0.8', changefreq: 'hourly' },
      // 公开企业名录（官网询价/留资已下线，不再进 sitemap）
      { loc: base + '/directory', priority: '0.7', changefreq: 'daily' }
    ].concat(Array.from(cids).slice(0, 500).map(cid => ({
      loc: base + '/trust/' + encodeURIComponent(cid), priority: '0.4', changefreq: 'daily'
    // 白牌站：每个接入货代一个可被搜索引擎与 agent 独立抓取的页面。
    // 这是「入场券」的兑现处——不进 sitemap，等于给了同行一个在机器眼里不存在的网站。
    }))).concat((whitelabel.listBrands() || []).slice(0, 500).map(b => ({
      loc: base + '/s/' + encodeURIComponent(b.slug), priority: '0.6', changefreq: 'weekly'
    })));
    const body = urls.map(u =>
      `  <url><loc>${u.loc}</loc><changefreq>${u.changefreq}</changefreq><priority>${u.priority}</priority></url>`
    ).join('\n');
    res.type('application/xml').send(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + body + '\n</urlset>'
    );
  });

  // 能力清单：UCP 风格 /.well-known 发现机制；ucp 别名声明兼容意图
  app.get('/.well-known/agent-manifest.json', (req, res) => {
    res.json(agentManifest(siteBase(req)));
  });
  app.get('/.well-known/ucp', (req, res) => {
    const m = agentManifest(siteBase(req));
    res.json({
      ucp_version: 'compatible-intent-only',
      note: '本服务为 B2B 货代 SaaS，非零售电商。此处仅借用 UCP 的 /.well-known 能力发现机制发布能力清单，完整 UCP 商业流程未接入。',
      service: m.service, capabilities: m.capabilities.map(c => ({ id: c.id, name: c.name, description: c.description })),
      full_manifest: siteBase(req) + '/.well-known/agent-manifest.json'
    });
  });
  // A2A Agent Card：让别的 agent 知道我们是谁、能干什么
  app.get('/.well-known/agent.json', (req, res) => {
    const m = agentManifest(siteBase(req));
    res.json({
      name: m.service.name, description: m.service.description, url: m.service.url,
      version: '1.0', protocol: 'a2a',
      capabilities: { streaming: false, pushNotifications: true },
      skills: m.capabilities.map(c => ({ id: c.id, name: c.name, description: c.description, tags: ['freight', 'logistics', 'quote'] })),
      authentication: { schemes: ['apiKey'] },
      defaultInputModes: ['application/json'], defaultOutputModes: ['application/json']
    });
  });

  // ---------- L2 对外：TrustScore 公开页与 API ----------
  app.get('/trust/:companyId', (req, res) => {
    const cid = String(req.params.companyId || '');
    const s = trustscore.computeForCompany(cid, { includeSamples: false });
    res.type('html').send(trustPageHtml(siteBase(req), cid, s));
  });
  // 注意注册顺序：leaderboard 必须在 :companyId 之前，否则 "leaderboard" 会被当成 companyId 吃掉
  // （Express 按注册顺序匹配，静态段晚于动态段注册会永不命中）。
  app.get('/api/open/v1/trust/leaderboard', (req, res) => {
    res.json(trustscore.leaderboard({ limit: req.query.limit }));
  });
  app.get('/api/open/v1/trust/:companyId', (req, res) => {
    const cid = String(req.params.companyId || '');
    if (!cid || cid.length > 64) return res.status(400).json({ error: 'invalid_param' });
    res.json(trustscore.computeForCompany(cid, { includeSamples: req.query.samples === '1' }));
  });
  app.get('/api/open/v1/carrier-reliability', (req, res) => {
    // 契约修复：插件把 providerId 声明为「车队 ID」必填参数，但本端点此前**完全不读任何参数**
    // ——无论传什么都返回同一份全量快照，参数是纯装饰；且这份数据实为「船司/联盟准班率」而非车队。
    // 现支持按船司代号/名称筛选（providerId 或 q），并修正语义。
    const q = String((req.query && (req.query.providerId || req.query.q)) || '').trim().toLowerCase();
    let carriers = trustscore.CARRIER_RELIABILITY;
    if (q) carriers = carriers.filter(c => [c && c.key, c && c.name]
      .some(v => typeof v === 'string' && v.toLowerCase().includes(q)));
    res.json({
      asOf: trustscore.CARRIER_RELIABILITY_AS_OF,
      unit: 'percent',
      source: 'Sea-Intelligence Global Liner Performance #178 (2026-04/05) 公开报道整理',
      note: '外部快照数据，会过期；用于判断某票货所配船司/联盟的准班水平。',
      query: q || null,
      carriers
    });
  });

  // ---------- L2 对内：报价穿透（登录态）----------
  app.post('/api/quote/xray', authUser, (req, res) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.items) || !b.items.length) throw httpError(400, 'invalid_items');
      const result = quotexray.xray(b);
      logOp(req.user, {
        action: 'XRAY', entity: 'QUOTE', entityId: '',
        summary: '报价穿透：' + b.items.length + ' 项，风险 ' + result.risks.length + ' 处（高风险 ' + result.highRiskCount + '）',
        detail: { riskScore: result.riskScore, grade: result.grade, total: result.total }
      });
      res.json({ xray: result });
    } catch (e) {
      res.status((e && e.status) || 500).json({ error: (e && e.code) || 'internal_error' });
    }
  });
  // 公开只读版（无需登录）：供 agent 直接调用，不写库、不留痕业务数据
  app.post('/api/open/v1/quote/xray', (req, res) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.items) || !b.items.length) return res.status(400).json({ error: 'invalid_items' });
      if (b.items.length > 200) return res.status(400).json({ error: 'too_many_items' });
      res.json({ xray: quotexray.xray(b) });
    } catch (e) {
      res.status(500).json({ error: 'internal_error' });
    }
  });

  // ---------- 第九期 · 报价横向比价 QuoteCompare（登录态）----------
  // 与 XRay 的分工：XRay 回答「这一份报价有没有坑」，Compare 回答「这几份能不能比、谁更便宜」。
  app.post('/api/quote/compare', authUser, (req, res) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.quotes) || b.quotes.length < 2) throw httpError(400, 'invalid_quotes');
      if (b.quotes.length > 20) throw httpError(400, 'too_many_quotes');
      const result = quotecompare.compare(b);
      logOp(req.user, {
        action: 'COMPARE', entity: 'QUOTE', entityId: '',
        summary: '报价横向比价：' + b.quotes.length + ' 份，' +
          (result.comparable ? '可比，最低 ' + result.verdict.winnerName : '口径不一致，未给结论'),
        detail: { comparable: result.comparable, scope: result.meta.scope, baseCurrency: result.meta.baseCurrency }
      });
      res.json({ compare: result });
    } catch (e) {
      res.status((e && e.status) || 500).json({ error: (e && e.code) || 'internal_error' });
    }
  });

  // 公开只读版（无需登录）：这是本模块**主要被调用的形态**——
  // 货主的私人 agent 拿到三家报价后要横向比价，它不会也不该先来注册一个货代账号。
  // 不写库、不留痕业务数据，纯计算。
  app.post('/api/open/v1/quote/compare', (req, res) => {
    try {
      const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
      const rr = rl.openApiIpLimiter.hit('qcmp:' + ip);
      if (!rr.allowed) {
        res.set('Retry-After', String(rr.retryAfter));
        return res.status(429).json({ error: 'rate_limited', retryAfter: rr.retryAfter });
      }
      const b = req.body || {};
      if (!Array.isArray(b.quotes) || b.quotes.length < 2) return res.status(400).json({ error: 'invalid_quotes' });
      if (b.quotes.length > 20) return res.status(400).json({ error: 'too_many_quotes' });
      // 单份报价 200 项封顶，防止构造超大 payload 打满 CPU（N 份 × M 项的双层复杂度）
      const tooBig = b.quotes.some(q => Array.isArray(q.items) && q.items.length > 200);
      if (tooBig) return res.status(400).json({ error: 'too_many_items' });
      res.json({ compare: quotecompare.compare(b) });
    } catch (e) {
      // 保留引擎抛出的 4xx 语义：抛 internal_error 会让调用方（尤其是 agent）
      // 分不清「自己参数写错了」和「服务端坏了」，只能无脑重试。
      res.status((e && e.status) || 500).json({
        error: (e && e.code) || 'internal_error',
        extra: (e && e.extra) || undefined
      });
    }
  });

  // 拼舱分摊（公开免登录）：纯计算，不写库、不留痕业务数据。
  // 货代自己要算清楚各家摊多少，货主的 agent 也要能替他核一遍——
  // 它不会也不该为了算一次分摊先注册一个货代账号。
  app.post('/api/open/v1/coload/quote', (req, res) => {
    try {
      const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
      const rr = rl.openApiIpLimiter.hit('cload:' + ip);
      if (!rr.allowed) {
        res.set('Retry-After', String(rr.retryAfter));
        return res.status(429).json({ error: 'rate_limited', retryAfter: rr.retryAfter });
      }
      const b = req.body || {};
      if (!Array.isArray(b.parties) || b.parties.length < 2) return res.status(400).json({ error: 'invalid_parties' });
      if (b.parties.length > 50) return res.status(400).json({ error: 'too_many_parties' });
      if (Array.isArray(b.perBoxCosts) && b.perBoxCosts.length > 200) return res.status(400).json({ error: 'too_many_costs' });
      res.json({ coload: coload.quote(b) });
    } catch (e) {
      const status = (e && e.status) || 500;
      res.status(status).json({
        error: (e && e.code) || 'internal_error',
        // 4xx 是「用户改一下就能继续」的错误，必须把人话一起回出去。
        // 只回 invalid_amount 这种 code，前端小白看到的是一串英文，不知道要改哪个格子。
        // 5xx 不回 message：内部异常详情不该出网。
        message: status < 500 ? String((e && e.message) || '') : undefined,
        extra: (e && e.extra) || undefined
      });
    }
  });

  console.log('[routes] Agent 时代可发现层已注册（站点 / llms.txt / agent-manifest / sitemap / TrustScore 公开页 / 报价穿透 / 报价比价 / 拼舱分摊）');
}

module.exports = register;
module.exports.agentManifest = agentManifest;
module.exports.llmsTxt = llmsTxt;
