'use strict';
// agent-outcomes.js — 数字员工「真实产出台账」+ 全平台社媒情报采集（2026-12-10）
//
// 用户需求（原话）：
//   ① 所有社媒公开资料都要扫描到，不要只扫 B 站；
//   ② 连了登录态的那几个社媒，要进去全部检查、评论区也要检查；
//   ③ 只找最近一到两天的有效信息，不要过期信息。
//
// 实现口径：
//   · 遍历 social-fetch 里的全部平台。每个平台先尝试公开通道；
//     若该公司在连接器里连过该平台（有 Cookie/Token），则用登录态通道，并额外抓评论区。
//   · 时效：只保留 publishedAt 在「最近 N 天」内的条目（默认 2 天，可用 AGENT_INTEL_MAX_AGE_DAYS 调）；
//     发布时间未知（0）的条目按「无法确认时效」处理——默认丢弃，避免过期噪音，
//     可用 AGENT_INTEL_ALLOW_UNKNOWN_DATE=1 保留（此时会标注 unknownDate）。
//   · 抓不到就如实记 error，绝不伪造线索。
//
// 纯 Node 内置模块 + 既有 store/connector-auth/demand-radar；只在主服务进程内运行。

const { data, persist } = require('./store');
const radar = require('./demand-radar');
const socialFetch = require('./social-fetch');
const connectorAuth = require('./connector-auth');

const KEYWORDS = (process.env.AGENT_INTEL_KEYWORDS || '货代 海运 出口,海运询价,订舱 报关,外贸 出货')
  .split(/[,，]/).map(s => s.trim()).filter(Boolean).slice(0, 8);
// 时效窗口：只保留最近 N 天的信息（用户要求「最近一到两天」）
const MAX_AGE_DAYS = (() => {
  const n = Number(process.env.AGENT_INTEL_MAX_AGE_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 2;
})();
const ALLOW_UNKNOWN_DATE = process.env.AGENT_INTEL_ALLOW_UNKNOWN_DATE === '1';

function newId(prefix) { return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function coll(name) { if (!data[name]) data[name] = {}; return data[name]; }

/** 时效判定：返回 {fresh:boolean, reason:string}。 */
function freshness(publishedAt, now) {
  const t = Number(publishedAt) || 0;
  if (!t) return { fresh: ALLOW_UNKNOWN_DATE, reason: 'unknown_date' };
  const ageMs = (now || Date.now()) - t;
  if (ageMs < 0) return { fresh: true, reason: 'future' };          // 时钟偏差，按最新处理
  if (ageMs <= MAX_AGE_DAYS * 86400000) return { fresh: true, reason: 'in_window' };
  return { fresh: false, reason: 'expired' };
}

/** 意向判定：必须命中明确「找货代/询价/订舱」意图，再要求分数。 */
function isLead(text) {
  const a = radar.analyzePost(text, radar.deriveProfile({}, ''));
  const score = Number(a && a.score || 0);
  const intent = String((a && a.intent) || '');
  const hasIntent = intent && intent !== 'NOISE' && intent !== '信息不足';
  return { hit: hasIntent && score >= 30, score, intent, analysis: a };
}

/** 落一条成果（去重：source+sourceUrl+kind）。 */
function recordOutcome(o) {
  const box = coll('agentOutcomes');
  const dedupe = o.source + '|' + (o.sourceUrl || '') + '|' + o.kind + '|' + String(o.detail || '').slice(0, 40);
  const exists = Object.values(box).some(x => x.dedupe === dedupe);
  if (exists) return { skipped: true };
  const id = newId('out');
  const now = Date.now();
  box[id] = Object.assign({ id, createdAt: now, updatedAt: now, status: 'NEW' }, o, { dedupe });
  return { id, outcome: box[id] };
}

/** 读取该公司在各平台的连接状态与凭证。 */
function credOf(companyId, platformKey) {
  try {
    const raw = connectorAuth.credential(companyId || '', 'social-' + platformKey);
    if (!raw) return { connected: false, cred: { mode: 'none', cookie: '', token: '' } };
    return { connected: true, cred: socialFetch.parseCredential(raw) };
  } catch (e) { return { connected: false, cred: { mode: 'none', cookie: '', token: '' } }; }
}

/**
 * 采集一轮（全平台）。
 * @param {string} companyId 公司 id（空串表示平台级）
 * @returns {Promise<object>} 汇总：各平台扫描数/线索数/评论数/错误
 */
async function collectOnce(companyId) {
  const now = Date.now();
  const summary = {
    scanned: 0, leads: 0, replies: 0, needsHuman: 0, comments: 0,
    expired: 0, unknownDate: 0, errors: [], items: [], platforms: [],
    maxAgeDays: MAX_AGE_DAYS
  };
  const keys = socialFetch.platformKeys();

  for (const pk of keys) {
    const { connected, cred } = credOf(companyId, pk);
    const label = socialFetch.platformLabel(pk);
    const stat = { platform: pk, label, connected, mode: cred.mode,
      scanned: 0, leads: 0, comments: 0, expired: 0, error: '' };
    summary.platforms.push(stat);

    // 未连接且平台不支持公开搜索 → 明确记「需登录」，不假装扫过了
    if (!connected && !socialFetch.canPublicSearch(pk)) {
      stat.error = 'need_login';
      continue;
    }

    for (const kw of KEYWORDS) {
      const r = await socialFetch.fetchPlatform(pk, kw, cred);
      if (!r.ok) { stat.error = r.error || 'failed'; continue; }

      const candidates = [];
      for (const it of r.items) {
        const f = freshness(it.publishedAt, now);
        if (!f.fresh) {
          if (f.reason === 'expired') stat.expired++;
          else stat.unknownDate = (stat.unknownDate || 0) + 1;
          continue;
        }
        candidates.push(it);
      }
      stat.scanned += candidates.length;

      // 登录态：额外抓评论区（评论区才是真实需求聚集地）
      if (connected) {
        for (const it of candidates.slice(0, 5)) {
          const cm = await socialFetch.fetchComments(pk, it, cred);
          if (!cm.ok) continue;
          cm.items.forEach(x => {
            const cf = freshness(x.at, now);
            if (!cf.fresh) { if (cf.reason === 'expired') stat.expired++; return; }
            stat.comments++;
            candidates.push({ platform: pk, title: '评论@' + String(it.title || '').slice(0, 30),
              text: x.text, url: it.url, publishedAt: x.at, isComment: true });
          });
        }
      }

      for (const c of candidates) {
        const judge = isLead(c.text);
        if (!judge.hit) continue;
        const reply = radar.replyFallback(judge.analysis, radar.deriveProfile({}, ''), '');
        const led = recordOutcome({
          companyId: companyId || '', kind: 'lead', title: c.title,
          detail: c.text.slice(0, 500), source: c.platform, sourceUrl: c.url,
          publishedAt: c.publishedAt || 0, score: judge.score, intent: judge.intent,
          // 2026-12-11 修复：replyFallback 返回的是 {comment, dm} 对象，
          // 直接 String(obj) 会得到 "[object Object]"，前端解析不出内容。
          // 这里统一序列化成 JSON 字符串存库，前端按 JSON 解析取 comment/dm。
          replyDraft: (typeof reply === 'string' ? reply : JSON.stringify(reply || {})).slice(0, 1000),
          status: 'NEW',
          isComment: !!c.isComment
        });
        if (led.skipped) continue;
        stat.leads++; summary.leads++;
        summary.items.push(led.outcome);
        const ch = recordOutcome({
          companyId: companyId || '', kind: 'task',
          title: '待确认回复：' + String(c.title || '').slice(0, 40),
          detail: '已识别潜在货代需求并拟好回复，请确认后发送。',
          source: c.platform, sourceUrl: c.url, relatedId: led.id, status: 'NEEDS_HUMAN',
          publishedAt: c.publishedAt || 0
        });
        if (!ch.skipped) { summary.needsHuman++; summary.items.push(ch.outcome); }
      }
    }
    summary.scanned += stat.scanned;
    summary.comments += stat.comments;
    summary.expired += stat.expired;
    if (stat.error) summary.errors.push(label + '：' + stat.error);
  }

  // 记录本轮时间（供「上次巡检」展示）
  const cursors = coll('intelCursors');
  cursors['last'] = { lastAt: now };
  persist();
  return summary;
}

/** 标记成果已处理。 */
function markHandled(id, by, status) {
  const o = coll('agentOutcomes')[id];
  if (!o) throw new Error('outcome_not_found');
  o.status = status || 'DONE'; o.handledBy = by || ''; o.handledAt = Date.now(); o.updatedAt = Date.now();
  persist(); return o;
}

/** 列表（公司隔离 + 可按 kind/status/source 过滤 + 时效过滤）。 */
function listOutcomes(opts) {
  opts = opts || {};
  let rows = Object.values(coll('agentOutcomes')).filter(o => !o.deleted);
  if (opts.companyId) rows = rows.filter(o => (o.companyId || '') === opts.companyId);
  if (opts.kind) rows = rows.filter(o => o.kind === opts.kind);
  if (opts.status) rows = rows.filter(o => o.status === opts.status);
  if (opts.source) rows = rows.filter(o => o.source === opts.source);
  if (opts.freshOnly) {
    const now = Date.now();
    rows = rows.filter(o => freshness(o.publishedAt || o.createdAt, now).fresh);
  }
  rows.sort((a, b) => (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0));
  const lim = Math.min(parseInt(opts.limit, 10) || 100, 500);
  return rows.slice(0, lim);
}

/** 概览统计。 */
function overview(companyId) {
  const rows = listOutcomes({ companyId, limit: 500 });
  const keys = socialFetch.platformKeys();
  // 2026-12-11 修复：平台管理员调用时 scope 传 undefined，但连接器凭证是按「用户实际 companyId」
  // 存的（connector-auth.cid 取 req.user.companyId）。若这里直接用 undefined 查，永远查不到，
  // 表现为「连了 Cookie 但 overview 说没连接」。这里对 undefined 做兼容：
  // 遍历所有公司的凭证，只要存在该平台的连接就算已连接。
  const credFor = pk => {
    if (companyId !== undefined && companyId !== null) return credOf(companyId, pk);
    // undefined：平台视角，看全局是否存在该平台凭证
    try {
      const all = require('./store').data.connectorAuths || {};
      const hit = Object.values(all).find(r => r && r.connectorKey === 'social-' + pk && r.credential);
      if (!hit) return { connected: false, cred: { mode: 'none', cookie: '', token: '' } };
      return { connected: true, cred: socialFetch.parseCredential(hit.credential) };
    } catch (e) { return { connected: false, cred: { mode: 'none', cookie: '', token: '' } }; }
  };
  const connected = keys.filter(pk => credFor(pk).connected);
  return {
    total: rows.length,
    leads: rows.filter(r => r.kind === 'lead').length,
    replies: rows.filter(r => r.status === 'REPLIED').length,
    needsHuman: rows.filter(r => r.status === 'NEEDS_HUMAN').length,
    bySource: rows.reduce((m, r) => { m[r.source || 'unknown'] = (m[r.source || 'unknown'] || 0) + 1; return m; }, {}),
    lastRunAt: (coll('intelCursors').last || {}).lastAt || 0,
    keywords: KEYWORDS,
    maxAgeDays: MAX_AGE_DAYS,
    health: lastHealth(),
    connectedPlatforms: connected,
    platforms: keys.map(pk => ({
      key: pk, label: socialFetch.platformLabel(pk),
      connected: connected.indexOf(pk) >= 0,
      publicSearch: socialFetch.canPublicSearch(pk)
    }))
  };
}

/**
 * 通道健康检查（2026-12-11）：逐个平台探一次，把「能用/不能用/为什么」记下来。
 * 为什么需要：各平台接口随时可能改版，失效时如果没人知道，采集会静默产出 0 条，
 * 用户以为「今天没需求」，实际是通道坏了。这里把状态显式暴露到 overview。
 * @returns {Promise<Object>} platform -> {ok, mode, items, error, checkedAt}
 */
async function healthCheck(companyId) {
  const now = Date.now();
  const out = {};
  for (const pk of socialFetch.platformKeys()) {
    const { connected, cred } = credOf(companyId, pk);
    const rec = { platform: pk, label: socialFetch.platformLabel(pk), connected,
      publicSearch: socialFetch.canPublicSearch(pk), ok: false, items: 0, error: '', checkedAt: now };
    if (!connected && !rec.publicSearch) { rec.error = 'need_login'; out[pk] = rec; continue; }
    try {
      const r = await socialFetch.fetchPlatform(pk, KEYWORDS[0] || '货代', cred);
      rec.ok = !!r.ok; rec.items = (r.items || []).length;
      rec.error = r.ok ? '' : (r.error || 'failed');
    } catch (e) { rec.error = String((e && e.message) || e); }
    out[pk] = rec;
  }
  const box = coll('intelHealth');
  box.last = { at: now, results: out };
  persist();
  return out;
}

/** 上次健康检查结果（不发起请求，供 overview 快速读取）。 */
function lastHealth() {
  const h = coll('intelHealth').last;
  return h && h.results ? h : null;
}

module.exports = {
  collectOnce, recordOutcome, markHandled, listOutcomes, overview,
  healthCheck, lastHealth,
  KEYWORDS, MAX_AGE_DAYS, freshness
};
