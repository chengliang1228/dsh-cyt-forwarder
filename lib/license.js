// 辰运通插件授权（离线 Ed25519 签名授权码）
// 授权码格式：CYT1.<base64url(payload JSON)>.<base64url(Ed25519 签名)>
// payload: { v:1, plan:"basic|pro|enterprise", to:"客户名", exp:"2027-12-31", seats:5, iat:"..." }
// 公钥内置在本文件；私钥由开发者保存（tools/license-issue.mjs 签发）。
import crypto from "node:crypto";

export const TRIAL_DAYS = 14;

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

export function verifyLicenseKey(key) {
  try {
    const s = String(key || "").trim();
    const parts = s.split(".");
    if (parts.length !== 3 || parts[0] !== "CYT1") return { ok: false, error: "格式不正确（应为 CYT1.<payload>.<sig>）" };
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const pub = crypto.createPublicKey(PUBLIC_KEY_PEM);
    const ok = crypto.verify(null, Buffer.from("CYT1." + parts[1]), pub, Buffer.from(parts[2], "base64url"));
    if (!ok) return { ok: false, error: "签名校验失败" };
    if (!payload || !payload.plan || TIER_RANK[payload.plan] === undefined) return { ok: false, error: "未知套餐：" + (payload && payload.plan) };
    if (payload.exp) {
      const end = Date.parse(payload.exp + "T23:59:59");
      if (!Number.isFinite(end) || end < Date.now()) return { ok: false, error: "已过期（" + payload.exp + "）", payload };
    }
    return { ok: true, payload };
  } catch (e) { return { ok: false, error: "授权码格式无效（请确认粘贴的是完整一行 CYT1.…）" }; }
}

export function licenseState(settings, now) {
  const s = settings || {};
  const nowMs = now || Date.now();
  let licenseError = "";
  if (s.licenseKey) {
    const v = verifyLicenseKey(s.licenseKey);
    if (v.ok) {
      const p = v.payload;
      return { plan: p.plan, planName: TIER_NAME[p.plan] || p.plan, source: "license", expiresAt: p.exp || "", to: p.to || "", seats: p.seats || 0, trialDaysLeft: 0 };
    }
    licenseError = v.error || "授权码无效";
  }
  const started = Number(s.trialStartedAt || 0);
  if (started) {
    const left = Math.ceil((started + TRIAL_DAYS * 86400000 - nowMs) / 86400000);
    if (left > 0) return { plan: "trial", planName: "试用期（全功能）", source: "trial", expiresAt: new Date(started + TRIAL_DAYS * 86400000).toISOString(), trialDaysLeft: left, licenseError };
  }
  return { plan: "free", planName: "免费版", source: "free", expiresAt: "", trialDaysLeft: 0, licenseError };
}

export function tierAllowed(state, tier) {
  const need = TIER_RANK[tier || "free"] || 0;
  if (!state) return need === 0;
  if (state.source === "trial") return true;
  return (TIER_RANK[state.plan] || 0) >= need;
}
