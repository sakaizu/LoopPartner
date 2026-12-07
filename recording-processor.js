/* Capture the selected mono input in batches without sending it to the speakers. */
class RecordingProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { startFrame, frameLimit } }) {
    super();
    this.startFrame = startFrame;
    this.remaining = frameLimit;
    this.batch = new Float32Array(4096);
    this.used = 0;
    this.done = false;
    this.port.onmessage = () => this.finish();
  }

  flush() {
    if (!this.used) return;
    const samples = this.batch.slice(0, this.used);
    this.port.postMessage({ samples }, [samples.buffer]);
    this.used = 0;
  }

  finish() {
    if (this.done) return;
    this.done = true;
    this.flush();
    this.port.postMessage({ done: true });
  }

  process(inputs, outputs) {
    if (this.done) return false;
    const input = inputs[0][0];
    const size = outputs[0][0].length;
    let offset = Math.max(0, this.startFrame - currentFrame);
    while (offset < size && this.remaining > 0) {
      const count = Math.min(size - offset, this.remaining, this.batch.length - this.used);
      if (input) this.batch.set(input.subarray(offset, offset + count), this.used);
      else this.batch.fill(0, this.used, this.used + count);
      this.used += count;
      this.remaining -= count;
      offset += count;
      if (this.used === this.batch.length) this.flush();
    }
    if (!this.remaining) this.finish();
    return !this.done;
  }
}

registerProcessor('loop-partner-recording', RecordingProcessor);
