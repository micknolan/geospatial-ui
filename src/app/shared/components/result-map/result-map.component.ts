import { DecimalPipe } from '@angular/common';
import { Component, DestroyRef, ElementRef, afterNextRender, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import Feature, { type FeatureLike } from 'ol/Feature';
import OlMap from 'ol/Map';
import Overlay from 'ol/Overlay';
import View from 'ol/View';
import { defaults as defaultControls } from 'ol/control/defaults';
import ScaleLine from 'ol/control/ScaleLine';
import { buffer, createEmpty, extend, getArea, getHeight, getWidth, isEmpty, type Extent } from 'ol/extent';
import GeoJSON from 'ol/format/GeoJSON';
import TileLayer from 'ol/layer/Tile';
import VectorLayer from 'ol/layer/Vector';
import VectorImageLayer from 'ol/layer/VectorImage';
import { fromLonLat } from 'ol/proj';
import OSM from 'ol/source/OSM';
import VectorSource from 'ol/source/Vector';
import type { Style } from 'ol/style';
import { combineLatest, of, switchMap } from 'rxjs';
import { categoryColor } from '../../../core/models/category';
import { MapGeometryMode, MapLayer, ResultMap } from '../../../core/models/result-map.model';
import { ResultMapService } from '../../../core/services/result-map.service';
import {
  AttributeInfo,
  Classes,
  GeomKind,
  HIGHLIGHT_STYLE,
  INPUT_STYLE,
  INTERNAL_PROPS,
  LAYER_PALETTE,
  LayerStyleState,
  classify,
  colorFor,
  darken,
  describeAttributes,
  makeStyle,
  rgba,
} from './map-style';

type Basemap = 'osm' | 'none';
type VLayer = VectorLayer<VectorSource> | VectorImageLayer<VectorSource>;

/** Panel + map state for one dataset layer. OpenLayers objects live here, outside signals. */
interface LayerView {
  def: MapLayer;
  source: VectorSource;
  layer: VLayer;
  kind: GeomKind;
  meanArea: number;
  attributes: AttributeInfo[];
  style: LayerStyleState;
  classes: Classes;
  cache: Map<string, Style>;
  visible: boolean;
  open: boolean;
}

interface PopupRow {
  key: string;
  value: string;
  link: boolean;
  highlight: boolean;
}

/** A feature under the cursor plus the layer it was drawn on. */
interface Hit {
  feature: Feature;
  view: LayerView;
}

const FIT = { padding: [24, 24, 24, 24], maxZoom: 17, duration: 250 };
const IMAGE_LAYER_THRESHOLD = 1500;

/**
 * Result map
 *
 * Draws GET /api/v1/results/{reference}/map with OpenLayers: the input geometry as a dashed outline
 * and one layer per dataset with interactions. Each layer can be restyled at runtime (single colour or
 * by any attribute, colour, opacity, stroke). Defaults come from the dataset's MAP_STYLE_JSON
 * (layer.style), then an automatic palette that skips colours already configured.
 *
 * Layer order: points, then lines, then polygons with the largest features lowest. Layers over
 * 1,500 features use VectorImage, which keeps panning smooth.
 */
@Component({
  selector: 'app-result-map',
  imports: [DecimalPipe],
  templateUrl: './result-map.component.html',
  styleUrl: './result-map.component.scss',
})
export class ResultMapComponent {
  private readonly service = inject(ResultMapService);
  private readonly destroyRef = inject(DestroyRef);

  readonly reference = input.required<string>();
  /** Area unit of intersectArea in the result. */
  readonly areaUnit = input('ha');

  readonly mode = signal<MapGeometryMode>('feature');
  readonly basemap = signal<Basemap>('osm');
  readonly showInput = signal(true);

  /** undefined = loading, null = not found. */
  readonly data = toSignal(
    combineLatest([toObservable(this.reference), toObservable(this.mode)]).pipe(
      switchMap(([ref, mode]) => (ref ? this.service.getMap(ref, mode) : of(null))),
    ),
  );

  readonly layers = signal<LayerView[]>([]);
  readonly popup = signal<{ title: string; color: string; rows: PopupRow[]; index: number; total: number } | null>(null);

  readonly totalFeatures = computed(() => this.layers().reduce((n, l) => n + l.def.featureCount, 0));
  readonly anyVisible = computed(() => this.layers().some((l) => l.visible));

  private readonly mapEl = viewChild.required<ElementRef<HTMLElement>>('mapHost');
  private readonly popupEl = viewChild.required<ElementRef<HTMLElement>>('popupHost');

  private map?: OlMap;
  private overlay?: Overlay;
  private readonly basemapLayer = new TileLayer({ zIndex: 0 });
  private readonly highlight = new VectorLayer({ source: new VectorSource(), zIndex: 20000, style: HIGHLIGHT_STYLE });
  private inputLayer?: VectorLayer<VectorSource>;
  private readonly format = new GeoJSON({ dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' });
  private readonly mapReady = signal(false);
  private hits: Hit[] = [];
  private hitIndex = 0;
  private fittedReference: string | null = null;

  readonly categoryColor = categoryColor;
  readonly rgba = rgba;

  constructor() {
    afterNextRender(() => this.createMap());
    this.destroyRef.onDestroy(() => this.map?.setTarget(undefined));

    effect(() => {
      const d = this.data();
      if (this.mapReady() && d) untracked(() => this.render(d));
    });
    effect(() => this.basemapLayer.setSource(this.basemap() === 'osm' ? new OSM() : null));
    effect(() => this.inputLayer?.setVisible(this.showInput()));
  }

  // ---- public actions (template) ---------------------------------------------------------------

  zoomToInput(): boolean {
    const ext = this.inputLayer?.getSource()?.getExtent();
    if (!ext || isEmpty(ext)) return false;
    this.map?.getView().fit(buffer(ext, Math.max(getWidth(ext), getHeight(ext)) * 0.15), FIT);
    return true;
  }

  zoomToAll(): void {
    const ext = createEmpty();
    this.layers().forEach((l) => l.visible && extend(ext, l.source.getExtent() ?? createEmpty()));
    const input = this.inputLayer?.getSource()?.getExtent();
    if (input) extend(ext, input);
    this.fit(ext);
  }

  zoomToLayer(l: LayerView): void {
    const ext = l.source.getExtent();
    if (ext) this.fit(ext);
  }

  toggleAll(): void {
    const show = !this.anyVisible();
    this.layers().forEach((l) => this.setVisible(l, show));
  }

  setVisible(l: LayerView, visible: boolean): void {
    l.visible = visible;
    l.layer.setVisible(visible);
    this.refreshPanel();
  }

  toggleOpen(l: LayerView): void {
    l.open = !l.open;
    this.refreshPanel();
  }

  /** Restyle a layer. Classes are rebuilt only when the attribute or base colour changes. */
  setStyle(l: LayerView, patch: Partial<LayerStyleState>): void {
    const reclassify = 'attribute' in patch || 'color' in patch;
    Object.assign(l.style, patch);
    if (reclassify) l.classes = this.classesFor(l);
    l.cache.clear();
    l.layer.changed();
    this.refreshPanel();
  }

  attributeLabel(a: AttributeInfo): string {
    const name = a.name === 'intersectArea' ? 'Intersect area' : a.name === 'relationship' ? 'Relationship' : a.name;
    return `${name} (${a.numeric ? 'number' : a.distinct + (a.distinct > 200 ? '+' : '') + ' values'})`;
  }

  /** Swatch for the layer row: the layer colour, or the first legend colours when styled by attribute. */
  swatch(l: LayerView): Record<string, string> {
    if (!l.classes) return { background: rgba(l.style.color, Math.max(l.style.opacity, 0.35)), 'border-color': l.style.color };
    const items = l.classes.items.slice(0, 3);
    const stops = items.map((it, i) => `${it.color} ${(i * 100) / items.length}% ${((i + 1) * 100) / items.length}%`).join(',');
    return { background: `linear-gradient(135deg,${stops})`, 'border-color': darken(items[0].color, 0.25) };
  }

  downloadLayer(l: LayerView): void {
    const url = URL.createObjectURL(new Blob([JSON.stringify(l.def.features)], { type: 'application/geo+json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${this.reference()}-${l.def.datasetTable}.geojson`;
    a.click();
    URL.revokeObjectURL(url);
  }

  stepPopup(delta: number): void {
    if (!this.hits.length) return;
    this.hitIndex = (this.hitIndex + delta + this.hits.length) % this.hits.length;
    this.showPopup(this.overlay?.getPosition());
  }

  closePopup(): void {
    this.overlay?.setPosition(undefined);
    this.popup.set(null);
    this.setHighlight(null);
  }

  // ---- map set-up ------------------------------------------------------------------------------

  private createMap(): void {
    this.overlay = new Overlay({
      element: this.popupEl().nativeElement,
      positioning: 'bottom-center',
      offset: [0, -14],
      stopEvent: true,
      // No autoPan: the content renders after the click, so we pan in showPopup once it has.
    });
    this.map = new OlMap({
      target: this.mapEl().nativeElement,
      layers: [this.basemapLayer, this.highlight],
      overlays: [this.overlay],
      view: new View({ center: fromLonLat([-8, 53.4]), zoom: 7 }),
      controls: defaultControls({ attributionOptions: { collapsible: true } }).extend([new ScaleLine({ units: 'metric' })]),
    });

    let pending = false;
    this.map.on('pointermove', (e) => {
      if (e.dragging || pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        const hit = this.hitsAt(e.pixel)[0];
        this.mapEl().nativeElement.style.cursor = hit ? 'pointer' : '';
        if (!this.popup()) this.setHighlight(hit?.feature ?? null);
      });
    });
    this.map.on('singleclick', (e) => {
      this.hits = this.hitsAt(e.pixel);
      this.hitIndex = 0;
      if (this.hits.length) this.showPopup(e.coordinate);
      else this.closePopup();
    });
    this.mapReady.set(true);
  }

  private render(d: ResultMap): void {
    const map = this.map!;
    this.closePopup();
    this.layers().forEach((l) => map.removeLayer(l.layer));
    if (this.inputLayer) map.removeLayer(this.inputLayer);
    this.inputLayer = undefined;

    if (d.input?.features.length) {
      this.inputLayer = new VectorLayer({
        source: new VectorSource({ features: this.format.readFeatures(d.input) }),
        style: INPUT_STYLE,
        zIndex: 10000,
        visible: this.showInput(),
      });
      map.addLayer(this.inputLayer);
    }

    // Layers whose features cover most of the input (e.g. a boundary that contains it) are context: faint fill by default.
    const inputExtent = this.inputLayer?.getSource()?.getExtent();
    const inputArea = inputExtent && !isEmpty(inputExtent) ? getArea(inputExtent) : 0;

    // Auto colours skip any colour a dataset already has configured.
    const taken = new Set(d.layers.map((l) => (l.style?.color ?? '').toUpperCase()));
    const palette = LAYER_PALETTE.filter((c) => !taken.has(c.toUpperCase()));
    let next = 0;

    const views = d.layers.map((def) => {
      const features = this.format.readFeatures(def.features) as Feature[];
      const source = new VectorSource({ features });
      const { kind, meanArea } = geometryKind(features);
      const view: LayerView = {
        def,
        source,
        kind,
        meanArea,
        attributes: describeAttributes(features.slice(0, 2000).map((f) => f.getProperties())),
        style: {
          color: def.style?.color ?? palette[next++ % palette.length],
          opacity: def.style?.opacity ?? (inputArea && meanArea >= inputArea * 0.8 ? 0.08 : 0.45),
          strokeWidth: def.style?.strokeWidth ?? 1.5,
          attribute: def.style?.attribute ?? null,
        },
        classes: null,
        cache: new Map(),
        visible: true,
        open: false,
        layer: null!,
      };
      view.classes = this.classesFor(view);
      const options = {
        source,
        properties: { resultLayer: def.id },
        style: (f: FeatureLike) => makeStyle(view.cache, colorFor(view.style, view.classes, f), view.style, view.kind),
      };
      view.layer = features.length > IMAGE_LAYER_THRESHOLD ? new VectorImageLayer(options) : new VectorLayer(options);
      return view;
    });

    // Points on top, then lines, then polygons with the largest features lowest.
    const rank = (v: LayerView) => (v.kind === 'point' ? 800 : v.kind === 'line' ? 500 : 100);
    const polys = views.filter((v) => v.kind === 'polygon').sort((a, b) => b.meanArea - a.meanArea);
    views.forEach((v) => v.layer.setZIndex(rank(v) + (v.kind === 'polygon' ? polys.indexOf(v) : 0)));
    views.forEach((v) => map.addLayer(v.layer));

    this.layers.set(views.sort((a, b) => (b.layer.getZIndex() ?? 0) - (a.layer.getZIndex() ?? 0)));

    // Fit once per result; switching geometry mode keeps the user's view.
    if (this.fittedReference !== d.referenceNumber) {
      this.fittedReference = d.referenceNumber;
      if (!this.zoomToInput()) this.zoomToAll();
    }
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private classesFor(l: LayerView): Classes {
    const attr = l.style.attribute;
    if (!attr) return null;
    const values = l.source.getFeatures().map((f) => f.get(attr));
    return classify(values, l.attributes.find((a) => a.name === attr), l.style.color);
  }

  private hitsAt(pixel: number[]): Hit[] {
    const out: Hit[] = [];
    const byId = new Map(this.layers().map((l) => [l.def.id, l]));
    this.map?.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        const view = layer && byId.get(layer.get('resultLayer'));
        if (view) out.push({ feature: feature as Feature, view });
      },
      { hitTolerance: 4 },
    );
    return out.sort((a, b) => (b.view.layer.getZIndex() ?? 0) - (a.view.layer.getZIndex() ?? 0));
  }

  private showPopup(coordinate: number[] | undefined): void {
    const hit = this.hits[this.hitIndex];
    if (!hit || !coordinate) return;
    const p = hit.feature.getProperties();
    const queries = (p['spatialQueries'] as { name: string }[] | undefined) ?? [];
    const area = p['intersectArea'] as number | null;
    const rows: PopupRow[] = [
      { key: 'Check', value: queries.map((q) => q.name).join(', ') || '—', link: false, highlight: false },
      { key: 'Relationship', value: String(p['relationship'] ?? '—'), link: false, highlight: hit.view.style.attribute === 'relationship' },
      {
        key: 'Intersect area',
        value: area == null ? '—' : `${area.toLocaleString('en-IE', { maximumFractionDigits: 4 })} ${this.areaUnit()}`,
        link: false,
        highlight: hit.view.style.attribute === 'intersectArea',
      },
      { key: 'Geom ID', value: String(p['datasetGeometryId'] ?? '—'), link: false, highlight: false },
    ];
    for (const [k, v] of Object.entries(p)) {
      if (INTERNAL_PROPS.has(k) || k === 'relationship' || k === 'intersectArea') continue;
      if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) continue;
      const value = typeof v === 'object' ? JSON.stringify(v) : String(v);
      rows.push({ key: k, value, link: /^https?:\/\//i.test(value), highlight: k === hit.view.style.attribute });
    }
    this.popup.set({
      title: hit.view.def.name,
      color: colorFor(hit.view.style, hit.view.classes, hit.feature),
      rows,
      index: this.hitIndex,
      total: this.hits.length,
    });
    this.setHighlight(hit.feature);
    this.overlay?.setPosition(coordinate);
    // Pan once Angular has rendered the popup content, so OpenLayers measures its real size.
    requestAnimationFrame(() => this.overlay?.panIntoView({ animation: { duration: 200 }, margin: 16 }));
  }

  private setHighlight(feature: Feature | null): void {
    const source = this.highlight.getSource()!;
    source.clear();
    const geometry = feature?.getGeometry();
    if (geometry) source.addFeature(new Feature(geometry));
  }

  private fit(ext: Extent): void {
    if (!isEmpty(ext)) this.map?.getView().fit(ext, FIT);
  }

  /** LayerView objects are mutable (they hold OpenLayers objects); re-emit so the panel re-renders. */
  private refreshPanel(): void {
    this.layers.set([...this.layers()]);
  }
}

function geometryKind(features: Feature[]): { kind: GeomKind; meanArea: number } {
  const counts: Record<GeomKind, number> = { point: 0, line: 0, polygon: 0 };
  let area = 0;
  for (const f of features) {
    const g = f.getGeometry();
    if (!g) continue;
    const t = g.getType();
    if (t.includes('Point')) counts.point++;
    else if (t.includes('LineString')) counts.line++;
    else {
      counts.polygon++;
      area += getArea(g.getExtent());
    }
  }
  const kind = (Object.keys(counts) as GeomKind[]).reduce((a, b) => (counts[b] > counts[a] ? b : a));
  return { kind, meanArea: counts.polygon ? area / counts.polygon : 0 };
}
