import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { base64ToBytes } from '@/utils/base64';
import { uncenterCavityPositions } from '@/features/hollowing/cavityCentering';
import { materializeMeshFileSource, type MeshSourcePunch } from '@/features/slicing/tauri/nativeSlicerBridge';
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
  /** Holes baked into the geometry; the file must be cut the same way (see `materialize…`). */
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
export function appliedCavityPositions(model: LoadedModel): Float32Array | null {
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
  return uncenterCavityPositions(centered, center);
}

/** Full-resolution punched meshes built this session, by geometry state. */
const materialized = new Map<string, Promise<FullResolutionSource | null>>();
/** The temp file currently held for each model, deleted when it is rebuilt. */
const materializedPathByModel = new Map<string, string>();

/**
 * The source an output reads for `model`: the file itself, or, for a model with
 * baked holes, a temp file of the full-resolution mesh (plus cavity) cut by the same
 * boolean, built natively once per geometry state. In that case the cavity is in the
 * file, so `withCavity` is false. `null` when the boolean fails on the full mesh;
 * the output then keeps the preview, so the holes are never dropped.
 */
export async function sourceForOutput(
  model: LoadedModel,
  resolved: ResolvedFullResolutionSource,
): Promise<{ source: FullResolutionSource; withCavity: boolean } | null> {
  if (resolved.punches.length === 0) {
    return { source: resolved.source, withCavity: resolved.withCavity };
  }
  const geometry = model.geometry.geometry;
  const key = `${model.id}:${geometry.uuid}:${positionVersion(geometry)}`;
  let pending = materialized.get(key);
  if (!pending) {
    const cavity = resolved.withCavity ? appliedCavityPositions(model) : null;
    if (resolved.withCavity && !cavity) {
      logFullResolution(`"${model.name}": applied cavity could not be read; using the preview.`);
      return null;
    }
    logFullResolution(`"${model.name}": cutting ${resolved.punches.length} hole(s) into the full-resolution mesh.`);
    // Building this one deletes the model's previous temp file, so forget every
    // earlier state of the model (an undo back to one rebuilds it).
    for (const earlier of materialized.keys()) {
      if (earlier.startsWith(`${model.id}:`)) materialized.delete(earlier);
    }
    const offset = resolved.source.offset;
    pending = materializeMeshFileSource(
      {
        path: resolved.source.path,
        matrix: new THREE.Matrix4().makeTranslation(offset[0], offset[1], offset[2]).toArray(),
        triangleCount: resolved.source.triangleCount,
      },
      cavity,
      resolved.punches,
      materializedPathByModel.get(model.id) ?? null,
    ).then(
      (result) => {
        materializedPathByModel.set(model.id, result.path);
        return { path: result.path, offset: [0, 0, 0], triangleCount: result.triangleCount } as FullResolutionSource;
      },
      (error: unknown) => {
        // Kept as a failure: the boolean would fail the same way on the next output.
        console.warn(`[fullResolutionSource] Full-resolution hole punch failed for "${model.name}"; using the reduced preview.`, error);
        return null;
      },
    );
    materialized.set(key, pending);
  }
  const source = await pending;
  return source ? { source, withCavity: false } : null;
}
