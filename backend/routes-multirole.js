// 多方协同 · HTTP 路由（辰运通）
// 暴露给外部角色（客户/车队/海外货代/箱管）与货代自己使用的角色化接口。
//   角色视图：GET  /api/multirole/project/:id/view            （Bearer JWT；按参与角色返回泳道 + 红点 + roles）
//   角色化填写：POST /api/multirole/project/:id/step/:key/fields
//   角色化确认：POST /api/multirole/project/:id/step/:key/confirm （职责分离：自批禁止 + 必填硬校验）
//   上传留底：  POST /api/multirole/project/:id/upload         （落盘 storage.js，data.json 只存元数据）
//   附件回看：  GET  /api/multirole/project/:id/attachment/:attId
//   附件列表：  GET  /api/multirole/project/:id/step/:key/attachments
//   附件删除：  DELETE /api/multirole/project/:id/attachment/:attId
//   货代聚合：  GET  /api/multirole/project/:id/lanes
//   微信登录：  POST /api/multirole/wx/login                   （code→code2session→openid→用户/JWT；真实模式失败不回退演示）
//   补绑手机号：POST /api/multirole/phone/bind                 （Bearer；微信登录后短信核验绑定手机号，与货代自动开户账号合一）
//   绑定分享码：POST /api/multirole/bind-share                 （登录后打开分享码，自动关联 participant）
//   货代添加参与方：POST /api/multirole/project/:id/participant （录入手机号即自动开户 + 补种泳道）
const { data, persist, newId, isShareCodeLive } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const multirole = require('./roles-multirole');
const notify = require('./notify');
const { httpError } = notify;
const accounts = require('./routes-accounts');  // 复用短信验证码核验（verifySmsCode / validPhone）
const storage = require('./storage');           // P0：附件字节落盘，data.json 只存元数据（refType:'laneStep'）

function parseJson(s, fallback) { try { return JSON.parse(s || ''); } catch (e) { return fallback; } }

// 全量角色集合（修「多角色吞权」）。注意：集合化与「自批禁止」是两件独立的事，勿混为一谈——
// 自批根因是 confirm 通用分支对带 approvalFor 的节点无差别置 DONE，与 resolveRoles 取单值还是集合正交。
function resolveRoles(project, user) {
  if (!user) return [];
  if (user.role === 'ADMIN' || user.role === 'FORWARDER') return ['FORWARDER'];
  const roles = multirole.rolesOfUser(project.id, user.id);
  return roles && roles.length ? roles.slice() : [];
}

function findStep(projectId, key) {
  // 泳道步骤存于独立集合 data.laneSteps；主轴步骤在 data.steps
  return Object.values(data.laneSteps || {}).find(s => s.projectId === projectId && !s.deleted && s.key === key)
    || Object.values(data.steps).find(s => s.projectId === projectId && !s.deleted && s.key === key)
    || null;
}

// 角色是否可操作该节点：主干镜像（kind==='progress'，来自 data.steps）一律拒 mutate；
// 货代/管理员放行；外部角色按全量角色集合判归属/审批。
function canMutate(user, project, step, roleSet) {
  if (!user) return false;
  if (!data.laneSteps || !data.laneSteps[step.id]) return false;
  if (user.role === 'ADMIN' || user.role === 'FORWARDER') return true;
  const set = roleSet && roleSet.length ? roleSet : resolveRoles(project, user);
  if (!set.length) return false;
  return !!((step.ownerType && set.indexOf(step.ownerType) >= 0) || (step.approvalFor && set.indexOf(step.approvalFor) >= 0));
}

// 附件可见判据：按 project 协同关系（ownerType / approvalFor / visibleToRoles），**不用 companyId** ——
// 协同各方本就是不同公司，用 companyId 会把跨角色查看全挡掉。
function canViewAttachment(user, project, step, roleSet) {
  if (user.role === 'ADMIN' || user.role === 'FORWARDER') return true;
  if (!step) return false;
  const set = roleSet && roleSet.length ? roleSet : resolveRoles(project, user);
  if (!set.length) return false;
  if (step.ownerType && set.indexOf(step.ownerType) >= 0) return true;
  if (step.approvalFor && set.indexOf(step.approvalFor) >= 0) return true;
  const vis = step.visibleToRoles || [];
  return set.some(r => vis.indexOf(r) >= 0);
}

// 附件项目访问判据（跨租户 IDOR 防护）：与 canViewAttachment 的「角色/可见性」判据是 AND 关系，
// 二者不可互相替代。canViewAttachment 对 FORWARDER/ADMIN 恒 true 且只按协同角色判可见，
// 不含公司边界——任意注册 FORWARDER 可凭 attId 枚举全库图片，故读取/列表必须再过项目归属：
//   · ADMIN：维持原行为（恒可见），与 canMutateProjectRecord 的 ADMIN 口径一致。
//   · 外部角色（CUSTOMER/FLEET/OVERSEAS/CARRIER_BOX/CUSTOMS）：各自独立 companyId，靠
//     p.participants 参与关系协同，已由 canViewAttachment（resolveRoles→rolesOfUser）收口；
//     此处不走公司隔离，避免把跨公司协同方误挡（修复说明：读用 canAccessProject 语义，非 mutate）。
//   · FORWARDER：货代是中枢，可看本公司负责的全部项目，但不得跨 companyId；
//     notify.canAccessProject 已按 dataScope + companyId 收口（ALL=本公司项目，OWN=本人 owner/成员）。
function canAccessAttachmentProject(user, project) {
  if (!user || !project) return false;
  if (user.role === 'ADMIN') return true;
  if (user.role !== 'FORWARDER') return true; // 外部角色靠参与关系，不走公司隔离
  return notify.canAccessProject(user, project.id);
}

/**
 * 写端点跨租户守卫（2026-11-26 P0）：canMutate / isStaff 只判「是否货代」「是否节点归属方」，
 * 不含公司边界——任意注册 FORWARDER 可凭 id 改别家公司项目的字段、确认节点、删附件、拉聚合视图、
 * 加参与方。外部角色的写权限已由 canMutate 的 resolveRoles（participants 参与关系）收口，
 * 故这里复用与读端点同一判据：外部角色恒放行、FORWARDER 走 canAccessProject 的公司边界。
 * 必须与 canMutate/isStaff 取 AND，不可替换（仍要校验节点归属与主账户身份）。
 */
function canWriteProject(user, project) {
  return canAccessAttachmentProject(user, project);
}

// 兼容旧数据：laneSteps.attachmentsJson 里带 data(base64) 的历史项，GET 时直接回该 data-URL，
// 不主动迁移、绝不把历史 data 再写回。
function legacyAttachment(p, attId) {
  // AQ-1：门户上传的字节写在**主干** steps.attachmentsJson（stepsOf 来自 data.steps），
  // 旧实现只扫 laneSteps → 货代走多角色端点下载客户上传的单据恒 404。两类步骤一起扫。
  const steps = Object.values(data.laneSteps || {}).concat(Object.values(data.steps || {}))
    .filter(s => s && s.projectId === p.id && !s.deleted);
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const arr = parseJson(st.attachmentsJson, []);
    const hit = arr.find(a => a && !a.deleted && (a.attachmentId === attId || a.label === attId) && a.data);
    if (hit) return { step: st, dataUrl: hit.data, name: hit.name || attId };
  }
  return null;
}

function broadcast(projectId, entity) {
  try {
    // 字符串实体沿用 changed 信号；对象透传（document 事件），SSE 只推信号不推数据。
    const payload = (entity && typeof entity === 'object')
      ? Object.assign({ projectId, at: Date.now() }, entity)
      : { type: 'changed', projectId, entity, at: Date.now() };
    if (global.__broadcast) global.__broadcast(projectId, payload);
  } catch (e) { /* ignore */ }
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// 启动幂等补种（§1）：仅 stage==='ORDER' 且未删除的项目。
// A 组 seedLaneSteps 对历史步骤按 key 反查 LANE_DEFS 做内存幂等回填（只补缺失、不覆盖），
// 但按「零副作用」约定自身不 persist —— 故此处只要有 ORDER 项目就统一落盘一次，
// 否则 applicantId/reviewerId/visibleToRoles/approvalFields/approvalAttachments 等加法字段
// 只留在内存、data.json 里缺字段（每次启动重算）。与 store.js 启动迁移同模式。
function bootstrapLaneSteps() {
  try {
    if (!data.laneSteps) data.laneSteps = {};
    let touched = false;
    Object.values(data.projects || {}).forEach(p => {
      if (p && !p.deleted && p.stage === 'ORDER') { multirole.seedLaneSteps(p.id, Date.now(), p.tradeTerm); touched = true; }
    });
    if (touched) {
      try { persist(); } catch (e) { console.warn('[multirole] 启动补种持久化失败:', e && e.message); }
    }
  } catch (e) {
    console.warn('[multirole] 启动补种异常（不影响启动）:', e && e.message);
  }
}

// 微信登录：真实 code2session 优先；未配置 APPID/SECRET 时退回演示（code 即手机号）。
// 安全基线：真实模式下，任何 code2session 失败（无 openid / errcode / 网络异常）一律报错，
// 绝不回退到「手机号当 code」的演示路径 —— 否则攻击者可仅凭手机号顶替任意客户登录。
const WX_APPID = () => String(process.env.TENCENT_WX_APPID || '').trim();
const WX_SECRET = () => String(process.env.TENCENT_WX_SECRET || '').trim();

function ensureWxCompany(user, openid) {
  if (user.companyId) return;
  const cid = newId('cmp');
  const label = (user.phone || openid || '').slice(0, 8);
  data.companies[cid] = { id: cid, name: (user.name || '客户') + '(' + label + ')', mainUserId: user.id, createdAt: Date.now() };
  user.companyId = cid;
}

// 用 openid/unionid 落地用户。phone 来自客户端时，仅在演示模式可信（真实模式须经 /phone/bind 短信核验）。
function finishWxUser(openid, unionid, phone, demo) {
  let user = Object.values(data.users).find(u => !u.deleted && (u.wxOpenid === openid || (unionid && u.unionid === unionid)));
  if (!user) {
    user = auth.createUser({ name: '微信用户', role: 'CUSTOMER', password: newId('pw'), isMain: false, smsOnly: false });
  }
  if (['CUSTOMER','FLEET','OVERSEAS','CARRIER_BOX','CUSTOMS'].indexOf(user.role) >= 0) user.isMain = false;
  user.wxOpenid = openid;
  if (unionid) user.unionid = unionid;
  if (demo && phone && !user.phone) user.phone = phone; // 演示模式：code 即手机号，直接落库
  ensureWxCompany(user, openid);
  persist();
  return { token: auth.signToken(user), user: auth.publicUser(user), demo, needPhone: !user.phone };
}

async function wxLogin(body) {
  const code = String(body && body.code || '').trim();
  const phone = String(body && body.phone || '').trim();
  const APPID = WX_APPID();
  const SECRET = WX_SECRET();
  // —— 真实模式：必须走 code2session，失败即报错，不回退演示 ——
  if (APPID && SECRET) {
    if (!code) throw httpError(400, 'wx_code_required');
    let j = null;
    try {
      // TENCENT_WX_HOST 可选：默认官方域名；企业经微信网关/代理时可指向内网转发地址（需带 http(s)://）。
      const wxHost = (process.env.TENCENT_WX_HOST || 'https://api.weixin.qq.com').replace(/\/$/, '');
      const url = `${wxHost}/sns/jscode2session?appid=${encodeURIComponent(APPID)}&secret=${encodeURIComponent(SECRET)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
      const r = await fetch(url);
      j = await r.json();
    } catch (e) { j = null; }
    if (!j || !j.openid || j.errcode) {
      throw httpError(401, 'wx_login_failed', { errcode: (j && j.errcode) || 'network_error' });
    }
    return finishWxUser(j.openid, j.unionid || '', phone, false);
  }
  // —— 演示模式（未配置 APPID/SECRET）：code 即手机号，或显式传 phone ——
  // 【2026-12-14 安全修复】生产环境默认禁止演示登录：否则任何人可拿手机号当 code
  // 直接换走该账号的真令牌（账号接管）。与 payment-gateway 同口径：
  // 生产必须显式 ALLOW_DEMO_WX_LOGIN=1 才允许演示登录；非生产默认允许（便于验收）。
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  if (isProd && process.env.ALLOW_DEMO_WX_LOGIN !== '1') {
    throw httpError(503, 'wx_demo_disabled', { message: '生产环境未配置微信登录凭证，演示登录已禁用' });
  }
  // 必须先按手机号命中既有客户账号（该账号持有项目参与方），否则会造出一个无参与方的孤儿账号。
  const demoPhone = (/^1[3-9]\d{9}$/.test(code) ? code : (phone && /^1[3-9]\d{9}$/.test(phone) ? phone : ''));
  if (!demoPhone) throw httpError(400, 'wx_demo_needs_phone');
  let user = auth.findUserByPhone(demoPhone) || Object.values(data.users).find(u => !u.deleted && u.wxOpenid === 'demo_' + demoPhone);
  if (!user) user = auth.createUser({ phone: demoPhone, name: '微信用户' + demoPhone.slice(-4), role: 'CUSTOMER', password: newId('pw'), isMain: false, smsOnly: true });
  user.wxOpenid = 'demo_' + demoPhone;
  ensureWxCompany(user, user.wxOpenid);
  persist();
  return { token: auth.signToken(user), user: auth.publicUser(user), demo: true, needPhone: false };
}

function register(app) {
  // §1 启动幂等补种（ORDER 项目缺泳道步骤时补齐）
  bootstrapLaneSteps();

  // ---------- 微信登录 ----------
  app.post('/api/multirole/wx/login', async (req, res) => {
    try { const r = await wxLogin(req.body || {}); res.json(r); }
    catch (e) { fail(res, e); }
  });

  // ---------- 微信登录后补绑手机号（与货代自动开户的账号合一）----------
  // 真实模式下微信只给 openid、不给手机号；而项目参与方（participant）是按手机号登记的，
  // 因此必须补绑手机号，才能把微信用户与货代录入的账号对齐、看到自己那条项目。
  // 校验走与短信登录同源的 verifySmsCode（WX_BIND 用途，含防爆破锁）。
  app.post('/api/multirole/phone/bind', authUser, (req, res) => {
    try {
      const me = req.user;
      const phone = String((req.body || {}).phone || '').trim();
      const code = String((req.body || {}).code || '').trim();
      if (!accounts.validPhone(phone)) throw httpError(400, 'invalid_phone');
      const rec = accounts.verifySmsCode(phone, code, 'WX_BIND'); // 失败抛 httpError
      rec.used = true;
      // 已绑同号：直接成功
      if (me.phone === phone) { persist(); return res.json({ ok: true, token: auth.signToken(me), user: auth.publicUser(me) }); }
      // §8.2：合并目标不限 CUSTOMER，任意外部角色（FLEET/OVERSEAS/CARRIER_BOX/CUSTOMER）均可——
      // 否则车队/海外真实微信登录补绑后找不到自动开户账号，participant.userId 对不上 → 看不到项目。
      // §8.9 裁决10：精确匹配优先级——① 先在全部项目参与者里找 phone===phone && 外部角色 && 未移除 的
      //   part.userId 所指账号（即货代录入时自动开户、持有 participant 的那个账号）；② 退回全局 find。
      const linkedUserIds = new Set();
      Object.values(data.projects || {}).forEach(p => {
        (p.participants || []).forEach(part => {
          if (!part.removed && part.phone === phone && multirole.isExternalRole(part.role) && part.userId) linkedUserIds.add(part.userId);
        });
      });
      let existing = Object.values(data.users).find(u => !u.deleted && u.id !== me.id && u.phone === phone && linkedUserIds.has(u.id));
      if (!existing) existing = Object.values(data.users).find(u => !u.deleted && u.id !== me.id && u.phone === phone && multirole.isExternalRole(u.role));
      if (existing) {
        existing.wxOpenid = me.wxOpenid;
        if (me.unionid) existing.unionid = me.unionid;
        existing.phone = phone;
        me.deleted = true;
        // 把指向「微信孤儿账号」的参与方与公司主账户改挂到既有账号
        Object.values(data.projects).forEach(p => { (p.participants || []).forEach(part => { if (part.userId === me.id) part.userId = existing.id; }); });
        Object.values(data.companies).forEach(c => { if (c.mainUserId === me.id) c.mainUserId = existing.id; });
        persist();
        return res.json({ ok: true, merged: true, token: auth.signToken(existing), user: auth.publicUser(existing) });
      }
      me.phone = phone;
      persist();
      res.json({ ok: true, token: auth.signToken(me), user: auth.publicUser(me) });
    } catch (e) { fail(res, e); }
  });

  // ---------- 登录后绑定分享码（自动关联 participant）----------
  // §8.3：可选 role 按 phone+role 精确匹配；手机号为空一律 400（不得新建空手机号 participant）。
  app.post('/api/multirole/bind-share', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const code = String(b.shareCode || '').trim().toUpperCase();
      const phone = String(req.user.phone || '').trim();
      if (!phone) throw httpError(400, 'phone_required');
      const p = Object.values(data.projects).find(x => isShareCodeLive(x) && x.shareCode === code);
      if (!p) throw httpError(404, '链接无效或已失效');
      if (!Array.isArray(p.participants)) p.participants = [];
      const wantRole = String(b.role || '').trim();
      let part = null;
      if (wantRole) {
        part = p.participants.find(x => !x.removed && x.phone === phone && x.role === wantRole);
      } else {
        // 无 role 入参：优先匹配当前登录用户自身角色，再退回按 phone 匹配（同号多角色时不绑错）
        part = p.participants.find(x => !x.removed && x.phone === phone && x.role === req.user.role)
          || p.participants.find(x => !x.removed && x.phone === phone);
      }
      if (part) { part.userId = req.user.id; if (!part.name) part.name = req.user.name; }
      else {
        // 否则把当前登录用户登记为本项目对应角色的参与方（按指定/自身角色）
        const role = wantRole || ((req.user.role === 'CUSTOMER' || req.user.role === 'FLEET' || req.user.role === 'OVERSEAS' || req.user.role === 'CARRIER_BOX') ? req.user.role : 'CUSTOMER');
        part = { role, phone: phone, userId: req.user.id, name: req.user.name, company: '', status: 'ACTIVE', addedAt: Date.now(), removed: false };
        p.participants.push(part);
      }
      persist();
      res.json({ ok: true, projectId: p.id, role: part.role, roles: resolveRoles(p, req.user) });
    } catch (e) { fail(res, e); }
  });

  // ---------- 角色视图 ----------
  app.get('/api/multirole/project/:id/view', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      const roles = resolveRoles(p, req.user);
      if (!roles.length) throw httpError(403, 'not_participant');
      const laneOverride = String(req.query.lane || '').trim();
      const isStaff = req.user.role === 'ADMIN' || req.user.role === 'FORWARDER';
      // 货代/管理员保留既有 ?lane= 预览能力；外部角色仅允许切到自己角色集合内的泳道（防越权）。
      const canOverride = isStaff ? !!multirole.LANE_DEFS[laneOverride] : roles.indexOf(laneOverride) >= 0;
      const viewRole = laneOverride && canOverride ? laneOverride : roles[0];
      const view = multirole.getRoleView(p.id, viewRole, { includeSpine: true, roleSet: roles });
      if (view.error) throw httpError(404, view.error);
      view.viewerRole = viewRole;
      view.me = auth.publicUser(req.user);
      view.roles = roles;
      res.json(view);
    } catch (e) { fail(res, e); }
  });

  // ---------- 角色化填写步骤字段（草稿态才可改）----------
  app.post('/api/multirole/project/:id/step/:key/fields', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      const step = findStep(p.id, req.params.key);
      if (!step) throw httpError(404, '步骤不存在');
      const roleSet = resolveRoles(p, req.user);
      if (!canMutate(req.user, p, step, roleSet)) throw httpError(403, 'step_not_mine');
      if (['DONE', 'APPROVED', 'SUBMITTED'].indexOf(step.status) >= 0) throw httpError(409, 'step_locked');
      const f = parseJson(step.fieldsJson, {});
      const DENY = ['soNo', 'vessel', 'voyage', 'carrier', 'cutOff', 'vgmCut', 'etd', 'blNo', 'releaseType', 'statementNo', 'payStatus', 'archiveNo', 'companyStampPng', 'legalSignPng', 'clientSignPng', 'clientStampPng'];
      const denyLower = DENY.map(x => x.toLowerCase());
      // 审批字段（放箱号/堆场/用箱截止）只能由审批方在审批动作里回填；
      // 执行方在 TODO 态预填会让 confirm 的 approvalFields 硬校验被架空（空手批准）。
      const isApprover = !!(step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0);
      const approvalFields = step.approvalFields || [];
      Object.keys(req.body || {}).forEach(k => {
        if (k.charAt(0) === '_' || denyLower.indexOf(String(k).toLowerCase()) >= 0) return;
        if (!isApprover && approvalFields.indexOf(k) >= 0) return; // 执行方不得预填审批字段
        const v = req.body[k];
        if (v === undefined || v === null) return;
        const sv = String(v);
        if (sv.trim() === '') return;
        f[k] = sv.slice(0, 2000);
      });
      step.fieldsJson = JSON.stringify(f);
      step.updatedAt = Date.now();
      persist();
      broadcast(p.id, 'step');
      res.json({ ok: true, fields: f });
    } catch (e) { fail(res, e); }
  });

  // ---------- 角色化确认完成（主修法：职责分离 + 自批禁止 + 必填硬校验）----------
  app.post('/api/multirole/project/:id/step/:key/confirm', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      const step = findStep(p.id, req.params.key);
      if (!step) throw httpError(404, '步骤不存在');
      const roleSet = resolveRoles(p, req.user);
      if (!canMutate(req.user, p, step, roleSet)) throw httpError(403, 'step_not_mine');
      const body = req.body || {};
      const now = Date.now();
      const who = body.who || req.user.name || '外部协作方';

      // ===== 审批节点：审批方 / 执行方 / 其它 三分流 =====
      if (step.approvalFor) {
        const isApprover = roleSet.indexOf(step.approvalFor) >= 0;
        const isOwner = roleSet.indexOf(step.ownerType) >= 0;

        // §8.8 裁决4 + E组：同人持有执行方角色即视为自批（无论是否已提交）。
        // 杜绝 bind-share 造出的 FLEET+CARRIER_BOX 同人双角色绕过审批直接自批。
        // 例外：withdraw（撤回送审）是执行方的合法动作，双角色用户也应能撤回自己提交的申请，
        // 放行到下方 isOwner 分支处理；自批禁止只针对 approve/reject 审批动作。
        if (isApprover && isOwner && body.withdraw !== true) throw httpError(409, 'self_approval_denied');
        // 审批方优先判定（同人多角色时也会落到这条 → 由 applicantId 触发自批禁止）
        if (isApprover) {
          // Q3/审批前置：只有执行方已送审(SUBMITTED)才轮到审批方，杜绝箱管在
          // 车队尚未申请(TODO)时补齐凭证直接批准，绕过申请环节（职责分离）。
          if (step.status !== 'SUBMITTED') throw httpError(409, 'not_awaiting_approval');
          if (step.applicantId && step.applicantId === req.user.id) throw httpError(409, 'self_approval_denied');
          const reject = !!body.reject;
          if (reject) {
            const reason = String(body.reason || '').trim();
            if (!reason) throw httpError(400, 'approval_reason_required');
            step.status = 'REJECTED';
            step.note = (step.note ? step.note + ' | ' : '') + '箱管部门驳回：' + reason;
          } else {
            // 同意：把 approvalFields 白名单字段写入 fieldsJson（跳过必填校验，审批方不填执行方字段）
            const allow = step.approvalFields || [];
            const f = parseJson(step.fieldsJson, {});
            const sources = [body];
            if (body.approvalFields && typeof body.approvalFields === 'object') sources.push(body.approvalFields);
            sources.forEach(src => Object.keys(src).forEach(k => {
              if (allow.indexOf(k) < 0) return;
              const v = src[k];
              if (v === undefined || v === null) return;
              const sv = String(v);
              if (sv.trim() === '') return;
              f[k] = sv.slice(0, 2000);
            }));
            // 审批方自己的必填/必传也要硬校验（P2-A）：这里不要用 validateStepCompletion，
            // 规格 §3.2 冻结「审批方跳过执行方必填」；只校验审批方那两组（放箱信息 / 放箱凭证），
            // 杜绝箱管空手点同意 → 零凭证放箱。校验基于局部对象 f，且必须在写 step.fieldsJson 之前，
            // 否则失败请求会把部分审批字段留在全局单例 data 的内存对象里、被后续 persist 误落盘。
            const missingApprovalFields = (step.approvalFields || []).filter(k => !String(f[k] || '').trim());
            const attsNow = parseJson(step.attachmentsJson, []) || [];
            const missingApprovalAtts = (step.approvalAttachments || []).filter(label =>
              !attsNow.some(a => a && a.label === label && (a.attachmentId || a.data)));
            if (missingApprovalFields.length || missingApprovalAtts.length) {
              throw httpError(422, 'approval_required_not_satisfied', {
                missingFields: missingApprovalFields, missingAttachments: missingApprovalAtts
              });
            }
            step.fieldsJson = JSON.stringify(f);
            step.status = 'APPROVED';
            step.note = (step.note ? step.note + ' | ' : '') + '箱管部门已同意提空';
          }
          step.reviewerId = req.user.id;
          step.reviewedAt = now;
          step.updatedAt = now;
          // 驳回不回写主干；同意后按 A 组新判据（含 APPROVED）尝试回写，REJECTED/SUBMITTED 不误置。
          // AX：第三参 step.key 触发开放港口/到岸节点的 node 级回写；非开放 key 自动忽略（历史行为不变）。
          if (!reject) multirole.syncLaneToSpine(p.id, step.lane, step.key);
          persist(); broadcast(p.id, 'step');
          return res.json({ ok: true, status: step.status });
        }

        // 执行方：只允许提交送审 / 驳回后重提 / 撤回送审；禁止置 DONE、禁止回写主干
        if (isOwner) {
          // 撤回送审（P2-6）：SUBMITTED 态审批方未动作前，执行方主动撤回改回 TODO，
          // 解除 step_locked / awaiting_approval 死锁，允许改资料、补附件后重新提交。
          // 纯加法：不改审批方分支、不改必填校验、不动主干状态。
          if (body.withdraw === true) {
            if (step.status !== 'SUBMITTED') throw httpError(409, 'not_submitted');
            step.status = 'TODO';
            step.applicantId = '';
            step.submittedAt = 0;
            step.reviewerId = '';
            step.reviewedAt = 0;
            step.note = (step.note ? step.note + ' | ' : '') + who + ' 已撤回送审 ' + new Date().toLocaleString('zh-CN');
            step.updatedAt = now;
            persist(); broadcast(p.id, 'step');
            return res.json({ ok: true, status: 'TODO', withdrawn: true });
          }
          if (step.status === 'SUBMITTED') throw httpError(409, 'awaiting_approval');
          if (step.status === 'APPROVED' || step.status === 'DONE') throw httpError(409, 'step_locked');
          const v = multirole.validateStepCompletion(step);
          if (!v.ok) throw httpError(422, 'required_not_satisfied', { missingFields: v.missingFields, missingAttachments: v.missingAttachments });
          const resubmit = step.status === 'REJECTED' && !!body.resubmit;
          step.status = 'SUBMITTED';
          step.applicantId = req.user.id;
          step.submittedAt = now;
          step.reviewerId = '';
          step.reviewedAt = 0;
          step.note = (step.note ? step.note + ' | ' : '') + (resubmit ? '已重新提交' : (who + ' 已提交送审 ' + new Date().toLocaleString('zh-CN')));
          step.updatedAt = now;
          persist(); broadcast(p.id, 'step');
          return res.json({ ok: true, status: 'SUBMITTED', needApproval: true });
        }

        // 其它（含仅货代身份、非审批方非执行方）：不得代提交、不得代审批
        throw httpError(403, 'step_not_mine');
      }

      // ===== 普通节点 =====
      if (step.status === 'DONE') throw httpError(409, 'step_locked');
      const v = multirole.validateStepCompletion(step);
      if (!v.ok) throw httpError(422, 'required_not_satisfied', { missingFields: v.missingFields, missingAttachments: v.missingAttachments });
      step.status = 'DONE';
      step.note = (step.note ? step.note + ' | ' : '') + who + ' 已确认 ' + new Date().toLocaleString('zh-CN');
      step.updatedAt = now;
      // 泳道完成 → 回写主干对应步（A 组 syncLaneToSpine 判据已含 APPROVED）
      // AX：第三参 step.key 触发开放港口/到岸节点的 node 级回写（单节点 DONE 即回写其锚点）。
      multirole.syncLaneToSpine(p.id, step.lane, step.key);
      persist(); broadcast(p.id, 'step');
      res.json({ ok: true, status: step.status });
    } catch (e) { fail(res, e); }
  });

  // ---------- 上传留底（落盘 + label 白名单 + 同 label 覆盖）----------
  const MAX_FILE_BYTES = 8 * 1024 * 1024;   // 与前端 compressImage 一致
  const MAX_PER_STEP = 20;
  function b64Bytes(b64) { const s = String(b64 == null ? '' : b64); const i = s.indexOf('base64,'); return Math.floor((i >= 0 ? s.slice(i + 7) : s).length * 3 / 4); }
  app.post('/api/multirole/project/:id/upload', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      // 注意：producerRole 只由服务端按 step.ownerType / approvalFor 推导，
      // 客户端传入的 producerRole 一律忽略（禁止冒充其他角色制作单据）。
      const { stepKey, label, docId, data: b64 } = req.body || {};
      const step = findStep(p.id, stepKey);
      if (!step) throw httpError(404, '步骤不存在');
      const roleSet = resolveRoles(p, req.user);
      if (!canMutate(req.user, p, step, roleSet)) throw httpError(403, 'step_not_mine');
      // 审批回传项 → 审批方制作；其余必传项 → 执行方制作；兜底取调用方自身角色集合首项。
      const isApprovalAtt = (step.approvalAttachments || []).indexOf(label) >= 0;
      const producerRole = (isApprovalAtt && step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0)
        ? step.approvalFor
        : ((step.ownerType && roleSet.indexOf(step.ownerType) >= 0) ? step.ownerType
          : ((step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0) ? step.approvalFor : (roleSet[0] || 'CUSTOMER')));
      const rawDocId = docId == null || String(docId).trim() === '' ? null : String(docId).trim().slice(0, 40);
      // docId 必须命中「本项目 + 未删除」的单据才认领；伪造/跨项目 id 一律降级为未绑定，
      // 避免附件元数据被挂到他人单据上（不抛 400，兼容老客户端）。
      const boundDoc = rawDocId && data.documents ? data.documents[rawDocId] : null;
      const safeDocId = (boundDoc && !boundDoc.deleted && boundDoc.projectId === p.id) ? rawDocId : null;
      if (step.status === 'DONE' || step.status === 'APPROVED') throw httpError(409, 'step_locked');
      // label 必须命中该节点必传项 / 审批回传项白名单，杜绝任意标签绕过必传判据
      const allowed = (step.requiredAttachments || []).concat(step.approvalAttachments || []);
      if (allowed.indexOf(label) < 0) throw httpError(400, 'invalid_attachment_label');
      // 审批回传凭证（放箱凭证等）只能由审批方制作：执行方在 TODO 态预传会让
      // confirm 的 approvalAttachments 硬校验被架空（箱管空手批准）。审批方在 SUBMITTED 态
      // 回传属正常审批动作，由下方 SUBMITTED 豁免分支放行。
      if ((step.approvalAttachments || []).indexOf(label) >= 0) {
        const approver = !!(step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0);
        if (!approver) throw httpError(403, 'approval_attachment_for_approver_only');
      }
      // SUBMITTED：执行方待审批期间不得再改资料（409 awaiting_approval）；
      // 但审批方回传 approvalAttachments（§2.3 f_apply「放箱凭证」/ §4.4 审批上传按钮）属于审批动作本身，
      // 必须放行，否则审批方在 SUBMITTED 态永远传不了凭证、形成死锁。此豁免不新增字段/端点/错误码。
      if (step.status === 'SUBMITTED') {
        const isApprover = step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0;
        const isApprovalAtt = (step.approvalAttachments || []).indexOf(label) >= 0;
        if (!(isApprover && isApprovalAtt)) throw httpError(409, 'awaiting_approval');
      }
      if (!b64) throw httpError(400, '文件为空');
      const size = b64Bytes(b64);
      if (size > MAX_FILE_BYTES) throw httpError(413, 'file_too_large');
      const arr = parseJson(step.attachmentsJson, []);
      const hasSame = arr.some(a => a && !a.deleted && a.label === label);
      if (!hasSame && arr.length >= MAX_PER_STEP) throw httpError(413, 'too_many_attachments');
      // 字节先落盘再落库：盘写失败（storage_write_failed）时库里没有任何半成品
      const attId = newId('att');
      const relPath = storage.save(p.id, attId, b64);   // 目录段用 projectId，满足 SAFE_SEG
      const mime = (/^data:(.*?);/.exec(String(b64)) || [])[1] || 'application/octet-stream';
      const fileName = String(label);
      if (!data.attachments) data.attachments = {};
      data.attachments[attId] = {
        id: attId, companyId: p.id, refType: 'laneStep', refId: step.id, projectId: p.id,
        docId: safeDocId, producerRole, stepKey: step.key, label: label, fileName, mime, size,
        storage: 'disk', path: relPath, uploadedBy: req.user.id,
        uploadedByName: req.user.name || req.user.phone || '',
        createdAt: Date.now(), deleted: false
      };
      // step.attachmentsJson 只存引用（禁止再存 base64）；同 label 覆盖，不重复堆积
      const ref = { attachmentId: attId, docId: safeDocId, producerRole, label, name: fileName, at: Date.now(), size, mime, by: req.user.id };
      const idx = arr.findIndex(a => a && !a.deleted && a.label === label);
      if (idx >= 0) {
        const old = arr[idx] || {};
        if (old.attachmentId && data.attachments[old.attachmentId]) {
          const oldAtt = data.attachments[old.attachmentId];
          oldAtt.deleted = true;
          if (oldAtt.path) { try { storage.remove(oldAtt.path); } catch (e) { /* 清盘失败不阻断替换 */ } }
        }
        arr[idx] = ref;
      } else {
        arr.push(ref);
      }
      step.attachmentsJson = JSON.stringify(arr);
      step.updatedAt = Date.now();
      persist(); broadcast(p.id, 'step');
      broadcast(p.id, { type: 'document', projectId: p.id, docId: safeDocId, stepKey: step.key, producerRole, at: Date.now() });
      res.json({ ok: true, attachmentId: attId, label, size, count: arr.length, docId: safeDocId, producerRole });
    } catch (e) { fail(res, e); }
  });

  // ---------- 附件可查看：读取 / 下载某附件 ----------
  app.get('/api/multirole/project/:id/attachment/:attId', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      // 跨租户 IDOR：FORWARDER 不得读他公司项目附件（404 不泄露资源存在性）；
      // 与下方 canViewAttachment 的角色/可见性判据是 AND，不是二选一。
      if (!canAccessAttachmentProject(req.user, p)) throw httpError(404, 'not_found');
      const attId = req.params.attId;
      const att = (data.attachments || {})[attId];
      const roleSet = resolveRoles(p, req.user);
      let step, dataUrl, mime, size, fileName;
      if (att && !att.deleted && att.projectId === p.id) {
        step = findStep(p.id, att.stepKey)
          || Object.values(data.laneSteps || {}).find(s => s.projectId === p.id && !s.deleted && s.id === att.refId)
          || null;
        if (!canViewAttachment(req.user, p, step, roleSet)) throw httpError(403, 'forbidden');
        if (att.path) {
          const buf = storage.read(att.path);
          dataUrl = 'data:' + (att.mime || 'application/octet-stream') + ';base64,' + buf.toString('base64');
        } else if (att.data) {
          dataUrl = att.data;   // 旧 data.attachments 记录兼容
        } else if (att.storage === 'step-ref') {
          // 免登门户上传：字节只在 step.attachmentsJson 存一份（data.attachments 仅有元数据），
          // 经 canViewAttachment 判据通过后回读该引用，不复制字节。
          const legacy = legacyAttachment(p, attId);
          if (legacy) { dataUrl = legacy.dataUrl; fileName = legacy.name; }
        }
        mime = att.mime; size = att.size; fileName = fileName || att.fileName || att.label;
      } else {
        // 旧 laneSteps 引用项（仅带 data）：直接回该 data-URL，不迁移、不回写
        const legacy = legacyAttachment(p, attId);
        if (!legacy) throw httpError(404, 'not_found');
        step = legacy.step;
        if (!canViewAttachment(req.user, p, step, roleSet)) throw httpError(403, 'forbidden');
        dataUrl = legacy.dataUrl; mime = 'application/octet-stream'; size = 0; fileName = legacy.name;
      }
      if (!dataUrl) throw httpError(404, 'not_found');
      res.json({ ok: true, mime, size, fileName, dataUrl });
    } catch (e) { fail(res, e); }
  });

  // ---------- 附件列表：某步骤的附件元数据 + 可下载 url（不返回图片内容）----------
  app.get('/api/multirole/project/:id/step/:key/attachments', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      // 与附件读取端点同源的公司/项目归属守卫，别家公司 FORWARDER 不得列举本项目附件元数据。
      if (!canAccessAttachmentProject(req.user, p)) throw httpError(404, 'not_found');
      const step = findStep(p.id, req.params.key);
      if (!step) throw httpError(404, '步骤不存在');
      const roleSet = resolveRoles(p, req.user);
      if (!canViewAttachment(req.user, p, step, roleSet)) throw httpError(403, 'forbidden');
      const arr = parseJson(step.attachmentsJson, []);
      const list = arr.filter(a => a && !a.deleted).map(a => {
        const id = a.attachmentId || a.label || null;
        return {
          attachmentId: a.attachmentId || null,
          label: a.label, name: a.name, at: a.at, size: a.size, mime: a.mime,
          url: id ? '/api/multirole/project/' + p.id + '/attachment/' + encodeURIComponent(id) : null
        };
      });
      res.json({ ok: true, attachments: list });
    } catch (e) { fail(res, e); }
  });

  // ---------- 附件删除：软删 + 清盘 + 清引用 + 审计 note ----------
  app.delete('/api/multirole/project/:id/attachment/:attId', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      const attId = req.params.attId;
      const att = (data.attachments || {})[attId];
      const isStaff = req.user.role === 'ADMIN' || req.user.role === 'FORWARDER';
      const roleSet = resolveRoles(p, req.user);
      let step = null;
      if (att && !att.deleted && att.projectId === p.id) {
        step = findStep(p.id, att.stepKey)
          || Object.values(data.laneSteps || {}).find(s => s.projectId === p.id && !s.deleted && s.id === att.refId)
          || null;
      } else {
        // 兼容旧引用项（无 data.attachments 记录）
        step = Object.values(data.laneSteps || {}).find(s => s.projectId === p.id && !s.deleted
          && parseJson(s.attachmentsJson, []).some(a => a && !a.deleted && (a.attachmentId === attId || a.label === attId))) || null;
      }
      if (!step) throw httpError(404, 'not_found');
      // 仅归属方 / 货代可删；DONE/APPROVED 时仅货代可删
      const isOwner = roleSet.indexOf(step.ownerType) >= 0;
      if (!isStaff && !isOwner) throw httpError(403, 'forbidden');
      if ((step.status === 'DONE' || step.status === 'APPROVED') && !isStaff) throw httpError(409, 'step_locked');
      if (att && !att.deleted && att.projectId === p.id) {
        att.deleted = true;
        if (att.path) { try { storage.remove(att.path); } catch (e) { console.warn('[multirole] 删除附件文件失败:', attId); } }
      }
      const arr = parseJson(step.attachmentsJson, []);
      const kept = arr.filter(a => !(a && (a.attachmentId === attId || a.label === attId)));
      step.attachmentsJson = JSON.stringify(kept);
      step.note = (step.note ? step.note + ' | ' : '') + '删除留底：' + attId;
      step.updatedAt = Date.now();
      persist(); broadcast(p.id, 'step');
      res.json({ ok: true, count: kept.length });
    } catch (e) { fail(res, e); }
  });

  // ---------- 货代聚合视图（仅 FORWARDER/ADMIN）----------
  app.get('/api/multirole/project/:id/lanes', authUser, (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!(req.user.role === 'ADMIN' || req.user.role === 'FORWARDER')) throw httpError(403, 'forbidden');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      const view = multirole.getAggregateView(p.id);
      if (!view || view.error) throw httpError(404, (view && view.error) || 'not_found');
      res.json(view);
    } catch (e) { fail(res, e); }
  });

  // 外部角色专属工作台页面（与货代后台 /admin 分开，避免"看到一模一样的后台"）。
  app.get(['/role', '/role.html'], (req, res) => {
    res.sendFile(require('path').join(__dirname, 'public', 'role.html'));
  });

  // ---------- 我的协作工作台（外部角色登录首页）----------
  // 用户报障根因之一：外部角色登录后没有"我的项目"入口，只能拿到完整货代后台。
  // 本端点只返回「当前用户作为参与方的项目」，且逐项目复用 getRoleView 的隔离口径：
  //   · 只列 participant.userId === 我 的项目（跨公司/非参与项目一律不出现）
  //   · 每个项目带该用户在此项目的角色集合、红点数、我这泳道的待办/已完成数
  //   · 不返回任何节点字段/附件内容（那走 project/:id/view，按角色掩码）
  // 货代/管理员也可见：返回其负责的全部项目，但 role 固定 FORWARDER（与 resolveRoles 一致）。
  app.get('/api/multirole/my/projects', authUser, (req, res) => {
    try {
      const uid = req.user.id;
      const isStaff = req.user.role === 'ADMIN' || req.user.role === 'FORWARDER';
      const mine = [];
      Object.values(data.projects || {}).forEach(p => {
        if (!p || p.deleted) return;
        let roles;
        if (isStaff) {
          // 货代是中枢但不得跨公司：与附件端点用同一 canAccessAttachmentProject 判据收口，
          // 否则任意 FORWARDER 账号的「我的协作」会列出全库项目名/客户名（跨租户信息泄漏）。
          // ADMIN 恒放行；外部角色走下面的参与关系分支，不受此处影响。
          if (!canAccessAttachmentProject(req.user, p)) return;
          roles = ['FORWARDER'];
        } else {
          roles = multirole.rolesOfUser(p.id, uid);
          if (!roles.length) return;   // 非参与项目：完全不可见
        }
        // 逐角色汇总"我的泳道节点"状态（不动主干、不泄漏他方字段）。
        // 修复：审批方（如箱管 CARRIER_BOX）从不是 f_apply 的 ownerType，
        // 若先按 ownerType 过滤，箱管待审批节点会被整条排除、approvingCount 恒 0。
        // 正确口径 = 我是 owner 的节点 ∪ 我是审批方的节点（审批走 approvalFor）。
        const allLane = Object.values(data.laneSteps || {}).filter(s => s.projectId === p.id && !s.deleted);
        const mineLane = allLane.filter(s =>
          (s.ownerType && roles.indexOf(s.ownerType) >= 0) ||
          (s.approvalFor && roles.indexOf(s.approvalFor) >= 0));
        const approving = mineLane.filter(s => s.approvalFor && roles.indexOf(s.approvalFor) >= 0 && s.status === 'SUBMITTED');
        // pending 只算"我作为执行方且作为审批方均未完成"的节点；approving 单列，避免 SUBMITTED 双计。
        const pending = mineLane.filter(s =>
          !multirole.LANE_STATUS_DONE.has(String(s.status || 'TODO')) &&
          !(s.approvalFor && roles.indexOf(s.approvalFor) >= 0 && s.status === 'SUBMITTED'));
        const done = mineLane.filter(s => multirole.LANE_STATUS_DONE.has(String(s.status || 'TODO')));
        // 主干只读进度（仅计数，不下发字段）
        const spine = Object.values(data.steps || {})
          .filter(s => s.projectId === p.id && !s.deleted && s.lane == null);
        const spineDone = spine.filter(s => String(s.status) === 'DONE').length;
        mine.push({
          id: p.id,
          name: p.name || p.customerName || '未命名项目',
          customerName: p.customerName || '',
          tradeTerm: p.tradeTerm || '',
          stage: p.stage || '',
          roles,
          primaryRole: roles[0],
          roleTitle: multirole.roleLabel(roles[0]),
          pendingCount: pending.length,
          approvingCount: approving.length,
          doneCount: done.length,
          redDotCount: pending.length + approving.length,
          spine: { total: spine.length, done: spineDone }
        });
      });
      mine.sort((a, b) => (b.stage === 'ORDER') - (a.stage === 'ORDER') || b.redDotCount - a.redDotCount);
      const totals = mine.reduce((acc, p) => {
        acc.projects += 1; acc.pending += p.pendingCount; acc.approving += p.approvingCount; acc.done += p.doneCount;
        return acc;
      }, { projects: 0, pending: 0, approving: 0, done: 0 });
      res.json({ me: auth.publicUser(req.user), isStaff, projects: mine, totals });
    } catch (e) { fail(res, e); }
  });

  // ---------- 货代添加参与方（录入手机号即自动开户 + 补种泳道）----------
  app.post('/api/multirole/project/:id/participant', authUser, async (req, res) => {
    try {
      const p = data.projects[req.params.id];
      if (!p || p.deleted) throw httpError(404, 'not_found');
      if (!canWriteProject(req.user, p)) throw httpError(403, 'cross_tenant_forbidden');
      const b = req.body || {};
      const role = String(b.role || '').trim();
      if (!multirole.isExternalRole(role)) throw httpError(400, 'invalid_role');
      // 货代侧添加，要求具备本项目权限（owner/成员/管理员）
      const isOwner = p.ownerId === req.user.id;
      const isMember = Object.values(data.members).some(m => !m.deleted && m.projectId === p.id && m.userId === req.user.id);
      if (!(req.user.role === 'ADMIN' || req.user.role === 'FORWARDER' || isOwner || isMember)) throw httpError(403, 'forbidden');
      // OVERSEAS 条款校验前置（去硬编码 'DDP'）：非 DAP/DDP 一律 400，不补种 o_* 泳道、不产生半成品
      if (role === 'OVERSEAS') {
        const term = String(p.tradeTerm || '').toUpperCase();
        if (['DAP', 'DDP'].indexOf(term) < 0) throw httpError(400, 'invalid_trade_term_for_lane');
      }
      const r = multirole.ensureParticipant(p.id, role, b.name, b.phone, b.company);
      if (r.error) throw httpError(400, r.error);   // 含 A 组新增的 role_conflict
      if (role === 'OVERSEAS' || role === 'CUSTOMS') multirole.seedLaneSteps(p.id, Date.now(), p.tradeTerm);
      persist(); broadcast(p.id, 'participant');
      // —— 发账号：新开户后给协作方手机号发短信通知（含登录方式与项目分享码），并返回可复制凭据卡片数据 ——
      let sms = { sent: false, demo: false };
      const ph = r.participant && r.participant.phone;
      if (ph && r.created) {
        try {
          const siteBase = process.env.SITE_BASE_URL ? String(process.env.SITE_BASE_URL).replace(/\/$/, '') : (req.protocol + '://' + req.get('host'));
          const entryUrl = siteBase + '/p/' + p.shareCode;
          const text = '【辰运通】您被邀请参与项目《' + (p.name || '货运委托') + '》。请用手机号+短信验证码登录门户，并用分享码 ' + p.shareCode + ' 绑定本项目。入口：' + entryUrl;
          const { sms: smsClient } = require('./integrations');
          const sr = await smsClient.sendNotice(ph, text);
          sms = { sent: true, demo: !!(sr && sr.demo) };
        } catch (e) {
          console.warn('[participant] 开户短信发送失败（已降级，不阻断开户）：', (e && e.message) || e);
        }
      }
      const siteBase2 = process.env.SITE_BASE_URL ? String(process.env.SITE_BASE_URL).replace(/\/$/, '') : (req.protocol + '://' + req.get('host'));
      res.json({
        ok: true, participant: r.participant, created: !!r.created,
        account: {
          phone: ph,
          role: multirole.roleLabel(role),
          loginMethod: '手机号 + 短信验证码',
          shareCode: p.shareCode,
          entryUrl: siteBase2 + '/p/' + p.shareCode
        },
        sms
      });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 多方协同路由已注册（微信登录/角色视图/职责分离确认/附件落盘可回看/聚合视图/参与方开户）');
}

module.exports = register;
// 单据角色化复用同一套可见判据（routes-documents.js），不另写第二套权限逻辑。
module.exports.canViewAttachment = canViewAttachment;
module.exports.canAccessAttachmentProject = canAccessAttachmentProject; // 跨租户项目写/读守卫，供导出端点复用
module.exports.resolveRoles = resolveRoles;
module.exports.findStep = findStep;
