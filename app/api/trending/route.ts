import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import "@/models/Category.model";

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

  // Compute live joinedCount from indexed User.joinedSeries so deleted/ghost IDs
  // in Series.joinedBy never inflate counts.
  const [seriesAgg, liveJoinedAgg, rawTrending] = await Promise.all([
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
    User.aggregate([
      { $match: { joinedSeries: { $ne: null } } },
      { $group: { _id: "$joinedSeries", count: { $sum: 1 } } },
    ]),
    Chapter.find({
      isTrending: true,
      $or: [{ series: null }, { series: { $exists: false } }],
    })
      .select(
        "_id title author cover type for category likes comments commentsCount qnaCommentsCount updatedAt"
      )
      .sort({ likes: -1, updatedAt: -1 })
      .limit(40)
      .populate("category", "_id name")
      .lean(),
  ]);

  const liveJoinedMap = new Map<string, number>();
  for (const row of liveJoinedAgg as any[]) {
    if (row?._id) {
      liveJoinedMap.set(String(row._id), toPositiveInt(row.count));
    }
  }

  // Self-heal any drifted Series.joinedCount in the background
  const healOps: any[] = [];
  const seriesChapterIds = new Set<string>();
  const seriesWithLiveCounts = (seriesAgg as any[]).map((s) => {
    const idStr = String(s._id);
    const liveJoined = liveJoinedMap.get(idStr) ?? 0;
    if (toPositiveInt(s.joinedCount) !== liveJoined) {
      healOps.push({
        updateOne: {
          filter: { _id: s._id },
          update: { $set: { joinedCount: liveJoined } },
        },
      });
    }
    if (Array.isArray(s?.chapterIds)) {
      for (const chId of s.chapterIds) {
        if (chId) seriesChapterIds.add(String(chId));
      }
    }
    return {
      ...s,
      joinedCount: liveJoined,
    };
  });

  if (healOps.length > 0) {
    Series.bulkWrite(healOps, { ordered: false }).catch(() => {});
  }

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
      cover: String(s.cover || ""),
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

      return {
        _id: String(ch._id),
        title: String(ch.title || ""),
        author: String(ch.author || "READAPT"),
        cover: String(ch.cover || ""),
        type: String(ch.type || "pdf"),
        for: toPositiveInt(ch.for),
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
