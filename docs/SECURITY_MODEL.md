# Cryptographic and browser security model

We designed Survival RadioChat assuming someone's recording your FM frequency and might inspect your phone later. That's why we keep every key in volatile Web Worker RAM (`src/crypto/crypto.worker.ts`) and wipe all references the moment you close the tab or tap **Zeroize session**. We won't write secret material to browser storage.

## What an attacker sees on air and on disk

- **Passive RF listener**: Anyone listening on your frequency records `ROBUSTO` COFDM and `ggwave` FSK bursts. Unless they hold your peer encryption code or your `.env` `MASTER_UNLOCK_CODE`, they won't read text or see photos. All they'll capture is a random 12-byte IV, a fresh compressed P-256 point, and unauthenticated chunk routing integers.
- **Spoofed packet injector**: If someone transmits bogus chunks on your channel, we block them well before decryption. Corrupted `ROBUSTO` frames fail CRC-8 (`0x07`) inside `unpackRobustoL2Frame()`, malformed `AudioChunk` headers fail CRC-6 (`src/protocol/crc6.ts`), and colliding chunk indices hit our `ReassemblyManager` caps (`maxConcurrentMessages = 8`, `maxCandidatesPerIndex = 2`, `15 min` TTL) before failing AES-256-GCM authentication over the `51 B` `v1` AAD (`MSG_ID(2B) || TOTAL_CHUNKS(1B) || 0x01 || BLOB[0..46]`, plus `"SRCv1-KEYX-WRAP"` on `KEYX_WRAP`; we keep `v0` off by default).
- **Static bundle inspector**: Anyone opening `dist/` finds `VITE_MASTER_PUBLIC_KEY`. That's just the compressed NIST P-256 public point `Q_master = d_master * G`. You can't invert `Q_master` back to `d_master` without breaking the P-256 discrete logarithm problem, and we never prefix `MASTER_UNLOCK_CODE` with `VITE_` so Vite won't bundle your secret into client JavaScript. Keep `.env` private.

## Why keys never touch persistent storage

If you lose a handset or phone after an operation, Web Storage shouldn't hold old session keys. We enforce volatile RAM-only discipline across code and CI, and our test suite proves it:

1. Our linter (`scripts/security-lint.py`, rule `SRC-LINT-003`) fails the build if `localStorage`, `sessionStorage`, or `indexedDB` ever appears inside `src/crypto/`.
2. When you load a peer code, `derivePeerIkmKey()` runs `600,000` PBKDF2-HMAC-SHA-256 iterations, imports a non-extractable `HKDF` `CryptoKey`, and zeros intermediate `Uint8Array` buffers right away.
3. When you enter `MASTER_UNLOCK_CODE`, `importMasterPrivateKey()` derives `d_master` with `600,000` PBKDF2 iterations, checks `compress(d_master * G) === VITE_MASTER_PUBLIC_KEY` in pure BigInt P-256 math, imports a non-extractable `ECDH` key, zeros mutable typed arrays, and drops `privateJwk.d`.
4. Tapping **Zeroize session** bumps `sessionEpoch` (cancelling in-flight crypto and TX tasks), clears worker key references and the `KEYX_WRAP` replay cache, resets `ReassemblyManager` and `dsp.worker.ts` codec buffers, removes locked ciphertexts from the DOM, and revokes every `blob:` image URL. Still, JavaScript strings (`peerCode`, `masterCode`, `privateJwk.d`) and `bigint` scalars are immutable in JS runtimes, so you can't overwrite them deterministically in place; we drop every reference immediately, and the engine clears those strings and native WebCrypto handles once garbage collection runs.

## Freestanding WASM bounds and SHA-256 pinning

We don't let third-party WASM glue execute `new Function` or allocate giant browser heaps. We compile `public/wasm/robusto-encoder.wasm` (`102,678 B`, `1.69 MB` linear RAM) and `public/wasm/robusto-decoder.wasm` (`162,846 B`, `9.44 MB` linear RAM) freestanding (`-msimd128 -O3 -ffreestanding -fno-exceptions -fno-rtti -nostdlib`) with zero Emscripten glue and zero GUI `Analyzer` framebuffers.

Our linter (`scripts/security-lint.py`, rules `WASM-LINT-001..003`) pins exact SHA-256 hashes for every `.wasm` file under `public/wasm/`. If a binary hash mismatches or an unpinned `.wasm` lands in `public/wasm/`, CI fails right away.

## Strict Content Security Policy

We ship identical `A+` security headers in `vite.config.ts` and `public/_headers` (we include `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Permissions-Policy`, and `Cache-Control: no-cache, no-store, must-revalidate` for `/sw.js`), backed by a `<meta>` mirror in `index.html` for meta-compatible CSP directives when the Service Worker serves cached files offline. You don't have to trust third-party CDNs because we ship zero external requests:

- `script-src 'self' 'wasm-unsafe-eval'`: allows our pre-compiled `@jsquash/webp`, `ggwave`, and `ROBUSTO` WebAssembly modules while banning `'unsafe-eval'` and inline scripts.
- `style-src 'self'; style-src-attr 'none'`: forbids inline `<style>` tags and `element.style.*` mutations in TypeScript.
- `connect-src 'self'`: stops outbound `fetch`, XHR, or WebSocket calls to external servers, and we patch `ggwave.js` during Vite's transform hook so its Emscripten loader won't trip a CSP error trying to `fetch()` its inline `data:` WASM URI. No leaks.
- `object-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'self'`: blocks plugin embeds, form submissions, and clickjacking frames.

## Stripping GPS and camera metadata

Phone photos leak EXIF GPS coordinates, camera serials, and ICC profiles. You don't want that leaving your handset over RF. Before we encrypt a photo, `src/media/image-compressor.ts` decodes it onto an sRGB 2D canvas and steps dimensions down across our four budget tiers (`Micro <= 1,000 B`, `Standard <= 2,000 B`, `Detail <= 3,500 B`, and `High-Res <= 10,000 B` from `320x240` / `256x192`, or `192x144` / `160x120` / `128x96` on smaller tiers) before encoding WebP. If your browser doesn't support WebP encoding and falls back to JPEG, `src/media/jpeg-stripper.ts` strips every `APP0..APP15` and `COM` marker before encryption runs so no hidden metadata ever touches the airwaves. That's clean.

## Plaintext transmissions and the chat screen

- **Choice on every send.** The transmit sheet asks Encrypted (pre-selected) or Plain text each time. Plain text needs a deliberate tap and shows a warning.
- **Plain text is visible to anyone who listens** and is not signed. Use it only for messages that do not need secrecy.
- **One payload per transmission.** A transmission carries text or a photo, never both. The composer and the transmit path both enforce this.
- **Chat history is session-only.** It lives in RAM, is capped at 200 entries, and is cleared on Zeroize together with photo object URLs. Nothing is written to storage.
- **Keys are not auto-sent.** If the encryption code is missing, the app opens Keys and keeps the draft. Nothing is transmitted until the user taps Transmit again.
