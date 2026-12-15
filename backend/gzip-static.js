'use strict';
// gzip-static.js — 静态资源 gzip + 缓存头（2026-12-08，零依赖）
// 管理后台 index.html 内联 861KB JS，裸传 1.07MB；本模块在静态路由之前挂载 gzip。
// 功能零改动：只压缩传输，不改任何内容；不支持 gzip 的客户端原样返回。
const zlib = require('zlib');
const path = require('path');
const fs = require('fs');

const GZIP_EXT = /\.(html|js|css|json|txt|xml|md|svg)$/i;
function cacheControl(file) {
  // 2026-12-09 UI 实测修正：js/css 原为 max-age=86400，改版后用户最长 24 小时
  // 拿到旧前端（实测 capabilities.js 命中启发式缓存，修复包不生效）。现在
  // html/js/css 一律 no-cache —— 每次用 ETag 回源校验，命中 304 不传正文，
  // 代价是一次空 304 往返，换来「发版即生效」。图片等二进制仍长缓存。
  if (/\.(html|js|css)$/i.test(file)) return 'no-cache';
  if (/\.(svg|png|jpg|ico|webp)$/i.test(file)) return 'public, max-age=86400';
  return 'no-cache';
}

function gzipStatic(rootDir) {
  return function (req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
    // 只处理 /admin/*（纯静态，无服务端注入）。
    // 绝不碰 /site/*.html —— 它们由 routes-agent.js 的 injectPublicContact 注入页脚联系方式，
    // 若在此抢先读文件返回，会绕过注入导致页脚联系方式丢失（2026-12-08 回归实测）。
    // 也绝不碰 /api/*（会误伤 API 响应）。
    const staticPrefix = /^\/admin(\/|$)/;
    if (!staticPrefix.test(req.path)) return next();
    // 目录请求（/admin/、/site/）映射到 index.html；其余看扩展名
    const isDir = /\/$/.test(req.path);
    if (!isDir && !GZIP_EXT.test(req.path)) return next();

    let rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    if (isDir) rel = rel.replace(/\/$/, '') + '/index.html';
    const file = path.resolve(rootDir, rel);
    if (!file.startsWith(path.resolve(rootDir))) return next();

    let stat;
    try { stat = fs.statSync(file); } catch (e) { return next(); }
    if (!stat.isFile()) return next();

    const etag = '"' + stat.size + '-' + Number(stat.mtimeMs).toString(36) + '"';
    res.setHeader('Cache-Control', cacheControl(file));
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) { res.status(304).end(); return; }

    const ext = path.extname(file).toLowerCase();
    const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
      '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8',
      '.svg':'image/svg+xml', '.txt':'text/plain; charset=utf-8', '.xml':'application/xml',
      '.md':'text/markdown; charset=utf-8' };
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Vary', 'Accept-Encoding');

    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', stat.size);
      res.status(200).end();
      return;
    }

    zlib.gzip(fs.readFileSync(file), { level: 6 }, (err, gz) => {
      if (err) return next();
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', gz.length);
      res.status(200).send(gz);
    });
  };
}

module.exports = { gzipStatic, cacheControl, GZIP_EXT };
