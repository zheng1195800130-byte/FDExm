'use strict';

const path = require('node:path');
const {pathToFileURL} = require('node:url');
const RECORDER_PAGE = path.join(__dirname, '../src/ui/meeting-recorder.html');
const RECORDER_URL = pathToFileURL(RECORDER_PAGE).href;
const CHANNEL = 'fde:meeting-recorder';
const SAMPLE_BYTES_PER_MS = 32;
const CHUNK_LIMIT = 16000;
const MAX_PCM_BYTES = 2 * 60 * 60 * 1000 * SAMPLE_BYTES_PER_MS;

function withTimeout(promise, timeout, message) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function createMeetingRecording({BrowserWindow, ipcMain, meetings, project, canAccess = () => true, notify = () => {}, onSaved = () => {}}) {
  let active, captureWindow, command, error = '';
  const canRecordSystemAudio = process.platform === 'win32';

  function state() {
    const duration = active ? Math.round(active.bytes / SAMPLE_BYTES_PER_MS) : 0;
    return {
      status: active?.status || 'idle',
      projectId: active?.projectId || '',
      projectName: active?.projectName || '',
      meetingId: active?.meetingId || '',
      title: active?.title || '',
      source: active?.source || 'microphone',
      startedAt: active?.startedAt || '',
      activeMs: duration,
      observedAt: Date.now(),
      notes: active?.notes || [],
      canRecordSystemAudio,
      error,
    };
  }

  function publish(updatedProject) {
    notify({meetingRecordingChanged: state(), ...(updatedProject ? {meetingsUpdated: updatedProject} : {})});
  }

  function closeCapture() {
    const window = captureWindow;
    captureWindow = undefined;
    if (window && !window.isDestroyed()) window.destroy();
  }

  function settle(record, interrupted) {
    if (record.settling) return record.settling;
    record.acceptAudio = false;
    record.status = 'finishing';
    record.settling = (async () => {
      let meeting;
      try {
        try { await record.write; } catch { interrupted = true; }
        const key = {projectId: record.projectId, id: record.meetingId};
        meeting = record.bytes ? meetings.finishRecording({...key, durationMs: Math.round(record.bytes / SAMPLE_BYTES_PER_MS), interrupted})
          : meetings.abortRecording(key);
      } catch (failure) {
        error = '录音未能完成保存，已写入的音频将在下次启动时尝试恢复';
        throw failure;
      } finally {
        active = undefined;
        publish(record.projectId);
      }
      if (meeting) onSaved(record.projectId, record.meetingId);
      return meeting;
    })();
    closeCapture();
    return record.settling;
  }

  async function interrupt(reason = '录音已中断') {
    const record = active;
    if (!record) return;
    if (!record.settling) error = reason;
    try { return await settle(record, true); }
    catch { /* 已发布录音保存失败，启动时仍可恢复已写入音频。 */ }
  }

  function ownsRecorder(contents) {
    return !!active && canAccess() && !!captureWindow && !captureWindow.isDestroyed() &&
      contents === captureWindow.webContents && contents.getURL() === RECORDER_URL;
  }

  ipcMain.handle(CHANNEL, (event, payload) => {
    if (!ownsRecorder(event.sender) || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== RECORDER_URL) throw new Error('无效录音来源');
    if (payload?.type === 'pcm') {
      const bytes = payload.bytes;
      if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength || bytes.byteLength > CHUNK_LIMIT || bytes.byteLength % 2) throw new Error('录音数据格式无效');
      const record = active;
      if (!record.acceptAudio) throw new Error('录音已暂停');
      // Await each append before acknowledging it or allowing finalization.
      // Durable writes run off the main thread, even when the disk stalls.
      record.write = record.write.then(async () => {
        const size = Math.min(bytes.byteLength, MAX_PCM_BYTES - record.bytes);
        if (size) {
          await meetings.appendRecordingAsync({projectId: record.projectId, id: record.meetingId, bytes: Buffer.from(bytes, 0, size)});
          record.bytes += size;
        }
        if (record.bytes === MAX_PCM_BYTES && !record.limitReached) {
          record.limitReached = true;
          setImmediate(() => void stopAtLimit(record));
        }
        return true;
      });
      return record.write;
    }
    if (payload?.type === 'failed') {
      const reasons = {capture: '录音器已中断', device: '录音设备已断开', write: '录音写入失败'};
      return interrupt(reasons[payload.reason] || '录音已中断').then(() => true);
    }
    throw new Error('无效录音操作');
  });

  function createCapture() {
    const window = new BrowserWindow({
      show: false, skipTaskbar: true, width: 64, height: 64,
      webPreferences: {
        preload: path.join(__dirname, 'meeting-recorder-preload.cjs'),
        partition: 'fde-meeting-recorder', sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required',
      },
    });
    captureWindow = window;
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({action: 'deny'}));
    contents.on('will-frame-navigate', event => event.preventDefault());
    contents.on('render-process-gone', () => { if (captureWindow === window) void interrupt(); });
    window.on('closed', () => { if (captureWindow === window) void interrupt(); });

    const starting = contents => ownsRecorder(contents) && active.status === 'starting';
    const allowedDisplay = contents => starting(contents) && active.source === 'mixed';
    contents.session.setPermissionCheckHandler((owner, permission, origin, details) => {
      if (!starting(owner) || !details?.isMainFrame || (details.requestingUrl && details.requestingUrl !== RECORDER_URL)) return false;
      if (permission === 'media') return details.mediaType === 'audio';
      return permission === 'display-capture' && allowedDisplay(owner);
    });
    contents.session.setPermissionRequestHandler((owner, permission, reply, details) => {
      const local = starting(owner) && details?.isMainFrame && details.requestingUrl === RECORDER_URL;
      const microphone = permission === 'media' && details?.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
      // Electron 44's Windows display-audio permission can arrive as a
      // generic media request without device types. It still needs the scoped
      // display handler below, and any camera request is denied here.
      const display = (permission === 'display-capture' || (permission === 'media' && details?.mediaTypes?.length === 0)) && allowedDisplay(owner);
      reply(!!local && (microphone || display));
    });
    contents.session.setDisplayMediaRequestHandler((request, reply) => {
      const allowed = allowedDisplay(contents) && request.frame === contents.mainFrame && request.frame?.url === RECORDER_URL &&
        request.videoRequested && request.audioRequested && request.userGesture;
      // Chromium requires a video source with getDisplayMedia. Grant only the
      // blank recorder frame and stop that track immediately in the renderer.
      reply(allowed ? {video: request.frame, audio: 'loopback'} : null);
    });
    return window;
  }

  function ask(window, expression, gesture = false) {
    return window.webContents.executeJavaScript(`window.fdeRecorder.${expression}`, gesture);
  }

  async function start({id, title, source = 'microphone'}) {
    if (active) throw new Error('已有会议正在录音，请先完成录音');
    const selected = project(id);
    if (selected.archivedAt) throw new Error('该项目已归档');
    if (!['microphone', 'mixed'].includes(source) || (source === 'mixed' && !canRecordSystemAudio)) throw new Error('当前系统不支持所选的录音来源');
    const startedAt = new Date().toISOString();
    const meeting = meetings.openRecording({projectId: id, title, startedAt, mimeType: 'audio/wav'});
    const record = {projectId: id, projectName: selected.name, meetingId: meeting.id, title: meeting.title, source, startedAt, status: 'starting', bytes: 0, notes: [], acceptAudio: true, write: Promise.resolve()};
    active = record;
    error = '';
    publish();
    try {
      const window = createCapture();
      await withTimeout((async () => {
        await window.loadFile(RECORDER_PAGE);
        await ask(window, source === 'mixed' ? 'start(true)' : 'start(false)', true);
      })(), 20000, '打开录音设备超时');
      if (active !== record || record.settling || !canAccess()) throw new Error('录音已中断');
      record.status = 'recording';
      publish();
      return state();
    } catch (failure) {
      if (active === record) await interrupt(failure.message);
      throw failure;
    }
  }

  async function control(id, action, interrupted = false) {
    const record = active;
    if (!record || record.projectId !== id) throw new Error('该项目没有正在进行的录音');
    if ((action === 'pause' && record.status !== 'recording') || (action === 'resume' && record.status !== 'paused')) throw new Error('录音状态已变化');
    if (action === 'finish') { record.status = 'finishing'; publish(); }
    if (action === 'resume') record.acceptAudio = true;
    try {
      await withTimeout(ask(captureWindow, `${action}()`), 6000, '录音器未响应');
      if (action === 'pause') await record.write;
      if (active !== record || record.settling) throw new Error(error || '录音已中断');
      if (action === 'finish') {
        const meeting = await settle(record, interrupted);
        if (!meeting && !interrupted) throw new Error('录音太短，没有保存到音频');
        return meeting;
      }
      record.status = action === 'pause' ? 'paused' : 'recording';
      record.acceptAudio = action !== 'pause';
      publish();
      return state();
    } catch (failure) {
      if (active === record) await interrupt(failure.message);
      throw failure;
    }
  }

  async function dispatch(action, payload = {}) {
    if (!canAccess()) throw new Error('账号授权已失效');
    if (action === 'meeting:record-state') return state();
    if (command || active?.settling) throw new Error('录音操作正在进行，请稍等');
    if (action === 'meeting:note-add') {
      const record = active;
      if (!record || record.projectId !== payload.id || record.meetingId !== payload.meetingId || !['recording', 'paused'].includes(record.status)) {
        throw new Error('这场会议已结束，请检查录音状态');
      }
      const note = meetings.appendNote(record.projectId, record.meetingId, {
        text: payload.text, noteId: payload.noteId, timeMs: Math.round(record.bytes / SAMPLE_BYTES_PER_MS),
      });
      record.notes = meetings.getNotes(record.projectId, record.meetingId);
      publish(record.projectId);
      return {note, notes: record.notes, meetingId: record.meetingId, projectId: record.projectId};
    }
    const operation = action.slice('meeting:record-'.length);
    if (operation === 'start') return runCommand(start(payload));
    if (['pause', 'resume', 'finish'].includes(operation)) return runCommand(control(payload.id, operation));
    throw new Error('不支持的录音操作');
  }

  function runCommand(task) {
    command = task;
    return task.finally(() => { if (command === task) command = undefined; });
  }

  async function stopAtLimit(record) {
    try { await command; } catch { return; }
    if (active !== record || record.settling) return;
    error = '录音已达到 2 小时，已自动保存';
    await runCommand(control(record.projectId, 'finish')).catch(() => {});
  }

  async function shutdown() {
    if (!active) return;
    if (active.settling) return interrupt();
    if (command) {
      if (active.status === 'starting') return interrupt();
      try { await command; } catch { /* The failed command already ended the recording. */ }
    }
    if (active?.settling) return interrupt();
    if (active) return runCommand(control(active.projectId, 'finish', true)).catch(() => interrupt());
  }

  return {dispatch, state, interrupt, shutdown, get active() { return !!active; }};
}

module.exports = {createMeetingRecording};
