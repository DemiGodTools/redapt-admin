import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";
import { resolveWorkerlessMediaStreamUrl } from "@/lib/b2";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Lightweight fast-path endpoint returning only a fresh signed CDN streamUrl
 * without populating series, categories, questions, or comments.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectMongo();

    const { id } = await params;
    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid chapter id" },
        { status: 400 }
      );
    }

    const [authResult, chapter] = await Promise.all([
      getVerifiedUserAndEntitlement(req),
      Chapter.findById(id)
        .select("audio media streamUrl duration title for type isFree planLevel requiredPlan")
        .lean(),
    ]);

    if (!chapter) {
      return NextResponse.json(
        { success: false, message: "Chapter not found" },
        { status: 404 }
      );
    }

    const ch: any = chapter;
    const isExplicitlyFree = ch.isFree === true;
    const requiredPlan = isExplicitlyFree
      ? 0
      : Number(ch.requiredPlan ?? ch.planLevel ?? ch.for) || 0;
    if (authResult.effectivePlan < requiredPlan) {
      return NextResponse.json(
        { success: false, message: "Upgrade required to access this chapter" },
        { status: 403 }
      );
    }

    const rawMedia = String(ch.streamUrl || ch.audio || ch.media || "").trim();
    // Always returns a per-key HMAC-signed URL with an explicit `?exp=<ms>&sig=<hmac>`
    const streamUrl = rawMedia ? await resolveWorkerlessMediaStreamUrl(rawMedia) : "";
    const expMatch = streamUrl.match(/[?&]exp=(\d+)/);
    const expiresAt = expMatch ? Number(expMatch[1]) : undefined;
    const duration = Number(ch.duration) || 0;
    const title = String(ch.title || "");

    return NextResponse.json(
      {
        success: true,
        streamUrl,
        media: String(ch.media || rawMedia).trim(),
        duration,
        title,
        ...(expiresAt ? { expiresAt } : {}),
      },
      {
        headers: {
          "Cache-Control": "private, no-store, max-age=0",
        },
      }
    );
  } catch (err) {
    console.error("Get Chapter Stream URL Error:", err);
    return NextResponse.json(
      { success: false, message: "Failed to refresh stream URL" },
      { status: 500 }
    );
  }
}
