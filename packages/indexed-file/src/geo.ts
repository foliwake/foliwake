// Geo cells `geohash-bits/1` (spec §4.2): longitude and latitude bits interleaved, longitude first.
// Draft: the scheme is frozen only after the search rules are tested (design slice T7).
import { invalidInput } from './errors.js';

/** The cell of a point as a bigint of `bits` bits. Longitude 180 is written as −180; latitude 90 is the top row. */
export function geoCell(lat: number, lng: number, bits: number): bigint {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw invalidInput('a latitude outside [-90, 90]');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw invalidInput('a longitude outside [-180, 180]');
  const half = bits / 2;
  const cells = 2 ** half;
  // Both indices are clamped: the largest double below 180 (or 90) rounds up to the last edge.
  const x = Math.min(Math.floor((((lng === 180 ? -180 : lng) + 180) / 360) * cells), cells - 1);
  const y = Math.min(Math.floor(((lat + 90) / 180) * cells), cells - 1);
  return interleave(BigInt(x), BigInt(y), half);
}

function interleave(x: bigint, y: bigint, half: number): bigint {
  let cell = 0n;
  for (let i = half - 1; i >= 0; i -= 1) {
    cell = (cell << 1n) | ((x >> BigInt(i)) & 1n);
    cell = (cell << 1n) | ((y >> BigInt(i)) & 1n);
  }
  return cell;
}

/** The 8-byte key component: the cell number in the top `bits` bits, big-endian, the rest 0. */
export function geoKeyBytes(lat: number, lng: number, bits: number): Uint8Array {
  return uint64Bytes(geoCell(lat, lng, bits) << BigInt(64 - bits));
}

export function uint64Bytes(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let rest = value;
  for (let i = 7; i >= 0; i -= 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}
