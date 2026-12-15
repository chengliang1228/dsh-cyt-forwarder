const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 数据文件位置：可用环境变量 DATA_FILE 重定向（Docker 中挂卷持久化），否则落在同目录 data.json
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ===== 单实例写锁（2026-11-25 O组）=====
// persist() 是「全量 JSON 覆写」：两个进程各持内存镜像各自写盘 = last-write-wins 互相抹数据。
// 锁文件与 DATA_FILE 一一对应：测试 spawn 多实例时各自用独立 DATA_FILE，互不误伤。
// 用 'wx' 独占创建；失败时先判持有者是否仍存活，死进程留下的陈旧锁自动清理后重试一次。
const LOCK_FILE = FILE + '.lock';
function _claimLock() {
  let fd = null;
  try {
    fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    // 正常退出释放；SIGKILL 无法捕获，靠下次启动的陈旧锁判定兜底。
    process.on('exit', () => {
      try { if (String(fs.readFileSync(LOCK_FILE, 'utf8')).trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch (_) {}
    });
    return true;
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    if (e.code !== 'EEXIST') {
      console.error('[store] 创建实例锁失败 ' + LOCK_FILE + '：' + e.message);
      process.exit(1);
    }
    return false;
  }
}
function acquireSingleInstanceLock() {
  if (_claimLock()) return;
  let owner = '';
  try { owner = String(fs.readFileSync(LOCK_FILE, 'utf8')).trim(); } catch (_) {}
  if (/^\d+$/.test(owner) && owner !== String(process.pid)) {
    let alive = false;
    try { process.kill(Number(owner), 0); alive = true; }
    catch (e) { if (e && e.code === 'EPERM') alive = true; } // EPERM = 进程存在但无权发信号
    if (alive) {
      console.error('[store] 另一个服务实例正在使用同一数据文件（' + FILE + '，锁持有者 pid=' + owner + '）。'
        + '本进程退出以避免双写互相覆盖数据；请先停止该实例（锁文件 ' + LOCK_FILE + '）。');
      process.exit(1);
    }
    console.error('[store] 清理上一进程遗留的陈旧锁文件（pid=' + owner + ' 已不存在）');
  }
  try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
  if (!_claimLock()) {
    console.error('[store] 无法获取实例锁 ' + LOCK_FILE + '，为避免双写退出。');
    process.exit(1);
  }
}
// 锁必须只在「真正启动服务」时获取，不能在模块加载时无条件获取：
// 大量回归测试会先 require('store') 做纯函数断言、再 spawn 服务进程，
// 两者共用同一 DATA_FILE，模块级加锁会让服务启动即退出（boot timeout）。
// 由 server.js 在启动监听前显式调用 module.exports.acquireSingleInstanceLock()。

// 原子写：pid 唯一 tmp → writeSync → fsyncSync → renameSync。
// 固定 tmp 名会被双进程互抢；fsync 保证 rename 返回后断电不丢最新写入。
function atomicWrite(file, content) {
  // 默认 pid 唯一名防双进程互抢；测试可设 YSF_TMP_SUFFIX='' 得到固定 .tmp 名来注入写失败。
  const suffix = process.env.YSF_TMP_SUFFIX === undefined ? ('.' + process.pid) : process.env.YSF_TMP_SUFFIX;
  const tmp = file + '.tmp' + suffix;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

// 启动时清理残留 .tmp（上次进程被 kill 在 write→rename 之间留下的垃圾）。
// 【2026-11-26 AJ-2】不能无条件删：require('./store') 发生在 server.js 获取实例锁之前，
// 滚动重启/误启第二实例时，新进程加载模块就会删掉旧进程「已 writeSync、尚未 renameSync」的 tmp，
// 旧进程 renameSync 抛 ENOENT → persist_failed 500 且本次变更未落盘。
// 因此只删 mtime 早于 now-5min 的 tmp；活进程刚写的 tmp 必然是新的。
// 测试模式例外：YSF_TMP_SUFFIX === ''（固定 tmp 名，注入写失败）仍立即清理，维持原行为。
const STALE_TMP_MAX_AGE_MS = 5 * 60 * 1000;
function cleanupStaleTmp() {
  try {
    const immediate = process.env.YSF_TMP_SUFFIX === '';
    const cutoff = Date.now() - STALE_TMP_MAX_AGE_MS;
    const dir = path.dirname(FILE), base = path.basename(FILE);
    fs.readdirSync(dir).forEach(name => {
      if (name.indexOf(base + '.tmp') !== 0) return;
      const p = path.join(dir, name);
      try {
        if (!immediate) {
          const st = fs.statSync(p);
          if (!st.isFile() || st.mtimeMs >= cutoff) return; // 活跃 tmp：留给持有者 rename
        }
        fs.unlinkSync(p);
      } catch (_) {}
    });
  } catch (_) {}
}

// 初始数据结构（JSON 文件持久化，零原生依赖，方便本地跑 + 以后迁 Postgres）
let data = {
  users: {},        // id -> {id, phone, name, role, passwordHash, createdAt}
  projects: {},     // id -> {id, name, customerName, ownerId, shareCode, createdAt, updatedAt, deleted, tradeTerm}（tradeTerm 重构批次§1.5 新增可选反范式字段，由 convert/snapshot 单向写入，仅供列表展示，不作为渲染源）
  members: {},      // id -> {id, userId, projectId, roleInProject, joinedAt, deleted}
  stakeholders: {},// id -> {id, projectId, type, name, wechat, phone, note, updatedAt, deleted}
  shipments: {},    // projectId -> {projectId, ...cargo fields..., updatedAt, deleted}
  steps: {},        // id -> {id, projectId, stepIndex, key, title, status, note, generatedDoc, updatedAt, deleted}
  laneSteps: {},    // id -> 多方泳道步骤（与主轴 steps 分离，避免污染主轴步骤集契约）：{id, projectId, lane, key, title, ownerType, ownerRef, approvalFor, requiredFields, requiredAttachments, status, note, fieldsJson, attachmentsJson, updatedAt, deleted}
  quotes: {},       // id -> {id, projectId, key, label, amount, basisUrl, editable, source, note, updatedAt, deleted}
  priceRules: {},   // key -> {key, label, unit, defaultAmount, sourceUrl, formula}
  webhooks: {},     // id -> {id, projectId, url, targetType, createdAt, deleted}
  contacts: {},     // id -> {id, ownerId, projectId, category, name, company, phone, wechat, address, note, updatedAt, deleted}
  feed: {},          // id -> {id, projectId, stepIndex, text, role, createdAt}
  // ===== 第一期新增集合（编号/状态机/通知/财务/日志，site-spec 5.2）=====
  numberingRules: {}, // id -> 编号规则（docType 唯一启用，currentSeq 只由 next 推进）
  statusNodes: {},    // id -> 订单状态节点（key 建后不可改）
  notifyTemplates: {},// id -> 通知模板（event + toKeys + channels）
  bills: {},          // id -> 应收应付账单（fxRate/fxDate 生成即锁定）
  invoices: {},       // id -> 发票（billId 关联）
  writeOffs: {},      // id -> 核销单（billId 关联，汇率按 settledAt 重取）
  contracts: {},      // id -> 合同主档（CONTRACT 类审批/单证引用；此前仅存在于运行数据，重置即丢）
  exchangeRates: {},  // id -> 汇率表（同 quote 生效期禁止重叠）
  opLogs: {},         // id -> 操作日志（插入后超 5000 条按 at 升序删最旧）
  // ===== 第二期新增集合（集成适配器 + 往来单位主数据 + 日志）=====
  integrations: {},   // key -> 外部 API 适配器配置（freight_rates / port_box_data ...）
  integrationLogs: {},// id -> 适配器调用日志（超 5000 条按 at 升序删最旧）
  connectorAuths: {}, // id -> 连接器授权（公司隔离；凭证仅服务端可见，读接口只回掩码）
  // ===== MCP 一键授权（OAuth 2.1，2026-12-01）=====
  oauthClients: {}, // clientId -> 动态注册客户端 {clientId, clientName, redirectUris[], createdAt, lastUsedAt}（90 天未用回收）
  oauthCodes: {},   // sha256(code) -> 授权码 {clientId, userId, redirectUri, codeChallenge, scope, resource, expiresAt}（60 秒、一次性）
  oauthTokens: {},  // sha256(token) -> {kind:'access'|'refresh', clientId, userId, scope, createdAt, expiresAt, lastUsedAt}（只存哈希）
  // 连接器 OAuth 过程中的一次性 state（2026-12-01）：必须持久化，否则重启/多实例时回调直接失效
  connectorOAuthStates: {}, // state -> {state, companyId, userId, connectorKey, provider, verifier, redirectUri, createdAt, expiresAt}
  // ===== 第三期新增集合（数据服务与可视化，site-spec-v3-delta 6）=====
  apiKeys: {},      // id -> 对外数据服务 API 密钥（key 明文落盘，列表掩码）
  apiCallLogs: {},  // id -> 开放接口调用日志（超 5000 条按 at 升序删最旧）
  dashCache: {},    // key -> 月度聚合快照（key = 'monthly:YYYY-MM'，最多 36 条）
  documents: {},    // id -> 单证中心主档（docType/refNo/status...）—— P1 单证中心
  // ===== 重构批次（流程节点收编，docs/site-spec-redesign-flow-nav.md）=====
  stepEvents: {},  // id -> 订单流程节点事件（projectId/stepKey/type/payload...）—— 甩柜/变更并入流程节点
  // ===== P2 新增集合（异常理赔 + 海外代理主数据，方案文档 §3 P2）=====
  claims: {},       // id -> 理赔工单主档（claimNo/type/amount/currency/status/settledAt/billId...）
  overseasAgents: {},// id -> 目的港海外代理主数据（agentName/country/port/contact/services/rateCard）
  ports: {},        // id -> 港口主数据（name/code/country/type/note）
  portFlowRules: {},// portCode -> 港口流程规则（内置默认由 port-flow.js 常量提供，本集合只存后台覆盖与自定义记录）
  // ===== P3 新增集合（运输执行：拖车装箱 / 报关 / 仓储，方案文档 §3 P3）=====
  truckingTasks: {},// id -> 拖车任务主档（taskNo/driver/truckNo/pickupFrom/loadedAt/status...）
  customsDecls: {}, // id -> 报关单主档（declNo/hsCode/customsBroker/goodsName/status...）
  warehouses: {},   // id -> 仓库主数据（name/code/city/address/contact/phone/note）——读全员/写管理员
  inventory: {},    // id -> 库存流水（warehouseId/projectId/itemName/direction=IN|OUT/quantity/unit...）——库存=流水聚合
  // ===== P4 新增集合（询价报价 + 主数据深化，方案文档 §3 P4）=====
  inquiries: {},    // id -> 询价单主档（inquiryNo/inquirer/cargoDesc/originPort/destPort/containerType/quantity/validUntil/status/supplierQuotes...）
  carriers: {},     // id -> 船公司主数据（name/code/country/note）——读全员/写管理员，code 唯一
  suppliers: {},    // id -> 供应商主数据（name/category/contact/phone/email/address/remark/enabled）——企业资源·供应商
  // ===== 第五期新增集合（账户体系，site-spec-v5-accounts-delta 1.1）=====
  companies: {},    // id -> {id, name, mainUserId, createdAt, plan, certStatus, uscc,
                    //   isOwner(平台自有公司,免认证免套餐), legacyExempt(存量公司认证宽限), ...}
                    // （一个公司 = 一个主账户 + 若干子账户；一企业唯一性由注册端点 USCC 全局唯一保证）
  smsCodes: {},     // id -> {id, phone, code, purpose:'LOGIN'|'SUB_ACTIVATE', expiresAt, used, tries, lockedUntil, createdAt}
  // ===== P6 新增集合（附件 / 登录日志，site-spec-p6-delta-attachment-log）=====
  attachments: {},  // id -> {id, companyId, refType, refId, fileName, mime, size, storage:'disk', path:'<companyId>/<id>.bin', uploadedBy, createdAt, deleted}（P1-3 起字节落盘，不再存 base64；老记录的 data 字段由启动迁移清除）
  loginLogs: {},    // id -> {id, userId, phone, ip, ua, ok, at}
  // ===== 回收站（2026-10-31）=====
  // id -> {id, type, refId, title, projectId, companyId, deletedBy, deletedByName, deletedAt, children:[{coll,id}]}
  // 删除的退路：软删的实体都还在这儿躺着，恢复时按 children 整批还原。刻意不做定时清空——
  // 回收站自己不能再造一个「删了就没了」的动作。
  trash: {},
  chargeTonRules: {},// id -> {id, name, mode:'MAX'|'W+V'|'CUSTOM', weightRatio, volumeRatio, enabled}（P6 计费吨规则）
  // ===== P6 新增集合（待办 / 审核流，site-spec-p6-delta-todo-approval）=====
  todos: {},        // id -> {id, companyId, ownerId, title, relatedType, relatedId, relatedName, dueDate, done, doneAt, createdAt}
  approvals: {},    // id -> {id, companyId, flowId, type, refType, refId, title, fromStatus, toStatus, applicantId, status:'PENDING'|'APPROVED'|'REJECTED', resultNote, reviewerId, reviewedAt, createdAt}
  approvalFlows: {},// id -> {id, companyId, name, applyTo:'ORDER'|'BILL'|'WRITEOFF'|'CONTRACT'|'CUSTOM', fromStatus, toStatus, enabled}
  // ===== P6 新增集合（单证模板引擎，site-spec-p6-delta-doc-template）=====
  docTemplates: {}, // id -> {id, companyId, name, docType, tplKind, varMap, sheetDef, enabled, builtin}
  // ===== P6 新增集合（页面 / 导航自定义，site-spec-p6-delta-workbench）=====
  userUi: {},       // userId -> {listCols, sort, pageSize, rowColors, navOrder, navHidden}
  // ===== 第十期新增集合（企业认证 / 会员 / 存盘，site-spec-p10-membership §3）=====
  companyCerts: {},   // id -> 企业认证工单（companyId/name/uscc/licenseImage/contactName/contactPhone/contactEmail/status/rejectNote/submittedBy/reviewedBy...）
  storageTopups: {},  // id -> 存盘扩容包订单（companyId/orderNo/bytes/packageId/status/payRef/expiresAt/confirmedBy...）
  // ===== 蓝海落地·单证哈希存证（docs/site-spec-blueocean-selection.md，本期 MVP）=====
  notaryRecords: {},  // id -> 单证哈希存证（companyId/docType/refType/refId/title/hash/algorithm/note/createdBy/createdAt/deleted）
  // ===== 蓝海 B2 · EU ETS 碳费测算（docs/site-spec-blueocean-ets.md）=====
  carbonFactors: {},     // id -> 排放因子（公司覆盖记录；laneKey × containerType → factor；内置默认由 carbon.js 常量提供，不落库）
  carbonQuotaPrices: {}, // id -> CBAM/ETS 配额价（€/吨，版本化；companyId 隔离；内置默认由 carbon.js 常量提供）
  // ===== 蓝海 B3 · 制裁/实体名单筛查（docs/site-spec-blueocean-sanctions.md，P1 候选）=====
  sanctionLists: {},     // id -> 名单版本（source/version/entryCount/fileHash/importedBy/importedAt）
  sanctionEntries: {},   // id -> 名单条目（listId/source/refNo/entityType/primaryName/aliases/nameNorm/aliasNorms/country/program/address/listedOn/extra）
  sanctionHits: {},      // id -> 命中留痕（companyId/subjectType/subjectId/subjectName/matchedEntryId/listId/listVersion/matchType/score/status/handledBy/handledAt/handleNote/screenedBy/screenedAt）
  sanctionPull: { enabled: false, urls: {} }, // D2：在线拉取配置（默认关；管理员手动触发，无后台定时任务）
  // ===== Agent 时代 · L3 结构化询价协议（docs/agent-era-blueprint.md §3.4.2）=====
  rfqs: {},       // id -> 询价单主档（rfqNo/companyId/航线/箱型/货重/时效/贸易条款/保舱/状态/截止）
  rfqBids: {},    // id -> 回标（rfqId/companyId/vendorName/报价条目/时效/保舱/xray 快照/状态）
  // ===== Agent 时代 · 第二期「C 类能力数字化」（docs/agent-era-blueprint-2.md）=====
  // 战略依据：调研认定 A 类（纯数据）信息差会被通用 agent 瞬间抹平，
  // 真正打不掉的是 C 类（物理/关系型）——本地实时情报、应急救急、旺季插队权。
  // 本期把这三样从「人脉与微信」变成「结构化数据流 + 可报价服务项」。
  pulseReports: {},   // id -> 港口本地实时情报上报（type/place/value/severity/reporter/expireAt/状态）
  pulseVotes: {},     // id -> 情报确认/反驳票（reportId/voterId/vote:'CONFIRM'|'DISPUTE'/at）
  pulseSubs: {},      // id -> 情报订阅（userId/companyId/type/place/channel/enabled）
  sosTickets: {},     // id -> 救急工单（sosNo/type/projectId/place/needBy/status/计时/SLA/留痕）
  sosOffers: {},      // id -> 救急派单响应（ticketId/providerId/etaMin/quote/status/ackedAt）
  capacitySlots: {},  // id -> 车队档期（providerId/date/slots/containerTypes/area/price/status）
  capacityDemands: {},// id -> 用车需求（货代发布，车队抢单）（companyId/date/needSlots/area/status）
  // ===== 第二期 · 可信层加固 =====
  docFacts: {},       // id -> 单据结构化字段快照（orderRef/docType/fields...）—— 单单一致校验的输入源
  crossdocRuns: {},   // id -> 单单一致校验留痕（orderRef/issues[]/passed/hash/at）
  chainLinks: {},     // id -> 执行链环节（orderRef/role/providerId/providerName/certified/startedAt/doneAt/evidence）
  creditProfiles: {}, // id -> 客户信用档案（companyId/customerKey/limit/used/termDays/grade/blacklist）
  creditSettings: {}, // companyId -> 垫资风控设置（workingCapital/maxAdvanceRatio/currency/updatedAt）
  // ===== 第二期 · 商业化（白牌多租户 + 同行分销）=====
  tenantBrands: {},   // companyId -> 品牌配置（brandName/logoUrl/primaryColor/slug/customDomain/footer/enabled）
  resellers: {},      // id -> 分销商（resellerCompanyId/code/name/shareRate/status/createdAt）
  resellerDeals: {},  // id -> 分销成交（resellerId/tenantCompanyId/plan/amount/period/status）
  // ===== 第四期「目的港这一半 + 契约化那一步」（docs/agent-era-blueprint-4.md）=====
  // 目的港实际发生费用台账：只有记下真实发生额，区间基准才有复利（每记一票多一个样本）
  destActuals: {},     // id -> 目的港实际费用（companyId/destPort/containerType/total/ddDays/ddAmount）
  // 承诺档案：承诺是可契约化的质量信号，签发即签名，事后只能追加结果不能改内容
  promises: {},        // id -> 承诺（promiseNo/companyId/type/subject/terms/issuerName/signature/status/issuedAt）
  promiseResults: {},  // id -> 承诺结果留痕（promiseId/result:'KEPT'|'BROKEN'/amount/evidence/at/note）
  // ===== 第五期「海外代理网络」（docs/agent-era-blueprint-5.md）=====
  // 海外代理档案：全网唯一空白环节。档案里的目的港费率由登记方自报，
  // 但必须与 dest.js 的市场区间对照——偏离过大标 REVIEW，这让第四期的区间产生复利。
  agentProfiles: {},   // id -> 代理档案（companyId/name/country/ports/services/licenses/rateQuote/contact/status）
  // 合作留痕：唯一能产生 C 类关系资产的動作。要求提单号，且**不能自评**同一票只能记一次。
  agentDeals: {},      // id -> 合作留痕（agentId/partnerCompanyId/blNo/destPort/releaseDays/docsFirstPass/feeMatchedQuote/dispute/at）
  // ===== 第八期「同行甩货板 + Agent 委托授权」（docs/agent-era-blueprint-8.md）=====
  // 战略依据：货主公开招标压价在国内已被证伪三轮（舱位宝/一海通/锦程早期），
  // 同行甩货是唯一被验证付费的撮合形态（JCtrans $2,500–5,000/年）；
  // 而 agent 要真正替货主下单，缺的不是协议而是"委托授权"（KYA/APASS/AP2 正在补的那一层）。
  peerLoads: {},       // id -> 同行甩货挂牌（loadNo/kind/companyId/航线/箱型/价格/返点/contact[私密]/status/expiresAt）
  peerClaims: {},      // id -> 接单申请（loadId/companyId/quote/rebateRate/status）
  peerDeals: {},       // id -> 甩货合作留痕（publisherCompanyId/takerCompanyId/rebateRate/blNo/status）—— PeerTrust 唯一样本源
  debtAlerts: {},      // id -> 同行欠款/违约预警（reporterCompanyId[永久保密]/normKey/subjectType/amountBand/evidence/status）
  agentMandates: {},   // id -> 货主签发给 AI 助理的委托授权（principalCompanyId/agentId/scopes/限额/航线白名单/有效期/签名/revokedAt）
  mandateEvents: {},   // id -> 授权使用留痕（mandateId/action/资源/结果/at）—— 授权可被审计是它可信的前提
  // ===== 第八期 · 需求路由与现场收件 =====
  demands: {},         // id -> 货主需求（demandNo/shipperId/航线/箱型/货类/贸易条款/状态/联系方式[定标前隐藏]）
  demandInvites: {},   // id -> 定向邀请（demandId/companyId/匹配理由/匹配分/状态）—— 按专精匹配，不做公开广播
  demandBids: {},      // id -> 回标（demandId/companyId/报价条目/xray/专精格/状态）
  fieldCodes: {},      // code -> 现场收件码（refType:TRUCK|CUSTOMS/refId/companyId/expiresAt/revoked）—— 免登录访问凭据
  fieldEvents: {},     // id -> 现场回传流水（code/refType/refId/type/payload/at）—— 执行链实时产生数据的来源
  // ===== 第十九轮 · 公开企业名录（对外留资已于 2026-11-26 下线）=====
  // 注意：历史 data.json 里可能仍有 leads / leadEvents 两个集合，代码不再写入它们；
  // 仅为兼容历史统计读取保留缺省缺失（Object.assign 不会删已有数据），新库不再初始化空集合。
  // ===== P0 Agent 地基 · 对内执行侧 =====
  agentJobs: {},       // id -> Agent 任务（状态机主体）
  agentRuns: {},       // id -> 每次执行/状态变更记录
  agentWorkers: {},    // workerId -> 心跳与租约
  agentAudit: {},      // id -> 审计流水（谁在何时把任务改成什么状态）
  agentActions: {},    // jobId -> 对外动作台账（独立执行器在人工审批 APPROVED 后登记，P0 执行器链路）
  // ===== 2026-11-30 客户开发 + DeepSeek 积分计费 =====
  aiCreditAccounts: {},  // companyId -> {companyId, balance, granted, purchased, used, reserved, updatedAt}
  aiCreditLedger: {},    // id -> {id, companyId, userId, delta, reason, at, detail}（积分流水，滚动裁剪）
  aiUsage: {},           // id -> {id, companyId, userId, jobId, purpose, model, peak, tokens..., costYuan, credits, at}
  aiCreditPacks: {},     // id -> 积分包订单（复用 paymentOrders 状态机 PENDING_PAY/PAID/EXPIRED）
  prospectCampaigns: {}, // id -> 客户开发活动（companyId/ownerId/persona/platforms/creditBudget/status...）
  prospectLeads: {},     // id -> 线索（companyId/campaignId/platform/externalId/score/status/evidence...）
  prospectTemplates: {}, // id -> 话术模板（companyId/lang/body/variables）
  socialConnectors: {},  // id -> 社媒授权（companyId/platform/tokenRef/scope；tokenRef 不存明文）
  // ===== 2026-12-01 需求雷达（半自动客户开发；抓取动作发生在用户自己已登录的浏览器里）=====
  radarTokens: {},      // userId -> {userId, companyId, token, createdAt, rotatedAt}（独立存放，绝不下发 /api/auth/me）
  radarCaptures: {},    // id -> {id, companyId, userId, text, at, title, used}（按公司+用户隔离，7 天/每人 20 条裁剪）
  // ===== 2026-12-02 数字员工 P0 · 今日作战清单（deliverables/数字员工自动化方案.md §5.2③）=====
  // 键 "{companyId}|{YYYY-MM-DD}" → {companyId,date,profile,cards,generatedAt,source,createdAt}
  // 命中即返回快照（幂等），未命中由定时任务或 GET 端点懒生成；只存摘要卡，不存整页抓取文本。
  radarDailyBriefs: {},
  // ===== 2026-12-10 数字员工真实产出台账 =====
  // 每条记录都是「真实发生」的成果，不再 DEMO 空跑：
  //   agentOutcomes[id] = {id, companyId, kind:'lead'|'reply'|'inquiry'|'alert'|'task',
  //     title, detail, source, sourceUrl, status:'NEW'|'REPLIED'|'NEEDS_HUMAN'|'DONE',
  //     createdAt, updatedAt, handledBy, handledAt}
  agentOutcomes: {},
  // 社媒情报采集游标：platform -> {lastId, lastAt}（避免重复抓同一条）
  intelCursors: {},
};

// 加载数据：主文件损坏时从 .bak 恢复，再不行才空库（空库会触发 seedAdmin 等种子逻辑，必须兜底）
function loadData() {
  cleanupStaleTmp();
  if (fs.existsSync(FILE)) {
    try {
      return { ok: true, loaded: JSON.parse(fs.readFileSync(FILE, 'utf8')) };
    } catch (e) {
      console.error('[store] 读取 data.json 失败，尝试从备份恢复:', e.message);
      if (fs.existsSync(FILE + '.bak')) {
        try {
          // 用原始字符串而不是重新 stringify：保留备份里的字节与字段顺序，避免恢复过程再引入漂移。
          const raw = fs.readFileSync(FILE + '.bak', 'utf8');
          const loaded = JSON.parse(raw);
          // 关键修复：旧实现只把 loaded 返回给内存，主文件仍是坏的；下一次 persist() 会把
          // 坏主文件 copy 到 .bak，把最后一个恢复点反毁掉。这里立刻用原子写重建主文件 + 备份，
          // 切断这条链。只调用 atomicWrite，不调用 persist()，杜绝加载阶段递归落盘/递归回滚。
          try {
            atomicWrite(FILE, raw);
            atomicWrite(FILE + '.bak', raw);
            console.error('[store] 【重要】已从 data.json.bak 恢复，并回写主文件 + 重建备份（请排查主文件损坏原因）');
          } catch (we) {
            // 回写失败：内存中仍是恢复出来的好数据，但要明确告警——下次写盘仍需重做这一步。
            console.error('[store] 【严重】备份已读出但回写主文件/备份失败，内存按恢复数据运行，风险未消除:', we.message);
          }
          return { ok: true, loaded };
        } catch (e2) {
          console.error('[store] 备份文件同样损坏:', e2.message);
        }
      }
    }
  }
  return { ok: false, loaded: null };
}

const _loaded = loadData();
if (_loaded.ok) {
  data = Object.assign(data, _loaded.loaded);
} else {
  console.error('[store] 无可用数据文件，使用空库');
}

// P1-5：最近一次「成功落盘」的 JSON 快照（保存为字符串，不保存对象 —— 避免与 data 共享嵌套对象引用，
// 否则原地恢复后二者指向同一批子对象，后续正常写入会悄悄污染回滚基线）。
// 初始化为启动加载态；每次 persist 仅在 renameSync 成功后更新。失败时用它原地恢复 data。
let lastGoodJson = JSON.stringify(data);

// === 字段加法迁移（site-spec-flow-nav-v2 §5.2 / §9.0）===
// 仅做加法：给既有 shipment 补 closingTime/containerQty、给 document 补 submittedTo/submittedAt；
// 缺则补 null，不删不改既有字段（满足「data.json 既有结构不动，仅通过 store.js 做字段加法」硬约束）。
// 新建记录在各自路由创建处也带这些字段（见 routes-documents.js / routes-inquiry.js）。
function ensureFieldDefaults() {
  let changed = false;
  Object.values(data.shipments || {}).forEach(s => {
    if (!('closingTime' in s)) { s.closingTime = null; changed = true; }
    if (!('containerQty' in s)) { s.containerQty = null; changed = true; }
  });
  Object.values(data.documents || {}).forEach(d => {
    if (!('submittedTo' in d)) { d.submittedTo = null; changed = true; }
    if (!('submittedAt' in d)) { d.submittedAt = null; changed = true; }
    // 单据角色化（site-spec-doc-ownership §4）：缺则补默认值，不删不改既有字段。
    if (!('producerRole' in d)) { d.producerRole = 'FORWARDER'; changed = true; }
    if (!('producerRef' in d)) { d.producerRef = null; changed = true; }
    if (!('visibleToRoles' in d)) { d.visibleToRoles = []; changed = true; }
  });
  // attachments 补 docId/producerRole（冗余便于按角色过滤），refType/refId/path 语义不变。
  Object.values(data.attachments || {}).forEach(a => {
    if (!('docId' in a)) { a.docId = null; changed = true; }
    if (!('producerRole' in a)) { a.producerRole = null; changed = true; }
  });
  return changed;
}
if (ensureFieldDefaults()) {
  try { persist(); console.error('[store] 已补齐 closingTime/containerQty/submittedTo/submittedAt/单据角色字段默认值'); }
  catch (e) { console.error('[store] 字段迁移持久化失败:', e.message); }
}

// === 多方协同字段加法迁移（角色泳道）===
// 仅做加法：给 steps 补 ownerType/ownerRef/lane/requiredFields/requiredAttachments/completionCondition/
// visibleTo/approvalFor；给 projects 补 participants[]/lanes。缺则补 null/[]，不删不改既有字段。
function ensureMultiroleDefaults() {
  let changed = false;
  Object.values(data.steps || {}).forEach(s => {
    if (!('ownerType' in s)) { s.ownerType = null; changed = true; }
    if (!('ownerRef' in s)) { s.ownerRef = null; changed = true; }
    if (!('lane' in s)) { s.lane = null; changed = true; }
    if (!('requiredFields' in s)) { s.requiredFields = null; changed = true; }
    if (!('requiredAttachments' in s)) { s.requiredAttachments = null; changed = true; }
    if (!('completionCondition' in s)) { s.completionCondition = null; changed = true; }
    if (!('visibleTo' in s)) { s.visibleTo = null; changed = true; }
    if (!('approvalFor' in s)) { s.approvalFor = null; changed = true; }
    if (!('fieldsJson' in s)) { s.fieldsJson = '{}'; changed = true; }
    if (!('attachmentsJson' in s)) { s.attachmentsJson = '[]'; changed = true; }
  });
  Object.values(data.projects || {}).forEach(p => {
    if (!('participants' in p)) { p.participants = []; changed = true; }
    if (!('lanes' in p)) { p.lanes = null; changed = true; }
  });
  if (!data.laneSteps) { data.laneSteps = {}; changed = true; }
  // §1 加法迁移：为泳道步骤补齐多方协同/审批/共享字段（缺则补，不删不改既有字段）。
  // 与上方 steps/projects 同一 changed/persist 模式；不触碰主轴 data.steps 的 10/13 步契约。
  const LANE_DEFAULTS = {
    applicantId: '', reviewerId: '', submittedAt: 0, reviewedAt: 0,
    visibleToRoles: null, sharedFields: null, approvalFields: null, approvalAttachments: null
  };
  Object.values(data.laneSteps).forEach(ls => {
    if (!ls || typeof ls !== 'object') return;
    Object.keys(LANE_DEFAULTS).forEach(k => {
      if (!(k in ls)) { ls[k] = LANE_DEFAULTS[k]; changed = true; }
    });
  });
  return changed;
}
if (ensureMultiroleDefaults()) {
  try { persist(); console.error('[store] 已补齐多方协同字段默认值（steps/projects）'); }
  catch (e) { console.error('[store] 多方字段迁移持久化失败:', e.message); }
}

// === AQ-1：门户附件 companyId 历史误写修复（一次性、幂等）===
// 门户旧实现把 companyId 写成 projectId，后台按公司ID过滤 → 货代看不到客户上传的单据。
// 判据收窄：只有 companyId 恰好命中某个 projectId 才算误写（不碰正常公司ID）。
// 以附件自身 projectId（缺省退回误写的那个项目）取 owner 的公司ID；owner 缺失则不动，
// 下次启动仍会重试，但一旦修正成功 companyId 不再是 projectId，重复启动不会二次改写。
function ensurePortalAttachmentCompanyId() {
  let changed = false;
  const projects = data.projects || {};
  const users = data.users || {};
  Object.values(data.attachments || {}).forEach(a => {
    if (!a || typeof a !== 'object' || !a.companyId || !projects[a.companyId]) return;
    const wrongProject = projects[a.companyId];
    const p = (a.projectId && projects[a.projectId]) || wrongProject;
    const owner = p && users[p.ownerId];
    const cid = owner && owner.companyId;
    if (typeof cid === 'string' && cid && cid !== a.companyId) {
      a.companyId = cid;
      changed = true;
    }
  });
  return changed;
}
if (ensurePortalAttachmentCompanyId()) {
  try { persist(); console.error('[store] 已修正历史门户附件的 companyId（项目ID → owner 公司ID）'); }
  catch (e) { console.error('[store] 门户附件 companyId 迁移持久化失败:', e.message); }
}

// 持久化：原子写（pid 唯一 tmp + fsync + rename）+ 原子备份（.bak = 最近一次成功落盘内容）。
// 直接 writeFileSync 目标文件时，写一半进程被杀 = 文件截断 = 全库报废；
// rename 是原子操作，最坏情况是丢本次写入，历史数据始终完整。
// 保持同步语义：numbering.js 依赖「先落库后返回」（崩溃最多少号，不重号），不可防抖/异步化。
function persist() {
  // P1-5：调用方普遍「先改内存 data，再 persist()」。任一步写盘失败时必须把内存回滚到
  // **上一次成功落盘的状态**（不是本次 persist 入口那刻的脏内存 —— 那一刻脏变更已发生）。
  // 目标：「返回 500 = 这次变更完全没发生」，杜绝后续请求消费到失败写入的脏数据。
  // 所有模块 require 时持有同一个 data 对象引用，故只能**原地恢复**，绝不能替换 data 引用。
  try {
    const serialized = JSON.stringify(data);   // 每次 persist 仅一次 stringify（写盘内容 + 成功后新基线）
    // 主文件：pid 唯一 tmp + fsync + rename，原子替换。
    atomicWrite(FILE, serialized);
    // 备份：只在主文件 rename 成功后触发，且直接用刚写好的 serialized（已知合法内容）走同一套
    // tmp + fsync + rename。旧实现 copyFileSync(旧主文件 → .bak) 非原子，中途被 kill 会截断 .bak
    // 且无人知晓。备份失败不影响本次主写入成功，只告警——绝不能把已落盘的数据回滚掉。
    try {
      atomicWrite(FILE + '.bak', serialized);
    } catch (e) {
      console.error('[store] 备份写入失败（主文件已成功落盘，本次数据未丢）:', e.message);
    }
    lastGoodJson = serialized;                 // 只有主文件 renameSync 成功才算成功，才推进回滚基线
  } catch (e) {
    // 原地回滚到上一次成功落盘的快照：逐键删除后 Object.assign 回填，保持 data 引用不变。
    // 每次失败都重新 parse 字符串，得到全新深拷贝，杜绝与基线共享嵌套对象。
    try {
      const snapshot = JSON.parse(lastGoodJson);
      Object.keys(data).forEach(k => { delete data[k]; });
      Object.assign(data, snapshot);
    } catch (e2) {
      console.error('[store] 内存回滚失败:', (e2 && e2.message) || e2);
    }
    // 不再静默成功：持久化失败必须抛错，让路由的 try/catch 返回 500，
    // 否则调用方会按「保存成功」继续（返回 200 + 数据），造成"假写"。
    try {
      [FILE + '.tmp', FILE + '.tmp.' + process.pid].forEach(p => { if (fs.existsSync(p)) fs.unlinkSync(p); });
    } catch (e2) { /* 清理临时文件失败可忽略 */ }
    const err = new Error('持久化失败: ' + (e && e.message ? e.message : e));
    err.code = 'persist_failed';
    err.status = 500;
    throw err;
  }
}

function newId(prefix) {
  return prefix + '_' + crypto.randomUUID().slice(0, 8) + Math.floor(Math.random() * 1e4).toString(36);
}

// ===== 分享码 / 免登令牌：全系统唯一权威实现 =====
// 为什么集中到这里：门户分享码 /p/:code 是**免登录**入口，一条码就是全部鉴权——
// 拿到码就能读到项目名、客户名、货物信息与该票的全部报价金额。
// 此前三处各自用 Math.random() 生成 6 位 base36（约 31 bits）且**非加密安全**：
//   · Math.random() 是 V8 的 xorshift128+，不是 CSPRNG。攻击者只要自己建几个询价、
//     收集自己拿到的码，就能恢复 PRNG 内部状态并预测出**别人**后续生成的码，
//     从而绕过门户的 IP 限流（限流只挡暴力枚举，挡不住状态恢复）。
//   · 而同一个项目里的司机端令牌（routes-fieldops）早就用了 10 位 crypto.randomInt。
//     两边标准不一致——不是"大家都这么写"，只是先写的那一处没跟上。
// 现在统一为同一套：10 位 × crypto.randomInt，字符集剔除易混淆的 I/L/O/0/1。
// 顺带对"小白好用"也更好：分享码经常要念给客户听、手抄给客户，去掉易混字符能少听错。
const SHARE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 个字符：无 I/L/O/0/1
const SHARE_CODE_LEN = 10;                                // 10 位 → 约 49.5 bits 熵
function genShareCode() {
  let out = '';
  for (let i = 0; i < SHARE_CODE_LEN; i++) out += SHARE_ALPHABET[crypto.randomInt(SHARE_ALPHABET.length)];
  return out;
}
// 兼容：历史上生成的 6 位 / 8 位旧码必须继续可用（查找是按值全等匹配，不校验长度），
// 所以这里只改"以后生成什么"，不做存量迁移、也不做长度校验。

// ③ 供应商主数据 / 费用字典 共享受控枚举（纯常量，零依赖）
const CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'GBP', 'JPY']; // 结算币种白名单：suppliers.settlementCurrency / priceRules.currency
const SETTLEMENT_CYCLES = ['TICKET', 'MONTHLY', 'QUARTERLY'];  // 结算周期：票结 / 月结 / 季结

module.exports = { data, persist, newId, acquireSingleInstanceLock, cleanupStaleTmp, CURRENCIES, SETTLEMENT_CYCLES, SHARE_ALPHABET, SHARE_CODE_LEN, genShareCode, isShareCodeLive };

// 分享码存活判定（2026-12-15）：旧 projects 无 shareCodeExpiresAt/revoked 字段 → 永不过期兼容；
// 新项目写 shareCodeExpiresAt（默认 90 天）、已吊销写 shareCodeRevokedAt=1 立即失效。
// 三个核验点（portal findProjectByCode / multirole / 订单加入）共用本函数，避免口径漂移。
function isShareCodeLive(p) {
  if (!p || p.deleted) return false;
  if (p.shareCodeRevokedAt) return false;
  if (p.shareCodeExpiresAt && p.shareCodeExpiresAt < Date.now()) return false;
  return true;
}
