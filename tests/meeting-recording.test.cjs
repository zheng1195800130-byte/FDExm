'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {pathToFileURL} = require('node:url');
const {createMeetingRecording} = require('../desktop/meeting-actions.cjs');

function fixture({duringStart, append} = {}) {
  let window, recorderEvent, allowed = true;
  const bytes = [], saved = [], discarded = [], updates = [], archive = [], notes = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      const contents = this.webContents = new EventEmitter();
      contents.getURL = () => contents.mainFrame?.url || '';
      contents.setWindowOpenHandler = fn => { contents.windowOpen = fn; };
      contents.session = {
        setPermissionRequestHandler: fn => { contents.requestPermission = fn; },
        setPermissionCheckHandler: fn => { contents.checkPermission = fn; },
        setDisplayMediaRequestHandler: fn => { contents.requestDisplay = fn; },
      };
      contents.executeJavaScript = async (code, gesture) => {
        if (code.includes('.start(')) {
          assert.equal(gesture, true);
          await duringStart?.(contents);
        }
        return true;
      };
      window = this;
    }
    async loadFile(page) { this.webContents.mainFrame = {url: pathToFileURL(page).href}; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const recording = createMeetingRecording({
    BrowserWindow: Window,
    ipcMain: {handle: (_channel, fn) => { recorderEvent = fn; }},
    meetings: {
      openRecording: values => ({...values, id: 'meeting'}),
      appendRecordingAsync: async value => { await append?.(value); bytes.push(value); },
      finishRecording: value => { saved.push(value); return value; },
      abortRecording: value => { discarded.push(value); return null; },
      appendNote: (projectId, meetingId, value) => {
        const previous = notes.find(note => note.id === value.noteId);
        if (previous) return previous;
        const note = {id:value.noteId, text:value.text, timeMs:value.timeMs};
        notes.push(note);
        return note;
      },
      getNotes: () => [...notes],
    },
    project: id => ({id, name: '测试项目', archivedAt: id === 'archived' ? 'closed' : ''}),
    canAccess: () => allowed,
    notify: event => updates.push(event),
    onSaved: (projectId, meetingId) => archive.push({projectId, meetingId}),
  });
  return {
    recording, bytes, saved, discarded, updates, archive, notes,
    window: () => window,
    event: (payload, sender, frame) => recorderEvent({sender: sender || window.webContents, senderFrame: frame || window.webContents.mainFrame}, payload),
    revoke: () => { allowed = false; },
  };
}

test('录音权限和写入通道仅限隔离窗口的主页面，默认麦克风拒绝屏幕和摄像头', async () => {
  const f = fixture({duringStart(contents) {
    const details = {isMainFrame: true, requestingUrl: contents.getURL()};
    for (const [owner, mediaTypes, expected] of [[contents,['audio'],true],[contents,['video'],false],[contents,[],false],[{},['audio'],false]]) {
      contents.requestPermission(owner, 'media', result => assert.equal(result, expected), {...details, mediaTypes});
    }
    contents.requestDisplay({frame: contents.mainFrame, videoRequested: true, audioRequested: true, userGesture: true}, result => assert.equal(result, null));
  }});
  await assert.rejects(f.recording.dispatch('meeting:record-start', {id:'archived'}), /已归档/);
  const started = await f.recording.dispatch('meeting:record-start', {id:'project', title:'讨论'});
  assert.equal(started.projectName, '测试项目');
  assert.equal(started.title, '讨论');
  assert.equal(f.window().options.webPreferences.partition, 'fde-meeting-recorder');
  assert.throws(() => f.event({type:'pcm', bytes:new ArrayBuffer(4)}, {}), /无效录音来源/);
  assert.throws(() => f.event({type:'pcm', bytes:new ArrayBuffer(4)}, null, {...f.window().webContents.mainFrame}), /无效录音来源/);
  assert.throws(() => f.event({type:'pcm', bytes:new ArrayBuffer(3)}), /录音数据格式无效/);
  assert.equal(await f.event({type:'pcm', bytes:new ArrayBuffer(16000)}), true);
  await assert.rejects(f.recording.dispatch('meeting:record-finish', {id:'other'}), /该项目没有/);
  assert.equal((await f.recording.dispatch('meeting:record-pause', {id:'project'})).status, 'paused');
  assert.throws(() => f.event({type:'pcm', bytes:new ArrayBuffer(4)}), /已暂停/);
  assert.equal((await f.recording.dispatch('meeting:record-resume', {id:'project'})).status, 'recording');
  const result = await f.recording.dispatch('meeting:record-finish', {id:'project'});
  assert.equal(result.durationMs, 500);
  assert.equal(result.interrupted, false);
  assert.equal(f.recording.state().status, 'idle');
  assert.equal(f.window().destroyed, true);
  assert.equal(f.updates.at(-1).meetingsUpdated, 'project');
  assert.deepEqual(f.archive, [{projectId:'project', meetingId:'meeting'}]);
});

test('会议备注使用已保存音频时间，暂停保持进度，拒绝其他项目和已结束会议', async () => {
  const f = fixture();
  await f.recording.dispatch('meeting:record-start', {id:'project'});
  await f.event({type:'pcm', bytes:new ArrayBuffer(16000)});
  const input = {id:'project', meetingId:'meeting', text:'确认主体权限范围', noteId:'note-one', timeMs:999999};
  await assert.rejects(f.recording.dispatch('meeting:note-add', {...input,id:'other'}), /这场会议已结束/);
  await assert.rejects(f.recording.dispatch('meeting:note-add', {...input,meetingId:'previous'}), /这场会议已结束/);
  const first = await f.recording.dispatch('meeting:note-add', input);
  assert.equal(first.note.timeMs, 500);
  assert.deepEqual(f.recording.state().notes, [first.note]);
  await f.event({type:'pcm', bytes:new ArrayBuffer(16000)});
  const retry = await f.recording.dispatch('meeting:note-add', input);
  assert.equal(retry.note.timeMs, 500);
  assert.equal(retry.notes.length, 1);
  await f.recording.dispatch('meeting:record-pause', {id:'project'});
  const second = await f.recording.dispatch('meeting:note-add', {...input,noteId:'note-two',text:'权限测试等待普通账号'});
  assert.equal(second.note.timeMs, 1000);
  assert.equal(f.updates.at(-1).meetingsUpdated, 'project');
  assert.equal(f.updates.at(-1).meetingRecordingChanged.notes.length, 2);
  await f.recording.dispatch('meeting:record-finish', {id:'project'});
  await assert.rejects(f.recording.dispatch('meeting:note-add', input), /这场会议已结束/);
  assert.deepEqual(f.recording.state().notes, []);
});

test('授权失效停止录音并保存已写入音频，空录音不会进入历史', async () => {
  const f = fixture();
  await f.recording.dispatch('meeting:record-start', {id:'project'});
  await assert.rejects(f.recording.dispatch('meeting:record-finish', {id:'project'}), /录音太短/);
  assert.equal(f.discarded.length, 1);
  assert.equal(f.archive.length, 0);
  await f.recording.dispatch('meeting:record-start', {id:'project'});
  await f.event({type:'pcm', bytes:new ArrayBuffer(16000)});
  f.revoke();
  assert.throws(() => f.event({type:'pcm', bytes:new ArrayBuffer(16000)}), /无效录音来源/);
  await f.recording.interrupt();
  assert.deepEqual(f.saved, [{projectId:'project', id:'meeting', durationMs:500, interrupted:true}]);
  assert.deepEqual(f.archive, [{projectId:'project', meetingId:'meeting'}]);
  assert.equal(f.window().destroyed, true);
});

test('磁盘写入等待期间主进程可查询状态，完成录音等候所有分段按序落盘', async () => {
  let release;
  const stalledDisk = new Promise(resolve => { release = resolve; });
  const writes = [];
  const f = fixture({append: async ({bytes}) => { writes.push(bytes[0]); await stalledDisk; }});
  await f.recording.dispatch('meeting:record-start', {id:'project'});
  const first = f.event({type:'pcm', bytes:new Uint8Array(16000).fill(7).buffer});
  const second = f.event({type:'pcm', bytes:new Uint8Array(16000).fill(19).buffer});
  const finish = f.recording.dispatch('meeting:record-finish', {id:'project'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [7]);
  assert.equal((await f.recording.dispatch('meeting:record-state')).status, 'finishing');
  assert.equal(f.saved.length, 0);
  release();
  assert.deepEqual(await Promise.all([first,second]), [true,true]);
  assert.equal((await finish).durationMs, 1000);
  assert.deepEqual(writes, [7,19]);
  assert.equal(f.archive.length, 1);
});

test('录音进程中断后仍等待接收的声音写入，关机收尾不会重复保存', async () => {
  let release;
  const disk = new Promise(resolve => { release = resolve; });
  const f = fixture({append: () => disk});
  await f.recording.dispatch('meeting:record-start', {id:'project'});
  const written = f.event({type:'pcm', bytes:new ArrayBuffer(16000)});
  f.window().webContents.emit('render-process-gone');
  const quit = f.recording.shutdown();
  assert.equal(f.saved.length, 0);
  assert.equal(f.recording.active, true);
  release();
  await written;
  await quit;
  assert.deepEqual(f.saved, [{projectId:'project', id:'meeting', durationMs:500, interrupted:true}]);
  assert.equal(f.archive.length, 1);
});
