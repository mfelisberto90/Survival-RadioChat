#!/usr/bin/env node
/**
 * Generates real 48 kHz 16-bit mono .wav radio test transmissions in samples-local/
 * using RobustoCodec (0BSD Polar COFDM) and GgwaveCodec (USE_DSS + per-profile thresholds),
 * RadioScheduler timings, v1 Stateless Deterministic-KEM E2EE, Cauchy GF(256) FEC, and @jsquash/webp,
 * then verifies all 5 .wav files end-to-end from disk via Peer Code / PIN AND Master escrow.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import webpEncode, { init as initWebpEnc } from '@jsquash/webp/encode.js';
import webpDecode, { init as initWebpDec } from '@jsquash/webp/decode.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(REPO_ROOT, 'samples-local');

const SAMPLE_RATE = 48_000;
const PEER_CODE = 'SRC-BRAVO-7744-TEST';
const CHANNEL_PIN = 'ALPHA-9';

function loadDotEnv() {
  const envPath = path.join(REPO_ROOT, '.env');
  if (!fs.existsSync(envPath)) {
    throw new Error('.env file not found; run npm run derive-master-key first');
  }
  const raw = fs.readFileSync(envPath, 'utf8');
  let masterCode = '';
  let masterPublicKeyHex = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('MASTER_UNLOCK_CODE=')) {
      masterCode = trimmed.slice('MASTER_UNLOCK_CODE='.length).trim();
    } else if (trimmed.startsWith('VITE_MASTER_PUBLIC_KEY=')) {
      masterPublicKeyHex = trimmed.slice('VITE_MASTER_PUBLIC_KEY='.length).trim();
    }
  }
  if (!masterCode || masterCode.startsWith('replace-with-')) {
    throw new Error('Valid MASTER_UNLOCK_CODE not found in .env');
  }
  if (!masterPublicKeyHex || masterPublicKeyHex.startsWith('replace-with-')) {
    throw new Error('Valid VITE_MASTER_PUBLIC_KEY not found in .env');
  }
  return { masterCode, masterPublicKeyHex };
}

async function loadProjectModules() {
  const cacheBase = path.join(REPO_ROOT, '.vitest');
  fs.mkdirSync(cacheBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheBase, 'wav-bundle-'));
  const bundlePath = path.join(tmpDir, 'bundle.mjs');
  const entrySource = `
    export { AudioGainProfile, applyTxConditioning } from './src/audio/audio-engine.ts';
    export {
      RX_BANDPASS_HIGH_HZ,
      RX_BANDPASS_LOW_HZ,
      ROBUSTO_RX_BANDPASS_HIGH_HZ,
      ROBUSTO_RX_BANDPASS_LOW_HZ,
      RxBandpassFilter,
    } from './src/audio/dsp.worker.ts';
    export { GgwaveCodec, generateSilence, synthesizeWakePilot } from './src/audio/ggwave-codec.ts';
    export { RobustoCodec } from './src/audio/robusto-codec.ts';
    export { RadioScheduler } from './src/audio/radio-scheduler.ts';
    export { encodeWavPcm16, parseWavPcm } from './src/audio/wav-file.ts';
    export {
      createKeyxWrap,
      decryptWithMasterCode,
      decryptWithPeerCode,
      encryptMessage,
      unwrapKeyxWithMasterCode,
      unwrapKeyxWithPin,
    } from './src/crypto/webcrypto-e2ee.ts';
    export { buildKeyxPacket, chunkPayload, parseChunk, parseKeyxPacket } from './src/protocol/chunker.ts';
    export {
      CHUNK_HEADER_SIZE,
      PacketType,
      RadioProfileId,
      getMaxChunkDataForProfile,
      isRobustoProfile,
    } from './src/protocol/constants.ts';
    export { ImageFormat, decodeEnvelope, encodeEnvelope } from './src/protocol/envelope.ts';
    export { ReassemblyManager } from './src/protocol/reassembler.ts';
  `;

  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    plugins: [
      {
        name: 'stub-vite-worker-url',
        setup(build) {
          build.onResolve({ filter: /\?worker&url$/ }, (args) => ({
            path: args.path,
            namespace: 'vite-worker-url',
          }));
          build.onLoad({ filter: /.*/, namespace: 'vite-worker-url' }, () => ({
            contents: 'export default "";',
            loader: 'js',
          }));
        },
      },
    ],
    outfile: bundlePath,
  });

  const mod = await import(pathToFileURL(bundlePath).href);
  return {
    mod,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function createTacticalTestWebP(width = 56, height = 42, quality = 55) {
  const encWasm = fs.readFileSync(
    path.join(REPO_ROOT, 'node_modules/@jsquash/webp/codec/enc/webp_enc_simd.wasm'),
  );
  const decWasm = fs.readFileSync(
    path.join(REPO_ROOT, 'node_modules/@jsquash/webp/codec/dec/webp_dec.wasm'),
  );
  await initWebpEnc(await WebAssembly.compile(encWasm));
  await initWebpDec(await WebAssembly.compile(decWasm));

  const rgba = new Uint8ClampedArray(width * height * 4);
  const midX = Math.floor(width / 2);
  const midY = Math.floor(height / 2);
  const boxX0 = Math.floor(width * 0.32);
  const boxX1 = Math.floor(width * 0.68);
  const boxY0 = Math.floor(height * 0.28);
  const boxY1 = Math.floor(height * 0.72);
  const gridStep = Math.max(12, Math.floor(width / 4));

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      const crosshair = x === midX || y === midY;
      const grid = x % gridStep === 0 || y % gridStep === 0;
      const targetBox =
        x >= boxX0 &&
        x <= boxX1 &&
        y >= boxY0 &&
        y <= boxY1 &&
        (x === boxX0 || x === boxX1 || y === boxY0 || y === boxY1);
      if (targetBox || crosshair) {
        rgba[idx] = 217;
        rgba[idx + 1] = 119;
        rgba[idx + 2] = 6;
      } else if (border || grid) {
        rgba[idx] = 46;
        rgba[idx + 1] = 139;
        rgba[idx + 2] = 87;
      } else {
        const terrain = ((x * 7 + y * 13) ^ (x >> 2)) & 0x0f;
        rgba[idx] = 13 + terrain;
        rgba[idx + 1] = 14 + terrain;
        rgba[idx + 2] = 12 + (terrain >> 1);
      }
      rgba[idx + 3] = 255;
    }
  }

  const encoded = new Uint8Array(await webpEncode({ data: rgba, width, height }, { quality }));
  const decoded = await webpDecode(encoded.buffer);
  if (decoded.width !== width || decoded.height !== height) {
    throw new Error('Generated tactical WebP failed round-trip decode');
  }
  return encoded;
}

function concatPcm(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Float32Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function scheduleFramesToWav(mod, profileId, frames, outFilePath) {
  const txCodec = mod.isRobustoProfile(profileId)
    ? await mod.RobustoCodec.create({
        profileId,
        hardwareSampleRate: SAMPLE_RATE,
        mode: 'tx-only',
      })
    : await mod.GgwaveCodec.create({
        profileId,
        hardwareSampleRate: SAMPLE_RATE,
        mode: 'tx-only',
      });
  try {
    const segments = [mod.generateSilence(SAMPLE_RATE, 250)];
    const scheduler = new mod.RadioScheduler(
      {
        sampleRate: SAMPLE_RATE,
        encodeChunk: (frame) => txCodec.encodeChunk(frame, { tailSilenceMs: 100 }).pcm,
        synthesizePilot: (durationMs, guardMs) =>
          mod.synthesizeWakePilot(SAMPLE_RATE, durationMs, { guardMs }),
        playPcm: async (pcm) => {
          segments.push(pcm);
        },
        sleep: async (ms) => {
          segments.push(mod.generateSilence(SAMPLE_RATE, ms));
        },
      },
      profileId,
    );
    const res = await scheduler.transmitAll(frames, { interChunkGapMs: 200 });
    if (res.status !== 'completed') {
      throw new Error(`Scheduler did not complete for ${path.basename(outFilePath)}`);
    }
    segments.push(mod.generateSilence(SAMPLE_RATE, 350));
    const fullPcm = concatPcm(segments);
    const conditionedPcm = mod.applyTxConditioning(fullPcm, SAMPLE_RATE, {
      gainProfile: mod.AudioGainProfile.ACOUSTIC,
      preEmphasisCompensation: false,
    });
    const wavBytes = mod.encodeWavPcm16(conditionedPcm, SAMPLE_RATE, 1);
    fs.writeFileSync(outFilePath, wavBytes);
    return {
      bytes: wavBytes.byteLength,
      durationSec: conditionedPcm.length / SAMPLE_RATE,
      chunks: frames.length,
    };
  } finally {
    txCodec.dispose();
  }
}

async function decodeWavFramesFromDisk(mod, profileId, wavPath) {
  const diskBytes = new Uint8Array(fs.readFileSync(wavPath));
  const diskView = new DataView(diskBytes.buffer, diskBytes.byteOffset, diskBytes.byteLength);
  let clippedSamples = 0;
  let peakAbsInt16 = 0;
  for (let off = 44; off + 2 <= diskBytes.byteLength; off += 2) {
    const sample = diskView.getInt16(off, true);
    const abs = Math.abs(sample);
    if (abs > peakAbsInt16) peakAbsInt16 = abs;
    if (sample === 32767 || sample === -32768) {
      clippedSamples++;
    }
  }
  const peakNorm = peakAbsInt16 / 32768;
  if (clippedSamples > 0 || peakNorm >= 1.0) {
    throw new Error(
      `WAV headroom check failed for ${path.basename(wavPath)}: clipped=${clippedSamples}, peak=${peakNorm.toFixed(4)}`,
    );
  }

  const parsed = mod.parseWavPcm(diskBytes, SAMPLE_RATE);
  if (parsed.sampleRate !== SAMPLE_RATE || parsed.channels !== 1 || parsed.bitsPerSample !== 16) {
    throw new Error(`Unexpected WAV format in ${path.basename(wavPath)}`);
  }

  const rxFilter = mod.isRobustoProfile(profileId)
    ? new mod.RxBandpassFilter(
        SAMPLE_RATE,
        mod.ROBUSTO_RX_BANDPASS_LOW_HZ,
        mod.ROBUSTO_RX_BANDPASS_HIGH_HZ,
      )
    : new mod.RxBandpassFilter(SAMPLE_RATE, mod.RX_BANDPASS_LOW_HZ, mod.RX_BANDPASS_HIGH_HZ);

  const rxCodec = mod.isRobustoProfile(profileId)
    ? await mod.RobustoCodec.create({
        profileId,
        hardwareSampleRate: SAMPLE_RATE,
        mode: 'rx-only',
      })
    : await mod.GgwaveCodec.create({
        profileId,
        hardwareSampleRate: SAMPLE_RATE,
        mode: 'rx-only',
      });
  try {
    const decoded = [];
    for (let off = 0; off < parsed.samples.length; off += 4096) {
      const block = parsed.samples.subarray(off, Math.min(off + 4096, parsed.samples.length));
      decoded.push(...rxCodec.decodeSamples(rxFilter.process(block)));
    }
    const flushSilence = new Float32Array(Math.round(0.5 * SAMPLE_RATE));
    decoded.push(...rxCodec.decodeSamples(rxFilter.process(flushSilence)));
    return decoded;
  } finally {
    rxCodec.dispose();
  }
}

async function main() {
  const { masterCode, masterPublicKeyHex } = loadDotEnv();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const { mod, cleanup } = await loadProjectModules();
  try {
    const webpBytes = await createTacticalTestWebP(56, 42, 55);
    const turboWebpBytes = await createTacticalTestWebP(160, 120, 62);

    // 0. 00-turbo-ofdm-photo-10s.wav (TURBO_OFDM Polar COFDM, text + tactical map WebP in ~10s)
    const msgId0 = 0x5100;
    const text0 = 'TURBO COFDM PHOTO LINK - GRID NT 254 731';
    const env0 = await mod.encodeEnvelope({
      text: text0,
      unixTimeSec: 1_764_510_000,
      imageFormat: mod.ImageFormat.WEBP,
      imageBytes: turboWebpBytes,
    });
    const ofdmChunkDataMax = mod.getMaxChunkDataForProfile(mod.RadioProfileId.TURBO_OFDM);
    const enc0 = await mod.encryptMessage({
      plaintext: env0,
      msgId: msgId0,
      peerCode: PEER_CODE,
      masterPublicKeyHex,
      totalChunksOverride: Math.ceil((env0.length + 63) / ofdmChunkDataMax),
      cryptoApi: crypto.webcrypto,
    });
    const frames0 = mod.chunkPayload(
      enc0.blob,
      msgId0,
      mod.PacketType.DATA_CHUNK,
      0,
      ofdmChunkDataMax,
    );
    const wav0Path = path.join(OUTPUT_DIR, '00-turbo-ofdm-photo-10s.wav');
    const info0 = await scheduleFramesToWav(
      mod,
      mod.RadioProfileId.TURBO_OFDM,
      frames0,
      wav0Path,
    );

    // 1. 01-text-audible-fast.wav (AUDIBLE_FAST_BANDPASS, v1 compact text)
    const msgId1 = 0x5101;
    const text1 = 'BRAVO TEAM AT GRID NT 254 731 - RADIO LINK VERIFIED';
    const env1 = await mod.encodeEnvelope({ text: text1, unixTimeSec: 1_764_510_100 });
    const enc1 = await mod.encryptMessage({
      plaintext: env1,
      msgId: msgId1,
      peerCode: PEER_CODE,
      masterPublicKeyHex,
      cryptoApi: crypto.webcrypto,
    });
    const frames1 = mod.chunkPayload(enc1.blob, msgId1, mod.PacketType.DATA_CHUNK);
    const wav1Path = path.join(OUTPUT_DIR, '01-text-audible-fast.wav');
    const info1 = await scheduleFramesToWav(
      mod,
      mod.RadioProfileId.AUDIBLE_FAST_BANDPASS,
      frames1,
      wav1Path,
    );

    // 2. 02-text-audible-normal.wav (AUDIBLE_NORMAL_BANDPASS)
    const msgId2 = 0x5102;
    const text2 = 'ACOUSTIC NORMAL LINK OK - ALL STATIONS COPY';
    const env2 = await mod.encodeEnvelope({ text: text2, unixTimeSec: 1_764_510_200 });
    const enc2 = await mod.encryptMessage({
      plaintext: env2,
      msgId: msgId2,
      peerCode: PEER_CODE,
      masterPublicKeyHex,
      cryptoApi: crypto.webcrypto,
    });
    const frames2 = mod.chunkPayload(enc2.blob, msgId2, mod.PacketType.DATA_CHUNK);
    const wav2Path = path.join(OUTPUT_DIR, '02-text-audible-normal.wav');
    const info2 = await scheduleFramesToWav(
      mod,
      mod.RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      frames2,
      wav2Path,
    );

    // 3. 03-keyx-pin-invite-audible-fast.wav (AUDIBLE_FAST_BANDPASS, KEYX_WRAP)
    const msgId3 = 0x5103;
    const keyxWrapPkt = await mod.createKeyxWrap({
      dispatchedPeerCode: PEER_CODE,
      channelPin: CHANNEL_PIN,
      masterPublicKeyHex,
      msgId: msgId3,
      cryptoApi: crypto.webcrypto,
    });
    const frames3 = [mod.buildKeyxPacket(msgId3, keyxWrapPkt)];
    const wav3Path = path.join(OUTPUT_DIR, '03-keyx-pin-invite-audible-fast.wav');
    const info3 = await scheduleFramesToWav(
      mod,
      mod.RadioProfileId.AUDIBLE_FAST_BANDPASS,
      frames3,
      wav3Path,
    );

    // 4. 04-tactical-photo-dt-fastest.wav (DT_FASTEST, v1 text + WebP + 1 Cauchy RS parity shard)
    const msgId4 = 0x5104;
    const text4 = 'SECTOR MAP SNAPSHOT';
    const env4 = await mod.encodeEnvelope({
      text: text4,
      unixTimeSec: 1_764_510_400,
      imageFormat: mod.ImageFormat.WEBP,
      imageBytes: webpBytes,
    });
    const enc4 = await mod.encryptMessage({
      plaintext: env4,
      msgId: msgId4,
      peerCode: PEER_CODE,
      masterPublicKeyHex,
      cryptoApi: crypto.webcrypto,
    });
    const frames4 = mod.chunkPayload(enc4.blob, msgId4, mod.PacketType.DATA_CHUNK, 1);
    const wav4Path = path.join(OUTPUT_DIR, '04-tactical-photo-dt-fastest.wav');
    const info4 = await scheduleFramesToWav(mod, mod.RadioProfileId.DT_FASTEST, frames4, wav4Path);

    // Verify all 5 WAV files back from disk!
    for (const item of [
      {
        name: '00-turbo-ofdm-photo-10s.wav',
        path: wav0Path,
        profileId: mod.RadioProfileId.TURBO_OFDM,
        msgId: msgId0,
        expectedText: text0,
        expectedImgLen: turboWebpBytes.byteLength,
        info: info0,
      },
      {
        name: '01-text-audible-fast.wav',
        path: wav1Path,
        profileId: mod.RadioProfileId.AUDIBLE_FAST_BANDPASS,
        msgId: msgId1,
        expectedText: text1,
        expectedImgLen: 0,
        info: info1,
      },
      {
        name: '02-text-audible-normal.wav',
        path: wav2Path,
        profileId: mod.RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        msgId: msgId2,
        expectedText: text2,
        expectedImgLen: 0,
        info: info2,
      },
      {
        name: '04-tactical-photo-dt-fastest.wav',
        path: wav4Path,
        profileId: mod.RadioProfileId.DT_FASTEST,
        msgId: msgId4,
        expectedText: text4,
        expectedImgLen: webpBytes.byteLength,
        info: info4,
      },
    ]) {
      const rawFrames = await decodeWavFramesFromDisk(mod, item.profileId, item.path);
      const maxFrameSize = mod.getMaxChunkDataForProfile(item.profileId) + mod.CHUNK_HEADER_SIZE;
      const reassembler = new mod.ReassemblyManager();
      for (const rf of rawFrames) {
        reassembler.ingestChunk(mod.parseChunk(rf, maxFrameSize));
      }
      const prog = reassembler.getProgress(item.msgId);
      if (!prog?.complete) {
        throw new Error(`Verification failed: ${item.name} did not reassemble completely`);
      }
      const blob = reassembler.assemblePrimary(item.msgId);
      const peerPlain = await mod.decodeEnvelope(
        await mod.decryptWithPeerCode(blob, {
          msgId: item.msgId,
          totalChunks: prog.total,
          peerCode: PEER_CODE,
          masterPublicKeyHex,
          cryptoApi: crypto.webcrypto,
        }),
      );
      const masterPlain = await mod.decodeEnvelope(
        await mod.decryptWithMasterCode(blob, {
          msgId: item.msgId,
          totalChunks: prog.total,
          masterCode,
          expectedMasterPubHex: masterPublicKeyHex,
          cryptoApi: crypto.webcrypto,
        }),
      );
      if (
        peerPlain.text !== item.expectedText ||
        masterPlain.text !== item.expectedText ||
        peerPlain.imageBytes.length !== item.expectedImgLen ||
        masterPlain.imageBytes.length !== item.expectedImgLen
      ) {
        throw new Error(`Verification failed: decrypted mismatch on ${item.name}`);
      }
      console.log(
        `VERIFIED ${item.name} | profile=${item.profileId} | chunks=${item.info.chunks} | duration=${item.info.durationSec.toFixed(1)}s | size=${(item.info.bytes / 1024).toFixed(1)} KB | img=${item.expectedImgLen} B`,
      );
    }

    // Verify 03-keyx-pin-invite-audible-fast.wav
    const keyxRawFrames = await decodeWavFramesFromDisk(
      mod,
      mod.RadioProfileId.AUDIBLE_FAST_BANDPASS,
      wav3Path,
    );
    if (keyxRawFrames.length !== 1) {
      throw new Error(`Expected 1 KEYX_WRAP frame, got ${keyxRawFrames.length}`);
    }
    const parsedKeyx = mod.parseKeyxPacket(mod.parseChunk(keyxRawFrames[0]));
    const unwrappedPin = await mod.unwrapKeyxWithPin(parsedKeyx.keyxPayload, {
      channelPin: CHANNEL_PIN,
      msgId: parsedKeyx.msgId,
      masterPublicKeyHex,
      cryptoApi: crypto.webcrypto,
    });
    const unwrappedMaster = await mod.unwrapKeyxWithMasterCode(parsedKeyx.keyxPayload, {
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
      msgId: parsedKeyx.msgId,
      cryptoApi: crypto.webcrypto,
    });
    if (unwrappedPin !== PEER_CODE || unwrappedMaster !== PEER_CODE) {
      throw new Error('Verification failed: KEYX_WRAP unwrap mismatch');
    }
    console.log(
      `VERIFIED 03-keyx-pin-invite-audible-fast.wav | profile=${mod.RadioProfileId.AUDIBLE_FAST_BANDPASS} | chunks=${info3.chunks} | duration=${info3.durationSec.toFixed(1)}s | size=${(info3.bytes / 1024).toFixed(1)} KB | PIN+Master unwrap OK`,
    );
  } finally {
    cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
