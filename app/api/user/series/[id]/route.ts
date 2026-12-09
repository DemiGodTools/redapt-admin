import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import connectMongo from "@/lib/connectMongo";
import { ISeriesContent } from "@/types/Series";
import "@/models/Question.model";
import "@/models/Category.model";
import "@/models/Chapter.model";
import "@/models/User.model";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectMongo();
    const { id } = await params;

    // Every chapter's full document used to be populated here, including
    // lyrics/transcript/TOC/questions. Keep payload bounded: slice recent 30
    // joinedBy members for avatar/preview while computing exact joinedCount in DB.
    const [series, liveJoinedCount]: [any, number] = await Promise.all([
      Series.findById(id)
        .select({ joinedBy: { $slice: -30 } })
        .populate({ path: "category", select: "name", strictPopulate: false })
        .populate({
          path: "chapters.content",
          select: "title cover type for author media total questions series likes comments commentsCount qnaComments qnaCommentsCount",
          strictPopulate: false,
        })
        .populate({
          path: "recommendationBookId",
          select: "title cover type for author media total category series likes comments commentsCount qnaComments qnaCommentsCount",
          strictPopulate: false,
        })
        .populate({
          path: "joinedBy",
          select: "_id name userId image imageSm",
        })
        .lean(),
      Types.ObjectId.isValid(id)
        ? User.countDocuments({ joinedSeries: new Types.ObjectId(id) })
        : Promise.resolve(0),
    ]);

    if (!series) {
      return NextResponse.json(
        { success: false, message: "Series not found" },
        { status: 404 }
      );
    }

    if (Array.isArray(series.joinedBy)) {
      series.joinedBy = series.joinedBy.filter(Boolean).reverse();
    }

    const exactJoinedCount = Math.max(0, Number(liveJoinedCount) || 0);
    if (Number(series.joinedCount) !== exactJoinedCount && Types.ObjectId.isValid(id)) {
      Series.updateOne(
        { _id: new Types.ObjectId(id) },
        { $set: { joinedCount: exactJoinedCount } }
      ).catch(() => {});
    }
    series.joinedCount = exactJoinedCount;

    // 🔢 ensure items are ordered and chapters have synchronized lyrics
    if (Array.isArray(series.chapters)) {
      series.chapters.forEach((item: any) => {
        if (item?.content && typeof item.content === "object") {
          const lyricsVal = item.content.lyrics || item.content.transcript || "";
          item.content.lyrics = lyricsVal;
          item.content.transcript = lyricsVal;
        }
      });
      series.items = (series.chapters as ISeriesContent[]).sort(
        (a, b) => a.order - b.order
      );
    }

    return NextResponse.json({
      success: true,
      data: series,
    });
  } catch (err) {
    console.error("Get Series Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
