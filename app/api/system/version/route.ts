import { NextRequest, NextResponse } from "next/server";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";

export const dynamic = "force-dynamic";

type UpdateType = "NONE" | "OPTIONAL_UPDATE" | "FORCE_UPDATE";

/**
 * Compares two semantic version strings (e.g. "1.2.3" vs "1.2.10").
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n.replace(/[^\d]/g, ""), 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n.replace(/[^\d]/g, ""), 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const platformParam = (searchParams.get("platform") || "android").toLowerCase();
    const platform = platformParam === "ios" ? "ios" : "android";
    const currentVersion = searchParams.get("currentVersion")?.trim() || null;

    const config = await getSystemRemoteConfig();

    const minVersion =
      platform === "ios" ? config.minSupportedVersionIos : config.minSupportedVersionAndroid;
    const latestVersion =
      platform === "ios" ? config.latestVersionIos : config.latestVersionAndroid;
    const storeUrl =
      platform === "ios" && config.appStoreUrl ? config.appStoreUrl : config.playStoreUrl;

    let updateType: UpdateType = "NONE";
    let forceUpdate = false;

    if (currentVersion) {
      if (compareSemver(currentVersion, minVersion) < 0) {
        updateType = "FORCE_UPDATE";
        forceUpdate = true;
      } else if (compareSemver(currentVersion, latestVersion) < 0) {
        updateType = "OPTIONAL_UPDATE";
      }
    }

    return NextResponse.json(
      {
        success: true,
        platform,
        currentVersion,
        minVersion,
        latestVersion,
        updateType,
        forceUpdate,
        storeUrl,
        title: config.updateTitle,
        message: config.updateMessage,
        releaseNotes: config.releaseNotes,
      },
      {
        headers: {
          "Cache-Control": "public, max-age=30, s-maxage=30",
        },
      }
    );
  } catch (error: any) {
    console.error("Version check error:", error);
    return NextResponse.json(
      {
        success: false,
        minVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateType: "NONE",
        forceUpdate: false,
      },
      { status: 500 }
    );
  }
}
