export const WORKLET_BLOCK_SAMPLES = 1024;
const PREALLOCATED_TX_SLOTS = 32;
export const MAX_RX_POOL_SLOTS = 64;
const MIN_DBFS = -120;

export interface ModemRxBlockMessage {
  readonly type: 'pcm-block';
  readonly samples: Float32Array<ArrayBuffer>;
  readonly rmsDbfs: number;
  readonly peakDbfs: number;
}

export interface ModemRxRecycleMessage {
  readonly type: 'recycle';
  readonly buffer: ArrayBuffer;
}

export interface ModemRxStopMessage {
  readonly type: 'stop';
}

export type ModemRxControlMessage = ModemRxRecycleMessage | ModemRxStopMessage;

export function amplitudeToDbfs(amp: number): number {
  if (!(amp > 1e-6)) return MIN_DBFS;
  const db = 20 * Math.log10(amp);
  return db < MIN_DBFS ? MIN_DBFS : db;
}

/**
 * Zero-allocation 1024-sample ring accumulator and dBFS meter for AudioWorklet process().
 * Uses a pre-allocated ring buffer and a pre-allocated pool of transferable Float32Array(1024)
 * buffers (replenished by main-thread buffer recycling) so steady-state process() allocates nothing.
 */
export class ModemRxAccumulator {
  private readonly ring = new Float32Array(WORKLET_BLOCK_SAMPLES);
  private writeIndex = 0;

  private readonly pool: Float32Array<ArrayBuffer>[] = [];
  private readonly maxPoolSize: number;
  private poolCount = 0;

  constructor(poolSize: number = PREALLOCATED_TX_SLOTS, maxPoolSize: number = MAX_RX_POOL_SLOTS) {
    const initialCount = Math.max(0, Math.floor(poolSize));
    this.maxPoolSize = Math.max(initialCount, Math.floor(maxPoolSize));
    for (let i = 0; i < initialCount; i++) {
      this.pool.push(new Float32Array(new ArrayBuffer(WORKLET_BLOCK_SAMPLES * Float32Array.BYTES_PER_ELEMENT)));
    }
    this.poolCount = initialCount;
  }

  get availablePoolCount(): number {
    return this.poolCount;
  }

  recycleBuffer(buffer: ArrayBuffer): boolean {
    if (
      !(buffer instanceof ArrayBuffer) ||
      buffer.byteLength !== WORKLET_BLOCK_SAMPLES * Float32Array.BYTES_PER_ELEMENT
    ) {
      return false;
    }
    if (this.poolCount >= this.maxPoolSize) {
      return false;
    }
    if (this.poolCount < this.pool.length) {
      this.pool[this.poolCount] = new Float32Array(buffer);
    } else {
      this.pool.push(new Float32Array(buffer));
    }
    this.poolCount++;
    return true;
  }

  private acquireBlock(): Float32Array<ArrayBuffer> {
    if (this.poolCount > 0) {
      this.poolCount--;
      const buf = this.pool[this.poolCount]!;
      this.pool[this.poolCount] = undefined as unknown as Float32Array<ArrayBuffer>;
      return buf;
    }
    // Fallback only if consumer stopped recycling buffers
    return new Float32Array(new ArrayBuffer(WORKLET_BLOCK_SAMPLES * Float32Array.BYTES_PER_ELEMENT));
  }

  /**
   * Pushes an input render quantum (typically 128 samples) into the 1024-sample ring buffer
   * with zero heap allocations on steady-state paths, invoking onBlock whenever 1024 samples are ready.
   */
  pushSamples(
    input: Float32Array,
    onBlock: (block: Float32Array<ArrayBuffer>, rmsDbfs: number, peakDbfs: number) => void,
  ): void {
    const len = input.length;
    for (let i = 0; i < len; i++) {
      this.ring[this.writeIndex] = input[i]!;
      this.writeIndex++;

      if (this.writeIndex === WORKLET_BLOCK_SAMPLES) {
        let sumSq = 0;
        let peak = 0;
        const out = this.acquireBlock();

        for (let k = 0; k < WORKLET_BLOCK_SAMPLES; k++) {
          const s = this.ring[k]!;
          out[k] = s;
          sumSq += s * s;
          const abs = s < 0 ? -s : s;
          if (abs > peak) peak = abs;
        }

        const rms = Math.sqrt(sumSq / WORKLET_BLOCK_SAMPLES);
        this.writeIndex = 0;
        onBlock(out, amplitudeToDbfs(rms), amplitudeToDbfs(peak));
      }
    }
  }
}

interface AudioWorkletProcessorBase {
  readonly port: MessagePort;
}

declare const AudioWorkletProcessor: {
  prototype: AudioWorkletProcessorBase;
  new (): AudioWorkletProcessorBase;
};

declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessorBase & {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  },
): void;

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class ModemRxProcessor extends AudioWorkletProcessor {
    private readonly accumulator = new ModemRxAccumulator(PREALLOCATED_TX_SLOTS);
    private stopped = false;
    private readonly emitBlock = (
      block: Float32Array<ArrayBuffer>,
      rmsDbfs: number,
      peakDbfs: number,
    ): void => {
      const msg: ModemRxBlockMessage = {
        type: 'pcm-block',
        samples: block,
        rmsDbfs,
        peakDbfs,
      };
      this.port.postMessage(msg, [block.buffer]);
    };

    constructor() {
      super();
      this.port.onmessage = (event: MessageEvent<ModemRxControlMessage>) => {
        const data = event.data;
        if (!data) return;
        if (data.type === 'stop') {
          this.stopped = true;
          return;
        }
        if (data.type === 'recycle' && data.buffer instanceof ArrayBuffer) {
          this.accumulator.recycleBuffer(data.buffer);
        }
      };
    }

    process(inputs: Float32Array[][]): boolean {
      if (this.stopped) {
        return false;
      }
      const firstInput = inputs[0];
      if (!firstInput || firstInput.length === 0) {
        return true;
      }
      const channel0 = firstInput[0];
      if (!channel0 || channel0.length === 0) {
        return true;
      }
      this.accumulator.pushSamples(channel0, this.emitBlock);
      return true;
    }
  }

  registerProcessor('modem-rx-processor', ModemRxProcessor);
}
