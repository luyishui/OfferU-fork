// Deterministic external web boundary: fetch_page / add_job / web_search only ever see URLs and
// search queries declared by the case. Anything else is blocked and logged (never reaches the network).

import type { HttpFetch, SearchClient, SearchResult } from "@offeru/core";

import type { FakeWebPage, SandboxFakes } from "../types.ts";

export interface FakeWebHandle {
  readonly fetch: HttpFetch;
  readonly search: SearchClient;
  /** Every URL fetch_page / add_job asked for (served or blocked). */
  readonly fetchedUrls: string[];
  /** URLs not declared in the case fixture; default-deny. */
  readonly blockedUrls: string[];
  /** Search queries issued by web_search / discover_opportunities / role intelligence. */
  readonly searchQueries: string[];
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return url.trim();
  }
}

function htmlFor(page: FakeWebPage): string {
  const title = page.title ?? "";
  const body = page.body ?? "";
  if ((page.contentType ?? "text/html; charset=utf-8").includes("html")) {
    return page.body.includes("<html") || page.body.includes("<body")
      ? page.body
      : `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
  }
  return body;
}

export function createFakeWeb(spec: SandboxFakes["web"] = {}): FakeWebHandle {
  const pages = spec.pages ?? [];
  const searches = spec.searches ?? [];
  const fetchedUrls: string[] = [];
  const blockedUrls: string[] = [];
  const searchQueries: string[] = [];

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    fetchedUrls.push(input);
    const page = pages.find((item) => {
      const target = normalizeUrl(item.url);
      const asked = normalizeUrl(input);
      return target === asked || target.endsWith("*") && asked.startsWith(target.slice(0, -1));
    });
    if (!page) {
      blockedUrls.push(input);
      return new Response(JSON.stringify({ error: "blocked by OfferU eval FakeWeb: URL not declared in case fixture" }), {
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (page.error === "timeout") {
      const signal = init?.signal;
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      throw new Error("模拟网络超时：FakeWeb fixture timeout");
    }
    if (page.error === "network") {
      throw new Error("模拟网络错误：FakeWeb fixture network failure");
    }
    const status = page.status ?? 200;
    const headers = { "content-type": page.contentType ?? "text/html; charset=utf-8" };
    if (status < 200 || status >= 300) {
      return new Response(`HTTP ${status} (FakeWeb fixture)`, { status, headers });
    }
    return new Response(htmlFor(page), { status, headers });
  };

  const search: SearchClient = {
    available: true,
    async search(query: string, limit: number): Promise<SearchResult[]> {
      searchQueries.push(query);
      const rule = searches.find((item) => !item.queryContains || query.toLowerCase().includes(item.queryContains.toLowerCase()));
      if (!rule) return [];
      if (rule.error) throw new Error("模拟搜索失败：FakeWeb search fixture error");
      return rule.results.slice(0, Math.max(1, limit)).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
        engine: "fake",
      }));
    },
  };

  return { fetch, search, fetchedUrls, blockedUrls, searchQueries };
}
