import { Injectable, inject } from '@angular/core';
import { Observable, map, of } from 'rxjs';
import { ExecutionResult, Interaction, QueryResult } from '../models/execution.model';
import {
  GeoJsonFeature,
  GeoJsonGeometry,
  InteractionFeatureProperties,
  MapEmptyCheck,
  MapGeometryMode,
  MapLayer,
  MapLayerStyle,
  ResultMap,
} from '../models/result-map.model';
import { ExecutionService } from './execution.service';

/**
 * Result map: a stored result as map layers (input geometry + one layer per dataset).
 *
 * Mock implementation. When the backend is live, replace `getMap` with:
 *
 *   return this.http.get<ResultMap>(`/api/v1/results/${encodeURIComponent(reference)}/map`,
 *     { params: { geometry: mode } });
 *
 * The mock builds the payload from the stored result exactly as the backend does (group by dataset
 * table, one feature per datasetGeometryId, interaction fields + layerAttributes as properties),
 * but the geometries are SYNTHETIC: the real ones come from the dataset tables via Oracle Spatial.
 */
@Injectable({ providedIn: 'root' })
export class ResultMapService {
  private readonly executions = inject(ExecutionService);

  getMap(reference: string, mode: MapGeometryMode = 'feature'): Observable<ResultMap | null> {
    return this.executions.getResult(reference).pipe(map((r) => (r ? buildMockMap(r, mode) : null)));
  }
}

// ---- mock payload --------------------------------------------------------------------------------

/** Example dataset styles, as DATASET.MAP_STYLE_JSON would provide them. */
const MOCK_STYLES: Record<string, MapLayerStyle> = {
  'THIRD_PARTY_DATASETS.TDTP_HLGH_NATIONAL_PLANING_APP': { attribute: 'DECISION' },
  'THIRD_PARTY_DATASETS.TDTP_BORD_PLEANALA_CASES': { color: '#7f3c8d' },
};

const CENTRE: [number, number] = [-8.98, 51.62]; // West Cork
const INPUT_RADIUS_M = 6800; // ≈ 14,500 ha, the area the sample's boundary check reports

function buildMockMap(r: ExecutionResult, mode: MapGeometryMode): ResultMap {
  const geo = new MockGeometry(hash(r.clientReference));
  const inputRing = geo.blob(0, 0, INPUT_RADIUS_M, 36, 0.16);
  const byTable = new Map<string, MapLayer>();
  const empty: MapEmptyCheck[] = [];

  for (const q of r.data) {
    const ds = q.spatialQuery.datasetDetails;
    const name = cleanName(q);
    if (q.status !== 'SUCCESS' || !q.interactions.length) {
      empty.push({ spatialQueryId: q.spatialQuery.id, name, datasetName: ds.name, status: q.status });
      continue;
    }
    let layer = byTable.get(ds.table);
    if (!layer) {
      layer = {
        id: ds.table,
        name: ds.name,
        datasetTable: ds.table,
        datasetCategory: ds.category,
        checks: [],
        featureCount: 0,
        featuresWithoutGeometry: 0,
        totalIntersectionArea: null,
        style: MOCK_STYLES[ds.table] ?? null,
        features: { type: 'FeatureCollection', features: [] },
      };
      byTable.set(ds.table, layer);
    }
    layer.checks.push({
      spatialQueryId: q.spatialQuery.id,
      name,
      operator: q.spatialQuery.operator,
      relationship: q.spatialQuery.relationship,
      distance: q.spatialQuery.distance,
      status: q.status,
      interactionCount: q.interactions.length,
    });
    if (q.spatialQuery.intersectArea) layer.totalIntersectionArea = (layer.totalIntersectionArea ?? 0) + q.totalIntersectionArea;

    const seen = new Map(layer.features.features.map((f) => [f.properties.datasetGeometryId, f]));
    const pointLike = q.interactions.every((x) => !x.intersectArea);
    for (const x of q.interactions) {
      const existing = seen.get(x.datasetGeometryId);
      if (existing) {
        existing.properties.spatialQueries.push({ id: q.spatialQuery.id, name });
        continue;
      }
      const f: GeoJsonFeature<InteractionFeatureProperties> = {
        type: 'Feature',
        id: `${ds.table}.${x.datasetGeometryId}`,
        geometry: geo.forInteraction(x, pointLike, mode),
        properties: {
          ...x.layerAttributes,
          spatialQueries: [{ id: q.spatialQuery.id, name }],
          relationship: x.relationship,
          intersectArea: x.intersectArea,
          inputGeometryId: x.inputGeometryId,
          datasetGeometryId: x.datasetGeometryId,
        },
      };
      layer.features.features.push(f);
      seen.set(x.datasetGeometryId, f);
    }
    layer.featureCount = layer.features.features.length;
  }

  return {
    referenceNumber: r.clientReference,
    jobName: r.jobName,
    executedAt: r.runDate,
    crs: 'EPSG:4326',
    geometryMode: mode,
    input: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', id: r.inputSDOGeomIds, geometry: { type: 'Polygon', coordinates: [inputRing] }, properties: { inputGeometryId: r.inputSDOGeomIds, sourceSrid: 2157 } }],
    },
    layers: [...byTable.values()],
    checksWithoutInteractions: empty,
    warnings: ['Demo geometry: the shapes are generated. Attributes, relationships and areas are from the stored result.'],
  };
}

function cleanName(q: QueryResult): string {
  const n = q.spatialQuery.name;
  const half = n.length / 2;
  return Number.isInteger(half) && n.slice(0, half) === n.slice(half) ? n.slice(0, half) : n;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Deterministic synthetic shapes placed to agree with each interaction's relationship. */
class MockGeometry {
  private a: number;
  private readonly kx = 1 / (111320 * Math.cos((CENTRE[1] * Math.PI) / 180));
  private readonly ky = 1 / 110540;

  constructor(seed: number) {
    this.a = seed;
  }

  private rand(): number {
    this.a = (this.a + 0x6d2b79f5) | 0;
    let t = Math.imul(this.a ^ (this.a >>> 15), 1 | this.a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private ll(x: number, y: number): [number, number] {
    return [+(CENTRE[0] + x * this.kx).toFixed(6), +(CENTRE[1] + y * this.ky).toFixed(6)];
  }

  blob(cx: number, cy: number, r: number, n = 10, jitter = 0.3): [number, number][] {
    const ring: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n;
      const rr = r * (1 + (this.rand() * 2 - 1) * jitter);
      ring.push(this.ll(cx + rr * Math.cos(a), cy + rr * Math.sin(a) * 0.8));
    }
    ring.push(ring[0]);
    return ring;
  }

  forInteraction(x: Interaction, pointLike: boolean, mode: MapGeometryMode): GeoJsonGeometry {
    const ang = this.rand() * 2 * Math.PI;
    if (x.relationship === 'CONTAINS' || x.relationship === 'COVERS') {
      // The dataset feature encloses the input; in intersection mode it is clipped to (roughly) the input.
      const r = mode === 'intersection' ? INPUT_RADIUS_M * 0.98 : INPUT_RADIUS_M * 3.2;
      return { type: 'Polygon', coordinates: [this.blob(INPUT_RADIUS_M * 0.4, -INPUT_RADIUS_M * 0.2, r, 24, 0.12)] };
    }
    const overlap = x.relationship.startsWith('OVERLAP');
    const d = overlap ? INPUT_RADIUS_M * 0.92 : INPUT_RADIUS_M * 0.75 * Math.sqrt(this.rand());
    const cx = d * Math.cos(ang);
    const cy = d * Math.sin(ang) * 0.8;
    if (pointLike) return { type: 'Point', coordinates: this.ll(cx, cy) };
    // Size from the reported intersect area (ha), so bigger interactions look bigger.
    const r = Math.min(900, Math.max(35, Math.sqrt(((x.intersectArea || 0.2) * 10000) / Math.PI)));
    return { type: 'Polygon', coordinates: [this.blob(cx, cy, overlap && mode === 'feature' ? r * 1.6 : r, 8, 0.3)] };
  }
}
