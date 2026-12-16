// P1-3 附件磁盘存储（外部评审整改：base64 不再进 data.json）
// 零依赖：只用 node 内置 fs / path。data.json 只存元数据（storage/path/size/mime），
// 字节落 ATTACH_DIR/<companyId>/<id>.bin，按公司分目录即天然的数据范围隔离。
//
// 安全底线（本模块存在的另一半理由）：
//   · relPath 一律视为「不可信输入」——含 ..、绝对路径、盘符、解析后逃出 ATTACH_DIR，一律拒绝；
//   · companyId / id 进路径前过白名单字符校验，从源头堵掉穿越与特殊文件名；
//   · 所有 fs 操作包 try/catch，抛 httpError 风格错误（{status, code}），交由 routes-files 的 fail() 兜底成契约错误码。
const fs = require('fs');
const path = require('path');

const ATTACH_DIR = process.env.ATTACH_DIR || path.join(__dirname, 'attachments');
// companyId / id 只允许安全字符（newId 生成的 id、cmp_/att_ 前缀均满足）；长度上限防异常值
const SAFE_SEG = /^[A-Za-z0-9_-]{1,64}$/;

/** httpError 风格错误（不依赖 notify/store，保持本模块可独立 require 做单测） */
function httpError(status, code) {
  const e = new Error(code);
  e.status = status;
  e.code = code;
  return e;
}

/** 校验单个路径片段（companyId / id） */
function safeSeg(v, what) {
  if (typeof v !== 'string' || !SAFE_SEG.test(v)) throw httpError(400, 'invalid_' + what);
  return v;
}

/**
 * 把「可能被篡改的 relPath」解析为 ATTACH_DIR 内的绝对路径；任何逃逸企图直接抛错。
 * 防线：显式特征（.. / 绝对路径 / 盘符 / NUL）+ 解析后前缀校验（双保险）。
 */
function resolveSafe(relPath) {
  if (typeof relPath !== 'string' || !relPath) throw httpError(400, 'invalid_path');
  if (relPath.indexOf('\0') >= 0) throw httpError(400, 'invalid_path');
  if (/^([A-Za-z]:)?[\\/]/.test(relPath)) throw httpError(400, 'invalid_path'); // 绝对路径 / Windows 盘符
  if (relPath.split(/[\\/]/).indexOf('..') >= 0) throw httpError(400, 'invalid_path'); // 父目录跳转
  const base = path.resolve(ATTACH_DIR);
  const abs = path.resolve(base, relPath);
  if (abs !== base && !abs.startsWith(base + path.sep)) throw httpError(400, 'invalid_path'); // 解析后仍逃逸
  return abs;
}

/** 剥掉 data-URL 前缀，拿纯 base64 串 */
function stripDataUrlPrefix(data64) {
  return String(data64 || '').replace(/^data:.*?;base64,/, '');
}

/**
 * 保存附件字节到磁盘。返回相对路径 `<companyId>/<id>.bin`（存进 data.json 的就是它）。
 * 失败抛 httpError(500,'storage_write_failed')；已建目录不会留下半写文件之外的残留。
 */
function save(companyId, id, data64) {
  safeSeg(companyId, 'company');
  safeSeg(id, 'attachment_id');
  const buf = Buffer.from(stripDataUrlPrefix(data64), 'base64');
  if (!buf.length) throw httpError(400, 'empty_file');
  const relPath = companyId + '/' + id + '.bin';
  const abs = resolveSafe(relPath);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    return relPath;
  } catch (e) {
    // 写失败尽量不留半条：清掉可能已创建的文件，再抛 500 让调用方回滚（不落库）
    try { if (fs.existsSync(abs)) fs.unlinkSync(abs); } catch (e2) { /* 清理失败仅记录，主错误照抛 */ }
    const err = httpError(500, 'storage_write_failed');
    err.cause = e;
    throw err;
  }
}

/** 读附件字节（Buffer）。不存在 → 404 storage_not_found；路径非法 → 400 invalid_path。 */
function read(relPath) {
  const abs = resolveSafe(relPath);
  try {
    return fs.readFileSync(abs);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw httpError(404, 'storage_not_found');
    throw httpError(500, 'storage_read_failed');
  }
}

/** 删盘上文件。返回是否删掉（不存在/路径非法均返回 false，不抛——删除路径不该阻断软删）。 */
function remove(relPath) {
  try {
    const abs = resolveSafe(relPath);
    if (!fs.existsSync(abs)) return false;
    fs.unlinkSync(abs);
    return true;
  } catch (e) {
    return false;
  }
}

/** 是否存在。路径非法返回 false（不抛）。 */
function exists(relPath) {
  try {
    return fs.existsSync(resolveSafe(relPath));
  } catch (e) {
    return false;
  }
}

module.exports = { ATTACH_DIR, save, read, remove, exists, resolveSafe };
