import { getSource } from "../sources/index";
import {
  checkNew,
  listReleasesBetween,
  addTitle,
  addSourceRef,
  listTitles,
  listWatchlist,
  removeTitle,
  setStatus,
  saveRating,
  listRatings,
} from "../core/ops";
import { fetchOmdbByImdbId, fetchOmdbByTitle } from "../sources/omdb";
import type { TitleStatus, TitleType } from "../core/types";
import indexHtml from "./index.html";

const PORT = 3000;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

// Blocks DNS rebinding (Host check) and cross-site requests (Origin / Content-Type check).
function guardRequest(req: Request): Response | null {
  if (!ALLOWED_HOSTS.has(req.headers.get("host") ?? "")) {
    return Response.json({ error: "Forbidden host" }, { status: 403 });
  }
  const origin = req.headers.get("origin");
  if (origin !== null && !ALLOWED_ORIGINS.has(origin)) {
    return Response.json({ error: "Forbidden origin" }, { status: 403 });
  }
  const bodyMethod = req.method === "PATCH" || (req.method === "POST" && new URL(req.url).pathname === "/api/titles");
  if (bodyMethod && !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  return null;
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  routes: {
    "/": indexHtml,
  },
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/")) {
      const denied = guardRequest(req);
      if (denied) return denied;
    }

    // API: Search
    if (url.pathname === "/api/search" && req.method === "GET") {
      const q = url.searchParams.get("q") || "";
      const sourceName = url.searchParams.get("source") || "tmdb";

      if (!q.trim()) {
        return Response.json({ results: [] });
      }

      try {
        const source = getSource(sourceName as any);
        const results = await source.search(q);
        return Response.json({ results });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: Add Title
    if (url.pathname === "/api/titles" && req.method === "POST") {
      try {
        const body = (await req.json()) as {
          name: string;
          type: TitleType;
          source: string;
          external_id: string;
        };
        const title = addTitle(body.name, body.type);
        addSourceRef(title.id, body.source as any, body.external_id);

        const { newReleases } = await checkNew(title.id);

        fetchRatingsForTitle(title.id, body.name, body.source, body.external_id, body.type);

        return Response.json({ title, newReleases }, { status: 201 });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: List Titles (for count + watchlist)
    if (url.pathname === "/api/titles" && req.method === "GET") {
      try {
        const all = listTitles();
        const watchlist = listWatchlist();
        return Response.json({ total: all.length, watching: watchlist.length, titles: all });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: List Releases (by date range)
    if (url.pathname === "/api/releases" && req.method === "GET") {
      const now = new Date();
      const from =
        url.searchParams.get("from") || new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split("T")[0];
      const to =
        url.searchParams.get("to") || new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split("T")[0];

      try {
        const releases = listReleasesBetween(from, to);
        return Response.json({ releases });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: Check new releases
    if (url.pathname === "/api/check-new" && req.method === "POST") {
      try {
        const { newReleases, errors } = await checkNew();
        return Response.json({ newReleases, count: newReleases.length, errors });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: Delete title
    if (url.pathname.startsWith("/api/titles/") && req.method === "DELETE") {
      const id = Number(url.pathname.split("/").pop());
      if (isNaN(id)) return Response.json({ error: "Invalid ID" }, { status: 400 });
      try {
        removeTitle(id);
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: Update title status
    if (url.pathname.startsWith("/api/titles/") && req.method === "PATCH") {
      const id = Number(url.pathname.split("/").pop());
      if (isNaN(id)) return Response.json({ error: "Invalid ID" }, { status: 400 });
      try {
        const body = (await req.json()) as { status: TitleStatus };
        setStatus(id, body.status);
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    // API: Ratings for all titles
    if (url.pathname === "/api/ratings" && req.method === "GET") {
      try {
        const ratings = listRatings();
        const byTitleId: Record<number, typeof ratings[0]> = {};
        for (const r of ratings) byTitleId[r.title_id] = r;
        return Response.json({ ratings: byTitleId });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Unknown error" },
          { status: 500 },
        );
      }
    }

    return new Response("Not found", { status: 404 });
  },
});

async function fetchRatingsForTitle(
  titleId: number,
  name: string,
  source: string,
  externalId: string,
  type: TitleType,
): Promise<void> {
  try {
    let imdbId: string | null = null;

    if (source === "tmdb" && process.env.TMDB_API_KEY) {
      const kind = type === "movie" ? "movie" : "tv";
      const res = await fetch(
        `https://api.themoviedb.org/3/${kind}/${externalId}/external_ids?api_key=${process.env.TMDB_API_KEY}`,
      );
      if (res.ok) {
        const data = await res.json();
        imdbId = data.imdb_id || null;
      }
    }

    let ratings = imdbId ? await fetchOmdbByImdbId(imdbId) : null;
    if (!ratings) {
      const omdbType = type === "movie" ? "movie" : "series";
      ratings = await fetchOmdbByTitle(name, omdbType);
    }

    if (ratings) {
      saveRating(
        titleId,
        imdbId,
        ratings.imdb_rating,
        ratings.rotten_tomatoes,
        ratings.metacritic,
        ratings.poster,
      );
    }
  } catch (err) {
    console.error(`Rating fetch failed for "${name}":`, err);
  }
}

console.log("Release Watcher UI → http://localhost:3000");
