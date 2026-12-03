'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { MeetingStore } = require('../src/core/meeting-store.cjs');
const { summarizeMeeting } = require('../src/core/meeting-summary.cjs');

const DAY = '2026-11-10T01:00:00Z';
const SETTINGS = { enabled: true, provider: 'compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' };
const SAMPLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function fixture(t) {
  const base = path.resolve(__dirname, '..', '.test-tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'meeting-'));
  const projects = { one: path.join(root, 'one'), two: path.join(root, 'two') };
  for (const folder of Object.values(projects)) fs.mkdirSync(folder);
  const projectFolder = id => {
    if (!Object.hasOwn(projects, id)) throw new Error('项目不存在');
    return projects[id];
  };
  t.after(() => {
    assert.ok(root.startsWith(base + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store: new MeetingStore({ projectFolder }), projectFolder, root };
}

function record(store) {
  const { id } = store.openRecording({ projectId: 'one', title: '核对会议', startedAt: DAY });
  store.appendRecording({ projectId: 'one', id, bytes: Buffer.alloc(32000) });
  store.finishRecording({ projectId: 'one', id });
  return id;
}

function segment(startMs, endMs, speaker, text) { return { startMs, endMs, speaker, text }; }

test('录音分段保留样本顺序，完成后是标准 WAV，退出重开按项目读取', async t => {
  const { store, projectFolder } = fixture(t);
  const { id, recording } = store.openRecording({ projectId: 'one', title: '核对会议', startedAt: DAY });
  assert.equal(recording, true);
  assert.throws(() => store.assetPath('one', id, 'audio'), /尚未完成/);
  assert.throws(() => store.appendRecording({ projectId: 'one', id, bytes: Buffer.from([1]) }), /格式无效/);
  store.appendRecording({ projectId: 'one', id, bytes: Buffer.alloc(16000, 4) });
  assert.deepEqual(await store.appendRecordingAsync({ projectId: 'one', id, bytes: Buffer.alloc(16000, 7) }), { size: 32000 });
  const meeting = store.finishRecording({ projectId: 'one', id });
  assert.equal(meeting.recording, false);
  assert.equal(meeting.durationMs, 1000);
  assert.throws(() => store.appendRecording({ projectId: 'one', id, bytes: Buffer.from([1, 2]) }), /已经完成/);
  await assert.rejects(store.appendRecordingAsync({ projectId: 'one', id, bytes: Buffer.from([1, 2]) }), /已经完成/);
  const audio = fs.readFileSync(store.assetPath('one', id, 'audio'));
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF');
  assert.equal(audio.readUInt32LE(4), audio.length - 8);
  assert.equal(audio.readUInt16LE(20), 1);
  assert.equal(audio.readUInt16LE(22), 1);
  assert.equal(audio.readUInt32LE(24), 16000);
  assert.equal(audio.readUInt16LE(34), 16);
  assert.equal(audio.readUInt32LE(40), 32000);
  assert.deepEqual(audio.subarray(44), Buffer.concat([Buffer.alloc(16000, 4), Buffer.alloc(16000, 7)]));
  const reopened = new MeetingStore({ projectFolder });
  assert.deepEqual(reopened.list('one'), [meeting]);
  assert.deepEqual(reopened.list('two'), []);
  assert.throws(() => reopened.get('two', id), /当前项目没有/);
  assert.throws(() => reopened.get('one', '../two'), /会议编号无效/);
});

test('录音分段不使用同步磁盘检查，并拒绝通过链接写入', async t => {
  const { store, projectFolder } = fixture(t);
  const { id } = store.openRecording({ projectId: 'one' });
  const chunk = { projectId: 'one', id, bytes: Buffer.from([1, 2]) };
  for (const method of ['lstatSync', 'realpathSync', 'readFileSync']) {
    t.mock.method(fs, method, () => { throw new Error(`录音写入调用了 ${method}`); });
  }
  try { assert.deepEqual(await store.appendRecordingAsync(chunk), { size: 2 }); }
  finally { t.mock.restoreAll(); }

  const folder = path.join(projectFolder('one'), '会议', id);
  const moved = `${folder}-moved`;
  fs.renameSync(folder, moved);
  fs.symlinkSync(moved, folder, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.appendRecordingAsync(chunk), /路径无效或包含链接/);
  assert.equal(fs.statSync(path.join(moved, 'audio.wav')).size, 46);
});

test('意外中断后补齐 WAV 文件头，保留已写声音，清理从未录到声音的记录', t => {
  const { store, projectFolder } = fixture(t);
  const first = store.openRecording({ projectId: 'one' });
  const empty = store.openRecording({ projectId: 'one' });
  store.appendRecording({ projectId: 'one', id: first.id, bytes: Buffer.alloc(16000, 9) });
  const reopened = new MeetingStore({ projectFolder });
  reopened.recoverRecordings('one');
  const saved = reopened.get('one', first.id);
  assert.equal(saved.interrupted, true);
  assert.equal(saved.durationMs, 500);
  assert.equal(fs.readFileSync(reopened.assetPath('one', first.id, 'audio')).readUInt32LE(40), 16000);
  assert.throws(() => reopened.get('one', empty.id), /当前项目没有/);
});

test('会议备注按录音进度逐条保存，重试保留原时间，结束后自动输出逐行文件与原稿', t => {
  const { store, projectFolder } = fixture(t);
  const { id } = store.openRecording({ projectId: 'one', title: '备注会议', startedAt: DAY });
  assert.deepEqual(store.getNotes('one', id), []);
  store.appendRecording({ projectId: 'one', id, bytes: Buffer.alloc(64000) });
  const noteId = '33333333-3333-4333-8333-333333333333';
  const first = store.appendNote('one', id, { text: '  已确认价格\n等客户补充数量  ', timeMs: 1200, noteId });
  assert.equal(first.timeMs, 1200);
  assert.equal(first.text, '已确认价格\n等客户补充数量');
  assert.deepEqual(store.appendNote('one', id, { text: first.text, timeMs: 2000, noteId }), first);
  assert.equal(store.getNotes('one', id).length, 1);
  assert.throws(() => store.appendNote('one', id, { text: '其他内容', timeMs: 2000, noteId }), /编号已用于/);
  assert.throws(() => store.appendNote('one', id, { text: '未来时间', timeMs: 2001 }), /时间或编号无效/);
  assert.throws(() => store.appendNote('two', id, { text: '越权项目', timeMs: 0 }), /当前项目没有/);
  assert.throws(() => store.appendNote('one', id, { text: 'x'.repeat(2001), timeMs: 0 }), /2000 字/);
  const second = store.appendNote('one', id, { text: '责任人尚未明确', timeMs: 2000 });
  const reopened = new MeetingStore({ projectFolder });
  assert.deepEqual(reopened.getNotes('one', id), [first, second]);
  const completed = reopened.finishRecording({ projectId: 'one', id });
  assert.equal(completed.noteCount, 2);
  assert.throws(() => reopened.appendNote('one', id, { text: '完成后', timeMs: 0 }), /已经完成/);
  const expected = '[00:00:01.200] 已确认价格 等客户补充数量\n[00:00:02.000] 责任人尚未明确\n';
  const notesFile = path.join(projectFolder('one'), '会议', id, '会议备注.txt');
  assert.equal(fs.readFileSync(notesFile, 'utf8'), expected);
  assert.equal(reopened.assetPath('one', id, 'notes'), notesFile);
  const meeting = reopened.get('one', id);
  assert.match(meeting.transcript, /## 会议备注/);
  assert.match(meeting.transcript, /00:00:01\.200/);
  assert.deepEqual(meeting.notes, [first, second]);
  const zip = new AdmZip(reopened.originalArchive('one', id));
  assert.equal(zip.readAsText('会议备注.txt'), expected);
  assert.match(zip.readAsText('会议原稿.md'), /责任人尚未明确/);
});

test('仅留下备注的中断录音仍可恢复，旧会议兼容且损坏备注不会被覆盖', t => {
  const { store, projectFolder } = fixture(t);
  const legacy = record(store);
  assert.deepEqual(store.get('one', legacy).notes, []);
  const { id } = store.openRecording({ projectId: 'one', title: '启动失败仍有备注' });
  const note = store.appendNote('one', id, { text: '会议约定保留', timeMs: 0 });
  const reopened = new MeetingStore({ projectFolder });
  reopened.recoverRecordings('one');
  const meeting = reopened.get('one', id);
  assert.equal(meeting.recording, false);
  assert.equal(meeting.interrupted, true);
  assert.deepEqual(meeting.notes, [note]);
  assert.equal(fs.readFileSync(reopened.assetPath('one', id, 'audio')).length, 44);
  assert.match(fs.readFileSync(reopened.assetPath('one', id, 'notes'), 'utf8'), /会议约定保留/);
  const active = store.openRecording({ projectId: 'one' });
  const bad = path.join(projectFolder('one'), '会议', active.id, 'notes.json');
  fs.writeFileSync(bad, '{broken');
  assert.throws(() => store.appendNote('one', active.id, { text: '新备注', timeMs: 0 }));
  assert.equal(fs.readFileSync(bad, 'utf8'), '{broken');
});

test('图文原稿含独立说话人、时间及配图，重试失败仍保留原转写和纪要', t => {
  const { store } = fixture(t);
  const id = record(store);
  const items = [segment(450, 900, '说话人 2', '周五交付'), segment(0, 450, '说话人 1', '请看[示例]')];
  store.saveTranscript('one', id, items);
  store.saveMinutes('one', id, '## 决定\n周五交付。');
  store.setError('one', id, 'transcript', '这次转写失败');
  const meeting = store.setError('one', id, 'minutes', '这次生成失败');
  assert.equal(meeting.transcriptStatus, 'ready');
  assert.equal(meeting.minutesStatus, 'ready');
  assert.equal(meeting.minutesError, '这次生成失败');
  assert.match(meeting.minutes, /周五交付/);
  assert.equal(meeting.speakerCount, 2);
  assert.deepEqual(meeting.segments, [items[1], items[0]]);
  assert.throws(() => store.saveTranscript('one', id, [segment(8, 2, '说话人 1', '无效')]), /无效/);
  const { images } = store.addImage('one', id, { bytes: SAMPLE_PNG, name: '..\\报价示例.png', timeMs: 50 });
  assert.equal(images[0].name, '报价示例.png');
  const zip = new AdmZip(store.originalArchive('one', id));
  const markdown = zip.readAsText('会议原稿.md');
  assert.match(markdown, /00:00:00\.000.*说话人 1/);
  assert.match(markdown, /00:00:00\.450.*说话人 2/);
  assert.match(markdown, /报价示例/);
  assert.deepEqual(zip.readFile(`images/${images[0].id}.png`), SAMPLE_PNG);
  assert.equal(markdown, fs.readFileSync(store.assetPath('one', id, 'transcript'), 'utf8'));
});

test('重新转写保留旧纪要，旧版档案也会在转写确有变化时提示更新', t => {
  const { store, projectFolder } = fixture(t);
  const id = record(store);
  const before = [segment(0, 450, '说话人 1', '第一段。')];
  const after = [...before, segment(500, 950, '说话人未区分', '补回第二段。')];
  store.saveTranscript('one', id, before);
  store.saveMinutes('one', id, '旧纪要');
  const metaFile = path.join(path.dirname(store.assetPath('one', id, 'audio')), 'meeting.json');
  const legacy = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  delete legacy.minutesTranscriptHash;
  fs.writeFileSync(metaFile, JSON.stringify(legacy));
  assert.equal(store.saveTranscript('one', id, before).minutesNeedsRefresh, false);
  assert.throws(() => store.saveTranscript('one', id, []), /没有可保存/);
  assert.equal(store.get('one', id).minutesNeedsRefresh, false);
  assert.equal(store.saveTranscript('one', id, after).minutesNeedsRefresh, true);
  const reopened = new MeetingStore({ projectFolder });
  assert.equal(reopened.list('one')[0].minutesNeedsRefresh, true);
  assert.equal(reopened.get('one', id).minutes.trim(), '旧纪要');
  assert.deepEqual(reopened.get('one', id).segments, after);
  assert.equal(reopened.saveMinutes('one', id, '新纪要').minutesNeedsRefresh, false);
});

test('会议纪要读取现有整理预设，仅提交时间、说话人与文字', async () => {
  const meeting = {
    title: '演示会议', startedAt: DAY, path: 'a-local-audio-path', images: ['a-local-image-path'],
    segments: [segment(0, 1000, '说话人 1', '报价尚未确认。')],
  };
  const output = await summarizeMeeting({ meeting, preset: { instructions: '尽量写短句', reportExample: '样例企业，仅用于风格' }, config: SETTINGS,
    request: async (_config, _key, messages) => {
      assert.match(messages[0].content, /仅用于语气、详略和排版/);
      assert.match(messages[0].content, /没有明确人名、负责人或日期时留空/);
      assert.match(messages[0].content, /数值、单位、所指对象/);
      assert.match(messages[0].content, /执行方、系统、触发条件/);
      assert.match(messages[0].content, /说话人编号仅用于分段/);
      const input = JSON.parse(messages[1].content);
      assert.deepEqual(input.segments, meeting.segments);
      assert.equal(input.style.instructions, '尽量写短句');
      assert.equal(input.style.reportExample, '样例企业，仅用于风格');
      assert.doesNotMatch(messages[1].content, /a-local-/);
      return { markdown: '## 待确认\n报价尚未确认。' };
    },
  });
  assert.equal(output, '## 待确认\n报价尚未确认。');
  await assert.rejects(summarizeMeeting({ meeting, config: SETTINGS, request: async () => ({ text: '不合规范' }) }), /没有返回有效/);
});

test('长会议分批送入，每个发言段都被纳入处理', async () => {
  const meeting = { segments: Array.from({ length: 75 }, (_, index) => segment(index * 100, (index + 1) * 100, '说话人 1', `第${index}段。${'讨论业务。'.repeat(390)}`)) };
  const seen = [];
  let merges = 0;
  let reusedContext = 0;
  await summarizeMeeting({ meeting, config: SETTINGS, request: async (_config, _key, messages) => {
    const input = JSON.parse(messages[1].content);
    if (input.contextBefore) {
      assert.ok(input.contextBefore.length <= 4);
      assert.equal(input.contextBefore.at(-1).startMs, seen.at(-1).startMs);
      assert.match(messages[0].content, /只用来理解开头的承接/);
      reusedContext++;
    }
    if (input.segments) seen.push(...input.segments);
    if (input.notes) {
      assert.ok(input.notes.every(note => note.startMs < note.endMs && typeof note.markdown === 'string'));
      if (!input.style) merges++;
    }
    assert.ok(messages[1].content.length < 15000);
    return { markdown: input.style ? '最终纪要' : '按讨论实际情况处理。'.repeat(140) };
  } });
  assert.deepEqual(seen, meeting.segments);
  assert.ok(reusedContext > 0);
  assert.ok(merges > 0);
});
