declare module 'ggwave' {
  export interface GgwaveEnumValue {
    readonly value: number;
  }

  export interface GgwaveParameters {
    payloadLength: number;
    sampleRateInp: number;
    sampleRateOut: number;
    sampleRate: number;
    samplesPerFrame: number;
    soundMarkerThreshold: number;
    sampleFormatInp: GgwaveEnumValue;
    sampleFormatOut: GgwaveEnumValue;
    operatingMode: number;
  }

  export interface GgwaveInstanceModule {
    readonly GGWAVE_OPERATING_MODE_RX: number;
    readonly GGWAVE_OPERATING_MODE_TX: number;
    readonly GGWAVE_OPERATING_MODE_RX_AND_TX: number;
    readonly GGWAVE_OPERATING_MODE_TX_ONLY_TONES: number;
    readonly GGWAVE_OPERATING_MODE_USE_DSS: number;

    readonly SampleFormat: {
      readonly values: Readonly<Record<string, GgwaveEnumValue>>;
      readonly GGWAVE_SAMPLE_FORMAT_UNDEFINED: GgwaveEnumValue;
      readonly GGWAVE_SAMPLE_FORMAT_U8: GgwaveEnumValue;
      readonly GGWAVE_SAMPLE_FORMAT_I8: GgwaveEnumValue;
      readonly GGWAVE_SAMPLE_FORMAT_U16: GgwaveEnumValue;
      readonly GGWAVE_SAMPLE_FORMAT_I16: GgwaveEnumValue;
      readonly GGWAVE_SAMPLE_FORMAT_F32: GgwaveEnumValue;
    };

    readonly ProtocolId: {
      readonly values: Readonly<Record<string, GgwaveEnumValue>>;
      readonly GGWAVE_PROTOCOL_AUDIBLE_NORMAL: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_AUDIBLE_FAST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_AUDIBLE_FASTEST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_ULTRASOUND_NORMAL: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_ULTRASOUND_FAST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_ULTRASOUND_FASTEST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_DT_NORMAL: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_DT_FAST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_DT_FASTEST: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_0: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_1: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_2: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_3: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_4: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_5: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_6: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_7: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_8: GgwaveEnumValue;
      readonly GGWAVE_PROTOCOL_CUSTOM_9: GgwaveEnumValue;
    };

    getDefaultParameters(): GgwaveParameters;
    init(parameters: GgwaveParameters): number;
    free(instance: number): void;
    /**
     * Returns a volatile Int8Array view into Emscripten static WASM memory.
     * Callers MUST copy bytes out immediately before any subsequent WASM call.
     */
    encode(
      instance: number,
      data: Uint8Array | Int8Array,
      protocolId: GgwaveEnumValue,
      volume: number,
    ): Int8Array;
    /**
     * Returns a volatile Int8Array view into Emscripten static WASM memory.
     * Callers MUST copy bytes out immediately before any subsequent WASM call.
     */
    decode(instance: number, sampleBytes: Uint8Array | Int8Array): Int8Array;
    disableLog(): void;
    enableLog(): void;
    rxToggleProtocol(protocolId: GgwaveEnumValue, state: number): void;
    txToggleProtocol(protocolId: GgwaveEnumValue, state: number): void;
  }

  export default function ggwaveFactory(
    moduleOverrides?: Record<string, unknown>,
  ): Promise<GgwaveInstanceModule>;
}
