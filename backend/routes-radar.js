'use strict';
// routes-radar.js — 需求雷达：检索式 / 一键抓取 / 解析 / 回复（2026-12-01）
//
// 产品逻辑（与 demand-radar.js 的注释一致）：
//   ① 按我方优势航线生成各平台检索式 → 一键打开平台搜索页（用户浏览器里本来就登录着）；
//   ② 在平台页面点一次书签小工具 → 当前页可见文本回传到本账号的抓取收件箱（no-cors，无需 CORS）；
//   ③ 解析：切条 → 判意向 → 算匹配度 → 排序（纯规则，零积分、可解释）；
//   ④ 写回复：AI 生成评论区版 + 私信版（固定积分档位），AI 不可用时用规则模板兜底。
//
// 安全与边界：
//   · 抓取令牌只能「往自己的收件箱追加文本」，不能读任何业务数据；可随时轮换。
//   · 抓取收件箱按公司隔离，保留最近 20 条、7 天自动清理。
//   · 绝不代替用户登录或抓取平台：抓取动作发生在用户自己已登录的浏览器里，等同用户自己复制。

const crypto = require('crypto');
const { data, persist, newId } = require('./store');
const { authUser, verifyToken, verifyApiKey } = require('./auth');
const { RateLimiter } = require('./ratelimit');
const social = require('./social-platforms');
const prompts = require('./ai-prompts');
const aiClient = require('./ai-client');
const radar = require('./demand-radar');

const CAPTURE_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_CAPTURES = 20;
const CAPTURE_MAX_CHARS = 60000;

// ===== 数字员工 P0 · 今日作战清单（规格卡 §5.2①）=====
// daily-brief 的错误码按契约精确返回（401 invalid_token / 403 forbidden / 400 invalid_date /
// 429 rate_limited），与通用 authUser（unauthorized）口径不同，故这里单独走鉴权中间件。
// 安全强度与 authUser 等价：JWT + API Key 双通道、注销/禁用账号一律拒绝。
function hasCustomersModule(u) {
  if (!u) return false;
  if (u.isMain) return true;
  return Array.isArray(u.modules) && u.modules.indexOf('customers') >= 0;
}
function briefAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const payload = token ? verifyToken(token) : null;
  let u = payload && data.users[payload.uid];
  if (u && (u.deleted || u.status === 'DISABLED' || u.status === 'PENDING')) u = null;
  if (!u) {
    const byKey = verifyApiKey(token);
    u = byKey || null;
  }
  if (!u) return res.status(401).json({ error: 'invalid_token' });
  req.user = u;
  if (!hasCustomersModule(u)) return res.status(403).json({ error: 'forbidden' });
  next();
}
// 懒生成会写盘，按公司限流（读快照同样计数，防刷）；30 次/分钟，正常用户远达不到。
const briefLimiter = new RateLimiter({ windowMs: 60 * 1000, max: 30 });
function todayStr(now) {
  const d = now ? new Date(now) : new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}
/** 懒生成：从本公司已隔离数据组装清单快照并落库（纯规则、零积分、不调 AI）。 */
function generateBrief(companyId, date, source) {
  const profile = radar.deriveProfile(data, companyId);
  const now = Date.now();
  const since = now - 24 * 3600 * 1000;
  const leads = Object.values(coll('prospectLeads'))
    .filter(l => l && l.companyId === companyId && !l.deleted && (Number(l.createdAt) || 0) >= since)
    .map(l => ({
      id: l.id, company: l.company || l.name || '', score: l.score, status: l.status,
      source: l.source || l.platform || '',
      // 原帖（雷达存线索时写入 evidence[0].text）用于与 C 卡草稿精确匹配 postId/comment
      raw: (Array.isArray(l.evidence) && l.evidence[0] && l.evidence[0].text) || ''
    }));
  const captures = Object.values(coll('radarCaptures'))
    .filter(r => r && r.companyId === companyId && !r.used)
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 5)
    .map(r => ({ id: r.id, text: r.text, title: r.title, at: r.at }));
  const built = radar.assembleDailyBrief(profile, leads, captures);
  // 严格投影成契约字段（R9：只存摘要卡，不存整页抓取文本 / 内部排序分）。
  const cards = {
    queries: built.queries.map(q => ({ platform: q.platform, platformName: q.platformName, kw: q.kw, why: q.why, url: q.url })),
    followUps: built.followUps.map(f => ({ id: f.id, company: f.company, score: f.score, intentLabel: f.intentLabel, reasons: f.reasons, source: f.source, postId: f.postId, comment: f.comment })),
    replies: built.replies.map(r => ({ postId: r.postId, comment: r.comment, dm: r.dm }))
  };
  const snap = {
    companyId, date,
    profile: { originPorts: profile.originPorts, destPorts: profile.destPorts, containers: profile.containers },
    cards, generatedAt: now, source, createdAt: now
  };
  coll('radarDailyBriefs')[companyId + '|' + date] = snap;
  persist();
  return snap;
}
function briefOut(snap) {
  return {
    date: snap.date, profile: snap.profile, cards: snap.cards,
    generatedAt: snap.generatedAt, source: snap.source
  };
}
/**
 * 主进程每日排程（规格卡 §3.1/§3.3/§3.6，数字员工 P0）。
 * 对所有未软删公司循环：幂等落清单快照 + 用 agentJobs 建单并推进到 SUCCEEDED（审计留痕）。
 * 关键（3.6）：计算放主进程（持完整 data、唯一 persist 写者），不进 RECURRING——
 * worker 的 snapshot 只有聚合计数、agentJobs 未做 companyId 隔离，不能让 worker 用空
 * params 跑成空清单。每个 tick 是同步的：先落快照再建单并立即完成，worker 异步 HTTP
 * 无法插入，抢不到已进 SUCCEEDED 的任务；即便误认领，快照与 job.result 解耦，清单不受影响。
 * @param {string} [date] YYYY-MM-DD，缺省今天
 * @returns {Array} 每公司的处理结果
 */
function runDailyBriefSchedule(date) {
  const day = date || todayStr();
  const agentJobs = require('./agent-jobs');
  const now = Date.now();
  const out = [];
  const companies = data.companies || {};
  for (const companyId of Object.keys(companies)) {
    const c = companies[companyId];
    if (!c || c.deleted) continue;
    const key = companyId + '|' + day;
    if (coll('radarDailyBriefs')[key]) { out.push({ companyId, skipped: true }); continue; }
    let snap;
    try {
      snap = generateBrief(companyId, day, 'scheduled');
    } catch (e) {
      out.push({ companyId, error: (e && e.message) || String(e) });
      continue;
    }
    const job = agentJobs.createJob({
      skill: 'prospect.daily-brief',
      params: { companyId, date: day },
      dedupeKey: 'radar:daily:' + companyId + ':' + day,
      sideEffect: false,
      createdBy: 'agent-scheduler'
    });
    // notBefore=当日 07:00（计划时间语义）；主进程同步执行完，worker 抢不到终态任务。
    // sideEffect=false → completeJob 直接置 SUCCEEDED，绝不进 WAIT_APPROVAL / 执行器。
    if (job.status === 'QUEUED') {
      const at7 = new Date(now); at7.setHours(7, 0, 0, 0);
      job.notBefore = at7.getTime();
      job.status = 'RUNNING'; job.workerId = 'agent-scheduler'; job.leaseUntil = now + 60000;
      try {
        agentJobs.completeJob(job.id, 'agent-scheduler', {
          date: day, companyId,
          queries: snap.cards.queries.length,
          followUps: snap.cards.followUps.length,
          replies: snap.cards.replies.length
        });
      } catch (e) { /* 已被其它执行方推进：快照已落库，清单不受影响 */ }
    }
    out.push({ companyId, skipped: false, jobId: job.id, deduped: !!job.deduped });
  }
  return out;
}

const SAFE = new Set(['invalid_body', 'invalid_platform', 'not_found', 'invalid_token', 'rate_limited']);
function fail(res, e) {
  const code = (e && e.code) || 'bad_request';
  res.status((e && e.status) || 400).json({ error: code, message: SAFE.has(code) ? (e && e.message) : undefined });
}
function cid(req) { return (req.user && req.user.companyId) || ''; }
function coll(name) { if (!data[name]) data[name] = {}; return data[name]; }

/** 雷达平台键 → 客户开发线索的平台键（social-platforms 只认自己的键） */
const LEAD_PLATFORM_MAP = { channels: 'wechat_channels' };
function leadPlatform(key) {
  const k = LEAD_PLATFORM_MAP[key] || key;
  return social.byKey(k) ? k : '';
}

function pruneCaptures() {
  const store = coll('radarCaptures');
  const now = Date.now();
  const byUser = {};
  Object.keys(store).forEach(id => {
    const r = store[id];
    if (!r || now - (r.at || 0) > CAPTURE_TTL_MS) { delete store[id]; return; }
    const k = r.companyId + '|' + r.userId;
    (byUser[k] = byUser[k] || []).push(r);
  });
  Object.keys(byUser).forEach(k => {
    const arr = byUser[k].sort((a, b) => b.at - a.at);
    arr.slice(MAX_CAPTURES).forEach(r => delete store[r.id]);
  });
}

/** 抓取令牌（明文存独立集合：绝不放 user 对象上，否则 publicUser 会把它下发到前端） */
function newToken() { return 'crt_' + crypto.randomBytes(18).toString('base64url'); }
function tokenOf(user) {
  const store = coll('radarTokens');
  const hit = store[user.id];
  if (hit && hit.token) return hit.token;
  const token = newToken();
  store[user.id] = { userId: user.id, companyId: user.companyId || '', token, createdAt: Date.now() };
  persist();
  return token;
}
/** 轮换后旧书签立即作废（用户怀疑泄露时可自助止血） */
function rotateToken(user) {
  const token = newToken();
  coll('radarTokens')[user.id] = {
    userId: user.id, companyId: user.companyId || '', token,
    rotatedAt: Date.now(), createdAt: (data.radarTokens[user.id] || {}).createdAt || Date.now()
  };
  persist();
  return token;
}
function userByToken(token) {
  const t = String(token || '');
  if (!t || t.indexOf('crt_') !== 0) return null;
  const hit = Object.values(data.radarTokens || {}).find(r => r && r.token === t);
  if (!hit) return null;
  const u = (data.users || {})[hit.userId];
  // 公司归属变了（转岗/调公司）旧令牌必须失效，防跨公司串数据
  if (!u || u.deleted || (u.companyId || '') !== (hit.companyId || '')) return null;
  return u;
}

function siteBase(req) {
  const env = String(process.env.SITE_BASE_URL || '').trim();
  return (env || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '');
}

/** 书签小工具：在平台页面执行，抓可见文本 → no-cors 回传（simple request，不需要 CORS 头） */
function bookmarklet(base, token) {
  const url = base + '/api/radar/capture?t=' + encodeURIComponent(token);
  const code =
    "(function(){var t=document.title||'';var b=(document.body&&document.body.innerText)||'';" +
    "var s=t+'\\n\\n'+b.slice(0,55000);" +
    "fetch(" + JSON.stringify(url) + ",{method:'POST',mode:'no-cors',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:s})" +
    ".then(function(){alert('已发送到辰运通（'+s.length+' 字）。\\n回到「需求雷达」点「读取最新抓取」。')})" +
    ".catch(function(){alert('发送失败：请确认已登录辰运通且网络可用。')});})()";
  return 'javascript:' + encodeURIComponent(code).replace(/%20/g, ' ');
}

module.exports = function register(app) {
  // ---------- 今日作战清单（数字员工 P0，规格卡 §5.2①）----------
  // 命中快照直接返回（同一天不再重算）；未命中懒生成兜底（防定时任务未跑/新用户首进）。
  // 全部按 req.user.companyId 强制隔离，date 可选（默认今天），契约错误码精确返回。
  app.get('/api/radar/daily-brief', briefAuth, (req, res) => {
    const date = req.query.date == null || String(req.query.date).trim() === ''
      ? todayStr() : String(req.query.date).trim();
    if (!validDate(date)) return res.status(400).json({ error: 'invalid_date' });
    const companyId = cid(req);
    const rate = briefLimiter.hit(companyId || req.user.id);
    if (!rate.allowed) return res.status(429).json({ error: 'rate_limited' });
    try {
      const key = companyId + '|' + date;
      const hit = coll('radarDailyBriefs')[key];
      // 命中快照须复核归属（防御性：老数据/手工篡改也不会串公司）
      const snap = (hit && hit.companyId === companyId) ? hit : generateBrief(companyId, date, 'lazy');
      res.json(briefOut(snap));
    } catch (e) { fail(res, e); }
  });

  // ---------- 配置：平台 / 检索式 / 我方画像 / 书签 ----------
  app.get('/api/radar/config', authUser, (req, res) => {
    try {
      const profile = radar.deriveProfile(data, cid(req));
      const base = siteBase(req);
      const token = tokenOf(req.user);
      res.json({
        platforms: radar.PLATFORMS.map(p => ({ key: p.key, name: p.name, tone: p.tone, note: p.note, hasSearch: !!p.searchUrl })),
        queries: radar.buildQueries(profile),
        profile,
        bookmarklet: bookmarklet(base, token),
        captureUrl: base + '/api/radar/capture'
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- 轮换抓取令牌（旧书签立即失效） ----------
  app.post('/api/radar/capture-token', authUser, (req, res) => {
    try {
      res.json({ ok: true, bookmarklet: bookmarklet(siteBase(req), rotateToken(req.user)) });
    } catch (e) { fail(res, e); }
  });

  // ---------- 抓取收件（书签调用；令牌即凭证，故意不要求 JWT） ----------
  // 用 express.text 收纯文本：书签走 no-cors，只能发 simple request（text/plain）。
  app.post('/api/radar/capture', require('express').text({ type: '*/*', limit: '200kb' }), (req, res) => {
    try {
      const u = userByToken(req.query.t);
      if (!u) return res.status(401).json({ error: 'invalid_token' });
      // 限流：每令牌 20 次/分钟（书签误连点也不至于刷爆）
      const bucket = (data.__radarRate || {});
      const now = Date.now();
      const b = bucket[u.id] || (bucket[u.id] = { start: now, n: 0 });
      if (now - b.start > 60000) { b.start = now; b.n = 0; }
      if (b.n >= 20) return res.status(429).json({ error: 'rate_limited' });
      b.n++;
      data.__radarRate = bucket;
      const text = String(req.body == null ? '' : req.body).slice(0, CAPTURE_MAX_CHARS);
      if (text.trim().length < 10) return res.status(400).json({ error: 'invalid_body' });
      pruneCaptures();
      const id = newId('rc');
      coll('radarCaptures')[id] = {
        id, companyId: u.companyId || '', userId: u.id,
        text, at: now, used: false,
        title: text.split('\n')[0].slice(0, 120)
      };
      persist();
      res.json({ ok: true, id, chars: text.length });
    } catch (e) { fail(res, e); }
  });

  // ---------- 读取最新抓取（后台按钮） ----------
  app.get('/api/radar/capture/latest', authUser, (req, res) => {
    try {
      pruneCaptures();
      const rows = Object.values(coll('radarCaptures'))
        .filter(r => r && r.companyId === cid(req) && r.userId === req.user.id)
        .sort((a, b) => b.at - a.at);
      const latest = rows[0] || null;
      res.json({
        capture: latest ? { id: latest.id, at: latest.at, chars: (latest.text || '').length, title: latest.title || '', text: latest.text } : null,
        count: rows.length
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- 解析：文本 → 候选线索（规则，零积分） ----------
  app.post('/api/radar/scan', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const text = String(b.text || '').slice(0, 60000);
      if (text.trim().length < 10) throw Object.assign(new Error('请粘贴或抓取平台页面内容'), { code: 'invalid_body' });
      const platform = String(b.platform || '').trim();
      const profile = radar.deriveProfile(data, cid(req));
      const posts = radar.scanText(text, profile, platform).map(p => Object.assign({}, p, {
        reply: radar.replyFallback(p, profile, (req.user && req.user.companyName) || '')
      }));
      const stats = {
        total: posts.length,
        seek: posts.filter(p => p.intent === 'SEEK').length,
        askPrice: posts.filter(p => p.intent === 'ASK_PRICE').length,
        hot: posts.filter(p => p.score >= 60).length
      };
      // 2026-12-07 修复（P0）：抓取记录必须标记「已消费」。
      // 此前全仓库没有任何一处写 used=true，导致同一批文本天天进今日清单 C 卡、
      // 7 天内 20 条全被当成「未读」，用户以为系统每天在找新线索，其实在反复嚼同一口。
      // 语义：用户已把这段文本解析成候选 → 视为已消费（存为线索与否不影响，解析本身就是消费）。
      const capId = String(b.captureId || '').trim();
      if (capId) {
        const cap = coll('radarCaptures')[capId];
        if (cap && cap.companyId === cid(req) && !cap.used) {
          cap.used = true; cap.usedAt = Date.now();
          persist();
        }
      }
      res.json({ ok: true, profile, posts, stats });
    } catch (e) { fail(res, e); }
  });

  // ---------- 写回复：AI 优先，失败用规则模板兜底（绝不假报成功） ----------
  app.post('/api/radar/reply', authUser, async (req, res) => {
    const b = req.body || {};
    const post = String(b.post || '').slice(0, 1200);
    const platformKey = String(b.platform || '').trim();
    const pf = radar.platformByKey(platformKey);
    const profile = radar.deriveProfile(data, cid(req));
    const analysis = radar.analyzePost(post, profile);
    const fallback = radar.replyFallback(analysis, profile, (req.user && req.user.companyName) || '');
    if (post.trim().length < 6) return res.status(400).json({ error: 'invalid_body', message: '帖子内容太短' });
    const dynamic = [
      '平台：' + (pf ? pf.name + '（' + pf.tone + '）' : '未知'),
      '原帖：' + post,
      '已识别信号：' + JSON.stringify(analysis.signals),
      '我方常走：起运 ' + (profile.originPorts || []).join('/') + '；目的 ' + (profile.destPorts || []).join('/') +
        '；箱型 ' + (profile.containers || []).join('/')
    ].join('\n');
    try {
      const prompt = prompts.build('radar_reply', dynamic);
      const out = await aiClient.chat(prompt, {
        user: req.user, companyId: cid(req), purpose: 'radar_reply',
        model: 'deepseek-flash', maxInputTokens: 1500, maxOutputTokens: 600
      });
      const parsed = parseReply(out.content);
      res.json({
        ok: true, source: 'ai',
        comment: parsed.comment || fallback.comment,
        dm: parsed.dm || fallback.dm,
        creditsCharged: out.creditsCharged, balance: out.balance
      });
    } catch (e) {
      // 积分不足 / 未配置 Key / 网络异常：明确告诉用户「用的是模板」，不冒充 AI 生成
      res.json({
        ok: true, source: 'template',
        comment: fallback.comment, dm: fallback.dm,
        note: (e && e.code === 'credits_exceeded') ? '积分不足，已用规则模板生成' :
          ((e && e.code === 'ai_not_configured') ? 'AI 未配置，已用规则模板生成' : 'AI 调用失败，已用规则模板生成')
      });
    }
  });

  // ---------- 标记抓取已消费（用户手动清理收件箱时用；正常解析会自动置位） ----------
  app.post('/api/radar/capture/:id/used', authUser, (req, res) => {
    try {
      const cap = coll('radarCaptures')[req.params.id];
      if (!cap || cap.companyId !== cid(req)) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      if (!cap.used) { cap.used = true; cap.usedAt = Date.now(); persist(); }
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 批量存为线索（今日作战清单“待跟进线索”一键导入，复用线索池） ----------
  // 复用上面的单条线索落库口径；一次最多 50 条，按公司隔离去重，仅在末尾统一 persist。
  app.post('/api/radar/leads/batch', authUser, (req, res) => {
    try {
      const items = (req.body || {}).items;
      if (!Array.isArray(items)) throw Object.assign(new Error('items 必须是数组'), { code: 'invalid_body' });
      if (items.length > 50) throw Object.assign(new Error('一次最多导入 50 条'), { code: 'invalid_body' });

      const companyId = cid(req);
      const store = coll('prospectLeads');
      const seen = new Set();
      Object.keys(store).forEach(id => {
        const l = store[id];
        if (l && l.companyId === companyId && !l.deleted && typeof l.company === 'string' && l.company.trim()) {
          seen.add(l.company.trim().toLowerCase());
        }
      });

      let created = 0, skipped = 0;
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped++; continue; }
        const company = typeof item.company === 'string' ? item.company.trim().slice(0, 120) : '';
        if (!company) { skipped++; continue; }
        if (typeof item.raw !== 'undefined' && typeof item.raw !== 'string') { skipped++; continue; }
        if (typeof item.note !== 'undefined' && typeof item.note !== 'string') { skipped++; continue; }
        const key = company.toLowerCase();
        if (seen.has(key)) { skipped++; continue; }

        const platKey = typeof item.platform === 'string' ? item.platform.trim() : '';
        const platLabel = (social.byKey(leadPlatform(platKey)) || {}).name || platKey || '未知平台';
        const raw = typeof item.raw === 'string' ? item.raw.trim() : '';
        let note = typeof item.note === 'string' ? item.note.trim().slice(0, 500) : '';
        if (raw) {
          const digest = raw.replace(/\s+/g, ' ').slice(0, 80);
          const prefix = '来自需求雷达·' + platLabel + '：' + digest;
          note = note ? (prefix + ' · ' + note).slice(0, 500) : prefix.slice(0, 500);
        }

        const id = newId('pl'), at = Date.now();
        store[id] = {
          id, companyId, campaignId: '',
          name: '', company, country: '', phone: '',
          platform: leadPlatform(platKey),
          score: Math.max(0, Math.min(100, Number(item.score) || 0)),
          status: 'NEW', note,
          evidence: raw ? [{ type: 'post', text: raw.slice(0, 1000), at }] : [],
          source: 'radar', createdAt: at, updatedAt: at, deleted: false
        };
        seen.add(key);
        created++;
      }
      if (created > 0) persist();
      res.json({ ok: true, created, skipped, total: items.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/radar/leads', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || '').trim().slice(0, 120);
      const company = String(b.company || '').trim().slice(0, 120);
      let note = String(b.note || '').trim().slice(0, 500);
      const raw = String(b.raw || '').trim();
      const platKey = String(b.platform || '').trim();
      const platLabel = (social.byKey(leadPlatform(platKey)) || {}).name || platKey || '未知平台';
      // P1-2：雷达帖子正文常写不出公司名，name/company 留空会让线索池只显示「—」、
      // 用户无法辨认存了谁。这里把原帖摘要写进 note（company 仍留空，不编造公司名）。
      if (!name && !company && raw) {
        const digest = raw.replace(/\s+/g, ' ').slice(0, 80);
        const prefix = '来自需求雷达·' + platLabel + '：' + digest;
        note = note ? (prefix + ' · ' + note) : prefix;
        note = note.slice(0, 500);
      }
      if (!name && !company && !note) throw Object.assign(new Error('请至少填写公司名或备注'), { code: 'invalid_body' });
      const id = newId('pl'), now = Date.now();
      coll('prospectLeads')[id] = {
        id, companyId: cid(req), campaignId: String(b.campaignId || '').trim(),
        name, company, country: '',
        phone: String(b.phone || '').trim().slice(0, 40),
        platform: leadPlatform(platKey),
        score: Math.max(0, Math.min(100, Number(b.score) || 0)),
        status: 'NEW', note,
        evidence: raw ? [{ type: 'post', text: raw.slice(0, 1000), at: now }] : [],
        source: 'radar', createdAt: now, updatedAt: now, deleted: false
      };
      persist();
      res.json({ ok: true, id });
    } catch (e) { fail(res, e); }
  });
};

/** 解析 AI 输出：要求两段，标签「评论」「私信」；解析不到就返回空，由调用方用模板兜底 */
function parseReply(text) {
  const s = String(text || '');
  const pick = (label, nextLabel) => {
    const re = new RegExp(label + '[:：]\\s*([\\s\\S]*?)(' + (nextLabel ? nextLabel + '[:：]' : '$') + ')');
    const m = s.match(re);
    return m ? m[1].trim() : '';
  };
  const comment = pick('评论', '私信');
  const dm = pick('私信');
  return { comment: comment.slice(0, 300), dm: dm.slice(0, 600) };
}

module.exports.parseReply = parseReply;
module.exports.generateBrief = generateBrief;
module.exports.runDailyBriefSchedule = runDailyBriefSchedule;
module.exports.todayStr = todayStr;
module.exports.validDate = validDate;
