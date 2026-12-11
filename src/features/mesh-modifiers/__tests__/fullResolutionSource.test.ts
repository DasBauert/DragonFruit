import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { ModelMeshModifiers } from '@/features/mesh-modifiers/types';
import { EXPERIMENTS_ENABLED_STORAGE_KEY, setExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import { bytesToBase64 } from '@/utils/base64';
import { decodeDfim, encodeDfim } from '@/utils/dfim';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';
import {
  FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID,
  fullResolutionMeshForOutput,
  stampNativePreviewFor,
  type MeshSourcePunch,
} from '../fullResolutionSource';
import { deleteStoredMeshModifiers, storeModelMeshModifiers } from '../meshModifierStore';
import { prepareResidentModelsForOutput } from '../prepareModelGeometry';

// The experiment is read from the window's storage.
let stored: string | null = null;
const events = new EventTarget();
installFakeWindow({
  localStorage: {
    getItem: (key: string) => (key === EXPERIMENTS_ENABLED_STORAGE_KEY ? stored : null),
    setItem: (key: string, value: string) => {
      if (key === EXPERIMENTS_ENABLED_STORAGE_KEY) stored = value;
    },
    removeItem: (key: string) => {
      if (key === EXPERIMENTS_ENABLED_STORAGE_KEY) stored = null;
    },
  },
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: events.dispatchEvent.bind(events),
});

const SOURCE_TRIANGLES = 12;

/** A store whose `mesh_load_full_resolution` stores a mesh of the file's triangle count. */
function storeWithSource({ fail = false }: { fail?: boolean } = {}) {
  const requests: Record<string, unknown>[] = [];
  const leased: string[] = [];
  const fake = fakeMeshStoreCore((cmd, args) => {
    switch (cmd) {
      case 'mesh_load_full_resolution': {
        const request = args.request as Record<string, unknown>;
        requests.push(request);
        if (fail) throw `Mesh source '${String(request.path)}' is no longer the binary STL it was at import`;
        const positions = new Float32Array(SOURCE_TRIANGLES * 9).map((_, i) => i);
        const index = Uint32Array.from({ length: SOURCE_TRIANGLES * 3 }, (_, i) => i);
        fake.entries.set('full', encodeDfim({ positions, index }));
        return { meshId: 'full', triangleCount: SOURCE_TRIANGLES };
      }
      case 'mesh_store_lease':
        leased.push(...(args.meshIds as string[]));
        return { missing: [] };
      default:
        return undefined;
    }
  });
  return { ...fake, requests, leased };
}

/** A one-triangle preview of a 12-triangle file, linked to it with `changes`. */
function linkedPreview(changes: { withCavity?: true; punches?: MeshSourcePunch[] } = {}): LoadedModel {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 2, 0, 0, 0, 2, 0], 3));
  geometry.setIndex([0, 1, 2]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  const nativePreview = stampNativePreviewFor(
    geometry,
    { originalTriangleCount: SOURCE_TRIANGLES, previewTriangleCount: 1, sourceOffset: [-5, 0, -5] },
    changes,
  );
  return {
    id: 'big',
    name: 'big.stl',
    visible: true,
    polygonCount: 1,
    sourcePath: 'C:/models/big.stl',
    geometry: {
      geometry,
      bbox,
      center: bbox.getCenter(new THREE.Vector3()),
      size: bbox.getSize(new THREE.Vector3()),
      flatteningPlanes: [],
      meshDefects: {
        hasDefects: false,
        repairedFloats: 0,
        totalVertices: 3,
        nativeRepairReport: { model_triangle_count: 1, likely_support_geometry: false },
      },
      nativePreview,
    },
    transform: {
      position: new THREE.Vector3(),
      rotation: new THREE.Euler(),
      scale: new THREE.Vector3(1, 1, 1),
    },
  } as unknown as LoadedModel;
}

test('with the experiment off, output keeps the preview and reads no file', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, false);
  const store = storeWithSource();
  assert.equal(await fullResolutionMeshForOutput(store.core, linkedPreview()), null);
  assert.deepEqual(store.requests, []);
});

test('a linked preview is read from its file, moved by the import centring', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  const full = await fullResolutionMeshForOutput(store.core, linkedPreview());
  assert.deepEqual(full, { meshId: 'full', triangleCount: SOURCE_TRIANGLES });
  assert.equal(store.requests.length, 1);
  const { clientId, ...request } = store.requests[0];
  assert.equal(typeof clientId, 'string');
  assert.deepEqual(request, {
    path: 'C:/models/big.stl',
    triangleCount: SOURCE_TRIANGLES,
    translation: [-5, 0, -5],
    cavityMeshId: null,
    punches: [],
  });
});

test('an edited geometry no longer stands for its file', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  const model = linkedPreview();
  model.geometry.geometry.getAttribute('position').needsUpdate = true;
  assert.equal(await fullResolutionMeshForOutput(store.core, model), null);
  assert.deepEqual(store.requests, []);
});

test('the applied cavity goes with the file, uncentred into the geometry frame, and its upload is dropped', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  let uploaded: number[] = [];
  const invoke = store.core.invoke;
  store.core.invoke = (async (cmd: string, args?: unknown) => {
    if (cmd === 'mesh_store_put') uploaded = Array.from(decodeDfim(args as Uint8Array).positions);
    return invoke(cmd, args as never);
  }) as typeof store.core.invoke;
  const model = linkedPreview({ withCavity: true });
  // Persisted centred on the hollowed geometry's bbox centre, (1, 1, 0).
  const centered = new Float32Array([-0.5, -0.5, 0, 0, -0.5, 0, -0.5, 0, 0]);
  storeModelMeshModifiers(model.id, {
    hollowing: {
      enabled: true,
      bakedIntoGeometry: true,
      cavityPositionsBase64: bytesToBase64(new Uint8Array(centered.buffer)),
      cavityPositionCount: 3,
    },
  } as unknown as ModelMeshModifiers);
  try {
    const full = await fullResolutionMeshForOutput(store.core, model);
    assert.equal(full?.meshId, 'full');
    assert.deepEqual(uploaded, [0.5, 0.5, 0, 1, 0.5, 0, 0.5, 1, 0]);
    const cavityId = store.requests[0].cavityMeshId as string;
    assert.ok(cavityId);
    assert.ok(!store.entries.has(cavityId));
  } finally {
    deleteStoredMeshModifiers(model.id);
  }
});

test('the baked holes are replayed as they were stamped', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  const punches: MeshSourcePunch[] = [{ start: [1, 2, 0], radiusMm: 0.75, direction: [0, 0, -1], lengthMm: 3 }];
  await fullResolutionMeshForOutput(store.core, linkedPreview({ punches }));
  assert.deepEqual(store.requests[0].punches, punches);
});

test('a file that cannot be used keeps the preview', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource({ fail: true });
  assert.equal(await fullResolutionMeshForOutput(store.core, linkedPreview()), null);
  assert.equal(store.requests.length, 1);
});

test('hollowing still to bake on a punched preview keeps the preview', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  let hollowed = false;
  const model = linkedPreview({ punches: [{ start: [1, 1, 0], radiusMm: 0.5 }] });
  const full = await fullResolutionMeshForOutput(store.core, model, async () => {
    hollowed = true;
    return null;
  });
  assert.equal(full, null);
  assert.equal(hollowed, false);
  assert.deepEqual(store.requests, []);
});

test('a slice takes the whole file as model, leased, and drops it with the output', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, true);
  const store = storeWithSource();
  const prepared = await prepareResidentModelsForOutput(store.core, [linkedPreview()], 'lease-1');
  assert.equal(prepared.parts.length, 1);
  const [part] = prepared.parts;
  assert.equal(part.meshId, 'full');
  assert.equal(part.triangleCount, SOURCE_TRIANGLES);
  // The preview's classification counts one triangle; the part's are all model.
  assert.equal(part.model.isSupportGeometry, false);
  assert.equal(part.model.geometry.meshDefects?.nativeRepairReport, undefined);
  assert.ok(store.leased.includes('full'));
  prepared.dispose();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(!store.entries.has('full'));
});

test('with the experiment off, a slice takes the preview', async () => {
  setExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID, false);
  const store = storeWithSource();
  const prepared = await prepareResidentModelsForOutput(store.core, [linkedPreview()], 'lease-2');
  assert.equal(prepared.parts.length, 1);
  assert.equal(prepared.parts[0].triangleCount, 1);
  assert.notEqual(prepared.parts[0].meshId, 'full');
  assert.deepEqual(store.requests, []);
});
