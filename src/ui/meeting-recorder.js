const archive = window.fdeRecorderArchive;
let context, worklet, control, stopped = false;
const streams = [];
let writes = Promise.resolve();

async function dispose() {
  stopped = true;
  for (const stream of streams) for (const track of stream.getTracks()) track.stop();
  if (context && context.state !== 'closed') await context.close();
}

function fail(reason) {
  if (stopped) return;
  void dispose().catch(() => {});
  void archive.failed(reason).catch(() => {});
}

function changeWorklet(command) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('录音器未响应')), 4000);
    control = {command, done: () => { clearTimeout(timeout); control = null; resolve(); }};
    worklet.port.postMessage(command);
  });
}

function receiveWorklet({data}) {
  if (data.bytes) {
    writes = writes.then(() => archive.append(data.bytes));
    writes.catch(() => fail('write'));
  }
  if (control?.command === data.ack) control.done();
}

async function start(mixed) {
  try {
    // getDisplayMedia requires an active user gesture. Request the loopback
    // before awaiting other work so Electron's explicit gesture remains active.
    if (mixed) {
      let loopback;
      try { loopback = await navigator.mediaDevices.getDisplayMedia({audio: true, video: true}); }
      catch { throw new Error('无法录制系统声音，请检查 Windows 音频设备或选择仅麦克风'); }
      streams.push(loopback);
      for (const track of loopback.getVideoTracks()) track.stop();
      if (!loopback.getAudioTracks().some(track => track.readyState === 'live')) throw new Error('未获取到系统声音，请选择仅麦克风重试');
    }
    try { streams.push(await navigator.mediaDevices.getUserMedia({audio: true, video: false})); }
    catch (error) {
      if (error.name === 'NotAllowedError') throw new Error('麦克风不可用，请检查系统麦克风权限');
      if (error.name === 'NotFoundError') throw new Error('未找到麦克风，请连接设备后重试');
      throw new Error('无法打开麦克风，请检查系统音频设备');
    }
    context = new AudioContext({sampleRate: 16000});
    if (context.sampleRate !== 16000) throw new Error('录音设备无法使用 16 kHz 采样率');
    await context.audioWorklet.addModule('meeting-recorder-worklet.js');
    worklet = new AudioWorkletNode(context, 'fde-meeting-recorder', {channelCount: 1, channelCountMode: 'explicit'});
    worklet.port.onmessage = receiveWorklet;
    worklet.onprocessorerror = () => fail('capture');
    for (const stream of streams) {
      const audio = stream.getAudioTracks();
      for (const track of audio) track.addEventListener('ended', () => fail('device'), {once: true});
      const source = context.createMediaStreamSource(new MediaStream(audio));
      const gain = context.createGain();
      gain.gain.value = 1 / streams.length;
      source.connect(gain).connect(worklet);
    }
    worklet.connect(context.destination); // The worklet outputs silence; no microphone monitoring.
    await context.resume();
    await changeWorklet('resume');
    return true;
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}

window.fdeRecorder = Object.freeze({
  start,
  pause: async () => { await changeWorklet('pause'); await writes; return true; },
  resume: async () => { await changeWorklet('resume'); return true; },
  finish: async () => {
    try { await changeWorklet('finish'); await writes; return true; }
    finally { await dispose(); }
  },
});
