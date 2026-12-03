'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MeetingSpeech } = require('../desktop/meeting-speech.cjs');
const { recognitionChunks, transcriptPieces, omitSilentRows, readPcm, voiceWindows } = require('../desktop/meeting-speech-worker.cjs');

test('只跳过全静音窗口，低音量和分人缺段仍按原始位置送转写', () => {
  const rate = 16_000;
  const samples = new Float32Array(43 * rate);
  const quietSpeech = 14 * rate;
  samples[quietSpeech] = 1 / 32768;
  samples.fill(0.08, 33 * rate);
  const chunks = [...recognitionChunks(samples)];
  assert.equal(chunks[0].start, 12 * rate);
  assert.ok(chunks[0].end > quietSpeech);
  assert.equal(chunks.at(-1).end, samples.length);
  assert.ok(chunks.every(chunk => chunk.end - chunk.start < 14 * rate));
  assert.ok(chunks.every((chunk, index) => !index || chunk.start >= chunks[index - 1].end));
  assert.deepEqual([...recognitionChunks(new Float32Array(21 * rate))], []);
});

test('接近静音处切窗，连续发言区间完整且不重复', () => {
  const rate = 16_000, samples = new Float32Array(29 * rate).fill(0.2);
  samples.fill(0, 12.5 * rate - 400, 12.5 * rate + 400);
  const chunks = [...recognitionChunks(samples)];
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[0].end, 12.5 * rate);
  assert.equal(chunks.at(-1).end, samples.length);
  assert.ok(chunks.every((chunk, index) => !index || chunk.start === chunks[index - 1].end));
});

test('可重建的原文按可信说话人边界分段，未区分部分保留文字', () => {
  const rate = 16_000;
  const label = (start) => start < 4 * rate ? '说话人 1' : '说话人未区分';
  label.boundaries = [4 * rate];
  const result = transcriptPieces({
    start: rate, end: 8 * rate, text: '先确认需求再继续处理',
    tokens: [...'先确认需求再继续处理'], timestamps: [0.2, 0.7, 1.0, 1.5, 2.0, 3.4, 3.8, 4.2, 4.8, 5.1],
  }, label);
  assert.deepEqual(result, [
    { startMs: 1200, endMs: 4400, speaker: '说话人 1', text: '先确认需求' },
    { startMs: 4400, endMs: 6450, speaker: '说话人未区分', text: '再继续处理' },
  ]);
});

test('词元无法重建识别文字时保留完整原文和窗口时间', () => {
  const label = () => '说话人未区分';
  label.boundaries = [48_000];
  assert.deepEqual(transcriptPieces({
    start: 0, end: 96_000, text: '共确认 12 人', tokens: ['共','确认','十二','人'], timestamps: [0, 1, 2, 3],
  }, label), [{ startMs: 0, endMs: 6000, speaker: '说话人未区分', text: '共确认 12 人' }]);
});

test('声纹取样使用识别到的发言范围，跳过特殊词元和长停顿', () => {
  const start = 16_000;
  const row = {
    start, end: start + 8 * 16_000,
    tokens: ['<|zh|>', ...'先确认这个问题', ...'再看现有结果'],
    timestamps: [0, 0.7, 0.95, 1.2, 1.45, 1.7, 1.95, 2.2, 4, 4.3, 4.6, 4.9, 5.2, 5.5],
  };
  assert.deepEqual([...voiceWindows(row)], [
    { start: start + 10_240, end: start + 39_520 },
    { start: start + 63_040, end: start + 92_320 },
  ]);
  assert.deepEqual([...voiceWindows({ ...row, timestamps: [...row.timestamps].reverse() })], []);
});

test('静音时间段的误识别被滤掉，极低音量的真实样本仍保留文字', () => {
  const samples = new Float32Array(48_000);
  samples[12_000] = 19 / 32768;
  samples[33_000] = 1 / 32768;
  const falseStart = { startMs: 840, endMs: 2000, text: '误识别' };
  const quiet = { startMs: 2000, endMs: 2600, text: '低音量发言' };
  assert.deepEqual(omitSilentRows(samples, [falseStart, quiet]), [quiet]);
});

test('WAV 解码支持带对齐填充的附加区块，并拒绝不同采样率', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fde-speech-'));
  const file = path.join(root, '样例.wav');
  t.after(async () => { await fs.rm(file, { force: true }); await fs.rmdir(root); });
  const wave = Buffer.alloc(60);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(52, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(16000, 24);
  wave.writeUInt32LE(32000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('JUNK', 36);
  wave.writeUInt32LE(1, 40);
  wave.write('data', 46);
  wave.writeUInt32LE(6, 50);
  wave.writeInt16LE(-32768, 54);
  wave.writeInt16LE(16384, 58);
  await fs.writeFile(file, wave);
  assert.deepEqual([...readPcm(file)], [-1, 0, 0.5]);
  wave.writeUInt32LE(44100, 24);
  await fs.writeFile(file, wave);
  assert.throws(() => readPcm(file), /16 kHz 单声道 WAV/);
});

test('损坏的下载不能激活模型，并能清理临时安装目录', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fde-speech-'));
  t.after(async () => {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('fde-speech-')) await fs.rm(root, { recursive: true, force: true });
  });
  const speech = new MeetingSpeech({ modelDir: root, fetcher: async () => new Response('damaged file') });
  if (!speech.status().runtimeAvailable) return t.skip('当前平台未安装可选语音组件');
  await assert.rejects(speech.install(), /语音模型校验失败/);
  assert.equal(speech.status().available, false);
  assert.equal(speech.status().installing, false);
  assert.deepEqual(await fs.readdir(root), []);
});
