'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const AdmZip = require('adm-zip');
const { validatePng } = require('./memos.cjs');

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const WAV_HEADER_BYTES = 44;
const PCM_BYTES_PER_SECOND = 32000;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PCM_BYTES = 1024 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 500000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const META_BYTES = 128 * 1024;
const MAX_MINUTES_CHARS = 20000;
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 48 * 1024 * 1024;
const MAX_NOTES = 500;
const MAX_NOTE_CHARS = 2000;
const MAX_NOTES_CHARS = 100000;
const transcriptHash = text => createHash('sha256').update(text).digest('hex');

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function safeEntry(file, kind, create = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!create) return null;
    fs.mkdirSync(file);
    stat = fs.lstatSync(file);
  }
  const expected = kind === 'directory' ? stat.isDirectory() : stat.isFile();
  if (!expected || stat.isSymbolicLink() || !samePath(fs.realpathSync(file), file)) throw new Error('会议档案路径无效或包含链接');
  return stat;
}

async function safeEntryAsync(file, kind) {
  let stat;
  try { stat = await fs.promises.lstat(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const expected = kind === 'directory' ? stat.isDirectory() : stat.isFile();
  if (!expected || stat.isSymbolicLink() || !samePath(await fs.promises.realpath(file), file)) throw new Error('会议档案路径无效或包含链接');
  return stat;
}

function writeAtomic(file, contents) {
  safeEntry(file, 'file');
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temp, contents, { flag: 'wx', flush: true });
    safeEntry(file, 'file');
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function readText(file, maxBytes = MAX_JSON_BYTES) {
  const stat = safeEntry(file, 'file');
  if (!stat) return null;
  if (stat.size > maxBytes) throw new Error('会议档案超过读取限制');
  return fs.readFileSync(file, 'utf8');
}

function pcmSize(audio) {
  if (!audio || audio.size < WAV_HEADER_BYTES || audio.size > MAX_PCM_BYTES + WAV_HEADER_BYTES) throw new Error('会议录音文件无法读取');
  return audio.size - WAV_HEADER_BYTES;
}

function validateChunk(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength % 2 || bytes.byteLength > MAX_CHUNK_BYTES) throw new Error('录音分段格式无效或超过 8 MiB');
}

function appendSize(size, bytes) {
  const next = size + bytes.byteLength;
  if (next > MAX_PCM_BYTES) throw new Error('会议录音已达到文件大小上限');
  return next;
}

function wavHeader(bytes) {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(PCM_BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

function titleText(title) {
  if (title === undefined) return '会议录音';
  if (typeof title !== 'string' || title.length > 120 || /[\u0000\r\n]/.test(title)) throw new Error('会议名称最多 120 字');
  return title.trim() || '会议录音';
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 24 * 60 * 60 * 1000;
}

function normalizeSegments(segments) {
  if (!Array.isArray(segments) || !segments.length || segments.length > 20000) throw new Error('录音中没有可保存的发言内容');
  let total = 0;
  const entries = segments.map(segment => {
    if (!segment || !validTime(segment.startMs) || !validTime(segment.endMs) || segment.endMs < segment.startMs ||
      typeof segment.speaker !== 'string' || segment.speaker.length > 40 || !segment.speaker.trim() || /[\u0000\r\n]/.test(segment.speaker) ||
      typeof segment.text !== 'string' || !segment.text.trim() || segment.text.length > 6000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(segment.text)) {
      throw new Error('会议转写包含无效的发言段落');
    }
    total += segment.text.length;
    if (total > MAX_TRANSCRIPT_CHARS) throw new Error('会议转写超过 50 万字');
    return { startMs: segment.startMs, endMs: segment.endMs, speaker: segment.speaker.trim(), text: segment.text };
  });
  return entries.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function clock(ms) {
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

function literal(value) { return String(value).replace(/[\\`*_{}\[\]()<>#+!|]/g, '\\$&'); }

function normalizeNotes(notes) {
  if (!Array.isArray(notes) || notes.length > MAX_NOTES) throw new Error('会议备注档案无效');
  const ids = new Set();
  let total = 0;
  return notes.map(note => {
    if (!note || typeof note.id !== 'string' || !ID.test(note.id) || ids.has(note.id) || !validTime(note.timeMs) ||
      typeof note.createdAt !== 'string' || !Number.isFinite(Date.parse(note.createdAt)) || typeof note.text !== 'string' || !note.text.trim() ||
      note.text.length > MAX_NOTE_CHARS || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(note.text)) throw new Error('会议备注档案无效');
    ids.add(note.id);
    total += note.text.length;
    if (total > MAX_NOTES_CHARS) throw new Error('会议备注总长度超过限制');
    return { id: note.id, timeMs: note.timeMs, text: note.text.trim(), createdAt: note.createdAt };
  });
}

function notesText(notes) {
  return notes.length ? notes.map(note => `[${clock(note.timeMs)}] ${note.text.replace(/\s*[\r\n]+\s*/g, ' ')}`).join('\n') + '\n' : '';
}

function originalMarkdown(meeting) {
  const started = new Date(meeting.startedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const lines = [`# ${literal(meeting.title)} · 原稿`, '', `录音开始 ${started}（上海时间）`, ''];
  if (meeting.segments.length) lines.push('## 转写', '', ...meeting.segments.flatMap(segment => [
    `**${clock(segment.startMs)} – ${clock(segment.endMs)} · ${literal(segment.speaker)}**`, '', literal(segment.text), '',
  ]));
  if (meeting.notes?.length) lines.push('## 会议备注', '', ...meeting.notes.flatMap(note => [
    `**${clock(note.timeMs)}**`, '', literal(note.text), '',
  ]));
  if (meeting.images.length) lines.push('## 配图', '', ...meeting.images.flatMap(image => [
    `${image.timeMs === null ? '' : `${clock(image.timeMs)} · `}${literal(image.name)}`, '', `![${literal(image.name)}](./images/${image.id}.png)`, '',
  ]));
  return `${lines.join('\n').trimEnd()}\n`;
}

class MeetingStore {
  constructor({ projectFolder } = {}) {
    if (typeof projectFolder !== 'function') throw new Error('会议需要有效的项目目录');
    this.projectFolder = projectFolder;
  }

  _projectBase(projectId) {
    const project = this.projectFolder(projectId);
    if (typeof project !== 'string' || !path.isAbsolute(project)) throw new Error('项目管理目录无效');
    return path.resolve(project);
  }

  _root(projectId, create = false) {
    const base = this._projectBase(projectId);
    if (!safeEntry(base, 'directory')) {
      if (!create) return null;
      throw new Error('项目管理目录不存在');
    }
    const folder = path.join(base, '会议');
    return safeEntry(folder, 'directory', create) ? folder : null;
  }

  _folder(projectId, id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('会议编号无效');
    const root = this._root(projectId);
    const folder = root && path.join(root, id);
    if (!folder || !safeEntry(folder, 'directory')) throw new Error('当前项目没有这场会议');
    return folder;
  }

  _meta(folder) {
    return this._parseMeta(folder, readText(path.join(folder, 'meeting.json'), META_BYTES));
  }

  _parseMeta(folder, raw) {
    const value = raw && JSON.parse(raw);
    if (!value || value.version !== 1 || value.id !== path.basename(folder) || value.mimeType !== 'audio/wav' ||
      typeof value.title !== 'string' || !value.title || !Number.isFinite(Date.parse(value.startedAt)) ||
      (value.finishedAt !== '' && !Number.isFinite(Date.parse(value.finishedAt))) || !Array.isArray(value.images) || value.images.length > MAX_IMAGES ||
      typeof value.interrupted !== 'boolean' || typeof value.transcriptError !== 'string' || typeof value.minutesError !== 'string' ||
      (value.minutesTranscriptHash !== undefined && (typeof value.minutesTranscriptHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.minutesTranscriptHash)))) {
      throw new Error('会议档案信息无法读取');
    }
    const ids = new Set();
    for (const image of value.images) {
      if (!image || !ID.test(image.id) || ids.has(image.id) || typeof image.name !== 'string' || image.name.length > 140 ||
        !Number.isInteger(image.size) || image.size < 1 || image.size > MAX_IMAGE_BYTES || (image.timeMs !== null && !validTime(image.timeMs))) {
        throw new Error('会议配图信息无法读取');
      }
      ids.add(image.id);
    }
    return value;
  }

  _saveMeta(folder, meta) { writeAtomic(path.join(folder, 'meeting.json'), JSON.stringify(meta)); }

  _pcmSize(folder) {
    return pcmSize(safeEntry(path.join(folder, 'audio.wav'), 'file'));
  }

  _notes(folder) {
    const raw = readText(path.join(folder, 'notes.json'));
    return raw === null ? [] : normalizeNotes(JSON.parse(raw));
  }

  _saveNotesText(folder, notes = this._notes(folder)) {
    if (notes.length) writeAtomic(path.join(folder, '会议备注.txt'), notesText(notes));
  }

  _entry(folder, includeText = false, meta = this._meta(folder)) {
    const size = this._pcmSize(folder);
    const rawTranscript = readText(path.join(folder, 'transcript.json'));
    const segments = rawTranscript === null ? [] : normalizeSegments(JSON.parse(rawTranscript));
    const minutes = readText(path.join(folder, 'minutes.md'), MAX_MINUTES_CHARS * 4);
    const notes = this._notes(folder);
    const result = {
      id: meta.id, title: meta.title, startedAt: meta.startedAt, finishedAt: meta.finishedAt, mimeType: meta.mimeType, size,
      durationMs: Math.round(size * 1000 / PCM_BYTES_PER_SECOND), recording: !meta.finishedAt, interrupted: meta.interrupted,
      transcriptStatus: segments.length ? 'ready' : meta.transcriptError ? 'failed' : 'pending',
      minutesStatus: minutes ? 'ready' : meta.minutesError ? 'failed' : 'pending',
      minutesNeedsRefresh: Boolean(minutes && rawTranscript && meta.minutesTranscriptHash && meta.minutesTranscriptHash !== transcriptHash(rawTranscript)),
      transcriptError: meta.transcriptError, minutesError: meta.minutesError,
      speakerCount: new Set(segments.map(segment => segment.speaker).filter(speaker => speaker !== '说话人未区分')).size, images: meta.images,
      noteCount: notes.length,
    };
    if (!includeText) return result;
    return { ...result, segments, notes, minutes: minutes || '', transcript: segments.length || meta.images.length || notes.length ? originalMarkdown({ ...result, segments, notes }) : '' };
  }

  openRecording({ projectId, title, mimeType = 'audio/wav', startedAt = new Date().toISOString() } = {}) {
    const name = titleText(title);
    if (mimeType !== 'audio/wav' || !Number.isFinite(Date.parse(startedAt))) throw new Error('会议录音格式或开始时间无效');
    const root = this._root(projectId, true);
    const id = randomUUID();
    const folder = path.join(root, id);
    fs.mkdirSync(folder);
    writeAtomic(path.join(folder, 'audio.wav'), wavHeader(0));
    const meta = { version: 1, id, title: name, mimeType, startedAt: new Date(startedAt).toISOString(), finishedAt: '', interrupted: false, transcriptError: '', minutesError: '', images: [] };
    this._saveMeta(folder, meta);
    return this._entry(folder, false, meta);
  }

  _recordingAppend({ projectId, id, bytes } = {}) {
    const folder = this._folder(projectId, id);
    if (this._meta(folder).finishedAt) throw new Error('会议录音已经完成');
    validateChunk(bytes);
    const size = appendSize(this._pcmSize(folder), bytes);
    return { file: path.join(folder, 'audio.wav'), bytes, size };
  }

  appendRecording(input) {
    const { file, bytes, size } = this._recordingAppend(input);
    fs.appendFileSync(file, bytes, { flush: true });
    return { size };
  }

  async appendRecordingAsync({ projectId, id, bytes } = {}) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('会议编号无效');
    const base = this._projectBase(projectId);
    const root = path.join(base, '会议');
    const folder = path.join(root, id);
    for (const directory of [base, root, folder]) {
      if (!await safeEntryAsync(directory, 'directory')) throw new Error('当前项目没有这场会议');
    }
    const metaFile = path.join(folder, 'meeting.json');
    const metaStat = await safeEntryAsync(metaFile, 'file');
    if (metaStat?.size > META_BYTES) throw new Error('会议档案超过读取限制');
    const raw = metaStat ? await fs.promises.readFile(metaFile, 'utf8') : null;
    if (this._parseMeta(folder, raw).finishedAt) throw new Error('会议录音已经完成');
    validateChunk(bytes);
    const file = path.join(folder, 'audio.wav');
    const size = appendSize(pcmSize(await safeEntryAsync(file, 'file')), bytes);
    await fs.promises.appendFile(file, bytes, { flush: true });
    return { size };
  }

  finishRecording({ projectId, id, interrupted = false } = {}) {
    const folder = this._folder(projectId, id);
    const meta = this._meta(folder);
    if (meta.finishedAt) { this._saveNotesText(folder); return this._entry(folder, false, meta); }
    const size = this._pcmSize(folder);
    if (!size) throw new Error('没有录到可保存的音频');
    const fd = fs.openSync(path.join(folder, 'audio.wav'), 'r+');
    try {
      // A power loss can leave half a PCM sample at the end of the last write.
      const bytes = size - (size % 2);
      if (!bytes) throw new Error('没有录到可保存的音频');
      if (bytes !== size) fs.ftruncateSync(fd, WAV_HEADER_BYTES + bytes);
      if (fs.writeSync(fd, wavHeader(bytes), 0, WAV_HEADER_BYTES, 0) !== WAV_HEADER_BYTES) throw new Error('会议录音暂未完成保存');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this._saveNotesText(folder);
    meta.finishedAt = new Date().toISOString();
    meta.interrupted = Boolean(interrupted);
    this._saveMeta(folder, meta);
    return this._entry(folder, false, meta);
  }

  abortRecording({ projectId, id } = {}) {
    const folder = this._folder(projectId, id);
    const meta = this._meta(folder);
    if (meta.finishedAt) return this._entry(folder, false, meta);
    if (this._pcmSize(folder) >= 2) return this.finishRecording({ projectId, id, interrupted: true });
    const notes = this._notes(folder);
    if (notes.length) {
      writeAtomic(path.join(folder, 'audio.wav'), wavHeader(0));
      this._saveNotesText(folder, notes);
      this._saveMeta(folder, { ...meta, finishedAt: new Date().toISOString(), interrupted: true });
      return this._entry(folder);
    }
    fs.unlinkSync(path.join(folder, 'meeting.json'));
    fs.unlinkSync(path.join(folder, 'audio.wav'));
    fs.rmdirSync(folder);
    return null;
  }

  recoverRecordings(projectId) {
    for (const folder of this._folders(projectId)) {
      const meeting = this._meta(folder);
      if (!meeting.finishedAt) this.abortRecording({ projectId, id: meeting.id });
    }
  }

  _folders(projectId) {
    const root = this._root(projectId);
    if (!root) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && ID.test(entry.name))
      .map(entry => this._folder(projectId, entry.name))
      .filter(folder => safeEntry(path.join(folder, 'meeting.json'), 'file'));
  }

  list(projectId) {
    return this._folders(projectId)
      .map(folder => this._entry(folder))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  }

  get(projectId, id) { return this._entry(this._folder(projectId, id), true); }

  getNotes(projectId, id) { return this._notes(this._folder(projectId, id)); }

  appendNote(projectId, id, { text, timeMs, noteId = randomUUID() } = {}) {
    const folder = this._folder(projectId, id);
    if (this._meta(folder).finishedAt) throw new Error('会议录音已经完成');
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_NOTE_CHARS ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('每条会议备注需要 1 至 2000 字');
    if (typeof noteId !== 'string' || !ID.test(noteId) || !validTime(timeMs) || timeMs > Math.round(this._pcmSize(folder) * 1000 / PCM_BYTES_PER_SECOND)) throw new Error('会议备注时间或编号无效');
    const notes = this._notes(folder);
    const previous = notes.find(note => note.id === noteId);
    if (previous) {
      if (previous.text !== text.trim()) throw new Error('该备注编号已用于其他内容');
      return previous;
    }
    if (notes.length >= MAX_NOTES) throw new Error('每场会议最多保存 500 条备注');
    const note = { id: noteId, text: text.trim(), timeMs, createdAt: new Date().toISOString() };
    const next = normalizeNotes([...notes, note]);
    writeAtomic(path.join(folder, 'notes.json'), JSON.stringify(next));
    return note;
  }

  saveTranscript(projectId, id, segments) {
    const folder = this._folder(projectId, id);
    const meta = this._meta(folder);
    if (!meta.finishedAt) throw new Error('请先完成录音');
    const text = JSON.stringify(normalizeSegments(segments));
    if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw new Error('会议转写超过档案大小限制');
    const file = path.join(folder, 'transcript.json');
    const previous = readText(file);
    // Older meetings have a Markdown report without its source hash. Attach
    // that report to the old transcript before replacing the transcript file.
    if (previous && previous !== text && !meta.minutesTranscriptHash && readText(path.join(folder, 'minutes.md'), MAX_MINUTES_CHARS * 4)) {
      meta.minutesTranscriptHash = transcriptHash(previous);
      this._saveMeta(folder, meta);
    }
    if (previous !== text) writeAtomic(file, text);
    if (meta.transcriptError) this.setError(projectId, id, 'transcript', '');
    return this.get(projectId, id);
  }

  saveMinutes(projectId, id, markdown) {
    const folder = this._folder(projectId, id);
    const meeting = this._entry(folder, true);
    if (!meeting.segments.length) throw new Error('请先生成会议转写');
    if (typeof markdown !== 'string' || !markdown.trim() || markdown.length > MAX_MINUTES_CHARS || markdown.includes('\u0000')) throw new Error('会议纪要内容无效');
    writeAtomic(path.join(folder, 'minutes.md'), `${markdown.trim()}\n`);
    const meta = this._meta(folder);
    this._saveMeta(folder, { ...meta, minutesError: '', minutesTranscriptHash: transcriptHash(readText(path.join(folder, 'transcript.json'))) });
    return this.get(projectId, id);
  }

  setError(projectId, id, kind, message) {
    if (kind !== 'transcript' && kind !== 'minutes') throw new Error('会议处理类型无效');
    const folder = this._folder(projectId, id);
    const meta = this._meta(folder);
    meta[`${kind}Error`] = typeof message === 'string' ? message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 400) : '';
    this._saveMeta(folder, meta);
    return this.get(projectId, id);
  }

  addImage(projectId, id, { bytes, name = '会议配图.png', timeMs = null } = {}) {
    const folder = this._folder(projectId, id);
    const meta = this._meta(folder);
    if (!meta.finishedAt) throw new Error('请先完成录音');
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_IMAGE_BYTES || meta.images.length >= MAX_IMAGES ||
      meta.images.reduce((sum, image) => sum + image.size, bytes.byteLength) > MAX_IMAGE_TOTAL) throw new Error('每场会议最多保存 20 张图片，单张 8 MiB，合计 48 MiB');
    if (typeof name !== 'string' || (timeMs !== null && !validTime(timeMs))) throw new Error('会议配图信息无效');
    const png = validatePng(bytes);
    const image = { id: randomUUID(), name: path.win32.basename(name).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 140) || '会议配图.png', timeMs, size: png.buffer.length };
    const directory = path.join(folder, 'images');
    safeEntry(directory, 'directory', true);
    const target = path.join(directory, `${image.id}.png`);
    writeAtomic(target, png.buffer);
    try { this._saveMeta(folder, { ...meta, images: [...meta.images, image] }); }
    catch (error) { fs.unlinkSync(target); throw error; }
    return this.get(projectId, id);
  }

  assetPath(projectId, id, kind) {
    const folder = this._folder(projectId, id);
    if (kind === 'notes') {
      const notes = this._notes(folder);
      if (!notes.length) throw new Error('当前会议还没有备注');
      this._saveNotesText(folder, notes);
      return path.join(folder, '会议备注.txt');
    }
    if (kind === 'transcript') {
      const { transcript } = this._entry(folder, true);
      if (!transcript) throw new Error('当前会议还没有图文原稿');
      const file = path.join(folder, 'transcript.md');
      if (readText(file) !== transcript) writeAtomic(file, transcript);
      return file;
    }
    if (kind === 'audio') {
      const meta = this._meta(folder);
      if (!meta.finishedAt) throw new Error('会议录音尚未完成');
      if (!this._pcmSize(folder) && !this._notes(folder).length) throw new Error('会议录音没有声音数据');
      return path.join(folder, 'audio.wav');
    }
    if (kind === 'minutes') {
      const file = path.join(folder, 'minutes.md');
      if (!safeEntry(file, 'file')) throw new Error('当前会议还没有会议纪要');
      return file;
    }
    throw new Error('不支持的会议文件类型');
  }

  originalArchive(projectId, id) {
    const folder = this._folder(projectId, id);
    const meeting = this._entry(folder, true);
    if (!meeting.transcript) throw new Error('当前会议还没有图文原稿');
    const zip = new AdmZip();
    zip.addFile('会议原稿.md', Buffer.from(meeting.transcript));
    if (meeting.notes.length) zip.addFile('会议备注.txt', Buffer.from(notesText(meeting.notes)));
    if (meeting.images.length) safeEntry(path.join(folder, 'images'), 'directory');
    for (const image of meeting.images) {
      const file = path.join(folder, 'images', `${image.id}.png`);
      if (safeEntry(file, 'file')?.size !== image.size) throw new Error('会议配图丢失或内容已变化');
      const png = validatePng(fs.readFileSync(file));
      zip.addFile(`images/${image.id}.png`, png.buffer);
    }
    return zip.toBuffer();
  }
}

module.exports = { MeetingStore, originalMarkdown, normalizeSegments, normalizeNotes, notesText, MAX_MINUTES_CHARS };
