import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hollowPreviewCacheBytes } from '../hollowingPreviewCache';
import type { HollowPreviewCacheEntry } from '../hollowingPreviewTypes';

function entry(positionFloats: number, extra: Partial<HollowPreviewCacheEntry> = {}): HollowPreviewCacheEntry {
  return {
    modelId: 'model',
    report: {} as HollowPreviewCacheEntry['report'],
    positions: new Float32Array(positionFloats),
    ...extra,
  };
}

test('hollow preview cache bytes count every array of every entry', () => {
  const bytes = hollowPreviewCacheBytes([
    entry(9, { infillPositions: new Float32Array(9), removedVoxelIndices: new Uint32Array(2) }),
    entry(18),
  ]);
  assert.equal(bytes, (9 + 9 + 2 + 18) * 4);
});

test('an empty hollow preview cache holds nothing', () => {
  assert.equal(hollowPreviewCacheBytes([]), 0);
});
