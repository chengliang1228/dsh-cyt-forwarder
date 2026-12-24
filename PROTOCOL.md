# PROTOCOL.md — 辰运通客户端 ↔ 服务端接口契约

版本：0.7.0 ｜ 状态：稳定 ｜ 适用仓库：dsh-cyt-forwarder（客户端）

## 0. 这份文档是什么

本仓库从 0.6.1 起只发布「客户端 + 协议」：

- **客户端** = `lib/index.js`（宿主入口、117 个白名单业务工具、RPC、授权校验）+ `lib/client.js`（内嵌网页端完整界面 + 设置/授权/诊断辅助页）。
- **协议** = 本文档描述的 HTTP/JSON 契约。
- **服务端实现**（原 `backend/`，约 170 个文件）已迁出本仓库，放在私有目录 `../dsh-cyt-forwarder-server/`，不随 GitHub 发布。

客户端有两种运行模式，**接口完全一致，只有地址不同**：

| 模式 | 触发条件 | 行为 |
|---|---|---|
| 本地模式（默认） | `settings.serverUrl` 为空 | 在本机 `127.0.0.1:<port>` 拉起随包/随安装目录的 `backend/server.js`，数据在本机 `data.json` |
| 远程模式 | `settings.serverUrl = https://your-server` 或环境变量 `CYT_SERVER_URL` | 所有业务请求直连该地址，**本机不再创建任何子进程**，数据在服务端 |

## 1. 传输

- HTTP/1.1 + JSON（UTF-8），请求体 `content-type: application/json`。
- 本地：`http://127.0.0.1:<port>`。
- 远程：`http(s)://host[:port][/path前缀]`。`serverUrl` 里的路径会作为前缀拼在每个请求之前（便于挂在反向代理子路径下）。
- 超时：健康检查 1.5s（本地）/ 4s（远程）；登录 10s；业务请求 20s。
- 响应体上限 8 MB，超出客户端直接断开。

## 2. 健康检查 `GET /api/health`

返回：

    { "ok": true, "service": "cyt-forwarder", "dataFp": "<16位>", "nonce": "<32位hex>" }

- `service` 必须等于 `cyt-forwarder`，否则客户端判定「这个端口上是别的服务」并拒绝接入。
- `dataFp` = 数据文件路径指纹（sha256 前 16 位）。**本地模式**必须与客户端配置的 `dataFile` 指纹一致，防止把别人的数据当成自己的。
- `nonce` = 本次启动随机 token。**本地模式**客户端用它确认该后端确实是本插件拉起的。
- **远程模式**跳过 `dataFp` 与 `nonce` 校验（服务端数据不在本机），只校验 `ok` 与 `service`。

## 3. 认证

### 3.1 登录 `POST /api/auth/login`

    请求 { "phone": "13800000000", "password": "admin123" }
    返回 { "token": "<JWT>", "user": { ... } }

- JWT 为 HS256，密钥由服务端 `JWT_SECRET` 决定（本地模式落在数据目录 `.jwtsecret`，与数据同生共死）。
- 客户端缓存 token 20 分钟；`settingsSet` 改了账号或服务器地址会立即清空缓存。
- 密码存储格式 `salt:scrypt(pw,salt,32)`，校验用 `timingSafeEqual`。

### 3.2 携带凭证

所有业务请求带 `authorization: Bearer <token>`。

### 3.3 白名单端点（无需凭证）

- `GET /api/health`
- `POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/auth/me`（带凭证时）
- `/api/open/**`（24 条开放接口，只读报表与公开数据）

### 3.4 严格闸（服务端开关，客户端拉起本地引擎时注入）

- `CYT_GATE_STRICT=1`：非白名单端点没有任何凭证 → `401 {"error":"auth_required"}`，不再放行到路由层。
  凭证形式：`Bearer` / `X-API-Key` / `X-Plugin-Token` / `Cookie`。
- `CYT_STRICT_OPERATORS=1`：不再把「租户主账户 + role=ADMIN」当成平台方；只有 `isOwner` 公司分支（`isPlatformOwnerUser`）与平台运营手机号才算平台方。
- `NODE_ENV=production`：让闸与鉴权按生产口径执行。

## 4. 权限模型

- **平台方**：`company.isOwner === true` 且手机号在 `platformOperatorPhones()`（`13800000000`、`15000103029` + 环境变量 `PLATFORM_OWNER_PHONES`）。
- **租户主**：`company.isOwner` 或 `user.isMain === true`。
- **模块权限** `notify.hasModule(user, module)`：`user.isMain === true` 直接通过，否则查 `user.modules` 数组；路由层用 `notify.requireModule(m)` 中间件。
- **公司隔离**：记录的 `companyId` 必须与当前用户一致。
- 删除类端点的**回收站还原**用同一套 `canRestore` 门禁，不因「进了回收站」而绕过权限。

## 5. 回收站协议

- **删除 = 软删**：业务记录置 `deleted = true`，随后 `trash.mark(type, id, user, opts)` 落一条 `tr_*` 回收站记录，最后 `persist()`。
  `mark` 对未注册的 type 返回 `null`（不抛错），因此新增删除端点必须先在 `TYPES` 注册。
- **列表** `GET /api/trash`；**还原** `POST /api/trash/:tid/restore`（还原 children → 还原主记录 → 财务特判 → 删回收站行 → persist）。
- **已注册 type（15 类）**：

| type | 集合 | 标签 | 模块 |
|---|---|---|---|
| project | projects | 订单 | orders |
| bill | bills | 账单 | finance |
| invoice | invoices | 发票 | finance |
| writeOff | writeOffs | 核销单 | finance |
| document | documents | 单证 | documents |
| claim | claims | 理赔单 | claims |
| truckingTask | truckingTasks | 拖车任务 | trucking |
| customsDecl | customsDecls | 报关单 | customs |
| inquiry | inquiries | 询价单 | inquiry |
| supplier | suppliers | 供应商 | null（mainOnly） |
| contact | contacts | 联系人 | customers |
| stakeholder | stakeholders | 订单干系人 | orders |
| prospectLead | prospectLeads | 潜在客户线索 | null |
| prospectCampaign | prospectCampaigns | 获客活动 | null |
| prospectTemplate | prospectTemplates | 跟进模板 | null |

- **错误码**：`trash_not_found` 404 / `forbidden` 403 / `trash_source_gone` 410（源记录已彻底丢失）/ `already_restored` 409。
- 财务特判：还原 `writeOff`/`invoice` 会调 `fin.resyncBillAfterRestore(billId)`；还原 `bill` 只提示「已开单标记不回收」。

## 6. 审计日志

**所有 DELETE 端点（全仓 47 个）在落库前必须调用**：

    notify.logOp(req.user, { action: "DELETE", entity: "<ENTITY>", entityId: req.params.id || req.params.key || "", summary: "<中文说明>（<路由>）" });

- `entity` 采用大写下划线命名，例如 `CONTACT`、`PROSPECT_LEAD`、`CARBON_FACTOR`、`ATTACHMENT`、`OAUTH_GRANT`、`PROJECT_WEBHOOK`。
- 0.6.1 补齐了此前 18 个「无审计、无回收站」的删除端点（碳因子、配额价、连接器凭证、附件、计吨规则、协同附件、MCP 断开、OAuth 授权、获客活动/线索/模板、订阅、制裁名单、扫描令牌、登录会话、订单干系人、项目 Webhook、联系人）。
- `entityId` 取 `req.params.id` 或 `req.params.key`；参数名为 `:fid`/`:qid`/`:lid` 等时该位为空串，审计行仍保留 `entity` + `summary`。

## 7. Agent 工具调用

- 客户端 `lib/index.js` 暴露 **111 个工具**，按 `tier` 分 free / basic / pro；调用前先过授权档位闸。
- 每个工具有 `path` 模板（形如 `/api/orders/{id}`）与 `method`；`{param}` 从参数取值并 `encodeURIComponent`。
- `GET` 用 query string（对象参数 JSON 序列化），其余方法用 JSON body。
- `auth: true` 的工具（约 70 个）先 `POST /api/auth/login` 拿 token 再带 `Bearer`；`/api/open/**` 与 `/api/health` 不需要。
- `danger: true` 的工具要求参数里显式带 `__confirm: true`。

## 8. 授权与套餐

- **本地模式**：客户端把本机授权档位注入 `CYT_LICENSE_PLAN`（free / basic / pro），服务端据此放行。
- **远程模式**：以服务端 `company.plan` 为准，客户端不再注入该环境变量。
- 授权码为 Ed25519 离线签名，客户端 `lib/license.js` 用内置公钥验签；私钥只在发行方手里，不进任何仓库。
- 首次使用自动 14 天全功能试用（起始时间由 license.js 封存到数据目录 `.trial` 并 HMAC 盖章，改 settings 里的数字无效）。

## 9. 审批动作

    POST /api/agentops/jobs/:id/:action     action ∈ approve | reject | ...

该路由走 `mgmt`（`authUser` + 管理员校验），**必须带 Bearer**。客户端先登录再调用；0.6.0 之前不带凭证导致审批动作一直是坏的，已修复。

## 10. 版本与兼容

- 客户端与服务端同版本发布（当前 0.7.0），握手以 `GET /api/health` 的 `ok` + `service` 为准；`POST /api/harness/ask` 支持 `mode:'agent'` 与 `capabilities:['computer-use']`。
- 兼容承诺：同一 minor 版本内不删除、不改名已有响应字段；新增字段客户端必须可忽略。
- 破坏性变更（改字段语义、改错误码、改鉴权口径）必须升 minor 并同步更新本文档。

## 11. 客户端配置（`settings.json`）

| 字段 | 说明 |
|---|---|
| `serverUrl` | 远程服务端地址，如 `https://chenyuntong.cn`；留空 = 本地模式。也可用环境变量 `CYT_SERVER_URL` |
| `port` | 本地模式监听端口（默认 3001，占用时顺延） |
| `dataFile` | 本地模式数据文件，必须位于插件数据目录内 |
| `authPhone` / `authPassword` | 本地业务账号（也可用 `CYT_AUTH_PHONE` / `CYT_AUTH_PASSWORD`） |
| `provider` / `model` | 智能问数与数字员工使用的模型 |
| `themeAccent` | 面板主题色 |
| `publicBaseUrl` / `purchaseUrl` | 对外链接与购买链接 |
| `licenseKey` | 授权码 |

改 `serverUrl` 会立刻清空 token 缓存并重置后端探测状态，下次调用按新模式重连。

## 12. 错误格式

    { "error": "<code 或中文说明>", "message": "<可选补充>" }

- HTTP 状态码 4xx/5xx；客户端统一报成 `HTTP <code> <error|message>`。
- 业务错误码命名：`auth_required`、`trash_not_found`、`trash_forbidden`、`trash_source_gone`、`trash_already_restored`、`data_file_mismatch` 等。

## 13. 不在本仓库里的东西

- 服务端实现：`../dsh-cyt-forwarder-server/backend/`（私有，不推 GitHub）。
- 发行方私钥：`license_private_key.pem`（仓库外）。
- 业务数据：本地模式在 `~/.dsh/plugins-data/dsh-cyt-forwarder/data.json`；远程模式在服务端。

## 14. 服务端最小实现要求

任何想替代本项目服务端的实现，只要满足以下四点即可被客户端接入：

1. `GET /api/health` 返回 `ok:true` 且 `service` 等于 `cyt-forwarder`；
2. `POST /api/auth/login` 接受 `{phone,password}` 并返回 `token`；
3. 实现第 7 节的工具路由，且在第 3 节的凭证口径下工作；
4. 错误按第 12 节格式返回。

———

本文件是客户端与服务端之间的**唯一契约**。改协议必须同时改这里。
