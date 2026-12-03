'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile, fork } = require('node:child_process');
const { promisify } = require('node:util');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const fsp = fs.promises;
const exec = promisify(execFile);
const release = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/';
const recognizerDir = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const segmentationDir = 'sherpa-onnx-pyannote-segmentation-3-0';
const embeddingFile = '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx';
const modelFiles = {
  recognizer: `${recognizerDir}/model.int8.onnx`,
  tokens: `${recognizerDir}/tokens.txt`,
  segmentation: `${segmentationDir}/model.onnx`,
  embedding: embeddingFile,
};
const assets = [
  { remote: `asr-models/${recognizerDir}.tar.bz2`, size: 163002883, hash: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e', entries: [modelFiles.recognizer, modelFiles.tokens, `${recognizerDir}/LICENSE`] },
  { remote: `speaker-segmentation-models/${segmentationDir}.tar.bz2`, size: 6958444, hash: '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488', entries: [modelFiles.segmentation, `${segmentationDir}/LICENSE`] },
  { remote: `speaker-recongition-models/${embeddingFile}`, size: 39593761, hash: '1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b' },
];
const downloadBytes = assets.reduce((total, asset) => total + asset.size, 0);
const stagePrefix = '.download-';

function hasRuntime() {
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  try {
    require.resolve('sherpa-onnx-node');
    require.resolve(`sherpa-onnx-${platform}-${process.arch}`);
    return true;
  } catch {
    return false;
  }
}

async function downloadAsset(asset, destination, fetcher, signal) {
  const response = await fetcher(release + asset.remote, { signal: AbortSignal.any([signal, AbortSignal.timeout(20 * 60_000)]) })
    .catch(() => { throw new Error(signal.aborted ? '语音模型安装已取消' : '无法连接 GitHub 下载语音模型，请检查网络后重试'); });
  if (!response.ok || !response.body) throw new Error(`语音模型下载失败（HTTP ${response.status}）`);
  let bytes = 0;
  const hash = createHash('sha256');
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > asset.size) return callback(new Error('语音模型文件大小异常'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(response.body, verify, fs.createWriteStream(destination, { flags: 'wx' }), { signal });
  if (bytes !== asset.size || hash.digest('hex') !== asset.hash) throw new Error('语音模型校验失败，请重新下载');
}

function modelPaths(folder) {
  return Object.fromEntries(Object.entries(modelFiles).map(([key, file]) => [key, path.join(folder, file)]));
}

function hasModels(folder) {
  try {
    const sizes = JSON.parse(fs.readFileSync(path.join(folder, 'ready.json'), 'utf8'));
    return Object.entries(modelPaths(folder)).every(([key, file]) => {
      const stat = fs.lstatSync(file);
      return stat.isFile() && stat.size > 0 && stat.size === sizes[key];
    });
  } catch {
    return false;
  }
}

async function installModels(root, folder, fetcher, signal) {
  await fsp.mkdir(root, { recursive: true });
  const stage = await fsp.mkdtemp(path.join(root, stagePrefix));
  try {
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    for (const asset of assets) {
      const destination = path.join(stage, path.basename(asset.remote));
      await downloadAsset(asset, destination, fetcher, signal);
      if (asset.entries) {
        await exec(tar, ['-xjf', destination, '-C', stage, ...asset.entries], { windowsHide: true, timeout: 120_000, signal })
          .catch(() => { throw new Error(signal.aborted ? '语音模型安装已取消' : '语音模型解包失败，请检查磁盘空间后重试'); });
        await fsp.unlink(destination);
      }
    }
    const sizes = Object.fromEntries(Object.entries(modelPaths(stage)).map(([key, file]) => [key, fs.statSync(file).size]));
    await fsp.writeFile(path.join(stage, 'ready.json'), JSON.stringify(sizes), { flag: 'wx' });
    if (!hasModels(stage)) throw new Error('语音模型文件不完整');
    if (hasModels(folder)) return;
    try {
      await fsp.rename(stage, folder);
    } catch (error) {
      if (hasModels(folder)) return;
      if (['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) && fs.existsSync(folder)) throw new Error('已有语音模型目录不完整，请移走后重新安装');
      throw error;
    }
  } finally {
    if (path.dirname(stage) === root && path.basename(stage).startsWith(stagePrefix)) {
      await fsp.rm(stage, { recursive: true, force: true });
    }
  }
}

function runWorker(folder, wavPath, signal) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'meeting-speech-worker.cjs'), [folder, wavPath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], windowsHide: true, signal,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('本地语音转写超时，可从会议历史重试'));
    }, 60 * 60_000);
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('无法启动本地语音转写引擎'));
    });
    child.once('message', message => {
      clearTimeout(timer);
      if (Array.isArray(message?.rows)) resolve(message.rows);
      else reject(new Error(message?.error || '本地语音转写失败'));
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('本地语音转写异常中断，可从会议历史重试'));
    });
  });
}

class MeetingSpeech {
  constructor({ modelDir, fetcher = globalThis.fetch }) {
    this.root = path.resolve(modelDir);
    this.folder = path.join(this.root, 'sherpa-sensevoice-2024-07-17');
    this.fetcher = fetcher;
  }

  status() {
    const runtimeAvailable = hasRuntime();
    const installed = hasModels(this.folder);
    const installing = Boolean(this.installTask);
    return {
      available: runtimeAvailable && installed, runtimeAvailable, installed, installing, downloadBytes,
      reason: !runtimeAvailable ? '当前版本缺少本地语音组件' : installed ? '' : '请先安装本地语音模型',
    };
  }

  async install() {
    const status = this.status();
    if (!status.runtimeAvailable) throw new Error(status.reason);
    if (!status.installed) {
      if (!this.installTask) {
        this.installController = new AbortController();
        this.installTask = installModels(this.root, this.folder, this.fetcher, this.installController.signal).finally(() => {
          this.installTask = null;
          this.installController = null;
        });
      }
      await this.installTask;
    }
    return this.status();
  }

  async transcribe(wavPath) {
    const status = this.status();
    if (!status.available) throw new Error(status.reason);
    if (this.transcription) throw new Error('已有会议正在转写，请稍后重试');
    this.transcription = new AbortController();
    try {
      return await runWorker(this.folder, wavPath, this.transcription.signal);
    } finally {
      this.transcription = null;
    }
  }

  stop() {
    this.installController?.abort();
    this.transcription?.abort();
  }
}

module.exports = { MeetingSpeech, modelPaths };
