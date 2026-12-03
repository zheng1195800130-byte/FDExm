'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { speakerLabeler, recurringVoices, supplementDiarization, normalizeVoice, UNKNOWN_SPEAKER } = require('../desktop/meeting-speakers.cjs');

const sampleRate = 16000;
const labeler = (segments, seconds = 40) => {
  const label = speakerLabeler(segments, seconds * sampleRate);
  return (from, to) => label(from * sampleRate, to * sampleRate);
};

test('持续或反复出现的说话人沿用编号，短碎片和没有声纹的片段保留为未区分', () => {
  const label = labeler([
    { start: 0, end: 2.5, speaker: 90 },
    { start: 3, end: 8, speaker: 8 },
    { start: 10, end: 13, speaker: 9 },
    { start: 14, end: 16.5, speaker: 90 },
    { start: 18, end: 23, speaker: 8 },
  ]);
  assert.equal(label(0, 2.5), '说话人 1');
  assert.equal(label(3, 8), '说话人 2');
  assert.equal(label(9, 9.8), UNKNOWN_SPEAKER);
  assert.equal(label(10, 13), UNKNOWN_SPEAKER);
  assert.equal(label(14, 16.5), '说话人 1');
  assert.equal(label(18, 23), '说话人 2');
});

test('多人重叠或同一识别范围存在明显换人时，不误标为单一说话人', () => {
  const label = labeler([
    { start: 0, end: 10, speaker: 3 },
    { start: 4, end: 14, speaker: 6 },
    { start: 5, end: 9, speaker: 3 },
    { start: 18, end: 30, speaker: 3 },
    { start: 30, end: 35, speaker: 6 },
  ]);
  assert.equal(label(2, 4), '说话人 1');
  assert.equal(label(4, 10), UNKNOWN_SPEAKER);
  assert.equal(label(18, 35), UNKNOWN_SPEAKER);
  assert.equal(label(30, 35), '说话人 2');
});

test('异常、越界和空声纹输入不能生成虚假编号', () => {
  const label = labeler([
    null,
    { start: 0, end: 10, speaker: -1 },
    { start: NaN, end: 10, speaker: 1 },
    { start: 30, end: 25, speaker: 1 },
    { start: 38, end: 90, speaker: 8 },
  ]);
  assert.equal(label(0, 10), UNKNOWN_SPEAKER);
  assert.equal(label(35, 40), UNKNOWN_SPEAKER);
  assert.equal(label(40, 40), UNKNOWN_SPEAKER);
  assert.equal(labeler(null)(0, 10), UNKNOWN_SPEAKER);
});

test('一个未经复核的短暂声段不能单独产生说话人，持续发言仍可识别', () => {
  const label = labeler([
    { start: 0, end: 6, speaker: 0 },
    { start: 8, end: 11, speaker: 1 },
    { start: 14, end: 17, speaker: 1 },
    { start: 20, end: 34, speaker: 2 },
  ]);
  assert.equal(label(0, 6), UNKNOWN_SPEAKER);
  assert.equal(label(8, 11), '说话人 1');
  assert.equal(label(20, 34), '说话人 2');
});

test('已由声纹复核的编号数按证据确定，原始碎群仍保留重叠边界', () => {
  const verified = Array.from({ length: 6 }, (_, speaker) => ({
    start: speaker * 6, end: speaker * 6 + 5, speaker, confirmed: true,
  }));
  const label = labeler([...verified,
    { start: 3, end: 4, speaker: 20 },
    { start: 38, end: 43, speaker: 20 },
    { start: 45, end: 50, speaker: 20 },
  ], 52);
  assert.deepEqual(verified.map(({start}) => label(start, start + 2)),
    verified.map(({speaker}) => `说话人 ${speaker + 1}`));
  assert.equal(label(2, 5), UNKNOWN_SPEAKER);
  assert.equal(label(38, 43), UNKNOWN_SPEAKER);
});

test('切点保留可信发言和明确交接，略过短暂空隙', () => {
  const label = speakerLabeler([
    { start: 0, end: 5, speaker: 0, confirmed: true },
    { start: 5.2, end: 10, speaker: 1, confirmed: true },
    { start: 10, end: 12, speaker: 2 },
    { start: 20, end: 25, speaker: 1, confirmed: true },
    { start: 25.9, end: 32, speaker: 0, confirmed: true },
  ], 40 * sampleRate);
  assert.deepEqual(label.boundaries, [0, 5.1, 10, 20, 32].map(time => time * sampleRate));
});

const observation = (start, window, vector) => ({
  start: start * sampleRate, end: (start + 2.5) * sampleRate, window, voice: normalizeVoice(vector),
});

test('自动补分要求三个独立录音窗口互相印证，声音近似的混合段不串号', () => {
  const one = [1, 0], two = [0.28, 0.96], bridge = [1.28, 0.96];
  const voices = [observation(0, 0, one), observation(4, 1, one), observation(8, 2, one),
    observation(12, 3, two), observation(16, 4, two), observation(20, 5, two), observation(24, 6, bridge)];
  const matched = recurringVoices(voices);
  assert.deepEqual(matched.map(({ window, speaker }) => [window, speaker]), [[0, 0], [1, 0], [2, 0], [3, 1], [4, 1], [5, 1]]);
  assert.deepEqual(recurringVoices([voices[0], voices[1], observation(6, 1, one)]), []);
});

test('声纹补分沿用已印证的编号，并保留相互冲突和重叠时段', () => {
  const raw = [
    { start: 0, end: 3, speaker: 0 }, { start: 4, end: 7, speaker: 0 },
    { start: 8, end: 10.5, speaker: 1 }, { start: 10, end: 12, speaker: 0 },
  ];
  const voice = [1, 0];
  const observations = [0, 4, 8, 14].map((time, window) => observation(time, window, voice));
  const refined = supplementDiarization(raw, observations, 20 * sampleRate, sampleRate);
  const label = speakerLabeler(refined, 20 * sampleRate);
  assert.equal(label(0, 3 * sampleRate), '说话人 1');
  assert.equal(label(14 * sampleRate, 16.5 * sampleRate), '说话人 1');
  assert.equal(label(9 * sampleRate, 11 * sampleRate), UNKNOWN_SPEAKER);
  assert.ok(!refined.some(span => span.confirmed && span.start === 8));
});

test('多个无重叠的原生分组由独立声纹印证时沿用同一编号', () => {
  const raw = [
    { start: 0, end: 3, speaker: 2 }, { start: 5, end: 8, speaker: 2 },
    { start: 10, end: 13, speaker: 8 }, { start: 15, end: 18, speaker: 8 },
    { start: 20, end: 23, speaker: 9 }, { start: 25, end: 28, speaker: 9 },
  ];
  const observations = [0, 5, 10, 15].map((start, window) => observation(start, window, [1, 0]));
  const label = labeler(supplementDiarization(raw, observations, 30 * sampleRate, sampleRate), 30);
  assert.equal(label(0, 3), '说话人 1');
  assert.equal(label(10, 13), '说话人 1');
  assert.equal(label(20, 23), UNKNOWN_SPEAKER);
});

test('相同声纹建议无法抹去原检测到的多人同时发言', () => {
  const raw = [
    { start: 0, end: 3, speaker: 0 }, { start: 4, end: 7, speaker: 0 },
    { start: 8, end: 11, speaker: 1 }, { start: 12, end: 15, speaker: 1 },
    { start: 16, end: 20, speaker: 0 }, { start: 19, end: 22, speaker: 1 },
  ];
  const observations = [0, 4, 8, 12].map((time, window) => observation(time, window, [1, 0]));
  const refined = supplementDiarization(raw, observations, 24 * sampleRate, sampleRate);
  const label = speakerLabeler(refined, 24 * sampleRate);
  assert.equal(label(0, 3 * sampleRate), '说话人 1');
  assert.equal(label(8 * sampleRate, 11 * sampleRate), '说话人 1');
  assert.equal(label(19 * sampleRate, 20 * sampleRate), UNKNOWN_SPEAKER);
  assert.equal(label(16 * sampleRate, 20 * sampleRate), UNKNOWN_SPEAKER);
});

test('临时分组内出现少数相反声纹时，仅隔离有冲突的区间', () => {
  const raw = Array.from({ length: 10 }, (_, i) => ({ start: i * 5, end: i * 5 + 3, speaker: i < 7 ? 0 : 1 }));
  const voices = raw.map(({ start }, i) => observation(start, i, i < 6 ? [1, 0] : [0, 1]));
  const label = labeler(supplementDiarization(raw, voices, 50 * sampleRate, sampleRate), 50);
  assert.equal(label(0, 3), '说话人 1');
  assert.equal(label(25, 28), '说话人 1');
  assert.equal(label(30, 33), UNKNOWN_SPEAKER);
  assert.equal(label(35, 38), '说话人 2');
});
