// 第十期 · 企业版会员 / 企业认证 / 存盘配额（site-spec-p10-membership，v1.0 冻结）
// 端点一览：
//   公开/登录：GET /api/plans
//   公司主账户（requireMain）：GET /api/company/plan（authUser）、POST|GET /api/company/certify|cert、
//     POST /api/company/reserved-phone/send|verify、GET /api/company/storage、
//     POST /api/company/storage-topup、GET /api/company/storage-topups
//   平台管理员（requireAdmin，跨公司）：GET /api/admin/company-certs、
//     PUT /api/admin/company-cert/:cid、PUT /api/admin/company-plan/:cid、
//     PUT /api/admin/storage-topup/:id、POST /api/admin/storage/reconcile
// 同时导出 ensureMembershipMigration()（server.js 启动执行一次，幂等）与存取助手
// （供 routes-files.js / routes-accounts.js 复用）。
//
// 依赖单向：store ← notify ← routes-membership；auth / integrations 亦不反向依赖本文件。
// **本文件绝不 require routes-accounts / routes-files**（否则与「它们顶部 require 本文件」形成循环）。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, requireNonPlatformOwner } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const integrations = require('./integrations');
const gateway = require('./payment-gateway');
const { httpError, logOp, parsePage } = notify;
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// 归档路径必须与 store.js 的 FILE 同口径（DATA_FILE 覆盖 + 同目录 data.json）。
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ================= 常量（§3.5 / §11 用户定案）=================
const MB = 1024 * 1024, GB = 1024 * MB, TB = 1024 * GB;
const DEFAULT_QUOTA_BYTES = 100 * MB; // FREE 档 = 现有 MAX_TOTAL_BYTES，存量公司零行为变化（D5）

/**
 * 平台自有公司的稳定识别标识（2026-11-24 修复）。
 *
 * 背景：isOwner 原先只在启动迁移时按「公司名含辰运通（上海）国际物流有限公司」或
 * 「主账户手机号=13800000000」判定。一旦公司改名（用户 2026-11-24 反馈已改名），
 * 或用户用新公司名重新注册（注册时显式写 isOwner:false），旧判据永久失效，
 * 导致平台方账号一直显示「升级套餐/购买扩容」、看不到平台看板——无法自愈。
 *
 * 修复：改用手机号白名单作为稳定标识（手机号不随公司名变），支持 env 覆盖；
 * 迁移时无条件把白名单手机号所属公司纠正为 isOwner=true（覆盖旧的 false），
 * 保留公司名/种子号判据作兜底。这样改不改名、重不重新注册都能识别。
 */
const DEFAULT_PLATFORM_OWNER_PHONES = ['13800000000', '15000103029'];
function platformOwnerPhones() {
  const env = String(process.env.PLATFORM_OWNER_PHONES || '').trim();
  const list = env ? env.split(/[,，\s]+/).filter(Boolean) : DEFAULT_PLATFORM_OWNER_PHONES.slice();
  // env 只做追加，保证默认两个号始终生效（种子号 + 用户主号），避免误配丢权限。
  return Array.from(new Set(DEFAULT_PLATFORM_OWNER_PHONES.concat(list)));
}
function isPlatformOwnerPhone(phone) {
  return !!phone && platformOwnerPhones().indexOf(String(phone)) >= 0;
}

/** 会员套餐定价（单位：元 / 年；价格集中这一处，按业务调整即可）。
 *  FREE = 0（免费版，不允许下单购买）；订单金额由 price×100 派生为「分」整数（amountCents），
 *  避免浮点误差。2026-11-25 起仅保留 FREE/BASIC/PRO 三档、全部按年计价（原 ENTERPRISE 已删除）：
 *  BASIC 2999 元/年（5GB）、PRO 9999 元/年（200GB）。付费套餐有效期 365 天，到期自动降 FREE 并回收套餐配额。 */
const PLAN_PRICES = { FREE: 0, BASIC: 2999, PRO: 9999 };

/** 会员套餐（D4）：subAccountLimit -1 = 不限。
 *  2026-11-05 清理：原 apiDailyQuota / aiOcrQuota 两个字段已从 PLANS、GET /api/company/plan
 *  出参、前端套餐卡片一并删除。理由：全仓 grep 确认它们**没有任何消费方做额度拦截**，
 *  且系统并无 OCR 能力（features 里的「AI 单据识别」同为不存在的承诺）——只在套餐页
 *  显示一个从未生效的数字，属于虚假宣传，也会误导后续积分方案按「已有配额」去复用。
 *  真实存在的限流是 routes-openapi.js 的 per-key ratePerMin 与 ratelimit.js 的匿名 IP 限流。
 *  待积分/套餐体系落地时，应以「预扣→结算」的真实拦截重建额度，而不是复活这两个展示字段。 */
const PLANS = {
  FREE:  { subAccountLimit: 3,   storageQuotaBytes: 100*MB, price: PLAN_PRICES.FREE,  features: ['基础功能','试用'] },
  BASIC: { subAccountLimit: 10,  storageQuotaBytes: 5*GB,   price: PLAN_PRICES.BASIC, features: ['基础功能','API 开放'] },
  PRO:   { subAccountLimit: 50,  storageQuotaBytes: 200*GB, price: PLAN_PRICES.PRO,   features: ['API 开放','报价穿透'] }
};

/**
 * 统计某公司占用的子账号名额（套餐计费口径）—— 全局唯一权威实现。
 *
 * 判据必须是「公司对象上的 mainUserId」（建公司/注册时写入，提权改不到），绝不能用
 * user.isMain：routes-system.js 的 PUT /api/users/:uid/role 把子账号提成 ADMIN 时会置
 * isMain=true，若用 !isMain 计数，主账户把第 4 个子账号提 ADMIN 后该账号便不再占名额，
 * 可反复提权无限新建，绕开 PLANS.subAccountLimit（2026-11-24 修复的计费漏洞）。
 *
 * 兼容老数据：company.mainUserId 缺失（或指向已删用户）时，回退到「该公司最早的未删除
 * isMain 用户」且最多豁免一个——即便历史数据已被提权出多个 isMain，也只豁免一个，
 * 其余一律计入，避免把漏洞数据永久合法化。
 */
function countSubAccounts(companyId) {
  if (!companyId) return 0;
  const users = Object.values(data.users || {}).filter(u =>
    u && !u.deleted && u.companyId === companyId);
  let mainUid = null;
  const company = (data.companies && data.companies[companyId]) || null;
  if (company && company.mainUserId && users.some(u => u.id === company.mainUserId)) {
    mainUid = company.mainUserId;
  } else {
    const mains = users.filter(u => u.isMain)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (mains.length) mainUid = mains[0].id;
  }
  return users.filter(u => u.id !== mainUid).length;
}

/** 扩容包档位（§11-D 定案：预设 + 自定义双支持）。
 *  priceCents = 该档位定价（单位「分」整数，与订单 amountCents 一致，集中在此调整）。
 *  自定义容量按 TOPUP_PRICE_PER_GB_CENTS × GB 计算（同样为分的整数）。 */
const TOPUP_PACKAGES = {
  TOPUP_10G:  { bytes: 10*GB,  priceCents: 5000   },
  TOPUP_50G:  { bytes: 50*GB,  priceCents: 25000  },
  TOPUP_100G: { bytes: 100*GB, priceCents: 50000  },
  TOPUP_500G: { bytes: 500*GB, priceCents: 250000 }
};
const TOPUP_PRICE_PER_GB_CENTS = 500; // 自定义容量单价：5 元 / GB / 年（单位：分；2026-11-25 按年计价）
const TOPUP_MIN_BYTES = GB; // 自定义 bytes 下限 1GB
const TOPUP_MAX_BYTES = TB; // 自定义 bytes 上限 1TB
const CERT_IMAGE_MAX_BYTES = 5 * MB; // 营业执照图片硬上限 5MB（§3.1①）
const ORDER_PLAN_DAYS = 365; // 套餐订单生效天数（planExpiresAt = 生效时刻 + 365 天 ≈ 1 年），2026-11-25 起按年
const ORDER_EXPIRE_MS = 30 * 60 * 1000; // 支付订单超时：PENDING_PAY 下单后 30 分钟内须支付，否则置 EXPIRED 不可再付

// ===== P2-7：订单/扩容记录滚动裁剪（2026-11-25）=====
// 背景：paymentOrders / storageTopups 只增不减，长期运行 data.json 持续膨胀。
// 策略：只删「终态 + 足够旧」的记录；状态枚举以本文件实际写入值为准：
//   paymentOrders：PENDING_PAY(下单) / PAID(confirm) / EXPIRED(超时) / CANCELLED(取消)；
//   storageTopups：PENDING(申购) / ACTIVE(管理员 CONFIRM 或在线支付 confirm) / REJECTED(管理员 REJECT)。
// 铁律（宁可少删）：
//   1) ACTIVE 扩容绝不裁剪——activeTopupBytes() 用它计算生效配额，误删 = 用户存盘配额凭空消失；
//   2) PENDING / PENDING_PAY 不裁——仍可能被确认/支付，保守留着；
//   3) PAID 是财务对账凭据，保留 365 天才允许裁（远于其它终态的 90 天）；
//   4) 状态缺失 / createdAt 非法的历史数据一律跳过不删；
//   5) 不在读路径删除；只在启动迁移 + 写入新记录时惰性触发。
const DAY_MS = 24 * 60 * 60 * 1000;
const RECORD_PRUNE_POLICY = {
  paymentOrders: {
    EXPIRED: 90 * DAY_MS,      // 支付超时单：90 天后无继续支付可能
    CANCELLED: 90 * DAY_MS,    // 用户主动取消：90 天后不再是有效对账对象
    PAID: 365 * DAY_MS         // 财务凭据：保留满 1 年才裁（保守）
    // PENDING_PAY 刻意不列入：仍可能支付，超时后由 /pay|/confirm 置 EXPIRED 再走 90 天
  },
  storageTopups: {
    REJECTED: 90 * DAY_MS,     // 管理员驳回的扩容申请：90 天后无业务价值
    EXPIRED: 90 * DAY_MS,      // 前向兼容：若将来引入到期扩容终态
    CANCELLED: 90 * DAY_MS,    // 前向兼容
    REFUNDED: 90 * DAY_MS      // 前向兼容
    // ACTIVE / PENDING 刻意不列入：ACTIVE 是配额来源，PENDING 仍可能被确认
  }
};
const PRUNE_ACTOR = { id: 'system', name: '系统', role: 'SYSTEM' };

/** 套餐档位排序（P1-1 降级拦截）：rank 越大档位越高。FREE 为兜底基准。 */
const PLAN_RANK = { FREE: 0, BASIC: 1, PRO: 2 };

/** USCC 校验位（GB 32100-2015）：前 17 位按字符集取索引 × 权重求和，(31 - sum%31)%31 得校验位 */
const USCC_CHARS = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1,3,9,27,19,26,16,17,20,29,25,13,8,24,10,30,28];
const USCC_RE = /^[0-9A-Z]{18}$/;
const PHONE_RE = /^1[3-9]\d{9}$/;

// 预留手机号短信：语义复刻 routes-accounts.js（§4.3 / D7），**不改其文件**
const SMS_CODE_TTL = Number(process.env.SMS_CODE_TTL_MS) || 5 * 60 * 1000; // 验证码有效期 5 分钟
const SMS_COOLDOWN = Number(process.env.SMS_COOLDOWN_MS) || 60 * 1000;     // 同手机号 60 秒 1 条
const SMS_DAILY_MAX = Number(process.env.SMS_DAILY_MAX) || 10;             // 同手机号每日 10 条
const SMS_MAX_TRIES = 5;                 // 校验错误 5 次
const SMS_LOCK_MS = 30 * 60 * 1000;      // 锁定 30 分钟
const RESERVED_PHONE_PURPOSE = 'RESERVED_PHONE';

// ================= 工具 =================
function nowMs() { return Date.now(); }
function pad2(n) { return String(n).padStart(2, '0'); }
function validPhone(p) { return typeof p === 'string' && PHONE_RE.test(p.trim()); }
function maskPhone(p) { p = String(p || ''); return p.length >= 11 ? p.slice(0, 3) + '****' + p.slice(-4) : p; }
/** AJ-7：opLog 里的 USCC 只留后 4 位——工单主记录仍存全量供审核/唯一性校验，日志不扩散 PII。 */
function maskUscc(v) {
  const s = String(v == null ? '' : v);
  return s.length <= 4 ? '*'.repeat(s.length) : ('*'.repeat(s.length - 4) + s.slice(-4));
}

/** 18 位 USCC + 标准校验位算法；任一位不在字符集或校验位不符 → false（不抛） */
function validUscc(s) {
  if (typeof s !== 'string') return false;
  const v = s.trim();
  if (!USCC_RE.test(v)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const idx = USCC_CHARS.indexOf(v[i]);
    if (idx < 0) return false; // I/O/Z/S/V 不在字符集
    sum += idx * USCC_WEIGHTS[i];
  }
  return v[17] === USCC_CHARS[(31 - sum % 31) % 31];
}

/**
 * 生效套餐：两条**相互独立**的生效路径（2026-11-05 解耦「套餐权益」与「企业认证」）。
 *
 * 判定顺序（自上而下，命中即返回）：
 *   0) 兜底：company 为空 / plan 非法 / plan === 'FREE'                → 'FREE'
 *   1) 付费期路径（2026-11-25 起优先）：planStartAt>0 && planExpiresAt>0
 *      → 未到期（planExpiresAt > now）返回 company.plan；
 *        已到期（planExpiresAt <= now）返回 'FREE'——认证用户同样到期降 FREE，续费后恢复。
 *      （在线支付订单 confirm 正是这么设：planStartAt=now、
 *        planExpiresAt=now + ORDER_PLAN_DAYS(365) 天）
 *   2) 认证路径（仅无明确到期日的历史数据）：certStatus === 'APPROVED' → company.plan
 *      （管理员 PUT /api/admin/company-plan/:cid 只设 planStartAt、planExpiresAt 默认 0，
 *        属「无明确到期日」，仍走原认证路径，历史语义不变）
 *   3) 其余                                                           → 'FREE'
 *
 * 认证是独立的实名/合规门槛（USCC 校验与锁定、公开企业名录、预留手机号核验等），
 * 付费购买套餐**不替代**认证；反之未认证也不再冻结「已付费购买且在有效期内」的套餐权益。
 * 但付费套餐一律 365 天有效期，到期即失效——不再因认证状态而永久有效。
 * 消费方：GET /api/company/plan 的 limits、routes-accounts.js 子账号上限守卫、
 * getEntitlements 的 canUseAdvanced，因此到期后这些权益同步回落 FREE。
 */
function effectivePlan(company) {
  if (!company || !PLANS[company.plan] || company.plan === 'FREE') return 'FREE';
  const start = Number(company.planStartAt);
  const exp = Number(company.planExpiresAt);
  if (start > 0 && exp > 0) return exp > nowMs() ? company.plan : 'FREE';
  if (company.certStatus === 'APPROVED') return company.plan;
  return 'FREE';
}

/**
 * 权益视图（2026-11-22）：给前端与 access-gate 一个一致的判定口径。
 *   certified     = 认证通过 或 存量宽限 或 平台自有
 *   canUseBusiness= 已认证（业务功能可用）
 *   canUseAdvanced= 平台自有 或（已认证 且 生效套餐非 FREE）
 * 平台 ADMIN 在调用侧单独豁免（此处无 user 上下文）。
 */
function getEntitlements(company) {
  const isOwner = !!(company && company.isOwner);
  const legacyExempt = !!(company && company.legacyExempt);
  const certStatus = (company && company.certStatus) || 'NONE';
  const eff = effectivePlan(company);
  const certified = isOwner || legacyExempt || certStatus === 'APPROVED';
  return {
    isOwner, legacyExempt, certStatus, effectivePlan: eff,
    certified,
    canUseBusiness: certified,
    canUseAdvanced: isOwner || (certified && eff !== 'FREE')
  };
}

/** 平台自有公司的「无限」配额哨兵：1 PB，实际业务不可能触及，上传闸与用量端点统一用它。
 *  不改动公司数据里的 storageQuotaBytes（保持 FREE 档快照不被污染），只在读取层对 isOwner 放行。 */
const UNLIMITED_QUOTA_BYTES = 1024 * TB;

/** 公司存盘配额（字节）：平台自有公司不限（1PB 哨兵）；缺省/非法 → FREE 档 100MB */
function getQuotaBytes(company) {
  if (company && company.isOwner) return UNLIMITED_QUOTA_BYTES;
  const n = Number(company && company.storageQuotaBytes);
  return n > 0 ? n : DEFAULT_QUOTA_BYTES;
}

/** 公司子账号上限：平台自有公司不限（-1）；其余按生效套餐。 */
function getSubAccountLimit(company) {
  if (company && company.isOwner) return -1;
  return PLANS[effectivePlan(company)].subAccountLimit;
}

/** 套餐基础配额快照：缺省时按当前 plan 推导（老数据兜底） */
function storageBaseOf(company) {
  const n = Number(company && company.storageBaseBytes);
  if (n > 0) return n;
  const p = (company && PLANS[company.plan]) ? company.plan : 'FREE';
  return PLANS[p].storageQuotaBytes;
}

/** 本公司全部 ACTIVE 扩容字节数（叠加配额的对账来源） */
function activeTopupBytes(companyId) {
  return Object.values(data.storageTopups || {})
    .filter(t => t && !t.deleted && t.companyId === companyId && t.status === 'ACTIVE')
    .reduce((s, t) => s + (Number(t.bytes) || 0), 0);
}

/** 上传成功后 += size（调用方负责 persist；company 为空则跳过不报错） */
function addStorageUsed(company, bytes) {
  if (!company) return 0;
  const b = Number(bytes) || 0;
  company.storageUsedBytes = (Number(company.storageUsedBytes) || 0) + b;
  return company.storageUsedBytes;
}

/** 软删后 -= size，下限截到 0（防历史漂移扣成负数） */
function subStorageUsed(company, bytes) {
  if (!company) return 0;
  const b = Number(bytes) || 0;
  const next = (Number(company.storageUsedBytes) || 0) - b;
  company.storageUsedBytes = next > 0 ? next : 0;
  return company.storageUsedBytes;
}

/**
 * 存盘对账：重算 = Σ(非软删 且 !noQuota 且 同公司 的 attachments.size)，写回 storageUsedBytes。
 * 返回 {companyId, before, after, delta}；公司不存在返回 null。
 * 不内部 persist——由调用方（迁移 / 管理端点）统一落盘。
 */
/**
 * 实时存盘用量（字节）：以服务器实际附件数据为准，
 * = Σ(非软删 且 !noQuota 且 同公司 的 attachments.size)。
 * 这是「已用空间」的单一事实来源——用于读取端自愈与启动对账，杜绝增量计数器漂移导致的「建了数据却显示 0」。
 */
function computeStorageUsed(companyId) {
  let sum = 0;
  Object.values(data.attachments || {}).forEach(a => {
    if (!a || a.deleted || a.noQuota) return;      // noQuota 件不计入用户配额（§3.4）
    if (a.companyId !== companyId) return;
    sum += Number(a.size) || 0;
  });
  return sum;
}

function reconcileStorage(companyId) {
  const company = data.companies[companyId];
  if (!company) return null;
  const before = Number(company.storageUsedBytes) || 0;
  const after = computeStorageUsed(companyId);
  company.storageUsedBytes = after;
  return { companyId, before, after, delta: after - before };
}

/**
 * 套餐到期惰性回收配额（配额一致性最后一块）：只改配额数据，不改 effectivePlan 的判定顺序。
 * 照搬 GET /api/company/storage 的「实时对账 + 有漂移才 persist 自愈」范式，在读取路径惰性执行，
 * 不引入新定时器、不改 server.js。
 *
 * 判据全部满足才回收（天然幂等：回收后 storageBaseBytes 不再等于旧套餐值，后续调用返回 null）：
 *   company 存在 && plan 合法且 !== 'FREE' &&
 *   planStartAt > 0 && planExpiresAt > 0 && planExpiresAt <= Date.now() &&
 *   company.storageBaseBytes === PLANS[company.plan].storageQuotaBytes（基础配额仍是旧套餐值，尚未回收）
 *   （2026-11-25 起认证公司过期同样回收，故不再排除 certStatus === 'APPROVED'）
 * 回收动作：storageBaseBytes = PLANS.FREE.storageQuotaBytes；
 *   storageQuotaBytes = 新基础 + activeTopupBytes(company.id)（**保留用户已单独购买的扩容包**，只回收套餐部分）。
 * 不内部 persist，由调用方（GET /api/company/plan|storage）统一落盘；
 * 返回 { companyId, before, after }，未命中返回 null。
 *
 * 说明：
 *  · 认证公司的付费套餐到期后同样降 FREE（不再因认证永久有效），同样触发回收；
 *  · 管理员 PUT /api/admin/company-plan 未显式传 expiresAt 时 planExpiresAt 默认 0，因 exp>0 判据天然不命中，不受影响；
 *  · 只降配额不删任何附件/数据：已用超限时仅拒绝新上传（沿用既有 quota 闸行为），不破坏用户数据。
 */
function reconcileExpiredPlan(company) {
  if (!company || !PLANS[company.plan] || company.plan === 'FREE') return null;
  if (!(Number(company.planStartAt) > 0)) return null;
  const exp = Number(company.planExpiresAt);
  if (!(exp > 0) || exp > nowMs()) return null;
  if (Number(company.storageBaseBytes) !== PLANS[company.plan].storageQuotaBytes) return null;
  const before = {
    plan: company.plan,
    storageBaseBytes: Number(company.storageBaseBytes) || 0,
    storageQuotaBytes: Number(company.storageQuotaBytes) || 0,
    planExpiresAt: exp
  };
  company.storageBaseBytes = PLANS.FREE.storageQuotaBytes;
  company.storageQuotaBytes = company.storageBaseBytes + activeTopupBytes(company.id);
  const after = { storageBaseBytes: company.storageBaseBytes, storageQuotaBytes: company.storageQuotaBytes };
  logOp({ id: 'system', name: '系统', role: 'SYSTEM' }, {
    action: 'UPDATE', entity: 'COMPANY_PLAN_EXPIRE', entityId: company.id,
    summary: '付费套餐到期回收配额：' + company.plan + '（' + (company.name || company.id) + '）',
    detail: { companyId: company.id, before, after }
  });
  return { companyId: company.id, before, after };
}

// ================= 鉴权中间件（本地复刻 routes-accounts.js 范式）=================
/** 仅主账户（公司内） */
/**
 * 仅平台管理员（D3：role==='ADMIN'，跨公司审核/开通/对账）。
 * 注意与 routes-system.js 的 adminOnly（isMain 亦可）区别：本闸门**只认 role**，
 * 严禁用 requireMain 做跨公司审核——FORWARDER 主账户天然被排除。
 */

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ================= 验证码（语义复刻 routes-accounts.js §2.4，purpose=RESERVED_PHONE）=================
function genCode() {
  const c = require('crypto');
  return String(c.randomInt(0, 1000000)).padStart(6, '0');
}

/** 取该手机号+用途下最新一条未使用验证码 */
function latestCode(phone, purpose) {
  const list = Object.values(data.smsCodes || {})
    .filter(c => c && c.phone === phone && c.purpose === purpose && !c.used)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list[0] || null;
}

/** 发码前频次校验：60s 冷却 + 每日 10 条（已消费不占额度）。命中即抛，由端点转 429 */
function checkSmsRate(phone) {
  const now = nowMs();
  const all = Object.values(data.smsCodes || {}).filter(c => c && c.phone === phone);
  const last = all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  if (last && (now - last.createdAt) < SMS_COOLDOWN) {
    throw httpError(429, 'rate_limited', { cooldown: Math.ceil((SMS_COOLDOWN - (now - last.createdAt)) / 1000) });
  }
  // 按创建日期统计「当天」条数；已消费（used）验证码不占额度，语义与注释「60s 冷却 + 每日 10 条」一致
  const t = new Date();
  const todayStr = t.getFullYear() + '-' + pad2(t.getMonth() + 1) + '-' + pad2(t.getDate());
  const dayOfRec = ms => { const d = new Date(ms || 0); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); };
  const dayCount = all.filter(c => !c.used && dayOfRec(c.createdAt) === todayStr).length;
  if (dayCount >= SMS_DAILY_MAX) throw httpError(429, 'rate_limited', { reason: 'daily_limit' });
}

/**
 * 创建并发送一条验证码；返回 {ok, devCode?, demo?}。
 * 【2026-11-25 AC-1】与 routes-accounts.js 同口径：先 send 成功再写库+persist。
 * 否则真实短信失败时内存残留未使用记录，占掉当日 10 条额度，用户收不到码却被锁死。
 * demo 模式 {ok:true,demo:true} 属正常成功，照常落库。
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
  const r = await integrations.sms.send(phone, code, purpose);
  if (!data.smsCodes) data.smsCodes = {};
  data.smsCodes[id] = rec;
  persist();
  return r;
}

/**
 * 校验验证码（一次性 / 5 分钟 / 错 5 次锁 30 分钟）。成功返回记录（调用方置 used）；
 * 失败抛 invalid_code(400) / code_expired(400) / code_locked(429)。
 */
function verifySmsCode(phone, code, purpose) {
  const all = Object.values(data.smsCodes || {}).filter(c => c && c.phone === phone && c.purpose === purpose);
  const c = String(code || '');
  // 一次性（防重放）：提供的码若命中「已使用」的码 → 已消耗，直接判 invalid_code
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

  /** 订单/扩容单号随机后缀：n 位大写字母数字（CSPRNG，取代 Math.random，杜绝可预测与生日碰撞）。
   *  注意：Buffer.toString 不支持 base36 编码（会抛 ERR_UNKNOWN_ENCODING），故用随机字节经
   *  取模映射到 36 个字符集，每个字符 8bit→mod36，熵足够且不可预测。 */
  function genOrderSuffix(n) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bytes = crypto.randomBytes(n); // n 字节随机熵，逐字节映射到 36 进制字符
    let s = '';
    for (let i = 0; i < n; i++) s += chars[bytes[i] % 36];
    return s;
  }
  /** 扩容单号（§11-D 定案简规）：STP + YYYYMMDD + '-' + 6 位随机大写字母数字（CSPRNG） */
  function genTopupOrderNo() {
    const d = new Date();
    const ymd = '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    return 'STP' + ymd + '-' + genOrderSuffix(6);
  }

  // ================= 在线支付订单（直接购买，无需申请开通）· 工具 =================
  /** 套餐中文名（订单标题 + 付款界面展示用；与前端 P10_PLAN_NAMES 保持一致） */
  const PLAN_NAMES_CN = { FREE: '免费版', BASIC: '基础版', PRO: '专业版' };

  /** 在线支付订单号：PAY + YYYYMMDD + '-' + 6 位随机大写字母数字（CSPRNG） */
  function genOrderNo() {
    const d = new Date();
    const ymd = '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    return 'PAY' + ymd + '-' + genOrderSuffix(6);
  }

/** 订单表惰性初始化（存量 data.json 无此集合，不改 store.js）。 */
function ensurePaymentOrders() {
  if (!data.paymentOrders) data.paymentOrders = {};
  return data.paymentOrders;
}

/**
 * P2-7 纯函数：按保留策略挑出可裁剪记录，返回 { removedIds, next }。
 * 不读 data、不 persist、不写 opLog、不改入参——便于单测与幂等复核。
 * 只有「状态在策略白名单内 && createdAt 为合法正数 && 距今 >= 该状态 TTL」才删；
 * 其余（含 undefined/null 集合、状态缺失、时间非法、ACTIVE、PENDING）原样保留。
 */
function pruneRecords(collection, now, policy) {
  const removedIds = [];
  const next = {};
  const src = (collection && typeof collection === 'object' && !Array.isArray(collection)) ? collection : {};
  const pol = (policy && typeof policy === 'object') ? policy : {};
  const t = Number(now);
  Object.keys(src).forEach(id => {
    const rec = src[id];
    let removable = false;
    if (rec && typeof rec === 'object' && Number.isFinite(t)) {
      const status = rec.status;
      const ttl = (typeof status === 'string' && Object.prototype.hasOwnProperty.call(pol, status))
        ? Number(pol[status]) : NaN;
      const created = Number(rec.createdAt);
      if (Number.isFinite(ttl) && ttl > 0 && Number.isFinite(created) && created > 0 && t - created >= ttl) {
        removable = true;
      }
    }
    if (removable) removedIds.push(id);
    else next[id] = rec;
  });
  return { removedIds, next };
}

/**
 * 裁剪归档（2026-11-25 O组）：删前先把整条记录 append 到 data.json.prune-YYYYMMDD.jsonl。
 * 一行一条 JSON，含集合名/id/原记录/裁剪时间，人工可用 JSON.parse 逐行还原。
 * 用 open('a') + writeSync + fsyncSync：写失败抛错 → 调用方放弃本次删除（保数据优先）。
 */
function archivePrunedRecords(collectionKey, removedIds, coll, now) {
  if (!removedIds.length) return;
  const d = new Date(now);
  const ymd = '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  const archivePath = DATA_FILE + '.prune-' + ymd + '.jsonl';
  const lines = removedIds.map(id => JSON.stringify({
    at: now, collection: collectionKey, id, record: coll[id]
  })).join('\n') + '\n';
  let fd = null;
  try {
    fd = fs.openSync(archivePath, 'a');
    fs.writeSync(fd, lines, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

/**
 * P2-7 写入/迁移共用的裁剪执行器：对两个集合做裁剪；有删除才写一条 RECORD_PRUNE opLog，
 * 并由调用方决定何时 persist（persistNow=false 时由调用方现有的 persist 统一落盘，避免重复写盘）。
 * 注意：必须**原地 delete** 而非替换 data[key]——调用方（下单端点）持有集合引用，
 * 替换引用会让紧接着写入的新记录丢失。
 * 2026-11-25：delete 前先归档；归档失败则该集合本轮不删，数据留在主库里等下次重试。
 */
function applyRecordPrune(actor, persistNow) {
  const now = nowMs();
  const details = {};
  let count = 0;
  Object.keys(RECORD_PRUNE_POLICY).forEach(key => {
    const res = pruneRecords(data[key], now, RECORD_PRUNE_POLICY[key]);
    if (!res.removedIds.length) return;
    const coll = data[key] || (data[key] = {});
    try {
      archivePrunedRecords(key, res.removedIds, coll, now);
    } catch (e) {
      console.error('[prune] 归档失败，跳过 ' + key + ' 共 ' + res.removedIds.length + ' 条裁剪（数据保留待重试）:', e.message);
      return;
    }
    res.removedIds.forEach(id => { delete coll[id]; });
    count += res.removedIds.length;
    details[key] = res.removedIds.length;
  });
  if (count > 0) {
    const parts = Object.keys(details).map(k => k + ' ' + details[k] + ' 条');
    logOp(actor || PRUNE_ACTOR, {
      action: 'DELETE', entity: 'RECORD_PRUNE', entityId: 'records',
      summary: '滚动裁剪历史记录 ' + count + ' 条（' + parts.join('、') + '）',
      detail: Object.assign({ count, at: now }, details)
    });
    if (persistNow !== false) persist();
  }
  return { count, details };
}

/** 订单商品标题（落库 + 付款界面展示，纯中文、小白可懂）。 */
function orderTitle(type, plan, packageId, bytes) {
  if (type === 'PLAN') {
    return '会员套餐 · ' + (PLAN_NAMES_CN[plan] || plan) + '（' + ORDER_PLAN_DAYS + ' 天）';
  }
  const gb = Math.round(Number(bytes || 0) / GB * 10) / 10;
  return '存盘扩容 · ' + gb + ' GB';
}

/**
 * 订单定价（金额一律「分」整数，防浮点误差），返回正整数分；非法输入抛 400。
 *  - PLAN : PLAN_PRICES[plan] 元 × 100；FREE / 未知档位 / 金额<=0 一律拒绝（免费版无需购买）。
 *  - TOPUP: 预设档取 TOPUP_PACKAGES[packageId].priceCents；
 *           自定义 bytes 取 round(bytes/GB × TOPUP_PRICE_PER_GB_CENTS)。
 */
function priceOrderCents(type, plan, packageId, bytes) {
  if (type === 'PLAN') {
    if (!PLANS[plan] || plan === 'FREE') throw httpError(400, 'invalid_plan');
    const cents = Math.round(PLAN_PRICES[plan] * 100);
    if (!(cents > 0)) throw httpError(400, 'invalid_plan');
    return cents;
  }
  if (type === 'TOPUP') {
    if (packageId) {
      const pack = TOPUP_PACKAGES[packageId];
      if (!pack) throw httpError(400, 'invalid_package');
      return pack.priceCents;
    }
    const n = Number(bytes);
    if (!Number.isInteger(n) || n < TOPUP_MIN_BYTES || n > TOPUP_MAX_BYTES) {
      throw httpError(400, 'invalid_bytes', { minGB: 1, maxTB: 1 });
    }
    const cents = Math.round(n / GB * TOPUP_PRICE_PER_GB_CENTS);
    if (!(cents > 0)) throw httpError(400, 'invalid_bytes', { minGB: 1, maxTB: 1 });
    return cents;
  }
  throw httpError(400, 'invalid_type');
}

/** 解析并校验 POST /api/company/orders 入参，返回订单核心字段。 */
function buildOrderInput(b) {
  const type = String((b && b.type) || '').trim().toUpperCase();
  if (type !== 'PLAN' && type !== 'TOPUP') throw httpError(400, 'invalid_type');
  const channel = String((b && b.channel) || '').trim();
  if (gateway.CHANNELS.indexOf(channel) < 0) throw httpError(400, 'invalid_channel');
  let plan = '', packageId = '', bytes = 0;
  if (type === 'PLAN') {
    plan = String((b && b.plan) || '').trim().toUpperCase();
    if (!PLANS[plan] || plan === 'FREE') throw httpError(400, 'invalid_plan');
  } else if (b.packageId !== undefined && b.packageId !== null && String(b.packageId).trim() !== '') {
    packageId = String(b.packageId).trim();
    if (!TOPUP_PACKAGES[packageId]) throw httpError(400, 'invalid_package');
    bytes = TOPUP_PACKAGES[packageId].bytes;
  } else {
    const n = Number(b.bytes);
    if (!Number.isInteger(n) || n < TOPUP_MIN_BYTES || n > TOPUP_MAX_BYTES) {
      throw httpError(400, 'invalid_bytes', { minGB: 1, maxTB: 1 });
    }
    bytes = n;
  }
  const amountCents = priceOrderCents(type, plan, packageId, bytes);
  return { type, channel, plan, packageId, bytes, amountCents, title: orderTitle(type, plan, packageId, bytes) };
}

// ================= 端点 =================
function register(app) {

  // ---------- §4.1 会员套餐（读） ----------
  app.get('/api/plans', authUser, (req, res) => {
    try {
      res.json({ plans: PLANS });
    } catch (e) { fail(res, e); }
  });

  // 权益视图（2026-11-22）：前端据此决定是否引导认证/购买套餐；与 access-gate 判定同源
  app.get('/api/company/entitlements', authUser, requireMain, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      if (reconcileExpiredPlan(company)) persist();
      res.json(getEntitlements(company));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/company/plan', authUser, requireMain, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      // 惰性回收：套餐到期后把基础/生效配额回落到 FREE（保留扩容），
      // 与 GET /api/company/storage 口径一致；仅在确有回收时落盘一次。
      if (reconcileExpiredPlan(company)) persist();
      const plan = (company && PLANS[company.plan]) ? company.plan : 'FREE';
      const eff = effectivePlan(company);
      const limits = PLANS[eff];
      const quota = getQuotaBytes(company);
      const used = Number(company && company.storageUsedBytes) || 0;
      const subs = countSubAccounts(req.user.companyId);
      res.json({
        company: {
          plan,
          effectivePlan: eff,
          certStatus: (company && company.certStatus) || 'NONE',
          planExpiresAt: Number(company && company.planExpiresAt) || 0,
          // 买了非免费套餐但尚未生效（未认证且未付费 / 套餐已过期）→ true；供前端判定展示
          trial: (eff === 'FREE' && plan !== 'FREE')
        },
        limits: {
          // 平台自有公司不限子账号（-1）；其余按生效套餐
          subAccountLimit: getSubAccountLimit(company),
          storageQuotaBytes: quota   // 用生效配额（含已购扩容包），与 usage.storageRemaining 同一口径；
                                     // 平台自有公司为 1PB 哨兵（实际无限）
        },
        // 平台自有公司：不限套餐/容量，前端据此显示「平台运营 · 不限量」而非「免费版 / 100MB」
        unlimited: !!(company && company.isOwner),
        usage: { subs, storageUsedBytes: used, storageRemaining: Math.max(0, quota - used) }
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- §4.2 企业认证（公司主账户） ----------
  app.post('/api/company/certify', authUser, requireMain, (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || '').trim();
      const uscc = String(b.uscc || '').trim();
      const licenseImage = String(b.licenseImage || '');
      const contactName = String(b.contactName || '').trim();
      const contactPhone = String(b.contactPhone || '').trim();
      const contactEmail = String(b.contactEmail || '').trim();
      // 必填校验（§4.2 错误码一字不差）
      if (!name || !uscc || !licenseImage || !contactName || !contactPhone) throw httpError(400, 'missing_fields');
      if (!validUscc(uscc)) throw httpError(400, 'invalid_uscc');
      if (!validPhone(contactPhone)) throw httpError(400, 'invalid_phone');
      // 执照图：仅接受 data:image/...;base64,...（防御性格式校验，规格未覆盖此输入态，
      // 新增 invalid_image 错误码——已在验收报告中向主理人明示）；解码后硬上限 5MB
      if (!/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*$/.test(licenseImage)) {
        throw httpError(400, 'invalid_image');
      }
      const imageBytes = Buffer.from(licenseImage.replace(/^data:.*?;base64,/, ''), 'base64').length;
      if (imageBytes <= 0 || imageBytes > CERT_IMAGE_MAX_BYTES) {
        throw httpError(413, 'cert_image_too_large', { maxMB: 5 });
      }
      const company = data.companies[req.user.companyId];
      if (!company) throw httpError(404, 'not_found');
      // 重复提交：本公司已有在审工单 → cert_pending（引导先等审核）
      const pending = Object.values(data.companyCerts || {}).some(
        c => c && !c.deleted && c.companyId === company.id && c.status === 'PENDING');
      if (pending) throw httpError(409, 'cert_pending');
      // USCC 全局唯一（D1）：非本公司 且 PENDING/APPROVED 且同码 → uscc_exists
      const dup = Object.values(data.companyCerts || {}).some(
        c => c && !c.deleted && c.companyId !== company.id &&
          (c.status === 'PENDING' || c.status === 'APPROVED') && c.uscc === uscc);
      if (dup) throw httpError(409, 'uscc_exists');

      const id = newId('cct');
      const now = nowMs();
      data.companyCerts[id] = {
        id, companyId: company.id,
        name: name.slice(0, 60),
        uscc,
        licenseImage,               // PENDING 期间保留；审核定案即清空（§7 最小化）
        contactName: contactName.slice(0, 30),
        contactPhone,
        contactEmail: contactEmail.slice(0, 100),
        status: 'PENDING',
        rejectNote: '',
        submittedBy: req.user.id,
        submittedAt: now,
        reviewedBy: '', reviewedAt: 0,
        updatedAt: now,
        deleted: false
      };
      company.certStatus = 'PENDING';
      company.certId = id;
      // 同步公司侧 USCC（未锁定态，随最新提交更新；APPROVED 后即锁定，见管理端点）
      company.uscc = uscc;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'COMPANY_CERT', entityId: id,
        // AJ-7：summary/detail 走 /api/op-logs 向管理员返回，明文 USCC + 联系人手机号属 PII 扩散。
        summary: '提交企业认证：' + name.slice(0, 60) + '（' + maskUscc(uscc) + '）',
        detail: {
          companyId: company.id, name: name.slice(0, 60),
          uscc: maskUscc(uscc), contactName: contactName.slice(0, 30), contactPhone: maskPhone(contactPhone)
        }
      });
      persist();
      res.json({ ok: true, cert: { id, status: 'PENDING' } });
    } catch (e) { fail(res, e); }
  });

  // 补交营业执照（2026-11-23）：注册即认证通过后，执照可稍后补交。
  // 只更新已 APPROVED 工单的 licenseImage，绝不动 certStatus/status——避免把已通过的认证打回 PENDING。
  app.post('/api/company/cert-license', authUser, requireMain, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      if (!company) throw httpError(404, 'not_found');
      if (company.certStatus !== 'APPROVED') throw httpError(409, 'cert_not_approved');
      const licenseImage = String((req.body || {}).licenseImage || '');
      if (!/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*$/.test(licenseImage)) {
        throw httpError(400, 'invalid_image');
      }
      const imageBytes = Buffer.from(licenseImage.replace(/^data:.*?;base64,/, ''), 'base64').length;
      if (imageBytes <= 0 || imageBytes > CERT_IMAGE_MAX_BYTES) {
        throw httpError(413, 'cert_image_too_large', { maxMB: 5 });
      }
      // 优先用 company.certId 指向的工单；兜底取本公司最新 APPROVED 工单（自动注册工单）
      let cert = (company.certId && data.companyCerts && data.companyCerts[company.certId]) || null;
      if (!cert || cert.status !== 'APPROVED' || cert.companyId !== company.id) {
        cert = Object.values(data.companyCerts || {})
          .filter(c => c && !c.deleted && c.companyId === company.id && c.status === 'APPROVED')
          .sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0))[0] || null;
      }
      if (!cert) throw httpError(404, 'cert_not_found');
      cert.licenseImage = licenseImage;
      cert.updatedAt = nowMs();
      persist();
      res.json({ ok: true, cert: { id: cert.id, status: cert.status, hasLicense: true } });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/company/cert', authUser, requireMain, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      const cert = Object.values(data.companyCerts || {})
        .filter(c => c && !c.deleted && c.companyId === req.user.companyId)
        .sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0))[0] || null;
      res.json({ cert, status: (company && company.certStatus) || 'NONE' });
    } catch (e) { fail(res, e); }
  });

  // ---------- §4.3 企业预留手机号认证（公司主账户） ----------
  app.post('/api/company/reserved-phone/send', authUser, requireMain, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      if (!validPhone(phone)) throw httpError(400, 'invalid_phone');
      const r = await issueSmsCode(phone, RESERVED_PHONE_PURPOSE);
      const out = { ok: true, cooldown: Math.round(SMS_COOLDOWN / 1000) };
      // demo 模式验证码只进 server.log；仅当显式开启 ALLOW_DEV_SMS_CODE 才回传 devCode（防泄露）
      if (r.devCode && process.env.ALLOW_DEV_SMS_CODE) out.devCode = r.devCode;
      // 2026-11-06：与 routes-accounts.js 同步——demo 标记透传前端，避免静默假成功
      if (r.demo) out.demo = true;
      res.json(out);
    } catch (e) { fail(res, e); }
  }));

  app.post('/api/company/reserved-phone/verify', authUser, requireMain, (req, res) => {
    try {
      const b = req.body || {};
      const phone = String(b.phone || '').trim();
      const rec = verifySmsCode(phone, String(b.code || '').trim(), RESERVED_PHONE_PURPOSE);
      rec.used = true; // 正确码立即消耗（一次性）
      const company = data.companies[req.user.companyId] || null;
      const now = nowMs();
      if (company) {
        company.reservedPhone = phone;
        company.reservedPhoneVerifiedAt = now;
      }
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'RESERVED_PHONE', entityId: req.user.companyId,
        summary: '企业预留手机号核验通过 ' + maskPhone(phone)
      });
      persist();
      res.json({ ok: true, verifiedAt: now });
    } catch (e) { fail(res, e); }
  });

  // ---------- §4.4 存盘用量 + 扩容包（公司主账户） ----------
  app.get('/api/company/storage', authUser, requireMain, (req, res) => {
    try {
      const company = data.companies[req.user.companyId] || null;
      // 惰性回收：与 GET /api/company/plan 同一判据，保证两个端点的 quotaBytes 口径一致。
      const rec = reconcileExpiredPlan(company);
      const quota = getQuotaBytes(company);   // 取回收后的生效配额
      // 实时对账（用户要求「根据服务器上的数据实时更新用量」）：
      // 以附件实际数据为准重算 usedBytes，并与存储计数器比对，确有漂移则自愈写回，
      // 保证「展示值」与「上传配额闸」始终一致。
      const r = reconcileStorage(req.user.companyId);
      const used = r ? r.after : (Number(company && company.storageUsedBytes) || 0);
      // 一次落盘：到期回收 + 实时对账自愈（原有「有漂移才写」语义不变）
      if (rec || (r && r.delta !== 0)) persist();
      const topups = Object.values(data.storageTopups || {})
        .filter(t => t && !t.deleted && t.companyId === req.user.companyId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      res.json({
        quotaBytes: quota,
        baseBytes: storageBaseOf(company),
        usedBytes: used,
        remaining: Math.max(0, quota - used),
        topups
      });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/company/storage-topup', authUser, requireMain, requireNonPlatformOwner, (req, res) => {
    try {
      const b = req.body || {};
      let bytes = 0, packageId = '';
      if (b.packageId !== undefined && b.packageId !== null && String(b.packageId).trim() !== '') {
        packageId = String(b.packageId).trim();
        if (!TOPUP_PACKAGES[packageId]) throw httpError(400, 'invalid_package');
        bytes = TOPUP_PACKAGES[packageId].bytes;
      } else if (b.bytes !== undefined && b.bytes !== null && String(b.bytes).trim() !== '') {
        const n = Number(b.bytes);
        if (!Number.isInteger(n) || n < TOPUP_MIN_BYTES || n > TOPUP_MAX_BYTES) {
          throw httpError(400, 'invalid_bytes', { minGB: 1, maxTB: 1 });
        }
        bytes = n;
      } else {
        throw httpError(400, 'invalid_bytes', { minGB: 1, maxTB: 1 });
      }
      const id = newId('stp');
      const now = nowMs();
      data.storageTopups[id] = {
        id, companyId: req.user.companyId,
        orderNo: genTopupOrderNo(),
        bytes, packageId,
        price: null,               // 展示价预留（记账，不扣款）
        status: 'PENDING',
        payRef: '',                // 支付流水预留（本期恒空）
        expiresAt: 0,              // 0=永久；到期回收逻辑本期不实现（§11-D）
        confirmedBy: '', confirmedAt: 0,
        createdAt: now, updatedAt: now,
        deleted: false
      };
      // P2-7：写入新记录时惰性裁剪旧终态记录（有删除才写 opLog，由下方 persist 一并落盘）
      applyRecordPrune(req.user, false);
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'STORAGE_TOPUP', entityId: id,
        summary: '申购存盘扩容 ' + data.storageTopups[id].orderNo + '（' + bytes + ' 字节）',
        detail: { companyId: req.user.companyId, orderNo: data.storageTopups[id].orderNo, bytes, packageId }
      });
      persist();
      res.json({ ok: true, topup: { id, orderNo: data.storageTopups[id].orderNo, bytes, status: 'PENDING' } });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/company/storage-topups', authUser, requireMain, (req, res) => {
    try {
      const topups = Object.values(data.storageTopups || {})
        .filter(t => t && !t.deleted && t.companyId === req.user.companyId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      res.json({ topups });
    } catch (e) { fail(res, e); }
  });

  // ---------- §4.6 在线支付订单（用户直接购买，无需申请开通 / 无需管理员确认） ----------
  // 与 §4.4 的 POST /api/company/storage-topup（PENDING → 管理员确认）完全独立，
  // 旧流程保持不动。真实收款凭证缺失时走 payment-gateway 沙箱，订单/响应带 demo:true。

  /** 三渠道 + 中文名 + 配置状态 + 网关接入状态 + 沙箱放行开关（authUser 即可查看）。
   *  2026-12-14：原实现只按「凭证是否配齐」标 configured/demo，凭证齐备但真实网关
   *  未实现（gatewayNotImplemented）时前端误标「已配置」且「我已支付」可点（必 402）。
   *  现把网关接入状态与生产沙箱开关一并下发，前端据此禁用不可用的按钮。 */
  app.get('/api/company/payment-channels', authUser, (req, res) => {
    try {
      const cfg = gateway.checkConfig();
      const channels = gateway.CHANNELS.map(key => ({
        key,
        name: gateway.CHANNEL_NAMES[key],
        configured: cfg[key].configured,
        // 凭证齐备但真实网关未实现 → 不能收款，也不能标「已配置」误导用户
        gatewayNotImplemented: cfg[key].configured ? gateway.GATEWAY_NOT_IMPLEMENTED : false,
        demo: !cfg[key].configured,
        missing: cfg[key].missing,
        notifyUrl: cfg[key].notifyUrl
      }));
      // 生产环境沙箱支付是否放行（false = 模拟支付按钮应隐藏/禁用）
      res.json({ channels, demoPayAllowed: gateway.isDemoPayAllowed() });
    } catch (e) { fail(res, e); }
  });

  /** 下单：校验 type/plan|packageId|bytes/channel → PENDING_PAY 订单 + createCharge */
  app.post('/api/company/orders', authUser, requireMain, requireNonPlatformOwner, (req, res) => {
    try {
      const input = buildOrderInput(req.body || {});
      const orders = ensurePaymentOrders();
      const id = newId('pay');
      const now = nowMs();
      const orderNo = genOrderNo();
      const order = {
        id, orderNo,
        companyId: req.user.companyId,
        createdBy: req.user.id,
        type: input.type,
        plan: input.plan,
        packageId: input.packageId,
        bytes: input.bytes,
        title: input.title,
        amountCents: input.amountCents,
        channel: input.channel,
        status: 'PENDING_PAY',
        demo: true,                 // createCharge 后按结果回填
        payRef: '',
        transactionId: '',
        charge: null,
        createdAt: now, expiresAt: now + ORDER_EXPIRE_MS, paidAt: 0, appliedAt: 0,
        applyResult: null
      };
      const charge = gateway.createCharge({ order, channel: order.channel });
      order.demo = !!charge.demo;
      order.payRef = charge.payRef || '';
      order.charge = charge;
      orders[id] = order;
      // P2-7：订单写入时顺带裁剪旧终态订单/扩容（原地 delete，不替换集合引用，刚写入的新订单不受影响）
      applyRecordPrune(req.user, false);
      const pub = Object.assign({}, order); delete pub.charge;
      logOp(req.user, {
        action: 'CREATE', entity: 'PAYMENT_ORDER', entityId: id,
        summary: '创建支付订单 ' + orderNo + '：' + order.title + '（' + (input.amountCents / 100) + ' 元' + (charge.demo ? '，沙箱' : '') + '）',
        detail: { companyId: order.companyId, orderNo, type: input.type, plan: input.plan, packageId: input.packageId, bytes: input.bytes, amountCents: input.amountCents, channel: input.channel, demo: order.demo }
      });
      persist();
      res.json({ order: pub, charge });
    } catch (e) { fail(res, e); }
  });

  /** 本公司订单（倒序），不回传 charge 大对象 */
  app.get('/api/company/orders', authUser, requireMain, (req, res) => {
    try {
      const orders = Object.values(data.paymentOrders || {})
        .filter(o => o && o.companyId === req.user.companyId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(o => { const c = Object.assign({}, o); delete c.charge; return c; });
      res.json({ orders });
    } catch (e) { fail(res, e); }
  });

  /** 付款界面刷新用：仅本公司 PENDING_PAY 订单；可带 body.channel 切换支付方式 */
  app.post('/api/company/orders/:id/pay', authUser, requireMain, requireNonPlatformOwner, (req, res) => {
    try {
      const order = (data.paymentOrders || {})[req.params.id];
      // 跨公司一律 404（不泄露他人订单是否存在）
      if (!order || order.companyId !== req.user.companyId) throw httpError(404, 'not_found');
      if (order.status !== 'PENDING_PAY') throw httpError(409, 'invalid_state');
      if (order.expiresAt && order.expiresAt <= nowMs()) { order.status = 'EXPIRED'; persist(); throw httpError(409, 'order_expired'); }
      const b = req.body || {};
      const want = String(b.channel || '').trim();
      if (want && gateway.CHANNELS.indexOf(want) >= 0 && want !== order.channel) {
        // 防「真实收款能力已具备时切到未配置渠道白嫖 demo 生效」：仅允许切到已配置渠道；
        // 纯 demo 模式（全部渠道均未配置）允许切换（反正都是沙箱），保持演示可用性。
        const cfg = gateway.checkConfig();
        const anyConfigured = gateway.CHANNELS.some(k => cfg[k] && cfg[k].configured);
        if (!cfg[want].configured && anyConfigured) {
          throw httpError(400, 'channel_not_configured', { channel: want });
        }
        order.channel = want;
        const ch = gateway.createCharge({ order, channel: want });
        order.demo = !!ch.demo;
        order.payRef = ch.payRef || '';
        order.charge = ch;
        persist();
      }
      const charge = order.charge || gateway.createCharge({ order, channel: order.channel });
      const pub = Object.assign({}, order); delete pub.charge;
      res.json({ order: pub, charge });
    } catch (e) { fail(res, e); }
  });

  /** 确认支付并原子生效（幂等）。paid=false → 402；PAID 重复确认直接返回原结果，绝不重复叠加配额。 */
  app.post('/api/company/orders/:id/confirm', authUser, requireMain, requireNonPlatformOwner, (req, res) => {
    try {
      const order = (data.paymentOrders || {})[req.params.id];
      if (!order || order.companyId !== req.user.companyId) throw httpError(404, 'not_found');
      if (order.status === 'PAID') {
        const pub = Object.assign({}, order); delete pub.charge;
        return res.json({ ok: true, order: pub, alreadyPaid: true, applyResult: order.applyResult });
      }
      if (order.status !== 'PENDING_PAY') throw httpError(409, 'invalid_state'); // CANCELLED / EXPIRED
      if (order.expiresAt && order.expiresAt <= nowMs()) { order.status = 'EXPIRED'; persist(); throw httpError(409, 'order_expired'); }
      const charge = gateway.confirmCharge({ order, channel: order.channel, payload: req.body || {} });
      if (!charge.paid) {
        return res.status(402).json({ error: 'payment_not_confirmed', reason: charge.reason, demo: !!charge.demo });
      }
      const company = data.companies[order.companyId];
      if (!company || company.deleted) throw httpError(404, 'not_found');
      const now = nowMs();
      let applyResult;
      if (order.type === 'PLAN') {
        // P1-1：禁止「购买低于当前生效档」的套餐（降级）。比对档位 rank，命中则 409，
        // 绝不覆盖 plan / storageBaseBytes / planExpiresAt / storageQuotaBytes（降级永久不回收由 reconcileExpiredPlan 负责）。
        // 升级、平级（如 FREE→BASIC、BASIC→BASIC、PRO→PRO 续费）保持原写入逻辑不变。
        const currentEffectivePlan = effectivePlan(company);
        if (PLAN_RANK[order.plan] < (PLAN_RANK[currentEffectivePlan] || 0)) {
          throw httpError(409, 'plan_downgrade_not_allowed', { currentPlan: currentEffectivePlan, requestedPlan: order.plan });
        }
        // 配额一致性：基础配额统一取 PLANS[plan].storageQuotaBytes，生效配额 = 基础 + 全部 ACTIVE 扩容
        company.plan = order.plan;
        company.planStartAt = now;
        company.planExpiresAt = now + ORDER_PLAN_DAYS * 24 * 60 * 60 * 1000;
        company.storageBaseBytes = PLANS[order.plan].storageQuotaBytes;
        company.storageQuotaBytes = company.storageBaseBytes + activeTopupBytes(company.id);
        applyResult = { type: 'PLAN', plan: order.plan, storageBaseBytes: company.storageBaseBytes, storageQuotaBytes: company.storageQuotaBytes, planExpiresAt: company.planExpiresAt };
      } else { // TOPUP
        // 复用既有 storageTopups 字段结构，支付成功即 ACTIVE（不走管理员 PENDING 确认）
        if (!data.storageTopups) data.storageTopups = {};
        const tid = newId('stp');
        data.storageTopups[tid] = {
          id: tid, companyId: company.id,
          orderNo: order.orderNo,
          bytes: order.bytes, packageId: order.packageId || '',
          price: order.amountCents,           // 记账：单位「分」
          status: 'ACTIVE',
          payRef: order.payRef || '',
          paymentOrderId: order.id,
          expiresAt: 0,
          confirmedBy: 'payment', confirmedAt: now,
          createdAt: now, updatedAt: now,
          deleted: false
        };
        company.storageQuotaBytes = storageBaseOf(company) + activeTopupBytes(company.id);
        applyResult = { type: 'TOPUP', bytes: order.bytes, topupId: tid, storageBaseBytes: storageBaseOf(company), storageQuotaBytes: company.storageQuotaBytes };
      }
      order.status = 'PAID';
      order.paidAt = now;
      order.appliedAt = now;
      // P2-4：确认成功、落库前显式同步 demo 标记，避免 env 时序导致订单 demo 与 charge 漂移。
      order.demo = !!charge.demo;
      order.transactionId = charge.transactionId || '';
      order.applyResult = applyResult;
      const pub = Object.assign({}, order); delete pub.charge;
      // 一次 persist：订单状态 + 公司配额 + storageTopups + opLog 原子落盘
      logOp(req.user, {
        action: 'UPDATE', entity: 'PAYMENT_ORDER', entityId: order.id,
        summary: '支付订单生效 ' + order.orderNo + '：' + order.title + (charge.demo ? '（沙箱模拟，未真实扣款）' : ''),
        detail: { companyId: company.id, orderNo: order.orderNo, type: order.type, amountCents: order.amountCents, channel: order.channel, demo: !!charge.demo, transactionId: order.transactionId, applyResult }
      });
      persist();
      res.json({ ok: true, order: pub, charge, applyResult });
    } catch (e) { fail(res, e); }
  });

  /** 取消：仅 PENDING_PAY → CANCELLED */
  app.post('/api/company/orders/:id/cancel', authUser, requireMain, (req, res) => {
    try {
      const order = (data.paymentOrders || {})[req.params.id];
      if (!order || order.companyId !== req.user.companyId) throw httpError(404, 'not_found');
      if (order.status !== 'PENDING_PAY') throw httpError(409, 'invalid_state');
      order.status = 'CANCELLED';
      const pub = Object.assign({}, order); delete pub.charge;
      logOp(req.user, {
        action: 'UPDATE', entity: 'PAYMENT_ORDER', entityId: order.id,
        summary: '取消支付订单 ' + order.orderNo,
        detail: { companyId: order.companyId, orderNo: order.orderNo }
      });
      persist();
      res.json({ ok: true, order: pub });
    } catch (e) { fail(res, e); }
  });

  // ---------- §4.5 后台管理（平台管理员 requireAdmin，跨公司） ----------
  app.get('/api/admin/company-certs', authUser, requireAdmin, (req, res) => {
    try {
      const q = req.query || {};
      let list = Object.values(data.companyCerts || {}).filter(c => c && !c.deleted);
      if (q.status) list = list.filter(c => c.status === String(q.status));
      list.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
      const total = list.length;
      const { page, pageSize } = parsePage(q);
      // 列表不回传 licenseImage（任务指示；规格 §4.5 的 licenseImage? 与 §6.2 执照缩略图需求
      // 因此缺一个回显通道——已在验收报告中提请主理人裁决：后续加详情端点或对 PENDING 项回传）
      const certs = list.slice((page - 1) * pageSize, page * pageSize).map(c => ({
        id: c.id, companyId: c.companyId, name: c.name, uscc: c.uscc,
        contactName: c.contactName, contactPhone: c.contactPhone,
        status: c.status, submittedAt: c.submittedAt || 0
      }));
      res.json({ certs, total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/admin/company-cert/:cid', authUser, requireAdmin, (req, res) => {
    try {
      const cert = data.companyCerts[req.params.cid];
      if (!cert || cert.deleted) throw httpError(404, 'not_found');
      const company = data.companies[cert.companyId];
      if (!company) throw httpError(404, 'not_found');
      const b = req.body || {};
      const action = String(b.action || '');
      if (action !== 'APPROVED' && action !== 'REJECTED') throw httpError(400, 'invalid_action');
      const now = nowMs();
      // AQ-3：审核路径与提交路径同口径——opLog 的 detail 只留 USCC 后4位。
      // 主记录仍存全量（认证通过后锁定、唯一性校验不变），仅日志不扩散 PII。
      const before = { status: cert.status, certStatus: company.certStatus, uscc: maskUscc(company.uscc || '') };
      if (action === 'APPROVED') {
        cert.status = 'APPROVED';
        cert.rejectNote = '';
        company.certStatus = 'APPROVED';
        company.uscc = cert.uscc;   // 锁定：认证通过后 USCC 不可改（D1/§7）
        cert.licenseImage = '';     // 定案清空执照图（§7 最小化落库）
      } else {
        const note = String(b.note || '').trim();
        if (!note) throw httpError(400, 'reject_note_required');
        cert.status = 'REJECTED';
        cert.rejectNote = note.slice(0, 500);
        company.certStatus = 'REJECTED';
        cert.licenseImage = '';     // 驳回同样清空（结论留痕即可）
      }
      cert.reviewedBy = req.user.id;
      cert.reviewedAt = now;
      cert.updatedAt = now;
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'COMPANY_CERT', entityId: cert.id,
        summary: '企业认证审核' + (action === 'APPROVED' ? '通过' : '驳回') + '：' + cert.name,
        detail: {
          companyId: company.id, action,
          before, after: { status: cert.status, certStatus: company.certStatus, uscc: maskUscc(company.uscc || '') },
          rejectNote: cert.rejectNote || ''
        }
      });
      persist();
      res.json({ ok: true, status: cert.status });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/admin/company-plan/:cid', authUser, requireAdmin, (req, res) => {
    try {
      const company = data.companies[req.params.cid];
      if (!company || company.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      const plan = String(b.plan || '');
      if (!PLANS[plan]) throw httpError(400, 'invalid_plan');
      const before = { plan: (PLANS[company.plan] ? company.plan : 'FREE'), storageQuotaBytes: getQuotaBytes(company) };
      company.plan = plan;
      company.planStartAt = nowMs();
      // R22：到期时间戳仅当请求显式传入时才更新，且须为非负有限数；
      // 此前 Number(b.expiresAt) || 0 在「前端不传该字段」时把既有到期静默覆盖成 0（=永久），
      // 属于静默数据丢失。未传则保留原值（防御：将来若补录入 UI，传 0 才表示永久）。
      if (b.expiresAt !== undefined) {
        const v = Number(b.expiresAt);
        if (!isFinite(v) || v < 0) throw httpError(400, 'invalid_expires_at');
        company.planExpiresAt = v;
      }
      company.storageBaseBytes = PLANS[plan].storageQuotaBytes;
      // 生效配额 = 套餐基础 + 全部 ACTIVE 扩容
      company.storageQuotaBytes = company.storageBaseBytes + activeTopupBytes(company.id);
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'COMPANY_PLAN', entityId: company.id,
        summary: '开通会员套餐：' + plan + '（' + company.name + '）',
        detail: { companyId: company.id, before, after: { plan, storageBaseBytes: company.storageBaseBytes, storageQuotaBytes: company.storageQuotaBytes, planExpiresAt: company.planExpiresAt } }
      });
      persist();
      res.json({ ok: true, plan, storageQuotaBytes: company.storageQuotaBytes });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/admin/storage-topup/:id', authUser, requireAdmin, (req, res) => {
    try {
      const t = data.storageTopups[req.params.id];
      if (!t || t.deleted) throw httpError(404, 'not_found');
      const company = data.companies[t.companyId];
      if (!company) throw httpError(404, 'not_found');
      const b = req.body || {};
      const action = String(b.action || '');
      if (action !== 'CONFIRM' && action !== 'REJECT') throw httpError(400, 'invalid_action');
      if (t.status !== 'PENDING') throw httpError(409, 'invalid_state');
      const now = nowMs();
      if (action === 'CONFIRM') {
        t.status = 'ACTIVE';
        // R22：同上，扩容到期仅显式传入时更新并校验，避免静默覆盖成 0（永久）
        if (b.expiresAt !== undefined) {
          const v = Number(b.expiresAt);
          if (!isFinite(v) || v < 0) throw httpError(400, 'invalid_expires_at');
          t.expiresAt = v;
        }
        t.confirmedBy = req.user.id;
        t.confirmedAt = now;
        // 重算（而非简单 +=）：基础档 + 全部 ACTIVE 扩容，防重复确认叠加
        company.storageQuotaBytes = storageBaseOf(company) + activeTopupBytes(company.id);
      } else {
        t.status = 'REJECTED';
      }
      t.updatedAt = now;
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'STORAGE_TOPUP', entityId: t.id,
        summary: '存盘扩容' + (action === 'CONFIRM' ? '确认' : '驳回') + '：' + t.orderNo,
        detail: { companyId: company.id, orderNo: t.orderNo, bytes: t.bytes, action, storageQuotaBytes: company.storageQuotaBytes }
      });
      persist();
      res.json({ ok: true, status: t.status, storageQuotaBytes: company.storageQuotaBytes });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/admin/storage/reconcile', authUser, requireAdmin, (req, res) => {
    try {
      const b = req.body || {};
      const companyId = (b.companyId === undefined || b.companyId === null) ? '' : String(b.companyId);
      let ids;
      if (companyId) {
        if (!data.companies[companyId]) throw httpError(404, 'not_found');
        ids = [companyId];
      } else {
        ids = Object.values(data.companies).filter(c => c && !c.deleted).map(c => c.id);
      }
      const reconciled = [];
      ids.forEach(id => { const r = reconcileStorage(id); if (r) reconciled.push(r); });
      persist();
      const drifted = reconciled.filter(r => r.delta !== 0);
      logOp(req.user, {
        action: 'UPDATE', entity: 'STORAGE_RECONCILE', entityId: companyId || 'all',
        summary: '存盘对账：' + reconciled.length + ' 家，纠正 ' + drifted.length + ' 家',
        detail: { companyId: companyId || null, reconciled }
      });
      persist();
      res.json({ reconciled });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第十期会员体系路由已注册（plans 1 + 公司主账户 8 + 在线支付订单 6 + 平台管理员 5，共 20 个端点）');
}

// ================= 启动迁移（§3.6，幂等）=================
/**
 * 1. 逐字段补缺省（plan/certStatus/uscc/certId/reservedPhone/reservedPhoneVerifiedAt/
 *    planStartAt/planExpiresAt/storageBaseBytes/storageQuotaBytes/storageUsedBytes），不动已有值；
 * 2. 对**全部**公司跑一次存盘对账（reconcileStorage）：以实际附件数据重算 storageUsedBytes，
 *    纠正历史增量计数器漂移（用户要求「根据服务器数据实时更新用量」，根治「建了数据却显示 0」）；
 *    仅此前无 plan 字段的公司计入「新迁移」口径，但对账对所有公司一律执行；
 * 3. 有变更才 persist + 写一条 opLog（entity=MEMBERSHIP_MIGRATION），零变更零写入（可重复执行）。
 */
function ensureMembershipMigration() {
  if (!data.companies) data.companies = {};
  if (!data.companyCerts) data.companyCerts = {};
  if (!data.storageTopups) data.storageTopups = {};
  // 在线支付订单表惰性兜底（空集合，不计入 changed，保证存量公司零改写 / 迁移幂等）
  if (!data.paymentOrders) data.paymentOrders = {};
  let changed = 0, migrated = 0;
  const deltas = [];
  // 平台运营判定只认「主账户（mainUserId）是白名单手机号」。
  // 不能放宽成「公司里任意白名单用户」——种子 ADMIN(13800000000) 常被放在普通公司做测试/
  // 演示，若按任意成员命中会把那家公司误标为平台自有，导致普通租户无法下单（2026-11-24 回归）。
  Object.values(data.companies).forEach(c => {
    if (!c || c.deleted) return;
    const hadPlan = c.plan !== undefined;   // 幂等键：已迁移过的公司跳过对账
    // ---- 补缺省字段（逐字段，老数据缺省兜底）----
    // AJ-6：PLANS 已删除 ENTERPRISE 档，旧实现按 `PLANS[c.plan] ? c.plan : 'FREE'` 把它静默降级，
    // storageBaseBytes 掉回 100MB、子账号上限掉到 3，属不可逆权益损失。
    // 仅映射存量字面量 ENTERPRISE → PRO（保留最高档权益）；不复活 ENTERPRISE 常量。
    // 下面补缺省只在 storageBaseBytes<=0 / storageQuotaBytes<=0 时赋值，公司已有的配额原样保留。
    if (c.plan === 'ENTERPRISE') { c.plan = 'PRO'; changed++; }
    if (c.plan === undefined) { c.plan = 'FREE'; changed++; }
    if (c.certStatus === undefined) { c.certStatus = 'NONE'; changed++; }
    if (c.uscc === undefined) { c.uscc = ''; changed++; }
    if (c.certId === undefined) { c.certId = ''; changed++; }
    if (c.reservedPhone === undefined) { c.reservedPhone = ''; changed++; }
    if (c.reservedPhoneVerifiedAt === undefined) { c.reservedPhoneVerifiedAt = 0; changed++; }
    if (c.planStartAt === undefined) { c.planStartAt = 0; changed++; }
    if (c.planExpiresAt === undefined) { c.planExpiresAt = 0; changed++; }
    if (!(Number(c.storageBaseBytes) > 0)) {
      c.storageBaseBytes = PLANS[PLANS[c.plan] ? c.plan : 'FREE'].storageQuotaBytes;
      changed++;
    }
    if (!(Number(c.storageQuotaBytes) > 0)) { c.storageQuotaBytes = c.storageBaseBytes; changed++; }
    if (c.storageUsedBytes === undefined) { c.storageUsedBytes = 0; changed++; }
    // 企业认证/套餐硬门槛（2026-11-22）。
    // isOwner：平台自有公司（辰运通）——稳定判据优先用「手机号白名单」，公司名/种子号作兜底。
    // 2026-11-24 修复：原判据只在 isOwner===undefined 时按公司名判定，公司一改名就永久失效；
    // 新注册公司又被显式写成 false，于是再也不会被识别。改为：
    //   ① 手机号白名单命中主账户 → 无条件纠正 isOwner=true（覆盖已写死的 false，可自愈）；
    //   ② 否则仅在公司名/种子号命中且 isOwner 未定义时按旧逻辑判定（兼容存量，不覆盖显式值）。
    //   isOwner 为显式 true 的公司永远不动（运维手工标记不被降级）。
    const mainUser = c.mainUserId ? data.users[c.mainUserId] : null;
    const ownerByPhone = !!(mainUser && isPlatformOwnerPhone(mainUser.phone));
    if (ownerByPhone && c.isOwner !== true) {
      c.isOwner = true;
      changed++;
    } else if (c.isOwner === undefined) {
      const ownerByName = String(c.name || '').indexOf('辰运通（上海）国际物流有限公司') >= 0
        || String(c.name || '').indexOf('辰运通(上海)国际物流有限公司') >= 0;
      const ownerBySeed = !!(mainUser && mainUser.phone === '13800000000');
      c.isOwner = !!(ownerByName || ownerBySeed);
      changed++;
    }
    // 2026-11-24 修复（白名单迁移回写 isMain）：历史异常数据里主账户 isMain 可能被写成 false，
    // 前端 isCompanyAdmin 读 permissions.isMain、requireMain 与 isPlatformOwner() 同样依赖它，
    // 于是公司虽 isOwner=true，主账号仍看不到企业资料 / 过不了主账户校验。
    // ownerByPhone 命中时只纠正 c.mainUserId 对应的主账户本人；其他白名单成员保持原样，
    // 避免一公司多主。仍只认 mainUserId（不放宽成任意白名单成员命中）。
    if (ownerByPhone && mainUser && mainUser.isMain !== true) {
      mainUser.isMain = true;
      changed++;
    }
    // legacyExempt：存量公司一律视为已宽限，避免新硬门槛把老用户锁死；新注册公司在 server.js 显式写 false。
    if (c.legacyExempt === undefined) { c.legacyExempt = true; changed++; }
    // 全量实时对账（用户要求「根据服务器数据实时更新用量」）：
    // 无论新老公司，都按实际附件数据重算已用字节，纠正历史增量计数器漂移，
    // 根治「已建数据却显示 0」；对账结果仅在确有漂移时落盘（幂等、零副作用）。
    const r = reconcileStorage(c.id);
    if (r && r.delta !== 0) { changed++; deltas.push(r); }
    if (!hadPlan) migrated++;               // 仅此前无 plan 字段的公司计入「新迁移」口径
  });
  if (changed > 0) {
    persist();
    logOp({ id: 'system', name: '系统', role: 'SYSTEM' }, {
      action: 'UPDATE', entity: 'MEMBERSHIP_MIGRATION', entityId: 'membership',
      summary: '会员体系迁移：新迁移 ' + migrated + ' 家公司，变更 ' + changed + ' 处（补缺省字段 + 存盘对账）',
      detail: { migrated, changed, deltas }
    });
    persist();
  }
  // P2-7：启动迁移顺带做一次滚动裁剪，兜底历史僵尸记录与旧版本产生的数据。
  // 与上面的会员迁移各自独立 persist / 各自写 opLog：有删除才落盘，已裁过的下次启动天然不再命中（幂等）。
  const pruned = applyRecordPrune(PRUNE_ACTOR, true);
  console.log('[migrate] 会员体系迁移完成（企业认证/会员/存盘），新迁移 ' + migrated +
    ' 家，变更 ' + changed + ' 处（幂等，全部公司按附件实际数据实时对账）；滚动裁剪 ' + pruned.count + ' 条');
  return { migrated, changed, deltas, pruned: pruned.count };
}

module.exports = register;
module.exports.ensureMembershipMigration = ensureMembershipMigration;
// 2026-11-25 AC-1：暴露发码核心函数供隔离单测验证「发送失败不占额度」，不改变端点契约。
module.exports.issueSmsCode = issueSmsCode;
module.exports.PLANS = PLANS;
module.exports.TOPUP_PACKAGES = TOPUP_PACKAGES;
module.exports.PLAN_PRICES = PLAN_PRICES;
module.exports.TOPUP_PRICE_PER_GB_CENTS = TOPUP_PRICE_PER_GB_CENTS;
module.exports.ORDER_PLAN_DAYS = ORDER_PLAN_DAYS;
module.exports.PLAN_NAMES_CN = PLAN_NAMES_CN;
module.exports.priceOrderCents = priceOrderCents;
module.exports.PAYMENT_CHANNELS = gateway.CHANNELS;
module.exports.PAYMENT_CHANNEL_NAMES = gateway.CHANNEL_NAMES;
module.exports.effectivePlan = effectivePlan;
module.exports.getEntitlements = getEntitlements;
module.exports.getQuotaBytes = getQuotaBytes;
module.exports.countSubAccounts = countSubAccounts;
module.exports.getSubAccountLimit = getSubAccountLimit;
module.exports.UNLIMITED_QUOTA_BYTES = UNLIMITED_QUOTA_BYTES;
module.exports.isPlatformOwnerPhone = isPlatformOwnerPhone;
module.exports.platformOwnerPhones = platformOwnerPhones;
module.exports.addStorageUsed = addStorageUsed;
module.exports.subStorageUsed = subStorageUsed;
module.exports.reconcileStorage = reconcileStorage;
module.exports.reconcileExpiredPlan = reconcileExpiredPlan;
module.exports.pruneRecords = pruneRecords;               // P2-7 纯函数（便于隔离单测）
module.exports.applyRecordPrune = applyRecordPrune;       // P2-7 裁剪执行器
module.exports.RECORD_PRUNE_POLICY = RECORD_PRUNE_POLICY; // P2-7 保留策略阈值
module.exports.validUscc = validUscc;
