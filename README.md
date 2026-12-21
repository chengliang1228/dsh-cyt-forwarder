# dsh-cyt-forwarder（辰运通货代工作台 DSH 插件）

把辰运通后端（订单/询价/财务/单证/AI 数字员工/HS 分类）作为 DSH 本地插件托管：
插件加载时以子进程启动 backend，数据落在你本机，AI 默认走 dsh-our-free-model 的免费模型网关零成本调用。

## 安装

### 方式 A：市场 / npm（收录后）

```bash
# 1) 先装免费模型插件（提供本机网关 127.0.0.1:18326 与「推荐免费组」）
dsh plugin --profile web add dsh-our-free-model

# 2) 再装辰运通插件
dsh plugin --profile web add dsh-cyt-forwarder
```

### 方式 B：直接装 GitHub 仓库（未收录前即可用）

> 注意：下面命令里的仓库地址是占位，推送到你的 GitHub 仓库后按实际 owner 替换。

```bash
dsh plugin --profile web add dsh-our-free-model
# 把 <你的 GitHub 用户名> 换成实际仓库 owner（仓库推上去之后才可用）
dsh plugin --profile web add github:<你的 GitHub 用户名>/dsh-cyt-forwarder
```

- 装完重启 DSH，插件会自动启动后端并打开工作台；装完不想重启可用市场的「热挂载」（本插件 `cordis.patch.yml` 是纯 insert 行，可热挂）。
- 只装辰运通也能打开用：未装免费模型插件时，AI 自动降级为官方直连（需自备 `DEEPSEEK_API_KEY` 环境变量）或不可用，其余功能不受影响。
- 市场机制没有「依赖插件连带安装」字段，所以是「免费模型 → 辰运通」两次安装；辰运通对免费模型只是运行时软依赖（读其 settings 与网关）。

## 在 DSH 里的界面

- 侧栏底部「辰运通」胶囊：绿点=运行中，红点=未启动，点击直达工作台。
- 设置页「辰运通」卡片：服务端口 / AI 通道 / 数据位置三个数字 + 「打开工作台」按钮。
- 两处界面都只显示状态和入口，全部业务功能在打开后的工作台里；界面继承 DSH 主题，深浅色自适应，文字极少。

## 首次打开

- 插件自动启动后端并在浏览器打开 `http://127.0.0.1:3100/admin/`（端口被占用时顺延 +1..+10，实际端口见插件日志）。
- 后端只监听 `127.0.0.1`，同局域网其他机器访问不到（这是本地工作台，不是公网服务）。
- 空库首次启动时后端自动创建管理员 `13800000000` / `admin123` —— **登录后请立即改密**。
- 想要演示数据：把设置里的「首次启动写入演示数据」打开后重启（会拷贝 backend/data-demo.json）；不打开则从空库开始（仅管理员，无业务数据）。

## 数据在本机

| 内容 | 位置 |
|---|---|
| 业务数据 | `~/.dsh/plugins-data/dsh-cyt-forwarder/data.json`（备份 = 复制该文件） |
| 附件字节 | `~/.dsh/plugins-data/dsh-cyt-forwarder/attachments/` |
| JWT / 身份证加密密钥 | `~/.dsh/plugins-data/dsh-cyt-forwarder/.jwtsecret`、`.idcardkey` |
| 启动日志 | `~/.dsh/plugins-data/dsh-cyt-forwarder/backend.log` |

密钥与附件都放在数据目录（不在插件安装目录里），所以插件升级、重装、从 GitHub 重拉都不会丢登录态与附件。
> 从旧名 `dsh-yangshan-forwarder` 升级：数据目录随之改为 `dsh-cyt-forwarder`。如需保留原有业务数据/登录态，把旧目录 `~/.dsh/plugins-data/dsh-yangshan-forwarder/` 内的 `data.json`、`.jwtsecret`、`.idcardkey`、`attachments/` 复制到新目录 `~/.dsh/plugins-data/dsh-cyt-forwarder/` 后再启动；不复制则从空库开始（仍会自动建管理员）。
业务数据不上传任何服务器。

## AI 免费通道

- 默认 `aiProvider=free-gateway`：插件读取 `~/.dsh/our-free-model/settings.json` 的 relay key 与推荐免费组，注入后端子进程环境（`DEEPSEEK_API_BASE` / `DEEPSEEK_MODEL` / `DEEPSEEK_GATEWAY_MODELS`）；key 只进子进程环境，不打日志、不进前端。
- 网关模型按「你在设置里指定的 → 推荐免费组的 → 全部 free 模型」排序逐个回退，某模型配额冷却时自动切下一个。
- `aiProvider=deepseek`：直连 DeepSeek 官方 API（需要环境变量 `DEEPSEEK_API_KEY`）。

## 设置项

| 设置 | 说明 |
|---|---|
| enabled | 是否启用（默认开；关 = 不启动后端） |
| port | 后端端口（默认 3100，被占顺延） |
| dataFile | 数据文件路径（留空 = 插件数据目录 data.json） |
| seedDemoOnFirstBoot | 首次启动写入演示数据（默认关） |
| aiProvider | free-gateway（推荐） / deepseek |
| freeGatewayModels | 免费网关模型清单，逗号分隔按序回退（留空 = 自动） |
| openBrowserOnStart | 启动后打开浏览器（默认开） |

## 兼容性（按 DSH 宿主版本）

- 当前宿主（0.2.2-rc.5）的插件清单只读 `package.json` 的 `dsh` 字段：`dsh.manifestVersion: 1`、`dsh.bundle.patch`、`engines.dsh`；设置面板由插件导出的 `Config`（schemastery schema）渲染。
- 本插件同时保留旧的 `dsh-plugin.json`（给更老宿主 / 市场旧版目录用），新宿主不读它，留着无害。
- `@deepseek-ai/schemastery` 是宿主提供的 peer（npm 上不发布），所以声明为 optional `peerDependencies`：宿主有就用它渲染设置面板，没有则 `Config` 为空、插件照常加载（设置改到 `cordis.patch.yml` 的 `config:` 手写）。

## 目录

- `dsh-plugin.json`：旧版插件清单（权限、设置页字段、展示图标；新宿主已不读，保留兼容）。
- `cordis.patch.yml`：bundle patch（一行 insert 挂载本插件；DSH 装配 profile 必需）。
- `lib/index.js`：宿主入口（ESM，Cordis `apply(ctx, config)`：启停子进程、网关发现、自动管理员）。
- `lib/client.js`：DSH Web 客户端半部（`window.__ModuleLoader__` 注册侧栏胶囊 + 设置页卡片）。
- `assets/icon.svg`：插件图标。
- `backend/`：辰运通完整后端（含 node_modules，解压即可 `node server.js`）。

## 已知边界

- 市场校验器要求 bundle 声明 `dsh.bundle.patch`，本插件已带 `cordis.patch.yml`；若手工拷目录，请连同 `cordis.patch.yml` 一起拷，并在 profile 的 `dsh.profile.bundles` 里登记包名。
- 前端为本地单页应用（`backend/public/admin/index.html`），全部数据在本机 data.json；多人协作需自行部署后端到服务器（见 backend 的 Dockerfile / Caddyfile）。
## 许可

MIT © 2026 chengliang1228。允许商用、修改、分发，但须保留本许可声明；软件按“原样”提供，不附带任何担保。
