# Binary protocol specification

We split encryption from radio transport across four layers so we can swap physical modems without touching your keys. Every packet we hand to `ggwave` obeys a `140-byte` ceiling, while `ROBUSTO` COFDM carries up to `1,016 bytes` per burst on `Turbo OFDM` or `3,576 bytes` on `Turbo K1`. We serialize every multi-byte integer in big-endian network order so your browser and any reference parser agree on every offset.

## PlaintextPayload envelope (layer 4)

Before we encrypt anything, `src/protocol/envelope.ts` packs your text and photo bytes behind a compact `v1` header (`5 B` when `HAS_IMAGE` is unset, `7 B` when a photo is attached) with opportunistic `DEFLATE-raw` text compression (`FLAG_TEXT_DEFLATE = 0x10`). If you pass an empty text string with zero image bytes, we'll reject it right away so you don't waste airtime.

| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | `1 B` | `META_FLAGS` | Bit 0: `HAS_TEXT`, Bit 1: `HAS_IMAGE`, Bits 2..3: `IMAGE_FORMAT` (`0=NONE`, `1=WEBP`, `2=JPEG`), Bit 4: `TEXT_DEFLATE`, Bit 5: `ENVELOPE_V1` |
| `1` | `4 B` | `UNIX_TIME` | Unsigned 32-bit UTC timestamp in seconds |
| `5` | `0 B` or `2 B` | `TEXT_BYTE_LEN` | Present (`2 B` BE) only when `HAS_IMAGE=1` or legacy `v0` |
| `5` or `7` | `N B` | `TEXT_PAYLOAD` | Strict UTF-8 (or `DEFLATE-raw` compressed UTF-8, bounded to `34,330 B` on inflate) |
| `7+N` | `M B` | `IMAGE_BYTES` | Validated RIFF/WEBP or stripped JPEG (`FF D8 FF`) payload |

You can pick `Micro` (`<= 1,000 B`), `Standard` (`<= 2,000 B`), `Detail` (`<= 3,500 B`), or `High-Res` (`<= 10,000 B`, stepping down from `320x240` or `256x192`) in the composer so you won't tie up your frequency longer than needed.

## EncryptedBlob layout (layer 3)

In `src/crypto/webcrypto-e2ee.ts`, our default `v1` Stateless Deterministic-KEM (`63 B` overhead) derives `k_eph` directly from `PBKDF2(peerCode)` and `IV`, so we don't spend `32 B` on `W_PEER`. Every header byte is bound into `51 B` AES-256-GCM Authenticated Additional Data (`AAD = MSG_ID(2B) || TOTAL_CHUNKS(1B) || 0x01 || BLOB[0..46]`) so nobody can flip `IV`, `EPH_PUB`, `CODE_TAG`, or `MSG_ID` without tripping GCM verification before anything reaches your screen. We disable legacy `v0` (`95 B` overhead with `W_PEER`, `82 B` AAD) by default (`allowLegacyV0: false`) so a peer can't bypass `.env` Master Escrow; you won't decrypt old `v0` payloads unless you pass `allowLegacyV0: true` explicitly.

| Offset (`v1`) | Size | Field | Purpose |
| :--- | :--- | :--- | :--- |
| `0` | `12 B` | `IV` | CSPRNG nonce for AES-256-GCM and HKDF salt |
| `12` | `33 B` | `EPH_PUB` | SEC1 compressed ephemeral NIST P-256 public point (`k_eph * G`) |
| `45` | `2 B` | `CODE_TAG` | `HKDF(PBKDF2(peerCode), IV, "SRCv1-DKEM-TAG" \|\| MSG_ID)` for fast wrong-code rejection |
| `47` | `L B` | `CIPHERTEXT` | AES-256-GCM ciphertext of `PlaintextPayload` |
| `47+L` | `16 B` | `GCM_TAG` | 128-bit authentication tag over `51 B` `AAD = MSG_ID(2B) \|\| TOTAL_CHUNKS(1B) \|\| 0x01 \|\| BLOB[0..46]` |

Why did we spend 2 bytes on `CODE_TAG`? It filters fast. When your receiver sees an incoming payload encrypted under an unfamiliar code, we check those two bytes in microseconds and lock the card instead of burning your mobile CPU on a doomed AES-GCM pass.

## AudioChunk frame layout (layer 2.5)

A compressed photo usually won't fit inside one tone burst. So in `src/protocol/chunker.ts`, we slice `EncryptedBlob` to your active profile chunk ceiling (`135 B` for `ggwave`, `1,011 B` for `Turbo OFDM`, `3,571 B` for `Turbo K1`) and prepend a 5-byte header:

| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | `2 B` | `MSG_ID` | Random 16-bit session/message identifier |
| `2` | `1 B` | `CHUNK_INDEX` | Zero-based index (`0..TOTAL_CHUNKS-1` for data chunks; `TOTAL_CHUNKS..254` for Cauchy RS parity shards) |
| `3` | `1 B` | `TOTAL_CHUNKS` | Total data chunks in message (`1..255`) |
| `4` | `1 B` | `FLAGS_CRC6` | Bits 7..6: `PKT_TYPE`; Bits 5..0: CRC-6 (`x^6 + x + 1`, poly `0x03`) over `FRAME[0..3] \|\| PKT_TYPE \|\| PAYLOAD` |
| `5` | `<=3571 B` | `PAYLOAD` | Encrypted slice, Cauchy RS parity shard, or control packet payload |

We picked CRC-6 because it catches RF bit errors early while keeping per-chunk header overhead down to one shared byte. That keeps frames lean. We route four packet types through this header:

- `0` (`DATA_CHUNK`): carries one slice of `EncryptedBlob` (`<= 135 B`, `<= 1,011 B`, or `<= 3,571 B`) so you'll keep bursts bounded.
- `1` (`CTRL_NACK`): asks you to retransmit missing chunk indices (`PAYLOAD = TOTAL_CHUNKS(1B) | MISSING_IDX[...]`), so you won't lose a photo when slices drop mid-flight.
- `2` (`CTRL_ACK`): confirms you've received every chunk cleanly (`PAYLOAD = TOTAL_CHUNKS(1B) | 0x01`).
- `3` (`CTRL_KEYX`): carries `KEYX_INIT`, `KEYX_REPLY`, or `KEYX_WRAP` when you're negotiating codes over audio without an external channel.

When you enable `FEC Parity` (`plus1`, `plus2`, or `pct25`), we emit systematic Cauchy GF(256) Reed-Solomon parity shards at indices `TOTAL_CHUNKS .. TOTAL_CHUNKS + M - 1`. Each parity shard tacks on a length trailer (`1 B` `uint8` when `maxChunkData <= 255`, or `2 B` `uint16be` when `maxChunkData > 255`) so `ReassemblyManager` doesn't lose the exact length of a shorter final chunk after erasure recovery. You don't have to resend the whole photo when one burst gets clipped.

## ROBUSTO Layer-2 exact-length framing (layer 2)

Stock `ROBUSTO` COFDM pads unused block capacity with trailing `0x00` bytes. If we passed raw COFDM blocks straight into `parseChunk()`, those trailing zeros would break CRC-6 checks and bloat AES-GCM ciphertexts. That's why we wrap every `ROBUSTO` burst behind an 8-byte header in `src/protocol/robusto-framing.ts` (`ROBUSTO_L2_HEADER_SIZE = 8`):

| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | `2 B` | `MAGIC` | Fixed `0x53 0x52` (`"SR"`) |
| `2` | `1 B` | `VER_TYPE` | Bits 7..4: framing version (`0x1`); Bits 3..0: `PKT_TYPE` (`0..3`) |
| `3` | `2 B` | `MSG_ID` | 16-bit big-endian message ID mirrored from `AudioChunk` |
| `5` | `2 B` | `EXACT_BYTE_LEN` | 16-bit big-endian exact length of `AudioChunk` (`1..3576`) |
| `7` | `1 B` | `CRC8` | CRC-8-SMBUS (`0x07`) over bytes `0..6 \|\| AUDIO_CHUNK[0..EXACT_BYTE_LEN-1]` |
| `8` | `L B` | `AUDIO_CHUNK` | Exact unpadded `AudioChunk` bytes, followed by `0x00` COFDM tail padding ignored on RX |

On RX, `unpackRobustoL2Frame()` verifies the magic bytes, framing version, `CRC8`, and `EXACT_BYTE_LEN` bounds, then hands you `frame[8 .. 8 + EXACT_BYTE_LEN]` with zero tail padding. We didn't squeeze those widths down to 7 bytes because we wanted full 16-bit `msgId` and `exactByteLen` values (`8 bytes` total) so frames above `4,095 bytes` won't truncate. That's deliberate. You'll also avoid silent truncation bugs whenever a payload legitimately ends on `0x00` bytes.

## Over-the-air key exchange (`CTRL_KEYX`)

If you're talking to someone who doesn't have your code yet, you can establish one over audio in one or two short bursts:

| Opcode | Packet length | Total AudioChunk | Structure |
| :--- | :--- | :--- | :--- |
| `0x01` (`KEYX_INIT`) | `38 B` | `43 B` | `0x01 \| SESSION_ID(4B) \| EPH_PUB_A(33B)` |
| `0x02` (`KEYX_REPLY`) | `46 B` | `51 B` | `0x02 \| SESSION_ID(4B) \| EPH_PUB_B(33B) \| CONFIRM_MAC(8B)` |
| `0x03` (`KEYX_WRAP`) | `1 + 63 + len` (`<=135 B`, `v1`) | `<=140 B` | `0x03 \| EncryptedBlob(dispatchedPeerCode, key=channelPin + MasterEscrow, domain="SRCv1-KEYX-WRAP")` |

Because `KEYX_WRAP` uses our `v1` Dual-Slot `EncryptedBlob` envelope (`63 B` overhead; legacy `v0` is `1 + 95 + len`), your `.env` master code can unwrap dispatched session codes too. We bind the explicit domain separator `"SRCv1-KEYX-WRAP"` into both HKDF `info` and `51 B` AES-GCM `AAD` (`totalChunksOverride = 1`) so an attacker can't replay a regular 1-chunk `DATA_CHUNK` as a `KEYX_WRAP` packet. In `src/crypto/crypto.worker.ts`, we keep a 256-entry LRU replay cache (`MAX_KEYX_WRAP_REPLAY_CACHE = 256`, keyed by `msgId:ivHex`) that rejects replayed `KEYX_WRAP` frames, while `KEYX_INIT`/`KEYX_REPLY` derive a 6-character SAS (`"SRCv1-KEYX-SAS"`) and won't overwrite your active peer key unless you confirm. You don't lose master visibility even when two peers rotate codes on every single message they send over the air. That's by design.

## Physical layer ECC and COFDM framing

Below our `AudioChunk` header, `ggwave` appends 3 internal metadata bytes plus Reed-Solomon parity (`ECC(L) = L < 4 ? 2 : max(4, 2 * floor(L / 5))`) and locks symbols with DSS (`GGWAVE_OPERATING_MODE_USE_DSS`). It's heavy. Yet that's why short squelch pops don't kill your burst.

We spread `ROBUSTO` data across 320 orthogonal carriers spaced at `7.5 Hz` around `1,500 Hz` (`300 Hz` to `2,692.5 Hz`, `6,400` FFT samples plus `160` guard samples = `6,560` samples/symbol at `48,000 Hz`), protected by systematic Polar coding with 8-path SIMD128 list decoding (`9.44 MB` linear RAM) and 4 sync/preamble symbols. `Turbo OFDM` picks the smallest `4..32`-symbol `QPSK` rate (`effIdx 0..8`) that fits your frame, while `Turbo K1` switches up to `QAM16` (`effIdx 9..16`) when you've got a clean K1 cable. We stripped the upstream GUI `Analyzer` framebuffer out of our decoder WASM, so we don't blow mobile RAM budgets. You'll stay under `10 MB` on every decode. Keep it simple.

## Plaintext messages (no encryption)

A transmission can skip encryption when the sender picks **Plain text** in the transmit sheet. The blob is the normal `PlaintextPayload` envelope prefixed with the 2-byte magic `0x53 0x50` (`"SP"`), with no AEAD overhead. The chunk header and packet type are unchanged, so existing radios and chunking logic still apply.

- Encrypted blobs start with a random IV, so they match `"SP"` with probability about 1 in 65,536. The receiver also validates the envelope (flags, lengths, strict UTF-8) before showing a plaintext message, and falls back to decryption otherwise.
- Plaintext is **not authenticated**. Anyone on the frequency can send one. The UI labels every plaintext message as `PLAIN: not encrypted`.
- Devices running an older build do not know the marker. They treat the message as undecryptable and show it as locked.
