'use strict';
// routes-prospect.js — 客户开发：活动 / 线索 / 话术模板 / Agent 生成（2026-11-30）
const { data, persist, newId } = require('./store');
const { authUser } = require('./auth');
const platforms = require('./social-platforms');
const connectors = require('./connectors');
const prompts = require('./ai-prompts');
const aiClient = require('./ai-client');
const credits = require('./ai-credits');
const agentJobs = require('./agent-jobs');
const registry = require('./agent-registry'); // 零依赖：仅用 runSkill 产出 action plan，不写库/不发消息

const SAFE_MESSAGE_CODES = new Set([
  'invalid_name', 'invalid_persona', 'invalid_platform', 'invalid_body',
  'budget_exceeded', 'not_found', 'forbidden', 'company_required', 'credits_exceeded',
  'no_leads', 'not_connected_email'
]);
function fail(res, e) {
  const code = (e && e.code) || 'bad_request';
  res.status((e && e.status) || 400).json({
    error: code,
    message: SAFE_MESSAGE_CODES.has(code) ? (e && e.message) : undefined
  });
}
function cid(req) { return (req.user && req.user.companyId) || ''; }
function coll(name) { if (!data[name]) data[name] = {}; return data[name]; }

/** 活动积分预算闸门：预算 > 0 时，已用量 + 本次预估不得超过预算。
 *  预算是真实上限而非装饰——Agent 反复生成不能无声烧穿。 */
function assertBudget(req, campaignId, needCredits) {
  if (!campaignId) return null;
  const campaign = coll('prospectCampaigns')[campaignId];
  if (!campaign || campaign.companyId !== cid(req)) {
    throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  }
  const budget = Number(campaign.creditBudget) || 0;
  if (budget > 0) {
    const used = Object.values(data.aiUsage || {})
      .filter(u => u && u.companyId === cid(req) && u.jobId === campaignId)
      .reduce((s, u) => s + (Number(u.credits) || 0), 0);
    if (used + needCredits > budget) {
      const e = new Error('活动积分预算已用完');
      e.code = 'budget_exceeded'; e.status = 402;
      throw e;
    }
  }
  return campaign;
}

/** 从模型输出里稳健地取出 JSON（可能被 ```json 包裹或前后带说明文字） */
function extractJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  try { return JSON.parse(s); } catch (_) { return null; }
}

// 反幻觉铁律已迁入 ai-prompts.js 的 TASK_STATIC.prospect_parse（静态前缀，逐字冻结）。

// ===== 逐条开发信（邮件触达）辅助 =====
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// 同一线索 7 天内不重复触达（频控 = 合规硬要求，也避免打扰同一收件人）。
const OUTREACH_COOLDOWN_MS = 7 * 24 * 3600 * 1000;
function ymdStr(ms) {
  const d = new Date(ms); const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
/** 本公司展示名（用于合规页脚），取不到回退空串——绝不编造公司名。 */
function companyNameOf(companyId) {
  const c = data.companies && data.companies[companyId];
  return (c && (c.name || c.companyName)) || '';
}
/** 从 prospect_draft 三段（检索式/首触/跟进）里取「首触」正文，兜底取全文非空行。 */
function pickFirstTouch(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const m = t.match(/首触[：:]\s*([\s\S]*?)(?=(跟进|检索式)[：:]|$)/);
  if (m && m[1] && m[1].trim()) return m[1].trim().slice(0, 800);
  return t.slice(0, 800);
}
/** 合规页脚：主体名称 + 退订指引（广告法/PIPL 要求商业邮件可退订、可识别发件主体）。 */
function outreachFooter(req, campaign) {
  const who = companyNameOf(cid(req));
  const line = who ? '本邮件由 ' + who + ' 发送。' : '';
  const ref = campaign && campaign.id ? ('（活动 ' + campaign.id + '）') : '';
  return '——\n' + line + '如您不希望再收到此类业务邮件，回复「退订」我们将不再发送' + ref;
}

module.exports = function register(app) {
  // 内置平台清单（前端只读展示 tier 与能力）
  app.get('/api/prospect/platforms', authUser, (req, res) => {
    res.json({ platforms: platforms.PLATFORMS, tierLabel: platforms.TIER_LABEL });
  });

  // 统一连接器视图（社媒获客 + 交易平台）：前端卡片网格与「一键全部打开」的数据源。
  // 逐字段白名单输出——connectors.js 已脱敏（无内部字段），这里仍只挑展示字段，防御未来加字段外泄。
  app.get('/api/prospect/connectors', authUser, (req, res) => {
    try {
      const rows = connectors.listConnectors().map(c => ({
        key: c.key, name: c.name, desc: c.desc,
        group: c.group, groupLabel: c.groupLabel, kind: c.kind,
        status: c.status, statusLabel: c.statusLabel,
        url: c.url, tier: c.tier
      }));
      res.json({ connectors: rows, groups: connectors.listGroups() });
    } catch (e) { fail(res, e); }
  });

  // ---------- 活动 ----------
  app.get('/api/prospect/campaigns', authUser, (req, res) => {
    try {
      // 每个活动已用积分在服务端按全量 usage 汇总：前端只有最近 200 条，
      // 自己算会少算，与预算校验（也用全量）对不上，用户就会觉得「明明没超预算却被拦」。
      const usedByJob = {};
      Object.values(data.aiUsage || {}).forEach(u => {
        if (!u || u.companyId !== cid(req) || !u.jobId) return;
        usedByJob[u.jobId] = (usedByJob[u.jobId] || 0) + (Number(u.credits) || 0);
      });
      const rows = Object.values(coll('prospectCampaigns'))
        .filter(c => c && c.companyId === cid(req) && !c.deleted)
        .sort((a, b) => b.createdAt - a.createdAt)
        // 列表不带方案全文（单条最多 8KB，一屏十几条就把响应撑大），只给 hasPlan 标记
        .map(c => Object.assign({}, c, {
          plan: undefined, hasPlan: !!c.plan, usedCredits: usedByJob[c.id] || 0
        }));
      res.json({ rows });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/prospect/campaigns/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectCampaigns')[req.params.id];
      if (!row || row.companyId !== cid(req) || row.deleted) {
        throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      }
      res.json({ campaign: row });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/prospect/campaigns', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || '').trim();
      if (!name) throw Object.assign(new Error('活动名称必填'), { code: 'invalid_name' });
      const id = newId('pc');
      const now = Date.now();
      const row = {
        id, companyId: cid(req), ownerId: req.user.id, name,
        persona: String(b.persona || '').trim(),           // 目标画像：国家/港口/品类/规模
        platforms: Array.isArray(b.platforms) ? b.platforms.slice(0, 20) : [],
        creditBudget: Math.max(0, Number(b.creditBudget) || 0),
        status: 'DRAFT', createdAt: now, updatedAt: now, deleted: false
      };
      coll('prospectCampaigns')[id] = row;
      persist();
      res.json({ ok: true, campaign: row });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/prospect/campaigns/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectCampaigns')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      const b = req.body || {};
      if (b.name !== undefined) row.name = String(b.name).trim() || row.name;
      if (b.persona !== undefined) row.persona = String(b.persona).trim();
      if (b.platforms !== undefined) row.platforms = Array.isArray(b.platforms) ? b.platforms.slice(0, 20) : [];
      if (b.creditBudget !== undefined) row.creditBudget = Math.max(0, Number(b.creditBudget) || 0);
      if (b.status !== undefined) row.status = String(b.status).toUpperCase();
      if (b.plan !== undefined) row.plan = String(b.plan || '').slice(0, 8000);
      row.updatedAt = Date.now();
      persist();
      res.json({ ok: true, campaign: row });
    } catch (e) { fail(res, e); }
  });

  // 软删除：保留线索与用量留痕，列表不再展示
  app.delete('/api/prospect/campaigns/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectCampaigns')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      row.deleted = true; row.updatedAt = Date.now();
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 线索 ----------
  app.get('/api/prospect/leads', authUser, (req, res) => {
    try {
      const campaignId = String(req.query.campaignId || '').trim();
      const rows = Object.values(coll('prospectLeads'))
        .filter(l => l && l.companyId === cid(req) && !l.deleted && (!campaignId || l.campaignId === campaignId))
        .sort((a, b) => (b.score || 0) - (a.score || 0));
      res.json({ rows });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/prospect/leads', authUser, (req, res) => {
    try {
      const b = req.body || {};
      // 线索可能只有公司名、也可能只有联系人，任一非空即可
      const name = String(b.name || '').trim();
      const company = String(b.company || '').trim();
      if (!name && !company) throw Object.assign(new Error('公司或联系人必填'), { code: 'invalid_name' });
      const id = newId('pl'), now = Date.now();
      const rawEmail = String(b.email || '').trim();
      const row = {
        id, companyId: cid(req), campaignId: String(b.campaignId || '').trim(),
        name, company, country: String(b.country || '').trim(),
        phone: String(b.phone || '').trim(),
        // 邮箱仅由用户自行录入（名片/留资/自建名单），AI 不抓取——这是合规自动发信的前提
        email: EMAIL_RE.test(rawEmail) ? rawEmail.slice(0, 200) : '',
        platform: (function () {
          const k = String(b.platform || '').trim();
          return platforms.byKey(k) ? k : '';   // 非法平台归一为空，避免转客户时出现 undefined
        })(),
        score: Math.max(0, Math.min(100, Number(b.score) || 0)),
        status: 'NEW', note: String(b.note || '').trim().slice(0, 500),
        evidence: [], createdAt: now, updatedAt: now, deleted: false
      };
      coll('prospectLeads')[id] = row;
      persist();
      res.json({ ok: true, lead: row });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/prospect/leads/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectLeads')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      const b = req.body || {};
      if (b.status !== undefined) row.status = String(b.status).toUpperCase();
      if (b.note !== undefined) row.note = String(b.note).trim();
      if (b.email !== undefined) {
        const e2 = String(b.email).trim();
        if (e2 && !EMAIL_RE.test(e2)) throw Object.assign(new Error('邮箱格式不正确'), { code: 'invalid_body' });
        row.email = e2.slice(0, 200);
      }
      if (b.phone !== undefined) row.phone = String(b.phone).trim().slice(0, 50);
      row.updatedAt = Date.now();
      persist();
      res.json({ ok: true, lead: row });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/prospect/leads/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectLeads')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      row.deleted = true; row.updatedAt = Date.now();
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 一键转客户（写 contacts，category=CLIENT）
  app.post('/api/prospect/leads/:id/convert', authUser, (req, res) => {
    try {
      const lead = coll('prospectLeads')[req.params.id];
      if (!lead || lead.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      // 幂等：已转过客户直接返回原 contact，重复点击/网络重试不会在客户管理里造出重复联系人。
      // 仅当指向的 contact 仍存在时复用；老数据若 status=CONVERTED 但 contactId 失效，走新建补齐。
      if (lead.status === 'CONVERTED' && lead.contactId && coll('contacts')[lead.contactId]) {
        return res.json({ ok: true, contact: coll('contacts')[lead.contactId], lead, deduped: true });
      }
      const id = newId('ct');
      const now = Date.now();
      const contact = {
        id, ownerId: req.user.id, companyId: cid(req),
        category: 'CLIENT', name: lead.name || lead.company || '', company: lead.company || lead.name || '',
        phone: lead.phone || '', wechat: '', address: lead.country || '',
        note: '来自客户开发·' + ((platforms.byKey(lead.platform) || {}).name || lead.platform || '未知平台') + '（线索 ' + lead.id + '）',
        source: 'PROSPECT', sourceRef: lead.id,
        createdAt: now, updatedAt: now, deleted: false
      };
      coll('contacts')[id] = contact;
      lead.status = 'CONVERTED'; lead.contactId = id; lead.updatedAt = now;
      persist();
      res.json({ ok: true, contact, lead });
    } catch (e) { fail(res, e); }
  });

  // ---------- 话术模板 ----------
  app.get('/api/prospect/templates', authUser, (req, res) => {
    try {
      const rows = Object.values(coll('prospectTemplates'))
        .filter(t => t && t.companyId === cid(req) && !t.deleted)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      res.json({ rows });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/prospect/templates', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const bodyText = String(b.body || '').trim();
      if (!bodyText) throw Object.assign(new Error('话术内容必填'), { code: 'invalid_body' });
      const id = newId('pt'), now = Date.now();
      const row = {
        id, companyId: cid(req), lang: String(b.lang || 'ZH').toUpperCase(),
        body: bodyText, variables: Array.isArray(b.variables) ? b.variables : [],
        createdAt: now, updatedAt: now, deleted: false
      };
      coll('prospectTemplates')[id] = row;
      persist();
      res.json({ ok: true, template: row });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/prospect/templates/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectTemplates')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      const b = req.body || {};
      if (b.body !== undefined) {
        const bodyText = String(b.body).trim();
        if (!bodyText) throw Object.assign(new Error('话术内容必填'), { code: 'invalid_body' });
        row.body = bodyText;
      }
      if (b.lang !== undefined) row.lang = String(b.lang).toUpperCase();
      row.updatedAt = Date.now();
      persist();
      res.json({ ok: true, template: row });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/prospect/templates/:id', authUser, (req, res) => {
    try {
      const row = coll('prospectTemplates')[req.params.id];
      if (!row || row.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      row.deleted = true; row.updatedAt = Date.now();
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- Agent 生成话术 / 线索评分（按真实 usage 扣积分）----------
  app.post('/api/prospect/draft', authUser, async (req, res) => {
    try {
      const b = req.body || {};
      const persona = String(b.persona || '').trim().slice(0, 2000);   // 限长：防超长输入突破预扣上限
      const platform = String(b.platform || '').trim();
      const p = platforms.byKey(platform);
      if (!persona) throw Object.assign(new Error('请填写目标画像'), { code: 'invalid_persona' });
      if (!p) throw Object.assign(new Error('未知平台'), { code: 'invalid_platform' });
      const campaignId = String(b.campaignId || '').trim();
      assertBudget(req, campaignId, credits.fixedPeak('prospect_draft'));
      // 静态规则（角色/铁律/格式）在 system 与 user 引导语，逐字稳定可命中缓存；
      // 本次画像与渠道放 user 末尾——改这里不会让前面的长前缀失效。
      const prompt = prompts.build('prospect_draft', '目标客户画像：' + persona + '\n渠道：' + p.name);
      const out = await aiClient.chat(prompt, {
        user: req.user, companyId: cid(req), purpose: 'prospect_draft', jobId: campaignId,
        model: 'deepseek-flash', maxInputTokens: 1500, maxOutputTokens: 900
      });
      res.json({ ok: true, text: out.content, charge: out.charge, creditsCharged: out.creditsCharged, balance: out.balance, usageMissing: out.usageMissing });
    } catch (e) { fail(res, e); }
  });

  // ---------- Agent 作战方案：检索式 / 渠道顺序 / 切入角度 ----------
  // 与「生成话术」的区别：方案回答「去哪找、先找谁、怎么开口」，一次调用结果回存活动，复用不再扣积分。
  app.post('/api/prospect/plan', authUser, async (req, res) => {
    try {
      const b = req.body || {};
      const persona = String(b.persona || '').trim().slice(0, 2000);
      if (!persona) throw Object.assign(new Error('请填写目标画像'), { code: 'invalid_persona' });
      const campaignId = String(b.campaignId || '').trim();
      const keys = (Array.isArray(b.platforms) ? b.platforms : [])
        .map(k => String(k || '').trim()).filter(k => platforms.byKey(k)).slice(0, 8);
      if (!keys.length) throw Object.assign(new Error('请至少选择一个渠道'), { code: 'invalid_platform' });
      assertBudget(req, campaignId, credits.fixedPeak('prospect_plan'));
      const names = keys.map(k => platforms.byKey(k).name).join('、');
      const prompt = prompts.build('prospect_plan', '目标客户画像：' + persona + '\n可用渠道：' + names);
      const out = await aiClient.chat(prompt, {
        user: req.user, companyId: cid(req), purpose: 'prospect_plan', jobId: campaignId,
        model: 'deepseek-flash', maxInputTokens: 1800, maxOutputTokens: 1200
      });
      const text = out.content || '';
      if (campaignId) {
        const cp = coll('prospectCampaigns')[campaignId];
        if (cp) { cp.plan = text.slice(0, 8000); cp.updatedAt = Date.now(); persist(); }
      }
      res.json({ ok: true, text, creditsCharged: out.creditsCharged, balance: out.balance, usageMissing: out.usageMissing });
    } catch (e) { fail(res, e); }
  });

  // ---------- 粘贴解析线索：把平台页面上的信息粘进来，Agent 抽成结构化线索 ----------
  // 只抽取、不编造（铁律在 ai-prompts 静态前缀）；解析结果只回草稿，由用户确认后走 POST /leads 入库。
  app.post('/api/prospect/parse-lead', authUser, async (req, res) => {
    try {
      const b = req.body || {};
      const text = String(b.text || '').trim().slice(0, 4000);
      if (text.length < 4) throw Object.assign(new Error('请粘贴客户信息'), { code: 'invalid_body' });
      const campaignId = String(b.campaignId || '').trim();
      const wanted = String(b.platform || '').trim();
      const defaultPlatform = platforms.byKey(wanted) ? wanted : '';
      assertBudget(req, campaignId, credits.fixedPeak('prospect_parse'));
      const prompt = prompts.build('prospect_parse', text);
      const out = await aiClient.chat(prompt, {
        user: req.user, companyId: cid(req), purpose: 'prospect_parse', jobId: campaignId,
        model: 'deepseek-flash', maxInputTokens: 2500, maxOutputTokens: 1200
      });
      const parsed = extractJson(out.content);
      const raw = (parsed && Array.isArray(parsed.leads)) ? parsed.leads : [];
      const leads = raw.slice(0, 5).map(x => {
        const pk = String((x && x.platform) || '').trim();
        return {
          name: String((x && x.name) || '').trim().slice(0, 120),
          country: String((x && x.country) || '').trim().slice(0, 60),
          platform: platforms.byKey(pk) ? pk : defaultPlatform,
          score: Math.max(0, Math.min(100, Number(x && x.score) || 0)),
          note: String((x && x.note) || '').trim().slice(0, 200)
        };
      }).filter(l => l.name);
      res.json({ ok: true, leads, creditsCharged: out.creditsCharged, balance: out.balance, usageMissing: out.usageMissing });
    } catch (e) { fail(res, e); }
  });

  // ---------- 逐条开发信：为选中线索生成个性化触达计划，进「待人工审批」闸门 ----------
  // 合规边界（务必保持）：本端点只【建 WAIT_APPROVAL 任务】，绝不发任何邮件。
  // 真正发送仍由独立执行器在「管理员审批放行 + 配置 EMAIL_API_URL」后进行；
  // 未配置通道一律记 DEMO_RECORDED、绝不谎称已发。每条正文逐条生成，杜绝群发同一模板。
  app.post('/api/prospect/outreach/prepare', authUser, async (req, res) => {
    try {
      const b = req.body || {};
      const campaignId = String(b.campaignId || '').trim();
      let campaign = null;
      if (campaignId) {
        campaign = coll('prospectCampaigns')[campaignId];
        if (!campaign || campaign.companyId !== cid(req)) {
          throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
        }
      }
      const persona = (campaign && campaign.persona) || String(b.persona || '').trim().slice(0, 2000);
      const leadIds = (Array.isArray(b.leadIds) ? b.leadIds : []).map(String).filter(Boolean).slice(0, 50);
      if (!leadIds.length) throw Object.assign(new Error('请先勾选要开发的线索'), { code: 'no_leads' });

      const now = Date.now(), day = ymdStr(now);
      const selected = leadIds.map(id => coll('prospectLeads')[id])
        .filter(l => l && l.companyId === cid(req) && !l.deleted);
      // 预算闸门：按最多可能调用次数预扣（闲/峰取最坏档），超限整体拦下、不烧穿预算。
      assertBudget(req, campaignId, credits.fixedPeak('prospect_draft') * Math.max(1, selected.length));

      const out = { queued: 0, charged: 0, skipped: [] };
      for (const l of selected) {
        const email = String(l.email || '').trim();
        if (!EMAIL_RE.test(email)) { out.skipped.push({ id: l.id, reason: 'no_email' }); continue; }
        if (l.lastOutreachAt && now - l.lastOutreachAt < OUTREACH_COOLDOWN_MS) {
          out.skipped.push({ id: l.id, reason: 'cooldown' }); continue;
        }
        const toName = l.name || l.company || '负责人';
        let body = '';
        try {
          const prompt = prompts.build('prospect_draft',
            '目标客户画像：' + (persona || (l.company || l.name || '外贸/出口企业'))
            + '\n渠道：邮件开发信'
            + '\n本条线索：' + JSON.stringify({ company: l.company || '', name: l.name || '', country: l.country || '', note: l.note || '' }));
          const ai = await aiClient.chat(prompt, {
            user: req.user, companyId: cid(req), purpose: 'prospect_draft', jobId: campaignId,
            model: 'deepseek-flash', maxInputTokens: 1200, maxOutputTokens: 700
          });
          out.charged += (ai.creditsCharged || 0);
          body = pickFirstTouch(ai.content);
        } catch (e) {
          // AI 未配置/失败：仍建单，但用规则兜底正文（带公司名，不是无差别空模板），
          // 绝不因 AI 不可用而谎称已发或静默丢线索；发送仍走审批闸门。
          body = '';
        }
        if (!body) {
          body = '您好' + toName + '，我们关注到'
            + (l.company ? ('贵司（' + l.company + '）') : '贵司')
            + '可能有国际海运/空运的出货需求，提供订舱、拖车、报关、目的港清关一站式服务。'
            + '如您近期有舱位或运价需求，回复本邮件即可获取针对您品类与航线的报价方案。';
        }
        const subject = ((l.company || l.name || '国际货运') + ' · 海运/空运一站式方案').slice(0, 200);
        const fullBody = (body + '\n\n' + outreachFooter(req, campaign)).slice(0, 4000);
        const dedupeKey = 'outreach:' + cid(req) + ':' + l.id + ':' + day;
        const job = agentJobs.createJob({
          skill: 'lead.outreach',
          params: {
            channel: 'email', to: email, email, subject, title: subject, message: fullBody,
            leadId: l.id, companyId: cid(req), targetSegment: l.company || l.name || '', count: 1
          },
          dedupeKey, sideEffect: true,
          createdBy: (req.user && (req.user.name || req.user.id)) || ''
        });
        if (job && job.deduped) { out.skipped.push({ id: l.id, reason: 'already_queued' }); continue; }
        // 主进程同步把 QUEUED 推进到 WAIT_APPROVAL（仿 daily-brief：纯计算产出 action plan，
        // 仍停在人工审批闸门，绝不自动执行）。执行只发生在管理员放行后由独立执行器消费。
        try {
          if (job.status === 'QUEUED') {
            job.status = 'RUNNING'; job.workerId = 'prospect-prepare'; job.leaseUntil = Date.now() + 60000;
            const plan = registry.runSkill('lead.outreach', job.params, {});
            agentJobs.completeJob(job.id, 'prospect-prepare', plan);
          }
        } catch (e) { /* 已被 worker 抢先推进：任务仍在队列，审批闸门照常，不重复放行 */ }
        out.queued++;
        l.lastOutreachAt = now; l.updatedAt = now;
      }
      persist();
      res.json({
        ok: true, queued: out.queued, charged: out.charged, skipped: out.skipped,
        // 通道未配置时任务审批后只登记不真发；如实告知前端，避免用户误以为已发出
        emailReady: !!String(process.env.EMAIL_API_URL || '').trim()
      });
    } catch (e) { fail(res, e); }
  });

  // 本公司待审批 / 已放行的开发信清单（线索池侧就地预览，省去跳任务中心）。
  app.get('/api/prospect/outreach/pending', authUser, (req, res) => {
    try {
      const me = cid(req);
      const items = Object.values(data.agentJobs || {})
        .filter(j => j && j.skill === 'lead.outreach' && j.params && j.params.companyId === me
          && (j.status === 'WAIT_APPROVAL' || j.status === 'APPROVED'))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 100)
        .map(j => ({
          id: j.id, status: j.status, to: j.params.to || '', subject: j.params.subject || '',
          leadId: j.params.leadId || '', preview: String(j.params.message || '').slice(0, 120),
          createdAt: j.createdAt
        }));
      res.json({ items });
    } catch (e) { fail(res, e); }
  });
};
