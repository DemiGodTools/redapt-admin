import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { Types } from "mongoose";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import connectMongo from "@/lib/connectMongo";
import { ISeriesContent } from "@/types/Series";
import { checkDistributedRateLimit, getClientIp } from "@/lib/userAuth";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  getB2MediaUrl,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";
import "@/models/Question.model";
import "@/models/Category.model";
import "@/models/Chapter.model";
import "@/models/User.model";

const PREVIEW_MEMBERS_LIMIT = 5;

function resolveMemberAvatar(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return "";
  if (trimmed.startsWith("data:")) return trimmed;
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("/api/media/")
  ) {
    return resolveDirectCdnUrlIfMediaProxy(trimmed);
  }
  return resolveDirectCdnUrlIfMediaProxy(getB2MediaUrl(trimmed));
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const rate = await checkDistributedRateLimit(
      `series_detail:${getClientIp(req)}`,
      60,
      60_000
    );
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    await connectMongo();
    const { id } = await params;

    if (!id || !Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid series id" },
        { status: 400 }
      );
    }

    const seriesObjectId = new Types.ObjectId(id);

    // Fetch entitlement, series (without heavy joinedBy array), and top 5 active member avatars in parallel.
    // Trusts atomic Series.joinedCount instead of scanning User.countDocuments on every read.
    const [authResult, b2Token, series, recentMembers]: [any, string | null, any, any[]] = await Promise.all([
      getVerifiedUserAndEntitlement(req),
      getB2MediaDownloadAuthToken(),
      Series.findById(seriesObjectId)
        .select("-joinedBy")
        .populate({ path: "category", select: "name", strictPopulate: false })
        .populate({
          path: "chapters.content",
          select: "title cover type for author total questions series media streamUrl likes commentsCount qnaCommentsCount",
          strictPopulate: false,
        })
        .populate({
          path: "recommendationBookId",
          select: "title cover type for author total category series media streamUrl likes commentsCount qnaCommentsCount",
          strictPopulate: false,
        })
        .lean(),
      User.find({
        joinedSeries: seriesObjectId,
        deletionStatus: { $ne: "PENDING_DELETION" },
      })
        .select("_id name userId imageSm image")
        .sort({ _id: -1 })
        .limit(PREVIEW_MEMBERS_LIMIT)
        .lean(),
    ]);

    const userPlan = Number(authResult?.effectivePlan) || 0;

    if (!series) {
      return NextResponse.json(
        { success: false, message: "Series not found" },
        { status: 404 }
      );
    }

    series.joinedBy = (recentMembers || []).map((m: any) => {
      const avatar = resolveMemberAvatar(m.imageSm || m.image);
      return {
        _id: String(m._id),
        name: m.name || "Readapt Reader",
        userId: m.userId || "",
        imageSm: avatar,
        image: avatar,
      };
    });

    series.joinedCount = Math.max(
      series.joinedBy.length,
      Number(series.joinedCount) || 0
    );

    if (series.cover) {
      series.cover = resolveDirectCdnUrlIfMediaProxy(series.cover);
    }

    if (series.recommendationBookId && typeof series.recommendationBookId === "object") {
      if (series.recommendationBookId.cover) {
        series.recommendationBookId.cover = resolveDirectCdnUrlIfMediaProxy(
          series.recommendationBookId.cover
        );
      }
      const reqPlan = Number(series.recommendationBookId.for) || 0;
      const rawMedia = String(
        series.recommendationBookId.streamUrl || series.recommendationBookId.media || ""
      ).trim();
      delete series.recommendationBookId.media;
      if (userPlan >= reqPlan && rawMedia) {
        series.recommendationBookId.streamUrl = buildWorkerlessB2CdnUrlSync(rawMedia, b2Token);
      } else {
        delete series.recommendationBookId.streamUrl;
      }
      series.recommendationBookId.isLocked = reqPlan > userPlan;
    }

    if (Array.isArray(series.chapters)) {
      const sortedEntries = (series.chapters as ISeriesContent[])
        .map((entry: any) => {
          const content = entry?.content;
          if (content && typeof content === "object") {
            if (content.cover) content.cover = resolveDirectCdnUrlIfMediaProxy(content.cover);
            const reqPlan = Number(content.for) || 0;
            const rawMedia = String(content.streamUrl || content.media || "").trim();
            delete content.media;
            if (userPlan >= reqPlan && rawMedia) {
              content.streamUrl = buildWorkerlessB2CdnUrlSync(rawMedia, b2Token);
            } else {
              delete content.streamUrl;
            }
            content.isLocked = reqPlan > userPlan;
            content.order = Number(entry?.order ?? 0);
          }
          return entry;
        })
        .sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0));

      // Keep both chapters and items sorted by order for consistent client reads
      series.chapters = sortedEntries;
      series.items = sortedEntries;
    }

    const hasAuthHeader = Boolean(req.headers.get("authorization") || req.headers.get("Authorization"));
    const payload = {
      success: true,
      data: series,
    };

    const jsonBody = JSON.stringify(payload);
    const etag = `"${crypto.createHash("sha1").update(jsonBody).digest("hex").slice(0, 16)}"`;
    const commonHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      ETag: etag,
      "Cache-Control": hasAuthHeader
        ? "private, no-store"
        : "public, s-maxage=30, stale-while-revalidate=120",
    };

    const clientEtag = req.headers.get("if-none-match");
    if (clientEtag && clientEtag === etag) {
      return new NextResponse(null, { status: 304, headers: commonHeaders });
    }

    return new NextResponse(jsonBody, { status: 200, headers: commonHeaders });
  } catch (err) {
    console.error("Get Series Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
