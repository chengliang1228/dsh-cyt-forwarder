// 第五期 · 账户体系路由（site-spec-v5-accounts-delta §3）
// 公开通道：/api/auth/sms/send、/api/auth/sms/login、/api/auth/sub/activate
// 主账户通道：/api/accounts/subs(CRUD)、/api/accounts/me
// 同时导出 ensureAccountMigration()，由 server.js 启动时执行一次（§1.3）。
//
// 依赖单向：store ← notify ← routes-accounts；不反向、不引第三方。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const integrations = require('./integrations');
const membership = require('./routes-membership'); // P10：子账号上限守卫（该文件不反向依赖本文件，无循环 require）
const { httpError, logOp, visibleProjectIds, requireModule } = notify;
const rl = require('./ratelimit'); // P1-2：短信发送 / 登录速率限制（按 IP）
// 说明：requireModule 由 notify.js 提供（server.js 与各 routes-* 共用）；
// 本文件的主账户通道用 requireMain，无需在本文件内重复挂 requireModule。

// ================= 模块与权限常量（§4.1）=================
/* suppliers 与前端 ALL_MODULES 必须同名同集合（2026-10-29）：此前前端菜单有「供应商」入口、
   后端白名单却没有这个键 → 子账户既看不到供应商页，主账户在权限表里也找不到可勾的格子。
   缺一侧的后果都是「数据链断在录成本这一步」：录不了供应商报价 → 订单永远算不出毛利。 */
const BASE_MODULES = [
  'dashboard', 'orders', 'inquiry', 'documents', 'trucking', 'customs', 'warehouse',
  'claims', 'finance', 'prices', 'customers', 'suppliers', 'masters', 'data', 'integration', 'sys'
];
/* Agent 时代外挂能力模块（历史遗留的历史数据 / API 兼容白名单）。
   为什么后端必须认识它们：老数据与旧版 API 可能仍提交这些模块键，若后端白名单只有
   BASE_MODULES，整单会被 400 invalid_module 拒掉。
   2026-11-05 更正：原注释要求「新增外挂模块时同时改 capabilities.js 的 CAP_KEYS」已过时——
   CAP_KEYS 数组于 2026-10-29 作为从未被消费的孤儿删除（详见 capabilities.js:20-29），
   现在前端工具箱按 mod / mainOnly 判权限，只映射真实生效的业务模块。
   新增模块只需在本文件的 BASE_MODULES 或 EXT_MODULES 登记权限键，
   前端入口则走 capabilities.js 的 __CAP_PAGES / __CAP_MOUNT_BY_KEY 注入。 */
const EXT_MODULES = [
  'pulse', 'sos', 'capacity', 'crossdoc', 'chain', 'credit', 'whitelabel',
  'dest', 'release', 'disruption', 'agentnet', 'promise', 'compare'
];
const ALL_MODULES = BASE_MODULES.concat(EXT_MODULES);
/** 主专属模块：仅主账户可持有，不出现在子账户可勾选集（与前端 MAIN_ONLY_MODULES 对齐，含 company） */
const MAIN_ONLY_MODULES = ['sys', 'integration', 'accounts', 'company'];
/** 子账户可持有的模块 = 全集合 − 主专属 */
const SUB_MODULES = ALL_MODULES.filter(m => MAIN_ONLY_MODULES.indexOf(m) < 0);

const SMS_CODE_TTL = Number(process.env.SMS_CODE_TTL_MS) || 5 * 60 * 1000;      // 验证码有效期 5 分钟
const SMS_COOLDOWN = Number(process.env.SMS_COOLDOWN_MS) || 60 * 1000;          // 同手机号 60 秒 1 条
const SMS_DAILY_MAX = Number(process.env.SMS_DAILY_MAX) || 10;                  // 同手机号每日 10 条
const SMS_MAX_TRIES = 5;                 // 校验错误 5 次
const SMS_LOCK_MS = 30 * 60 * 1000;      // 锁定 30 分钟
const PURPOSES = ['LOGIN', 'SUB_ACTIVATE', 'RESET', 'WX_BIND'];  // WX_BIND：微信登录后补绑手机号（与货代自动开户的客户账号合一）

// ================= 工具 =================
const PHONE_RE = /^1[3-9]\d{9}$/;
function validPhone(p) { return typeof p === 'string' && PHONE_RE.test(p.trim()); }
function nowMs() { return Date.now(); }
function todayStr() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

// ================= 鉴权中间件（本地实现，模式同 routes-integration.js）=================
/** 仅主账户（§3.2 整组） */

// ================= 验证码（§2.4）=================
function genCode() {
  return String(cryptoRandom()).padStart(6, '0');
}
function cryptoRandom() {
  const c = require('crypto');
  return c.randomInt(0, 1000000);
}

/** 取该手机号+用途下最新一条未使用、未过期的验证码 */
function latestCode(phone, purpose) {
  const list = Object.values(data.smsCodes || {})
    .filter(c => c && c.phone === phone && c.purpose === purpose && !c.used)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list[0] || null;
}

/** 发码前的频次校验：60s 冷却 + 每日 10 条（§2.4）。命中即抛，由端点转 429 */
function checkSmsRate(phone) {
  const now = nowMs();
  const all = Object.values(data.smsCodes || {}).filter(c => c && c.phone === phone);
  const last = all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  if (last && (now - last.createdAt) < SMS_COOLDOWN) {
    throw httpError(429, 'rate_limited', { cooldown: Math.ceil((SMS_COOLDOWN - (now - last.createdAt)) / 1000) });
  }
  const today = todayStr();
  // 按创建日期统计「当天」条数。历史缺陷：曾写成 todayStr()===today 恒真比较，
  // dayCount 变成该手机号历史总条数——累计 10 条后永久锁死（含已消费的）。
  // 已消费（used）验证码不占额度，语义与注释「60s 冷却 + 每日 10 条」一致。
  const dayOfRec = ms => { const d = new Date(ms || 0); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const dayCount = all.filter(c => !c.used && dayOfRec(c.createdAt) === today).length;
  if (dayCount >= SMS_DAILY_MAX) throw httpError(429, 'rate_limited', { reason: 'daily_limit' });
}

/**
 * 创建并发送一条验证码；返回 {ok, devCode?, demo?}。
 * 【2026-11-25 AC-1】写库必须在 send 成功之后：此前先写 data.smsCodes[id] 再 await send，
 * 真实短信通道抛错时内存里残留一条「未使用」记录——checkSmsRate 把它计入当日 10 条额度，
 * 连续失败 10 次后用户一条码都没收到却被 daily_limit 锁死。改为先发后写：
 * 发送抛错时不会有记录落进 data.smsCodes（内存/磁盘都不占额度），由端点转成 502。
 * demo 模式 send 返回 {ok:true,demo:true} 属正常成功，照常落库、照常可校验。
 */
async function issueSmsCode(phone, purpose) {
  checkSmsRate(phone);
  const code = genCode();
  const id = newId('smc');
  const rec = {
    id, phone, code, purpose,
    expiresAt: nowMs() + SMS_CODE_TTL,
    used: false, tries: 0, lockedUntil: 0,
    createdAt: nowMs()
  };
  let r;
  try {
    r = await integrations.sms.send(phone, code, purpose);
  } catch (e) {
    // 发送失败必须落日志：否则前端只看到「发送失败」，运维查不到腾讯云的具体原因
    // （签名不匹配 / 模板不匹配 / 黑名单 等都在 reason 里）。验证码记录不落库，避免留下无用数据。
    const ex = (e && e.extra) || {};
    console.error('[sms:failed] 验证码发送失败 → ' + integrations.maskPhoneForLog(phone)
      + '（purpose=' + purpose + '）reason=' + (ex.reason || (e && e.message) || 'unknown')
      + (ex.detail ? ' | detail=' + ex.detail : ''));
    throw e;
  }
  if (!data.smsCodes) data.smsCodes = {};
  data.smsCodes[id] = rec;
  persist();
  return r;
}

/**
 * 校验验证码（§2.4 防爆破：错误累计 5 次 → 锁定 30 分钟）。
 * 成功返回验证码记录（调用方负责置 used）；失败抛对应错误码。
 */
function verifySmsCode(phone, code, purpose) {
  const all = Object.values(data.smsCodes || {}).filter(c => c && c.phone === phone && c.purpose === purpose);
  const c = String(code || '');
  // 一次性（防重放）：提供的码若命中「已使用」的码 → 已消耗，直接判 invalid_code。
  // （否则会拿最新未用码去比，命中另一条有效码而返回 code_locked，语义不准）
  if (c && all.some(x => x.used && String(x.code) === c)) throw httpError(400, 'invalid_code');
  const rec = latestCode(phone, purpose);
  if (!rec) throw httpError(400, 'invalid_code');
  const now = nowMs();
  if (rec.lockedUntil && rec.lockedUntil > now) throw httpError(429, 'code_locked', { retryAfter: Math.ceil((rec.lockedUntil - now) / 1000) });
  if (rec.expiresAt <= now) throw httpError(400, 'code_expired');
  if (c !== rec.code) {
    rec.tries = (rec.tries || 0) + 1;
    if (rec.tries >= SMS_MAX_TRIES) rec.lockedUntil = now + SMS_LOCK_MS;
    persist();
    throw httpError(429, 'code_locked', { tries: rec.tries });
  }
  return rec;
}

// ================= 迁移（§1.3）=================
/**
 * 启动迁移（幂等）：
 *   1. ADMIN → isMain=true；无 companyId → 建公司（name = (user.name||'我的')+'的公司'）
 *   2. FORWARDER 且无 companyId → 挂第一个公司；modules=非主专属全量；dataScope='OWN'；smsOnly=true
 *   3. 写一条 opLog
 * 已带 companyId 的用户一律跳过，可重复执行。
 */
function ensureAccountMigration() {
  if (!data.companies) data.companies = {};
  if (!data.smsCodes) data.smsCodes = {};
  let changed = 0;

  // 第一轮：ADMIN → 主账户 + 公司（2026-12-09 整改）
  // 不再把所有 role=ADMIN 无条件置 isMain=true（历史双主根源）：只有 companies.mainUserId
  // 指向本人、或无正式主账户且手机号在平台白名单时才置主账户；其余 ADMIN 保持子账户语义，
  // 跨公司平台权限一律走 auth.isTruePlatformAdmin 判定，不依赖 role/isMain。
  Object.values(data.users).forEach(u => {
    if (!u || u.deleted) return;
    if (u.role === 'ADMIN') {
      const comp = u.companyId && data.companies[u.companyId];
      const formalMain = !!(comp && comp.mainUserId === u.id);
      const whitelist = auth.platformOperatorPhones ? auth.platformOperatorPhones().indexOf(String(u.phone || '')) >= 0 : false;
      const shouldMain = formalMain || (!comp && whitelist) || (!comp && !Object.values(data.companies).some(c => c.mainUserId === u.id) && whitelist);
      if (shouldMain && !u.isMain) { u.isMain = true; changed++; }
      if (!u.companyId) {
        const cid = newId('cmp');
        data.companies[cid] = { id: cid, name: (u.name || '我的') + '的公司', mainUserId: u.id, createdAt: nowMs() };
        u.companyId = cid;
        changed++;
      }
      if (shouldMain) u.dataScope = 'ALL';
      u.status = u.status || 'ACTIVE';
      if (u.smsOnly && shouldMain) { u.smsOnly = false; changed++; }
    }
  });
  // 外部协作账号永不占后台主账户语义（历史 isMain=true 一并纠回）
  Object.values(data.users).forEach(u => {
    if (!u || u.deleted) return;
    if (['CUSTOMER','FLEET','OVERSEAS','CARRIER_BOX','CUSTOMS'].indexOf(u.role) >= 0 && u.isMain) {
      u.isMain = false; changed++;
    }
  });

  // 第二轮：FORWARDER 无公司 → 挂第一个公司（D4）
  const firstCompany = Object.values(data.companies).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
  Object.values(data.users).forEach(u => {
    if (!u || u.deleted) return;
    if (u.role === 'ADMIN' || u.companyId) return;
    // AJ-5：老库可能既无 ADMIN 也无公司。此时 firstCompany 为空——整段跳过，
    // 绝不重置用户后来手改的 modules/dataScope/smsOnly，也不重复计数/写 opLog。
    // 有公司可挂靠时才跑原有赋值逻辑；已带 companyId 的用户照旧跳过。
    if (!firstCompany) return;
    u.companyId = firstCompany.id;
    u.isMain = false;
    u.modules = SUB_MODULES.slice();
    u.dataScope = 'OWN';
    u.smsOnly = true;
    u.status = u.status || 'ACTIVE';
    changed++;
  });

  if (changed > 0) {
    persist();
    logOp({ id: 'system', name: '系统', role: 'SYSTEM' }, {
      action: 'UPDATE', entity: 'ACCOUNT_MIGRATION', entityId: 'accounts',
      summary: '账户体系迁移：升级 ' + changed + ' 处账户字段（ADMIN→主账户+公司，FORWARDER→挂靠公司+OWN）'
    });
    persist();
  }

  // 第三轮：为缺失 API Key 的账号补生成（连接器凭证）。哈希+掩码落盘，明文不保留——
  // 旧账号登录后在「集成中心」点「重新生成」即可拿到可用明文 Key。
  let keyChanged = 0;
  Object.values(data.users).forEach(u => {
    if (!u || u.deleted) return;
    if (!u.apiKeyHash) { auth.assignApiKey(u); keyChanged++; }
  });
  if (keyChanged > 0) {
    persist();
    logOp({ id: 'system', name: '系统', role: 'SYSTEM' }, {
      action: 'UPDATE', entity: 'API_KEY', entityId: 'accounts',
      summary: '为 ' + keyChanged + ' 个存量账号生成 API Key（连接器凭证）'
    });
    persist();
  }

  console.log('[migrate] 账户体系迁移完成，变更 ' + changed + ' 处；API Key 补生成 ' + keyChanged + ' 个');
  return { changed, keyChanged };
}

// ================= 端点 =================
function register(app) {

  // ---------- §3.1 公开通道 ----------

  // 发送验证码：不校验用户是否存在（避免手机号枚举）；频次在 checkSmsRate
  app.post('/api/auth/sms/send', wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      const purpose = String(b.purpose || 'LOGIN').toUpperCase();
      // P1-2：按 IP 限流（挡换号轰炸供应商，原 per-phone 冷却 + 日限仍保留）
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
      const ipHit = rl.smsSendIpLimiter.hit('ip:' + ip);
      if (!ipHit.allowed) throw httpError(429, 'rate_limited', { retryAfter: ipHit.retryAfter });
      if (!validPhone(phone)) throw httpError(400, 'invalid_phone');
      if (PURPOSES.indexOf(purpose) < 0) throw httpError(400, 'invalid_purpose');
      const r = await issueSmsCode(phone, purpose);
      const out = { ok: true, cooldown: Math.round(SMS_COOLDOWN / 1000) };
      // demo 模式验证码只进 server.log；仅当显式开启 ALLOW_DEV_SMS_CODE 才回传 devCode（防泄露）
      if (r.devCode && process.env.ALLOW_DEV_SMS_CODE) out.devCode = r.devCode;
      // 2026-11-06：把 demo 标记透传给前端——不开启 devCode 时用户也能看到
      // 「短信未配置（演示模式）」的如实提示，而不是显示已发送后干等（本日工单根因）。
      if (r.demo) out.demo = true;
      res.json(out);
    } catch (e) { fail(res, e); }
  }));

  // 找回密码：短信验证码重置（公开通道）。复用 §2.4 验证码校验（60s 冷却 / 每日 10 条 /
  // 5 次错误锁定 30 分钟 / 一次性），不新增第三方依赖，也不改注册安全模型。
  // 子账户 smsOnly 无密码，重置无意义且会破坏 D3「子账户仅短信登录」，显式拒绝。
  app.post('/api/auth/password/reset', (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      const code = String(b.code || '').trim();
      const newPwd = String(b.newPassword || '');
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
      const ipHit = rl.smsLoginIpLimiter.hit('ip:' + ip);
      if (!ipHit.allowed) throw httpError(429, 'rate_limited', { retryAfter: ipHit.retryAfter });
      if (!validPhone(phone)) throw httpError(400, 'invalid_phone');
      if (newPwd.length < 6) throw httpError(400, 'weak_password');
      const rec = verifySmsCode(phone, code, 'RESET');
      const u = auth.findUserByPhone(phone);
      if (!u || u.deleted) throw httpError(404, 'no_user');
      if (u.smsOnly === true) throw httpError(403, 'use_sms_login');
      rec.used = true;
      u.passwordHash = auth.hashPassword(newPwd);
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 短信登录：主账户与 ACTIVE 子账户直接发 token；PENDING 子账户引导激活
  app.post('/api/auth/sms/login', (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
      const ua = req.headers['user-agent'] || '';
      // P1-2：按 IP 限流（挡短信登录接口被刷）
      const ipHit = rl.smsLoginIpLimiter.hit('ip:' + ip);
      if (!ipHit.allowed) throw httpError(429, 'rate_limited', { retryAfter: ipHit.retryAfter });
      // LOGIN 无码时回退试 SUB_ACTIVATE（供 PENDING 子账户触发激活）。正确码在「登录成功/无此用户」时消耗；
      // PENDING（needActivate）刻意不消耗——该码要留给下一步 sub/activate 使用。
      let rec;
      try { rec = verifySmsCode(phone, String(b.code || '').trim(), 'LOGIN'); }
      catch (e) { if (e.code !== 'invalid_code') throw e; rec = verifySmsCode(phone, String(b.code || '').trim(), 'SUB_ACTIVATE'); }
      const user = auth.findUserByPhone(phone);
      if (!user || user.deleted) {
        auth.logLogin({ phone, ok: false, ip, ua });
        rec.used = true; persist();   // 码正确但无用户：仍消耗，防重放
        throw httpError(404, 'no_user');
      }
      if (user.status === 'DISABLED') { auth.logLogin({ phone, userId: user.id, ok: false, ip, ua }); persist(); throw httpError(403, 'user_disabled'); }
      if (user.status === 'PENDING') { persist(); return res.json({ needActivate: true, phone }); }
      rec.used = true;
      user.lastLoginAt = nowMs();
      persist();
      auth.logLogin({ phone, userId: user.id, ok: true, ip, ua });
      res.json({ token: auth.signToken(user), user: auth.publicUser(user) });
    } catch (e) { fail(res, e); }
  });

  // 子账户激活：PENDING → ACTIVE，写姓名与最近登录时间
  app.post('/api/auth/sub/activate', (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      const rec = verifySmsCode(phone, String(b.code || '').trim(), 'SUB_ACTIVATE');
      rec.used = true; // 正确码立即消耗（一次性）
      const user = auth.findUserByPhone(phone);
      if (!user || user.deleted) { persist(); throw httpError(404, 'no_user'); }
      if (user.status === 'DISABLED') { persist(); throw httpError(403, 'user_disabled'); }
      user.status = 'ACTIVE';
      if (b.name) user.name = String(b.name).trim().slice(0, 50);
      user.lastLoginAt = nowMs();
      persist();
      res.json({ token: auth.signToken(user), user: auth.publicUser(user) });
    } catch (e) { fail(res, e); }
  });

  // ---------- §3.2 主账户通道 ----------

  app.get('/api/accounts/subs', authUser, requireMain, (req, res) => {
    try {
      const subs = Object.values(data.users)
        .filter(u => u && !u.deleted && u.companyId === req.user.companyId && u.id !== req.user.id)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .map(u => ({
          id: u.id, phone: u.phone, name: u.name || '', status: u.status || 'ACTIVE',
          modules: Array.isArray(u.modules) ? u.modules.slice() : [],
          dataScope: String(u.dataScope || 'OWN').toUpperCase(), dept: u.dept || '',
          createdAt: u.createdAt || 0, lastLoginAt: u.lastLoginAt || 0
        }));
      res.json({ subs });
    } catch (e) { fail(res, e); }
  });

  // 创建子账户：建 PENDING 用户 + 立即向该手机号发 SUB_ACTIVATE 验证码
  app.post('/api/accounts/subs', authUser, requireMain, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      if (!validPhone(phone)) throw httpError(400, 'invalid_phone');
      if (auth.findUserByPhone(phone)) throw httpError(409, 'phone_exists');
      // P10 子账号上限守卫（site-spec-p10-membership §4.6）：按 effectivePlan 的 subAccountLimit
      // 拦截新建；未认证企业 effectivePlan=FREE（默认 3 个），只阻新建、不回收已存在子账户。
      // limit=-1 表示不限。放在 phone_exists 之后、建号之前——不新建即不触发后续短信。
      const company = data.companies[req.user.companyId];
      const limit = membership.getSubAccountLimit(company);  // 平台自有公司返回 -1（不限）
      // 计费口径统一走 membership.countSubAccounts：锚定 company.mainUserId，
      // 不再用 !u.isMain（提 ADMIN 会置 isMain=true，可被用来绕开子账号上限）。
      const current = membership.countSubAccounts(req.user.companyId);
      if (limit !== -1 && current >= limit) throw httpError(403, 'plan_limit', { limit, current });
      // 一步建号配权（2026-11-23）：创建时可一并提交 modules/dataScope，省去「建完再点权限」的往返。
      // 校验口径与 PUT /accounts/subs/:id 完全一致——白名单拒绝主账户专属模块，防止越权分配。
      let modules = [];
      if (b.modules !== undefined) {
        if (!Array.isArray(b.modules)) throw httpError(400, 'invalid_module');
        const bad = b.modules.filter(m => SUB_MODULES.indexOf(m) < 0);
        if (bad.length) throw httpError(400, 'invalid_module', {
          rejected: bad,
          message: '以下模块不可分配给子账户，本次创建已整体拒绝：' + bad.join('、')
        });
        modules = b.modules.slice();
      }
      let dataScope = 'OWN';
      if (b.dataScope !== undefined) {
        const dsIn = String(b.dataScope || '').trim().toUpperCase();
        if (['ALL', 'OWN', 'DEPT'].indexOf(dsIn) < 0) throw httpError(400, 'invalid_scope');
        if (dsIn === 'DEPT' && !String(b.dept || '').trim()) throw httpError(400, 'dept_required');
        dataScope = dsIn;
      }
      const id = newId('usr');
      const now = nowMs();
      const sub = {
        id, phone, name: String(b.name || '').trim().slice(0, 50) || phone,
        role: 'FORWARDER',
        companyId: req.user.companyId,
        isMain: false,
        // 建号即配权：传了就用（已白名单校验），没传维持原默认零模块/OWN，兼容既有调用。
        modules,
        dataScope,
        status: 'PENDING',
        smsOnly: true,
        createdAt: now
      };
      data.users[id] = sub;
      persist();
      await issueSmsCode(phone, 'SUB_ACTIVATE'); // 发完再 persist 一次，确保验证码入库
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'SUB_ACCOUNT', entityId: id,
        summary: '创建子账户 ' + phone + '（待激活）'
      });
      persist();
      res.json({ ok: true, sub: { id, status: 'PENDING' } });
    } catch (e) { fail(res, e); }
  }));

  app.put('/api/accounts/subs/:id', authUser, requireMain, (req, res) => {
    try {
      const u = data.users[req.params.id];
      if (!u || u.deleted || u.companyId !== req.user.companyId || u.isMain) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.modules !== undefined) {
        if (!Array.isArray(b.modules)) throw httpError(400, 'invalid_module');
        const bad = b.modules.filter(m => SUB_MODULES.indexOf(m) < 0);
        /* 带上中文明细：主账户看到的是「勾了却存不下来」，没有明细根本不知道是哪一项被拒 */
        if (bad.length) throw httpError(400, 'invalid_module', {
          rejected: bad,
          message: '以下模块不可分配给子账户，本次保存已整体拒绝：' + bad.join('、')
        });
        u.modules = b.modules.slice();
      }
      if (b.dataScope !== undefined) {
        const dsIn2 = String(b.dataScope || '').trim().toUpperCase();
        if (['ALL', 'OWN', 'DEPT'].indexOf(dsIn2) < 0) throw httpError(400, 'invalid_scope');
        if (dsIn2 === 'DEPT' && !String(b.dept || u.dept || '').trim()) throw httpError(400, 'dept_required');
        u.dataScope = dsIn2;
        if (b.dept !== undefined) u.dept = String(b.dept || '').trim().slice(0, 50);
      }
      if (b.status !== undefined) {
        if (['ACTIVE', 'DISABLED'].indexOf(b.status) < 0) throw httpError(400, 'invalid_status');
        u.status = b.status;
      }
      u.updatedAt = nowMs();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'SUB_ACCOUNT', entityId: u.id, summary: '调整子账户权限 ' + u.phone });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/accounts/subs/:id', authUser, requireMain, (req, res) => {
    try {
      const u = data.users[req.params.id];
      if (!u || u.deleted || u.companyId !== req.user.companyId || u.isMain) throw httpError(404, 'not_found');
      u.deleted = true;            // 软删
      u.status = 'DISABLED';       // 同时停用，杜绝软删后仍可登录
      u.updatedAt = nowMs();
      persist();
      logOp(req.user, { action: 'DELETE', entity: 'SUB_ACCOUNT', entityId: u.id, summary: '注销子账户 ' + u.phone });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/accounts/me', authUser, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      res.json({
        user: auth.publicUser(req.user),
        company: company ? { id: company.id, name: company.name } : null,
        permissions: {
          isMain: !!req.user.isMain,
          modules: req.user.isMain ? ALL_MODULES.slice() : (Array.isArray(req.user.modules) ? req.user.modules.slice() : []),
          dataScope: String(req.user.dataScope || (req.user.isMain ? 'ALL' : 'OWN')).toUpperCase()
        }
      });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/accounts/me', authUser, (req, res) => {
    try {
      const b = req.body || {};
      if (b.companyName !== undefined) {
        const name = String(b.companyName || '').trim();
        if (!name) throw httpError(400, 'empty_name');
        if (name.length > 60) throw httpError(400, 'empty_name');
        if (req.user.isMain && req.user.companyId && data.companies[req.user.companyId]) {
          data.companies[req.user.companyId].name = name;
        }
      }
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第五期账户体系路由已注册（公开 3 + 主账户 6，共 9 个端点）');
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

module.exports = register;
module.exports.ensureAccountMigration = ensureAccountMigration;
module.exports.ALL_MODULES = ALL_MODULES;
module.exports.MAIN_ONLY_MODULES = MAIN_ONLY_MODULES;
module.exports.SUB_MODULES = SUB_MODULES;
// 供 routes-multirole 复用：微信登录后补绑手机号的验证码核验（与短信登录同源的防爆破逻辑）
module.exports.verifySmsCode = verifySmsCode;
module.exports.validPhone = validPhone;
// 2026-11-25 AC-1：暴露发码核心函数供隔离单测验证「发送失败不占额度」，不改变端点契约。
module.exports.issueSmsCode = issueSmsCode;