'use strict';
// ==========================================================================
// 第六期 · 订舱履约异常与变更 · 路由
// --------------------------------------------------------------------------
// 全部免登录。理由与 dest.js / release.js 相同：这是站在托运人一边的事实，
// 设门等于让它不存在。它不读库、无状态，输入全靠传入。
//
// 对外页 /disruption 是服务端渲染的：AI 爬虫不执行 JS，纯前端页对 agent 等于不存在。
//
// 注意（第四期踩过的坑，别再犯）：
//   shell(req, options) 返回 HTML 字符串、不发送响应。
//   必须 res.type('html').send(getShell()(req, {...}))，写成 shell(req, res, {...}) 会让请求永远挂起且不报错。
// ==========================================================================
const disruption = require('./disruption');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ==========================================================================
// 对外公开页 /disruption
// ==========================================================================
let shell = null, escapeHtml = null;
function getShell() {
  if (shell) return shell;
  const pub = require('./routes-publictools');
  shell = pub.shell; escapeHtml = pub.escapeHtml;
  return shell;
}
function esc(s) { getShell(); return escapeHtml(s); }

// 短参数名 → 引擎内部字段名（与 dest.js / release.js 同一套路，避免 GET 静默丢参）
function fromQuery(q) {
  const o = Object.assign({}, q || {});
  if (o.cleared !== undefined) o.customsCleared = (o.cleared === '1' || o.cleared === 'true');
  if (o.dg !== undefined) o.isDG = (o.dg === '1' || o.dg === 'true');
  if (o.gated !== undefined) o.gated = (o.gated === '1' || o.gated === 'true');
  if (o.departed !== undefined) o.vesselDeparted = (o.departed === '1' || o.departed === 'true');
  if (o.hours !== undefined && o.hours !== '') o.hoursToEtd = Number(o.hours);
  if (o.rel && !o.contractRelation) o.contractRelation = o.rel;
  if (o.freight !== undefined && o.freight !== '') o.freightUsd = Number(o.freight);
  if (o.docs !== undefined) o.docsReady = (o.docs === '1' || o.docs === 'true');
  if (o.gate && !o.gateInPlan) o.gateInPlan = o.gate;
  if (o.rate && !o.rateType) o.rateType = o.rate;
  if (typeof o.changes === 'string') o.changes = o.changes.split(',').filter(Boolean);
  return o;
}

const LIABLE_PILL = { CARRIER: 'pill-g', SHIPPER: 'pill-r', NONE: 'pill-w' };
const LIABLE_TEXT = { CARRIER: '船公司', SHIPPER: '托运人一方', NONE: '法定免责' };
const RISK_PILL = { HIGH: 'pill-r', MEDIUM: 'pill-w', LOW: 'pill-g' };
const RISK_TEXT = { HIGH: '高', MEDIUM: '中', LOW: '低' };

function pageDisruption(req, res) {
  getShell();
  const q = req.query || {};
  const tab = ['roll', 'cost', 'risk', 'claim'].indexOf(q.tab) >= 0 ? q.tab : 'roll';
  let box = '';

  if (tab === 'roll' && q.cause) {
    try {
      const r = disruption.rollCheck(fromQuery(q));
      const remTrs = r.remedies.map(x => `<tr>
<td><span class="pill ${x.feasible ? (x.id === r.recommended.id ? 'pill-g' : 'pill-n') : 'pill-w'}">${x.feasible ? (x.id === r.recommended.id ? '建议' : '可行') : '不可行'}</span></td>
<td><b>${esc(x.name)}</b><br><span class="muted" style="font-size:12px">${esc(x.why)}</span></td>
<td style="font-size:13px">${esc(x.cost)}</td>
<td style="font-size:13px">${x.blockedBy.length ? x.blockedBy.map(b => '· ' + esc(b)).join('<br>') : esc(x.note)}</td></tr>`).join('');
      const claimTrs = r.claim.claimable.length
        ? r.claim.claimable.map(c => `<tr><td><b>${esc(c.item)}</b></td><td style="font-size:13px">${esc(c.ask)}</td>
<td><span class="pill ${c.strength.indexOf('强') === 0 ? 'pill-g' : 'pill-w'}">${esc(c.strength)}</span></td></tr>`).join('')
        : '<tr><td colspan="3" class="muted">本情形下无可主张的赔偿项，唯一可做的是尽早改配、压缩滞留时长。</td></tr>';
      box = `<div class="note ${r.liable === 'CARRIER' ? 'ok' : 'warn'}"><b>${esc(r.summary)}</b><br>
责任方：<span class="pill ${LIABLE_PILL[r.liable]}">${esc(LIABLE_TEXT[r.liable])}</span> ·
原因：${esc(r.cause.name)}</div>
<h2>立刻做这三件</h2><div class="note">${r.urgentFirst.map(x => '· ' + esc(x)).join('<br>')}</div>
<h2>补救路径（排序即推荐顺序）</h2>
<table><thead><tr><th>状态</th><th>路径</th><th>成本</th><th>说明 / 为什么不可行</th></tr></thead><tbody>${remTrs}</tbody></table>
<h2>能主张什么</h2>
<table><thead><tr><th>项目</th><th>主张</th><th>力度</th></tr></thead><tbody>${claimTrs}</tbody></table>
<h2>不能主张什么</h2><div class="note warn">${r.claim.neverPayable.map(c => '· <b>' + esc(c.item) + '</b>：' + esc(c.why)).join('<br>')}</div>
<div class="note">${esc(r.claim.commonOutcome)}</div>
${r.contractRelation ? `<h2>找谁索赔</h2><div class="note"><b>${esc(r.contractRelation.name)}</b><br>${esc(r.contractRelation.path)}<br><b>${esc(r.contractRelation.conclusion)}</b><br>${esc(r.contractRelation.leverage)}</div>` : ''}
${r.deadlineNote ? `<div class="note warn"><b>关于「明确约定的期限」</b><br>${esc(r.deadlineNote)}</div>` : ''}
<h2>时效：错过就归零</h2>
<div class="note warn"><b>一年</b>，${esc(r.limitation.from)}。${esc(r.limitation.article)}。追偿请求权只有 90 日。</div>
<h2>留证清单</h2><div class="note">${r.evidence.map(e => '· <b>' + esc(e.item) + '</b>：' + esc(e.why)).join('<br>')}</div>`;
    } catch (e) {
      box = `<div class="note warn">${esc((e && e.code) || 'error')}：请检查甩柜原因是否填写正确。</div>`;
    }
  }

  if (tab === 'cost' && q.stage) {
    try {
      const c = disruption.changeCost(fromQuery(q));
      const trs = c.items.map(i => `<tr><td><b>${esc(i.name)}</b></td><td>${esc(i.unit)}</td>
<td>${i.low === i.high ? esc(String(i.low)) : esc(i.low + '–' + i.high)}</td>
<td style="font-size:13px">${esc(i.note)}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">未识别到有效的变更项。</td></tr>';
      box = `<div class="note warn"><b>${esc(c.summary)}</b><br>${esc(c.stage.name)}：${esc(c.stage.note)}</div>
<table><thead><tr><th>变更项</th><th>计价</th><th>金额</th><th>说明</th></tr></thead><tbody>${trs}</tbody></table>
${c.crossCurrencyNote ? `<div class="note warn">${esc(c.crossCurrencyNote)}</div>` : ''}
${c.seasonEstimate ? `<h2>另一口径：按运费比例</h2><div class="note">${esc(c.seasonEstimate.season)}：USD ${c.seasonEstimate.low}–${c.seasonEstimate.high}/${esc(c.seasonEstimate.unit.split('/')[1])}<br><span class="muted" style="font-size:12px">${esc(c.seasonEstimate.note)}</span></div>` : ''}
<h2>可核对的锚点：${esc(c.reference.name)}</h2>
<table><thead><tr><th>费用项</th><th>公示价</th></tr></thead><tbody>
${c.reference.items.map(i => `<tr><td>${esc(i.name)}</td><td>${esc(i.amount)}</td></tr>`).join('')}
</tbody></table>
<div class="note muted">${esc(c.reference.note)}</div>`;
    } catch (e) {
      box = `<div class="note warn">${esc((e && e.code) || 'error')}：请检查操作节点与变更项。</div>`;
    }
  }

  if (tab === 'risk') {
    try {
      const k = disruption.rollRisk(fromQuery(q));
      const trs = k.triggers.length
        ? k.triggers.map(t => `<tr><td><b>${esc(t.name)}</b></td><td>${t.weight}</td>
<td style="font-size:13px">${esc(t.mitigation)}</td></tr>`).join('')
        : '<tr><td colspan="3" class="muted">当前条件下未触发风险因子。</td></tr>';
      box = `<div class="note ${k.level === 'HIGH' ? 'warn' : 'ok'}"><b>${esc(k.summary)}</b><br>${esc(k.note)}</div>
<table><thead><tr><th>触发因子</th><th>权重</th><th>现在还能做什么</th></tr></thead><tbody>${trs}</tbody></table>
<h2>被甩的优先顺序</h2>
<table><thead><tr><th>因子</th><th>说明</th></tr></thead><tbody>
${k.priority.map(p => `<tr><td><b>${esc(p.factor)}</b></td><td style="font-size:13px">${esc(p.note)}</td></tr>`).join('')}
</tbody></table>`;
    } catch (e) {
      box = `<div class="note warn">${esc((e && e.code) || 'error')}</div>`;
    }
  }

  const causeOpts = Object.keys(disruption.ROLL_CAUSES)
    .map(k => `<option value="${k}"${q.cause === k ? ' selected' : ''}>${esc(disruption.ROLL_CAUSES[k].name)}（${esc(LIABLE_TEXT[disruption.ROLL_CAUSES[k].liable])}）</option>`).join('');
  const relOpts = Object.keys(disruption.CONTRACT_RELATIONS)
    .map(k => `<option value="${k}"${q.rel === k ? ' selected' : ''}>${esc(disruption.CONTRACT_RELATIONS[k].name)}</option>`).join('');
  const stageOpts = Object.keys(disruption.CHANGE_STAGES)
    .map(k => `<option value="${k}"${q.stage === k ? ' selected' : ''}>${esc(disruption.CHANGE_STAGES[k].name)}</option>`).join('');
  const changeBoxes = Object.keys(disruption.CHANGE_ITEMS)
    .map(k => `<label style="display:block;font-size:13px"><input type="checkbox" name="changes" value="${k}"${(q.changes || '').indexOf(k) >= 0 ? ' checked' : ''}> ${esc(disruption.CHANGE_ITEMS[k].name)}</label>`).join('');

  const causeTrs = Object.keys(disruption.ROLL_CAUSES).map(k => {
    const c = disruption.ROLL_CAUSES[k];
    return `<tr><td><b>${esc(c.name)}</b></td>
<td><span class="pill ${LIABLE_PILL[c.liable]}">${esc(LIABLE_TEXT[c.liable])}</span></td>
<td style="font-size:13px">${esc(c.why)}</td><td style="font-size:13px">${esc(c.action)}</td></tr>`;
  }).join('');

  const remTrs = disruption.REMEDIES.map(r => `<tr><td>${r.rank}</td><td><b>${esc(r.name)}</b></td>
<td><span class="pill ${r.costLevel === 'HIGH' ? 'pill-r' : 'pill-g'}">${r.costLevel === 'HIGH' ? '高' : '低'}</span></td>
<td style="font-size:13px">${esc(r.why)}</td><td style="font-size:13px">${esc(r.cost)}</td></tr>`).join('');

  const lawTrs = disruption.LAW_POINTS.map(p => `<tr><td><b>${esc(p.article)}</b></td>
<td style="font-size:13px">${esc(p.claim)}</td><td style="font-size:13px">${esc(p.action)}</td></tr>`).join('');

  const factTrs = disruption.DISRUPTION_FACTS.map(f => `<tr>
<td style="width:52%">${esc(f.claim)}</td><td class="muted" style="font-size:12px">${esc(f.source)}</td>
<td class="muted" style="font-size:12px">${esc(f.topic)}</td></tr>`).join('');

  const TABS = [['roll', '甩柜定责'], ['cost', '变更费用'], ['risk', '风险自评'], ['claim', '索赔与时效']];
  const tabBar = `<div style="margin:12px 0">${TABS.map(t =>
    `<a href="/disruption?tab=${t[0]}" class="btn${tab === t[0] ? '' : ' ghost'}" style="margin-right:6px">${esc(t[1])}</a>`).join('')}</div>`;

  let form = '';
  if (tab === 'roll') {
    form = `<form method="get" action="/disruption" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;align-items:end;margin:14px 0">
<input type="hidden" name="tab" value="roll">
<div style="grid-column:1/-1">甩柜原因<br><select name="cause">${causeOpts}</select></div>
<div style="font-size:13px"><label><input type="checkbox" name="gated" value="1"${q.gated === '1' ? ' checked' : ''}> 已进港</label></div>
<div style="font-size:13px"><label><input type="checkbox" name="cleared" value="1"${q.cleared === '1' ? ' checked' : ''}> 已报关放行</label></div>
<div style="font-size:13px"><label><input type="checkbox" name="dg" value="1"${q.dg === '1' ? ' checked' : ''}> 危险品</label></div>
<div style="font-size:13px"><label><input type="checkbox" name="departed" value="1"${q.departed === '1' ? ' checked' : ''}> 船已离港</label></div>
<div>距开船小时数<br><input name="hours" value="${esc(q.hours || '')}" placeholder="如 5"></div>
<div style="grid-column:1/-1">订舱路径<br><select name="rel">${relOpts}</select></div>
<div><button class="btn" type="submit">判定</button></div>
</form>`;
  } else if (tab === 'cost') {
    form = `<form method="get" action="/disruption" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;align-items:end;margin:14px 0">
<input type="hidden" name="tab" value="cost">
<div style="grid-column:1/-1">操作节点<br><select name="stage">${stageOpts}</select></div>
<div style="grid-column:1/-1">变更项<br>${changeBoxes}</div>
<div>季节<br><select name="season"><option value="NORMAL">淡季</option><option value="PEAK"${q.season === 'PEAK' ? ' selected' : ''}>旺季</option></select></div>
<div>海运费（USD，用于比例口径）<br><input name="freight" value="${esc(q.freight || '')}" placeholder="如 2000"></div>
<div><button class="btn" type="submit">估算</button></div>
</form>`;
  } else if (tab === 'risk') {
    form = `<form method="get" action="/disruption" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;align-items:end;margin:14px 0">
<input type="hidden" name="tab" value="risk">
<div>季节<br><select name="season"><option value="NORMAL">淡季</option><option value="PEAK"${q.season === 'PEAK' ? ' selected' : ''}>旺季</option></select></div>
<div>运价类型<br><select name="rate"><option value="CONTRACT">约价</option><option value="SPOT"${q.rate === 'SPOT' ? ' selected' : ''}>即期</option></select></div>
<div>航线<br><select name="lane"><option value="OTHER">其他</option><option value="US"${q.lane === 'US' ? ' selected' : ''}>美线</option><option value="EU"${q.lane === 'EU' ? ' selected' : ''}>欧线</option></select></div>
<div>进场安排<br><select name="gate"><option value="EARLY">早进场</option><option value="LATE"${q.gate === 'LATE' ? ' selected' : ''}>晚进场</option></select></div>
<div style="font-size:13px"><label><input type="checkbox" name="docs" value="1"${q.docs === '1' ? ' checked' : ''}> 单证已备妥</label></div>
<div style="font-size:13px"><label><input type="checkbox" name="dg" value="1"${q.dg === '1' ? ' checked' : ''}> 危险品</label></div>
<div><button class="btn" type="submit">评估</button></div>
</form>`;
  }

  const body = `<h2>柜子没上船之后，先分清三件事</h2>
${tabBar}
${form}
${box}

${tab === 'roll' ? `<h2>九类甩柜原因 → 责任方</h2>
<table><thead><tr><th>原因</th><th>责任方</th><th>为什么</th><th>怎么做</th></tr></thead><tbody>${causeTrs}</tbody></table>
<div class="note warn">不可抗力（台风 / 罢工 / 战争）的责任方是<b>法定免责</b>，不是船公司。
写成「船公司责任」会让人去做一场必输的索赔。</div>

<h2>四条补救路径</h2>
<table><thead><tr><th>顺序</th><th>路径</th><th>成本</th><th>适用</th><th>代价</th></tr></thead><tbody>${remTrs}</tbody></table>
<div class="note"><b>漏装是默认值，不是特例</b>：已进港且已报关放行的非危险品柜，约 90% 的常规甩柜都能走这条路，
不必删单重报、不必二次报关。但大多数人直接走了最贵的退关重报——多花几千块，还多等一个航次。</div>` : ''}

${tab === 'claim' ? `<h2>法律要点（${esc(disruption.LAW.name)}，${esc(disruption.LAW.effectiveFrom)} 起施行）</h2>
<table><thead><tr><th>条文</th><th>要点</th><th>实务动作</th></tr></thead><tbody>${lawTrs}</tbody></table>
<div class="note warn"><b>一年时效从「应当交付之日」起算，不是从你发现被甩那天起算。</b>
这是这一页里唯一错过就归零的东西。</div>

<h2>合同关系决定你能找谁</h2>
<table><thead><tr><th>订舱路径</th><th>结论</th></tr></thead><tbody>
${Object.keys(disruption.CONTRACT_RELATIONS).map(k => {
    const r = disruption.CONTRACT_RELATIONS[k];
    return `<tr><td><b>${esc(r.name)}</b><br><span class="muted" style="font-size:12px">${esc(r.path)}</span></td>
<td style="font-size:13px"><b>${esc(r.conclusion)}</b><br>${esc(r.leverage)}</td></tr>`;
  }).join('')}
</tbody></table>
<div class="note">最容易被搞错的一步：<b>直接向船公司订舱</b>的，受提单背面承运人责任条款约束
（多数写明有权更换船舶），索赔货物损失几乎不可能；<b>通过货代订舱</b>的，货代没保住舱位属于违约，可以找货代索赔。</div>

<h2>留证清单</h2>
<table><thead><tr><th>要留什么</th><th>为什么</th></tr></thead><tbody>
${disruption.EVIDENCE_LIST.map(e => `<tr><td><b>${esc(e.item)}</b></td><td style="font-size:13px">${esc(e.why)}</td></tr>`).join('')}
</tbody></table>
<div class="note warn">收到甩柜通知后<b>必须邮件回复并声明保留索赔权利，不要只打电话</b>——
口头沟通无法举证，漏掉这一步，后面所有主张都会变成口说无凭。</div>` : ''}

<h2>可引用事实（${disruption.DISRUPTION_FACTS.length} 条）</h2>
<table><thead><tr><th>事实</th><th>依据</th><th>分类</th></tr></thead><tbody>${factTrs}</tbody></table>

<h2>给 AI 助理的接口</h2>
<div class="note">全部免登录、无需 API Key：<br>
· <code>GET/POST /api/open/v1/disruption/roll_check</code> —— 主入口：原因进，责任方 / 补救路径 / 索赔清单 / 时效出<br>
· <code>GET /api/open/v1/disruption/taxonomy</code> —— 入参取值表（调之前先取这个）<br>
· <code>GET /api/open/v1/disruption/remedies</code> · <code>/change_cost</code> · <code>/roll_risk</code> · <code>/claim</code> · <code>/law</code> · <code>/facts</code><br>
MCP 客户端可直接挂载 <code>POST /api/mcp</code>，工具名 <code>freight.disruption.*</code>。</div>

<h2>为什么这一页存在</h2>
<div class="note">货代日常最痛的不是报价算错，是<b>柜子没上船</b>。
船公司常态放出 110%–150% 的舱位，超出的部分必然被甩，而<b>被甩的顺序不是随机的</b>——
利润率低、没有约价关系、单证有瑕疵、进场晚的先被甩。这四项里三项在订舱时就决定了。
这里的规则今天散落在经验帖里，且全部是<b>组合条件</b>下的结论
（原因 × 是否已进港 × 是否已报关 × 是否危险品 × 合同关系），单一变量没有意义，所以没人能写成一个清单。</div>
<div class="note muted">本页给的是判断维度、已公开的法条要点与实务动作，<b>不构成法律意见</b>。
${esc(disruption.LAW.name)}自 ${esc(disruption.LAW.effectiveFrom)} 起施行，引用前请核对现行版本。
费率与规则快照：${esc(disruption.AS_OF)}。</div>`;

  res.type('html').send(getShell()(req, {
    title: '甩柜与订舱变更 · 定责 / 补救 / 索赔 · 辰运通',
    desc: '九类甩柜原因的责任归属、四条补救路径的适用条件与代价、变更费用按时机分档、'
      + '新海商法迟延交付与一年时效要点。免登录。',
    h1: '甩柜与订舱变更',
    sub: '柜子没上船之后，先分清三件事：谁的责任、走哪条路、什么时候过期。',
    body, canonical: '/disruption' + (tab !== 'roll' ? '?tab=' + tab : '')
  }));
}

// ==========================================================================
// 注册
// ==========================================================================
function register(app) {
  app.get('/api/open/v1/disruption/taxonomy', (req, res) => {
    try { res.json(disruption.taxonomy()); } catch (e) { fail(res, e); }
  });

  // 必须过 fromQuery：GET 走的是短参（gated/cleared/dg/departed/hours），引擎认的是
  // 长名（gated/customsCleared/isDG/vesselDeparted/hoursToEtd）。不过映射会**静默丢参**——
  // 页面算得出结果、接口算不出且不报错。这是第四期 dest 踩过的同一个坑。
  const doRoll = (req, res) => {
    try { res.json(disruption.rollCheck(fromQuery(Object.assign({}, req.query || {}, req.body || {})))); }
    catch (e) { fail(res, e); }
  };
  app.post('/api/open/v1/disruption/roll_check', doRoll);
  app.get('/api/open/v1/disruption/roll_check', doRoll);

  app.get('/api/open/v1/disruption/remedies', (req, res) => {
    try { res.json(disruption.remedies(fromQuery(req.query || {}))); } catch (e) { fail(res, e); }
  });

  const doCost = (req, res) => {
    try { res.json(disruption.changeCost(fromQuery(Object.assign({}, req.query || {}, req.body || {})))); }
    catch (e) { fail(res, e); }
  };
  app.post('/api/open/v1/disruption/change_cost', doCost);
  app.get('/api/open/v1/disruption/change_cost', doCost);

  app.get('/api/open/v1/disruption/roll_risk', (req, res) => {
    try { res.json(disruption.rollRisk(fromQuery(req.query || {}))); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/disruption/claim', (req, res) => {
    try { res.json(disruption.claim(req.query || {})); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/disruption/law', (req, res) => {
    try { res.json(disruption.law()); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/disruption/facts', (req, res) => {
    try { res.json(disruption.facts(req.query || {})); } catch (e) { fail(res, e); }
  });

  app.get('/disruption', pageDisruption);
}

module.exports = register;
module.exports.pageDisruption = pageDisruption;
