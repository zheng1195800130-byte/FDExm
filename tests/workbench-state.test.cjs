'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { workbenchState } = require('../src/core/workbench-state.cjs');

const today = '2026-11-23', yesterday = '2026-11-22', earlier = '2026-11-20';
const dir = path.resolve('test-data');
const todayRecord = { date: today, id: 'today', title: '今日工作', confirmed: true };
const oldRecord = { date: yesterday, id: 'yesterday', title: '历史工作' };
const report = { date: yesterday, text: '历史日报' };

function fixture() {
  const project = {
    id: 'main', name: '当前项目', stage: '开发中', sourceDir: dir,
    records: [oldRecord, todayRecord], reports: [report, { date: earlier, text: '更早的日报' }],
    requirements: [{ title: '当前需求', status: '待确认' }], requirementConfirmations: [],
    requirementsDateMode: 'date', requirementsAfter: '2026-11-21T16:00:00.000Z',
    files: [{ id: 'file', name: '说明.txt', path: path.join(dir, '说明.txt'), kind: '原始资料', textPreview: '资料正文' },
      { id: 'ignored', name: '脚本.js', path: path.join(dir, '脚本.js'), kind: '原始资料' }],
    dailyHistory: {
      [yesterday]: [
        { id: 'first', number: 1, savedAt: yesterday, records: [oldRecord], report, requirements: [{ title: '最早需求' }], confirmations: [] },
        { id: 'latest', number: 2, savedAt: yesterday, records: [oldRecord], report: { ...report, text: '最新历史日报' }, requirements: [{ title: '历史需求' }], confirmations: [] },
      ],
    },
    dailyDesk: { days: { [yesterday]: { status: 'ready', processed: { historical: '检查点' } } } },
    codex: { threadId: 'thread', dailySummaries: [{ date: yesterday, items: [{ title: '旧摘要' }] }] },
  };
  return { settings: { activeProjectId: project.id }, projects: [project,
    { ...project, id: 'other', name: '其他项目' }, { ...project, id: 'archived', archivedAt: yesterday }] };
}

test('首页只返回当前项目的概览和数量，资料正文及旧项目详情按需取用', () => {
  const state = fixture();
  const overview = workbenchState(state, { view: 'overview' }, dir, today);
  assert.deepEqual(overview.projects.map(p => p.id), ['main', 'other']);
  const [active, other] = overview.projects;
  assert.equal(active.todayRecordCount, 1);
  assert.equal(active.confirmedTodayRecordCount, 1);
  assert.equal(active.materialCount, 1);
  assert.equal(active.openRequirementCount, 1);
  assert.equal(overview.archivedProjects[0].id, 'archived');
  assert.deepEqual(Object.keys(other), ['id', 'name', 'stage', 'archivedAt']);
  assert.doesNotMatch(JSON.stringify(overview), /历史日报|更早的日报|资料正文|检查点/);
  const [materials] = workbenchState(state, { view: 'float' }, dir, today).projects;
  assert.equal(materials.files[0].textPreview, '资料正文');
  assert.equal(materials.reports, undefined);
  state.settings.activeProjectId = 'other';
  const switched = workbenchState(state, { view: 'files' }, dir, today);
  assert.equal(switched.projects[0].files, undefined);
  assert.equal(switched.projects[1].files[0].textPreview, '资料正文');
});

test('历史日期仅返回当前版正文，日期范围和旧版仍可查看', () => {
  const state = fixture();
  const request = payload => workbenchState(state, payload, dir, today).projects[0];
  const range = request({ view: 'records', startDate: yesterday, endDate: today });
  assert.deepEqual(range.records.map(r => r.id), ['yesterday', 'today']);
  assert.deepEqual(range.historyDates, [today, yesterday, earlier]);
  assert.equal(range.dailyHistory, undefined);
  assert.deepEqual(request({ view: 'records', startDate: today, endDate: today }).records, [todayRecord]);
  const oldVersion = request({ view: 'reports', date: yesterday, versions: { [`main:${yesterday}`]: 'first' } });
  assert.deepEqual(oldVersion.savedReportDates, [yesterday, earlier]);
  assert.deepEqual(oldVersion.dailyVersions[yesterday].map(version => version.id), ['first', 'latest']);
  assert.equal(oldVersion.dailyHistory[yesterday].length, 1);
  assert.equal(oldVersion.dailyHistory[yesterday][0].report.text, '历史日报');
  assert.doesNotMatch(JSON.stringify(oldVersion), /更早的日报|检查点|最早需求/);
  assert.equal(request({ view: 'requirements' }).dailyHistory[yesterday][0].requirements[0].title, '历史需求');
  assert.equal(request({ view: 'codex', codexDates: { 'main:thread': yesterday } }).codex.dailySummaries[0].items[0].title, '旧摘要');
  assert.equal(request({ view: 'codex' }).codex.dailySummaries.length, 0);
  assert.equal(request({}).dailyHistory[yesterday].length, 2);
});
