'use strict';
/**
 * 企业认证 + 套餐 硬门槛（2026-11-22）
 *
 * 用户拍板的两条硬规则：
 *   ① 未认证的主账户不能用业务功能（注册后必须先完成企业认证）
 *   ② 非平台自有公司的 FREE 账号不能用高级功能（必须购买套餐）
 *
 * 设计约束（务必保持）：
 *   - **仅生产环境生效**：NODE_ENV !== 'production' 时整段放行。理由：全量回归 113 个测试用种子
 *     ADMIN 与未认证 FORWARDER 跑业务端点，测试不设 NODE_ENV；若测试环境也拦会全盘崩。
 *     生产环境（nssm 注入 NODE_ENV=production）才真正拦截。测试另有独立反向用例以 production 启动验证。
 *   - 全局 app.use 挂载，靠**白名单**放行「认证/套餐/登录/公开/静态」端点，其余 /api/ 视为业务 API。
 *     白名单必须包含让未认证用户「能完成认证、能购买套餐、能查自己状态」的全部端点，否则会把人锁死。
 *   - 只依赖 store 的 data，无副作用、无 require 循环。判定数据源与 billing-dev 的迁移字段一致：
 *     company.isOwner / legacyExempt / certStatus / plan。
 */

const { data } = require('./store');
const auth = require('./auth');

/** 平台管理员 / 平台自有公司 / 存量宽限公司 / 已认证 —— 满足任一即视为「已认证」，业务功能放行 */
function isCertifiedEnough(user) {
  if (!user) return false;
  if (auth.isTruePlatformAdmin(user)) return true;          // 真平台管理员恒放行（平台自有主账户/白名单预置管理员）
  const c = data.companies && data.companies[user.companyId];
  if (!c) return false;                                    // 无公司归属不再放行：必须先归属公司（迁移期已结束）
  if (c.isOwner === true) return true;                     // 平台自有公司（辰运通）免认证
  if (c.legacyExempt === true) return true;                // 存量公司宽限
  return c.certStatus === 'APPROVED';
}

/** 是否有高级功能权益：平台自有 / 平台管理员 / 已付费生效套餐（认证后） */
function effectivePlanOf(c) {
  if (!c || !c.plan || c.plan === 'FREE') return 'FREE';
  const start = Number(c.planStartAt), exp = Number(c.planExpiresAt);
  if (start > 0 && exp > 0) return exp > Date.now() ? c.plan : 'FREE';
  return c.certStatus === 'APPROVED' ? c.plan : 'FREE';
}
/**
 * 插件侧授权档位（由插件 ensureBackend 注入 CYT_LICENSE_PLAN）。
 * 本地部署拿不到企业认证与 company.plan，付费信号只能来自插件已验签的 licenseKey。
 *
 * 诚实说明（不要过度解读）：这个 env 由启动方写入，能改本机环境变量的人同样能改它 ——
 * 所以它对「装在用户自己机器上」的后端只是**如实透传已知档位**，不是不可绕过的防线；
 * 真正的付费闸是插件侧的 licenseKey 验签。未注入时返回 null，本文件完全走原 company.plan 逻辑。
 */
function licensePlanOf() {
  const v = String(process.env.CYT_LICENSE_PLAN || '').trim().toLowerCase();
  return v === '' ? null : v;
}
/** 是否由插件拉起并已带上授权档位 */
function licenseProven() { return licensePlanOf() !== null; }
/** 该档位是否含高级能力 */
function licenseAllowsAdvanced() { const p = licensePlanOf(); return p !== null && p !== 'free'; }

function hasAdvanced(user) {
  if (!user) return false;
  if (auth.isTruePlatformAdmin(user)) return true;
  const c = data.companies && data.companies[user.companyId];
  if (!c) return false;
  if (c.isOwner === true) return true;
  if (c.certStatus !== 'APPROVED' && c.legacyExempt !== true) return false; // 未认证连基础都不该过，高级更不行
  return effectivePlanOf(c) !== 'FREE';
}

// 前缀/精确路径白名单：这些端点在未认证/未付费时也必须可用（否则用户无法自救：不能认证、不能买套餐、不能登录）
const AUTH_FREE_PREFIX = [
  '/api/auth/',                 // 登录/注册/短信/me/公司资料——必须放行
  '/api/company-lookup',        // 注册页企业名称联想（企查查代理）——未登录也要能用
  '/api/company/cert',          // GET 认证状态
  '/api/company/certify',       // POST 提交认证
  '/api/company/plan',          // 查套餐
  '/api/company/entitlements',  // 查权益
  '/api/company/orders',        // 购买套餐下单
  '/api/company/storage',       // 存盘用量（套餐页要用）
  '/api/accounts/subs',         // 子账户列表/创建（基础试用含 3 个子账户）
  '/api/multirole/',            // 多方协同登录/绑定/角色视图（外部协作方不走企业认证）
  '/api/open/',                 // 对外公开 API（免登录数据服务，不受内部企业门槛约束）
  '/api/apikeys',               // 连接器凭证管理（基础能力）
  '/api/ws',                    // WebSocket 升级握手
  '/api/manual',                // 使用手册
  '/healthz', '/api/health', '/robots.txt', '/sitemap.xml', '/llms.txt',
  '/.well-known/'
];

// 高级功能路由前缀：FREE 且非特权 → 403 plan_required（这些对应 capabilities.js 的付费能力页后端）
const ADVANCED_PREFIX = [
  '/api/whitelabel', '/api/credit', '/api/agentnet', '/api/agentops', '/api/digital-staff',
  '/api/coload', '/api/compare', '/api/capacity', '/api/pulse',
  '/api/chain', '/api/promise', '/api/dest', '/api/sos', '/api/disruption', '/api/release',
  '/api/quotes', '/api/quotexray', '/api/mcp', '/api/rfq'
];

function underPrefix(path, list) {
  return list.some(p => path === p || path.indexOf(p + '/') === 0 || path.indexOf(p) === 0);
}

/**
 * 全局门槛中间件。挂在 express.json 之后、所有业务路由之前。
 * 未带 token 的请求不在此拦（交给各路由的 authUser 返回 401），避免把登录/公开页误伤。
 */
function accessGate(req, res, next) {
  if (process.env.NODE_ENV !== 'production') return next();      // 开发/测试全放行
  const path = req.path || '';
  if (!path.startsWith('/api/')) return next();                   // 静态资源/SSR 页不拦
  if (underPrefix(path, AUTH_FREE_PREFIX)) return next();         // 白名单端点放行

  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return next();                 // 无凭证交给路由层 authUser 处理

  // 从 JWT 里取 uid 判断（不 verify 明细，交给 authUser 做权威校验；这里只做门槛预判），
  // 拿不到 uid 就不拦，避免与 authUser 的 401 语义冲突。
  let uid = '';
  try {
    const seg = auth.slice(7).split('.');
    if (seg.length === 3) uid = JSON.parse(Buffer.from(seg[1], 'base64url').toString('utf8')).uid || '';
  } catch (e) { return next(); }
  if (!uid) return next();
  const user = data.users && data.users[uid];
  if (!user || user.deleted) return next();                       // 无效凭证交给 authUser 返回 401

  // 插件拉起的本地后端：档位已由插件注入，认证门槛不再重复拦（装机即身份，本地拿不到企业认证）；
  // 独立部署（无 CYT_LICENSE_PLAN）完全沿用下面原逻辑。
  const licProven = licenseProven();

  // ① 认证硬门槛
  if (!licProven && !isCertifiedEnough(user)) {
    return res.status(403).json({ error: 'certification_required', message: '请先完成企业认证后再使用业务功能' });
  }
  // ② 套餐硬门槛（仅高级能力）：插件档位与 company.plan 任一有权限即放行
  if (underPrefix(path, ADVANCED_PREFIX) && !licenseAllowsAdvanced() && !hasAdvanced(user)) {
    return res.status(403).json({ error: 'plan_required', message: '该功能需购买套餐或由平台管理员开通' });
  }
  return next();
}

module.exports = { accessGate, isCertifiedEnough, hasAdvanced, licensePlanOf, licenseProven, licenseAllowsAdvanced };
