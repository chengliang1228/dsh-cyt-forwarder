'use strict';
// 第八期 · 司机 / 报关行免登录收件端 FieldOps（/d/:code、/c/:code）
// ============================================================================
// 为什么要做：执行链（Chain）今天记录"这票货是哪家车队/报关行干的"，
// 但车队司机和报关行操作自己**没有一个收件台**——全部靠微信。
// 结果是 Chain 只能**事后记录**，不能**实时产生**数据。
// 而 TrustScore / 专精矩阵 / PeerTrust 的样本全部依赖这些执行数据。
//
// 一个司机打开链接、点一下"已到厂"，产生的价值是：
//   ① 货代工作台实时看到进度（不用打电话问）；
//   ② 到场时间成为"准点率"的客观锚点，不再是货代自己填的；
//   ③ 装箱照片成为理赔时唯一能拿出手的证据。
//
// 两套并存的地址（刻意保留，不是冗余）：
//   · /api/fieldops/task/*、/api/fieldops/decl/* —— 按角色分开的专用地址，
//     语义直白，司机端与报关端各自调用，当前主用；
//   · /api/field/:code/* —— 统一事件入口，司机与报关行共用一份协议，
//     以后加仓库、理货、海外代理不用再改接口。
//   两者共用同一个收件码索引（data.fieldCodes），不存在两套状态。
//
// 设计约束：
//   · 免登录：司机不会为了看一票货去注册账号。用不可猜测的 10 位 code。
//   · 移动端优先 + 极简 JS：司机在车上、单手、弱网。
//   · 服务端渲染核心信息：AI 爬虫不执行 JS，且弱网下先看到内容。
//   · 所有免登接口按 IP 限流：code 无鉴权，不限流等于可被扫。
//
// 隐私边界：收件页**不展示货主/货代的联系电话**。
//   司机只需要作业信息（地点/时间/箱型），不需要知道这票货是谁的、老板电话多少。
//   把委托方电话推给外部司机，是数据外泄，不是"方便联系"。
// ============================================================================

const crypto = require('crypto');
const { data, persist, genShareCode } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const { RateLimiter } = require('./ratelimit');
const sos = require('./sos');

const envNum = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const fieldIpLimiter = new RateLimiter({
  windowMs: envNum('FIELD_RATE_WINDOW_MS', 10 * 60 * 1000),
  max: envNum('FIELD_RATE_MAX', 150)
});
setInterval(() => fieldIpLimiter.cleanup(), 5 * 60 * 1000).unref();

function fieldGuard(req, res, next) {
  // 2026-12-15：绝不直接读 x-forwarded-for —— 客户端可伪造，每换一个头就换一个限流 key，
  // FIELD_RATE_MAX 形同虚设，10 位分享码可被暴力枚举。与 portal-routes.js:79 portalClientIp
  // 同口径：统一用 req.ip（server.js 按 TRUST_PROXY 显式决定信任几层代理，头注入绕不过）。
  const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
  const hit = fieldIpLimiter.hit('field:' + ip);
  if (!hit.allowed) return res.status(429).json({ error: 'too_many_requests', retryAfter: hit.retryAfter });
  next();
}

const TRK_STATUS_NAMES = { PENDING: '待派车', DISPATCHED: '已派车', LOADING: '装箱中', DONE: '已完成', CANCELLED: '已取消' };
const DEC_STATUS_NAMES = { DRAFT: '草稿', SUBMITTED: '已申报', RELEASED: '已放行', REJECTED: '已退单' };

// 装箱步骤在流程中是第 7 步（idx 6），报关是第 8 步（idx 7）
const STEP_PACKING = 6;
const STEP_CUSTOMS = 7;

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.message) body.message = e.message;
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function num(v, d) { const n = Number(v); return isFinite(n) ? n : (d === undefined ? 0 : d); }

// 司机端 / 报关行免登令牌：复用 store 的权威实现（10 位 CSPRNG，字符集剔除易混淆的 0/O、1/I/L）。
// 原本这里有一份一模一样的实现——保留两份必然漂移，所以收回 store.js 统一提供。
// 注意：这一处**本来就是安全的**（crypto.randomInt + 过期 + 撤销），
// 反倒是门户分享码 /p/:code 用的还是 Math.random；现在两边同标准。
const genCode = genShareCode;

function ensureCollections() {
  if (!data.fieldCodes) data.fieldCodes = {};
  if (!data.fieldEvents) data.fieldEvents = {};
}

/** 取（或创建）某实体的收件码。同一实体复用旧码——已发出的链接不能因重复生成而失效。 */
function ensureCode(refType, refId, companyId, createdBy, days) {
  ensureCollections();
  const cur = Object.values(data.fieldCodes)
    .find(c => c && !c.revoked && c.refType === refType && c.refId === refId);
  if (cur) {
    const want = Date.now() + Math.max(1, Math.min(180, num(days, 14))) * 86400000;
    if (want > (cur.expiresAt || 0)) cur.expiresAt = want; // 续期不换码
    return cur;
  }
  const code = genCode();
  const rec = {
    code, refType, refId, companyId: companyId || '', createdBy: createdBy || '',
    expiresAt: Date.now() + Math.max(1, Math.min(180, num(days, 14))) * 86400000,
    createdAt: Date.now(), usedAt: null, revoked: false
  };
  data.fieldCodes[code] = rec;
  return rec;
}

function lookup(code) {
  ensureCollections();
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  const rec = data.fieldCodes[c];
  if (!rec || rec.revoked) return null;
  if (rec.expiresAt && rec.expiresAt < Date.now()) return null; // 过期即失效，不靠定时任务改写
  return rec;
}

function refOf(rec) {
  if (rec.refType === 'TRUCK') return (data.truckingTasks || {})[rec.refId] || null;
  if (rec.refType === 'CUSTOMS') return (data.customsDecls || {})[rec.refId] || null;
  return null;
}
function projectOf(id) { return (data.projects || {})[id] || null; }
function shipmentOf(id) { return (data.shipments || {})[id] || null; }

function broadcast(pid, entity) {
  try {
    if (global.__broadcast) global.__broadcast(pid, { type: 'changed', projectId: pid, entity, id: pid, at: Date.now() });
  } catch (e) { /* ignore */ }
}

function stampStep(projectId, stepIndex, text) {
  if (!projectId) return;
  const step = Object.values(data.steps || {}).find(s => s && !s.deleted && s.projectId === projectId && s.stepIndex === stepIndex);
  if (!step) return;
  step.note = (step.note ? step.note + ' | ' : '') + text + ' ' + new Date().toLocaleString('zh-CN');
  step.updatedAt = Date.now();
}

/** 每次回传都落一条痕：执行链要"实时产生"，就得先有流水 */
function logFieldEvent(rec, type, payload) {
  ensureCollections();
  const id = 'fe_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const ev = {
    id, code: rec.code, refType: rec.refType, refId: rec.refId,
    type: String(type || '').toUpperCase(), payload: payload || {}, at: Date.now()
  };
  data.fieldEvents[id] = ev;
  const all = Object.values(data.fieldEvents);
  if (all.length > 5000) { // 流水无上限会撑爆 data.json
    all.sort((a, b) => a.at - b.at).slice(0, all.length - 5000).forEach(x => { delete data.fieldEvents[x.id]; });
  }
  return ev;
}

// 司机异常类型：只给司机在现场真会遇到的，不给一整张 SOS 九类表让他选
// sosType 必须是 sos.js SOS_TYPES 里真实存在的键，否则工单建不出来
const DRIVER_ISSUES = [
  { key: 'FACTORY_NOT_READY', name: '工厂未备好', sosType: 'OTHER' },
  { key: 'OVERWEIGHT', name: '货物超重', sosType: 'OVERWEIGHT' },
  { key: 'NO_CONTAINER', name: '提不到箱/箱坏', sosType: 'YARD_NO_BOX' },
  { key: 'TRUCK_BREAKDOWN', name: '车辆故障', sosType: 'TRUCK_BREAKDOWN' },
  { key: 'TRAFFIC', name: '严重堵车/封路', sosType: 'MISS_CUTOFF' },
  { key: 'DOC_MISMATCH', name: '箱号封号对不上', sosType: 'DOC_FIX' }
];

// ==========================================================================
// 页面（服务端渲染 + 最小 JS）
// ==========================================================================
function pageShell(title, bodyHtml) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${title}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1a1d24;padding:14px;max-width:640px;margin:0 auto}
h1{font-size:19px;margin:6px 0 14px;line-height:1.4}
.card{background:#fff;border-radius:12px;padding:14px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,.07)}
.row{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid #f0f1f3}
.row:last-child{border-bottom:0}
.k{color:#6b7280;flex:0 0 92px;font-size:13px}
.v{flex:1;text-align:right;word-break:break-all;font-weight:500}
.badge{display:inline-block;padding:3px 10px;border-radius:20px;font-size:12px;font-weight:600}
.b-wait{background:#fff4e5;color:#b45309}.b-run{background:#e0f2fe;color:#0369a1}
.b-done{background:#dcfce7;color:#15803d}.b-bad{background:#fee2e2;color:#b91c1c}
button{width:100%;padding:14px;margin-top:10px;border:0;border-radius:10px;font-size:16px;font-weight:600;color:#fff;background:#2563eb;cursor:pointer}
button:active{opacity:.82}
button.ghost{background:#fff;color:#374151;border:1px solid #d1d5db}
button.warn{background:#dc2626}
.hint{font-size:12px;color:#6b7280;margin-top:8px;line-height:1.5}
.msg{margin-top:12px;padding:10px;border-radius:8px;font-size:14px;display:none}
.msg.ok{background:#dcfce7;color:#15803d;display:block}
.msg.err{background:#fee2e2;color:#b91c1c;display:block}
select,input,textarea{width:100%;padding:11px;margin-top:8px;border:1px solid #d1d5db;border-radius:8px;font-size:15px;font-family:inherit}
label{display:block;margin-top:12px;font-size:13px;color:#374151;font-weight:600}
.photos{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.photos img{width:74px;height:74px;object-fit:cover;border-radius:8px;border:1px solid #e5e7eb}
</style></head><body>${bodyHtml}</body></html>`;
}

const JS_HELPERS = `
<script>
function post(p,b,cb){fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})}).
then(function(r){return r.json().then(function(j){return {s:r.status,j:j}})}).then(function(o){cb(o.s,o.j)}).
catch(function(){msg('网络异常，请重试','err')})}
function msg(t,k){var m=document.getElementById('msg');if(!m)return;m.className='msg '+(k||'ok');m.textContent=t;m.style.display='block'}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
</script>`;

function truckPage(code) {
  return pageShell('提箱装箱任务', `
<h1>提箱装箱任务</h1>
<div id="box"><div class="card"><div class="hint">正在加载…</div></div></div>
<div id="msg" class="msg"></div>
${JS_HELPERS}
<script>
var CODE=${JSON.stringify(code)};
var SN={PENDING:'待派车',DISPATCHED:'已派车',LOADING:'装箱中',DONE:'已完成',CANCELLED:'已取消'};
var ST={PENDING:'b-wait',DISPATCHED:'b-wait',LOADING:'b-run',DONE:'b-done',CANCELLED:'b-bad'};
function render(t){
  var h='<div class="card">'+
   '<div class="row"><span class="k">任务号</span><span class="v">'+esc(t.taskNo)+'</span></div>'+
   '<div class="row"><span class="k">状态</span><span class="v"><span class="badge '+(ST[t.status]||'b-wait')+'">'+(SN[t.status]||t.status)+'</span></span></div>'+
   '<div class="row"><span class="k">提箱/装货点</span><span class="v">'+esc(t.pickupFrom||'—')+'</span></div>'+
   '<div class="row"><span class="k">送达地</span><span class="v">'+esc(t.destination||'—')+'</span></div>'+
   '<div class="row"><span class="k">要求时间</span><span class="v">'+esc(t.dueText||'—')+'</span></div>'+
   '<div class="row"><span class="k">车牌</span><span class="v">'+esc(t.truckNo||'—')+'</span></div>'+
   (t.cargo?'<div class="row"><span class="k">货物</span><span class="v">'+esc(t.cargo)+'</span></div>':'')+
   (t.note?'<div class="row"><span class="k">备注</span><span class="v">'+esc(t.note)+'</span></div>':'')+
   '</div>';
  if(t.status!=='DONE'&&t.status!=='CANCELLED'){
    h+='<div class="card">'+
      (t.status!=='LOADING'?'<button onclick="act(\\'arrive\\')">我已到达</button>':'')+
      (t.status==='LOADING'?'<button onclick="act(\\'loaded\\')">装箱完成</button>':'')+
      '</div>';
  }
  h+='<div class="card"><label>现场照片（最多8张，单张≤2MB）</label>'+
     '<input type="file" accept="image/*" capture="environment" onchange="up(this)">'+
     '<div class="photos" id="ph">'+(t.photos||[]).map(function(p){return '<img src="'+p+'">'}).join('')+'</div></div>';
  h+='<div class="card"><label>报异常（会立即通知货代）</label>'+
     '<select id="iss">'+${JSON.stringify(DRIVER_ISSUES)}.map(function(i){return '<option value="'+i.key+'">'+i.name+'</option>'}).join('')+'</select>'+
     '<textarea id="note" rows="2" placeholder="补充说明（选填）"></textarea>'+
     '<button class="warn" onclick="iss()">上报异常</button></div>';
  document.getElementById('box').innerHTML=h;
}
function act(a){post('/api/fieldops/task/'+CODE+'/'+a,{},function(s,j){
  if(s<300){msg('已记录');load()}else msg((j&&j.message)||(j&&j.error)||'失败','err')})}
function iss(){post('/api/fieldops/task/'+CODE+'/issue',{issue:document.getElementById('iss').value,note:document.getElementById('note').value},
  function(s,j){if(s<300){msg('已上报，货代会立即收到'+(j.sosNo?('（工单'+j.sosNo+'）'):''));load()}else msg((j&&j.message)||(j&&j.error)||'失败','err')})}
function up(el){var f=el.files&&el.files[0];if(!f)return;if(f.size>2*1024*1024){msg('照片不能超过2MB','err');return}
  var r=new FileReader();r.onload=function(){post('/api/fieldops/task/'+CODE+'/photo',{data:r.result},function(s,j){
    if(s<300){msg('照片已上传');load()}else msg((j&&j.error)||'上传失败','err')})};r.readAsDataURL(f)}
function load(){fetch('/api/fieldops/task/'+CODE).then(function(r){return r.json()}).then(function(o){
  if(o&&o.task)render(o.task);
  else{var m=document.getElementById('msg');m.className='msg err';m.style.display='block';m.textContent=(o&&o.error)||'链接无效或已失效'}})
  .catch(function(){msg('加载失败','err')})}
load();
</script>`);
}

function customsPage(code) {
  return pageShell('报关单证', `
<h1>报关单证</h1>
<div id="box"><div class="card"><div class="hint">正在加载…</div></div></div>
<div id="msg" class="msg"></div>
${JS_HELPERS}
<script>
var CODE=${JSON.stringify(code)};
var SN={DRAFT:'草稿',SUBMITTED:'已申报',RELEASED:'已放行',REJECTED:'已退单'};
var ST={DRAFT:'b-wait',SUBMITTED:'b-run',RELEASED:'b-done',REJECTED:'b-bad'};
function render(d){
  var h='<div class="card">'+
   '<div class="row"><span class="k">单号</span><span class="v">'+esc(d.declNo||'—')+'</span></div>'+
   '<div class="row"><span class="k">状态</span><span class="v"><span class="badge '+(ST[d.status]||'b-wait')+'">'+(SN[d.status]||d.status)+'</span></span></div>'+
   '<div class="row"><span class="k">品名</span><span class="v">'+esc(d.goodsName||'—')+'</span></div>'+
   '<div class="row"><span class="k">HS编码</span><span class="v">'+esc(d.hsCode||'—')+'</span></div>'+
   '<div class="row"><span class="k">一放</span><span class="v">'+esc(d.firstText||'未回传')+'</span></div>'+
   '<div class="row"><span class="k">二放</span><span class="v">'+esc(d.secondText||'未回传')+'</span></div>'+
   '</div>';
  if(d.status==='SUBMITTED'||d.status==='DRAFT'){
    h+='<div class="card"><button class="ghost" onclick="act(\\'first\\')">一放已下</button>'+
       '<button onclick="act(\\'second\\')">二放已下（放行）</button>'+
       '<button class="warn" onclick="act(\\'reject\\')">被退单</button></div>';
  }
  h+='<div class="card"><label>问题反馈</label><textarea id="note" rows="2" placeholder="如：查验、归类存疑、缺资料…"></textarea>'+
     '<button class="ghost" onclick="fb()">提交反馈</button></div>';
  document.getElementById('box').innerHTML=h;
}
function act(a){post('/api/fieldops/decl/'+CODE+'/'+a,{},function(s,j){
  if(s<300){msg('已回传');load()}else msg((j&&j.message)||(j&&j.error)||'失败','err')})}
function fb(){var n=document.getElementById('note').value;if(!n){msg('请先填写','err');return}
  post('/api/fieldops/decl/'+CODE+'/issue',{note:n},function(s,j){msg(s<300?'已提交':'失败',s<300?'ok':'err')})}
function load(){fetch('/api/fieldops/decl/'+CODE).then(function(r){return r.json()}).then(function(o){
  if(o&&o.decl)render(o.decl);
  else{var m=document.getElementById('msg');m.className='msg err';m.style.display='block';m.textContent=(o&&o.error)||'链接无效或已失效'}})
  .catch(function(){msg('加载失败','err')})}
load();
</script>`);
}

// ==========================================================================
module.exports = function register(app) {
  ensureCollections();

  // ——— 页面 ———
  app.get('/d/:code', (req, res) => { res.type('html').send(truckPage(req.params.code)); });
  app.get('/c/:code', (req, res) => { res.type('html').send(customsPage(req.params.code)); });

  // ——— 免登接口统一限流 ———
  app.use('/api/field', fieldGuard);
  app.use('/api/fieldops/task', fieldGuard);
  app.use('/api/fieldops/decl', fieldGuard);

  const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
  const MAX_PHOTOS = 8;
  function photoBytes(b64) {
    const s = String(b64 == null ? '' : b64);
    const i = s.indexOf('base64,');
    return Math.floor((i >= 0 ? s.slice(i + 7) : s).length * 3 / 4);
  }
  function truckView(t) {
    const sh = shipmentOf(t.projectId);
    const p = projectOf(t.projectId);
    return {
      id: t.id, taskNo: t.taskNo || '', status: t.status,
      statusName: TRK_STATUS_NAMES[t.status] || t.status,
      pickupFrom: t.pickupFrom || '', destination: t.destination || '',
      truckNo: t.truckNo || '', driver: t.driver || '',
      dueText: t.pickupAt ? new Date(t.pickupAt).toLocaleString('zh-CN') : '',
      cargo: (sh && (sh.cargoNameCn || sh.cargoDesc)) || '',
      note: t.note || '', photos: (t.photos || []).slice(0, MAX_PHOTOS),
      projectName: p ? p.name : ''
    };
  }
  function declView(d) {
    const p = projectOf(d.projectId);
    return {
      id: d.id, declNo: d.declNo || '', status: d.status,
      statusName: DEC_STATUS_NAMES[d.status] || d.status,
      goodsName: d.goodsName || '', hsCode: d.hsCode || '', customsBroker: d.customsBroker || '',
      // 既给时间戳（程序判定用），也给中文串（页面展示用）
      firstReleaseAt: d.firstReleaseAt || null,
      secondReleaseAt: d.secondReleaseAt || null,
      releasedAt: d.releasedAt || null,
      rejectNote: d.rejectNote || '',
      firstText: d.firstReleaseAt ? new Date(d.firstReleaseAt).toLocaleString('zh-CN') : '',
      secondText: d.secondReleaseAt ? new Date(d.secondReleaseAt).toLocaleString('zh-CN') : '',
      projectName: p ? p.name : ''
    };
  }

  // ——— 专用地址：司机 ———
  app.get('/api/fieldops/task/:code', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      const t = refOf(rec);
      if (!t || t.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      rec.usedAt = Date.now();
      res.json({ task: truckView(t), expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/task/:code/arrive', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      const t = refOf(rec);
      if (!t || t.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      if (t.status === 'CANCELLED') return res.status(409).json({ error: 'task_cancelled', message: '任务已取消' });
      const now = Date.now();
      if (t.status !== 'LOADING') t.status = 'LOADING';
      t.arrivedAt = now; t.updatedAt = now;
      stampStep(t.projectId, STEP_PACKING, '司机已到达');
      logFieldEvent(rec, 'ARRIVED', {});
      persist(); broadcast(t.projectId, 'trucking');
      res.json({ ok: true, task: truckView(t) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/task/:code/loaded', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      const t = refOf(rec);
      if (!t || t.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      // 未到场不能跳到装箱完成——跳过去会让"到场时间"这个准点锚点失真
      if (t.status !== 'LOADING') {
        return res.status(409).json({ error: 'status_transition_not_allowed', message: '请先回传"已到达"' });
      }
      const b = req.body || {};
      const now = Date.now();
      t.status = 'DONE'; t.loadedAt = now; t.completedAt = now; t.updatedAt = now;
      const cn = str(b.containerNo, 20), seal = str(b.sealNo, 40), vgm = num(b.vgmWeight, 0);
      if (cn && t.projectId) {
        const sh = data.shipments[t.projectId] || (data.shipments[t.projectId] = { projectId: t.projectId, boxes: [] });
        const boxes = Array.isArray(sh.boxes) ? sh.boxes : (sh.boxes = []);
        let box = boxes.find(x => x.containerNo === cn);
        if (!box) { box = { containerNo: cn }; boxes.push(box); }
        if (seal) box.sealNo = seal;
        if (vgm > 0) box.vgmWeight = Math.round(vgm); // 车队实重优先于申报值
        sh.updatedAt = now;
      }
      stampStep(t.projectId, STEP_PACKING, '司机确认装箱完成' + (cn ? ('（箱号 ' + cn + '）') : ''));
      logFieldEvent(rec, 'LOADED', { containerNo: cn, sealNo: seal, vgmWeight: vgm });
      persist(); broadcast(t.projectId, 'trucking');
      res.json({ ok: true, task: truckView(t) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/task/:code/photo', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      const t = refOf(rec);
      if (!t || t.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const b64 = String((req.body || {}).data || '');
      if (!b64) return res.status(400).json({ error: 'empty_file' });
      if (photoBytes(b64) > MAX_PHOTO_BYTES) return res.status(413).json({ error: 'file_too_large', message: '单张照片不能超过 2MB' });
      if (!Array.isArray(t.photos)) t.photos = [];
      if (t.photos.length >= MAX_PHOTOS) return res.status(413).json({ error: 'too_many_photos', message: '最多 8 张' });
      t.photos.push(b64);
      t.updatedAt = Date.now();
      logFieldEvent(rec, 'PHOTO', { index: t.photos.length });
      persist(); broadcast(t.projectId, 'trucking');
      res.json({ ok: true, count: t.photos.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/task/:code/issue', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      const t = refOf(rec);
      if (!t || t.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const b = req.body || {};
      const def = DRIVER_ISSUES.find(x => x.key === String(b.issue || '').toUpperCase());
      if (!def) return res.status(400).json({ error: 'bad_issue', message: '未知的异常类型' });
      const note = str(b.note, 300);
      let sosNo = '';
      if (rec.companyId && sos.SOS_TYPES && sos.SOS_TYPES[def.sosType]) {
        try {
          const tkt = sos.create({
            type: def.sosType, companyId: rec.companyId, projectId: t.projectId,
            place: str(t.pickupFrom || t.destination, 60),
            desc: '【司机上报】' + def.name + '（任务 ' + (t.taskNo || t.id) + '）' + (note ? '。' + note : ''),
            contactName: str(t.driver, 60), createdBy: ''
          });
          sosNo = tkt.sosNo;
        } catch (e) { /* SOS 建不出来不能拖垮上报本身 */ }
      }
      const now = Date.now();
      if (!Array.isArray(t.issues)) t.issues = [];
      t.issues.push({ key: def.key, name: def.name, note, sosNo, at: now });
      t.updatedAt = now;
      stampStep(t.projectId, STEP_PACKING, '司机上报异常：' + def.name + (sosNo ? ('（' + sosNo + '）') : ''));
      logFieldEvent(rec, 'ISSUE', { issue: def.key, sosNo });
      persist(); broadcast(t.projectId, 'trucking');
      res.json({ ok: true, sosNo, issue: def.name });
    } catch (e) { fail(res, e); }
  });

  // ——— 专用地址：报关行 ———
  app.get('/api/fieldops/decl/:code', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'CUSTOMS') return res.status(404).json({ error: '链接无效或已失效' });
      const d = refOf(rec);
      if (!d || d.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      rec.usedAt = Date.now();
      res.json({ decl: declView(d), expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/decl/:code/first', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'CUSTOMS') return res.status(404).json({ error: '链接无效或已失效' });
      const d = refOf(rec);
      if (!d || d.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      d.firstReleaseAt = Date.now(); d.updatedAt = Date.now();
      stampStep(d.projectId, STEP_CUSTOMS, '报关行回传：一放已下');
      logFieldEvent(rec, 'FIRST_RELEASE', {});
      persist(); broadcast(d.projectId, 'customs');
      res.json({ ok: true, decl: declView(d) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/decl/:code/second', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'CUSTOMS') return res.status(404).json({ error: '链接无效或已失效' });
      const d = refOf(rec);
      if (!d || d.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const now = Date.now();
      d.secondReleaseAt = now;
      // 二放即放行：同步推进状态机，不让货代再手点一次
      if (d.status === 'SUBMITTED') { d.status = 'RELEASED'; d.releasedAt = now; }
      d.updatedAt = now;
      stampStep(d.projectId, STEP_CUSTOMS, '报关行回传：二放已下（放行）');
      logFieldEvent(rec, 'RELEASED', {});
      persist(); broadcast(d.projectId, 'customs');
      res.json({ ok: true, decl: declView(d) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/decl/:code/reject', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'CUSTOMS') return res.status(404).json({ error: '链接无效或已失效' });
      const d = refOf(rec);
      if (!d || d.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const now = Date.now();
      d.status = 'REJECTED'; d.rejectNote = str((req.body || {}).note, 300); d.updatedAt = now;
      stampStep(d.projectId, STEP_CUSTOMS, '报关行回传：被退单');
      logFieldEvent(rec, 'REJECTED', {});
      persist(); broadcast(d.projectId, 'customs');
      res.json({ ok: true, decl: declView(d) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/decl/:code/issue', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'CUSTOMS') return res.status(404).json({ error: '链接无效或已失效' });
      const d = refOf(rec);
      if (!d || d.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const note = str((req.body || {}).note, 500);
      if (note.length < 2) return res.status(400).json({ error: 'note_too_short', message: '请填写反馈内容' });
      if (!Array.isArray(d.issues)) d.issues = [];
      d.issues.push({ note, at: Date.now() });
      d.updatedAt = Date.now();
      stampStep(d.projectId, STEP_CUSTOMS, '报关行反馈：' + note.slice(0, 40));
      logFieldEvent(rec, 'ISSUE', { note: note.slice(0, 60) });
      persist(); broadcast(d.projectId, 'customs');
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ——— 统一事件入口（司机与报关行共用一份协议） ———
  app.get('/api/field/:code', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec) return res.status(404).json({ error: '链接无效或已失效' });
      const ref = refOf(rec);
      if (!ref || ref.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      rec.usedAt = Date.now();
      const summary = rec.refType === 'TRUCK'
        ? Object.assign({ refType: 'TRUCK' }, truckView(ref))
        : Object.assign({ refType: 'CUSTOMS' }, declView(ref));
      res.json({ summary, expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/field/:code/event', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec) return res.status(404).json({ error: '链接无效或已失效' });
      const ref = refOf(rec);
      if (!ref || ref.deleted) return res.status(404).json({ error: '链接无效或已失效' });
      const b = req.body || {};
      const type = String(b.type || '').toUpperCase();
      // 转发到同一套处理逻辑：统一入口不重复实现，避免两套行为漂移
      const map = {
        TRUCK: { ARRIVED: 'arrive', LOADED: 'loaded' },
        CUSTOMS: { FIRST_RELEASE: 'first', RELEASED: 'second', REJECTED: 'reject' }
      };
      const alias = (map[rec.refType] || {})[type];
      if (type === 'PHOTO') return res.status(400).json({ error: 'use_photo_endpoint' });
      if (type === 'ISSUE') {
        // ISSUE 两边都有，按 refType 走各自实现
        const url = rec.refType === 'TRUCK'
          ? '/api/fieldops/task/' + rec.code + '/issue'
          : '/api/fieldops/decl/' + rec.code + '/issue';
        return res.redirect(307, url);
      }
      if (!alias) return res.status(400).json({ error: 'bad_event_type', message: '未知事件类型' });
      return res.redirect(307, rec.refType === 'TRUCK'
        ? '/api/fieldops/task/' + rec.code + '/' + alias
        : '/api/fieldops/decl/' + rec.code + '/' + alias);
    } catch (e) { fail(res, e); }
  });

  app.post('/api/field/:code/photo', (req, res) => {
    try {
      const rec = lookup(req.params.code);
      if (!rec || rec.refType !== 'TRUCK') return res.status(404).json({ error: '链接无效或已失效' });
      return res.redirect(307, '/api/fieldops/task/' + rec.code + '/photo');
    } catch (e) { fail(res, e); }
  });

  // ——— 登录端：生成收件码 ———
  // 归属校验（2026-11-03）：铸造免登链接=开一条数据出口，必须确认任务/报关单的项目
  // 在当前用户可见范围内，否则任何登录用户可为别家公司生成链接看其作业信息（IDOR）。
  app.get('/api/fieldops/task-link/:id', authUser, (req, res) => {
    try {
      const t = (data.truckingTasks || {})[req.params.id];
      if (!t || t.deleted) throw httpError(404, 'not_found');
      if (!notify.canAccessProject(req.user, t.projectId)) throw httpError(404, 'not_found');
      const rec = ensureCode('TRUCK', t.id, req.user.companyId || '', req.user.id, 14);
      persist();
      res.json({ code: rec.code, url: '/d/' + rec.code, expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/fieldops/decl-link/:id', authUser, (req, res) => {
    try {
      const d = (data.customsDecls || {})[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (!notify.canAccessProject(req.user, d.projectId)) throw httpError(404, 'not_found');
      const rec = ensureCode('CUSTOMS', d.id, req.user.companyId || '', req.user.id, 14);
      persist();
      res.json({ code: rec.code, url: '/c/' + rec.code, expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/truck/:id/code', authUser, (req, res) => {
    try {
      const t = (data.truckingTasks || {})[req.params.id];
      if (!t || t.deleted) throw httpError(404, 'not_found');
      if (!notify.canAccessProject(req.user, t.projectId)) throw httpError(404, 'not_found');
      const rec = ensureCode('TRUCK', t.id, req.user.companyId || '', req.user.id, num((req.body || {}).days, 14));
      persist();
      logOp(req.user, { action: 'FIELD_CODE', entity: 'TRUCKING_TASK', entityId: t.id, summary: '生成司机收件码' });
      persist();  // 2026-12-15：logOp 后补落盘（#11）
      res.json({ code: rec.code, url: '/d/' + rec.code, expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/fieldops/customs/:id/code', authUser, (req, res) => {
    try {
      const d = (data.customsDecls || {})[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (!notify.canAccessProject(req.user, d.projectId)) throw httpError(404, 'not_found');
      const rec = ensureCode('CUSTOMS', d.id, req.user.companyId || '', req.user.id, num((req.body || {}).days, 14));
      persist();
      logOp(req.user, { action: 'FIELD_CODE', entity: 'CUSTOMS_DECL', entityId: d.id, summary: '生成报关行收件码' });
      persist();  // 2026-12-15：logOp 后补落盘（#11）
      res.json({ code: rec.code, url: '/c/' + rec.code, expiresAt: rec.expiresAt });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/fieldops/events', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const rows = Object.values(data.fieldEvents || {})
        .filter(e => { const c = (data.fieldCodes || {})[e.code]; return c && c.companyId === cid; })
        .sort((a, b) => b.at - a.at).slice(0, 200);
      res.json({ events: rows });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/fieldops/issue-types', authUser, (req, res) => {
    res.json({ issues: DRIVER_ISSUES });
  });

  console.log('[routes] 司机/报关行免登录收件端已注册（页面 2 + 免登 9 + 登录 5，共 16 个端点）');
};
