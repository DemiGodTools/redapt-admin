import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { AnalyticsEvent } from "@/models/AnalyticsEvent.model";
import { getAuthenticatedUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

const ALLOWED_EVENTS = new Set([
  "app_open",
  "audio_play",
  "audio_complete",
  "audio_error",
  "comment_post",
  "comment_delete",
  "screen_view",
]);

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawName = typeof body?.eventName === "string" ? body.eventName.trim() : "";
    const safeName = rawName.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40);

    if (!safeName || !ALLOWED_EVENTS.has(safeName)) {
      return NextResponse.json(
        { success: false, message: "Invalid eventName" },
        { status: 400 }
      );
    }

    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || undefined;
    const platform = typeof body?.platform === "string" ? body.platform.slice(0, 20) : "android";
    const params =
      body?.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? body.params
        : {};

    await connectMongo();
    await AnalyticsEvent.create({
      eventName: safeName,
      userEmail,
      platform,
      params,
    });

    // Optional server-side GA4 Measurement Protocol relay (bypasses client DNS/AdGuard blockers)
    const measurementId = process.env.GA4_MEASUREMENT_ID?.trim();
    const apiSecret = process.env.GA4_API_SECRET?.trim();
    if (measurementId && apiSecret) {
      const clientId =
        typeof body?.clientId === "string" && body.clientId.trim()
          ? body.clientId.trim().slice(0, 64)
          : userEmail || "anonymous_mobile";
      await fetch(
        `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(
          measurementId
        )}&api_secret=${encodeURIComponent(apiSecret)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: clientId,
            user_id: userEmail,
            events: [{ name: safeName, params }],
          }),
        }
      ).catch(() => {});
    }

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.warn("[AnalyticsEvent] error:", err?.message);
    return NextResponse.json({ success: false }, { status: 500 });
  }
}
