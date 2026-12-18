import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import connectMongo from "@/lib/connectMongo";
import { Category } from "@/models/Category.model";
import { Chapter } from "@/models/Chapter.model";
import { Series } from "@/models/Series.model";
import { resolveDirectCdnUrlIfMediaProxy } from "@/lib/b2";

export interface SearchIndexItem {
  id: string;
  kind: "book" | "series" | "framework";
  mediaType?: "pdf" | "audio";
  title: string;
  author: string;
  cover: string;
  categoryId: string;
  categoryName: string;
  subCategoryName: string;
  forPlan: number;
  likes: number;
  duration: number;
  total: number;
  chapterCount: number;
  isTrending: boolean;
  updatedAt: number;
  shortDesc: string;
  keywords: string;
  matchedChapterTitles?: string[];
}

export interface SearchIndexCategory {
  id: string;
  name: string;
}

interface CachedSearchIndex {
  etag: string;
  jsonBody: string;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
let memoryCache: CachedSearchIndex | null = null;
let inFlightBuild: Promise<CachedSearchIndex> | null = null;

function cleanSnippet(text: unknown, maxLen = 180): string {
  if (typeof text !== "string") return "";
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen).trim();
}

async function buildSearchIndex(): Promise<CachedSearchIndex> {
  await connectMongo();

  const [categoriesRaw, seriesRaw, chaptersRaw] = await Promise.all([
    Category.find({})
      .select("name parentCategory order")
      .sort({ order: 1, name: 1 })
      .lean(),
    Series.find({})
      .select(
        "title description cover category subCategory type author joinedCount for chapters updatedAt"
      )
      .lean(),
    Chapter.find({})
      .select(
        "title details cover category subCategory series type for likes total duration isTrending toc updatedAt"
      )
      .lean(),
  ]);

  const categoryNameById = new Map<string, string>();
  const topCategories: SearchIndexCategory[] = [];

  for (const cat of categoriesRaw as any[]) {
    const id = String(cat._id);
    const name = String(cat.name || "").trim();
    if (name) {
      categoryNameById.set(id, name);
      if (!cat.parentCategory) {
        topCategories.push({ id, name });
      }
    }
  }

  const chapterById = new Map<string, any>();
  for (const ch of chaptersRaw as any[]) {
    chapterById.set(String(ch._id), ch);
  }

  // Track all chapter IDs that belong to any series so standalone books stay strictly standalone
  const seriesChapterIds = new Set<string>();
  const seriesItems: SearchIndexItem[] = [];

  for (const s of seriesRaw as any[]) {
    const sId = String(s._id);
    const catId = s.category ? String(s.category) : "";
    const subCatId = s.subCategory ? String(s.subCategory) : "";
    const chapterTitles: string[] = [];
    let validChapterCount = 0;

    if (Array.isArray(s.chapters)) {
      for (const chEntry of s.chapters) {
        const refId = chEntry?.content?._id || chEntry?.content || chEntry?._id;
        if (refId) {
          const refIdStr = String(refId);
          seriesChapterIds.add(refIdStr);
          if (chEntry?.contentModel === "Chapter") {
            validChapterCount += 1;
            const chDoc = chapterById.get(refIdStr);
            if (chDoc?.title) {
              chapterTitles.push(String(chDoc.title).trim());
            }
          }
        }
      }
    }

    const kind: "series" | "framework" =
      s.type === "framework" ? "framework" : "series";

    seriesItems.push({
      id: sId,
      kind,
      title: String(s.title || "").trim(),
      author: String(s.author || "READAPT").trim(),
      cover: resolveDirectCdnUrlIfMediaProxy(String(s.cover || "")),
      categoryId: catId,
      categoryName: categoryNameById.get(catId) || "",
      subCategoryName: categoryNameById.get(subCatId) || "",
      forPlan: typeof s.for === "number" ? s.for : 0,
      likes: typeof s.joinedCount === "number" ? s.joinedCount : 0,
      duration: 0,
      total: validChapterCount,
      chapterCount: validChapterCount,
      isTrending: false,
      updatedAt: s.updatedAt ? new Date(s.updatedAt).getTime() : 0,
      shortDesc: cleanSnippet(s.description, 180),
      keywords: chapterTitles.join(" • ").slice(0, 400),
      matchedChapterTitles: chapterTitles,
    });
  }

  const bookItems: SearchIndexItem[] = [];
  for (const ch of chaptersRaw as any[]) {
    const chId = String(ch._id);
    // Exclude chapters belonging to a series
    if (seriesChapterIds.has(chId) || ch.series) continue;

    const catId = ch.category ? String(ch.category) : "";
    const subCatId = ch.subCategory ? String(ch.subCategory) : "";
    const tocKeywords = Array.isArray(ch.toc)
      ? ch.toc
          .slice(0, 14)
          .map((t: any) => String(t?.title || "").trim())
          .filter(Boolean)
          .join(" ")
          .slice(0, 320)
      : "";

    bookItems.push({
      id: chId,
      kind: "book",
      mediaType: ch.type === "audio" ? "audio" : "pdf",
      title: String(ch.title || "").trim(),
      author: String(ch.author || "READAPT").trim(),
      cover: resolveDirectCdnUrlIfMediaProxy(String(ch.cover || "")),
      categoryId: catId,
      categoryName: categoryNameById.get(catId) || "",
      subCategoryName: categoryNameById.get(subCatId) || "",
      forPlan: typeof ch.for === "number" ? ch.for : 0,
      likes: typeof ch.likes === "number" ? ch.likes : 0,
      duration: typeof ch.duration === "number" ? ch.duration : 0,
      total: typeof ch.total === "number" ? ch.total : 0,
      chapterCount: 0,
      isTrending: Boolean(ch.isTrending),
      updatedAt: ch.updatedAt ? new Date(ch.updatedAt).getTime() : 0,
      shortDesc: cleanSnippet(ch.details, 180),
      keywords: tocKeywords,
    });
  }

  const items = [...bookItems, ...seriesItems];
  const payload = {
    success: true,
    generatedAt: Date.now(),
    categories: topCategories,
    items,
  };

  const jsonBody = JSON.stringify(payload);
  const etag = `"${crypto.createHash("sha1").update(jsonBody).digest("hex").slice(0, 16)}"`;

  const built: CachedSearchIndex = {
    etag,
    jsonBody,
    expiresAt: Date.now() + CACHE_TTL_MS,
  };
  memoryCache = built;
  return built;
}

export async function GET(req: NextRequest) {
  try {
    const now = Date.now();
    let cached = memoryCache && memoryCache.expiresAt > now ? memoryCache : null;

    if (!cached) {
      if (!inFlightBuild) {
        inFlightBuild = buildSearchIndex().finally(() => {
          inFlightBuild = null;
        });
      }
      cached = await inFlightBuild;
    }

    const clientEtag = req.headers.get("if-none-match");
    const commonHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      ETag: cached.etag,
      "Cache-Control": "public, s-maxage=300, stale-while-revalidate=3600",
    };

    if (clientEtag && clientEtag === cached.etag) {
      return new NextResponse(null, {
        status: 304,
        headers: commonHeaders,
      });
    }

    return new NextResponse(cached.jsonBody, {
      status: 200,
      headers: commonHeaders,
    });
  } catch (error: any) {
    console.error("Search index build error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to load search index" },
      { status: 500 }
    );
  }
}
