const SVG_NS = 'http://www.w3.org/2000/svg';

export type TacticalIconName =
  | 'key'
  | 'radio'
  | 'install'
  | 'listen'
  | 'photo'
  | 'contrast'
  | 'ptt'
  | 'abort';

interface IconSpec {
  readonly paths?: readonly string[];
  readonly filledPaths?: readonly string[];
  readonly circles?: ReadonlyArray<{ readonly cx: string; readonly cy: string; readonly r: string }>;
  readonly rects?: ReadonlyArray<{
    readonly x: string;
    readonly y: string;
    readonly width: string;
    readonly height: string;
    readonly rx?: string;
  }>;
}

const ICON_SPECS: Record<TacticalIconName, IconSpec> = {
  key: {
    circles: [{ cx: '7', cy: '10', r: '3.2' }],
    paths: ['M10.2 10H17M14.5 10V13M17 10V12.5'],
  },
  radio: {
    circles: [{ cx: '10', cy: '7.5', r: '1.5' }],
    paths: [
      'M10 9V17M7 17H13',
      'M6.2 4.8a5.2 5.2 0 0 0 0 5.4',
      'M13.8 4.8a5.2 5.2 0 0 1 0 5.4',
    ],
  },
  install: {
    paths: ['M4 13.5V16h12v-2.5', 'M10 3.5v8.5M6.8 9l3.2 3.2L13.2 9'],
  },
  listen: {
    paths: [
      'M4 8.5h3l4-3.5v10l-4-3.5H4z',
      'M13.8 7.5a3.5 3.5 0 0 1 0 5',
      'M16.2 5.5a6.2 6.2 0 0 1 0 9',
    ],
  },
  photo: {
    circles: [{ cx: '10', cy: '11.2', r: '2.8' }],
    paths: ['M3 6.5h2.5l1.3-2h6.4l1.3 2H17v9.5H3z'],
  },
  contrast: {
    rects: [{ x: '3.5', y: '3.5', width: '13', height: '13', rx: '2' }],
    paths: ['M10 3.5v13'],
    filledPaths: ['M10 3.5h4.5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10z'],
  },
  ptt: {
    rects: [{ x: '7.5', y: '3', width: '5', height: '8', rx: '2.5' }],
    paths: ['M5 9.5a5 5 0 0 0 10 0M10 14.5V17.5M7.5 17.5h5'],
  },
  abort: {
    paths: ['M6.5 3.5h7l3 3v7l-3 3h-7l-3-3v-7z', 'M8 8l4 4M12 8l-4 4'],
  },
};

/**
 * Creates a strictly CSP-safe geometric SVG icon (no inline style attributes)
 * using explicit SVG presentation attributes and currentColor inheritance.
 */
export function createTacticalIcon(name: TacticalIconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'btn-icon');

  const spec = ICON_SPECS[name];
  for (const r of spec.rects ?? []) {
    const el = document.createElementNS(SVG_NS, 'rect');
    el.setAttribute('x', r.x);
    el.setAttribute('y', r.y);
    el.setAttribute('width', r.width);
    el.setAttribute('height', r.height);
    if (r.rx) el.setAttribute('rx', r.rx);
    svg.append(el);
  }
  for (const c of spec.circles ?? []) {
    const el = document.createElementNS(SVG_NS, 'circle');
    el.setAttribute('cx', c.cx);
    el.setAttribute('cy', c.cy);
    el.setAttribute('r', c.r);
    svg.append(el);
  }
  for (const d of spec.paths ?? []) {
    const el = document.createElementNS(SVG_NS, 'path');
    el.setAttribute('d', d);
    svg.append(el);
  }
  for (const d of spec.filledPaths ?? []) {
    const el = document.createElementNS(SVG_NS, 'path');
    el.setAttribute('d', d);
    el.setAttribute('fill', 'currentColor');
    el.setAttribute('stroke', 'none');
    svg.append(el);
  }

  return svg;
}
