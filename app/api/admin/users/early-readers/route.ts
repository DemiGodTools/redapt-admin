import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/users/early-readers
 * Returns Early Reader stats and current Remote Config phase flags.
 */
export async function GET() {
  try {
    await connectMongo();
    const [remoteConfig, totalUsers, earlyReadersCount, claimedCount] = await Promise.all([
      getSystemRemoteConfig(),
      User.collection.countDocuments({}),
      User.collection.countDocuments({ isEarlyReader: true }),
      User.collection.countDocuments({ isEarlyReader: true, hasClaimedEarlyBadge: true }),
    ]);

    return NextResponse.json({
      success: true,
      config: {
        earlyReaderPhase: remoteConfig.earlyReaderPhase,
        isEarlyBadgeLive: remoteConfig.isEarlyBadgeLive,
      },
      stats: {
        totalUsers,
        earlyReadersCount,
        claimedCount,
        unclaimedCount: Math.max(0, earlyReadersCount - claimedCount),
      },
    });
  } catch (error) {
    console.error("Early reader stats error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch early reader stats" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/users/early-readers
 * Disaster-recovery backfill: marks all users created on or before `cutoffDate` as `isEarlyReader: true`.
 * Body: { cutoffDate: string (ISO date), dryRun?: boolean }
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const cutoffRaw = body?.cutoffDate;
    const dryRun = body?.dryRun !== false; // Safe default: preview unless dryRun === false

    if (!cutoffRaw || typeof cutoffRaw !== "string") {
      return NextResponse.json(
        { success: false, message: "cutoffDate (ISO string) is required" },
        { status: 400 }
      );
    }

    const cutoffDate = new Date(cutoffRaw);
    if (Number.isNaN(cutoffDate.getTime())) {
      return NextResponse.json(
        { success: false, message: "Invalid cutoffDate format" },
        { status: 400 }
      );
    }

    await connectMongo();

    const filter = {
      createdAt: { $lte: cutoffDate },
      isEarlyReader: { $ne: true },
    };

    const eligibleToUpdate = await User.collection.countDocuments(filter);

    if (dryRun) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        cutoffDate: cutoffDate.toISOString(),
        matchedMissingUsers: eligibleToUpdate,
        message: "Dry run only. Send dryRun: false to apply isEarlyReader: true.",
      });
    }

    const result = await User.updateMany(filter, {
      $set: { isEarlyReader: true },
    });

    return NextResponse.json({
      success: true,
      dryRun: false,
      cutoffDate: cutoffDate.toISOString(),
      matchedCount: result.matchedCount ?? eligibleToUpdate,
      modifiedCount: result.modifiedCount ?? 0,
    });
  } catch (error) {
    console.error("Early reader backfill error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to backfill early readers" },
      { status: 500 }
    );
  }
}
