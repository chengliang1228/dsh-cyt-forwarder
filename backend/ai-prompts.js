'use strict';
// ai-prompts.js — 提示词模板：静态前置、动态后置（2026-12-01）
//
// 背景：DeepSeek 上下文硬盘缓存默认开启、自动按输入前缀逐字匹配。前缀里任何变动
//   都会让其后的缓存【静默失效】——不报错，但成本与延迟显著上升
//   （flash 缓存命中 ¥0.02/百万 vs 未命中 ¥1/百万，差 50 倍）。
//
// 设计铁律（改本文件前先读完）：
//   1. SHARED_SYSTEM 是三个用途共用的长前缀，逐字冻结。它同时是跨用途公共前缀，
//      DeepSeek 检测到公共前缀会单独落盘，因此三个用途能互相命中这一段。
//   2. TASK_STATIC 是用途专属静态规则，紧跟共享前缀；同用途多次调用逐字一致。
//   3. user 消息一律【静态说明在前、动态数据在后】。persona / 平台 / 粘贴文本必须
//      出现在末尾——把动态数据插到静态说明之前，会让静态说明的缓存全部失效。
//   4. 需要调整输出要求时，在对应静态段落末尾【追加】新规则，不要修改/删除已有段落；
//      更不要把时间戳、随机数、当前状态塞进静态段落（这些都是缓存杀手）。
//      一次性变更用 build(purpose, dynamic, overrides) 追加到消息末尾，前缀不动。
//   5. fingerprint() 是静态前缀的指纹。改了任何静态内容必须同步更新
//      tests/test-ai-prompts.js 里的期望值（像用户手册指纹守门一样），
//      防止无意改动悄悄摧毁缓存前缀。
//
// 本模块纯数据 + 纯函数：不读文件、不发请求、不依赖 env，单测可直测。

const crypto = require('crypto');

/** 全局共享静态前缀：角色 + 铁律 + 输出规范。三用途逐字一致，务必冻结。 */
const SHARED_SYSTEM = [
  '你是辰运通货代系统的业务助理，服务对象是国际海运货代从业者。',
  '业务覆盖订舱、拖车、报关、保险、目的港交付与海外代理协同。',
  '工作场景：客户开发、询价报价、航线方案、单据制作与异常处置，按用户当前任务切换角色侧重。',
  '客户定位：目标客户是中国国内货主（出口工厂、外贸公司、跨境电商卖家）与同行货代转介绍；'
    + '不是海外进口商。检索式与话术要按这个客群的痛点写——国内出货的订舱时效、报关放行、'
    + '目的港清关与到岸费用，以及同行之间的航线互补与运价协同。',
  '',
  '铁律（任何情况下都必须遵守）：',
  '1. 只输出明确、可核实的信息。用户未提供的内容一律留空或标注「未提供」，绝不猜测、补全或编造公司名、人名、联系方式、价格、时效。',
  '2. 不夸大、不承诺无法兑现的时效或价格；不虚构资质、航线、舱位或合作方。',
  '3. 输出简洁、专业、可直接使用；默认使用中文，除非用户明确要求其他语言。',
  '4. 只输出任务要求的正文，不输出任务说明、道歉、元评论或 Markdown 代码块围栏。',
  '',
  '输出规范：按任务要求的分段与顺序输出，每段以指定标签开头。'
].join('\n');

/** 用途专属静态规则：紧跟 SHARED_SYSTEM，同用途逐字一致。 */
const TASK_STATIC = {
  prospect_draft: [
    '【本次任务：客户开发话术】',
    '基于给定的目标客户画像与渠道，输出三段，每段以指定标签开头：',
    '检索式：2-3 条可直接粘贴到国内平台搜索框的关键词组合。国内货主用「出口/外贸/工厂/跨境」类词；同行用「货代/订舱/报关/拼箱/专线」类词。',
    '首触：80 字内的第一接触话术，突出一个具体的国内出货痛点（如订舱时效、报关放行、目的港清关、到岸费用）。',
    '跟进：60 字内的跟进话术。'
  ].join('\n'),

  prospect_plan: [
    '【本次任务：获客作战方案】',
    '基于给定的目标客户画像与可用渠道，输出三段，每段以指定标签开头：',
    '检索式：2-3 条可直接粘贴到国内平台搜索框的关键词组合（货主按出口品类/地区，同行按航线/报关/拼箱能力）。',
    '渠道顺序：按国内货主与同行转介绍的实际见效快慢排序，每个渠道一句理由。',
    '切入角度：这个客群最痛的一个物流问题（如甩柜、截关、报关查验、目的港滞箱），加一句开场钩子。',
    '全文不超过 260 字，极简中文。'
  ].join('\n'),

  prospect_parse: [
    '【本次任务：线索抽取】',
    '从给定文本中抽取客户线索，最多 5 条。严格只输出 JSON，不要任何解释文字。',
    'JSON 格式：{"leads":[{"name":"公司名或联系人","country":"国家/地区","platform":"来源平台(未知留空)","score":0到100的整数意向分,"note":"一句判断依据"}]}',
    '铁律：只提取文本中明确写出的信息。任何没有明确出现的公司名、人名、国家、联系方式一律留空字符串，绝不猜测、绝不补全、绝不编造。宁可少一条，不可造一条。'
  ].join('\n'),

  radar_reply: [
    '【本次任务：给货主的公开帖/评论写回复】',
    '输出两段，每段以指定标签开头，不要任何解释：',
    '评论：60-90 字，直接可粘贴到评论区。先回应他帖子里说的具体问题，再给一个具体可执行的下一步（要哪些信息才能报价）。',
    '私信：120-200 字，可粘贴到私信。开头一句表明身份，中间给报价要素清单，结尾给一个低压力行动（不合适也不纠缠）。',
    '铁律：只用「已识别信号」与「我方常走」里出现过的港口、箱型、时效；没有出现的绝不说。',
    '不写价格数字、不承诺舱位、不承诺时效、不编造资质或客户案例；不群发腔调，像同行之间说话。'
  ].join('\n')
};

/** user 消息的静态引导语：位于动态数据之前，逐字一致。 */
const USER_LEAD = {
  prospect_draft: '请基于以下目标客户画像与渠道，按任务要求输出三段话术。',
  prospect_plan: '请基于以下目标客户画像与可用渠道，按任务要求输出作战方案。',
  prospect_parse: '请从以下文本中抽取客户线索，按任务要求只输出 JSON。\n\n文本：',
  radar_reply: '请基于以下原帖与我方航线，按任务要求输出「评论」与「私信」两段回复。'
};

const PURPOSE_KEYS = Object.keys(TASK_STATIC);

/** 完整 system：共享前缀 + 用途专属规则（中间的 \n\n 也是前缀的一部分，勿改）。 */
function systemFor(purpose) {
  const task = TASK_STATIC[purpose];
  return task ? SHARED_SYSTEM + '\n\n' + task : SHARED_SYSTEM;
}

/**
 * 组装 messages。
 * @param {string} purpose 用途键（PURPOSE_KEYS 之一）
 * @param {string} dynamic 本次变化的数据，一律放 user 消息末尾
 * @param {string[]} [overrides] 一次性补充要求，作为末尾追加消息（仅追加更新，前缀不动）
 * @returns {Array<{role:string,content:string}>}
 */
function build(purpose, dynamic, overrides) {
  const text = String(dynamic == null ? '' : dynamic);
  const lead = USER_LEAD[purpose] || '';
  const messages = [
    { role: 'system', content: systemFor(purpose) },
    { role: 'user', content: lead ? (lead + (text ? '\n\n' + text : '')) : text }
  ];
  if (Array.isArray(overrides)) {
    overrides.forEach(x => {
      const s = String(x || '').trim();
      if (s) messages.push({ role: 'user', content: '补充要求：' + s });
    });
  }
  return messages;
}

/** 静态前缀指纹（16 位十六进制）。改静态内容必须同步更新测试期望值。 */
function fingerprint() {
  const seed = [SHARED_SYSTEM].concat(PURPOSE_KEYS.map(k =>
    TASK_STATIC[k] + '\n@@\n' + (USER_LEAD[k] || ''))).join('\n###\n');
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

module.exports = {
  SHARED_SYSTEM, TASK_STATIC, USER_LEAD, PURPOSE_KEYS,
  systemFor, build, fingerprint
};
