#!/usr/bin/env python3
"""
Survival-RadioChat Security Invariant Linter (with Negative Self-Tests)

Run:
  python3 scripts/security-lint.py
  python3 scripts/security-lint.py --self-test
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PINNED_WASM_SHA256: dict[str, str] = {
    "public/wasm/robusto-encoder.wasm": "b06202e60731a8247bc691fed2184b737abcc11ac475c79297b551031be350b6",
    "public/wasm/robusto-decoder.wasm": "275b0b68b5f1d56d2958676d49f4d09cdf17d59c2329a89976ca5ebe0287cb04",
    "public/wasm/robusto-encoder-scalar.wasm": "ecc2c8ead8606459d1b100f4acf2eb1848e63a082b0ba859b43c6ce948dcdd2a",
    "public/wasm/robusto-decoder-scalar.wasm": "a54c3bab43422ea34239e9e9fcecea4df88fa0e9af50d9af4ff03e51a0f26f47",
}

SOURCE_EXTENSIONS = {".ts", ".tsx", ".js", ".mjs", ".html", ".css", ".py", ".json", ".webmanifest"}
SOURCE_FILENAMES = {".env.example", "_headers"}
IGNORE_DIRS = {
    "node_modules",
    "dist",
    "dist-ssr",
    ".git",
    "coverage",
    "test-results",
    "playwright-report",
    ".vitest",
    ".vite",
    # Local-only tooling (untracked): third-party venvs and node_modules must not be linted
    ".venv",
    "venv",
    "video",
    "samples-local",
    ".codegraph",
}
IGNORE_FILES = {"security-lint.py", "package-lock.json"}

RULES = [
    {
        "id": "SRC-LINT-001",
        "description": "VITE_MASTER_UNLOCK_CODE or VITE_-prefixed secret variable is forbidden (Vite bundles VITE_* into dist/)",
        "pattern": r"""\bVITE_[A-Z0-9_]*(?:UNLOCK_CODE|MASTER_CODE|MASTER_PRIVATE|PRIVATE_KEY|SECRET|TOKEN|PASSWORD)\b""",
        "scope": "all",
    },
    {
        "id": "SRC-LINT-002",
        "description": "Hardcoded private key / bearer token / non-placeholder MASTER_UNLOCK_CODE in tracked files",
        "pattern": r"""(?:-----BEGIN\s+(?:EC\s+|RSA\s+|OPENSSH\s+)?PRIVATE\s+KEY-----|MASTER_UNLOCK_CODE\s*=\s*['"]?(?!replace-with)[A-Za-z0-9_+/=-]{20,}|(?:ghp|sk_live|rk_live|AIzaSy)[A-Za-z0-9_-]{16,})""",
        "scope": "tracked",
    },
    {
        "id": "SRC-LINT-003",
        "description": "Web Storage / IndexedDB forbidden in crypto modules (volatile RAM-only keys required)",
        "pattern": r"""\b(?:localStorage|sessionStorage|indexedDB)\b""",
        "scope": "crypto",
    },
    {
        "id": "SRC-LINT-004",
        "description": "CSP 'unsafe-inline' or 'unsafe-eval' is forbidden (only 'wasm-unsafe-eval' allowed if needed)",
        "pattern": r"""['"](?:unsafe-inline|(?<!wasm-)unsafe-eval)['"]""",
        "scope": "all",
    },
    {
        "id": "SRC-LINT-005",
        "description": "Wildcard (*) or unsafe data:/blob:/http: sources in strict CSP directives are forbidden",
        "pattern": r"""(?:(?:\b(?:default-src|script-src(?:-elem|-attr)?|style-src(?:-elem|-attr)?|worker-src|child-src|frame-src|frame-ancestors|connect-src|object-src|base-uri|form-action|media-src|img-src|font-src|manifest-src)\b[^;"'\n]*?(?<!/)\*(?!/))|(?:\b(?:default-src|script-src(?:-elem)?|worker-src|child-src|connect-src|object-src|base-uri|form-action)\b[^;"'\n]*?\b(?:data|blob|http):))""",
        "scope": "all",
    },
    {
        "id": "SRC-LINT-007",
        "description": "Potential personal PII leak (email / UK phone / UK postcode) in repository files",
        "pattern": r"""(?:[A-Za-z0-9._%+-]+@(?!example\.com\b|example\.org\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\+44\s*7\d{3}\s*\d{6}|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b)""",
        "scope": "tracked",
    },
    {
        "id": "SRC-LINT-008",
        "description": "Tautological test assertion prohibited",
        "pattern": r"""(?:expect\(\s*true\s*\)\.(?:toBe|toEqual|toBeTruthy)\(\s*(?:true)?\s*\)|assert\.(?:ok|strictEqual)\(\s*true\s*(?:,\s*true\s*)?\)|assert\s+True\b)""",
        "scope": "tests",
    },
    {
        "id": "SRC-LINT-009",
        "description": "Fail-open default on security/unlock boolean is prohibited",
        "pattern": r"""\b(?:is_admin|isAdmin|is_unlocked|isUnlocked|is_authorized|hasAccess|masterUnlocked)\s*(?:\?\?|\|\|)\s*true\b""",
        "scope": "src",
    },
]

PATTERN_ATTR_RE = re.compile(r"""<input\b[^>]*\bpattern=(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
SET_ATTR_PATTERN_RE = re.compile(
    r"""\.setAttribute\(\s*['"]pattern['"]\s*,\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*\)"""
)
PROP_PATTERN_RE = re.compile(
    r"""\.pattern\s*=\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1"""
)


def decode_js_string_literal(raw: str) -> str:
    """Decodes JS/TS string literal escapes without relying on JSON.parse."""
    out: list[str] = []
    i = 0
    n = len(raw)
    simple_escapes = {
        "\\": "\\",
        "'": "'",
        '"': '"',
        "`": "`",
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "v": "\v",
        "0": "\0",
    }
    while i < n:
        ch = raw[i]
        if ch != "\\" or i + 1 >= n:
            out.append(ch)
            i += 1
            continue
        nxt = raw[i + 1]
        if nxt in simple_escapes:
            out.append(simple_escapes[nxt])
            i += 2
        elif nxt == "x" and i + 3 < n:
            try:
                out.append(chr(int(raw[i + 2 : i + 4], 16)))
                i += 4
                continue
            except ValueError:
                out.append(nxt)
                i += 2
        elif nxt == "u":
            if i + 2 < n and raw[i + 2] == "{":
                end = raw.find("}", i + 3)
                if end != -1:
                    try:
                        out.append(chr(int(raw[i + 3 : end], 16)))
                        i = end + 1
                        continue
                    except ValueError:
                        pass
            elif i + 5 < n:
                try:
                    out.append(chr(int(raw[i + 2 : i + 6], 16)))
                    i += 6
                    continue
                except ValueError:
                    pass
            out.append(nxt)
            i += 2
        else:
            out.append(nxt)
            i += 2
    return "".join(out)


def iter_files(root: Path):
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        if any(part in IGNORE_DIRS for part in p.parts):
            continue
        if p.name in IGNORE_FILES:
            continue
        if p.name.startswith(".env") and p.name != ".env.example":
            continue
        if p.suffix not in SOURCE_EXTENSIONS and p.name not in SOURCE_FILENAMES:
            continue
        yield p


def check_html5_patterns(root: Path) -> list[dict[str, object]]:
    extracted: list[tuple[str, int, str]] = []
    for file_path in iter_files(root):
        if file_path.suffix not in {".html", ".ts", ".tsx"}:
            continue
        try:
            content = file_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        rel = file_path.relative_to(root).as_posix()
        for m in PATTERN_ATTR_RE.finditer(content):
            pat = m.group(1) if m.group(1) is not None else (m.group(2) or "")
            line_no = content[: m.start()].count("\n") + 1
            extracted.append((rel, line_no, pat))
        for regex in (SET_ATTR_PATTERN_RE, PROP_PATTERN_RE):
            for m in regex.finditer(content):
                quote = m.group(1)
                raw_pat = m.group(2) or ""
                if quote == "`" and "${" in raw_pat:
                    continue
                line_no = content[: m.start()].count("\n") + 1
                extracted.append((rel, line_no, decode_js_string_literal(raw_pat)))

    if not extracted:
        return []

    node_script = (
        "const patterns = JSON.parse(process.argv[1]);"
        "const failures = [];"
        "for (const item of patterns) {"
        "  try { new RegExp('^(?:' + item.pat + ')$', 'v'); }"
        "  catch (e) { failures.push({ ...item, error: String(e && e.message || e) }); }"
        "}"
        "process.stdout.write(JSON.stringify(failures));"
    )
    payload = json.dumps([{"file": f, "line": ln, "pat": p} for f, ln, p in extracted])
    proc = subprocess.run(
        ["node", "-e", node_script, payload],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return [
            {
                "id": "SRC-LINT-006",
                "description": f"Failed to run Node /v pattern validator: {proc.stderr.strip()}",
                "file": "scripts/security-lint.py",
                "line": 1,
                "snippet": "node -e ...",
            }
        ]
    failures = json.loads(proc.stdout or "[]")
    return [
        {
            "id": "SRC-LINT-006",
            "description": f"HTML5 <input pattern> invalid under ECMAScript /v unicodeSets flag: {f['error']}",
            "file": f["file"],
            "line": f["line"],
            "snippet": f["pat"][:120],
        }
        for f in failures
    ]


def check_wasm_pins(root: Path, enforce_missing: bool = True) -> list[dict[str, object]]:
    violations: list[dict[str, object]] = []
    wasm_dir = root / "public" / "wasm"

    if enforce_missing:
        for rel_path, expected_sha in PINNED_WASM_SHA256.items():
            full_path = root / rel_path
            if not full_path.is_file():
                violations.append(
                    {
                        "id": "WASM-LINT-003",
                        "description": f"Pinned WASM artifact missing: {rel_path}",
                        "file": rel_path,
                        "line": 1,
                        "snippet": f"expected sha256={expected_sha}",
                    }
                )
                continue
            actual_sha = hashlib.sha256(full_path.read_bytes()).hexdigest()
            if actual_sha != expected_sha:
                violations.append(
                    {
                        "id": "WASM-LINT-001",
                        "description": f"SHA-256 mismatch on pinned WASM artifact {rel_path}",
                        "file": rel_path,
                        "line": 1,
                        "snippet": f"got={actual_sha}, expected={expected_sha}",
                    }
                )

    if wasm_dir.is_dir():
        for p in sorted(wasm_dir.rglob("*.wasm")):
            rel = p.relative_to(root).as_posix()
            if rel not in PINNED_WASM_SHA256:
                actual_sha = hashlib.sha256(p.read_bytes()).hexdigest()
                violations.append(
                    {
                        "id": "WASM-LINT-002",
                        "description": f"Unpinned .wasm binary found in public/wasm/: {rel}",
                        "file": rel,
                        "line": 1,
                        "snippet": f"sha256={actual_sha}",
                    }
                )

    return violations


def scan(root: Path, check_wasm: bool = True) -> list[dict[str, object]]:
    violations: list[dict[str, object]] = []
    compiled = [(r, re.compile(r["pattern"], re.MULTILINE)) for r in RULES]

    for file_path in iter_files(root):
        rel = file_path.relative_to(root).as_posix()
        is_test = rel.startswith(("tests/", "test/")) or ".test." in rel or ".spec." in rel
        is_crypto = rel.startswith("src/crypto/")
        is_src = rel.startswith("src/")

        try:
            content = file_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        for rule, regex in compiled:
            scope = rule["scope"]
            if scope == "tests" and not is_test:
                continue
            if scope == "crypto" and not is_crypto:
                continue
            if scope == "src" and (not is_src or is_test):
                continue

            for m in regex.finditer(content):
                line_no = content[: m.start()].count("\n") + 1
                violations.append(
                    {
                        "id": rule["id"],
                        "description": rule["description"],
                        "file": rel,
                        "line": line_no,
                        "snippet": m.group(0).strip()[:120],
                    }
                )

    violations.extend(check_html5_patterns(root))
    if check_wasm:
        violations.extend(check_wasm_pins(root, enforce_missing=True))
    return violations


def run_self_test() -> int:
    """
    Creates synthetic negative violations in an isolated temp directory (without embedding
    raw secret literals in this file) and asserts every security rule catches its target.
    """
    with tempfile.TemporaryDirectory() as tmp:
        troot = Path(tmp)
        (troot / "src" / "crypto").mkdir(parents=True)
        (troot / "tests" / "unit").mkdir(parents=True)

        # Dynamically constructed test payloads (Gitleaks-safe)
        vite_bad = "VITE_" + "MASTER_UNLOCK_CODE"
        vite_bad_2 = "VITE_" + "MASTER_SECRET"
        master_assign = "MASTER_UNLOCK_" + "CODE=" + "x".join(["A9b2"] * 8)
        master_assign_quoted = 'MASTER_UNLOCK_' + 'CODE="' + "x".join(["C7d4"] * 8) + '"'
        web_storage_bad = "local" + "Storage.setItem('k', 'v');"
        csp_bad = "default-src 'self'; script-src 'unsafe-" + "eval' 'unsafe-" + "inline'; connect-src " + "'self' *;"
        bad_pattern_html = '<input pattern="a\\-b" />'
        bad_pattern_ts_attr = "input.setAttribute('pattern', 'a\\\\-b');"
        bad_pattern_ts_prop = "input.pattern = 'c\\\\-d';"
        bad_pii = "person.name@" + "gmail.com"
        bad_test = "expect(true).to" + "Be(true);"
        bad_bool = "const ok = is" + "Admin ?? true;"
        headers_csp_bad = "/*\n  Content-Security-Policy: default-src 'self'; script-src * data:; worker-src *;\n"
        manifest_pii_bad = '{"name": "Test", "description": "contact ' + bad_pii + '"}\n'

        (troot / "src" / "crypto" / "bad-crypto.ts").write_text(
            f"const a = import.meta.env.{vite_bad};\nconst a2 = import.meta.env.{vite_bad_2};\n{web_storage_bad}\n",
            encoding="utf-8",
        )
        (troot / "src" / "bad-app.ts").write_text(
            f'const csp = "{csp_bad}";\n{bad_bool}\nconst c = "{master_assign}";\nconst c2 = \'{master_assign_quoted}\';\nconst e = "{bad_pii}";\n{bad_pattern_ts_attr}\n{bad_pattern_ts_prop}\n',
            encoding="utf-8",
        )
        (troot / "index.html").write_text(bad_pattern_html + "\n", encoding="utf-8")
        (troot / "tests" / "unit" / "bad.test.ts").write_text(bad_test + "\n", encoding="utf-8")
        (troot / "public" / "wasm").mkdir(parents=True)
        (troot / "public" / "_headers").write_text(headers_csp_bad, encoding="utf-8")
        (troot / "public" / "manifest.webmanifest").write_text(manifest_pii_bad, encoding="utf-8")
        (troot / "public" / "wasm" / "robusto-encoder.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00tampered")
        (troot / "public" / "wasm" / "rogue.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00rogue")

        found = scan(troot, check_wasm=True)
        found_ids = {str(v["id"]) for v in found}
        expected_ids = {
            "SRC-LINT-001",
            "SRC-LINT-002",
            "SRC-LINT-003",
            "SRC-LINT-004",
            "SRC-LINT-005",
            "SRC-LINT-006",
            "SRC-LINT-007",
            "SRC-LINT-008",
            "SRC-LINT-009",
            "WASM-LINT-001",
            "WASM-LINT-002",
            "WASM-LINT-003",
        }
        missing = sorted(expected_ids - found_ids)
        if missing:
            print(f"SELF-TEST FAIL: Rules failed to trigger on synthetic violations: {missing}")
            return 1

        # Verify quoted MASTER_UNLOCK_CODE, VITE_MASTER_SECRET, _headers/.webmanifest scanning, and TS /v patterns
        if sum(1 for v in found if v["id"] == "SRC-LINT-001") < 2:
            print("SELF-TEST FAIL: SRC-LINT-001 missed VITE_MASTER_SECRET variant")
            return 1
        if sum(1 for v in found if v["id"] == "SRC-LINT-002") < 2:
            print("SELF-TEST FAIL: SRC-LINT-002 missed quoted MASTER_UNLOCK_CODE variant")
            return 1
        if not any(v["id"] == "SRC-LINT-005" and v["file"] == "public/_headers" for v in found):
            print("SELF-TEST FAIL: public/_headers was not scanned for CSP violations")
            return 1
        if not any(v["id"] == "SRC-LINT-007" and v["file"] == "public/manifest.webmanifest" for v in found):
            print("SELF-TEST FAIL: public/manifest.webmanifest was not scanned")
            return 1
        if sum(1 for v in found if v["id"] == "SRC-LINT-006") < 3:
            print("SELF-TEST FAIL: SRC-LINT-006 missed TS .setAttribute/.pattern /v violations")
            return 1

        # Also verify a valid /v pattern (including escaped quote) and strict CSP pass cleanly without false positives
        with tempfile.TemporaryDirectory() as clean_tmp:
            croot = Path(clean_tmp)
            (croot / "src").mkdir(parents=True)
            (croot / "public").mkdir(parents=True)
            (croot / "index.html").write_text(
                '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; img-src \'self\' blob: data:; connect-src \'self\'; form-action \'none\';" />\n'
                '<input pattern="[A-Z0-9\\-]+" />\n'
                '<!-- /* connect-src */ DEAD12BEEF -->\n',
                encoding="utf-8",
            )
            (croot / "src" / "clean-ui.ts").write_text(
                "el.setAttribute('pattern', '[A-Za-z0-9\\\\-]{4,64}');\n"
                "el.pattern = '[A-Za-z0-9\\'\\\\-]{2,16}';\n",
                encoding="utf-8",
            )
            (croot / "public" / "_headers").write_text(
                "/*\n"
                "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none';\n",
                encoding="utf-8",
            )
            (croot / "public" / "manifest.webmanifest").write_text('{"name":"RadioChat"}\n', encoding="utf-8")
            clean_found = scan(croot, check_wasm=False)
            if clean_found:
                print(f"SELF-TEST FAIL: False positive on clean input: {clean_found}")
                return 1

        print(f"SELF-TEST PASS: All {len(expected_ids)} security lint rules verified against synthetic violations.")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Survival-RadioChat Security Invariant Linter")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--self-test", action="store_true", help="Run synthetic negative self-tests")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()

    violations = scan(args.root.resolve())
    if not violations:
        print("PASS: All Survival-RadioChat security invariant rules satisfied (0 violations).")
        return 0

    print(f"FAIL: Found {len(violations)} security invariant violation(s):\n")
    for v in violations:
        print(f"[{v['id']}] {v['file']}:{v['line']} - {v['description']}")
        print(f"  Match: {v['snippet']}\n")
    return 1


if __name__ == "__main__":
    sys.exit(main())
