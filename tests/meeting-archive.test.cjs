'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../src/core/store.cjs');
const { MeetingStore } = require('../src/core/meeting-store.cjs');
const { createMeetingArchive } = require('../src/core/meeting-archive.cjs');
const { scanDirectory } = require('../src/core/files.cjs');
const { displayProject } = require('../src/core/file-display.cjs');

const start = '2026-11-10T16:31:30Z';
const segment = text => ({ startMs: 0, endMs: 250, speaker: '说话人 1', text });

function fixture(t) {
  const base = path.resolve(__dirname, '../.test-tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'meeting-archive-'));
  t.after(() => {
    assert.ok(root.startsWith(base + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sourceDir = path.join(root, 'source'), devDir = path.join(root, 'dev');
  fs.mkdirSync(sourceDir); fs.mkdirSync(devDir);
  const store = new Store(path.join(root, 'data'));
  const { id } = store.createProject({ name: '会议项目', sourceDir, devDir });
  const projectFolder = projectId => store.projectFolder(projectId);
  const meetings = new MeetingStore({ projectFolder });
  const notifications = [];
  const config = { meetings, projectFolder, indexFiles: (projectId, files) => store.indexMeetingFiles(projectId, files),
    notify: (projectId, status) => notifications.push({ projectId, ...status }) };
  function record(byte, finish = true) {
    const { id: meetingId } = meetings.openRecording({ projectId: id, title: '例会/讨论', startedAt: start });
    meetings.appendRecording({ projectId: id, id: meetingId, bytes: Buffer.alloc(32000, byte) });
    if (finish) meetings.finishRecording({ projectId: id, id: meetingId });
    return meetingId;
  }
  const archive = createMeetingArchive(config);
  return { root, id, store, meetings, archive, config, notifications, record, sourceDir, devDir };
}

test('资料库按上海日期分场保存录音、转写和纪要，明确预览可查看正文', async t => {
  const f = fixture(t);
  const first = f.record(1, false);
  assert.equal(f.archive.ensure(f.id, first), undefined);
  assert.equal(f.archive.status(f.id, first).archiveStatus, '');
  f.meetings.finishRecording({ projectId: f.id, id: first });
  const saved = await f.archive.sync(f.id, first);
  assert.equal(saved.archiveStatus, 'ready');
  assert.equal(path.relative(f.store.projectFolder(f.id), saved.archiveDirectory).split(path.sep).slice(0, 3).join('/'), 'supplements/2026-11-11/会议纪要');
  assert.deepEqual(fs.readdirSync(saved.archiveDirectory), ['录音.wav']);
  assert.deepEqual(fs.readFileSync(path.join(saved.archiveDirectory, '录音.wav')), fs.readFileSync(f.meetings.assetPath(f.id, first, 'audio')));
  assert.deepEqual(f.notifications.map(event => event.indexed), [true]);

  f.meetings.saveTranscript(f.id, first, [segment('私有会议原话')]);
  f.meetings.saveMinutes(f.id, first, '## 决定\n\n保留原规则。');
  const second = f.record(2);
  const [updated, other] = await Promise.all([f.archive.sync(f.id, first), f.archive.sync(f.id, second)]);
  assert.equal(updated.archiveDirectory, saved.archiveDirectory);
  assert.notEqual(other.archiveDirectory, saved.archiveDirectory);
  assert.equal(path.dirname(other.archiveDirectory), path.dirname(saved.archiveDirectory));
  assert.match(fs.readFileSync(path.join(updated.archiveDirectory, '转写.md'), 'utf8'), /00:00:00\.000.*说话人 1[\s\S]+私有会议原话/);
  assert.match(fs.readFileSync(path.join(updated.archiveDirectory, '会议纪要.md'), 'utf8'), /保留原规则/);
  assert.equal(fs.readFileSync(path.join(other.archiveDirectory, '录音.wav'))[44], 2);
  assert.deepEqual(fs.readdirSync(f.sourceDir), []);
  assert.deepEqual(fs.readdirSync(f.devDir), []);

  const projectFolder = f.store.projectFolder(f.id);
  const index = new Store(f.store.dataDir).getState().projects[0];
  const view = displayProject({ ...index, managementDir: projectFolder });
  assert.equal(view.files.length, 4);
  assert.ok(view.files.every(file => file.kind === '补充资料' && file.relativePath.startsWith('2026-11-11/会议纪要/') && !file.textPreview));
  const transcript = view.files.find(file => file.name === '转写.md');
  assert.match((await f.store.previewFile(f.id, transcript.id)).text, /私有会议原话/);
  const rescan = await scanDirectory(path.join(projectFolder, 'supplements'), '补充资料', { force: true, maxBytes: 8 });
  assert.ok(rescan.complete);
  assert.equal(rescan.files.length, 4);
  assert.ok(rescan.files.every(file => !file.textPreview));

  const reopened = createMeetingArchive(f.config);
  assert.equal((await reopened.ensure(f.id, first)).archiveDirectory, updated.archiveDirectory);
  assert.equal(f.notifications.at(-1).indexed, false);
  assert.equal(await reopened.directory(f.id, first), updated.archiveDirectory);
});

test('归档进行时合并后续请求，写入最新转写和纪要，保留一份资料索引', async t => {
  const f = fixture(t);
  const meetingId = f.record(3);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let writes = 0;
  const archive = createMeetingArchive({ ...f.config, indexFiles: async (...args) => {
    if (++writes === 1) { entered(); await gate; }
    return f.config.indexFiles(...args);
  } });
  const first = archive.sync(f.id, meetingId);
  assert.equal(archive.status(f.id, meetingId).archiveStatus, 'saving');
  await started;
  f.meetings.saveTranscript(f.id, meetingId, [segment('第一版')]);
  f.meetings.saveMinutes(f.id, meetingId, '第一版纪要');
  assert.equal(archive.sync(f.id, meetingId), first);
  f.meetings.saveTranscript(f.id, meetingId, [segment('第二版')]);
  assert.equal(archive.sync(f.id, meetingId), first);
  release();
  const result = await first;
  assert.equal(result.archiveStatus, 'ready');
  assert.equal(writes, 2);
  assert.match(fs.readFileSync(path.join(result.archiveDirectory, '转写.md'), 'utf8'), /第二版/);
  assert.equal(fs.readFileSync(path.join(result.archiveDirectory, '会议纪要.md'), 'utf8'), '第一版纪要\n');
  assert.equal(f.store.getState().projects[0].files.length, 3);
});

test('录音结束自动归档按条换行的备注，备注补入原稿并作为第四类资料索引', async t => {
  const f = fixture(t);
  const meetingId = f.record(6, false);
  f.meetings.appendNote(f.id, meetingId, { text: '确认本期范围。\n补充同一条说明。', timeMs: 200 });
  f.meetings.appendNote(f.id, meetingId, { text: '客户测试日期待确认。', timeMs: 800 });
  f.meetings.finishRecording({ projectId: f.id, id: meetingId });
  const first = await f.archive.sync(f.id, meetingId);
  assert.equal(first.archiveStatus, 'ready');
  const notesFile = path.join(first.archiveDirectory, '会议备注.txt');
  assert.equal(fs.readFileSync(notesFile, 'utf8'), '[00:00:00.200] 确认本期范围。 补充同一条说明。\n[00:00:00.800] 客户测试日期待确认。\n');
  assert.match(fs.readFileSync(path.join(first.archiveDirectory, '转写.md'), 'utf8'), /会议备注[\s\S]+客户测试日期待确认/);
  assert.doesNotMatch(fs.readFileSync(path.join(first.archiveDirectory, '转写.md'), 'utf8'), /未识别到可用人声/);
  f.meetings.saveTranscript(f.id, meetingId, [segment('原始发言。')]);
  f.meetings.saveMinutes(f.id, meetingId, '客户测试日期待确认。');
  const saved = await f.archive.sync(f.id, meetingId);
  assert.equal(saved.archiveStatus, 'ready');
  assert.equal(f.store.getState().projects[0].files.length, 4);
  assert.ok(f.store.getState().projects[0].files.every(file => !file.textPreview));
  const modifiedAt = fs.statSync(notesFile).mtimeMs;
  assert.equal((await f.archive.sync(f.id, meetingId)).archiveStatus, 'ready');
  assert.equal(fs.statSync(notesFile).mtimeMs, modifiedAt);
  const scanned = await scanDirectory(path.join(f.store.projectFolder(f.id), 'supplements'), '补充资料', { force: true });
  assert.equal(scanned.files.length, 4);
  assert.ok(scanned.files.every(file => !file.textPreview));
});

test('空转写一旦确认为已完成，归档显示没有可用人声', async t => {
  const f = fixture(t);
  const meetingId = f.record(5);
  f.meetings.saveTranscript(f.id, meetingId, [segment('旧归档')]);
  const first = await f.archive.sync(f.id, meetingId);
  assert.match(fs.readFileSync(path.join(first.archiveDirectory, '转写.md'), 'utf8'), /旧归档/);
  const previous = f.meetings.get(f.id, meetingId);
  const archive = createMeetingArchive({ ...f.config, meetings: {
    get: () => ({ ...previous, segments: [] }), assetPath: (...args) => f.meetings.assetPath(...args),
  } });
  const done = await archive.sync(f.id, meetingId);
  const text = fs.readFileSync(path.join(done.archiveDirectory, '转写.md'), 'utf8');
  assert.match(text, /未识别到可用人声/);
  assert.doesNotMatch(text, /旧归档/);
});

test('拒绝链接目录，保留原录音，排除故障后可重试', async t => {
  const f = fixture(t);
  const meetingId = f.record(4);
  const linked = path.join(f.store.projectFolder(f.id), 'supplements');
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const failed = await f.archive.sync(f.id, meetingId);
  assert.equal(failed.archiveStatus, 'failed');
  assert.match(failed.archiveError, /链接/);
  assert.equal(failed.archiveDirectory, '');
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(f.meetings.get(f.id, meetingId).durationMs, 1000);
  fs.unlinkSync(linked);
  const result = await f.archive.sync(f.id, meetingId);
  assert.equal(result.archiveStatus, 'ready');
  fs.renameSync(result.archiveDirectory, `${result.archiveDirectory}-moved`);
  await assert.rejects(f.archive.directory(f.id, meetingId), /目录不存在/);
  assert.equal(f.archive.status(f.id, meetingId).archiveStatus, 'failed');
});
