'use strict';
// ai-client.js — DeepSeek Chat Completions 调用 + 积分预扣/结算（2026-11-30）
//
// 铁律：
//   1. Key 只从 process.env.DEEPSEEK_API_KEY 读取，不落库、不进日志、不下发前端。
//      未配置 → 503 ai_not_configured，前端显示「管理员尚未配置 AI 服务」。
//   2. 调用前按最坏情况预扣（防并发刷穿），响应后按真实 usage 结算并释放差额；
//      超时/异常全额释放。白名单账号跳过扣费但仍记录真实用量。
//   3. Key 轮换只需改环境变量 + 重启服务，零代码改动。

const https = require('https');
const credits = require('./ai-credits');
const ledger = require('./ai-ledger');
const { persist } = require('./store');

const API_HOST = 'api.deepseek.com';
const API_PATH = '/chat/completions';
const DEFAULT_TIMEOUT = 60000;

// DSH 插件本地模式：DEEPSEEK_API_BASE 指向本机免费模型网关（如 http://127.0.0.1:18326/v1）时，
// 走 http + 自定义 base；未设置则保持官方 https 直连（原行为不变）。
function apiBase() { return (process.env.DEEPSEEK_API_BASE || '').trim().replace(/\/$/, ''); }
function apiModel(model) { return (process.env.DEEPSEEK_MODEL || '').trim() || model; }

function configured() { return !!(process.env.DEEPSEEK_API_KEY || '').trim(); }

/** 指纹只显示后 4 位，绝不回传明文 */
function keyFingerprint() {
  const k = (process.env.DEEPSEEK_API_KEY || '').trim();
  return k ? '****' + k.slice(-4) : '';
}

/** 真实 HTTP 调用（Node 原生 https，零依赖） */
function gatewayModels() {
  try { const raw = (process.env.DEEPSEEK_GATEWAY_MODELS || '').trim(); if (!raw) return []; return raw.split(',').map(s => s.trim()).filter(Boolean); } catch (_) { return []; }
}

/** 真实 HTTP 调用（Node 原生 https，零依赖） */
function requestOnce(messages, model, opts) {
  return new Promise((resolve, reject) => {
    const key = (process.env.DEEPSEEK_API_KEY || '').trim();
    if (!key) { const e = new Error('AI 服务未配置'); e.code = 'ai_not_configured'; e.status = 503; return reject(e); }
    const base = apiBase();
    const body = JSON.stringify({
      model: apiModel(model || 'deepseek-flash'),
      messages: messages || [],
      temperature: (opts && opts.temperature) !== undefined ? opts.temperature : 0.3,
      // 输出上限与预扣估算对齐：传多少就按多少预留，避免 actual 超 reserved 被截断
      max_tokens: (opts && opts.maxTokens) || 4096,
      stream: false
    });
    const useHttp = /^http:\/\//i.test(base);
    const reqOpts = base
      ? { protocol: useHttp ? 'http:' : 'https:', host: (new URL(base)).hostname, port: (new URL(base)).port || (useHttp ? 80 : 443), path: (new URL(base)).pathname.replace(/\/$/, '') + API_PATH, method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + key,
            'Content-Length': Buffer.byteLength(body)
          },
          timeout: (opts && opts.timeoutMs) || DEFAULT_TIMEOUT }
      : { host: API_HOST, path: API_PATH, method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + key,
            'Content-Length': Buffer.byteLength(body)
          },
          timeout: (opts && opts.timeoutMs) || DEFAULT_TIMEOUT };
    const req = (useHttp ? require('http') : https).request(reqOpts, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(raw); } catch (_) { /* 下方面对异常形状统一报错 */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && j) return resolve(j);
        const e = new Error('DeepSeek 调用失败');
        e.code = 'deepseek_upstream'; e.status = 502;
        e.upstreamStatus = res.statusCode;
        e.upstreamError = j && (j.error && (j.error.message || j.error.code)) || raw.slice(0, 200);
        // 绝不把 key 写进错误信息
        reject(e);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('DeepSeek 请求超时')); });
    req.on('error', e => { const err = new Error('DeepSeek 网络错误'); err.code = 'deepseek_network'; err.status = 502; err.cause = e && e.message; reject(err); });
    req.write(body);
    req.end();
  });
}

/** 带网关回退的真实调用：DEEPSEEK_GATEWAY_MODELS 逗号分隔的模型按序尝试，首个成功即返回。 */
async function request(messages, model, opts) {
  const gm = gatewayModels();
  const base = apiBase();
  if (!base || !gm.length) return requestOnce(messages, model, opts);
  let lastErr = null;
  for (const m of gm) {
    try { const saved = process.env.DEEPSEEK_MODEL; process.env.DEEPSEEK_MODEL = m; const r = await requestOnce(messages, model, opts); if (!saved) delete process.env.DEEPSEEK_MODEL; else process.env.DEEPSEEK_MODEL = saved; return r; }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('gateway models unavailable');
}

/**
 * 带积分计费的对话调用。
 * @param {object} ctx {user, companyId, purpose, jobId, maxInputTokens, maxOutputTokens, model}
 * @returns {object} { content, usage, charge, creditsCharged, balance }
 */
async function chat(messages, ctx) {
  ctx = ctx || {};
  const model = ctx.model || 'deepseek-flash';
  const companyId = ctx.companyId || (ctx.user && ctx.user.companyId) || '';
  const unlimited = credits.isCreditsUnlimited(ctx.user);
  const reserve = credits.reserveEstimate(model, ctx.maxInputTokens, ctx.maxOutputTokens);
  // 峰谷按【请求发起时刻】锚定：DeepSeek 以请求接收时刻计费，不能用响应时刻
  // （否则 03:59 发起、04:00 返回会被误判闲时，少扣一半）
  const requestAt = Date.now();
  // 固定档位用途（话术/方案/解析）：用户看到的就是要扣的数，预扣按高峰档兜底，
  // 结算按请求发起时刻的档位（闲3/峰6）。真实成本仍记录供对账，但不再按用量浮动扣。
  const fixed = credits.fixedCredits(ctx.purpose, requestAt);
  const reserveCredits = fixed ? credits.fixedPeak(ctx.purpose) : reserve.credits;
  const reqOpts = Object.assign({}, ctx, {
    maxTokens: ctx.maxOutputTokens || ctx.maxTokens || 4096
  });
  let reserved = 0;

  // 结构性防线：有公司才能计费；无公司的普通用户不应免费调用
  if (!unlimited && !companyId) {
    const e = new Error('账号未关联公司，无法使用 AI 服务');
    e.code = 'company_required'; e.status = 403; throw e;
  }
  if (!unlimited) reserved = ledger.reserve(companyId, reserveCredits, ctx.user && ctx.user.id, ctx.purpose || '');

  try {
    const reply = await request(messages, model, reqOpts);
    // usage 缺失/畸形：上游 2xx 但已产生真实费用 → 按预扣上限结算，绝不 0 扣
    const hasUsage = !!(reply && reply.usage && Number.isFinite(Number(reply.usage.prompt_tokens)));
    const missing = !hasUsage;
    const ch = missing
      ? credits.charge({ prompt_tokens: ctx.maxInputTokens || reserve.worst.tokens.uncachedTokens,
                         completion_tokens: ctx.maxOutputTokens || reserve.worst.tokens.outputTokens }, model, requestAt)
      : credits.charge(reply.usage, model, requestAt);
    const usage = missing ? credits.parseUsage(reply && reply.usage) : credits.parseUsage(reply.usage);
    // 固定档位：结算扣固定积分（用户看到的就是这个数）；usage 缺失不影响档位价。
    // 按量用途：沿用原逻辑，usage 缺失按预扣上限扣，绝不 0 扣。
    const finalCredits = fixed ? fixed.credits : (missing ? reserve.credits : ch.credits);
    if (!unlimited) {
      ledger.settle(companyId, reserved, finalCredits, {
        userId: ctx.user && ctx.user.id, jobId: ctx.jobId || '', purpose: ctx.purpose || '',
        model: ch.model, peak: ch.peak, tokens: usage, costYuan: ch.costYuan,
        breakdown: ch.breakdown, usageMissing: missing, fixed: !!fixed
      });
    } else {
      // 白名单：不扣积分，但仍落 usage 供对账（必须落盘，否则重启即丢）
      ledger.record(companyId, (ctx.user && ctx.user.id) || null, 0, 'AI_CALL_UNLIMITED', {
        model: ch.model, peak: ch.peak, costYuan: ch.costYuan, credits: finalCredits,
        purpose: ctx.purpose || '', usageMissing: missing, fixed: !!fixed
      });
      persist();
    }
    const content = reply && reply.choices && reply.choices[0] && reply.choices[0].message && reply.choices[0].message.content;
    return {
      content: typeof content === 'string' ? content : '',
      usage, charge: ch, creditsCharged: finalCredits, usageMissing: missing, fixed: !!fixed,
      balance: companyId ? ledger.view(companyId).available : null
    };
  } catch (e) {
    if (!unlimited && companyId && reserved) ledger.release(companyId, reserved, ctx.user && ctx.user.id);
    throw e;
  }
}

module.exports = { configured, keyFingerprint, request, chat };
