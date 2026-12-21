#!/usr/bin/env node
// 生成新的 Ed25519 授权密钥对（仅在更换密钥时使用）
// 把 PUBLIC 段替换 lib/license.js 的 PUBLIC_KEY_PEM；PRIVATE 存到仓库外（如 ../../license_private_key.pem），切勿提交。
import crypto from "node:crypto";
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});
console.log("PUBLIC:\n" + publicKey);
console.log("PRIVATE (save outside repo):\n" + privateKey);
