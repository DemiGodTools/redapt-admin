import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import { checkDistributedRateLimit, getClientIp } from "@/lib/userAuth";
import { getB2MediaUrl, resolveDirectCdnUrlIfMediaProxy } from "@/lib/b2";

const TOP_MEMBERS_LIMIT = 10;

function resolveMemberAvatar(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return "";
  if (trimmed.startsWith("data:")) return trimmed;
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("/api/media/")
  ) {
    return resolveDirectCdnUrlIfMediaProxy(trimmed);
  }
  return resolveDirectCdnUrlIfMediaProxy(getB2MediaUrl(trimmed));
}

/**
 * Returns top 10 active series members (O(10) via { joinedSeries: 1, _id: -1 } index)
 * plus exact totalCount & othersCount for "+ X,XXX others" UI, with CDN caching + ETag.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const rate = await checkDistributedRateLimit(
      `series_members:${getClientIp(req)}`,
      60,
      60_000
    );
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    await connectMongo();
    const { id } = await params;

    if (!id || !Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid series id" },
        { status: 400 }
      );
    }

    const seriesObjectId = new Types.ObjectId(id);

    const [series, docs] = await Promise.all([
      Series.findById(seriesObjectId).select("_id joinedCount").lean() as Promise<any>,
      User.find({
        joinedSeries: seriesObjectId,
        deletionStatus: { $ne: "PENDING_DELETION" },
      })
        .select("_id name userId imageSm image")
        .sort({ _id: -1 })
        .limit(TOP_MEMBERS_LIMIT)
        .lean(),
    ]);

    if (!series) {
      return NextResponse.json(
        { success: false, message: "Series not found" },
        { status: 404 }
      );
    }

    const members = (docs as any[]).map((m) => {
      const avatar = resolveMemberAvatar(m.imageSm || m.image);
      return {
        _id: String(m._id),
        name: m.name || "Readapt Reader",
        userId: m.userId || "",
        imageSm: avatar,
        image: avatar,
      };
    });

    const totalCount = Math.max(members.length, Number(series.joinedCount) || 0);
    const othersCount = Math.max(0, totalCount - members.length);

    const payload = {
      success: true,
      data: members,
      totalCount,
      shownCount: members.length,
      othersCount,
      hasMore: false,
      nextCursor: null,
    };

    const jsonBody = JSON.stringify(payload);
    const etag = `"${crypto.createHash("sha1").update(jsonBody).digest("hex").slice(0, 16)}"`;
    const commonHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      ETag: etag,
      "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120",
    };

    const clientEtag = req.headers.get("if-none-match");
    if (clientEtag && clientEtag === etag) {
      return new NextResponse(null, { status: 304, headers: commonHeaders });
    }

    return new NextResponse(jsonBody, { status: 200, headers: commonHeaders });
  } catch (err) {
    console.error("Get Series Members Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
