import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import "@/models/Chapter.model";
import "@/models/Category.model";
import "@/models/Series.model";
import { getAuthenticatedUser } from "@/lib/userAuth";
import { attachSeriesMetadataToChapters } from "@/lib/seriesResolver";
import { IS_EARLY_ACCESS_FREE, normalizeServerTier } from "@/lib/verifyUserEntitlement";
import {
  buildWorkerlessB2CdnUrlSync,
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";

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
        select: "title cover type for author category series media duration total",
        populate: [
          { path: "category", select: "name", strictPopulate: false },
          { path: "series", select: "title type cover", strictPopulate: false },
        ],
        strictPopulate: false,
      })
      .select("recentReads subscription")
      .lean();

    if (!user) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    const effectivePlan = IS_EARLY_ACCESS_FREE
      ? 3
      : normalizeServerTier((user as any).subscription?.plan);

    const validRecentChapters = ((user as any).recentReads || [])
      .map((r: any) => r?.chapter)
      .filter((c: any) => c && typeof c === "object");
    if (validRecentChapters.length > 0) {
      await attachSeriesMetadataToChapters(validRecentChapters);
    }

    const b2Token = await getB2MediaDownloadAuthToken();

    // Format for app consumption with entitlement redaction & workerless b2cdn streamUrl
    const formatted = ((user as any).recentReads || [])
      .filter((r: any) => Boolean(r.chapter && typeof r.chapter === "object"))
      .map((r: any) => {
        const ch = { ...r.chapter };
        if (ch.cover) {
          ch.cover = resolveDirectCdnUrlIfMediaProxy(ch.cover);
        }
        const reqPlan = Number(ch.for) || 0;
        if (effectivePlan < reqPlan) {
          ch.media = "";
          ch.streamUrl = "";
        } else if (ch.media) {
          ch.streamUrl = buildWorkerlessB2CdnUrlSync(ch.media, b2Token);
        }
        return {
          content: ch,
          readtill: String(r.readtill || "1"),
          total: String(r.total || "1"),
          readAt: r.readAt ? new Date(r.readAt).toISOString() : new Date().toISOString(),
        };
      });

    const response = NextResponse.json({ success: true, data: formatted });
    response.headers.set("Cache-Control", "private, no-store");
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
    if (!chapterId || !Types.ObjectId.isValid(String(chapterId))) {
      return NextResponse.json({ success: false, message: "Valid chapterId is required" }, { status: 400 });
    }

    await connectMongo();
    const user: any = await User.findOne({ email }).select("_id recentReads").lean();
    if (!user) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    const rawList: any[] = Array.isArray(user.recentReads) ? user.recentReads : [];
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
      incomingReadtillNum <= 1 && existingReadtillNum > 1 && incomingTotalNum <= 1
        ? String(existingReadtillNum)
        : String(Math.max(1, incomingReadtillNum));

    // Filter out existing entry for this chapter
    const filtered = rawList.filter(
      (item: any) => String(item.chapter?._id || item.chapter) !== String(chapterId)
    );

    // Unshift the newly updated progress
    filtered.unshift({
      chapter: new Types.ObjectId(String(chapterId)),
      readtill: safeReadtill,
      total: safeTotal,
      readAt: new Date(),
    });

    // Cap at 20 recent items so the user document stays small and fast to read
    await User.updateOne(
      { _id: user._id },
      { $set: { recentReads: filtered.slice(0, 20) } }
    );

    return NextResponse.json({ success: true, message: "Progress saved" });
  } catch (error) {
    console.error("POST recent-reads error:", error);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "RECENT_READS_SAVE_FAILED" },
      { status: 500 }
    );
  }
}
