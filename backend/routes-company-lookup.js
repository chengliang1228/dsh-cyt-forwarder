'use strict';
// 企业名称联想（企查查 MCP）后端代理 —— 注册页「公司全称输入几个字 → 下拉候选 → 点选自动填 18 位 USCC」数据源。
//
// 设计约束（务必保持）：
//   ① 零副作用：require 本文件只返回 register(app) 函数，不在模块加载时读库/发请求/改 data.json。
//   ② 零循环依赖：只用 node 内置模块，不 require integrations / store / ratelimit。
//   ③ 绝不硬编码/打印/回传 Token：Bearer Token 仅从 process.env.QCC_BEARER 读，日志不输出。
//   ④ 绝不 500 崩注册页：所有失败路径统一 200 + {available:false, items:[], reason}。
//   ⑤ 只回 name + uscc 两个字段，不回传其它工商敏感信息。
//
// 数据源：企查查 MCP（qcc-company Server）的 get_company_by_query 工具，走 MCP streamable HTTP：
//   POST {url} 依次 initialize → notifications/initialized → tools/call(name=get_company_by_query, {searchKey})
//   响应是 text/event-stream，解析 data: 行的 JSON-RPC 消息，取 result.content[].text 里的业务 JSON。
//
// 接口契约：POST /api/company-lookup  body {keyword:string}
//   200 有结果：{available:true,  items:[{name,uscc}, ...]}（最多 8 条）
//   200 未配置：{available:false, items:[], reason:'not_configured'}
//   200 失败  ：{available:false, items:[], reason:'upstream_error'}
//   200 限流  ：{available:false, items:[], reason:'rate_limited'}
//   400 入参  ：{error:'invalid_keyword'}

const TIMEOUT_MS = 6000;
const MAX_ITEMS = 8;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 30;              // 每 IP 每分钟最多 30 次，防刷企查查额度
const USCC_RE = /^[0-9A-Z]{18}$/; // 统一社会信用代码：18 位数字+大写字母
const DEFAULT_MCP_URL = 'https://agent.qcc.com/mcp/company/stream';
const CLIENT_INFO = { name: 'chenyuntong-register', version: '1.0' };
const PROTOCOL_VERSION = '2025-03-26';

// 简易 per-IP 限流（进程内，零依赖；重启清零）
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let rec = hits.get(ip);
  if (!rec || now >= rec.resetAt) {
    rec = { count: 0, resetAt: now + RATE_WINDOW_MS };
    hits.set(ip, rec);
    if (hits.size > 5000) for (const [k, v] of hits) { if (now >= v.resetAt) hits.delete(k); }
  }
  rec.count++;
  return rec.count > RATE_MAX;
}
function clientIp(req) {
  const xf = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return xf || (req.ip || '') || (req.socket && req.socket.remoteAddress) || 'unknown';
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try { return await fetch(url, Object.assign({ signal: ctrl.signal }, opts)); }
  finally { clearTimeout(timer); }
}

/** 一次 MCP POST；返回解析后的 JSON-RPC 消息数组（SSE data: 行）。 */
async function mcpPost(url, bearer, body) {
  const resp = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Authorization': bearer
    },
    body: JSON.stringify(body)
  }, TIMEOUT_MS);
  if (!resp.ok) throw new Error('mcp_http_' + resp.status);
  const text = await resp.text();
  const msgs = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t.startsWith('data:')) {
      const payload = t.slice(5).trim();
      if (!payload) continue;
      try { msgs.push(JSON.parse(payload)); } catch (e) { /* 忽略非 JSON data 行 */ }
    } else if (t.startsWith('{')) {
      // 兼容直接返回 JSON（非 SSE）的实现
      try { msgs.push(JSON.parse(t)); } catch (e) {}
    }
  }
  return msgs;
}

/** 从 tools/call 的 JSON-RPC 结果里取业务 JSON（企查查返回 content[0].text 是一个 JSON 字符串）。 */
function extractCompanies(msgs) {
  for (const m of msgs) {
    const r = m && m.result;
    if (!r || !Array.isArray(r.content)) continue;
    for (const c of r.content) {
      if (!c || c.type !== 'text' || typeof c.text !== 'string') continue;
      let biz;
      try { biz = JSON.parse(c.text); } catch (e) { continue; }
      if (!biz || typeof biz !== 'object') continue;
      // 企查查「企业信息」有两种形态：模糊搜索返回数组；唯一精确匹配返回单个对象。
      // 只认数组会把精确匹配误判为上游错误，导致输入完整公司名时联想下拉不出来（2026-11-23 实测修复）。
      const arr = biz['企业信息'] || biz.企业信息 || biz.items || biz.result || biz.data;
      if (Array.isArray(arr)) return arr;
      if (arr && typeof arr === 'object' && (arr['企业名称'] || arr.name)) return [arr];
    }
  }
  return null;
}

function mapItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw['企业名称'] || raw.name || raw.CompanyName || raw.companyName || '').trim();
  const uscc = String(raw['统一社会信用代码'] || raw.uscc || raw.creditCode || raw.CreditCode || '').trim().toUpperCase();
  if (!name || !USCC_RE.test(uscc)) return null;
  return { name, uscc };
}

module.exports = function register(app) {
  app.post('/api/company-lookup', async (req, res) => {
    const keyword = String((req.body && req.body.keyword) || '').trim().slice(0, 100);
    if (keyword.length < 2) return res.status(400).json({ error: 'invalid_keyword' });
    if (rateLimited(clientIp(req))) return res.json({ available: false, items: [], reason: 'rate_limited' });

    const bearer = String(process.env.QCC_BEARER || '').trim();
    if (!bearer) return res.json({ available: false, items: [], reason: 'not_configured' });
    const url = String(process.env.QCC_MCP_URL || DEFAULT_MCP_URL).trim();

    try {
      // MCP 握手：initialize → initialized 通知（SSE 端点无状态，每次都做）
      await mcpPost(url, bearer, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }
      });
      await mcpPost(url, bearer, { jsonrpc: '2.0', method: 'notifications/initialized' });

      // 调企业名模糊搜索工具
      const msgs = await mcpPost(url, bearer, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'get_company_by_query', arguments: { searchKey: keyword } }
      });
      const raws = extractCompanies(msgs);
      if (raws === null) return res.json({ available: false, items: [], reason: 'upstream_error' });

      const seen = new Set();
      const items = [];
      for (const raw of raws) {
        const item = mapItem(raw);
        if (!item || seen.has(item.uscc)) continue;
        seen.add(item.uscc);
        items.push(item);
        if (items.length >= MAX_ITEMS) break;
      }
      // 配置正常且上游可达（即便无匹配）→ available:true
      return res.json({ available: true, items });
    } catch (e) {
      // 网络异常 / 超时 / 解析失败统一降级，不打印任何 Token 相关信息
      return res.json({ available: false, items: [], reason: 'upstream_error' });
    }
  });
};
