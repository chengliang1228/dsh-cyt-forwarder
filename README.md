# dsh-yangshan-forwarder（辰运通货代工作台 DSH 插件）

把辰运通后端（订单/询价/财务/单证/AI 数字员工/HS 分类）作为 DSH 本地插件托管：
插件加载时以子进程启动 backend，数据落在你本机，AI 默认走 dsh-our-free-model 的免费模型网关零成本调用。

## 安装（推荐免费、开箱即用）

```bash
# 1) 先装免费模型插件（提供本机网关 127.0.0.1:18326 与「推荐免费组」）
dsh plugin --profile web add dsh-our-free-model

# 2) 再装辰运通插件
dsh plugin --profile web add dsh-yangshan-forwarder
```

- 第二步若市场未收录本插件：解压 `dsh-yangshan-forwarder-plugin.zip`，把 `dsh-yangshan-forwarder/` 放进你的 profile `node_modules/`，并在该 profile 的 `package.json` 里把 `dsh-yangshan-forwarder` 加入 `dsh.profile.bundles` 数组，然后重启 DSH。
- 只装辰运通也能打开用：未装免费模型插件时，AI 自动降级为官方直连（需自备 `DEEPSEEK_API_KEY` 环境变量）或不可用，其余功能不受影响。
- 市场机制没有「依赖插件连带安装」字段，所以是「免费模型 → 辰运通」两次安装；辰运通对免费模型只是运行时软依赖（读其 settings 与网关）。

## 首次打开

- 插件自动启动后端并在浏览器打开 `http://127.0.0.1:3100/admin/`（端口被占用时顺延 +1..+10，实际端口见插件日志）。
- 空库首次启动时后端自动创建管理员 `13800000000` / `admin123` —— **登录后请立即改密**。
- 想要演示数据：把设置里的「首次启动写入演示数据」打开后重启（会拷贝 backend/data-demo.json）；不打开则从空库开始（仅管理员，无业务数据）。

## 数据在本机

- 业务数据：`~/.dsh/plugins-data/dsh-yangshan-forwarder/data.json`（备份 = 复制该文件）。
- JWT 密钥由后端在本机生成保存；业务数据不上传任何服务器。
- 启动日志：`~/.dsh/plugins-data/dsh-yangshan-forwarder/backend.log`。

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

## 目录

- `dsh-plugin.json`：插件清单（权限、设置页字段、展示图标）。
- `lib/index.js`：宿主入口（ESM，Cordis `apply(ctx)` 形态：启停子进程、网关发现、自动管理员）。
- `assets/icon.svg`：插件图标。
- `backend/`：辰运通完整后端（含 node_modules，解压即可 `node server.js`）。
