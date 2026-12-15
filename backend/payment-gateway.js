/**
 * payment-gateway.js —— 可插拔支付网关 + 如实标注的 demo 沙箱
 * 零第三方依赖（仅用 node 内置 crypto），凭证一律从 process.env 读取，绝不写进前端或 data.json。
 *
 * ── 真实收款所需资质与回调域名备案要求（务必先具备，否则一律沙箱）────────────────
 *  前置办理指引：域名注册 / ICP 备案 / 公网 HTTPS 的分步照做清单见仓库
 *    docs/2026-11-04-域名备案HTTPS办理步骤.md；其阶段 2/3 的产出物「已备案域名 + 公网 HTTPS」
 *    正是下面三渠道 notify_url 的前置条件，二者形成双向衔接（该文档为照做清单，不承载支付资质明细）。
 *  1) 微信支付（wechat）
 *     · 资质：企业营业执照、对公结算账户、微信支付商户号（mchid）、商户 API v3 密钥、
 *       商户 API 证书与私钥（证书序列号）。需在商户平台开通 Native / JSAPI 等支付产品。
 *     · 回调域名：notify_url 必须是已完成 ICP 备案、可通过公网 HTTPS 访问的域名，
 *       且需在商户平台配置「支付授权目录 / JSAPI 授权域名」。
 *     · 接入点：POST https://api.mch.weixin.qq.com/v3/pay/transactions/native（Native 下单），
 *       请求按 WECHATPAY2-SHA256-RSA2048 用商户私钥签名（Authorization 头），
 *       成功后取响应 code_url 生成二维码；回调需验签（Wechatpay-Signature）+ 解密 resource，
 *       并主动 GET /v3/pay/transactions/out-trade-no/{out_trade_no} 查单核对金额/商户号，防重放。
 *  2) 支付宝（alipay）
 *     · 资质：企业支付宝账号、开放平台应用（app_id）、应用私钥 + 支付宝公钥、
 *       已签约「电脑网站支付 / 当面付」产品。
 *     · 回调域名：notify_url / return_url 须为已备案且 HTTPS 的公网域名。
 *     · 接入点：alipay.trade.page.pay（电脑网站支付，返回跳转 form）或
 *       alipay.trade.precreate（当面付，返回 qr_code 生成二维码）；
 *       用应用私钥 RSA2 签名，回调须用支付宝公钥验签（sign / sign_type）并核对
 *       out_trade_no / total_amount / seller_id / app_id，再主动 alipay.trade.query 查单。
 *  3) 银行卡（bankcard）
 *     · 资质：与持牌收单机构 / 银行网关签约，取得网关 URL、商户号、API 密钥或双向证书；
 *       需满足 PCI DSS 合规，通常还需 3-D Secure 验证。严禁在自有服务器明文留存卡号/CVV。
 *     · 回调域名：已备案且 HTTPS 的公网回调地址。
 *     · 接入点：POST {BANKCARD_GATEWAY_URL}/orders 创建收单订单（金额用「分」整数、币种 CNY），
 *       携带商户号与签名，返回 redirect_url 供用户跳转至银行/收单页；
 *       回调须校验网关签名 + 主动查单核对订单号与金额，且幂等处理重复通知。
 *
 *  ── 降级约定（与项目既有 EMAIL_API_URL / 短信 demo 降级一致）─────────────────
 *  · 任一必需环境变量缺失 → 走沙箱：订单/响应明确带 demo:true 与缺失项原因，
 *    全链路可走通，但绝不对外发起真实扣款、绝不谎称已真实收款或已对外支付。
 *  · 凭证齐备但真实下单/验签尚未接入（本文件留 TODO）→ demo:false 但
 *    gatewayNotImplemented:true，confirmCharge 一律返回 paid:false（gateway_not_implemented），
 *    绝不默认成功、绝不把 demo 成功伪装成真实扣款。
 *  · 真实模式绝不能凭「用户点了按钮」就置为已支付，必须验签 + 查单。
 */
'use strict';
const crypto = require('crypto');

const CHANNELS = ['wechat', 'alipay', 'bankcard'];
// 真实网关（下单/验签/查单）尚未实现：凭证齐备也不能收款。改这里即可在接入后翻转状态。
const GATEWAY_NOT_IMPLEMENTED = true;
const CHANNEL_NAMES = { wechat: '微信支付', alipay: '支付宝', bankcard: '银行卡' };

// 各渠道必需凭证；缺任一即降级沙箱
const REQUIRED_ENV = {
  wechat:   ['WECHAT_PAY_APPID', 'WECHAT_PAY_MCHID', 'WECHAT_PAY_KEY'],
  alipay:   ['ALIPAY_APP_ID', 'ALIPAY_PRIVATE_KEY', 'ALIPAY_PUBLIC_KEY'],
  bankcard: ['BANKCARD_GATEWAY_URL', 'BANKCARD_MERCHANT_ID', 'BANKCARD_API_KEY']
};
// 可选：回调地址（未配置不阻断沙箱，但真实接入必须补齐）
const OPTIONAL_NOTIFY = {
  wechat:   'WECHAT_PAY_NOTIFY_URL',
  alipay:   'ALIPAY_NOTIFY_URL',
  bankcard: 'BANKCARD_NOTIFY_URL'
};

function readEnv(k) {
  const v = process.env[k];
  return (v === undefined || v === null) ? '' : String(v).trim();
}

function missingOf(channel) {
  return (REQUIRED_ENV[channel] || []).filter(k => !readEnv(k));
}

function isConfigured(channel) {
  return CHANNELS.indexOf(channel) >= 0 && missingOf(channel).length === 0;
}

/** 各渠道配置状态，供 GET /api/company/payment-channels 展示。 */
function checkConfig() {
  const out = {};
  CHANNELS.forEach(ch => {
    const missing = missingOf(ch);
    out[ch] = {
      configured: missing.length === 0,
      missing,
      notifyUrl: readEnv(OPTIONAL_NOTIFY[ch]) || ''
    };
  });
  return out;
}

/**
 * 创建收款单（下单）。不发起任何副作用的网络请求。
 * 返回 { demo, mode, channel, ... }；真实模式仅给出接入结构与 TODO，绝不伪造签名成功。
 */
function createCharge({ order, channel }) {
  channel = String(channel || '');
  const orderNo = (order && order.orderNo) || '';
  if (CHANNELS.indexOf(channel) < 0) {
    return { demo: true, mode: 'sandbox', channel, reason: '未知支付渠道：' + channel };
  }
  const missing = missingOf(channel);
  if (missing.length) {
    // 沙箱：如实标注原因，绝不谎称已真实收款
    return {
      demo: true,
      mode: 'sandbox',
      channel,
      payRef: 'SANDBOX-' + channel.toUpperCase() + '-' + orderNo,
      reason: '未配置 ' + missing.join('、') + '，当前为沙箱模拟支付'
    };
  }

  // 凭证齐备：给出真实下单接入点，但下单/验签尚未实现（本轮不接外网、不持资质）。
  // TODO(真实接入)：按文件头各渠道说明实现下单 + 回调验签 + 主动查单，并用下面这些 env：
  //   wechat  : WECHAT_PAY_APPID / WECHAT_PAY_MCHID / WECHAT_PAY_KEY / WECHAT_PAY_NOTIFY_URL / 商户证书序列号+私钥
  //   alipay  : ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY / ALIPAY_NOTIFY_URL
  //   bankcard: BANKCARD_GATEWAY_URL / BANKCARD_MERCHANT_ID / BANKCARD_API_KEY / BANKCARD_NOTIFY_URL
  // 下单请求必须带：out_trade_no=order.orderNo、amount.total=order.amountCents（分）、
  //   notify_url=对应 OPTIONAL_NOTIFY、attach=order.id，且用对应私钥/密钥签名；
  // 回调必须验签并主动查单核对 out_trade_no 与金额，幂等处理重复通知。
  const payRef = 'LIVE-' + channel.toUpperCase() + '-' + orderNo;
  const base = {
    demo: false,
    channel,
    payRef,
    gatewayNotImplemented: true,
    reason: '凭证已配置，但真实下单/验签尚未接入（见 payment-gateway.js TODO）；当前不对外发起扣款'
  };
  if (channel === 'wechat') {
    // Native 支付：下单成功后应把 code_url 放进 qrContent 供前端生成二维码。
    return Object.assign(base, { mode: 'qr', qrContent: '', payUrl: '' });
  }
  if (channel === 'alipay') {
    // 电脑网站支付：下单成功后应把跳转 form/URL 放进 payUrl；当面付则回 qr_code 放 qrContent。
    return Object.assign(base, { mode: 'redirect', payUrl: '', qrContent: '' });
  }
  // bankcard：收单网关创建订单后返回跳转地址。
  return Object.assign(base, { mode: 'redirect', payUrl: '', qrContent: '' });
}

/**
 * 确认收款。真实模式必须校验回调签名 / 主动查单；未实现则一律 paid:false。
 * demo 沙箱：明确返回 demo:true 与 DEMO- 交易号，供全链路走通（绝不伪装成真实扣款）。
 */
/**
 * demo 收款是否允许「模拟成功并放行权益」。
 * 设计原则：沙箱可以走通验收流程，但绝不允许在生产环境静默给任何人免费升级/扩容。
 *  - 非生产（开发 / 演示 / 测试部署，NODE_ENV 非 production）：默认允许，便于验收。
 *  - 生产（NODE_ENV=production）：默认禁止，必须显式 ALLOW_DEMO_PAY=1 才开启；
 *    否则视为「未接入真实收款」，confirmCharge 返回 paid:false，confirm 路由据此返回 402
 *    且**不改动任何套餐 / 配额 / 订单权益**。
 */
function isDemoPayAllowed() {
  if (String(process.env.NODE_ENV).toLowerCase() === 'production') return process.env.ALLOW_DEMO_PAY === '1';
  return true;
}

function confirmCharge({ order, channel, payload }) {
  channel = String(channel || (order && order.channel) || '');
  if (!isConfigured(channel)) {
    // 沙箱分支：仅在允许 demo 收款时才模拟「支付成功」并放行权益；否则按「未接入真实收款」处理，
    // 返回 paid:false（demo 标记仍为 true，如实标注这是沙箱），confirm 路由会返回 402 且不改动任何权益。
    if (!isDemoPayAllowed()) {
      return { paid: false, demo: true, channel, gatewayNotImplemented: true, reason: 'demo_pay_disabled_in_production' };
    }
    const orderNo = (order && order.orderNo) || '';
    return {
      paid: true,
      demo: true,
      channel,
      transactionId: 'DEMO-' + orderNo + '-' + crypto.randomBytes(5).toString('hex').toUpperCase(),
      reason: '沙箱模拟支付完成，未产生真实扣款'
    };
  }
  // 真实模式：本轮未实现回调验签 / 查单，绝不默认成功。
  // TODO(真实接入)：校验 payload 中的网关回调签名 → 用 orderNo 主动查单 →
  //   核对商户号 / 金额(分) / 币种 / 订单状态，且对同一 out_trade_no 做幂等；
  //   全部通过才返回 paid:true + 真实 transactionId，否则 paid:false。
  return {
    paid: false,
    demo: false,
    channel,
    reason: 'gateway_not_implemented'
  };
}

module.exports = {
  CHANNELS,
  CHANNEL_NAMES,
  REQUIRED_ENV,
  GATEWAY_NOT_IMPLEMENTED,
  checkConfig,
  isConfigured,
  isDemoPayAllowed,
  createCharge,
  confirmCharge
};
