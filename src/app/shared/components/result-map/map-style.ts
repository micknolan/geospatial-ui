import type { FeatureLike } from 'ol/Feature';
import { Circle as CircleStyle, Fill, Stroke, Style } from 'ol/style';

/**
 * Styling rules for result map layers. Pure functions + a per-layer style cache, no Angular.
 *
 * Layer colours are per DATASET (several datasets share a category, so category colours cannot tell
 * layers apart). The palette avoids the app's --cat-* colours so a layer is never mistaken for a
 * category; the category is still shown with its dot next to the layer name.
 */
export const LAYER_PALETTE = ['#D55E00', '#0072B2', '#009E73', '#CC79A7', '#7F3C8D', '#56B4E9',
  '#8C564B', '#3969AC', '#11A579', '#E73F74', '#F2B701', '#4B4B8F'];
const CAT_PALETTE = ['#4E79A7', '#F28E2B', '#E15759', '#76B7B2', '#59A14F', '#EDC948',
  '#B07AA1', '#FF9DA7', '#9C755F', '#BAB0AC', '#1B9E77', '#7570B3'];
export const OTHER_COLOR = '#9AA59F';
const MAX_CATEGORIES = 11;
const GRAD_CLASSES = 5;
const NO_VALUE = '(no value)';

/** Properties that are not attributes you would style by. */
export const INTERNAL_PROPS = new Set(['geometry', 'spatialQueries', 'inputGeometryId', 'datasetGeometryId']);

export type GeomKind = 'point' | 'line' | 'polygon';

export interface LayerStyleState {
  color: string;
  opacity: number;
  strokeWidth: number;
  attribute: string | null;
}

export interface AttributeInfo {
  name: string;
  numeric: boolean;
  distinct: number;
}

export interface LegendItem {
  label: string;
  color: string;
  count: number;
}

export type Classes =
  | { type: 'category'; lookup: Map<string, string>; items: LegendItem[] }
  | { type: 'graduated'; breaks: number[]; colors: string[]; items: LegendItem[] }
  | null;

// ---- colour helpers ------------------------------------------------------------------------------

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgba(hex: string, a: number): string {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
export const darken = (hex: string, t: number) => mix(hex, '#000000', t);

const key = (v: unknown) => (v === null || v === undefined || v === '' ? NO_VALUE : String(v));
const fmt = (v: number) => v.toLocaleString('en-IE', { maximumFractionDigits: 2 });

// ---- attribute catalogue & classification -----------------------------------------------------

export function describeAttributes(props: Record<string, unknown>[]): AttributeInfo[] {
  const info = new Map<string, { numeric: boolean; values: Set<unknown>; nonNull: number }>();
  for (const p of props) {
    for (const [k, v] of Object.entries(p)) {
      if (INTERNAL_PROPS.has(k) || (v !== null && typeof v === 'object')) continue;
      let a = info.get(k);
      if (!a) info.set(k, (a = { numeric: true, values: new Set(), nonNull: 0 }));
      if (v === null || v === undefined || v === '') continue;
      a.nonNull++;
      if (typeof v !== 'number') a.numeric = false;
      if (a.values.size <= 200) a.values.add(v);
    }
  }
  const pri: Record<string, number> = { relationship: 0, intersectArea: 1 };
  return [...info.entries()]
    .filter(([, a]) => a.nonNull > 0)
    .map(([name, a]) => ({ name, numeric: a.numeric, distinct: a.values.size }))
    .sort((x, y) => (pri[x.name] ?? 9) - (pri[y.name] ?? 9) || x.name.localeCompare(y.name));
}

/** Numbers with many distinct values get graduated classes; everything else is categorical. */
export function classify(values: unknown[], info: AttributeInfo | undefined, baseColor: string): Classes {
  if (!info) return null;
  if (info.numeric && info.distinct > MAX_CATEGORIES + 1) {
    const nums = values.filter((v): v is number => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
    const breaks: number[] = [];
    for (let i = 1; i <= GRAD_CLASSES; i++) {
      const v = nums[Math.min(nums.length - 1, Math.ceil((i / GRAD_CLASSES) * nums.length) - 1)];
      if (!breaks.length || v > breaks[breaks.length - 1]) breaks.push(v);
    }
    const end = darken(baseColor, 0.15);
    const colors = breaks.map((_, i) => mix('#F4F1E6', end, breaks.length === 1 ? 1 : 0.15 + (0.85 * i) / (breaks.length - 1)));
    const counts = breaks.map(() => 0);
    let nulls = 0;
    for (const v of values) {
      if (typeof v !== 'number') nulls++;
      else counts[Math.max(0, breaks.findIndex((b) => v <= b))]++;
    }
    const items = breaks.map((b, i) => ({ label: `${fmt(i ? breaks[i - 1] : nums[0])} – ${fmt(b)}`, color: colors[i], count: counts[i] }));
    if (nulls) items.push({ label: NO_VALUE, color: OTHER_COLOR, count: nulls });
    return { type: 'graduated', breaks, colors, items };
  }
  const counts = new Map<string, number>();
  for (const v of values) counts.set(key(v), (counts.get(key(v)) ?? 0) + 1);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const lookup = new Map<string, string>();
  const items = sorted.slice(0, MAX_CATEGORIES).map(([label, count], i) => {
    const color = label === NO_VALUE ? OTHER_COLOR : CAT_PALETTE[i % CAT_PALETTE.length];
    lookup.set(label, color);
    return { label, color, count };
  });
  const rest = sorted.slice(MAX_CATEGORIES).reduce((n, e) => n + e[1], 0);
  if (rest) items.push({ label: `Other (${sorted.length - MAX_CATEGORIES} values)`, color: OTHER_COLOR, count: rest });
  return { type: 'category', lookup, items };
}

export function colorFor(style: LayerStyleState, classes: Classes, f: FeatureLike): string {
  if (!classes || !style.attribute) return style.color;
  const v = f.get(style.attribute);
  if (classes.type === 'category') return classes.lookup.get(key(v)) ?? OTHER_COLOR;
  if (typeof v !== 'number') return OTHER_COLOR;
  const i = classes.breaks.findIndex((b) => v <= b);
  return classes.colors[i < 0 ? classes.colors.length - 1 : i];
}

/** One Style per colour/opacity/width, cached: thousands of features share a handful of styles. */
export function makeStyle(cache: Map<string, Style>, color: string, s: LayerStyleState, kind: GeomKind): Style {
  const k = `${color}|${s.opacity}|${s.strokeWidth}`;
  let style = cache.get(k);
  if (!style) {
    const edge = new Stroke({ color: darken(color, 0.25), width: s.strokeWidth });
    style = new Style({
      fill: new Fill({ color: rgba(color, s.opacity) }),
      stroke: kind === 'line' ? new Stroke({ color, width: s.strokeWidth + 1.5 }) : edge,
      image: new CircleStyle({ radius: 4 + s.strokeWidth * 1.5, fill: new Fill({ color: rgba(color, Math.max(s.opacity, 0.7)) }), stroke: edge }),
    });
    cache.set(k, style);
  }
  return style;
}

export const INPUT_STYLE = [
  new Style({ stroke: new Stroke({ color: 'rgba(255,255,255,0.9)', width: 6 }) }),
  new Style({
    stroke: new Stroke({ color: '#B86E12', width: 3, lineDash: [10, 6] }),
    image: new CircleStyle({ radius: 7, stroke: new Stroke({ color: '#B86E12', width: 3 }) }),
  }),
];

export const HIGHLIGHT_STYLE = new Style({
  stroke: new Stroke({ color: '#101a15', width: 3 }),
  image: new CircleStyle({ radius: 9, stroke: new Stroke({ color: '#101a15', width: 3 }) }),
});
