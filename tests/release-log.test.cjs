'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { recordRelease, readReleaseLog } = require('../src/core/release-log.cjs');

async function fixture(t) {
  const parent = path.resolve(__dirname, '../.test-tmp');
  await fs.mkdir(parent, { recursive: true });
  const base = await fs.mkdtemp(path.join(parent, 'release-log-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'Obsidian', '更新日志');
  await fs.mkdir(root, { recursive: true });
  return { base, root, env: { FDE_CHANGELOG_DIR: root } };
}

test('同名项目按开发目录隔离，读出日期、版本、分类和验证凭证', async t => {
  const { base, env } = await fixture(t);
  const first = path.join(base, '客户甲', '应用');
  const second = path.join(base, '客户乙', '应用');
  const release = {
    name: '客户工作台', devDir: first, version: 'v2.0.9', date: '2026-12-04',
    changes: [{ category: '问题修复', text: '恢复列表分页' }],
    deliveries: [{ target: '企业平台测试副本', receipt: '隔离测试回执' }]
  };
  await recordRelease(release, env);
  await recordRelease({ ...release, devDir: second, version: '2.0.5' }, env);
  await recordRelease({ ...release, version: '2.0.10' }, env);
  const firstLog = await readReleaseLog(first, env);
  assert.deepEqual(firstLog.releases.map(item => item.version), ['2.0.10', '2.0.9']);
  assert.deepEqual(firstLog.releases[0].changes, release.changes);
  assert.deepEqual(firstLog.releases[0].deliveries, ['2026-12-04 · 企业平台测试副本 · 隔离测试回执']);
  assert.deepEqual((await readReleaseLog(second, env)).releases.map(item => item.version), ['2.0.5']);
  assert.equal((await readReleaseLog(path.join(base, '第三个应用'), env)).status, 'empty');
});

test('重复记录不重写，新增目标和用户编辑在同一 Markdown 中保留', async t => {
  const { base, env } = await fixture(t);
  const input = {
    name: '测试工作台', devDir: path.join(base, '项目'), version: 'v1.2.3', date: '2026-12-03',
    changes: [{ category: '新功能', text: '新增版本日志' }],
    deliveries: [{ target: '开发版', receipt: '测试凭证一' }]
  };
  const first = await recordRelease(input, env);
  assert.equal(first.updated, true);
  const original = await fs.readFile(first.file, 'utf8');
  await fs.writeFile(first.file, '\uFEFF' + original.replace('日期: 2026-12-03', '日期: "2026-12-03"') + '\n## 用户笔记\n\n我的补充说明\n');
  const edited = await fs.readFile(first.file, 'utf8');
  assert.equal((await recordRelease(input, env)).updated, false);
  assert.equal(await fs.readFile(first.file, 'utf8'), edited);
  await recordRelease({ ...input, date: '2026-12-04', deliveries: [{ target: '市场副本', receipt: '测试凭证二' }] }, env);
  const { releases } = await readReleaseLog(input.devDir, env);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].date, '2026-12-03');
  assert.equal(releases[0].changes.length, 1);
  assert.equal(releases[0].deliveries.length, 2);
  assert.match(await fs.readFile(first.file, 'utf8'), /我的补充说明/);
});

test('损坏的 Markdown 显示读取提示，缺失凭证及无效版本不会生成笔记', async t => {
  const { base, env } = await fixture(t);
  const devDir = path.join(base, 'demo');
  const input = { name: '测试', devDir, version: '1.0.0', date: '2026-12-04', changes: [],
    deliveries: [{ target: '隔离副本', receipt: '隔离凭证' }] };
  await assert.rejects(recordRelease({ ...input, deliveries: [] }, env), /凭证/);
  await assert.rejects(recordRelease({ ...input, version: '../1.0.0' }, env), /版本号/);
  await assert.rejects(recordRelease({ ...input, date: '2026-11-31' }, env), /交付日期/);
  const record = await recordRelease(input, env);
  await fs.writeFile(record.file, '损坏内容');
  assert.deepEqual(await readReleaseLog(devDir, env), { status: 'empty', releases: [], unreadable: 1 });
  await assert.rejects(recordRelease(input, env), /日期信息/);
  assert.equal(await fs.readFile(record.file, 'utf8'), '损坏内容');
  assert.equal((await readReleaseLog(devDir, { FDE_TEST: '1' })).status, 'unconfigured');
});
