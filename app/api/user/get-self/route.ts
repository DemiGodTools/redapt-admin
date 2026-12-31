import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import "@/models/Chapter.model";
import "@/models/Category.model";
import "@/models/Series.model";
import { validateAndRollStreak } from "@/lib/streakHelper";
import { ensureUserReferralCode } from "@/lib/referralHelper";
import { getAuthenticatedUser } from "@/lib/userAuth";
import { IS_EARLY_ACCESS_FREE } from "@/lib/verifyUserEntitlement";
import {
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
  resolveUserAvatarFields,
} from "@/lib/b2";
import { attachSeriesMetadataToChapters } from "@/lib/seriesResolver";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";

export async function GET(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: valid session token required" },
        { status: 401 }
      );
    }

    await connectMongo();

    // Only the fields the client renders are needed here. The previous version
    // populated the full Chapter documents (lyrics, TOC, questions, comments,
    // media) for every like and recent read, which made profile loads heavy.
    const user = await User.findOne({ email: userEmail })
      .populate({
        path: "recentReads.chapter",
        select: "title cover type for author category series media duration total",
        populate: [
          { path: "category", select: "name", strictPopulate: false },
          { path: "series", select: "title type cover", strictPopulate: false },
        ],
        strictPopulate: false,
      })
      .select("-__v -deletionToken -lastSyncBatchId")
      .lean();

    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    if (
      typeof authUser?.tokenVersion === "number" &&
      (user.tokenVersion ?? 0) !== authUser.tokenVersion
    ) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: session revoked" },
        { status: 401 }
      );
    }

    // Keep streak data strictly validated & rolled over
    const streakModified = validateAndRollStreak(user);

    if (!user.referralCode) {
      user.referralCode = await ensureUserReferralCode(user);
    }

    // Update presence & active session
    User.collection.updateOne(
      { _id: user._id },
      {
        $set: {
          isLoggedIn: true,
          lastActiveAt: new Date(),
          ...(user.lastLoginAt ? {} : { lastLoginAt: new Date() }),
          ...(streakModified ? { streakData: user.streakData } : {}),
        },
      }
    ).catch(() => {});

    const [remoteConfig] = await Promise.all([
      getSystemRemoteConfig(),
      getB2MediaDownloadAuthToken(),
    ]);

    const effectivePlan = IS_EARLY_ACCESS_FREE ? 3 : (user.subscription?.plan ?? 0);
    if (Array.isArray((user as any).recentReads)) {
      (user as any).recentReads = (user as any).recentReads.map((entry: any) => {
        if (!entry?.chapter || typeof entry.chapter !== "object") return entry;
        const reqPlan = Number(entry.chapter.for) || 0;
        const resolvedCover = entry.chapter.cover
          ? resolveDirectCdnUrlIfMediaProxy(entry.chapter.cover)
          : entry.chapter.cover;
        if (effectivePlan < reqPlan) {
          return {
            ...entry,
            chapter: { ...entry.chapter, cover: resolvedCover, media: "", streamUrl: "" },
          };
        }
        if (entry.chapter.media) {
          return {
            ...entry,
            chapter: {
              ...entry.chapter,
              cover: resolvedCover,
              streamUrl: resolveDirectCdnUrlIfMediaProxy(entry.chapter.media),
            },
          };
        }
        return { ...entry, chapter: { ...entry.chapter, cover: resolvedCover } };
      });
    }

    // Ensure legacy chapters without Chapter.series still carry lightweight series metadata
    const chaptersToEnrich: any[] = [];
    if (Array.isArray((user as any).likes)) {
      for (const ch of (user as any).likes) {
        if (ch && typeof ch === "object") chaptersToEnrich.push(ch);
      }
    }
    if (Array.isArray((user as any).recentReads)) {
      for (const entry of (user as any).recentReads) {
        if (entry?.chapter && typeof entry.chapter === "object") {
          chaptersToEnrich.push(entry.chapter);
        }
      }
    }
    if (chaptersToEnrich.length > 0) {
      await attachSeriesMetadataToChapters(chaptersToEnrich);
    }

    const userObj = {
      ...resolveUserAvatarFields(user as any),
      isEarlyBadgeLive: remoteConfig.isEarlyBadgeLive,
    };

    return NextResponse.json(
      { success: true, data: userObj },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    console.error("GET USER ERROR:", err);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
