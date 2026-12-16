// 单证哈希存证 · 纯算法层（无 Express、无 store 依赖，便于单测与复用）
// 提供：SHA-256 摘要、等长时序安全比对。业务落库在 routes-notary.js。
const crypto = require('crypto');

const ALGO = 'sha256';

/** 对任意字符串/Buffer 取 SHA-256 十六进制摘要（统一小写） */
function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 等长时序安全比对（防时序侧信道）；长度不同直接 false */
function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = { ALGO, sha256Hex, constantTimeEqual };
