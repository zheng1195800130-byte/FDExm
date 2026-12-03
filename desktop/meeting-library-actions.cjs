'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { summarizeMeeting } = require('../src/core/meeting-summary.cjs');

const exportsByKind = {
  audio: { label: '录音', extension: 'wav' },
  original: { label: '图文原稿', extension: 'zip' },
  minutes: { label: '会议纪要', extension: 'md' },
};

function exportName(meeting, label) {
  const title = meeting.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim().slice(0, 80);
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date(meeting.startedAt));
  return `${date}-${title || '会议'}-${label}`;
}

function generationNeedsTranscript(meeting) {
  return meeting.transcriptStatus !== 'ready' ||
    (meeting.minutesStatus === 'ready' && !meeting.minutesNeedsRefresh && !meeting.minutesError);
}

function createMeetingLibraryActions({ meetings, speech, project, settings, getModel, notify, dialog, nativeImage, openPath, windowForSender, dataDir, archive, allowed = () => true }) {
  const jobs = new Map();
  const updated = projectId => notify({ meetingsUpdated: projectId });
  const check = id => {
    if (!allowed()) throw new Error('当前窗口无法访问本地会议');
    if (project(id).archivedAt) throw new Error('请先恢复项目，再查看或整理会议');
  };
  const startJob = (projectId, meetingId, phase, task) => {
    const key = `${projectId}/${meetingId}`;
    if (jobs.has(key)) throw new Error('这场会议正在处理，请稍后再试');
    const setPhase = kind => {
      jobs.set(key, kind);
      updated(projectId);
    };
    setPhase(phase);
    // The task belongs to the main process. No renderer needs to keep an IPC
    // request pending or remain visible for the results to be saved.
    void (async () => {
      try { await task(setPhase); }
      catch (error) {
        try {
          check(projectId);
          meetings.setError(projectId, meetingId, jobs.get(key), error.message);
        } catch { /* The project or application may already be closing. */ }
      } finally {
        jobs.delete(key);
        updated(projectId);
      }
    })();
    return { busy: phase };
  };
  const busy = (id, meetingId) => jobs.get(`${id}/${meetingId}`) || '';
  const requireSpeech = () => {
    const status = speech.status();
    if (!status.available) throw new Error(status.reason || '请先下载本地语音模型');
  };
  const confirmedModel = destination => {
    const model = getModel();
    if (!destination || ['provider','baseUrl','model'].some(key => destination[key] !== model.config[key])) {
      throw new Error('整理模型已变更，请重新生成纪要');
    }
    return model;
  };
  const transcribe = async (id, meetingId) => {
    const segments = await speech.transcribe(meetings.assetPath(id, meetingId, 'audio'));
    check(id);
    const result = meetings.saveTranscript(id, meetingId, segments);
    archive?.sync(id, meetingId);
    return result;
  };

  return async function meetingAction(action, { id, meetingId, kind, destination }, sender) {
    if (action === 'meeting:speech-status') return speech.status();
    if (action === 'meeting:install-speech') {
      const pending = speech.install();
      notify({ meetingSpeechChanged: true });
      try { return await pending; } finally { notify({ meetingSpeechChanged: true }); }
    }
    check(id);
    if (action === 'meeting:list') return meetings.list(id).map(row => ({ ...row, busy: busy(id, row.id) }));
    const meeting = meetings.get(id, meetingId);
    if (action === 'meeting:get') {
      if (!meeting.recording) archive?.ensure(id, meetingId, meeting);
      return { ...meeting, ...archive?.status(id, meetingId), generationNeedsTranscript: generationNeedsTranscript(meeting), busy: busy(id, meetingId) };
    }
    if (meeting.recording) throw new Error('请完成录制后再处理会议');

    switch (action) {
      case 'meeting:transcribe': {
        requireSpeech();
        return startJob(id, meetingId, 'transcript', () => transcribe(id, meetingId));
      }
      case 'meeting:generate':
      case 'meeting:summarize': {
        confirmedModel(destination);
        const needsTranscript = action === 'meeting:generate' ? generationNeedsTranscript(meeting) : meeting.transcriptStatus !== 'ready';
        if (needsTranscript) requireSpeech();
        return startJob(id, meetingId, needsTranscript ? 'transcript' : 'minutes', async setPhase => {
          const input = needsTranscript ? await transcribe(id, meetingId) : meeting;
          if (needsTranscript) setPhase('minutes');
          if (!input.segments.length) throw new Error('没有识别到可用于生成纪要的人声');
          check(id);
          const { config, apiKey } = confirmedModel(destination);
          const markdown = await summarizeMeeting({ meeting: input, preset: settings().summaryPreset, config, apiKey });
          check(id);
          meetings.saveMinutes(id, meetingId, markdown);
          archive?.sync(id, meetingId);
        });
      }
      case 'meeting:play':
        return openPath(meetings.assetPath(id, meetingId, 'audio'));
      case 'meeting:archive':
        archive?.sync(id, meetingId);
        return true;
      case 'meeting:open-archive': {
        const folder = await archive?.directory(id, meetingId);
        if (!folder) throw new Error('归档目录暂不可用');
        return openPath(folder);
      }
      case 'meeting:attach-image': {
        const choice = await dialog.showOpenDialog(windowForSender(sender), {
          title: '为会议添加图片', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        });
        if (choice.canceled) return null;
        const file = choice.filePaths[0];
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw new Error('图片文件大小上限为 12 MB');
        const image = nativeImage.createFromPath(file);
        if (image.isEmpty()) throw new Error('无法读取这张图片');
        const {width,height} = image.getSize();
        if (width * height > 20000000) throw new Error('图片尺寸过大，请缩小后再添加');
        check(id);
        const result = meetings.addImage(id, meetingId, { bytes: image.toPNG(), name: path.parse(file).name });
        updated(id);
        return result;
      }
      case 'meeting:export': {
        if (!Object.hasOwn(exportsByKind, kind)) throw new Error('不支持的会议导出格式');
        const { label, extension } = exportsByKind[kind];
        const source = kind === 'original' ? null : meetings.assetPath(id, meetingId, kind);
        const chosen = await dialog.showSaveDialog(windowForSender(sender), {
          title: `下载${label}`, defaultPath: `${exportName(meeting, label)}.${extension}`, filters: [{ name: label, extensions: [extension] }],
        });
        if (chosen.canceled || !chosen.filePath) return false;
        const selected = path.resolve(chosen.filePath);
        const parent = await fs.realpath(path.dirname(selected));
        const filePath = path.join(parent,path.basename(selected));
        const relative = path.relative(await fs.realpath(dataDir), filePath);
        if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('请选择本地档案目录以外的下载位置');
        const existing = await fs.lstat(filePath).catch(error=>{if(error.code!=='ENOENT')throw error;return null;});
        if (existing?.isSymbolicLink()) throw new Error('不能下载到链接文件');
        check(id);
        if (source) await fs.copyFile(source, filePath);
        else await fs.writeFile(filePath, meetings.originalArchive(id, meetingId));
        return true;
      }
      default: throw new Error('不支持的会议操作');
    }
  };
}

module.exports = { createMeetingLibraryActions };
