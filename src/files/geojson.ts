// The `geojson` kind: UTF-8 JSON whose root is a FeatureCollection, a Feature or a geometry (RFC 7946), with
// longitude/latitude positions inside ±180 and ±90 (WGS84) and no `crs` member, 5 MB by default. No new dependency:
// the walk below is the whole check. It also counts the features (a fact of the release record).
import type { ByteReader } from './byte-reader.js';
import { dataFormat, deliveryOf } from './formats.js';
import type { FileCheck, FileKind } from './kinds.js';
import { GEOJSON_CEILING_BYTES, GEOJSON_MAX_BYTES } from './limits.js';

const GEOMETRY_DEPTH: Readonly<Record<string, number>> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

const COORDINATES_FIX = 'Coordinates are longitude, latitude (WGS84).';
const CRS_FIX =
  'Export the file in WGS84 longitude/latitude without a "crs" member (for example `ogr2ogr -t_srs EPSG:4326`).';
const SHAPE_FIX = 'Export the file again as GeoJSON (RFC 7946); a FeatureCollection is the usual form.';
const RING_FIX = 'Close every polygon ring: its last position repeats the first (export the file again).';
/** GeometryCollections inside GeometryCollections (RFC 7946 §3.1.8 advises against nesting at all). */
const MAX_COLLECTION_NESTING = 8;

/** A problem inside the document: where it is (`feature 3 of 45`, or empty for the root) and what is wrong. */
class Invalid extends Error {
  constructor(
    readonly reason: string,
    readonly fix: string,
  ) {
    super(reason);
  }
}

type Json = unknown;

const isObject = (value: Json): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Checks GeoJSON bytes; `label` names the file in the message. */
export function checkGeoJson(bytes: Uint8Array, label: string): FileCheck {
  const invalid = (reason: string, fix: string): FileCheck => ({
    ok: false,
    code: 'CONTENT_DATA_INVALID',
    message: `${label} is not valid GeoJSON: ${reason}.`,
    fix,
  });
  const text = decodeUtf8(bytes);
  if (text === null) return invalid('it is not UTF-8 text', 'Save the file as UTF-8.');
  if (text.startsWith('﻿'))
    return invalid('it starts with a byte order mark', 'Save the file as UTF-8 without a byte order mark.');
  let document: Json;
  try {
    document = JSON.parse(text);
  } catch {
    return invalid('it is not valid JSON', 'Check that the file is complete; export it again if it was cut off.');
  }
  try {
    return { ok: true, features: checkRoot(document) };
  } catch (error) {
    if (error instanceof Invalid) return invalid(error.reason, error.fix);
    throw error;
  }
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// The number of features of the document.
function checkRoot(document: Json): number {
  if (!isObject(document)) throw new Invalid('the file is not a JSON object', SHAPE_FIX);
  refuseCrs(document, 'the file');
  if (document.type === 'FeatureCollection') return checkCollection(document);
  if (document.type === 'Feature') {
    checkFeature(document, 'the feature');
    return 1;
  }
  checkGeometry(document, 'the geometry');
  return 1;
}

function refuseCrs(object: Record<string, Json>, where: string): void {
  if (Object.hasOwn(object, 'crs')) throw new Invalid(`${where} has a "crs" member`, CRS_FIX);
}

function checkCollection(collection: Record<string, Json>): number {
  const features = collection.features;
  if (!Array.isArray(features)) throw new Invalid('the FeatureCollection has no "features" list', SHAPE_FIX);
  features.forEach((feature, index) => checkFeature(feature, `feature ${index + 1} of ${features.length}`));
  return features.length;
}

function checkFeature(feature: Json, where: string): void {
  if (!isObject(feature) || feature.type !== 'Feature') throw new Invalid(`${where} is not a Feature`, SHAPE_FIX);
  refuseCrs(feature, where);
  if (!Object.hasOwn(feature, 'geometry')) throw new Invalid(`${where} has no "geometry" member`, SHAPE_FIX);
  const properties = feature.properties;
  if (properties !== undefined && properties !== null && !isObject(properties)) {
    throw new Invalid(`${where} has "properties" that are not an object`, SHAPE_FIX);
  }
  if (feature.geometry !== null) checkGeometry(feature.geometry, where);
}

// `nesting`: how many GeometryCollections wrap this geometry (bounded, so a deep file is refused, not a crash).
function checkGeometry(geometry: Json, where: string, nesting = 0): void {
  if (!isObject(geometry)) throw new Invalid(`${where} has a geometry that is not an object`, SHAPE_FIX);
  refuseCrs(geometry, where);
  const type = geometry.type;
  if (type === 'GeometryCollection') return checkGeometryCollection(geometry, where, nesting);
  const depth = typeof type === 'string' && Object.hasOwn(GEOMETRY_DEPTH, type) ? GEOMETRY_DEPTH[type] : undefined;
  if (depth === undefined) throw new Invalid(`${where} has an unknown geometry type ${shownType(type)}`, SHAPE_FIX);
  checkCoordinates(geometry.coordinates, depth, where);
  checkShape(type as string, geometry.coordinates as Json[], where);
}

// A type as a message shows it: a short quoted string, never the value of something else (it may be huge or deep).
function shownType(type: Json): string {
  if (typeof type !== 'string') return `that is not a string (${Array.isArray(type) ? 'a list' : typeof type})`;
  return JSON.stringify(type.length > 40 ? `${type.slice(0, 40)}…` : type);
}

function checkGeometryCollection(collection: Record<string, Json>, where: string, nesting: number): void {
  if (nesting >= MAX_COLLECTION_NESTING) {
    throw new Invalid(`${where} nests GeometryCollections more than ${MAX_COLLECTION_NESTING} deep`, SHAPE_FIX);
  }
  const geometries = collection.geometries;
  if (!Array.isArray(geometries)) {
    throw new Invalid(`${where} has a GeometryCollection without "geometries"`, SHAPE_FIX);
  }
  for (const geometry of geometries) checkGeometry(geometry, where, nesting + 1);
}

// RFC 7946 §3.1: a line has at least two positions; a polygon ring at least four, the last equal to the first.
function checkShape(type: string, coordinates: Json[], where: string): void {
  if (type === 'LineString') checkLine(coordinates, where);
  if (type === 'MultiLineString') coordinates.forEach((line) => checkLine(line as Json[], where));
  if (type === 'Polygon') checkPolygon(coordinates, where);
  if (type === 'MultiPolygon') coordinates.forEach((polygon) => checkPolygon(polygon as Json[], where));
}

function checkLine(line: Json[], where: string): void {
  if (line.length < 2) throw new Invalid(`${where} has a line with fewer than two positions`, SHAPE_FIX);
}

function checkPolygon(rings: Json[], where: string): void {
  for (const ring of rings as number[][][]) {
    if (ring.length < 4) throw new Invalid(`${where} has a polygon ring with fewer than four positions`, RING_FIX);
    const first = ring[0] ?? [];
    const last = ring[ring.length - 1] ?? [];
    const closed = first.length === last.length && first.every((value, index) => value === last[index]);
    if (!closed) throw new Invalid(`${where} has a polygon ring that is not closed`, RING_FIX);
  }
}

// `depth`: how many list levels wrap the positions (0: the value is one position).
function checkCoordinates(value: Json, depth: number, where: string): void {
  if (!Array.isArray(value)) throw new Invalid(`${where} has coordinates that are not a list`, SHAPE_FIX);
  if (depth === 0) return checkPosition(value, where);
  for (const inner of value) checkCoordinates(inner, depth - 1, where);
}

function checkPosition(position: Json[], where: string): void {
  if (position.length < 2 || !position.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Invalid(`${where} has a position that is not [longitude, latitude]`, COORDINATES_FIX);
  }
  const [longitude, latitude] = position as number[];
  if (latitude < -90 || latitude > 90) throw new Invalid(`${where} has a latitude of ${latitude}`, COORDINATES_FIX);
  if (longitude < -180 || longitude > 180)
    throw new Invalid(`${where} has a longitude of ${longitude}`, COORDINATES_FIX);
}

// The whole document is parsed: a valid head says nothing of a broken tail.
const checkWhole = (read: ByteReader, label: string): FileCheck => checkGeoJson(read.read(0, read.size), label);

export const geojsonKind: FileKind = {
  id: 'geojson',
  formats: [dataFormat({ ext: '.geojson', validate: 'whole', check: checkWhole })],
  maxBytes: GEOJSON_MAX_BYTES,
  ceilingBytes: GEOJSON_CEILING_BYTES,
  availability: 'always',
  keyClass: 'media',
  delivery: deliveryOf('.geojson'),
  noun: 'a GeoJSON file',
  tooLargeFix: 'Simplify the shapes or split the file.',
};
