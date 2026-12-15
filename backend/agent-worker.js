#!/usr/bin/env node
'use strict';
// agent-worker.js — P0 Agent 地基：独立常驻 worker 进程。
//
// ===== 为什么本进程绝不 require('./store') / 不调用 persist() =====
// store.js 是「同步全量覆写单个 data.json」：persist() 把整个 data 对象
// JSON.stringify 后 rename 覆盖文件。主服务进程与 worker 进程会各自持有
// 一份内存副本；若两者都写，就是两个写者 last-write-wins 互相覆盖，
// 必然造成真实且不可恢复的业务数据丢失（订单/客户/报价被悄无声息抹掉）。
// 因此本版采用【单写者】模式：所有持久化只发生在主服务进程
//（agent-jobs.js / routes-agentops.js）；worker 只通过 HTTP 调主服务的
// /internal/agent/* 端点完成 claim / complete / fail / heartbeat，
// 技能所需的业务数据通过只读 /internal/agent/snapshot 端点获取。
//
// 本文件只 require Node 内置模块 + 零依赖的 agent-registry.js（技能表）；
// 绝不加载 store.js / notify.js（notify 会传递加载 store.js）。
// 后续若要让 worker 直接读写，请先换成真正的外部存储（DB / 消息队列），
// 千万不要图省事回退到「worker 也 require store」——那会重新引入丢数据风险。

const http = require('http');
const https = require('https');
const os = require('os');
const { URL } = require('url');
const registry = require('./agent-registry');

// ===== 配置 =====
const API_BASE = process.env.AGENT_API_BASE || 'http://127.0.0.1:3001';
const TOKEN = process.env.AGENT_INTERNAL_TOKEN || '';
const POLL_MS = (() => {
  const n = Number(process.env.AGENT_WORKER_POLL_MS);
  return Number.isFinite(n) && n > 0 ? n : 5000;
})();
const WORKER_ID = process.env.AGENT_WORKER_ID || (os.hostname() + ':' + process.pid);

function ts() { return new Date().toISOString(); }
function log(msg) { console.log('[' + ts() + '][' + WORKER_ID + '] ' + msg); }
function logErr(msg) { console.error('[' + ts() + '][' + WORKER_ID + '] ' + msg); }

// token 缺失：fail-fast，绝不「裸奔」连一个没鉴权的主服务。
if (!TOKEN) {
  logErr('启动失败：环境变量 AGENT_INTERNAL_TOKEN 未配置。');
  logErr('该令牌是 worker 与主服务 /internal/agent/* 之间的内部鉴权凭据，主服务未配置时内部端点一律返回 503 agent_disabled。');
  logErr('请在主服务与 worker 两侧设置同名 AGENT_INTERNAL_TOKEN 后重启。进程退出。');
  process.exit(1);
}

let BASE;
try {
  BASE = new URL(API_BASE);
} catch (e) {
  logErr('启动失败：AGENT_API_BASE 不是合法 URL：' + API_BASE);
  process.exit(1);
}
const client = BASE.protocol === 'https:' ? https : http;
const BASE_PATH = BASE.pathname.replace(/\/$/, '');

/** 手写 http(s) 请求封装（Node 18 Windows 可用，不依赖全局 fetch）。 */
function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = (body === undefined || body === null) ? null : Buffer.from(JSON.stringify(body));
    const opts = {
      hostname: BASE.hostname,
      port: BASE.port || (BASE.protocol === 'https:' ? 443 : 80),
      path: BASE_PATH + path,
      method,
      headers: { 'X-Agent-Token': TOKEN, 'Content-Type': 'application/json' }
    };
    if (payload) opts.headers['Content-Length'] = payload.length;
    let req;
    try {
      req = client.request(opts, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (buf.length < 2e6) buf += c; });
        res.on('end', () => {
          let json = null;
          try { json = buf ? JSON.parse(buf) : null; } catch (e) { json = null; }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, json: json || {} });
          } else {
            const e = new Error('http_' + res.statusCode + (json && json.error ? ':' + json.error : ''));
            e.status = res.statusCode;
            e.body = buf.slice(0, 300);
            reject(e);
          }
        });
      });
    } catch (e) { reject(e); return; }
    req.setTimeout(8000, () => req.destroy(new Error('request_timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function meta() { return { pid: process.pid, host: os.hostname(), node: process.version }; }

/** 当天日期键（YYYY-MM-DD），用于自动排程的去重键。 */
function todayKey() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// ===== 心跳（空闲也保活；约每 30s 一次，避免高频写盘）=====
let lastHeartbeatAt = 0;
const HEARTBEAT_INTERVAL_MS = 30000;
async function maybeHeartbeat() {
  if (Date.now() - lastHeartbeatAt < HEARTBEAT_INTERVAL_MS) return;
  await request('POST', '/internal/agent/heartbeat', { workerId: WORKER_ID, meta: meta() });
  lastHeartbeatAt = Date.now();
}

// ===== 执行期租约续期（2026-11-25 AC-7）=====
// LEASE_MS=60s，而技能执行没有时限；此前执行期间完全不续租，超过 60s 的任务会被
// 另一个 worker 当过期租约 RECLAIM 重跑（同一任务并发执行两次）。这里在执行期间
// 每 20s 调一次 /internal/agent/renew 把 leaseUntil 顺延一个完整租约。
// 可靠性：① 定时器 unref()，不会阻止进程退出；② 无论成功/失败都在 finally 清理，
// 任务结束后不再续租；③ 续期失败只记日志，由下一次 heartbeat 重试，不打断主流程。
const LEASE_RENEW_INTERVAL_MS = 20 * 1000;
function startLeaseRenew(jobId) {
  const timer = setInterval(() => {
    request('POST', '/internal/agent/renew', { id: jobId, workerId: WORKER_ID })
      .catch(e => logErr('租约续期失败（' + jobId + '）：' + (e && e.message || e)));
  }, LEASE_RENEW_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}
function stopLeaseRenew(timer) {
  if (timer) clearInterval(timer);
}

// ===== 单个任务处理（含 complete / fail 回写；本函数不向外抛错）=====
async function writeFail(job, msg) {
  logErr('任务失败：' + job.id + '（' + job.skill + '）→ ' + msg);
  try {
    await request('POST', '/internal/agent/fail', {
      id: job.id, workerId: WORKER_ID, errMsg: String(msg).slice(0, 500)
    });
  } catch (e) {
    logErr('回写 fail 失败（主服务可能不可达），该任务会在租约到期后被重新认领：' + (e.message || e));
  }
}

async function processJob(job) {
  // 【AC-7】执行开始前启动租约续期；无论下面哪条分支结束，finally 都会停掉定时器。
  const renewTimer = startLeaseRenew(job.id);
  try {
    // 1) 取只读计数汇总（缺字段/取不到按空处理，daily.digest 缺字段按 0）
    let snapshot = {};
    try {
      const r = await request('GET', '/internal/agent/snapshot');
      snapshot = (r.json && typeof r.json === 'object') ? r.json : {};
    } catch (e) {
      log('snapshot 获取失败，按空汇总继续：' + (e.message || e));
    }
    // 2) 取技能定义并运行（纯计算）
    if (!registry.getSkill(job.skill)) { await writeFail(job, 'unknown_skill:' + job.skill); return; }
    let result;
    try {
      result = await Promise.resolve(registry.runSkill(job.skill, job.params || {}, snapshot));
    } catch (e) {
      await writeFail(job, (e && e.message) || String(e));
      return;
    }
    // 3) 回写完成（sideEffect 闸门在主服务 completeJob 内，worker 不越过）
    try {
      await request('POST', '/internal/agent/complete', { id: job.id, workerId: WORKER_ID, result });
      log('任务完成：' + job.id + '（' + job.skill + '）');
    } catch (e) {
      logErr('回写 complete 失败（主服务可能不可达），任务将在租约到期后被重新认领：' + (e.message || e));
    }
  } finally {
    // 任务已回写（或失败退出）：停止续租，避免定时器残留导致进程无法退出/对已完成任务续期。
    stopLeaseRenew(renewTimer);
  }
}

// ===== 数字员工「不间断」自动排程：周期性把只读技能塞进队列 =====
// 仅排程 registry.RECURRING 中的只读技能（sideEffect 必须为 false）；主服务侧
// enqueue 端点还会有二次闸门拦截任何 sideEffect 技能，双重保险。
const RECURRING = (registry.RECURRING && Array.isArray(registry.RECURRING)) ? registry.RECURRING : [];
const ENQUEUE_MIN_GAP_MS = 60 * 60 * 1000; // 同一技能至少 1 小时间隔兜底（主服务按日 dedupeKey 幂等）
let lastEnqueueAt = {};

async function maybeEnqueueRecurring() {
  if (!RECURRING.length) return;
  const now = Date.now();
  const day = todayKey();
  for (const skill of RECURRING) {
    if (now - (lastEnqueueAt[skill] || 0) < ENQUEUE_MIN_GAP_MS) continue;
    try {
      await request('POST', '/internal/agent/enqueue', { skill, key: day, params: {} });
      lastEnqueueAt[skill] = now;
      log('已自动排程只读任务：' + skill);
    } catch (e) {
      log('自动排程失败（' + skill + '）：' + (e.message || e));
    }
  }
}

// ===== 单飞主循环：一次只 claim 一个 job，跑完并回写完成才继续 =====
let stopping = false;
let currentTask = null;
let consecutiveFailures = 0;

async function loop() {
  log('worker 启动：api=' + API_BASE + '，poll=' + POLL_MS + 'ms');
  while (!stopping) {
    try {
      await maybeHeartbeat();
      await maybeEnqueueRecurring(); // 数字员工：每轮先尝试补排程只读任务
      const claim = await request('POST', '/internal/agent/claim', { workerId: WORKER_ID, meta: meta() });
      const job = claim.json && claim.json.job;
      if (job) {
        const task = processJob(job);
        currentTask = task;
        await task;             // 单飞：等这一个任务彻底回写完成再进入下一轮
        currentTask = null;
      } else {
        await sleep(POLL_MS);  // 空队列：等待轮询间隔
      }
      if (consecutiveFailures) { log('与主服务恢复通信'); consecutiveFailures = 0; }
    } catch (e) {
      // 连不上主服务：首次打印一次、退避重试，不崩溃、不死循环刷屏。
      consecutiveFailures++;
      const wait = Math.min(POLL_MS * Math.min(consecutiveFailures, 6), 60000);
      if (consecutiveFailures === 1) {
        logErr('无法连接主服务，进入退避重连（单轮最长 60s）：' + (e.message || e));
      }
      await sleep(wait);
    }
  }
  log('主循环已停止');
}

// ===== 优雅关闭：停止继续 claim，等待当前任务回写（最多 10 秒）=====
function setupSignals() {
  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    log('收到 ' + sig + '：停止继续认领，等待当前任务回写完成（最多 10 秒）…');
    const done = currentTask || Promise.resolve();
    const timer = setTimeout(() => {
      logErr('等待当前任务超时（10s），强制退出');
      process.exit(0);
    }, 10000);
    Promise.resolve(done).catch(() => {}).then(() => {
      clearTimeout(timer);
      log('worker 退出日志：已停止认领、当前任务已收尾，进程退出（' + sig + '）');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// 兜底：任何漏网的 Promise 拒绝只记日志，不让长驻进程被 unhandledRejection 拖垮。
process.on('unhandledRejection', (e) => {
  logErr('未处理的 Promise 拒绝（已拦截，进程继续）：' + ((e && e.message) || e));
});

setupSignals();
loop().catch((e) => {
  logErr('主循环异常终止：' + ((e && e.stack) || e));
  process.exit(1);
});
