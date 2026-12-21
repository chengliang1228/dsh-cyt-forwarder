// dsh-cyt-forwarder — Cordis host entry (ESM, 同真实插件 dsh-browser-cdp / dsh-ide-git 形态）。
// 以子进程托管辰运通后端（backend/server.js），数据落本机 data.json；
// AI 默认经 dsh-our-free-model 本机免费网关（推荐免费组，多模型回退）调用，零成本。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// schemastery 是可选依赖：装了就用它渲染设置页 schema，没装（手工拷目录、profile 里也没有）
// 就退回「无 schema」形态——插件照常加载，只是设置要在 cordis.patch.yml 里手写。
// 静态 import 会在缺包时直接让插件加载失败，所以用动态 import + try/catch。
let z = null;
try { z = (await import('@deepseek-ai/schemastery')).default; } catch (_) { z = null; }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'dsh-cyt-forwarder';
const PLUGIN_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || '0.0.0'; } catch (_) { return '0.0.0'; } })();

const DEFAULTS = {
  enabled: true,
  port: 3100,
  dataFile: '',
  seedDemoOnFirstBoot: false,
  aiProvider: 'free-gateway',
  freeGatewayModels: '',
  openBrowserOnStart: true
};

function log(msg){ try{ process.stdout.write('[' + PLUGIN_NAME + '] ' + msg + '\n'); }catch(_){} }
function readJsonSafe(file){ try{ return JSON.parse(fs.readFileSync(file,'utf8')); }catch(_){ return null; } }
// cordis 的 Context 是 Proxy：读取未注入的服务（如 config / onDispose，或 get() 取不到的依赖）
// 会同步抛 `cannot get property "X" without inject`。这些属性都是「有则更好」的可选能力，
// 不该让一次可选读取打断插件激活（0.2.1 正是因 apply 第一行读 ctx.config 抛错而激活失败）。
function safeGet(obj, key){ try{ return obj ? obj[key] : undefined; }catch(_){ return undefined; } }
function safeCall(obj, key, args){ try{ const fn = safeGet(obj, key); return (typeof fn === 'function') ? fn.apply(obj, args || []) : undefined; }catch(_){ return undefined; } }
function dshHome(){ return process.env.DSH_HOME || path.join(os.homedir(), '.dsh'); }

function pluginDataDir(){
  const dir = path.join(dshHome(), 'plugins-data', PLUGIN_NAME);
  try{ fs.mkdirSync(dir, { recursive: true }); }catch(_){}
  return dir;
}

function resolveBackendRoot(){
  const candidates = [path.join(__dirname, '..', 'backend'), path.join(__dirname, '..', '..', 'backend'), path.join(process.cwd(), 'backend')];
  for (const c of candidates){ try{ if (fs.existsSync(path.join(c, 'server.js'))) return c; }catch(_){} }
  return candidates[0];
}

function freeModelSettings(){
  return readJsonSafe(path.join(dshHome(), 'our-free-model', 'settings.json')) || {};
}

function gatewayBase(settings){
  const relay = (settings && settings.chanGateway && settings.chanGateway.relay) || {};
  return 'http://'+(relay.host||'127.0.0.1')+':'+(relay.port||18326)+'/v1';
}
function gatewayKey(settings){
  const relay = (settings && settings.chanGateway && settings.chanGateway.relay) || {};
  return relay.key || process.env.DSH_FREE_RELAY_KEY || '';
}
function recommendedFreeModels(settings){
  const combos = (settings && settings.combos) || [];
  const rec = combos.find(c => c && c.id === 'combo:recommended-free') || combos.find(c => c && /推荐免费/.test(c.name||''));
  if (!rec || !Array.isArray(rec.models)) return [];
  return rec.models.filter(m => typeof m === 'string' && m.indexOf('/') >= 0);
}

function httpJson(method, url, headers, bodyObj, timeoutMs){
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), timeout: timeoutMs || 60000 }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try{ json = JSON.parse(text); }catch(_){} resolve({ status: res.statusCode, json, text }); });
    });
    req.on('timeout', () => { try{ req.destroy(new Error('timeout')); }catch(_){} reject(new Error('timeout')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function discoverGatewayModels(settings, wanted){
  const base = gatewayBase(settings); const key = gatewayKey(settings);
  const list = [];
  try{
    const r = await httpJson('GET', base + '/models', key ? { Authorization: 'Bearer ' + key } : null, null, 10000);
    if (r.json && Array.isArray(r.json.data)){ for (const m of r.json.data){ if (m && m.id) list.push(m.id); } }
  }catch(_){}
  const ordered = []; const pushAll = arr => { for (const x of arr || []){ if (x && ordered.indexOf(x) < 0) ordered.push(x); } };
  const recFree = recommendedFreeModels(settings);
  const idSet = {};
  for (const id of list){ idSet[id] = true; }
  const norm = (m) => idSet[m] ? m : (Object.keys(idSet).find(id => id.endsWith('/' + m) || id === 'our-free-model/' + m) || null);
  const pushNorm = (arr) => { pushAll((arr||[]).map(norm).filter(Boolean)); };
  pushNorm(wanted);
  pushNorm(recFree);
  pushAll(list.filter(id => /our-free-model\//i.test(id) && /free/i.test(id)));
  pushAll(list.filter(id => /free/i.test(id) && id.indexOf('/') >= 0));
  return ordered;
}

async function freeGatewayChat(settings, models, messages, opts){
  const base = gatewayBase(settings); const key = gatewayKey(settings);
  const headers = key ? { Authorization: 'Bearer ' + key } : null;
  let lastErr = null;
  for (const model of models){
    try{
      const r = await httpJson('POST', base + '/chat/completions', headers, { model, messages, max_tokens: (opts && opts.maxTokens) || 1024, temperature: (opts && typeof opts.temperature === 'number') ? opts.temperature : 0.3 }, 60000);
      if (r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message){ return { content: r.json.choices[0].message.content || '', usage: r.json.usage || null, model }; }
      lastErr = new Error('gateway model '+model+' failed: '+((r.json && r.json.error && r.json.error.message) || r.text || ('status '+r.status)).slice(0,300));
    }catch(e){ lastErr = e; }
  }
  throw lastErr || new Error('no gateway model available');
}

function healthOnce(port){
  return new Promise(resolve => {
    // 超时从 3s 收到 1.2s：端口被「会 accept 但不回 HTTP」的进程占住时，
    // 原实现每次探测都等满 3s、重试 25 次 = 75s 卡死插件加载。
    const req = http.get({ hostname: '127.0.0.1', port, path: '/api/health', timeout: 1200 }, res => { let t=''; res.on('data',c=>t+=c); res.on('end',()=>resolve(res.statusCode===200)); });
    req.on('timeout',()=>{ try{req.destroy();}catch(_){} resolve(false); });
    req.on('error',()=>resolve(false));
  });
}
// 探测就绪的同时盯住子进程：后端因端口被占直接退出（EADDRINUSE）时立刻返回失败，
// 而不是白等一整轮重试（实测 84s → 1s 内切到下一个端口）。
async function waitHealth(port, tries, child){
  let exited = false;
  const onExit = () => { exited = true; };
  if (child && typeof child.once === 'function') child.once('exit', onExit);
  let ok = false;
  for (let i=0;i<(tries||25);i++){
    if (exited) break;
    if (await healthOnce(port)) { ok = true; break; }
    if (exited) break;
    await new Promise(r=>setTimeout(r,200));
  }
  if (child && typeof child.removeListener === 'function') child.removeListener('exit', onExit);
  return ok;
}

function openBrowser(url){
  try{
    if (process.platform === 'win32'){ spawn('cmd', ['/c','start','',url], { detached: true, stdio: 'ignore' }).unref(); }
    else if (process.platform === 'darwin'){ spawn('open', [url], { detached: true, stdio: 'ignore' }).unref(); }
    else { spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref(); }
  }catch(_){}
}

function spawnBackend(cfg, settings, gatewayModels, backendRoot, dataFile, logFile){
  // 只监听回环地址：本机管理台不该暴露给同局域网其他机器（服务器部署可自行设 HOST=0.0.0.0）。
  const env = Object.assign({}, process.env, { DATA_FILE: dataFile, PORT: String(cfg.port), HOST: '127.0.0.1' });
  delete env.JWT_SECRET;
  // Electron 宿主（DSH Desktop）下 process.execPath 是 Electron 可执行文件：不显式声明就会
  // 以第二个 Electron 应用启动、启动失败。等价于 dsh-browser-cdp 的 workerEnv() 守卫。
  if (process.versions && process.versions.electron && env.ELECTRON_RUN_AS_NODE === undefined) env.ELECTRON_RUN_AS_NODE = '1';
  // 首次启动（库里还没有任何用户）时允许后端建演示管理员——否则别人机器上 NODE_ENV=production 会拒绝建号、开箱即锁死。仅在空库时生效，登录后应改密。
  try{ const db = readJsonSafe(dataFile); const nUsers = db && db.users ? Object.keys(db.users).length : 0; if (!nUsers) env.ALLOW_SEED_ADMIN = '1'; }catch(_){}
  // 网关不可达/未装免费模型插件时不要把后端焊死在本机网关上：不注入网关 env，AI 退化为官方直连（用户自备 DEEPSEEK_API_KEY）或不可用，其他功能不受影响。
  if (cfg.aiProvider === 'free-gateway' && gatewayModels && gatewayModels.length){
    env.DEEPSEEK_API_BASE = gatewayBase(settings);
    env.DEEPSEEK_API_KEY = gatewayKey(settings) || 'dsh-free-relay';
    env.DEEPSEEK_MODEL = (gatewayModels && gatewayModels[0]) || 'deepseek-flash';
    env.DEEPSEEK_GATEWAY_MODELS = (gatewayModels || []).join(',');
  }
  // 附件落盘目录与密钥文件：默认都在插件包目录内（升级/重装会被覆盖）→ 统一改到数据目录旁，随数据一起备份。
  if (!env.ATTACH_DIR) env.ATTACH_DIR = path.join(path.dirname(dataFile), 'attachments');
  if (!env.SECRET_DIR) env.SECRET_DIR = path.dirname(dataFile);
  const child = spawn(process.execPath, [path.join(backendRoot,'server.js')], { cwd: backendRoot, env, stdio: ['ignore','pipe','pipe'] });
  try{
    const ws = fs.createWriteStream(logFile, { flags: 'a' });
    child.stdout.on('data', d => { try{ ws.write(d); }catch(_){}});
    child.stderr.on('data', d => { try{ ws.write(d); }catch(_){}});
  }catch(_){}
  child.on('exit', (code, signal) => log('后端退出 code='+code+' signal='+signal));
  // 未处理的 'error' 事件会抛成未捕获异常、连带宿主进程一起挂掉（spawn 失败/execPath 不可执行时）。
  child.on('error', (e) => log('后端子进程启动失败：' + (e && e.message)));
  return child;
}

async function startBackend(cfg, settings, gatewayModels){
  const backendRoot = resolveBackendRoot();
  const dataDir = pluginDataDir();
  const dataFile = cfg.dataFile ? path.resolve(cfg.dataFile) : path.join(dataDir, 'data.json');
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  if (!fs.existsSync(dataFile)){
    const demo = path.join(backendRoot, 'data-demo.json');
    if (cfg.seedDemoOnFirstBoot && fs.existsSync(demo)){ fs.copyFileSync(demo, dataFile); log('首次启动：已写入演示数据到 '+dataFile); }
    else fs.writeFileSync(dataFile, '{}');
  }
  const logFile = path.join(dataDir, 'backend.log');
  let child = spawnBackend(cfg, settings, gatewayModels, backendRoot, dataFile, logFile);
  let port = cfg.port; let ok = await waitHealth(port, 25, child);
  if (!ok){
    for (let p2 = cfg.port+1; p2 <= cfg.port+10 && !ok; p2++){
      try{ child.kill(); }catch(_){}
      await new Promise(r=>setTimeout(r,200));
      cfg = Object.assign({}, cfg, { port: p2 }); port = p2;
      child = spawnBackend(cfg, settings, gatewayModels, backendRoot, dataFile, logFile);
      ok = await waitHealth(port, 25, child);
    }
  }
  return { child, port, ok, dataFile, backendRoot, logFile };
}

const state = { config: Object.assign({}, DEFAULTS), started: null, gatewayModels: [] };

function sendJson(res, code, obj){
  try{ const body = Buffer.from(JSON.stringify(obj),'utf8'); res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Content-Length':body.length}); res.end(body); }catch(_){}
}

function registerRoutes(ctx){
  const api = (req, res) => {
    const st = state.started;
    const openUrl = (st && st.ok && st.port) ? ('http://127.0.0.1:' + st.port + '/admin/') : '';
    sendJson(res, 200, { ok: true, plugin: PLUGIN_NAME, version: PLUGIN_VERSION, openUrl, config: state.config, started: st ? { port: st.port, ok: st.ok, dataFile: st.dataFile } : null, gatewayModelsHead: state.gatewayModels.slice(0,5) });
  };
  const mount = (webServer) => {
    try{
      const reg = webServer.register({ kind: 'prefix', path: '/dsh-cyt-forwarder/api', handler: api });
      log('已注册 webServer 路由 /dsh-cyt-forwarder/api');
      return reg;
    }catch(e){ log('路由注册跳过：'+(e && e.message)); return undefined; }
  };
  // 回调是异步触发的，外层 try 接不住，因此回调内部自行兜底。
  const onWebServer = (wctx) => {
    try{
      const ws = safeGet(wctx, 'webServer') || safeCall(ctx, 'get', ['webServer']);
      if (ws) mount(ws);
    }catch(e){ log('路由注册跳过：'+(e && e.message)); }
  };
  try{
    const injectFn = safeGet(ctx, 'inject');
    if (typeof injectFn === 'function'){
      injectFn.call(ctx, ['webServer'], onWebServer);
    } else if (safeGet(ctx, 'webServer')){ mount(safeGet(ctx, 'webServer')); }
    else {
      const routeFn = safeGet(ctx, 'route');
      if (typeof routeFn === 'function') routeFn.call(ctx, '/dsh-cyt-forwarder/api', api);
    }
  }catch(e){ log('路由注册跳过：'+(e && e.message)); }
}

async function apply(ctx, config){
  const cfg = Object.assign({}, DEFAULTS, (config && typeof config === 'object') ? config : {}, safeGet(ctx, 'config') || {});
  state.config = cfg;
  log('辰运通插件加载中… v' + PLUGIN_VERSION);
  registerRoutes(ctx);
  if (!cfg.enabled){ log('已禁用（enabled=false），跳过后端启动'); return; }
  const settings = freeModelSettings();
  const wanted = String(cfg.freeGatewayModels || '').split(',').map(s=>s.trim()).filter(Boolean);
  const gatewayModels = cfg.aiProvider === 'free-gateway' ? await discoverGatewayModels(settings, wanted) : [];
  state.gatewayModels = gatewayModels;
  const started = await startBackend(cfg, settings, gatewayModels);
  state.started = started;
  const first = gatewayModels[0] || '(无)';
  log('辰运通后端 '+started.backendRoot+' port='+started.port+' ok='+started.ok+' data='+started.dataFile);
  if (!started.ok){
    // 顺延 10 个端口仍起不来：给出可操作提示，别让用户只看到一行 ok=false。
    log('后端未能就绪：端口 '+cfg.port+'-'+(cfg.port+10)+' 均不可用或启动失败。请改设置里的「后端端口」，或查看日志 '+started.logFile+' 的末尾报错。');
  }
  log('AI 提供方='+cfg.aiProvider+(cfg.aiProvider==='free-gateway' ? ' 网关='+gatewayBase(settings)+' 首选='+first+' 候选数='+gatewayModels.length : ''));
  if (cfg.openBrowserOnStart && started.ok){ openBrowser('http://127.0.0.1:'+started.port+'/admin/'); }
  const cleanup = () => { try{ started.child.kill(); }catch(_){} };
  const onDispose = safeGet(ctx, 'onDispose');
  if (typeof onDispose === 'function'){ try{ onDispose.call(ctx, cleanup); }catch(_){} }
  else {
    const effect = safeGet(ctx, 'effect');
    if (typeof effect === 'function'){ try{ effect.call(ctx, () => cleanup, PLUGIN_NAME + ': stop backend'); }catch(_){} }
  }
  process.once('exit', cleanup);
}

// 设置页 schema（Cordis/schemastery）：新宿主（0.2.2+）通过插件导出的 Config 渲染配置面板；
// 不导出 Config 时，用户只能在 profile 的 cordis.patch.yml 里手写 config。
const Config = z ? z.object({
  enabled: z.boolean().default(true).description('启用辰运通后端（关 = 不启动，仅保留设置）。'),
  port: z.number().min(1024).max(65535).default(3100).description('后端端口；被占用时自动顺延 +1..+10。'),
  dataFile: z.string().default('').description('本地数据文件路径；留空 = ~/.dsh/plugins-data/dsh-cyt-forwarder/data.json。'),
  seedDemoOnFirstBoot: z.boolean().default(false).description('数据文件为空时写入演示数据（演示管理员 13800000000/admin123）。'),
  aiProvider: z.union(['free-gateway', 'deepseek']).default('free-gateway').description('AI 提供方：free-gateway = 本机免费模型网关（推荐）；deepseek = 官方 API。'),
  freeGatewayModels: z.string().default('').description('免费网关模型，逗号分隔按序回退；留空 = 自动读取网关 /v1/models 并优先含 free 的模型。'),
  openBrowserOnStart: z.boolean().default(true).description('后端就绪后在默认浏览器打开 http://127.0.0.1:<端口>/admin/。')
}) : undefined;

export const name = PLUGIN_NAME;
export { apply, Config, DEFAULTS, freeGatewayChat, discoverGatewayModels, recommendedFreeModels };
export const _state = state;
