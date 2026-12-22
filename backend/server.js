const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const { gzipStatic, cacheControl } = require('./gzip-static');   // 静态资源 gzip + 缓存（零依赖，只压传输）
const { data, persist, newId, genShareCode, acquireSingleInstanceLock, isShareCodeLive } = require('./store');

// —— 零依赖 .env 加载：必须在 require('./auth') 之前，否则 JWT_SECRET 等已在 auth 模块加载时缓存 ——
// 仅填充尚不存在的环境变量，避免覆盖部署环境（Docker / systemd / pm2）已显式注入的值。
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const txt = fs.readFileSync(envPath, 'utf8');
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const k = line.slice(0, eq).trim();
      if (!k) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch (e) { /* 忽略 .env 读取异常，沿用进程既有环境 */ }
})();

// —— 密钥固化：必须在 require('./auth') 之前 ——
// 未显式配置 JWT_SECRET / PROMISE_SIGN_SECRET / QUOTE_SIGN_SECRET 时，生成稳定随机值并持久化到
// backend/.jwtsecret，杜绝「公开缺省密钥用于真实部署 = 任何人可离线伪造任意用户 30 天 token」。
// 仅当进程环境未提供时才生成/读取；若 .env 或系统环境已配置，则尊重既有值。
(function resolveSecrets() {
  const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
  // SECRET_DIR：插件形态下把密钥文件放到数据目录旁（默认仍在 backend/），
  // 避免插件包升级/重装覆盖安装目录时丢掉密钥、导致所有登录态失效。
  const secretDir = process.env.SECRET_DIR || __dirname;
  try { fs.mkdirSync(secretDir, { recursive: true }); } catch (e) {}
  const secretFile = path.join(secretDir, '.jwtsecret');
  const pairs = [
    ['JWT_SECRET', 'dev-secret-change-in-prod'],
    ['PROMISE_SIGN_SECRET', 'dev-promise-sign-secret-change-in-prod'],
    ['QUOTE_SIGN_SECRET', 'dev-quote-sign-secret-change-in-prod']
  ];
  for (const [env] of pairs) {
    if (process.env[env]) continue;
    let val = '';
    try { val = fs.readFileSync(secretFile, 'utf8').trim(); } catch (e) { val = ''; }
    if (!val) { val = crypto.randomBytes(32).toString('hex'); try { fs.writeFileSync(secretFile, val); } catch (e2) { /* 只读盘则仅本次内存生效，重启后旧 token 失效 */ } }
    process.env[env] = val;
  }
  // 法人身份证号加密密钥：与 JWT 密钥隔离，固化到同目录独立文件 .idcardkey。
  // 未配置时自动生成 32 字节随机串（64 hex）；显式配置 IDCARD_ENC_KEY 则尊重既有值。
  if (!process.env.IDCARD_ENC_KEY) {
    const keyFile = path.join(secretDir, '.idcardkey');
    let kv = '';
    try { kv = fs.readFileSync(keyFile, 'utf8').trim(); } catch (e) { kv = ''; }
    if (!kv) { kv = crypto.randomBytes(32).toString('hex'); try { fs.writeFileSync(keyFile, kv); } catch (e2) { /* 只读盘则仅本次内存生效 */ } }
    process.env.IDCARD_ENC_KEY = kv;
  }
})();

const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, assertSingleMain } = auth;
// 注册/认证硬门槛中间件（生产环境生效，白名单与测试环境放行均在模块内部）。
const { accessGate } = require('./access-gate');
// 复用 routes-membership 的 USCC 校验（GB32100-2015 校验位），避免重复实现；模块无副作用，顶部 require 安全。
const { validUscc } = require('./routes-membership');
const price = require('./price');
// 询价路由模块的引用：订单侧「生成报价」需要复用其中的 syncInquiryQuoteToOrder，
// 让订单费用清单始终由 inquiry.quoteItems 派生（唯一权威），不再两侧各算一套。
const inquiryRoutes = require('./routes-inquiry');
// 报价生成核心（2026-12-15 抽出）必须在 resolveSecrets 之后加载：quote-gen → routes-inquiry → auth，
// 若在文件顶部 require 会让 auth 在密钥固化前缓存缺省 JWT_SECRET（安全 P0 回归，见 test-security-p0 A1）。
const quoteGen = require('./quote-gen');
const numbering = require('./numbering'); // 第一期：编号引擎
const trash = require('./trash');         // 第十八轮：回收站（删除的退路）
const status = require('./status');       // 第一期：订单状态机
const notify = require('./notify');       // 第一期：通知中心（兼共享工具）
const integrations = require('./integrations'); // 第二期：集成适配层（含 ensureIntegrations 种子）
const rl = require('./ratelimit');               // P1-2：登录 / 短信速率限制

const PORT = process.env.PORT || 3001;
// HOST：默认不设 = 沿用原行为（监听所有网卡，供 Docker/服务器部署）。
// DSH 插件形态下由插件注入 127.0.0.1，避免本机管理台被同局域网其他机器访问。
const HOST = (process.env.HOST || '').trim();

// 全流程 10 步（与 App 端 WORKFLOW 对齐）
const WORKFLOW = [
  { key: 'intake', title: '① 接单 · 发接单清单', toRole: 'CLIENT', needClientFill: true },
  { key: 'quote', title: '② 报价 · 自动生成报价单', toRole: 'CLIENT', needClientFill: false },
  { key: 'shipping_order', title: '③ 托运单 · 自动生成托书', toRole: 'CLIENT', needClientFill: true },
  { key: 'review', title: '④ 审核 · HS编码/监管证件', toRole: 'ADMIN', needClientFill: false },
  { key: 'booking', title: '⑤ 订舱 · 拿 SO', toRole: 'ADMIN', needClientFill: false },
  { key: 'dispatch', title: '⑥ 派单 · 派车队/报关行/仓库', toRole: 'FLEET', needClientFill: false },
  { key: 'pickup_load', title: '⑦ 提箱装箱 · 报 VGM', toRole: 'FLEET', needClientFill: false },
  { key: 'customs', title: '⑧ 报关 · 一放/二放', toRole: 'CUSTOMS', needClientFill: false },
  { key: 'arrive', title: '⑨ 运抵港口', toRole: 'FLEET', needClientFill: false },
  { key: 'load_bl', title: '⑩ 装船交单 · 出提单', toRole: 'ADMIN', needClientFill: false }
];

const app = express();
// 反代感知：Caddy/Nginx 之后 req.ip 默认是代理 IP，公开接口限流会把所有访客归进同一个桶，
// 正常用户误 429、滥用者无法区分。仅当显式 TRUST_PROXY=1 才信任一层代理；
// 直接公网暴露时必须保持关闭，否则伪造 X-Forwarded-For 可绕过限流。
// 部署侧对照 docs/2026-11-04-域名备案HTTPS办理步骤.md 阶段 3 待办。
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
app.use(express.json({ limit: '25mb' })); // 合同正文+章/签名 base64 体积大，默认 100KB 会静默拒收（413），导致签名丢失
// 注册/认证硬门槛：必须在所有业务路由注册之前挂载；白名单逻辑在 access-gate 模块内部。
app.use(accessGate);

// P0+ 纵深防御：公开 SSR 页（已确认无内联可执行脚本）统一下发 Content-Security-Policy。
// 核心 directive 为 script-src 'none' —— 即便存储型 XSS 漏过 esc() 转义（见 test-directory-xss），
// 浏览器也绝不执行任何脚本，把残余风险压到最低。含可执行内联脚本的页面（后台 admin SPA、
// 门户 portal、站点 site/*.html 经 / /xray /compare 提供、现场 fieldops 的 /d /c 页）
// 一律不在此白名单，避免破坏其正常功能。JSON-LD 的 <script type="application/ld+json"> 属数据块、
// 不执行，受 script-src 'none' 约束无害，故 /peerload 等含 ld+json 的页可安全纳入。
const CSP_SAFE_PUBLIC_PAGES = new Set([
  '/directory', '/trust',
  '/release', '/disruption', '/dest', '/peerload',
  '/pulse', '/facts', '/crossdoc', '/chain', '/sos', '/capacity'
]);
function isCspSafePublicPage(p) {
  if (CSP_SAFE_PUBLIC_PAGES.has(p)) return true;
  if (p.startsWith('/trust/')) return true; // /trust/:companyId 带参公开页
  return false;
}
const PUBLIC_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');
app.use((req, res, next) => {
  if (req.method === 'GET' && isCspSafePublicPage(req.path)) {
    res.setHeader('Content-Security-Policy', PUBLIC_CSP);
  }
  next();
});

// async 路由包装器：Express 4 不捕获 async handler 的 rejected Promise（会变成
// unhandledRejection → Node 22 直接终止进程），统一转到全局错误中间件回 JSON 500。
// 实现见 notify.wrapAsync（共享工具，各路由模块共用同一份）。
const wrapAsync = notify.wrapAsync;

// PC 网页端（电脑版货代工作平台）：以 /admin 为入口，复用同一账号与同一云端数据
// 2026-12-08 性能优化：静态资源 gzip + 缓存头（零依赖，只压传输不改内容）。
// 注意：gzipStatic 在 /admin 之外挂载，自己按 req.path 解析静态目录，避免挂载点前缀干扰。
app.use(gzipStatic(path.join(__dirname, 'public')));
app.get(['/admin', '/admin/'], (req, res) => {
  // no-cache：与 gzipStatic 同口径（2026-12-09），改版即生效，ETag 304 兜底。
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html'));
});
// 非 gzip 客户端走 express.static，同样按文件类型下发缓存头（与 gzipStatic.cacheControl 同口径），
// 否则浏览器对无 Cache-Control 的资源做启发式缓存，前端改版后用户可能拿到旧包。
app.use('/admin', express.static(path.join(__dirname, 'public', 'admin'), {
  setHeaders: (res, filePath) => { res.setHeader('Cache-Control', cacheControl(filePath)); }
}));
// 根路径 /credit、/whitelabel 重定向到后台对应哈希页面（避免直接访问根路径落到默认 404）。
// 这两个模块是后台哈希路由页面（#/credit、#/whitelabel），本身无根路径 SSR 页；点击导航走哈希本就可用，
// 这里只兜底「直接敲根路径」或外部链接的场景，使其不再 404。信用/白牌站后台内页均已实现（非死链）。
app.get(['/credit', '/whitelabel'], (req, res) => res.redirect('/admin/#' + req.path));
// P4-3 收敛就绪（用户 2026-10-17 决策：对外数据服务暂保持 `*`；2026-10-22 收紧为默认收敛）。
// 默认 ALLOWED_ORIGINS 为空 → 不回写 Access-Control-Allow-Origin（严格同源，API 不被任意跨域源读取）；
// 填了逗号分隔的域名白名单 → 仅回写命中的 Origin 并加 Vary:Origin；
// 不在名单内的来源不回写 Allow-Origin（浏览器据此拦截跨域读）。
// 显式逃生通道：仅当设置 CORS_ALLOW_ALL=1 时才回写 `*`（默认关闭，避免误开）。
// 收敛只需改 nssm 环境变量，无需改代码。
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin) {
    if (ALLOWED_ORIGINS.includes(String(origin).toLowerCase())) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
    }
    // 非白名单来源 / 未配置白名单且未开逃生通道：不回写 Allow-Origin（同源请求本就无需 CORS 头）
  } else if (process.env.CORS_ALLOW_ALL === '1') {
    // 仅显式开启时才回写 `*`，默认关闭（收敛态）
    res.header('Access-Control-Allow-Origin', '*');
  }
  // X-Api-Key：第三期对外数据服务开放通道（A5–A8）的唯一凭证头。
  // 浏览器发任何非简单请求（带自定义头即触发预检）前先打 OPTIONS，若此头缺失，
  // 预检不通过 → 真实请求根本发不出去 → 浏览器直连全挂（curl 不受影响，故易漏测）。
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key');
  // 已覆盖 A 组全部方法：A1/A4/A5/A6/A7/A8=GET、A2=POST、A3=DELETE（保留 PUT 供 P1 既有端点）
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  // 非简单响应头浏览器默认读不到：前端 apiDownload() 靠 Content-Disposition 取导出文件名，
  // 缺此暴露则跨域场景只能落到 fallbackName。
  res.header('Access-Control-Expose-Headers', 'Content-Disposition');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------- 工具 ----------
// 分享码统一走 store.genShareCode()（10 位 CSPRNG）——见 store.js 里的安全说明。
// 这里刻意不再自己实现：门户是免登录入口，一条码就是全部鉴权，随机源必须由权威实现统一提供。
function isMember(userId, projectId) {
  return Object.values(data.members).some(m => m.userId === userId && m.projectId === projectId && !m.deleted);
}
function getProjectRole(userId, projectId, index) {
  // AQ-5：GET /api/projects 传入一次性索引 → 查表 O(1)；其他调用方不传 → 原逐条扫描语义不变。
  if (index) {
    const e = index.get(projectId);
    // 与旧 find 路径口径一致：没找到成员返回 null（不是 undefined），
    // 否则 JSON 响应里 roleInProject 字段会整块消失，客户端契约漂移。
    if (!e) return null;
    const role = e.roles.get(userId);
    return role == null ? null : role;
  }
  const m = Object.values(data.members).find(m => m.userId === userId && m.projectId === projectId && !m.deleted);
  return m ? m.roleInProject : null;
}
// 「历史上是否曾是成员」：用于把已被软删除的项目 id 也告知客户端，让各端把本地副本一并归档。
// 注意不能用 isMember —— 项目删除时成员记录也被标 deleted，isMember 会返回 false。
function everMember(userId, projectId, index) {
  return p => {
    if (!p) return false;
    if (p.ownerId === userId) return true;
    // AQ-5：索引的 anyUserIds 含软删成员，正好匹配这里的老语义。
    const e = index && index.get(p.id);
    if (e) return e.anyUserIds.has(userId);
    return Object.values(data.members).some(m => m.userId === userId && m.projectId === p.id);
  };
}
function projectKey(name, customerName) {
  return String(name || '').trim().replace(/\s+/g, '') + '' +
         String(customerName || '').trim().replace(/\s+/g, '');
}

// ---------- 实时推送 ----------
const clients = new Map(); // userId -> Set<ws>
function broadcast(projectId, payload) {
  const msg = JSON.stringify(payload);
  const seen = new Set();
  const push = (userId) => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    const set = clients.get(userId);
    if (set) set.forEach(ws => { if (ws.readyState === 1) ws.send(msg); });
  };
  // 1) 内部成员
  for (const m of Object.values(data.members)) {
    if (m.projectId === projectId && !m.deleted) push(m.userId);
  }
  // 2) 外部参与方（客户/车队/海外货代/箱管）—— 多方实时互通
  const p = data.projects[projectId];
  if (p && Array.isArray(p.participants)) {
    for (const part of p.participants) {
      if (!part.removed && part.userId) push(part.userId);
    }
  }
  // 3) 免登门户访客（SSE）：只推「有变更」信号，不含业务数据；访客收到后自行重拉
  //    已裁剪的 /api/portal/:code。所有路由的 global.__broadcast 都汇聚到这里，
  //    因此门户/协同/报价/文件/状态的任一次写入都会实时通知到持码访客。
  try { if (global.__portalBroadcast) global.__portalBroadcast(projectId); } catch (e) { /* ignore */ }
}

// ---------- 企业微信群机器人通知（服务端 POST，合规）----------
function notifyWebhooks(projectId, text) {
  const hooks = Object.values(data.webhooks).filter(w => w.projectId === projectId && !w.deleted);
  for (const h of hooks) {
    try {
      fetch(h.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content: text } })
      }).catch(() => {});
    } catch (e) { /* 忽略通知失败，不阻塞主流程 */ }
  }
}

// ---------- 鉴权中间件 ----------

// ================= 认证 =================
// P5 账户体系（site-spec-v5-accounts-delta §3.3）：注册即主账户（D4），自动建公司
// 单管理账号安全（用户 2026-10-23 要求「每个企业只能注册一个管理账号」）：
//   生产环境（NODE_ENV=production）注册强制企业认证：uscc（统一社会信用代码）+ companyName 均必填；
//   测试/开发环境保持选填宽容（不传放行，传了仍校验格式与全局唯一），与 access-gate 同策略，避免破坏测试基线。
//   uscc 全局唯一（已存在同码非删除公司 → 409 uscc_exists），从注册边界杜绝同一企业被反复注册出多个管理账号。
//   新公司 isOwner:false / legacyExempt:false，必须走认证；存量公司由迁移打 legacyExempt 宽限。
app.post('/api/auth/register', (req, res) => {
  const { phone, name, password } = req.body || {};
  if (!phone || !password) return res.status(400).json({ error: 'phone & password required' });
  if (auth.findUserByPhone(phone)) return res.status(409).json({ error: 'phone exists' });
  const body = req.body || {};
  const uscc = String(body.uscc || '').trim().toUpperCase();
  const companyName = String(body.companyName || '').trim();
  // 法人/管理人身份信息：仅生产环境强制必填；测试/开发环境选填（保持测试基线）。
  const legalName = String(body.legalName || '').trim().slice(0, 100);
  const legalIdNo = String(body.legalIdNo || '').trim().toUpperCase();
  // 注册强制企业认证：仅生产环境强制必填（与 access-gate 同策略）；
  // 测试/开发环境保持原有选填宽容——不传放行，传了仍校验格式与去重，避免破坏测试基线。
  if (process.env.NODE_ENV === 'production') {
    if (!uscc) return res.status(400).json({ error: 'missing_uscc' });
    if (!companyName) return res.status(400).json({ error: 'missing_company_name' });
    if (!legalName) return res.status(400).json({ error: 'missing_legal_name' });
    if (!legalIdNo) return res.status(400).json({ error: 'missing_legal_id_no' });
  }
  if (uscc) {
    if (!validUscc(uscc)) return res.status(400).json({ error: 'invalid_uscc' });
    const dup = Object.values(data.companies).some(c => c && !c.deleted && c.uscc && c.uscc === uscc);
    if (dup) return res.status(409).json({ error: 'uscc_exists' });
  }
  // 身份证号 18 位（末位可为 X），传了就校验；AES-256-GCM 加密落库，绝不明文存 legalIdNo。
  if (legalIdNo && !auth.validLegalId(legalIdNo)) return res.status(400).json({ error: 'invalid_legal_id_no' });
  // P0-1 修复（2026-10-22 复审确认）：注册一律为 FORWARDER，禁止请求体自封 ADMIN。
  // ADMIN 只能由启动种子账户（下方 13800000000/admin123）或现有 ADMIN 经
  // /api/users/:uid/role 指派，杜绝任意用户越权成为跨公司超级管理员。
  const user = auth.createUser({ phone, name, password, role: 'FORWARDER' });
  // 法人身份：姓名明文 + 身份证号密文落库；明文 legalIdNo 绝不写入 user（末尾 persist 统一落盘）。
  if (legalName) user.legalName = legalName;
  if (legalIdNo) user.legalIdEnc = auth.encryptLegalId(legalIdNo);
  delete user.legalIdNo;
  // 2026-11-25 企业资料回填：注册已填信息直接落到主账户 company* 字段，
  // 让「企业资料」页（renderCompany 读 ME.companyName/companyCode/companyPhone/companyContact）免重复填写。
  // 只在有值时写入，避免空串覆盖；companyAddr 注册未收集，保持空由用户在资料页补填。
  if (companyName) user.companyName = companyName;
  if (uscc) user.companyCode = uscc;
  if (phone) user.companyPhone = phone;
  if (legalName || name) user.companyContact = legalName || name;
  // 2026-12-08 营业执照 OCR 预填的额外企业信息：地址/注册资本/营业期限/登记机关。
  // 仅接收白名单字段、限长，且只在有值时写；OCR 结果用户已核对过才提交，这里不再校验真伪。
  const ocrAddr = String(body.companyAddr || '').trim().slice(0, 200);
  const ocrCapital = String(body.companyCapital || '').trim().slice(0, 60);
  const ocrPeriod = String(body.companyPeriod || '').trim().slice(0, 60);
  const ocrAuthority = String(body.companyAuthority || '').trim().slice(0, 100);
  if (ocrAddr) user.companyAddr = ocrAddr;
  if (ocrCapital) user.companyCapital = ocrCapital;
  if (ocrPeriod) user.companyPeriod = ocrPeriod;
  if (ocrAuthority) user.companyAuthority = ocrAuthority;
  // D4：新注册用户为公司主账户，持有一家公司
  user.isMain = true;
  user.dataScope = 'ALL';
  user.status = user.status || 'ACTIVE';
  if (!user.companyId) {
    const cid = newId('cmp');
    // P10 企业版/会员/存盘：新注册公司即带 P10 缺省字段（与 ensureMembershipMigration §3.6 完全一致），
    // 否则注册发生在启动迁移之后会缺字段，导致 certStatus/plan/quota 依赖各端点兜底（脆弱）。
    // FREE 档 storageQuotaBytes = 100MB = 既有 MAX_TOTAL_BYTES，存量公司零行为变化（D5）。
    data.companies[cid] = {
      id: cid, name: companyName || (user.name || '我的') + '的公司', mainUserId: user.id, createdAt: Date.now(),
      plan: 'FREE', certStatus: 'NONE', uscc: uscc || '', certId: '',
      reservedPhone: '', reservedPhoneVerifiedAt: 0,
      planStartAt: 0, planExpiresAt: 0,
      storageBaseBytes: 100 * 1024 * 1024, storageQuotaBytes: 100 * 1024 * 1024, storageUsedBytes: 0,
      // 新公司不宽限：isOwner=false（特权公司由迁移/种子设置），legacyExempt=false（必须走认证）。
      isOwner: false, legacyExempt: false
    };
    user.companyId = cid;
  }
  // 企业认证并入注册本身（用户 2026-11-23 拍板）：生产环境 USCC 校验通过即视为认证通过，
  // 立即生成一张 APPROVED 的认证工单（执照可注册后补交，不影响开通），公司 certStatus 直接 APPROVED。
  // 这样「认证成功才算注册成功」——USCC 格式错/重码都在上面拦截，走不到这里；到这里即认证通过。
  // 非生产环境保持 NONE（测试基线：新公司 certStatus=NONE），不走自动认证。
  let certStatus = 'NONE';
  if (process.env.NODE_ENV === 'production' && uscc) {
    const cctId = newId('cct');
    const now = Date.now();
    if (!data.companyCerts) data.companyCerts = {};
    data.companyCerts[cctId] = {
      id: cctId, companyId: user.companyId, name: companyName, uscc,
      licenseImage: '',                       // 执照可后补：POST /api/company/cert-license，不改认证状态
      contactName: name || '', contactPhone: phone, contactEmail: '',
      status: 'APPROVED', rejectNote: '',
      submittedBy: user.id, submittedAt: now,
      reviewedBy: 'AUTO_REGISTER', reviewedAt: now,   // 自动核验：非人工审核
      source: 'AUTO_REGISTER', updatedAt: now, deleted: false
    };
    data.companies[user.companyId].certStatus = 'APPROVED';
    data.companies[user.companyId].certId = cctId;
    // USCC 已在上面校验位 + 全局唯一通过，此处即为「认证成功」
    certStatus = 'APPROVED';
  }
  // 单主约束（防御性可观测）：本公司不应已有主账户；新注册公司结构性保证唯一，此处仅告警。
  auth.assertSingleMain(user.companyId, user.id);
  persist();
  // needCertify：生产环境自动认证通过 → false（注册成功即认证成功，直接进工作台）；
  // 非生产环境新公司未认证 → true（测试基线）。前端据此决定是否跳认证引导。
  res.json({
    token: auth.signToken(user), user: auth.publicUser(user),
    needCertify: certStatus !== 'APPROVED', certStatus
  });
});

// P5：密码登录对子账户关闭（D3：子账户仅手机号 + 短信验证码）
app.post('/api/auth/login', (req, res) => {
  const { phone, password } = req.body || {};
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
  const ua = req.headers['user-agent'] || '';
  const safePhone = String(phone || '').trim();
  // P1-2：① 失败锁定预检（按手机号）——已被锁定的手机号直接挡，避免仍可试密码
  const failPeek = rl.loginFailLimiter.peek('phone:' + safePhone);
  if (!failPeek.allowed) {
    return res.status(429).json({ error: 'too_many_attempts', retryAfter: failPeek.retryAfter });
  }
  // P1-2：② 按 IP 限流（挡同 IP 洪泛）
  const ipHit = rl.loginIpLimiter.hit('ip:' + ip);
  if (!ipHit.allowed) {
    return res.status(429).json({ error: 'rate_limited', retryAfter: ipHit.retryAfter });
  }
  const user = auth.findUserByPhone(safePhone);
  if (!user) { auth.logLogin({ phone: safePhone, ok: false, ip, ua }); return res.status(401).json({ error: 'invalid credentials' }); }
  // P6 修复（账户体系迁移副作用）：仅对「无密码」的子账户强制走短信登录。
  // 必须放在密码校验之前——无密码用户 verifyPassword 必为假，若后置会先返回 401，403 永远触达不到。
  if (user.smsOnly === true && !user.passwordHash) { auth.logLogin({ phone: safePhone, userId: user.id, ok: false, ip, ua }); return res.status(403).json({ error: 'use_sms_login' }); }
  if (!auth.verifyPassword(password, user.passwordHash)) {
    // P1-2：密码错误计入失败锁定（按手机号），5 次/15 分钟触发锁定
    const failHit = rl.loginFailLimiter.hit('phone:' + safePhone);
    auth.logLogin({ phone: safePhone, ok: false, ip, ua });
    if (!failHit.allowed) return res.status(429).json({ error: 'too_many_attempts', retryAfter: failHit.retryAfter });
    return res.status(401).json({ error: 'invalid credentials' });
  }
  user.lastLoginAt = Date.now();
  persist();
  auth.logLogin({ phone: safePhone, userId: user.id, ok: true, ip, ua });
  res.json({ token: auth.signToken(user), user: auth.publicUser(user) });
});

// P2：公开健康检查（无鉴权），供部署探针与冒烟测试使用；同时回报基础资源占用。
// 第十九轮收敛：去掉 env（暴露 NODE_ENV）与 db（暴露 users/companies/projects 业务计数）——
// 探针只需要回答「活着吗」，不需要告诉匿名访客平台上有多少家企业、多少个项目。
// 冒烟/回归断言的字段 ok / service / version / uptimeSec 全部保留（tests/smoke.test.js、
// tests/test-ratelimit.js）；存活探针用 /healthz，就绪探针用 /ready。
// 插件侧身份指纹：dataFp = 本实例绑定的数据文件路径 sha256 前 16 位（只暴露摘要，不暴露路径）；
// nonce = 插件 spawn 时注入的实例令牌。缺这两个字段时插件只能确认「是 cyt-forwarder」，
// 无法确认「是我的那个数据文件」——这正是曾经把别的实例（另一份数据集）当成自己后端的根因。
function dataFileFingerprint() {
  const f = process.env.DATA_FILE || path.join(__dirname, 'data.json');
  try { return crypto.createHash('sha256').update(String(f)).digest('hex').slice(0, 16); } catch (e) { return ''; }
}
app.get('/api/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    service: 'cyt-forwarder',
    version: require('./package.json').version,
    uptimeSec: Math.floor(process.uptime()),
    time: Date.now(),
    dataFp: dataFileFingerprint(),
    nonce: process.env.CYT_PLUGIN_TOKEN || '',
    memoryMb: {
      rss: Math.round(mem.rss / 1048576),
      heapUsed: Math.round(mem.heapUsed / 1048576),
      heapTotal: Math.round(mem.heapTotal / 1048576)
    }
  });
});

app.get('/api/auth/me', authUser, (req, res) => {
  res.json({ user: auth.publicUser(req.user) });
});

// 只读：当前用户实际可用的「公司档案」（公司电子章/法人签名/工商信息）。
// 优先本人、本人为空回落主账户（resolveCompanyProfile）—— 让操作员也能用公司章签署合同，
// 而不必绕过「工商信息仅主账户可写」的口径（此处只暴露、不提供写入口）。
// 前端合同盖章/乙方信息回填即依赖此接口，避免操作员因读不到主账户章而卡死签约。
app.get('/api/auth/company-profile', authUser, (req, res) => {
  const prof = auth.resolveCompanyProfile(req.user);
  res.json({
    profile: prof,
    isMain: !!req.user.isMain,
    selfHasStamp: !!(req.user.companyStampPng),
    selfHasSign: !!(req.user.legalSignPng),
    companyId: req.user.companyId || ''
  });
});

// 更新与账号绑定的资料（公司电子章、法人签名、企业信息、头像、昵称、webhook）。
// 任意字段留空字符串即清空；未传字段保持不变。资料随账号存云端，换设备登录自动同步。
app.put('/api/auth/me', authUser, (req, res) => {
  // 工商信息（统一社会信用代码/地址/联系电话/联系人/公司名称）仅主账户与平台管理员可写。
  // 前端在 UI 上不与这些人交互就够了 —— 只靠 UI 挡不住一条直连 PUT，所以这里必须再卡一次。
  const patch = req.body || {};
  if (!auth.canEditCompanyProfile(req.user) &&
      auth.COMPANY_PROFILE_FIELDS.some(k => Object.prototype.hasOwnProperty.call(patch, k))) {
    return res.status(403).json({ error: 'main_only', extra: { fields: auth.COMPANY_PROFILE_FIELDS } });
  }
  auth.updateProfile(req.user, patch);
  // 企业资料表单改的是 user.companyName，但单据模板引擎读 company.name；前端从不调用
  // PUT /api/accounts/me（company.name 的写入端），导致模板拿到注册时的旧名。
  // canEditCompanyProfile 已保证写入权限（主账户 / 平台管理员）；此处仅主账户本人同步回写
  // 公司档案，与 PUT /api/accounts/me 口径一致。companyId 不存在或公司对象缺失时跳过，
  // 空名不写，避免破坏 company.name；字段脱敏/校验逻辑保持原样不变。
  if (req.user.isMain && Object.prototype.hasOwnProperty.call(patch, 'companyName')) {
    const newName = String(patch.companyName == null ? '' : patch.companyName).trim();
    if (newName && req.user.companyId && data.companies[req.user.companyId]) {
      data.companies[req.user.companyId].name = newName;
    }
  }
  persist();
  res.json({ user: auth.publicUser(req.user) });
});

// 注销当前账户（自我删除）：
// 【2026-12-14 产品确认】主账户注销 = 解散公司，级联注销本公司全部成员 + 公司，这是明确业务语义。
// 为防止误操作：主账户注销必须显式传 confirm==='DISMISS_COMPANY'，否则拒绝；
// 且要求 JWT 人工登录态（API Key 调用不允许解散公司）。子账户仅删自身，无需确认。
// 软删 + 停用：杜绝软删后仍可登录；配合 auth.findUserByPhone 跳过 deleted，使该手机号可被重新注册。
app.delete('/api/auth/me', authUser, (req, res) => {
  const u = req.user;
  // API Key 是长期凭证，不允许用它解散整家公司（防 Key 泄露导致全公司拒绝服务）
  if (req.authVia === 'apikey') return res.status(403).json({ error: 'api_key_cannot_dismiss' });
  if (u.isMain && u.companyId) {
    if (!req.body || String(req.body.confirm || '') !== 'DISMISS_COMPANY') {
      return res.status(400).json({
        error: 'dismiss_confirm_required',
        message: '主账户注销会解散整家公司（所有成员将无法登录）。确认请传 confirm=DISMISS_COMPANY。'
      });
    }
    Object.values(data.users).forEach(x => {
      if (x && !x.deleted && x.companyId === u.companyId) { x.deleted = true; x.status = 'DISABLED'; }
    });
    if (data.companies[u.companyId]) data.companies[u.companyId].deleted = true;
  } else {
    u.deleted = true;
    u.status = 'DISABLED';
  }
  persist();
  res.json({ ok: true });
});

// 保存企业微信群机器人 Webhook（设置页「确认并同步到后台」）
app.put('/api/auth/me/webhook', authUser, (req, res) => {
  const { url } = req.body || {};
  req.user.webhook = url || '';
  persist();
  res.json({ ok: true });
});

// 修改登录密码（个人中心「修改密码」）
// P5：子账户无密码，禁止改密码（§3.3）
app.put('/api/auth/password', authUser, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (req.user.smsOnly === true) return res.status(403).json({ error: 'use_sms_login' });
  if (!oldPassword || !newPassword) return res.status(400).json({ error: 'missing_fields' });
  if (!auth.verifyPassword(oldPassword, req.user.passwordHash)) return res.status(400).json({ error: 'wrong_password' });
  if (String(newPassword).length < 6) return res.status(400).json({ error: 'weak_password' });
  req.user.passwordHash = auth.hashPassword(newPassword);
  persist();
  res.json({ ok: true });
});

// ================= 项目 =================
app.post('/api/projects', authUser, notify.requireModule('orders'), wrapAsync(async (req, res) => {
  const { name, customerName, clientPhone, allowDuplicate } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });

  // ① 幂等去重（多端一致性的关键）：
  //    两台设备离线各建一个同名项目并各自 push，若服务端无条件新建，云端就会留下两条独立记录，
  //    之后各端只能按 serverId 精确匹配 → 永远各看各的（createdAt 不同正是这个症状）。
  //    因此按「同一拥有者 + 同名 + 同客户」返回既有项目，让两端自动收敛到同一条。
  if (!allowDuplicate) {
    const key = projectKey(name, customerName);
    const exist = Object.values(data.projects).find(p =>
      !p.deleted && p.ownerId === req.user.id && projectKey(p.name, p.customerName) === key);
    if (exist) {
      // 顺手补齐成员关系（历史数据可能缺），确保广播能覆盖该用户所有设备
      const hasMem = Object.values(data.members).some(m =>
        m.userId === req.user.id && m.projectId === exist.id && !m.deleted);
      if (!hasMem) {
        const mid = newId('mem');
        data.members[mid] = { id: mid, userId: req.user.id, projectId: exist.id, roleInProject: 'OWNER', joinedAt: Date.now(), deleted: false };
        persist();
      }
      return res.json({ project: exist, shareCode: exist.shareCode, deduped: true });
    }
  }

  const now = Date.now();
  const pid = newId('prj');
  const serviceTypes = Array.isArray(req.body && req.body.serviceTypes)
    ? req.body.serviceTypes.filter(s => typeof s === 'string').slice(0, 12) : [];
  data.projects[pid] = {
    id: pid, name, customerName: customerName || '', ownerId: req.user.id,
    shareCode: genShareCode(), shareCodeExpiresAt: now + 90 * 24 * 3600 * 1000, shareCodeRevokedAt: 0, createdAt: now, updatedAt: now, deleted: false,
    serviceTypes
  };
  const memId = newId('mem');
  data.members[memId] = { id: memId, userId: req.user.id, projectId: pid, roleInProject: 'OWNER', joinedAt: now, deleted: false };
  // 种子步骤
  WORKFLOW.forEach((w, i) => {
    const sid = newId('stp');
    data.steps[sid] = {
      id: sid, projectId: pid, stepIndex: i, key: w.key, title: w.title,
      status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false
    };
  });
  // 港口差异化流程（site-spec-port-flow.md §8.1）：在既有 10 步种子之后追加，只加字段/港口步。
  // 解析或写入失败只告警，不阻断建单（与编号/通知的降级口径一致）；无港口时结果与升级前逐字段一致。
  try {
    const b = req.body || {};
    const pf = require('./port-flow');
    const code = pf.resolvePortCode(b.portCode || b.originPortText);
    if (code) pf.applyToNewProject(pid, { portCode: code, tradeTerm: b.tradeTerm, flags: b, now });
  } catch (e) { console.warn('[port-flow] 建单套用港口流程失败（不影响建单）:', (e && e.code) || e); }
  // 邀请已有客户（按手机号绑定为 CLIENT）
  if (clientPhone) {
    const cu = auth.findUserByPhone(clientPhone);
    if (cu) {
      const mid = newId('mem');
      data.members[mid] = { id: mid, userId: cu.id, projectId: pid, roleInProject: 'CLIENT', joinedAt: now, deleted: false };
    }
  }
  persist();
  // ② 编号 + 建单通知（site-spec 6.3/10）：ORDER 规则启用时自动取号写回 project 并再次 persist；
  //    无启用规则时 orderNo 缺省（前端显示「未编号」，不报错）；随后发 ORDER_CREATED 通知。
  try {
    const r = numbering.next('ORDER');
    data.projects[pid].orderNo = r.docNo;
    persist();
  } catch (e) {
    if (!e || e.code !== 'no_rule') console.warn('[numbering] ORDER 取号失败:', (e && e.code) || e);
  }
  try {
    await notify.sendOrderCreated(data.projects[pid], req.user,
      req.headers.origin || (req.protocol + '://' + req.get('host')));
  } catch (e) { /* 通知失败不阻塞建单主流程 */ }
  // ② 广播新建事件：同账号的其它设备必须立刻知道"多了一个项目"，否则要等下次手动刷新
  broadcast(pid, { type: 'changed', projectId: pid, at: now });
  res.json({ project: data.projects[pid], shareCode: data.projects[pid].shareCode, deduped: false });
}));

app.get('/api/projects', authUser, notify.requireModule('orders'), (req, res) => {
  // 数据范围即权威：已迁移用户（有 companyId）按 visibleProjectIds 归集（含已删除用于跨端自愈）；
  // 仅老数据（无 companyId → vis=null）才回退「曾是成员」。修复：此前先按 everMember 预过滤，
  // 导致 dataScope=ALL 的子公司账户看不到「非其成员」的公司订单。
  // AQ-5：一次请求只扫一遍 members，建好索引后可见性判定 / 角色回写 / 老数据成员判断全部查表。
  const memberIndex = notify.buildProjectMemberIndex();
  const vis = notify.visibleProjectIds(req.user, true, memberIndex);
  let all;
  if (vis) all = Object.values(data.projects).filter(p => vis.has(p.id));
  else all = Object.values(data.projects).filter(everMember(req.user.id, null, memberIndex));
  // 契约修复：插件 projectList 暴露 status（状态筛选）与 q（关键词），此前后端完全不读这两个
  // 参数 → 筛选与搜索静默失效（实测 85 → 85）。补齐后与前端筛选口径一致。
  // 状态修复：项目上的状态字段是 statusKey（status.transition 写的是 project.statusKey，
  // 全后端没有任何一处写 project.status），此前直接比 p.status → 按状态筛选永远 0 条（实测 3 → 0）。
  // 兼容三种输入：statusKey（CREATED）、中文名（已创建）、英文名（Created）；另保留旧数据可能存在的 p.status。
  const qStatus = String(req.query.status || '').trim();
  if (qStatus) {
    const wantLower = qStatus.toLowerCase();
    const node = Object.values(data.statusNodes || {}).find(n =>
      String(n && n.key || '').toLowerCase() === wantLower ||
      String(n && n.cnName || '') === qStatus ||
      String(n && n.enName || '').toLowerCase() === wantLower);
    const want = (node && node.key) || qStatus;
    all = all.filter(p => {
      // 缺省口径必须与 status.transition 一致：project.statusKey || 'CREATED' ——
      // 新建单根本不写 statusKey，若这里按空串比，status=CREATED 会漏掉全部新建单（实测 2 → 0）。
      const cur = p.statusKey != null ? String(p.statusKey)
        : (p.status != null ? String(p.status) : 'CREATED');
      return cur === want || cur.toLowerCase() === wantLower;
    });
  }
  const qText = String(req.query.q || '').trim().toLowerCase();
  // name 是订单的主显示字段（建单只收 name + customerName），漏掉它 = 按订单名搜索永远 0 条。
  if (qText) all = all.filter(p => [p.name, p.title, p.no, p.orderNo, p.code, p.customerName, p.clientName,
    p.destination, p.origin, p.cargoName, p.remark, p.vessel, p.containerNo]
    .some(v => typeof v === 'string' && v.toLowerCase().includes(qText)));
  const list = all.filter(p => !p.deleted)
    .map(p => ({ ...p, roleInProject: getProjectRole(req.user.id, p.id, memberIndex) }));
  // 已删除项目 id 一并下发：否则「A 端删除、B 端仍显示」永远无法自愈
  const deletedIds = all.filter(p => p.deleted).map(p => p.id);
  res.json({ projects: list, deletedIds });
});

/* 批量进度：一次取回全部可见订单的「步骤 + 流程画像所需的运单字段」。
 *
 * 为什么要有这个端点，得说清楚，否则后来者会以为它只是个性能优化：
 * ① 此前订单列表要给 N 个订单各打 2 次接口（shipment + steps），100 单就是 200 次请求——
 *    页面越用越卡，而卡顿会逼着人去"少算一点"；
 * ② 工作台确实这么做了：只取前 20 单来算进度。于是首屏「进行中 / 已完成」统计的是前 20 单，
 *    订单一超过 20 单，首屏数字就开始撒谎（25 单全完成 → 显示"进行中 5、已完成 20"），
 *    还和订单管理页筛出来的条数对不上——同一套数据，两个页面两个答案。
 * ③ 流程分母受贸易条款影响（EXW 步少、DDP 步多），必须和订单详情同源。
 *    所以这里**只下发原始 steps 与画像所需的 5 个运单字段，分母仍由前端 buildFlowSteps 算**——
 *    在服务端复制一份流程算法，迟早会和前端走偏，那正是"口径不一致"的老病根（P9 v1.2 已踩过一次）。
 *
 * 注册位置必须在 /api/projects/:pid 之前：否则 'progress-bulk' 会被当成 :pid 吃掉，直接 404。 */
app.get('/api/projects/progress-bulk', authUser, notify.requireModule('orders'), (req, res) => {
  const vis = notify.visibleProjectIds(req.user, true);
  const stepBy = {};
  Object.values(data.steps || {}).forEach(s => {
    if (!s || s.deleted || !s.projectId) return;
    (stepBy[s.projectId] = stepBy[s.projectId] || []).push(s);
  });
  const byProject = {};
  Object.keys(stepBy).forEach(pid => {
    if (vis && !vis.has(pid)) return;
    const sh = data.shipments[pid] || {};
    byProject[pid] = {
      steps: stepBy[pid].sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0)),
      ship: {
        tradeTerm: sh.tradeTerm || '',
        needTruck: !!sh.needTruck,
        needCustoms: !!sh.needCustoms,
        needInsurance: !!sh.needInsurance,
        workflowProfile: sh.workflowProfile || null
      }
    };
  });
  res.json({ byProject });
});

app.get('/api/projects/:pid', authUser, notify.requireModule('orders'), (req, res) => {
  const p = data.projects[req.params.pid];
  if (!p || p.deleted || !notify.canAccessProject(req.user, p.id)) return res.status(404).json({ error: 'not found' });
  res.json({ project: p, roleInProject: getProjectRole(req.user.id, p.id) });
});

// 删除项目（软删除项目 + 其全部关联数据），并广播给成员
app.delete('/api/projects/:pid', authUser, notify.requireModule('orders'), (req, res) => {
  const pid = req.params.pid;
  const p = data.projects[pid];
  if (!p || p.deleted) return res.status(404).json({ error: 'not found' });
  const member = Object.values(data.members).find(m => m.projectId === pid && m.userId === req.user.id && !m.deleted);
  if (p.ownerId !== req.user.id && (!member || member.roleInProject !== 'OWNER')) {
    return res.status(403).json({ error: 'forbidden' });
  }
  // 软删除项目及其全部关联数据（步骤/干系人/报价/进度/机器人/运单/合同）
  // 【2026-10-31】级联的同时把「这次到底删了哪些」逐条收进批次，交给回收站——
  // 数据其实还在库里，但没有这份清单，恢复时就只能把订单壳子还回来，里面是空的。
  // collect() 刻意跳过**此前就已经是 deleted** 的记录：那属于更早那次删除，不该被这次带回来。
  const batch = [];
  const take = (coll, pred) => batch.push(...trash.collect(Object.values(data[coll] || {}).filter(pred), coll));
  take('members', m => m.projectId === pid);
  take('steps', s => s.projectId === pid);
  take('stakeholders', s => s.projectId === pid);
  take('quotes', q => q.projectId === pid);
  take('feed', f => f.projectId === pid);
  take('webhooks', w => w.projectId === pid);
  // 财务数据级联软删（opLogs 不随项目删除，保留审计痕迹）
  take('bills', b => b.projectId === pid);
  take('invoices', i => i.projectId === pid);
  take('writeOffs', w => w.projectId === pid);
  // shipments / contracts 以 pid 为主键，没有 id 字段，单独按 key 收
  batch.push(...trash.collectKeyed(data.shipments, pid, 'shipments'));
  batch.push(...trash.collectKeyed(data.contracts, pid, 'contracts'));
  p.deleted = true; p.updatedAt = Date.now();
  persist();
  // 登记必须在 persist 之后：回收站记录本身也是要落库的，且只在父记录真的删掉时才登记
  trash.mark('project', pid, req.user, { children: batch, projectId: pid });
  persist();
  broadcast(pid, { type: 'deleted', projectId: pid, at: Date.now() });
  res.json({ ok: true });
});

app.post('/api/projects/join', authUser, (req, res) => {
  const { code } = req.body || {};
  const p = Object.values(data.projects).find(p => isShareCodeLive(p) && p.shareCode === code);
  if (!p) return res.status(404).json({ error: 'invalid code' });
  if (isMember(req.user.id, p.id)) return res.json({ project: p, roleInProject: getProjectRole(req.user.id, p.id) });
  const mid = newId('mem');
  data.members[mid] = { id: mid, userId: req.user.id, projectId: p.id, roleInProject: 'CLIENT', joinedAt: Date.now(), deleted: false };
  persist();
  res.json({ project: p, roleInProject: 'CLIENT' });
});

// 分享码管理（2026-12-15）：换码立即让旧码失效并续期 90 天；吊销立即失效需手动换码恢复。
// 授权：项目可改者本人（canAccessProject 同口径），非持有者一律 404 防探测。
app.post('/api/projects/:pid/share/revoke', authUser, (req, res) => {
  const p = data.projects[req.params.pid];
  if (!p || p.deleted || !notify.canAccessProject(req.user, p.id)) return res.status(404).json({ error: 'not_found' });
  const now = Date.now();
  p.shareCodeRevokedAt = now;
  p.updatedAt = now;
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'project', id: req.params.pid, at: now });
  res.json({ ok: true, revoked: true, shareCode: p.shareCode });
});
app.post('/api/projects/:pid/share/renew', authUser, (req, res) => {
  const p = data.projects[req.params.pid];
  if (!p || p.deleted || !notify.canAccessProject(req.user, p.id)) return res.status(404).json({ error: 'not_found' });
  const now = Date.now();
  const days = Math.max(1, Math.min(365, Number((req.body || {}).days) || 90));
  p.shareCode = genShareCode();
  p.shareCodeExpiresAt = now + days * 24 * 3600 * 1000;
  p.shareCodeRevokedAt = 0;
  p.updatedAt = now;
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'project', id: req.params.pid, at: now });
  res.json({ ok: true, shareCode: p.shareCode, shareCodeExpiresAt: p.shareCodeExpiresAt });
});

// ================= 重复项目合并（修复历史脏数据） =================
// 现象：同一账号在多台设备上先后建了「同名 + 同客户」的项目，云端留下多条独立记录，
//      各端按 serverId 认领不同的那条 → 两端列表永久不一致。
// 策略：以最早创建的那条为准（createdAt 最小），把其余同组的成员/步骤/运单/合同/
//      干系人/报价/动态全部迁到保留项目，再软删被合并项目并广播，两端下次同步即收敛为一条。
app.post('/api/projects/merge-duplicates', authUser, notify.requireModule('orders'), (req, res) => {
  const now = Date.now();
  const seen = everMember(req.user.id);
  const groups = {};
  Object.values(data.projects)
    .filter(p => !p.deleted && seen(p))
    .forEach(p => {
      const k = projectKey(p.name, p.customerName);
      (groups[k] = groups[k] || []).push(p);
    });

  const merged = [];
  Object.values(groups).forEach(g => {
    if (g.length < 2) return;
    const keep = g.slice().sort((a, b) => a.createdAt - b.createdAt)[0];
    g.filter(p => p.id !== keep.id).forEach(dup => {
      // 成员：迁到保留项目，同一用户已有记录则丢弃重复
      Object.values(data.members).forEach(m => {
        if (m.projectId !== dup.id || m.deleted) return;
        const dupMem = Object.values(data.members).some(x =>
          x.projectId === keep.id && x.userId === m.userId && !x.deleted);
        if (dupMem) m.deleted = true;
        else m.projectId = keep.id;
      });
      // 步骤：按 stepIndex 去重，同一步骤保留 updatedAt 较新的一条
      Object.values(data.steps).forEach(s => {
        if (s.projectId !== dup.id || s.deleted) return;
        const twin = Object.values(data.steps).find(x =>
          x.projectId === keep.id && x.stepIndex === s.stepIndex && !x.deleted);
        if (twin) {
          if ((s.updatedAt || 0) > (twin.updatedAt || 0)) {
            Object.assign(twin, { status: s.status, note: s.note, generatedDoc: s.generatedDoc, updatedAt: s.updatedAt });
          }
          s.deleted = true;
        } else s.projectId = keep.id;
      });
      // 干系人 / 报价 / 动态 / 机器人
      Object.values(data.stakeholders).forEach(s => { if (s.projectId === dup.id) s.projectId = keep.id; });
      Object.values(data.quotes).forEach(q => { if (q.projectId === dup.id) q.projectId = keep.id; });
      Object.values(data.feed).forEach(f => { if (f.projectId === dup.id) f.projectId = keep.id; });
      Object.values(data.webhooks).forEach(w => { if (w.projectId === dup.id) w.projectId = keep.id; });
      // 财务数据迁移：bills / invoices / writeOffs 的 projectId 从 dup 改到 keep
      Object.values(data.bills || {}).forEach(b => { if (b.projectId === dup.id) b.projectId = keep.id; });
      Object.values(data.invoices || {}).forEach(i => { if (i.projectId === dup.id) i.projectId = keep.id; });
      Object.values(data.writeOffs || {}).forEach(w => { if (w.projectId === dup.id) w.projectId = keep.id; });
      // 运单 / 合同：保留项目没有才搬过来（已有则以保留项目的为准）
      if (data.shipments[dup.id]) {
        if (!data.shipments[keep.id]) { data.shipments[keep.id] = data.shipments[dup.id]; data.shipments[keep.id].projectId = keep.id; }
        delete data.shipments[dup.id];
      }
      if (data.contracts && data.contracts[dup.id]) {
        if (!data.contracts[keep.id]) { data.contracts[keep.id] = data.contracts[dup.id]; data.contracts[keep.id].projectId = keep.id; }
        delete data.contracts[dup.id];
      }
      dup.deleted = true;
      dup.updatedAt = now;
      merged.push({ from: dup.id, into: keep.id });
    });
  });

  if (merged.length) persist();
  merged.forEach(m => broadcast(m.into, { type: 'changed', projectId: m.into, at: now }));
  res.json({ ok: true, mergedCount: merged.length, merged });
});

app.post('/api/projects/:pid/invite', authUser, notify.requireModule('orders'), (req, res) => {
  const p = data.projects[req.params.pid];
  if (!p || p.deleted || getProjectRole(req.user.id, p.id) !== 'OWNER') return res.status(403).json({ error: 'forbidden' });
  const { phone } = req.body || {};
  const cu = auth.findUserByPhone(phone);
  if (!cu) return res.status(404).json({ error: 'user not found, share code instead' });
  if (isMember(cu.id, p.id)) return res.json({ ok: true, already: true });
  const mid = newId('mem');
  data.members[mid] = { id: mid, userId: cu.id, projectId: p.id, roleInProject: 'CLIENT', joinedAt: Date.now(), deleted: false };
  persist();
  res.json({ ok: true });
});

// ================= 干系人 =================
function projectGuard(req, res, pidArg) {
  const pid = pidArg || req.params.pid;
  const p = data.projects[pid];
  if (!p || p.deleted || !notify.canAccessProject(req.user, pid)) { res.status(403).json({ error: 'forbidden' }); return null; }
  return p;
}
app.get('/api/projects/:pid/stakeholders', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const list = Object.values(data.stakeholders).filter(s => s.projectId === req.params.pid && !s.deleted);
  res.json({ stakeholders: list });
});
app.post('/api/projects/:pid/stakeholders', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const { type, name, wechat, phone, note } = req.body || {};
  const now = Date.now();
  const id = newId('shk');
  const sh = { id, projectId: req.params.pid, type: type || 'OTHER', name: name || '', wechat: wechat || '', phone: phone || '', note: note || '', updatedAt: now, deleted: false };
  data.stakeholders[id] = sh;
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'stakeholder', id, at: now });
  res.json({ stakeholder: sh });
});
app.put('/api/projects/:pid/stakeholders/:sid', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const sh = data.stakeholders[req.params.sid];
  if (!sh || sh.projectId !== req.params.pid) return res.status(404).json({ error: 'not found' });
  const { type, name, wechat, phone, note } = req.body || {};
  if (type !== undefined) sh.type = type;
  if (name !== undefined) sh.name = name;
  if (wechat !== undefined) sh.wechat = wechat;
  if (phone !== undefined) sh.phone = phone;
  if (note !== undefined) sh.note = note;
  sh.updatedAt = Date.now();
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'stakeholder', id: sh.id, at: sh.updatedAt });
  res.json({ stakeholder: sh });
});
app.delete('/api/projects/:pid/stakeholders/:sid', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const sh = data.stakeholders[req.params.sid];
  if (!sh) return res.status(404).json({ error: 'not found' });
  sh.deleted = true; sh.updatedAt = Date.now();
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'stakeholder', id: sh.id, at: sh.updatedAt });
  res.json({ ok: true });
});

// ================= 运单（接单）=================
// 保险险种枚举（与 portal-routes.js 同口径，AJ-3）：FPA/WPA/AR/NONE；空值或非法值一律归一 FPA。
// 这里复制而非 require 门户路由：避免 route 模块互相依赖；两处必须保持同一套权威值。
const INSURANCE_TYPES = ['FPA', 'WPA', 'AR', 'NONE'];
function normalizeInsuranceType(v) {
  const key = String(v == null ? '' : v).toUpperCase().trim();
  return INSURANCE_TYPES.indexOf(key) >= 0 ? key : 'FPA';
}
app.get('/api/projects/:pid/shipment', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  res.json({ shipment: data.shipments[req.params.pid] || null });
});
app.put('/api/projects/:pid/shipment', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const pid = req.params.pid;
  const prev = data.shipments[pid] || { projectId: pid, updatedAt: 0, deleted: false };
  // 白名单说明：前端 drawShip 已渲染「船名 / 航次 / 提单号」等字段，但旧白名单未收录，
  // 导致这些值提交后被静默丢弃（填了不保存）。本次补齐订舱关键字段——
  // 船名航次 + 提单号是所有外部查询（港航纵横 / 船讯网 / DCSA Track&Trace）的主键，
  // 缺它们等于无法做任何外部状态对接；截单/截关/开船三条红线则是港口硬时间轴的锚点。
  const fields = ['cargoNameCn','cargoNameEn','cargoType','grossWeight','volume','packages','quantity','origin','destCountry','destPort','tradeTerm','goodsReadyDate','expectedSailing','containerMode','containerType','needCustoms','needTruck','needInsurance','consigneeInfo','specialReq','cargoValue','clientAnswersJson','shipperName','shipperPhone','shipperAddr','consigneeName','consigneeAddr','consigneePhone',
    // ↓ Agent 时代补：订舱主键 + 港口硬时间轴锚点
    'vesselName','vesselVoyage','soNo','blNo',
    'cutOffSi','cutOffCy','cyOpen','etd','atd','eta','ata',
    'customsReleaseAt','customsRelease2At','gateInAt','vgmWeight','vgmSubmittedAt',
    // ↓ AJ-3：后台「保险类别」下拉（admin/index.html data-k=insuranceType）此前不在白名单，
    //   管理员选择被静默丢弃；与门户端同口径归一后落库。
    'insuranceType',
    // ↓ v2.2 数据层补齐（§5.2 / §9.0）：截关时间 + 箱量，原为"无落点"阻塞项，现已可写；
    //   按 §5.2 其变更应另登记 CHANGE 事件留痕，本端点负责落库，事件留痕为后续增量（见规格 §7.2）
    'closingTime','containerQty'];
  // 防御纵深：运单数值字段（毛重/体积/件数/数量/货值/箱量/VGM）若只靠前端拦截，
  // 任何 API 客户端/集成仍可写入 "abc" 之类的脏值，下游报表/箱型推荐/报价会算崩。
  // 规则与前端 saveShip 一致：空串/null/undefined 允许（视为清除），其余必须有限且 ≥ 0。
  const NUM_SHIP_FIELDS = new Set(['grossWeight', 'volume', 'packages', 'quantity', 'cargoValue', 'containerQty', 'vgmWeight']);
  const next = { ...prev, projectId: pid };
  for (const f of fields) {
    if (req.body[f] === undefined) continue;
    if (f === 'insuranceType') { next[f] = normalizeInsuranceType(req.body[f]); continue; }
    if (NUM_SHIP_FIELDS.has(f)) {
      const v = req.body[f];
      if (v === '' || v === null) { next[f] = ''; continue; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(422).json({ error: 'invalid_number', field: f, message: '字段 ' + f + ' 必须是非负数字（收到 ' + JSON.stringify(v) + '）' });
      }
      next[f] = n;
    } else {
      next[f] = req.body[f];
    }
  }
  next.updatedAt = Date.now();
  data.shipments[pid] = next;
  persist();
  broadcast(pid, { type: 'changed', projectId: pid, entity: 'shipment', id: pid, at: next.updatedAt });
  notifyWebhooks(pid, `【接单信息更新】${next.cargoNameCn || ''} ${next.origin || ''}→${next.destPort || ''}`);
  res.json({ shipment: next });
});

// ================= 流程步骤 =================
app.get('/api/projects/:pid/steps', authUser, notify.requireModule('orders'), (req, res) => {
  if (!projectGuard(req, res)) return;
  const list = Object.values(data.steps).filter(s => s.projectId === req.params.pid && !s.deleted).sort((a, b) => a.stepIndex - b.stepIndex);
  res.json({ steps: list });
});
app.put('/api/projects/:pid/steps/:idx', authUser, notify.requireModule('orders'), (req, res) => {
  if (!projectGuard(req, res)) return;
  const pid = req.params.pid, idx = parseInt(req.params.idx, 10);
  const step = Object.values(data.steps).find(s => s.projectId === pid && s.stepIndex === idx && !s.deleted);
  if (!step) return res.status(404).json({ error: 'step not found' });
  if (req.body.status !== undefined) step.status = req.body.status;
  if (req.body.note !== undefined) step.note = req.body.note;
  if (req.body.generatedDoc !== undefined) step.generatedDoc = req.body.generatedDoc;
  // 步骤结构化回填数据（订舱记录/HS编码/派单回传等），供网页端步骤操作面板存取
  if (req.body.fields !== undefined) step.fieldsJson = JSON.stringify(req.body.fields);
  // 改进6：订舱步骤的硬性时间字段（截关/截VGM/开船/船名航次）回流到运单，
  // 让「港口硬时间轴守卫」能据此做截关/甩柜预警。字段名按运单口径归一：
  //   cutOff → cutOffCy（截关红线）； vgmCut → vgmSubmittedAt（VGM 申报日）。
  if (req.body.fields !== undefined && step.key === 'booking') {
    const f = req.body.fields || {};
    if (!data.shipments[pid]) data.shipments[pid] = { projectId: pid, updatedAt: Date.now() };
    const sh = data.shipments[pid];
    if (f.carrier) sh.carrier = f.carrier;
    if (f.vessel) sh.vessel = f.vessel;
    if (f.voyage) sh.voyage = f.voyage;
    if (f.etd) sh.etd = f.etd;
    if (f.cutOff !== undefined) sh.cutOffCy = f.cutOff || '';
    if (f.vgmCut !== undefined) sh.vgmCut = f.vgmCut || ''; // 截VGM 是截止时间，勿混为已申报时间
    sh.updatedAt = Date.now();
  }
  // 改进6 延伸：报关/装箱/运抵步骤的进度时间也回流运单，否则「先一放→后进港」顺序校验永远无数据
  if (req.body.fields !== undefined && (step.key === 'customs' || step.key === 'pickup_load' || step.key === 'arrive')) {
    const f = req.body.fields || {};
    if (!data.shipments[pid]) data.shipments[pid] = { projectId: pid, updatedAt: Date.now() };
    const sh = data.shipments[pid];
    if (step.key === 'customs') {
      if (f.release1At) sh.customsReleaseAt = f.release1At;
      if (f.release2At) sh.customsRelease2At = f.release2At;
    } else if (step.key === 'pickup_load') {
      if (f.gateInAt) sh.gateInAt = f.gateInAt;
      if (f.loadedAt) sh.loadedAt = f.loadedAt;
    } else if (step.key === 'arrive') {
      if (f.gateInAt) sh.gateInAt = f.gateInAt;
      if (f.arriveAt) sh.arriveAt = f.arriveAt;
    }
    sh.updatedAt = Date.now();
  }
  step.updatedAt = Date.now();
  persist();
  broadcast(pid, { type: 'changed', projectId: pid, entity: 'step', id: step.id, at: step.updatedAt });
  notifyWebhooks(pid, `【${step.title}】状态：${step.status}${step.note ? '\n' + step.note : ''}`);
  res.json({ step });
});

function quoteInputNumber(v, label, opts) {
  const o = opts || {};
  const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  if (empty) {
    if (o.allowEmpty) return '';
    const e = new Error(label + '不能为空。'); e.status = 422; e.code = 'invalid_quote_number'; e.extra = { field: o.field, received: v }; throw e;
  }
  if ((typeof v !== 'number' && typeof v !== 'string') || typeof v === 'boolean') {
    const e = new Error(label + '必须是数字，不能传数组、布尔值或对象。'); e.status = 422; e.code = 'invalid_quote_number'; e.extra = { field: o.field, received: v }; throw e;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || (o.min !== undefined && n < o.min)) {
    const e = new Error(label + '不是有效数字' + (o.min !== undefined ? '，且不能小于 ' + o.min : '') + '（收到 ' + JSON.stringify(v) + '）。');
    e.status = 422; e.code = 'invalid_quote_number'; e.extra = { field: o.field, received: v }; throw e;
  }
  return n;
}
function quoteRouteFail(res, e) {
  const status = (e && e.status) || 500;
  const body = { error: (e && e.code) || 'internal_error' };
  if (status < 500 && e && e.message) body.message = e.message;
  if (e && e.extra) body.extra = e.extra;
  res.status(status).json(body);
}

// ================= 报价 + 实时运价（②）=================
app.get('/api/projects/:pid/quotes', authUser, notify.requireModule('orders'), (req, res) => {
  if (!projectGuard(req, res)) return;
  // 附带「这条报价开过哪张账单」：billedBillId 一直存在库里，但从没下发过前端，
  // 于是报价标签上完全看不出哪些行已经开过单 —— 用户要么重复点「生成账单」，
  // 要么在开单后改了报价金额，以为账单会跟着变，实际账单是快照、纹丝不动。
  const list = Object.values(data.quotes).filter(q => q.projectId === req.params.pid && !q.deleted)
    .map(q => {
      const b = q.billedBillId ? data.bills[q.billedBillId] : null;
      return Object.assign({}, q, {
        billedBillNo: (b && !b.deleted) ? (b.billNo || b.id) : '',
        billedBillDeleted: !!(b && b.deleted)
      });
    });
  res.json({ quotes: list });
});
app.put('/api/projects/:pid/quotes/:qid', authUser, notify.requireModule('orders'), (req, res) => {
  if (!projectGuard(req, res)) return;
  const q = data.quotes[req.params.qid];
  if (!q || q.projectId !== req.params.pid) return res.status(404).json({ error: 'not found' });
  try {
    const b = req.body || {};
    // 先完整校验到 next，再一次性写回；不能改到一半才发现 max/min 冲突，留下半条脏报价。
    const next = Object.assign({}, q);
    if (b.amount !== undefined) next.amount = quoteInputNumber(b.amount, '金额 amount', { field: 'amount' });
    if (b.basisUrl !== undefined) next.basisUrl = b.basisUrl;
    if (b.note !== undefined) next.note = b.note;
    if (b.label !== undefined) next.label = String(b.label || '').trim();
    if (b.containerType !== undefined) next.containerType = String(b.containerType || '');
    if (b.unitPrice !== undefined) next.unitPrice = quoteInputNumber(b.unitPrice, '单价 unitPrice', { field: 'unitPrice', allowEmpty: true });
    if (b.ratioPct !== undefined) next.ratioPct = quoteInputNumber(b.ratioPct, '比例 ratioPct', { field: 'ratioPct', allowEmpty: true, min: 0 });
    if (b.minAmount !== undefined) next.minAmount = quoteInputNumber(b.minAmount, '最低金额 minAmount', { field: 'minAmount', allowEmpty: true });
    if (b.maxAmount !== undefined) next.maxAmount = quoteInputNumber(b.maxAmount, '最高金额 maxAmount', { field: 'maxAmount', allowEmpty: true });
    if (b.currency !== undefined) {
      const cur = String(b.currency || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur)) {
        const e = new Error('币种 currency 须填 3 位代码，如 CNY、USD、EUR。'); e.status = 422; e.code = 'invalid_currency'; e.extra = { field: 'currency', received: b.currency }; throw e;
      }
      next.currency = cur;
    }
    if (b.serviceKind !== undefined) next.serviceKind = String(b.serviceKind || '');
    // 蓝海 B2 · EU ETS 碳费测算（§3.5 加法字段）：允许携带 null 清除；不改动任何既有字段/计算
    if (b.carbonFee !== undefined) next.carbonFee = b.carbonFee;

    const baseAmount = quoteInputNumber(next.amount, '历史金额 amount', { field: 'amount' });
    const unitPrice = next.unitPrice !== undefined && next.unitPrice !== ''
      ? quoteInputNumber(next.unitPrice, '单价 unitPrice', { field: 'unitPrice' }) : baseAmount;
    const ratioPct = next.ratioPct !== undefined && next.ratioPct !== ''
      ? quoteInputNumber(next.ratioPct, '比例 ratioPct', { field: 'ratioPct', min: 0 }) : 100;
    const minA = next.minAmount !== undefined && next.minAmount !== ''
      ? quoteInputNumber(next.minAmount, '最低金额 minAmount', { field: 'minAmount' }) : null;
    const maxA = next.maxAmount !== undefined && next.maxAmount !== ''
      ? quoteInputNumber(next.maxAmount, '最高金额 maxAmount', { field: 'maxAmount' }) : null;
    if (minA !== null && maxA !== null && minA > maxA) {
      const e = new Error('最低金额不能大于最高金额（当前最低 ' + minA + '，最高 ' + maxA + '）。');
      e.status = 422; e.code = 'invalid_quote_range'; e.extra = { minAmount: minA, maxAmount: maxA }; throw e;
    }
    let billing = Math.round(unitPrice * ratioPct / 100 * 100) / 100;
    if (!Number.isFinite(billing)) {
      const e = new Error('计费金额无法计算，请检查单价和比例。'); e.status = 422; e.code = 'invalid_quote_number'; throw e;
    }
    if (minA !== null && billing < minA) billing = minA;
    if (maxA !== null && billing > maxA) billing = maxA;
    next.billingAmount = billing;
    // amount 是老页面、客户门户、财务和导出的兼容字段；必须与最终计费额一致，不能一单两价。
    next.amount = billing;
    Object.assign(q, next);

    // 双向联动（反向）：订单侧最终计费额回写询价明细，保证两处报价一致。
    if (q.sourceInquiryId && q.sourceInquiryItemId) {
      const _inq = data.inquiries[q.sourceInquiryId];
      if (_inq && !_inq.deleted) {
        const _it = (Array.isArray(_inq.quoteItems) ? _inq.quoteItems : []).find(x => x && x.id === q.sourceInquiryItemId);
        if (_it) {
          const rawQty = Number(_it.qty);
          const _qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;
          _it.qty = _qty;
          _it.price = Math.round((billing / _qty) * 100) / 100;
          if (b.label !== undefined) _it.label = q.label || _it.label;
          if (b.currency !== undefined) _it.currency = q.currency || _it.currency;
          if (b.note !== undefined) _it.note = (q.note !== undefined && q.note !== null) ? q.note : _it.note;
          _inq.updatedAt = Date.now();
        }
      }
    }
    q.updatedAt = Date.now();
    persist();
    broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'quote', id: q.id, at: q.updatedAt });
    res.json({ quote: q });
  } catch (e) { quoteRouteFail(res, e); }
});
// 生成报价（调用 PriceProvider，写入 quotes）
// 2026-12-15：核心逻辑抽到 quote-gen.js（供 ai-ops 自动报价共用同一口径、避免两套算法漂移）。
// 本端点保持人工语义不变：有关联询价 → 以询价为准同步；无询价 → 按运单字段算并覆盖式重建。
// ai-ops 自动档走 generateQuoteForProject(pid, { onlyEmpty: true })，零报价时才生成、绝不覆盖人改过的报价。
app.post('/api/projects/:pid/quotes/generate', authUser, notify.requireModule('orders'), wrapAsync(async (req, res) => {
  if (!projectGuard(req, res)) return;
  const pid = req.params.pid;
  if (!data.shipments[pid]) return res.status(400).json({ error: 'no shipment, fill intake first' });
  const r = await quoteGen.generateQuoteForProject(pid, {});
  res.json({ items: r.items, provider: r.provider, inquiry: r.inquiry, skipped: r.skipped === true, reason: r.reason || undefined });
}));
// 实时算价预览（不落库），直接对接 PriceProvider
app.get('/api/prices', authUser, notify.requireModule('prices'), wrapAsync(async (req, res) => {
  const pid = req.query.pid;
  // 无 pid（运价管理页全局查看）：返回后台定价规则清单，避免旧行为「静默return」导致请求永久挂起
  if (!pid) {
    price.ensureRules();
    return res.json({ prices: Object.values(data.priceRules) });
  }
  if (!projectGuard(req, res, pid)) return;
  const s = data.shipments[pid];
  if (!s) return res.status(400).json({ error: 'no shipment' });
  const provider = await price.getProviderRates(s);
  const items = price.computeQuote(s, provider);
  res.json({ provider: provider.source, items, generatedAt: Date.now() });
}));

// ================= 定价规则（后台可改）=================
app.get('/api/price-rules', authUser, notify.requireModule('prices'), (req, res) => {
  price.ensureRules();
  res.json({ rules: Object.values(data.priceRules) });
});
// ③ 费用字典升级：PUT 补 adminOnly（原仅 authUser，任意登录用户可改全局定价规则=缺陷，见规格卡 §3.2）
//    入参经 price.sanitizeRulePatch 清洗（白名单币种 + 税率钳 0–100），支持 code/nameEn/currency/taxRate/taxable/serviceType/abnormalType
app.put('/api/price-rules/:key', authUser, notify.requireModule('prices'), adminOnly, (req, res) => {
  const r = data.priceRules[req.params.key];
  if (!r) return res.status(404).json({ error: 'not found' });
  try {
    Object.assign(r, price.sanitizeRulePatch(req.body || {}));
    persist();
    res.json({ rule: r });
  } catch (e) {
    return res.status(400).json({ error: (e && e.code) || 'bad_request' });
  }
});

// ================= 进度 feed + 企业微信 webhook =================
app.get('/api/projects/:pid/feed', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const list = Object.values(data.feed).filter(f => f.projectId === req.params.pid).sort((a, b) => a.createdAt - b.createdAt);
  res.json({ feed: list });
});
app.post('/api/projects/:pid/feed', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const { stepIndex, text } = req.body || {};
  const id = newId('fdd');
  const f = { id, projectId: req.params.pid, stepIndex: stepIndex ?? -1, text: text || '', role: req.user.role, createdAt: Date.now() };
  data.feed[id] = f;
  persist();
  broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'feed', id, at: f.createdAt });
  notifyWebhooks(req.params.pid, `【进度】${text || ''}`);
  res.json({ feed: f });
});
app.get('/api/projects/:pid/webhooks', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  res.json({ webhooks: Object.values(data.webhooks).filter(w => w.projectId === req.params.pid && !w.deleted) });
});
app.post('/api/projects/:pid/webhooks', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const { url, targetType } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });
  const id = newId('whk');
  const w = { id, projectId: req.params.pid, url, targetType: targetType || 'ALL', createdAt: Date.now(), deleted: false };
  data.webhooks[id] = w;
  persist();
  res.json({ webhook: w });
});
app.delete('/api/projects/:pid/webhooks/:wid', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const w = data.webhooks[req.params.wid];
  if (!w) return res.status(404).json({ error: 'not found' });
  w.deleted = true;
  persist();
  res.json({ ok: true });
});

// ================= 通讯录（云端，多设备互通）=================
// contacts 由「客户/车队/报关行在门户回填联系方式」自动创建，也可货代手动维护。
app.get('/api/contacts', authUser, notify.requireModule('customers'), (req, res) => {
  const list = Object.values(data.contacts || {})
    .filter(c => !c.deleted && c.ownerId === req.user.id)
    .sort((a, b) => (a.category + a.name).localeCompare(b.category + b.name));
  res.json({ contacts: list });
});

// 新增或更新（按 id 命中则更新；同名+同电话视为同一人，避免重复建档）
app.post('/api/contacts', authUser, notify.requireModule('customers'), (req, res) => {
  const b = req.body || {};
  if (!b.name && !b.company) return res.status(400).json({ error: 'name required' });
  data.contacts = data.contacts || {};
  const now = Date.now();
  let cur = null;
  // 2026-12-14 P0 修复：按 id 命中必须校验归属。
  // 原实现 `if (b.id) cur = data.contacts[b.id]` 不看 ownerId —— 任意登录用户 POST 他人
  // contact id 即可改写（并把 deleted 记录复活），响应体还回吐对方姓名/手机/微信/地址等 PII。
  // 同文件的 GET / DELETE 都已按 ownerId 支口，这里补齐同一口径：非本人记录一律不命中，
  // 走下面的「同名同号」匹配或新建，绝不触碰别人的行。
  if (b.id) {
    const byId = data.contacts[b.id];
    if (byId && byId.ownerId === req.user.id) cur = byId;
  }
  if (!cur) {
    cur = Object.values(data.contacts).find(c =>
      !c.deleted && c.ownerId === req.user.id &&
      String(c.name || '') === String(b.name || '') &&
      String(c.phone || '') === String(b.phone || ''));
  }
  if (!cur) {
    cur = { id: newId('ct'), ownerId: req.user.id, createdAt: now };
    data.contacts[cur.id] = cur;
  }
  ['category', 'name', 'company', 'phone', 'wechat', 'address', 'note', 'projectId'].forEach(k => {
    if (b[k] !== undefined) cur[k] = b[k];
  });
  cur.updatedAt = now;
  cur.deleted = false;
  persist();
  res.json({ ok: true, contact: cur });
});

// 删除（软删除）
app.delete('/api/contacts/:id', authUser, notify.requireModule('customers'), (req, res) => {
  const c = (data.contacts || {})[req.params.id];
  if (!c || c.ownerId !== req.user.id) return res.status(404).json({ error: 'not found' });
  c.deleted = true;
  c.updatedAt = Date.now();
  persist();
  res.json({ ok: true });
});

// ================= 增量同步 =================
app.get('/api/projects/:pid/sync', authUser, (req, res) => {
  if (!projectGuard(req, res)) return;
  const pid = req.params.pid;
  const since = parseInt(req.query.since || '0', 10);
  const shipment = data.shipments[pid] && !data.shipments[pid].deleted && data.shipments[pid].updatedAt > since ? data.shipments[pid] : null;
  const steps = Object.values(data.steps).filter(s => s.projectId === pid && s.updatedAt > since && !s.deleted);
  const stakeholders = Object.values(data.stakeholders).filter(s => s.projectId === pid && s.updatedAt > since && !s.deleted);
  const quotes = Object.values(data.quotes).filter(q => q.projectId === pid && q.updatedAt > since && !q.deleted);
  const feed = Object.values(data.feed).filter(f => f.projectId === pid && f.createdAt > since);
  res.json({ shipment, steps, stakeholders, quotes, feed, now: Date.now() });
});

// ================= 健康 =================
// 注意：GET / 已由 routes-agent.js 接管为「对外落地页」（服务端渲染，便于检索与 AI 引用）。
// 健康探针改到 /healthz，避免与站点根路径冲突。
app.get('/healthz', (req, res) => res.json({ ok: true, service: 'forwarder-backend', ts: Date.now() }));

// 就绪探针：/healthz 只回答「进程活着」，/ready 回答「能不能收流量」，并把 P0 Agent 地基的
// 启用状态一并暴露，供部署脚本决定要不要拉起独立的 agent-worker 进程。绝不返回凭据值本身。
app.get('/ready', (req, res) => {
  const agentEnabled = !!process.env.AGENT_INTERNAL_TOKEN;
  res.json({
    ready: true,
    service: 'cyt-forwarder',
    ts: Date.now(),
    storeLoaded: !!(data && typeof data === 'object'),
    agent: {
      enabled: agentEnabled,
      worker: 'separate-process',
      workerOnline: (() => {
        const wks = (data && data.agentWorkers && typeof data.agentWorkers === 'object') ? Object.values(data.agentWorkers) : [];
        const nowMs = Date.now();
        return wks.filter(w => w && (nowMs - (w.lastSeenAt || 0)) < 60000).length;
      })(),
      lastWorkerSeenAt: (() => {
        const wks = (data && data.agentWorkers && typeof data.agentWorkers === 'object') ? Object.values(data.agentWorkers) : [];
        return wks.reduce((m, w) => Math.max(m, (w && w.lastSeenAt) || 0), 0);
      })(),
      note: agentEnabled
        ? 'worker 需作为独立进程启动，见 backend/agent-worker.js'
        : 'AGENT_INTERNAL_TOKEN 未配置：内部 Agent 端点返回 503，主服务功能不受影响'
    },
    // 短信通道诊断：只回是否就绪 + 签名（签名本身是公开信息，会印在短信里），
    // 密钥一律不回。用于排查「改了 .env 但发的还是旧签名」这类环境变量优先级问题。
    sms: {
      mode: integrations.smsMode(),
      sign: String(process.env.TENCENT_SMS_SIGN || ''),
      signLen: String(process.env.TENCENT_SMS_SIGN || '').length,
      sdkAppId: String(process.env.TENCENT_SMS_SDK_APP_ID || ''),
      templateId: String(process.env.TENCENT_SMS_TEMPLATE_ID || ''),
      // 五项是否齐全（只报缺哪几项的变量名，不回值）
      missing: (() => {
        const need = ['TENCENT_SMS_SECRET_ID','TENCENT_SMS_SECRET_KEY','TENCENT_SMS_SDK_APP_ID','TENCENT_SMS_SIGN','TENCENT_SMS_TEMPLATE_ID'];
        return need.filter(k => !String(process.env[k] || '').trim());
      })()
    }
  });
});

// ================= WebSocket 实时通道 =================
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/api/ws' });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');
  const payload = auth.verifyToken(token);
  if (!payload) { ws.close(); return; }
  const user = data.users[payload.uid];
  if (!user || user.deleted) { ws.close(); return; }
  if (!clients.has(user.id)) clients.set(user.id, new Set());
  clients.get(user.id).add(ws);
  ws.on('close', () => {
    const set = clients.get(user.id);
    if (set) { set.delete(ws); if (set.size === 0) clients.delete(user.id); }
  });
  ws.send(JSON.stringify({ type: 'hello', userId: user.id }));
});

// 单实例写锁：只在真正启动服务时获取（模块加载时不加锁，避免 require('store') 的纯函数测试误伤）。
// 与 DATA_FILE 一一对应，两进程共用同一份数据会互相全量覆盖，必须拒绝第二个实例。
// 测试专用豁免：部分回归会故意用同一 DATA_FILE 连续起停多个服务验证重启持久化，
// 这类测试显式设 YSF_DISABLE_INSTANCE_LOCK=1；生产环境不应设置该变量。
if (process.env.YSF_DISABLE_INSTANCE_LOCK !== '1') acquireSingleInstanceLock();

// 生产环境启动守卫：JWT_SECRET 仍是公开缺省值时拒绝启动。
// 说明：未配置密钥时已在启动时自动生成并持久化到 backend/.jwtsecret（见上方 resolveSecrets），
// 故「忘配」不再致命；但若显式把公开缺省值用于生产，等于任何人可伪造任意用户 token，必须拒绝。
if (process.env.NODE_ENV === 'production' && process.env.JWT_SECRET === 'dev-secret-change-in-prod') {
  console.error('[FATAL] NODE_ENV=production 但 JWT_SECRET 仍是公开缺省值，服务拒绝启动。');
  console.error('[FATAL] 请设置环境变量 JWT_SECRET 为 32 字节以上随机串：');
  console.error('[FATAL]   node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

// 首次启动种子：默认管理员（演示用）。
// 生产环境（NODE_ENV=production）不自动创建弱口令管理员——防止「data.json 损坏 → 静默空库 →
// 自动重建 admin123」的串联风险；确需种子账号时显式设置 ALLOW_SEED_ADMIN=1。
function seedAdmin() {
  if (Object.keys(data.users).length === 0) {
    if (process.env.NODE_ENV !== 'production' || process.env.ALLOW_SEED_ADMIN === '1') {
      auth.createUser({ phone: '13800000000', name: '辰运通管理员', password: 'admin123', role: 'ADMIN' });
      console.log('[seed] 已创建演示管理员 13800000000 / admin123（请立即修改密码）');
    } else {
      console.error('[FATAL] data.users 为空且 NODE_ENV=production：已跳过自动创建管理员。');
      console.error('[FATAL] 请从 data.json.bak 恢复数据，或设置 ALLOW_SEED_ADMIN=1 显式允许种子账号。');
    }
  }
  price.ensureRules();
  numbering.ensureNumbering();
  status.ensureStatusNodes();
  notify.ensureTemplates();
  integrations.ensureIntegrations();
}

seedAdmin();
const onListening = () => {
  console.log(`辰运通货代后端已启动: http://localhost:${PORT}`);
  console.log(`WebSocket: ws://localhost:${PORT}/api/ws?token=<JWT>`);
  if (process.env.FREIGHT_API_URL && process.env.FREIGHT_API_KEY) {
    console.log('[price] 已启用外部实时运价 API');
  } else {
    console.log('[price] 未配置 FREIGHT_API_URL/KEY，运价使用后台定价规则(manual)');
  }
};
if (HOST) server.listen(PORT, HOST, onListening); else server.listen(PORT, onListening);
server.on('error', (e) => {
  // 端口被占用（EADDRINUSE）时给出明确退出码，插件据此顺延端口重试；
  // 其他错误（EACCES 等）同样打日志退出，避免静默挂着不监听。
  console.error('[FATAL] 监听失败 ' + PORT + (HOST ? '@' + HOST : '') + '：' + (e && e.message));
  process.exit(1);
});

// ================= 优雅关闭（P0 地基 G5）=================
// nssm / 容器 / 测试都会发 SIGTERM。若直接退出，WebSocket 长连接会让 server.close() 一直挂住，
// 最终被 SIGKILL 强杀、正在写的响应被截断。这里先终止 WS，再关 HTTP，10 秒兜底强退。
// 注意：不做 persist()——store 是同步写，此刻没有待落盘数据，重复写反而有覆盖风险。
let shuttingDown = false;
async function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[shutdown] 收到 ' + sig + '，开始优雅关闭');
  const force = setTimeout(() => {
    console.warn('[shutdown] 关闭超时，强制退出');
    process.exit(0);
  }, 10000);
  // P1-2（Agent）：先停执行器自动 tick（清待触发定时器、阻止新 tick），再尽量 await
  // 在途 runOnce 收尾（≤8s），避免 SIGKILL 截断正在投递的对外 HTTP 请求。
  try {
    const ex = require('./agent-executor');
    if (ex && typeof ex.stop === 'function') ex.stop();
    if (ex && typeof ex.drain === 'function') {
      const p = ex.drain();
      if (p && typeof p.then === 'function') {
        await Promise.race([p, new Promise(res => setTimeout(res, 8000))]);
      }
    }
  } catch (e) { /* 执行器未装配也不影响关闭主流程 */ }
  try { wss.clients.forEach(ws => { try { ws.terminate(); } catch (e) { /* 单个连接失败不影响整体 */ } }); } catch (e) {}
  try { wss.close(() => {}); } catch (e) {}
  // SSE 长连接不在 wss 覆盖范围，必须显式 end，否则 server.close() 会被挂到 force 超时
  try { if (global.__portalSseClose) global.__portalSseClose(); } catch (e) { /* ignore */ }
  try {
    server.close(() => {
      clearTimeout(force);
      console.log('[shutdown] 已关闭，退出');
      process.exit(0);
    });
  } catch (e) {
    clearTimeout(force);
    process.exit(0);
  }
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// 合同/项目编辑路由（独立模块注入）
require("./contract-routes")(app);

// 客户端免注册协作门户 + 广播暴露（新增，不改动原有逻辑）
try { global.__broadcast = broadcast; } catch (e) { console.warn("[routes] broadcast 未暴露:", e.message); }
require("./portal-routes")(app, require("path").join(__dirname, "public"));

// 用户手册：同源读取，保证站内手册与权威底稿「永不脱节」。
// 解析顺序：① ../docs/user-manual.md（本地开发的权威底稿，改底稿即生效）；
//           ② ./public/user-manual.md（随部署包分发的快照副本，云端容器无 docs/ 目录）。
// 背景：2026-10-23 用户反馈「云端手册打不开」——根因是 docs/ 不在部署白名单，
// 容器内 404 manual_not_found；改为 public/ 内副本后 pack.py/Dockerfile 均已覆盖。
const MANUAL_MD_CANDIDATES = [
  path.join(__dirname, '..', 'docs', 'user-manual.md'),
  path.join(__dirname, 'public', 'user-manual.md')
];
function readManualMd(cb) {
  const tryNext = (i) => {
    if (i >= MANUAL_MD_CANDIDATES.length) return cb(new Error('manual_not_found'));
    fs.readFile(MANUAL_MD_CANDIDATES[i], 'utf8', (err, txt) => (err ? tryNext(i + 1) : cb(null, txt, i)));
  };
  tryNext(0);
}
app.get('/api/manual', authUser, (req, res) => {
  readManualMd((err, txt) => {
    if (err) return res.status(404).json({ error: 'manual_not_found' });
    res.json({ md: txt });
  });
});

// 第一期新增路由（编号/状态机/通知 + 财务闭环 + 系统管理），注入式注册
require("./routes-numbering")(app);
const financeRoutes = require("./routes-finance"); financeRoutes(app);
require("./routes-system")(app);

// 汇率每日自动更新（2026-10-23 用户要求：市场数据自动更新，无需逐条手工设置）：
// 启动 30s 后跑一次（冷启动补数）+ 每 24h 刷新。取价走集成层 fx 适配器
// （real 模式用「集成中心」配置的 endpoint，否则演示数据）；手工录入的汇率优先，不被覆盖。
// 关闭：FX_AUTO_REFRESH=off。定时器 unref，避免额外持有事件循环。
if (String(process.env.FX_AUTO_REFRESH || '').toLowerCase() !== 'off') {
  const fxTick = (trigger) => financeRoutes.autoRefreshExchangeRates(null).then(r => {
    console.log('[fx] 汇率自动更新(' + trigger + ')：新增 ' + r.created.length + ' / 更新 ' + r.updated.length
      + ' / 跳过(手工优先) ' + r.skipped.join(',') + '｜来源 ' + r.source + (r.degraded ? '(降级)' : ''));
  }).catch(e => console.warn('[fx] 汇率自动更新失败：', e.message));
  setTimeout(() => fxTick('启动'), 30000).unref();
  setInterval(() => fxTick('每日'), 24 * 3600 * 1000).unref();
}

// 第二期新增路由（集成适配层 + 往来单位主数据 + 订单批量操作），注入式注册
require("./routes-integration")(app);

// 第三期新增路由（数据服务与可视化），注入式注册
require("./routes-stats")(app);
require("./routes-report")(app);
require("./routes-openapi")(app);
require("./routes-documents")(app); // P1 单证中心
require("./routes-claims")(app); // P2 异常理赔
require("./routes-masters")(app); // P2 海外代理主数据（海外代理 + 港口 + P4 船公司 + 箱型）
inquiryRoutes(app); // P4 询价报价
require("./routes-ops")(app); // P3 运输执行（拖车装箱 + 报关）
require("./routes-warehouse")(app); // P3 仓储（仓库主数据 + 库存流水）
require("./routes-accounts")(app); // P5 账户体系（短信登录 + 子账户管理）
require("./routes-apikeys")(app);  // 账户级 API Key（连接器凭证）管理
const filesRoutes = require("./routes-files"); filesRoutes(app); // P6 附件 / 登录日志 / 邮件通道
// P1-3：附件 base64 → 磁盘启动迁移（幂等；老记录搬一次，已迁移自动跳过；失败不影响启动）
if (typeof filesRoutes.migrateAttachmentsToDisk === 'function') filesRoutes.migrateAttachmentsToDisk();
require("./routes-todo")(app); // P6 待办 / 审核流
require("./routes-quote")(app); // P6 报价专业化与转单
require("./routes-doctpl")(app); // P6 单证模板引擎
require("./routes-doctpl").registerDocExport(app); // P9 项目单据 Excel 导出（托运单/装箱单/VGM/报关数据包/提单）
require("./routes-container-specs")(app); // 箱型参数（设置中心›参数设置›箱型设置）
require("./routes-ui")(app); // P6 页面 / 导航自定义
require("./routes-suppliers")(app); // 供应商主数据（企业资源·供应商）
require("./routes-hs")(app); // 报关 HS 编码归类助手（demo-first，real 适配器可插拔）
require("./routes-incoterm")(app); // P9 贸易条款驱动工作流
require("./routes-port-flow")(app); // 港口差异化流程（site-spec-port-flow.md，A1–A8）
const membershipRoutes = require("./routes-membership"); membershipRoutes(app); // P10 企业认证/会员/存盘
// 2026-11-30：AI 积分余额/明细/积分包 + 客户开发（社媒获客）
require("./routes-credits")(app);
require("./routes-prospect")(app);
const radarRoutes = require("./routes-radar"); radarRoutes(app);   // 需求雷达：检索式 / 一键抓取 / 解析 / 写回复（2026-12-01）
require("./routes-connector-auth")(app);   // 连接器授权：+ 添加凭证 → 已连接 → 可直接调用（2026-12-01）
require("./routes-connector-oauth")(app);  // 连接器一键授权：点 + 号 → 平台登录 → 即授权（2026-12-01）
require("./routes-notary")(app); // 蓝海落地·单证哈希存证（docs/site-spec-blueocean-selection.md，本期 MVP）
require("./routes-carbon")(app); // 蓝海 B2 · EU ETS 碳费测算（docs/site-spec-blueocean-ets.md）
require("./routes-sanctions")(app); // 蓝海 B3 · 制裁/实体名单筛查（docs/site-spec-blueocean-sanctions.md）
require("./routes-specialization")(app); // P7 专精矩阵（只读聚合，dispersion 补缺）
require("./routes-agent")(app); // Agent 时代 · L0 对外站点 + L1 可发现层 + L2 公开信号（docs/agent-era-blueprint.md）
require("./routes-mcp")(app);   // Agent 时代 · L3 可执行层：MCP（JSON-RPC 2.0）
require("./routes-oauth")(app); // MCP 一键授权：OAuth 2.1 + Streamable HTTP /mcp（点 + 号登录即授权，2026-12-01）
require("./routes-rfq")(app);   // Agent 时代 · L3 可执行层：结构化询价协议（RFQ）
require("./routes-deadline")(app); // 港口硬时间轴守卫 DeadlineGuard（货主痛点第一：甩柜/错过截关）

// ===== Agent 时代 · 第二期「C 类能力数字化」+ 可信层加固 + 商业化（docs/agent-era-blueprint-2.md）=====
// 依据：A 类（纯数据）信息差会被通用 agent 抹平，护城河在 C 类（物理/关系型）。
// 本期把「本地实时情报 / 应急救急 / 车队档期」三件事从人脉与微信变成结构化数据流与可报价服务项。
require("./routes-pulse")(app);    // C1 港口本地实时情报层（闸口/堆场/查验/大桥）+ 静态事实库
require("./routes-sos")(app);      // C2 救急工单（可调度 / 可计时 / 可计价 / 可留证）
require("./routes-capacity")(app); // C3 车队档期市场（人情 → 可交易排期表）
require("./routes-crossdoc")(app); // 单单一致校验（报关四件套交叉校验，接单环节拦截）
require("./routes-chain")(app);    // 执行链可视化（转包黑箱 → 可验证事实）
require("./routes-credit")(app);   // 客户信用额度与垫资红线（唯一会让货代死掉的问题）
require("./routes-whitelabel")(app); // 白牌多租户 + 同行分销（商业化载体）
// 对外公开工具页：全部服务端渲染（AI 爬虫不执行 JS，SPA 对 agent 等于不存在），
// 必须在 routes-agent 之后注册，以便共用同一套站点外壳与 sitemap 数据源。
require("./routes-publictools")(app);

// ===== Agent 时代 · 第四期「目的港这一半 + 契约化那一步 + 自助凭证」（docs/agent-era-blueprint-4.md）=====
// 前三期把「出口这一半」做完了，系统止于装船；而行业 72.3% 的投诉恰恰发生在船开之后。
// 本期补两端：目的港费用与免箱期（全网无结构化版本的事实域）、
// 承诺引擎（把事后统计升级成事前可验证的承诺），并把 agent 接入的最大摩擦点（自助凭证）拆掉。
// 注册顺序要求：必须在 routes-publictools 之后（复用其 SSR 外壳 shell()），
// 且在 routes-agent 之后（sitemap / llms.txt 数据源需包含新页面）。
require("./routes-dest")(app);    // 目的港费用与免箱期/免堆期 + 公开页 /dest
require("./routes-promise")(app); // 承诺引擎 + 可验证公开页 /promise/:no
require("./routes-release")(app); // 目的港交付与货权（无单放货/扣单/弃货/资质核验）+ 公开页 /release
require("./routes-disruption")(app); // 订舱履约异常（甩柜定责/补救路径/变更费用/风险自评）+ 公开页 /disruption
require("./routes-agentnet")(app); // 海外代理网络（费率自报×市场区间对照 + 合作留痕）+ 公开页 /agents
require("./routes-peerload")(app); // 第八期 · 同行甩货板（唯一被验证付费的撮合形态）+ 同行欠款联防
require("./routes-mandate")(app);  // 第八期 · Agent 委托授权（agent 真正能替货主承诺的缺的那层）
require("./routes-fieldops")(app); // 第八期 · 司机/报关行免登录收件端（/d/:code、/c/:code）
require("./routes-demand")(app);   // 第八期 · 货主需求路由（定向邀请制，非公开招标）
require("./routes-step-events")(app); // 重构批次 · 订单流程节点事件（甩柜/变更并入流程节点）
require("./routes-trash")(app);       // 第十八轮 · 回收站（误删的退路：列表 / 恢复）

// 第十九轮 · 用户 2026-11-04 拍板：公开企业名录 / P0 Agent 地基立项
// 2026-11-26：官网询价/留资功能整体下线，routes-leads 不再注册；平台看板只保留订单/扩容/租户用量。
require("./routes-platform")(app);   // 平台运营看板：套餐订单/扩容申请/租户用量（只读聚合，requirePlatformOperator）
require("./routes-directory")(app);   // GET /directory、GET /api/open/v1/directory（opt-in + 字段白名单）
require("./routes-agentops")(app);    // 任务中心 / 人工审批箱 / worker 内部端点（AGENT_INTERNAL_TOKEN 未配置则内部端点 503）
require("./routes-digital-staff")(app); // 数字员工岗位工作流（一键启动 → 自动推进 → 卡住才找人）
require("./routes-ai-ops")(app);      // 订单 AI 自动执行（有数据的步骤自动推进 + 可撤销；AI_OPS_AUTO=0 可关）
require("./routes-agent-outcomes")(app); // 数字员工真实产出台账 + 社媒情报采集（2026-12-10）
require("./routes-cookie-capture")(app); // 社媒 Cookie 一键提取（书签回传，2026-12-14）
require("./routes-social-qrlogin")(app); // 社媒扫码登录（点+号→手机扫码→自动连好，2026-12-14）
require("./routes-browser-login")(app); // 浏览器自动登录 + Cookie 自动捕获（2026-12-14）
require("./routes-external-credentials")(app); // 外部凭证状态只读 API（2026-12-14）
require("./routes-multirole")(app);   // 多方协同：微信登录 / 角色化视图 / 角色化填写确认上传 / 参与方开户
require("./routes-company-lookup")(app); // 企业名称联想（企查查）代理：注册页公司全称→USCC 自动填充
require("./routes-scan-upload")(app);   // 注册「扫码上传营业执照」：手机扫码拍照，PC 端取回带入认证
require("./routes-doc-ocr")(app);       // 单证 OCR 预填：上传发票/装箱单等自动识别字段（询价等表单）

// 限流器周期性清理：固定窗口 Map 不清理会无限增长（内存泄漏）。
// 每 10 分钟一次，unref 保证不阻止进程退出。
try {
  const timer = setInterval(() => { try { require('./ratelimit').cleanupAll(); } catch (e) { /* 清理失败不影响服务 */ } }, 600000);
  if (timer && typeof timer.unref === 'function') timer.unref();
} catch (e) { /* 非 Node 环境忽略 */ }

// ===== 数字员工 P0：每日作战清单定时排程（规格卡 §3 / §7，2026-12-02）=====
// 06:00 建单、notBefore=07:00、dedupeKey=radar:daily:{cid}:{date}，由 runDailyBriefSchedule 内部完成。
// 主进程计算（唯一持完整 data、唯一 persist 写者），不进 worker RECURRING（见规格卡 3.6）。
// 每 10 分钟检查一次、本地 07:00 后才生成；命中当天快照自动跳过（幂等）；timer unref 不阻止退出。
// 启动后 20 秒先检查一次，覆盖「服务恰好在 07:00 后重启、当天尚未生成」的场景。
try {
  const dailyBriefTick = () => {
    try {
      if (new Date().getHours() < 7) return;          // 07:00 前不认领、不生成
      radarRoutes.runDailyBriefSchedule();
    } catch (e) { console.warn('[daily-brief] 定时生成失败（不影响服务）：', e && e.message || e); }
  };
  const bootTimer = setTimeout(dailyBriefTick, 20000);
  if (bootTimer && typeof bootTimer.unref === 'function') bootTimer.unref();
  const dayTimer = setInterval(dailyBriefTick, 10 * 60 * 1000);
  if (dayTimer && typeof dayTimer.unref === 'function') dayTimer.unref();
} catch (e) { /* 非 Node 环境忽略 */ }

// P5 账户体系迁移（site-spec-v5-accounts-delta §1.3）：启动时执行一次，幂等
// 注意顺序：必须在 seedAdmin() 之后，否则新建的管理员不会被升级为主账户
try {
  require("./routes-accounts").ensureAccountMigration();
} catch (e) {
  console.warn('[migrate] 账户体系迁移失败（不影响启动，将在下次启动重试）:', e.message);
}

// P10 会员体系迁移（site-spec-p10-membership §3.6）：启动时执行一次，幂等
// （逐字段补缺省 + 新迁移公司存盘对账；已带 plan 字段的公司跳过，零变更不落盘不写日志）。
// 顺序放在 ensureAccountMigration 之后：账户迁移可能新建公司，随后即被本迁移补上 P10 缺省字段。
try {
  membershipRoutes.ensureMembershipMigration();
} catch (e) {
  console.warn('[migrate] 会员体系迁移失败（不影响启动，将在下次启动重试）:', e.message);
}

// 2026-11-30 AI 积分账户迁移：给既有公司建积分账户并发放套餐赠送积分（幂等）
try {
  require("./ai-ledger").ensureAiCreditMigration();
} catch (e) {
  console.warn('[migrate] AI 积分账户迁移失败（不影响启动，将在下次启动重试）:', e.message);
}

// 2026-11-06 历史报价明细数量/单位迁移：旧落库 qty:1/unit:'箱'/price=总额，
// 修正为按计价基准（qty=箱量、price=每柜单价、单位取费用字典；qty×price 严格等于原总额）。
// 幂等（已迁移行 unit ≠ '箱' 自动跳过）；改写失败不影响启动。
try {
  inquiryRoutes.ensureQuoteItemUnitMigration();
} catch (e) {
  console.warn('[migrate] 报价明细数量/单位迁移失败（不影响启动，将在下次启动重试）:', e.message);
}

// ===== 全局错误中间件（必须放在所有路由之后）=====
// 1) 统一把未捕获异常转成 JSON，而不是 Express 默认的 HTML 堆栈页——
//    前端/上游按 JSON 解析，HTML 会让调用方拿到解析错误而非真实原因。
// 2) 重点兜住 store.persist() 的写盘失败（persist_failed）：写库失败必须明确回 500，
//    绝不能"假装保存成功"（静默假写 = 数据丢失且无人知晓）。
// 3) res.headersSent 为真时不能再次写响应，交回 Express 默认处理（中断连接）。
app.use((err, req, res, next) => {
  const code = (err && err.code) || 'internal_error';
  const status = (err && err.status) || 500;
  if (err && err.code === 'persist_failed') {
    console.error('[persist] 写盘失败，接口返回 500（数据未落库）:', (err && err.message) || err);
  } else {
    console.error('[error] ' + (req && req.method ? req.method + ' ' + (req.originalUrl || req.url || '') : '') + ' → ' + code + ':', (err && err.message) || err);
  }
  if (res.headersSent) { try { next(err); } catch (e) { /* 已发响应，忽略 */ } return; }
  res.status(status).json({ error: code, message: (err && err.message) || undefined });
});
