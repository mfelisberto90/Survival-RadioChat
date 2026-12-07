import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RADIO_PROFILES, RadioProfileId } from '../../src/protocol/constants.js';

const REPO_ROOT = process.cwd();

function decodeJsStringLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const nxt = raw[i + 1]!;
    switch (nxt) {
      case '\\':
        out += '\\';
        i++;
        break;
      case "'":
        out += "'";
        i++;
        break;
      case '"':
        out += '"';
        i++;
        break;
      case '`':
        out += '`';
        i++;
        break;
      case 'n':
        out += '\n';
        i++;
        break;
      case 'r':
        out += '\r';
        i++;
        break;
      case 't':
        out += '\t';
        i++;
        break;
      case 'b':
        out += '\b';
        i++;
        break;
      case 'f':
        out += '\f';
        i++;
        break;
      case 'v':
        out += '\v';
        i++;
        break;
      case '0':
        out += '\0';
        i++;
        break;
      case 'x': {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 3;
        } else {
          out += nxt;
          i++;
        }
        break;
      }
      case 'u': {
        if (raw[i + 2] === '{') {
          const end = raw.indexOf('}', i + 3);
          const hex = end !== -1 ? raw.slice(i + 3, end) : '';
          if (end !== -1 && /^[0-9a-fA-F]+$/.test(hex)) {
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i = end;
            break;
          }
        } else {
          const hex = raw.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 5;
            break;
          }
        }
        out += nxt;
        i++;
        break;
      }
      default:
        out += nxt;
        i++;
        break;
    }
  }
  return out;
}

function parseCspDirectives(csp: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const part of csp.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx === -1) {
      directives.set(trimmed.toLowerCase(), '');
    } else {
      const name = trimmed.slice(0, spaceIdx).toLowerCase();
      const value = trimmed.slice(spaceIdx + 1).trim().replace(/\s+/g, ' ');
      directives.set(name, value);
    }
  }
  return directives;
}

function parseNetlifyHeadersFile(raw: string): Map<string, Map<string, string>> {
  const blocks = new Map<string, Map<string, string>>();
  let currentPath = '';
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      currentPath = line.trim();
      if (!blocks.has(currentPath)) {
        blocks.set(currentPath, new Map());
      }
      continue;
    }
    if (!currentPath) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    blocks.get(currentPath)!.set(key, val);
  }
  return blocks;
}

function collectSourceFiles(dir: string, exts: Set<string>): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full, exts));
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

describe('UI HTML5 pattern /v compliance and source invariants', () => {
  it('decodes single-quoted and escaped JS string pattern literals without JSON.parse fragility', () => {
    const rawSingleQuoted = String.raw`[A-Za-z0-9\'\\-]{4,64}`;
    const decoded = decodeJsStringLiteral(rawSingleQuoted);
    expect(decoded).toBe(String.raw`[A-Za-z0-9'\-]{4,64}`);
    expect(() => new RegExp(`^(?:${decoded})$`, 'v')).not.toThrow();
  });

  it('validates all HTML and TS <input pattern> attributes under ECMAScript /v unicodeSets flag', () => {
    const files = [
      path.join(REPO_ROOT, 'index.html'),
      ...collectSourceFiles(path.join(REPO_ROOT, 'src'), new Set(['.ts', '.tsx', '.html'])),
    ];

    const htmlPatternRe = /<input\b[^>]*\bpattern=(?:"([^"]*)"|'([^']*)')/gi;
    const setAttrPatternRe =
      /\.setAttribute\(\s*['"]pattern['"]\s*,\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*\)/g;
    const propPatternRe = /\.pattern\s*=\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

    const extracted: Array<{ file: string; pattern: string }> = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const m of content.matchAll(htmlPatternRe)) {
        const pat = m[1] ?? m[2] ?? '';
        extracted.push({ file, pattern: pat });
      }
      for (const m of content.matchAll(setAttrPatternRe)) {
        if (m[1] === '`' && m[2]!.includes('${')) continue;
        extracted.push({ file, pattern: decodeJsStringLiteral(m[2]!) });
      }
      for (const m of content.matchAll(propPatternRe)) {
        if (m[1] === '`' && m[2]!.includes('${')) continue;
        extracted.push({ file, pattern: decodeJsStringLiteral(m[2]!) });
      }
    }

    expect(extracted.length).toBeGreaterThanOrEqual(2);
    for (const item of extracted) {
      expect(
        () => new RegExp(`^(?:${item.pattern})$`, 'v'),
        `Invalid /v pattern "${item.pattern}" in ${item.file}`,
      ).not.toThrow();
    }
  });

  it('enforces CSP and security header parity across vite.config.ts, public/_headers, and index.html', () => {
    const viteSource = fs.readFileSync(path.join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    const headersRaw = fs.readFileSync(path.join(REPO_ROOT, 'public', '_headers'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');

    const viteCspMatch = viteSource.match(/const STRICT_CSP =\s*"([^"]+)";/);
    expect(viteCspMatch).not.toBeNull();
    const viteCsp = viteCspMatch![1]!;

    const viteHeadersBlockMatch = viteSource.match(/const SECURITY_HEADERS = \{([\s\S]*?)\} as const;/);
    expect(viteHeadersBlockMatch).not.toBeNull();
    const viteHeaders = new Map<string, string>();
    viteHeaders.set('Content-Security-Policy', viteCsp);
    for (const m of viteHeadersBlockMatch![1]!.matchAll(/'([^']+)':\s*'([^']+)'/g)) {
      viteHeaders.set(m[1]!, m[2]!);
    }

    const headerBlocks = parseNetlifyHeadersFile(headersRaw);
    const rootHeaders = headerBlocks.get('/*');
    expect(rootHeaders).toBeDefined();
    expect(headerBlocks.get('/sw.js')?.get('Cache-Control')).toBe(
      'no-cache, no-store, must-revalidate',
    );

    for (const key of [
      'Content-Security-Policy',
      'Strict-Transport-Security',
      'Cross-Origin-Opener-Policy',
      'Cross-Origin-Resource-Policy',
      'X-Content-Type-Options',
      'X-Frame-Options',
      'Referrer-Policy',
      'Permissions-Policy',
    ]) {
      expect(viteHeaders.get(key), `vite.config.ts missing ${key}`).toBeTruthy();
      expect(rootHeaders!.get(key), `public/_headers missing ${key}`).toBe(viteHeaders.get(key));
    }

    const viteDirectives = parseCspDirectives(viteCsp);
    const headersDirectives = parseCspDirectives(rootHeaders!.get('Content-Security-Policy')!);
    expect(viteDirectives.get('form-action')).toBe("'none'");
    expect(viteDirectives.get('frame-ancestors')).toBe("'none'");
    expect([...viteDirectives.entries()]).toEqual([...headersDirectives.entries()]);

    const metaCspMatch = indexHtml.match(
      /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i,
    );
    expect(metaCspMatch).not.toBeNull();
    const metaDirectives = parseCspDirectives(metaCspMatch![1]!);
    for (const [directive, value] of metaDirectives.entries()) {
      expect(viteDirectives.get(directive), `index.html directive ${directive} drift`).toBe(value);
    }
    for (const requiredMetaDirective of [
      'default-src',
      'script-src',
      'style-src',
      'style-src-attr',
      'worker-src',
      'connect-src',
      'img-src',
      'media-src',
      'object-src',
      'base-uri',
    ]) {
      expect(metaDirectives.get(requiredMetaDirective)).toBe(
        viteDirectives.get(requiredMetaDirective),
      );
    }
  });

  it('configures prompt SW registration, ggwave dev-mode exclusion, rangeRequests media caching, and split manifest icon purposes', () => {
    const viteSource = fs.readFileSync(path.join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteSource).toContain("registerType: 'prompt'");
    expect(viteSource).not.toContain('skipWaiting: true');
    expect(viteSource).not.toContain('clientsClaim: true');
    expect(viteSource).toContain('rangeRequests: true');
    expect(viteSource).toMatch(/exclude:\s*\[[^\]]*'ggwave'/);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'public', 'manifest.webmanifest'), 'utf8'),
    ) as { icons: Array<{ src: string; purpose?: string }> };
    const purposes = manifest.icons.map((i) => i.purpose ?? '');
    expect(purposes).not.toContain('any maskable');
    expect(purposes).toContain('any');
    expect(purposes).toContain('maskable');
  });

  it('keeps bandpass profile audio passband labels consistent (800-2700 Hz)', () => {
    expect(RADIO_PROFILES[RadioProfileId.AUDIBLE_NORMAL_BANDPASS].label).toContain('800-2700 Hz');
    expect(RADIO_PROFILES[RadioProfileId.AUDIBLE_FAST_BANDPASS].label).toContain('800-2700 Hz');
  });
});
