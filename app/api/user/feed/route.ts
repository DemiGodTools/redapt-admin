import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { Types } from "mongoose";
import { User } from "@/models/User.model";
import { Chapter } from "@/models/Chapter.model";
import "@/models/Category.model";
import "@/models/Series.model";
import { Series } from "@/models/Series.model";
import { Thought } from "@/models/Thought.model";
import { Banner } from "@/models/Banner.model";
import { IS_EARLY_ACCESS_FREE } from "@/lib/verifyUserEntitlement";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";
import {
  checkDistributedRateLimit,
  getAuthenticatedUser,
  getClientIp,
} from "@/lib/userAuth";

// Lightweight 2-minute in-memory cache for shared non-user-specific catalog data
// Keeps warm Vercel lambdas fast (~1ms) while keeping user likes/profile 100% live
let sharedFeedCache: {
  series: any[];
  thought: any;
  customBanners: any[];
  expiresAt: number;
} | null = null;
let sharedFeedInFlight: Promise<{
  series: any[];
  thought: any;
  customBanners: any[];
  expiresAt: number;
}> | null = null;

function normalizeChapterStatsForFeed(ch: any, userPlan = 3, b2Token?: string | null) {
  if (!ch || typeof ch !== "object") return ch;
  const legacyCommentCount = Array.isArray(ch.comments) ? ch.comments.length : 0;
  const legacyQnaCount = Array.isArray(ch.qnaComments) ? ch.qnaComments.length : 0;
  const commentsCount = Math.max(Number(ch.commentsCount) || 0, legacyCommentCount);
  const qnaCommentsCount = Math.max(Number(ch.qnaCommentsCount) || 0, legacyQnaCount);
  const reqPlan = Number(ch.for) || 0;
  const canStream = userPlan >= reqPlan;
  return {
    ...ch,
    ...(ch.cover ? { cover: resolveDirectCdnUrlIfMediaProxy(ch.cover) } : {}),
    ...(ch.image ? { image: resolveDirectCdnUrlIfMediaProxy(ch.image) } : {}),
    ...(ch.media && canStream
      ? { streamUrl: buildWorkerlessB2CdnUrlSync(ch.media, b2Token) }
      : {}),
    likes: Math.max(0, Number(ch.likes) || 0),
    commentsCount,
    qnaCommentsCount,
    comments: commentsCount,
    qnaComments: qnaCommentsCount,
  };
}

async function getSharedFeedCatalog() {
  const now = Date.now();
  if (sharedFeedCache && sharedFeedCache.expiresAt > now) {
    return sharedFeedCache;
  }
  if (sharedFeedInFlight) {
    return sharedFeedInFlight;
  }

  sharedFeedInFlight = (async () => {
    const [rawSeries, thought, customBanners] = await Promise.all([
      Series.find({})
        .select(
          "title description joinedCount chapters for cover category subCategory type author recommendationBookId recommendationText"
        )
        .lean(),
      Thought.findOne({}).sort({ updatedAt: -1 }).lean(),
      Banner.find({ isActive: true })
        .sort({ order: 1, createdAt: -1 })
        .populate("series", "title cover type for author chapters category")
        .populate("chapter", "title cover type author duration total for category")
        .lean()
        .catch(() => [] as any[]),
    ]);

    const series = rawSeries.map((s: any) => {
      const joinedCount = Math.max(0, Number(s?.joinedCount) || 0);
      const chapterCount = Array.isArray(s?.chapters)
        ? s.chapters.filter(
            (ch: any) => ch?.contentModel === "Chapter" || (!ch?.contentModel && ch?.content)
          ).length
        : 0;
      return {
        ...s,
        ...(s.cover ? { cover: resolveDirectCdnUrlIfMediaProxy(s.cover) } : {}),
        joinedCount,
        chapterCount,
      };
    });

    const fresh = {
      series,
      thought,
      customBanners,
      expiresAt: Date.now() + 60_000, // 60 seconds
    };
    sharedFeedCache = fresh;
    return fresh;
  })().finally(() => {
    sharedFeedInFlight = null;
  });

  return sharedFeedInFlight;
}

export async function GET(req: NextRequest) {
  try {
    await connectMongo();

    const authUser = await getAuthenticatedUser(req);
    const email = authUser?.email || null;
    const rateKey = email ? `feed:u:${email}` : `feed:ip:${getClientIp(req)}`;
    const rate = await checkDistributedRateLimit(rateKey, 30, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many feed requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    // Run live user lookup in parallel with cached shared catalog
    const [user, sharedCatalog] = await Promise.all([
      email ? User.findOne({ email }).select("likes joinedSeries subscription").lean() : Promise.resolve(null),
      getSharedFeedCatalog(),
    ]);
    const { series, thought, customBanners } = sharedCatalog;

    let topCategories: Types.ObjectId[] = [];

    if (user && Array.isArray((user as any).likes) && (user as any).likes.length) {
      const categoryAgg = await Chapter.aggregate([
        { $match: { _id: { $in: (user as any).likes } } },
        {
          $group: {
            _id: "$category",
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 3 },
      ]);

      topCategories = categoryAgg.map((c) => c._id);
    }

    let personalizedChapters = topCategories.length
      ? await Chapter.find({
          category: { $in: topCategories },
        })
          .select("-lyrics -transcript -toc -questions")
          .sort({ updatedAt: -1 })
          .limit(10)
          .populate("category")
          .lean()
      : [];

    if (personalizedChapters.length < 10) {
      const needed = 10 - personalizedChapters.length;

      const existingIds = personalizedChapters.map((ch) => ch._id);

      const topLikedChapters = await Chapter.aggregate([
        {
          $match: {
            _id: { $nin: existingIds },
          },
        },
        { $sort: { likes: -1, updatedAt: -1 } },
        { $limit: needed },
        {
          $project: {
            lyrics: 0,
            transcript: 0,
            toc: 0,
            sources: 0,
            comments: 0,
            qnaComments: 0,
            questions: 0,
          },
        },
      ]);

      if (topLikedChapters.length) {
        const populatedTopLiked = await Chapter.populate(topLikedChapters, {
          path: "category",
        });

        personalizedChapters = [...personalizedChapters, ...populatedTopLiked];
      }
    }

    const seriesChapterIds = new Set<string>();
    series.forEach((s: any) => {
      if (Array.isArray(s?.chapters)) {
        s.chapters.forEach((chObj: any) => {
          const cId = chObj?.content?._id || chObj?.content || chObj?._id;
          if (cId) seriesChapterIds.add(String(cId));
        });
      }
    });

    const seriesChapterObjectIds = Array.from(seriesChapterIds)
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const standaloneMatch = {
      $and: [
        { $or: [{ series: null }, { series: { $exists: false } }] },
        ...(seriesChapterObjectIds.length > 0 ? [{ _id: { $nin: seriesChapterObjectIds } }] : []),
      ],
    };

    const userPlan = IS_EARLY_ACCESS_FREE ? 3 : ((user as any)?.subscription?.plan ?? 0);

    // Feed cards never render lyrics/transcript/TOC/questions, so leave those
    // payload-heavy fields in the database.
    const FEED_FIELDS = "-lyrics -transcript -toc -questions";

    const [trendingChapters, available] = await Promise.all([
      Chapter.find({
        isTrending: true,
        ...standaloneMatch,
      })
        .select(FEED_FIELDS)
        .sort({ likes: -1, updatedAt: -1 })
        .limit(30)
        .populate("category")
        .lean(),
      Chapter.find({
        for: { $lte: userPlan },
        ...standaloneMatch,
      })
        .select(FEED_FIELDS)
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean(),
    ]);

    // ⚡ 2. Curated high-impact banners in exact 3:4 format expected by BannerSlider.tsx
    const banners = customBanners.length > 0
      ? customBanners.map((b: any) => {
          let bannerType = "standalone_book";
          if (b.type === "series" || b.redirectionType === "series") {
            bannerType = "series";
          } else if (
            b.redirectionType === "screen" ||
            b.redirectionType === "page" ||
            b.targetModel === "Screen" ||
            [
              "downloads",
              "trending",
              "subscription",
              "upgrade",
              "profile",
              "liked",
              "recent_reads",
            ].includes(b.redirectionType)
          ) {
            bannerType = "screen";
          } else if (b.type === "custom" && (b.redirectionType === "none" || !b.redirectionType)) {
            bannerType = "announcement";
          } else if (b.redirectionType === "chapter" || b.type === "chapter") {
            bannerType = "standalone_book";
          }

          const targetScreen =
            b.targetScreen ||
            (
              [
                "downloads",
                "trending",
                "subscription",
                "upgrade",
                "profile",
                "liked",
                "recent_reads",
              ].includes(b.redirectionType)
                ? b.redirectionType
                : b.targetModel === "Screen"
                ? b.targetId
                : null
            );

          const targetId =
            b.targetId ||
            (b.series?._id ? String(b.series._id) : null) ||
            (b.chapter?._id ? String(b.chapter._id) : null) ||
            targetScreen ||
            String(b._id);

          return {
            _id: String(b._id),
            bannerId: String(b._id),
            id: String(b._id),
            bannerType,
            redirectionType: b.redirectionType,
            targetId: targetId ? String(targetId) : null,
            targetModel:
              b.targetModel ||
              (bannerType === "series"
                ? "Series"
                : bannerType === "standalone_book"
                ? "Chapter"
                : bannerType === "screen"
                ? "Screen"
                : null),
            targetScreen: targetScreen ? String(targetScreen) : null,
            title: b.title,
            subText:
              b.subtitle ||
              (b.type === "series"
                ? `${b.series?.chapters?.length || 0} Chapters • Curated Series`
                : b.author
                ? `By ${b.author}`
                : "Readapt Curators"),
            subtitle: b.subtitle || "",
            author: b.author || b.chapter?.author || b.series?.author || "Readapt Curators",
            cover: resolveDirectCdnUrlIfMediaProxy(b.image),
            image: resolveDirectCdnUrlIfMediaProxy(b.image),
            category:
              b.category ||
              b.chapter?.category?.name ||
              b.series?.category?.name ||
              "Spotlight",
            type: b.type === "series" ? "series" : (b.chapter?.type || "book"),
            for: b.chapter?.for ?? b.series?.for ?? 0,
            isFramework: Boolean(b.series?.type === "framework"),
            action:
              b.redirectionType === "none"
                ? "toast"
                : targetScreen || undefined,
          };
        })
      : (() => {
          const seriesChapterIds = new Set<string>();
          series.forEach((s: any) => {
            if (Array.isArray(s?.chapters)) {
              s.chapters.forEach((chObj: any) => {
                const cId = chObj?.content?._id || chObj?.content || chObj?._id;
                if (cId) seriesChapterIds.add(String(cId));
              });
            }
          });

          const standaloneTrending = trendingChapters.filter(
            (ch: any) => !seriesChapterIds.has(String(ch._id)) && !ch.series
          );

          if (standaloneTrending.length > 0) {
            return standaloneTrending.slice(0, 6).map((ch: any) => ({
              ...ch,
              bannerType: "standalone_book",
              redirectionType: "chapter",
              targetId: String(ch._id),
              targetModel: "Chapter",
              cover: resolveDirectCdnUrlIfMediaProxy(ch.cover || ch.image),
              image: resolveDirectCdnUrlIfMediaProxy(ch.cover || ch.image),
              subText: `By ${ch.author || "Readapt Curators"}`,
            }));
          }

          const standalonePersonalized = personalizedChapters.filter(
            (ch: any) => !seriesChapterIds.has(String(ch._id)) && !ch.series
          );

          return standalonePersonalized.slice(0, 6).map((ch: any) => ({
            ...ch,
            bannerType: "standalone_book",
            redirectionType: "chapter",
            targetId: String(ch._id),
            targetModel: "Chapter",
            cover: resolveDirectCdnUrlIfMediaProxy(ch.cover || ch.image),
            image: resolveDirectCdnUrlIfMediaProxy(ch.cover || ch.image),
            subText: `By ${ch.author || "Readapt Curators"}`,
          }));
        })();

    const b2Token = await getB2MediaDownloadAuthToken();

    const normalizedPersonalized = personalizedChapters.map((ch: any) =>
      normalizeChapterStatsForFeed(ch, userPlan, b2Token)
    );
    const normalizedTrending = trendingChapters.map((ch: any) =>
      normalizeChapterStatsForFeed(ch, userPlan, b2Token)
    );
    const normalizedAvailable = available.map((ch: any) =>
      normalizeChapterStatsForFeed(ch, userPlan, b2Token)
    );

    const response = NextResponse.json({
      success: true,
      data: {
        banners,
        personalized: normalizedPersonalized,
        trending: normalizedTrending,
        series,
        available: normalizedAvailable,
        thought: thought || null,
      },
    });
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  } catch (err: any) {
    console.error("Feed error:", err);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "FEED_FAILED" },
      { status: 500 },
    );
  }
}
