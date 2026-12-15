/**
 * ai-ops.js —— 订单「AI 自动执行」引擎
 * =====================================================================
 * 2026-12-15  ·  一人货代每天 10 票：能交给 AI 的全交给 AI，人只做判断与决策。
 *
 * 【为什么有这个模块】
 * 数字员工（digital-staff.js）是**只读**的：它能探测出「哪些单已经有回填数据、
 * 可以推进到下一步」，但绝不写业务集合（约束见 digital-staff.js:25）。
 * 真正推进要人去订单页逐票点 —— 10 票 × 10 步就是上百次点击，这正是本模块要消掉的。
 *
 * 【边界：只做站内、有护栏、可回滚的动作】
 *   ✅ 本模块自动做
 *      · 把「当前第一个未完成、且已有回填数据」的主轴步骤推进到 DONE
 *        —— 与 /api/projects/batch 的 advanceStep **完全同一条护栏**（见 hasStepData）
 *      · 每次推进写 opLog 审计 + 订单 feed 流水，前端可查、可撤销
 *   ❌ 本模块绝不做（保持在人或既有闸门手里）
 *      · 对外动作（邮件 / 发布 / 函件）→ 仍走 agent-jobs 的 WAIT_APPROVAL 审批闸
 *      · 人工事实层（查验闭环 / 甩柜 / 改单）→ routes-step-events.js，事实不可改
 *      · 删除订单、状态机 transition、任何跨公司数据
 *
 * 【跨租户】companyOfRow 口径与 digital-staff.js 一致：显式字段优先、项目反查兜底；
 * 归属明确且属于别家的一律剔除，解析不出归属的老数据保持可见（单租户主力场景不误清空）。
 */
'use strict';

const { data, persist, newId } = require('./store');
const { logOp, httpError } = require('./notify');
const quoteGen = require('./quote-gen');

// 主轴 10 步的归属角色（与 server.js:80 的 WORKFLOW 同口径；
// server.js 不导出 WORKFLOW，故此处按 key 复述，改动需两处同步）
const STEP_ROLE = {
  intake: 'CLIENT', quote: 'CLIENT', shipping_order: 'CLIENT',
  review: 'ADMIN', booking: 'ADMIN', dispatch: 'FLEET',
  pickup_load: 'FLEET', customs: 'CUSTOMS', arrive: 'FLEET', load_bl: 'ADMIN'
};
// 外部角色：这一步的球在别人手上，人不用管（「等外部回传」）
const EXTERNAL_ROLE = new Set(['CLIENT', 'FLEET', 'CUSTOMS']);

const DAY = 24 * 3600 * 1000;
const MAX_ADVANCE_PER_RUN = 50;      // 单次执行上限，防止一次跑穿全库

// ---------- 只读助手（跨租户口径与 digital-staff.js 一致） ----------
let RUN_COMPANY = '';

function companyOfRow(x) {
  if (!x || typeof x !== 'object') return '';
  if (x.companyId) return String(x.companyId);
  const userCo = id => { const u = id && data.users && data.users[id]; return u ? String(u.companyId || '') : ''; };
  if (x.ownerId) { const co = userCo(x.ownerId); if (co) return co; }
  if (x.projectId) {
    const p = data.projects && data.projects[x.projectId];
    if (p) { const co = userCo(p.ownerId); if (co) return co; }
  }
  if (x.createdBy) { const co = userCo(x.createdBy); if (co) return co; }
  return '';
}

function liveRows(coll) {
  const c = data[coll];
  if (!c || typeof c !== 'object') return [];
  const cid = RUN_COMPANY;
  return Object.values(c).filter(x => {
    if (!x || typeof x !== 'object' || x.deleted) return false;
    if (!cid) return true;
    const own = companyOfRow(x);
    return !own || own === cid;
  });
}

function str(v, n) { return (typeof v === 'string' && v) ? v.slice(0, n || 200) : ''; }

/**
 * 步骤是否已有回填数据 —— **唯一护栏，与 /api/projects/batch advanceStep 逐字同口径**
 * （routes-integration.js:322-329）。改动这里必须同步那边，否则会出现
 * 「页面上能推进、AI 不能推进」或反之的自相矛盾。
 */
function hasStepData(s) {
  return !!(
    (s.fieldsJson && s.fieldsJson !== '{}' && s.fieldsJson !== '[]') ||
    (s.note && String(s.note).trim()) ||
    s.generatedDoc ||
    (s.attachmentsJson && s.attachmentsJson !== '[]')
  );
}

/** 该项目的主轴步骤（升序） */
function projectSteps(pid) {
  return Object.values(data.steps || {})
    .filter(s => s && s.projectId === pid && !s.deleted)
    .sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0));
}

/** 是否已结案（CLOSED/软删的订单不参与自动推进） */
function isClosed(p) {
  return /(CLOSED|CANCEL|ARCHIV)/i.test(String(p.statusKey || p.status || ''));
}

// ====================================================================
// 一、分析：把在途订单分成三类（人只看第二类）
// ====================================================================

/**
 * 生成「AI 自动执行计划」—— 纯只读，不写库。
 *
 * @param {string} companyId 为空 = 单租户全库；非空 = 只看本公司
 * @returns {{
 *   generatedAt:number, counts:{autoReady:number,needsYou:number,waiting:number,allDone:number,total:number},
 *   autoReady:Array, needsYou:Array, waiting:Array, allDone:Array, tips:Array
 * }}
 *
 * 分类口径（按「当前第一个未完成步骤」的归属角色 + 是否有数据）：
 *   autoReady  有回填数据          → AI 直接推进，人不用管
 *   needsYou   无数据且是我方(ADMIN) → 球在你手上，必须你来填
 *   waiting    无数据且是外部角色    → 等客户/车队/报关行回传，人不用管
 *   allDone    已无未完成步骤
 */
function buildPlan(companyId) {
  RUN_COMPANY = String(companyId || '');
  let rows;
  try {
    rows = [];
    const projects = liveRows('projects');
    const byProject = {};
    liveRows('steps').forEach(s => {
      if (!byProject[s.projectId]) byProject[s.projectId] = [];
      byProject[s.projectId].push(s);
    });

    projects.forEach(p => {
      if (isClosed(p)) return;
      const steps = (byProject[p.id] || []).slice()
        .sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0));
      const cur = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
      const ownerName = (data.users && data.users[p.ownerId] && data.users[p.ownerId].name) || '';
      const base = {
        projectId: p.id,
        name: str(p.name || p.id, 60),
        orderNo: str(p.orderNo || '', 40),
        customer: str(p.customerName || '', 40),
        owner: str(ownerName, 20),
        updatedAt: p.updatedAt || p.createdAt || 0
      };

      if (!cur) {
        rows.push(Object.assign(base, { bucket: 'allDone', stepKey: '', stepTitle: '', stepIndex: -1 }));
        return;
      }
      const role = STEP_ROLE[cur.key] || 'ADMIN';
      const item = Object.assign(base, {
        stepKey: String(cur.key || ''),
        stepTitle: str(cur.title || cur.key || '', 60),
        stepIndex: Number(cur.stepIndex || 0),
        stepId: cur.id,
        role,
        hasData: hasStepData(cur)
      });
      if (item.hasData) item.bucket = 'autoReady';
      else if (EXTERNAL_ROLE.has(role)) item.bucket = 'waiting';
      else item.bucket = 'needsYou';
      rows.push(item);
    });
  } finally { RUN_COMPANY = ''; }

  const plan = {
    generatedAt: Date.now(),
    counts: { autoReady: 0, needsYou: 0, waiting: 0, allDone: 0, total: rows.length },
    autoReady: [], needsYou: [], waiting: [], allDone: [], tips: []
  };
  rows.forEach(r => {
    plan.counts[r.bucket]++;
    plan[r.bucket].push(r);
  });
  // 按最近更新在前，越久没动的越该先看
  const byRecent = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
  plan.autoReady.sort(byRecent);
  plan.needsYou.sort(byRecent);
  plan.waiting.sort(byRecent);
  plan.allDone.sort(byRecent);
  // 截断，避免一次回包过大（明细页可再分页拉取）
  plan.autoReady = plan.autoReady.slice(0, 100);
  plan.needsYou = plan.needsYou.slice(0, 100);
  plan.waiting = plan.waiting.slice(0, 100);

  const c = plan.counts;
  if (c.autoReady) plan.tips.push(c.autoReady + ' 票当前步骤已回填数据，可自动推进');
  if (c.needsYou) plan.tips.push(c.needsYou + ' 票轮到你处理（缺回填数据）');
  if (c.waiting) plan.tips.push(c.waiting + ' 票在等外部回传，不用管');
  if (!c.total) plan.tips.push('暂无在途订单');
  else if (!c.autoReady && !c.needsYou && !c.waiting) plan.tips.push('所有订单主轴步骤均已完成');
  return plan;
}

// ====================================================================
// 二、执行：推进有数据的步骤（站内写 · 有审计 · 可撤销）
// ====================================================================

/**
 * 自动推进所有「有回填数据」的主轴步骤。
 *
 * @param {object} opts
 * @param {string}   [opts.companyId] 跨租户过滤
 * @param {object}   opts.user        写 opLog 用（系统执行时传 {id:'ai-ops',name:'AI 自动执行',role:'SYSTEM'}）
 * @param {number}   [opts.limit]     单次上限，默认 50
 * @param {string[]} [opts.projectIds] 只推进指定订单（显式点按钮时用）
 * @param {boolean}  [opts.dryRun]    只算不写
 * @returns {{ok:number, advanced:Array, skipped:Array, errors:Array}}
 */

/**
 * AI 自动报价（2026-12-15）：报价步（key==="quote"）已填运单数据、当前零费用行时，
 * 按与人工端点完全相同的口径生成报价（quote-gen.js），生成后本步自然获得费用行，
 * 同一轮即可由 hasStepData 判定并推进。护栏：只在零非删费用行时生成（onlyEmpty），
 * 绝不覆盖人已编辑过的报价；询价权威分支同样安全——询价已有报价单则只同步不重算。
 */
async function autoQuote(opts) {
  const o = opts || {};
  const dryRun = o.dryRun === true;
  const only = Array.isArray(o.projectIds) && o.projectIds.length ? new Set(o.projectIds) : null;
  const out = { ok: 0, quoted: [], skipped: [], errors: [] };

  const plan = buildPlan(o.companyId || '');
  // 报价步角色为 CLIENT（外部），无数据时归入 waiting 而非 needsYou；
  // 出报价是站内计算不是等外部回传，故两桶一起扫（shipment + 零费用行护栏在下方复核）。
  let candidates = plan.needsYou.concat(plan.waiting).filter(it => it.stepKey === 'quote');
  if (only) candidates = candidates.filter(it => only.has(it.projectId));

  for (const t of candidates) {
    try {
      const p = data.projects && data.projects[t.projectId];
      if (!p || p.deleted || isClosed(p)) { out.skipped.push({ projectId: t.projectId, reason: 'project_closed' }); continue; }
      if (dryRun) { out.quoted.push({ projectId: t.projectId, dryRun: true }); out.ok++; continue; }
      const steps = projectSteps(t.projectId);
      const first = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
      if (!first || first.key !== 'quote') { out.skipped.push({ projectId: t.projectId, reason: 'not_quote_step' }); continue; }
      if (!data.shipments || !data.shipments[t.projectId]) { out.skipped.push({ projectId: t.projectId, reason: 'no_shipment' }); continue; }
      const existing = Object.values(data.quotes || {}).filter(q => !q.deleted && q.projectId === t.projectId).length;
      if (existing > 0) { out.skipped.push({ projectId: t.projectId, reason: 'quotes_exist' }); continue; }
      const r = await quoteGen.generateQuoteForProject(t.projectId, { onlyEmpty: true });
      if (!r.saved) { out.skipped.push({ projectId: t.projectId, reason: r.reason || 'quote_skipped' }); continue; }
      // 生成成功后给报价步留痕（仅当步骤本身还没回填），使同轮 hasStepData 能判定并推进
      try {
        const qs = first;
        const cur = qs.fieldsJson;
        if (!cur || cur === '{}' || cur === '[]') {
          qs.fieldsJson = JSON.stringify({ autoQuote: (r.items || []).length, provider: r.provider || '' });
          qs.updatedAt = Date.now();
        }
      } catch (e) { /* 留痕失败不回滚已生成报价 */ }
      out.quoted.push({ projectId: t.projectId, provider: r.provider, items: (r.items || []).length });
      out.ok++;
    } catch (e) {
      out.errors.push({ projectId: t.projectId, error: String((e && e.message) || e) });
    }
  }
  return out;
}
async function autoAdvance(opts) {
  const o = opts || {};
  const limit = Math.max(1, Math.min(Number(o.limit) || MAX_ADVANCE_PER_RUN, MAX_ADVANCE_PER_RUN));
  const only = Array.isArray(o.projectIds) && o.projectIds.length ? new Set(o.projectIds) : null;
  const dryRun = o.dryRun === true;
  const out = { ok: 0, advanced: [], skipped: [], errors: [] };

  const plan = buildPlan(o.companyId || '');
  // 2026-12-15：先让待报价单自动出报价（报价步获得数据后即可在下一次 plan 里一口气推进）
  if (!dryRun) {
    try {
      const q = await autoQuote({ companyId: o.companyId || '', user: o.user, projectIds: o.projectIds });
      out.quoted = q.quoted;
      if (q.ok) console.log('[ai-ops] 自动生成报价 ' + q.ok + ' 票');
      if (q.errors && q.errors.length) out.errors.push.apply(out.errors, q.errors);
    } catch (e) { out.errors.push({ error: 'auto_quote_failed: ' + ((e && e.message) || e) }); }
  } else {
    try {
      const q = await autoQuote({ companyId: o.companyId || '', user: o.user, projectIds: o.projectIds, dryRun: true });
      out.quoted = q.quoted;
    } catch (e) { /* dryRun 预览失败不阻塞 */ }
  }

  // 自动报价后重算计划，把新出报价的单最后一并推进
  const plan2 = buildPlan(o.companyId || '');
  const targets = plan2.autoReady.slice(0, limit);
  let budget = limit;   // 单次执行的总步数预算（跨票共享）

  targets.forEach(t => {
    try {
      if (only && !only.has(t.projectId)) { out.skipped.push({ projectId: t.projectId, reason: 'not_selected' }); return; }
      const cur = data.steps && data.steps[t.stepId];
      if (!cur || cur.deleted) { out.skipped.push({ projectId: t.projectId, reason: 'step_gone' }); return; }
      // 执行前复核护栏（数据可能在分析与执行之间被改掉）
      if (!hasStepData(cur)) { out.skipped.push({ projectId: t.projectId, reason: 'step_no_data', step: t.stepTitle }); return; }
      // 只认「仍是当前第一个未完成步骤」，避免跳步或重复推进
      let steps = projectSteps(t.projectId);
      const first = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
      if (!first || first.id !== cur.id) { out.skipped.push({ projectId: t.projectId, reason: 'not_current_step' }); return; }

      // 2026-12-15：一次执行内允许同一票**连续**推进多步。
      // 原先每票每轮只推一步（5 分钟一轮），人把 0/1/2 步都填完要等 15 分钟才走完；
      // 现在只要下一步也已回填数据就继续推，直到碰到没数据的步骤（球交回给人）或预算用尽。
      // done 同时服务 dryRun（虚拟推进，同样能报出真实步数）。
      const done = new Set();
      let curStep = first;
      let hops = 0;

      while (budget > 0 && hops++ < 20) {
        const before = String(curStep.status || '');
        const now = Date.now();
        const stepTitle = curStep.title || curStep.key || '';

        if (dryRun) {
          done.add(curStep.id);
          out.advanced.push({ projectId: t.projectId, step: stepTitle, before, dryRun: true });
          budget--;
        } else {
          curStep.status = 'DONE';
          curStep.updatedAt = now;
          done.add(curStep.id);
          const nextStep = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');

          // 审计：记录改前状态，供撤销还原
          logOp(o.user || null, {
            action: 'UPDATE', entity: 'STEP', entityId: curStep.id, projectId: t.projectId,
            summary: 'AI 自动推进：' + t.name + ' / ' + stepTitle + '（' + (before || '空') + '→DONE）'
              + (nextStep ? '；下一步：' + (nextStep.title || nextStep.key || '') : '；全部步骤完成'),
            detail: { by: 'ai-ops', before: before || 'TODO', stepIndex: curStep.stepIndex, key: curStep.key, at: now }
          });

          // 订单时间线可见，避免「不知道谁动的」——字段与 server.js:1233 的 feed 契约一致
          try {
            if (!data.feed) data.feed = {};
            const fid = newId('fdd');
            data.feed[fid] = {
              id: fid, projectId: t.projectId,
              stepIndex: Number(curStep.stepIndex || 0),
              text: '✅ AI 自动推进「' + stepTitle + '」' + (nextStep ? '，进入「' + (nextStep.title || nextStep.key || '') + '」' : '（全部步骤完成）'),
              role: 'SYSTEM',
              createdAt: now
            };
          } catch (e) { /* 流水写失败不影响推进 */ }

          try { global.__broadcast && global.__broadcast(t.projectId, { type: 'changed', projectId: t.projectId, entity: 'step', id: curStep.id, at: now }); } catch (e) { /* ignore */ }

          out.advanced.push({ projectId: t.projectId, step: stepTitle, before, next: nextStep ? (nextStep.title || nextStep.key || '') : '' });
          out.ok++;
          budget--;
        }

        // 下一步也已回填数据 → 继续；否则停在这里，球交回给人
        steps = projectSteps(t.projectId);
        const nxt = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE' && !done.has(s.id));
        if (!nxt || !hasStepData(nxt)) break;
        curStep = nxt;
      }
    } catch (e) {
      out.errors.push({ projectId: t.projectId, error: String((e && e.message) || e) });
    }
  });

  if (!dryRun && out.ok) { try { persist(); } catch (e) { out.errors.push({ error: 'persist_failed: ' + e.message }); } }
  return out;
}

/**
 * 撤销一次自动推进（把步骤改回推进前的状态）。
 * 由 opLog/detail 里的 before 还原；找不到记录时退回 TODO。
 */
function undoAdvance(user, stepId) {
  const step = data.steps && data.steps[stepId];
  if (!step || step.deleted) throw httpError(404, 'step_not_found');
  if (String(step.status || '').toUpperCase() !== 'DONE') throw httpError(400, 'step_not_done');

  // 找最近一次由 ai-ops 做的推进记录，取 before
  let before = 'TODO';
  const logs = Object.values(data.opLogs || {})
    .filter(l => l.entity === 'STEP' && l.entityId === stepId && /AI 自动推进/.test(String(l.summary || '')))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  if (logs[0] && logs[0].detail) {
    try { const d = JSON.parse(logs[0].detail); if (d && d.before) before = d.before; } catch (e) { /* keep TODO */ }
  }
  const now = Date.now();
  step.status = before;
  step.updatedAt = now;
  logOp(user || null, {
    action: 'UPDATE', entity: 'STEP', entityId: stepId, projectId: step.projectId,
    summary: '撤销 AI 自动推进：' + (step.title || step.key || '') + '（DONE→' + before + '）',
    detail: { by: 'ai-ops-undo' }
  });
  try { global.__broadcast && global.__broadcast(step.projectId, { type: 'changed', projectId: step.projectId, entity: 'step', id: stepId, at: now }); } catch (e) { /* ignore */ }
  persist();
  return { ok: true, status: before };
}

// ====================================================================
// 三、自动档：定时扫描（可关）
// ====================================================================

let autoTimer = null;
let autoRunning = false;
let lastAutoRun = { at: 0, advanced: 0, error: '' };

/**
 * 启动自动执行引擎。
 * - AI_OPS_AUTO=0 关闭（默认开）
 * - AI_OPS_AUTO_INTERVAL 分钟，默认 5
 * 与 agent-worker / dailyBrief 同款 timer 风格：跑完再排下一轮，不叠加。
 */
function startAutoEngine() {
  // 测试环境一律不启动（防定时器在测试进程里写库；测试直接 require('./ai-ops') 不会走到这里）
  if (String(process.env.AI_OPS_AUTO || '').toLowerCase() === '0' || process.env.NODE_ENV === 'test') {
    console.log('[ai-ops] 自动执行未启动（AI_OPS_AUTO=0 或测试环境；仍可手动点「一键执行」）');
    return null;
  }
  const minutes = Math.max(1, Number(process.env.AI_OPS_AUTO_INTERVAL) || 5);
  const tick = async () => {
    if (autoRunning) return;
    autoRunning = true;
    try {
      const r = await autoAdvance({ user: { id: 'ai-ops', name: 'AI 自动执行', role: 'SYSTEM' } });
      lastAutoRun = { at: Date.now(), advanced: r.ok, error: r.errors.length ? r.errors[0].error : '' };
      if (r.ok) console.log('[ai-ops] 自动推进 ' + r.ok + ' 步');
    } catch (e) {
      lastAutoRun = { at: Date.now(), advanced: 0, error: String((e && e.message) || e) };
      console.warn('[ai-ops] 自动执行失败（不影响服务）:', lastAutoRun.error);
    } finally { autoRunning = false; }
  };
  // 启动后先等一小段，避免与服务初始化抢锁
  autoTimer = setTimeout(() => { tick(); autoTimer = setInterval(tick, minutes * 60 * 1000); if (autoTimer.unref) autoTimer.unref(); }, 20 * 1000);
  if (autoTimer.unref) autoTimer.unref();
  console.log('[ai-ops] 自动执行引擎已启动：每 ' + minutes + ' 分钟扫描一次（AI_OPS_AUTO=0 可关）');
  return autoTimer;
}

function stopAutoEngine() { if (autoTimer) { clearTimeout(autoTimer); clearInterval(autoTimer); autoTimer = null; } }

function autoStatus() {
  return { enabled: !!autoTimer, lastRun: lastAutoRun, intervalMin: Math.max(1, Number(process.env.AI_OPS_AUTO_INTERVAL) || 5) };
}

module.exports = {
  buildPlan, autoAdvance, autoQuote, undoAdvance,
  startAutoEngine, stopAutoEngine, autoStatus,
  hasStepData, STEP_ROLE, MAX_ADVANCE_PER_RUN
};
