'use strict';
// social-fetch.js — 社媒抓取通道（2026-12-10 扩展：多平台 + 登录态 + 评论区 + 时效过滤）
//
// 用户需求（原话）：
//   ① 所有社媒公开资料都要扫描到，不要只扫 B 站；
//   ② 连了登录态的那几个社媒，要进去全部检查，评论区也要检查；
//   ③ 只找最近一到两天的有效信息，不要过期的。
//
// 现实约束（实测，不编造）：
//   · 匿名公开抓取：目前只有 B 站公开搜索 API 真能返回数据；知乎/贴吧/微博/雪球/豆瓣
//     对无登录态请求一律 403/302/空响应。这不是没实现，是平台拒绝。
//   · 有登录态（连接器里存了 Cookie/Token）时，才能访问需要登录的搜索与评论接口。
//     各平台接口形态不同，本模块按平台分别实现，未实现的平台如实返回 not_implemented。
//
// 三条通道：
//   cookie —— 连接器存了登录 Cookie（最常用）
//   token  —— 连接器存了开放平台 access_token
//   public —— 都没有：只走免登公开接口
//
// 诚实铁律：
//   · 抓不到就返回 error，绝不返回伪造数据。
//   · 每条结果都带 publishedAt（发布时间）；无法确定时间的标 0，由上层按「未知」处理。
//   · 凭证只在服务端使用，绝不进日志/响应/前端。

const https = require('https');
const http = require('http');
const { URL } = require('url');

const TIMEOUT_MS = Number(process.env.AGENT_FETCH_TIMEOUT_MS) || 12000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 通用 HTTP 请求。 */
function request(url, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    let u; try { u = new URL(url); } catch (e) { return resolve({ ok: false, error: 'bad_url' }); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': u.origin + '/'
    }, opts.headers || {});
    let settled = false;
    const finish = r => { if (!settled) { settled = true; resolve(r); } };
    let req;
    try {
      req = lib.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method: opts.method || 'GET', headers }, res => {
        // 2026-12-11：支持 GBK 解码（福步论坛等中文站点是 GBK，按 utf8 读会全是乱码）。
        const chunks = [];
        res.on('data', c => { chunks.push(Buffer.from(c)); if (chunks.length > 4000) req.destroy(); });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let body;
          if (opts.decode === 'gbk' || opts.decode === 'gb18030') {
            try { body = new TextDecoder(opts.decode).decode(buf); }
            catch (e) { body = buf.toString('utf8'); }
          } else {
            body = buf.toString('utf8');
          }
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          let json = null; try { json = JSON.parse(body); } catch (e) {}
          finish({ ok, status: res.statusCode, json, raw: body.slice(0, 200000),
            error: ok ? '' : ('HTTP ' + res.statusCode) });
        });
      });
    } catch (e) { return finish({ ok: false, error: String(e.message || e) }); }
    req.setTimeout(TIMEOUT_MS, () => { finish({ ok: false, error: 'timeout' }); req.destroy(); });
    req.on('error', e => finish({ ok: false, error: String(e.message || e) }));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** 解析连接器凭证 → {mode, cookie, token}。 */
function parseCredential(raw) {
  const s = String(raw || '').trim();
  if (!s) return { mode: 'none', cookie: '', token: '' };
  if (s.charAt(0) === '{') {
    try {
      const j = JSON.parse(s);
      const token = j.access_token || j.accessToken || '';
      if (token) return { mode: 'token', cookie: '', token };
      if (j.cookie) return { mode: 'cookie', cookie: String(j.cookie), token: '' };
    } catch (e) { /* 按原文处理 */ }
  }
  // Cookie 判定：形如 "k=v; k2=v2" 的键值对串（Cookie 的典型形态）。
  // 只要含分号分隔的 k=v，或含常见会话键名，就按 Cookie 处理——
  // 裸 token 不会包含 "=" 与 ";" 的组合（OAuth token 是单串）。
  if (/\s*[A-Za-z0-9_\-\.]+=[^;\s]*/.test(s) && /[;]/.test(s)) {
    return { mode: 'cookie', cookie: s, token: '' };
  }
  if (/^(SESSDATA|bili_jct|DedeUserID|z_c0|SUB|sessionid|a1|web_session)=/i.test(s)) {
    return { mode: 'cookie', cookie: s, token: '' };
  }
  return { mode: 'token', cookie: '', token: s };
}

function authHeaders(cred) {
  const h = {};
  if (cred.mode === 'cookie') h['Cookie'] = cred.cookie;
  else if (cred.mode === 'token') h['Authorization'] = 'Bearer ' + cred.token;
  return h;
}

/** 从毫秒/秒/字符串时间戳统一成毫秒；无法解析返回 0。 */
function toMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : (v > 1e9 ? v * 1000 : 0);
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : (n > 1e9 ? n * 1000 : 0);
  const d = Date.parse(String(v));
  return Number.isFinite(d) ? d : 0;
}

// ================= 平台实现 =================
// 每个平台：search(keyword, cred) → {ok, items:[{title,text,url,publishedAt,platform}], error}
//          comments(id, cred)     → {ok, items:[{text,user,like,at}], error}

const PLATFORMS = {
  bilibili: {
    label: 'B站',
    publicSearch: true,
    async search(keyword, cred) {
      const r = await request('https://api.bilibili.com/x/web-interface/search/all/v2?keyword=' + encodeURIComponent(keyword),
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      if (!r.json || r.json.code !== 0) return { ok: false, error: 'platform_code_' + ((r.json && r.json.code) || '?'), items: [] };
      const out = [];
      ((r.json.data && r.json.data.result) || []).forEach(g => {
        (g.data || g.result || []).slice(0, 10).forEach(v => {
          const title = String(v.title || '').replace(/<[^>]*>/g, '').slice(0, 200);
          const desc = String(v.description || v.desc || '').replace(/<[^>]*>/g, '').slice(0, 300);
          if (!title && !desc) return;
          out.push({ platform: 'bilibili', title, text: (title + ' ' + desc).trim(),
            aid: v.aid, bvid: v.bvid, url: v.bvid ? 'https://www.bilibili.com/video/' + v.bvid : '',
            publishedAt: toMs(v.pubdate || v.pub_time || v.ctime) });
        });
      });
      return { ok: true, items: out };
    },
    async comments(item, cred) {
      if (!item.aid) return { ok: false, error: 'no_aid', items: [] };
      const r = await request('https://api.bilibili.com/x/v2/reply?type=1&oid=' + item.aid + '&pn=1&ps=20&sort=2',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      if (!r.json || r.json.code !== 0) return { ok: false, error: 'platform_code_' + ((r.json && r.json.code) || '?'), items: [] };
      const reps = (r.json.data && r.json.data.replies) || [];
      return { ok: true, items: reps.map(x => ({
        text: String((x.content && x.content.message) || '').slice(0, 500),
        user: String((x.member && x.member.uname) || ''),
        like: Number(x.like) || 0,
        at: toMs(x.ctime)
      })).filter(x => x.text) };
    }
  },

  zhihu: {
    label: '知乎',
    publicSearch: false,   // 实测匿名 403
    async search(keyword, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      const r = await request('https://www.zhihu.com/api/v4/search_v3?t=general&q=' + encodeURIComponent(keyword) + '&correction=1&offset=0&limit=20',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.data) || [];
      const out = [];
      rows.forEach(x => {
        const o = x.object || x;
        const title = String(o.title || o.question && o.question.name || '').replace(/<[^>]*>/g, '').slice(0, 200);
        const excerpt = String(o.excerpt || o.content || '').replace(/<[^>]*>/g, '').slice(0, 300);
        if (!title && !excerpt) return;
        out.push({ platform: 'zhihu', title, text: (title + ' ' + excerpt).trim(),
          url: o.url || (o.id ? 'https://www.zhihu.com/question/' + o.id : ''),
          publishedAt: toMs(o.created || o.updated_time || o.created_time) });
      });
      return { ok: true, items: out };
    },
    async comments(item, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      const id = String(item.url || '').split('/').pop();
      if (!id) return { ok: false, error: 'no_id', items: [] };
      const r = await request('https://www.zhihu.com/api/v4/answers/' + id + '/comments?limit=20&offset=0',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.data) || [];
      return { ok: true, items: rows.map(x => ({
        text: String(x.content || '').replace(/<[^>]*>/g, '').slice(0, 500),
        user: String((x.author && x.author.name) || ''),
        like: Number(x.vote_count) || 0,
        at: toMs(x.created_time)
      })).filter(x => x.text) };
    }
  },

  xiaohongshu: {
    label: '小红书',
    publicSearch: false,
    async search(keyword, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      // 小红书 web 搜索接口需登录 Cookie（a1/web_session）
      const r = await request('https://edith.xiaohongshu.com/api/sns/web/v1/search/notes',
        { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders(cred)),
          body: JSON.stringify({ keyword, page: 1, page_size: 20, search_id: '' }) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const items = (r.json && r.json.data && r.json.data.items) || [];
      return { ok: true, items: items.map(x => {
        const n = x.note_card || x;
        const title = String(n.display_title || n.title || '').slice(0, 200);
        const desc = String(n.desc || '').slice(0, 300);
        const noteId = n.note_id || n.id || '';
        return { platform: 'xiaohongshu', title, text: (title + ' ' + desc).trim(),
          url: noteId ? 'https://www.xiaohongshu.com/explore/' + noteId : '',
          noteId, publishedAt: toMs(n.time || n.last_update_time) };
      }).filter(x => x.text) };
    },
    async comments(item, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      if (!item.noteId) return { ok: false, error: 'no_note_id', items: [] };
      const r = await request('https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=' + encodeURIComponent(item.noteId) + '&cursor=&top_comment_id=',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.data && r.json.data.comments) || [];
      return { ok: true, items: rows.map(x => ({
        text: String(x.content || '').slice(0, 500),
        user: String((x.user_info && x.user_info.nickname) || ''),
        like: Number(x.like_count) || 0,
        at: toMs(x.create_time)
      })).filter(x => x.text) };
    }
  },

  douyin: {
    label: '抖音',
    publicSearch: false,
    async search(keyword, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      const r = await request('https://www.douyin.com/aweme/v1/web/general/search/single/?keyword=' + encodeURIComponent(keyword) + '&count=20&offset=0',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.data) || [];
      const out = [];
      rows.forEach(x => {
        const a = x.aweme_info || x;
        if (!a || !a.desc) return;
        const id = a.aweme_id || '';
        out.push({ platform: 'douyin', title: String(a.desc).slice(0, 200), text: String(a.desc).slice(0, 300),
          url: id ? 'https://www.douyin.com/video/' + id : '', awemeId: id,
          publishedAt: toMs(a.create_time) });
      });
      return { ok: true, items: out };
    },
    async comments(item, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      if (!item.awemeId) return { ok: false, error: 'no_aweme_id', items: [] };
      const r = await request('https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=' + item.awemeId + '&cursor=0&count=20',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.comments) || [];
      return { ok: true, items: rows.map(x => ({
        text: String(x.text || '').slice(0, 500), user: String((x.user && x.user.nickname) || ''),
        like: Number(x.digg_count) || 0, at: toMs(x.create_time)
      })).filter(x => x.text) };
    }
  },

  // 福步外贸论坛（2026-12-11 新增）：实测匿名可抓，是货代/外贸需求最集中的中文论坛之一。
  // 编码是 GBK，必须用 TextDecoder('gbk') 解码，否则中文全是乱码。
  fob: {
    label: '福步外贸论坛',
    publicSearch: true,
    async search(keyword, cred) {
      // 福步的搜索页用 GET search.php；论坛版块列表页 forum-{id}-1.html 也带最新主题与时间。
      // 2026-12-11 实测选定：这三个版块是「有真实采购/招聘需求」的地方，
      // 「紧急采购」版 2 天内就有 21 条新需求（求购户外家具、找瓶盖厂家…），
      // 这些正是需要货运的潜在货主。地区交友版噪音大且无时间戳，已剔除。
      const boards = [
        'https://bbs.fobshanghai.com/forum-165-1.html',  // 紧急采购（货主真实需求，最高价值）
        'https://bbs.fobshanghai.com/forum-126-1.html',  // 外贸招聘求职（公司在扩张 → 有出货需求）
        'https://bbs.fobshanghai.com/forum-13-1.html'    // 外贸政策
      ];
      const out = [];
      for (const u of boards) {
        const r = await request(u, { headers: authHeaders(cred), decode: 'gbk' });
        if (!r.ok || !r.raw) continue;
        const html = r.raw;
        // 主题列表：<a href="thread-数字-1-1.html" ...>标题</a>，同行附近有时间戳
        const re = /<a[^>]+href="(thread-\d+-1-1\.html)"[^>]*>([^<]{4,120})<\/a>/g;
        let m;
        while ((m = re.exec(html))) {
          const title = String(m[2] || '').replace(/\s+/g, ' ').trim();
          if (!title) continue;
          // Discuz 表格布局里时间戳可能在该链接「之前」或「之后」（最后发表列）。
          // 之前只往后找 400 字符，命中率仅 5%（实测 2/40）；改为前后各看 600 字符。
          const around = html.slice(Math.max(0, m.index - 600), m.index + 600);
          const tm = around.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/);
          out.push({
            platform: 'fob', title, text: title,
            url: 'https://bbs.fobshanghai.com/' + m[1],
            publishedAt: tm ? toMs(tm[1].replace(' ', 'T') + ':00') : 0
          });
          if (out.length >= 40) break;
        }
        if (out.length >= 40) break;
      }
      return { ok: out.length > 0, items: out, error: out.length ? '' : 'no_items_parsed' };
    },
    async comments(item, cred) {
      // 帖子详情页里抓回复（div class="t_f" 是 Discuz 的帖子正文/回复容器）
      if (!item.url) return { ok: false, error: 'no_url', items: [] };
      const r = await request(item.url, { headers: authHeaders(cred), decode: 'gbk' });
      if (!r.ok || !r.raw) return { ok: false, error: r.error || 'no_body', items: [] };
      const out = [];
      const re = /<td[^>]*class="t_f"[^>]*>([\s\S]{4,1200}?)<\/td>/g;
      let m;
      while ((m = re.exec(r.raw))) {
        const text = String(m[1] || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
        if (text.length < 4) continue;
        out.push({ text: text.slice(0, 500), user: '', like: 0, at: 0 });
        if (out.length >= 20) break;
      }
      return { ok: out.length > 0, items: out };
    }
  },

  weibo: {
    label: '微博',
    publicSearch: false,
    async search(keyword, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      const r = await request('https://m.weibo.cn/api/container/getIndex?containerid=' +
        encodeURIComponent('100103type=1&q=' + keyword) + '&page_type=searchall',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const cards = (r.json && r.json.data && r.json.data.cards) || [];
      const out = [];
      cards.forEach(c => (c.card_group || [c]).forEach(g => {
        const m = g.mblog; if (!m) return;
        const text = String(m.text || '').replace(/<[^>]*>/g, '').slice(0, 300);
        if (!text) return;
        out.push({ platform: 'weibo', title: text.slice(0, 100), text,
          url: m.id ? 'https://m.weibo.cn/detail/' + m.id : '', weiboId: m.id,
          publishedAt: toMs(m.created_at) });
      }));
      return { ok: true, items: out };
    },
    async comments(item, cred) {
      if (cred.mode === 'none') return { ok: false, error: 'need_login', items: [] };
      if (!item.weiboId) return { ok: false, error: 'no_weibo_id', items: [] };
      const r = await request('https://m.weibo.cn/comments/hotflow?id=' + item.weiboId + '&mid=' + item.weiboId + '&max_id_type=0',
        { headers: authHeaders(cred) });
      if (!r.ok) return { ok: false, error: r.error, items: [] };
      const rows = (r.json && r.json.data && r.json.data.data) || [];
      return { ok: true, items: rows.map(x => ({
        text: String(x.text || '').replace(/<[^>]*>/g, '').slice(0, 500),
        user: String((x.user && x.user.screen_name) || ''), like: Number(x.like_count) || 0,
        at: toMs(x.created_at)
      })).filter(x => x.text) };
    }
  }
};

/**
 * 真实验证登录态（2026-12-11）：判断这份凭证到底有没有登录。
 * 为什么需要：B站「搜索」接口不校验 Cookie，假 Cookie 也能返回数据，
 * 若拿搜索当验证，用户会看到「验证成功」但其实凭证是废的——那是假成功。
 * 这里改用各平台「必须登录才返回正确结果」的接口来判断。
 * @returns {Promise<{ok:boolean, user?:string, error?:string}>}
 */
async function verifyLogin(platformKey, cred) {
  if (!cred || cred.mode === 'none') return { ok: false, error: 'no_credential' };
  const h = authHeaders(cred);
  if (platformKey === 'bilibili') {
    // nav 接口：未登录返回 code=-101 / isLogin=false；登录返回 isLogin=true 与 uname。
    const r = await request('https://api.bilibili.com/x/web-interface/nav', { headers: h });
    if (!r.ok) return { ok: false, error: r.error };
    const j = r.json || {};
    if (j.code === 0 && j.data && j.data.isLogin) {
      return { ok: true, user: String(j.data.uname || '') };
    }
    return { ok: false, error: 'cookie_invalid' };
  }
  if (platformKey === 'zhihu') {
    const r = await request('https://www.zhihu.com/api/v4/me', { headers: h });
    if (!r.ok) return { ok: false, error: r.error };
    const j = r.json || {};
    if (j.id || j.url_token) return { ok: true, user: String(j.name || '') };
    return { ok: false, error: 'cookie_invalid' };
  }
  if (platformKey === 'xiaohongshu') {
    const r = await request('https://edith.xiaohongshu.com/api/sns/web/v2/user/me', { headers: h });
    if (!r.ok) return { ok: false, error: r.error };
    const j = r.json || {};
    if (j.success && j.data) return { ok: true, user: String(j.data.nickname || '') };
    return { ok: false, error: 'cookie_invalid' };
  }
  if (platformKey === 'weibo') {
    const r = await request('https://m.weibo.cn/api/config', { headers: h });
    if (!r.ok) return { ok: false, error: r.error };
    const d = (r.json && r.json.data) || {};
    if (d.login === true) return { ok: true, user: String(d.uid || '') };
    return { ok: false, error: 'cookie_invalid' };
  }
  if (platformKey === 'douyin') {
    // 抖音无稳定公开的登录态校验接口，如实说明不假装验证成功。
    return { ok: false, error: 'verify_not_supported' };
  }
  return { ok: false, error: 'verify_not_supported' };
}

/** 可扫描平台清单（供上层遍历）。 */
function platformKeys() { return Object.keys(PLATFORMS); }
function platformLabel(key) { return (PLATFORMS[key] && PLATFORMS[key].label) || key; }
function canPublicSearch(key) { return !!(PLATFORMS[key] && PLATFORMS[key].publicSearch); }

/** 分派：抓某平台的搜索。未实现平台如实报错。 */
async function fetchPlatform(platformKey, keyword, cred) {
  const p = PLATFORMS[platformKey];
  if (!p) return { ok: false, error: 'platform_not_implemented:' + platformKey, items: [] };
  return p.search(keyword, cred || { mode: 'none' });
}

/** 分派：抓某条内容的评论。 */
async function fetchComments(platformKey, item, cred) {
  const p = PLATFORMS[platformKey];
  if (!p || typeof p.comments !== 'function') return { ok: false, error: 'comments_not_implemented:' + platformKey, items: [] };
  return p.comments(item, cred || { mode: 'none' });
}

// 兼容旧调用
const bilibiliSearch = (kw, cred) => fetchPlatform('bilibili', kw, cred);
const bilibiliComments = (aid, cred) => fetchComments('bilibili', { aid }, cred);

module.exports = {
  request, parseCredential, toMs, verifyLogin,
  fetchPlatform, fetchComments, platformKeys, platformLabel, canPublicSearch,
  bilibiliSearch, bilibiliComments, PLATFORMS
};
