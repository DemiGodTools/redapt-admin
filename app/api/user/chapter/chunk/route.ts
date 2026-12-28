import { NextResponse } from "next/server";
import { Chapter } from "@/models/Chapter.model";
import connectMongo from "@/lib/connectMongo";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";

const LIMIT = 15;

export async function GET(req: Request) {
  try {
    await connectMongo();

    const { searchParams } = new URL(req.url);
    const page = Math.max(Number(searchParams.get("page")) || 1, 1);
    const skip = (page - 1) * LIMIT;

    const [authResult, b2Token, chapters, total] = await Promise.all([
      getVerifiedUserAndEntitlement(req),
      getB2MediaDownloadAuthToken(),
      Chapter.find()
        .select("-lyrics -transcript -toc -sources -comments -qnaComments -questions")
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(LIMIT)
        .lean(),

      Chapter.countDocuments(),
    ]);

    const userPlan = Number(authResult?.effectivePlan) || 0;
    const mappedChapters = (chapters as any[]).map((ch) => {
      const reqPlan = Number(ch.for) || 0;
      const canStream = userPlan >= reqPlan;
      const rawMedia = String(ch.streamUrl || ch.media || "").trim();
      const next: any = {
        ...ch,
        ...(ch.cover ? { cover: resolveDirectCdnUrlIfMediaProxy(ch.cover) } : {}),
        ...(ch.image ? { image: resolveDirectCdnUrlIfMediaProxy(ch.image) } : {}),
      };
      if (canStream && rawMedia) {
        next.streamUrl = buildWorkerlessB2CdnUrlSync(rawMedia, b2Token);
      } else {
        delete next.media;
        delete next.streamUrl;
      }
      return next;
    });

    return NextResponse.json(
      {
        success: true,
        data: {
          page,
          limit: LIMIT,
          hasMore: skip + mappedChapters.length < total,
          chapters: mappedChapters,
        },
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    console.error("Latest Chapters Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
