'use strict';
// agent-registry.js — P0 Agent 地基：技能注册表（对象表注册，便于后续扩展）。
//
// ===== 零依赖约束（关系「单写者」成败，别加 require）=====
// 本模块被【主服务进程】与【独立 worker 进程】共同 require：
//   · 主服务：routes-agentops.js 用 listSkills/getSkill 做校验与展示；
//   · worker ：agent-worker.js 用 getSkill/runSkill 跑纯计算技能。
// 因此本文件必须保持零依赖：绝不能加载 store.js、也不能加载 notify.js
//（notify 会传递加载 store.js —— 同步全量覆写 data.json）。worker 一旦间接加载
// store.js，就会重新引入「两个写者互相覆盖」的真实数据丢失风险。
// 技能抛错一律用内置 Error 手工挂 code/status，不依赖 notify.httpError。
//
// 扩展位：新技能往 SKILLS 表里加一项即可。本版既有只读技能，也有 3 个
// sideEffect:true 的「对外动作计划」技能（lead.outreach / content.publish / finance.legal）。
// 关键：这些技能的 run() 依然是【纯函数】，只产出「对外动作意图（action plan）」对象，
// 绝不写库、绝不发消息、绝不调外部 API。真正的对外动作由独立执行器 agent-executor.js
// 在「人工审批闸门」放行（APPROVED）之后消费 action plan 并登记，绝不自动执行。
// RECURRING 自动排程白名单只放只读技能，绝不纳入任何 sideEffect:true 技能。

const SKILLS = {
  'daily.digest': {
    name: 'daily.digest',
    sideEffect: false,
    description: '每日计数摘要：基于主服务只读 snapshot 生成订单/报价/任务计数。leads 为历史字段（官网留资已下线，恒 0），前端不应展示。纯计算、不写库、不发消息、不报价、不签章。',
    // 纯函数：输入 snapshot（只读计数汇总），输出计数摘要。缺字段按 0，绝不编造业务明细。
    run(params, snapshot) {
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      return {
        date: (typeof s.date === 'string' && s.date) ? s.date : ymd(),
        // 官网留资已下线（2026-11-26）：保留字段仅为兼容旧消费者，恒 0。
        // 新前端不要读 leads；转化率看 quoteToOrderPct（报价→订单）口径。
        leads: 0,
        orders: num(s.orders),
        quotes: num(s.quotes),
        jobs: num(s.jobs),
        generatedAt: (typeof s.generatedAt === 'number') ? s.generatedAt : Date.now()
      };
    }
  },

  'analytics.digest': {
    name: 'analytics.digest',
    sideEffect: false,
    description: '数据分析与决策（只读·分析部分）：基于只读 snapshot 生成业务计数趋势、转化率与运营建议摘要；纯计算、不写库、不发消息、不下单。',
    run(params, snapshot) {
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      // 2026-11-26：官网留资已下线，线索→订单漏斗不再存在。
      // leads / conversionPct 仅作为历史兼容字段保留并归零，诊断改用报价→订单口径。
      const leads = 0, orders = num(s.orders), quotes = num(s.quotes);
      const conversionPct = 0;
      const quoteToOrderPct = quotes > 0 ? Math.round((orders / quotes) * 1000) / 10 : 0;

      // 趋势：近 7 天 vs 近 30 天的日均可比口径（series7/7 与 series30/30 比较）。
      const s7 = (s.series7 && typeof s.series7 === 'object') ? s.series7 : {};
      const s30 = (s.series30 && typeof s.series30 === 'object') ? s.series30 : {};
      const dir = (a, b) => {
        const x = num(a), y = num(b);
        if (y <= 0) return x > 0 ? 'up' : 'flat';
        const ratio = x / y - 1;
        if (ratio > 0.05) return 'up';
        if (ratio < -0.05) return 'down';
        return 'flat';
      };
      const trend = {
        // 历史兼容字段：官网留资下线后无新增，恒 flat。
        leads: 'flat',
        orders: dir(num(s7.orders) / 7, num(s30.orders) / 30),
        quotes: dir(num(s7.quotes) / 7, num(s30.quotes) / 30)
      };

      // 诊断：定位最弱漏斗环节（只保留仍存在的报价→订单口径）。
      const diagnosis = [];
      if (quotes > orders * 2) {
        diagnosis.push('报价流失明显，建议分析未成单原因与报价竞争力');
      }
      if (trend.orders === 'down') {
        diagnosis.push('近 7 天订单环比下滑，需复盘报价响应与跟进时效');
      }
      if (num(s.dead) > 0) {
        diagnosis.push('存在 ' + num(s.dead) + ' 个失败任务，建议排查 Agent 执行器');
      }
      if (diagnosis.length === 0) {
        diagnosis.push('漏斗各环节节奏正常，维持当前跟进节奏');
      }

      // 建议：由诊断直接映射，每条诊断对应一条 actionable 建议。
      const tips = diagnosis.map(d => {
        if (d.indexOf('报价流失') >= 0) return '针对报价流失：对近 30 天未成单报价做原因归类（价格/时效/信任），针对性优化报价模板。';
        if (d.indexOf('订单环比下滑') >= 0) return '针对订单下滑：复盘报价响应时效与跟进记录，评估公开企业名录带来的询盘质量。';
        if (d.indexOf('失败任务') >= 0) return '针对执行失败：检查 Agent 执行器日志与依赖，必要时人工兜底。';
        return '维持现有跟进与复盘节奏，持续监控转化率与环比趋势。';
      });

      return {
        date: (typeof s.date === 'string' && s.date) ? s.date : ymd(),
        leads, orders, quotes,
        conversionPct,
        quoteToOrderPct,
        trend,
        diagnosis,
        tips,
        generatedAt: (typeof s.generatedAt === 'number') ? s.generatedAt : Date.now()
      };
    }
  },

  // 今日作战清单（数字员工 P0，规格卡 §5.2②）：只读技能，sideEffect=false。
  // 注意：真实清单的组装依赖本公司订单/线索/抓取等业务明细，而 worker 的 snapshot 按安全
  // 约束只有聚合计数、且 agentJobs 未做 companyId 隔离——因此本技能【不进 RECURRING】，
  // 由主进程定时器用 createJob(notBefore=07:00, dedupeKey) 排程、在主进程内计算并落库。
  // 这里的 run() 保持零依赖纯函数：只对传入 params 做可审计摘要，绝不读 store、绝不碰业务明细。
  'prospect.daily-brief': {
    name: 'prospect.daily-brief',
    sideEffect: false,
    description: '今日作战清单审计摘要（只读）：真实清单由主进程 routes-radar 组装并落库（GET /api/radar/daily-brief），本技能仅输出审计计数、不生成检索式/话术。纯备料、不登录平台、不抓取、不私信、不扣积分。不进 RECURRING。',
    run(params, snapshot) {
      const p = (params && typeof params === 'object') ? params : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      return {
        date: (typeof p.date === 'string' && p.date) ? p.date : ymd(),
        companyId: (typeof p.companyId === 'string' && p.companyId) ? p.companyId : '',
        jobCount: num(snapshot && snapshot.jobs),
        note: '清单由主进程依据本公司业务明细组装并落库；本技能仅输出审计摘要，不含业务明细。',
        generatedAt: Date.now()
      };
    }
  },

  'content.draft': {
    name: 'content.draft',
    sideEffect: false,
    description: '内容创作（只读·草稿部分）：依据企业公开资料与业务计数生成一篇对外内容草稿（博客/朋友圈/产品介绍）；仅产出文本草稿、绝不自动发布任何外部渠道。',
    run(params, snapshot) {
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const p = (params && typeof params === 'object') ? params : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      const pub = (s.publicProfile && typeof s.publicProfile === 'object') ? s.publicProfile : {};
      const name = (typeof pub.companyName === 'string' && pub.companyName) ? pub.companyName : '我司';
      const orders = num(s.orders), quotes = num(s.quotes), optedIn = num(pub.optedInCount);
      const ALLOWED_TONES = ['朋友圈', '公众号', '案例', '产品页'];
      const tone = (typeof p.tone === 'string' && ALLOWED_TONES.indexOf(p.tone) >= 0) ? p.tone : '产品页';
      const TOPIC = {
        '朋友圈': '朋友圈短讯',
        '公众号': '公众号推文',
        '案例': '客户案例',
        '产品页': '产品页介绍'
      };
      const topic = (typeof p.topic === 'string' && p.topic) ? p.topic : TOPIC[tone];
      let draft;
      if (tone === '朋友圈') {
        draft =
          '【' + name + '·国际货运】🚢 ' + topic + '\n' +
          '截至目前，我们已累计服务 ' + orders + ' 个运输项目、完成 ' + quotes + ' 次报价询价。\n' +
          '海运/空运/陆运 + 报关 + 全程可视化跟踪，一条龙搞定🌏 有出货需求随时戳我～';
      } else if (tone === '公众号') {
        draft =
          '一、痛点引入\n' +
          '外贸企业最怕什么？货期说变就变、报关卡壳、运价忽高忽低——一票货从下单到签收，环节多到头秃。\n\n' +
          '二、' + topic + '\n' +
          name + '提供海运 / 空运 / 陆运多式联运，配套报关、仓储与全程可视化跟踪，让每一票货的状态实时可查、异常可溯。\n\n' +
          '三、案例数据\n' +
          '截至目前，' + name + '已累计服务 ' + orders + ' 个运输项目、完成 ' + quotes + ' 次报价询价，' +
          (optedIn > 0 ? '已有 ' + optedIn + ' 家企业选择公开入驻我们的合作名录。' : '持续为外贸企业降本增效。') +
          '\n（本草稿仅留存、未发布，对外推送前请人工审核。）';
      } else if (tone === '案例') {
        // 2026-12-14：原模板写死「某外贸企业…3 个柜」虚构案例，用户可能直接对外用。
        // 改为填空模板：只用真实计数（orders/quotes），客户故事必须人工填写，绝不编造。
        draft =
          '【' + topic + '】\n' +
          '【客户背景】（请填写真实案例：客户行业 / 货品 / 目的地）\n' +
          '【遇到的问题】（请填写：时效压力 / 单证难点 / 成本痛点）\n' +
          '【我们的处理】订舱锁舱、单证预审、全程可视化跟踪，客户随时看到离港、在途与到港节点，无需反复追问。\n' +
          '【真实数据】累计 ' + orders + ' 个运输项目、' + quotes + ' 次报价询价（系统计数，非编造）。\n' +
          '（本案例为填空模板：方括号内必须由你填真实内容后才能对外使用；草稿仅留存、未发布。）';
      } else {
        // 产品页（默认）
        draft =
          '# ' + name + '·' + topic + '\n\n' +
          '【能力清单】\n' +
          '· 海运 / 空运 / 陆运多式联运\n' +
          '· 进出口报关与合规单证\n' +
          '· 仓储与中转分拨\n' +
          '· 全程可视化跟踪，货况实时可查\n\n' +
          '【数据背书】\n' +
          '已累计服务 ' + orders + ' 个运输项目、完成 ' + quotes + ' 次报价询价' +
          (optedIn > 0 ? '，平台已有 ' + optedIn + ' 家企业公开入驻合作名录' : '') + '。\n' +
          '（本草稿仅留存、未发布，作为产品页素材供人工编辑后上线。）';
      }
      return {
        topic,
        tone,
        company: name,
        draft,
        generatedAt: (typeof s.generatedAt === 'number') ? s.generatedAt : Date.now(),
        note: '草稿仅留存于任务结果，未发布任何外部渠道。'
      };
    }
  },

  'brand.profile': {
    name: 'brand.profile',
    sideEffect: false,
    description: '个人IP/品牌（只读·素材聚合部分）：聚合企业对外公开资料，生成品牌一页纸草稿；仅整理草稿、不注册账号、不对外发布。',
    run(params, snapshot) {
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      const pub = (s.publicProfile && typeof s.publicProfile === 'object') ? s.publicProfile : {};
      const name = (typeof pub.companyName === 'string' && pub.companyName) ? pub.companyName : '我司';
      const optedIn = num(pub.optedInCount), publicCo = num(pub.publicCompanyCount);
      const profile =
        '【品牌一页纸草稿】\n' +
        '名称：' + name + '\n' +
        '定位：国际货运代理与跨境供应链服务商\n' +
        '公开名录状态：本平台已 opt-in 企业 ' + optedIn + ' 家，对外公开 ' + publicCo + ' 家\n' +
        '对外承诺：全程可视化、合规报关、稳定舱位\n' +
        '（草稿由 Agent 自动整理，发布/注册前请人工确认。）';
      return {
        company: name,
        profile,
        generatedAt: (typeof s.generatedAt === 'number') ? s.generatedAt : Date.now()
      };
    }
  },

  // ===== 对外副作用技能（sideEffect=true）：只产出「动作计划」，绝不执行 =====
  // 这些 run() 与上面的只读技能一样是纯函数：输入 params + snapshot，输出结构化
  // action plan 对象。绝不写库、绝不发消息、绝不调外部 API、绝不触碰资金。
  // worker 会跑它们得到 plan 并回写 completeJob（→ WAIT_APPROVAL）；真正的对外动作
  // 由独立执行器 agent-executor.js 在人工审批（APPROVED）后消费 plan 并登记放行。

  'lead.outreach': {
    name: 'lead.outreach',
    sideEffect: true,
    description: '自动获客（对外动作计划）：依据目标客群/数量/渠道等参数生成一份线索触达计划；仅产出动作计划，实际对外触达由独立执行器在人工审批后执行，本技能不写库、不发消息、不调外部 API。',
    run(params, snapshot) {
      const p = (params && typeof params === 'object') ? params : {};
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      const channel = (typeof p.channel === 'string' && p.channel) ? p.channel : 'email';
      const count = Math.max(0, Math.floor(num(p.count)));
      const pub = (s.publicProfile && typeof s.publicProfile === 'object') ? s.publicProfile : {};
      const str200 = v => (typeof v === 'string' && v) ? v.slice(0, 200) : '';
      // 逐条个性化：上游（主进程 /prospect/outreach/prepare）会为「每条线索」预生成
      // 收件人邮箱、主题、正文，塞进 params 再建单；这里只做白名单透传，绝不自己调 AI /
      // 不读库 / 不发消息。无 to 时执行器仍按「缺收件地址」记 DEMO_RECORDED，绝不谎称已发。
      const to = (typeof p.to === 'string' && p.to) ? p.to.trim().slice(0, 300) : '';
      const subject = str200(p.subject) || str200(p.title);
      return {
        channel,
        to,
        email: to,               // 执行器 recipientOf 同时认 to / email
        subject,
        title: subject,          // 执行器 mailOf 优先 title / subject 作邮件主题
        leadId: str200(p.leadId),
        companyId: str200(p.companyId),
        audience: (typeof p.targetSegment === 'string' && p.targetSegment) ? p.targetSegment : '外贸企业/货主',
        message: (typeof p.message === 'string' && p.message) ? p.message : '您好，我们提供海运/空运/报关一站式国际货运代理服务，期待与您沟通运输需求。',
        count: count || (to ? 1 : 0),
        plannedAt: (typeof p.plannedAt === 'number') ? p.plannedAt : Date.now(),
        snapshotHint: { leads: 0, publicCompanyCount: num(pub.publicCompanyCount) },
        note: '仅生成触达计划（action plan）；实际触达由独立执行器在人工审批后执行，本技能不产生任何对外副作用。'
      };
    }
  },

  'content.publish': {
    name: 'content.publish',
    sideEffect: true,
    description: '内容分发（对外动作计划）：依据标题/正文/渠道清单生成一份对外发布计划；仅产出动作计划，实际对外发布由独立执行器在人工审批后执行，本技能不写库、不发消息、不调外部 API。',
    run(params, snapshot) {
      const p = (params && typeof params === 'object') ? params : {};
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      let channels = [];
      if (Array.isArray(p.channels)) channels = p.channels.filter(c => typeof c === 'string' && c).slice(0, 20).map(c => c.slice(0, 80));
      else if (typeof p.channel === 'string' && p.channel) channels = [p.channel.slice(0, 80)];
      if (!channels.length) channels = ['官网博客'];
      const rawBody = (typeof p.body === 'string' && p.body) ? p.body
        : (typeof (p.draft || p.content) === 'string' ? String(p.draft || p.content) : '');
      return {
        channels,
        title: (typeof p.title === 'string' && p.title) ? p.title.slice(0, 300) : '（未提供标题）',
        body: rawBody.slice(0, 8000),
        plannedAt: (typeof p.plannedAt === 'number') ? p.plannedAt : Date.now(),
        snapshotHint: { generatedAt: num(s.generatedAt) },
        note: '仅生成内容分发计划（action plan）；实际对外发布由独立执行器在人工审批后执行，本技能不产生任何对外副作用。'
      };
    }
  },

  'finance.legal': {
    name: 'finance.legal',
    sideEffect: true,
    description: '财税法务对外动作（对外动作计划）：生成账单寄送/合规函件/申报提醒等对外文书动作计划；明确不含任何真实资金操作，仅产出动作计划，实际对外动作由独立执行器在人工审批后执行，本技能不写库、不发消息、不调外部 API、不触碰资金。',
    run(params, snapshot) {
      const p = (params && typeof params === 'object') ? params : {};
      const s = (snapshot && typeof snapshot === 'object') ? snapshot : {};
      const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
      const ALLOWED = ['账单寄送', '合规函件', '申报提醒'];
      let actionType = (typeof p.actionType === 'string' && p.actionType) ? p.actionType : '账单寄送';
      if (!ALLOWED.includes(actionType)) actionType = '账单寄送';
      let payload = {};
      if (p.payload && typeof p.payload === 'object' && !Array.isArray(p.payload)) {
        try {
          const str = JSON.stringify(p.payload);
          if (typeof str === 'string' && str.length <= 16 * 1024) payload = p.payload;
        } catch (e) { payload = {}; }
      }
      return {
        actionType,
        subject: (typeof p.subject === 'string' && p.subject) ? p.subject.slice(0, 300) : '账单/合规事项提醒',
        payload,
        plannedAt: (typeof p.plannedAt === 'number') ? p.plannedAt : Date.now(),
        fundsInvolved: false,
        snapshotHint: { jobs: num(s.jobs) },
        note: '仅生成财税法务对外动作计划（action plan），明确不含任何真实资金操作；实际对外动作由独立执行器在人工审批后执行，本技能不产生任何对外副作用。'
      };
    }
  }
};

// 数字员工「不间断」自动排程的只读技能白名单。
// 约束：列出的技能 sideEffect 必须为 false —— 自动排程绝不碰任何有对外副作用的技能，
// 对外动作一律走「人工审批闸门 + 独立执行器」（见 routes-agentops.js 的 approve 注释）。
const RECURRING = ['daily.digest', 'analytics.digest'];

function ymd() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 列出技能（仅元信息，不含 run 函数、不含业务数据）。 */
function listSkills() {
  return Object.keys(SKILLS).map(name => ({
    name,
    sideEffect: SKILLS[name].sideEffect,
    description: SKILLS[name].description
  }));
}

/** 取技能定义（含 run）；不存在返回 null。 */
function getSkill(name) {
  if (!name) return null;
  return Object.prototype.hasOwnProperty.call(SKILLS, name) ? SKILLS[name] : null;
}

/**
 * 运行技能。同步函数，worker 侧 await 兼容即可。
 * @param {string} name 技能名
 * @param {*} params 任务参数（第一版技能不使用，保留入参位）
 * @param {*} snapshot 主服务只读计数汇总
 * @returns {*} 技能输出
 */
function runSkill(name, params, snapshot) {
  const skill = getSkill(name);
  if (!skill) {
    const e = new Error('unknown_skill');
    e.code = 'unknown_skill';
    e.status = 400;
    throw e;
  }
  return skill.run(params, snapshot);
}

module.exports = { listSkills, getSkill, runSkill, RECURRING };
