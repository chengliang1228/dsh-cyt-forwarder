'use strict';
// external-credentials.js — 外部凭证统一注册表（2026-12-14）
//
// 用户要求：「预留外部凭证接口，后面等有了相关信息，可以直接修改」。
// 现状：支付(env)、邮件(EMAIL_API_URL)、短信(腾讯云 env)、企查查(QCC_BEARER)、OCR(腾讯云 env)
// 各自分散读取 process.env，运营人员不知道该配哪些、配了哪个生效没生效。
//
// 本模块提供：
//   1. 一份「能力 → 所需 env → 配置说明 → 状态」的清单（不存明文凭证）；
//   2. 只读状态查询（已配置/未配置/部分配置），供管理后台显示；
//   3. 明确的适配器边界：凭证齐全时，真实实现只需替换对应 adapter 函数，无需改调用方。
//
// 铁律：绝不返回凭证明文；绝不因为"配了"就假装接口已调通（状态只表示凭证是否齐全）。

const CAPABILITIES = [
  { key: 'email', name: '邮件通道', category: '触达',
    envs: ['EMAIL_API_URL'], optional: ['EMAIL_API_KEY'],
    desc: '开发信、账单、审核通知的真实投递；配 EMAIL_API_URL 后执行器从 DEMO_RECORDED 升级为真实 SENT',
    adapter: 'deliverExternal' },
  { key: 'sms', name: '短信验证码', category: '触达',
    envs: ['TENCENT_SMS_SECRET_ID', 'TENCENT_SMS_SECRET_KEY', 'TENCENT_SMS_SDK_APP_ID', 'TENCENT_SMS_SIGN', 'TENCENT_SMS_TEMPLATE_ID'],
    desc: '腾讯云短信五项凭证；齐备后从演示模式升级为真实发送',
    adapter: 'sendSms' },
  { key: 'payment_wechat', name: '微信支付', category: '支付',
    envs: ['WECHAT_PAY_APPID', 'WECHAT_PAY_MCHID', 'WECHAT_PAY_KEY'], optional: ['WECHAT_PAY_NOTIFY_URL'],
    desc: 'Native 支付；凭证齐备后需在 payment-gateway 接入真实下单/验签/查单',
    adapter: 'createCharge.wechat' },
  { key: 'payment_alipay', name: '支付宝', category: '支付',
    envs: ['ALIPAY_APP_ID', 'ALIPAY_PRIVATE_KEY', 'ALIPAY_PUBLIC_KEY'], optional: ['ALIPAY_NOTIFY_URL'],
    desc: '当面付/电脑网站支付；凭证齐备后需在 payment-gateway 接入真实下单/验签/查单',
    adapter: 'createCharge.alipay' },
  { key: 'payment_bankcard', name: '银行卡收单', category: '支付',
    envs: ['BANKCARD_GATEWAY_URL', 'BANKCARD_MERCHANT_ID', 'BANKCARD_API_KEY'], optional: ['BANKCARD_NOTIFY_URL'],
    desc: '持牌网关收单；凭证齐备后需在 payment-gateway 接入真实下单/验签/查单',
    adapter: 'createCharge.bankcard' },
  { key: 'qcc', name: '企查查企业查询', category: '情报',
    envs: ['QCC_BEARER'], optional: ['QCC_MCP_URL'],
    desc: '注册页企业名称联想与 USCC 补全；配 Bearer 后走真实 MCP',
    adapter: 'companyLookup' },
  { key: 'ocr', name: '单证 OCR', category: '智能化',
    envs: ['TENCENT_OCR_SECRET_ID', 'TENCENT_OCR_SECRET_KEY'],
    desc: '商业发票/装箱单字段预填；凭证齐备后走腾讯云 OCR 真实识别',
    adapter: 'docOcr' },
  { key: 'ai', name: 'AI 大模型', category: '智能化',
    envs: ['DEEPSEEK_API_KEY'], optional: ['DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL'],
    desc: '话术生成/邮件撰写/数据诊断；未配时走规则模板兜底',
    adapter: 'aiClient' },
  { key: 'social_capture', name: '社媒登录态', category: '情报',
    envs: [], // 存连接器（connectorAuths），不是 env
    desc: 'B站/微博扫码、其它平台浏览器自动登录；凭证存在连接器里，不在此表',
    adapter: 'socialFetch' }
];

/** 只返回状态，绝不返回凭证明文。 */
function status(env, key) {
  const envName = key;
  const v = String((env && env[envName]) || process.env[envName] || '').trim();
  return !!v;
}

/** 完整能力清单 + 当前配置状态。 */
function list(env) {
  return CAPABILITIES.map(c => {
    const required = c.envs.map(e => ({ env: e, configured: status(env, e) }));
    const optional = (c.optional || []).map(e => ({ env: e, configured: status(env, e) }));
    const allOk = required.every(x => x.configured);
    return {
      key: c.key, name: c.name, category: c.category, desc: c.desc, adapter: c.adapter,
      state: allOk ? 'READY' : (required.some(x => x.configured) ? 'PARTIAL' : 'NOT_CONFIGURED'),
      required, optional
    };
  });
}

/** 摘要统计（给工作台用）。 */
function summary(env) {
  const rows = list(env);
  return {
    total: rows.length,
    ready: rows.filter(r => r.state === 'READY').length,
    partial: rows.filter(r => r.state === 'PARTIAL').length,
    notConfigured: rows.filter(r => r.state === 'NOT_CONFIGURED').length
  };
}

/** 查询单个能力是否凭证齐备（供调用方决定是否走真实通道）。 */
function isReady(key, env) {
  const c = CAPABILITIES.find(x => x.key === key);
  if (!c) return false;
  return c.envs.every(e => status(env, e));
}

module.exports = { CAPABILITIES, list, summary, isReady };
