// dsh-yangshan-forwarder — Cordis host entry (ESM, 同真实插件 dsh-browser-cdp / dsh-ide-git 形态）。
// 以子进程托管辰运通后端（backend/server.js），数据落本机 data.json；
// AI 默认经 dsh-our-free-model 本机免费网关（推荐免费组，多模型回退）调用，零成本。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  enabled: true,
  port: 3100,
  dataFile: '',
  seedDemoOnFirstBoot: false,
  aiProvider: 'free-gateway',
  freeGatewayModels: '',
  openBrowserOnStart: true
};

function log(msg){ try{ process.stdout.write('[dsh-yangshan-forwarder] '+msg+'\n'); }catch(_){} }
function readJsonSafe(file){ try{ return JSON.parse(fs.readFileSync(file,'utf8')); }catch(_){ return null; } }
function dshHome(){ return process.env.DSH_HOME || path.join(os.homedir(), '.dsh'); }

function pluginDataDir(){
  const dir = path.join(dshHome(), 'plugins-data', 'dsh-yangshan-forwarder');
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
    const req = http.get({ hostname: '127.0.0.1', port, path: '/api/health', timeout: 3000 }, res => { let t=''; res.on('data',c=>t+=c); res.on('end',()=>resolve(res.statusCode===200)); });
    req.on('timeout',()=>{ try{req.destroy();}catch(_){} resolve(false); });
    req.on('error',()=>resolve(false));
  });
}
async function waitHealth(port, tries){
  for (let i=0;i<(tries||40);i++){ if (await healthOnce(port)) return true; await new Promise(r=>setTimeout(r,300)); }
  return false;
}

function openBrowser(url){
  try{
    if (process.platform === 'win32'){ spawn('cmd', ['/c','start','',url], { detached: true, stdio: 'ignore' }).unref(); }
    else if (process.platform === 'darwin'){ spawn('open', [url], { detached: true, stdio: 'ignore' }).unref(); }
    else { spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref(); }
  }catch(_){}
}

function spawnBackend(cfg, settings, gatewayModels, backendRoot, dataFile, logFile){
  const env = Object.assign({}, process.env, { DATA_FILE: dataFile, PORT: String(cfg.port) });
  delete env.JWT_SECRET;
  // 首次启动（库里还没有任何用户）时允许后端建演示管理员——否则别人机器上 NODE_ENV=production 会拒绝建号、开箱即锁死。仅在空库时生效，登录后应改密。
  try{ const db = readJsonSafe(dataFile); const nUsers = db && db.users ? Object.keys(db.users).length : 0; if (!nUsers) env.ALLOW_SEED_ADMIN = '1'; }catch(_){}
  // 网关不可达/未装免费模型插件时不要把后端焊死在本机网关上：不注入网关 env，AI 退化为官方直连（用户自备 DEEPSEEK_API_KEY）或不可用，其他功能不受影响。
  if (cfg.aiProvider === 'free-gateway' && gatewayModels && gatewayModels.length){
    env.DEEPSEEK_API_BASE = gatewayBase(settings);
    env.DEEPSEEK_API_KEY = gatewayKey(settings) || 'dsh-free-relay';
    env.DEEPSEEK_MODEL = (gatewayModels && gatewayModels[0]) || 'deepseek-flash';
    env.DEEPSEEK_GATEWAY_MODELS = (gatewayModels || []).join(',');
  }
  const child = spawn(process.execPath, [path.join(backendRoot,'server.js')], { cwd: backendRoot, env, stdio: ['ignore','pipe','pipe'] });
  try{
    const ws = fs.createWriteStream(logFile, { flags: 'a' });
    child.stdout.on('data', d => { try{ ws.write(d); }catch(_){}});
    child.stderr.on('data', d => { try{ ws.write(d); }catch(_){}});
  }catch(_){}
  child.on('exit', (code, signal) => log('后端退出 code='+code+' signal='+signal));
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
  let port = cfg.port; let ok = await waitHealth(port, 25);
  if (!ok){
    for (let p2 = cfg.port+1; p2 <= cfg.port+10 && !ok; p2++){
      try{ child.kill(); }catch(_){}
      await new Promise(r=>setTimeout(r,300));
      cfg = Object.assign({}, cfg, { port: p2 }); port = p2;
      child = spawnBackend(cfg, settings, gatewayModels, backendRoot, dataFile, logFile);
      ok = await waitHealth(port, 25);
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
    sendJson(res, 200, { ok: true, plugin: 'dsh-yangshan-forwarder', version: '0.1.0', config: state.config, started: state.started ? { port: state.started.port, ok: state.started.ok, dataFile: state.started.dataFile } : null, gatewayModelsHead: state.gatewayModels.slice(0,5) });
  };
  try{
    if (ctx && ctx.webServer && typeof ctx.webServer.register === 'function'){
      ctx.webServer.register({ kind: 'prefix', path: '/dsh-yangshan-forwarder/api', handler: api });
      log('已注册 webServer 路由 /dsh-yangshan-forwarder/api');
    } else if (ctx && typeof ctx.route === 'function'){ ctx.route('/dsh-yangshan-forwarder/api', api); }
  }catch(e){ log('路由注册跳过：'+(e && e.message)); }
}

async function apply(ctx){
  const cfg = Object.assign({}, DEFAULTS, (ctx && ctx.config) || {});
  state.config = cfg;
  log('辰运通插件加载中…');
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
  log('AI 提供方='+cfg.aiProvider+(cfg.aiProvider==='free-gateway' ? ' 网关='+gatewayBase(settings)+' 首选='+first+' 候选数='+gatewayModels.length : ''));
  if (cfg.openBrowserOnStart && started.ok){ openBrowser('http://127.0.0.1:'+started.port+'/admin/'); }
  const cleanup = () => { try{ started.child.kill(); }catch(_){} };
  if (ctx && typeof ctx.onDispose === 'function'){ try{ ctx.onDispose(cleanup); }catch(_){} }
  else if (ctx && typeof ctx.effect === 'function'){ try{ ctx.effect(() => cleanup, 'dsh-yangshan-forwarder: stop backend'); }catch(_){} }
  process.once('exit', cleanup);
}

export const name = 'dsh-yangshan-forwarder';
export { apply, DEFAULTS, freeGatewayChat, discoverGatewayModels, recommendedFreeModels };
export const _state = state;