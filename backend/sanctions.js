// 蓝海 B3 · 制裁/实体名单筛查（docs/site-spec-blueocean-sanctions.md）
// 领域模块：归一化 + 匹配内核 + 留痕去重 + 5 个名单解析器 + 在线拉取 + 列表/处置。
// 零新 npm 依赖：XML/CSV 全部手写解析，不引 xml2js/cheerio。
// 复用：store(data/persist/newId)、notify(httpError/logOp/parsePage/isMember)。

const { data, persist, newId } = require('./store');
const notify = require('./notify');
const { httpError, logOp, parsePage, isMember, canAccessProject } = notify;
const crypto = require('crypto');
const https = require('https');
const http = require('http');

// ===== 常量（集中在顶部，便于调参，不散落）=====
const FUZZY_MIN_LEN = 6;   // 模糊匹配生效的最短串长度
const FUZZY_MAX_DIST = 1;  // 模糊匹配允许的最大编辑距离
const MAX_CONTENT = 30 * 1024 * 1024; // 上传内容上限约 30MB
const PULL_TIMEOUT = 15000; // 在线拉取超时 15s
const SOURCES = ['OFAC', 'UN', 'EU', 'UK', 'CN', 'CUSTOM'];
const FORMATS = ['XML_OFAC', 'XML_UN', 'CSV_EU', 'CSV_UK', 'JSON'];
const ENTITY_TYPES = ['ENTITY', 'INDIVIDUAL', 'VESSEL', 'AIRCRAFT'];
// 常见公司/组织形式后缀 token（归一化时剔除，避免 "ACME CO LTD" 与 "ACME" 判不中）
const SUFFIX_TOKENS = new Set([
  'CO', 'LTD', 'LLC', 'INC', 'GMBH', 'CORP', 'LIMITED', 'SA', 'SAS', 'SARL', 'BV', 'NV', 'AG',
  'PTE', 'PTY', 'PLC', 'JSC', 'OJSC', 'PJSC', 'CJSC', 'LLP', 'LP', 'COMPANY', 'CORPORATION',
  'INCORPORATED', 'BVBA', 'AB', 'AS', 'OY', 'KG', 'SRL', 'SPA'
]);

// ===== 4.1 归一化规则 =====
function normalizeName(s) {
  if (s == null) return '';
  let out = String(s);
  // 1. 全角 → 半角（0xFF01-0xFF5E → 0x0021-0x007E）
  out = out.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  out = out.replace(/　/g, ' '); // 全角空格 → 半角空格
  out = out.toUpperCase();
  // 2. 去除标点：保留字母数字、CJK、空格；其余替换为空格，再压缩为单空格
  out = out.replace(/[^0-9A-Z一-鿿\s]/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  // 3. 去除公司/组织形式后缀 token
  const toks = out.split(' ').filter(t => t && !SUFFIX_TOKENS.has(t));
  return toks.join(' ');
}

// ===== 编辑距离（Levenshtein，仅短串用）=====
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}

// ===== 4.2 匹配：EXACT=1.0；FUZZY 三规则（score 按规则递减）=====
// 子序列判定：short 的字符按序出现在 long 中（覆盖 INTL↔INTERNATIONAL 这类缩写展开；子串是其特例）
function isSubsequence(short, long) {
  let i = 0;
  for (let j = 0; j < long.length && i < short.length; j++) {
    if (short[i] === long[j]) i++;
  }
  return i === short.length;
}
function fuzzyMatch(a, b) {
  if (a === b) return { type: 'EXACT', score: 1.0 };
  const minLen = Math.min(a.length, b.length);
  if (minLen < FUZZY_MIN_LEN) return null; // 短串过短不模糊匹配
  // ① 归一化后互为包含（较短者长度 ≥6）：短串每个 token（长度≥3）均为长串某 token 的子序列（覆盖 INTL↔INTERNATIONAL 缩写展开）
  const shortS = a.length <= b.length ? a : b;
  const longS = a.length <= b.length ? b : a;
  const shortToks = shortS.split(' ').filter(Boolean);
  const longToks = longS.split(' ').filter(Boolean);
  if (shortToks.length && shortToks.every(t => t.length >= 3 && longToks.some(l => isSubsequence(t, l)))) {
    return { type: 'FUZZY', score: 0.9 };
  }
  // ② token 集合排序后相等（词序不同）
  const sa = a.split(' ').filter(Boolean).sort().join(' ');
  const sb = b.split(' ').filter(Boolean).sort().join(' ');
  if (sa === sb) return { type: 'FUZZY', score: 0.85 };
  // ③ 归一化编辑距离 ≤1（短串 ≥6）
  if (levenshtein(a, b) <= FUZZY_MAX_DIST) return { type: 'FUZZY', score: 0.8 };
  return null;
}

// 对单条 entry（含 nameNorm + aliasNorms）匹配被筛查名，返回最佳 {type,score}|null
function matchName(subjectNorm, entry) {
  const cands = [entry.nameNorm, ...(entry.aliasNorms || [])].filter(Boolean);
  let best = null;
  for (const c of cands) {
    if (!c) continue;
    if (subjectNorm === c) return { type: 'EXACT', score: 1.0 };
    const m = fuzzyMatch(subjectNorm, c);
    if (m && (!best || m.score > best.score)) best = m;
  }
  return best;
}

// ===== 集合访问（防御式，避免既有 data.json 缺键崩服）=====
function activeLists() {
  return Object.values(data.sanctionLists || {}).filter(l => !l.deleted);
}
function entriesOfList(listId) {
  return Object.values(data.sanctionEntries || {}).filter(e => e.listId === listId && !e.deleted);
}

// ===== 匹配内核 + 留痕去重（S5 / S6 共用）=====
// 返回 { hits: SanctionHit[] }（含命中或已存在 PENDING/RELEASED 的留痕）
function screenOne(user, opts) {
  const name = String(opts.name == null ? '' : opts.name).trim();
  const subjectNorm = normalizeName(name);
  if (!subjectNorm || subjectNorm.length > 200) throw httpError(400, 'invalid_name');
  const lists = activeLists();
  if (lists.length === 0) throw httpError(400, 'no_active_list');
  const companyId = user.companyId;
  const subjectType = (opts.subjectType || 'CUSTOM').toUpperCase();
  const subjectId = opts.subjectId || null;
  const country = opts.country || null;

  // 遍历全部未删版本条目，收集命中（同 matchedEntryId 仅留最高分）
  const seen = {};
  for (const list of lists) {
    for (const e of entriesOfList(list.id)) {
      const m = matchName(subjectNorm, e);
      if (!m) continue;
      if (seen[e.id]) { if (m.score > seen[e.id].score) seen[e.id] = m; }
      else seen[e.id] = m;
    }
  }

  const now = Date.now();
  const hits = [];
  const dedupBase = subjectId ? subjectId : ('__name__' + subjectNorm);
  for (const eid of Object.keys(seen)) {
    const entry = data.sanctionEntries[eid];
    if (!entry) continue;
    const m = seen[eid];
    const dedupKey = dedupBase + '|' + eid;
    // 去重：同 subjectId/name + matchedEntryId 在 PENDING/RELEASED 下已存在则跳过，仅更新 screenedAt
    let existing = null;
    for (const h of Object.values(data.sanctionHits || {})) {
      if (h.deleted) continue;
      if (h.companyId !== companyId) continue;
      const hKey = h.subjectId ? (h.subjectId + '|' + h.matchedEntryId)
        : ('__name__' + normalizeName(h.subjectName) + '|' + h.matchedEntryId);
      if (hKey === dedupKey && (h.status === 'PENDING' || h.status === 'RELEASED')) { existing = h; break; }
    }
    if (existing) {
      existing.screenedAt = now;
      hits.push(existing);
      continue;
    }
    const hit = {
      id: newId('snh'),
      companyId,
      subjectType,
      subjectId,
      subjectName: name,
      matchedEntryId: eid,
      listId: entry.listId,
      listVersion: (data.sanctionLists[entry.listId] || {}).version || '',
      matchType: m.type,
      score: m.score,
      status: 'PENDING',
      handledBy: null,
      handledAt: null,
      handleNote: null,
      screenedBy: user.id,
      screenedAt: now,
      deleted: false
    };
    data.sanctionHits[hit.id] = hit;
    hits.push(hit);
  }
  persist();
  return { hits };
}

// ===== 在线拉取（D2，默认关；仅管理员手动触发，无定时任务）=====
function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(httpError(400, 'invalid_url')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(httpError(400, 'invalid_url'));
    const proto = u.protocol === 'https:' ? https : http;
    const req = proto.get(u.href, res => {
      if (!res.statusCode || res.statusCode !== 200) { res.resume(); return reject(httpError(502, 'pull_failed')); }
      let chunks = ''; let size = 0;
      res.setEncoding('utf8');
      res.on('data', d => {
        size += d.length;
        if (size > MAX_CONTENT) { res.destroy(); return reject(httpError(400, 'payload_too_large')); }
        chunks += d;
      });
      res.on('end', () => resolve(chunks));
    });
    req.on('error', () => reject(httpError(502, 'pull_failed')));
    req.setTimeout(PULL_TIMEOUT, () => { req.destroy(); reject(httpError(502, 'pull_failed')); });
  });
}

// ===== S1 导入名单版本（UPLOAD / PULL 双模式）=====
async function importList(user, body) {
  const b = body || {};
  const source = String(b.source || '').toUpperCase();
  const format = String(b.format || '').toUpperCase();
  if (!SOURCES.includes(source)) throw httpError(400, 'invalid_source');
  if (!FORMATS.includes(format)) throw httpError(400, 'invalid_format');
  const mode = String(b.mode || 'UPLOAD').toUpperCase();

  let content = '';
  let fileHash = '';
  if (mode === 'PULL') {
    const pull = data.sanctionPull || { enabled: false, urls: {} };
    if (!pull.enabled) throw httpError(400, 'pull_disabled');
    const url = (pull.urls || {})[source];
    if (!url) throw httpError(400, 'invalid_url');
    content = await fetchUrl(url);
    fileHash = crypto.createHash('sha256').update(content).digest('hex');
  } else {
    content = typeof b.content === 'string' ? b.content : '';
    if (!content) throw httpError(400, 'empty_content');
    if (content.length > MAX_CONTENT) throw httpError(413, 'payload_too_large');
    fileHash = crypto.createHash('sha256').update(content).digest('hex');
  }

  let parsed;
  try {
    if (format === 'XML_OFAC') parsed = parseOfacXml(content);
    else if (format === 'XML_UN') parsed = parseUnXml(content);
    else if (format === 'CSV_EU') parsed = parseEuCsv(content);
    else if (format === 'CSV_UK') parsed = parseUkCsv(content);
    else parsed = parseJsonEntries(content);
  } catch (e) {
    throw httpError(400, 'parse_failed');
  }
  if (!parsed || parsed.total === 0) throw httpError(400, 'parse_failed');
  if (parsed.failed / parsed.total > 0.5) throw httpError(400, 'parse_failed'); // 失败率 >50% 整包拒绝

  const listId = newId('snl');
  const version = String(b.version || '').trim() || (source + '-' + new Date().toISOString().slice(0, 10));
  let entryCount = 0;
  for (const item of parsed.entries) {
    if (!item.primaryName) continue;
    const entityType = ENTITY_TYPES.includes((item.entityType || 'ENTITY').toUpperCase())
      ? (item.entityType || 'ENTITY').toUpperCase() : 'ENTITY';
    const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
      .map(a => String(a).trim()).filter(Boolean).slice(0, 20);
    const entry = {
      id: newId('sne'),
      listId,
      source,
      refNo: String(item.refNo || ''),
      entityType,
      primaryName: String(item.primaryName),
      aliases,
      nameNorm: normalizeName(item.primaryName),
      aliasNorms: aliases.map(normalizeName).filter(Boolean),
      country: String(item.country || ''),
      address: String(item.address || ''),
      program: String(item.program || ''),
      listedOn: String(item.listedOn || ''),
      extra: item.extra || {},
      deleted: false
    };
    data.sanctionEntries[entry.id] = entry;
    entryCount++;
  }
  if (entryCount === 0) throw httpError(400, 'parse_failed');

  const now = Date.now();
  const list = {
    id: listId,
    source,
    version,
    entryCount,
    fileHash,
    importedBy: user.id,
    importedAt: now,
    note: String(b.note || ''),
    deleted: false,
    updatedAt: now
  };
  data.sanctionLists[listId] = list;
  persist();

  const sample = parsed.entries.filter(e => e.primaryName).slice(0, 5).map(e => ({
    primaryName: e.primaryName,
    entityType: (e.entityType || 'ENTITY').toUpperCase(),
    aliases: (Array.isArray(e.aliases) ? e.aliases : []).slice(0, 5),
    refNo: String(e.refNo || ''),
    country: String(e.country || ''),
    program: String(e.program || '')
  }));
  return { list, parsed: entryCount, skipped: parsed.failed, sample };
}

// ===== S2 名单版本列表 =====
function listVersions(query) {
  const q = query || {};
  let list = Object.values(data.sanctionLists || {});
  if (q.source) list = list.filter(l => l.source === String(q.source).toUpperCase());
  if (q.keyword) {
    const k = String(q.keyword).toLowerCase();
    list = list.filter(l =>
      (l.version || '').toLowerCase().includes(k) || (l.note || '').toLowerCase().includes(k));
  }
  list.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  const { page, pageSize } = parsePage(q);
  const total = list.length;
  const paged = list.slice((page - 1) * pageSize, page * pageSize);
  return { lists: paged, total, page, pageSize };
}

// ===== S3 版本详情 + 条目分页/搜索 =====
function listEntries(lid, query) {
  const list = data.sanctionLists[lid];
  if (!list) throw httpError(404, 'not_found');
  let entries = entriesOfList(lid);
  const q = query || {};
  if (q.keyword) {
    const k = String(q.keyword).toLowerCase();
    entries = entries.filter(e =>
      (e.primaryName || '').toLowerCase().includes(k) ||
      (e.aliases || []).some(a => a.toLowerCase().includes(k)) ||
      (e.refNo || '').toLowerCase().includes(k));
  }
  if (q.entityType) entries = entries.filter(e => e.entityType === String(q.entityType).toUpperCase());
  entries.sort((a, b) => (a.primaryName || '').localeCompare(b.primaryName || ''));
  const { page, pageSize } = parsePage(q);
  const total = entries.length;
  const paged = entries.slice((page - 1) * pageSize, page * pageSize);
  return { list, entries: paged, total, page, pageSize };
}

// ===== S4 软删名单版本 + 级联软删条目 =====
function softDeleteList(lid) {
  const list = data.sanctionLists[lid];
  if (!list) throw httpError(404, 'not_found');
  list.deleted = true;
  list.updatedAt = Date.now();
  for (const e of entriesOfList(lid)) e.deleted = true; // 级联软删（sanctionHits 冗余快照保证历史可查）
  persist();
  return { ok: true };
}

// ===== S6 批量筛查订单全部相关方（复用 S5 匹配内核）=====
function screenProject(user, pid, opts) {
  const project = data.projects && data.projects[pid];
  if (!project) throw httpError(404, 'not_found');
  if (!canAccessProject(user, pid)) throw httpError(404, 'not_found');
  if (activeLists().length === 0) throw httpError(400, 'no_active_list');

  const companyId = user.companyId;
  const types = (opts && opts.subjectTypes)
    ? opts.subjectTypes.map(t => t.toUpperCase())
    : ['STAKEHOLDER', 'CONTACT', 'SUPPLIER', 'CARRIER'];

  const subjects = [];
  let screenedCount = 0;
  let hitCount = 0;

  function addSubjects(arr, subjectType) {
    if (!types.includes(subjectType)) return;
    for (const rec of arr) {
      const name = String(rec.name || rec.company || '').trim();
      if (!name) continue;
      screenedCount++;
      const r = screenOne(user, { name, subjectType, subjectId: rec.id, country: rec.country || null });
      const hs = r.hits || [];
      hitCount += hs.length;
      subjects.push({ subjectType, subjectId: rec.id, subjectName: name, hits: hs });
    }
  }

  if (types.includes('STAKEHOLDER')) {
    const sts = Object.values(data.stakeholders || {})
      .filter(s => !s.deleted && s.projectId === pid && (s.name || '').trim());
    addSubjects(sts, 'STAKEHOLDER');
  }
  if (types.includes('CONTACT')) {
    const cts = Object.values(data.contacts || {})
      .filter(c => !c.deleted && c.projectId === pid && (c.name || '').trim());
    addSubjects(cts, 'CONTACT');
  }
  if (types.includes('SUPPLIER')) {
    // §4.3：供应商按 ownerId === 本公司取（不沿用未过滤口径）
    const sps = Object.values(data.suppliers || {})
      .filter(s => !s.deleted && s.ownerId === companyId && (s.name || '').trim());
    addSubjects(sps, 'SUPPLIER');
  }
  if (types.includes('CARRIER')) {
    // 船司为全球共享主数据，按名称匹配；v1 取全部未删船司
    const crs = Object.values(data.carriers || {})
      .filter(c => !c.deleted && (c.name || '').trim());
    addSubjects(crs, 'CARRIER');
  }
  return { projectId: pid, screenedCount, hitCount, subjects };
}

// ===== S7 本公司命中留痕列表（含条目摘要）=====
function listHits(user, query) {
  const q = query || {};
  let hits = Object.values(data.sanctionHits || {})
    .filter(h => !h.deleted && h.companyId === user.companyId);
  if (q.status) hits = hits.filter(h => h.status === String(q.status).toUpperCase());
  if (q.subjectType) hits = hits.filter(h => h.subjectType === String(q.subjectType).toUpperCase());
  if (q.matchType) hits = hits.filter(h => h.matchType === String(q.matchType).toUpperCase());
  if (q.keyword) {
    const k = String(q.keyword).toLowerCase();
    hits = hits.filter(h => {
      if ((h.subjectName || '').toLowerCase().includes(k)) return true;
      const e = data.sanctionEntries[h.matchedEntryId];
      if (!e) return false;
      if ((e.primaryName || '').toLowerCase().includes(k)) return true;
      if ((e.refNo || '').toLowerCase().includes(k)) return true;
      return false;
    });
  }
  hits.sort((a, b) => {
    if (a.status === 'PENDING' && b.status !== 'PENDING') return -1;
    if (b.status === 'PENDING' && a.status !== 'PENDING') return 1;
    return (b.screenedAt || 0) - (a.screenedAt || 0);
  });
  const { page, pageSize } = parsePage(q);
  const total = hits.length;
  const paged = hits.slice((page - 1) * pageSize, page * pageSize);
  const out = paged.map(h => {
    const e = data.sanctionEntries[h.matchedEntryId] || {};
    return Object.assign({}, h, {
      entry: {
        primaryName: e.primaryName, aliases: e.aliases, source: e.source,
        refNo: e.refNo, program: e.program, listVersion: h.listVersion
      }
    });
  });
  return { hits: out, total, page, pageSize };
}

// ===== S8 处置命中（RELEASED / BLOCKED）=====
function disposeHit(user, hid, body) {
  const hit = data.sanctionHits[hid];
  if (!hit || hit.deleted) throw httpError(404, 'not_found');
  if (hit.companyId !== user.companyId) throw httpError(404, 'not_found'); // 跨公司 404，不泄露存在性
  const status = String((body && body.status) || '').toUpperCase();
  if (status !== 'RELEASED' && status !== 'BLOCKED') throw httpError(400, 'invalid_status');
  const note = String((body && body.handleNote) || '').trim();
  if (note.length < 2) throw httpError(400, 'note_required');
  if (hit.status === status) throw httpError(409, 'hit_resolved'); // 已按相同状态处置过
  hit.status = status;
  hit.handleNote = note;
  hit.handledBy = user.id;
  hit.handledAt = Date.now();
  logOp(user, { op: 'sanction_hit_dispose', hitId: hid, status, note });
  persist();
  return { hit };
}

// ===== S9 在线拉取配置 =====
function getPullConfig() {
  return data.sanctionPull || { enabled: false, urls: {} };
}
function setPullConfig(body) {
  const b = body || {};
  const enabled = !!b.enabled;
  const urls = {};
  if (b.urls && typeof b.urls === 'object') {
    for (const k of Object.keys(b.urls)) {
      const v = String(b.urls[k] || '').trim();
      if (!v) continue; // 传空串 = 清空该源
      let u; try { u = new URL(v); } catch (e) { throw httpError(400, 'invalid_url'); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpError(400, 'invalid_url');
      urls[k.toUpperCase()] = v;
    }
  }
  data.sanctionPull = { enabled, urls };
  persist();
  return data.sanctionPull;
}

// ===== 解析器工具 =====
function tag(block, name) {
  const m = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1].trim() : '';
}
function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else {
      if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// ===== XML_OFAC 解析器（sdnEntry）=====
function parseOfacXml(text) {
  const blocks = text.split(/<sdnEntry[\s>]/i);
  let total = 0, failed = 0;
  const entries = [];
  for (let i = 1; i < blocks.length; i++) {
    const blk = blocks[i].split(/<\/sdnEntry>/i)[0];
    total++;
    try {
      const uid = tag(blk, 'uid');
      const lastName = tag(blk, 'lastName');
      const firstName = tag(blk, 'firstName');
      const primaryName = ((firstName || '') + ' ' + (lastName || '')).trim();
      if (!primaryName) { failed++; continue; }
      const sdnType = tag(blk, 'sdnType');
      let entityType = 'ENTITY';
      if (/individual/i.test(sdnType)) entityType = 'INDIVIDUAL';
      else if (/vessel/i.test(sdnType)) entityType = 'VESSEL';
      else if (/aircraft/i.test(sdnType)) entityType = 'AIRCRAFT';
      const program = (blk.match(/<program>([\s\S]*?)<\/program>/gi) || [])
        .map(m => m.replace(/<\/?program>/gi, '').trim()).filter(Boolean).join(', ');
      const aliases = [];
      const akaMatch = blk.match(/<akaList>([\s\S]*?)<\/akaList>/i);
      if (akaMatch) {
        const akaBlocks = akaMatch[1].split(/<aka[\s>]/i);
        for (let j = 1; j < akaBlocks.length; j++) {
          const ab = akaBlocks[j].split(/<\/aka>/i)[0];
          const an = ((tag(ab, 'firstName') || '') + ' ' + (tag(ab, 'lastName') || '')).trim();
          if (an && an !== primaryName) aliases.push(an);
        }
      }
      let country = '';
      const addrMatch = blk.match(/<addressList>([\s\S]*?)<\/addressList>/i);
      if (addrMatch) {
        const cm = addrMatch[1].match(/<country>([\s\S]*?)<\/country>/i);
        country = cm ? cm[1].trim() : '';
      }
      entries.push({ primaryName, entityType, aliases, refNo: uid, country, program, address: '', listedOn: '', extra: {} });
    } catch (e) { failed++; }
  }
  return { entries, total, failed };
}

// ===== XML_UN 解析器（INDIVIDUAL / ENTITY / VESSEL / AIRCRAFT）=====
function parseUnXml(text) {
  const blocks = text.split(/<(INDIVIDUAL|ENTITY|VESSEL|AIRCRAFT)[\s>]/i);
  let total = 0, failed = 0;
  const entries = [];
  for (let i = 1; i < blocks.length; i += 2) {
    const typeTag = blocks[i];
    const blk = blocks[i + 1] ? blocks[i + 1].split(/<\/(INDIVIDUAL|ENTITY|VESSEL|AIRCRAFT)>/i)[0] : '';
    total++;
    try {
      let entityType = 'ENTITY';
      if (/individual/i.test(typeTag)) entityType = 'INDIVIDUAL';
      else if (/vessel/i.test(typeTag)) entityType = 'VESSEL';
      else if (/aircraft/i.test(typeTag)) entityType = 'AIRCRAFT';
      const refNo = tag(blk, 'REFERENCE_NUMBER');
      const nameParts = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME', 'NAME1', 'NAME2', 'NAME3', 'NAME4']
        .map(t => tag(blk, t)).filter(Boolean);
      const primaryName = nameParts.join(' ').trim();
      if (!primaryName) { failed++; continue; }
      const aliases = (blk.match(/<ALIAS_NAME>([\s\S]*?)<\/ALIAS_NAME>/gi) || [])
        .map(m => m.replace(/<\/?ALIAS_NAME>/gi, '').trim()).filter(Boolean);
      const country = tag(blk, 'NATIONALITY');
      const listedOn = tag(blk, 'LISTED_ON');
      entries.push({ primaryName, entityType, aliases, refNo, country, program: '', address: '', listedOn, extra: {} });
    } catch (e) { failed++; }
  }
  return { entries, total, failed };
}

// ===== CSV_EU 解析器（v1.1，按 EntityLogicalId 分组，Principal + Alias）=====
function parseEuCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  if (lines.length < 2) return { entries: [], total: 0, failed: 0 };
  const header = parseCsvLine(lines[0]).map(h => h.toLowerCase());
  const idx = name => header.indexOf(name);
  const iLogical = idx('entitylogicalid');
  const iNumber = idx('numberid');
  const iType = idx('entitysubjecttype');
  const iFirst = idx('namealias_firstname');
  const iLast = idx('namealias_lastname');
  const iWhole = idx('namealias_wholename');
  const iAliasType = idx('namealias_type');
  const iProg = idx('regulation_program') >= 0 ? idx('regulation_program') : idx('program');
  let total = 0, failed = 0;
  const groups = {};
  for (let i = 1; i < lines.length; i++) {
    total++;
    try {
      const cols = parseCsvLine(lines[i]);
      const logical = iLogical >= 0 ? cols[iLogical] : '';
      const key = logical || ('row' + i);
      const typeRaw = iType >= 0 ? cols[iType] : '';
      let entityType = 'ENTITY';
      if (/person/i.test(typeRaw)) entityType = 'INDIVIDUAL';
      else if (/vessel/i.test(typeRaw)) entityType = 'VESSEL';
      else if (/aircraft/i.test(typeRaw)) entityType = 'AIRCRAFT';
      const whole = iWhole >= 0 ? cols[iWhole] : '';
      const first = iFirst >= 0 ? cols[iFirst] : '';
      const last = iLast >= 0 ? cols[iLast] : '';
      const name = whole || ((first || '') + ' ' + (last || '')).trim();
      const aliasType = iAliasType >= 0 ? cols[iAliasType] : '';
      const prog = iProg >= 0 ? cols[iProg] : '';
      if (!groups[key]) groups[key] = { entityType, refNo: iNumber >= 0 ? cols[iNumber] : logical, program: prog, principal: null, aliases: [] };
      const g = groups[key];
      if (!aliasType || /principal/i.test(aliasType)) { if (name && !g.principal) g.principal = { name, entityType }; }
      else { if (name) g.aliases.push(name); }
    } catch (e) { failed++; }
  }
  const entries = [];
  for (const k of Object.keys(groups)) {
    const g = groups[k];
    if (!g.principal) { failed++; continue; }
    entries.push({ primaryName: g.principal.name, entityType: g.principal.entityType, aliases: g.aliases.slice(0, 20), refNo: g.refNo, country: '', program: g.program, address: '', listedOn: '', extra: {} });
  }
  return { entries, total, failed };
}

// ===== CSV_UK 解析器（按 Group ID 分组，Primary + Alias）=====
function parseUkCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  if (lines.length < 2) return { entries: [], total: 0, failed: 0 };
  const header = parseCsvLine(lines[0]).map(h => h.toLowerCase());
  const idx = name => header.indexOf(name);
  const iGroup = idx('group id');
  const iType = idx('group type');
  const nameCols = ['name 1', 'name 2', 'name 3', 'name 4', 'name 5', 'name 6'].map(idx);
  const iAliasType = idx('alias type');
  const iRegime = idx('regime');
  let total = 0, failed = 0;
  const groups = {};
  for (let i = 1; i < lines.length; i++) {
    total++;
    try {
      const cols = parseCsvLine(lines[i]);
      const group = iGroup >= 0 ? cols[iGroup] : '';
      const key = group || ('row' + i);
      const typeRaw = iType >= 0 ? cols[iType] : '';
      let entityType = 'ENTITY';
      if (/individual/i.test(typeRaw)) entityType = 'INDIVIDUAL';
      else if (/vessel/i.test(typeRaw)) entityType = 'VESSEL';
      else if (/aircraft/i.test(typeRaw)) entityType = 'AIRCRAFT';
      const name = nameCols.map(ci => ci >= 0 ? cols[ci] : '').filter(Boolean).join(' ').trim();
      const aliasType = iAliasType >= 0 ? cols[iAliasType] : '';
      const regime = iRegime >= 0 ? cols[iRegime] : '';
      if (!groups[key]) groups[key] = { entityType, refNo: group, regime, principal: null, aliases: [] };
      const g = groups[key];
      if (!aliasType || /primary/i.test(aliasType)) { if (name && !g.principal) g.principal = { name, entityType }; }
      else { if (name) g.aliases.push(name); }
    } catch (e) { failed++; }
  }
  const entries = [];
  for (const k of Object.keys(groups)) {
    const g = groups[k];
    if (!g.principal) { failed++; continue; }
    entries.push({ primaryName: g.principal.name, entityType: g.principal.entityType, aliases: g.aliases.slice(0, 20), refNo: g.refNo, country: '', program: g.regime, address: '', listedOn: '', extra: {} });
  }
  return { entries, total, failed };
}

// ===== JSON 解析器（手工整理，含中国反制清单，字段与 §3.3 同构）=====
function parseJsonEntries(text) {
  let json;
  try { json = JSON.parse(text); } catch (e) { throw httpError(400, 'parse_failed'); }
  const arr = Array.isArray(json) ? json
    : (json && Array.isArray(json.entries) ? json.entries : null);
  if (!arr) throw httpError(400, 'parse_failed');
  let total = 0, failed = 0;
  const entries = [];
  for (const item of arr) {
    total++;
    try {
      const primaryName = String(item.primaryName || item.name || '').trim();
      if (!primaryName) { failed++; continue; }
      const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
        .map(a => String(a).trim()).filter(Boolean);
      entries.push({
        primaryName,
        entityType: String(item.entityType || 'ENTITY').toUpperCase(),
        aliases,
        refNo: String(item.refNo || ''),
        country: String(item.country || ''),
        program: String(item.program || ''),
        address: String(item.address || ''),
        listedOn: String(item.listedOn || ''),
        extra: item.extra || {}
      });
    } catch (e) { failed++; }
  }
  return { entries, total, failed };
}

module.exports = {
  normalizeName, matchName, screenOne, importList, listVersions, listEntries,
  softDeleteList, screenProject, listHits, disposeHit, getPullConfig, setPullConfig,
  parseOfacXml, parseUnXml, parseEuCsv, parseUkCsv, parseJsonEntries,
  FUZZY_MIN_LEN, FUZZY_MAX_DIST
};
