const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { data, persist, newId } = require('./store');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-prod';
const TOKEN_TTL = '30d';

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const computed = crypto.scryptSync(pw, salt, 32).toString('hex');
  // 时序安全比较（防时序侧信道）；timingSafeEqual 要求等长 Buffer，先校验 stored 为 64 位十六进制
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(hash, 'hex'));
}

// ===== 法人身份证号加密存储（AES-256-GCM）=====
// 密钥来自 process.env.IDCARD_ENC_KEY（未配置时由 server.js resolveSecrets 固化到 backend/.idcardkey）。
// 落库只存 legalIdEnc（iv:tag:cipher 十六进制串），**绝不存明文 legalIdNo**；publicUser 也不下发。
const LEGAL_ID_RE = /^[0-9]{17}[0-9Xx]$/;
function legalIdKey() {
  const raw = String(process.env.IDCARD_ENC_KEY || '');
  if (!raw) return null;
  // 64 位 hex（32 字节随机串）按 hex 还原；其它形态用 sha256 派生 32 字节
  return /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : crypto.createHash('sha256').update(raw).digest();
}
function validLegalId(v) { return LEGAL_ID_RE.test(String(v || '')); }
function encryptLegalId(plain) {
  if (!plain) return '';
  const key = legalIdKey();
  if (!key) return '';   // 无密钥不应发生（resolveSecrets 已固化）；降级空串，绝不回退明文存储
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), enc.toString('hex')].join(':');
}
function decryptLegalId(stored) {
  if (!stored) return '';
  const key = legalIdKey();
  if (!key) return '';
  try {
    const [ivHex, tagHex, encHex] = String(stored).split(':');
    if (!ivHex || !tagHex || !encHex) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
  } catch (e) { return ''; }  // 密文损坏/密钥变更：安全降级为空，绝不抛错
}

function signToken(user) {
  return jwt.sign({ uid: user.id, role: user.role }, JWT_SECRET, { expiresIn: TOKEN_TTL });
}

function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch (e) { return null; }
}

function findUserByPhone(phone) {
  // 跳过已注销（deleted）账户：使注销后的手机号可被重新注册，且不向已注销者签发登录态
  return Object.values(data.users).find(u => u.phone === phone && !u.deleted);
}

function createUser({ phone, name, password, role, isMain, companyId, smsOnly }) {
  const user = {
    id: newId('usr'),
    phone,
    name: name || phone,
    role: role || 'FORWARDER',
    passwordHash: hashPassword(password),
    createdAt: Date.now()
  };
  // 外部协作账号（车队/报关行/客户等）需带回公司归属与 smsOnly 标记，
  // 否则落库后无 companyId、非短信登录态，开户即不可用（此前这几字段被静默丢弃）。
  if (companyId) user.companyId = companyId;
  if (typeof isMain === 'boolean') user.isMain = isMain;
  if (typeof smsOnly === 'boolean') user.smsOnly = smsOnly;
  // 每个账号创建时即分配唯一 API Key（连接器凭证）。原始 key 仅在此处一次性返回给调用方，
  // 之后只持久化哈希 + 掩码，GET 接口永不回传明文（安全基线：明文只出现一次）。
  assignApiKey(user);
  data.users[user.id] = user;
  persist();
  return user;
}

/**
 * 对外返回的用户对象：剔除 passwordHash，并补齐 P5 账户体系字段
 * （site-spec-v5-accounts-delta §1.2 / §3.3：GET /api/auth/me 需附带这些字段）。
 * 缺省值兜底让老数据（未迁移）也能安全返回，前端据此渲染权限。
 */
function effectivePlanOf(company) {
  if (!company || !company.plan || company.plan === 'FREE') return 'FREE';
  const start = Number(company.planStartAt), exp = Number(company.planExpiresAt);
  if (start > 0 && exp > 0) return exp > Date.now() ? company.plan : 'FREE';
  return company.certStatus === 'APPROVED' ? company.plan : 'FREE';
}
function publicUser(u) {
  if (!u) return null;
  // 身份证号密文/明文均为敏感信息，绝不下发到前端（管理页后续如需展示走专门受控端点）。
  const { passwordHash, apiKeyHash, legalIdNo, legalIdEnc, ...rest } = u;
  rest.isMain = !!u.isMain;
  rest.companyId = u.companyId || '';
  rest.modules = Array.isArray(u.modules) ? u.modules.slice() : [];
  rest.dataScope = u.dataScope || (u.isMain ? 'ALL' : 'OWN');
  rest.status = u.status || 'ACTIVE';
  rest.smsOnly = !!u.smsOnly;
  // 仅暴露「是否配置了 Key」与掩码，绝不暴露哈希或明文
  rest.hasApiKey = !!u.apiKeyHash;
  rest.apiKeyMasked = u.apiKeyMasked || '';
  // 企业认证态下发（注册硬门槛 / 引导页用）。公司可能不存在（微信孤儿账号无 companyId），
  // 此时给安全默认值（certStatus=NONE / needCertify=false / isOwner=false / effectivePlan=FREE），
  // 绝不抛错——publicUser 被大量端点调用，抛错会连锁崩。只加字段，不删改现有字段。
  const company = (u.companyId && data.companies) ? data.companies[u.companyId] : null;
  rest.certStatus = (company && company.certStatus) || 'NONE';
  rest.needCertify = !!(u.role !== 'ADMIN' && !isTruePlatformAdmin(u) && company && rest.certStatus !== 'APPROVED' && !company.legacyExempt && !company.isOwner);
  rest.isOwner = !!(company && company.isOwner);
  rest.isPlatformAdmin = isTruePlatformAdmin(u);
  // effectivePlan 与 routes-membership.effectivePlan 同口径（到期回落 FREE），不再透传原始 plan
  rest.effectivePlan = effectivePlanOf(company);
  // 工商信息不对成员账户下发：前端即便还留着渲染这些字段的代码，也拿不到值。
  // 为何在脱敏层做而不是只靠菜单权限：这是最后一道，能挡住「改了前端/直连 API」两种绕过。
  if (!canEditCompanyProfile(u)) {
    COMPANY_PROFILE_FIELDS.forEach(k => { delete rest[k]; });
  }
  return rest;
}

// 与账号绑定的资料字段：公司电子章、法人签名、企业信息、头像、昵称、企业微信 webhook。
// 这些不再存在各设备本地，而是随账号走云端，登录即同步、换设备一致。
const PROFILE_FIELDS = [
  'name', 'avatar',
  'companyStampPng', 'legalSignPng',
  'companyCode', 'companyAddr', 'companyContact', 'companyPhone', 'companyName',
  // 2026-12-08 营业执照 OCR 识别的工商信息（注册资本/营业期限/登记机关）
  'companyCapital', 'companyPeriod', 'companyAuthority',
  'webhook'
];
// 工商信息：统一社会信用代码、联系电话、对接联系人、联系地址。
// 这些字段一旦被操作员改错，合同模板与报关资料会连带出错，所以读写都收归主账户/平台管理员
// （与 adminOnly 同口径）。前端藏菜单只是示意，真正的门在这里。
const COMPANY_PROFILE_FIELDS = ['companyCode', 'companyAddr', 'companyContact', 'companyPhone', 'companyName', 'companyCapital', 'companyPeriod', 'companyAuthority'];

function canEditCompanyProfile(user) {
  return !!(user && (user.isMain || isTruePlatformAdmin(user)));
}

/**
 * 取某公司的主账户（签约/盖章主体）。操作员（子账户）需要公司电子章或工商信息来签署合同时，
 * 这些字段只存在于主账户的资料里，故需按 companyId 回落到主账户。
 * 找不到（或尚未建公司）返回 null。
 */
function mainUserOf(companyId) {
  if (!companyId) return null;
  return Object.values(data.users || {}).find(u => u && !u.deleted && u.isMain && u.companyId === companyId) || null;
}

/**
 * 解析「当前用户实际可用的公司档案」：优先本人，本人为空时回落主账户。
 * 适用字段 = 公司电子章/法人签名（PROFILE_FIELDS）+ 工商信息（COMPANY_PROFILE_FIELDS）。
 * 设计取舍：
 *   - 操作员签署合同用的是「公司的章」，本就该从主账户取；若操作员自己上传了章，则优先用本人的。
 *   - 工商信息（公司名/地址/电话/联系人/统一社会信用代码）只由主账户维护，操作员天然为空，回落主账户即可。
 *   - 此函数只读、不写，且只暴露公司级字段，不改变「工商信息只有主账户能写」的口径。
 * 入参是落盘态的 user（来自 data.users），不是 publicUser（后者已对操作员脱敏，取不到值）。
 */
const COMPANY_PROFILE_RESOLVE_FIELDS = [...COMPANY_PROFILE_FIELDS, 'companyStampPng', 'legalSignPng'];
function resolveCompanyProfile(user) {
  if (!user) return {};
  const main = mainUserOf(user.companyId);
  const out = {};
  COMPANY_PROFILE_RESOLVE_FIELDS.forEach(k => {
    const self = user[k];
    if (self && (typeof self !== 'string' || self.trim())) { out[k] = self; return; }
    if (main && main[k] && (typeof main[k] !== 'string' || main[k].trim())) out[k] = main[k];
  });
  return out;
}

function updateProfile(user, patch) {
  if (!patch || typeof patch !== 'object') return user;
  for (const k of PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) {
      // 空字符串视为清空；其余原样保存（base64 可能很长，但 PUT 已放宽到 25mb）
      user[k] = patch[k] == null ? '' : patch[k];
    }
  }
  return user;
}

/**
 * 登录日志写库（site-spec-p6-delta-attachment-log §3）：密码登录 / 短信登录的成功与失败均落 loginLogs。
 * 由 server.js 与 routes-accounts.js 两处登录路径调用。零依赖、向后兼容（集合已在 store.js 初始化）。
 */
function logLogin({ phone, userId, ok, ip, ua }) {
  if (!data.loginLogs) data.loginLogs = {};
  const id = newId('log');
  data.loginLogs[id] = {
    id,
    userId: userId || '',
    phone: phone || '',
    ip: (ip || '').slice(0, 64),
    ua: (ua || '').slice(0, 256),
    ok: !!ok,
    at: Date.now()
  };
  persist();
}

// ============ 共享鉴权中间件（P1-4 收敛）============
// 原为各 routes-*.js 与 server.js 各自重复定义 21+ 份，逻辑完全一致，仅格式微差。
// 现统一收敛到本模块，避免日后漂移（例如某文件漏改 deleted 校验）。

/**
 * 解析 Bearer 凭证 → 校验 → 注入 req.user（含注销账户拦截）。
 * 支持两种等价凭证，二者皆可访问全部现有接口（询价/订单/财务…）：
 *   ① JWT（人工登录态，30d 有效期）—— req.authVia='jwt'
 *   ② API Key（连接器/自动化凭证，长期有效，可随时吊销重生成）—— req.authVia='apikey'
 * 优先试 JWT；若非 JWT 或失效且形如 ysk_ 前缀，则按 SHA-256 哈希比对 apiKeyHash。
 */
function authUser(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (token) {
    const payload = verifyToken(token);
    if (payload) {
      const u = data.users[payload.uid];
      // 2026-12-15：JWT 通道也必须校验账号状态。原先只判 deleted，而主账户「停用」只写
      // status 不写 deleted（routes-accounts.js:449-451、:466）→ 被停用账号的已签发令牌
      // 最长 30 天内仍全权有效，权限撤销形同虚设。与密码登录 routes-accounts.js:320/339、
      // API Key 通道 auth.js:368、OAuth oauth-server.js:289/305/324 的停用口径对齐。
      // 只拦 DISABLED：PENDING 是「已建号、待激活」的正常中间态（routes-accounts.js:410
      // 建号即发 token，:321 激活前不给登录 token），拦掉会打断子账号激活链路。
      if (u && !u.deleted && u.status !== 'DISABLED') {
        req.user = u; req.authVia = 'jwt'; return next();
      }
    }
    const byKey = verifyApiKey(token);
    if (byKey) { req.user = byKey; req.authVia = 'apikey'; return next(); }
  }
  return res.status(401).json({ error: 'unauthorized' });
}

/** 仅主账户（公司内）；非主账户 → 403 main_only */
function requireMain(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  if (!req.user.isMain) return res.status(403).json({ error: 'main_only' });
  next();
}

/**
 * 平台自有公司（辰运通自己）的主账户不得自助充值：升级套餐/购买扩容/下单支付。
 * 平台方看的是同行的套餐与扩容情况，自己不产生充值订单。这是前端隐藏入口之后的后端双保险，
 * 防止绕过界面直调 API。判定口径与前端 isPlatformOwner() 一致：isMain && company.isOwner。
 * 仅供充值类端点使用；不要用在平台运营/看板端点（那些要放行平台方）。
 */
function isPlatformOwnerUser(u) {
  if (!u || !u.isMain) return false;
  const c = (u.companyId && data.companies) ? data.companies[u.companyId] : null;
  return !!(c && c.isOwner === true);
}
function requireNonPlatformOwner(req, res, next) {
  if (isPlatformOwnerUser(req.user)) return res.status(403).json({ error: 'platform_owner_no_charge' });
  next();
}

/**
 * 平台运营身份：跨公司平台级数据的准入门槛。
 * 放行两类：① role=ADMIN 平台超管（兼容既有种子/指派路径）；② 平台自有公司主账户（isOwner && isMain）。
 * 普通同行租户主账户（isMain 但非 owner）一律 403——canSeeModule 对 isMain 放行，故平台级端点必须显式收这道。
 */
function isPlatformOperator(u) {
  // 真平台管理员判定：预置的平台管理员账号（手机号白名单）且主账户；
  // 或平台自有公司的正式主账户。禁止再用 role==='ADMIN' 单独判定——租户主账户
  // 可能经旧接口把同公司子账户写成 role=ADMIN（历史兼容数据），那不是平台身份。
  // 存量兼容：未绑定公司的 ADMIN（无 companyId）且手机号在白名单内视为平台管理员。
  if (!u) return false;
  if (isPlatformOwnerUser(u)) return true;
  if (u.role === 'ADMIN' && !u.companyId) return true;   // 存量未绑定公司的系统管理员（种子号等）；租户账号必有 companyId，不走此路
  if (u.role === 'ADMIN' && u.isMain) return true;        // 主账户且 ADMIN：平台超管（提权接口已堵，租户无法自行获得 ADMIN）
  const phones = platformOperatorPhones();
  const phoneHit = !!(u.phone && phones.indexOf(String(u.phone)) >= 0);
  if (!phoneHit) return false;
  if (u.companyId) return !!u.isMain;
  return u.role === 'ADMIN';
}
function platformOperatorPhones() {
  const defaults = ['13800000000', '15000103029'];
  const env = String(process.env.PLATFORM_OWNER_PHONES || '').trim();
  return Array.from(new Set(defaults.concat(env ? env.split(/[,，\s]+/).filter(Boolean) : [])));
}
function isTruePlatformAdmin(u) {
  return isPlatformOperator(u);
}
function requirePlatformOperator(req, res, next) {
  if (!isPlatformOperator(req.user)) return res.status(403).json({ error: 'platform_only' });
  next();
}

/** 仅真平台管理员（跨公司审核/开通/对账）；严禁用于本公司配置管理。
 * 2026-12-09 整改：不再只认 role==='ADMIN'（租户主账户可经旧接口把同公司账号写成
 * ADMIN），改走 isTruePlatformAdmin：平台自有公司主账户，或白名单预置管理员。 */
function requireAdmin(req, res, next) {
  if (!req.user || !isTruePlatformAdmin(req.user)) return res.status(403).json({ error: 'admin_only' });
  next();
}

/** 公司管理员（本公司主账户 isMain，或真平台管理员）均可——本公司配置管理用。
 * 注意：普通历史 role=ADMIN 但非本公司主账户、非真平台管理员的账号不再凭 role 通过；
 * 公司内全量权限统一由 isMain 表达，避免「双主账户」与租户提权。 */
function adminOnly(req, res, next) {
  if (!req.user || (!req.user.isMain && !isTruePlatformAdmin(req.user))) return res.status(403).json({ error: 'admin_only' });
  next();
}

/**
 * 单主约束（防御性可观测）：扫描全部用户，确认 companyId 下至多一个 isMain 且未删除的主账户。
 * 设计取舍：
 *   ① 仅告警、不抛异常——既有的「子账户经 /api/users/:uid/role 提升 ADMIN 即 isMain」是合法路径，
 *      且有 test-security-fixes.js 覆盖，强行拦截会破坏该测试；真正的跨企业防重注册闸门在
 *      server.js 注册端点（USCC 唯一）。此处只做运行时可观测与启动期体检。
 *   ② exceptUserId 排除「刚被设为 isMain 的本人」，否则注册自己会误报。
 * 返回 { mains:[userId...], ok:boolean }。
 */
function assertSingleMain(companyId, exceptUserId) {
  if (!companyId) return { mains: [], ok: true };
  const mains = Object.values(data.users || {}).filter(u =>
    u && !u.deleted && u.isMain && u.companyId === companyId && u.id !== exceptUserId);
  if (mains.length > 0) {
    console.warn('[auth] 单主约束告警：公司 ' + companyId + ' 存在 ' + mains.length +
      ' 个主账户（除 ' + (exceptUserId || '无') + '）：' + mains.map(m => m.id).join(','));
  }
  return { mains, ok: mains.length === 0 };
}

// ============ API Key（连接器凭证）============
// 设计：每个账号一个唯一 API Key，明文仅在生成/重生成时返回一次；落盘只存 SHA-256 哈希 + 掩码。
// 凭证格式 ysk_<base64url(24字节随机)>（192-bit 熵）。验证时重算哈希并线性比对 apiKeyHash。
// 已注销(deleted) / 禁用(DISABLED) / 待激活(PENDING) 账号的 Key 一律拒绝（防越权访问）。
const API_KEY_PREFIX = 'ysk_';
function genApiKey() {
  return API_KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
}
function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}
function maskApiKey(key) {
  const s = String(key);
  if (s.length < 8) return API_KEY_PREFIX + '****';
  return s.slice(0, 4) + '****' + s.slice(-4);
}
/** 为账号分配新 Key：写哈希+掩码，返回明文（仅此一次可见） */
function assignApiKey(user) {
  const raw = genApiKey();
  user.apiKeyHash = hashApiKey(raw);
  user.apiKeyMasked = maskApiKey(raw);
  user.apiKeyCreatedAt = Date.now();
  return raw;
}
/** 吊销：清空哈希+掩码，Key 立即失效；需重新生成才有新 Key */
function revokeApiKey(user) {
  user.apiKeyHash = '';
  user.apiKeyMasked = '';
  user.apiKeyCreatedAt = 0;
}
/** 按明文 Key 反查账号（验证用）。非 ysk_ 前缀直接短路，避免无谓哈希+扫描。 */
function verifyApiKey(token) {
  if (!token || typeof token !== 'string' || !token.startsWith(API_KEY_PREFIX)) return null;
  const hash = hashApiKey(token);
  const user = Object.values(data.users || {}).find(u => u && !u.deleted && u.apiKeyHash === hash);
  if (!user) return null;
  if (user.status === 'DISABLED' || user.status === 'PENDING') return null;
  return user;
}

module.exports = {
  JWT_SECRET, hashPassword, verifyPassword, signToken, verifyToken,
  validLegalId, encryptLegalId, decryptLegalId,
  findUserByPhone, createUser, publicUser, PROFILE_FIELDS, COMPANY_PROFILE_FIELDS,
  canEditCompanyProfile, updateProfile, logLogin, mainUserOf, resolveCompanyProfile,
  authUser, requireMain, requireAdmin, adminOnly, assertSingleMain, isPlatformOwnerUser, requireNonPlatformOwner,
  isPlatformOperator, requirePlatformOperator, isTruePlatformAdmin, platformOperatorPhones,
  genApiKey, hashApiKey, maskApiKey, assignApiKey, revokeApiKey, verifyApiKey,
  API_KEY_PREFIX
};
