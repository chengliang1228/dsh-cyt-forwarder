// 订单状态机（site-spec 第 7.2 节）
// 集合：data.statusNodes —— id = newId('stn')；种子 6 节点 builtin（不可删，可改名/改点亮人/改前置）
const { data, persist, newId } = require('./store');
const notify = require('./notify');
const { httpError, logOp } = notify;

const ACTOR_ROLES = ['ADMIN', 'FORWARDER', 'CLIENT', 'SYSTEM'];
const KEY_RE = /^[A-Z_]{1,32}$/;

function seedNodes() {
  const now = Date.now();
  const mk = (key, cnName, enName, actorRole, prevKeys, sort) => ({
    id: newId('stn'), key, cnName, enName, actorRole, prevKeys, sort,
    enabled: true, builtin: true, createdAt: now, updatedAt: now
  });
  const list = [
    mk('CREATED', '已创建', 'Created', 'SYSTEM', [], 1),
    mk('QUOTED', '已报价', 'Quoted', 'FORWARDER', ['CREATED'], 2),
    mk('BOOKED', '已订舱', 'Booked', 'FORWARDER', ['QUOTED'], 3),
    mk('SAILED', '已离港', 'Sailed', 'ADMIN', ['BOOKED'], 4),
    mk('ARRIVED', '已到港', 'Arrived', 'FORWARDER', ['SAILED'], 5),
    mk('CLOSED', '已结单', 'Closed', 'ADMIN', ['ARRIVED'], 6)
  ];
  const out = {};
  list.forEach(n => { out[n.id] = n; });
  return out;
}

/** 启动种子：集合为空时写入 6 个节点 */
function ensureStatusNodes() {
  if (!data.statusNodes) data.statusNodes = {};
  if (Object.keys(data.statusNodes).length === 0) {
    data.statusNodes = seedNodes();
    persist();
    console.log('[seed] 已写入 6 个订单状态节点');
  }
}

function nodeByKey(key) {
  return Object.values(data.statusNodes || {}).find(n => n && n.key === key && !n.deleted) || null;
}

/** 全部节点（sort 升序） */
function allNodes() {
  return Object.values(data.statusNodes || {})
    .filter(n => n && !n.deleted)
    .sort((a, b) => (a.sort || 0) - (b.sort || 0));
}

/**
 * 收集通知变量（site-spec 第 8 节）：通用变量 + 状态中文名/英文名。
 * fromKey/toKey 可为 null（如 ORDER_CREATED 无状态维度）。
 */
function collectVars(project, fromKey, toKey, user, origin) {
  const vars = notify.baseVars(project, user, origin);
  const fromNode = fromKey ? nodeByKey(fromKey) : null;
  const toNode = toKey ? nodeByKey(toKey) : null;
  vars.statusFromCn = fromNode ? fromNode.cnName : '';
  vars.statusToCn = toNode ? toNode.cnName : '';
  vars.statusToEn = toNode ? toNode.enName : '';
  return vars;
}

/**
 * 状态流转（site-spec 7.2 + 契约 #11）：
 * node 存在 → enabled → 项目成员 → 点亮人权限（ADMIN 豁免）→ 前置校验
 * → ① 更新 statusKey/statusAt ② feed ③ 通知 ④ opLogs ⑤ broadcast。
 */
async function transition(pid, toKey, user, note, origin) {
  const node = nodeByKey(toKey);
  if (!node) throw httpError(404, 'node_not_found');
  if (!node.enabled) throw httpError(400, 'node_disabled');
  const project = data.projects[pid];
  if (!project || project.deleted) throw httpError(404, 'not found');
  if (!notify.canAccessProject(user, pid)) throw httpError(403, 'forbidden');
  if (!require('./auth').isTruePlatformAdmin(user) && user.role !== node.actorRole) throw httpError(403, 'no_permission');

  const fromKey = project.statusKey || 'CREATED';
  const prevKeys = Array.isArray(node.prevKeys) ? node.prevKeys : [];
  if (prevKeys.indexOf(fromKey) < 0) {
    // 错误消息体附缺失前置中文名列表，前端直接展示
    const missing = prevKeys.map(k => { const n = nodeByKey(k); return n ? n.cnName : k; });
    const message = missing.length
      ? '当前状态不满足流转条件，需先推进到：' + missing.join('、')
      : '该状态为初始状态，不可通过流转进入';
    throw httpError(400, 'invalid_transition', { message });
  }

  const fromNode = nodeByKey(fromKey);
  const fromCn = fromNode ? fromNode.cnName : fromKey;
  const now = Date.now();

  // ① 更新项目状态 + ② 追加 feed：三写（状态/feed/opLog）与 notify.send 可能追加的 FEED 条目
  // 统一攒在内存里，最后只落盘一次（2026-12-15 原 #12：此前分三次 persist，中途进程被杀
  // 会留下「已流转但无 feed/opLog」的不一致状态；notify.send 本身不落盘，FEED 条目一并在此落盘）。
  project.statusKey = toKey;
  project.statusAt = now;
  project.updatedAt = now;

  const noteText = note ? String(note).slice(0, 500) : '';
  const fid = newId('fdd');
  data.feed[fid] = {
    id: fid, projectId: pid, stepIndex: -1,
    text: '订单状态：' + fromCn + ' → ' + node.cnName + (noteText ? '\n' + noteText : ''),
    role: user.role, createdAt: now, deleted: false
  };

  // ③ 渲染并发送匹配的通知模板
  const vars = collectVars(project, fromKey, toKey, user, origin);
  await notify.send('STATUS_CHANGED', vars, { pid, toKey, project, user, origin });

  // ④ 操作日志
  logOp(user, {
    action: 'STATUS_CHANGE', entity: 'ORDER_STATUS', entityId: pid, projectId: pid,
    summary: '订单状态 ' + fromCn + ' → ' + node.cnName,
    detail: { from: fromKey, to: toKey, note: noteText }
  });
  persist();

  // ⑤ 广播（server.js 暴露的 global.__broadcast，与 portal-routes 同款）
  try {
    if (typeof global.__broadcast === 'function') {
      global.__broadcast(pid, { type: 'changed', entity: 'status', projectId: pid, at: now });
    }
  } catch (e) { /* 广播失败不影响主流程 */ }

  return { project, fromKey, toKey };
}

module.exports = {
  ACTOR_ROLES, KEY_RE,
  ensureStatusNodes, nodeByKey, allNodes, collectVars, transition
};
