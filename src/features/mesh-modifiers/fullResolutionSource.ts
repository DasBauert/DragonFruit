import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { base64ToBytes } from '@/utils/base64';
import { uncenterCavityPositions } from '@/features/hollowing/cavityCentering';
import { weldExactPositions } from '@/utils/indexedGeometry';
import type { IndexedMeshArrays } from '@/utils/dfim';
import { dropNativeMeshes, openNativeMeshClient, putNativeIndexedMesh } from '@/utils/nativeMeshStore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import { resolveModelMeshModifiers } from './meshModifierStore';
import { logToNativeFile } from '@/utils/nativeLog';
import { isExperimentEnabled } from '@/features/experiments/experimentsRegistry';

export const FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID = 'full-resolution-output';

/**
 * Whether export and slicing read a preview's source file. Only output asks: the link
 * itself is always kept, so turning the experiment on later still finds it.
 */
export function isFullResolutionOutputEnabled(): boolean {
  return isExperimentEnabled(FULL_RESOLUTION_OUTPUT_EXPERIMENT_ID);
}

/** Logs a step of the full-resolution link to the native log file. */
export function logFullResolution(message: string): void {
  console.info(`[fullResolutionSource] ${message}`);
  void logToNativeFile('info', `[fullResolutionSource] ${message}`);
}

/** Why `model` does or does not trace to its source file, for the log. */
export function describeFullResolutionLink(model: LoadedModel): string {
  const preview = model.geometry.nativePreview;
  if (!preview) return 'no native preview';
  if (!preview.sourceOffset) return 'preview not linked to its file';
  if (!model.sourcePath?.trim()) return 'model has no source path';
  const geometry = model.geometry.geometry;
  if (geometry.uuid !== preview.sourceGeometryUuid) {
    return `geometry changed (uuid ${geometry.uuid} vs linked ${preview.sourceGeometryUuid})`;
  }
  if (positionVersion(geometry) !== preview.sourcePositionVersion) {
    return `positions edited (version ${positionVersion(geometry)} vs linked ${preview.sourcePositionVersion})`;
  }
  return `linked (cavity=${preview.withCavity === true}, punches=${preview.punches?.length ?? 0})`;
}

/**
 * A hole baked into a preview, replayed on its full-resolution mesh. `start` is in the
 * model's geometry frame (mm), not normalised, because the full mesh's bounds differ from
 * the preview's that the hole was placed against; `direction` and `lengthMm` are the
 * preview punch's own, unset where it left them unset.
 */
export type MeshSourcePunch = {
  start: [number, number, number];
  radiusMm: number;
  radiusYMm?: number;
  direction?: [number, number, number];
  lengthMm?: number;
};

/**
 * The on-disk STL a model's reduced preview was made from. Output paths (STL/3MF
 * export, slicing) have the native side read this file in place of the preview, so
 * an oversized import is written and printed at the resolution it was loaded with.
 */
export type FullResolutionSource = {
  path: string;
  /** The translation from the file's coordinates to the preview's geometry frame. */
  offset: [number, number, number];
  /** Triangles the file held at import; a file that no longer matches is refused. */
  triangleCount: number;
};

type NativePreview = NonNullable<GeometryWithBounds['nativePreview']>;

export type ResolvedFullResolutionSource = {
  source: FullResolutionSource;
  /** The geometry is the preview hollowed: the applied cavity belongs with the file. */
  withCavity: boolean;
  /** Holes baked into the geometry; the file is cut the same way. */
  punches: MeshSourcePunch[];
};

function positionVersion(geometry: THREE.BufferGeometry): number | null {
  const position = geometry.getAttribute('position');
  if (!position) return null;
  return 'version' in position ? position.version : position.data.version;
}

/**
 * The link a geometry derived from the preview carries, keyed to that exact geometry
 * object and position version so a later edit drops it. `changes` records what the
 * derivation added: an applied cavity (its centre is the geometry's bbox centre, as
 * the hollow apply persists it) or the full list of baked holes.
 */
export function stampNativePreviewFor(
  geometry: THREE.BufferGeometry,
  preview: NativePreview,
  changes: { withCavity?: true; punches?: MeshSourcePunch[] },
): NativePreview {
  const stamped: NativePreview = {
    ...preview,
    sourceGeometryUuid: geometry.uuid,
    sourcePositionVersion: positionVersion(geometry) ?? undefined,
  };
  if (changes.withCavity) {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const center = geometry.boundingBox?.getCenter(new THREE.Vector3()) ?? new THREE.Vector3();
    stamped.withCavity = true;
    stamped.cavityCenter = center.toArray();
  }
  if (changes.punches) stamped.punches = changes.punches;
  return stamped;
}

/**
 * The source file `model` stands in for, when its geometry is still derived from the
 * reduced preview of an oversized STL import only by hollowing and/or hole punching.
 * `null` when the model was edited any other way, or the preview cannot be traced.
 */
export function resolveFullResolutionSource(model: LoadedModel): ResolvedFullResolutionSource | null {
  const preview = model.geometry.nativePreview;
  const path = model.sourcePath?.trim();
  if (!preview?.sourceOffset || !path) return null;
  const geometry = model.geometry.geometry;
  if (geometry.uuid !== preview.sourceGeometryUuid) return null;
  if (positionVersion(geometry) !== preview.sourcePositionVersion) return null;
  return {
    source: { path, offset: preview.sourceOffset, triangleCount: preview.originalTriangleCount },
    withCavity: preview.withCavity === true,
    punches: preview.punches ?? [],
  };
}

/** `model`'s link, when its geometry still traces to the source file. */
export function currentNativePreviewLink(model: LoadedModel): NativePreview | undefined {
  return resolveFullResolutionSource(model) ? model.geometry.nativePreview : undefined;
}

/**
 * The position snapshots hollowing and hole punching restore from (reset, remove,
 * re-apply). A restored geometry is a new object, so the link of the geometry each
 * snapshot was taken from is kept here, for this session, to stamp it again.
 */
export type SnapshotKind = 'hollow-source' | 'punch-source';
const snapshotLinks = new Map<string, NativePreview>();

/** Records `model`'s current link (or none) for the snapshot just taken of its geometry. */
export function rememberSnapshotLink(model: LoadedModel, kind: SnapshotKind): void {
  const key = `${model.id}:${kind}`;
  const link = currentNativePreviewLink(model);
  if (link) snapshotLinks.set(key, link);
  else snapshotLinks.delete(key);
}

/** The link of the geometry `kind`'s snapshot was taken from, if it had one. */
export function snapshotLink(modelId: string, kind: SnapshotKind): NativePreview | undefined {
  return snapshotLinks.get(`${modelId}:${kind}`);
}

/** The link for `geometry` restored from `kind`'s snapshot, or `undefined`. */
export function restoredSnapshotLink(
  geometry: THREE.BufferGeometry,
  modelId: string,
  kind: SnapshotKind,
): NativePreview | undefined {
  const link = snapshotLink(modelId, kind);
  return link ? stampNativePreviewFor(geometry, link, {}) : undefined;
}

/**
 * The applied cavity of a model hollowed from its preview, in the model's geometry
 * frame (the frame `model.geometry.geometry` is in), or `null` without one.
 */
export function appliedCavityMesh(model: LoadedModel): IndexedMeshArrays | null {
  const hollowing = resolveModelMeshModifiers(model)?.hollowing;
  if (!hollowing?.enabled || !hollowing.bakedIntoGeometry || !hollowing.cavityPositionsBase64) return null;
  const bytes = base64ToBytes(hollowing.cavityPositionsBase64);
  if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return null;
  const centered = new Float32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
  if (centered.length !== (hollowing.cavityPositionCount ?? -1) * 3) return null;
  // Persisted centred on the hollowed geometry's bbox centre, which the link recorded
  // (a later punch can move the current geometry's centre).
  const recorded = model.geometry.nativePreview?.cavityCenter;
  let center: { x: number; y: number; z: number };
  if (recorded) {
    center = { x: recorded[0], y: recorded[1], z: recorded[2] };
  } else {
    const geometry = model.geometry.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    center = geometry.boundingBox?.getCenter(new THREE.Vector3()) ?? new THREE.Vector3();
  }
  return weldExactPositions(uncenterCavityPositions(centered, center));
}

/** A full-resolution mesh stored for one output. Its caller drops `meshId` once the output has read it. */
export type FullResolutionMesh = { meshId: string; triangleCount: number };

/**
 * The full-resolution mesh an output reads for `model` in place of its preview: the
 * source file read natively, placed in the geometry frame, with the applied cavity and
 * the baked holes, built for this output alone. `null` keeps the preview: the
 * experiment is off, the model no longer traces to its file, or the file cannot be
 * used (moved, changed, a hole the boolean cannot cut).
 *
 * `cavityToBake` is for a slice of a model with hollowing still to bake: it hollows
 * the preview and returns the cavity, which the file's shell takes like an applied one.
 * Given for a model that already has a cavity or holes, the preview is kept, because
 * output would bake the two in another order than the preview shows.
 */
export async function fullResolutionMeshForOutput(
  core: TauriCoreModule,
  model: LoadedModel,
  cavityToBake?: () => Promise<IndexedMeshArrays | null>,
): Promise<FullResolutionMesh | null> {
  if (!isFullResolutionOutputEnabled()) return null;
  if (model.geometry.nativePreview) {
    logFullResolution(`output "${model.name}": ${describeFullResolutionLink(model)}`);
  }
  const resolved = resolveFullResolutionSource(model);
  if (!resolved) return null;
  if (cavityToBake && (resolved.withCavity || resolved.punches.length > 0)) return null;

  let cavityMeshId: string | null = null;
  try {
    let cavity: IndexedMeshArrays | null = null;
    if (cavityToBake) {
      cavity = await cavityToBake();
      if (!cavity) return null;
    } else if (resolved.withCavity) {
      cavity = appliedCavityMesh(model);
      if (!cavity) {
        logFullResolution(`"${model.name}": applied cavity could not be read; using the preview.`);
        return null;
      }
    }
    const clientId = await openNativeMeshClient(core);
    if (cavity) cavityMeshId = await putNativeIndexedMesh(core, cavity);
    const result = await core.invoke<FullResolutionMesh>('mesh_load_full_resolution', {
      request: {
        path: resolved.source.path,
        triangleCount: resolved.source.triangleCount,
        translation: resolved.source.offset,
        cavityMeshId,
        punches: resolved.punches,
        clientId,
      },
    });
    logFullResolution(
      `"${model.name}": ${result.triangleCount.toLocaleString()} triangles at full resolution `
      + `(cavity=${cavity !== null}, punches=${resolved.punches.length}).`,
    );
    return result;
  } catch (error) {
    console.warn(`[fullResolutionSource] Full-resolution output failed for "${model.name}"; using the reduced preview.`, error);
    void logToNativeFile('warn', `[fullResolutionSource] Full-resolution output failed for "${model.name}"; using the reduced preview: ${String(error)}`);
    return null;
  } finally {
    if (cavityMeshId) await dropNativeMeshes(core, [cavityMeshId]).catch(() => undefined);
  }
}
