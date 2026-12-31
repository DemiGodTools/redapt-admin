import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Series } from "@/models/Series.model";
import { Chapter } from "@/models/Chapter.model"; // Population ke liye zaroori hai
import {
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";
import "@/models/Category.model";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET: Fetch all series with populated fields
export async function GET() {
  try {
    await connectMongo();
    const [series] = await Promise.all([
      Series.find({})
        .select("-joinedBy")
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("recommendationBookId", "title cover media")
        .populate({
          path: "chapters.content",
          select: "title type cover isProtected author",
        })
        .sort({ createdAt: -1 })
        .lean(),
      getB2MediaDownloadAuthToken(),
    ]);

    const resolvedSeries = (series as any[]).map((s) => ({
      ...s,
      ...(s.cover ? { cover: resolveDirectCdnUrlIfMediaProxy(s.cover) } : {}),
      ...(s.recommendationBookId && typeof s.recommendationBookId === "object"
        ? {
            recommendationBookId: {
              ...s.recommendationBookId,
              ...(s.recommendationBookId.cover
                ? { cover: resolveDirectCdnUrlIfMediaProxy(s.recommendationBookId.cover) }
                : {}),
            },
          }
        : {}),
      ...(Array.isArray(s.chapters)
        ? {
            chapters: s.chapters.map((entry: any) =>
              entry?.content && typeof entry.content === "object" && entry.content.cover
                ? {
                    ...entry,
                    content: {
                      ...entry.content,
                      cover: resolveDirectCdnUrlIfMediaProxy(entry.content.cover),
                    },
                  }
                : entry
            ),
          }
        : {}),
    }));

    return NextResponse.json(
      { success: true, data: resolvedSeries },
      { headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120" } }
    );
  } catch (error: any) {
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to fetch series" },
      { status: 500 }
    );
  }
}

// DELETE: Delete a series by ID
export async function DELETE(req: NextRequest) {
  try {
    await connectMongo();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id || !Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, message: "Valid Series ID required" }, { status: 400 });
    }

    await Series.findByIdAndDelete(id);
    
    // Cleanup: Remove this series reference from any chapters
    await Chapter.updateMany(
      { series: new Types.ObjectId(id) },
      { $set: { series: null } }
    );

    return NextResponse.json({ success: true, message: "Series deleted successfully" });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to delete series" },
      { status: 500 }
    );
  }
}