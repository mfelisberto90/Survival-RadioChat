export const MAX_GGWAVE_FRAME = 140;
export const CHUNK_HEADER_SIZE = 5;
export const MAX_CHUNK_DATA = MAX_GGWAVE_FRAME - CHUNK_HEADER_SIZE; // 135 bytes
export const ROBUSTO_OFDM_CHUNK_DATA = 1011; // 1011B + 5B chunk header + 8B L2 header = 1024B (32sym QPSK 8/16)
export const ROBUSTO_K1_CHUNK_DATA = 3571; // 3571B + 5B chunk header + 8B L2 header = 3584B (32sym QAM16 14/16)
export const ROBUSTO_MAX_CHUNK_DATA = ROBUSTO_K1_CHUNK_DATA;
export const ROBUSTO_MAX_FRAME = ROBUSTO_MAX_CHUNK_DATA + CHUNK_HEADER_SIZE; // 3576 bytes
export const MAX_CHUNKS = 255;
export const MAX_ENCRYPTED_BLOB_SIZE = MAX_CHUNKS * MAX_CHUNK_DATA; // 34,425 bytes
export const CRYPTO_V0_OVERHEAD_BYTES = 95; // v0: IV(12) + EPH_PUB(33) + W_PEER(32) + CODE_TAG(2) + GCM_TAG(16)
export const CRYPTO_V1_OVERHEAD_BYTES = 63; // v1: IV(12) + EPH_PUB(33) + CODE_TAG(2) + GCM_TAG(16)
export const CRYPTO_OVERHEAD_BYTES = CRYPTO_V1_OVERHEAD_BYTES; // 63 bytes (v1 Stateless Deterministic-KEM)
export const MAX_PLAINTEXT_ENVELOPE_SIZE = MAX_ENCRYPTED_BLOB_SIZE - CRYPTO_V0_OVERHEAD_BYTES; // 34,330 bytes

export const PacketType = {
  DATA_CHUNK: 0,
  CTRL_NACK: 1,
  CTRL_ACK: 2,
  CTRL_KEYX: 3,
} as const;

export type PacketType = (typeof PacketType)[keyof typeof PacketType];

export const RadioProfileId = {
  DT_NORMAL: 'DT_NORMAL',
  DT_FAST: 'DT_FAST',
  DT_FASTEST: 'DT_FASTEST',
  AUDIBLE_NORMAL_BANDPASS: 'AUDIBLE_NORMAL_BANDPASS',
  AUDIBLE_FAST_BANDPASS: 'AUDIBLE_FAST_BANDPASS',
  TURBO_OFDM: 'TURBO_OFDM',
  TURBO_K1: 'TURBO_K1',
} as const;

export type RadioProfileId = (typeof RadioProfileId)[keyof typeof RadioProfileId];

export function isRobustoProfile(profileId: RadioProfileId): boolean {
  return profileId === RadioProfileId.TURBO_OFDM || profileId === RadioProfileId.TURBO_K1;
}

export function getMaxChunkDataForProfile(profileId: RadioProfileId): number {
  if (profileId === RadioProfileId.TURBO_OFDM) {
    return ROBUSTO_OFDM_CHUNK_DATA;
  }
  if (profileId === RadioProfileId.TURBO_K1) {
    return ROBUSTO_K1_CHUNK_DATA;
  }
  return MAX_CHUNK_DATA;
}

export interface RadioProfileSpec {
  readonly id: RadioProfileId;
  readonly label: string;
  readonly ggwaveProtocolName: string;
  readonly bandpassLowHz: number;
  readonly bandpassHighHz: number;
  readonly approxBytesPerSec: number;
  readonly recommendedLink: string;
}

export const RADIO_PROFILES: Readonly<Record<RadioProfileId, RadioProfileSpec>> = {
  [RadioProfileId.DT_NORMAL]: {
    id: RadioProfileId.DT_NORMAL,
    label: 'DT Normal (Ultra-Reliable)',
    ggwaveProtocolName: 'GGWAVE_PROTOCOL_DT_NORMAL',
    bandpassLowHz: 300,
    bandpassHighHz: 3000,
    approxBytesPerSec: 8,
    recommendedLink: 'Noisy acoustic air-gap / degraded FM squelch',
  },
  [RadioProfileId.DT_FAST]: {
    id: RadioProfileId.DT_FAST,
    label: 'DT Fast (Balanced)',
    ggwaveProtocolName: 'GGWAVE_PROTOCOL_DT_FAST',
    bandpassLowHz: 300,
    bandpassHighHz: 3000,
    approxBytesPerSec: 16,
    recommendedLink: 'K1 audio cable / clear handheld FM voice channel',
  },
  [RadioProfileId.DT_FASTEST]: {
    id: RadioProfileId.DT_FASTEST,
    label: 'DT Fastest (Max Throughput)',
    ggwaveProtocolName: 'GGWAVE_PROTOCOL_DT_FASTEST',
    bandpassLowHz: 300,
    bandpassHighHz: 3400,
    approxBytesPerSec: 24,
    recommendedLink: 'Direct shielded K1 cable (Baofeng UV-5R / BF-888S)',
  },
  [RadioProfileId.AUDIBLE_NORMAL_BANDPASS]: {
    id: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    label: 'Audible Normal Bandpass (800-2700 Hz)',
    ggwaveProtocolName: 'GGWAVE_PROTOCOL_AUDIBLE_NORMAL',
    bandpassLowHz: 300,
    bandpassHighHz: 3000,
    approxBytesPerSec: 8,
    recommendedLink: 'Acoustic speaker-to-mic walkie-talkie link',
  },
  [RadioProfileId.AUDIBLE_FAST_BANDPASS]: {
    id: RadioProfileId.AUDIBLE_FAST_BANDPASS,
    label: 'Audible Fast Bandpass (800-2700 Hz)',
    ggwaveProtocolName: 'GGWAVE_PROTOCOL_AUDIBLE_FAST',
    bandpassLowHz: 300,
    bandpassHighHz: 3000,
    approxBytesPerSec: 16,
    recommendedLink: 'Clean acoustic line-of-sight or K1 cable',
  },
  [RadioProfileId.TURBO_OFDM]: {
    id: RadioProfileId.TURBO_OFDM,
    label: 'Turbo OFDM (300-2700 Hz QPSK COFDM)',
    ggwaveProtocolName: 'ROBUSTO_QPSK_COFDM',
    bandpassLowHz: 300,
    bandpassHighHz: 2700,
    approxBytesPerSec: 208,
    recommendedLink: 'Handheld FM VOX / K1 / acoustic (320-tone Polar COFDM)',
  },
  [RadioProfileId.TURBO_K1]: {
    id: RadioProfileId.TURBO_K1,
    label: 'Turbo K1 (QAM16 300-2700 Hz COFDM)',
    ggwaveProtocolName: 'ROBUSTO_QAM16_COFDM',
    bandpassLowHz: 300,
    bandpassHighHz: 2700,
    approxBytesPerSec: 728,
    recommendedLink: 'Direct shielded K1 cable / clean FM channel (QAM16 Polar COFDM)',
  },
} as const;
