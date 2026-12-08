import * as THREE from 'three';
import type { HollowPreviewCacheEntry } from './hollowingPreviewTypes';

export function buildGeometryVersionKey(geometry: THREE.BufferGeometry): string {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | null;
  const index = geometry.getIndex();

  return [
    geometry.uuid,
    position?.count ?? 0,
    position?.version ?? 0,
    index?.count ?? 0,
    index?.version ?? 0,
  ].join(':');
}

export function createGeometryFromPreviewPositions(positions: Float32Array): THREE.BufferGeometry {
  const copied = new Float32Array(positions.length);
  copied.set(positions);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(copied, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export const HOLLOW_PREVIEW_CACHE_MAX_ENTRIES = 6;
/** Above this many triangles a model gets no speculative preview warm-up. */
export const HOLLOW_PREVIEW_WARMUP_MAX_TRIANGLES = 1_000_000;
/** Above this the oldest results go; one result of a 4M-triangle preview is ~400 MB. */
export const HOLLOW_PREVIEW_CACHE_MAX_BYTES = 256 * 1024 * 1024;

/** Bytes the cached results hold: their arrays, which the preview geometries share. */
export function hollowPreviewCacheBytes(entries: Iterable<HollowPreviewCacheEntry>): number {
  let total = 0;
  for (const entry of entries) {
    for (const array of [
      entry.positions, entry.infillPositions, entry.removedVoxelCenters, entry.removedVoxelIndices,
      entry.blockedVoxelCenters, entry.blockedVoxelIndices,
    ]) {
      total += array?.byteLength ?? 0;
    }
  }
  return total;
}

export function disposeHollowPreviewCacheEntry(entry: HollowPreviewCacheEntry): void {
  entry.previewGeometry?.dispose();
  entry.infillGeometry?.dispose();
}

export function isHollowPreviewGeometryCacheOwned(
  geometry: THREE.BufferGeometry | null,
  entries: Iterable<HollowPreviewCacheEntry>,
): boolean {
  if (!geometry) return false;
  for (const entry of entries) {
    if (entry.previewGeometry === geometry || entry.infillGeometry === geometry) {
      return true;
    }
  }
  return false;
}

export function disposeHollowPreviewGeometryIfUncached(
  geometry: THREE.BufferGeometry | null,
  entries: Iterable<HollowPreviewCacheEntry>,
): void {
  if (!geometry) return;
  if (isHollowPreviewGeometryCacheOwned(geometry, entries)) return;
  geometry.dispose();
}
