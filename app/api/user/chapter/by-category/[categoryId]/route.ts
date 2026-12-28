import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";

interface Params {
  params: Promise<{
    categoryId: string;
  }>;
}

export async function GET(req: Request, { params }: Params) {
  try {
    await connectMongo();

    const { categoryId } = await params;

    if (!Types.ObjectId.isValid(categoryId)) {
      return NextResponse.json(
        { success: false, message: "Invalid category id" },
        { status: 400 }
      );
    }

    const { searchParams } = new URL(req.url);
    const rawLimit = Number(searchParams.get("limit"));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 60) : 24;

    const hasAuthHeader = Boolean(
      req.headers.get("authorization") || req.headers.get("Authorization")
    );

    // Fetch entitlement in parallel so entitled users receive direct signed CDN streamUrl
    // while keeping public unauthenticated responses safe (only free for===0 chapters get streamUrl).
    const [authResult, b2Token, chapters] = await Promise.all([
      getVerifiedUserAndEntitlement(req),
      getB2MediaDownloadAuthToken(),
      Chapter.find({
        category: categoryId,
      })
        .select("title author cover type for total category series likes commentsCount qnaCommentsCount media streamUrl isTrending updatedAt createdAt")
        .populate({ path: "series", select: "_id title type", strictPopulate: false })
        .sort({ updatedAt: -1 })
        .limit(limit)
        .lean(),
    ]);

    const userPlan = Number(authResult?.effectivePlan) || 0;
    const mappedChapters = chapters.map((c: any) => {
      const reqPlan = Number(c.for) || 0;
      const canStream = userPlan >= reqPlan;
      const rawMedia = String(c.streamUrl || c.media || "").trim();
      const { media: _media, streamUrl: _streamUrl, ...rest } = c;
      return {
        ...rest,
        cover: c.cover ? resolveDirectCdnUrlIfMediaProxy(c.cover) : c.cover,
        ...(canStream && rawMedia
          ? { streamUrl: buildWorkerlessB2CdnUrlSync(rawMedia, b2Token) }
          : {}),
      };
    });

    return NextResponse.json(
      {
        success: true,
        data: {
          count: mappedChapters.length,
          chapters: mappedChapters,
        },
      },
      {
        headers: {
          "Cache-Control": hasAuthHeader
            ? "private, no-store"
            : "public, s-maxage=60, stale-while-revalidate=300",
        },
      }
    );
  } catch (err) {
    console.error("Get Chapters By Category Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
