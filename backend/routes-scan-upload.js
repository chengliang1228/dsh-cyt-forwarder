'use strict';
// routes-scan-upload.js — 注册「扫码上传营业执照」通道（2026-12-08）
//
// 为什么要有它：注册在 PC 上填企业信息时，营业执照照片通常存在手机里（或要现场拍），
// 让用户先传到电脑再上传很别扭。这里生成一次性二维码，手机扫码直达拍照上传页，
// 上传完成后 PC 端轮询取回图片，直接带入注册流程。
//
// 安全边界（务必保持）：
//   1. 会话是一次性票据：TTL 5 分钟，取回后立即失效；
//   2. 只传一张图，硬上限 5MB（与 /api/company/certify 同口径），仅接受 data:image/*;base64；
//   3. 内存态存储，不落 data.json——营业执照属敏感影像，不该因一次扫码就进业务库；
//   4. 上传页本身不需要登录（手机端没有会话），但票据随机 18 字节，无法枚举。
const crypto = require('crypto');
const qrcode = require('qrcode-generator');
const ocr = require('./tencent-ocr');

const TTL_MS = 5 * 60 * 1000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_SESSIONS = 300;
const sessions = new Map();

function prune() {
  const now = Date.now();
  sessions.forEach((v, k) => { if (!v || v.expiresAt <= now) sessions.delete(k); });
}

function newToken() {
  prune();
  const t = crypto.randomBytes(18).toString('base64url');
  sessions.set(t, { createdAt: Date.now(), expiresAt: Date.now() + TTL_MS, image: '', uploadedAt: 0, ocr: null, ocrDone: false, ocrError: '' });
  if (sessions.size > MAX_SESSIONS) {
    Array.from(sessions.entries())
      .sort((a, b) => a[1].createdAt - b[1].createdAt)
      .slice(0, sessions.size - MAX_SESSIONS)
      .forEach(([k]) => sessions.delete(k));
  }
  return t;
}

function peek(token) {
  const v = sessions.get(String(token || ''));
  if (!v || v.expiresAt <= Date.now()) return null;
  return v;
}

/** 生成二维码 SVG（服务端渲染，前端直接 <img src> 用，无需任何前端库） */
function qrSvg(text, opts) {
  opts = opts || {};
  const cell = opts.cell || 6;
  const margin = opts.margin == null ? 2 : opts.margin;
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  const n = qr.getModuleCount();
  const dim = (n + margin * 2) * cell;
  const rects = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      rects.push('<rect x="' + ((c + margin) * cell) + '" y="' + ((r + margin) * cell) + '" width="' + cell + '" height="' + cell + '"/>');
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + dim + '" height="' + dim + '" viewBox="0 0 ' + dim + ' ' + dim + '" shape-rendering="crispEdges">'
    + '<rect width="' + dim + '" height="' + dim + '" fill="#fff"/>'
    + '<g fill="#0b1220">' + rects.join('') + '</g></svg>';
}

function uploadPage(token) {
  return [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">',
    '<title>上传营业执照</title><style>',
    '*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6fa;color:#182236;padding:18px;line-height:1.6}',
    '.card{background:#fff;border-radius:14px;padding:22px;box-shadow:0 2px 12px rgba(20,30,60,.06)}',
    'h1{font-size:18px;margin:0 0 6px}p.muted{color:#7c879c;font-size:13px;margin:0 0 18px}',
    '.pick{display:block;width:100%;padding:16px;border:2px dashed #c9d4e6;border-radius:12px;text-align:center;color:#2b5cff;font-weight:600;font-size:15px;background:#f8fbff;cursor:pointer}',
    '.pick:active{background:#eef3ff}input[type=file]{display:none}',
    '#prev{display:none;width:100%;margin-top:14px;border-radius:10px;border:1px solid #e7ebf2}',
    '.btn{display:block;width:100%;padding:14px;border:0;border-radius:11px;font-size:16px;font-weight:600;background:linear-gradient(135deg,#2b5cff,#0ea5e9);color:#fff;margin-top:16px;cursor:pointer}',
    '.btn:disabled{opacity:.5}',
    '#msg{margin-top:12px;font-size:13px;text-align:center}',
    '.ok{color:#0fa968}.err{color:#e5484d}',
    '</style></head><body>',
    '<div class="card"><h1>上传营业执照</h1>',
    '<p class="muted">请拍摄或选择营业执照照片，确保文字清晰、四角完整。</p>',
    '<label class="pick" for="f">拍照 / 从相册选择</label>',
    // 不设 capture 属性：让手机弹出「拍照 / 相册」选择菜单，而不是强制只开相机。
    '<input type="file" id="f" accept="image/*">',
    '<img id="prev" alt="预览">',
    '<button class="btn" id="send" disabled>确认上传</button>',
    '<div id="msg"></div></div>',
    '<script>(function(){',
    'var token=' + JSON.stringify(token) + ';',
    'var f=document.getElementById("f"),prev=document.getElementById("prev"),send=document.getElementById("send"),msg=document.getElementById("msg");',
    'var dataUrl="";',
    'f.addEventListener("change",function(){',
    '  var file=f.files&&f.files[0]; if(!file)return;',
    '  if(file.size>5*1024*1024){msg.className="err";msg.textContent="图片超过 5MB，请压缩后重试";return;}',
    '  var r=new FileReader();',
    '  r.onload=function(){dataUrl=r.result;prev.src=dataUrl;prev.style.display="block";send.disabled=false;msg.textContent="";};',
    '  r.readAsDataURL(file);',
    '});',
    'send.addEventListener("click",function(){',
    '  if(!dataUrl)return; send.disabled=true; msg.className=""; msg.textContent="上传中...";',
    '  fetch("/api/scan-upload/"+encodeURIComponent(token),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({image:dataUrl})})',
    '  .then(function(r){return r.json().then(function(j){return {s:r.status,j:j}});})',
    '  .then(function(x){',
    '    if(x.s===200&&x.j.ok){msg.className="ok";msg.textContent="上传成功，请回到电脑继续注册";}',
    '    else{msg.className="err";msg.textContent=(x.j&&x.j.message)||"上传失败，请重试";send.disabled=false;}',
    '  }).catch(function(){msg.className="err";msg.textContent="网络异常，请重试";send.disabled=false;});',
    '});',
    '})();</script></body></html>'
  ].join('');
}

module.exports = function register(app) {
  // ① 创建扫码会话 + 直接返回二维码 SVG（data URI，前端一个 img 即可）
  app.post('/api/scan-upload/session', (req, res) => {
    try {
      const token = newToken();
      const s = peek(token);
      const base = String(process.env.SITE_BASE_URL || '').trim().replace(/\/+$/, '')
        || (req.protocol + '://' + req.get('host'));
      const url = base + '/api/scan-upload/' + token;
      const svg = qrSvg(url, { cell: 6, margin: 2 });
      const dataUri = 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
      res.json({ ok: true, token, expiresAt: s.expiresAt, url, qr: dataUri });
    } catch (e) {
      res.status(500).json({ error: 'internal_error', message: String(e && e.message || e) });
    }
  });

  // ② 手机端上传页
  app.get('/api/scan-upload/:token', (req, res) => {
    const s = peek(req.params.token);
    if (!s) {
      res.status(410).type('html').send('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>链接已失效</title></head><body style="font-family:sans-serif;padding:40px;text-align:center"><h2 style="font-size:18px">二维码已失效</h2><p style="color:#7c879c;font-size:14px">请在电脑上刷新二维码后重新扫码。</p></body></html>');
      return;
    }
    res.type('html').send(uploadPage(req.params.token));
  });

  // ③ 手机端提交图片
  app.post('/api/scan-upload/:token', (req, res) => {
    const s = peek(req.params.token);
    if (!s) return res.status(410).json({ error: 'expired', message: '二维码已失效，请刷新后重试' });
    const img = String((req.body && req.body.image) || '');
    if (!/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*$/.test(img)) {
      return res.status(400).json({ error: 'invalid_image', message: '图片格式不支持' });
    }
    const bytes = Buffer.from(img.replace(/^data:.*?;base64,/, ''), 'base64').length;
    if (bytes <= 0) return res.status(400).json({ error: 'invalid_image', message: '图片为空' });
    if (bytes > MAX_BYTES) return res.status(413).json({ error: 'too_large', message: '图片超过 5MB，请压缩后重试' });
    s.image = img;
    s.uploadedAt = Date.now();
    s.ocr = null;          // 待识别
    s.ocrDone = false;
    res.json({ ok: true, bytes });
    // 不阻塞上传响应：后台异步 OCR，PC 端轮询时一起取回。
    // 失败不影响上传主流程——OCR 只是「预填增强」，用户永远可以手动填。
    if (ocr.enabled()) {
      ocr.recognize(img).then(r => {
        s.ocr = r && r.ok ? r.data : null;
        s.ocrError = r && !r.ok ? (r.message || r.code) : '';
        s.ocrDone = true;
      }).catch(() => { s.ocrDone = true; });
    } else {
      s.ocrDone = true;
    }
  });

  // ④ PC 端轮询取回（取到即消费）
  app.get('/api/scan-upload/:token/result', (req, res) => {
    const s = peek(req.params.token);
    if (!s) return res.status(410).json({ error: 'expired', message: '二维码已失效' });
    if (!s.image) return res.json({ ok: true, pending: true });
    // 若 OCR 还在跑，先告诉 PC「已上传但识别中」，避免图片被提前取走导致拿不到识别结果
    if (!s.ocrDone) return res.json({ ok: true, pending: true, uploaded: true, ocrPending: true });
    const img = s.image;
    s.image = '';
    const out = { ok: true, pending: false, image: img };
    if (s.ocr) out.ocr = s.ocr;
    if (s.ocrError) out.ocrError = s.ocrError;
    res.json(out);
  });

  // ⑤ 主动作废
  app.delete('/api/scan-upload/:token', (req, res) => {
    sessions.delete(String(req.params.token || ''));
    res.json({ ok: true });
  });
};
