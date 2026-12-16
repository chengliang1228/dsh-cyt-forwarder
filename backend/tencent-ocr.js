'use strict';
// tencent-ocr.js — 腾讯云 OCR（营业执照 + 通用文字，2026-12-08）
//
// 能力（均复用短信那套 TC3 密钥，同一账号，不新增凭证）：
//   recognize()        营业执照 EnterpriseLicenseOCR —— 注册扫码用
//   recognizeGeneral() 通用文字 GeneralBasicOCR —— 任意单证（发票/装箱单/报关单/合同）用
//
// 铁律：OCR 只做「预填」，识别结果必须让用户核对修改；绝不因识别结果拒绝业务。
const https = require('https');
const crypto = require('crypto');

const HOST = 'ocr.tencentcloudapi.com';
const SERVICE = 'ocr';
const VERSION = '2018-11-19';
const REGION = 'ap-guangzhou';
const TIMEOUT_MS = 20000;

function cfg() {
  return {
    secretId: String(process.env.TENCENT_SMS_SECRET_ID || '').trim(),
    secretKey: String(process.env.TENCENT_SMS_SECRET_KEY || '').trim()
  };
}
function enabled() { const c = cfg(); return !!(c.secretId && c.secretKey); }

function tc3Sign(secretId, secretKey, payload, timestamp) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = date + '/' + SERVICE + '/tc3_request';
  const sh = 'content-type;host';
  const cr = ['POST', '/', '', 'content-type:application/json', 'host:' + HOST, '', sh,
    crypto.createHash('sha256').update(payload, 'utf8').digest('hex')].join('\n');
  const sts = ['TC3-HMAC-SHA256', String(timestamp), scope,
    crypto.createHash('sha256').update(cr, 'utf8').digest('hex')].join('\n');
  const kD = crypto.createHmac('sha256', 'TC3' + secretKey).update(date).digest();
  const kS = crypto.createHmac('sha256', kD).update(SERVICE).digest();
  const kG = crypto.createHmac('sha256', kS).update('tc3_request').digest();
  const sig = crypto.createHmac('sha256', kG).update(sts).digest('hex');
  return 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + scope + ', SignedHeaders=' + sh + ', Signature=' + sig;
}

/** 通用 TC3 调用 */
function call(action, params) {
  return new Promise(resolve => {
    if (!enabled()) return resolve({ ok: false, code: 'ocr_not_configured', message: 'OCR 未配置' });
    const c = cfg();
    const payload = JSON.stringify(params);
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      Host: HOST,
      Authorization: tc3Sign(c.secretId, c.secretKey, payload, ts),
      'X-TC-Action': action, 'X-TC-Version': VERSION,
      'X-TC-Region': REGION, 'X-TC-Timestamp': String(ts)
    };
    const req = https.request({ host: HOST, path: '/', method: 'POST', headers }, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) {}
        const resp = json && json.Response;
        if (resp && resp.Error) {
          return resolve({ ok: false, code: String(resp.Error.Code || 'ocr_failed'), message: String(resp.Error.Message || 'OCR 识别失败') });
        }
        if (!resp) return resolve({ ok: false, code: 'bad_response', message: 'OCR 返回异常' });
        resolve({ ok: true, resp });
      });
    });
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(new Error('timeout')); });
    req.on('error', e => resolve({ ok: false, code: 'network_error', message: String(e.message || e) }));
    req.write(payload);
    req.end();
  });
}

function imageB64(imageDataUrl) {
  const raw = String(imageDataUrl || '');
  const m = /^data:image\/[A-Za-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(raw);
  if (!m) return null;
  const b64 = m[1].replace(/\s/g, '');
  if (Buffer.from(b64, 'base64').length > 10 * 1024 * 1024) return null;
  return b64;
}

/** 营业执照识别（注册扫码用） */
function recognize(imageDataUrl) {
  return new Promise(async resolve => {
    const b64 = imageB64(imageDataUrl);
    if (!b64) return resolve({ ok: false, code: 'invalid_image', message: '图片格式不支持' });
    const r = await call('EnterpriseLicenseOCR', { ImageBase64: b64 });
    if (!r.ok) return resolve(r);
    const resp = r.resp;
    const infos = Array.isArray(resp.EnterpriseLicenseInfos) ? resp.EnterpriseLicenseInfos
      : (Array.isArray(resp.EnterpriseLicenseInfo) ? resp.EnterpriseLicenseInfo : []);
    const byLabel = (...labels) => {
      for (const it of infos) {
        if (!it) continue;
        const n = String(it.Name || '').replace(/[\s:：]/g, '');
        if (labels.some(l => n.indexOf(l) >= 0)) return String(it.Value || '').trim();
      }
      return '';
    };
    const pick = (...names) => {
      for (const n of names) { const v = resp[n]; if (v != null && String(v).trim()) return String(v).trim(); }
      return '';
    };
    resolve({
      ok: true,
      data: {
        name: byLabel('公司名称', '企业名称', '名称') || pick('Name', 'EnterpriseName', 'CompanyName'),
        uscc: (byLabel('统一社会信用代码', '社会信用代码', '注册号') || pick('RegNum', 'CreditCode', 'SocialCreditCode')).toUpperCase(),
        legalPerson: byLabel('法定代表人', '法人代表', '负责人', '经营者') || pick('Person', 'LegalPerson', 'LegalRepresentative', 'Operator'),
        address: byLabel('公司地址', '住所', '地址') || pick('Address', 'Address1'),
        capital: byLabel('注册资金', '注册资本') || pick('Capital', 'RegCapital'),
        period: byLabel('营业期限', '有效期', '成立日期') || pick('BusinessTerm', 'Period', 'OperatingPeriod'),
        issueDate: byLabel('核准日期', '成立日期') || pick('IssueDate', 'ApprovalDate'),
        authority: byLabel('登记机关', '登记主管机关') || pick('RegistrationAuthority', 'RegisterOffice')
      },
      requestId: resp.RequestId || ''
    });
  });
}

/** 通用文字识别（任意单证：发票/装箱单/报关单/合同）
 * 返回 { ok, lines: [{text, confidence}], fullText, requestId }
 */
async function recognizeGeneral(imageDataUrl) {
  const b64 = imageB64(imageDataUrl);
  if (!b64) return { ok: false, code: 'invalid_image', message: '图片格式不支持' };
  const r = await call('GeneralBasicOCR', { ImageBase64: b64 });
  if (!r.ok) return r;
  const resp = r.resp;
  const dets = Array.isArray(resp.TextDetections) ? resp.TextDetections : [];
  const lines = dets.map(d => ({
    text: String(d.DetectedText || ''),
    confidence: Number(d.Confidence || 0)
  })).filter(x => x.text);
  return {
    ok: true,
    lines,
    fullText: lines.map(x => x.text).join('\n'),
    requestId: resp.RequestId || ''
  };
}

module.exports = { enabled, recognize, recognizeGeneral, call };
