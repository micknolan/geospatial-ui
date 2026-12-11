// ---------------------------------------------------------------------------------------------
// Result map: GET /api/v1/results/{referenceNumber}/map
// The stored result drawn as map layers. All geometry is GeoJSON in EPSG:4326.
// ---------------------------------------------------------------------------------------------

import { LayerAttributeValue } from './execution.model';

export type MapGeometryMode = 'feature' | 'intersection';

export interface GeoJsonGeometry {
  type: string;
  coordinates: unknown;
}

/** Feature properties = the dataset's layerAttributes plus the interaction fields. */
export interface InteractionFeatureProperties {
  [attribute: string]: LayerAttributeValue | { id: number; name: string }[] | undefined;
  spatialQueries: { id: number; name: string }[];
  relationship: string;
  intersectArea: number | null;
  inputGeometryId: number;
  datasetGeometryId: number;
}

export interface GeoJsonFeature<P = Record<string, unknown>> {
  type: 'Feature';
  id?: string | number;
  geometry: GeoJsonGeometry | null;
  properties: P;
}

export interface GeoJsonFeatureCollection<P = Record<string, unknown>> {
  type: 'FeatureCollection';
  features: GeoJsonFeature<P>[];
}

/** Default style for a dataset, from DATASET.MAP_STYLE_JSON. Every field optional. */
export interface MapLayerStyle {
  color?: string;
  opacity?: number;
  strokeWidth?: number;
  /** Attribute to colour by; omitted = single colour. */
  attribute?: string | null;
}

export interface MapLayerCheck {
  spatialQueryId: number;
  name: string;
  operator: string;
  relationship: string | null;
  distance: number | null;
  status: string;
  interactionCount: number;
}

/** One layer per dataset that has interactions. */
export interface MapLayer {
  id: string;
  name: string;
  datasetTable: string;
  datasetCategory: string;
  checks: MapLayerCheck[];
  featureCount: number;
  /** Interactions that could not be drawn (feature deleted from the dataset since the run). */
  featuresWithoutGeometry: number;
  totalIntersectionArea: number | null;
  style: MapLayerStyle | null;
  features: GeoJsonFeatureCollection<InteractionFeatureProperties>;
}

export interface MapEmptyCheck {
  spatialQueryId: number;
  name: string;
  datasetName: string;
  status: string;
}

export interface ResultMap {
  referenceNumber: string;
  jobName: string | null;
  executedAt: string | null;
  crs: 'EPSG:4326';
  geometryMode: MapGeometryMode;
  /** Input geometries; null for results stored before INPUT_GEOMETRY_GEOJSON existed. */
  input: GeoJsonFeatureCollection<{ inputGeometryId: number | string; sourceSrid?: number }> | null;
  layers: MapLayer[];
  checksWithoutInteractions: MapEmptyCheck[];
  warnings?: string[];
}
