'use strict';
// agent-audit.js — P0 Agent 地基：统一审计流水（专用审计流）。
//
// ===== 落盘分工（务必遵守，别改坏「单写者 + 一次迁移一次落盘」）=====
// · record() 只把一条流水写进内存 data.agentAudit，**绝不调用 persist()**。
//   原因：store.persist() 是「同步全量覆写整个 data.json」，一次状态变更里
//   若 agent-jobs、agent-audit 各自 persist 一次，就会变成重复全量写盘
//   （性能损耗，且两次写之间进程被杀会留下半截文件）。
//   因此落盘统一由 agent-jobs.js 在每次状态变更的【末尾调用一次 persist()】完成。
// · 若 record() 被【独立调用】（不经由 agent-jobs 的状态变更），本实现允许幂等：
//   调用方可传入稳定 id，相同 id 重复调用只返回既有记录、不重复插入；
//   此场景下的持久化由该独立调用方自行负责（本模块不越权落盘）。
// · 审计内容只存「谁 / 何时 / 把任务从什么状态改成什么状态」等元信息，
//   严禁写入订单、客户、联系人、报价等业务明细（由 agent-jobs 的调用方保证）。
const { data, newId } = require('./store');

// 流水保留上限：与 notify.js opLogs / integrations.js integrationLogs /
// routes-openapi.js apiCallLogs 的 5000 条滚动裁剪同一口径。
// 为什么必须裁：store.persist() 是「同步全量覆写整个 data.json」，审计流与
// 执行记录每次状态变更各插一条；不设上限，长期运行（数字员工每小时自动排程）
// 会让 data.json 单调膨胀，且每次写盘成本随体积线性上升。
// 裁剪只做内存 delete，落盘仍由 agent-jobs.js 在状态变更末尾统一 persist() 一次。
const FLOW_MAX = 5000;

/**
 * 按 at 升序删最旧，把集合压回 max 条以内（纯内存操作，不落盘）。
 * 导出给 agent-jobs.js 复用，保证 agentAudit 与 agentRuns 同一裁剪口径。
 * @param {object} coll 目标集合（id -> {id, at}）
 * @param {number} [max]
 */
function prune(coll, max) {
  if (!coll || typeof coll !== 'object') return;
  const cap = Number.isFinite(max) && max > 0 ? max : FLOW_MAX;
  const logs = Object.values(coll);
  if (logs.length <= cap) return;
  logs.sort((a, b) => ((a && a.at) || 0) - ((b && b.at) || 0));
  const excess = logs.length - cap;
  for (let i = 0; i < excess; i++) {
    if (logs[i] && logs[i].id) delete coll[logs[i].id];
  }
}

/**
 * 写一条审计流水（只写内存，不落盘）。
 * @param {{jobId?:string, action?:string, actor?:string, detail?:*, id?:string}} args
 * @returns {object} 该条流水
 */
function record(args) {
  const a = args || {};
  if (!data.agentAudit) data.agentAudit = {};
  const key = a.id || newId('aga');
  // 幂等：稳定 id 已存在则直接返回，不重复写、不覆盖既有时间。
  if (Object.prototype.hasOwnProperty.call(data.agentAudit, key)) return data.agentAudit[key];

  let detail = '';
  if (a.detail !== undefined && a.detail !== null) {
    try {
      detail = (typeof a.detail === 'string') ? a.detail : JSON.stringify(a.detail);
    } catch (e) {
      detail = String(a.detail);
    }
    if (detail.length > 500) detail = detail.slice(0, 500); // 防膨胀 / 防夹带大段业务数据
  }

  const entry = {
    id: key,
    jobId: a.jobId || '',
    companyId: a.companyId || '',
    action: a.action || '',
    actor: a.actor || '',
    detail,
    at: Date.now()
  };
  data.agentAudit[key] = entry;
  prune(data.agentAudit);
  return entry;
}

/**
 * 审计流水列表，按时间倒序（最新在前）。
 * @param {{jobId?:string, limit?:number}} args
 * @returns {object[]}
 */
function list(args) {
  const q = args || {};
  let lim = parseInt(q.limit, 10);
  if (!(lim >= 1)) lim = 100;
  if (lim > 500) lim = 500;

  let items = Object.values(data.agentAudit || {}).filter(Boolean);
  if (q.jobId) items = items.filter(e => e.jobId === q.jobId);
  if (q.companyId !== undefined) items = items.filter(e => (e.companyId || '') === q.companyId);
  items.sort((x, y) => (y.at || 0) - (x.at || 0));
  return items.slice(0, lim);
}

module.exports = { record, list, prune, FLOW_MAX };
