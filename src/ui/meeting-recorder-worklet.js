const SAMPLES_PER_CHUNK = 8000;

class MeetingRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.running = false;
    this.buffer = new DataView(new ArrayBuffer(SAMPLES_PER_CHUNK * 2));
    this.samples = 0;
    this.port.onmessage = ({data}) => {
      this.running = data === 'resume';
      if (!this.running) this.flush();
      this.port.postMessage({ack: data});
    };
  }

  flush() {
    if (!this.samples) return;
    const bytes = this.samples === SAMPLES_PER_CHUNK ? this.buffer.buffer : this.buffer.buffer.slice(0, this.samples * 2);
    this.port.postMessage({bytes}, [bytes]);
    this.buffer = new DataView(new ArrayBuffer(SAMPLES_PER_CHUNK * 2));
    this.samples = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (this.running && channel) {
      for (const value of channel) {
        const sample = Math.max(-1, Math.min(1, value));
        this.buffer.setInt16(this.samples * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
        if (++this.samples === SAMPLES_PER_CHUNK) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('fde-meeting-recorder', MeetingRecorder);
