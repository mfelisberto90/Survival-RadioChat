# Third-Party Notices

Survival RadioChat bundles and builds against the following third-party software components:

## aicodix/modem (`robusto` branch), aicodix/dsp, and aicodix/code (0BSD)

Used for the freestanding `robusto-encoder.wasm`, `robusto-decoder.wasm`, `robusto-encoder-scalar.wasm`, and `robusto-decoder-scalar.wasm` COFDM modem modules in `public/wasm/`.
Full license text is included in [public/wasm/LICENSE-aicodix-0BSD.txt](public/wasm/LICENSE-aicodix-0BSD.txt).

```text
Copyright (C) 2018-2026 by Ahmet Inan <inan@aicodix.de>

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## ggwave (MIT)

Used for narrowband FSK audio modulation and demodulation (`ggwave@0.4.0`).

```text
MIT License
Copyright (c) 2020 Georgi Gerganov
```

## @jsquash/webp (Apache-2.0)

Used as the lazy-loaded WASM WebP encoder fallback for browsers without native Canvas WebP support (`@jsquash/webp@^1.5.0`).
