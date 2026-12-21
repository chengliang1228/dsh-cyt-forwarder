#!/usr/bin/env node
// 辰运通插件授权码签发器（开发者自用，不随插件分发私钥）
// 用法:
//   node tools/license-issue.mjs --plan pro --to "客户公司" --exp 2027-12-31 [--seats 5]
// 私钥: 环境变量 CYT_LICENSE_PRIVATE_KEY 指向 PEM 文件；否则默认读取 ../../license_private_key.pem
// 输出: 一行授权码 CYT1.xxx.yyy —— 粘贴到插件「授权与订阅」页即可激活。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : undefined; };
const plan = get("plan") || "basic";
if (!["basic", "pro", "enterprise"].includes(plan)) { console.error("plan 只能是 basic / pro / enterprise"); process.exit(1); }
const to = get("to") || "客户";
const exp = get("exp") || new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
const seats = Number(get("seats") || 0);
const payload = { v: 1, plan, to, exp, seats, iat: new Date().toISOString() };
const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
const keyPath = process.env.CYT_LICENSE_PRIVATE_KEY || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "license_private_key.pem");
const priv = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
const sig = crypto.sign(null, Buffer.from("CYT1." + b64), priv).toString("base64url");
const key = "CYT1." + b64 + "." + sig;
console.log(key);
console.error("已签发: plan=" + plan + " to=" + to + " exp=" + exp + " seats=" + seats);
