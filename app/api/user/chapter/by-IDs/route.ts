import "@/models/Category.model";
import "@/models/Series.model";
import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { attachSeriesMetadataToChapters } from "@/lib/seriesResolver";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";

interface ByIdsBody {
  ids: string[];
  mode?: "card" | "full";
}

export async function POST(req: Request) {
  try {
    await connectMongo();

    const body = (await req.json()) as ByIdsBody;

    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      return NextResponse.json(
        { success: false, message: "ids array is required" },
        { status: 400 }
      );
    }

    const validIds = body.ids
      .filter((id) => Types.ObjectId.isValid(id))
      .slice(0, 100);

    if (validIds.length === 0) {
      return NextResponse.json({
        success: true,
        data: [],
        chapters: [],
      });
    }

    const isCardMode = body.mode === "card";
    let query = Chapter.find({
      _id: { $in: validIds },
    });

    if (isCardMode) {
      query = query.select("-lyrics -transcript -toc -questions -qnaComments");
    }

    const [chapters, b2Token] = await Promise.all([
      query
        .populate("category")
        .populate({ path: "series", select: "title type cover", strictPopulate: false })
        .lean(),
      getB2MediaDownloadAuthToken(),
    ]);

    await attachSeriesMetadataToChapters(chapters as any[]);

    const mappedChapters = chapters.map((c: any) => {
      const legacyLen = Array.isArray(c.comments) ? c.comments.length : 0;
      const commentsCount = Math.max(Number(c.commentsCount) || 0, legacyLen);
      const rawSource = String(c.streamUrl || c.media || "").trim();
      const resolvedStreamUrl = rawSource ? buildWorkerlessB2CdnUrlSync(rawSource, b2Token) : "";
      const resolvedCover = c.cover ? resolveDirectCdnUrlIfMediaProxy(c.cover) : c.cover;

      if (isCardMode) {
        return {
          ...c,
          cover: resolvedCover,
          ...(resolvedStreamUrl ? { streamUrl: resolvedStreamUrl } : {}),
          commentsCount,
          comments: commentsCount,
          likes: Math.max(0, Number(c.likes) || 0),
        };
      }
      const rawLyrics = typeof c.lyrics === "string" ? c.lyrics : "";
      const rawTranscript = typeof c.transcript === "string" ? c.transcript : "";
      const canonicalLyrics = rawLyrics || rawTranscript;
      const copy: any = {
        ...c,
        cover: resolvedCover,
        ...(resolvedStreamUrl ? { streamUrl: resolvedStreamUrl } : {}),
        commentsCount,
        lyrics: canonicalLyrics,
      };
      if (rawTranscript && rawTranscript !== canonicalLyrics) {
        copy.transcript = rawTranscript;
      } else {
        delete copy.transcript;
      }
      return copy;
    });

    return NextResponse.json({
      success: true,
      count: mappedChapters.length,
      data: mappedChapters,
      chapters: mappedChapters,
    });
  } catch (err) {
    console.error("Get Chapters By IDs Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
