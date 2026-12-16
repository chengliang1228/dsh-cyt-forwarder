'use strict';
// Agent 时代 · L3 可执行层：MCP（Model Context Protocol）服务端核心
// 协议：JSON-RPC 2.0。传输由 routes-mcp.js（HTTP POST /api/mcp）与本文件（stdio）共用。
//
// 为什么是 MCP 而不是再造一个 REST：
//   MCP 已是 agent 接外部工具的事实标准（Anthropic 2024-11 发布，2026 年被 UCP 等
//   上层商业协议直接复用为传输）。货主的 personal agent 不需要理解我们的业务模型，
//   只需要看见「有哪些工具、每个工具要什么参数、会返回什么」。这正是 MCP 的价值。
//
// 设计原则：
//   · 工具分两级：公开工具（询价/穿透/评分/基准）无需凭证；私有工具（查单/账单）需 API Key。
//     这样 agent 至少能「先试一下」，不会因为卡在人工申请密钥的环节而流失。
//   · 所有工具返回结构化 JSON 文本 + 一句人话结论，兼顾 agent 解析与向货主复述。
//   · 出错也要返回结构化内容，绝不让 agent 拿到一堆 HTML 错误页。

const { data } = require('./store');
const trustscore = require('./trustscore');
const specialization = require('./specialization');
const quotexray = require('./quotexray');
const quotecompare = require('./quotecompare');
const coload = require('./coload');
const integrations = require('./integrations');
const deadline = require('./deadline');
const notify = require('./notify');
// 第二期「C 类能力数字化」：这三块是通用 agent 复制不了的本地能力，
// 把它们做成工具，等于让货主的 agent 直接拥有港口本地的现场感知。
const pulse = require('./pulse');
const sos = require('./sos');
const capacity = require('./capacity');
const crossdoc = require('./crossdoc');
const chain = require('./chain');
const credit = require('./credit');
// 第四期：目的港这一半 + 契约化那一步
const dest = require('./dest');
const promise = require('./promise');
const release = require('./release');
const disruption = require('./disruption');
const agentnet = require('./agentnet');
// 第八期：同行甩货板 + Agent 委托授权
const peerload = require('./peerload');
const mandate = require('./mandate');

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'chengyuntong-forwarder', version: '1.0.0' };

// ================= 工具定义 =================
const TOOLS = [
  {
    name: 'freight.quote.xray',
    title: '报价穿透',
    description: '把一份货代报价按「海运费/附加费/起运港本地费/目的港费用/货代服务费/未分类」逐项归类，标注每项是否有计价依据，并检测 9 类隐形收费风险（裸价缺项、目的港未披露、模糊条款"实报实销"、附加费无依据、计费重比例异常、汇率敞口、重复收费、无有效期、未说明是否保舱）。输出带 HMAC 签名的全包价上限。用途：判断一份报价后续会不会被加钱。',
    inputSchema: {
      type: 'object',
      required: ['items'],
      properties: {
        items: { type: 'array', description: '报价条目数组', items: { type: 'object', properties: { label: { type: 'string', description: '费用名称，如"海运费""码头操作费 THC"' }, amount: { type: 'number' }, currency: { type: 'string' }, basisUrl: { type: 'string', description: '计价依据链接，有则视为 verified' }, note: { type: 'string' } }, required: ['label', 'amount'] } },
        origin: { type: 'string', description: '起运港代码，如 CNSHA' },
        destPort: { type: 'string', description: '目的港代码，如 NLRTM' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] },
        containerMode: { type: 'string', enum: ['FCL', 'LCL'] },
        tradeTerm: { type: 'string', enum: ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'] },
        currency: { type: 'string', description: '报价币种，默认 CNY' },
        validUntil: { type: 'string', description: '报价有效期' },
        fxLocked: { type: 'boolean', description: '汇率是否锁定' },
        spaceGuaranteed: { type: 'boolean', description: '是否保舱' }
      }
    },
    public: true
  },
  {
    name: 'freight.trust.lookup',
    title: '货代履约评分查询',
    description: '按 companyId 查询一家货代的 TrustScore 六维履约评分：报价命中率(30%)、开航准点率(20%)、单证质量(15%)、理赔表现(15%)、流转时效(10%)、合规留痕(10%)。样本不足时返回 insufficient_data 而非编造分数；每个分数附可重算的证据哈希。用途：判断这家货代值不值得托付。',
    inputSchema: {
      type: 'object', required: ['companyId'],
      properties: { companyId: { type: 'string' }, includeSamples: { type: 'boolean' } }
    },
    public: true
  },
  {
    name: 'freight.trust.leaderboard',
    title: '履约评分榜',
    description: '返回平台上各货代的 TrustScore 排行。样本不足的排在最后（而非按 0 分排），避免误导。',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', description: '1-50，默认 20' } } },
    public: true
  },
  {
    name: 'freight.specialization.match',
    title: '专精货代匹配',
    description: '货主 agent 输入货类(cargoType) + 目的港(destPort)，返回做过同类货、且样本充足（≥5 票）的专精货代排行：按票数优先、再按报价命中率/准点率/零事故率综合排序。origin/containerType 可进一步缩小范围。某格样本不足 5 票不会出现在结果里（宁可不推荐，也不拿小样本冒充专精）。用途：解决货主最大痛点——找不到"懂自己这批货"的货代。',
    inputSchema: {
      type: 'object', required: ['cargoType', 'destPort'],
      properties: {
        cargoType: { type: 'string', description: '货物类型，如 普货/敏感货/危险品/冷冻货/超限货/散货拼箱' },
        origin: { type: 'string', description: '起运港代码（可选，缩小范围）' },
        destPort: { type: 'string', description: '目的港代码，如 NLRTM（鹿特丹）' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'], description: '箱型（可选）' },
        limit: { type: 'number', description: '1-50，默认 20' }
      }
    },
    public: true
  },
  {
    name: 'freight.carrier.reliability',
    title: '船司/联盟准班率基准',
    description: '返回主要承运商与联盟的班期准班率基准（Sea-Intelligence GLP #178, 2026-04/05）：Gemini 91.4%、MSC 79.7%、Ocean Alliance 69.7%、Premier Alliance 54.0%。用途：判断某票货配的船司靠不靠谱，以及给交期留多少余量。注意这是外部快照，asOf 字段明示时效。',
    inputSchema: { type: 'object', properties: {} },
    public: true
  },
  {
    name: 'freight.rate.reference',
    title: '航线参考运价',
    description: '查询指定航线与箱型的参考运价。未配置第三方付费运价 API 时回退内置定价规则，并在响应中标注 provider=manual，绝不在无数据时编造实时价。',
    inputSchema: {
      type: 'object', required: ['origin', 'destPort', 'containerType'],
      properties: {
        origin: { type: 'string' }, destPort: { type: 'string' },
        containerType: { type: 'string' }, containerMode: { type: 'string', enum: ['FCL', 'LCL'] }
      }
    },
    public: true
  },
  {
    name: 'freight.quote.compare',
    title: '多方案质量加权比价',
    description: '对多份报价比价并给出推荐。不是纯比价：价格分 50% + 履约分(TrustScore) 30% + 时效分 20%。每份报价会先跑穿透，风险高的扣分。返回可解释的推荐理由，供 agent 向货主复述。用途：解决"初期只比价选了最低价"这个导致 72.3% 投诉的根源。',
    inputSchema: {
      type: 'object', required: ['options'],
      properties: {
        options: {
          type: 'array',
          description: '候选方案数组',
          items: {
            type: 'object',
            properties: {
              vendorName: { type: 'string' }, companyId: { type: 'string', description: '有则自动取 TrustScore' },
              trustScore: { type: 'number', description: '已知履约分（0-100），无 companyId 时可手填' },
              transitDays: { type: 'number', description: '承诺时效（天）' },
              spaceGuaranteed: { type: 'boolean' },
              quote: { type: 'object', description: '传给 freight.quote.xray 的完整入参' }
            },
            required: ['quote']
          }
        },
        weights: { type: 'object', properties: { price: { type: 'number' }, trust: { type: 'number' }, speed: { type: 'number' } } }
      }
    },
    public: true
  },
  {
    name: 'freight.deadline.guard',
    title: '港口硬时间轴守卫',
    description: '按港口硬时间轴判断一票货"来不来得及"：逐节点检查 VGM 申报、报关一放、进港落箱、二放，以及截单 SI / 截关 CY / 开船 ETD 三条红线；校验港口特有的顺序（先一放、后进港、再二放，与外高桥相反）；检查 40HQ 超重（>30480kg 产生超重费约 832 元/柜，>28000kg 可能拒装）；提示缺失的船名/航次/提单号（它们是所有外部箱态查询的主键）。用途：在截关窗口关闭前把人拦下来——这是货主痛点排序第一的问题（甩柜/错过截关），补救窗口仅 3 天。',
    inputSchema: {
      type: 'object',
      properties: {
        vesselName: { type: 'string' }, vesselVoyage: { type: 'string' }, blNo: { type: 'string' }, soNo: { type: 'string' },
        cutOffSi: { type: 'string', description: '截单 SI 时间' },
        cutOffCy: { type: 'string', description: '截关 CY 时间' },
        etd: { type: 'string', description: '开船 ETD' },
        vgmSubmittedAt: { type: 'string' }, customsReleaseAt: { type: 'string', description: '报关一放' },
        gateInAt: { type: 'string', description: '进港落箱' }, customsRelease2At: { type: 'string', description: '报关二放' },
        grossWeight: { type: 'number' }, containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] },
        now: { type: 'number', description: '可选，用于回放计算的当前时间戳' }
      }
    },
    public: true
  },
  {
    name: 'freight.order.track',
    title: '订单进度跟踪',
    description: '按订单号查询 10 步流程进度与关键节点时间（接单→报价→托运→审核→订舱→派单→装箱→报关→运抵→装船交单）。需要 API Key 与 orders:read 权限。',
    inputSchema: { type: 'object', required: ['orderNo'], properties: { orderNo: { type: 'string' } } },
    public: false, scope: 'orders:read'
  },
  {
    name: 'freight.credit.check',
    title: '客户信用与垫资风控',
    description: '判断一票订单能不能接：客户信用额度是否够用、本单后净垫资是否会突破红线（默认不超过流动资金的 50%）、该客户历史回款表现如何。返回可执行的拦截理由。这是货代侧唯一会直接导致公司死亡的风险（先付船公司、后收客户款的账期错配）。需要 API Key 与 bills:read 权限——授信与垫资是高度敏感的财务数据，不对外公开。',
    inputSchema: {
      type: 'object', required: ['customerName', 'cnyAmount'],
      properties: {
        customerName: { type: 'string', description: '客户名称' },
        cnyAmount: { type: 'number', description: '本单金额（CNY）' },
        advanceCnyAmount: { type: 'number', description: '本单需要货代垫付的金额（CNY），缺省等于 cnyAmount' }
      }
    },
    public: false, scope: 'bills:read'
  },

  // ===== 第二期：C 类能力（本地实时情报 / 救急 / 车队档期）=====
  {
    name: 'freight.pulse.query',
    title: '港口本地实时情报',
    description: '查询港口现场实时情报：闸口拥堵等待时长、堆场可提空箱数、查验排队票数、东海大桥通行状态、码头截关变更、天气封港、通关系统异常。数据由现场的车队司机/报关行/堆场人员众包上报，带时间衰减（半衰期 45–360 分钟，按类型定）、上报者历史信誉加权与多人交叉确认，每条附置信度与可验证哈希。用途：回答"现在港口进港堵不堵""哪个堆场还有箱""查验排到哪了"——这些信息没有公开数据接口，行业里今天靠人脉与微信群传递。没数据时返回 insufficient_data，不编造。',
    inputSchema: {
      type: 'object',
      properties: {
        place: { type: 'string', enum: ['YS1', 'YS2', 'YS3', 'YS4', 'DH', 'LCH', 'WGQ', 'CFS'], description: 'YS1-4=港口一至四期，DH=东海大桥，LCH=芦潮港，WGQ=外高桥，CFS=周边堆场/仓库' },
        type: { type: 'string', enum: ['GATE_CONGESTION', 'YARD_EMPTY', 'INSPECTION_QUEUE', 'BRIDGE_WINDOW', 'TERM_CHANGE', 'WEATHER_CLOSE', 'CUSTOMS_SYSTEM'] },
        minConfidence: { type: 'number', description: '0-100，过滤低置信度情报' },
        limit: { type: 'number', description: '1-200，默认 50' }
      }
    },
    public: true
  },
  {
    name: 'freight.pulse.aggregate',
    title: '港口情报单点聚合结论',
    description: '取某个地点某类情报的置信度加权聚合结论（数值型取加权中位数，状态型取置信度最高者）。比 freight.pulse.query 更适合直接回答一个具体问题，例如"港口一期闸口现在要等多久"。',
    inputSchema: {
      type: 'object', required: ['place', 'type'],
      properties: {
        place: { type: 'string', enum: ['YS1', 'YS2', 'YS3', 'YS4', 'DH', 'LCH', 'WGQ', 'CFS'] },
        type: { type: 'string', enum: ['GATE_CONGESTION', 'YARD_EMPTY', 'INSPECTION_QUEUE', 'BRIDGE_WINDOW', 'TERM_CHANGE', 'WEATHER_CLOSE', 'CUSTOMS_SYSTEM'] }
      }
    },
    public: true
  },
  {
    name: 'freight.facts.lookup',
    title: '港口作业规则事实库',
    description: '查询港口不会随时间变化的硬性作业规则：进港顺序（先一放→进港→二放，与外高桥相反）、40HQ 超重阈值 30480kg 与 28 吨拒装线、VGM 错误罚款 5000–50000 元、甩柜后 3 天改配窗口、订舱需提前 10–14 天（旺季 15–30 天）、东海大桥错峰时段、三条硬红线（截单SI/截关CY/开船ETD）、港口吞吐底数。这些规则有据可查且不会衰减，可放心引用。',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '按主题过滤，如「超重阈值」' },
        audience: { type: 'string', enum: ['货主', '货代', '车队', '报关行'], description: '按适用对象过滤' }
      }
    },
    public: true
  },
  {
    name: 'freight.sos.profile',
    title: '货代救急能力画像',
    description: '查询某货代的历史救急响应能力：平均/中位响应时长、中位到场时长、响应达标率、处理过的异常类型分布。救急（超重改配、截关抢修、查验陪同、车辆故障）是货主最痛却最无系统支撑的环节——行业里"救急一次胜过报价十次"，但今天全靠老板手机。样本不足（<3 单）返回 insufficient_data。',
    inputSchema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string' }, minSample: { type: 'number' } } },
    public: true
  },
  {
    name: 'freight.sos.schema',
    title: '救急工单类型与 SLA 承诺',
    description: '查询 9 类异常（截关抢修/车辆故障/进港被拒/超重改配/堆场无箱/查验陪同/VGM 差错/改单急办/其他）及其对外承诺的响应时长与到场时长（分钟）。这是"可承诺的服务"，不是内部目标值。',
    inputSchema: { type: 'object', properties: {} },
    public: true
  },
  {
    name: 'freight.capacity.board',
    title: '港口车队档期总览',
    description: '查询某日各区域可用拖车档期：可用车次、参与车队数、价格区间。旺季"排不上队"今天靠人情解决（"别用平台随机派，要有人情和互信"），本接口把它变成可查询的排期表。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD，缺省今天' },
        area: { type: 'string', enum: ['YS', 'PD', 'SJ', 'JD', 'FX', 'ZJ', 'JS'], description: 'YS=港口/芦潮港，PD=浦东，SJ=松江/青浦，JD=嘉定/宝山，FX=奉贤/金山，ZJ=浙江，JS=江苏' }
      }
    },
    public: true
  },
  {
    name: 'freight.capacity.reliability',
    title: '车队档期履约分',
    description: '查询某车队的档期履约表现：准时率、准时/迟到/爽约次数、履约分（准时100%、迟到50%、爽约0%）。好车队凭它拿溢价，而不是被随机派单压价。样本不足（<3 次）返回 insufficient_data。',
    inputSchema: { type: 'object', required: ['providerId'], properties: { providerId: { type: 'string' } } },
    public: true
  },
  {
    name: 'freight.crossdoc.check',
    title: '单单一致校验',
    description: '校验一票货的多份单据（发票/装箱单/托书/报关单/提单/SI/VGM）是否互相一致：品名、件数、毛重、净重、金额、币种、收货人、箱号、HS 编码。另含单证内部逻辑与港口专属规则：净重>毛重（必退单）、40HQ 毛重超 30480kg（超重费约 832 元/柜，超 28000kg 可能拒装）、单件均重超 1500kg（需特种装卸）、VGM 与毛重差超 5%（罚款 5000–50000 元）、HS 章节与品名不匹配、敏感货命中（含电池/带磁/液体粉末/木包装需 IPPC/品牌侵权）。用途：报关前拦截——单证不一致会导致查验、退单与改单费，且改单费通常由货代自担。品名"详略不同"不会被误报为不一致。',
    inputSchema: {
      type: 'object', required: ['docs'],
      properties: {
        docs: {
          type: 'array',
          description: '单据数组，每项 {docType, refNo, fields}，docType ∈ INVOICE/PACKING/BOOKING/SI/DECL/BL/VGM/CUSTOMS',
          items: {
            type: 'object',
            properties: {
              docType: { type: 'string', enum: ['INVOICE', 'PACKING', 'BOOKING', 'SI', 'DECL', 'BL', 'VGM', 'CUSTOMS'] },
              refNo: { type: 'string' },
              fields: {
                type: 'object',
                properties: {
                  goodsName: { type: 'string' }, packages: { type: 'number' },
                  grossWeight: { type: 'number', description: 'kg' }, netWeight: { type: 'number', description: 'kg' },
                  volume: { type: 'number', description: 'm³' }, amount: { type: 'number' },
                  currency: { type: 'string' }, consignee: { type: 'string' }, shipper: { type: 'string' },
                  containerNo: { type: 'string' }, containerType: { type: 'string' },
                  hsCode: { type: 'string' }, blNo: { type: 'string' }
                }
              }
            }
          }
        }
      }
    },
    public: true
  },
  {
    name: 'freight.chain.lookup',
    title: '执行链查询（谁在干我的活）',
    description: '查询一票货的实际执行链：每一环由哪家公司执行（货代/一代NVOCC/车队/仓库/报关行/码头/船公司/海外代理）、是否具备资质、开始与完成时间、每一环附可验证哈希。同时给出转包层数、直连度与责任真空分析（缺哪一环 = 出事时无人认领）。行业现状是"大公司接单后港口这段照样外包"，货主付的价格含层层转包与品牌溢价却无从得知——本接口把执行链变成可验证事实。联系方式依商业边界不对外披露。',
    inputSchema: { type: 'object', required: ['orderRef'], properties: { orderRef: { type: 'string', description: '订单号或外部业务号' } } },
    public: true
  },
  // ===== 第四期：目的港这一半（前三期全部止于装船，而 72.3% 的投诉发生在船开之后）=====
  {
    name: 'freight.dest.estimate',
    title: '目的港费用预估',
    description: '预估一票货在目的港要花多少钱：DTHC、换单费、进口清关代理费、舱单申报（ENS/AMS/ISF）、ISPS、派送、熏蒸、查验辅助，以及美线法定的 MPF(0.3464%)/HMF(0.125%)。输出逐项区间与由谁承担（FOB/CFR/CIF 由收货人；DAP/DDU/DDP 由卖方）。**不含关税与增值税**——那是按 HS 编码与目的国税率算的，混在一起会让人误以为落地成本能算准。用途：判断 DDP/DDU 报价会不会亏，以及收货人到港要准备多少钱。',
    inputSchema: {
      type: 'object', required: ['destPort'],
      properties: {
        destPort: { type: 'string', description: '目的港代码(NLRTM)/港口名(鹿特丹)/区域码(EU)' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] },
        containerQty: { type: 'number' },
        tradeTerm: { type: 'string', enum: ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'] },
        declaredValueUsd: { type: 'number', description: '申报货值(USD)，用于美线 MPF/HMF' },
        delivery: { type: 'boolean', description: '是否含派送到门，默认 true' },
        woodPackage: { type: 'boolean', description: '实木包装（未做 IPPC 会在港强制熏蒸）' },
        inspectionExpected: { type: 'boolean' },
        revenueTons: { type: 'number', description: '拼箱运费吨' }
      }
    },
    public: true
  },
  {
    name: 'freight.dest.dd_calc',
    title: '滞港费与滞箱费计算',
    description: '计算集装箱超期产生的滞港费（Demurrage）与滞箱费（Detention），按船司公示的阶梯费率逐日累加。三条最容易搞错的起算规则：① 免堆期自**卸船日**起算，不是到港日也不是靠泊日；② 免箱期自**提柜离港次日**起算；③ **海关扣货与港口拥堵都不停表**（需另行申请 waiver）。美西 40HC 有马士基/MSC/达飞/中远/赫伯罗特/ONE 的公示费规，其余区域用区域基准。用途：到港前算清超期成本，或到港后核对方算得对不对。',
    inputSchema: {
      type: 'object', required: ['destPort', 'dischargeAt'],
      properties: {
        destPort: { type: 'string' }, carrier: { type: 'string', description: 'MAERSK/MSC/CMA/COSCO/HPL/ONE' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ'] },
        containerQty: { type: 'number' },
        dischargeAt: { type: 'string', description: '卸船日期 YYYY-MM-DD（起算点，不是到港日）' },
        gateOutAt: { type: 'string', description: '提柜离港日期，未提则留空' },
        emptyReturnAt: { type: 'string', description: '还空箱日期，未还则留空' },
        asOf: { type: 'string', description: '未提/未还时按此日期续算，默认今天' }
      }
    },
    public: true
  },
  {
    name: 'freight.dest.dd_watch',
    title: '免箱期到期预警',
    description: '还没超期时最有用：告诉用户免堆期还剩几天、从哪天开始计费、超期首日费率多少。滞港费是典型的「知道的时候已经发生了」的钱，本工具是主动型预警而非被动查询。',
    inputSchema: {
      type: 'object', required: ['destPort', 'dischargeAt'],
      properties: {
        destPort: { type: 'string' }, carrier: { type: 'string' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ'] },
        dischargeAt: { type: 'string' }, gateOutAt: { type: 'string' }, asOf: { type: 'string' }
      }
    },
    public: true
  },
  {
    name: 'freight.dest.bill_check',
    title: '目的港账单反查',
    description: '把收到的目的港账单逐项与市场区间对照，找出**重复收费**（同一项收两次）、**虚高费率**（高于区间 20% 以上）、**打包杂费**（操作费/管理费/加急费等无官方依据的虚构项）。同时提示反向信号：某项明显低于市场价时，可能是起运港低价揽货后在别处补回。用途：给收货人一份可以直接拿去书面异议的对照结果。',
    inputSchema: {
      type: 'object', required: ['destPort', 'items'],
      properties: {
        destPort: { type: 'string' }, containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ'] },
        items: {
          type: 'array',
          description: '账单条目：{key, amount}。key ∈ DTHC/DO/CUSTOMS/MANIFEST/ISPS/DELIVERY/FUMIGATION/INSPECTION/PIERPASS/LCL_CFS/MPF/HMF；不在清单内的会提示为需核实项',
          items: { type: 'object', properties: { key: { type: 'string' }, amount: { type: 'number' } }, required: ['key', 'amount'] }
        }
      }
    },
    public: true
  },
  {
    name: 'freight.dest.facts',
    title: '目的港规则事实库',
    description: '目的港侧的硬性规则：免堆/免箱起算点与不停表规则、美西 40HC 阶梯费率、超期 7/14/21 天的累计成本、印度滞港滞箱同时计收、美线 MPF/HMF 法定税费、拼箱低收高收陷阱、木质包装熏蒸、DAP 与 DDP 的责任分界、美线 ISF 24 小时申报。**含美国 FMC 2026 生效的法定抗辩权**：承运人须 30 天内开票、只能向合同方或收货人开票、发票必须含箱号/免期起止/费率/依据，缺项则被开票方无付款义务。这些散落在老师傅的经验里，全网此前没有结构化版本。',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['货主', '货代'] } } },
    public: true
  },
  {
    name: 'freight.promise.verify',
    title: '承诺验证',
    description: '按承诺编号（形如 P-2610-0001）核一份承诺：原文、签发日期、有效期、当前状态（待判定/已兑现/已违约/已撤销）、结果留痕与依据，以及 HMAC 签名是否仍然匹配。**任何人都能独立重算签名，不需要信任本服务**——如果内容被改过，这里会直接指出。承诺类型含保舱（赔甩柜）、目的港费用上限、开航时效、单证一次通过、报价不加价。用途：货主拿到货代给的承诺编号后，自己核一遍真伪与兑现记录。',
    inputSchema: { type: 'object', required: ['promiseNo'], properties: { promiseNo: { type: 'string', description: '承诺编号，形如 P-2610-0001' } } },
    public: true
  },
  {
    name: 'freight.promise.keep_rate',
    title: '承诺兑现率',
    description: '查询某货代的承诺兑现率与分项记录。兑现率 = 兑现 ÷(兑现 + 违约)，**撤销数单独披露**（不并入分母）——否则「签 100 单、违约 90 单、撤掉那 90 单」就能把兑现率洗成 100%。样本不足（已判定 < 3 份）返回 insufficient_data 而不是编一个数字：两单全兑现的 100% 不是质量信号，是运气。用途：在历史统计之外，用「敢承诺且兑现了」判断一家货代。',
    inputSchema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string' }, type: { type: 'string', enum: ['SPACE', 'DESTCAP', 'ETD', 'DOCFIRST', 'QUOTEHOLD'] } } },
    public: true
  },
  // ---- 第五期：目的港交付与货权 ----
  {
    name: 'freight.release.checklist',
    title: '发货前货权风险检查',
    description: '把「发哪里、什么贸易条款、怎么放货、怎么收款、谁指定货代」五个变量丢进来，拿到分级风险（红线/高危/注意/提示）+ 每条的成因 + 必做动作 + 绝不能做的事。覆盖无单放货六类高发场景（FOB 买方指定货代、尾款未到账就电放、赊销用海运单、记名提单发巴西/委内瑞拉/安哥拉、异地电放、无资质货代出分单）、弃货连带责任，并自动附上目的国/起运国的免费资质核验要求。**这是发货前唯一能拦住钱货两空的环节，事后跨国诉讼 1–3 年且执行困难。**',
    inputSchema: {
      type: 'object', required: ['destCountry', 'deliveryMode', 'settlement'],
      properties: {
        destCountry: { type: 'string', description: '目的国 ISO2，如 BR / US / DE。填 RISK_JURISDICTIONS 之外的国家也接受，只是不触发法域专属规则' },
        deliveryMode: { type: 'string', enum: ['ORIGINAL', 'TELEX', 'WAYBILL', 'STRAIGHT'], description: '正本提单 / 电放 / 海运单 / 记名提单' },
        settlement: { type: 'string', enum: ['TT_100_PRE', 'DEPOSIT_BL_COPY', 'LC', 'DP', 'DA', 'OA'] },
        consigneeForm: { type: 'string', enum: ['TO_ORDER', 'TO_ORDER_BANK', 'STRAIGHT'] },
        tradeTerm: { type: 'string', enum: ['FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'EXW'] },
        buyerNominated: { type: 'boolean', description: '是否买方指定货代（FOB 下高危）' },
        originCountry: { type: 'string', description: '起运国，默认 CN' }
      }
    },
    public: true
  },
  {
    name: 'freight.release.modes',
    title: '放货方式风险矩阵',
    description: '四种放货方式（正本提单/电放/海运单/记名提单）在给定结算方式下的风险判定。核心只有一列：是否为物权凭证。判定结果含 BLOCK（不能这么做）/ CAUTION / OK。用途：只想快速比较「这几种放货方式哪个安全」时，不必填完整清单。',
    inputSchema: { type: 'object', properties: { settlement: { type: 'string', enum: ['TT_100_PRE', 'DEPOSIT_BL_COPY', 'LC', 'DP', 'DA', 'OA'] } } },
    public: true
  },
  {
    name: 'freight.release.license',
    title: '货代资质核验要求',
    description: '按目的国/起运国给出**免费公开**的资质核验要求与保证金金额。美国线：FMC OTI 牌照，46 CFR 515.21 —— 海运货代 USD 50,000、美国本土 NVOCC USD 75,000、注册外国 NVOCC USD 150,000、每个非独立法人分支另加 USD 10,000，可在 fmc.gov OTI License Search 查状态与 bond 是否失效。中国线：无船承运提单登记，保证金 CNY 800,000、每分支 +200,000（《国际海运条例》第七、八条）。附无牌经营的具体后果。',
    inputSchema: { type: 'object', properties: { destCountry: { type: 'string' }, originCountry: { type: 'string' } } },
    public: true
  },
  {
    name: 'freight.release.hold',
    title: '扣单合法性边界',
    description: '货代扣押提单（压单/卡单）的五类情形及其判断：本票运费未付清（通常认可）、上一手货代欠费连坐本票货主（法律上不成立但实务中仍发生）、以扣单为筹码二次加价（已有判例认定胁迫须返还）、FOB 下听买方指令扣单（合约层面风险）、为掩盖无单放货而拖延。**给的是判断维度与公开判例方向，不是法律结论**——同一行为在不同事实下结论可能相反。',
    inputSchema: { type: 'object', properties: { situation: { type: 'string', enum: ['OWN_FREIGHT_UNPAID', 'CHAIN_DEBT', 'EXTORT', 'BUYER_INSTRUCTED', 'COVER_RELEASE'] } } },
    public: true
  },
  {
    name: 'freight.release.abandon',
    title: '弃货连带责任',
    description: '收货人弃货时的成本构成与处置动作。关键事实：**订舱人需对目的港堆存费、滞箱费、销毁费承担连带责任**，声明放弃货物不能免除已发生费用，且费用按天继续累积。含「越早处置越便宜」「向船公司申请滞期减免」「保留催收记录」三条动作。',
    inputSchema: { type: 'object', properties: {} },
    public: true
  },
  {
    name: 'freight.release.facts',
    title: '货权与交付事实库',
    description: '可引用的货权/交付事实（每条带依据）：海运单不是物权凭证、电放后丧失货权、部分法域记名提单可无正本放货、FOB 指定货代是第一高发场景、异地电放一律拒绝、TO ORDER 优于记名、弃货连带责任、扣单边界判例、FMC 与中国无船承运保证金金额、双清包税灰色清关风险、D/A 叠加电放等于放弃保障。',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['SHIPPER', 'FORWARDER'] } } },
    public: true
  },
  // ---- 第五期：海外代理网络 ----
  {
    name: 'freight.agentnet.lookup',
    title: '海外代理名录查询',
    description: '按国家/覆盖港/服务范围查海外代理。**刻意不是黄页**：不给评分、不排名、不含联系方式（公开联系方式会让货主直接跳过货代找代理，结果是链上再没人登记真实信息）。每条只给：服务范围、登记资质、是否已自报费率、合作留痕数。**合作留痕数才是这里唯一有意义的信号。**',
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'ISO2，如 NL / US / BR' },
        port: { type: 'string', description: '覆盖港代码，如 NLRTM / USLAX' },
        service: { type: 'string', enum: ['CUSTOMS', 'DO', 'DELIVERY', 'CFS', 'WAREHOUSE', 'DG', 'REEFER', 'BULK', 'RETURN', 'ABANDON'] }
      }
    },
    public: true
  },
  {
    name: 'freight.agentnet.score',
    title: '海外代理合作记录汇总',
    description: '汇总某个海外代理的合作留痕：放货天数中位数、单证一次通过率、费用与申报一致率、无争议率。**这不是评分也不排名**：留痕由登记方自行录入、未经代理方确认，真正的可信度来自 independentPartners（独立来源数）——10 单来自同一家，不如 3 单来自 3 家。合作记录不足 3 条返回 insufficient_data，不给率：两条全是好评不代表质量，只代表运气。',
    inputSchema: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' } } },
    public: true
  },
  {
    name: 'freight.agentnet.rate_review',
    title: '代理自报费率 × 市场区间对照',
    description: '把海外代理自己报的目的港费率，拿 dest.js 的市场区间核一遍：高于区间上限 20% 标 REVIEW、50% 标 BLOCK。**只核高于、不核低于**——报价便宜不是问题，贵才是。这是本模块对自报数据的第一道约束：允许自己报，但偏离要公开写出来。',
    inputSchema: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' }, destPort: { type: 'string' }, containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ'] } } },
    public: true
  },
  {
    name: 'freight.agentnet.facts',
    title: '海外代理网络口径说明',
    description: '本模块的六条设计约束：允许自报但必须与市场区间对照；留痕必须带提单号且不可重复；字段只允许事实不允许评分；样本 < 3 不给汇总率；不给推荐排名；联系方式不对匿名访客公开。附服务范围与资质类型的完整枚举。',
    inputSchema: { type: 'object', properties: {} },
    public: true
  },
  // ---- 第六期：订舱履约异常与变更 ----
  {
    name: 'freight.disruption.roll_check',
    title: '甩柜定责与处置',
    description: '输入甩柜原因 + 货物状态（是否已进港/已报关放行/是否危险品/船是否已离港/距开船小时数/订舱路径），输出：责任方（船公司 / 托运人 / 法定免责）、四条补救路径各自是否可行及被挡原因、能主张什么与绝对不赔什么、找谁索赔、一年时效起算点、留证清单。**最关键的两条**：① 已进港且已报关放行的非危险品柜可走「漏装」，不必二次报关，约 90% 常规甩柜适用，但大多数人直接走了最贵的退关重报；② 不可抗力是法定免责不是船公司责任，写成船公司责任会让人去做一场必输的索赔。',
    inputSchema: {
      type: 'object', required: ['cause'],
      properties: {
        cause: { type: 'string', enum: ['OVERBOOK', 'VESSEL_CHANGE', 'MECHANICAL', 'LATE_GATE_IN', 'DOC_LATE', 'CUSTOMS_HOLD', 'MISDECLARED', 'DG_REJECT', 'FORCE_MAJEURE'] },
        gated: { type: 'boolean', description: '是否已进港' },
        customsCleared: { type: 'boolean', description: '是否已报关放行' },
        isDG: { type: 'boolean', description: '是否危险品（危险品通常不能漏装）' },
        vesselDeparted: { type: 'boolean', description: '船是否已离港' },
        hoursToEtd: { type: 'number', description: '距开船小时数，用于判断同航次加载窗口（通常 4–6 小时）' },
        contractRelation: { type: 'string', enum: ['DIRECT', 'VIA_NVOCC'], description: '直接向船公司订舱，还是通过货代/NVOCC' }
      }
    },
    public: true
  },
  {
    name: 'freight.disruption.remedies',
    title: '甩柜补救路径可行性',
    description: '只按货物状态判定四条补救路径（漏装 / 同航次加载 / 退关改配 / 取消重订）各自是否可行，不依赖甩柜原因。排序即推荐顺序，每条给出成本量级与不可行的具体原因。',
    inputSchema: {
      type: 'object',
      properties: {
        gated: { type: 'boolean' }, customsCleared: { type: 'boolean' },
        isDG: { type: 'boolean' }, vesselDeparted: { type: 'boolean' },
        hoursToEtd: { type: 'number' }
      }
    },
    public: true
  },
  {
    name: 'freight.disruption.change_cost',
    title: '订舱变更费用按时机分档',
    description: '同一件事在不同节点做，成本差 5–10 倍：截单前 / 截单后开船前 / 开船后 × 改配 / 改港 / 改单 / 删单重报 / 并单分单 / 退关。**币种不同就不相加**——清单里同时有人民币项与美元项时，只累加人民币项并明确提示，把两种币种直接相加是算错不是估算。附按运费比例的并列口径（旺季 15%–20%、淡季 5%–10%）与上港代订舱平台公示费率锚点。',
    inputSchema: {
      type: 'object', required: ['stage', 'changes'],
      properties: {
        stage: { type: 'string', enum: ['BEFORE_SI', 'AFTER_SI_BEFORE_ETD', 'AFTER_ETD'] },
        changes: { type: 'array', items: { type: 'string', enum: ['REBOOK', 'CHANGE_POD', 'AMEND_BL', 'DELETE_REDECLARE', 'SPLIT_MERGE', 'WITHDRAW'] } },
        season: { type: 'string', enum: ['PEAK', 'NORMAL'] },
        freightUsd: { type: 'number', description: '海运费（USD），用于按比例的并列口径' }
      }
    },
    public: true
  },
  {
    name: 'freight.disruption.roll_risk',
    title: '甩柜风险前置自评',
    description: '订舱前评估被甩风险档位。**不预测会不会被甩**——超订是常态但哪家柜子被甩不可预测，给确定结论是撒谎。只给档位 + 触发因子 + 每一项「现在还能改变」的降险动作（提前 7–10 天订舱、签约价、集中出货量成为保护柜、早进场、SI/VGM 提前 48 小时提交）。附被甩优先顺序：利润率低、关系不硬、单证瑕疵、进场晚。',
    inputSchema: {
      type: 'object',
      properties: {
        season: { type: 'string', enum: ['PEAK', 'NORMAL'] },
        rateType: { type: 'string', enum: ['SPOT', 'CONTRACT'] },
        hasContract: { type: 'boolean' }, hasVolumeRecord: { type: 'boolean' },
        docsReady: { type: 'boolean' }, gateInPlan: { type: 'string', enum: ['EARLY', 'LATE'] },
        isDG: { type: 'boolean' }, lane: { type: 'string', enum: ['US', 'EU', 'OTHER'] }
      }
    },
    public: true
  },
  {
    name: 'freight.disruption.claim',
    title: '甩柜索赔依据与时效',
    description: '按责任方与订舱路径给出「找谁要什么」：船公司责任可主张订舱费/文件费/THC 退还、免费改配、海运费差价、滞箱堆存减免与免堆保函、迟延交付经济损失（《海商法》第五十一条，即使货物未灭失损坏也赔）；不可抗力与托运人自身过错不赔。**合同关系决定找谁**：直接向船公司订舱受提单背面条款约束（多数写明有权更换船舶），索赔货物损失几乎不可能；通过货代订舱的，货代没保住舱位属于违约，可以找货代索赔。附新海商法四条要点（2026-05-01 施行）与七项留证清单。',
    inputSchema: {
      type: 'object',
      properties: {
        liable: { type: 'string', enum: ['CARRIER', 'SHIPPER', 'NONE'] },
        contractRelation: { type: 'string', enum: ['DIRECT', 'VIA_NVOCC'] }
      }
    },
    public: true
  },
  {
    name: 'freight.disruption.facts',
    title: '甩柜与订舱变更事实库',
    description: '15 条可引用的事实（每条带依据）：船公司常态放出 110%–150% 舱位、被甩优先顺序、漏装适用率约 90% 且危险品例外、同航次加载 4–6 小时窗口、合同关系决定索赔对象、船司原因可主张的费用减免、三种不赔情形、补偿多为抵扣券而非现金、《海商法》第五十一条迟延交付与六十日视为灭失、第五十二条十二项免责且举证责任在承运人、第二百八十四条一年时效自应当交付之日起算、改单改港费用分档、上港公示费率。',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' }, audience: { type: 'string', enum: ['SHIPPER', 'FORWARDER'] } } },
    public: true
  },

  // ================= 第八期 =================
  // 本期是对方向的修正：不做"货主公开招标压价"（国内已被证伪三轮），
  // 改做同行甩货（唯一被验证付费的撮合形态）+ Agent 委托授权（agent 能真正承诺的那一层）。
  {
    name: 'freight.peerload.board',
    title: '同行甩货板',
    description: '查询同行货代当前挂牌的甩货/甩舱/甩车需求（匿名，不含任何联系方式）。今天国内 100% 的甩货仍发生在微信群与熟人关系里，这是唯一结构化、可被 agent 读取的公开板。刻意不按价格排序——按"临期优先 + 时间倒序"，避免退化为压价场。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['CARGO', 'SPACE', 'TRUCK'], description: 'CARGO 甩货（转单）/ SPACE 甩舱（舱位）/ TRUCK 甩车（运力）' },
        origin: { type: 'string', description: '起运港代码，如 CNSHA' },
        destPort: { type: 'string', description: '目的港代码，如 ESBCN' },
        cargoType: { type: 'string' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] },
        q: { type: 'string', description: '关键词，匹配货描/港口/船公司/单号' },
        limit: { type: 'number', description: '返回条数，默认 30，上限 100' }
      }
    },
    public: true
  },
  {
    name: 'freight.peerload.stats',
    title: '甩货板市场概览',
    description: '甩货板的活跃度指标：在挂数、已成交数、按类型分布、合作完成率（样本不足 3 单时返回 null 而非 0）。用于判断这个板子是否值得投入时间盯。',
    inputSchema: { type: 'object', properties: {} },
    public: true
  },
  {
    name: 'freight.peerload.pool',
    title: '舱位协同池',
    description: '把同行挂牌的「甩舱/舱位」(SPACE)按航线(起运港→目的港)聚合，便于中小货代一眼看到哪条线有人放舱、船期几号、多少箱、是否认证。这是"用市场替代公司"的撮合形态：公开只读、联系方式不暴露；价值来自同行覆盖率，依赖 BD 把庄家舱位铺上来。',
    inputSchema: {
      type: 'object',
      properties: {
        origin: { type: 'string', description: '起运港代码，如 CNSHA' },
        destPort: { type: 'string', description: '目的港代码，如 ESBCN' },
        containerType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ', 'LCL'] },
        q: { type: 'string', description: '关键词，匹配船公司/港口/单号' },
        limit: { type: 'number', description: '返回条数，默认 30，上限 100' }
      }
    },
    public: true
  },
  {
    name: 'freight.peertrust.lookup',
    title: '同行合作信誉',
    description: '查询某家货代在同行甩货合作中的履约记录：成交单数、完成率、纠纷率、最近一次合作时间。合作记录少于 3 单时返回 insufficient_data——两单全成的 100% 不是质量信号，是运气。',
    inputSchema: { type: 'object', required: ['companyId'], properties: { companyId: { type: 'string', description: '公司 ID' } } },
    public: true
  },
  {
    name: 'freight.mandate.verify',
    title: 'Agent 委托授权核验',
    description: '核验一份 AI 助理委托授权是否有效（签名、有效期、是否被撤销）。这是 agent 商务最缺的一层：agent 说"货主让我来的"不算数，服务端必须能独立验证授权编号。返回授权范围摘要，不返回委托人内部 ID。',
    inputSchema: { type: 'object', required: ['mandateNo'], properties: { mandateNo: { type: 'string', description: '授权编号，如 MD20261026001' } } },
    public: true
  },
  {
    name: 'freight.mandate.check',
    title: 'Agent 授权范围判定',
    description: '判定某个 agent 是否有权在某个范围内代为承诺：动作域（scope）、金额上限、航线白名单、箱型、货类，以及是否需要人工复核。这是"agent 帮我下单"能否闭环的闸门——法律责任永远在持牌主体身上，不会因为是 AI 执行而转移。',
    inputSchema: {
      type: 'object', required: ['mandateNo', 'agentId', 'action'],
      properties: {
        mandateNo: { type: 'string' },
        agentId: { type: 'string', description: '被授权的助理标识，必须与授权一致（防冒用）' },
        action: { type: 'string', description: '要执行的动作域' },
        amount: { type: 'number' },
        origin: { type: 'string' }, destPort: { type: 'string' },
        carrier: { type: 'string' },         containerType: { type: 'string' }, cargoType: { type: 'string' }
      }
    },
    public: true
  },
  {
    name: 'freight.quote.compare_strict',
    title: '报价横向比价（严格口径）',
    description: '把 2–20 份不同口径的货代报价拉到同一把尺子上横向比价：统一折算为同一币种（汇率由调用方显式提供，引擎不内置汇率）、按费用类别归集、检测各家缺失的必发生项，**并判断它们是否真的可比**。核心诚实边界：当各家缺口不一致时直接返回 comparable=false 且 winner=null——"少列三项的那家当然便宜"，这时比出的价差毫无意义，宁可不给答案也不给错答案。结果为**已列明项合计的下限**，不代表最终应付金额。用途：回答「这几份能不能比、差多少钱、要先补齐什么」。若你要的是「综合履约分/时效选哪家」，用 freight.quote.compare；本工具只做严格口径金额比对。',
    inputSchema: {
      type: 'object', required: ['quotes'],
      properties: {
        quotes: {
          type: 'array',
          description: '报价数组，至少 2 份',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '报价标识' },
              name: { type: 'string', description: '报价方名称' },
              currency: { type: 'string', description: '该份报价的默认币种，如 CNY/USD' },
              tradeTerm: { type: 'string', enum: ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'] },
              containerMode: { type: 'string', enum: ['FCL', 'LCL'] },
              fxLocked: { type: 'boolean', description: '是否已锁汇' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '费用名称，如"海运费""码头操作费 THC"' },
                    amount: { type: 'number' },
                    currency: { type: 'string', description: '该项币种，缺省取报价默认币种' },
                    note: { type: 'string' },
                    basisUrl: { type: 'string' }
                  },
                  required: ['label', 'amount']
                }
              }
            },
            required: ['items']
          }
        },
        baseCurrency: { type: 'string', description: '折算目标币种，默认 CNY' },
        fx: { type: 'object', description: '汇率表，形如 {"USD":7.10}，表示 1 外币 = ? baseCurrency。必填且不内置默认值。' },
        scope: { type: 'string', enum: ['ORIGIN', 'DOOR', 'ALL'], description: '比对口径：ORIGIN 起运港（默认）/ DOOR 门到门含目的港 / ALL 全部已列明项' },
        cargo: {
          type: 'object',
          properties: {
            origin: { type: 'string' }, destPort: { type: 'string' },
            containerType: { type: 'string' }, containerMode: { type: 'string' }
          }
        }
      }
    },
    public: true
  },
  {
    name: 'freight.coload.quote',
    title: '拼舱分摊计算',
    description: '多家货代凑一个整箱时，按运费吨（RT = max(体积 m³, 毛重吨)）把「按箱收取的费用」分摊到各家，并先判断这个箱装不装得下。刻意边界：① 超体积/超重时判定不可拼且**不给分摊数**——装不下就是装不下，不折算出一个假的理想结果；② 危险品/冷冻货与普货混拼是**拒绝计算**而非给警告（这是安全红线）；③ 不内置任何费率与汇率，全部由调用方显式提供；④ 装载率低只给数据提示，不替用户拍板该不该拼。用途：回答「这几家凑一箱装不装得下、各自摊多少」。若你要的是「多家报价能不能比价」，用 freight.quote.compare_strict。',
    inputSchema: {
      type: 'object', required: ['boxType', 'baseCurrency', 'parties'],
      properties: {
        boxType: { type: 'string', enum: ['20GP', '40GP', '40HQ', '45HQ'], description: '箱型' },
        baseCurrency: { type: 'string', description: '结算币种，必填（引擎不猜币种）' },
        perBoxCosts: {
          type: 'array',
          description: '按箱收取、需各家分摊的费用（海运费、THC、文件费、铅封等）',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' }, amount: { type: 'number' }, currency: { type: 'string' }
            },
            required: ['label', 'amount']
          }
        },
        parties: {
          type: 'array',
          description: '参与方，至少 2 家',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              cbm: { type: 'number', description: '体积 m³' },
              grossKg: { type: 'number', description: '毛重 kg' },
              cargoType: { type: 'string', description: '普货 / 敏感货 / 危险品 / 冷冻货 / 超限货。危险品与冷冻货会被拒绝与其它货类同箱' },
              ownCosts: {
                type: 'array',
                description: '该方自付费用（报关、拖车等），不参与分摊',
                items: {
                  type: 'object',
                  properties: { label: { type: 'string' }, amount: { type: 'number' }, currency: { type: 'string' } }
                }
              }
            },
            required: ['name']
          }
        },
        fx: { type: 'object', description: '汇率表，如 {"USD":7.10}。币种不一致且未提供时报 fx_required——引擎不内置汇率' }
      }
    },
    public: true
  }
];

const RESOURCES = [
  { uri: 'capability://manifest', name: '服务能力清单', mimeType: 'application/json', description: '完整能力清单：接口、鉴权、数据边界、已知限制' },
  { uri: 'reference://risk-rules', name: '隐形收费风险规则表', mimeType: 'application/json', description: '报价穿透检测的 9 类风险规则与判定说明' },
  { uri: 'reference://trust-dimensions', name: '履约评分维度表', mimeType: 'application/json', description: 'TrustScore 六维口径、权重与最小样本数' },
  { uri: 'reference://deadline-nodes', name: '港口硬时间轴节点表', mimeType: 'application/json', description: '港口出口七节点（VGM/一放/进港/二放/截单SI/截关CY/开船ETD）与超重阈值' },
  { uri: 'reference://yangshan-facts', name: '港口作业规则事实库', mimeType: 'application/json', description: '港口不随时间变化的硬性规则：进港顺序、超重阈值、VGM 罚则、甩柜改配窗口、订舱提前期、大桥错峰、三条红线、吞吐底数' },
  { uri: 'reference://pulse-types', name: '港口实时情报类型表', mimeType: 'application/json', description: '七类本地实时情报的枚举、单位、半衰期与地点白名单' },
  { uri: 'reference://sos-types', name: '救急异常类型与 SLA 表', mimeType: 'application/json', description: '九类异常的响应/到场承诺时长与状态机' },
  { uri: 'reference://crossdoc-rules', name: '单单一致校验规则表', mimeType: 'application/json', description: '校验字段、容差、港口超重规则与敏感货提示词库' },
  // 第四期
  { uri: 'reference://dest-regions', name: '目的港区域与费用基准表', mimeType: 'application/json', description: '15 个区域的 DTHC/换单/清关/舱单/ISPS/派送/熏蒸/查验费用区间，以及主要目的港归属' },
  { uri: 'reference://dest-dd-tariff', name: '免堆免箱与阶梯费率表', mimeType: 'application/json', description: '美西六家船司公示的免期天数与三档日费率，以及各区域默认免期；附 8 条起算与不停表规则' },
  { uri: 'reference://dest-facts', name: '目的港规则事实库', mimeType: 'application/json', description: '起算点、不停表规则、累计成本、FMC 法定抗辩权、美线法定税费、拼箱陷阱、DAP 与 DDP 责任分界' },
  { uri: 'reference://dest-dispute-rights', name: '收货人抗辩权清单', mimeType: 'application/json', description: '美/欧/印各地的法定抗辩依据与常见乱收费手法（重复收费、打包杂费、虚高费率、强制捆绑、拼箱低收高收）' },
  { uri: 'reference://promise-types', name: '承诺类型表', mimeType: 'application/json', description: '五类承诺的默认条款、必填字段、验证方式，以及会被拒绝签发的模糊措辞清单' },
  // 第五期
  { uri: 'reference://release-modes', name: '放货方式与物权属性表', mimeType: 'application/json', description: '四种放货方式（正本提单/电放/海运单/记名提单）是否为物权凭证、放货依据与风险' },
  { uri: 'reference://release-risks', name: '无单放货高发场景表', mimeType: 'application/json', description: '六类无单放货场景的成因与规避动作' },
  { uri: 'reference://release-license', name: '货代资质核验与保证金表', mimeType: 'application/json', description: '美国 FMC OTI（46 CFR 515.21）与中国无船承运提单登记的保证金金额、核验方式与无牌后果' },
  { uri: 'reference://release-hold-rules', name: '扣单合法性边界表', mimeType: 'application/json', description: '五类扣单情形的判断维度、公开判例方向与关键限制' },
  { uri: 'reference://release-facts', name: '货权与交付事实库', mimeType: 'application/json', description: '15 条可引用的货权/交付事实，每条带依据与受众' },
  { uri: 'reference://agentnet-facts', name: '海外代理网络口径说明', mimeType: 'application/json', description: '服务范围与资质类型枚举、费率偏离阈值（20%/50%）、最小样本数，以及六条设计约束' },
  // 第六期
  { uri: 'reference://disruption-causes', name: '甩柜原因与责任归属表', mimeType: 'application/json', description: '九类甩柜原因 → 责任方（船公司/托运人/法定免责）、成因与动作；附被甩优先顺序' },
  { uri: 'reference://disruption-remedies', name: '甩柜补救路径表', mimeType: 'application/json', description: '漏装/同航次加载/退关改配/取消重订四条路径的适用条件、硬约束、成本量级与推荐顺序' },
  { uri: 'reference://disruption-change-cost', name: '变更费用分档表', mimeType: 'application/json', description: '三个操作节点 × 六类变更项的金额区间与计价单位，附季节比例口径与上港公示费率锚点' },
  { uri: 'reference://disruption-law', name: '迟延交付与时效要点', mimeType: 'application/json', description: '《海商法》（2025 修订，2026-05-01 施行）第五十一条迟延交付与六十日视为灭失、第五十二条十二项免责与举证责任、第二百八十四条一年时效；附七项留证清单' },
  { uri: 'reference://disruption-facts', name: '甩柜与订舱变更事实库', mimeType: 'application/json', description: '15 条可引用的事实，每条带依据与分类' }
];

// ================= 工具实现 =================

function toolXray(args) {
  const r = quotexray.xray(args || {});
  return {
    structured: {
      engine: 'QuoteXRay', version: '1.0',
      grade: r.grade, riskScore: r.riskScore, highRiskCount: r.highRiskCount,
      total: r.total, currency: r.meta.currency,
      byCategory: r.byCategory,
      lines: r.lines,
      risks: r.risks.map(x => ({ code: x.code, severity: x.severity, name: x.name, why: x.why, advice: x.advice })),
      allIn: r.allIn
    },
    human: r.summary.human.join(' ')
  };
}

function toolTrustLookup(args) {
  const cid = String((args || {}).companyId || '');
  if (!cid) throw rpcError('invalid_params', 'companyId 必填');
  const s = trustscore.computeForCompany(cid, { includeSamples: args.includeSamples !== false });
  const ok = s.scoreStatus === 'OK';
  const best = s.dimensions.filter(d => d.score !== null).sort((a, b) => b.score - a.score)[0];
  const worst = s.dimensions.filter(d => d.score !== null).sort((a, b) => a.score - b.score)[0];
  return {
    structured: s,
    human: ok
      ? `该企业 TrustScore ${s.score} 分（${s.grade} 级），共 ${s.orderCount} 票订单纳入统计。` +
        (best ? `最强项：${best.name} ${best.score} 分；` : '') +
        (worst && worst !== best ? `最弱项：${worst.name} ${worst.score} 分。` : '') +
        `证据哈希 ${s.evidenceHash.slice(0, 16)}… 可用于对账。`
      : `该企业样本不足（有效维度覆盖 ${Math.round(s.coverage * 100)}%，需 ≥50%），按设计不给总分——宁可承认不知道，也不编造分数。`
  };
}

function toolLeaderboard(args) {
  const lb = trustscore.leaderboard({ limit: (args || {}).limit });
  const scored = lb.rows.filter(r => r.score !== null);
  return {
    structured: lb,
    human: `共 ${lb.total} 家企业，其中 ${scored.length} 家样本充足已出分。` +
      (scored.length ? `榜首：${scored[0].companyName || scored[0].companyId} ${scored[0].score} 分。` : '尚无企业达到出分门槛。')
  };
}

function toolSpecializationMatch(args) {
  const a = args || {};
  const r = specialization.search({
    cargoType: a.cargoType, origin: a.origin, destPort: a.destPort,
    containerType: a.containerType, limit: a.limit
  });
  const top = r.rows.slice(0, 3);
  const human = top.length
    ? `货类 ${a.cargoType} → 目的港 ${a.destPort} 的专精货代（共匹配 ${r.total} 家，已按票数+综合指标排序）：` +
      top.map((x, i) => `${i + 1}. ${x.companyName || x.companyId}（${x.shipmentCount} 票，` +
        `报价命中 ${x.quoteAccuracy == null ? '—' : x.quoteAccuracy}，准点 ${x.onTimeRate == null ? '—' : x.onTimeRate}，` +
        `零事故 ${x.incidentFreeRate == null ? '—' : x.incidentFreeRate}${x.certified ? '，已认证' : ''}）`).join('；')
    : `未找到该航线（${a.cargoType} → ${a.destPort}）样本充足的专精货代——可能还没人做过这类货，或样本不足 5 票。`;
  return { structured: r, human };
}

function toolCarrierReliability() {
  return {
    structured: { asOf: trustscore.CARRIER_RELIABILITY_AS_OF, unit: 'percent', carriers: trustscore.CARRIER_RELIABILITY },
    human: `船司/联盟准班率（${trustscore.CARRIER_RELIABILITY_AS_OF}）：` +
      trustscore.CARRIER_RELIABILITY.map(c => `${c.name.split('（')[0]} ${c.reliability}%`).join('；') +
      '。准班率越低，交期越要留余量。'
  };
}

async function toolRateReference(args) {
  const a = args || {};
  const params = { origin: a.origin, destPort: a.destPort, containerType: a.containerType, containerMode: a.containerMode || 'FCL' };
  try {
    const out = await integrations.dispatch('freight_rates', params, null);
    return {
      structured: Object.assign({ params }, out || {}),
      human: `航线 ${a.origin} → ${a.destPort}（${a.containerType}）参考运价已返回，` +
        `数据来源：${(out && out.provider) || 'manual'}。注意：未配置付费运价 API 时为内置规则价，非实时成交价。`
    };
  } catch (e) {
    return {
      structured: { params, error: String((e && e.message) || e) },
      human: '参考运价查询失败，未返回任何价格——不编造数据。'
    };
  }
}

// 会导致「价格不可比」的高风险项。
// 这是比价逻辑里最关键的一条判断：裸价缺项 / 目的港未披露 / 模糊条款，
// 意味着这份报价的金额**不是一个完整价格**——它和完整报价摆在一起比，
// 比出来的"最低价"必然偏向报价最不完整的那家。这类报价不是"扣分"，而是**不可比**。
// 这与 RFQ 创建时「缺必填字段不予受理」是同一条原则的两端：入口强制同口径，出口拒绝跨口径比价。
const INCOMPARABLE_RISKS = ['BARE_RATE', 'DEST_BLANK', 'FUZZY_CLAUSE'];

/**
 * 质量加权比价。这是整套系统里最重要的一次"价值判断"：
 * 纯比价会把货主推向低价揽货的坑，所以必须把履约分和时效纳入，且给出可解释理由。
 */
function toolCompare(args) {
  const a = args || {};
  const options = Array.isArray(a.options) ? a.options : [];
  if (!options.length) throw rpcError('invalid_params', 'options 不能为空');
  if (options.length > 20) throw rpcError('invalid_params', 'options 最多 20 个');
  const w = Object.assign({ price: 0.5, trust: 0.3, speed: 0.2 }, a.weights || {});

  const rows = options.map((opt, i) => {
    const x = quotexray.xray(opt.quote || {});
    const price = x.allIn.allInCap;
    // 履约分：优先用传入的 companyId 查，其次用调用方给的 trustScore
    let trust = null, trustSrc = 'none';
    if (opt.companyId) {
      const s = trustscore.computeForCompany(String(opt.companyId), { includeSamples: false });
      if (s.score !== null) { trust = s.score; trustSrc = 'computed'; }
    }
    if (trust === null && typeof opt.trustScore === 'number') { trust = opt.trustScore; trustSrc = 'provided'; }
    const days = typeof opt.transitDays === 'number' ? opt.transitDays : null;
    return {
      index: i, vendorName: opt.vendorName || ('方案 ' + (i + 1)), companyId: opt.companyId || '',
      price, currency: x.meta.currency, xray: x, trust, trustSrc, transitDays: days,
      spaceGuaranteed: opt.spaceGuaranteed === true
    };
  });

  // 价格分：最低价 100 分，其余按比例递减（用 min/max 归一，避免极端值 dominating）
  const prices = rows.map(r => r.price).filter(p => p > 0);
  const pMin = prices.length ? Math.min.apply(null, prices) : 0;
  const pMax = prices.length ? Math.max.apply(null, prices) : 0;
  const dayList = rows.map(r => r.transitDays).filter(d => d !== null);
  const dMin = dayList.length ? Math.min.apply(null, dayList) : 0;
  const dMax = dayList.length ? Math.max.apply(null, dayList) : 0;

  rows.forEach(r => {
    r.priceScore = (pMax === pMin) ? 100 : Math.round((1 - (r.price - pMin) / (pMax - pMin)) * 100);
    // 无履约分不按 0 分处理，而是取中性 60 并标注——避免"没数据=最差"的误伤，同时也不给它满分
    r.trustScoreUsed = r.trust === null ? 60 : r.trust;
    r.trustUnknown = r.trust === null;
    r.speedScore = (r.transitDays === null || dMax === dMin) ? 70 :
      Math.round((1 - (r.transitDays - dMin) / (dMax - dMin)) * 100);
    // 高风险扣减：每处高风险 -8 分，中风险 -3 分，低风险 -1 分。
    const penalty = r.xray.risks.reduce((s, x) => s + (x.severity === 'HIGH' ? 8 : x.severity === 'MEDIUM' ? 3 : 1), 0);
    r.riskPenalty = penalty;
    r.score = Math.max(0, Math.round(r.priceScore * w.price + r.trustScoreUsed * w.trust + r.speedScore * w.speed - penalty));
    // 价格不可比判定：命中「报价不完整」类高风险 → 这个金额不是完整价格，不能参与比价排序
    const inc = r.xray.risks.filter(x => INCOMPARABLE_RISKS.indexOf(x.code) >= 0);
    r.comparable = inc.length === 0;
    r.incomparableReasons = inc.map(x => x.name + '（' + x.code + '）');
    r.reasons = [];
    r.reasons.push(`全包价上限 ${r.price}（价格分 ${r.priceScore}）`);
    r.reasons.push(r.trustUnknown ? '无履约分记录，按中性 60 分计入（不是 0 分，也不是满分）' : `履约分 ${r.trust}（${r.trustSrc === 'computed' ? '系统实算' : '调用方提供'}）`);
    if (r.transitDays !== null) r.reasons.push(`时效 ${r.transitDays} 天（时效分 ${r.speedScore}）`);
    if (penalty) r.reasons.push(`风险扣 ${penalty} 分（高风险 ${r.xray.highRiskCount} 处）`);
    if (!r.comparable) r.reasons.push('⛔ 报价不完整，价格不可比：' + r.incomparableReasons.join('、'));
    else if (r.xray.highRiskCount) r.reasons.push('⚠ 存在高风险项：' + r.xray.risks.filter(x => x.severity === 'HIGH').map(x => x.name).join('、'));
  });

  // 排序：可比报价绝对优先于不可比报价（价格不可比的报价再便宜也不该被推荐）；
  // 同组内再按综合分排序。这是「同口径」原则在出口侧的强制。
  rows.sort((a, b) => (b.comparable ? 1 : 0) - (a.comparable ? 1 : 0) || b.score - a.score);
  const comparableRows = rows.filter(r => r.comparable);
  const top = comparableRows.length ? comparableRows[0] : rows[0];
  const cheapest = rows.slice().sort((a, b) => a.price - b.price)[0];
  const warnings = [];
  if (!comparableRows.length) {
    warnings.push('⚠ 所有报价都不完整（存在裸价缺项 / 目的港未披露 / 模糊条款），' +
      '当前排序仅供参考——建议退回让各家按同一口径重报全包价，再比才有意义。');
  }
  if (top.index !== cheapest.index) {
    warnings.push(`最便宜的是「${cheapest.vendorName}」（${cheapest.price}），但不是推荐项——` +
      (cheapest.comparable ? '它在履约分或时效上失分更多。' : '它的报价不完整，这个价格不是最终要付的钱。') +
      `差价 ${Math.round(Math.abs(top.price - cheapest.price))}，请权衡。`);
  }
  if (top.trustUnknown) warnings.push('推荐项没有可查的履约分，建议要求对方提供历史成交记录或先小批量试单。');
  if (top.xray.highRiskCount) warnings.push('推荐项仍有高风险报价问题，签约前务必按 advice 逐条落实。');

  return {
    structured: { weights: w, ranked: rows, recommended: top, comparableCount: comparableRows.length, warnings },
    human: `推荐「${top.vendorName}」，综合 ${top.score} 分。` +
      `理由：${top.reasons.join('；')}。` +
      (warnings.length ? ' 注意：' + warnings.join(' ') : '') +
      ' 口径：价格 50% + 履约 30% + 时效 20%，并扣除报价风险分；报价不完整的方案不参与推荐。'
  };
}

// ================= 第九期 · 严格口径横向比价 =================
// 与上面的 toolCompare 不是重复劳动，回答的是两个不同的问题：
//   toolCompare        → 「综合履约分、时效、风险，选哪一家」（多维打分，一定会给一个推荐）
//   toolCompareStrict  → 「这几份报价能不能比？真实差多少钱？要先补齐什么？」（不给就是不给）
// Agent 时代最有价值的恰恰是后者：现有市面上的"智能比价"都在假装不同口径可比，
// 而"假装可比"给出的低价推荐，正是货主踩坑的起点。
function toolCompareStrict(args) {
  const a = args || {};
  const r = quotecompare.compare(a);
  const cur = r.meta.baseCurrency;

  let human;
  if (r.comparable) {
    human = `可比。口径：${r.meta.scopeLabel}，币种已统一折算为 ${cur}。\n` +
      `由低到高：${r.ranking.map(x => `${x.rank}. ${x.name} ${x.subtotal} ${cur}${x.highRiskCount ? `（⚠ ${x.highRiskCount} 项高风险）` : ''}`).join('；')}。\n` +
      `价差 ${r.verdict.spread} ${cur}（${r.verdict.spreadPct}%），最低者「${r.verdict.winnerName}」。\n` +
      `⚠ 上述金额为**已列明项合计的下限**，不是最终应付金额；各家共同缺失的费用不参与差异计算，但会实际发生。\n` +
      (r.verdict.confidence === 'LOW' ? '⚠ 有报价存在高风险项，建议先补齐缺口再定标，不要按当前最低价决策。' : '');
  } else {
    human = `不可比，未给出推荐。\n` +
      r.blockers.map(b => `· [${b.code}] ${b.message}`).join('\n') + '\n';
    if (r.blockers.some(b => b.code === 'SCOPE_MISMATCH')) {
      const detail = r.blockers.find(b => b.code === 'SCOPE_MISMATCH').detail || [];
      human += '\n各家需补齐的缺口：\n' +
        detail.map(d => `· ${d.name}：缺 ${[].concat(d.missingItems, d.missingCategories).filter(Boolean).join('、') || '无'}`).join('\n') +
        '\n补齐后重新调用本工具即可得到可比结论。';
    }
  }

  return {
    structured: {
      comparable: r.comparable,
      blockers: r.blockers,
      meta: r.meta,
      quotes: r.quotes.map(q => ({
        id: q.id, name: q.name, currency: q.currency,
        subtotal: q.subtotal, lowerBoundOnly: q.lowerBoundOnly,
        byCategory: q.byCategory,
        missingItems: q.missingItems, missingCategories: q.missingCategories,
        outOfScope: q.outOfScope,
        riskGrade: q.riskGrade, highRiskCount: q.highRiskCount
      })),
      ranking: r.ranking,
      verdict: r.verdict
    },
    human: human.trim()
  };
}

/** 拼舱分摊（第十期）：多家凑一个整箱，按运费吨分摊「按箱收取的费用」 */
function toolCoload(args) {
  const r = coload.quote(args || {});
  const cur = r.baseCurrency;

  let human;
  if (r.feasible) {
    human = `可以拼。箱型 ${r.boxType}（${r.boxName}），分摊基准 ${r.basis}。\n` +
      `合计 ${r.totals.cbm} m³ / ${r.totals.grossKg} kg，体积装载率 ${r.totals.volumeUtilPct}%、载重利用率 ${r.totals.weightUtilPct}%。\n` +
      `按箱费用合计 ${r.perBoxCostsTotal} ${cur}，各家分摊：\n` +
      r.parties.map(p =>
        `· ${p.name}：${p.shareAmount} ${cur}（占 ${p.sharePct}%）` +
        (p.ownCostsTotal ? ` + 自付 ${p.ownCostsTotal} ${cur} = 应付 ${p.totalPayable} ${cur}` : '')
      ).join('\n') +
      (r.tailDiff ? `\n（四舍五入尾差 ${r.tailDiff} ${cur}，由各方约定谁承担）` : '') +
      `\n还可再装 ${r.remaining.cbm} m³ / ${r.remaining.kg} kg。`;
    if (r.warnings.length) human += '\n\n提示：\n' + r.warnings.map(w => '· ' + w.message).join('\n');
  } else {
    human = `拼不成，未给出分摊结果。\n` +
      r.blockers.map(b => `· [${b.code}] ${b.message}`).join('\n') +
      '\n\n说明：装不下时不给分摊数是刻意的——按理想情况折算出来的数字只会让人以为能装。';
  }
  return { structured: r, human: human.trim() };
}

function toolOrderTrack(args, ctx) {
  const no = String((args || {}).orderNo || '').trim();
  if (!no) throw rpcError('invalid_params', 'orderNo 必填');
  const vis = ctx && ctx.visibleProjectIds ? ctx.visibleProjectIds() : null;
  const p = Object.values(data.projects || {}).find(x =>
    x && !x.deleted && (x.orderNo || '') === no && (!vis || vis.has(x.id)));
  if (!p) throw rpcError('not_found', '订单不存在或无权限（两者返回同一结果，不泄露订单号是否存在）');
  const steps = Object.values(data.steps || {})
    .filter(s => s && !s.deleted && s.projectId === p.id)
    .sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0))
    .map(s => ({ stepIndex: s.stepIndex, title: s.title, status: s.status, updatedAt: s.updatedAt }));
  const done = steps.filter(s => s.status === 'DONE').length;
  const sh = data.shipments[p.id] || {};
  return {
    structured: {
      orderNo: p.orderNo || '', name: p.name, customerName: p.customerName || '',
      statusKey: p.statusKey || '', createdAt: p.createdAt,
      origin: sh.origin || '', destPort: sh.destPort || '', tradeTerm: sh.tradeTerm || '',
      containerType: sh.containerType || '', expectedSailing: sh.expectedSailing || '',
      steps, progress: steps.length ? Math.round(done / steps.length * 100) : 0
    },
    human: `订单 ${p.orderNo || p.name}：${done}/${steps.length} 步已完成（${steps.length ? Math.round(done / steps.length * 100) : 0}%）。` +
      (sh.expectedSailing ? ` 计划开航 ${sh.expectedSailing}。` : '')
  };
}

function toolDeadlineGuard(args) {
  const g = deadline.guard(args || {});
  const top = g.actions[0] || {};
  return {
    structured: g,
    human: `时间轴状态：${g.levelName}。` +
      (g.nextDeadline ? `最近红线「${g.nextDeadline.name}」还有 ${g.nextDeadline.hoursLeft} 小时。` : '') +
      (g.missed.length ? `已错过：${g.missed.join('、')}。` : '') +
      (g.overdue.length ? `已逾期未完成：${g.overdue.join('、')}。` : '') +
      `下一步（${top.who || '—'}）：${top.what || ''}`
  };
}

// ================= 第二期：C 类能力工具实现 =================
// 这些工具的共同点：返回的都是「通用 agent 靠公开信息查不到」的东西。
// 一个货主的 agent 想回答"现在港口堵不堵""这家货代救急快不快""明天还有没有车"，
// 在遇到本服务之前，它没有任何地方可查。这就是不可替代性。

function toolPulseQuery(args) {
  const a = args || {};
  const out = pulse.current({
    place: a.place, type: a.type,
    minConfidence: a.minConfidence, limit: a.limit
  });
  if (!out.total) {
    return {
      structured: out,
      human: '当前没有符合条件的有效情报上报。本服务不编造数据——没有人上报就是没有数据。' +
        '如果你是现场人员（车队/报关行/堆场），可通过 POST /api/pulse/report 上报一条。'
    };
  }
  const top = out.signals.slice(0, 3)
    .map(s => `${s.placeName}·${s.typeName} ${s.valueText}（置信度 ${s.confidence}，${s.ageMin} 分钟前）`).join('；');
  return {
    structured: out,
    human: `共 ${out.total} 条有效情报。最值得注意的：${top}。` +
      '情报按时间衰减，置信度已包含新鲜度、上报者历史准确率与交叉确认三项。'
  };
}

function toolPulseAggregate(args) {
  const a = args || {};
  const p = String(a.place || '').toUpperCase();
  const t = String(a.type || '').toUpperCase();
  if (!pulse.PLACES[p]) throw rpcError('invalid_params', '未知地点 place：' + a.place);
  if (!pulse.PULSE_TYPES[t]) throw rpcError('invalid_params', '未知情报类型 type：' + a.type);
  const out = pulse.aggregate(p, t);
  if (out.status !== 'ok') {
    return {
      structured: out,
      human: `${pulse.PLACES[p]}·${pulse.PULSE_TYPES[t].name}：当前无足够有效上报，给不出结论（不编造）。`
    };
  }
  return {
    structured: out,
    human: `${out.placeName}·${out.typeName}：${out.valueText}（置信度 ${out.confidence}，基于 ${out.sampleSize} 条上报）。`
  };
}

function toolFactsLookup(args) {
  const a = args || {};
  let rows = pulse.YANGSHAN_FACTS.slice();
  if (a.topic) rows = rows.filter(f => f.topic === String(a.topic));
  if (a.audience) rows = rows.filter(f => (f.audience || []).includes(String(a.audience)));
  return {
    structured: { asOf: pulse.YANGSHAN_FACTS_AS_OF, total: rows.length, facts: rows },
    human: rows.length
      ? `港口作业规则（${pulse.YANGSHAN_FACTS_AS_OF}）共 ${rows.length} 条：${rows.map(f => f.topic + '——' + f.claim).join(' ｜ ')}`
      : '没有匹配的事实条目。'
  };
}

function toolSosProfile(args) {
  const cid = String((args || {}).companyId || '');
  if (!cid) throw rpcError('invalid_params', 'companyId 必填');
  const out = sos.profile(cid, { minSample: (args || {}).minSample });
  if (out.status !== 'ok') {
    return {
      structured: out,
      human: `该货代历史完成的有效救急工单仅 ${out.sampleSize} 单，不足 ${out.minSample} 单的出分门槛，暂不评分（不编造）。`
    };
  }
  return {
    structured: out,
    human: `救急能力 ${out.score} 分（${out.sampleSize} 单）：中位响应 ${out.medianResponseMin} 分钟，` +
      `中位到场 ${out.medianOnsiteMin == null ? '不适用' : out.medianOnsiteMin + ' 分钟'}，响应达标率 ${out.responseMetRate}%。` +
      `处理过的类型：${out.byType.map(t => t.typeName + '×' + t.count).join('、')}。`
  };
}

function toolSosSchema() {
  return {
    structured: { types: sos.SOS_TYPE_KEYS.map(k => ({ key: k, ...sos.SOS_TYPES[k] })), flow: sos.STATUS_FLOW },
    human: '可承诺的救急服务：' + sos.SOS_TYPE_KEYS
      .map(k => `${sos.SOS_TYPES[k].name}（${sos.SOS_TYPES[k].responseMin} 分钟内响应` +
        (sos.SOS_TYPES[k].onsiteRequired ? `，${sos.SOS_TYPES[k].onsiteMin} 分钟内到场` : '，远程办理') + '）').join('；') + '。'
  };
}

function toolCapacityBoard(args) {
  const a = args || {};
  const date = a.date || notify.todayStr();
  const out = capacity.capacityBoard(date, a.area);
  if (out.status !== 'ok') {
    return { structured: out, human: `${date} 暂无车队发布可用档期。旺季建议提前发布需求（/api/capacity/demands）让车队来抢单。` };
  }
  const areaTxt = out.areas.map(x => `${x.areaName} ${x.availableSlots} 车次/${x.providers} 家`).join('；');
  return {
    structured: out,
    human: `${date} 可用档期共 ${out.totalSlots} 车次，来自 ${out.providers} 家车队` +
      (out.priceMin != null ? `，单价区间 ${out.priceMin}–${out.priceMax} ${out.currency}` : '') + `。分区域：${areaTxt}。`
  };
}

function toolCapacityReliability(args) {
  const pid = String((args || {}).providerId || '');
  if (!pid) throw rpcError('invalid_params', 'providerId 必填');
  const out = capacity.reliabilityOf(pid);
  if (out.status !== 'ok') {
    return { structured: out, human: `该车队有效履约记录仅 ${out.sampleSize} 次，不足 ${out.minSample} 次门槛，暂不评分。` };
  }
  return {
    structured: out,
    human: `履约分 ${out.score}（${out.sampleSize} 次）：准时 ${out.ontime} 次、迟到 ${out.late} 次、爽约 ${out.noshow} 次，准时率 ${out.onTimeRate}%。`
  };
}

function toolCrossdocCheck(args) {
  const a = args || {};
  const docs = Array.isArray(a.docs) ? a.docs : [];
  if (!docs.length) throw rpcError('invalid_params', 'docs 不能为空');
  if (docs.length > 20) throw rpcError('invalid_params', 'docs 最多 20 份');
  const out = crossdoc.check({ docs });
  return { structured: out, human: out.summary };
}

function toolChainLookup(args) {
  const ref = String((args || {}).orderRef || '');
  if (!ref) throw rpcError('invalid_params', 'orderRef 必填');
  const view = chain.publicView(ref);
  const gap = chain.gapAnalysis(ref);
  if (view.status !== 'ok') {
    return { structured: { view, gap }, human: '该订单尚无执行链记录。没有记录本身就是结论：这票货目前无法说清是谁在做。' };
  }
  const who = view.links.map(l => `${l.roleName}：${l.providerName}${l.certified ? '（已认证）' : '（未认证）'}`).join('；');
  return {
    structured: { view, gap },
    human: `执行链共 ${view.total} 环，涉及 ${view.providerCount} 家执行方，直连度 ${view.directness}%。${who}。` +
      (gap.missingRoleNames.length ? ` 注意：缺 ${gap.missingRoleNames.join('、')} 环节，出事时责任主体不清。` : '') +
      (gap.uncertifiedCount ? ` 另有 ${gap.uncertifiedCount} 个环节的执行方未认证。` : '')
  };
}

function toolCreditCheck(args, ctx) {
  const a = args || {};
  const cid = (ctx && ctx.companyId) || '';
  const out = credit.checkOrder(cid, {
    customerName: a.customerName,
    cnyAmount: a.cnyAmount,
    advanceCnyAmount: a.advanceCnyAmount
  });
  return { structured: out, human: out.summary };
}

// ================= 第四期：目的港 + 承诺 =================
function toolDestEstimate(args) {
  try {
    const out = dest.estimate(args || {});
    return { structured: out, human: out.summary };
  } catch (e) { return { structured: { error: e.code || 'internal_error', hint: (e.extra || {}).hint }, human: '目的港费用预估失败：' + (e.code || 'internal_error') }; }
}
function toolDestDDCalc(args) {
  try {
    const out = dest.ddCalc(args || {});
    return { structured: out, human: out.summary };
  } catch (e) { return { structured: { error: e.code || 'internal_error', hint: (e.extra || {}).hint }, human: '滞港滞箱计算失败：' + (e.code || 'internal_error') }; }
}
function toolDestDDWatch(args) {
  try {
    const out = dest.ddWatch(args || {});
    return { structured: out, human: out.summary };
  } catch (e) { return { structured: { error: e.code || 'internal_error' }, human: '免箱期预警失败：' + (e.code || 'internal_error') }; }
}
function toolDestBillCheck(args) {
  try {
    const out = dest.billCheck(args || {});
    return { structured: out, human: out.summary };
  } catch (e) { return { structured: { error: e.code || 'internal_error' }, human: '账单反查失败：' + (e.code || 'internal_error') }; }
}
function toolDestFacts(args) {
  const out = dest.facts(args || {});
  return {
    structured: out,
    human: '目的港规则共 ' + out.count + ' 条（快照 ' + out.asOf + '）。' +
      (out.facts.length ? '例如：' + out.facts[0].text : '')
  };
}
function toolPromiseVerify(args) {
  try {
    const out = promise.verify((args || {}).promiseNo);
    return { structured: out, human: out.conclusion };
  } catch (e) { return { structured: { error: e.code || 'internal_error' }, human: '查不到该承诺编号。编号形如 P-2610-0001。' }; }
}
function toolPromiseKeepRate(args) {
  const out = promise.keepRate((args || {}).companyId, { type: (args || {}).type });
  return { structured: out, human: out.summary };
}
// ---- 第五期：目的港交付与货权 ----
function toolReleaseChecklist(args) {
  try {
    const out = release.checklist(args || {});
    const top = out.risks[0];
    return {
      structured: out,
      human: out.summary + (top ? ' 首要风险：' + top.name + '——' + top.action : '')
    };
  } catch (e) { return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '货权检查失败：' + (e.code || 'internal_error') }; }
}
function toolReleaseModes(args) {
  const out = release.modeRisk(args || {});
  return {
    structured: out,
    human: '四种放货方式' + (out.settlementName ? '（结算：' + out.settlementName + '）' : '') + '：'
      + out.modes.map(m => m.short + '=' + m.verdict).join('，')
      + '。判定核心只有一列：是否为物权凭证。'
  };
}
function toolReleaseLicense(args) {
  const out = release.licenseCheck(args || {});
  return { structured: out, human: out.note || ('已匹配 ' + out.checks.length + ' 项资质核验要求') };
}
function toolReleaseHold(args) {
  try {
    const out = release.holdCheck(args || {});
    return { structured: out, human: out.note };
  } catch (e) { return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '扣单情形查询失败：' + (e.code || 'internal_error') }; }
}
function toolReleaseAbandon(args) {
  const out = release.abandon();
  return { structured: out, human: out.fact };
}
function toolReleaseFacts(args) {
  const out = release.facts(args || {});
  return {
    structured: out,
    human: '货权与交付事实共 ' + out.total + ' 条（快照 ' + out.asOf + '）。'
      + (out.facts.length ? '例如：' + out.facts[0].claim : '')
  };
}
// ---- 第五期：海外代理网络 ----
function toolAgentnetLookup(args) {
  const out = agentnet.list(args || {});
  return {
    structured: out,
    human: '共 ' + out.total + ' 家代理。' + (out.agents.length
      ? '合作留痕数：' + out.agents.slice(0, 5).map(a => a.name + ' ' + a.dealCount + ' 条').join('，')
      : '目前还没有代理被登记——这里刻意留空，编一份好看的名录比空着更糟。')
  };
}
function toolAgentnetScore(args) {
  try {
    const out = agentnet.score((args || {}).agentId);
    return { structured: out, human: out.summary + ' ' + out.note };
  } catch (e) { return { structured: { error: e.code || 'internal_error' }, human: '查不到该代理：' + (e.code || 'internal_error') }; }
}
function toolAgentnetRateReview(args) {
  try {
    const out = agentnet.rateReview((args || {}).agentId, args || {});
    return { structured: out, human: out.summary };
  } catch (e) { return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '费率对照失败：' + (e.code || 'internal_error') }; }
}
function toolAgentnetFacts(args) {
  const out = agentnet.facts();
  return { structured: out, human: out.design.join(' ') };
}
// ---- 第六期：订舱履约异常与变更 ----
function toolDisruptionRollCheck(args) {
  try {
    const out = disruption.rollCheck(args || {});
    const rec = out.recommended;
    return {
      structured: out,
      human: '责任方：' + out.liableText + '（' + out.cause.name + '）。'
        + (rec ? '建议路径：' + rec.name + '——' + rec.cost + '。' : '当前条件下四条路径均不可行。')
        + '时效一年，' + out.limitation.from + '。'
    };
  } catch (e) {
    return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '甩柜判定失败：' + (e.code || 'internal_error') };
  }
}
function toolDisruptionRemedies(args) {
  const out = disruption.remedies(args || {});
  return {
    structured: out,
    human: out.feasibleCount + ' 条路径可行。' + (out.recommended
      ? '首选：' + out.recommended.name + '。' + out.note : '当前货物状态下无可行路径，需与船公司/货代确认实际操作方式。')
  };
}
function toolDisruptionChangeCost(args) {
  try {
    const out = disruption.changeCost(args || {});
    return {
      structured: out,
      human: out.summary + (out.crossCurrencyNote ? '注意：' + out.crossCurrencyNote : '')
    };
  } catch (e) {
    return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '变更费用估算失败：' + (e.code || 'internal_error') };
  }
}
function toolDisruptionRollRisk(args) {
  const out = disruption.rollRisk(args || {});
  return { structured: out, human: out.summary + ' ' + out.note };
}
function toolDisruptionClaim(args) {
  try {
    const out = disruption.claim(args || {});
    return {
      structured: out,
      human: '可主张 ' + out.claimable.length + ' 项；' + out.commonOutcome + ' ' + out.note
    };
  } catch (e) {
    return { structured: { error: e.code || 'internal_error', extra: e.extra || null }, human: '索赔依据查询失败：' + (e.code || 'internal_error') };
  }
}
function toolDisruptionFacts(args) {
  const out = disruption.facts(args || {});
  return {
    structured: out,
    human: '甩柜与订舱变更事实共 ' + out.total + ' 条（快照 ' + out.asOf + '）。'
      + (out.facts.length ? '例如：' + out.facts[0].claim : '')
  };
}

// ================= 第八期工具实现 =================

function toolPeerloadBoard(args) {
  const out = peerload.board(args || {});
  const kinds = { CARGO: '甩货', SPACE: '甩舱', TRUCK: '甩车' };
  const human = out.total === 0
    ? '甩货板当前没有在挂需求（冷启动期是正常的：板子的价值来自同行覆盖率，不来自代码）。'
    : `甩货板当前 ${out.total} 条在挂需求，已按临期优先排序（刻意不按价格排——按价格排会立刻退化成压价场）。`
      + ' 挂牌方联系方式在成交前不公开，需要的请通过本系统发起接单申请。';
  return { structured: out, human };
}

function toolPeerloadStats() {
  const st = peerload.stats();
  const rate = st.completionRate === null
    ? `样本不足（已结 ${st.completionSample} 单，门槛 ${st.minSample} 单），不给完成率——不给数比给一个会被误读的 0 更诚实`
    : `${st.completionRate}%`;
  return {
    structured: st,
    human: `在挂 ${st.openCount} 条 / 已成交 ${st.claimedCount} 条 / 累计 ${st.totalLoads} 条；`
      + `近 7 天新增 ${st.last7d.loads} 条、成交 ${st.last7d.deals} 笔。同行合作完成率：${rate}。`
  };
}

function toolPeerloadPool(args) {
  const out = peerload.bookingPool(args || {});
  const human = out.routeCount === 0
    ? '舱位协同池当前没有在挂舱位（冷启动期正常：池子的价值来自庄家覆盖率，不来自代码）。'
    : `舱位协同池当前覆盖 ${out.routeCount} 条航线、共 ${out.total} 条在挂舱位。` +
      out.byRoute.slice(0, 5).map(r => `· ${r.key}：${r.count} 条`).join('');
  return { structured: out, human };
}

function toolPeerTrustLookup(args) {
  const cid = String((args || {}).companyId || '');
  const t = peerload.peerTrust(cid);
  const human = t.status === 'insufficient_data'
    ? `合作记录 ${t.dealCount} 条，不足 ${t.minRequired || peerload.MIN_DEALS} 条门槛，不给信誉分——`
      + '样本不足时给分，给的是运气不是信号。'
    : `成交 ${t.dealCount} 单，完成率 ${t.completionRate}%，纠纷率 ${t.incidentRate}%，最近一次合作 ${t.lastDealAt}。`;
  return { structured: { companyId: cid, peerTrust: t }, human };
}

function toolMandateVerify(args) {
  const no = String((args || {}).mandateNo || '').trim();
  if (!no) { const e = new Error('缺少 mandateNo'); e.code = 'invalid_params'; throw e; }
  const out = mandate.verify({ mandateNo: no, agentId: String((args || {}).agentId || ''), action: String((args || {}).action || 'order:read') });
  const human = out.allowed
    ? `授权 ${no} 有效（${out.principalName || '委托人'}${out.principalCertified ? '，已认证' : ''}），`
      + `授权动作：${out.scopes.join('、')}，有效期至 ${out.expiresAt}。`
    : `授权 ${no} 当前不可用：${out.reason}。`;
  return { structured: out, human };
}

function toolMandateCheck(args) {
  const out = mandate.verify(args || {});
  const human = out.allowed
    ? `允许。${out.liabilityNote || ''}`
    : `拒绝（${out.reason}）。${out.liabilityNote || ''}`;
  return { structured: out, human: human.trim() };
}

const IMPL = {
  'freight.quote.xray': toolXray,
  // 严格口径横向比价（第九期）：与 freight.quote.compare 的分工见工具描述——
  // 那个是「综合履约/时效选哪家」，这个是「这几份能不能比、真实差多少钱、要先补齐什么」。
  'freight.quote.compare_strict': toolCompareStrict,
  // 拼舱分摊（第十期）：先做可复算的尺子，不做撮合板（撮合有冷启动死穴）。
  'freight.coload.quote': toolCoload,
  'freight.deadline.guard': toolDeadlineGuard,
  'freight.trust.lookup': toolTrustLookup,
  'freight.trust.leaderboard': toolLeaderboard,
  'freight.specialization.match': toolSpecializationMatch,
  'freight.carrier.reliability': toolCarrierReliability,
  'freight.rate.reference': toolRateReference,
  'freight.quote.compare': toolCompare,
  'freight.order.track': toolOrderTrack,
  'freight.credit.check': toolCreditCheck,
  'freight.pulse.query': toolPulseQuery,
  'freight.pulse.aggregate': toolPulseAggregate,
  'freight.facts.lookup': toolFactsLookup,
  'freight.sos.profile': toolSosProfile,
  'freight.sos.schema': toolSosSchema,
  'freight.capacity.board': toolCapacityBoard,
  'freight.capacity.reliability': toolCapacityReliability,
  'freight.crossdoc.check': toolCrossdocCheck,
  'freight.chain.lookup': toolChainLookup,
  'freight.dest.estimate': toolDestEstimate,
  'freight.dest.dd_calc': toolDestDDCalc,
  'freight.dest.dd_watch': toolDestDDWatch,
  'freight.dest.bill_check': toolDestBillCheck,
  'freight.dest.facts': toolDestFacts,
  'freight.promise.verify': toolPromiseVerify,
  'freight.promise.keep_rate': toolPromiseKeepRate,
  'freight.release.checklist': toolReleaseChecklist,
  'freight.release.modes': toolReleaseModes,
  'freight.release.license': toolReleaseLicense,
  'freight.release.hold': toolReleaseHold,
  'freight.release.abandon': toolReleaseAbandon,
  'freight.release.facts': toolReleaseFacts,
  'freight.agentnet.lookup': toolAgentnetLookup,
  'freight.agentnet.score': toolAgentnetScore,
  'freight.agentnet.rate_review': toolAgentnetRateReview,
  'freight.agentnet.facts': toolAgentnetFacts,
  'freight.disruption.roll_check': toolDisruptionRollCheck,
  'freight.disruption.remedies': toolDisruptionRemedies,
  'freight.disruption.change_cost': toolDisruptionChangeCost,
  'freight.disruption.roll_risk': toolDisruptionRollRisk,
  'freight.disruption.claim': toolDisruptionClaim,
  'freight.disruption.facts': toolDisruptionFacts,
  // 第八期
  'freight.peerload.board': toolPeerloadBoard,
  'freight.peerload.stats': toolPeerloadStats,
  'freight.peerload.pool': toolPeerloadPool,
  'freight.peertrust.lookup': toolPeerTrustLookup,
  'freight.mandate.verify': toolMandateVerify,
  'freight.mandate.check': toolMandateCheck
};

// ================= JSON-RPC 2.0 =================
function rpcError(code, message) { const e = new Error(message); e.rpcCode = code; return e; }
const JSONRPC_PARSE = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
const JSONRPC_INVALID = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };

/** 处理单条 JSON-RPC 消息；ctx 提供鉴权上下文（visibleProjectIds / hasScope） */
async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || !msg.method) return Object.assign({}, JSONRPC_INVALID, { id: (msg && msg.id) || null });
  const id = msg.id === undefined ? null : msg.id;
  const ok = r => ({ jsonrpc: '2.0', id, result: r });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  try {
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: SUPPORTED_VERSIONS.indexOf(msg.params && msg.params.protocolVersion) >= 0
            ? msg.params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: '你是货代领域的工具服务端。面向货主时优先使用 freight.quote.xray 检查报价是否存在隐形收费风险，' +
            '使用 freight.trust.lookup 判断货代履约能力，使用 freight.quote.compare 做质量加权比价（不要只推最低价）。' +
            '涉及港口现场状态时用 freight.pulse.query / freight.pulse.aggregate（闸口拥堵、堆场空箱、查验排队、大桥通行——' +
            '这些没有公开数据接口，是本服务独有的本地情报）；作业规则用 freight.facts.lookup（进港顺序、超重阈值、VGM 罚则等硬性规则）。' +
            '报关前用 freight.crossdoc.check 校验多份单据是否一致（品名/件数/毛重/金额/HS），这能拦下查验、退单与改单费。' +
            '想知道一票货实际是谁在做，用 freight.chain.lookup（执行链与转包层数）。' +
            '遇到异常（截关抢修、超重改配、查验陪同）用 freight.sos.profile 看货代历史救急响应能力。' +
            '**货物到港之后**用 freight.dest.estimate 估目的港费用（DTHC/换单/清关/派送/美线 MPF+HMF），' +
            '用 freight.dest.dd_calc 算滞港费与滞箱费（注意免堆期自卸船日起算、海关扣货与港口拥堵都不停表），' +
            '用 freight.dest.dd_watch 在超期前预警，用 freight.dest.bill_check 核对方开的目的港账单有没有超收。' +
            '拿到货代给的承诺编号时用 freight.promise.verify 独立核一遍（签名可自算，内容被改过会直接指出），' +
            '用 freight.promise.keep_rate 看这家货代的承诺兑现率——这比历史统计更能说明「这一票靠不靠得住」。' +
            '**柜子被甩（没上船）时**用 freight.disruption.roll_check：传入甩柜原因 + 是否已进港/已报关放行/是否危险品/' +
            '船是否已离港/距开船小时数/订舱路径，它会给出责任方、四条补救路径哪条可行、能主张什么、以及一年时效从哪天起算。' +
            '改配改港改单之前先用 freight.disruption.change_cost 看时点成本（截单前 vs 开船后能差 5–10 倍）；' +
            '订舱之前用 freight.disruption.roll_risk 评估被甩风险档位与现在还能改的因子。' +
            '所有信号样本不足时都返回 insufficient_data——那是不编造，请如实转述给货主，不要替它补一个数字。'
        });
      case 'ping': return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS.map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })) });
      case 'resources/list':
        return ok({ resources: RESOURCES });
      case 'resources/read': {
        const uri = msg.params && msg.params.uri;
        if (uri === 'capability://manifest') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(require('./routes-agent').agentManifest(process.env.SITE_BASE_URL || 'https://chenyuntong.cn'), null, 2) }] });
        }
        if (uri === 'reference://risk-rules') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(quotexray.RISK_RULES, null, 2) }] });
        }
        if (uri === 'reference://trust-dimensions') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(trustscore.DIMENSIONS, null, 2) }] });
        }
        if (uri === 'reference://deadline-nodes') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ nodes: deadline.NODES, overweight: deadline.OVERWEIGHT }, null, 2) }] });
        }
        if (uri === 'reference://yangshan-facts') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ asOf: pulse.YANGSHAN_FACTS_AS_OF, facts: pulse.YANGSHAN_FACTS }, null, 2) }] });
        }
        if (uri === 'reference://pulse-types') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ types: pulse.PULSE_TYPES, places: pulse.PLACES, stateValues: pulse.STATE_VALUES }, null, 2) }] });
        }
        if (uri === 'reference://sos-types') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ types: sos.SOS_TYPES, flow: sos.STATUS_FLOW }, null, 2) }] });
        }
        if (uri === 'reference://crossdoc-rules') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            docTypes: crossdoc.DOC_TYPES, fields: crossdoc.FIELDS,
            overweight40HQKg: crossdoc.OVERWEIGHT_40HQ_KG, rejectWeightKg: crossdoc.REJECT_WEIGHT_KG,
            pieceWeightLimitKg: crossdoc.PIECE_WEIGHT_LIMIT_KG,
            sensitiveHints: crossdoc.SENSITIVE_HINTS.map(h => h.name)
          }, null, 2) }] });
        }
        if (uri === 'reference://dest-regions') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: dest.TARIFF_AS_OF, currency: dest.CURRENCY,
            regions: dest.REGION_KEYS.map(k => ({ code: k, name: dest.REGIONS[k].name, country: dest.REGIONS[k].country, note: dest.REGIONS[k].note })),
            ports: dest.PORT_KEYS.map(k => ({ code: k, name: dest.PORTS[k].name, region: dest.PORTS[k].region })),
            rates: dest.REGION_RATES
          }, null, 2) }] });
        }
        if (uri === 'reference://dest-dd-tariff') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: dest.TARIFF_AS_OF, currency: dest.CURRENCY,
            carrierUsWc: dest.DD_CARRIER_TARIFF_USWC, regionDefault: dest.DD_REGION_DEFAULT,
            derived20Factor: dest.DERIVED_20_FACTOR, clockRules: dest.DD_CLOCK_RULES
          }, null, 2) }] });
        }
        if (uri === 'reference://dest-facts') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(dest.facts({}), null, 2) }] });
        }
        if (uri === 'reference://dest-dispute-rights') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            rights: dest.DISPUTE_RIGHTS, overchargePatterns: dest.OVERCHARGE_PATTERNS
          }, null, 2) }] });
        }
        if (uri === 'reference://promise-types') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            types: dest ? promise.PROMISE_TYPES : {},
            minSample: promise.MIN_SAMPLE,
            fuzzyPatterns: promise.FUZZY_PATTERNS.map(p => p.name)
          }, null, 2) }] });
        }
        // ---- 第五期 ----
        if (uri === 'reference://release-modes') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: release.AS_OF, modes: release.DELIVERY_MODES, consigneeForms: release.CONSIGNEE_FORMS,
            settlements: release.SETTLEMENTS
          }, null, 2) }] });
        }
        if (uri === 'reference://release-risks') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: release.AS_OF, risks: release.RELEASE_RISKS,
            riskJurisdictions: release.RISK_JURISDICTIONS
          }, null, 2) }] });
        }
        if (uri === 'reference://release-license') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: release.AS_OF, requirements: release.LICENSE_REQUIREMENTS
          }, null, 2) }] });
        }
        if (uri === 'reference://release-hold-rules') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: release.AS_OF, rules: release.HOLD_RULES, abandon: release.ABANDON,
            greyCustoms: release.GREY_CUSTOMS
          }, null, 2) }] });
        }
        if (uri === 'reference://release-facts') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(release.facts({}), null, 2) }] });
        }
        if (uri === 'reference://agentnet-facts') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(agentnet.facts(), null, 2) }] });
        }
        if (uri === 'reference://disruption-causes') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: disruption.AS_OF, causes: disruption.ROLL_CAUSES, priority: disruption.ROLL_PRIORITY
          }, null, 2) }] });
        }
        if (uri === 'reference://disruption-remedies') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: disruption.AS_OF, remedies: disruption.REMEDIES
          }, null, 2) }] });
        }
        if (uri === 'reference://disruption-change-cost') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: disruption.AS_OF, stages: disruption.CHANGE_STAGES, items: disruption.CHANGE_ITEMS,
            seasonFactor: disruption.SEASON_FACTOR
          }, null, 2) }] });
        }
        if (uri === 'reference://disruption-law') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({
            asOf: disruption.AS_OF, law: disruption.LAW, points: disruption.LAW_POINTS,
            evidence: disruption.EVIDENCE_LIST, contractRelations: disruption.CONTRACT_RELATIONS,
            claimList: disruption.CLAIM_LIST
          }, null, 2) }] });
        }
        if (uri === 'reference://disruption-facts') {
          return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(disruption.facts({}), null, 2) }] });
        }
        return fail(-32602, 'unknown resource uri');
      }
      case 'tools/call': {
        const p = msg.params || {};
        const tool = TOOLS.find(t => t.name === p.name);
        if (!tool) return fail(-32601, 'Method not found: ' + p.name);
        // 私有工具鉴权：无凭证直接拒绝，并说明怎么拿凭证（agent 需要可执行的下一步）
        if (!tool.public) {
          // 第四期：自助申请通道已开通，这里的提示必须给出 agent 能自己执行的下一步。
          // 上一版的文案是「暂不支持自助申请」——那等于告诉 agent「去找个人类吧」，
          // 而 agent 恰恰做不了这件事，于是它只能放弃。
          if (!ctx || !ctx.apiKeyValid) return fail(-32001, '需要 API Key（X-Api-Key 头）。'
            + '免登录自助申请：POST /api/open/v1/keys/apply，body 传 {name, contact, purpose, agree:true}，'
            + '即签即返回明文密钥（30 天自动过期）。注意：自助密钥仅含 public:read，'
            + '不含订单/账单等租户数据权限——租户数据的 Key 仍需由租户自己在后台签发。');
          if (tool.scope && ctx.hasScope && !ctx.hasScope(tool.scope)) return fail(-32003, '缺少权限 scope: ' + tool.scope);
        }
        const fn = IMPL[p.name];
        if (!fn) return fail(-32601, 'not implemented: ' + p.name);
        const out = await fn(p.arguments || {}, ctx);
        return ok({
          content: [
            { type: 'text', text: out.human || '' },
            { type: 'text', text: '```json\n' + JSON.stringify(out.structured, null, 2) + '\n```' }
          ],
          isError: false
        });
      }
      default:
        return fail(-32601, 'Method not found');
    }
  } catch (e) {
    const code = e && e.rpcCode;
    if (code === 'invalid_params') return fail(-32602, e.message);
    if (code === 'not_found') return fail(-32004, e.message);
    return fail(-32603, 'Internal error: ' + ((e && e.message) || e));
  }
}

module.exports = { PROTOCOL_VERSION, SERVER_INFO, TOOLS, RESOURCES, handleMessage, toolCompare, toolCompareStrict, toolCoload };
