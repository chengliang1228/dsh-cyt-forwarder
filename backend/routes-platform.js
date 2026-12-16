'use strict';
/**
 * 平台运营看板（2026-11-24）—— 用户诉求：辰运通自己的账号要能看到
 * 「购买套餐 / 扩容申请 / 各租户用量」，但自己不充值、不默认看租户业务明细。
 * 2026-11-26：官网留资已下线，本看板不再聚合/返回 leads。
 *
 * 设计边界：
 *   · 只读聚合：GET /api/platform/overview 一个端点返回三类只读数据，全部 requirePlatformOperator。
 *   · 不碰业务明细：只返回公司名/套餐/额度数字，不含订单里的客户、联系人、单证等业务数据。
 *   · 跨公司只读：公司名取 data.companies，租户用量取隔离后的配额字段，绝不出租户业务数据。
 *   · 无写操作：本章不新增任何写端点。
 */
const express = require('express');
const { data } = require('./store');
const auth = require('./auth');
const { authUser, requirePlatformOperator } = auth;
const notify = require('./notify');
const { httpError } = notify;

const PLAN_LABELS = { FREE: '免费版', BASIC: '基础版', PRO: '专业版' };

function gb(bytes) {
  const n = Number(bytes) || 0;
  return Math.round(n / (1024 * 1024 * 1024) * 10) / 10;
}

module.exports = function (app) {
  // 平台运营概览：套餐订单 + 扩容申请 + 租户用量（全部只读、聚合）
  app.get('/api/platform/overview', authUser, requirePlatformOperator, (req, res) => {
    try {
      // ① 套餐订单（跨公司，只读摘要）
      const orders = Object.values(data.paymentOrders || {})
        .filter(o => o && !o.deleted)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 50)
        .map(o => {
          const c = (o.companyId && data.companies) ? data.companies[o.companyId] : null;
          return {
            id: o.id,
            orderNo: o.orderNo || '',
            companyName: (c && c.name) || o.companyName || '—',
            type: o.type || '',
            plan: o.plan || '',
            planLabel: PLAN_LABELS[o.plan] || o.plan || '',
            amountCents: Number(o.amountCents) || 0,
            status: o.status || '',
            createdAt: o.createdAt || 0
          };
        });

      // ② 扩容申请（跨公司，只读摘要）
      const topups = Object.values(data.storageTopups || {})
        .filter(t => t && !t.deleted)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 50)
        .map(t => {
          const c = (t.companyId && data.companies) ? data.companies[t.companyId] : null;
          return {
            id: t.id,
            orderNo: t.orderNo || '',
            companyName: (c && c.name) || '—',
            bytes: Number(t.bytes) || 0,
            bytesGB: gb(t.bytes),
            status: t.status || '',
            createdAt: t.createdAt || 0
          };
        });

      // ③ 租户用量（各公司配额/已用，只读数字；排除平台自有公司自己）
      const tenants = Object.values(data.companies || {})
        .filter(c => c && !c.deleted && !c.isOwner)
        .map(c => {
          const quota = Number(c.storageQuotaBytes) || 0;
          const used = Number(c.storageUsedBytes) || 0;
          return {
            companyId: c.id,
            companyName: c.name || '—',
            plan: c.plan || 'FREE',
            planLabel: PLAN_LABELS[c.plan] || c.plan || 'FREE',
            certStatus: c.certStatus || 'NONE',
            quotaGB: gb(quota),
            usedGB: gb(used),
            usedPct: quota > 0 ? Math.round(used / quota * 100) : 0,
            subAccounts: Object.values(data.users || {}).filter(u => u && u.companyId === c.id && !u.deleted).length
          };
        })
        .sort((a, b) => b.usedGB - a.usedGB);

      res.json({
        ok: true,
        orders,
        topups,
        tenants,
        tenantCount: tenants.length
      });
    } catch (e) {
      throw httpError(500, 'overview_failed', { message: e && e.message });
    }
  });
};
