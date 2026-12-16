'use strict';
// agent-executor.js — P0 Agent 地基：独立执行器（对外动作的唯一放行出口）。
//
// ===== 单写者 / 零写盘约束 =====
// 本模块只在【主服务进程】内运行（由 routes-agentops.js 装配末尾 start() 启动），
// 绝不自己加载 store.js、绝不调 persist()。它只做：
//   ① agentJobs.listApproved() 拉取 APPROVED && sideEffect 的任务（读，来自 agent-jobs）；
//   ② 把 job.result（worker 产出的 action plan）转成「对外动作记录」对象（纯计算）；
//   ③ 真正向外部通道发起 HTTP 投递（仅用 node 内置 http/https，零第三方依赖）；
//   ④ 调 agentJobs.commitExecution() 一次性落盘（agent-jobs 是唯一写者）。
// worker 进程（agent-worker.js）与本模块互不加载；registry 保持零依赖，故安全。
//
// ===== 诚实放行约束（绝不谎称已对外发送）=====
// 只有「配置了 EMAIL_API_URL + 有合法收件地址 + 真实 HTTP 请求返回 2xx」才标
// demo:false / status=SENT。未配置凭证或缺收件地址一律 demo:true / DEMO_RECORDED
// 并写明未发送原因；已配置但投递失败/超时/非 2xx 标 DELIVERY_FAILED 且让任务进
// EXEC_FAILED（可重试），绝不出现「demo:false 却没发请求」或「投递失败却 SUCCEEDED」。

const http = require('http');
const https = require('https');
const { URL } = require('url');
const registry = require('./agent-registry');
const agentJobs = require('./agent-jobs');

const ACTOR = 'agent-executor';
// 自动执行间隔：可用 AGENT_EXECUTOR_TICK_MS 覆盖（下限 50ms，便于测试用短间隔模拟
// 慢投递下的 tick 重叠）；生产默认 15s 不变。非法 / 过小的值一律回退默认。
const TICK_MS = (() => {
  const n = Number(process.env.AGENT_EXECUTOR_TICK_MS);
  return (Number.isFinite(n) && n >= 50) ? n : 15000;
})();
const DELIVERY_TIMEOUT_MS = 8000;

// 副作用技能清单从 registry 读取，绝不硬编码重复清单。
const SIDE_EFFECT_SKILLS = registry.listSkills()
  .filter(s => s && s.sideEffect === true)
  .map(s => s.name);

// skill → 对外通道（任务指定映射）。
const CHANNEL_BY_SKILL = {
  'lead.outreach': 'crm/email',
  'content.publish': 'content',
  'finance.legal': 'compliance'
};

function channelOf(skill) {
  return CHANNEL_BY_SKILL[skill] || 'generic';
}

/**
 * 真实对外投递：POST 到 EMAIL_API_URL，零第三方依赖。
 * 按 URL 协议选 http / https（http:// 用 http，便于本地 mock 验证；不照抄
 * routes-files.js 里「http URL 也一律走 https.request」的问题）。
 * Bearer EMAIL_API_KEY（有才带）、JSON body、8s 超时（setTimeout + req.destroy）。
 * @returns {Promise<{ ok:boolean, status:number, error:string }>}
 */
function deliverExternal({ to, subject, text, idempotencyKey }) {
  return new Promise((resolve) => {
    const raw = String(process.env.EMAIL_API_URL || '');
    let u;
    try { u = new URL(raw); } catch (e) {
      resolve({ ok: false, status: 0, error: 'EMAIL_API_URL 非法' });
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const key = process.env.EMAIL_API_KEY;
    // P1-1（Agent）：稳定幂等键 —— 用 job.id（提交即稳定，重试同一任务不变）。
    // 投递语义为「at-least-once + 接收方按 idempotencyKey 去重」，此处把键随请求一并带出。
    const payload = Buffer.from(JSON.stringify({ to, subject, text, idempotencyKey }));
    const headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length };
    if (key) headers['Authorization'] = 'Bearer ' + key;

    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; resolve(r); } };
    let req;
    try {
      req = lib.request({
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers
      }, (res) => {
        res.resume(); // 消费响应体，避免 socket 挂起
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        finish({ ok, status: res.statusCode || 0, error: ok ? '' : ('外部通道返回非 2xx：' + res.statusCode) });
      });
    } catch (e) {
      finish({ ok: false, status: 0, error: String(e.message || e) });
      return;
    }
    req.setTimeout(DELIVERY_TIMEOUT_MS, () => {
      finish({ ok: false, status: 0, error: '投递超时 ' + DELIVERY_TIMEOUT_MS + 'ms' });
      req.destroy();
    });
    req.on('error', (e) => finish({ ok: false, status: 0, error: String(e.message || e) }));
    req.write(payload);
    req.end();
  });
}

/** 收件地址：job.params.to / params.email / result.to / result.email，基本校验含 @。 */
function recipientOf(job) {
  const p = (job.params && typeof job.params === 'object') ? job.params : {};
  const r = (job.result && typeof job.result === 'object') ? job.result : {};
  for (const v of [p.to, p.email, r.to, r.email]) {
    if (typeof v === 'string' && v.includes('@')) return v.trim().slice(0, 300);
  }
  return '';
}

/** 邮件主题/正文：从 action plan 取，缺则兜底。 */
function mailOf(job, base) {
  const plan = (job.result && typeof job.result === 'object') ? job.result : {};
  const subject = String(plan.title || plan.subject || base.summary || ('Agent 对外动作：' + job.skill)).slice(0, 300);
  const text = String(plan.message || plan.body || base.summary || '').slice(0, 8000);
  return { subject, text };
}

function str(v, fallback) { return (typeof v === 'string' && v) ? v : fallback; }

function targetOf(skill, plan) {
  if (skill === 'lead.outreach') return str(plan.audience, str(plan.channel, '未指定客群'));
  if (skill === 'content.publish') {
    if (Array.isArray(plan.channels)) {
      const joined = plan.channels.filter(x => typeof x === 'string' && x).join(', ');
      return joined || '未指定渠道';
    }
    return str(plan.channel, '未指定渠道');
  }
  if (skill === 'finance.legal') return str(plan.subject, str(plan.actionType, '未指定事项'));
  return str(plan.target, '未指定');
}

function summaryOf(skill, plan) {
  if (skill === 'lead.outreach') {
    return '线索触达计划：' + str(plan.audience, '客群') + ' / ' +
      (Number.isFinite(plan.count) ? plan.count : 0) + ' 条 / ' + str(plan.channel, 'channel');
  }
  if (skill === 'content.publish') return '内容分发计划：' + str(plan.title, '无标题');
  if (skill === 'finance.legal') {
    return '财税法务动作计划：' + str(plan.actionType, '动作') + ' / ' + str(plan.subject, '事项');
  }
  return '对外动作计划：' + skill;
}

/** 产出动作记录基础字段（纯计算，无 I/O）；demo/status/reason 由 runOnce 按真实投递结果决定。 */
function buildAction(job) {
  const plan = (job.result && typeof job.result === 'object') ? job.result : {};
  return {
    skill: job.skill,
    channel: channelOf(job.skill),
    target: String(targetOf(job.skill, plan)).slice(0, 300),
    summary: String(summaryOf(job.skill, plan)).slice(0, 500),
    detail: plan,
    idempotencyKey: job.id   // P1-1（Agent）：稳定幂等键随动作记录留存，便于对账 / 接收方去重
  };
}

function decorate(base, patch) { return Object.assign({}, base, patch); }

// ===== 进程内 in-flight 互斥：真实对外副作用 at-least-once + 接收方按 idempotencyKey 去重 =====
// runOnce 内含真实 HTTP 投递（每条最多 8s 超时、for 串行 await），一批多任务
// 可能 > TICK_MS。若上一批未结束就有下一个自动 tick（或并发的手动端点）进入，
// 两者都从 listApproved() 拿到同一批仍为 APPROVED 的任务、各自发起真实 HTTP
// 投递 → 同一条对外动作被投递两次。commitExecution 的 409 幂等只保证「第二次
// 落盘被拒」，无法撤回已经发出去的第二个 HTTP 请求。故入口判忙直接返回，
// 绝不并发投递；覆盖自动 tick、手动端点及二者并发的所有入口。
// 投递语义为 at-least-once：每个动作携带稳定 idempotencyKey（job.id），由接收方去重，
// 本执行器只保证「不并发重复发起」，重复的副作用由接收方幂等消化。
//
// 【前提 / 适用边界】本执行器只在【主服务单进程】内运行（单写者架构：
// store.persist() 全量覆写单个 data.json，绝不允许第二个进程写盘），因此
// 进程内互斥已足够保证 exactly-once。若将来改为多实例 / 多进程部署，
// 必须额外引入分布式租约或队列去重 —— 本期不做，此处明确标注，避免误以为
// 当前 guard 已覆盖多实例场景。
let running = false;
let runningPromise = null;   // 当前在途的 runOnce Promise（供优雅关闭 await 收尾）

/**
 * 消费一批 APPROVED 任务。同一时刻只允许一个 runOnce 在跑；并发调用直接返回
 * { executed:0, failed:0, items:[], skipped:'in_flight' }（如实告知调用方本轮未执行，
 * 不伪装成正常空跑），不重复发起任何对外请求。
 * @returns {Promise<{ executed:number, failed:number, items:Array, skipped?:string }>}
 */
async function runOnce(limit = 20, companyId) {
  if (running) return { executed: 0, failed: 0, items: [], skipped: 'in_flight' };
  running = true;
  runningPromise = _runOnce(limit, companyId).finally(() => { runningPromise = null; });
  try { return await runningPromise; }
  finally { running = false; }   // 成功 / 失败 / 异常都复位，绝不卡死后续调用
}

/**
 * 实际执行体（仅供 runOnce 在 guard 内调用）。async（内含真实 HTTP 投递）、
 * 逐条 try/catch：单条异常走失败分支，不影响其余任务。
 * @returns {Promise<{ executed:number, failed:number, items:Array }>}
 */
async function _runOnce(limit = 20, companyId) {
  let n = parseInt(limit, 10); if (!(n >= 1)) n = 20; if (n > 200) n = 200;
  const jobs = agentJobs.listApproved(companyId).slice(0, n);
  const items = [];
  let executed = 0, failed = 0;
  for (const job of jobs) {
    try {
      // 防御：只放行注册表中的副作用技能，未知技能不执行、走失败分支。
      if (!SIDE_EFFECT_SKILLS.includes(job.skill)) {
        throw new Error('unregistered_side_effect_skill:' + job.skill);
      }
      const base = buildAction(job);
      const url = process.env.EMAIL_API_URL;
      const to = recipientOf(job);
      let action, delivery = null;

      if (!url) {
        // 未配置凭证：绝不发起任何对外请求，仅登记动作计划。
        action = decorate(base, {
          demo: true, status: 'DEMO_RECORDED',
          reason: '未配置外部通道凭证（EMAIL_API_URL），仅登记动作计划，未对外发送'
        });
      } else if (!to) {
        // 缺收件地址：绝不发起任何对外请求，仅登记动作计划。
        action = decorate(base, {
          demo: true, status: 'DEMO_RECORDED',
          reason: '缺少收件地址，仅登记动作计划，未对外发送'
        });
      } else {
        // 真实投递：await HTTP 结果后再决定 SENT / DELIVERY_FAILED，绝不凭配置臆断。
        const mail = mailOf(job, base);
        delivery = await deliverExternal({ to, subject: mail.subject, text: mail.text, idempotencyKey: job.id });
        if (delivery.ok) {
          // 2026-12-14：如实说明投递通道——唯一真实通道是邮件（EMAIL_API_URL）。
          // content.publish 列出的社媒渠道并未逐个发布，SENT 只代表「邮件通道投递成功」，
          // 绝不能让人误读成「已发布到抖音/小红书」。
          const via = job.skill === 'content.publish' ? '邮件通道（所列社媒渠道未自动发布，需人工发布）' : '邮件通道';
          action = decorate(base, {
            demo: false, status: 'SENT',
            reason: '已通过' + via + '发起投递并收到 2xx（送达以通道回执为准）'
          });
        } else {
          action = decorate(base, {
            demo: false, status: 'DELIVERY_FAILED',
            reason: '外部投递失败（status=' + delivery.status + '；' + delivery.error + '），未送达'
          });
        }
      }

      const failedDelivery = action.status === 'DELIVERY_FAILED';
      // 投递失败：带 action（登记 DELIVERY_FAILED 记录）但 ok:false → commitExecution
      // 走失败分支进 EXEC_FAILED，绝不 SUCCEEDED、绝不写 executedAt。
      agentJobs.commitExecution(job.id, ACTOR, failedDelivery
        ? { action, ok: false, error: '投递失败 status=' + (delivery ? delivery.status : 0) + ' ' + (delivery ? delivery.error : '') }
        : { action });

      if (failedDelivery) {
        failed++;
        items.push({ jobId: job.id, skill: job.skill, channel: action.channel, demo: false, status: 'DELIVERY_FAILED' });
      } else {
        executed++;
        items.push({ jobId: job.id, skill: job.skill, channel: action.channel, demo: action.demo, status: action.status });
      }
    } catch (e) {
      const msg = (e && e.message) || String(e);
      // 幂等：若该任务已被其它执行器消费（409 invalid_transition），跳过、不重复计失败。
      if (e && e.code === 'invalid_transition') {
        items.push({ jobId: job.id, skipped: 'already_executed' });
        continue;
      }
      try { agentJobs.commitExecution(job.id, ACTOR, { error: msg }); }
      catch (_) { /* 状态已变（并发）：幂等跳过，不重复落盘 */ }
      failed++;
      items.push({ jobId: job.id, error: msg });
    }
  }
  return { executed, failed, items };
}

// ===== 自动排程（仅主服务进程调用）：递归 setTimeout 串行调度 =====
// 不用固定 setInterval：每轮先 await runOnce()，彻底跑完（含真实 HTTP 投递）后
// 才排下一轮，从根上杜绝「上一批未结束、下一个 tick 已启动」的重叠。仍保持
// TICK_MS 的间隔语义（间隔从上一轮结束起算）、仍 .unref()、仍可被 stop() 清掉。
let started = false;
let timer = null;

function schedule() {
  timer = setTimeout(async () => {
    timer = null;                         // 本轮已触发，清掉旧句柄
    try {
      // .catch() 兜底：runOnce 自身的异常不打断调度，也不产生未处理的 Promise 拒绝。
      await runOnce().catch((e) => console.warn('[agent-executor] 自动执行异常：' + ((e && e.message) || e)));
    } finally {
      if (started) schedule();            // 只有仍在运行时才排下一轮（stop 后不再排）
    }
  }, TICK_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function start() {
  if (started) return false;            // 模块级 guard：防重复 start
  // 测试 / 特殊部署可用 AGENT_EXECUTOR_AUTOSTART=0 关闭自动 tick，仅保留手动端点触发。
  // 必须先判 AUTOSTART 再置 started=true：否则会残留「started=true 却没排程」的幽灵状态。
  if (process.env.AGENT_EXECUTOR_AUTOSTART === '0') return false;
  started = true;
  schedule();
  return true;
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }  // 清掉待触发的 timeout
  started = false;                                   // 复位：进行中的那一轮结束后不再排下一轮
  return true;
}

/** 优雅关闭用：返回当前在途的 runOnce Promise（无在途则返回 null），供 await 收尾。 */
function drain() { return runningPromise; }

/** 测试用：当前是否已启动自动调度（读取 started 状态）。 */
function isStarted() { return started; }

module.exports = { SIDE_EFFECT_SKILLS, runOnce, start, stop, drain, isStarted };
