'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { extractText } = require('./files.cjs');

const OVERVIEW = '项目概览.md';
const KEY = /^[A-Za-z0-9_-]+$/;
const visible = name => Boolean(name && !name.startsWith('.') && !/[\\/:\x00]/.test(name));
const projectKey = name => createHash('sha256').update(name).digest('hex');
const fileKey = segments => Buffer.from(segments.join('/')).toString('base64url');
const fileName = segments => segments.at(-1);

class ObsidianProjects {
  constructor(directory) {
    this.directory = path.resolve(directory);
  }

  async root() {
    try {
      const root = await fs.realpath(this.directory);
      if ((await fs.stat(root)).isDirectory()) return root;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    throw new Error('Obsidian 项目目录无法打开，请检查启动设置');
  }

  async projects() {
    const root = await this.root();
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && visible(entry.name))
      .map(({ name }) => ({ id: projectKey(name), name, managementDir: path.join(root, name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  async project(id) {
    const project = (await this.projects()).find(item => item.id === id);
    if (!project) throw new Error('Obsidian 项目不存在，请重新选择');
    return project;
  }

  async resolveEntry(project, segments, directory) {
    let entry = project.managementDir;
    const base = await fs.lstat(entry);
    if (!base.isDirectory() || base.isSymbolicLink()) throw new Error('项目目录已变更');
    for (const segment of segments) {
      if (!visible(segment)) throw new Error('项目资料路径无效');
      entry = path.join(entry, segment);
      if ((await fs.lstat(entry)).isSymbolicLink()) throw new Error('项目资料已移动');
    }
    const real = await fs.realpath(entry);
    const stat = await fs.stat(entry);
    if (path.relative(entry, real) || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error('项目资料已移动');
    return { path: real, stat, name: fileName(segments) || project.name };
  }

  async file(projectId, key, directory = false) {
    if (key === '' && directory) return this.resolveEntry(await this.project(projectId), [], true);
    if (typeof key !== 'string' || key.length > 4096 || !KEY.test(key)) throw new Error('项目资料路径无效');
    const segments = Buffer.from(key, 'base64url').toString('utf8').split('/');
    if (fileKey(segments) !== key) throw new Error('项目资料路径无效');
    return this.resolveEntry(await this.project(projectId), segments, directory);
  }

  async catalog(project) {
    const files = [], folders = [{ id: '', targetId: '', name: '原始资料', kind: '原始资料', path: project.managementDir, relativePath: '', root: true }];
    const pending = [[]];
    while (pending.length) {
      const directory = pending.pop();
      let entries;
      try {
        const { path: full } = await this.resolveEntry(project, directory, true);
        entries = await fs.readdir(full, { withFileTypes: true });
      } catch (error) {
        if (directory.length && error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        if (!visible(entry.name) || entry.isSymbolicLink()) continue;
        const segments = [...directory, entry.name], id = fileKey(segments);
        const row = { id, targetId: id, name: entry.name, kind: '原始资料', path: path.join(project.managementDir, ...segments), relativePath: segments.join('/') };
        if (entry.isDirectory()) { folders.push(row); pending.push(segments); }
        else if (entry.isFile()) files.push({ ...row, ext: path.extname(entry.name).toLowerCase() });
      }
    }
    return { files, folders, materialCount: files.length };
  }

  async overview(project) {
    try {
      const file = await this.resolveEntry(project, [OVERVIEW], false);
      return (await extractText(file.path, file.stat)).text || '';
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return '';
    }
  }

  async view(request, preference) {
    const projects = await this.projects();
    const activeProjectId = projects.find(project => project.id === preference)?.id || projects[0]?.id || '';
    const selected = projects.find(project => project.id === activeProjectId);
    if (selected) {
      if (request.view === 'files' || request.view === 'float') Object.assign(selected, await this.catalog(selected));
      else if (request.view === 'overview') selected.markdown = await this.overview(selected);
    }
    return { projects, settings: { activeProjectId }, archivedProjects: [], meetingsAvailable: false, dataDir: this.directory, obsidian: true };
  }

  async preview(projectId, key) {
    const file = await this.file(projectId, key);
    const result = await extractText(file.path, file.stat);
    return { ...result, ...(result.type === 'image' ? { imagePath: file.path } : {}) };
  }
}

module.exports = { ObsidianProjects };
