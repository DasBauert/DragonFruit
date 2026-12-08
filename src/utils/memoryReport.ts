import type * as THREE from 'three';
import { logToNativeFile } from '@/utils/nativeLog';

/**
 * Diagnostic breakdown of what the renderer holds in memory, by owner: the live
 * scene, the undo history, mesh modifier payloads, tool caches. Each owner
 * registers a provider; a report walks them in `order` and counts every
 * ArrayBuffer and every large string once, under the first owner that lists it,
 * so a geometry shared by the scene and the history is not counted twice.
 *
 * It is a measuring tool, not an accounting the app relies on: GPU copies and
 * V8 garbage are not visible here, which is what the gap to the process total
 * (and to `performance.memory`) is.
 */

export type MemoryItem = {
  label: string;
  geometries?: Iterable<THREE.BufferGeometry | null | undefined>;
  arrays?: Iterable<ArrayBufferView | null | undefined>;
  strings?: Iterable<string | null | undefined>;
  /** Bytes held outside the renderer (a scratch file), reported but not summed. */
  externalBytes?: number;
};

type Provider = { name: string; order: number; collect: () => MemoryItem[] };

const providers = new Map<string, Provider>();

/** Registers `collect` under `name`, replacing an earlier one; returns the unregister. */
export function registerMemoryProvider(name: string, order: number, collect: () => MemoryItem[]): () => void {
  const provider = { name, order, collect };
  providers.set(name, provider);
  return () => {
    if (providers.get(name) === provider) providers.delete(name);
  };
}

/** Only strings this long are counted: the payloads, not ids and labels. */
const MIN_STRING_LENGTH = 64 * 1024;

type Seen = { buffers: Set<ArrayBufferLike>; strings: Set<string> };

function stringKey(value: string): string {
  // Strings cannot be compared by identity; length plus both ends is unique enough
  // for base64 payloads, and two equal copies would cost the same either way.
  return `${value.length}:${value.slice(0, 48)}:${value.slice(-48)}`;
}

function arraysOfGeometry(geometry: THREE.BufferGeometry): ArrayBufferView[] {
  const arrays: ArrayBufferView[] = [];
  const add = (attribute: unknown) => {
    const candidate = attribute as { array?: ArrayBufferView; data?: { array?: ArrayBufferView } } | null;
    const array = candidate?.data?.array ?? candidate?.array;
    if (array && ArrayBuffer.isView(array)) arrays.push(array);
  };
  for (const key in geometry.attributes) add(geometry.attributes[key]);
  add(geometry.index);
  const bvh = (geometry as THREE.BufferGeometry & { boundsTree?: { _roots?: ArrayBuffer[] } }).boundsTree;
  for (const root of bvh?._roots ?? []) {
    if (root instanceof ArrayBuffer) arrays.push(new Uint8Array(root));
  }
  return arrays;
}

type Tally = { bytes: number; shared: number };

function tallyItem(item: MemoryItem, seen: Seen): Tally {
  const tally: Tally = { bytes: 0, shared: 0 };
  const addArray = (array: ArrayBufferView | null | undefined) => {
    if (!array) return;
    const buffer = array.buffer;
    if (seen.buffers.has(buffer)) {
      tally.shared += buffer.byteLength;
      return;
    }
    seen.buffers.add(buffer);
    tally.bytes += buffer.byteLength;
  };
  for (const geometry of item.geometries ?? []) {
    if (geometry) arraysOfGeometry(geometry).forEach(addArray);
  }
  for (const array of item.arrays ?? []) addArray(array);
  for (const value of item.strings ?? []) {
    if (!value || value.length < MIN_STRING_LENGTH) continue;
    const key = stringKey(value);
    if (seen.strings.has(key)) {
      tally.shared += value.length;
      continue;
    }
    seen.strings.add(key);
    tally.bytes += value.length;
  }
  return tally;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

/** Builds the report as lines, largest owners first within the registration order. */
export function buildMemoryReport(stage: string): string[] {
  const seen: Seen = { buffers: new Set(), strings: new Set() };
  const lines: string[] = [];
  let total = 0;
  let external = 0;
  const ordered = [...providers.values()].sort((a, b) => a.order - b.order);
  for (const provider of ordered) {
    let items: MemoryItem[];
    try {
      items = provider.collect();
    } catch (error) {
      lines.push(`  ${provider.name}: failed to collect (${String(error)})`);
      continue;
    }
    for (const item of items) {
      const tally = tallyItem(item, seen);
      total += tally.bytes;
      external += item.externalBytes ?? 0;
      if (tally.bytes === 0 && tally.shared === 0 && !item.externalBytes) continue;
      const parts = [mb(tally.bytes)];
      if (tally.shared > 0) parts.push(`+${mb(tally.shared)} shared with above`);
      if (item.externalBytes) parts.push(`${mb(item.externalBytes)} on disk`);
      lines.push(`  ${provider.name} / ${item.label}: ${parts.join(', ')}`);
    }
  }
  const heap = (performance as Performance & {
    memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
  }).memory;
  const heapText = heap
    ? `; JS heap used ${mb(heap.usedJSHeapSize)} of ${mb(heap.totalJSHeapSize)} (limit ${mb(heap.jsHeapSizeLimit)})`
    : '';
  lines.unshift(`[memory] ${stage}: counted ${mb(total)} in the renderer${external ? `, ${mb(external)} on disk` : ''}${heapText}`);
  return lines;
}

/** Writes the report to the console and the native log. */
export function logMemoryReport(stage: string): void {
  const text = buildMemoryReport(stage).join('\n');
  console.info(text);
  void logToNativeFile('info', text);
}

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingStages: string[] = [];

/**
 * Reports a moment later, once the step has settled (caches filled, history pushed).
 * Steps landing within that moment share one report.
 */
export function scheduleMemoryReport(stage: string, delayMs = 2500): void {
  pendingStages.push(stage);
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    const stages = pendingStages.join(' + ');
    pendingStages = [];
    pendingTimer = null;
    logMemoryReport(stages);
  }, delayMs);
}

if (typeof window !== 'undefined') {
  (window as Window & { __dragonfruitMemoryReport?: () => string }).__dragonfruitMemoryReport = () => {
    const text = buildMemoryReport('on request').join('\n');
    void logToNativeFile('info', text);
    return text;
  };
}

/** The large strings anywhere in a plain-data value (modifier payloads), a few levels deep. */
export function largeStringsIn(value: unknown, depth = 4): string[] {
  const found: string[] = [];
  const walk = (node: unknown, level: number) => {
    if (typeof node === 'string') {
      if (node.length >= MIN_STRING_LENGTH) found.push(node);
      return;
    }
    if (level <= 0 || !node || typeof node !== 'object' || ArrayBuffer.isView(node)) return;
    for (const child of Object.values(node as Record<string, unknown>)) walk(child, level - 1);
  };
  walk(value, depth);
  return found;
}
