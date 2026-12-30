import type { MessageSearchHit } from "@hjm/protocol";
import { create } from "zustand";
import { errorText } from "../api/httpClient";
import { api } from "./authStore";

interface SearchState {
  query: string;
  conversationId: string | null;
  hits: MessageSearchHit[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string;
  search(q: string, conversationId?: string | null): Promise<void>;
  loadMore(): Promise<void>;
  clear(): void;
}

const initial = {
  query: "", conversationId: null, hits: [], total: 0, hasMore: false,
  loading: false, loadingMore: false, error: "",
};

export const useSearchStore = create<SearchState>((set, get) => {
  let version = 0;
  let controller: AbortController | undefined;

  async function requestPage(query: string, conversationId: string | null, append: boolean) {
    const current = ++version;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const previous = append ? get().hits : [];
    set(append ? { loadingMore: true, error: "" } : { ...initial, query, conversationId, loading: true });
    try {
      const page = await api.request("searchMessages", {
        query: { q: query, conversation_id: conversationId || undefined, limit: 20, offset: previous.length },
        signal,
      });
      if (current !== version) return;
      const ids = new Set(previous.map((hit) => hit.message_id));
      const hits = previous.slice();
      for (const hit of page.hits) {
        if (ids.has(hit.message_id)) continue;
        ids.add(hit.message_id);
        hits.push(hit);
      }
      // With a length-based offset a wholly overlapping page cannot advance.
      set({ hits, total: page.total, hasMore: page.has_more && hits.length > previous.length });
    } catch (error) {
      if (current === version) set({ error: errorText(error) });
    } finally {
      if (current === version) {
        controller = undefined;
        set({ loading: false, loadingMore: false });
      }
    }
  }

  return {
    ...initial,
    async search(q, conversationId) {
      const query = q.trim();
      if (!query) return get().clear();
      return requestPage(query, conversationId || null, false);
    },
    async loadMore() {
      const { query, conversationId, hasMore, loading, loadingMore } = get();
      if (!hasMore || loading || loadingMore) return;
      return requestPage(query, conversationId, true);
    },
    clear() {
      version++;
      controller?.abort();
      controller = undefined;
      set(initial);
    },
  };
});

export function highlightSegments(text: string, query: string): Array<{ text: string; match: boolean }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text, match: false }];
  const lower = text.toLowerCase();
  // Some characters (e.g. İ) expand when lowercased. Keep slice boundaries
  // in the original text without allocating an index for ordinary searches.
  const offsets: number[] = [];
  if (lower.length !== text.length) {
    offsets.push(0);
    let end = 0;
    for (const point of text) {
      end += point.length;
      const size = point.toLowerCase().length;
      for (let i = 0; i < size; i++) offsets.push(end);
    }
  }
  const segments = [];
  let cursor = 0;
  for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + needle.length)) {
    const start = offsets[i] ?? i;
    const end = offsets[i + needle.length] ?? i + needle.length;
    if (start === end) continue;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), match: false });
    segments.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length || !segments.length) segments.push({ text: text.slice(cursor), match: false });
  return segments;
}
