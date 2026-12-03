'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MEETING_ARCHIVE_GROUP, MEETING_ARCHIVE_FILES } = require('./files.cjs');
const { originalMarkdown, notesText } = require('./meeting-store.cjs');

const shanghai = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function checkedEntry(file, kind) {
  let stat;
  try { stat = await fsp.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) ||
      !samePath(await fsp.realpath(file), file)) throw new Error('会议资料路径无效或包含链接');
  return stat;
}

async function archiveDirectory(base, meeting) {
  if (!(await checkedEntry(base, 'directory'))) throw new Error('项目管理目录不存在');
  const parts = Object.fromEntries(shanghai.formatToParts(new Date(meeting.startedAt)).map(part => [part.type, part.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const title = Array.from(meeting.title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 24).join('') || '会议';
  const name = `${parts.hour}${parts.minute}-${title}-${meeting.id}`;
  let directory = base;
  for (const component of ['supplements', date, MEETING_ARCHIVE_GROUP, name]) {
    directory = path.join(directory, component);
    await fsp.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await checkedEntry(directory, 'directory'))) throw new Error('会议资料目录无法读取');
  }
  return directory;
}

async function replaceFile(file, write) {
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    await write(temp);
    await checkedEntry(file, 'file');
    await fsp.rename(temp, file);
  } finally {
    await fsp.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function copyAudio(source, target) {
  const original = await checkedEntry(source, 'file');
  if (!original) throw new Error('会议录音不存在');
  const existing = await checkedEntry(target, 'file');
  if (existing?.size === original.size && Math.abs(existing.mtimeMs - original.mtimeMs) < 2) return;
  await replaceFile(target, async temp => {
    await fsp.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
    if ((await fsp.stat(temp)).size !== original.size) throw new Error('会议录音副本校验失败');
    await fsp.utimes(temp, original.atime, original.mtime);
  });
}

async function writeMarkdown(target, markdown) {
  const existing = await checkedEntry(target, 'file');
  if (existing?.size === Buffer.byteLength(markdown) && await fsp.readFile(target, 'utf8') === markdown) return;
  await replaceFile(target, temp => fsp.writeFile(temp, markdown, { flag: 'wx', flush: true }));
}

function createMeetingArchive({ meetings, projectFolder, indexFiles, notify = () => {} }) {
  const jobs = new Map();
  const states = new Map();
  let tail = Promise.resolve();
  const keyOf = (projectId, meetingId) => `${projectId}/${meetingId}`;

  function status(projectId, meetingId) {
    const state = states.get(keyOf(projectId, meetingId));
    return { archiveStatus: state?.status || '', archiveError: state?.error || '', archiveDirectory: state?.directory || '' };
  }

  async function directory(projectId, meetingId) {
    const key = keyOf(projectId, meetingId);
    const state = states.get(key);
    if (!state?.directory) throw new Error('会议资料目录尚未归档');
    try {
      if (await checkedEntry(state.directory, 'directory')) return state.directory;
      throw new Error('会议资料目录不存在，请重试归档');
    } catch (error) {
      if (states.get(key) === state) {
        states.set(key, { status: 'failed', error: error.message });
        try { notify(projectId, { indexed: false }); } catch { /* Keep the archive status available for retry. */ }
      }
      throw error;
    }
  }

  function sync(projectId, meetingId) {
    const key = keyOf(projectId, meetingId);
    const active = jobs.get(key);
    if (active) { active.again = true; return active.promise; }

    const job = { again: false };
    jobs.set(key, job);
    states.set(key, { status: 'saving' });
    job.promise = tail.then(async () => {
      let result;
      let indexed = false;
      do {
        job.again = false;
        try {
          const meeting = meetings.get(projectId, meetingId);
          if (meeting.recording) throw new Error('请先完成录音');
          const folder = await archiveDirectory(path.resolve(projectFolder(projectId)), meeting);
          const audio = path.join(folder, MEETING_ARCHIVE_FILES.audio);
          await copyAudio(meetings.assetPath(projectId, meetingId, 'audio'), audio);
          const files = [audio];
          if (meeting.transcriptStatus === 'ready' || meeting.notes?.length) {
            const transcript = path.join(folder, MEETING_ARCHIVE_FILES.transcript);
            const original = originalMarkdown({ ...meeting, images: [] });
            await writeMarkdown(transcript, meeting.segments.length || meeting.transcriptStatus !== 'ready' ? original : `${original}\n## 转写\n\n未识别到可用人声。\n`);
            files.push(transcript);
          }
          if (meeting.notes?.length) {
            const notes = path.join(folder, MEETING_ARCHIVE_FILES.notes);
            await writeMarkdown(notes, notesText(meeting.notes));
            files.push(notes);
          }
          if (meeting.minutes) {
            const minutes = path.join(folder, MEETING_ARCHIVE_FILES.minutes);
            await writeMarkdown(minutes, meeting.minutes);
            files.push(minutes);
          }
          indexed = Boolean(await indexFiles(projectId, files)) || indexed;
          result = { status: 'ready', directory: folder };
        } catch (error) {
          result = { status: 'failed', error: error?.code === 'ENOSPC' ? '磁盘空间不足，会议资料未归档' : String(error?.message || '会议资料归档失败').slice(0, 300) };
        }
      } while (job.again);
      states.set(key, result);
      jobs.delete(key);
      try { notify(projectId, { indexed }); } catch { /* The saved files remain available after closing a window. */ }
      return status(projectId, meetingId);
    });
    tail = job.promise;
    return job.promise;
  }

  function ensure(projectId, meetingId, meeting) {
    if (states.has(keyOf(projectId, meetingId))) return;
    try { if ((meeting ?? meetings.get(projectId, meetingId)).recording) return; }
    catch { return; }
    return sync(projectId, meetingId);
  }

  return { sync, ensure, status, directory };
}

module.exports = { createMeetingArchive };
