'use strict';
// agent-jobs.js — P0 Agent 地基：任务状态机【唯一写者】，仅运行在主服务进程。
//
// ===== 单写者约束 =====
// store.persist() 是「同步全量覆写整个 data.json」。所有对 data.* 的写入与
// persist() 只允许发生在主服务进程（即本文件 + routes-agentops.js）。
// 独立常驻进程 agent-worker.js 绝不 require('./store')、绝不调 persist()，
// 它只通过 /internal/agent/* HTTP 端点让本文件代为落盘。
//
// 每次状态变更统一在【末尾调用一次 persist()】，一笔变更 = 一次全量写盘：
//   _record() 只做内存写入（agentRuns + agentAudit + 站点 opLog），不落盘；
//   各公开 API 在 _record() 之后 persist() 一次。
// 审计流水（agentAudit / opLog）只存状态迁移元信息，严禁写入订单/客户/联系人/
// 报价等业务明细；技能的 result / lastError 仅留在 job 记录上，不进审计流。

const { data, persist, newId } = require('./store');
const { httpError, logOp, todayStr } = require('./notify');
const audit = require('./agent-audit');

const STATES = {
  QUEUED: 'QUEUED', RUNNING: 'RUNNING', WAIT_APPROVAL: 'WAIT_APPROVAL', APPROVED: 'APPROVED',
  SUCCEEDED: 'SUCCEEDED', FAILED: 'FAILED', EXEC_FAILED: 'EXEC_FAILED', DEAD: 'DEAD', REJECTED: 'REJECTED', CANCELLED: 'CANCELLED'
};

// 终态：dedupeKey 命中终态任务时允许新建（旧单已完成，来的是新需求）。
// EXEC_FAILED 刻意【不列入终态】：它是「执行器放行失败、可重试」的中间态，
// retryJob 会把它放回 QUEUED 让 worker 重跑、再由执行器重新放行；若列为终态，
// 一方面 dedupeKey 会被误放行新建重复单，另一方面与「可重试」语义直接冲突。
const TERMINAL = new Set([STATES.SUCCEEDED, STATES.DEAD, STATES.REJECTED, STATES.CANCELLED]);
// 可重试 / 可取消的来源状态（EXEC_FAILED 为执行失败，二者都应可达）。
const RETRYABLE = new Set([STATES.DEAD, STATES.FAILED, STATES.EXEC_FAILED, STATES.REJECTED, STATES.CANCELLED]);
const CANCELLABLE = new Set([STATES.QUEUED, STATES.RUNNING, STATES.WAIT_APPROVAL, STATES.APPROVED, STATES.FAILED, STATES.EXEC_FAILED]);

// ===== 任务状态变更钩子（数字员工工作流，2026-12-09）=====
// digital-staff.js 需要在任务到达 SUCCEEDED / WAIT_APPROVAL / DEAD 等状态时推进
// 岗位工作流的下一步。这里只提供「注册 + 通知」：绝不 require digital-staff（避免
// 环依赖），状态迁移仍全部发生在本文件（单写者约束不变）。通知经 setImmediate
// 延后到当前调用栈之外，监听器抛错只告警、绝不影响状态机与落盘。
const _jobListeners = [];
function onJobChanged(fn) {
  if (typeof fn === 'function' && _jobListeners.indexOf(fn) < 0) _jobListeners.push(fn);
}
function _notify(job, action) {
  if (!_jobListeners.length) return;
  setImmediate(() => {
    for (const fn of _jobListeners) {
      try { fn(job, action); }
      catch (e) { console.warn('[agent-jobs] onJobChanged 监听器异常：' + ((e && e.message) || e)); }
    }
  });
}

const LEASE_MS = 60 * 1000;   // 认领租约 60s
const BACKOFF_BASE_MS = 1000; // 退避基数：1s / 2s / 4s ...

// 任务参数 / 技能结果的体积上限（序列化后字符数）。
// server.js 的 express.json 允许 25MB（合同 base64 需要），但 store.persist() 是
// 「同步全量覆写整个 data.json」：一个超大 params 或 result 落库后，此后每次
// 写盘都要反复重写它，单条记录即可拖垮整个服务。技能结果是纯计算摘要，
// 64KB 远大于任何正常输出；循环引用 / BigInt 等不可序列化值也在此显式拒绝。
const PAYLOAD_MAX_CHARS = 64 * 1024;
function safePayload(v, code) {
  if (v === undefined || v === null) return null;
  let s;
  try { s = JSON.stringify(v); }
  catch (e) { throw httpError(400, code); }
  if (typeof s !== 'string' || s.length > PAYLOAD_MAX_CHARS) throw httpError(400, code);
  return v;
}

function mustGet(id) {
  const job = data.agentJobs && data.agentJobs[id];
  if (!job) throw httpError(404, 'job_not_found');
  return job;
}

function activeColl(name) {
  if (!data[name]) data[name] = {};
  return data[name];
}

/** 记录一次状态迁移（只写内存，不落盘）。from 传空串表示「新建」。 */
function _record(job, from, to, actor, action, patch) {
  const now = Date.now();
  if (patch) Object.assign(job, patch);
  job.status = to;
  job.updatedAt = now;

  // ① 每次执行 / 状态变更记录（与 agentAudit 同口径滚动裁剪，防 data.json 无限膨胀）
  const runId = newId('agr');
  const runs = activeColl('agentRuns');
  runs[runId] = {
    id: runId, jobId: job.id, companyId: job.companyId || '', from: from || '', to, action: action || '',
    actor: actor || '', at: now
  };
  audit.prune(runs);

  // ② 统一审计流水（专用流，仅元信息，不含业务明细）
  audit.record({
    jobId: job.id, companyId: job.companyId || '', action: action || '', actor: actor || '',
    detail: { from: from || '', to }
  });

  // ③ 站点既有操作日志（复用 notify.logOp；同样只写内存，由末尾一次 persist 落盘）
  logOp(actor ? { id: String(actor), name: String(actor), role: '' } : null, {
    action: 'AGENT_JOB', entity: 'AGENT_JOB', entityId: job.id,
    summary: 'Agent 任务 ' + (from || '∅') + ' → ' + to + '（' + job.skill + '）',
    detail: { jobId: job.id, skill: job.skill, action: action || '', from: from || '', to, actor: actor || '' }
  });
}

/** 幂等建单：dedupeKey 命中且非终态则原样返回（带 deduped:true），不新建、不落盘。 */
function createJob({ skill, params, dedupeKey, sideEffect, createdBy, companyId } = {}) {
  if (!skill || typeof skill !== 'string') throw httpError(400, 'invalid_skill');
  const safeParams = safePayload(params, 'invalid_params');
  const cid = String(companyId || '');
  const jobs = activeColl('agentJobs');
  if (dedupeKey) {
    const hit = Object.values(jobs).find(j => j && j.dedupeKey === dedupeKey && (j.companyId || '') === cid && !TERMINAL.has(j.status));
    if (hit) return Object.assign({}, hit, { deduped: true });
  }
  const id = newId('agj');
  const now = Date.now();
  const job = {
    id, skill, params: (safeParams === null) ? {} : safeParams,
    dedupeKey: dedupeKey || '', sideEffect: !!sideEffect,
    // attempts：执行器/租约失败计数；execAttempts：执行器放行失败（EXEC_FAILED）重试专用计数，
    // 二者独立——2026-11-25 AC-5：此前 EXEC_FAILED 复用 attempts 且 retryJob 每次清零，永不进 DEAD。
    status: '', attempts: 0, execAttempts: 0, maxAttempts: 3,
    createdBy: createdBy || '', companyId: cid, createdAt: now, updatedAt: now,
    workerId: '', leaseUntil: 0, notBefore: 0,
    result: null, lastError: '',
    approvedBy: '', approvedAt: 0, rejectReason: ''
  };
  jobs[id] = job;
  _record(job, '', STATES.QUEUED, createdBy, 'CREATE');
  persist();
  return job;
}

function getJob(id) {
  return (data.agentJobs && data.agentJobs[id]) || null;
}

/** 任务列表 -> { items, total }；按创建时间倒序。 */
function listJobs({ status, limit, offset, companyId } = {}) {
  let items = Object.values(activeColl('agentJobs')).filter(Boolean);
  if (companyId !== undefined) items = items.filter(j => (j.companyId || '') === companyId);
  if (status) items = items.filter(j => j.status === status);
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const total = items.length;
  let lim = parseInt(limit, 10); if (!(lim >= 1)) lim = 50; if (lim > 200) lim = 200;
  let off = parseInt(offset, 10); if (!(off >= 0)) off = 0;
  return { items: items.slice(off, off + lim), total };
}

/**
 * 认领一个任务：【2026-11-25 AC-6】开头无条件先扫一次过期租约，再取 QUEUED。
 * 此前只有 QUEUED 为空才回收 stale，队列被持续补充时过期 RUNNING 永远轮不到回收（饥饿）。
 * 单飞由调用方（worker）保证；一次只返回一个 job 或 null。attempts 计数语义保持原样
 *（回收算一次失败尝试，达 maxAttempts 转 DEAD），本次只调整两者先后顺序。
 */
function claimJob(workerId) {
  const jobs = Object.values(activeColl('agentJobs'));
  const now = Date.now();

  // ① 过期租约回收（无条件优先）：worker 崩溃/断连时既没回写 complete 也没 fail，
  // 此前 RECLAIM 只把 RUNNING 改回 RUNNING、**attempts 原封不动**，
  // 于是坏任务会在 RUNNING↔RECLAIM 之间无限循环，maxAttempts=3 永不生效、
  // DEAD 死信队列永远为空，/api/agentops/dead 失去意义。
  // 修法：租约回收算作一次失败尝试，累加 attempts；达到 maxAttempts 直接转 DEAD。
  const stale = jobs.find(j => j.status === STATES.RUNNING && (j.leaseUntil || 0) <= now);
  if (stale) {
    const attempts = (stale.attempts || 0) + 1;
    const max = stale.maxAttempts || 3;
    const dead = attempts >= max;
    _record(stale, STATES.RUNNING, dead ? STATES.DEAD : STATES.RUNNING, workerId,
      dead ? 'FAIL_DEAD' : 'RECLAIM', {
        attempts,
        lastError: dead ? '租约过期未回写，已达最大尝试次数' : '租约过期未回写，重新认领',
        workerId: dead ? '' : (workerId || ''),
        leaseUntil: dead ? 0 : (now + LEASE_MS),
        notBefore: 0,
        result: null
      });
    persist();
    if (!dead) return stale;
    // 该 stale 已进 DEAD：继续往下看 QUEUED，不让死信任务卡住后续正常任务
  }

  // ② 正常认领 QUEUED 且已到 notBefore
  const queued = jobs.find(j => j.status === STATES.QUEUED && (j.notBefore || 0) <= now);
  if (queued) {
    _record(queued, STATES.QUEUED, STATES.RUNNING, workerId, 'CLAIM', {
      workerId: workerId || '', leaseUntil: now + LEASE_MS, notBefore: 0
    });
    persist();
    return queued;
  }
  return null; // 空队列：无写入、无需 persist
}

/**
 * 按 id 认领（数字员工工作流内联执行专用）：与 claimJob 的 QUEUED→RUNNING 迁移
 * 完全一致，只是目标锁定单个任务。用途：工作流在【同一次同步块】里 createJob +
 * claimJobById，单线程下没有被通用 claimJob 抢先的窗口，也无需扫描全队列。
 * 未到 notBefore 或非 QUEUED 一律返回 null（不抛错）——由调用方按任务当前状态
 * 决定「等待重试 / 交给真实 worker / 交回钩子」。不处理过期租约回收（那是
 * claimJob 的职责；工作流自身的孤儿任务由 digital-staff 启动恢复逻辑负责）。
 */
function claimJobById(id, workerId) {
  const job = mustGet(id);
  const now = Date.now();
  if (job.status !== STATES.QUEUED || (job.notBefore || 0) > now) return null;
  _record(job, STATES.QUEUED, STATES.RUNNING, workerId, 'CLAIM', {
    workerId: workerId || '', leaseUntil: now + LEASE_MS, notBefore: 0
  });
  persist();
  _notify(job, 'CLAIM');
  return job;
}

/** 完成：sideEffect=false → SUCCEEDED；sideEffect=true → WAIT_APPROVAL（人工闸门，绝不自动执行对外动作）。 */
function completeJob(id, workerId, result) {
  const job = mustGet(id);
  if (job.status !== STATES.RUNNING) throw httpError(409, 'invalid_transition');
  // 租约已易主（被重新认领）时，旧 worker 的完成回写一律拒绝。
  // 2026-11-05：原先是 `if (workerId && job.workerId && ...)`，workerId 传空串即可
  // 整条校验短路放行；而 /internal/agent/claim 却强制 workerId 非空，两端口径不一致。
  // 现在要求回写方必须自报身份，且若任务已有归属则必须匹配（老数据 workerId
  // 为空时兼容放行，避免把历史 RUNNING 任务永久卡死）。
  if (!workerId || (job.workerId && job.workerId !== workerId)) throw httpError(409, 'invalid_transition');
  const safeResult = safePayload(result, 'invalid_result');
  const to = job.sideEffect ? STATES.WAIT_APPROVAL : STATES.SUCCEEDED;
  _record(job, STATES.RUNNING, to, workerId, 'COMPLETE', {
    result: safeResult,
    lastError: '', leaseUntil: 0, workerId: workerId || job.workerId
  });
  persist();
  _notify(job, 'COMPLETE');
  return job;
}

/** 失败：attempts+1；<3 回 QUEUED（带退避 notBefore）；>=3 进 DEAD 死信。 */
function failJob(id, workerId, errMsg) {
  const job = mustGet(id);
  if (job.status !== STATES.RUNNING) throw httpError(409, 'invalid_transition');
  if (!workerId || (job.workerId && job.workerId !== workerId)) throw httpError(409, 'invalid_transition');
  const attempts = (job.attempts || 0) + 1;
  const max = job.maxAttempts || 3;
  const dead = attempts >= max;
  const to = dead ? STATES.DEAD : STATES.QUEUED;
  const backoff = BACKOFF_BASE_MS * Math.pow(2, attempts - 1);
  _record(job, STATES.RUNNING, to, workerId, dead ? 'FAIL_DEAD' : 'FAIL_RETRY', {
    attempts,
    lastError: String(errMsg || '').slice(0, 500),
    leaseUntil: 0, workerId: '', result: null,
    notBefore: dead ? 0 : Date.now() + backoff
  });
  persist();
  _notify(job, dead ? 'FAIL_DEAD' : 'FAIL_RETRY');
  return job;
}

/** 2026-12-14 严格隔离：带 companyId 时校验任务归属，防跨租户审批/执行。
 *  平台管理员内部调用（如 worker 自动处理）不传 companyId，保持全量能力。 */
function guardCompany(job, companyId) {
  if (companyId === undefined || companyId === null) return;
  if ((job.companyId || '') !== String(companyId)) throw httpError(404, 'job_not_found');
}

/** 审批放行：只把 WAIT_APPROVAL 改成 APPROVED；对外动作由独立执行器在 APPROVED 之后消费，本函数绝不执行。 */
function approveJob(id, approver, companyId) {
  const job = mustGet(id);
  guardCompany(job, companyId);
  if (job.status !== STATES.WAIT_APPROVAL) throw httpError(409, 'invalid_transition');
  _record(job, STATES.WAIT_APPROVAL, STATES.APPROVED, approver, 'APPROVE', {
    approvedBy: approver || '', approvedAt: Date.now()
  });
  persist();
  _notify(job, 'APPROVE');
  return job;
}

/**
 * 列出「已审批放行、待执行器消费」的对外副作用任务（APPROVED && sideEffect===true），
 * 按 createdAt 升序（先审批先执行）。供 agent-executor.js 拉取。
 */
function listApproved(companyId) {
  return Object.values(activeColl('agentJobs'))
    .filter(j => j && j.status === STATES.APPROVED && j.sideEffect === true && (companyId === undefined || (j.companyId || '') === companyId))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

/**
 * 执行器【唯一落盘入口】：把 APPROVED 的对外副作用任务真正放行一次。
 * 约定：
 *   · outcome.action 为对象 → 登记一条 agentActions 动作记录（status 原样取 a.status，
 *     未给时按 demo 兜底为 DEMO_RECORDED / DISPATCHED）；
 *   · outcome.ok === false 或没有 action → 失败分支（迁移 EXEC_FAILED + lastError，
 *     可经 retryJob 重新入队）。带 action 的失败（如真实投递 DELIVERY_FAILED）仍会
 *     登记动作记录，但【绝不标成功、绝不写 executedAt】——投递失败绝不 SUCCEEDED。
 *   · 其余（正常成功）→ 迁移 SUCCEEDED + 标记 executedAt / executorResult。
 * 幂等/防重复：仅 APPROVED && sideEffect===true && 未执行过（!executedAt）才放行，
 *       其余一律 409 invalid_transition —— 保证 WAIT_APPROVAL 绝不被执行、同一 job 只执行一次。
 * 单写者：本函数只在主服务进程运行，末尾【只调一次 persist()】。
 */
function commitExecution(id, actor, outcome) {
  const job = mustGet(id);
  if (job.status !== STATES.APPROVED || !job.sideEffect || job.executedAt) {
    throw httpError(409, 'invalid_transition');
  }
  const o = (outcome && typeof outcome === 'object') ? outcome : {};
  const a = (o.action && typeof o.action === 'object') ? o.action : null;
  const isFailure = o.ok === false || !a;   // 投递失败 / 无动作产出 → 失败分支
  const now = Date.now();
  let record = null;
  if (a) {
    const actions = activeColl('agentActions');
    const demo = a.demo !== false;  // 未明确成功投递一律 demo，绝不谎称已对外发送
    // detail 保存完整动作计划，safePayload 限 64KB 防单条撑爆全量写盘。
    const detail = safePayload(a.detail !== undefined ? a.detail : a, 'invalid_action_detail');
    record = {
      id: newId('agact'), jobId: job.id, companyId: job.companyId || '', skill: job.skill,
      channel: String(a.channel || ''), target: String(a.target || '').slice(0, 300),
      summary: String(a.summary || '').slice(0, 500),
      // status 由执行器按真实投递结果透传（DEMO_RECORDED / SENT / DELIVERY_FAILED）。
      status: String(a.status || (demo ? 'DEMO_RECORDED' : 'DISPATCHED')).slice(0, 60),
      demo,
      reason: String(a.reason || '').slice(0, 500),
      // P1-1（Agent）：随动作记录留存稳定幂等键（来自 agent-executor 的 job.id），便于对账 / 接收方去重。
      idempotencyKey: String(a.idempotencyKey || '').slice(0, 128),
      createdAt: now,
      detail
    };
    actions[job.id] = record;
  }
  if (isFailure) {
    _record(job, STATES.APPROVED, STATES.EXEC_FAILED, actor, 'EXECUTE_FAIL', {
      lastError: String(o.error || (a && a.reason) || '执行器未产出动作记录').slice(0, 500),
      executorResult: { ok: false, actionId: record ? record.id : '', status: record ? record.status : '' }
    });
  } else {
    _record(job, STATES.APPROVED, STATES.SUCCEEDED, actor, 'EXECUTE', {
      executedAt: now,
      // 2026-11-06：带上动作状态，让管理端能一眼区分「真的发出去了(SENT)」
      // 与「仅登记动作计划、未对外发送(DEMO_RECORDED)」。此前两者都只标 SUCCEEDED，
      // 管理员会误以为消息已送达；现在前端按 demo/status 显示「仅登记·未发送」。
      executorResult: {
        actionId: record ? record.id : '',
        demo: record ? record.demo : true,
        channel: record ? record.channel : '',
        status: record ? record.status : '',
        reason: record ? record.reason : ''
      }
    });
  }
  persist();
  _notify(job, isFailure ? 'EXECUTE_FAIL' : 'EXECUTE');
  return job;
}

function rejectJob(id, approver, reason, companyId) {
  const job = mustGet(id);
  guardCompany(job, companyId);
  if (job.status !== STATES.WAIT_APPROVAL) throw httpError(409, 'invalid_transition');
  _record(job, STATES.WAIT_APPROVAL, STATES.REJECTED, approver, 'REJECT', {
    rejectReason: String(reason || '').slice(0, 500),
    approvedBy: approver || '', approvedAt: Date.now()
  });
  persist();
  _notify(job, 'REJECT');
  return job;
}

/**
 * 重试死信/失败/拒绝/取消/执行失败：默认回 QUEUED、重置 attempts 与 notBefore。
 * 【2026-11-25 AC-5】EXEC_FAILED 走独立 execAttempts：此前这里把 attempts 重置为 0，
 * 执行器放行失败永远攒不满 maxAttempts，DEAD 死信永远进不去 → 无限重跑。
 * 现在：EXEC_FAILED 每次重试 execAttempts+1（attempts 保持原值，由 execAttempts 单独计数），
 * 达到 maxAttempts 直接转 DEAD；其他来源维持原语义（attempts 重置、execAttempts 归零给新预算）。
 */
function retryJob(id, by, companyId) {
  const job = mustGet(id);
  guardCompany(job, companyId);
  if (!RETRYABLE.has(job.status)) throw httpError(409, 'invalid_transition');
  const from = job.status;
  const isExecFail = from === STATES.EXEC_FAILED;
  const max = job.maxAttempts || 3;
  const execAttempts = isExecFail ? (job.execAttempts || 0) + 1 : 0;
  const attempts = isExecFail ? (job.attempts || 0) : 0;
  const dead = isExecFail && execAttempts >= max;
  const to = dead ? STATES.DEAD : STATES.QUEUED;
  _record(job, from, to, by, dead ? 'RETRY_DEAD' : 'RETRY', {
    attempts, execAttempts,
    notBefore: 0, leaseUntil: 0, workerId: '',
    lastError: dead ? '执行失败重试已达最大次数' : '',
    result: null, approvedBy: '', approvedAt: 0, rejectReason: ''
  });
  persist();
  _notify(job, dead ? 'RETRY_DEAD' : 'RETRY');
  return job;
}

/**
 * 【2026-11-25 AC-7】执行中租约续期：worker 跑长任务时周期性调用，把 leaseUntil 顺延一个完整租约，
 * 避免超过 LEASE_MS(60s) 后被别的 worker 当过期租约 RECLAIM 重跑。
 * 只改 leaseUntil/updatedAt，不写 agentRuns/agentAudit（高频续期不污染审计流）；
 * 仍要求 RUNNING 且 workerId 匹配，失租的旧 worker 无法继续续期。
 */
function renewLease(id, workerId) {
  const job = mustGet(id);
  if (job.status !== STATES.RUNNING) throw httpError(409, 'invalid_transition');
  if (!workerId || (job.workerId && job.workerId !== workerId)) throw httpError(409, 'invalid_transition');
  const now = Date.now();
  job.leaseUntil = now + LEASE_MS;
  job.updatedAt = now;
  persist();
  return { id: job.id, leaseUntil: job.leaseUntil };
}

function cancelJob(id, by, companyId) {
  const job = mustGet(id);
  guardCompany(job, companyId);
  if (!CANCELLABLE.has(job.status)) throw httpError(409, 'invalid_transition');
  _record(job, job.status, STATES.CANCELLED, by, 'CANCEL', { leaseUntil: 0, workerId: '' });
  persist();
  _notify(job, 'CANCEL');
  return job;
}

/**
 * Worker 心跳：只更新 agentWorkers 并落盘。
 * 高频心跳刻意【不写 agentRuns / agentAudit】，避免污染审计流；仍须 persist()（约束：写后必落盘）。
 */
function heartbeat(workerId, meta) {
  const id = String(workerId || 'unknown');
  const workers = activeColl('agentWorkers');
  const prev = workers[id] || {};
  const safeMeta = {};
  Object.keys(meta && typeof meta === 'object' ? meta : {}).slice(0, 20).forEach(k => {
    const v = meta[k];
    safeMeta[String(k).slice(0, 40)] = String(v == null ? '' : v).slice(0, 200);
  });
  workers[id] = {
    workerId: id,
    firstSeenAt: prev.firstSeenAt || Date.now(),
    lastSeenAt: Date.now(),
    meta: safeMeta
  };
  persist();
  return workers[id];
}

/** 各状态计数 + dead / pendingApproval 计数（只读）。 */
function stats(companyId) {
  const byStatus = {};
  Object.keys(STATES).forEach(k => { byStatus[k] = 0; });
  let dead = 0, pendingApproval = 0, total = 0, execFailed = 0;
  Object.values(activeColl('agentJobs')).filter(j => companyId === undefined || (j.companyId || '') === companyId).forEach(j => {
    if (!j) return;
    total++;
    if (Object.prototype.hasOwnProperty.call(byStatus, j.status)) byStatus[j.status]++;
    if (j.status === STATES.DEAD) dead++;
    if (j.status === STATES.WAIT_APPROVAL) pendingApproval++;
    if (j.status === STATES.EXEC_FAILED) execFailed++;
  });
  const size = coll => (data[coll] && typeof data[coll] === 'object') ? Object.keys(data[coll]).length : 0;
  // 既有字段名与含义保持不变；execFailed / actions 为本版【追加】字段。
  return {
    total, byStatus, dead, pendingApproval,
    workers: size('agentWorkers'), runs: size('agentRuns'), audit: size('agentAudit'),
    execFailed, actions: size('agentActions')
  };
}

function listDead(companyId) {
  return Object.values(activeColl('agentJobs')).filter(j => j && j.status === STATES.DEAD && (companyId === undefined || (j.companyId || '') === companyId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function listPendingApprovals(companyId) {
  return Object.values(activeColl('agentJobs')).filter(j => j && j.status === STATES.WAIT_APPROVAL && (companyId === undefined || (j.companyId || '') === companyId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * 只读计数汇总（供 worker 跑 daily.digest / analytics.digest / content.draft / brand.profile）。
 * 严禁包含订单 / 客户 / 联系人 / 报价等任何业务明细——只回聚合计数与「已 opt-in 的公开资料」。
 * publicProfile 仅暴露：① 本平台已 opt-in 企业数、对外公开企业数（聚合计数）；
 * ② 首个 opt-in 企业的 companyName（该名称本就随公开名录对外可见，属公开事实，非私有明细）。
 * 绝不暴露地址/电话/联系人等任何未公开字段，也不暴露第三方的非公开资料。
 */
function snapshot() {
  // 统计只算未软删的记录。projects / quotes 用 deleted:true 软删（回收站可还原），
  // 此前用 Object.keys().length 会把已删除的订单和报价一并计入统计，
  // 而 content.draft 会据此写出「已累计服务 N 个运输项目、N 次报价询价」——
  // 数字虚高，且这是**对外发布的营销文案草稿**，等于把计算错误变成虚假宣传。
  // 对没有 deleted 字段的集合（历史 leads / agentJobs / agentWorkers）行为不变。
  // 2026-11-26：官网留资已下线，leads 仅作历史存量兼容读取，新写入恒为 0，不再参与任何对外诊断。
  const size = coll => {
    const c = data[coll];
    if (!c || typeof c !== 'object') return 0;
    return Object.values(c).filter(x => x && !x.deleted).length;
  };
  const jobs = Object.values(activeColl('agentJobs'));
  let dead = 0, pendingApproval = 0;
  jobs.forEach(j => {
    if (!j) return;
    if (j.status === STATES.DEAD) dead++;
    if (j.status === STATES.WAIT_APPROVAL) pendingApproval++;
  });
  let optedInCount = 0, publicCompanyCount = 0, mainName = '';
  const companies = (data.companies && typeof data.companies === 'object') ? data.companies : {};
  Object.keys(companies).forEach(cid => {
    const c = companies[cid];
    if (!c || typeof c !== 'object') return;
    if (c.publicDirectory === true) {
      optedInCount++;
      publicCompanyCount++;
      // companies 实体的公司名字段是 name（server.js 注册把入参 companyName 存成 name、
      // routes-accounts.js 更新写 .name、routes-directory.js 读 c.name）；companyName 只是入参名，
      // 从不落库。兼容历史/测试数据里直接写了 companyName 的记录，两字段取先有值者。
      const displayName = (typeof c.companyName === 'string' && c.companyName) ? c.companyName
        : (typeof c.name === 'string' && c.name) ? c.name : '';
      if (!mainName && displayName) mainName = displayName;
    }
  });
  // 时间序列：近 7 天 / 近 30 天窗口内各集合的新增计数（按 createdAt 软删过滤）。
  // projects 在 store 里是订单集合（与上面 orders: size('projects') 口径一致）。
  // 2026-11-26：官网留资下线，series 中的 leads 恒为 0（仅保留字段兼容旧消费者），
  // 不再读取已无写入方的 leads 集合，避免留下永远为空的死逻辑。
  const now = Date.now();
  const W7 = 7 * 24 * 3600 * 1000, W30 = 30 * 24 * 3600 * 1000;
  function inWindow(coll, win) {
    const c = data[coll];
    if (!c || typeof c !== 'object') return 0;
    return Object.values(c).filter(x => x && !x.deleted && (now - ((x.createdAt) || 0)) <= win).length;
  }
  const series7 = { leads: 0, orders: inWindow('projects', W7), quotes: inWindow('quotes', W7) };
  const series30 = { leads: 0, orders: inWindow('projects', W30), quotes: inWindow('quotes', W30) };
  return {
    date: todayStr(),
    generatedAt: Date.now(),
    // 历史存量兼容字段：新写入为 0；不得据此做在线获客诊断。
    leads: size('leads'),
    orders: size('projects'),
    quotes: size('quotes'),
    jobs: size('agentJobs'),
    workers: size('agentWorkers'),
    dead,
    pendingApproval,
    publicProfile: {
      companyName: mainName,
      optedInCount,
      publicCompanyCount
    },
    series7,
    series30
  };
}

module.exports = {
  STATES,
  createJob, getJob, listJobs, claimJob, claimJobById, completeJob, failJob,
  approveJob, rejectJob, retryJob, cancelJob, heartbeat, renewLease,
  stats, listDead, listPendingApprovals, snapshot,
  listApproved, commitExecution, onJobChanged
};
