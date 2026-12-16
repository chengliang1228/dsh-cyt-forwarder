'use strict';
// social-platforms.js — 内置获客平台清单（2026-12-07 按国内货代习惯精简）
//
// 客群定位：中国国内货代，运国内货物出口，货主是国内出口工厂/外贸公司/跨境卖家，
// 外加同行货代转介绍。不是海外进口商。
//
// 排序原则（国内习惯，用户一眼就能按使用频率找到）：
//   情报筛选（企查查/海关数据/招聘反推）→ 内容获客（抖音/小红书/视频号/知乎/B站）
//   → 同行圈子（福步/运去哪/搜航网）→ 国内沟通（企业微信/邮件）
//   → 跨境卖家（阿里国际站/中国制造网/亚马逊/Temu/Walmart）
//   → 出海专用（LinkedIn/WhatsApp/TikTok/YouTube/FB/IG/X，沉到最后）
//
// scene 字段：'国内' = 国内货主开发直接用；'出海' = 仅服务客户出海时用，国内获客不用。
// 合规：B 档不自动私信，Agent 出方案+话术、人工发布后回填；不夸大能力。

const PLATFORMS = [
  // ===== 国内常用 · 情报筛选（先锁定有出口需求的国内企业）=====
  { key: 'qcc', url: 'https://www.qcc.com', name: '企查查/爱企查', tier: 'C', scene: '国内', caps: ['draft'],
    note: '首选：筛国内带进出口权+海关报关记录的企业，按地区/品类锁定货主' },
  { key: 'customs_data', url: 'http://stats.customs.gov.cn', name: '海关数据', tier: 'C', scene: '国内', caps: ['draft'],
    note: '官方统计按 HS/国别/省份汇总（无企业名与联系人）；企业级出货数据需用商业数据源' },
  { key: 'jobs', url: 'https://www.zhaopin.com', name: '招聘平台反推', tier: 'C', scene: '国内', caps: ['draft'],
    note: '搜国内「外贸跟单员/单证员/亚马逊运营」岗位，反推有出货需求的扩张企业' },

  // ===== 国内常用 · 内容获客 =====
  { key: 'douyin', url: 'https://www.douyin.com', name: '抖音', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '搜「出口工厂/外贸公司/跨境卖家」，私信有出货需求者；发布海运避坑干货' },
  { key: 'xiaohongshu', url: 'https://www.xiaohongshu.com', name: '小红书', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '「海运避坑指南」「出口订舱流程」等干货吸引国内货主主动询价' },
  { key: 'wechat_channels', url: 'https://channels.weixin.qq.com', name: '微信视频号', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '私域获客主阵地，承接抖音/小红书导来的国内货主与同行' },
  { key: 'zhihu', url: 'https://www.zhihu.com', name: '知乎', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '回答「出口海运流程/报关/货代怎么选」建立专家人设，长尾引流国内货主' },
  { key: 'bilibili', url: 'https://www.bilibili.com', name: 'Bilibili', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '中长视频讲透截关/清关/特种柜，面向国内货主建立专业信任' },
  // 2026-12-14 新增：微博（支持扫码登录，实测 login.sina.com.cn 接口可用）
  { key: 'weibo', url: 'https://weibo.com', name: '微博', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '外贸/物流话题讨论多，货主与同行都会在评论区问「哪家货代靠谱」' },

  // ===== 国内常用 · 同行转介绍 =====
  { key: 'fob', url: 'https://bbs.fobshanghai.com', name: '福步外贸论坛', tier: 'B', scene: '国内', caps: ['draft', 'manual'],
    note: '国内货代与外贸人聚集地，同行转介绍与货主答疑的主渠道' },
  { key: 'yqn', url: 'https://www.yqn.com', name: '运去哪（同行平台）', tier: 'C', scene: '国内', caps: ['draft', 'manual'],
    note: '同行货代聚集的订舱平台，可做运价协同与航线互补的转介绍' },
  { key: 'sofreight', url: 'https://www.sofreight.com', name: '搜航网（同行平台）', tier: 'C', scene: '国内', caps: ['draft', 'manual'],
    note: '同行比价与订舱平台，适合找航线互补的货代伙伴' },

  // ===== 国内常用 · 沟通触达 =====
  { key: 'wecom', url: 'https://work.weixin.qq.com', name: '企业微信', tier: 'A', scene: '国内', caps: ['draft', 'manual'],
    note: '国内货主与同行的主要沟通工具；Agent 出加人话术和跟进话术，人工发送' },
  { key: 'email', url: '', name: '邮件开发信', tier: 'A', scene: '国内', caps: ['draft', 'autoSend'],
    note: '复用集成中心邮件通道，给国内出口企业/同行发个性化开发信' },

  // ===== 国内常用 · 跨境卖家（出口物流需求）=====
  { key: 'alibaba', url: 'https://www.alibaba.com', name: '阿里巴巴国际站', tier: 'C', scene: '国内', caps: ['draft'],
    note: '平台上的中国供应商就是潜在国内货主，筛高频出口企业推优势航线' },
  { key: 'made_in_china', url: 'https://www.made-in-china.com', name: '中国制造网', tier: 'C', scene: '国内', caps: ['draft'],
    note: '筛国内出口工厂/外贸公司，生成突出通关与航线能力的开发话术' },
  { key: 'amazon', url: 'https://www.amazon.com', name: '亚马逊卖家', tier: 'C', scene: '国内', caps: ['draft'],
    note: '国内跨境卖家做 FBA 头程/海外仓补货，换货代频率高' },
  { key: 'temu', url: 'https://www.temu.com', name: 'Temu 卖家', tier: 'C', scene: '国内', caps: ['draft'],
    note: '国内跨境卖家的物流需求挖掘' },
  { key: 'walmart', url: 'https://marketplace.walmart.com', name: 'Walmart 卖家', tier: 'C', scene: '国内', caps: ['draft'],
    note: '国内跨境卖家的物流需求挖掘' },

  // ===== 出海专用（仅当国内货主要找海外买家/做海外品牌曝光时用，国内获客不用）=====
  { key: 'linkedin', url: 'https://www.linkedin.com', name: 'LinkedIn 领英', tier: 'A', scene: '出海', caps: ['draft'],
    note: '仅用于服务客户出海/找海外买家场景；国内货主开发不用此渠道' },
  { key: 'whatsapp', url: 'https://web.whatsapp.com', name: 'WhatsApp', tier: 'A', scene: '出海', caps: ['draft'],
    note: '仅在为国内货主对接海外买方时使用，需用户提供 Business 账号；不用于国内获客' },
  { key: 'tiktok', url: 'https://www.tiktok.com', name: 'TikTok', tier: 'B', scene: '出海', caps: ['draft', 'manual'],
    note: '仅用于客户出海品牌曝光；国内货主开发不用此渠道' },
  { key: 'youtube', url: 'https://www.youtube.com', name: 'YouTube', tier: 'B', scene: '出海', caps: ['draft', 'manual'],
    note: '仅用于客户出海品牌曝光；国内货主开发不用此渠道' },
  { key: 'facebook', url: 'https://www.facebook.com', name: 'Facebook', tier: 'B', scene: '出海', caps: ['draft', 'manual'],
    note: '仅用于客户出海场景；国内货主开发不用此渠道' },
  { key: 'instagram', url: 'https://www.instagram.com', name: 'Instagram', tier: 'B', scene: '出海', caps: ['draft', 'manual'],
    note: '仅用于客户出海场景；国内货主开发不用此渠道' },
  { key: 'x', url: 'https://x.com', name: 'X (Twitter)', tier: 'B', scene: '出海', caps: ['draft', 'manual'],
    note: '仅用于客户出海场景；国内货主开发不用此渠道' }
];

const TIER_LABEL = {
  A: '自动触达（需授权）',
  B: '辅助开发（Agent 出内容，人工发布）',
  C: '情报筛选（不自动触达）'
};
const SCENE_LABEL = { 国内: '国内获客', 出海: '出海专用' };
function byKey(key) { return PLATFORMS.find(p => p.key === key) || null; }
function isDomestic(p) { return (p && p.scene) !== '出海'; }

module.exports = { PLATFORMS, TIER_LABEL, SCENE_LABEL, byKey, isDomestic };
