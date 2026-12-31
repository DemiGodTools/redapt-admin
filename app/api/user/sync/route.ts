import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getAuthenticatedUser, checkDistributedRateLimit } from "@/lib/userAuth";
import {
  DAILY_TARGET_SECONDS,
  getLocalDateString,
  getCalendarDayDifference,
  validateAndRollStreak,
} from "@/lib/streakHelper";

export const dynamic = "force-dynamic";

/**
 * GET/POST /api/user/sync
 *
 * One batched write endpoint for everything the reader produces:
 *   - reading seconds for today's streak bucket
 *   - reading progress (recent reads) for up to 20 chapters
 *
 * The mobile app calls this at most once per 60s (plus once when it goes to the
 * background). That replaces the old 10s `/streak` + per-chapter `/recent-reads`
 * writes, so MongoDB sees ~6x fewer writes for the same user experience.
 *
 * `batchId` makes the call idempotent: a retried request with the same id inside
 * the idempotency window does not add the seconds twice.
 */

const RECENT_READS_LIMIT = 20;
const MAX_SYNC_SECONDS = 7200; // 2 hours of offline backlog per batch
const MAX_PROGRESS_ITEMS = 20;
const IDEMPOTENCY_WINDOW_MS = 15 * 60 * 1000;

function toPositiveInt(value: unknown): number {
  const parsed = parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function buildStreakPayload(user: any) {
  return {
    currentStreak: user.streakData?.currentStreak || 0,
    longestStreak: user.streakData?.longestStreak || 0,
    todayReadingSeconds: user.streakData?.todayReadingSeconds || 0,
    targetSeconds: DAILY_TARGET_SECONDS,
    isCompletedToday: !!user.streakData?.isCompletedToday,
    lastCompletedDate: user.streakData?.lastCompletedDate || "",
  };
}

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;
    if (!userEmail) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    // The app flushes at most twice a minute (timer + background). 20 gives room
    // for retries while still blocking a script that hammers the write endpoint.
    const rate = await checkDistributedRateLimit(`sync:${userEmail}`, 20, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many requests", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const body = await req.json().catch(() => ({}));

    const requestedSeconds = Number(body?.secondsAdded) || 0;
    const safeSeconds = Math.min(
      Math.max(Math.floor(requestedSeconds), 0),
      MAX_SYNC_SECONDS
    );

    const timezone =
      typeof body?.timezone === "string" && body.timezone.trim()
        ? body.timezone.trim()
        : "Asia/Kolkata";

    const batchId =
      typeof body?.batchId === "string" ? body.batchId.trim().slice(0, 64) : "";

    const incomingProgress: any[] = Array.isArray(body?.progress)
      ? body.progress.slice(0, MAX_PROGRESS_ITEMS)
      : [];

    if (safeSeconds <= 0 && incomingProgress.length === 0) {
      // Nothing to do. Tell the client it can drop its local buffer.
      return NextResponse.json({ success: true, skipped: true });
    }

    await connectMongo();

    const user: any = await User.findOne({ email: userEmail }).select(
      "streakData recentReads lastSyncBatchId lastSyncAt"
    );
    if (!user) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    // Idempotency guard: a retried batch must not double-count reading seconds.
    const lastSyncAtMs = user.lastSyncAt ? new Date(user.lastSyncAt).getTime() : 0;
    if (
      batchId &&
      user.lastSyncBatchId === batchId &&
      Date.now() - lastSyncAtMs < IDEMPOTENCY_WINDOW_MS
    ) {
      return NextResponse.json({
        success: true,
        duplicate: true,
        syncedAt: Date.now(),
        streak: buildStreakPayload(user),
      });
    }

    // ---- 1. Streak / reading seconds --------------------------------------
    let streakUnlocked = false;

    if (safeSeconds > 0) {
      validateAndRollStreak(user, timezone);
      const today = getLocalDateString(timezone);

      user.streakData.todayReadingSeconds =
        (user.streakData.todayReadingSeconds || 0) + safeSeconds;
      user.streakData.timezone = timezone;
      user.streakData.lastActiveDate = today;

      if (
        user.streakData.todayReadingSeconds >= DAILY_TARGET_SECONDS &&
        !user.streakData.isCompletedToday
      ) {
        user.streakData.isCompletedToday = true;
        streakUnlocked = true;

        const diffDays = getCalendarDayDifference(today, user.streakData.lastCompletedDate);

        if (diffDays === 1) {
          user.streakData.currentStreak = (user.streakData.currentStreak || 0) + 1;
        } else if (diffDays === 0) {
          user.streakData.currentStreak = Math.max(user.streakData.currentStreak || 1, 1);
        } else {
          user.streakData.currentStreak = 1;
        }

        user.streakData.longestStreak = Math.max(
          user.streakData.longestStreak || 0,
          user.streakData.currentStreak
        );
        user.streakData.lastCompletedDate = today;

        // Legacy compatibility fields
        user.streakData.streak = user.streakData.currentStreak;
        user.streakData.lastDate = today;
      }

      user.markModified("streakData");
    }

    // ---- 2. Recent reads (reading progress) -------------------------------
    const existingReads: any[] = Array.isArray(user.recentReads) ? user.recentReads : [];
    const existingById = new Map<string, any>();
    for (const entry of existingReads) {
      const id = String(entry?.chapter?._id || entry?.chapter || "");
      if (id) existingById.set(id, entry);
    }

    const updatedEntries: any[] = [];
    const nowMs = Date.now();
    const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

    for (const item of incomingProgress) {
      const chapterId = String(item?.chapterId || item?.chapter || "");
      if (!chapterId || !Types.ObjectId.isValid(chapterId)) continue;

      const existing = existingById.get(chapterId);
      const existingReadtill = toPositiveInt(existing?.readtill);
      const existingTotal = toPositiveInt(existing?.total);
      const existingUpdatedAtMs = existing?.readAt
        ? new Date(existing.readAt).getTime()
        : 0;

      // Multi-device timestamp guard:
      // Reject stale/offline writes when client sends an older `updatedAt` than MongoDB's `readAt`.
      let incomingUpdatedAtMs = 0;
      if (item?.updatedAt !== undefined && item?.updatedAt !== null && item?.updatedAt !== "") {
        const parsedTs =
          typeof item.updatedAt === "number"
            ? item.updatedAt
            : Number.isFinite(Number(item.updatedAt))
            ? Number(item.updatedAt)
            : Date.parse(String(item.updatedAt));
        if (Number.isFinite(parsedTs) && parsedTs > 0) {
          incomingUpdatedAtMs = Math.min(parsedTs, nowMs + MAX_FUTURE_SKEW_MS);
        }
      }

      if (
        incomingUpdatedAtMs > 0 &&
        existingUpdatedAtMs > 0 &&
        incomingUpdatedAtMs < existingUpdatedAtMs
      ) {
        continue;
      }

      const incomingReadtill = toPositiveInt(item?.readtill);
      const incomingTotal = toPositiveInt(item?.total);

      // Never let an unloaded client (total <= 1 & readtill <= 1) overwrite valid saved progress,
      // while allowing intentional backwards seeking or re-reading when total > 1.
      const safeTotal = incomingTotal > 1 ? incomingTotal : existingTotal > 1 ? existingTotal : 1;
      const isUnloadedClobber =
        incomingTotal <= 1 && incomingReadtill <= 1 && existingReadtill > 1;
      const rawReadtill = isUnloadedClobber
        ? existingReadtill
        : Math.max(incomingReadtill, 1);
      const safeReadtill = Math.min(rawReadtill, safeTotal);

      updatedEntries.push({
        chapter: new Types.ObjectId(chapterId),
        readtill: String(safeReadtill),
        total: String(safeTotal),
        readAt: new Date(incomingUpdatedAtMs > 0 ? incomingUpdatedAtMs : nowMs),
      });
    }

    let nextRecentReads: any[] | undefined;
    if (updatedEntries.length > 0) {
      const updatedIds = new Set(updatedEntries.map((entry) => String(entry.chapter)));

      // Newest incoming first, then older history, capped at 20 so the user
      // document stays tiny (fast reads, far from the 16 MB limit).
      nextRecentReads = [
        ...updatedEntries,
        ...existingReads.filter(
          (entry) => !updatedIds.has(String(entry?.chapter?._id || entry?.chapter || ""))
        ),
      ].slice(0, RECENT_READS_LIMIT);
    }

    // ---- 3. Atomic update (avoids Mongoose VersionError on concurrent writes) ----
    const updateSet: Record<string, any> = {
      lastSyncAt: new Date(),
      ...(batchId ? { lastSyncBatchId: batchId } : {}),
      ...(safeSeconds > 0 ? { streakData: user.streakData } : {}),
      ...(nextRecentReads ? { recentReads: nextRecentReads } : {}),
    };

    await User.updateOne({ _id: user._id }, { $set: updateSet });

    return NextResponse.json({
      success: true,
      syncedAt: Date.now(),
      streakUnlocked,
      streak: buildStreakPayload(user),
    });
  } catch (error) {
    console.error("Sync POST error:", error);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "SYNC_FAILED" },
      { status: 500 }
    );
  }
}
