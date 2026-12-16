'use strict';
// routes-doc-ocr.js — 单证 OCR 识别填入（2026-12-09）
//
// 场景：货代最怕手抄单证。货主在联系货代前已有商业发票/装箱单/报关资料，
// 上传后 OCR 读全文 + 规则提取字段，预填到询价表单，用户核对即可。
//
// 设计铁律：
//   1. 每个字段带 evidence（证据原文），前端标黄提示「来自单证：xxx」；
//   2. 低置信度字段也返回，但前端必须显示、用户必须核对；
//   3. OCR 失败不影响手工填写——这是预填增强，不是必经步骤；
//   4. 图片仅内存处理，不落库（符合现有扫码上传的安全口径）。
const ocr = require('./tencent-ocr');
const extractor = require('./doc-field-extract');

module.exports = function register(app) {
  // 2026-12-14 修复：OCR 走付费第三方接口，必须登录才能用，防止匿名刷配额。
  const { authUser } = require('./auth');
  // POST /api/doc-ocr/recognize  body: { image: data:image/... }
  // 返回 { ok, fields: {field: {value, evidence, confidence}}, fullText, message }
  app.post('/api/doc-ocr/recognize', authUser, async (req, res) => {
    try {
      const image = String((req.body && req.body.image) || '');
      if (!/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*$/.test(image)) {
        return res.status(400).json({ ok: false, error: 'invalid_image', message: '图片格式不支持' });
      }
      const bytes = Buffer.from(image.replace(/^data:.*?;base64,/, ''), 'base64').length;
      if (bytes <= 0) return res.status(400).json({ ok: false, error: 'empty_image', message: '图片为空' });
      if (bytes > 10 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'too_large', message: '图片超过 10MB' });

      if (!ocr.enabled()) {
        return res.status(200).json({ ok: false, error: 'ocr_disabled', message: 'OCR 未配置（需管理员设置腾讯云密钥）' });
      }

      const r = await ocr.recognizeGeneral(image);
      if (!r.ok) {
        return res.status(200).json({ ok: false, error: r.code, message: r.message || '识别失败，请手动填写' });
      }
      // 按环节提取专属字段（trade/booking/packing/customs/shipping），未指定则用通用提取
      const step = String((req.body && req.body.step) || 'inquiry');
      const fields = (step !== 'inquiry' && typeof extractor.extractForStep === 'function')
        ? extractor.extractForStep(r.fullText, step)
        : extractor.extract(r.fullText);
      return res.json({
        ok: true,
        fields,
        fullText: r.fullText.slice(0, 4000),  // 原件文本供用户对照，截断防过大
        lineCount: Array.isArray(r.lines) ? r.lines.length : 0,
        requestId: r.requestId || ''
      });
    } catch (e) {
      // OCR 是预填增强：任何异常都不阻塞用户，返回可识别的业务错误
      return res.status(200).json({ ok: false, error: 'internal', message: '识别服务异常，请手动填写' });
    }
  });

  // GET /api/doc-ocr/fields  返回可提取字段清单（前端据此渲染、测试据此校验）
  app.get('/api/doc-ocr/fields', (req, res) => {
    res.json({ ok: true, fields: extractor.FIELDS });
  });
};
