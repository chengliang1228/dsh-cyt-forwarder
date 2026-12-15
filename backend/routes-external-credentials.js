'use strict';
// routes-external-credentials.js — 外部凭证状态只读 API（2026-12-14）
// 只回「配了没」，绝不回明文；管理员可看，主账户可看（便于运营排查）。
const { authUser, adminOnly } = require('./auth');
const creds = require('./external-credentials');

module.exports = function register(app) {
  app.get('/api/external-credentials', authUser, adminOnly, (req, res) => {
    res.json({ items: creds.list(process.env), summary: creds.summary(process.env) });
  });
  console.log('[routes] 外部凭证状态 API 已注册');
};
