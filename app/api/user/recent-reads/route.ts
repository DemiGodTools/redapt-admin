import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import "@/models/Chapter.model";
import "@/models/Category.model";
import { getAuthenticatedUser } from "@/lib/userAuth";
import { attachSeriesMetadataToChapters } from "@/lib/seriesResolver";

async function getEmailFromRequest(req: NextRequest): Promise<string | null> {
  const authUser = await getAuthenticatedUser(req);
  return authUser?.email || null;
}

export async function GET(req: NextRequest) {
  try {
    const email = await getEmailFromRequest(req);
    if (!email) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectMongo();
    const user = await User.findOne({ email })
      .populate({
        path: "recentReads.chapter",
        populate: [
          { path: "category" },
          { path: "series", select: "title type cover", strictPopulate: false },
        ],
      })
      .select("recentReads")
      .lean();

    if (!user) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    const validRecentChapters = ((user as any).recentReads || [])
      .map((r: any) => r?.chapter)
      .filter((c: any) => c && typeof c === "object");
    if (validRecentChapters.length > 0) {
      await attachSeriesMetadataToChapters(validRecentChapters);
    }

    // Format for app consumption
    const formatted = ((user as any).recentReads || [])
      .filter((r: any) => Boolean(r.chapter))
      .map((r: any) => ({
        content: r.chapter,
        readtill: String(r.readtill || "1"),
        total: String(r.total || "1"),
        readAt: r.readAt ? new Date(r.readAt).toISOString() : new Date().toISOString(),
      }));

    const response = NextResponse.json({ success: true, data: formatted });
    response.headers.set("Cache-Control", "private, max-age=10, stale-while-revalidate=30");
    return response;
  } catch (error) {
    console.error("GET recent-reads error:", error);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "RECENT_READS_FAILED" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getEmailFromRequest(req);
    if (!email) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const { chapterId, readtill, total } = await req.json();
    if (!chapterId) {
      return NextResponse.json({ success: false, message: "chapterId is required" }, { status: 400 });
    }

    await connectMongo();
    const user = await User.findOne({ email }).select("recentReads");
    if (!user) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    const rawList: any[] = user.recentReads || [];
    const existingEntry = rawList.find(
      (item: any) => String(item.chapter?._id || item.chapter) === String(chapterId)
    );
    const existingReadtillNum = existingEntry ? parseInt(String(existingEntry.readtill || "0"), 10) || 0 : 0;
    const existingTotalNum = existingEntry ? parseInt(String(existingEntry.total || "0"), 10) || 0 : 0;

    const incomingReadtillNum = parseInt(String(readtill || "0"), 10) || 0;
    const incomingTotalNum = parseInt(String(total || "0"), 10) || 0;

    // Never let an unloaded client exit (0 / 1) clobber valid saved duration or progress
    const safeTotal =
      incomingTotalNum > 1
        ? String(incomingTotalNum)
        : existingTotalNum > 1
        ? String(existingTotalNum)
        : String(total || "1");
    const safeReadtill =
      incomingReadtillNum === 0 && existingReadtillNum > 0 && incomingTotalNum <= 1
        ? String(existingReadtillNum)
        : String(readtill || "1");

    // Filter out existing entry for this chapter
    const filtered = rawList.filter(
      (item: any) => String(item.chapter?._id || item.chapter) !== String(chapterId)
    );

    // Unshift the newly updated progress
    filtered.unshift({
      chapter: chapterId,
      readtill: safeReadtill,
      total: safeTotal,
      readAt: new Date(),
    });

    // Cap at 10 recent items so the user document stays small and fast to read
    user.recentReads = filtered.slice(0, 10);
    await user.save();

    return NextResponse.json({ success: true, message: "Progress saved" });
  } catch (error) {
    console.error("POST recent-reads error:", error);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "RECENT_READS_SAVE_FAILED" },
      { status: 500 }
    );
  }
}
