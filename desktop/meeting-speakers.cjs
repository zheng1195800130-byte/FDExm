'use strict';

const UNKNOWN_SPEAKER = '说话人未区分';
const recurrenceSimilarity = 0.70;
const profileMargin = 0.10;
const nearestVoiceCount = 16;
const MIXED_SPEECH = Symbol('mixed speech');

function speakerTimeline(segments, sampleCount, sampleRate) {
  const events = [];
  for (const segment of segments) {
    const { start, end, speaker } = segment || {};
    const id = segment?.mixed ? MIXED_SPEECH : speaker;
    if (!Number.isFinite(start) || !Number.isFinite(end) || (id !== MIXED_SPEECH && (!Number.isSafeInteger(id) || id < 0))) continue;
    const from = Math.max(0, Math.round(start * sampleRate));
    const to = Math.min(sampleCount, Math.round(end * sampleRate));
    if (to <= from) continue;
    events.push({ at: from, speaker: id, change: 1 }, { at: to, speaker: id, change: -1 });
  }
  events.sort((left, right) => left.at - right.at);

  const active = new Map();
  const spans = [];
  const overlaps = [];
  let previous = 0;
  for (const { at, speaker, change } of events) {
    // Overlapping voices cannot support attributing a single mixed transcript.
    if (at > previous && active.size > 0) {
      const separate = active.size === 1 && !active.has(MIXED_SPEECH);
      const target = separate ? spans : overlaps;
      const only = separate ? active.keys().next().value : undefined;
      const last = target.at(-1);
      if (last && last.speaker === only && last.end === previous) last.end = at;
      else target.push({ start: previous, end: at, speaker: only });
    }
    previous = at;
    const count = (active.get(speaker) || 0) + change;
    if (count) active.set(speaker, count);
    else active.delete(speaker);
  }
  return { spans, overlaps };
}

function speakerLabeler(diarized, sampleCount, sampleRate = 16000) {
  const segments = Array.isArray(diarized) ? diarized : [];
  const { spans, overlaps } = speakerTimeline(segments, sampleCount, sampleRate);
  const confirmed = new Set(segments.filter(segment => segment?.confirmed).map(segment => segment.speaker));
  const support = new Map();
  for (const { start, end, speaker } of spans) {
    const length = end - start;
    if (length < sampleRate * 0.75) continue;
    const evidence = support.get(speaker) || { samples: 0, longest: 0, turns: 0, end: -Infinity };
    evidence.samples += length;
    evidence.longest = Math.max(evidence.longest, length);
    if (start - evidence.end >= sampleRate * 0.5) evidence.turns++;
    evidence.end = end;
    support.set(speaker, evidence);
  }

  const enoughSupport = speaker => {
    const evidence = support.get(speaker);
    if (!evidence || evidence.samples < sampleRate * 4) return false;
    // Once voices have been independently corroborated, the native clustering
    // alone cannot introduce another person. Unverified spans still count as
    // competing speech and preserve overlaps in the timeline.
    if (confirmed.size) return confirmed.has(speaker);
    return evidence.turns >= 2 || evidence.longest >= sampleRate * 12;
  };
  const boundaries = new Set();
  for (let i = 1; i < spans.length; i++) {
    const before = spans[i - 1];
    const after = spans[i];
    if (before.speaker === after.speaker || !enoughSupport(before.speaker) || !enoughSupport(after.speaker)) continue;
    if (before.end - before.start < sampleRate || after.end - after.start < sampleRate || after.start - before.end > sampleRate * 0.3) continue;
    boundaries.add(Math.round((before.end + after.start) / 2));
  }
  const labeledSpans = spans.filter(span => confirmed.has(span.speaker) && enoughSupport(span.speaker) && span.end - span.start >= sampleRate * 2);
  for (let i = 0; i < labeledSpans.length; i++) {
    const span = labeledSpans[i];
    const before = labeledSpans[i - 1], after = labeledSpans[i + 1];
    // Keep the identifiable part of an ASR window even when the surrounding
    // speech has no reliable attribution. Do not cut out brief detector gaps.
    if (!before || span.start - before.end > sampleRate) boundaries.add(span.start);
    if (!after || after.start - span.end > sampleRate) boundaries.add(span.end);
  }

  const labels = new Map();
  const label = (start, end) => {
    const length = end - start;
    if (!(length > 0)) return UNKNOWN_SPEAKER;

    let mixed = 0;
    for (const span of overlaps) {
      if (span.start >= end) break;
      if (span.end <= start) continue;
      mixed += Math.min(span.end, end) - Math.max(span.start, start);
      if (mixed > sampleRate * 0.18) return UNKNOWN_SPEAKER;
    }

    const overlap = new Map();
    let total = 0;
    for (const span of spans) {
      if (span.start >= end) break;
      if (span.end <= start) continue;
      const samples = Math.min(span.end, end) - Math.max(span.start, start);
      overlap.set(span.speaker, (overlap.get(span.speaker) || 0) + samples);
      total += samples;
    }
    let winner;
    let best = 0;
    for (const [speaker, samples] of overlap) {
      if (samples > best) { winner = speaker; best = samples; }
    }
    if (!enoughSupport(winner) || best < length * 0.6 || total - best > Math.max(sampleRate * 0.25, best * 0.18)) return UNKNOWN_SPEAKER;
    if (!labels.has(winner)) labels.set(winner, `说话人 ${labels.size + 1}`);
    return labels.get(winner);
  };
  return Object.assign(label, { boundaries: [...boundaries].sort((left, right) => left - right) });
}

function cosine(left, right) {
  let dot = 0;
  for (let i = 0; i < left.length; i++) dot += left[i] * right[i];
  return dot;
}

function normalizeVoice(vector) {
  const magnitude = Math.sqrt(cosine(vector, vector));
  return Number.isFinite(magnitude) && magnitude > 0 ? Float32Array.from(vector, value => value / magnitude) : null;
}

function recurringVoices(observations) {
  const nearest = observations.map(() => []);
  const addNeighbor = (list, index, similarity) => {
    const previous = list.findIndex(candidate => observations[candidate.index].window === observations[index].window);
    if (previous !== -1) {
      if (list[previous].similarity >= similarity) return;
      list.splice(previous, 1);
    }
    const next = list.findIndex(candidate => candidate.similarity < similarity);
    if (next !== -1) list.splice(next, 0, { index, similarity });
    else if (list.length < nearestVoiceCount) list.push({ index, similarity });
    if (list.length > nearestVoiceCount) list.pop();
  };
  for (const [i, left] of observations.entries()) {
    for (let j = i + 1; j < observations.length; j++) {
      const right = observations[j];
      if (left.window === right.window) continue;
      const similarity = cosine(left.voice, right.voice);
      if (similarity < recurrenceSimilarity) continue;
      addNeighbor(nearest[i], j, similarity);
      addNeighbor(nearest[j], i, similarity);
    }
  }
  const nearby = nearest.map(list => new Set(list.map(candidate => candidate.index)));
  for (const [i, list] of nearest.entries()) for (const { index } of list) nearby[index].add(i);

  // A short mixed window can resemble both speakers. Exclude a window
  // when its closest matches themselves contain incompatible voices.
  const ambiguous = nearest.map(list => list.some(({ index: left }, i) =>
    list.slice(i + 1).some(({ index: right }) => cosine(observations[left].voice, observations[right].voice) < 0.45)));

  // Every link needs a third, independently recognized interval that agrees
  // with both voices. An isolated similar pair cannot establish a speaker.
  const supported = nearby.map((links, i) => {
    if (ambiguous[i]) return [];
    const reliable = [];
    for (const j of links) {
      if (ambiguous[j]) continue;
      for (const k of links) {
        if (ambiguous[k] || !nearby[j].has(k)) continue;
        reliable.push(j);
        break;
      }
    }
    return reliable;
  });
  const visited = new Set();
  const profiles = [];
  for (const [i, links] of supported.entries()) {
    if (visited.has(i) || links.length === 0) continue;
    const members = [i];
    visited.add(i);
    for (const member of members) {
      for (const neighbor of supported[member]) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        members.push(neighbor);
      }
    }
    const average = new Float32Array(observations[i].voice.length);
    for (const member of members) observations[member].voice.forEach((value, index) => { average[index] += value; });
    const voice = normalizeVoice(average);
    if (voice) profiles.push({ voice, members });
  }

  // A chain of otherwise credible matches can still connect different
  // voices. Keep only members close to their profile and clear of rivals.
  const recurrent = [];
  for (const [speaker, profile] of profiles.entries()) {
    const certain = profile.members.filter(member => {
      const { voice } = observations[member];
      const similarity = cosine(voice, profile.voice);
      return similarity >= recurrenceSimilarity && profiles.every(other =>
        other === profile || similarity - cosine(voice, other.voice) >= profileMargin);
    });
    const reliable = new Set(certain);
    for (const member of certain) {
      const windows = new Set(supported[member].filter(index => reliable.has(index)).map(index => observations[index].window));
      if (windows.size < 2) continue;
      const { start, end, window } = observations[member];
      recurrent.push({ start, end, window, speaker });
    }
  }
  return recurrent.sort((left, right) => left.start - right.start);
}

function supplementDiarization(diarized, observations, sampleCount, sampleRate) {
  const recurrent = recurringVoices(observations);
  if (!recurrent.length) return diarized;

  const { spans: exclusive, overlaps } = speakerTimeline(diarized, sampleCount, sampleRate);
  const overlap = (left, right) => Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
  const evidence = new Map();
  for (const voice of recurrent) {
    for (const span of exclusive) {
      if (span.start >= voice.end) break;
      if (overlap(voice, span) < (voice.end - voice.start) * 0.7) continue;
      if (!evidence.has(span.speaker)) evidence.set(span.speaker, new Map());
      const matches = evidence.get(span.speaker);
      if (!matches.has(voice.speaker)) matches.set(voice.speaker, new Set());
      matches.get(voice.speaker).add(voice.window);
    }
  }
  const speakerOffset = diarized.reduce((next, span) => Math.max(next, span.speaker + 1), 0);
  const voiceId = speaker => speakerOffset + speaker;
  const identified = new Map();
  for (const [speaker, matches] of evidence) {
    const [[match, windows], ...alternatives] = [...matches].sort((left, right) => right[1].size - left[1].size);
    const contrary = alternatives.reduce((count, [, windows]) => count + windows.size, 0);
    if (windows.size >= 2 && (!contrary || windows.size >= Math.max(4, contrary * 6))) identified.set(speaker, voiceId(match));
  }
  if (!identified.size) return diarized;

  const confirmed = new Set(identified.values());
  // A local overlap must remain ambiguous even when both temporary clusters
  // match the same recurring voice elsewhere. It cannot disqualify separate
  // turns with independent support.
  const reassigned = exclusive.map(span => {
    const speaker = identified.get(span.speaker);
    const contrary = speaker !== undefined && evidence.get(span.speaker).size > 1 && recurrent.some(voice =>
      voiceId(voice.speaker) !== speaker && overlap(voice, span) > sampleRate * 0.15);
    return speaker === undefined || contrary ? span : { ...span, speaker, confirmed: true };
  });
  const refined = [...reassigned, ...overlaps.map(span => ({ ...span, mixed: true }))]
    .map(span => ({ ...span, start: span.start / sampleRate, end: span.end / sampleRate }));
  for (const voice of recurrent) {
    const speaker = voiceId(voice.speaker);
    if (!confirmed.has(speaker)) continue;
    if (overlaps.some(span => overlap(voice, span) > sampleRate * 0.15) ||
        reassigned.some(span => span.speaker !== speaker && overlap(voice, span) > sampleRate * 0.15)) continue;
    refined.push({ start: voice.start / sampleRate, end: voice.end / sampleRate, speaker, confirmed: true });
  }
  return refined;
}

module.exports = { speakerLabeler, supplementDiarization, recurringVoices, normalizeVoice, UNKNOWN_SPEAKER };
