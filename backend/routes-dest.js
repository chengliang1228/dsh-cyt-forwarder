'use strict';
// ==========================================================================
// 目的港费用与免箱期 · 路由
// --------------------------------------------------------------------------
// 两个入口等级，与 CrossDoc 同一套设计：
//   /api/open/v1/dest/*  免登录 —— 让任何货主的 agent 都能核一遍目的港要收多少钱。
//                        坏货代不敢开这种接口，这本身就是筛选。它不读库，输入全靠传入。
//   /api/dest/*          登录态 —— 记实际发生额（这是唯一能让区间基准产生复利的动作）。
//
// 对外页面 /dest 是服务端渲染的：AI 爬虫不执行 JS，纯前端工具页对 agent 等于不存在。
// ==========================================================================
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const dest = require('./dest');

function fail(res, e) {
  const status = (e && e.status) || 500;
  const body = { error: (e && e.code) || 'internal_error' };
  if (status < 500 && e && e.message) body.message = e.message;
  if (e && e.extra) Object.assign(body, e.extra);
  res.status(status).json(body);
}

// ==========================================================================
// 对外公开页 /dest（服务端渲染 · 免登录 · 零外部脚本）
// ==========================================================================
let shell = null, escapeHtml = null;
function getShell() {
  if (shell) return shell;
  // 复用 routes-publictools 的共用外壳，保持全站零 JS 一致
  const pub = require('./routes-publictools');
  shell = pub.shell; escapeHtml = pub.escapeHtml;
  return shell;
}
function esc(s) { getShell(); return escapeHtml(s); }

/**
 * 短参数名 → 引擎内部字段名。
 * 页面表单与 URL 用短名（port/ctn/term/value），引擎用长名（destPort/containerType/tradeTerm）。
 * 不做这层映射，GET 调用会静默丢参——页面算得出结果、接口算不出，且两边都不报错。
 * 长短名都接受：页面用短名是为了 URL 短，接口同时支持长名是为了与其它模块口径一致。
 */
function fromQuery(q) {
  const o = Object.assign({}, q || {});
  if (o.port && !o.destPort) o.destPort = o.port;
  if (o.ctn && !o.containerType) o.containerType = o.ctn;
  if (o.qty && !o.containerQty) o.containerQty = o.qty;
  if (o.term && !o.tradeTerm) o.tradeTerm = o.term;
  if (o.value && !o.declaredValueUsd) o.declaredValueUsd = o.value;
  if (o.mode && !o.containerMode) o.containerMode = o.mode;
  if (o.discharge && !o.dischargeAt) o.dischargeAt = o.discharge;
  if (o.gateout && !o.gateOutAt) o.gateOutAt = o.gateout;
  if (o.return && !o.emptyReturnAt) o.emptyReturnAt = o.return;
  if (o.wood !== undefined) o.woodPackage = (o.wood === '1' || o.wood === 'true');
  if (o.insp !== undefined) o.inspectionExpected = (o.insp === '1' || o.insp === 'true');
  if (o.door !== undefined) o.delivery = !(o.door === '0' || o.door === 'false');
  if (o.cap && !o.capAmountUsd) o.capAmountUsd = o.cap;
  return o;
}

function pageDest(req, res) {
  getShell();
  const q = req.query || {};
  const tab = q.tab === 'dd' ? 'dd' : (q.tab === 'bill' ? 'bill' : 'est');
  let body = '';

  // ---------- Tab 1：目的港费用估算 ----------
  const hasQ = !!(q.port || q.ctn || q.term);
  let estBox = '';
  if (tab === 'est' && hasQ) {
    try {
      const r = dest.estimate(fromQuery(q));
      const trs = r.items.map(i =>
        `<tr><td>${esc(i.name)}</td><td class="muted">${esc(i.who)}</td>`
        + `<td class="num">${i.low}</td><td class="num">${i.high}</td>`
        + `<td class="muted" style="font-size:12px">${esc(i.basis === 'REGULATORY' ? '法定' : '区域区间')}</td>`
        + `<td class="muted" style="font-size:12px">${esc(i.note || '')}</td></tr>`).join('');
      estBox = `<div class="note ok"><b>${esc(r.summary)}</b><br>${esc(r.borneByText)}</div>
<table><thead><tr><th>费用项</th><th>收取方</th><th class="num">低</th><th class="num">高</th><th>依据</th><th>说明</th></tr></thead><tbody>${trs}</tbody></table>
<div class="kv">
  <div><b>${r.totalLow}</b><span>区间下限（${r.currency}）</span></div>
  <div><b>${r.totalHigh}</b><span>区间上限（${r.currency}）</span></div>
  <div><b>${r.items.length}</b><span>费用项数</span></div>
</div>
${r.warnings.length ? '<div class="note warn">' + r.warnings.map(w => '· ' + esc(w)).join('<br>') + '</div>' : ''}
<div class="note">不含：${esc(r.excludes.join('、'))}。关税与增值税须另按 HS 编码与目的国税率核算，本接口刻意不算——
把「代理自己定的费」和「法定的税」混在一起会让人以为落地成本能算准，那是误用。</div>`;
    } catch (e) {
      estBox = `<div class="note warn">${esc((e && e.code) || 'error')}：请检查输入的港口（可填 NLRTM / 鹿特丹 / EU）。</div>`;
    }
  }

  // ---------- Tab 2：滞港滞箱计算 ----------
  let ddBox = '';
  if (tab === 'dd' && q.discharge) {
    try {
      const r = dest.ddCalc(fromQuery(q));
      const tierTrs = r.demurrage.tiers.concat(r.detention.tiers).map(t =>
        `<tr><td>第 ${t.from}${t.to ? '–' + t.to : ' 天以上'} 天</td><td class="num">${t.days}</td><td class="num">${t.rate}</td><td class="num">${t.amount}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">未超期，无费用</td></tr>';
      ddBox = `<div class="note ${r.total > 0 ? 'warn' : 'ok'}"><b>${esc(r.summary)}</b></div>
<div class="kv">
  <div><b>${r.demurrage.billableDays}</b><span>滞港超期天数</span></div>
  <div><b>${r.detention.billableDays}</b><span>滞箱超期天数</span></div>
  <div><b>${r.total}</b><span>合计（${r.currency}）</span></div>
</div>
<h2>阶梯明细</h2>
<table><thead><tr><th>阶梯</th><th class="num">天数</th><th class="num">日费率</th><th class="num">小计</th></tr></thead><tbody>${tierTrs}</tbody></table>
<div class="note">${esc(r.demurrage.clockText)}<br>${esc(r.detention.clockText)}<br>费率来源：${esc(r.tariffNote)}</div>
${r.notices.length ? '<div class="note warn">' + r.notices.map(n => '· ' + esc(n)).join('<br>') + '</div>' : ''}`;
    } catch (e) {
      ddBox = `<div class="note warn">${esc((e && e.code) || 'error')}：免堆期起算点是<b>卸船日</b>，请先填卸船日期。</div>`;
    }
  }

  // ---------- Tab 3：账单反查 ----------
  let billBox = '';
  if (tab === 'bill' && q.bill) {
    try {
      const items = String(q.bill).split(',').map(s => {
        const p = s.split(':');
        return { key: (p[0] || '').trim().toUpperCase(), amount: Number(p[1]) };
      }).filter(x => x.key);
      const r = dest.billCheck({ destPort: q.port, containerType: q.ctn || '40HQ', items });
      const pill = { BLOCK: 'pill-r', WARN: 'pill-w', INFO: 'pill-n', OK: 'pill-g' };
      const trs = r.findings.map(f =>
        `<tr><td>${esc(f.name)}</td><td class="num">${f.amount}</td>`
        + `<td class="muted" style="font-size:12px">${f.market ? f.market[0] + '–' + f.market[1] : '—'}</td>`
        + `<td><span class="pill ${pill[f.level] || 'pill-n'}">${f.level}</span></td>`
        + `<td style="font-size:13px">${esc(f.text)}</td></tr>`).join('');
      billBox = `<div class="note ${r.verdict === 'ACCEPTABLE' ? 'ok' : 'warn'}"><b>${esc(r.summary)}</b></div>
<table><thead><tr><th>费用项</th><th class="num">实收</th><th class="num">市场区间</th><th>判定</th><th>说明</th></tr></thead><tbody>${trs}</tbody></table>`;
    } catch (e) {
      billBox = `<div class="note warn">${esc((e && e.code) || 'error')}</div>`;
    }
  }

  const portOpts = dest.PORT_KEYS.map(k => `<option value="${k}">${esc(dest.PORTS[k].name)}（${k}）</option>`).join('');
  const regionOpts = dest.REGION_KEYS.map(k => `<option value="${k}">${esc(dest.REGIONS[k].name)}</option>`).join('');

  if (tab === 'est') {
    body = `<h2>目的港要花多少钱</h2>
<form method="get" action="/dest" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;align-items:end;margin:14px 0">
<input type="hidden" name="tab" value="est">
<div>目的港/区域<br><input name="port" placeholder="NLRTM 或 鹿特丹" value="${esc(q.port || '')}" list="portlist"><datalist id="portlist">${portOpts}${regionOpts}</datalist></div>
<div>箱型<br><select name="ctn"><option value="40HQ"${q.ctn === '40HQ' ? ' selected' : ''}>40HQ</option><option value="40GP"${q.ctn === '40GP' ? ' selected' : ''}>40GP</option><option value="20GP"${q.ctn === '20GP' ? ' selected' : ''}>20GP</option><option value="LCL"${q.ctn === 'LCL' ? ' selected' : ''}>拼箱 LCL</option></select></div>
<div>箱数<br><input name="qty" type="number" min="1" value="${esc(q.qty || '1')}"></div>
<div>贸易条款<br><select name="term"><option value="">未指定</option>${['FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'EXW'].map(t => `<option value="${t}"${q.term === t ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
<div>货值(USD)<br><input name="value" type="number" min="0" value="${esc(q.value || '0')}"></div>
<div style="grid-column:1/-1;display:flex;gap:16px;flex-wrap:wrap;font-size:13px">
<label><input type="checkbox" name="wood" value="1"${q.wood === '1' ? ' checked' : ''}> 实木包装</label>
<label><input type="checkbox" name="insp" value="1"${q.insp === '1' ? ' checked' : ''}> 预计查验</label>
<label><input type="checkbox" name="door" value="0"${q.door === '0' ? ' checked' : ''}> 不派送（仅码头交货）</label>
</div>
<div><button class="btn" type="submit">估算</button></div>
</form>
${estBox}
<h2>为什么这一页存在</h2>
<div class="note">行业里最典型的手法叫「低价揽货、目的港高收」：国内报一个好看的全包价，货到港后收货人被收 DTHC、
换单费、清关费，柜子多躺几天再滚出一笔滞港费。<b>这笔钱跟海运费高低一点关系都没有。</b>
本页把这些费用的市场区间公开出来——目的港费用是有明确标准的，不是「实报实销」的无底洞。
主动公开它等于主动交出灰色收入，坏货代不会用这个接口，这本身就是筛选。</div>`;
  } else if (tab === 'dd') {
    body = `<h2>滞港费 / 滞箱费 计算</h2>
<form method="get" action="/dest" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;align-items:end;margin:14px 0">
<input type="hidden" name="tab" value="dd">
<div>目的港/区域<br><input name="port" placeholder="USLAX" value="${esc(q.port || '')}" list="portlist2"><datalist id="portlist2">${portOpts}${regionOpts}</datalist></div>
<div>船公司<br><select name="carrier"><option value="">区域基准</option>${dest.DD_CARRIER_KEYS.map(c => `<option value="${c}"${q.carrier === c ? ' selected' : ''}>${esc(dest.DD_CARRIER_TARIFF_USWC[c].name)}</option>`).join('')}</select></div>
<div>箱型<br><select name="ctn"><option value="40HQ"${q.ctn === '40HQ' ? ' selected' : ''}>40HQ</option><option value="20GP"${q.ctn === '20GP' ? ' selected' : ''}>20GP</option></select></div>
<div><b>卸船日</b><br><input name="discharge" type="date" value="${esc(q.discharge || '')}"></div>
<div>提柜离港日<br><input name="gateout" type="date" value="${esc(q.gateout || '')}"></div>
<div>还空箱日<br><input name="return" type="date" value="${esc(q.return || '')}"></div>
<div><button class="btn" type="submit">计算</button></div>
</form>
${ddBox}
<h2>三条最容易搞错的起算规则</h2>
<div class="note warn">${dest.DD_CLOCK_RULES.slice(0, 4).map(r => '· ' + esc(r.text)).join('<br>')}</div>
<div class="note">这三条的每一条搞错，代价都是几千美元。它们今天散落在老师傅的经验里，全网此前没有一个结构化版本。
免堆期起算点是<b>卸船日</b>，不是到港日也不是靠泊日——船排队等泊的时间不计入，但港口拥堵也<b>不自动顺延</b>。</div>`;
  } else {
    body = `<h2>收到的目的港账单，对不对</h2>
<form method="get" action="/dest" style="display:grid;grid-template-columns:1fr;gap:10px;margin:14px 0">
<input type="hidden" name="tab" value="bill">
<div>目的港/区域<br><input name="port" placeholder="NLRTM" value="${esc(q.port || '')}" list="portlist3"><datalist id="portlist3">${portOpts}${regionOpts}</datalist></div>
<div>账单明细（格式：费用代码:金额，逗号分隔）<br>
<input name="bill" placeholder="DTHC:300,DO:100,CUSTOMS:200" value="${esc(q.bill || '')}"></div>
<div><button class="btn" type="submit">核对</button></div>
</form>
${billBox}
<h2>常见的目的港乱收费手法</h2>
<table><thead><tr><th>手法</th><th>表现</th><th>怎么办</th></tr></thead><tbody>
${dest.OVERCHARGE_PATTERNS.map(p => `<tr><td>${esc(p.name)}</td><td>${esc(p.desc)}</td><td>${esc(p.action)}</td></tr>`).join('')}
</tbody></table>`;
  }

  // 注意：shell(req, options) 返回 HTML 字符串，不负责发送响应。
  // 写成 shell(req, res, {...}) 会把 res 当成选项对象——页面会永远挂起，且不报错。
  res.type('html').send(getShell()(req, {
    title: '目的港费用与免箱期 · 免登录核对 · 辰运通',
    desc: '目的港 DTHC/换单费/清关费的市场区间，以及滞港费与滞箱费的阶梯计算。免堆期起算点是卸船日而非到港日。附美国 FMC 法定抗辩权清单。',
    h1: '目的港费用与免箱期',
    sub: '船一开，货主的钱才开始被收。这一页把目的港要收的钱、超期的算法、以及收货人本来就有的抗辩权，全部公开。',
    body: `<div style="display:flex;gap:8px;flex-wrap:wrap;margin:16px 0;font-size:14px">
<a class="btn" href="/dest?tab=est" style="background:${tab === 'est' ? '#0b5fff' : '#eef1f5'};color:${tab === 'est' ? '#fff' : '#3d4a58'}">目的港费用估算</a>
<a class="btn" href="/dest?tab=dd" style="background:${tab === 'dd' ? '#0b5fff' : '#eef1f5'};color:${tab === 'dd' ? '#fff' : '#3d4a58'}">滞港滞箱计算</a>
<a class="btn" href="/dest?tab=bill" style="background:${tab === 'bill' ? '#0b5fff' : '#eef1f5'};color:${tab === 'bill' ? '#fff' : '#3d4a58'}">账单反查</a>
</div>` + body,
    canonical: '/dest' + (tab !== 'est' ? '?tab=' + tab : '')
  }));
}

// ==========================================================================
// 注册
// ==========================================================================
function register(app) {
  // ---------- 免登录公开接口 ----------
  app.get('/api/open/v1/dest/ports', (req, res) => {
    const r = req.query.region;
    const ports = dest.PORT_KEYS.filter(k => !r || dest.PORTS[k].region === r)
      .map(k => ({ code: k, name: dest.PORTS[k].name, region: dest.PORTS[k].region, regionName: dest.REGIONS[dest.PORTS[k].region].name }));
    res.json({ asOf: dest.TARIFF_AS_OF, currency: dest.CURRENCY, total: ports.length, ports });
  });

  app.get('/api/open/v1/dest/regions', (req, res) => {
    res.json({
      asOf: dest.TARIFF_AS_OF, currency: dest.CURRENCY,
      regions: dest.REGION_KEYS.map(k => ({ code: k, name: dest.REGIONS[k].name, country: dest.REGIONS[k].country, note: dest.REGIONS[k].note }))
    });
  });

  // 免期与阶梯费率表：这是 agent 最想直接拿到的一类结构化数据
  app.get('/api/open/v1/dest/tariff', (req, res) => {
    try {
      const t = dest.pickTariff(req.query.carrier, (dest.resolvePort(req.query.destPort) || {}).region || 'EU');
      res.json({
        asOf: dest.TARIFF_AS_OF, currency: dest.CURRENCY,
        source: t.source, carrier: t.carrierKey, carrierName: t.carrierName, region: t.region,
        free: t.free, demurrageTiers: t.dem, detentionTiers: t.det, note: t.note, basis: t.basis,
        clockRules: dest.DD_CLOCK_RULES
      });
    } catch (e) { fail(res, e); }
  });

  // 静态事实库：可被 agent 直接引用的目的港规则
  app.get('/api/open/v1/dest/facts', (req, res) => {
    res.json(dest.facts({ topic: req.query.topic, audience: req.query.audience }));
  });

  app.post('/api/open/v1/dest/estimate', (req, res) => {
    try { res.json(dest.estimate(req.body || {})); } catch (e) { fail(res, e); }
  });

  // GET 版本：让 agent 与 curl 都能一行拿到结果，不必构造 POST body
  app.get('/api/open/v1/dest/estimate', (req, res) => {
    try { res.json(dest.estimate(fromQuery(req.query))); } catch (e) { fail(res, e); }
  });

  app.post('/api/open/v1/dest/dd_calc', (req, res) => {
    try { res.json(dest.ddCalc(req.body || {})); } catch (e) { fail(res, e); }
  });
  app.post('/api/open/v1/dest/dd_watch', (req, res) => {
    try { res.json(dest.ddWatch(req.body || {})); } catch (e) { fail(res, e); }
  });
  app.post('/api/open/v1/dest/bill_check', (req, res) => {
    try { res.json(dest.billCheck(req.body || {})); } catch (e) { fail(res, e); }
  });
  app.get('/api/open/v1/dest/dispute', (req, res) => {
    try { res.json(dest.dispute(req.query || {})); } catch (e) { fail(res, e); }
  });

  // 目的港费用上限承诺的口径计算：只算口径，不签名（签名交给 promise.issue）
  app.post('/api/open/v1/dest/cap_payload', (req, res) => {
    try { res.json(dest.capPayload(req.body || {})); } catch (e) { fail(res, e); }
  });

  // ---------- 登录态：实际发生额台账 ----------
  app.post('/api/dest/actual', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const rec = dest.recordActual(req.user.companyId, b);
      persist();
      res.json({ id: rec.id, destPort: rec.destPort, total: rec.total });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/dest/actuals', authUser, (req, res) => {
    try { res.json(dest.listActuals(req.user.companyId, req.query || {})); } catch (e) { fail(res, e); }
  });

  // ---------- 对外公开页 ----------
  app.get('/dest', pageDest);

  console.log('[routes] 目的港费用与免箱期已注册（公开 9 + 登录 2 + 页面 1，共 12 个端点）');
}

module.exports = register;
module.exports.pageDest = pageDest;
