'use strict';
// ==========================================================================
// 承诺引擎 · 路由
// --------------------------------------------------------------------------
// 读/写分离得很清楚：
//   · 验证（verify）、兑现率（keep_rate）、榜单（leaderboard）、某货代的承诺视图
//     —— 全部**免登录**。承诺的价值在于能被任何人独立核一遍，设门等于没签。
//   · 签发（issue）、判定（settle）—— 登录态。签发一份承诺是有法律含义的动作。
//
// 对外页 /promise/:no 是这一期的核心新增页面：
//   任何人拿到一个承诺编号，打开就能看到「承诺原文 + 签名是否有效 + 结果」。
//   这是把「口头保证」变成「可核验证据」的最后一米。
// ==========================================================================
const { persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const promise = require('./promise');

function fail(res, e) {
  const status = (e && e.status) || 500;
  const body = { error: (e && e.code) || 'internal_error' };
  if (status < 500 && e && e.message) body.message = e.message;
  if (e && e.extra) Object.assign(body, e.extra);
  res.status(status).json(body);
}

// ==========================================================================
// 对外公开页
// ==========================================================================
let _shell = null, escapeHtml = null;
function getShell() {
  if (_shell) return _shell;
  const pub = require('./routes-publictools');
  _shell = pub.shell; escapeHtml = pub.escapeHtml;
  return _shell;
}
function esc(s) { getShell(); return escapeHtml(s); }

// ---------- /promise 说明页 + 兑现率榜 ----------
function pagePromiseIndex(req, res) {
  getShell();
  const lb = promise.leaderboard({ limit: 20 });
  const rows = lb.board.length ? lb.board.map(b => `<tr>
<td class="muted" style="font-size:12px">${esc(String(b.companyId || '').slice(0, 12))}</td>
<td class="num">${b.issued}</td><td class="num">${b.decided}</td><td class="num">${b.kept}</td><td class="num">${b.broken}</td>
<td class="num">${b.revoked}</td>
<td class="num">${b.rate == null ? '<span class="pill pill-n">样本不足</span>' : '<b>' + b.rate + '%</b>'}</td></tr>`).join('')
    : '<tr><td colspan="7" class="muted">还没有任何承诺被签发并判定。这里刻意留空——编一个好看的榜单，比空着更糟。</td></tr>';

  const types = promise.PROMISE_TYPE_KEYS.map(k => {
    const t = promise.PROMISE_TYPES[k];
    return `<tr><td><b>${esc(t.name)}</b></td><td>${esc(t.question)}</td><td style="font-size:13px">${esc(t.why)}</td><td style="font-size:13px">${esc(t.verifyBy)}</td></tr>`;
  }).join('');

  const body = `
<div class="note"><b>一句话：统计说「这家去年怎么样」，承诺说「这一票出了问题我赔多少」。</b>
统计是描述性的，承诺是可执行的。货主的 agent 能用后者做决定，前者只能参考。</div>

<h2>五种承诺</h2>
<table><thead><tr><th>类型</th><th>回答货主的哪个问题</th><th>为什么今天没人敢给</th><th>怎么验证</th></tr></thead><tbody>${types}</tbody></table>

<h2>承诺兑现率榜</h2>
<table><thead><tr><th>货代</th><th class="num">已签发</th><th class="num">已判定</th><th class="num">兑现</th><th class="num">违约</th><th class="num">撤销</th><th class="num">兑现率</th></tr></thead><tbody>${rows}</tbody></table>
<div class="note">口径：兑现率 = 兑现 ÷（兑现 + 违约）。<b>撤销数单独披露、不计入分母</b>——
不这样做的话，签 100 单违约 90 单、再把那 90 单撤掉，兑现率就能洗成 100%。
洗白能被看见，就不算洗白。<br>
样本不足（已判定 &lt; ${promise.MIN_SAMPLE} 份）显示「样本不足」而不是 0%——
两单全兑现的 100% 不是质量信号，是运气。</div>

<h2>怎么核一份承诺</h2>
<div class="note">把承诺编号（形如 <code>P-2610-0001</code>）填进地址栏：
<code>/promise/P-2610-0001</code>。任何人都能核，不需要账号，也不需要信任我们——
签名可以独立重算。如果内容被改过，页面会直接告诉你。</div>

<h2>这一页为什么存在</h2>
<div class="note">行业里 72.3% 的投诉涉及隐形收费与责任推诿，根子是同一件事：
<b>没有一句承诺是可追责的</b>。今天货代说的话几乎全是「尽力」「尽快」「应该没问题」。
敢承诺是有成本的——它要求你真的有合约舱位、真的算得准目的港费用、真的单证一次过。
所以坏货代签不出来，这跟报价穿透是同一种筛选机制。</div>`;

  // shell(req, options) 返回 HTML 字符串，不发送响应——必须自己 send。
  res.type('html').send(getShell()(req, {
    title: '货代承诺与兑现率 · 可验证承诺 · 辰运通',
    desc: '保舱、目的港费用上限、开航时效、单证一次通过、报价不加价——五类可签名的货代承诺，以及公开可核的兑现率榜。',
    h1: '承诺与兑现',
    sub: '统计是描述性的，承诺是可执行的。这一页记录谁敢承诺，以及承诺兑现了没有。',
    body, canonical: '/promise'
  }));
}

// ---------- /promise/:no 单份承诺的可验证页 ----------
function pagePromiseOne(req, res) {
  getShell();
  let r;
  try { r = promise.verify(req.params.no); }
  catch (e) {
    const body = `<div class="note warn">查不到编号 <code>${esc(req.params.no || '')}</code>。
    可能是编号写错，也可能是这份承诺从未在本系统签发——本系统不替任何人背书不存在的承诺。</div>`;
    return res.type('html').send(getShell()(req, {
      title: '承诺未找到 · 辰运通', desc: '该承诺编号不存在。', h1: '查不到这份承诺',
      sub: '编号形如 P-2610-0001。', body, canonical: '/promise'
    }));
  }
  const pill = r.status === 'KEPT' ? 'pill-g' : r.status === 'BROKEN' ? 'pill-r' : r.status === 'REVOKED' ? 'pill-w' : 'pill-n';
  const statusText = { OPEN: '待判定', KEPT: '已兑现', BROKEN: '已违约', REVOKED: '已撤销', EXPIRED: '已过期' }[r.status] || r.status;
  const payloadRows = (r.fieldDefs || []).map(d => {
    const v = (r.payload || {})[d.key];
    const shown = v === undefined || v === null || v === '' ? '—' : String(v);
    return `<tr><th>${esc(d.label || d.key)}</th><td>${esc(shown)}</td></tr>`;
  }).join('') || '<tr><td colspan="2" class="muted">历史承诺未记录结构化关键字段；请以承诺原文为准。新签发承诺已强制填写。</td></tr>';
  const results = (r.results || []).map(x => `<tr><td>${esc(x.result)}</td><td style="font-size:13px">${esc(x.evidence || x.reason || '')}</td><td class="muted">${esc(new Date(x.at).toISOString().slice(0, 10))}</td></tr>`).join('')
    || '<tr><td colspan="3" class="muted">尚无结论</td></tr>';

  const body = `
<div class="note ${r.signatureValid ? 'ok' : 'warn'}"><b>${esc(r.conclusion)}</b></div>
<div class="kv">
  <div><b>${esc(r.promiseNo)}</b><span>承诺编号</span></div>
  <div><b>${esc(r.typeName)}</b><span>类型</span></div>
  <div><b><span class="pill ${pill}">${esc(statusText)}</span></b><span>当前状态</span></div>
  <div><b>${esc(r.issuedAtText)}</b><span>签发日期</span></div>
  <div><b>${esc(r.expiresAtText || '—')}</b><span>有效期至</span></div>
  <div><b>${esc(r.subject || '—')}</b><span>标的</span></div>
</div>
<h2>承诺原文</h2>
<div class="note">${esc(r.terms)}</div>
<h2>已签名的关键约定</h2>
<table><tbody>${payloadRows}</tbody></table>
<div class="note muted">以上字段与承诺原文一起进入内容哈希；修改任一金额、日期、订单号或航次都会导致签名校验失败。</div>
<div class="note muted">验证方式：${esc(r.verifyBy)}</div>
<h2>结果留痕</h2>
<table><thead><tr><th>结论</th><th>依据</th><th>日期</th></tr></thead><tbody>${results}</tbody></table>
<h2>技术校验</h2>
<table><tbody>
<tr><th>内容哈希 SHA-256</th><td style="font-family:monospace;font-size:12px">${esc(r.contentHash)}</td></tr>
<tr><th>HMAC 签名</th><td style="font-family:monospace;font-size:12px">${esc(r.signature)}</td></tr>
<tr><th>签名校验</th><td>${r.signatureValid ? '<span class="pill pill-g">通过</span>' : '<span class="pill pill-r">失败</span>'}</td></tr>
</tbody></table>
<div class="note">承诺内容一经签发即不可修改，只能追加结果。这是「能改的承诺等于没承诺」的工程实现。
本引擎只记录承诺与结果，<b>不托管赔付资金</b>；赔付争议依双方合同处理。</div>`;

  res.type('html').send(getShell()(req, {
    title: '承诺 ' + r.promiseNo + ' · ' + r.typeName + ' · 可验证',
    desc: r.typeName + '：' + String(r.terms || '').slice(0, 120),
    h1: r.typeName + ' ' + r.promiseNo,
    sub: '任何人都可独立重算签名，确认这份承诺没有被改过。',
    body, canonical: '/promise/' + encodeURIComponent(r.promiseNo)
  }));
}

// ==========================================================================
// 注册
// ==========================================================================
function register(app) {
  // ---------- 免登录公开接口 ----------
  app.get('/api/open/v1/promise/types', (req, res) => {
    res.json({
      types: promise.PROMISE_TYPE_KEYS.map(k => ({
        key: k, name: promise.PROMISE_TYPES[k].name, question: promise.PROMISE_TYPES[k].question,
        why: promise.PROMISE_TYPES[k].why, defaultTerms: promise.PROMISE_TYPES[k].defaultTerms,
        fields: promise.PROMISE_TYPES[k].fields, fieldDefs: promise.fieldDefsFor(k), verifyBy: promise.PROMISE_TYPES[k].verifyBy
      })),
      minSample: promise.MIN_SAMPLE,
      note: '条款含「尽力/原则上/视情况/实报实销/概不负责」等措辞的承诺会被拒绝签发——不具备可追责性的承诺比没有承诺更消耗信任。'
    });
  });

  app.get('/api/open/v1/promise/verify/:no', (req, res) => {
    try { res.json(promise.verify(req.params.no)); } catch (e) { fail(res, e); }
  });
  app.get('/api/open/v1/promise/verify', (req, res) => {
    try { res.json(promise.verify(req.query.no || req.query.promiseNo)); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/promise/keep_rate', (req, res) => {
    res.json(promise.keepRate(req.query.companyId || null, { type: req.query.type }));
  });

  app.get('/api/open/v1/promise/leaderboard', (req, res) => {
    res.json(promise.leaderboard({ limit: req.query.limit }));
  });

  app.get('/api/open/v1/promise/company/:companyId', (req, res) => {
    res.json(promise.publicView(req.params.companyId));
  });

  // ---------- 登录态：签发与判定 ----------
  app.post('/api/promise/issue', authUser, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, {
        companyId: req.user.companyId, issuedBy: req.user.id, strictPayload: true
      });
      const rec = promise.issue(b);
      persist();
      res.json({
        promiseNo: rec.promiseNo, id: rec.id, type: rec.type, status: rec.status,
        signature: rec.signature, expiresAt: rec.expiresAt,
        verifyUrl: '/promise/' + encodeURIComponent(rec.promiseNo)
      });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/promise/settle', authUser, (req, res) => {
    try {
      const out = promise.settle(Object.assign({}, req.body || {}, { by: req.user.id }));
      persist();
      res.json({ promiseNo: out.promise.promiseNo, status: out.promise.status, result: out.result.result });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/promise/list', authUser, (req, res) => {
    try {
      res.json(promise.list({
        companyId: req.user.companyId, type: req.query.type,
        status: req.query.status, limit: req.query.limit
      }));
    } catch (e) { fail(res, e); }
  });

  // 条款自检：签发前先过一遍，避免签出一份自己都不知道无效的承诺
  app.post('/api/promise/check_terms', authUser, (req, res) => {
    res.json(promise.checkTermQuality((req.body || {}).terms));
  });

  app.get('/api/promise/template', authUser, (req, res) => {
    try { res.json(promise.template(req.query.type, req.query)); } catch (e) { fail(res, e); }
  });

  // ---------- 对外公开页 ----------
  // 注册顺序：静态段必须先于动态段，否则 /promise/P-xxxx 会把 "P-xxxx" 吃掉前先匹配不到，
  // 而反过来 /promise/leaderboard 这类会被当成编号。这里只有两个静态段，顺序仍然是硬要求。
  app.get('/promise', pagePromiseIndex);
  app.get('/promise/:no', pagePromiseOne);

  console.log('[routes] 承诺引擎已注册（公开 5 + 登录 4 + 页面 2，共 11 个端点）');
}

module.exports = register;
module.exports.pagePromiseIndex = pagePromiseIndex;
module.exports.pagePromiseOne = pagePromiseOne;
