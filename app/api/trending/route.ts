import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { Series } from "@/models/Series.model";
import "@/models/Category.model";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";

export const dynamic = "force-dynamic";

interface CachedTrendingPayload {
  etag: string;
  jsonBody: string;
  expiresAt: number;
}

const CACHE_TTL_MS = 30_000; // 30s in-memory + CDN s-maxage
const MAX_ITEMS = 15;

let memoryCache: CachedTrendingPayload | null = null;
let inFlightBuild: Promise<CachedTrendingPayload> | null = null;

function toPositiveInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function buildTrendingPayload(): Promise<CachedTrendingPayload> {
  await connectMongo();

  // Trust atomic Series.joinedCount instead of scanning User.joinedSeries on every cache refresh.
  const [b2Token, seriesAgg, rawTrending] = await Promise.all([
    getB2MediaDownloadAuthToken(),
    Series.aggregate([
      {
        $project: {
          _id: 1,
          title: 1,
          author: 1,
          cover: 1,
          type: 1,
          for: 1,
          updatedAt: 1,
          joinedCount: { $ifNull: ["$joinedCount", 0] },
          chapterCount: {
            $size: {
              $filter: {
                input: { $ifNull: ["$chapters", []] },
                as: "ch",
                cond: {
                  $or: [
                    { $eq: ["$$ch.contentModel", "Chapter"] },
                    { $not: ["$$ch.contentModel"] },
                  ],
                },
              },
            },
          },
          chapterIds: {
            $map: {
              input: { $ifNull: ["$chapters", []] },
              as: "ch",
              in: "$$ch.content",
            },
          },
        },
      },
    ]),
    Chapter.find({
      isTrending: true,
      $or: [{ series: null }, { series: { $exists: false } }],
    })
      .select(
        "_id title author cover type for category media streamUrl likes comments commentsCount qnaCommentsCount updatedAt"
      )
      .sort({ likes: -1, updatedAt: -1 })
      .limit(40)
      .populate("category", "_id name")
      .lean(),
  ]);

  const seriesChapterIds = new Set<string>();
  const seriesWithLiveCounts = (seriesAgg as any[]).map((s) => {
    if (Array.isArray(s?.chapterIds)) {
      for (const chId of s.chapterIds) {
        if (chId) seriesChapterIds.add(String(chId));
      }
    }
    return {
      ...s,
      joinedCount: toPositiveInt(s.joinedCount),
    };
  });

  const topSeries = seriesWithLiveCounts
    .filter((s) => toPositiveInt(s?.joinedCount) > 0)
    .sort((a, b) => {
      const joinedDiff = toPositiveInt(b.joinedCount) - toPositiveInt(a.joinedCount);
      if (joinedDiff !== 0) return joinedDiff;
      return toPositiveInt(b.chapterCount) - toPositiveInt(a.chapterCount);
    })
    .slice(0, MAX_ITEMS)
    .map((s) => ({
      _id: String(s._id),
      title: String(s.title || ""),
      author: String(s.author || "READAPT"),
      cover: resolveDirectCdnUrlIfMediaProxy(String(s.cover || "")),
      type: String(s.type || "normal"),
      for: toPositiveInt(s.for),
      joinedCount: toPositiveInt(s.joinedCount),
      chapterCount: toPositiveInt(s.chapterCount),
    }));

  const normalizedStandalone = (rawTrending as any[])
    .filter((ch) => ch?._id && !seriesChapterIds.has(String(ch._id)))
    .map((ch) => {
      const legacyCommentCount = Array.isArray(ch.comments) ? ch.comments.length : 0;
      const commentsCount = Math.max(toPositiveInt(ch.commentsCount), legacyCommentCount);
      const likes = toPositiveInt(ch.likes);
      const categoryObj =
        ch.category && typeof ch.category === "object" && ch.category.name
          ? { _id: String(ch.category._id), name: String(ch.category.name) }
          : null;

      const reqPlan = toPositiveInt(ch.for);
      const rawMedia = String(ch.streamUrl || ch.media || "").trim();

      return {
        _id: String(ch._id),
        title: String(ch.title || ""),
        author: String(ch.author || "READAPT"),
        cover: resolveDirectCdnUrlIfMediaProxy(String(ch.cover || "")),
        ...(reqPlan === 0 && rawMedia
          ? { streamUrl: buildWorkerlessB2CdnUrlSync(rawMedia, b2Token) }
          : {}),
        type: String(ch.type || "pdf"),
        for: reqPlan,
        category: categoryObj,
        categoryName: categoryObj?.name || "",
        likes,
        commentsCount,
        comments: commentsCount,
        qnaCommentsCount: toPositiveInt(ch.qnaCommentsCount),
        updatedAt: ch.updatedAt ? new Date(ch.updatedAt).toISOString() : undefined,
      };
    });

  const engaged = normalizedStandalone.filter((b) => b.likes + b.commentsCount > 0);
  let booksCandidate = engaged;
  if (booksCandidate.length < 5) {
    const seenIds = new Set(booksCandidate.map((b) => b._id));
    const remaining = normalizedStandalone.filter((b) => !seenIds.has(b._id));
    booksCandidate = [...booksCandidate, ...remaining];
  }

  const topBooks = booksCandidate
    .sort((a, b) => {
      const likeDiff = b.likes - a.likes;
      if (likeDiff !== 0) return likeDiff;
      const commentDiff = b.commentsCount - a.commentsCount;
      if (commentDiff !== 0) return commentDiff;
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return bTime - aTime;
    })
    .slice(0, MAX_ITEMS);

  const payload = {
    success: true,
    generatedAt: Date.now(),
    data: {
      trending: topBooks,
      series: topSeries,
    },
  };

  const jsonBody = JSON.stringify(payload);
  const etag = `"${crypto.createHash("sha1").update(jsonBody).digest("hex").slice(0, 16)}"`;

  const built: CachedTrendingPayload = {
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
        inFlightBuild = buildTrendingPayload().finally(() => {
          inFlightBuild = null;
        });
      }
      cached = await inFlightBuild;
    }

    const clientEtag = req.headers.get("if-none-match");
    const commonHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      ETag: cached.etag,
      "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120",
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
  } catch (err: any) {
    console.error("Trending endpoint error:", err);
    return NextResponse.json(
      { success: false, message: "Failed to load trending content" },
      { status: 500 }
    );
  }
}
