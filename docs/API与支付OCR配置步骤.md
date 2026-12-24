# 辰运通服务端 · 订舱 API / 微信支付 / 支付宝 / OCR 配置步骤

> 适用：腾讯云 `C:\yangshan\backend`（nssm 服务 `YangshanBackend`）。
> 凭证只写入服务器 `C:\yangshan\backend\.env`，绝不提交 GitHub、不落 data.json、不下发前端。
> 每次改完 `.env` 必须重启服务：`C:\yangshan\nssm.exe restart YangshanBackend`。

---

## 一、多供应商订舱 API（实现「点订舱→查价→自动填报价单」）

### 1. 申请外部运价/订舱 API
目前代码是**通用适配器**，支持每家船司/运价平台独立配置。要接入中远 SynconHub、马士基等，需先向对方申请企业 API 权限（通常需货代营业执照、协议签约），拿到：
- 接口 URL（`url`）
- API Key / Bearer Token（`apiKey`）
- 请求方式（POST/GET）、响应数组字段名（`respKey`）、实际字段名称

### 2. 在 `.env` 配置 BOOKING_PROVIDERS
```ini
BOOKING_PROVIDERS={"trade-ocean-中远海运-synconhub":{"name":"中远海运","url":"https://对方接口地址","apiKey":"你的Key","method":"POST","respKey":"data","fieldMap":{"price":["pricePerTeu","oceanFreight"],"carrier":["carrier","cname"]}},"trade-ocean-马士基-maersk":{"name":"马士基","url":"https://对方接口地址","apiKey":"你的Key","method":"POST","respKey":"data"}}
```
- `key` 必须与连接器 key 一致（中远：`trade-ocean-中远海运-synconhub`；马士基：`trade-ocean-马士基-maersk`），前端才能按来源筛选。
- 返回数组每项至少需有**正价格字段**（默认认 `pricePerTeu/price/rate/pricePerBox/oceanFreight`），缺价格的记录会被丢弃（不臆造）。
- 未配置任何外部源时，订舱查询仍返回站内「舱位协同池」真实挂牌；某一家 401/500 只显示该家红字告警，不影响其它家。

### 3. 验证闭环
1. 前台「询价报价 → 新建询价 → 查订舱」→ 弹窗应列出每家供应商的舱位与「单价 + 币种/柜」；
2. 点「选这班填报价」→ 价格卡显示「已查证」；
3. 点「一键生成报价」→ 海运费行 `source='booking'`，备注含船名/航次/来源，金额 = 单价 × 箱量（外币按汇率折 CNY）。

---

## 二、微信支付 v3（Native 扫码）

### 1. 商户平台准备
1. 登录 [微信支付商户平台](https://pay.weixin.qq.com)，用企业营业执照 + 对公账户完成入驻；
2. 产品中心开通「Native 支付」；
3. 账户中心 → API 安全：
   - 设置 **API v3 密钥**（32 字节，自己设定并保存 → `WECHAT_PAY_V3_KEY`）
   - 申请 **商户 API 证书**，下载证书压缩包，记下证书序列号 → `WECHAT_PAY_SERIAL_NO`，证书私钥文件 `apiclient_key.pem` 内容 → `WECHAT_PAY_PRIVATE_KEY`
   - 下载 **微信支付平台证书**并导出公钥 PEM → `WECHAT_PAY_PLATFORM_CERT`（可选但强烈建议，配齐才验回调签名）
4. 商户平台配置支付授权目录 / 回调域名：`https://chenyuntong.cn`（需 ICP 备案 + 443 可达）。

### 2. `.env` 配置
```ini
WECHAT_PAY_APPID=你的公众号或小程序AppID
WECHAT_PAY_MCHID=你的商户号
WECHAT_PAY_V3_KEY=32字节APIv3密钥
WECHAT_PAY_SERIAL_NO=商户API证书序列号
WECHAT_PAY_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----
...
-----END PRIVATE KEY-----
WECHAT_PAY_PLATFORM_CERT=-----BEGIN CERTIFICATE-----
...
-----END CERTIFICATE-----
WECHAT_PAY_NOTIFY_URL=https://chenyuntong.cn/api/payment/notify/wechat
```
> PEM 内容可用 `\n` 写成一行；若粘贴多行，直接保留换行亦可。

### 3. 验证
- 下单：`POST /api/company/orders` → 返回 `charge.demo=false, mode='qr', qrContent='weixin://...'`；
- 用户扫码付款后，微信回调 `/api/payment/notify/wechat`（先验平台证书签名 + AES-GCM 解密，再返回 `{"code":"SUCCESS"}`）；
- 用户点「确认支付」→ 服务端主动 `GET /v3/pay/transactions/out-trade-no/{orderNo}` 核对 `trade_state=SUCCESS`、金额（分）、商户号与 AppID，全部通过才置 PAID 并生效套餐。

---

## 三、支付宝（当面付二维码 / 电脑网站支付）

### 1. 开放平台准备
1. 登录 [支付宝开放平台](https://open.alipay.com)，用企业支付宝账号创建应用，拿到 `APPID`；
2. 添加功能并签约「当面付」（推荐，扫码）或「电脑网站支付」；
3. 生成 RSA2（2048 位）应用公私钥：用开放平台提供的密钥生成工具，上传**应用公钥**，保存**应用私钥**与开放平台给的**支付宝公钥**（注意不是应用公钥）；
4. 设置回调地址 `https://chenyuntong.cn/api/payment/notify/alipay`（需备案 HTTPS）。

### 2. `.env` 配置
```ini
ALIPAY_APP_ID=2021xxxxxxxxxx
ALIPAY_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----
...
-----END PRIVATE KEY-----
ALIPAY_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----
...
-----END PUBLIC KEY-----
ALIPAY_NOTIFY_URL=https://chenyuntong.cn/api/payment/notify/alipay
ALIPAY_MODE=qr
ALIPAY_RETURN_URL=https://chenyuntong.cn/#/billing
```
> `ALIPAY_MODE=qr` 走 `alipay.trade.precreate` 返回二维码（`qrContent`）；`=redirect` 走 `alipay.trade.page.pay` 返回跳转 URL（`payUrl`）。

### 3. 验证
- 回调 `/api/payment/notify/alipay` 用支付宝公钥 RSA2 验签并核对 `app_id`；
- 用户确认支付时服务端主动调用 `alipay.trade.query` 核对 `trade_status` 与 `total_amount`，通过才生效权益。

---

## 四、OCR 单证识别（已实现，只需配置密钥）

代码已就位：`tencent-ocr.js`（TC3 签名）+ `routes-doc-ocr.js`（`POST /api/doc-ocr/recognize`）+ `doc-field-extract.js`（按 trade/booking/packing/customs/shipping 提取字段）+ 前端 `docOcrBind`（单证弹窗上传图片自动预填、标黄提示「来自单证」）。

### 配置步骤（复用短信那套腾讯云密钥，不新增账号）
1. 登录 [腾讯云控制台 → 访问管理 → 访问密钥 → API 密钥管理](https://console.cloud.tencent.com/cam/capi)，创建/获取 `SecretId` 与 `SecretKey`（AKID 开头）；
2. 控制台搜索「文字识别 OCR」→ 开通「通用文字识别（基础版）」与「营业执照识别」；
3. 在 `C:\yangshan\backend\.env` 填入（与短信共用）：
```ini
TENCENT_SMS_SECRET_ID=AKIDxxxxxxxx
TENCENT_SMS_SECRET_KEY=xxxxxxxx
```
4. 重启服务：`C:\yangshan\nssm.exe restart YangshanBackend`；
5. 验证：询价/单证弹窗点「OCR 识别」上传发票/装箱单照片，应自动预填品名、件数、毛重、收发货人等字段；识别失败不会阻塞手工填写。

---

## 五、统一排障

| 现象 | 原因 | 处置 |
|---|---|---|
| 下单返回 `demo:true` | 该渠道必需环境变量未齐 | 按 `GET /api/company/payment-channels` 的 `missing` 补齐 |
| 生产环境确认返回 402 `demo_pay_disabled_in_production` | 未接真实收款且 `ALLOW_DEMO_PAY` 未开 | 配齐真实支付凭证；切勿为绕过而开沙箱放行 |
| 微信回调 `wx_bad_signature` | 平台证书公钥不对 / 请求体被改写 | 核对 `WECHAT_PAY_PLATFORM_CERT`；服务端已用 raw 中间件保留原始字节 |
| 支付宝回调 `ali_bad_signature` | 填成了应用公钥而非支付宝公钥 | 换成开放平台提供的「支付宝公钥」 |
| 确认支付 `amount_mismatch` | 订单金额与网关实付不符 | 核对 `amountCents` 与网关 `total_amount`（元→分） |
| 订舱弹窗红字「报价源异常」 | 外部 API 401/500/超时/字段不匹配 | 按错误文案核对 `BOOKING_PROVIDERS` 的 `apiKey`/`respKey`/`fieldMap` |
| OCR 返回 `ocr_disabled` | 腾讯云密钥未配 | 填 `TENCENT_SMS_SECRET_ID/KEY` 并重启 |
