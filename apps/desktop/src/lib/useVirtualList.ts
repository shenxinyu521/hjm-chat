import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

export interface VirtualItem {
  index: number;
  key: string;
  start: number;
  size: number;
}

interface LayoutInput {
  count: number;
  keys: readonly string[];
  heights: ReadonlyMap<string, number>;
  estimateSize: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}

type Dimensions = Pick<LayoutInput, "count" | "keys" | "heights" | "estimateSize">;
type Viewport = Pick<LayoutInput, "keys" | "scrollTop" | "viewportHeight" | "overscan">;

function positive(value: number | undefined): value is number {
  return value !== undefined && value > 0 && Number.isFinite(value);
}

// The initial, entirely estimated list needs no per-row allocation.
function estimatedOffsets(length: number, estimate: number) {
  return {
    length, totalSize: length * estimate,
    offsetForIndex: (i: number) => Math.max(0, Math.min(length, Math.trunc(i))) * estimate,
    indexAt: (position: number) => Math.max(0, Math.min(length - 1, Math.floor(position / estimate))),
  };
}

// Separate the prefix sum from the viewport so scrolling only runs two
// binary searches and builds the visible slice, regardless of history length.
function buildOffsets({ count, keys, heights, estimateSize }: Dimensions) {
  const length = Math.max(0, Math.min(keys.length, Math.trunc(count)));
  const estimate = positive(estimateSize) ? estimateSize : 1;
  if (!heights.size) return estimatedOffsets(length, estimate);
  const offsets = new Float64Array(length + 1);
  for (let i = 0; i < length; i++) {
    const measured = heights.get(keys[i]!);
    offsets[i + 1] = offsets[i]! + (positive(measured) ? measured : estimate);
  }
  function offsetForIndex(index: number) {
    return offsets[Math.min(length, Math.max(0, Math.trunc(index)))] ?? 0;
  }
  function indexAt(position: number) {
    let low = 0;
    let high = length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (offsets[mid + 1]! <= position) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return { length, totalSize: offsets[length]!, offsetForIndex, indexAt };
}

function visibleItems(
  { length, totalSize, offsetForIndex, indexAt }: ReturnType<typeof buildOffsets>,
  { keys, scrollTop, viewportHeight, overscan = 6 }: Viewport,
) {
  const extra = Math.max(0, Math.trunc(overscan));
  const top = Math.max(0, scrollTop);
  const startIndex = Math.max(0, indexAt(top) - extra);
  const endIndex = Math.min(length - 1, indexAt(top + Math.max(0, viewportHeight)) + extra);
  const items: VirtualItem[] = [];
  for (let index = startIndex; index <= endIndex; index++) {
    const start = offsetForIndex(index);
    items.push({ index, key: keys[index]!, start, size: offsetForIndex(index + 1) - start });
  }
  return { items, totalSize, startIndex, endIndex, offsetForIndex };
}

export function computeVirtualLayout(input: LayoutInput) {
  return visibleItems(buildOffsets(input), input);
}

function observeViewport(element: HTMLElement | null) {
  let snapshot = { scrollTop: 0, viewportHeight: 0 };
  function read() {
    const scrollTop = element?.scrollTop ?? 0;
    const viewportHeight = element?.clientHeight ?? 0;
    if (scrollTop !== snapshot.scrollTop || viewportHeight !== snapshot.viewportHeight) {
      snapshot = { scrollTop, viewportHeight };
    }
    return snapshot;
  }
  function subscribe(update: () => void) {
    if (!element) return () => {};
    element.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (observer) observer.observe(element);
    else window.addEventListener("resize", update);
    return () => {
      element.removeEventListener("scroll", update);
      if (observer) observer.disconnect();
      else window.removeEventListener("resize", update);
    };
  }
  return { subscribe, read };
}

interface VirtualListOptions {
  keys: readonly string[];
  estimateSize: number;
  overscan?: number;
  scrollElement: HTMLElement | null;
}

// Store measurements by key outside React's render snapshots. A resize batch
// updates the map in O(1) per entry and React builds one new prefix sum.
function createMeasurements() {
  const heights = new Map<string, number>();
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    heights,
    read: () => version,
    subscribe(update: () => void) {
      listeners.add(update);
      return () => { listeners.delete(update); };
    },
    measure(key: string, height: number, estimate: number) {
      const delta = height - (heights.get(key) ?? estimate);
      if (Math.abs(delta) < 0.5) return 0;
      heights.set(key, height);
      version++;
      for (const update of listeners) update();
      return delta;
    },
    retain(indices: ReadonlyMap<string, number>) {
      for (const key of heights.keys()) {
        if (!indices.has(key)) heights.delete(key);
      }
    },
  };
}

export function useVirtualList({ keys, estimateSize, overscan, scrollElement }: VirtualListOptions) {
  const estimate = positive(estimateSize) ? estimateSize : 1;
  const viewport = useMemo(() => observeViewport(scrollElement), [scrollElement]);
  const bounds = useSyncExternalStore(viewport.subscribe, viewport.read, viewport.read);
  const [measurements] = useState(createMeasurements);
  const version = useSyncExternalStore(measurements.subscribe, measurements.read, measurements.read);
  const indices = useMemo(() => new Map(keys.map((key, i) => [key, i])), [keys]);
  const offsets = useMemo(() => {
    if (version === 0) return estimatedOffsets(keys.length, estimate);
    return buildOffsets({ keys, count: keys.length, heights: measurements.heights, estimateSize: estimate });
  }, [keys, measurements, version, estimate]);
  const current = useRef({ indices, offsets, estimate, scrollElement });
  useLayoutEffect(() => {
    current.current = { indices, offsets, estimate, scrollElement };
  }, [indices, offsets, estimate, scrollElement]);
  useLayoutEffect(() => measurements.retain(indices), [indices, measurements]);

  // Callers can add the returned delta to scrollTop to preserve the anchor.
  // Use the last committed offsets even when several rows resize in one batch.
  const measure = useCallback((key: string, height: number) => {
    const view = current.current;
    const index = view.indices.get(key);
    if (index === undefined || !positive(height)) return 0;
    const delta = measurements.measure(key, height, view.estimate);
    return view.offsets.offsetForIndex(index + 1) <= (view.scrollElement?.scrollTop ?? 0) ? delta : 0;
  }, [measurements]);

  return { ...visibleItems(offsets, { keys, overscan, ...bounds }), measure };
}
