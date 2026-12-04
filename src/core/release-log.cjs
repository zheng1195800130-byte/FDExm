'use strict';

const fs = require('node:fs/promises');
const { COPYFILE_EXCL } = require('node:fs').constants;
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');

const categories = ['新功能', '优化提升', '问题修复'];
const deliveryHeading = '交付记录';
const maxBytes = 256 * 1024;
const versionPattern = /^(\d+(?:\.\d+){1,3}(?:-[a-z\d][a-z\d.-]{0,39})?(?:\+[a-z\d][a-z\d.-]{0,39})?)$/i;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function projectFolderName(devDir) {
  if (typeof devDir !== 'string' || !path.isAbsolute(devDir)) throw new Error('须填写 FDE 已关联的开发目录绝对路径');
  const resolved = path.resolve(devDir);
  const identity = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const name = path.basename(identity).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').slice(0, 64) || 'project';
  return name + '__' + createHash('sha256').update(identity).digest('hex').slice(0, 20);
}

function versionNumber(value) {
  const version = typeof value === 'string' ? value.trim().replace(/^v/i, '') : '';
  if (!versionPattern.test(version)) throw new Error('版本号格式无效');
  return version;
}

function releaseDate(date) {
  if (typeof date !== 'string' || !datePattern.test(date) || !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date) throw new Error('交付日期应为有效的 YYYY-MM-DD');
  return date;
}

function plainLine(value, label, max = 600) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\r\n\x00-\x1f]/.test(value.trim())) {
    throw new Error(label + '应为一行有效文字');
  }
  return value.trim();
}

async function configuredDirectory(env = process.env) {
  if (env.FDE_CHANGELOG_DIR?.trim()) return env.FDE_CHANGELOG_DIR.trim();
  if (env.FDE_TEST === '1') return '';
  const file = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'fde-release-log.json');
  try {
    if ((await fs.stat(file)).size > 16384) throw new Error('设置文件过大');
    const config = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (typeof config?.directory !== 'string' || !config.directory.trim()) throw new Error('缺少目录');
    return config.directory.trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('产品更新日志目录配置无法读取');
    return '';
  }
}

async function projectDirectory(root, devDir, create = false) {
  if (!path.isAbsolute(root)) throw new Error('产品更新日志目录须为绝对路径');
  const base = await fs.realpath(root);
  const directory = path.join(base, projectFolderName(devDir));
  if (create) await fs.mkdir(directory, { recursive: true });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(directory, await fs.realpath(directory))) {
    throw new Error('项目更新日志目录无效');
  }
  return directory;
}

async function readNote(file) {
  const stat = await fs.lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) throw new Error('更新日志文件无效');
  return fs.readFile(file, 'utf8');
}

function noteLines(text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') throw new Error('更新日志缺少日期信息');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error('更新日志缺少日期信息');
  const dateProperty = lines.slice(1, end).find(line => /^日期:\s*/.test(line));
  const date = releaseDate(dateProperty?.slice(3).trim().replace(/^(['"])(.*)\1$/, '$2'));
  return { lines, date };
}

function sectionRange(lines, heading) {
  const index = lines.findIndex(line => line.trim() === '## ' + heading);
  if (index < 0) return null;
  let end = lines.findIndex((line, i) => i > index && /^#{1,2}\s/.test(line));
  if (end < 0) end = lines.length;
  return { start: index + 1, end };
}

function sectionItems(lines, heading) {
  const range = sectionRange(lines, heading);
  return range ? lines.slice(range.start, range.end).flatMap(line => {
    const match = line.match(/^[-*+]\s+(.+?)\s*$/);
    return match ? [match[1]] : [];
  }) : [];
}

function mergeSection(lines, heading, additions) {
  const existing = new Set(sectionItems(lines, heading));
  const unique = [...new Set(additions)].filter(item => !existing.has(item));
  if (!unique.length) return;
  const range = sectionRange(lines, heading);
  const bullets = unique.map(item => '- ' + item);
  if (!range) {
    while (lines.at(-1) === '') lines.pop();
    lines.push('', '## ' + heading, '', ...bullets, '');
    return;
  }
  let end = range.end;
  while (end > range.start && lines[end - 1] === '') end--;
  if (end === range.start) bullets.unshift('');
  lines.splice(end, 0, ...bullets);
}

async function readReleaseLog(devDir, env = process.env) {
  let root;
  try {
    root = await configuredDirectory(env);
    if (!root) return { status: 'unconfigured', releases: [] };
    if (!devDir) return { status: 'empty', releases: [] };
    if (!path.isAbsolute(root) || !(await fs.stat(root)).isDirectory()) throw new Error('产品更新日志目录不可用');
    let folder;
    try { folder = await projectDirectory(root, devDir); }
    catch (error) { if (error.code === 'ENOENT') return { status: 'empty', releases: [] }; throw error; }
    const names = (await fs.readdir(folder, { withFileTypes: true })).filter(entry =>
      entry.isFile() && /^v.*\.md$/.test(entry.name) && versionPattern.test(entry.name.slice(1, -3)));
    const releases = [];
    let unreadable = 0;
    for (const { name } of names) {
      try {
        const { lines, date } = noteLines(await readNote(path.join(folder, name)));
        releases.push({
          version: name.slice(1, -3),
          date,
          changes: categories.flatMap(category => sectionItems(lines, category).map(text => ({ category, text }))),
          deliveries: sectionItems(lines, deliveryHeading)
        });
      } catch { unreadable++; }
    }
    releases.sort((a, b) => b.date.localeCompare(a.date) || b.version.localeCompare(a.version, 'en', { numeric: true }));
    return { status: releases.length ? 'ready' : 'empty', releases, unreadable };
  } catch (error) {
    return { status: 'error', releases: [], message: error.code === 'ENOENT' ? '产品更新日志目录不可用' : error.code ? '读取产品更新日志失败' : error.message };
  }
}

async function recordRelease(input, env = process.env) {
  const root = await configuredDirectory(env);
  if (!root) throw new Error('尚未设置 Obsidian 产品更新日志目录');
  const name = plainLine(input.name, '项目名称', 150);
  const version = versionNumber(input.version);
  const date = releaseDate(input.date);
  if (!Array.isArray(input.changes) || input.changes.length > 100 || !Array.isArray(input.deliveries) ||
    !input.deliveries.length || input.deliveries.length > 30) throw new Error('须填写已验证的交付目标及凭证');
  const changes = input.changes.map(({ category, text }) => {
    if (!categories.includes(category)) throw new Error('更新类型无效');
    return { category, text: plainLine(text, '更新内容') };
  });
  const deliveries = input.deliveries.map(({ target, receipt }) =>
    date + ' · ' + plainLine(target, '交付目标', 150) + ' · ' + plainLine(receipt, '交付凭证'));

  const folder = await projectDirectory(root, input.devDir, true);
  const file = path.join(folder, 'v' + version + '.md');
  const lockPath = path.join(folder, '.v' + version + '.lock');
  const lock = await fs.open(lockPath, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error('本版本更新日志正在写入，请核对后重试');
    throw error;
  });
  const temporary = path.join(folder, '.release-' + randomUUID() + '.tmp');
  try {
    let prior;
    try { prior = await readNote(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const { lines } = prior === undefined
      ? { lines: ['---', '项目: ' + JSON.stringify(name), '版本: ' + JSON.stringify(version), '日期: ' + date, '---', '', '# v' + version, ''] }
      : noteLines(prior);
    for (const category of categories) mergeSection(lines, category, changes.filter(item => item.category === category).map(item => item.text));
    mergeSection(lines, deliveryHeading, deliveries);
    const text = lines.join('\n').trimEnd() + '\n';
    if (prior !== undefined && text === prior.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd() + '\n') return { file, version, updated: false };
    if (Buffer.byteLength(text) > maxBytes) throw new Error('本版本更新日志超过大小限制');
    const eol = prior?.includes('\r\n') ? '\r\n' : '\n';
    const output = (prior?.startsWith('\uFEFF') ? '\uFEFF' : '') + text.replace(/\n/g, eol);
    await fs.writeFile(temporary, output, { flag: 'wx' });
    if (prior === undefined) await fs.copyFile(temporary, file, COPYFILE_EXCL);
    else {
      if (await readNote(file) !== prior) throw new Error('Obsidian 日志刚有更新，请重新读取后再写入');
      await fs.rename(temporary, file);
    }
    if (await readNote(file) !== output) throw new Error('更新日志回读校验失败');
    return { file, version, updated: true };
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
    await fs.rm(temporary, { force: true });
  }
}

module.exports = { readReleaseLog, recordRelease };
