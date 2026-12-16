'use strict';
// Agent 时代 · L3 可执行层：MCP 传输层（HTTP POST /api/mcp，JSON-RPC 2.0）
//
// 端点选择说明：
//   标准 MCP 常用 stdio / SSE / Streamable HTTP。这里选「普通 HTTP POST + JSON-RPC」，
//   因为它零额外依赖、可直接被任何能发 POST 的 agent 调用，也便于复用既有鉴权与限流。
//   需要 stdio 的场景（本地 Claude Desktop 之类）可用 `node mcp-stdio.js`。
//
// 鉴权分层（关键设计）：
//   公开工具（穿透/评分/比价/基准/参考运价）→ 无需凭证，agent 可零门槛试用；
//   私有工具（订单跟踪）→ 需 X-Api-Key 与对应 scope。
//   理由：开放接口的密钥目前仍需人工签发，如果连"先试一下"都要走人工流程，
//   agent 会直接流失。让最有价值的信号层免费可见，把凭证门槛放在真正敏感的数据上。
const crypto = require('crypto');
const { data } = require('./store');
const mcp = require('./mcp');
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const { visibleProjectIds } = notify;

// 简单的进程内限流：按 API Key（无 Key 时按 IP）计数，防止被刷
const MCP_RATE_WINDOW_MS = 60000;
const MCP_RATE_LIMIT = Number(process.env.MCP_RATE_PER_MIN) || 120;
const buckets = new Map();
function rateOk(id) {
  const now = Date.now();
  const b = buckets.get(id);
  if (!b || (now - b.start) >= MCP_RATE_WINDOW_MS) { buckets.set(id, { start: now, count: 1 }); return true; }
  if (b.count >= MCP_RATE_LIMIT) return false;
  b.count += 1;
  return true;
}
// 定期清理过期桶，避免长时间运行后 Map 无限增长
setInterval(() => {
  const now = Date.now();
  buckets.forEach((v, k) => { if (now - v.start >= MCP_RATE_WINDOW_MS) buckets.delete(k); });
}, MCP_RATE_WINDOW_MS).unref();

function keyHash(k) { return crypto.createHash('sha256').update(String(k)).digest('hex'); }

/** 解析请求中的 API Key（可选）。有则校验，无则视为匿名——匿名仍可用公开工具。 */
function buildCtx(req) {
  const k = String(req.headers['x-api-key'] || '');
  let apiKeyValid = false, key = null;
  if (k) {
    const kh = keyHash(k);
    // P2-8 修复：除 enabled / 未吊销外，必须校验 expiresAt——过期自助 Key 不能再当作有效凭证。
    const notExpired = x => !x.expiresAt || x.expiresAt > Date.now();
    key = Object.values(data.apiKeys || {}).find(x => x && x.keyHash === kh && x.enabled && !x.revokedAt && notExpired(x))
      || Object.values(data.apiKeys || {}).find(x => x && !x.keyHash && x.key === k && x.enabled && !x.revokedAt && notExpired(x));
    apiKeyValid = !!key;
  }
  const apiUser = key ? (data.users[key.createdBy] || null) : null;
  return {
    apiKeyValid,
    hasScope: scope => !!(key && Array.isArray(key.scopes) && key.scopes.indexOf(scope) >= 0),
    visibleProjectIds: () => (apiUser ? visibleProjectIds(apiUser) : null),
    // 私有工具（如客户信用与垫资风控）必须在调用方自己的公司范围内计算，不可跨租户
    companyId: (apiUser && apiUser.companyId) || ''
  };
}

function register(app) {
  // GET：自描述，便于 agent 先探测服务端存在与协议版本
  app.get('/api/mcp', (req, res) => {
    res.json({
      jsonrpc: '2.0', serverInfo: mcp.SERVER_INFO, protocolVersion: mcp.PROTOCOL_VERSION,
      transport: 'http-post',
      usage: 'POST 一个 JSON-RPC 2.0 请求体。方法：initialize / tools/list / tools/call / resources/list / resources/read / ping',
      publicTools: mcp.TOOLS.filter(t => t.public).map(t => t.name),
      privateTools: mcp.TOOLS.filter(t => !t.public).map(t => t.name),
      note: '公开工具无需凭证；私有工具需 X-Api-Key 头。'
    });
  });

  app.post('/api/mcp', wrapAsync(async (req, res) => {
    const ctx = buildCtx(req);
    const rid = ctx.apiKeyValid ? 'key:' + String(req.headers['x-api-key'] || '').slice(-4) : ('ip:' + (req.ip || 'unknown'));
    if (!rateOk(rid)) {
      res.set('Retry-After', '60');
      return res.status(429).json({ jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate_limited' } });
    }
    const body = req.body;
    try {
      // 支持批量（JSON-RPC batch）：数组逐条处理，逐条返回
      if (Array.isArray(body)) {
        if (body.length > 20) return res.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch too large (max 20)' } });
        const out = [];
        for (const m of body) out.push(await mcp.handleMessage(m, ctx));
        return res.json(out);
      }
      const out = await mcp.handleMessage(body, ctx);
      // 通知类请求（无 id）按协议不回响应体
      if (out === null || out === undefined) return res.status(204).end();
      res.json(out);
    } catch (e) {
      res.json({ jsonrpc: '2.0', id: (body && body.id) || null, error: { code: -32603, message: 'Internal error' } });
    }
  }));

  console.log('[routes] MCP 端点已注册（POST /api/mcp，公开工具 ' +
    mcp.TOOLS.filter(t => t.public).length + ' 个，私有工具 ' + mcp.TOOLS.filter(t => !t.public).length + ' 个）');
}

module.exports = register;
