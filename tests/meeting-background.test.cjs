'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMeetingLibraryActions } = require('../desktop/meeting-library-actions.cjs');

test('后台转写完成后再次校验获准的纪要模型，配置变更时保留转写并停止生成', async () => {
  const id = 'project', meetingId = 'meeting';
  const original = { provider: 'compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'confirmed' };
  let config = original;
  let current = { id: meetingId, recording: false, transcriptStatus: 'missing', segments: [] };
  const errors = [], archived = [];
  const meetings = {
    get: () => current,
    assetPath: () => 'audio.wav',
    saveTranscript: (_id, _meetingId, segments) => {
      current = { ...current, transcriptStatus: 'ready', segments };
      return current;
    },
    setError: (_id, _meetingId, kind, error) => errors.push({ kind, error }),
  };
  let finishTranscription, resolveError;
  const finished = new Promise(resolve => { resolveError = resolve; });
  const speech = { status: () => ({ available: true }), transcribe: () => new Promise(resolve => { finishTranscription = resolve; }) };
  const dispatch = createMeetingLibraryActions({
    meetings, speech, project: () => ({}), settings: () => ({}), getModel: () => ({ config }),
    archive: { sync: (...args) => archived.push(args), ensure() {}, status: () => ({}) },
    notify: () => { if (errors.length) resolveError(); },
  });
  const payload = { id, meetingId, destination: original };
  assert.deepEqual(await dispatch('meeting:generate', payload), { busy: 'transcript' });
  assert.equal((await dispatch('meeting:get', payload)).busy, 'transcript');
  await assert.rejects(dispatch('meeting:generate', payload), /会议正在处理/);

  config = { ...original, model: 'changed' };
  const segments = [{ startMs: 0, endMs: 100, text: '用于本地回归', speaker: '说话人未区分' }];
  finishTranscription(segments);
  await finished;
  assert.deepEqual(current.segments, segments);
  assert.deepEqual(archived, [[id, meetingId]]);
  assert.equal(errors[0].kind, 'minutes');
  assert.match(errors[0].error, /整理模型已变更/);
  assert.equal((await dispatch('meeting:get', payload)).busy, '');
});
