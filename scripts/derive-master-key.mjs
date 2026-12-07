#!/usr/bin/env node
/**
 * Master Key Derivation CLI for Survival-RadioChat
 *
 * Generates a high-entropy MASTER_UNLOCK_CODE (or derives from an existing one)
 * and computes the compressed NIST P-256 public key VITE_MASTER_PUBLIC_KEY
 * using PBKDF2-HMAC-SHA-256 (600,000 iterations) + pure BigInt curve math,
 * cross-checked against Node's OpenSSL prime256v1 implementation.
 *
 * SECURITY INVARIANTS:
 * - MASTER_UNLOCK_CODE NEVER has a VITE_ prefix so Vite never bundles it into dist/.
 * - .env is created with POSIX mode 0600 (owner read/write only).
 * - Secret MASTER_UNLOCK_CODE is never printed to stdout/stderr.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// NIST P-256 (secp256r1 / prime256v1) domain parameters
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

const MASTER_PBKDF2_SALT = 'SurvivalRadioChat:v1:master-p256';
const MASTER_PBKDF2_ITERATIONS = 600_000;

function mod(a, m = P256_P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a, m = P256_P) {
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) {
    throw new Error('Element is not invertible modulo prime');
  }
  return t < 0n ? t + m : t;
}

function jacobianDouble(p) {
  if (p.z === 0n || p.y === 0n) {
    return { x: 0n, y: 1n, z: 0n };
  }
  const y2 = mod(p.y * p.y);
  const s = mod(4n * p.x * y2);
  const m = mod(3n * p.x * p.x + P256_A * mod(mod(p.z * p.z) * mod(p.z * p.z)));
  const x3 = mod(m * m - 2n * s);
  const y4 = mod(y2 * y2);
  const y3 = mod(m * (s - x3) - 8n * y4);
  const z3 = mod(2n * p.y * p.z);
  return { x: x3, y: y3, z: z3 };
}

function jacobianAdd(p, q) {
  if (p.z === 0n) return q;
  if (q.z === 0n) return p;

  const z1z1 = mod(p.z * p.z);
  const z2z2 = mod(q.z * q.z);
  const u1 = mod(p.x * z2z2);
  const u2 = mod(q.x * z1z1);
  const s1 = mod(p.y * q.z * z2z2);
  const s2 = mod(q.y * p.z * z1z1);

  if (u1 === u2) {
    if (s1 !== s2) {
      return { x: 0n, y: 1n, z: 0n };
    }
    return jacobianDouble(p);
  }

  const h = mod(u2 - u1);
  const i = mod(4n * h * h);
  const j = mod(h * i);
  const r = mod(2n * (s2 - s1));
  const v = mod(u1 * i);
  const x3 = mod(r * r - j - 2n * v);
  const y3 = mod(r * (v - x3) - 2n * s1 * j);
  const z3 = mod(((p.z + q.z) * (p.z + q.z) - z1z1 - z2z2) * h);
  return { x: x3, y: y3, z: z3 };
}

function scalarMultBase(k) {
  if (k <= 0n || k >= P256_N) {
    throw new Error('Scalar out of range [1, N-1]');
  }
  const rBuf = crypto.randomBytes(16);
  let r = 0n;
  let blinded = 0n;
  try {
    r = BigInt('0x' + rBuf.toString('hex'));
    blinded = k + r * P256_N;

    let r0 = { x: 0n, y: 1n, z: 0n };
    let r1 = { x: P256_GX, y: P256_GY, z: 1n };
    for (let bit = 384; bit >= 0; bit--) {
      const b = (blinded >> BigInt(bit)) & 1n;
      if (b === 0n) {
        r1 = jacobianAdd(r0, r1);
        r0 = jacobianDouble(r0);
      } else {
        r0 = jacobianAdd(r0, r1);
        r1 = jacobianDouble(r1);
      }
    }
    const zInv = modInv(r0.z);
    const zInv2 = mod(zInv * zInv);
    const zInv3 = mod(zInv2 * zInv);
    const x = mod(r0.x * zInv2);
    const y = mod(r0.y * zInv3);
    return { x, y };
  } finally {
    rBuf.fill(0);
    r = 0n;
    blinded = 0n;
  }
}

function assertOnCurve(x, y) {
  const lhs = mod(y * y);
  const rhs = mod(mod(x * x * x) + P256_A * x + P256_B);
  if (lhs !== rhs) {
    throw new Error('Derived public key failed NIST P-256 curve equation');
  }
}

export function deriveMasterPublicKey(masterCode) {
  const normalized = masterCode.trim();
  if (normalized.length < 16) {
    throw new Error('MASTER_UNLOCK_CODE must be at least 16 characters');
  }

  const codeBuf = Buffer.from(normalized, 'utf8');
  const saltBuf = Buffer.from(MASTER_PBKDF2_SALT, 'utf8');
  let bits = null;
  let ecdhPrivBuf = null;

  try {
    bits = crypto.pbkdf2Sync(
      codeBuf,
      saltBuf,
      MASTER_PBKDF2_ITERATIONS,
      32,
      'sha256',
    );

    const rawScalar = BigInt('0x' + bits.toString('hex'));
    const d = (rawScalar % (P256_N - 1n)) + 1n;
    const point = scalarMultBase(d);
    assertOnCurve(point.x, point.y);

    const prefix = (point.y & 1n) === 0n ? '02' : '03';
    const compressedHex = prefix + point.x.toString(16).padStart(64, '0');

    // Independent cross-check with OpenSSL prime256v1
    const ecdh = crypto.createECDH('prime256v1');
    ecdhPrivBuf = Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
    ecdh.setPrivateKey(ecdhPrivBuf);
    const opensslCompressed = ecdh.getPublicKey('hex', 'compressed');
    if (opensslCompressed !== compressedHex) {
      throw new Error('Pure BigInt P-256 derivation mismatched OpenSSL prime256v1');
    }

    return compressedHex;
  } finally {
    codeBuf.fill(0);
    bits?.fill(0);
    ecdhPrivBuf?.fill(0);
  }
}

function parseEnvValue(envText, key) {
  const line = envText
    .split(/\r?\n/)
    .find((ln) => ln.trim().startsWith(`${key}=`));
  if (!line) return null;
  const raw = line.slice(line.indexOf('=') + 1).trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const fromEnv = args.includes('--from-env');
  const outIdx = args.indexOf('--out');
  let outPath = path.join(REPO_ROOT, '.env');
  if (outIdx !== -1) {
    const nextArg = args[outIdx + 1];
    if (!nextArg || nextArg.startsWith('--')) {
      console.error('Missing file path after --out.');
      process.exit(1);
    }
    outPath = path.resolve(nextArg);
  }

  if (fs.existsSync(outPath) && !force && !fromEnv) {
    console.error(
      `Refusing to overwrite existing ${outPath}. Use --from-env to recompute public key or --force to rotate.`,
    );
    process.exit(1);
  }

  let masterCode;
  let existingFileText = '';
  if (fromEnv) {
    existingFileText = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
    masterCode = parseEnvValue(existingFileText, 'MASTER_UNLOCK_CODE') ?? process.env.MASTER_UNLOCK_CODE;
    if (!masterCode || masterCode.startsWith('replace-with-')) {
      console.error('Valid non-placeholder MASTER_UNLOCK_CODE not found in .env or process.env.');
      process.exit(1);
    }
  } else {
    // 32 cryptographically random bytes encoded as 43-char base64url
    masterCode = crypto.randomBytes(32).toString('base64url');
  }

  const publicKeyHex = deriveMasterPublicKey(masterCode);

  let envContent;
  if (fromEnv && existingFileText.length > 0) {
    const lines = existingFileText.split(/\r?\n/);
    let sawMasterCode = false;
    let sawMasterPub = false;
    const updated = lines.map((ln) => {
      const trimmed = ln.trim();
      if (trimmed.startsWith('MASTER_UNLOCK_CODE=')) {
        sawMasterCode = true;
        return `MASTER_UNLOCK_CODE=${masterCode}`;
      }
      if (trimmed.startsWith('VITE_MASTER_PUBLIC_KEY=')) {
        sawMasterPub = true;
        return `VITE_MASTER_PUBLIC_KEY=${publicKeyHex}`;
      }
      return ln;
    });
    if (!sawMasterCode) updated.push(`MASTER_UNLOCK_CODE=${masterCode}`);
    if (!sawMasterPub) updated.push(`VITE_MASTER_PUBLIC_KEY=${publicKeyHex}`);
    envContent = updated.join('\n').replace(/\n*$/, '\n');
  } else {
    envContent = [
      '# Survival-RadioChat Local Master Key Configuration (DO NOT COMMIT)',
      '# Generated by scripts/derive-master-key.mjs with POSIX mode 0600.',
      '# MASTER_UNLOCK_CODE is strictly server/operator-only (never prefixed with VITE_).',
      `MASTER_UNLOCK_CODE=${masterCode}`,
      `VITE_MASTER_PUBLIC_KEY=${publicKeyHex}`,
      '',
    ].join('\n');
  }

  const tmpPath = `${outPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, envContent, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, outPath);
  fs.chmodSync(outPath, 0o600);

  console.log(`Wrote ${path.relative(REPO_ROOT, outPath) || '.env'} (mode 0600).`);
  console.log(`VITE_MASTER_PUBLIC_KEY=${publicKeyHex}`);
  console.log('MASTER_UNLOCK_CODE=[REDACTED - stored in .env only]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
