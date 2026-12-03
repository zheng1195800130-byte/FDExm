'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createWindowState(directory) {
  const file = path.join(directory, 'window-state.json');
  let values = {};
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) values = saved;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) console.warn('窗口设置读取失败：' + error.message);
  }
  return {
    get: () => values,
    save(patch) {
      const next = { ...values, ...patch };
      if (JSON.stringify(next) === JSON.stringify(values)) return;
      fs.mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, 'window-state-' + randomUUID() + '.tmp');
      try {
        fs.writeFileSync(temporary, JSON.stringify(next), { flag: 'wx' });
        fs.renameSync(temporary, file);
        values = next;
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
  };
}

function selectedProjectId(projects, preferred, previous) {
  const active = projects.filter(project => !project.archivedAt);
  return [preferred, previous].find(id => id && active.some(project => project.id === id)) || active[0]?.id || '';
}

module.exports = { createWindowState, selectedProjectId };
