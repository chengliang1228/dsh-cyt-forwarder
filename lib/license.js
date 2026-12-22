// 辰运通插件授权（离线 Ed25519 签名授权码）
// 授权码格式：CYT1.<base64url(payload JSON)>.<base64url(Ed25519 签名)>
// payload: { v:1, plan:"basic|pro|enterprise", to:"客户名", exp:"2027-12-31", seats:5, iat:"..." }
// 公钥内置在本文件；私钥由开发者保存（tools/license-issue.mjs 签发）。
//
// 【本文件的定位，务必诚实】它是**离线**授权校验。拿得到源码的人可以改 TIER_RANK、改校验分支、
// 直接让 tierAllowed 返回 true。所以这里的每一条加固都只是「提高破解成本」，不是「防住破解」。
// 真正的防线必须在服务端（见报告《开源与盈利冲突及严苛质疑审计》§ 开源 vs 盈利）：
//   值钱的东西放服务端 + 在线激活/心跳 + 商业双许可。本文件负责把「改一个数字就能白嫖」
//   变成「要读懂签名与封存文件并重算 HMAC」，把时间成本从分钟级推到小时级。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const TRIAL_DAYS = 14;
// 试用期最高档：试用**不放开企业版**。企业版含私有部署 / 定制对接（EDI、码头）/ SLA / 培训，
// 那是真实交付成本，不做 14 天白送。旧代码 state.source==="trial" 时无条件 return true，
// 等于任何人不花钱就能用企业版 14 天——这是产品与成本口径的错，不是小问题。
export const TRIAL_MAX_TIER = "pro";

export const PLANS = [
  { key: "free", name: "免费版", price: 0, period: "永久", seats: 3, quota: "100MB",
    summary: "18 个公开工具 + 全部只读查询",
    features: ["18 个公开工具（报价穿透 / 目的港费用 / 企业信誉 / 港口情报 …）", "全部只读查询（订单 / 询价 / 单证 / 账单 / 理赔 / 报表）", "本地 data.json，数据不出本机"] },
  { key: "basic", name: "基础版", price: 2999, period: "年", seats: 10, quota: "5GB",
    summary: "免费版 + 全部业务写操作",
    features: ["免费版全部", "业务写操作：询价 → 订单 → 运单 → 单证 → 账单 / 发票 / 核销 → 理赔 → 仓储 → 待办审批 → 系统设置"] },
  { key: "pro", name: "专业版", price: 9999, period: "年", seats: 50, quota: "200GB",
    summary: "基础版 + 多方协同",
    features: ["基础版全部", "多方协同：客户门户分享码 / 干系人 / 司机免登录链接 / 报关行免登录链接 / 多角色泳道"] },
  { key: "enterprise", name: "企业版", price: null, period: "面议", seats: 0, quota: "面议",
    summary: "私有部署 + 定制对接 + SLA",
    features: ["专业版全部", "私有部署、定制对接（EDI / 码头）、SLA、培训"] },
];

export const TIER_RANK = { free: 0, basic: 1, pro: 2, enterprise: 3 };
export const TIER_NAME = { free: "免费版", basic: "基础版", pro: "专业版", enterprise: "企业版" };

const PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAhDwrjPjW0a9CxK3nw5OGlAu/izGM2hUrwin6ppY7f2Q=",
  "-----END PUBLIC KEY-----",
].join("\n");

// 公钥对象缓存：旧代码每次 verifyLicenseKey 都 createPublicKey，而 runTool 每次工具调用
// 都要过一遍授权 → 111 个工具被高频调用时白白重复解析 PEM。缓存一次即可。
let _pubKey = null;
function publicKey() {
  if (!_pubKey) _pubKey = crypto.createPublicKey(PUBLIC_KEY_PEM);
  return _pubKey;
}

// 有效期解析：只接受 YYYY-MM-DD 或完整 ISO 时间。
// 旧代码无条件拼 "T23:59:59" —— payload.exp 一旦已经是 "2030-12-31T10:00:00Z"，
// 拼出来就是非法日期 → !Number.isFinite(end) → **有效授权被误判为过期**。
function parseExp(exp) {
  const s = String(exp == null ? "" : exp).trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + "T23:59:59");
  return Date.parse(s);
}

function tierRank(v) {
  // Object.hasOwn 而非下标取值：plan="__proto__" 时 TIER_RANK["__proto__"] 返回 Object.prototype
  // （truthy），旧写法会把「未知套餐」放行。
  return Object.prototype.hasOwnProperty.call(TIER_RANK, v) ? TIER_RANK[v] : null;
}

/**
 * 校验授权码。**返回结构统一**：{ ok, payload, error, expired }
 * 旧代码过期分支额外带 payload、其余分支不带，调用方拿 payload 时要处处判空。
 * now 可注入（默认真实时钟），便于测试时钟回拨与过期。
 */
export function verifyLicenseKey(key, now) {
  const nowMs = Number.isFinite(now) ? Number(now) : Date.now();
  try {
    const s = String(key == null ? "" : key).trim();
    const parts = s.split(".");
    if (parts.length !== 3 || parts[0] !== "CYT1") {
      return { ok: false, payload: null, error: "格式不正确（应为 CYT1.<payload>.<sig>）", expired: false };
    }
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const ok = crypto.verify(null, Buffer.from("CYT1." + parts[1]), publicKey(), Buffer.from(parts[2], "base64url"));
    if (!ok) return { ok: false, payload: null, error: "签名校验失败", expired: false };
    if (!payload || typeof payload !== "object" || tierRank(payload.plan) === null) {
      return { ok: false, payload: null, error: "未知套餐：" + String(payload && payload.plan), expired: false };
    }
    // exp 必填：缺失 = 永久授权。签发端漏写 exp 时宁可报错让客户重新签，也不能默认终身有效。
    if (!payload.exp) {
      return { ok: false, payload: null, error: "授权码缺少有效期（exp），请重新签发", expired: false };
    }
    const end = parseExp(payload.exp);
    if (!Number.isFinite(end)) {
      return { ok: false, payload: null, error: "有效期格式非法：" + String(payload.exp).slice(0, 40), expired: false };
    }
    if (end < nowMs) {
      return { ok: false, payload: payload, error: "已过期（" + payload.exp + "）", expired: true };
    }
    // seats 只透传不强制：插件侧没有账号/席位占用数据源（本地 data.json 无登录态映射到授权席位），
    // 虚报 seats 不带来授权提升。这里不假装「已校验席位」。
    return { ok: true, payload: payload, error: "", expired: false };
  } catch (e) {
    return { ok: false, payload: null, error: "授权码格式无效（请确认粘贴的是完整一行 CYT1.…）", expired: false };
  }
}

// ===== 试用起始时间封存（防「改一个数字无限重置 14 天试用」）=====
// settings.json 里的 trialStartedAt 是明文数字，旧代码只读它：改一个数字就能重新开始 14 天
// 全功能试用，这是**最廉价的绕过路径**。现在把起始时间同时写进数据目录下一份独立文件
// .trial，并用 HMAC 盖章；读取时以封存值为准，settings 里被改大改小都不认
// （改小 = 伪造更早起始 = 多拿天数，必须拒绝）。
// 诚实说明：HMAC 密钥与源码同在本机，拿得到源码的人总能重算签名 —— 这条只把成本从
//「改一个数字」提高到「找到隐藏文件并理解签名」。要真防住，只能服务端在线校验（见报告）。
const STATE_DIR = path.join(os.homedir(), ".dsh", "plugins-data", "dsh-cyt-forwarder");
const TRIAL_FILE = path.join(STATE_DIR, ".trial");

function trialSeal(startedAt, installId) {
  return crypto.createHmac("sha256", PUBLIC_KEY_PEM + "|" + installId)
    .update("trial:" + startedAt)
    .digest("base64url")
    .slice(0, 40);
}

// 返回 { status:"ok"|"absent"|"tampered", startedAt, installId }
// 关键区分：**文件不存在**（首次安装，可以开新试用）与**文件存在但签名失效**（有人改过，
// 绝不能再开一次新试用）。旧逻辑两者都返回 null —— 等于「改坏封存文件 = 白拿一个新 14 天试用」，
// 那比不封存还糟。现在 tampered 会走拒绝分支。
function readTrialFile() {
  if (!fs.existsSync(TRIAL_FILE)) return { status: "absent" };
  let j = null;
  try { j = JSON.parse(fs.readFileSync(TRIAL_FILE, "utf8")); }
  catch (e) { return { status: "tampered" }; }   // 存在但读不出/不是 JSON = 被动过
  if (!j || typeof j !== "object") return { status: "tampered" };
  const startedAt = Number(j.startedAt);
  const installId = String(j.installId || "");
  if (!Number.isFinite(startedAt) || startedAt <= 0 || !installId) return { status: "tampered" };
  if (j.seal !== trialSeal(startedAt, installId)) return { status: "tampered" };   // 签名不符 = 被改过
  return { status: "ok", startedAt, installId };
}

function writeTrialFile(startedAt, installId) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(TRIAL_FILE, JSON.stringify({
      v: 1, startedAt, installId, seal: trialSeal(startedAt, installId), sealedAt: new Date().toISOString(),
    }, null, 2), "utf8");
    return true;
  } catch (e) {
    return false;   // 写不了不阻塞（只读目录等场景），退回「用 settings 里的值」
  }
}

function ensureInstallId() {
  const r = readTrialFile();
  if (r.status === "ok" && r.installId && r.installId.length >= 16) return r.installId;
  try { return crypto.randomBytes(16).toString("hex"); }
  catch (e) { return String(Date.now()) + Math.random().toString(16).slice(2); }
}

/**
 * 取得试用起始时间（毫秒）。返回 0 表示「没有可用试用」。
 * 优先级：已封存的 .trial > settings.trialStartedAt（首次用它封存） > 从现在开始。
 */
function syncSettingsTrial(value) {
  try {
    if (!fs.existsSync(SETTINGS_HINT.file)) return;
    const raw = JSON.parse(fs.readFileSync(SETTINGS_HINT.file, "utf8"));
    if (raw && typeof raw === "object" && Number(raw.trialStartedAt || 0) !== value) {
      raw.trialStartedAt = value;
      fs.writeFileSync(SETTINGS_HINT.file, JSON.stringify(raw, null, 2), "utf8");
    }
  } catch (e) { /* 纠正失败不阻塞：封存值仍是权威 */ }
}

function resolveTrialStart(s, rawNow) {
  const fromSettings = Number((s && s.trialStartedAt) || 0);
  const r = readTrialFile();

  if (r.status === "ok") {
    // 已封存 → 以封存值为准。settings 被改大改小都不认：
    //   改小 = 伪造更早起始 = 多拿天数；改大/清零 = 想重开试用。两者都拒绝。
    if (fromSettings !== r.startedAt) syncSettingsTrial(r.startedAt);
    return r.startedAt;
  }

  if (r.status === "tampered") {
    // 封存文件被改坏：**不得开新试用**。只接受 settings 里已有的起始时间（并重新封存）；
    // settings 也没有 → 直接判定无试用（免费版）。改坏文件拿不到任何好处。
    if (fromSettings > 0) { writeTrialFile(fromSettings, ensureInstallId()); return fromSettings; }
    return 0;
  }

  // status === "absent"：首次安装。settings 里若已记录起始时间（老版本升级上来）沿用它，
  // 否则从现在开始，并立即封存。
  const started = fromSettings > 0 ? fromSettings : rawNow;
  writeTrialFile(started, ensureInstallId());
  return started;
}

// settings.json 路径由 index.js 持有；这里用同名推导，避免 license.js 反向依赖 index.js。
const SETTINGS_HINT = { file: path.join(STATE_DIR, "settings.json") };

/**
 * 授权状态。now 可注入（测试用）。
 * 返回结构固定：{ plan, planName, source, expiresAt, to, seats, trialDaysLeft, trialStartedAt,
 *                licenseError, payload, clockRollback }
 */
export function licenseState(settings, now) {
  const s = settings || {};
  const rawNow = Number.isFinite(now) ? Number(now) : Date.now();
  const lastSeen = Number(s.lastSeenAt || 0);
  // 时钟回拨防护：把「用于判定的当前时间」抬到已见过的最大值。用户把系统时间往回调，
  // 不能延长试用期、也不能让已过期的授权「复活」。lastSeenAt 由调用方按 max(now, lastSeen) 写回。
  const clockRollback = lastSeen > 0 && rawNow + 60000 < lastSeen;
  const nowMs = Math.max(rawNow, lastSeen);

  let licenseError = "";
  let payload = null;

  if (s.licenseKey) {
    const v = verifyLicenseKey(s.licenseKey, nowMs);
    if (v.ok) {
      const p = v.payload;
      return {
        plan: p.plan, planName: TIER_NAME[p.plan] || String(p.plan), source: "license",
        expiresAt: String(p.exp || ""), to: String(p.to || ""), seats: Number(p.seats || 0),
        trialDaysLeft: 0, trialStartedAt: 0, licenseError: "", payload: p, clockRollback,
      };
    }
    licenseError = v.error || "授权码无效";
    payload = v.payload || null;
  }

  const started = resolveTrialStart(s, rawNow);
  if (started) {
    const left = Math.ceil((started + TRIAL_DAYS * 86400000 - nowMs) / 86400000);
    if (left > 0) {
      return {
        plan: "trial", planName: "试用期（" + (TIER_NAME[TRIAL_MAX_TIER] || TRIAL_MAX_TIER) + " 档，共 " + TRIAL_DAYS + " 天）",
        source: "trial", expiresAt: new Date(started + TRIAL_DAYS * 86400000).toISOString(),
        to: "", seats: 0, trialDaysLeft: left, trialStartedAt: started,
        licenseError, payload, clockRollback,
      };
    }
  }
  return {
    plan: "free", planName: "免费版", source: "free", expiresAt: "", to: "", seats: 0,
    trialDaysLeft: 0, trialStartedAt: started, licenseError, payload, clockRollback,
  };
}

export function tierAllowed(state, tier) {
  const need = tierRank(tier || "free") || 0;
  if (!state) return need === 0;
  if (state.source === "trial") return (tierRank(TRIAL_MAX_TIER) || 0) >= need;
  return (tierRank(state.plan) || 0) >= need;
}
