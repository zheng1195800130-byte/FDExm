'use strict';

const fs = require('node:fs');
const { availableParallelism, constants, setPriority } = require('node:os');
const { modelPaths } = require('./meeting-speech.cjs');
const { speakerLabeler, supplementDiarization, normalizeVoice, UNKNOWN_SPEAKER } = require('./meeting-speakers.cjs');

const sampleRate = 16000;
const maxSamples = sampleRate * 7200;
const recognitionWindow = sampleRate * 12;
const quietFrame = sampleRate / 20;
const splitMargin = sampleRate;
const minimumTurn = sampleRate;
const invalidWave = '录音格式无效，转写需要 16 kHz 单声道 WAV';

// Electron forbids the external ArrayBuffer returned by sherpa.readWave().
// Decode the recorded PCM directly into a V8-owned array for the recognizers.
function readPcm(wavPath) {
  const file = fs.openSync(wavPath, 'r');
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.size <= 44 || stat.size > maxSamples * 2 + 65536) throw new Error('录音为空、文件不可读取或超过两小时');
    const buffer = Buffer.alloc(65536);
    const read = (offset, length) => {
      if (length > buffer.length || fs.readSync(file, buffer, 0, length, offset) !== length) throw new Error(invalidWave);
    };
    read(0, 12);
    const end = buffer.readUInt32LE(4) + 8;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE' || end > stat.size) throw new Error(invalidWave);
    let hasFormat = false;
    for (let offset = 12, chunk = 0; offset + 8 <= end && chunk < 256; chunk++) {
      read(offset, 8);
      const type = buffer.toString('ascii', 0, 4);
      const length = buffer.readUInt32LE(4);
      const start = offset + 8;
      if (start + length > end) break;
      if (type === 'fmt ' && length >= 16) {
        read(start, 16);
        hasFormat = buffer.readUInt16LE(0) === 1 && buffer.readUInt16LE(2) === 1 &&
          buffer.readUInt32LE(4) === sampleRate && buffer.readUInt16LE(12) === 2 && buffer.readUInt16LE(14) === 16;
      }
      if (type === 'data' && hasFormat && length > 0 && length % 2 === 0 && length <= maxSamples * 2) {
        const samples = new Float32Array(length / 2);
        for (let position = 0; position < length; position += buffer.length) {
          const size = Math.min(buffer.length, length - position);
          read(start + position, size);
          for (let byte = 0; byte < size; byte += 2) samples[(position + byte) / 2] = buffer.readInt16LE(byte) / 32768;
        }
        return samples;
      }
      offset = start + length + length % 2;
    }
    throw new Error(invalidWave);
  } finally {
    fs.closeSync(file);
  }
}

function quietBoundary(samples, target) {
  let best = target, score = Infinity;
  for (let middle = target - splitMargin; middle <= target + splitMargin; middle += quietFrame) {
    let energy = 0;
    for (let sample = middle - quietFrame / 2; sample < middle + quietFrame / 2; sample++) {
      energy += samples[sample] ** 2;
    }
    if (energy < score || (energy === score && Math.abs(middle - target) < Math.abs(best - target))) {
      best = middle;
      score = energy;
    }
  }
  return best;
}

function* recognitionChunks(samples) {
  // Only discard digital silence. The speaker detector must never decide
  // which parts of a recording are sent to speech recognition.
  for (let start = 0; start < samples.length;) {
    const end = samples.length - start <= recognitionWindow + splitMargin + quietFrame
      ? samples.length : quietBoundary(samples, start + recognitionWindow);
    for (let sample = start; sample < end; sample++) {
      if (samples[sample] === 0) continue;
      yield { start, end };
      break;
    }
    start = end;
  }
}

const cleanText = text => text.replace(/<\|[a-z0-9_]+\|>/gi, '').trim();
const unknownSpeaker = () => UNKNOWN_SPEAKER;

function transcriptPieces({ start, end, text, tokens, timestamps }, labelSpeaker) {
  const asRow = (first, last, value) => ({
    startMs: Math.round(first * 1000 / sampleRate),
    endMs: Math.max(Math.round(first * 1000 / sampleRate) + 1, Math.round(last * 1000 / sampleRate)),
    speaker: labelSpeaker(first, last),
    text: value,
  });
  if (!Array.isArray(tokens) || !Array.isArray(timestamps) || !tokens.length || tokens.length !== timestamps.length ||
      tokens.some(token => typeof token !== 'string') || cleanText(tokens.join('')) !== text ||
      timestamps.some((time, index) => !Number.isFinite(time) || time < 0 || time * sampleRate >= end - start || (index && time < timestamps[index - 1]))) {
    return [asRow(start, end, text)];
  }
  const times = timestamps.map(time => start + Math.floor(time * sampleRate));
  const first = times[0], last = Math.min(end, times.at(-1) + Math.round(sampleRate * 0.35));
  const cuts = [];
  let previous = 0;
  for (const boundary of labelSpeaker.boundaries || []) {
    if (boundary <= first) continue;
    if (boundary >= last) break;
    const next = times.findIndex(time => time >= boundary);
    if (next < previous + 3 || tokens.length - next < 3) continue;
    if (times[next] - times[previous] < minimumTurn || last - times[next] < minimumTurn) continue;
    cuts.push(next);
    previous = next;
  }
  if (!cuts.length) return [asRow(first, last, text)];
  const pieces = [], stops = [...cuts, tokens.length];
  let offset = 0;
  for (const stop of stops) {
    const value = cleanText(tokens.slice(offset, stop).join(''));
    if (value) pieces.push(asRow(times[offset], stop < times.length ? times[stop] : last, value));
    offset = stop;
  }
  return pieces;
}

function omitSilentRows(samples, rows) {
  // A nonzero click can cause the recognizer to hallucinate words later in
  // an otherwise zeroed window. Drop only rows aligned to digital silence.
  const samplesPerMs = sampleRate / 1000;
  return rows.filter(({ startMs, endMs }) => {
    const first = Math.max(0, (startMs - 1) * samplesPerMs);
    const last = Math.min(samples.length, (endMs + 1) * samplesPerMs);
    return samples.subarray(first, last).some(value => value !== 0);
  });
}

function* voiceWindows({ start, end, tokens, timestamps }) {
  if (!Array.isArray(tokens) || !Array.isArray(timestamps) || tokens.length !== timestamps.length) return;
  let first, last;
  const times = timestamps.flatMap((time, index) =>
    typeof tokens[index] === 'string' && cleanText(tokens[index]) && Number.isFinite(time) && time >= 0 &&
    time * sampleRate < end - start ? [start + Math.round(time * sampleRate)] : []);
  if (times.some((time, index) => index && time < times[index - 1])) return;

  for (const time of [...times, Infinity]) {
    if (first !== undefined && time - last > sampleRate * 0.5) {
      const from = Math.max(start, first - Math.round(sampleRate * 0.06));
      const to = Math.min(end, last + Math.round(sampleRate * 0.27));
      const length = to - from;
      if (length >= sampleRate * 1.45) {
        const count = Math.round(length / (sampleRate * 2.5));
        for (let i = 0; i < count; i++) {
          yield { start: from + Math.round(i * length / count), end: from + Math.round((i + 1) * length / count) };
        }
      }
      first = undefined;
    }
    first ??= time;
    last = time;
  }
}

function observeVoices(sherpa, model, numThreads, samples, recognized) {
  const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: model.embedding, numThreads });
  const observations = [];
  for (const [window, row] of recognized.entries()) {
    for (const { start, end } of voiceWindows(row)) {
      const wave = samples.subarray(start, end);
      if (!wave.some(sample => sample !== 0)) continue;
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples: wave, sampleRate });
      stream.inputFinished();
      if (!extractor.isReady(stream)) continue;
      // Use V8-owned memory in the Electron worker.
      const voice = normalizeVoice(extractor.compute(stream, false));
      if (voice) observations.push({ start, end, window, voice });
    }
  }
  return observations;
}

function labelTranscript(sherpa, model, numThreads, samples, recognized) {
  // An isolated digital click may produce a recognized row aligned entirely
  // to silence. Exclude that row when finding the range for diarization.
  const hasAudio = row => omitSilentRows(samples, transcriptPieces(row, unknownSpeaker)).length > 0;
  const first = recognized.findIndex(hasAudio), last = recognized.findLastIndex(hasAudio);
  if (first < 0) return unknownSpeaker;
  const useful = recognized.slice(first, last + 1);
  let diarized = [];
  try {
    const diarizer = new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: model.segmentation }, numThreads },
      embedding: { model: model.embedding, numThreads },
      clustering: { numClusters: -1, threshold: 0.7 },
      minDurationOn: 0.2,
      minDurationOff: 0.3,
    });
    const start = useful[0].start, end = useful.at(-1).end;
    const offset = start / sampleRate;
    diarized = diarizer.process(samples.subarray(start, end)).map(segment => ({
      ...segment, start: segment.start + offset, end: segment.end + offset,
    }));
  } catch {
    // An unavailable speaker estimate still leaves recognized text.
  }
  if (useful.length >= 3) {
    try {
      const observations = observeVoices(sherpa, model, numThreads, samples, useful);
      diarized = supplementDiarization(diarized, observations, samples.length, sampleRate);
    } catch {
      // Keep the diarizer's result if the independent voice comparison fails.
    }
  }
  return speakerLabeler(diarized, samples.length, sampleRate);
}

function transcribe(folder, wavPath) {
  const samples = readPcm(wavPath);
  if (!samples.some(sample => sample !== 0)) return [];
  let sherpa;
  try { sherpa = require('sherpa-onnx-node'); }
  catch { throw new Error('本地语音组件无法加载，请检查应用安装'); }

  const model = modelPaths(folder);
  const numThreads = Math.min(4, availableParallelism());
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: { senseVoice: { model: model.recognizer, language: 'auto', useInverseTextNormalization: 1 }, tokens: model.tokens, numThreads },
  });
  const recognized = [];
  for (const { start, end } of recognitionChunks(samples)) {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: samples.subarray(start, end), sampleRate });
    recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    const text = cleanText(result.text);
    if (!/[\p{L}\p{N}]/u.test(text) || /nospeech/i.test(result.event || '')) continue;
    recognized.push({ start, end, text, tokens: result.tokens, timestamps: result.timestamps });
  }
  if (!recognized.length) return [];
  const labelSpeaker = labelTranscript(sherpa, model, numThreads, samples, recognized);
  return omitSilentRows(samples, recognized.flatMap(row => transcriptPieces(row, labelSpeaker)));
}

if (require.main === module && process.send) {
  // Let recording and the workbench take CPU time first under contention.
  try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); }
  catch { /* Some runtimes do not allow changing process priority. */ }
  let result;
  try { result = { rows: transcribe(process.argv[2], process.argv[3]) }; }
  catch (error) { result = { error: /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '本地语音识别失败，可从会议历史重试' }; }
  process.send(result, () => process.disconnect());
}

module.exports = { recognitionChunks, transcriptPieces, omitSilentRows, readPcm, voiceWindows };
