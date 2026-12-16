'use strict';
// ai-ledger.js — 积分账户与流水（唯一写者；2026-11-30）
//
// 单写者约束与 agent-jobs.js 同构：所有对 aiCreditAccounts / aiCreditLedger / aiUsage
// 的写入与 persist() 只在主服务进程发生。账户余额 = 可用 + 已冻结（reserved）。
// 套餐赠送积分随生效套餐发放；到期降 FREE 时回收「赠送部分」，已购积分永不回收。

const { data, persist, newId } = require('./store');
const credits = require('./ai-credits');
const membership = require('./routes-membership');

function now() { return Date.now(); }
function coll(name) { if (!data[name]) data[name] = {}; return data[name]; }

/** 公司生效套餐（复用 membership 唯一权威，不在此重复判定到期逻辑） */
function planOf(companyId) {
  return membership.effectivePlan((data.companies || {})[companyId]);
}

/** 取或建积分账户；套餐变化时同步赠送积分差额。 */
function account(companyId) {
  if (!companyId) return null;
  const accounts = coll('aiCreditAccounts');
  let a = accounts[companyId];
  if (!a) {
    const grant = credits.PLAN_GRANT_CREDITS[planOf(companyId)] || 0;
    a = {
      companyId, balance: grant, reserved: 0,
      granted: grant, purchased: 0, used: 0,
      grantPlan: planOf(companyId), updatedAt: now()
    };
    accounts[companyId] = a;
    if (grant > 0) record(companyId, null, grant, 'PLAN_GRANT', { plan: a.grantPlan });
    persist();
    return a;
  }
  // 套餐变更：回收旧赠送、发新赠送（余额下限 0，不扣已购）
  const plan = planOf(companyId);
  if (plan !== a.grantPlan) {
    const oldPlan = a.grantPlan;
    const oldGrant = credits.PLAN_GRANT_CREDITS[oldPlan] || 0;
    const newGrant = credits.PLAN_GRANT_CREDITS[plan] || 0;
    const delta = newGrant - oldGrant;
    // 回收时只回收「尚未消费掉的赠送部分」：余额 − 已购余额 − 在途冻结 为正才回收。
    // 排除 reserved 是关键：AI 调用 60s 期间套餐到期，不能把本次已预扣的额度回收掉导致结算兜不住。
    const purchasedLeft = Math.max(0, a.purchased - a.used);
    const grantLeft = Math.max(0, a.balance - a.reserved - purchasedLeft);
    const cut = delta < 0 ? Math.min(-delta, grantLeft) : 0;
    if (delta > 0) a.balance += delta;               // 升级：补发差额
    else a.balance = Math.max(0, a.balance - cut);   // 降级：回收未消费赠送
    // granted 始终对齐「当前套餐赠送额」，与 PLAN_GRANT_CREDITS[grantPlan] 恒等，
    // 避免旧实现「降级后 granted 停在旧档」的口径脱节。
    a.granted = newGrant;
    a.grantPlan = plan;
    a.updatedAt = now();
    record(companyId, null, delta, 'PLAN_SYNC', { from: oldPlan, to: plan, reclaimed: cut });
    persist();
  }
  return a;
}

/** 写一条积分流水（只写内存，由调用方末尾 persist） */
function record(companyId, userId, delta, reason, detail) {
  const ledger = coll('aiCreditLedger');
  const id = newId('aic');
  ledger[id] = { id, companyId, userId: userId || '', delta, reason, at: now(), detail: detail || {} };
  // 滚动裁剪：保留 12 个月或 10 万条，先到为准
  const cutoff = now() - 365 * 24 * 3600 * 1000;
  const ids = Object.keys(ledger);
  ids.forEach(k => { const r = ledger[k]; if (r && r.at < cutoff) delete ledger[k]; });
  const over = Object.keys(ledger).length - 100000;
  if (over > 0) Object.keys(ledger).sort((x, y) => ledger[x].at - ledger[y].at).slice(0, over).forEach(k => delete ledger[k]);
  return ledger[id];
}

/** 可用积分 = 余额 − 冻结 */
function available(companyId) {
  const a = account(companyId);
  return a ? Math.max(0, a.balance - a.reserved) : 0;
}

/** 预扣：不足抛错（由调用方转成 credits_exceeded）。返回实际冻结数。 */
function reserve(companyId, amount, userId, reason) {
  const a = account(companyId);
  if (!a) return 0;
  const need = Math.max(0, Math.ceil(Number(amount) || 0));
  if (available(companyId) < need) {
    const err = new Error('积分不足'); err.code = 'credits_exceeded';
    err.available = available(companyId); err.need = need; throw err;
  }
  a.reserved += need; a.updatedAt = now();
  record(companyId, userId, 0, 'RESERVE', { amount: need, reason: reason || '' });
  persist();
  return need;
}

/** 结算：释放冻结并按真实消耗扣余额；实际 > 预扣时从余额补扣（Allowance 为 0 时截断）。 */
function settle(companyId, reservedAmount, actualCredits, usage) {
  const a = account(companyId);
  if (!a) return;
  const reservedNum = Math.max(0, Number(reservedAmount) || 0);
  const actual = Math.max(0, Math.ceil(Number(actualCredits) || 0));
  a.reserved = Math.max(0, a.reserved - reservedNum);
  a.balance = Math.max(0, a.balance - actual);
  a.used += actual; a.updatedAt = now();
  record(companyId, (usage && usage.userId) || null, -actual, 'AI_CALL', {
    reserved: reservedNum, actual, reason: (usage && usage.purpose) || '', detail: usage || {}
  });
  if (usage) {
    const usageColl = coll('aiUsage');
    const id = newId('aiu');
    usageColl[id] = Object.assign({ id, companyId, at: now() }, usage, { credits: actual });
    // 与 aiCreditLedger 同口径裁剪：保留 12 个月或 10 万条，防 data.json 无限膨胀
    const cutoff = now() - 365 * 24 * 3600 * 1000;
    const keys = Object.keys(usageColl);
    keys.forEach(k => { const r = usageColl[k]; if (r && r.at < cutoff) delete usageColl[k]; });
    const over = Object.keys(usageColl).length - 100000;
    if (over > 0) Object.keys(usageColl).sort((x, y) => usageColl[x].at - usageColl[y].at).slice(0, over).forEach(k => delete usageColl[k]);
  }
  persist();
}

/** 失败/超时：全额释放冻结 */
function release(companyId, amount, userId) {
  const a = account(companyId);
  if (!a) return;
  const n = Math.max(0, Number(amount) || 0);
  a.reserved = Math.max(0, a.reserved - n); a.updatedAt = now();
  record(companyId, userId || null, 0, 'RELEASE', { amount: n });
  persist();
}

/** 购买入账（订单支付回调调用） */
function addPurchased(companyId, amount, userId, packKey) {
  const a = account(companyId);
  if (!a) return null;
  const n = Math.max(0, Math.ceil(Number(amount) || 0));
  a.balance += n; a.purchased += n; a.updatedAt = now();
  record(companyId, userId || null, n, 'PURCHASE', { amount: n, pack: packKey || '' });
  persist();
  return a;
}

/** 用户视图（脱敏，不含内部流水明细） */
function view(companyId) {
  const a = account(companyId);
  if (!a) return { balance: 0, available: 0, granted: 0, purchased: 0, used: 0, plan: planOf(companyId) };
  return {
    balance: a.balance, available: Math.max(0, a.balance - a.reserved), reserved: a.reserved,
    granted: a.granted, purchased: a.purchased, used: a.used, plan: a.grantPlan, updatedAt: a.updatedAt
  };
}

/** 启动迁移：给所有既有公司建积分账户（幂等，只加不改） */
function ensureAiCreditMigration() {
  let changed = false;
  const accounts = coll('aiCreditAccounts');
  Object.keys(data.companies || {}).forEach(cid => {
    if (!accounts[cid]) {
      const grant = credits.PLAN_GRANT_CREDITS[planOf(cid)] || 0;
      accounts[cid] = {
        companyId: cid, balance: grant, reserved: 0,
        granted: grant, purchased: 0, used: 0,
        grantPlan: planOf(cid), updatedAt: now()
      };
      if (grant > 0) record(cid, null, grant, 'PLAN_GRANT', { plan: accounts[cid].grantPlan, migration: true });
      changed = true;
    }
  });
  if (changed) { try { persist(); } catch (e) { console.error('[ai-ledger] 迁移落盘失败:', e.message); } }
  return changed;
}

module.exports = {
  account, available, reserve, settle, release, addPurchased, view, record, planOf,
  ensureAiCreditMigration
};
