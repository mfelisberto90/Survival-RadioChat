#!/usr/bin/env bash
set -euo pipefail

# Isolated Docker build script for freestanding 0BSD ROBUSTO WASM modules (SIMD128 + scalar).
# Clones pinned upstream aicodix/{modem,dsp,code} into /tmp/robusto-wasm-stage (outside the user home directory),
# builds inside an ephemeral `docker run --rm` container with ZERO home-directory or ~/.ssh mounts,
# validates linear WASM memory < 10 MB, and installs binaries into public/wasm/.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE_DIR="/tmp/robusto-wasm-stage"
IMAGE_TAG="robusto-wasm-builder:bookworm"

MODEM_COMMIT="d17f899ba2c861bd999cef1616c171312f5edbda"
DSP_COMMIT="7a647bb276d961dfbdc78cdfbecb406952c15a3f"
CODE_COMMIT="60a5c1da2243a0df7667b2246031d84f49f2c6c8"

clone_pinned() {
  local url="$1"
  local commit="$2"
  local dest="$3"
  git init -q "${dest}"
  git -C "${dest}" remote add origin "${url}"
  git -C "${dest}" fetch --depth 1 origin "${commit}"
  git -C "${dest}" checkout -q FETCH_HEAD
}

rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}/out"

clone_pinned "https://github.com/aicodix/modem.git" "${MODEM_COMMIT}" "${STAGE_DIR}/modem"
clone_pinned "https://github.com/aicodix/dsp.git" "${DSP_COMMIT}" "${STAGE_DIR}/dsp"
clone_pinned "https://github.com/aicodix/code.git" "${CODE_COMMIT}" "${STAGE_DIR}/code"

for lic in "${STAGE_DIR}/modem/LICENSE" "${STAGE_DIR}/dsp/LICENSE" "${STAGE_DIR}/code/LICENSE"; do
  if ! grep -q "Permission to use, copy, modify, and/or distribute this software" "${lic}"; then
    echo "ERROR: Unexpected license in ${lic}" >&2
    exit 1
  fi
done

cp "${REPO_ROOT}/scripts/robusto-wasm/robusto_encoder.cc" "${STAGE_DIR}/modem/robusto_encoder.cc"
cp "${REPO_ROOT}/scripts/robusto-wasm/robusto_decoder.cc" "${STAGE_DIR}/modem/robusto_decoder.cc"
cp "${STAGE_DIR}/modem/decoder.hh" "${STAGE_DIR}/modem/decoder_l8.hh"
sed -i 's/SIMD<code_type, 32>/SIMD<code_type, 8>/' "${STAGE_DIR}/modem/decoder_l8.hh"
if ! grep -q "SIMD<code_type, 8>" "${STAGE_DIR}/modem/decoder_l8.hh"; then
  echo "ERROR: sed failed to patch SIMD<code_type, 32> -> SIMD<code_type, 8> in decoder_l8.hh" >&2
  exit 1
fi

docker build -t "${IMAGE_TAG}" "${REPO_ROOT}/scripts/robusto-wasm"

docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "${STAGE_DIR}:/work" \
  -w /work/modem \
  "${IMAGE_TAG}" \
  bash -c '
    set -euo pipefail
    COMMON_FLAGS="-std=c++17 -W -Wall -O3 -ffast-math -fno-exceptions -fno-rtti -ffreestanding -fvisibility=hidden --target=wasm32 -I. -Iquirks -I../dsp -I../code"
    LDFLAGS="-nostdlib -Wl,--export-dynamic,--no-entry,--export=__wasm_call_ctors"
    clang++ ${COMMON_FLAGS} -msimd128 ${LDFLAGS} -DRATE=48000 -o /work/out/robusto-encoder.wasm robusto_encoder.cc
    clang++ ${COMMON_FLAGS} -msimd128 ${LDFLAGS} -DRATE=48000 -o /work/out/robusto-decoder.wasm robusto_decoder.cc
    clang++ ${COMMON_FLAGS} -mno-simd128 ${LDFLAGS} -DRATE=48000 -o /work/out/robusto-encoder-scalar.wasm robusto_encoder.cc
    clang++ ${COMMON_FLAGS} -mno-simd128 ${LDFLAGS} -DRATE=48000 -o /work/out/robusto-decoder-scalar.wasm robusto_decoder.cc
  '

mkdir -p "${REPO_ROOT}/public/wasm"
cp "${STAGE_DIR}/out/robusto-encoder.wasm" "${REPO_ROOT}/public/wasm/robusto-encoder.wasm"
cp "${STAGE_DIR}/out/robusto-decoder.wasm" "${REPO_ROOT}/public/wasm/robusto-decoder.wasm"
cp "${STAGE_DIR}/out/robusto-encoder-scalar.wasm" "${REPO_ROOT}/public/wasm/robusto-encoder-scalar.wasm"
cp "${STAGE_DIR}/out/robusto-decoder-scalar.wasm" "${REPO_ROOT}/public/wasm/robusto-decoder-scalar.wasm"
cp "${STAGE_DIR}/modem/LICENSE" "${REPO_ROOT}/public/wasm/LICENSE-aicodix-0BSD.txt"

node -e '
const fs = require("fs");
const crypto = require("crypto");
const files = [
  "robusto-encoder.wasm",
  "robusto-decoder.wasm",
  "robusto-encoder-scalar.wasm",
  "robusto-decoder-scalar.wasm",
];
for (const name of files) {
  const buf = fs.readFileSync(process.argv[1] + "/public/wasm/" + name);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  const inst = new WebAssembly.Instance(new WebAssembly.Module(buf));
  inst.exports.__wasm_call_ctors();
  const memBytes = inst.exports.memory.buffer.byteLength;
  const memMb = memBytes / (1024 * 1024);
  console.log(name, "size=" + buf.byteLength + "B", "mem=" + memMb.toFixed(2) + "MB", "sha256=" + sha);
  if (memMb >= 10) {
    throw new Error(name + " linear memory " + memMb.toFixed(2) + " MB exceeds 10 MB budget");
  }
}
' "${REPO_ROOT}"

rm -rf "${STAGE_DIR}"
