import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { SystemConfig, type ICountdownConfig } from "@/models/SystemConfig.model";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";

export const dynamic = "force-dynamic";

const DEFAULT_COUNTDOWN: ICountdownConfig = {
  enabled: false,
  label: "Launching in",
  targetAt: null,
  infoText: "",
};

/**
 * GET /api/system/countdown
 * Public, CDN-cached fallback endpoint for countdown config + serverNow clock sync.
 */
export async function GET() {
  const serverNow = new Date().toISOString();
  try {
    const remoteConfig = await getSystemRemoteConfig();
    let countdown = remoteConfig.countdown || DEFAULT_COUNTDOWN;

    // Backup fallback: if Remote Config has no targetAt & disabled, check Mongo backup once
    if (!countdown.enabled && !countdown.targetAt) {
      try {
        await connectMongo();
        const doc = await SystemConfig.findOne({ key: "countdown" }).lean();
        if (doc && (doc as any).value) {
          countdown = (doc as any).value as ICountdownConfig;
        }
      } catch {
        // Ignore DB errors so endpoint never fails
      }
    }

    return NextResponse.json(
      {
        success: true,
        serverNow,
        countdown,
      },
      {
        headers: {
          "Cache-Control": "public, max-age=60, s-maxage=60",
        },
      }
    );
  } catch (error) {
    console.error("Countdown fetch error:", error);
    return NextResponse.json(
      {
        success: false,
        serverNow,
        countdown: DEFAULT_COUNTDOWN,
      },
      { status: 500 }
    );
  }
}
