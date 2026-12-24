import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PLANS, TRIAL_DAYS, TRIAL_MAX_TIER, licenseState, verifyLicenseKey, tierAllowed, TIER_NAME } from "./license.js";
import { createAgentBridge } from "./agent-bridge.js";

const NAME = "dsh-cyt-forwarder";
// 版本号单一来源：package.json / dsh-plugin.json / README / PROTOCOL 与它保持一致（当前 0.8.0）。
const VERSION = "0.8.0";
// CSRF 加固（0.6.2）：RPC/STREAM 是无 Cookie 的同源 POST 端点。带 Origin 且与本服务
// 不同源、或 Sec-Fetch-Site=cross-site 的请求一律 403 —— 网页上的第三方脚本不该能替用户
// 调 authToken 拿后端 JWT、或直接跑写工具。无 Origin 的非浏览器客户端不受影响。
function crossOrigin(req) {
  if (String((req.headers || {})["sec-fetch-site"] || "") === "cross-site") return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host !== String(req.headers.host || ""); } catch { return true; }
}
const RPC_PATH = "/dsh-cyt-forwarder/api/rpc";
const STREAM_PATH = "/dsh-cyt-forwarder/api/agent-stream";
const DEFAULT_PORT = 3001;
const HOME = typeof os.homedir === "function" ? os.homedir() : String(process.env.USERPROFILE || "");
const DEFAULT_DATA_FILE = path.join(HOME, ".dsh", "plugins-data", "dsh-cyt-forwarder", "data.json");
// 后端身份校验（曾缺失）：此前只看「这个端口上 /api/health 返回 ok」，于是任何返回 {ok:true} 的
// 服务、甚至另一个数据集的 cyt-forwarder 实例，都会被当成自己的后端——插件就会把别人/演示数据
// 当成用户自己的业务数据（实测同一端口先后返回 85 单与 0 单，根因即在此）。
// 现在用「数据文件路径指纹」做硬校验：后端回报的 dataFp 必须等于本插件配置的 dataFile 指纹。
const BACKEND_TOKEN = (() => { try { return crypto.randomBytes(16).toString("hex"); } catch { return String(Date.now()) + Math.random().toString(16).slice(2); } })();
function dataFingerprint(file) {
  try { return crypto.createHash("sha256").update(String(file || "")).digest("hex").slice(0, 16); } catch { return ""; }
}
// 远程服务模式：开源仓库只保留「客户端 + 协议」，业务引擎跑在服务器端。
// 配了 serverUrl（settings.json）或 CYT_SERVER_URL（环境变量）就直连服务器，本机不再 spawn backend。
// 没配则沿用本地模式：拉起随包/随安装目录的 backend/server.js（单机自用）。
// 这里直接读 settings 文件，不依赖 factory 内的 settings()（模块级作用域拿不到它）。
function remoteTarget() {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch { s = null; }
  const raw = String((s && s.serverUrl) || process.env.CYT_SERVER_URL || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const prefix = (u.pathname || "/").replace(/\/$/, "");
    return {
      proto: u.protocol, host: u.hostname,
      port: u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80),
      prefix: prefix === "/" ? "" : prefix,
      origin: u.origin
    };
  } catch { return null; }
}

const STATE_DIR = path.join(HOME, ".dsh", "plugins-data", "dsh-cyt-forwarder");
const SETTINGS_FILE = path.join(STATE_DIR, "settings.json");
const MEMORY_FILE = path.join(STATE_DIR, "memory.json");
const ARTIFACT_DIR = path.join(STATE_DIR, "artifacts");
// 只读业务引擎：由本插件按需静默拉起，绝不打开浏览器。
const BACKEND_SERVER = path.join(HOME, ".dsh", "profiles", "desktop", "node_modules", "dsh-cyt-forwarder", "backend", "server.js");
// 旧代码把开发者本机的 D:\ 盘绝对路径当兜底：装到别人机器上这个路径不存在，
// backendServerPath() 会返回一个不存在的文件，spawn 以 ENOENT 失败，报错还看不出所以然。
// 现改为按插件自身位置（import.meta.url）解析包内 backend —— 与安装位置无关。
const BACKEND_SERVER_SELF = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "backend", "server.js");
function backendServerPath() {
  const cands = [BACKEND_SERVER, BACKEND_SERVER_SELF];
  for (const p of cands) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  throw new Error("找不到本地业务引擎 backend/server.js（已查安装目录与插件自身目录 " + BACKEND_SERVER_SELF + "）。本仓库 0.6.1 起只发布客户端与协议：请改用远程模式——在「设置 → 服务器地址」填写 serverUrl（或设置环境变量 CYT_SERVER_URL），或单独安装业务引擎包。");
}

export const inject = ["webServer", "tools"];

const DEFAULT_SETTINGS = { autoOpen: true, port: DEFAULT_PORT, dataFile: DEFAULT_DATA_FILE, themeAccent: "", provider: "", model: "", serverUrl: "" };

const F = (key, label, type, required, options) => (options ? { key, label, type, required, options } : { key, label, type, required });

// 固定工具白名单：路径只能来自这里，不接受调用方传入任意 URL。
const TOOL_DEFS = [
  { id: "quotexray", name: "报价穿透", group: "报价", method: "POST", path: "/api/open/v1/quote/xray",
    description: "拆开一份报价，逐项识别裸价、目的港未披露、附加费无依据等风险。",
    fields: [F("items", "费用项 JSON 数组：[{label,amount,currency,note}]", "array", true), F("tradeTerm", "贸易条款，如 CIF", "string", false), F("currency", "币种", "string", false)] },
  { id: "crossdoc", name: "单单一致", group: "单证", method: "POST", path: "/api/open/v1/crossdoc/check",
    description: "比对发票、装箱单、报关单的品名、件数、毛净重、金额等字段。",
    fields: [F("docs", "单据 JSON 数组：[{docType,refNo,fields:{...}}]", "array", true)] },
  { id: "deadline", name: "时间轴守卫", group: "操作", method: "POST", path: "/api/open/v1/deadline/guard",
    description: "按截关、截 VGM、开船时间计算来得及还是来不及，并给行动建议。",
    fields: [F("cutOffCy", "截关时间", "string", false), F("vgmCut", "截 VGM 时间", "string", false), F("etd", "开船时间", "string", false), F("cyOpen", "进港开始时间", "string", false), F("customsReleaseAt", "放行时间", "string", false), F("gateInAt", "进港时间", "string", false)] },
  { id: "destEstimate", name: "目的港费用估算", group: "目的港", method: "POST", path: "/api/open/v1/dest/estimate",
    description: "估算目的港 DTHC、换单、清关、派送等费用区间。",
    fields: [F("destPort", "目的港代码", "string", true), F("containerType", "箱型 40HQ/40GP/20GP/LCL", "string", true), F("containerQty", "箱数", "number", true), F("tradeTerm", "贸易条款", "string", false), F("declaredValueUsd", "货值 USD", "number", false), F("revenueTons", "拼箱运费吨 RT", "number", false)] },
  { id: "ddCalc", name: "滞港滞箱计算", group: "目的港", method: "POST", path: "/api/open/v1/dest/dd_calc",
    description: "按卸船日、提柜日、还空箱日计算滞港费与滞箱费。",
    fields: [F("destPort", "目的港代码", "string", true), F("carrier", "船公司", "string", false), F("containerType", "箱型", "string", true), F("dischargeAt", "卸船日 YYYY-MM-DD", "string", true), F("gateOutAt", "提柜离港日", "string", false), F("emptyReturnAt", "还空箱日", "string", false)] },
  { id: "ddWatch", name: "免箱期预警", group: "目的港", method: "POST", path: "/api/open/v1/dest/dd_watch",
    description: "查免堆期与免箱期还剩几天，超期前提醒。",
    fields: [F("destPort", "目的港代码", "string", true), F("carrier", "船公司", "string", false), F("containerType", "箱型", "string", true), F("dischargeAt", "卸船日 YYYY-MM-DD", "string", true)] },
  { id: "billCheck", name: "目的港账单反查", group: "目的港", method: "POST", path: "/api/open/v1/dest/bill_check",
    description: "按市场区间核对目的港账单是否重复收费或虚高。",
    fields: [F("destPort", "目的港代码", "string", true), F("containerType", "箱型", "string", true), F("items", "费用项 JSON 数组：[{key,amount}]", "array", true)] },
  { id: "releaseChecklist", name: "货权放行自检", group: "风控", method: "POST", path: "/api/open/v1/release/checklist",
    description: "发货前按交付方式、结算方式核验货权风险与必做动作。",
    fields: [F("destCountry", "目的国", "string", true), F("deliveryMode", "交付方式", "string", true), F("settlement", "结算方式", "string", true), F("consigneeForm", "提单收货人栏", "string", true), F("tradeTerm", "贸易条款", "string", false), F("buyerNominated", "买方指定货代", "boolean", false), F("originCountry", "起运国", "string", false)] },
  { id: "rollCheck", name: "甩柜定责", group: "风控", method: "POST", path: "/api/open/v1/disruption/roll_check",
    description: "按原因与货物状态给出责任方、补救路径与索赔清单。",
    fields: [F("cause", "甩柜原因", "string", true), F("gated", "已进港", "boolean", false), F("customsCleared", "已清关", "boolean", false), F("isDG", "危险品", "boolean", false), F("vesselDeparted", "船已开", "boolean", false), F("hoursToEtd", "距开船小时数", "number", false), F("contractRelation", "合同关系", "string", false)] },
  { id: "changeCost", name: "变更成本", group: "风控", method: "POST", path: "/api/open/v1/disruption/change_cost",
    description: "改配、改港、改单按不同时点估算成本档次。",
    fields: [F("stage", "变更时点", "string", true), F("changes", "变更项 JSON 数组", "array", true), F("season", "淡旺季", "string", false), F("freightUsd", "海运费 USD", "number", false)] },
  { id: "rollRisk", name: "订舱风险自评", group: "风控", method: "GET", path: "/api/open/v1/disruption/roll_risk",
    description: "订舱前按航线、舱位与单证状态评估被甩柜风险。",
    fields: [F("season", "淡旺季", "string", false), F("rate", "运价水平", "string", false), F("lane", "航线", "string", false), F("gate", "进港状态", "string", false), F("docs", "单证齐备 0/1", "string", false), F("dg", "危险品 0/1", "string", false)] },
  { id: "trustLookup", name: "企业信誉查询", group: "信用", method: "GET", path: "/api/open/v1/trust/{companyId}",
    description: "按企业 ID 查询公开信誉记录。",
    fields: [F("companyId", "企业 ID", "string", true)] },
  { id: "pulseBoard", name: "港口情报板", group: "情报", method: "GET", path: "/api/open/v1/pulse/board",
    description: "查看闸口拥堵、堆场空箱、查验排队等众包情报。",
    fields: [F("includeEmpty", "包含无数据项 1/0", "string", false), F("place", "地点", "string", false)] },
  { id: "factsLookup", name: "港口事实库", group: "情报", method: "GET", path: "/api/open/v1/facts",
    description: "查询港口作业规则等可引用事实。",
    fields: [F("topic", "主题", "string", false), F("audience", "受众", "string", false)] },
  { id: "chainLookup", name: "执行链查询", group: "操作", method: "GET", path: "/api/open/v1/chain/{orderRef}",
    description: "按订单号查询脱敏执行链与参与方状态。",
    fields: [F("orderRef", "订单号", "string", true)] },
  { id: "promiseVerify", name: "承诺核验", group: "信用", method: "GET", path: "/api/open/v1/promise/verify/{no}",
    description: "按承诺编号独立核验签名与内容是否被改动。",
    fields: [F("no", "承诺编号", "string", true)] },
  { id: "capacityBoard", name: "车队档期板", group: "资源", method: "GET", path: "/api/open/v1/capacity/board",
    description: "查看某日全市场可订车队档期与区域分布。",
    fields: [F("date", "日期 YYYY-MM-DD", "string", false), F("area", "区域", "string", false)] },
  { id: "carrierReliability", name: "船司准班率", group: "资源", method: "GET", path: "/api/open/v1/carrier-reliability",
    description: "查询船司/联盟准班率快照（Sea-Intelligence GLP #178，asOf 见响应）。可选按船司代号或名称筛选，如 MSC、GEMINI。",
    fields: [F("providerId", "船司代号或名称（可选）", "string", false)] },
  // ===== 手册 ①-⑱ 补全：业务闭环工具（需本地管理员 JWT，仅 127.0.0.1） =====
  // ① 主数据
  { id: "portList", name: "港口列表", group: "主数据", method: "GET", path: "/api/ports", auth: true,
    description: "查询港口主数据。", fields: [F("q", "关键词", "string", false)] },
  { id: "portCreate", name: "新建港口", group: "主数据", method: "POST", path: "/api/ports", auth: true,
    description: "新建港口主数据。", fields: [F("name", "港口名称", "string", true), F("code", "港口代码", "string", false), F("country", "国家", "string", false)] },
  { id: "carrierList", name: "船公司列表", group: "主数据", method: "GET", path: "/api/carriers", auth: true,
    description: "查询船公司/承运人主数据。", fields: [F("q", "关键词", "string", false)] },
  { id: "carrierCreate", name: "新建船公司", group: "主数据", method: "POST", path: "/api/carriers", auth: true,
    description: "新建船公司主数据。", fields: [F("name", "船公司名称", "string", true), F("code", "代码", "string", false)] },
  { id: "agentList", name: "海外代理列表", group: "主数据", method: "GET", path: "/api/overseas-agents", auth: true,
    description: "查询海外代理主数据。", fields: [F("q", "关键词", "string", false)] },
  { id: "rateList", name: "汇率列表", group: "主数据", method: "GET", path: "/api/exchange-rates", auth: true,
    description: "查询汇率表。", fields: [] },
  { id: "priceRules", name: "费用规则", group: "主数据", method: "GET", path: "/api/price-rules", auth: true,
    description: "查询费用规则字典。", fields: [] },

  // ②④ 询价报价闭环
  { id: "inquiryList", name: "询价单列表", group: "询价报价", method: "GET", path: "/api/inquiries", auth: true,
    description: "查询询价单，支持状态/货物/询价人过滤。", fields: [F("status", "状态 OPEN/QUOTED/AWARDED/EXPIRED/CLOSED/CONVERTED", "string", false), F("cargo", "货物关键词", "string", false), F("inquirer", "询价人", "string", false)] },
  { id: "inquiryGet", name: "询价单详情", group: "询价报价", method: "GET", path: "/api/inquiries/{id}", auth: true,
    description: "查询单个询价单详情（含比价与报价单）。", fields: [F("id", "询价单 ID", "string", true)] },
  { id: "inquiryCreate", name: "新建询价单", group: "询价报价", method: "POST", path: "/api/inquiries", auth: true,
    description: "新建询价单 OPEN。", fields: [F("inquirer", "询价客户", "string", true), F("cargoDesc", "货品描述", "string", false), F("originPort", "起运港", "string", false), F("destPort", "目的港", "string", false), F("containerType", "箱型", "string", false), F("quantity", "箱量", "number", false), F("tradeTerm", "贸易条款", "string", false), F("cargoValue", "货值", "number", false), F("note", "备注", "string", false)] },
  { id: "inquiryUpdate", name: "编辑询价单", group: "询价报价", method: "PUT", path: "/api/inquiries/{id}", auth: true,
    description: "编辑询价单字段。", fields: [F("id", "询价单 ID", "string", true), F("inquirer", "询价客户", "string", false), F("cargoDesc", "货品描述", "string", false), F("originPort", "起运港", "string", false), F("destPort", "目的港", "string", false), F("quantity", "箱量", "number", false), F("note", "备注", "string", false)] },
  { id: "inquiryGenerateQuote", name: "生成报价", group: "询价报价", method: "POST", path: "/api/inquiries/{id}/generate-quote", auth: true,
    description: "按供应商报价与规则生成我方报价单。", fields: [F("id", "询价单 ID", "string", true)] },
  { id: "inquiryStatus", name: "改询价状态", group: "询价报价", method: "POST", path: "/api/inquiries/{id}/status", auth: true,
    description: "流转询价状态（to 必须是允许的下一状态：OPEN→QUOTED/CLOSED，QUOTED→AWARDED/EXPIRED/CLOSED/CONVERTED，AWARDED→CONVERTED）。", fields: [F("id", "询价单 ID", "string", true), F("to", "目标状态", "string", true)] },
  { id: "inquiryConvert", name: "转订单", group: "询价报价", method: "POST", path: "/api/inquiries/{id}/convert", auth: true,
    description: "询价转正式订单。", fields: [F("id", "询价单 ID", "string", true)] },
  { id: "boxRecommend", name: "智能配柜", group: "询价报价", method: "POST", path: "/api/box-recommend", auth: true,
    description: "按体积/重量推荐最经济箱型。", fields: [F("volumeCbm", "体积 CBM", "number", false), F("weightTon", "重量 吨", "number", false)] },
  { id: "quoteHistory", name: "报价历史", group: "询价报价", method: "GET", path: "/api/quotes/history", auth: true,
    // 显式定档 basic：后端 access-gate 把整个 /api/quotes 视为付费能力，而 tier 默认规则是「GET→free」。
    // 两者不一致会让免费用户在插件里点得动、打到后端却 403 plan_required —— 与其让用户撞墙，
    // 不如让插件如实标价（报价能力整体属付费）。
    tier: "basic",
    description: "查询历史报价（可按客户名过滤）。", fields: [F("customerName", "客户名", "string", false)] },

  // ⑤ 订单/运单
  { id: "projectList", name: "订单列表", group: "订单管理", method: "GET", path: "/api/projects", auth: true,
    description: "查询订单（项目）。", fields: [F("status", "状态：statusKey（CREATED/QUOTED/BOOKED/SAILED/ARRIVED/CLOSED）或中文名（已创建/已报价/已订舱/已装船/已到港/已关闭）", "string", false), F("q", "关键词（订单名/客户/港口/船名等）", "string", false)] },
  { id: "projectGet", name: "订单详情", group: "订单管理", method: "GET", path: "/api/projects/{pid}", auth: true,
    description: "查询订单详情。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "projectCreate", name: "新建订单", group: "订单管理", method: "POST", path: "/api/projects", auth: true,
    description: "新建订单（同 owner + 同名 + 同客户会去重返回已有单）。", fields: [F("name", "订单名称", "string", true), F("customerName", "客户", "string", false), F("clientPhone", "客户电话", "string", false), F("allowDuplicate", "允许重复 true/false", "boolean", false)] },
  { id: "projectUpdate", name: "编辑订单", group: "订单管理", method: "PUT", path: "/api/projects/{pid}", auth: true,
    description: "编辑订单名称 / 客户名 / 服务类型。", fields: [F("pid", "订单 ID", "string", true), F("name", "订单名称", "string", false), F("customerName", "客户", "string", false), F("serviceTypes", "服务类型 JSON 数组", "array", false)] },
  { id: "projectDelete", name: "删除订单", group: "订单管理", method: "DELETE", path: "/api/projects/{pid}", auth: true, danger: true,
    description: "删除订单（进回收站）。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "projectStatus", name: "改订单状态", group: "订单管理", method: "PUT", path: "/api/projects/{pid}/status", auth: true,
    description: "流转订单状态节点（toKey 取 /api/status-nodes 的 key）。", fields: [F("pid", "订单 ID", "string", true), F("toKey", "目标状态节点 key", "string", true), F("note", "备注", "string", false)] },
  { id: "projectSteps", name: "订单步骤", group: "订单管理", method: "GET", path: "/api/projects/{pid}/steps", auth: true,
    description: "查询订单流程步骤。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "stepUpdate", name: "更新步骤", group: "订单管理", method: "PUT", path: "/api/projects/{pid}/steps/{idx}", auth: true,
    description: "更新订单某一步骤（status/note/generatedDoc；fields 为结构化回填 JSON，如订舱 step 的 carrier/vessel/voyage/soNo/cutOff/vgmCut）。", fields: [F("pid", "订单 ID", "string", true), F("idx", "步骤序号", "number", true), F("status", "状态 TODO/DOING/DONE/BLOCKED", "string", false), F("note", "备注", "string", false), F("generatedDoc", "生成文档", "string", false), F("fields", "结构化回填 JSON 对象", "object", false)] },
  { id: "shipmentGet", name: "运单详情", group: "订单管理", method: "GET", path: "/api/projects/{pid}/shipment", auth: true,
    description: "查询运单/装箱信息。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "shipmentPut", name: "填写运单", group: "订单管理", method: "PUT", path: "/api/projects/{pid}/shipment", auth: true,
    description: "填写运单字段（平铺字段，只传要改的）。船公司 carrier 需通过「更新步骤」booking 步的 fields 或「提交订舱」设置。",
    fields: [F("pid", "订单 ID", "string", true), F("vesselName", "船名", "string", false), F("vesselVoyage", "船名航次", "string", false), F("soNo", "订舱号 SO", "string", false), F("blNo", "提单号", "string", false), F("cargoNameCn", "品名中文", "string", false), F("cargoNameEn", "品名英文", "string", false), F("cargoType", "货物类型", "string", false), F("grossWeight", "毛重 kg", "number", false), F("volume", "体积 CBM", "number", false), F("packages", "件数", "number", false), F("quantity", "数量", "number", false), F("containerType", "箱型", "string", false), F("containerQty", "箱量", "number", false), F("tradeTerm", "贸易条款", "string", false), F("destPort", "目的港", "string", false), F("destCountry", "目的国", "string", false), F("origin", "起运地", "string", false), F("etd", "开船 ETD", "string", false), F("eta", "到港 ETA", "string", false), F("cutOffCy", "截关时间", "string", false), F("cutOffSi", "截单时间", "string", false), F("cyOpen", "进港开始", "string", false), F("vgmWeight", "VGM 重量", "number", false), F("vgmSubmittedAt", "VGM 申报日", "string", false), F("customsReleaseAt", "放行时间", "string", false), F("gateInAt", "进港时间", "string", false), F("insuranceType", "保险类别 FPA/WPA/AR/NONE", "string", false), F("closingTime", "截关时间(旧)", "string", false)] },
  { id: "projectQuotes", name: "订单费用清单", group: "订单管理", method: "GET", path: "/api/projects/{pid}/quotes", auth: true,
    description: "查询订单费用清单。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "bookingSubmit", name: "提交订舱", group: "订单管理", method: "POST", path: "/api/projects/{pid}/booking/submit", auth: true,
    description: "提交订舱：写入 carrier/vessel/voyage/soNo 并留痕（BOOKING_SUBMIT）。",
    fields: [F("pid", "订单 ID", "string", true), F("carrier", "船公司", "string", false), F("vessel", "船名", "string", false), F("voyage", "航次", "string", false), F("soNo", "订舱号 SO", "string", false), F("submitTo", "提交对象", "string", false), F("note", "备注", "string", false)] },

  // ⑧ 单证中心
  { id: "docList", name: "单证列表", group: "单证中心", method: "GET", path: "/api/documents", auth: true,
    description: "查询单证（docType 可选，stepKey 可按流程节点过滤）。", fields: [F("projectId", "订单 ID", "string", false), F("docType", "单证类型", "string", false), F("stepKey", "流程节点 key", "string", false)] },
  { id: "docCreate", name: "新建单证", group: "单证中心", method: "POST", path: "/api/documents", auth: true,
    description: "新建单证（docType 如 SI/BL/PACKING/INVOICE/CUSTOMS_DECL/SO/VGM…，title 必填）。", fields: [F("projectId", "订单 ID", "string", true), F("docType", "单证类型", "string", true), F("title", "标题", "string", true), F("refNo", "单证号", "string", false), F("stepKey", "流程节点 key", "string", false), F("issuer", "出具方", "string", false), F("issueTo", "接收方", "string", false), F("note", "备注", "string", false), F("fields", "字段 JSON 对象", "object", false)] },
  { id: "docUpdate", name: "编辑单证", group: "单证中心", method: "PUT", path: "/api/documents/{id}", auth: true,
    description: "编辑单证（title/refNo/docType/fields/note 等）。", fields: [F("id", "单证 ID", "string", true), F("docType", "单证类型", "string", false), F("title", "标题", "string", false), F("refNo", "单证号", "string", false), F("note", "备注", "string", false), F("fields", "字段 JSON 对象", "object", false)] },
  { id: "docStatus", name: "改单证状态", group: "单证中心", method: "POST", path: "/api/documents/{id}/status", auth: true,
    description: "流转单证状态（to：DRAFT→PENDING/VOID，PENDING→ISSUED/VOID，ISSUED→VOID）。", fields: [F("id", "单证 ID", "string", true), F("to", "目标状态", "string", true)] },
  { id: "docDelete", name: "删除单证", group: "单证中心", method: "DELETE", path: "/api/documents/{id}", auth: true, danger: true,
    description: "删除单证。", fields: [F("id", "单证 ID", "string", true)] },

  // ⑨ 财务三单
  { id: "billList", name: "账单列表", group: "财务管理", method: "GET", path: "/api/bills", auth: true,
    description: "查询账单（可按状态/方向/订单/币种/关键词过滤）。", fields: [F("status", "状态 UNINVOICED/INVOICED/WRITEOFF", "string", false), F("projectId", "订单 ID", "string", false), F("direction", "AR 应收 / AP 应付", "string", false), F("currency", "币种", "string", false), F("keyword", "关键词", "string", false), F("from", "起始日", "string", false), F("to", "截止日", "string", false)] },
  { id: "billGet", name: "账单详情", group: "财务管理", method: "GET", path: "/api/bills/{bid}", auth: true,
    description: "查询账单详情。", fields: [F("bid", "账单 ID", "string", true)] },
  { id: "billCreate", name: "新建账单", group: "财务管理", method: "POST", path: "/api/bills", auth: true,
    description: "手工新建账单（direction=AR 应收/AP 应付，partyName 必填，items 每项需 key+label+amount）。", fields: [F("projectId", "订单 ID", "string", true), F("direction", "方向 AR/AP", "string", true), F("partyName", "往来单位", "string", true), F("currency", "币种", "string", false), F("dueDate", "到期日 YYYY-MM-DD", "string", false), F("remark", "备注", "string", false), F("items", "费用项 JSON：[{key,label,amount}]", "array", true)] },
  { id: "billUpdate", name: "编辑账单", group: "财务管理", method: "PUT", path: "/api/bills/{bid}", auth: true,
    description: "编辑账单（未开票且未核销才可改 items）。", fields: [F("bid", "账单 ID", "string", true), F("partyName", "往来单位", "string", false), F("dueDate", "到期日", "string", false), F("remark", "备注", "string", false), F("items", "费用项 JSON：[{key,label,amount}]", "array", false)] },
  { id: "billGenerate", name: "生成账单", group: "财务管理", method: "POST", path: "/api/projects/{pid}/bills/generate", auth: true,
    description: "按订单费用清单生成账单（direction + partyName 必填）。", fields: [F("pid", "订单 ID", "string", true), F("direction", "方向 AR/AP", "string", true), F("partyName", "往来单位", "string", true), F("currency", "币种", "string", false), F("dueDate", "到期日", "string", false)] },
  { id: "billInvoice", name: "开发票", group: "财务管理", method: "POST", path: "/api/bills/{bid}/invoices", auth: true,
    description: "为账单登记发票（invoiceNo/amount/issuedAt 必填）。", fields: [F("bid", "账单 ID", "string", true), F("invoiceNo", "发票号", "string", true), F("amount", "发票金额", "number", true), F("issuedAt", "开票日 YYYY-MM-DD", "string", true), F("taxNo", "税号", "string", false), F("title", "发票抬头", "string", false), F("fileNote", "附件说明", "string", false)] },
  { id: "billWriteoff", name: "核销", group: "财务管理", method: "POST", path: "/api/bills/{bid}/writeoffs", auth: true,
    description: "为账单登记核销（method/amount/settledAt 必填）。", fields: [F("bid", "账单 ID", "string", true), F("method", "方式 BANK/WECHAT/ALIPAY/CASH/CHECK/OTHER", "string", true), F("amount", "核销金额", "number", true), F("settledAt", "核销日 YYYY-MM-DD", "string", true), F("voucherNo", "凭证号", "string", false), F("remark", "备注", "string", false)] },
  { id: "billDelete", name: "删除账单", group: "财务管理", method: "DELETE", path: "/api/bills/{bid}", auth: true, danger: true,
    description: "删除账单。", fields: [F("bid", "账单 ID", "string", true)] },
  { id: "invoiceList", name: "发票列表", group: "财务管理", method: "GET", path: "/api/invoices", auth: true,
    description: "查询发票。", fields: [] },
  { id: "writeoffList", name: "核销列表", group: "财务管理", method: "GET", path: "/api/writeoffs", auth: true,
    description: "查询核销记录。", fields: [] },
  { id: "financeSummary", name: "财务汇总", group: "财务管理", method: "GET", path: "/api/finance/summary", auth: true,
    description: "查询财务汇总（应收/已收等）。", fields: [] },
  { id: "rateCreate", name: "新建汇率", group: "财务管理", method: "POST", path: "/api/exchange-rates", auth: true,
    description: "新建汇率（管理员）。", fields: [F("quote", "币种", "string", true), F("arRate", "记账汇率", "number", true), F("startDate", "生效日", "string", true), F("apRate", "付汇汇率", "number", false), F("endDate", "截止日", "string", false), F("source", "来源", "string", false)] },
  { id: "rateUpdate", name: "编辑汇率", group: "财务管理", method: "PUT", path: "/api/exchange-rates/{rid}", auth: true,
    description: "编辑汇率（管理员）。", fields: [F("rid", "汇率 ID", "string", true), F("quote", "币种", "string", false), F("arRate", "记账汇率", "number", false), F("apRate", "付汇汇率", "number", false), F("startDate", "生效日", "string", false), F("endDate", "截止日", "string", false), F("source", "来源", "string", false)] },
  { id: "rateDelete", name: "删除汇率", group: "财务管理", method: "DELETE", path: "/api/exchange-rates/{rid}", auth: true, danger: true,
    description: "删除汇率（管理员）。", fields: [F("rid", "汇率 ID", "string", true)] },

  // ⑪ 仓储
  { id: "warehouseList", name: "仓库列表", group: "仓储库存", method: "GET", path: "/api/warehouses", auth: true,
    description: "查询仓库。", fields: [] },
  { id: "warehouseCreate", name: "新建仓库", group: "仓储库存", method: "POST", path: "/api/warehouses", auth: true,
    description: "新建仓库（管理员）。", fields: [F("name", "仓库名称", "string", true), F("code", "代码", "string", false)] },
  { id: "inventoryList", name: "库存流水", group: "仓储库存", method: "GET", path: "/api/inventory", auth: true,
    description: "查询库存流水。", fields: [F("warehouseId", "仓库 ID", "string", false)] },
  { id: "inventoryCreate", name: "入库登记", group: "仓储库存", method: "POST", path: "/api/inventory", auth: true,
    description: "登记库存出入库（direction=IN 入库 / OUT 出库；itemName/quantity 必填）。", fields: [F("warehouseId", "仓库 ID", "string", true), F("direction", "方向 IN/OUT", "string", true), F("itemName", "品名", "string", true), F("quantity", "数量", "number", true), F("unit", "单位", "string", false), F("projectId", "订单 ID", "string", false), F("note", "备注", "string", false)] },

  // ⑫ 异常理赔
  { id: "claimList", name: "理赔列表", group: "异常理赔", method: "GET", path: "/api/claims", auth: true,
    description: "查询理赔案件（可按 projectId / type / status 过滤）。", fields: [F("status", "状态", "string", false), F("projectId", "订单 ID", "string", false), F("type", "类型 DAMAGE/DELAY/LOSS/SHORT", "string", false)] },
  { id: "claimCreate", name: "新建理赔", group: "异常理赔", method: "POST", path: "/api/claims", auth: true,
    description: "新建理赔案件（type 必填：DAMAGE 货损/DELAY 延误/LOSS 丢件/SHORT 短装）。", fields: [F("type", "类型 DAMAGE/DELAY/LOSS/SHORT", "string", true), F("title", "标题", "string", true), F("amount", "金额", "number", true), F("currency", "币种", "string", false), F("projectId", "订单 ID", "string", false), F("note", "备注", "string", false)] },
  { id: "claimUpdate", name: "编辑理赔", group: "异常理赔", method: "PUT", path: "/api/claims/{id}", auth: true,
    description: "编辑理赔案件。", fields: [F("id", "理赔 ID", "string", true), F("title", "标题", "string", false), F("amount", "金额", "number", false)] },
  { id: "claimStatus", name: "改理赔状态", group: "异常理赔", method: "POST", path: "/api/claims/{id}/status", auth: true,
    description: "流转理赔状态（to：DRAFT→SUBMITTED→PROCESSING→SETTLED/REJECTED；SETTLED 可带 billId）。", fields: [F("id", "理赔 ID", "string", true), F("to", "目标状态", "string", true), F("billId", "关联账单 ID（SETTLED 时）", "string", false)] },
  { id: "claimDelete", name: "删除理赔", group: "异常理赔", method: "DELETE", path: "/api/claims/{id}", auth: true, danger: true,
    description: "删除理赔案件。", fields: [F("id", "理赔 ID", "string", true)] },

  // ⑬ 统计报表
  { id: "statsOverview", name: "经营总览", group: "统计报表", method: "GET", path: "/api/stats/overview", auth: true,
    description: "经营 KPI 总览。", fields: [] },
  { id: "statsDetail", name: "统计明细", group: "统计报表", method: "GET", path: "/api/stats/detail", auth: true,
    description: "统计明细（dim 必填，metric 需与该 dim 匹配：CUSTOMER→AR/PROFIT/ORDERS/RECEIPT，SUPPLIER→AP/PAYMENT，SERVICE_TYPE→ORDERS，CURRENCY→AR/AP/RECEIPT/PAYMENT，MONTH/ORDER→全部，PORT→AR/PROFIT/ORDERS）。", fields: [F("dim", "维度 CUSTOMER/SUPPLIER/SERVICE_TYPE/CURRENCY/MONTH/ORDER/PORT", "string", true), F("metric", "指标 AR/AP/PROFIT/ORDERS/RECEIPT/PAYMENT", "string", false), F("from", "起始日", "string", false), F("to", "截止日", "string", false), F("keyword", "关键词", "string", false), F("page", "页码", "number", false), F("pageSize", "每页条数 ≤100", "number", false)] },
  { id: "reportOrder", name: "订单明细表", group: "统计报表", method: "GET", path: "/api/reports/order-detail", auth: true,
    description: "订单明细报表（可按 status/keyword 过滤）。", fields: [F("from", "起始日期", "string", false), F("to", "结束日期", "string", false), F("status", "状态 key", "string", false), F("keyword", "关键词", "string", false)] },
  { id: "reportBill", name: "账单明细表", group: "统计报表", method: "GET", path: "/api/reports/bill-detail", auth: true,
    description: "账单明细报表（可按 direction/status/currency/partyName 过滤）。", fields: [F("from", "起始日期", "string", false), F("to", "结束日期", "string", false), F("direction", "AR/AP", "string", false), F("status", "UNINVOICED/INVOICED/WRITEOFF", "string", false), F("currency", "币种", "string", false), F("partyName", "往来单位", "string", false)] },
  { id: "reportCashflow", name: "现金流表", group: "统计报表", method: "GET", path: "/api/reports/cashflow", auth: true,
    description: "现金流报表（可按 type/method/currency 过滤）。", fields: [F("from", "起始日期", "string", false), F("to", "结束日期", "string", false), F("type", "RECEIPT/PAYMENT", "string", false), F("method", "BANK/WECHAT/ALIPAY/CASH/CHECK/OTHER", "string", false), F("currency", "币种", "string", false)] },
  { id: "reportStatement", name: "客户对账单", group: "统计报表", method: "GET", path: "/api/reports/customer-statement", auth: true,
    description: "客户对账单（partyName 必填；direction 默认 AR）。", fields: [F("partyName", "往来单位名称", "string", true), F("direction", "AR 应收 / AP 应付", "string", false), F("from", "起始日", "string", false), F("to", "截止日", "string", false)] },

  // ⑭ 待办审批
  { id: "todoList", name: "待办列表", group: "待办审批", method: "GET", path: "/api/todos", auth: true,
    description: "查询待办（done=0 未完成 / 1 已完成；from/to 按截止日过滤）。", fields: [F("done", "0 未完成 / 1 已完成", "string", false), F("from", "截止日 ≥", "string", false), F("to", "截止日 ≤", "string", false)] },
  { id: "todoCreate", name: "新建待办", group: "待办审批", method: "POST", path: "/api/todos", auth: true,
    description: "新建待办（dueDate 为 YYYY-MM-DD）。", fields: [F("title", "标题", "string", true), F("dueDate", "截止日期 YYYY-MM-DD", "string", false), F("relatedType", "关联类型", "string", false), F("relatedId", "关联 ID", "string", false), F("relatedName", "关联名称", "string", false)] },
  { id: "todoUpdate", name: "编辑待办", group: "待办审批", method: "PUT", path: "/api/todos/{id}", auth: true,
    description: "编辑待办 / 标记完成（done=true）。", fields: [F("id", "待办 ID", "string", true), F("title", "标题", "string", false), F("dueDate", "截止日期", "string", false), F("done", "已完成 true/false", "boolean", false), F("relatedType", "关联类型", "string", false), F("relatedId", "关联 ID", "string", false), F("relatedName", "关联名称", "string", false)] },
  { id: "todoDelete", name: "删除待办", group: "待办审批", method: "DELETE", path: "/api/todos/{id}", auth: true, danger: true,
    description: "删除待办。", fields: [F("id", "待办 ID", "string", true)] },
  { id: "approvalList", name: "审批列表", group: "待办审批", method: "GET", path: "/api/approvals", auth: true,
    description: "查询审批单。", fields: [F("status", "状态", "string", false)] },
  { id: "approvalFlows", name: "审批流列表", group: "待办审批", method: "GET", path: "/api/approval-flows", auth: true,
    description: "查询审批流定义（approvalCreate 需要其中的 flowId）。", fields: [] },
  { id: "approvalCreate", name: "新建审批", group: "待办审批", method: "POST", path: "/api/approvals", auth: true,
    description: "发起审批（需已有启用的审批流 flowId + refType/refId）。", fields: [F("flowId", "审批流 ID", "string", true), F("refType", "关联类型", "string", true), F("refId", "关联记录 ID", "string", true), F("title", "标题", "string", false)] },
  { id: "approvalUpdate", name: "处理审批", group: "待办审批", method: "PUT", path: "/api/approvals/{id}", auth: true,
    description: "通过/驳回审批单（主账户）。", fields: [F("id", "审批 ID", "string", true), F("action", "APPROVED / REJECTED", "string", true), F("note", "审批意见", "string", false)] },

  // ⑰ 系统设置
  { id: "numberingRules", name: "编号规则", group: "系统设置", method: "GET", path: "/api/numbering/rules", auth: true,
    description: "查询编号规则。", fields: [] },
  { id: "statusNodes", name: "状态节点", group: "系统设置", method: "GET", path: "/api/status-nodes", auth: true,
    description: "查询状态节点定义。", fields: [] },
  { id: "notifyTemplates", name: "通知模板", group: "系统设置", method: "GET", path: "/api/notify-templates", auth: true,
    description: "查询通知模板。", fields: [] },

  // ⑯ 对外接口 / ⑱ 甩货板（公开接口）
  { id: "sitesList", name: "白牌站点", group: "对外接口", method: "GET", path: "/api/open/v1/sites",
    description: "查询白牌站点列表。", fields: [] },
  { id: "plansList", name: "套餐方案", group: "对外接口", method: "GET", path: "/api/open/v1/plans",
    description: "查询套餐方案。", fields: [] },
  { id: "peerloadBoard", name: "甩货板", group: "同行协同", method: "GET", path: "/api/open/v1/peerload/board",
    description: "查询同行甩货挂牌。", fields: [F("kind", "类型 CARGO/SPACE/TRUCK", "string", false), F("destPort", "目的港", "string", false)] },
  { id: "peerloadStats", name: "同行联防统计", group: "同行协同", method: "GET", path: "/api/open/v1/peerload/stats",
    description: "查询同行联防统计。", fields: [] },

  // ===== v0.5.0 多方协同（货代主操作，货主/车队/报关行/船公司箱管靠分享码与现场链接协同） =====
  { id: "collabStakeholders", name: "干系人列表", group: "多方协同", method: "GET", path: "/api/projects/{pid}/stakeholders", auth: true,
    description: "查询订单的干系人（货主/车队/报关行/海外代理）。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "collabStakeholderAdd", name: "添加干系人", group: "多方协同", method: "POST", path: "/api/projects/{pid}/stakeholders", auth: true,
    description: "添加干系人（录手机号会按角色自动开户并绑定）。", fields: [F("pid", "订单 ID", "string", true), F("type", "类型 CLIENT/FLEET/CUSTOMS/OVERSEAS/OTHER", "string", true), F("name", "姓名", "string", true), F("phone", "手机号", "string", false), F("wechat", "微信", "string", false), F("note", "备注", "string", false)] },
  { id: "collabStakeholderDel", name: "删除干系人", group: "多方协同", method: "DELETE", path: "/api/projects/{pid}/stakeholders/{sid}", auth: true, danger: true,
    description: "删除订单干系人。", fields: [F("pid", "订单 ID", "string", true), F("sid", "干系人 ID", "string", true)] },
  { id: "collabShareRenew", name: "续期客户门户码", group: "多方协同", method: "POST", path: "/api/projects/{pid}/share/renew", auth: true,
    description: "换新分享码并续期（默认 90 天，旧码立即失效）。", fields: [F("pid", "订单 ID", "string", true), F("days", "有效天数 1-365", "number", false)] },
  { id: "collabShareRevoke", name: "吊销客户门户码", group: "多方协同", method: "POST", path: "/api/projects/{pid}/share/revoke", auth: true,
    description: "吊销订单分享码（客户门户立即失效）。", fields: [F("pid", "订单 ID", "string", true)] },
  { id: "collabMultiroleView", name: "多角色泳道视图", group: "多方协同", method: "GET", path: "/api/multirole/project/{id}/view", auth: true,
    description: "查看某订单的多方协同泳道视图（可指定 lane）。", fields: [F("id", "订单 ID", "string", true), F("lane", "泳道 CUSTOMER/FLEET/CUSTOMS/OVERSEAS/CARRIER_BOX", "string", false)] },
  { id: "collabLanes", name: "协同泳道列表", group: "多方协同", method: "GET", path: "/api/multirole/project/{id}/lanes", auth: true,
    description: "查询订单的协同泳道定义。", fields: [F("id", "订单 ID", "string", true)] },
  { id: "collabParticipantAdd", name: "添加协同参与方", group: "多方协同", method: "POST", path: "/api/multirole/project/{id}/participant", auth: true,
    description: "添加外部协同参与方（按角色自动开户）。", fields: [F("id", "订单 ID", "string", true), F("role", "角色 CUSTOMER/FLEET/CUSTOMS/OVERSEAS/CARRIER_BOX", "string", true), F("name", "姓名", "string", true), F("phone", "手机号", "string", true), F("company", "公司", "string", false)] },
  { id: "collabMyProjects", name: "我参与的订单", group: "多方协同", method: "GET", path: "/api/multirole/my/projects", auth: true,
    description: "查询当前账号参与的协同订单。", fields: [] },
  { id: "collabTruckingList", name: "拖车任务列表", group: "多方协同", method: "GET", path: "/api/trucking-tasks", auth: true,
    description: "查询拖车任务（可按订单/状态过滤）。", fields: [F("projectId", "订单 ID", "string", false), F("status", "状态", "string", false)] },
  { id: "collabTruckingCreate", name: "新建拖车任务", group: "多方协同", method: "POST", path: "/api/trucking-tasks", auth: true,
    description: "新建拖车任务（title 必填）。", fields: [F("projectId", "订单 ID", "string", true), F("title", "任务标题", "string", true), F("truckCompany", "车队公司", "string", false), F("driver", "司机", "string", false), F("truckNo", "车牌", "string", false), F("pickupFrom", "提箱地", "string", false), F("destination", "目的地", "string", false), F("note", "备注", "string", false)] },
  { id: "collabTruckerLink", name: "生成司机收件链接", group: "多方协同", method: "GET", path: "/api/fieldops/task-link/{id}", auth: true,
    description: "为拖车任务生成司机免登录收件链接（/d/{code}）。", fields: [F("id", "拖车任务 ID", "string", true)] },
  { id: "collabCustomsList", name: "报关任务列表", group: "多方协同", method: "GET", path: "/api/customs-decls", auth: true,
    description: "查询报关申报任务。", fields: [F("projectId", "订单 ID", "string", false), F("status", "状态", "string", false)] },
  { id: "collabCustomsCreate", name: "新建报关任务", group: "多方协同", method: "POST", path: "/api/customs-decls", auth: true,
    description: "新建报关任务（goodsName/hsCode/quantity 必填）。", fields: [F("projectId", "订单 ID", "string", true), F("goodsName", "品名", "string", true), F("hsCode", "HS 编码", "string", true), F("quantity", "数量", "number", true), F("unit", "单位", "string", false), F("customsBroker", "报关行", "string", false), F("note", "备注", "string", false)] },
  { id: "collabCustomsLink", name: "生成报关行收件链接", group: "多方协同", method: "GET", path: "/api/fieldops/decl-link/{id}", auth: true,
    description: "为报关任务生成报关行免登录收件链接（/c/{code}）。", fields: [F("id", "报关任务 ID", "string", true)] },
  { id: "collabFieldEvents", name: "现场回传事件", group: "多方协同", method: "GET", path: "/api/fieldops/events", auth: true,
    description: "查看司机/报关行现场回传事件。", fields: [] },
];

const TOOL_MAP = new Map(TOOL_DEFS.map((t) => [t.id, t]));

// 工具分级：free = 公开工具 + 全部只读查询；basic = 业务写操作；pro = 多方协同。
// 授权来自 lib/license.js 的 licenseState（授权码 / 14 天试用 / 免费版）。
for (const t of TOOL_DEFS) {
  if (!t.tier) t.tier = t.group === "多方协同" ? "pro" : (t.method === "GET" ? "free" : "basic");
}

const ROLES = [
  { id: "sales", name: "市场销售", icon: "briefcase", description: "盘点商机与客户运价，形成触达计划。", steps: ["商机盘点", "客户/运价盘点", "日报", "商机触达计划"] },
  { id: "ops", name: "操作客服", icon: "ship", description: "盯在途、异常、仓储与资源渠道。", steps: ["在途盘点", "异常预警", "仓储库存", "资源渠道", "日报"] },
  { id: "docs", name: "单证专员", icon: "file", description: "核单证状态、报关回传与执行链一致性。", steps: ["单证状态", "报关回传", "单单一致", "执行链"] },
  { id: "finance", name: "财务结算", icon: "wallet", description: "盘应收、垫资风险与账单计划。", steps: ["应收盘点", "垫资风险", "账单计划", "日报"] },
  { id: "legal", name: "法务合规", icon: "shield", description: "审合同、制裁筛查、理赔纠纷与合规函件。", steps: ["合同审批", "制裁筛查", "理赔纠纷", "合规函件"] },
  { id: "service", name: "售后服务", icon: "headset", description: "盯待办到期、承诺兑现与救急工单。", steps: ["待办到期", "承诺兑现", "救急工单", "日报"] },
];

const ASK_SYSTEM = [
  "你是辰运通货代业务助手。回答必须严格基于提供的业务快照与工具结果。",
  "禁止编造订单号、客户名、金额、日期、状态或任何数字；快照没有的信息必须明确说「快照中无数据」。",
  "使用简体中文，简洁、分点、可执行。你只能提供草稿与建议，不得声称已发送邮件/消息、已审批或已执行任何外部动作。",
].join("\n");

const EXPLAIN_SYSTEM = [
  "你是辰运通货代业务助手。请用简体中文把工具返回的 JSON 结果解释成一段人话：",
  "先说结论，再列关键依据与下一步建议。只能引用结果中真实出现的数字和字段，禁止编造；",
  "不要声称已经对外发送、审批或执行任何动作。",
].join("\n");

const ROLE_SYSTEM = [
  "你是辰运通「{role}」岗位的{step}环节助手。",
  "只依据给定的本地业务快照（以及前序步骤结论）撰写中文 Markdown 草稿。",
  "缺失数据写「快照中无数据」，禁止编造任何订单号、金额、日期、客户名或状态。",
  "全部产出只是草稿与建议，不得声称已发送通知、已审批、已对外承诺或已执行任何外部动作。",
].join("\n");

function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }

function clip(v, n) {
  const s = typeof v === "string" ? v : String(v);
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function str(v, n) {
  if (v == null) return "";
  if (typeof v === "string") return clip(v, n || 200);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") { try { return clip(JSON.stringify(v), n || 200); } catch { return "[无法序列化]"; } }
  return "";
}

function rowsOf(v) {
  if (Array.isArray(v)) return v.filter(isObj);
  if (isObj(v)) return Object.values(v).filter(isObj);
  return [];
}

function jsonSafe(value, seen) {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return String(value);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  const stack = seen || new WeakSet();
  if (stack.has(value)) return null;
  stack.add(value);
  let out;
  if (Array.isArray(value)) out = value.map((v) => jsonSafe(v, stack));
  else { out = {}; for (const [k, v] of Object.entries(value)) { if (v === undefined) continue; out[k] = jsonSafe(v, stack); } }
  stack.delete(value);
  return out;
}

function safeId(id) {
  const s = String(id || "");
  // 拒绝原型键：map["__proto__"] = ... 会改写对象原型而不是写入条目，导致静默失败/原型污染。
  if (s === "__proto__" || s === "constructor" || s === "prototype") return false;
  return /^[A-Za-z0-9_-]{1,80}$/.test(s);
}

function delay(ms) { return new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t && typeof t.unref === "function") t.unref(); }); }

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now().toString(36);
  fs.writeFileSync(tmp, JSON.stringify(jsonSafe(value), null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function resolveModel(providers, want) {
  const byProvider = want && want.provider ? providers.find((p) => p.id === want.provider) : null;
  const provider = byProvider || providers.find((p) => (p.models || []).length) || null;
  if (!provider) return null;
  const byModel = want && want.model ? (provider.models || []).find((m) => m.id === want.model) : null;
  const model = byModel || (provider.models || [])[0] || null;
  if (!model) return null;
  return { provider: provider.id, model: model.id };
}

function probeHealth(port, dataFile) {
  const wantFp = dataFingerprint(dataFile);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      const rtH = remoteTarget();
      const transportH = rtH && rtH.proto === "https:" ? https : http;
      const hOpts = rtH
        ? { host: rtH.host, port: rtH.port, path: rtH.prefix + "/api/health", method: "GET", timeout: 4000, servername: rtH.host }
        : { host: "127.0.0.1", port, path: "/api/health", method: "GET", timeout: 1500 };
      req = transportH.request(hOpts, (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { raw += c; if (raw.length > 100000) req.destroy(); });
        res.on("end", () => {
          let ok = res.statusCode === 200;
          let j = null;
          try { j = JSON.parse(raw); } catch { j = null; }
          ok = ok && !!j && j.ok === true;
          const KNOWN = ["cyt-forwarder", "yangshan-forwarder"];
          if (ok && KNOWN.indexOf(String(j.service || "")) < 0) {
            finish({ ok: false, error: (rtH ? rtH.origin : "端口 " + port) + " 上是别的服务（service=" + String(j.service || "?") + "），拒绝接入" });
            return;
          }
          if (!rtH && ok && j.dataFp && wantFp && j.dataFp !== wantFp) {
            finish({ ok: false, error: "端口 " + port + " 上是另一个数据文件的后端实例，拒绝接入（避免把别人的数据当成自己的）" });
            return;
          }
          finish({ ok, unverified: ok && !j.dataFp, nonceMatched: rtH ? true : (ok && !!j.nonce && j.nonce === BACKEND_TOKEN),
                   error: ok ? "" : "健康检查未通过" });
        });
      });
    } catch (e) { finish({ ok: false, error: String((e && e.message) || e) }); return; }
    req.on("error", (e) => finish({ ok: false, error: String((e && e.message) || e) }));
    req.on("timeout", () => { req.destroy(); finish({ ok: false, error: "健康检查超时" }); });
    req.end();
  });
}

function httpJson(opts) {
  return new Promise((resolve, reject) => {
    const payload = opts.body == null ? null : JSON.stringify(jsonSafe(opts.body));
    let req;
    try {
      const headers = { ...(isObj(opts.headers) ? opts.headers : {}) };
      if (payload != null) { headers["content-type"] = "application/json"; headers["content-length"] = Buffer.byteLength(payload); }
      const rt = remoteTarget();
      const transport = rt && rt.proto === "https:" ? https : http;
      const reqOpts = rt
        ? { host: rt.host, port: rt.port, path: rt.prefix + opts.path, method: opts.method || "GET", timeout: opts.timeout || 20000, headers, servername: rt.host }
        : { host: "127.0.0.1", port: opts.port, path: opts.path, method: opts.method || "GET", timeout: opts.timeout || 20000, headers };
      req = transport.request(reqOpts, (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { raw += c; if (raw.length > 8e6) req.destroy(new Error("响应过大")); });
        res.on("end", () => {
          let parsed;
          try { parsed = JSON.parse(raw); } catch { reject(new Error("后端返回非 JSON：" + clip(raw, 160))); return; }
          if (res.statusCode >= 400) {
            // 带上状态码：调用方需要区分 401（token 过期，可重登重试）与其它失败。
            const err = new Error("HTTP " + res.statusCode + " " + str((parsed && (parsed.error || parsed.message)) || "", 160));
            err.statusCode = res.statusCode;
            reject(err);
          } else resolve(parsed);
        });
      });
    } catch (e) { reject(e); return; }
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("后端请求超时")));
    if (payload != null) req.write(payload);
    req.end();
  });
}

// 业务引擎认证：登录拿 JWT。账号来自插件设置 authPhone / authPassword
// （也可用环境变量 CYT_AUTH_PHONE / CYT_AUTH_PASSWORD）；本地模式未配置时才退回后端内置
// 种子管理员（仅本机 data.json 存在该账号时可用）。token 缓存到内存，避免每次调用都登录。
// 失败退避（0.6.2）：登录失败后同一账号 30 秒内不再重试 —— 后端登录有失败限流，
// 旧版 relay 每 1.5s 打一次登录，会把管理员账号刷进锁定。
let _localToken = { value: "", at: 0, phone: "" };
let _loginFail = { phone: "", nextAt: 0, reason: "" };
function invalidateToken() { _localToken = { value: "", at: 0, phone: "" }; }
async function getLocalToken(port, phone, password) {
  const now = Date.now();
  const key = String(phone || "");
  if (_localToken.value && _localToken.phone === key && now - _localToken.at < 20 * 60 * 1000) return _localToken.value;
  if (_loginFail.phone === key && _loginFail.nextAt > now) return "";
  let why = "";
  try {
    const r = await httpJson({ port, path: "/api/auth/login", method: "POST", body: { phone: key, password: String(password || "") }, timeout: 10000 });
    if (r && typeof r.token === "string" && r.token) {
      _localToken = { value: r.token, at: now, phone: key };
      _loginFail = { phone: "", nextAt: 0, reason: "" };
      return r.token;
    }
    why = "登录响应未返回 token（后端未就绪或账号被禁用）";
  } catch (e) { why = String((e && e.message) || e).slice(0, 160) || "登录请求失败"; }
  // 失败原因必须留下：旧版静默吞掉后，relay 只能报「登录失败」却说不出是密码错、地址错还是被限流
  _loginFail = { phone: key, nextAt: now + 30000, reason: why };
  return "";
}

function loginFailMsg(phone) {
  return "业务账号登录失败（" + str(phone, 40) + "）。请在「设置 → 业务写操作认证」填写"
    + (remoteTarget() ? "服务器" : "本机") + "管理员手机号与密码。";
}

// 带凭证调用业务接口；401 = token 过期/被吊销 → 失效缓存重登并重试一次。
// 旧版缓存 20 分钟，过期后 runTool / 审批 / 中继全部 401 且永不自愈。
async function authJson(opts, phone, password) {
  const doCall = async () => {
    const token = await getLocalToken(opts.port, phone, password);
    if (!token) throw new Error(loginFailMsg(phone));
    return httpJson({ ...opts, headers: { ...(isObj(opts.headers) ? opts.headers : {}), authorization: "Bearer " + token } });
  };
  try { return await doCall(); }
  catch (e) {
    if (e && e.statusCode === 401) { invalidateToken(); return await doCall(); }
    throw e;
  }
}

function coerce(value, type) {
  if (value == null) return value;
  if (type === "array" || type === "object") {
    if (typeof value === "string") { try { return JSON.parse(value); } catch { throw new Error("参数不是合法 JSON：" + clip(value, 80)); } }
    return value;
  }
  if (type === "number") { const n = Number(value); if (!Number.isFinite(n)) throw new Error("参数不是数字：" + str(value, 60)); return n; }
  if (type === "boolean") return value === true || value === "true" || value === 1 || value === "1";
  return value;
}

async function readBody(req, max) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > (max || 4e6)) throw new Error("请求体过大"); }
  return raw;
}

// 数据读取告警：readData 每次读盘后写入，snapshotOf / overview 读出来带给调用方。
// 旧代码读失败时静默沿用上一次成功快照 —— 用户看到的仍是「成功」的旧数据，
// 完全无从判断这份数据是不是过期的（这正是 85 单变 0 单时无人察觉的原因之一）。
let LAST_DATA_WARNING = "";

function snapshotOf(data, toolResult) {
  const d = isObj(data) ? data : {};
  const orders = rowsOf(d.projects).filter((x) => !x.deleted).sort((a, b) => Number(b.createdAt || b.updatedAt || 0) - Number(a.createdAt || a.updatedAt || 0)).slice(0, 8).map((p) => ({
    id: str(p.id, 60), no: str(p.no || p.orderNo || p.code, 60), customer: str(p.customerName || p.clientName || p.customer, 80),
    status: str(p.status, 40), destination: str(p.destination || p.destPort || p.dest, 60), createdAt: str(p.createdAt, 40),
  }));
  const quotes = rowsOf(d.quotes).slice(0, 8).map((q) => ({ id: str(q.id, 60), no: str(q.quoteNo || q.no, 60), customer: str(q.customerName || q.customer, 80), total: q.total != null ? q.total : null, status: str(q.status, 40) }));
  const tasks = rowsOf(d.todos).slice(0, 8).map((t) => ({ id: str(t.id, 60), title: str(t.title || t.content, 120), dueAt: str(t.dueAt || t.deadline, 40), status: str(t.status, 40) }));
  const approvals = rowsOf(d.approvals).slice(0, 8).map((a) => ({ id: str(a.id, 60), title: str(a.title || a.summary, 120), status: str(a.status, 40), createdAt: str(a.createdAt, 40) }));
  const jobs = rowsOf(d.agentJobs).slice(0, 8).map((j) => ({ id: str(j.id, 60), skill: str(j.skill, 80), status: str(j.status, 40), companyId: str(j.companyId, 60) }));
  const feed = rowsOf(d.feed).slice(0, 6).map((x) => ({ id: str(x.id, 60), type: str(x.type || x.action, 40), summary: str(x.summary || x.text || x.content, 140), at: str(x.createdAt || x.at, 40) }));
  const snap = {
    generatedAt: new Date().toISOString(),
    source: "本地业务数据文件（只读快照，未执行写操作）",
    metrics: { orders: rowsOf(d.projects).length, quotes: rowsOf(d.quotes).length, tasks: rowsOf(d.todos).length, jobs: rowsOf(d.agentJobs).length, approvals: rowsOf(d.approvals).length },
    orders, quotes, tasks, approvals, jobs, feed,
  };
  if (LAST_DATA_WARNING) snap.dataWarning = LAST_DATA_WARNING;
  if (toolResult !== undefined && toolResult !== null) snap.toolResult = clip(JSON.stringify(jsonSafe(toolResult)), 6000);
  return snap;
}

export function apply(ctx) {
  ctx.effect(() => {
    const registrations = [];
    const toolDisposers = [];

    const getLlm = () => {
      try { return (ctx.get && ctx.get("llm")) || null; } catch { return null; }
    };

    function settings() {
      const raw = readJson(SETTINGS_FILE, {});
      return { ...DEFAULT_SETTINGS, ...(isObj(raw) ? raw : {}) };
    }

    // 当前授权状态：首次使用自动开始 14 天试用。
    // 修复两点：
    //  ① 旧代码**每次调用都写一次 settings.json**，而 runTool 每次工具调用都会走到这里
    //     —— 111 个工具被高频调用时等于每次调用都触发一次磁盘写（无谓 IO + 写盘争用）。
    //     现在只在 trialStartedAt / lastSeenAt 真的变化时才写。
    //  ② 起始时间由 license.js 封存到数据目录 .trial（HMAC 盖章），改 settings 里的数字
    //     拿不到新试用；这里负责把封存值纠正回 settings，避免 UI 显示假的起始时间。
    let _licCache = { at: 0, state: null };
    function invalidateLicenseCache() { _licCache = { at: 0, state: null }; }
    function currentLicense() {
      const now = Date.now();
      if (_licCache.state && now - _licCache.at < 3000) return _licCache.state;
      const s = settings();
      const prevTrial = Number(s.trialStartedAt || 0);
      const prevSeen = Number(s.lastSeenAt || 0);
      const state = licenseState(s, now);
      const wantTrial = Number(state.trialStartedAt || 0) || prevTrial;
      const wantSeen = Math.max(now, prevSeen);   // 单调递增，回拨系统时间不生效
      if (wantTrial !== prevTrial || wantSeen !== prevSeen) {
        s.trialStartedAt = wantTrial;
        s.lastSeenAt = wantSeen;
        try { writeJsonAtomic(SETTINGS_FILE, s); } catch { /* 写不了也不阻塞 */ }
      }
      _licCache = { at: now, state };
      return state;
    }

    let dataCache = { file: "", mtime: -1, size: -1, value: {} };
    function readData(force) {
      const file = String(settings().dataFile || DEFAULT_DATA_FILE);
      try {
        const st = fs.statSync(file);
        if (!force && dataCache.file === file && dataCache.mtime === st.mtimeMs && dataCache.size === st.size) {
          LAST_DATA_WARNING = "";   // 命中新鲜缓存，不是陈旧数据
          return dataCache.value;
        }
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        dataCache = { file, mtime: st.mtimeMs, size: st.size, value: isObj(parsed) ? parsed : {} };
        LAST_DATA_WARNING = "";
      } catch (e) {
        // 沿用最近一次成功快照（保持只读可用），但**必须显式标记为陈旧**，
        // 否则调用方无法区分「业务数据就是这么多」和「我根本没读到数据」。
        const has = !!(dataCache && dataCache.value && dataCache.file);
        LAST_DATA_WARNING = has
          ? "数据文件读取失败（" + String((e && e.message) || e) + "），以下为最近一次成功读取的快照，可能已过期。"
          : "数据文件读取失败（" + String((e && e.message) || e) + "），且无历史快照，返回空数据。";
      }
      return dataCache.value;
    }

    const backend = { child: null, attempted: false, at: 0, error: "" };

    /**
     * 本机授权档位 → 注入给后端的 CYT_LICENSE_PLAN。
     * license 源取 payload.plan（已用内置公钥验签）；trial 源按封顶档 TRIAL_MAX_TIER 计；
     * 其余（free / 读不到授权状态）一律 free。异常时兜底 free —— 宁可少给权限，不可多放行。
     */
    function licensePlanForBackend() {
      try {
        const st = currentLicense();
        if (!st) return "free";
        if (st.source === "license") return String(st.plan || "free").toLowerCase();
        if (st.source === "trial") return String(TRIAL_MAX_TIER || "pro").toLowerCase();
        return "free";
      } catch (e) { return "free"; }
    }

    /** 数据文件里是否一个用户都没有（决定要不要放行种子管理员）。读不到 → 按「有人」处理（不放行）。 */
    function dataFileHasNoUser(file) {
      try {
        const j = JSON.parse(fs.readFileSync(String(file), "utf8"));
        const u = j && j.users;
        return !!(u && typeof u === "object" && Object.keys(u).length === 0);
      } catch (e) { return false; }
    }

    async function ensureBackend() {
      const rtE = remoteTarget();
      if (rtE) return { running: true, port: rtE.port, dataFile: "", mode: "remote", origin: rtE.origin, error: "" };
      const cfg = settings();
      const port = Number(cfg.port) || DEFAULT_PORT;
      const dataFile = String(cfg.dataFile || DEFAULT_DATA_FILE);
      const health = await probeHealth(port, dataFile);
      if (health.ok) { backend.error = ""; backend.verified = !health.unverified; return { running: true, port, dataFile, error: "" }; }
      const now = Date.now();
      if (backend.attempted && now - backend.at < 30000) {
        return { running: false, port, dataFile, error: backend.error || "后端未运行（只读模式）" };
      }
      backend.attempted = true;
      backend.at = now;
      try {
        const env = { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_FILE: dataFile, CYT_PLUGIN_TOKEN: BACKEND_TOKEN };
        // 后端套餐闸（access-gate.js）此前因 NODE_ENV 非 production 而整段放行 ——
        // 等于「付费能力的服务端闸形同虚设」。这里以生产模式拉起，让闸真正生效；
        // 同时把本机授权档位注入 CYT_LICENSE_PLAN，供后端区分 free / 付费。
        // （独立部署的后端不受此 env 影响，仍按 company.plan 走原逻辑。）
        env.NODE_ENV = "production";
        // A3 密钥落位：resolveSecrets 的缺省目录是 backend/__dirname。安装目录在 node_modules 里，
        // 写入可能被拒（失败被静默吞掉），后果是每次启动都重新生成随机密钥：
        //   · JWT_SECRET 变 → 每次重启全员掉登录；
        //   · IDCARD_ENC_KEY 变 → 上一轮加密的身份证密文这一轮就解不开 = 真数据丢失。
        // 指到与 data.json 同目录（插件数据目录，肯定可写），密钥与数据同生共死、插件升级不丢。
        env.SECRET_DIR = path.dirname(dataFile);
        env.CYT_LICENSE_PLAN = licensePlanForBackend();
        // 严格闸（v0.6.1）：非白名单端点没有任何凭证时直接 401，不再"无凭证也放行到路由层"。
        // 插件侧所有业务调用都会先登录并带 Bearer（见 runTool 的 def.auth 分支），不受影响；
        // /api/open/、/api/auth/、/api/health 等白名单端点在闸内已先行放行。
        env.CYT_GATE_STRICT = "1";
        // 严格平台身份：不再把「租户主账户 + role=ADMIN」当成平台方。种子管理员走 isOwner 公司
        // 分支（isPlatformOwnerUser），不受影响；租户侧提权拿到的 ADMIN 不再越权。
        env.CYT_STRICT_OPERATORS = "1";
        // 生产模式默认不创建弱口令种子管理员；仅当数据文件里一个用户都没有时才显式放行，
        // 否则全新安装会「没有账号可登录」。
        if (dataFileHasNoUser(dataFile)) env.ALLOW_SEED_ADMIN = "1";
        if (process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
        const serverPath = backendServerPath();
        const child = spawn(process.execPath, [serverPath], {
          env, cwd: path.dirname(serverPath), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: false,
        });
        try {
          const engineLog = path.join(STATE_DIR, "engine.log");
          fs.mkdirSync(STATE_DIR, { recursive: true });
          const stream = fs.createWriteStream(engineLog, { flags: "a" });
          stream.write("\n===== spawn " + new Date().toISOString() + " =====\n");
          child.stdout.on("data", (d) => { try { stream.write(d); } catch {} });
          child.stderr.on("data", (d) => { try { stream.write(d); } catch {} });
        } catch { /* ignore */ }
        backend.child = child;
        child.on("error", (e) => { backend.error = "业务引擎启动失败：" + String((e && e.message) || e); });
        child.on("exit", (code) => { if (backend.child === child) { backend.child = null; backend.error = "业务引擎已退出（code " + code + "）"; } });
        let ok = false;
        for (let i = 0; i < 40; i++) {
          await delay(200);
          const h = await probeHealth(port, dataFile);
          if (h.ok) { ok = true; break; }
          if (child.exitCode != null) break;
        }
        if (ok) { backend.error = ""; return { running: true, port, dataFile, error: "" }; }
        backend.error = backend.error || "业务引擎未在 8 秒内就绪（只读模式）";
      } catch (e) {
        backend.error = "业务引擎启动失败：" + String((e && e.message) || e);
      }
      return { running: false, port, dataFile, error: backend.error };
    }

    let llmOptsCache = { at: 0, service: null, data: null };
    async function listLlmOptions(force) {
      const service = getLlm();
      if (!service || typeof service.stream !== "function") return { providers: [], resolved: null, error: "llm 服务不可用" };
      if (!force && llmOptsCache.data && llmOptsCache.service === service && Date.now() - llmOptsCache.at < 30000) return llmOptsCache.data;
      // 提速：listProviders 与 listConfigurableProviders 并行，listModels 全部并行拉取（原为逐个串行 await），30s 内缓存复用
      const [provRes, cfgRes] = await Promise.all([
        (typeof service.listProviders === "function") ? Promise.resolve(service.listProviders()).catch(() => []) : Promise.resolve([]),
        (typeof service.listConfigurableProviders === "function") ? Promise.resolve(service.listConfigurableProviders()).catch(() => []) : Promise.resolve([])
      ]);
      const wanted = [];
      const seen = new Set();
      const collect = (id, name) => {
        const key = String(id || "");
        if (!key || seen.has(key)) return;
        seen.add(key);
        wanted.push({ id: key, name: str(name || key, 120) });
      };
      for (const p of (Array.isArray(provRes) ? provRes : [])) collect(p && p.id, (p && p.name) || (p && p.id));
      for (const c of (Array.isArray(cfgRes) ? cfgRes : [])) {
        const id = c && (c.id !== undefined ? c.id : (c.key !== undefined ? c.key : (c.settingsNs !== undefined ? c.settingsNs : c.name)));
        if (id) collect(String(id), (c && (c.name || c.title)) || String(id));
      }
      const out = await Promise.all(wanted.map(async (w) => {
        try {
          const models = await service.listModels(w.id);
          return { id: w.id, name: w.name, models: (Array.isArray(models) ? models : []).map((m) => ({ id: str(m && m.id, 120), name: str((m && m.name) || (m && m.id), 120) })) };
        } catch (e) {
          return { id: w.id, name: w.name, models: [], error: str((e && e.message) || e, 200) };
        }
      }));
      const data = { providers: out, resolved: resolveModel(out) };
      llmOptsCache = { at: Date.now(), service, data };
      return data;
    }

    async function complete(args, hooks) {
      const service = getLlm();
      if (!service || typeof service.stream !== "function") throw new Error("llm 服务不可用");
      const want = isObj(args) ? args : {};
      const emit = (name, payload) => { try { if (hooks && typeof hooks[name] === "function") hooks[name](payload); } catch { /* 回调失败不影响生成 */ } };
      const { providers } = await listLlmOptions();
      const resolved = resolveModel(providers, want);
      if (!resolved) throw new Error("没有可用模型，请先在 Harness 设置中配置模型提供方");
      const system = str(want.system || "", 20000);
      const user = str(want.user != null ? want.user : (want.question != null ? want.question : (want.input != null ? want.input : want.text)), 40000);
      if (!user.trim()) throw new Error("缺少提问内容");
      const temperature = typeof want.temperature === "number" && Number.isFinite(want.temperature) ? want.temperature : undefined;
      const maxTokens = typeof want.maxTokens === "number" && Number.isFinite(want.maxTokens) && want.maxTokens > 0 ? want.maxTokens : undefined;
      const tuned = { ...(temperature === undefined ? {} : { temperature }), ...(maxTokens === undefined ? {} : { maxTokens }) };
      const userMessage = { role: "user", content: [{ type: "text", text: user }] };
      const run = async (options, label) => {
        let text = "";
        const kinds = [];
        let finishKind = "";
        let finishMsg = "";
        emit("onAttempt", { label, provider: resolved.provider, model: resolved.model });
        try {
          for await (const chunk of service.stream(options)) {
            const type = chunk && chunk.type;
            kinds.push(String(type || "unknown"));
            if (type === "reasoning-delta") { if (typeof chunk.text === "string") emit("onReasoning", chunk.text); }
            else if (type === "text-delta" || type === "text") { if (typeof chunk.text === "string") { text += chunk.text; emit("onText", chunk.text); } }
            else if (type === "finish") {
              const reason = chunk && chunk.reason;
              if (reason && typeof reason === "object") { finishKind = str(reason.kind, 80); finishMsg = str(reason.failure && reason.failure.message, 300); }
              else if (typeof reason === "string") finishKind = str(reason, 80);
            }
          }
          return { text, kinds, finishKind, finishMsg, error: "" };
        } catch (e) {
          return { text: "", kinds, finishKind, finishMsg, error: str((e && e.message) || e, 400) };
        }
      };
      const base = {
        provider: resolved.provider, model: resolved.model, ...(system ? { system } : {}), messages: [userMessage], ...tuned,
        sessionId: "dsh-cyt-forwarder", purpose: "dsh-cyt-forwarder",
      };
      const primary = await run(base, "默认");
      if (primary.text.trim()) return { text: primary.text, provider: resolved.provider, model: resolved.model, variant: "system" };
      // 没有正文时只重试一次：把 system 折进 messages 并追加一句追问，绝不改模型参数。
      const nudge = { role: "user", content: [{ type: "text", text: "（继续）请把你的最终答案完整地作为正文输出，不要只输出思考内容。" }] };
      const retryOptions = {
        provider: resolved.provider, model: resolved.model,
        messages: [...(system ? [{ role: "system", content: [{ type: "text", text: system }] }] : []), userMessage, nudge],
        ...tuned, sessionId: "dsh-cyt-forwarder", purpose: "dsh-cyt-forwarder",
      };
      const retry = await run(retryOptions, "追问正文");
      if (retry.text.trim()) return { text: retry.text, provider: resolved.provider, model: resolved.model, variant: "retry" };
      // 用户没有显式指定模型时，自动回退到 Harness 里其它已配置的提供方（例如 deepseek-official
      // 的 Key 失效时切到 workbuddy / our-free-model），避免整个工作台因一个 Key 失效而不可用。
      if (!want.provider && !want.model) {
        for (const p of providers) {
          if (!p || p.id === resolved.provider) continue;
          for (const m of ((p.models || []).slice(0, 2))) {
            if (!m || !m.id) continue;
            const alt = {
              provider: p.id, model: m.id, ...(system ? { system } : {}), messages: [userMessage], ...tuned,
              sessionId: "dsh-cyt-forwarder", purpose: "dsh-cyt-forwarder",
            };
            const r = await run(alt, "回退 " + p.id + "/" + m.id);
            if (r.text.trim()) return { text: r.text, provider: p.id, model: m.id, variant: "fallback" };
          }
        }
      }
      const why = primary.finishKind === "max-tokens" ? "输出在预算内被截断"
        : (primary.finishKind ? "模型结束而未输出正文（finish=" + primary.finishKind + (primary.finishMsg ? "：" + primary.finishMsg : "") + "）" : "模型未返回正文");
      throw new Error(why + "（provider=" + resolved.provider + " model=" + resolved.model + "）。"
        + (primary.error ? "首次错误：" + primary.error + "。" : "")
        + (retry.error ? "重试错误：" + retry.error + "。" : "")
        + "插件未修改模型参数；建议换一个文本模型重试。");
    }

    // ===== 远程模式的业务凭证与数据快照（0.6.2）=====
    // 远程模式绝不回退内置默认口令（13800000000/admin123）：那是本机演示种子账号，
    // 拿它去反复登录远程服务器 = 用已知弱口令撞库，既会被登录限流把真管理员刷进锁定，
    // 也把凭据写进服务端失败日志。远程必须显式配置 authPhone / authPassword。
    const REMOTE_CREDS_MSG = "远程模式未配置服务器账号：请在「设置 → 业务写操作认证」填写服务器管理员手机号与密码（不使用内置默认口令尝试远程服务器）。";
    function authCreds() {
      const s = settings();
      const remote = !!remoteTarget();
      const phone = String(s.authPhone || process.env.CYT_AUTH_PHONE || (remote ? "" : "13800000000"));
      const password = String(s.authPassword || process.env.CYT_AUTH_PASSWORD || (remote ? "" : "admin123"));
      if (!phone || !password) return null;
      return { phone, password };
    }

    // 远程模式的业务快照：直接问服务器要，不再读本地 data.json。
    // 旧版 overview / 智能问数 / 岗位草稿 / 任务审批一律读本地文件 —— 远程模式本机没有
    // 数据文件，于是服务器上有 85 单、插件指挥舱却显示 0 单、问数答「无数据」。
    async function remoteSnapshot() {
      const rt = remoteTarget();
      const c = authCreds();
      if (!rt) throw new Error("未配置服务器地址");
      if (!c) throw new Error(REMOTE_CREDS_MSG);
      const g = (label, p) => authJson({ port: rt.port, path: p, method: "GET", timeout: 20000 }, c.phone, c.password)
        .then((v) => ({ v, err: null })).catch((e) => ({ v: null, err: label + "：" + str((e && e.message) || e, 80) }));
      const [proj, todos, appr, quotes, jobsR] = await Promise.all([
        g("订单", "/api/projects"), g("待办", "/api/todos"), g("审批", "/api/approvals"),
        g("报价", "/api/quotes/history"), g("执行任务", "/api/agentops/jobs?limit=200"),
      ]);
      // 单端点失败不许静默变 0：记下来，由 businessSnapshot 透出给模型与界面。
      const partial = [proj, todos, appr, quotes, jobsR].filter((x) => x.err).map((x) => x.err);
      const projects = rowsOf(proj.v && proj.v.projects).filter((x) => !x.deleted)
        .sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
      const todoRows = rowsOf(todos.v && todos.v.todos);
      const apprRows = rowsOf(appr.v && appr.v.approvals);
      const recent = projects.slice(0, 8).map((p) => ({
        id: str(p.id, 60),
        title: str(p.name || p.orderNo || p.no || p.id, 100),
        summary: str(p.customerName || p.clientName || p.customer || "", 80) + " · " + str(p.statusKey || p.status || "", 40),
        no: str(p.no || p.orderNo || p.code, 60),
        customer: str(p.customerName || p.clientName || p.customer, 100),
        status: str(p.statusKey || p.status, 40),
        createdAt: p.updatedAt || p.createdAt || 0,
      }));
      return {
        // 口径按货代一线习惯：待办 = 未完成（done≠true），审批 = 待处理（PENDING），
        // 否则「待办」把做完的事也算进去，KPI 只涨不跌、毫无管理价值。
        metrics: {
          orders: projects.length,
          quotes: rowsOf(quotes.v && quotes.v.quotes).length,
          tasks: todoRows.filter((t) => !t.done && !t.deleted).length,
          jobs: rowsOf(jobsR.v && jobsR.v.items).length,
          approvals: apprRows.filter((a) => !a.deleted && String(a.status || "").toUpperCase() === "PENDING").length,
        },
        recent,
        origin: rt.origin,
        partial,
      };
    }

    // 业务快照统一入口：远程模式问服务器，本地模式读 data.json。
    // 极速优化：智能问数 / 岗位草稿连续发起时复用 20 秒内的只读快照，避免每次重复打 5 个远程端点。
    // 写操作与设置变更会立即失效缓存，绝不返回过期数据。
    let _snapCache = { at: 0, value: null };
    function invalidateSnapCache() { _snapCache = { at: 0, value: null }; }
    async function businessSnapshot(toolResult) {
      if (remoteTarget()) {
        if (!_snapCache.value || Date.now() - _snapCache.at > 20000) {
        try {
          const r = await remoteSnapshot();
          const snap = {
            generatedAt: new Date().toISOString(),
            source: "服务器业务数据（只读快照，未执行写操作）",
            metrics: r.metrics, orders: r.recent, quotes: [], tasks: [], approvals: [], jobs: [], feed: [],
          };
          if (r.partial && r.partial.length) snap.dataWarning = "部分指标取数失败（已按可用数据统计）：" + r.partial.join("；");
          _snapCache = { at: Date.now(), value: snap };
        } catch (e) {
          // 远程取数失败不许悄悄返回「无数据」：带上原因，让模型与界面都能看见。
          const snap = snapshotOf(readData());
          snap.source = "远程取数失败，已回退本地快照";
          snap.dataWarning = "远程业务数据获取失败：" + str((e && e.message) || e, 300);
          _snapCache = { at: Date.now(), value: snap };
        }
        }
        const snap = jsonSafe(_snapCache.value);
          if (toolResult !== undefined && toolResult !== null) snap.toolResult = clip(JSON.stringify(jsonSafe(toolResult)), 6000);
          return snap;
      }
      return snapshotOf(readData(), toolResult);
    }

    // ===== DSH 端 AI 中继轮询（仅远程模式）=====
    // 服务器通过 GET /api/harness/pending 下发待答请求；插件用 Harness 本地模型 complete()
    // 生成答案，POST /api/harness/answer 回传。local 模式（未配 serverUrl）完全不启动。
    // 加固（0.6.2）：① 登录/网络失败按指数退避（1.5s → 60s）而不是死磕 1.5s，避免触发
    // 后端登录限流；② 远程不再回退内置默认口令；③ 单轮并发 inFlight 有上限；
    // ④ 关掉 serverUrl 时本轮就清 timer（旧版只置 running=false，interval 继续空转）。
    const RELAY_MAX_INFLIGHT = 6;
    const relay = {
      timer: null, busy: false, inFlight: new Set(),
      running: false, processed: 0, errors: 0, lastError: "",
      failStreak: 0, nextDelayMs: 1500, nextRunAt: 0, lastOkAt: 0,
    };
    function relayStatus() {
      return {
        running: !!relay.running, processed: relay.processed, errors: relay.errors,
        lastError: str(relay.lastError, 600), failStreak: relay.failStreak,
        nextPollMs: relay.nextRunAt > Date.now() ? relay.nextRunAt - Date.now() : 0,
        intervalMs: relay.nextDelayMs, inFlight: relay.inFlight.size, lastOkAt: relay.lastOkAt,
      };
    }
    function scheduleRelayNext(delayMs) {
      if (!relay.running || !remoteTarget()) { stopRelay(); return; }
      relay.nextDelayMs = delayMs;
      relay.nextRunAt = delayMs > 0 ? Date.now() + delayMs : 0;
      if (relay.timer) clearTimeout(relay.timer);
      relay.timer = setTimeout(() => { relay.timer = null; void relayTick(); }, delayMs);
      if (relay.timer && typeof relay.timer.unref === "function") relay.timer.unref();
    }
    async function relayTick() {
      const rt = remoteTarget();
      if (!rt || !relay.running) { stopRelay(); return; } // 运行中若关掉 serverUrl：停循环并清 timer
      if (relay.busy) { scheduleRelayNext(500); return; } // 上一轮网络请求未结束则稍后重试
      relay.busy = true;
      let nextDelay = 0;
      try {
        const c = authCreds();
        if (!c) throw new Error(REMOTE_CREDS_MSG);
        const token = await getLocalToken(rt.port, c.phone, c.password);
        if (!token) throw new Error("服务器登录失败（同一账号失败后 30 秒内不重试）："
          + ((_loginFail.phone === c.phone && _loginFail.reason) || "未知原因")
          + "。凭证已填写，无需重填；请核对密码与服务器地址。账号：" + str(c.phone, 40));
        const headers = { authorization: "Bearer " + token };
        // httpJson 在远程模式下按 remoteTarget() 自动套用 proto/prefix/servername/host/port
        // 长轮询：空闲时挂起在服务端，新题入队毫秒级返回（timeout 30s > 服务端挂起上限 25s）
        const pending = await httpJson({ port: rt.port, path: "/api/harness/pending?waitMs=20000&limit=20", method: "GET", headers, timeout: 30000 });
        // 先处理取消指令：立即停止正在运行的真实 Agent（不再空跑到超时）
        const cancelIds = pending && Array.isArray(pending.cancelIds) ? pending.cancelIds : [];
        for (const cid of cancelIds) { try { agentBridge.cancel(String(cid)); } catch { /* 忽略单个取消失败 */ } }
        const items = pending && Array.isArray(pending.items) ? pending.items : [];
        for (const item of items) {
          if (!isObj(item) || item.id == null) continue;
          const key = str(item.id, 120);
          if (!key || relay.inFlight.has(key)) continue;   // 本地 Set 去重：同一 id 不并发处理
          if (relay.inFlight.size >= RELAY_MAX_INFLIGHT) break;  // 单轮并发上限，下一轮继续取
          relay.inFlight.add(key);
          // 每条独立处理，不阻塞轮询节拍；处理完成（含失败）才释放 id
          void (async () => {
            try {
              // 服务器 take() 返回 {id, payload:{system,user,model,maxOutputTokens,mode,capabilities,...}, ...}
              const p = isObj(item.payload) ? item.payload : item;
              const wantAgent = String(p.mode || item.mode || "") === "agent"
                || (Array.isArray(p.capabilities) && p.capabilities.indexOf("computer-use") >= 0);
              let out;
              if (wantAgent) {
                // 方案 A：真实 DSH Agent 轮次（Harness 模型 + 全局工具含 cua_* 电脑操作）
                out = await agentBridge.run({
                  task: p.user || p.question || p.task,
                  system: p.system,
                  context: p.context,
                  provider: p.provider || item.provider,
                  model: p.model || item.model,
                  capabilities: p.capabilities || item.capabilities,
                  timeoutMs: Number(p.timeoutMs) || 240000,
                  traceId: p.traceId || item.traceId,
                });
                if (!out.ok) throw new Error(out.error || "Agent 任务失败");
              } else {
                // 兼容旧版文本代答（mode:'llm' 或未指定）
                out = await complete({
                  provider: p.provider || item.provider, model: p.model || item.model,
                  system: p.system, user: p.user,
                  maxTokens: Number(p.maxOutputTokens),
                });
              }
              await httpJson({ port: rt.port, path: "/api/harness/answer", method: "POST",
                body: { id: item.id, text: out.text, mode: wantAgent ? "agent" : "llm", structured: out.structured || [], traceId: p.traceId || item.traceId || "" }, headers, timeout: 15000 });
              relay.processed++;
            } catch (e) {
              const msg = str((e && e.message) || e, 600);
              relay.errors++;
              relay.lastError = msg;
              try {
                await httpJson({ port: rt.port, path: "/api/harness/answer", method: "POST",
                  body: { id: item.id, error: msg }, headers, timeout: 15000 });
              } catch { /* 回传失败也不阻塞下一轮 */ }
            } finally {
              relay.inFlight.delete(key);
            }
          })();
        }
        relay.failStreak = 0;                       // 链路健康，重置退避
        relay.lastOkAt = Date.now();
        // 链路已恢复健康：清空历史 lastError，避免 cyt_harness_relay_status 在已恢复后仍报「最近错误：登录失败」误导用户。
        relay.lastError = "";
        // 新版服务端支持长轮询：立即挂上下一轮挂起请求；旧版无 longPoll 字段则按 1.2s 温和轮询避免空转
        nextDelay = pending && pending.longPoll ? (items.length ? 50 : 0) : (items.length ? 300 : 1200);
      } catch (e) {
        relay.errors++;
        relay.lastError = str((e && e.message) || e, 600);
        relay.failStreak++;
        nextDelay = Math.min(60000, 1500 * Math.pow(2, Math.min(relay.failStreak, 6)));
      } finally {
        relay.busy = false;
      }
      scheduleRelayNext(nextDelay);
    }
    function startRelay() {
      const rt = remoteTarget();
      if (!rt) { stopRelay(); return; }             // local 模式不启动远程中继
      if (relay.running) return;                    // 已在运行不重复启动
      relay.running = true;
      relay.nextRunAt = 0;
      void relayTick();                             // 立即挂上长轮询
    }
    function stopRelay() {
      relay.running = false;
      relay.nextRunAt = 0;
      if (relay.timer) { clearTimeout(relay.timer); relay.timer = null; }
    }

    async function runTool(id, rawArgs) {
      const def = TOOL_MAP.get(String(id || ""));
      if (!def) throw new Error("未知工具：" + str(id, 80) + "。请在工作台「工具箱」查看可用工具 id，或调用 cyt_status 获取工具清单。");
      const lic = currentLicense();
      if (!tierAllowed(lic, def.tier || "free")) {
        throw new Error("「" + def.name + "」需要「" + (TIER_NAME[def.tier] || def.tier) + "」授权（当前：" + lic.planName + "）。请到「授权与订阅」页输入授权码或查看升级方式。");
      }
      const args = isObj(rawArgs) ? rawArgs : {};
      if (def.danger && args.__confirm !== true && args.__confirm !== "true") {
        // 顺序写死在错误文案里：先拿到用户的明确同意，才允许模型自己补 __confirm ——
        // 旧文案直接教模型传 __confirm: true，等于让模型自问自答绕过确认闸。
        throw new Error("危险操作（" + def.name + "）需要确认：请先向用户说明后果并获得用户明确同意，再传 __confirm: true 执行。");
      }
      const placeholders = new Set();
      let route = def.path;
      const matches = route.match(/\{([A-Za-z0-9_]+)\}/g) || [];
      for (const token of matches) {
        const key = token.slice(1, -1);
        placeholders.add(key);
        const value = str(args[key], 160).trim();
        if (!value) throw new Error("缺少参数：" + key);
        route = route.replace(token, encodeURIComponent(value));
      }
      // 必填参数必须在调用前校验：旧版只转换调用方传了的字段，漏传必填时静默沿用后端默认值，
      // 用户以为按自己输入执行，实际得到的是另一套参数的估算/核算结果。
      const missing = (def.fields || []).filter((f) => f.required && !placeholders.has(f.key)
        && (!Object.prototype.hasOwnProperty.call(args, f.key) || args[f.key] === null || args[f.key] === ""))
        .map((f) => f.key);
      if (missing.length) throw new Error("「" + def.name + "」缺少必填参数：" + missing.join("、") + "（工具：" + def.id + "）");
      const body = {};
      for (const field of def.fields) {
        const key = field.key;
        if (placeholders.has(key) || !Object.prototype.hasOwnProperty.call(args, key)) continue;
        body[key] = coerce(args[key], field.type);
      }
      if (def.method === "GET") {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (v == null || v === "") continue;
          params.set(k, (typeof v === "object" ? JSON.stringify(jsonSafe(v)) : String(v)));
        }
        const qs = params.toString();
        if (qs) route += (route.indexOf("?") >= 0 ? "&" : "?") + qs;
      }
      if (def.method !== "GET") invalidateSnapCache();
      const status = await ensureBackend();
      if (!status.running) throw new Error("业务后端不可用（" + status.error + "）；此工具需要后端服务。");
      const bodyMethod = def.method === "POST" || def.method === "PUT" || def.method === "PATCH";
      const opts = { port: status.port, path: route, method: def.method, body: bodyMethod ? body : null };
      let result;
      if (def.auth) {
        const c = authCreds();
        if (!c) throw new Error(REMOTE_CREDS_MSG);
        result = await authJson(opts, c.phone, c.password);   // 401 自动重登重试一次
      } else {
        result = await httpJson(opts);
      }
      return { ok: true, id: def.id, name: def.name, result: jsonSafe(result) };
    }

    // ===== 方案 A：网页端唯一 UI + 真实 DSH Agent 执行桥（0.7.0）=====
    // 业务工具沿用 runTool 的授权/危险确认口径；结构化结果落盘到插件数据目录，
    // 同时随任务结果回传网页端，便于核对 Agent 从无 API 桌面应用中读取的数据。
    // 精简工具目录：优先全部 GET 只读工具（免确认、低风险）+ 高频报价/核验类工具，每条压缩到一行
    const TOOL_CATALOG_TEXT = TOOL_DEFS.filter((t) => t.method === "GET" || /quote|xray|crossdoc|hs|rate|demand|credit/i.test(t.id + " " + t.name)).slice(0, 80).map((t) => {
      const reqKeys = (t.fields || []).filter((f) => f.required).map((f) => f.key);
      return t.id + "(" + (t.name || "") + (reqKeys.length ? " 必填:" + reqKeys.join(",") : "") + ")";
    }).join("；");
    const agentBridge = createAgentBridge(ctx, {
      toolCatalog: TOOL_CATALOG_TEXT,
      async businessCall(id, args) { return runTool(id, args); },
      async submitResult(args) {
        const title = str(args && args.title, 120) || "Agent 采集结果";
        const data = jsonSafe(args && args.data ? args.data : {});
        const note = str(args && args.note, 1000);
        return saveArtifact("agent-task", title, JSON.stringify({ title, note, data }, null, 2));
      },
    });

    function saveArtifact(roleId, title, content) {
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      const id = "art_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      const item = { id, roleId: String(roleId || ""), title: str(title, 120), createdAt: new Date().toISOString(), content: String(content || ""), preview: clip(String(content || ""), 180) };
      fs.writeFileSync(path.join(ARTIFACT_DIR, id + ".json"), JSON.stringify(jsonSafe(item), null, 2), "utf8");
      const copy = { ...item };
      delete copy.content;
      return jsonSafe(copy);
    }

    function listArtifacts(roleId) {
      let names = [];
      try { names = fs.readdirSync(ARTIFACT_DIR).filter((n) => n.endsWith(".json")); } catch { return []; }
      const items = [];
      for (const name of names) {
        const item = readJson(path.join(ARTIFACT_DIR, name), null);
        if (!isObj(item)) continue;
        if (roleId && item.roleId !== String(roleId)) continue;
        items.push({ id: str(item.id, 80), roleId: str(item.roleId, 80), title: str(item.title, 120), createdAt: str(item.createdAt, 40), preview: str(item.preview, 240) });
      }
      items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return items;
    }

    function getArtifact(id) {
      if (!safeId(id)) throw new Error("非法的 artifact id");
      const item = readJson(path.join(ARTIFACT_DIR, id + ".json"), null);
      if (!isObj(item)) throw new Error("未找到 artifact：" + id);
      return str(item.content, 200000);
    }

    function memoryMap() {
      const raw = readJson(MEMORY_FILE, {});
      return isObj(raw) ? raw : {};
    }

    async function runRole(roleId, input, opts, hooks) {
      const role = ROLES.find((r) => r.id === String(roleId || ""));
      if (!role) throw new Error("未知岗位：" + str(roleId, 80));
      const emit = (name, payload) => { try { if (hooks && typeof hooks[name] === "function") hooks[name](payload); } catch { /* ignore */ } };
      const toolResult = opts && opts.toolResult;
      const snap = await businessSnapshot(toolResult);   // 远程模式问服务器，本地模式读文件
      const baseUser = "业务快照（JSON）：\n" + JSON.stringify(jsonSafe(snap), null, 2) + "\n\n本轮补充输入：" + str(input || "（无）", 4000);
      const parts = ["# " + role.name + " · 工作草稿", "", "> 本报告由 Harness 模型基于本地业务快照起草，仅用于内部讨论；未对外发送任何消息，也未执行任何外部动作。", ""];
      const prior = [];
      for (let i = 0; i < role.steps.length; i++) {
        const stepName = role.steps[i];
        emit("onStepStart", { index: i + 1, name: stepName });
        const system = ROLE_SYSTEM.replace("{role}", role.name).replace("{step}", stepName);
        const priorText = prior.length ? "\n\n前序步骤结论（仅供衔接，不要重复）：\n" + clip(prior.join("\n\n"), 4000) : "";
        let text = "";
        try {
          const out = await complete({ provider: opts && opts.provider, model: opts && opts.model, system, user: baseUser + priorText }, {
            onAttempt: (info) => emit("onAttempt", info),
            onReasoning: (d) => emit("onReasoning", d),
            onText: (d) => emit("onText", d),
          });
          text = out.text;
        } catch (e) {
          text = "（本步骤生成失败：" + str((e && e.message) || e, 300) + "）";
        }
        prior.push("### " + stepName + "\n" + text);
        parts.push("## " + (i + 1) + ". " + stepName, "", text, "");
        emit("onStep", { index: i + 1, name: stepName, text });
      }
      const report = parts.join("\n");
      const artifact = saveArtifact(role.id, role.name + " · " + new Date().toLocaleString("zh-CN"), report);
      return { text: report, artifact, role: role.id };
    }

    const methods = {
      async ping() {
        const status = await ensureBackend();
        const origin = status.origin || (status.running ? "http://127.0.0.1:" + status.port : "");
      return { ok: true, version: VERSION, backend: { running: status.running, port: status.port, dataFile: status.dataFile, error: status.error, origin: origin, mode: status.mode || "local" } };
      },
      async harnessRelayStatus() {
        return { ok: true, ...relayStatus() };
      },
      // 一键体检：一次返回全部关键健康项与可执行的修复建议，前端「一键诊断」直接用。
      async diagnose() {
        const s = settings();
        const rt = remoteTarget();
        const st = await ensureBackend();
        const lic = currentLicense();
        const checks = [];
        const add = (key, label, ok, detail, fix) => checks.push({ key, label, ok: !!ok, detail: str(detail, 300), fix: fix || "" });
        add("backend", "业务引擎", st.running, st.running ? (rt ? "远程服务器 " + rt.origin : "本机端口 " + st.port) : (st.error || "未连接"),
          rt ? "检查服务器地址与网络" : "启动本地引擎或填写服务器地址");
        const c = authCreds();
        add("auth", "业务账号", !!c, c ? ("账号 " + str(c.phone, 30) + (rt ? "（服务器管理员）" : "（本机）")) : REMOTE_CREDS_MSG,
          "在「设置 → 业务写操作认证」填写手机号与密码");
        let llm = null;
        try { llm = await listLlmOptions(); } catch (e) { void e; }
        const resolved = llm && llm.resolved;
        add("model", "模型通道", !!(resolved && resolved.provider && resolved.model),
          resolved ? (resolved.provider + " / " + resolved.model) : "未解析到可用模型，请在 Harness 设置中配置模型",
          "在 Harness「设置 → 模型」配置提供方与 Key");
        add("license", "授权状态", !lic.licenseError,
          (lic.planName || lic.plan) + (lic.licenseError ? "（" + lic.licenseError + "）" : ""),
          lic.licenseError ? "检查授权码是否过期或被篡改" : "");
        const ab = agentBridge.status();
        add("agent", "Agent 执行桥", ab.available, ab.available ? "已就绪" : "当前 profile 未挂载 dsh-agent-loop", "");
        if (rt) {
          const rs = relayStatus();
          // 历史累计错误次数不应让已恢复的中继永远显示异常；以当前退避状态 failStreak 为准。
          add("relay", "AI 中继", rs.running && rs.failStreak === 0,
            rs.running ? ("已处理 " + rs.processed + "，错误 " + rs.errors + (rs.lastError ? "：" + rs.lastError : "")) : "未运行",
            rs.lastError || "");
        }
        const issues = checks.filter((x) => !x.ok);
        return { ok: true, mode: rt ? "remote" : "local", serverUrl: str(s.serverUrl || "", 300),
          checks, issues, allOk: issues.length === 0,
          suggested: issues.length ? issues.map((x) => x.label + "：" + (x.fix || x.detail)).join("；") : "全部正常，可直接使用" };
      },
      // 一键连接：一步写入服务器地址与管理员凭证并立即探测连接，省去「填地址→保存→填账号→保存→刷新」五步。
      async quickConnect(args) {
        const a = isObj(args) ? args : {};
        const patch = {};
        if (Object.prototype.hasOwnProperty.call(a, "serverUrl")) patch.serverUrl = str(a.serverUrl, 300).trim();
        if (Object.prototype.hasOwnProperty.call(a, "authPhone")) patch.authPhone = str(a.authPhone, 40).trim();
        if (Object.prototype.hasOwnProperty.call(a, "authPassword")) patch.authPassword = str(a.authPassword, 120);
        const saved = await methods.settingsSet({ settings: patch });
        const ping = await methods.ping();
        const healthy = !!(saved && saved.ok && ping && ping.backend && ping.backend.running);
        // /api/health 是白名单端点，不需要账号；只探健康检查就报「已连接」会让用户以为业务已可用，
        // 实际上后续业务调用仍会因缺管理员凭证失败。远程模式必须同时校验凭证齐备。
        const needAuth = healthy && !!remoteTarget() && !authCreds();
        const text = !healthy ? "连接未成功：" + str(ping && ping.backend && ping.backend.error, 300)
          : needAuth ? "服务器已连通（" + str(ping.backend.origin, 200) + "），但还需填写服务器管理员手机号与密码才能读取业务数据。"
          : "已连接：" + str(ping.backend.origin, 200);
        return { ok: healthy && !needAuth, needAuth, text, backend: ping && ping.backend, settings: saved && saved.settings };
      },
      // 工具快速检索：极简工作流中用关键词定位工具，不必翻 117 项列表。
      async toolSearch(args) {
        const a = isObj(args) ? args : {};
        const q = str(a.q, 120).trim().toLowerCase();
        const group = str(a.group, 60).trim();
        const limit = Math.min(60, Math.max(1, Number(a.limit) || 30));
        const list = TOOL_DEFS.filter((t) => {
          if (group && t.group !== group) return false;
          if (!q) return true;
          return (t.id + " " + t.name + " " + t.description + " " + (t.group || "")).toLowerCase().indexOf(q) >= 0;
        });
        return { ok: true, total: list.length, tools: list.slice(0, limit).map((t) => ({
          id: t.id, name: t.name, group: t.group, description: t.description,
          required: (t.fields || []).filter((f) => f.required).map((f) => f.key),
        })) };
      },
      async authToken() {
        const rt = remoteTarget();
        if (!rt) return { ok: false, token: "", error: "未配置服务器地址（远程模式未开启）" };
        const c = authCreds();
        if (!c) return { ok: false, token: "", error: REMOTE_CREDS_MSG };
        const token = await getLocalToken(rt.port, c.phone, c.password);
        if (!token) return { ok: false, token: "", error: loginFailMsg(c.phone) };
        return { ok: true, token };
      },
      async llmOptions() {
        return { ok: true, ...(await listLlmOptions()) };
      },
      async overview() {
        const status = await ensureBackend();
        // 远程模式：本地没有数据文件，指标与最近活动必须问服务器要（旧版读本地 → 全 0）。
        if (remoteTarget()) {
          const r = await remoteSnapshot();   // 失败会抛出，由 guarded 转成 {ok:false,error} 如实报错
          return {
            ok: true,
            metrics: r.metrics,
            recent: r.recent,
            sources: { backend: status.running, remote: true, origin: r.origin, dataWarning: (r.partial && r.partial.length) ? ("部分指标取数失败：" + r.partial.join("；")) : null },
            generatedAt: new Date().toISOString(),
          };
        }
        const d = readData();
        const alive = (v) => rowsOf(v).filter((x) => !x.deleted);
        const orders = alive(d.projects);
        const recent = orders
          .slice()
          .sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0))
          .slice(0, 8)
          .map((p) => ({
            id: str(p.id, 60), no: str(p.no || p.orderNo || p.code, 60), customer: str(p.customerName || p.clientName || p.customer, 100),
            status: str(p.statusKey || p.status, 40), updatedAt: str(p.updatedAt || p.createdAt, 40),
            title: str(p.name || p.orderNo || p.no || p.id, 100),
            summary: str(p.customerName || p.clientName || p.customer || "", 80) + " · " + str(p.statusKey || p.status || "", 40),
            createdAt: p.updatedAt || p.createdAt || 0,
          }));
        return {
          ok: true,
          metrics: { orders: orders.length, quotes: alive(d.quotes).length, tasks: alive(d.todos).length, jobs: alive(d.agentJobs).length, approvals: alive(d.approvals).length },
          recent,
          sources: { backend: status.running, dataWarning: LAST_DATA_WARNING || null },
          generatedAt: new Date().toISOString(),
        };
      },
      async roles() {
        return { ok: true, roles: ROLES.map((r) => ({ id: r.id, name: r.name, icon: r.icon, description: r.description, steps: r.steps.slice() })) };
      },
      async tools() {
        return { ok: true, tools: TOOL_DEFS.map((t) => ({ id: t.id, name: t.name, description: t.description, group: t.group, method: t.method, auth: !!t.auth, danger: !!t.danger, tier: t.tier || "free", fields: t.fields.map((f) => ({ ...f })) })) };
      },
      async licenseStatus() {
        const s = settings();
        const state = currentLicense();
        const tierCounts = { free: 0, basic: 0, pro: 0 };
        for (const t of TOOL_DEFS) tierCounts[t.tier] = (tierCounts[t.tier] || 0) + 1;
        return { ok: true, state, plans: PLANS, tierCounts, trialDays: TRIAL_DAYS, purchaseUrl: str(s.purchaseUrl || "https://chenyuntong.cn", 300), licenseTail: s.licenseKey ? str(s.licenseKey, 4000).slice(-16) : "" };
      },
      async licenseActivate(args) {
        const key = str(isObj(args) ? args.key : "", 4000).trim();
        if (!key) throw new Error("请填写授权码");
        const v = verifyLicenseKey(key);
        if (!v.ok) throw new Error("授权码无效：" + v.error);
        const next = settings();
        next.licenseKey = key;
        writeJsonAtomic(SETTINGS_FILE, next);
        invalidateLicenseCache();   // 激活后立即生效，不让 3 秒旧缓存继续按免费版拦截工具
        return { ok: true, state: licenseState(next, Date.now()), payload: v.payload };
      },
      async licenseRemove() {
        const next = settings();
        delete next.licenseKey;
        writeJsonAtomic(SETTINGS_FILE, next);
        invalidateLicenseCache();
        return { ok: true, state: licenseState(next, Date.now()) };
      },
      async toolRun(args) {
        const a = isObj(args) ? args : {};
        return jsonSafe(await runTool(a.id, a.args));
      },
      async jobs(args) {
        const want = str((isObj(args) ? args : {}).status, 60);
        if (remoteTarget()) {
          const c = authCreds();
          if (!c) throw new Error(REMOTE_CREDS_MSG);
          const rt = remoteTarget();
          const qs = (want ? "?status=" + encodeURIComponent(want) + "&" : "?") + "limit=200";
          const r = await authJson({ port: rt.port, path: "/api/agentops/jobs" + qs, method: "GET", timeout: 20000 }, c.phone, c.password);
          const jobs = rowsOf(r && r.items).map((j) => jsonSafe(j));
          jobs.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
          return { ok: true, jobs };
        }
        const jobs = rowsOf(readData().agentJobs).map((j) => jsonSafe(j));
        jobs.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
        return { ok: true, jobs: want ? jobs.filter((j) => j.status === want) : jobs };
      },
      async jobAction(args) {
        const a = isObj(args) ? args : {};
        const id = String(a.id || "");
        const action = String(a.action || "");
        if (!safeId(id)) throw new Error("非法的 job id");
        if (!["approve", "reject", "retry", "cancel"].includes(action)) throw new Error("不支持的动作：" + action);
        const status = await ensureBackend();
        if (!status.running) throw new Error("业务后端不可用（" + status.error + "）；审批动作需要后端服务。");
        try {
          // 该路由走 mgmt（authUser + 管理员校验），此前不带 Bearer 必然 401 ——
          // 审批动作在插件里一直是坏的。这里与 runTool 一致：先登录再带凭证。
          const c = authCreds();
          if (!c) throw new Error(REMOTE_CREDS_MSG);
          const result = await authJson({ port: status.port, path: "/api/agentops/jobs/" + encodeURIComponent(id) + "/" + action, method: "POST", body: {} }, c.phone, c.password);
          return { ok: true, result: jsonSafe(result) };
        } catch (e) {
          throw new Error("审批动作未执行：" + str((e && e.message) || e, 300) + "（后端审批接口需要已登录的管理员会话）");
        }
      },
      async artifacts(args) {
        const roleId = str((isObj(args) ? args : {}).roleId, 60);
        return { ok: true, items: listArtifacts(roleId) };
      },
      async artifactGet(args) {
        const id = str((isObj(args) ? args : {}).id, 80);
        return { ok: true, content: getArtifact(id) };
      },
      async settingsGet() {
        // 安全修复：settings() 含 authPassword（业务后台登录口令）。此前原样回显到 RPC，
        // 任何能调插件 RPC 的代码都能读走明文口令。现只回显掩码，需要改密码走 settingsSet。
        const s = { ...settings() };
        if (s.authPassword) s.authPassword = s.authPassword ? "******" : "";
        return { ok: true, settings: s };
      },
      async settingsSet(args) {
        const a = isObj(args) && isObj(args.settings) ? args.settings : {};
        const next = settings();
        if (Object.prototype.hasOwnProperty.call(a, "autoOpen")) next.autoOpen = !!a.autoOpen;
        if (Object.prototype.hasOwnProperty.call(a, "port")) {
          const p = Number(a.port);
          if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("port 必须是 1-65535 的整数");
          next.port = p;
        }
        if (Object.prototype.hasOwnProperty.call(a, "dataFile")) {
          const f = str(a.dataFile, 500).trim();
          if (!f) throw new Error("dataFile 不能为空");
          const abs = path.isAbsolute(f) ? f : path.resolve(f);
          // 安全修复：dataFile 此前可指向磁盘上任意 JSON，被 readData 读进内存后，再经
          // overview / snapshot / 业务工具把内容带出去 —— 这是一个「任意文件读取」面。
          // 现限定在数据目录内（或显式允许的目录），越界直接拒绝。
          const norm = path.normalize(abs);
          const allowedRoots = [STATE_DIR, path.join(HOME, ".dsh", "plugins-data")];
          const inAllowed = allowedRoots.some(r => norm === r || norm.startsWith(r + path.sep));
          if (!inAllowed) throw new Error("dataFile 必须位于插件数据目录内：" + STATE_DIR);
          next.dataFile = norm;
          dataCache = { file: "", mtime: -1, size: -1, value: {} };
        }
        if (Object.prototype.hasOwnProperty.call(a, "themeAccent")) next.themeAccent = str(a.themeAccent, 60);
        if (Object.prototype.hasOwnProperty.call(a, "provider")) next.provider = str(a.provider, 120);
        if (Object.prototype.hasOwnProperty.call(a, "model")) next.model = str(a.model, 120);
        if (Object.prototype.hasOwnProperty.call(a, "authPhone")) next.authPhone = str(a.authPhone, 40);
        if (Object.prototype.hasOwnProperty.call(a, "authPassword")) next.authPassword = str(a.authPassword, 120);
        if (Object.prototype.hasOwnProperty.call(a, "publicBaseUrl")) next.publicBaseUrl = str(a.publicBaseUrl, 200).replace(/\/+$/, "");
        if (Object.prototype.hasOwnProperty.call(a, "purchaseUrl")) next.purchaseUrl = str(a.purchaseUrl, 300);
        if (Object.prototype.hasOwnProperty.call(a, "serverUrl")) {
          const u = str(a.serverUrl, 300).trim().replace(/\/+$/, "");
          if (u && !/^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u) && !/^[a-z0-9.-]+(:\d+)?$/i.test(u)) {
            throw new Error("serverUrl 必须是 http(s) 地址或主机名（例如 https://chenyuntong.cn）");
          }
          next.serverUrl = u;
        }
        // 不接受静默忽略未知设置项：此前传 licenseKey 等字段会返回 ok:true 却什么都没改。
        const KNOWN = new Set(["autoOpen", "port", "dataFile", "themeAccent", "provider", "model",
          "authPhone", "authPassword", "publicBaseUrl", "purchaseUrl", "serverUrl", "licenseKey"]);
        const unknown = Object.keys(a).filter((k) => !KNOWN.has(k));
        if (unknown.length) throw new Error("不支持的设置项：" + unknown.join("、") + "（请使用对应授权/记忆接口）");
        if (Object.prototype.hasOwnProperty.call(a, "licenseKey")) {
          const k = str(a.licenseKey, 4000).trim();
          if (k) {
            const v = verifyLicenseKey(k);
            if (!v.ok) throw new Error("授权码无效：" + v.error);
            next.licenseKey = k;
          } else delete next.licenseKey;
        }
        // 仅当账号/口令/服务器地址变更时才清空登录缓存与失败退避；改主题或模型不应触发无谓重登。
        if (Object.prototype.hasOwnProperty.call(a, "authPhone") || Object.prototype.hasOwnProperty.call(a, "authPassword")
          || Object.prototype.hasOwnProperty.call(a, "serverUrl")) {
          _localToken = { value: "", at: 0, phone: "" };
          _loginFail = { phone: "", nextAt: 0 };
        }
        invalidateLicenseCache();   // 改了授权码 / 数据文件，授权与缓存必须立刻重算
        invalidateSnapCache();
        writeJsonAtomic(SETTINGS_FILE, next);
        backend.attempted = false;
        // serverUrl 变更要立刻反映到中继轮询：配了就启动，清掉就停 ——
        // 旧版只在 apply() 启动一次，改设置后要么新地址不轮询、要么旧 timer 空转。
        if (remoteTarget()) startRelay(); else stopRelay();
        // settingsGet 会掩码 authPassword；settingsSet 此前原样回显 next，等于把刚写入的明文口令
        // 又经 RPC 吐回给任何能调用 settingsSet 的代码，直接绕过掩码保护。
        const safe = { ...next };
        if (safe.authPassword) safe.authPassword = "******";
        return { ok: true, settings: safe };
      },
      async memoryList() {
        const map = memoryMap();
        const items = Object.values(map).filter(isObj).map((m) => ({ id: str(m.id, 80), title: str(m.title, 160), updatedAt: str(m.updatedAt, 40) }));
        items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return { ok: true, items };
      },
      async memoryGet(args) {
        const id = str((isObj(args) ? args : {}).id, 80);
        if (!safeId(id)) throw new Error("非法的 memory id");
        const item = memoryMap()[id];
        if (!isObj(item)) throw new Error("未找到 memory：" + id);
        return { ok: true, content: str(item.content, 200000) };
      },
      async memorySet(args) {
        const a = isObj(args) ? args : {};
        const id = str(a.id, 80);
        if (!safeId(id)) throw new Error("非法的 memory id");
        const map = memoryMap();
        map[id] = { id, title: str(a.title || id, 160), content: str(a.content || "", 200000), updatedAt: new Date().toISOString() };
        writeJsonAtomic(MEMORY_FILE, map);
        return { ok: true };
      },
      async agentBridgeStatus() {
        return { ok: true, version: VERSION, ...agentBridge.status() };
      },
      async agentTask(args) {
        const a = isObj(args) ? args : {};
        if (a.cancel) return { ok: agentBridge.cancel(str(a.id, 120)), cancelled: true };
        const task = str(a.task || a.question || a.prompt, 12000);
        if (!task.trim()) throw new Error("缺少 Agent 任务内容");
        return { ok: true, ...(await agentBridge.run({ ...a, task })) };
      },
    };

    const guarded = {};
    for (const [name, fn] of Object.entries(methods)) {
      guarded[name] = async (args) => {
        try { return jsonSafe(await fn(args || {})); }
        catch (e) { return { ok: false, error: str((e && e.message) || e, 600) }; }
      };
    }

    registrations.push(ctx.webServer.register({
      kind: "exact",
      path: RPC_PATH,
      async handler(req, res) {
        res.setHeader("content-type", "application/json; charset=utf-8");
        try {
          if (req.method !== "POST") { res.statusCode = 405; res.end(JSON.stringify({ ok: false, error: "仅接受 POST" })); return; }
          if (crossOrigin(req)) { res.statusCode = 403; res.end(JSON.stringify({ ok: false, error: "跨源请求被拒绝" })); return; }
          const raw = await readBody(req, 4e6);
          const payload = JSON.parse(raw || "{}");
          const method = payload && payload.method;
          if (typeof method !== "string" || !Object.prototype.hasOwnProperty.call(guarded, method)) {
            res.end(JSON.stringify({ ok: false, error: "未知操作：" + str(method, 80) }));
            return;
          }
          res.end(JSON.stringify(jsonSafe(await guarded[method](payload.args || {}))));
        } catch (e) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: str((e && e.message) || e, 600) }));
        }
      },
    }));

    registrations.push(ctx.webServer.register({
      kind: "exact",
      path: STREAM_PATH,
      async handler(req, res) {
        if (crossOrigin(req)) { res.statusCode = 403; res.end(); return; }
        let closed = false;
        const send = (obj) => { if (closed) return; try { res.write("data: " + JSON.stringify(jsonSafe(obj)) + "\n\n"); } catch { closed = true; } };
        try {
          if (req.method !== "POST") { res.statusCode = 405; res.end("仅接受 POST"); return; }
          const payload = JSON.parse(await readBody(req, 4e6) || "{}");
          const body = isObj(payload) ? payload : {};
          const kind = String(body.kind || "ask");
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          res.setHeader("connection", "keep-alive");
          res.on("close", () => { closed = true; });
          const hooks = {
            onAttempt: (d) => send({ t: "attempt", d }),
            // 分片发送：某些模型一次返回整段正文（>2000 字符），旧版 str(d,2000) 会静默截断尾部。
            onReasoning: (d) => { const s = String(d == null ? "" : d); for (let i = 0; i < s.length; i += 2000) send({ t: "r", d: s.slice(i, i + 2000) }); },
            onText: (d) => { const s = String(d == null ? "" : d); for (let i = 0; i < s.length; i += 2000) send({ t: "x", d: s.slice(i, i + 2000) }); },
            onStepStart: (d) => send({ t: "attempt", d }),
            onStep: (d) => send({ t: "step", d }),
          };
          const opts = { provider: body.provider, model: body.model };

          if (kind === "ask") {
            const question = str(body.question != null ? body.question : body.input, 20000);
            if (!question.trim()) throw new Error("缺少问题");
            const snap = await businessSnapshot();
            const userText = "业务快照（JSON）：\n" + JSON.stringify(jsonSafe(snap), null, 2) + "\n\n用户问题：" + question;
            const out = await complete({ ...opts, system: ASK_SYSTEM, user: userText }, hooks);
            send({ t: "done", d: { ok: true, text: out.text, provider: out.provider, model: out.model } });
          } else if (kind === "role") {
            const out = await runRole(body.roleId, body.input, opts, hooks);
            send({ t: "done", d: { ok: true, text: out.text, artifact: out.artifact, provider: opts.provider || null, model: opts.model || null } });
          } else if (kind === "tool") {
            const toolId = body.toolId != null ? body.toolId : body.id;
            const result = await runTool(toolId, body.toolArgs || body.args || {});
            send({ t: "tool", d: result });
            const userText = "工具：" + result.name + "（" + result.id + "）\n工具结果（JSON）：\n" + clip(JSON.stringify(jsonSafe(result.result)), 12000) + "\n\n请用中文解释这个结果。";
            const out = await complete({ ...opts, system: EXPLAIN_SYSTEM, user: userText }, hooks);
            send({ t: "done", d: { ok: true, text: out.text, provider: out.provider, model: out.model, tool: { id: result.id, name: result.name } } });
          } else {
            throw new Error("未知流式类型：" + kind);
          }
          res.end();
        } catch (e) {
          const message = str((e && e.message) || e, 600);
          try {
            if (res.headersSent) { send({ t: "fail", d: message }); res.end(); }
            else { res.statusCode = 400; res.end(message); }
          } catch { /* 忽略 */ }
        }
      },
    }));

    if (ctx.tools && typeof ctx.tools.register === "function") {
      const output = (extra) => ({
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" }, text: { type: "string" }, error: { type: "string" }, ...(extra || {}) },
          required: ["ok", "text"],
        },
        render: (args, value) => [{ type: "text", text: str(value && (value.text || value.error), 20000) }],
      });
      const register = (def) => {
        try {
          const inner = def.execute;
          def.execute = async (args, exec) => {
            try { return jsonSafe(await inner(args || {}, exec)); }
            catch (e) { return { ok: false, text: "调用失败：" + str((e && e.message) || e, 600) }; }
          };
          const off = ctx.tools.register(def);
          if (typeof off === "function") toolDisposers.push(off);
        } catch { /* 单个工具失败不阻塞其余 */ }
      };

      register({
        name: "cyt_status",
        description: "查看辰运通 Agent 工作台的运行状态：业务后端、数据文件、模型可用性与业务数量。",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: output({ port: { type: "integer" }, backendRunning: { type: "boolean" }, dataFile: { type: "string" } }),
        timeoutMs: 30000,
        async execute() {
          const status = await guarded.ping({});
          const opts = await guarded.llmOptions({});
          const overview = await guarded.overview({});
          const remote = !!(status.backend && status.backend.mode === "remote");
          // 远程模式没有本地数据文件，显示服务器地址；overview 失败要报因，不能默认「0 票」。
          const srcText = remote ? ("数据来源：服务器 " + str(status.backend.origin, 160)) : ("数据文件：" + str(status.backend && status.backend.dataFile, 200));
          const ovText = overview && overview.ok
            ? ("订单 " + ((overview.metrics && overview.metrics.orders) || 0) + " 票")
            : ("业务数据获取失败：" + str((overview && overview.error) || "未知", 160));
          const text = "业务后端：" + (status.backend && status.backend.running ? "运行中" : "只读模式（" + str(status.backend && status.backend.error, 200) + "）")
            + "；端口：" + ((status.backend && status.backend.port) || 0)
            + "；" + srcText
            + "；模型：" + ((opts.resolved && (opts.resolved.provider + "/" + opts.resolved.model)) || "未配置")
            + "；" + ovText
            + "；工具 " + TOOL_DEFS.length + " 个"
            + "；授权：" + str(currentLicense().planName, 40)
            + "；中继：" + (relayStatus().running ? ("运行中，错误 " + relayStatus().errors) : "未启用") + "。";
          return { ok: true, text, port: (status.backend && status.backend.port) || 0, backendRunning: !!(status.backend && status.backend.running), dataFile: str(status.backend && status.backend.dataFile, 300), toolCount: TOOL_DEFS.length, licensePlan: str(currentLicense().plan, 40), relayErrors: relayStatus().errors };
        },
      });

      register({
        name: "cyt_ask",
        description: "向辰运通业务快照提问，由 Harness 当前配置的模型生成中文回答。不会编造数据，不会对外发送消息。",
        parameters: { type: "object", properties: { question: { type: "string", description: "业务问题" }, provider: { type: "string", description: "可选：指定模型提供方" }, model: { type: "string", description: "可选：指定模型" } }, required: ["question"], additionalProperties: false },
        output: output({ provider: { type: "string" }, model: { type: "string" } }),
        timeoutMs: 180000,
        async execute(args) {
          const q = str(args.question, 20000).trim();
          if (!q) return { ok: false, text: "请填写具体问题，例如「当前有多少票订单？」「哪些报价还没转成订单？」" };
          const snap = await businessSnapshot();
          const userText = "业务快照（JSON）：\n" + JSON.stringify(jsonSafe(snap), null, 2) + "\n\n用户问题：" + q;
          const out = await complete({ provider: args.provider, model: args.model, system: ASK_SYSTEM, user: userText });
          return { ok: true, text: out.text, provider: out.provider, model: out.model };
        },
      });

      register({
        name: "cyt_tool",
        description: "调用辰运通公开的货代业务工具（报价穿透、单单一致、滞箱费、甩柜定责等），只接受白名单工具 id。删除类危险工具必须先征得用户明确同意，再传 __confirm: true。",
        parameters: { type: "object", properties: { id: { type: "string", description: "工具 id，可用工具清单见工作台" }, args: { type: "object", description: "工具参数对象" } }, required: ["id", "args"], additionalProperties: false },
        output: output({ id: { type: "string" }, result: { type: "object" } }),
        timeoutMs: 60000,
        async execute(args) {
          const out = await runTool(args.id, args.args);
          return { ok: true, text: "工具「" + out.name + "」执行完成，结果：" + clip(JSON.stringify(jsonSafe(out.result)), 12000), id: out.id, result: out.result };
        },
      });

      register({
        name: "cyt_agent_run",
        description: "按辰运通岗位工作流（销售/操作/单证/财务/法务/客服）逐步调用 Harness 模型产出中文 Markdown 草稿，并保存为本地 artifact。不会对外发送任何消息。",
        parameters: { type: "object", properties: { roleId: { type: "string", description: "岗位：sales/ops/docs/finance/legal/service" }, input: { type: "string", description: "补充输入" }, provider: { type: "string" }, model: { type: "string" } }, required: ["roleId"], additionalProperties: false },
        output: output({ artifact: { type: "object" }, role: { type: "string" } }),
        timeoutMs: 600000,
        async execute(args) {
          const out = await runRole(args.roleId, args.input || "", { provider: args.provider, model: args.model });
          return { ok: true, text: out.text, artifact: out.artifact, role: out.role };
        },
      });

      register({
        name: "cyt_jobs",
        description: "读取辰运通 Agent 任务与审批列表（本地数据文件，无需登录）。",
        parameters: { type: "object", properties: { status: { type: "string", description: "可选：按状态过滤，如 SUCCEEDED/QUEUED" } }, additionalProperties: false },
        output: output({ jobs: { type: "array" } }),
        timeoutMs: 30000,
        async execute(args) {
          const out = await guarded.jobs({ status: args.status });
          const jobs = out.jobs || [];
          const text = jobs.length ? jobs.slice(0, 20).map((j) => "- " + str(j.id, 60) + " [" + str(j.status, 30) + "] " + str(j.skill, 80)).join("\n") : "当前没有 Agent 任务。";
          return { ok: true, text, jobs };
        },
      });
      register({
        name: "cyt_harness_relay_status",
        description: "诊断 DSH 端 AI 中继轮询状态（仅远程模式）：是否运行、已处理条数、错误数与最近错误。",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: output({ running: { type: "boolean" }, processed: { type: "integer" }, errors: { type: "integer" }, lastError: { type: "string" } }),
        timeoutMs: 10000,
        async execute() {
          const st = relayStatus();
          const text = "中继轮询：" + (st.running ? "运行中" : "未运行")
            + "；已处理 " + st.processed + " 条；错误 " + st.errors + " 次"
            + (st.lastError ? "；最近错误：" + st.lastError : "") + "。";
          return { ok: true, text, ...st };
        },
      });
      register({
        name: "cyt_agent_task",
        description: "以真实 DSH Agent 执行一项辰运通业务任务（Harness 模型 + 工具循环 + 电脑操作能力）。适用于需要从无 API 的桌面应用读取资料的客户开发等场景；危险业务写操作须先获用户明确同意。",
        parameters: { type: "object", properties: { task: { type: "string", description: "自然语言任务描述" }, context: { type: "string", description: "可选业务上下文" }, timeoutMs: { type: "integer", description: "超时毫秒，默认 240000，上限 600000" } }, required: ["task"], additionalProperties: false },
        output: output({ id: { type: "string" }, toolCalls: { type: "integer" }, sessionId: { type: "string" } }),
        timeoutMs: 600000,
        async execute(args) {
          const st = agentBridge.status();
          if (!st.available) return { ok: false, text: "当前 DSH 组合未启用 ctx.agents，无法运行真实 Agent 任务。" };
          const out = await agentBridge.run({ task: args.task, context: args.context, timeoutMs: args.timeoutMs });
          return { ok: out.ok, text: out.text || out.error || "（Agent 未返回文本）", id: out.id, toolCalls: out.toolCalls || 0, sessionId: out.sessionId || "" };
        },
      });
    }

    startRelay();   // 仅远程模式（配置了 serverUrl）真正启动轮询；local 模式直接返回

    return () => {
      stopRelay();
      for (const off of registrations) { try { if (off) off(); } catch { /* 忽略 */ } }
      for (const off of toolDisposers) { try { if (off) off(); } catch { /* 忽略 */ } }
      try { if (backend.child && !backend.child.killed) backend.child.kill(); } catch { /* 忽略 */ }
      backend.child = null;
    };
  }, "dsh-cyt-forwarder: api routes");
}
