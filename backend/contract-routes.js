// 合同模块 + 项目编辑路由（独立文件，由 server.js 末尾 require 注入，不改动 server.js 主体）
// GET  /api/projects/:pid/contract  读取合同
// PUT  /api/projects/:pid/contract  保存/签署合同（文本、客户签名、电子章、状态）
// PUT  /api/projects/:pid           编辑项目（名称/客户简称）
const { data, persist } = require('./store');
const { verifyToken } = require('./auth');

data.contracts = data.contracts || {}; // projectId -> contract

function guard(req, res) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  let payload = null;
  try { payload = token ? verifyToken(token) : null; } catch (e) { payload = null; }
  if (!payload) { res.status(401).json({ error: 'unauthorized' }); return null; }
  const uid = payload.uid || payload.id;
  const pid = req.params.pid;
  const project = data.projects[pid];
  if (!project || project.deleted) { res.status(404).json({ error: 'project not found' }); return null; }
  const member = Object.values(data.members).find(
    m => m.projectId === pid && m.userId === uid && !m.deleted
  );
  if (!member && project.ownerId !== uid) { res.status(403).json({ error: 'forbidden' }); return null; }
  const role = project.ownerId === uid ? 'OWNER' : (member ? member.roleInProject : null);
  return { uid, project, role };
}

// 合同可写字段白名单（防任意字段注入；公司章/法代签只能由内部用户写）
const CONTRACT_FIELDS = ['content', 'title', 'status', 'terms', 'companyName', 'companyAddr', 'companyContact', 'companyPhone',
  'clientName', 'clientCode', 'clientAddr', 'clientPhone', 'clientContact', 'clientSignName',
  'clientSignPng', 'clientStampPng', 'companyStampPng', 'legalSignPng', 'companyStamped', 'clientSignedAt', 'clientInfoAt', 'signedAt'];
// 图片字段只接受 data:image 的 base64 data URL 或裸 base64（管理端存储格式）；
// 两者都排除 javascript:/HTML 注入（裸 base64 字符集不含 : < > " ' 等），防存储型 XSS。
function isImgDataUrl(v) {
  if (typeof v !== 'string' || !v) return false;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(v)) return true;
  return /^[A-Za-z0-9+/=\s]+$/.test(v) && v.length > 20;
}

module.exports = function register(app) {
  app.put('/api/projects/:pid', (req, res) => {
    const g = guard(req, res); if (!g) return;
    if (g.role === 'CLIENT') return res.status(403).json({ error: 'forbidden' }); // 客户不可改订单名称/客户名
    const { name, customerName, serviceTypes } = req.body || {};
    if (name !== undefined) g.project.name = String(name);
    if (customerName !== undefined) g.project.customerName = String(customerName);
    if (serviceTypes !== undefined) {
      g.project.serviceTypes = Array.isArray(serviceTypes)
        ? serviceTypes.filter(s => typeof s === 'string').slice(0, 12) : [];
    }
    g.project.updatedAt = Date.now();
    persist();
    res.json({ project: g.project });
  });

  app.get('/api/projects/:pid/contract', (req, res) => {
    const g = guard(req, res); if (!g) return;
    res.json({ contract: data.contracts[req.params.pid] || null });
  });

  app.put('/api/projects/:pid/contract', (req, res) => {
    const g = guard(req, res); if (!g) return;
    // 客户只能通过门户签署（/api/portal/:code/contract/sign），不能直接改合同（防伪造公司章/签署状态）
    if (g.role === 'CLIENT') return res.status(403).json({ error: 'forbidden_client_use_portal' });
    const body = req.body || {};
    const c = Object.assign({}, data.contracts[req.params.pid] || {});
    for (const k of CONTRACT_FIELDS) {
      if (body[k] === undefined) continue;
      if (/Png$/.test(k)) {
        const v = body[k];
        if (v !== '' && v != null && !isImgDataUrl(v)) return res.status(400).json({ error: 'invalid_image' });
        c[k] = v || '';
      } else {
        c[k] = body[k];
      }
    }
    c.projectId = req.params.pid;
    c.updatedAt = Date.now();
    data.contracts[req.params.pid] = c;
    persist();
    try {
      if (global.__broadcast) global.__broadcast(req.params.pid, { type: 'changed', projectId: req.params.pid, entity: 'contract', id: req.params.pid, at: Date.now() });
    } catch (e) { /* ignore */ }
    res.json({ contract: c });
  });

  console.log('[routes] 合同/项目编辑路由已注册');
};
