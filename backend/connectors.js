'use strict';
// connectors.js — 统一连接器注册表（2026-11-30）
//
// 把两类外部网站收敛成「连接器」视图，前端按 WorkBuddy 连接器卡片风格渲染：
//   1. 交易平台（public-links.js）：订舱/拖车/报关/保险/外汇/跟踪/HS —— 打开即用，免登录外链。
//      只收录「能真正下单交易」的平台，不收录只能查参考价的资讯站（沿用 public-links 原则）。
//   2. 社媒获客平台（social-platforms.js）：A 档需用户授权后才能自动触达（状态 auth）；
//      B/C 档免登，Agent 出内容人工发布（状态 ready）。
//
// 设计原则（务必保持）：
//   1. 纯数据 + 纯函数：不读文件、不发请求、不依赖 process.env，require 即用、单测可直测。
//   2. 不臆造状态：状态只由数据源推导（A 档→auth，其余→ready），不假装「已连通外部 API」。
//   3. url 全部来自两份白名单源，本模块不新造任何网址。

const { LINKS } = require('./public-links');
const social = require('./social-platforms');
// 2026-12-14：只有 social-fetch 真正实现了抓取的平台才可承诺「登录后自动抓取」，
// 其余平台的「+」只打开官网，不给用户留「连上就能自动扫」的错误预期。
let SCANNABLE = [];
try { SCANNABLE = require('./social-fetch').platformKeys(); } catch (e) { SCANNABLE = []; }

const GROUP_LABEL = {
  ocean: '订舱', truck: '订拖车', customs: '报关', insurance: '保险',
  fx: '外汇', tracking: '跟踪', hs: 'HS 编码',
  socialA: '社媒获客 · 自动触达', socialB: '社媒获客 · 辅助开发', socialC: '社媒获客 · 情报筛选'
};

const STATUS_LABEL = {
  ready: '免登可用',   // 打开即用，无需任何授权
  auth: '需授权'       // 有官方触达能力，但要用户提供授权后才可自动发送
};

/** slug：交易平台按 名称+组 生成稳定 key（同站可出现在多组，如 SynconHub） */
function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '');
}

/** 交易平台 → 连接器（全部 ready：免登外链，打开即用） */
function tradeConnectors() {
  const out = [];
  for (const kind of Object.keys(LINKS)) {
    (LINKS[kind] || []).forEach((d, i) => {
      out.push({
        key: 'trade-' + kind + '-' + (slug(d.name) || i),
        name: String(d.name || ''),
        desc: String(d.note || ''),
        group: kind,
        groupLabel: GROUP_LABEL[kind] || kind,
        kind: 'trade',
        status: 'ready',
        statusLabel: STATUS_LABEL.ready,
        url: String(d.url || ''),
        tier: ''
      });
    });
  }
  return out;
}

/** 社媒平台 → 连接器。A 档 = auth（需授权），B/C 档 = ready（免登，Agent 出内容人工发） */
function socialConnectors() {
  // 连接器页面分组顺序固定 A→B→C（与活动渠道的国内优先顺序无关）：
  // social-platforms.js 为「客户开发」按国内习惯重排过，这里按档位重排以稳定连接器分组。
  const tierOrder = { A: 0, B: 1, C: 2 };
  return social.PLATFORMS.slice()
    .sort((a, b) => (tierOrder[a.tier] - tierOrder[b.tier]) || 0)
    .map(p => ({
      key: 'social-' + p.key,
      name: p.name,
      desc: p.note,
      group: 'social' + p.tier,
      groupLabel: GROUP_LABEL['social' + p.tier],
      kind: 'social',
      status: p.tier === 'A' ? 'auth' : 'ready',
      statusLabel: p.tier === 'A' ? STATUS_LABEL.auth : STATUS_LABEL.ready,
      url: String(p.url || ''),
      tier: p.tier,
      scannable: SCANNABLE.indexOf(p.key) >= 0,
      caps: Array.isArray(p.caps) ? p.caps.slice() : []
    }));
}

/**
 * 统一连接器清单（分组顺序固定：社媒 A→B→C 在前，交易平台在后——获客是 Agent 主场景）。
 * @returns {Array<{key,name,desc,group,groupLabel,kind,status,statusLabel,url,tier}>}
 */
function listConnectors() {
  return socialConnectors().concat(tradeConnectors());
}

/** 汇总分组（供前端分组渲染与「一键全部打开」），顺序即展示顺序 */
function listGroups() {
  const seen = new Map();
  listConnectors().forEach(c => {
    if (!seen.has(c.group)) seen.set(c.group, { group: c.group, label: c.groupLabel, count: 0 });
    seen.get(c.group).count++;
  });
  return Array.from(seen.values());
}

function byKey(key) {
  return listConnectors().find(c => c.key === key) || null;
}

module.exports = { listConnectors, listGroups, byKey, GROUP_LABEL, STATUS_LABEL };
