'use strict';
// 极简内存限流器：固定窗口计数，零第三方依赖（P1-2 安全加固）。
// 说明：单进程部署足够挡住绝大多数暴力破解 / 短信轰炸；若后续多实例横向扩展，
// 需把 store 换成外置存储（如 Redis）。当前服务为单进程，故保持无依赖实现。
class RateLimiter {
  constructor({ windowMs = 600000, max = 60 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.store = new Map();
  }

  /** 命中一次计数，返回 { allowed, remaining, retryAfter(秒) } */
  hit(key) {
    const now = Date.now();
    let rec = this.store.get(key);
    if (!rec || now - rec.start >= this.windowMs) {
      rec = { start: now, count: 0 };
      this.store.set(key, rec);
    }
    rec.count += 1;
    if (rec.count > this.max) {
      const retryAfter = Math.ceil((rec.start + this.windowMs - now) / 1000);
      return { allowed: false, remaining: 0, retryAfter };
    }
    return { allowed: true, remaining: this.max - rec.count, retryAfter: 0 };
  }

  /** 仅查询（不计数）：用于失败锁定预检，命中即挡，避免被锁定手机号仍可试密码 */
  peek(key) {
    const now = Date.now();
    const rec = this.store.get(key);
    if (!rec || now - rec.start >= this.windowMs) return { allowed: true, remaining: this.max, retryAfter: 0 };
    const remaining = Math.max(0, this.max - rec.count);
    return {
      allowed: rec.count <= this.max,
      remaining,
      retryAfter: rec.count > this.max ? Math.ceil((rec.start + this.windowMs - now) / 1000) : 0
    };
  }

  /** 周期清理过期键，避免内存泄漏（建议由调用方低频调用，如每分钟一次） */
  cleanup() {
    const now = Date.now();
    for (const [k, r] of this.store) if (now - r.start >= this.windowMs) this.store.delete(k);
  }
}

const envNum = (k, d) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

// —— 登录：① 按 IP 限流（挡同 IP 分布式洪泛）；② 按手机号失败锁定（挡单账户爆破）——
const loginIpLimiter = new RateLimiter({
  windowMs: envNum('AUTH_LOGIN_RATE_WINDOW_MS', 10 * 60 * 1000),
  max: envNum('AUTH_LOGIN_RATE_MAX', 60)
});
const loginFailLimiter = new RateLimiter({
  windowMs: envNum('AUTH_LOGIN_FAIL_WINDOW_MS', 15 * 60 * 1000),
  max: envNum('AUTH_LOGIN_FAIL_MAX', 5)
});

// —— 短信发送 / 短信登录：按 IP 限流（挡换号轰炸供应商，原 per-phone 冷却与日限仍保留）——
const smsSendIpLimiter = new RateLimiter({
  windowMs: envNum('AUTH_SMS_SEND_RATE_WINDOW_MS', 10 * 60 * 1000),
  max: envNum('AUTH_SMS_SEND_RATE_MAX', 60)
});
const smsLoginIpLimiter = new RateLimiter({
  windowMs: envNum('AUTH_SMS_LOGIN_RATE_WINDOW_MS', 10 * 60 * 1000),
  max: envNum('AUTH_SMS_LOGIN_RATE_MAX', 60)
});

// —— 对外公开接口（/api/open/v1/*）按 IP 限流 ——
// 前三期把 llms.txt / agent-manifest / MCP 全部开放，目的就是吸引 agent 流量。
// 但这也意味着一个失控的爬虫或一个死循环的 agent 能把单进程打满——
// 而这些端点此前**完全没有任何限流**。免登录 ≠ 无限量。
// 固定额度写死得很宽松（默认 300 次/分钟）：正常的 agent 调用远达不到，
// 只有真正的滥用才会被挡。想要更高配额，去自助申请一个 Key（见 routes-openapi）。
const openApiIpLimiter = new RateLimiter({
  windowMs: envNum('OPEN_API_RATE_WINDOW_MS', 60 * 1000),
  max: envNum('OPEN_API_RATE_MAX', 300)
});
// 自助申请密钥本身也要限流，否则申请接口自己就成了被刷的对象
const keyApplyIpLimiter = new RateLimiter({
  windowMs: envNum('KEY_APPLY_RATE_WINDOW_MS', 60 * 60 * 1000),
  max: envNum('KEY_APPLY_RATE_MAX', 5)
});

// —— 公开企业名录：按 IP 限流 ——
// 名录是只读公开页，默认 120 次/分钟，与开放接口的宽松额度同一量级。
// 2026-11-26：官网留资提交已下线，leadSubmitIpLimiter 一并移除。
const directoryIpLimiter = new RateLimiter({
  windowMs: envNum('DIRECTORY_RATE_WINDOW_MS', 60 * 1000),
  max: envNum('DIRECTORY_RATE_MAX', 120)
});

// 周期性清理，避免 Map 无限增长（内存泄漏）。由 server.js 起一个低频定时器驱动。
function cleanupAll() {
  [openApiIpLimiter, keyApplyIpLimiter, loginIpLimiter, loginFailLimiter, smsSendIpLimiter, smsLoginIpLimiter,
    directoryIpLimiter]
    .forEach(l => l.cleanup());
}

module.exports = {
  RateLimiter,
  loginIpLimiter,
  loginFailLimiter,
  smsSendIpLimiter,
  smsLoginIpLimiter,
  openApiIpLimiter,
  keyApplyIpLimiter,
  directoryIpLimiter,
  cleanupAll
};
