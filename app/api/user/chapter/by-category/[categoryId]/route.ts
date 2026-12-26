import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { resolveDirectCdnUrlIfMediaProxy } from "@/lib/b2";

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

    // Lightweight projection: never leak media/streamUrl or dump lyrics/transcript/toc
    const chapters = await Chapter.find({
      category: categoryId,
    })
      .select("title author cover type for total category series likes commentsCount qnaCommentsCount isTrending updatedAt createdAt")
      .populate({ path: "series", select: "_id title type", strictPopulate: false })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    const mappedChapters = chapters.map((c: any) => ({
      ...c,
      cover: c.cover ? resolveDirectCdnUrlIfMediaProxy(c.cover) : c.cover,
    }));

    return NextResponse.json(
      {
        success: true,
        data: {
          count: mappedChapters.length,
          chapters: mappedChapters,
        },
      },
      { headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" } }
    );
  } catch (err) {
    console.error("Get Chapters By Category Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
