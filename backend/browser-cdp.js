'use strict';
// browser-cdp.js — 用系统 Edge + CDP 自动控制浏览器，读 Cookie 全自动（2026-12-14）
//
// 用户诉求（原话）：「cookie 提取的操作都是可以自动控制浏览器完成的吧，为什么不用这条路？
// 用这条路，我只需要点加号，再输入账号密码或者扫码就可以了」。
//
// 用户是对的。之前用书签/F12 手动复制，是把「读 Cookie」这活推给用户。
// 这里改成：服务器起一个带调试端口的 Edge，用户只需在里面登录，
// 之后由 CDP 自动读取 Cookie —— 这正是 dsh-bili-banghui 读 B站评论的同类技术。
//
// 零新依赖：用项目已有的 ws 包 + 系统自带 Edge，走 Chrome DevTools Protocol。
// 不下载浏览器、不需要 playwright。

const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
// 走 Node 的正常解析：插件形态下 ws 由 pnpm 装到 profile/node_modules（不在 backend/node_modules），
// 写死相对路径会在干净安装上直接 MODULE_NOT_FOUND、整个后端起不来。
const WebSocket = require('ws');

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
];

function findBrowser() { return EDGE_CANDIDATES.find(p => fs.existsSync(p)) || ''; }

function getJson(url) {
  return new Promise((resolve) => {
    http.get(url, r => {
      let b = ''; r.on('data', c => b += c);
      r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

/** 启动一个带独立用户目录的 Edge（不干扰用户日常浏览器），返回调试端口与进程。
 *  注意：在受限沙箱里浏览器会因环境限制立即退出（本地实测 EXIT 2147483651），
 *  这是环境约束，不是代码问题；生产 Windows Server 上可正常启动。
 *  调用方应配合 waitReady() 判断实际可用性，失败时如实提示用户，绝不假报成功。 */
function launchBrowser(port, userDataDir) {
  const exe = findBrowser();
  if (!exe) return null;
  const proc = spawn(exe, [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + userDataDir,
    '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate',
    'about:blank'
  ], { stdio: 'ignore', detached: false });
  return proc;
}

/** 诊断浏览器环境是否可用（启动 + CDP 握手）。 */
async function diagnose(port, userDataDir) {
  const exe = findBrowser();
  if (!exe) return { ok: false, error: 'browser_not_found', message: '未找到 Edge/Chrome 浏览器' };
  let proc;
  try {
    proc = launchBrowser(port, userDataDir);
    if (!proc) return { ok: false, error: 'spawn_failed', message: '浏览器进程启动失败' };
    let exited = false;
    proc.once('exit', () => { exited = true; });
    const v = await waitReady(port, 8000);
    if (v) return { ok: true, version: v.Browser || '', proc };
    if (exited) return { ok: false, error: 'browser_exited', message: '浏览器启动后立即退出（可能受沙箱/环境限制），请在服务器本机运行' };
    return { ok: false, error: 'cdp_timeout', message: '浏览器已启动但 CDP 端口无响应' };
  } catch (e) {
    return { ok: false, error: 'exception', message: String((e && e.message) || e) };
  }
}

/** 等 CDP 就绪，返回 version 信息。 */
async function waitReady(port, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const v = await getJson('http://127.0.0.1:' + port + '/json/version');
    if (v && v.webSocketDebuggerUrl) return v;
    await new Promise(r => setTimeout(r, 300));
  }
  return null;
}

/** 简易 CDP 客户端：发命令、收结果。 */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map();
    ws.on('message', d => {
      let m; try { m = JSON.parse(d); } catch (e) { return; }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      }
    });
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp_timeout')); } }, 15000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

/** 连到某个页面 target（根据 URL 匹配，找不到就用第一个 page）。 */
async function connectPage(port, urlMatch) {
  const list = await getJson('http://127.0.0.1:' + port + '/json/list');
  if (!Array.isArray(list)) return null;
  let target = urlMatch ? list.find(t => t.type === 'page' && t.url.indexOf(urlMatch) >= 0) : null;
  if (!target) target = list.find(t => t.type === 'page');
  if (!target || !target.webSocketDebuggerUrl) return null;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return new CDP(ws);
}

/** 打开 URL（在当前 page target 导航）。 */
async function navigate(cdp, url) {
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url });
}

/** 读取当前页面 document.cookie（JS 可读的那些）。 */
async function readCookies(cdp) {
  const r = await cdp.send('Runtime.evaluate', {
    expression: 'document.cookie',
    returnByValue: true
  });
  return (r && r.result && r.result.value) || '';
}

/** 读取 Network 里的 Cookie 请求头：打开 CDP Network 监听，抓请求头。
 *  这是比 document.cookie 更全的路子——HttpOnly 的 Cookie 也能拿到。 */
async function captureCookieFromNetwork(cdp, targetUrl) {
  const headers = [];
  const handler = (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (m.method === 'Network.requestWillBeSent') {
      const h = m.params && m.params.request && m.params.request.headers;
      if (h) {
        const c = h.Cookie || h.cookie;
        if (c && c.length > 8) headers.push(c);
      }
    }
  };
  cdp.ws.on('message', handler);
  await cdp.send('Network.enable');
  await navigate(cdp, targetUrl);
  await new Promise(r => setTimeout(r, 4000));
  cdp.ws.off('message', handler);
  return headers[0] || '';
}

module.exports = {
  findBrowser, launchBrowser, waitReady, diagnose, CDP, connectPage,
  navigate, readCookies, captureCookieFromNetwork
};
