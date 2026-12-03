'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ObsidianProjects } = require('../src/core/obsidian-projects.cjs');

test('Obsidian 只列项目目录、只加载当前项目，预览回读新正文而不写入项目文件', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fde-obsidian-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.obsidian'));
  await fs.mkdir(path.join(root, '甲项目', '日报'), { recursive: true });
  await fs.mkdir(path.join(root, '乙项目'));
  const overview = path.join(root, '甲项目', '项目概览.md');
  const report = path.join(root, '甲项目', '日报', '2026-12-03.md');
  await fs.writeFile(overview, '# 甲项目概览');
  await fs.writeFile(report, '# 日报初稿');
  await fs.writeFile(path.join(root, '乙项目', '项目概览.md'), '# 乙项目的正文');
  const archive = new ObsidianProjects(root);
  const projects = await archive.projects();
  assert.equal(projects.length, 2);
  const { id } = projects.find(project => project.name === '甲项目');
  const snapshot = await archive.view({ view: 'overview' }, id);
  assert.equal(snapshot.projects.find(project => project.id === id).markdown, '# 甲项目概览');
  assert.ok(!JSON.stringify(snapshot).includes('乙项目的正文'));
  const filesView = await archive.view({ view: 'files' }, id);
  assert.ok(!JSON.stringify(filesView).includes('日报初稿'));
  const row = filesView.projects.find(project => project.id === id).files.find(file => file.relativePath === '日报/2026-12-03.md');
  assert.equal((await archive.preview(id, row.id)).text, '# 日报初稿');
  await fs.writeFile(report, '# 在 Obsidian 修改日报');
  assert.equal((await archive.preview(id, row.id)).text, '# 在 Obsidian 修改日报');
  await assert.rejects(() => archive.preview(id, Buffer.from('../乙项目/项目概览.md').toString('base64url')), /路径无效/);
  assert.equal(await fs.readFile(report, 'utf8'), '# 在 Obsidian 修改日报');
  assert.deepEqual((await fs.readdir(root)).sort(), ['.obsidian', '乙项目', '甲项目'].sort());
});

test('Obsidian 路径缺失时明确报错，空项目目录可以正常打开', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fde-obsidian-empty-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await new ObsidianProjects(root).view({ view: 'overview' });
  assert.deepEqual(result.projects, []);
  await assert.rejects(() => new ObsidianProjects(path.join(root, 'missing')).projects(), /无法打开/);
});
