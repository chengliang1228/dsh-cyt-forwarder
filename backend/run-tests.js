#!/usr/bin/env node
/* backend/run-tests.js —— 跨平台测试聚合器（替代 npm 默认 shell 的 bash for-loop，规避 Windows cmd.exe 不兼容）
 * 行为：依次运行 ../tests/test-*.js 每个文件，继承其 stdout/stderr，汇总每个文件的退出码，
 *       任一个失败则最终以非 0 退出；并打印「文件级」汇总，便于 CI 定位。
 * 用法：node run-tests.js   （或 npm test）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TEST_DIR = path.join(__dirname, '..', 'tests');
const files = fs.readdirSync(TEST_DIR)
  .filter(f => /^test-.*\.js$/.test(f))
  .sort()
  .map(f => path.join(TEST_DIR, f));

console.log('发现 ' + files.length + ' 个测试文件：');
files.forEach(f => console.log('  - ' + path.basename(f)));

let failed = [];
for (const f of files) {
  console.log('\n──────── 运行 ' + path.basename(f) + ' ────────');
  // 注入 NODE_PATH：测试文件位于 ../tests，其直接 require('jsonwebtoken') 等后端依赖时，
  // 需指向 backend/node_modules（NODE 模块解析不会跨过 backend 目录）。否则 npm test 下
  // test-membership.js 等会抛 Cannot find module 'jsonwebtoken'。
  const r = spawnSync(process.execPath, [f], {
    cwd: __dirname,
    stdio: 'inherit',
    env: Object.assign({}, process.env, { NODE_PATH: path.join(__dirname, 'node_modules') })
  });
  const code = r.status === null ? 1 : r.status;
  if (code !== 0) failed.push({ file: path.basename(f), code });
}

console.log('\n════════ 测试聚合汇总 ────────');
console.log('通过：' + (files.length - failed.length) + ' / 共 ' + files.length + ' 个文件');
if (failed.length) {
  console.log('失败：');
  failed.forEach(x => console.log('  ✗ ' + x.file + ' (exit ' + x.code + ')'));
  process.exit(1);
} else {
  console.log('全部通过 ✓');
  process.exit(0);
}
