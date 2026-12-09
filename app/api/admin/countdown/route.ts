import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { SystemConfig, type ICountdownConfig } from "@/models/SystemConfig.model";
import {
  getSystemRemoteConfig,
  publishCountdownToRemoteConfig,
} from "@/lib/remoteConfig";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/countdown
 * Fetches current countdown state from Firebase Remote Config and MongoDB backup.
 */
export async function GET() {
  try {
    await connectMongo();
    const [remoteConfig, dbDoc] = await Promise.all([
      getSystemRemoteConfig(),
      SystemConfig.findOne({ key: "countdown" }).lean(),
    ]);

    const backup = (dbDoc as any)?.value || null;
    const active = remoteConfig.countdown?.targetAt
      ? remoteConfig.countdown
      : backup || remoteConfig.countdown;

    return NextResponse.json({
      success: true,
      serverNow: new Date().toISOString(),
      countdown: active,
      backup,
    });
  } catch (error) {
    console.error("Admin countdown GET error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to load countdown config" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/countdown
 * Saves countdown to MongoDB SystemConfig backup AND publishes to Firebase Remote Config.
 * Body: { enabled: boolean, label?: string, targetAt?: string | null, durationMinutes?: number, infoText?: string }
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const enabled = Boolean(body?.enabled);
    const label =
      typeof body?.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 60)
        : "Launching in";
    const infoText =
      typeof body?.infoText === "string" ? body.infoText.trim().slice(0, 1200) : "";

    let targetAt: string | null = null;

    if (enabled) {
      if (typeof body?.durationMinutes === "number" && body.durationMinutes > 0) {
        targetAt = new Date(Date.now() + body.durationMinutes * 60_000).toISOString();
      } else if (typeof body?.targetAt === "string" && body.targetAt.trim()) {
        const parsed = new Date(body.targetAt.trim());
        if (Number.isNaN(parsed.getTime())) {
          return NextResponse.json(
            { success: false, message: "Invalid target date/time" },
            { status: 400 }
          );
        }
        if (parsed.getTime() <= Date.now()) {
          return NextResponse.json(
            { success: false, message: "Target time must be in the future" },
            { status: 400 }
          );
        }
        targetAt = parsed.toISOString();
      } else {
        return NextResponse.json(
          { success: false, message: "Provide duration or a valid future targetAt" },
          { status: 400 }
        );
      }
    }

    const countdownPayload: ICountdownConfig = {
      enabled,
      label,
      targetAt,
      infoText,
      updatedAt: new Date().toISOString(),
    };

    // 1. Save backup to MongoDB (single document upsert)
    await connectMongo();
    await SystemConfig.findOneAndUpdate(
      { key: "countdown" },
      {
        $set: {
          value: countdownPayload,
          updatedBy: "admin",
        },
      },
      { upsert: true, new: true }
    );

    // 2. Publish directly to Firebase Remote Config
    const rcResult = await publishCountdownToRemoteConfig(countdownPayload);

    return NextResponse.json({
      success: true,
      countdown: countdownPayload,
      firebasePublished: rcResult.published,
      firebaseError: rcResult.error || null,
    });
  } catch (error) {
    console.error("Admin countdown POST error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to publish countdown" },
      { status: 500 }
    );
  }
}
