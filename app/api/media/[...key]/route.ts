import { NextRequest, NextResponse, after } from "next/server";
import { jwtVerify } from "jose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import {
  getCdnSignedUrl,
  isProtectedMediaKey,
  isPublicImageKey,
} from "@/lib/b2";
import { flushBandwidth, recordBandwidthEgress } from "@/lib/bandwidthTracker";
import { getJwtVerifySecrets } from "@/lib/userAuth";
import {
  IS_EARLY_ACCESS_FREE,
  getVerifiedUserAndEntitlement,
} from "@/lib/verifyUserEntitlement";

export const dynamic = "force-dynamic";

async function hasValidAdminSession(req: NextRequest): Promise<boolean> {
  const adminSecret =
    req.headers.get("x-admin-secret") || req.headers.get("admin-secret");
  if (
    adminSecret &&
    process.env.ADMIN_SECRET &&
    adminSecret === process.env.ADMIN_SECRET
  ) {
    return true;
  }

  const cookieToken = req.cookies.get("adminToken")?.value;
  if (!cookieToken || cookieToken === "undefined" || cookieToken === "null") {
    return false;
  }
  for (const s of getJwtVerifySecrets()) {
    try {
      await jwtVerify(cookieToken, new TextEncoder().encode(s));
      return true;
    } catch {}
  }
  return false;
}

function guessMimeType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "jpg":
    case "jpeg":
    case "jfif":
      return "image/jpeg";
    case "avif":
      return "image/avif";
    case "heic":
      return "image/heic";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "pdf":
      return "application/pdf";
    case "mp3":
      return "audio/mpeg";
    case "m4a":
      return "audio/mp4";
    case "opus":
    case "ogg":
      return "audio/ogg";
    default:
      return "application/octet-stream";
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ key: string[] }> }
) {
  try {
    const { key: keySegments } = await params;
    if (!keySegments || keySegments.length === 0) {
      return NextResponse.json({ error: "Missing media key" }, { status: 400 });
    }

    const key = keySegments.join("/").replace(/^\/+/, "");
    const isImage = isPublicImageKey(key);
    const isProtectedMedia = isProtectedMediaKey(key) || !isImage;

    // 🔒 Security Lockdown: Protected media keys (`media/`, `chapters/`, `books/`, non-image assets)
    // require a valid admin session OR authenticated user + plan entitlement before redirecting.
    // This blocks unauthenticated curl / scraper requests with HTTP 401/403.
    if (isProtectedMedia) {
      const isAdmin = await hasValidAdminSession(req);
      if (!isAdmin) {
        await connectMongo();
        const authResult = await getVerifiedUserAndEntitlement(req);

        if (!authResult.user && !IS_EARLY_ACCESS_FREE) {
          return NextResponse.json(
            { error: "Unauthorized: authentication required" },
            { status: 401 }
          );
        }

        // Reject completely unauthenticated non-browser scrapers even during early access
        const hasBearerToken = Boolean(
          req.headers.get("authorization")?.startsWith("Bearer ")
        );
        const secFetchDest = (req.headers.get("sec-fetch-dest") || "").toLowerCase();
        const secFetchMode = (req.headers.get("sec-fetch-mode") || "").toLowerCase();
        const acceptHeader = (req.headers.get("accept") || "").toLowerCase();
        const isDirectBrowserNav =
          secFetchDest === "document" ||
          secFetchMode === "navigate" ||
          acceptHeader.includes("text/html");

        if (!authResult.user && !hasBearerToken) {
          return NextResponse.json(
            { error: "Unauthorized: valid session required to access media" },
            { status: 401 }
          );
        }

        if (isDirectBrowserNav && !hasBearerToken) {
          return NextResponse.json(
            { error: "Forbidden: Direct browser access is disabled" },
            { status: 403 }
          );
        }

        // Verify plan entitlement against the owning Chapter if one matches this key
        const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const chapter = await Chapter.findOne({
          media: { $regex: `${escapedKey}$` },
        })
          .select("for isFree planLevel requiredPlan")
          .lean();

        if (chapter) {
          const ch: any = chapter;
          const requiredPlan =
            ch.isFree === true
              ? 0
              : Number(ch.requiredPlan ?? ch.planLevel ?? ch.for) || 0;
          if (authResult.effectivePlan < requiredPlan) {
            return NextResponse.json(
              { error: "Forbidden: upgrade required to access this media" },
              { status: 403 }
            );
          }
        }
      }
    }

    // Vercel Functions cap a response body at ~4.5 MB; anything bigger must
    // use the 307 redirect so it streams directly via Cloudflare CDN Worker.
    const MAX_PROXY_BYTES = 4 * 1024 * 1024;

    // Generate expiring HMAC-signed Cloudflare CDN URL valid for 6 hours
    const cdnUrl = getCdnSignedUrl(key, 21600);

    // ⚡ 1. Images & Covers: Direct Edge Stream & Global CDN Cache
    if (isImage) {
      try {
        const b2Res = await fetch(cdnUrl);
        const upstreamLength = Number(b2Res.headers.get("content-length") || 0);

        if (b2Res.ok && b2Res.body && upstreamLength <= MAX_PROXY_BYTES) {
          const contentType =
            b2Res.headers.get("content-type") || guessMimeType(key);
          const headers: Record<string, string> = {
            "Content-Type": contentType,
            "Cache-Control":
              "public, max-age=31536000, s-maxage=31536000, immutable",
            "CDN-Cache-Control": "public, s-maxage=31536000, immutable",
            "Vercel-CDN-Cache-Control": "public, s-maxage=31536000, immutable",
            "Access-Control-Allow-Origin": "*",
          };
          const etag = b2Res.headers.get("etag");
          if (etag) {
            headers["ETag"] = etag;
          }
          const lastModified = b2Res.headers.get("last-modified");
          if (lastModified) {
            headers["Last-Modified"] = lastModified;
          }
          if (upstreamLength > 0) {
            headers["Content-Length"] = String(upstreamLength);
          }

          after(async () => {
            if (upstreamLength > 0) {
              await recordBandwidthEgress(key, upstreamLength);
            }
            await flushBandwidth();
          });

          return new Response(b2Res.body, {
            status: 200,
            headers,
          });
        }

        if (b2Res.status === 404) {
          return NextResponse.json(
            { error: "Media not found", code: "NOT_FOUND" },
            {
              status: 404,
              headers: { "Cache-Control": "no-store, max-age=0" },
            }
          );
        }

        if (b2Res.ok && upstreamLength > MAX_PROXY_BYTES) {
          console.warn(
            `Media ${key} is ${upstreamLength} bytes; serving via 307 redirect instead of proxy.`
          );
        }
      } catch (streamErr) {
        console.warn("Direct CDN image proxy failed, falling back to 307 redirect:", streamErr);
      }
    }

    // ⚡ 2. Large Media (Audio / Heavy PDFs): 307 Redirect to 6h signed CDN URL.
    // Cache the 307 briefly at the edge (5 min) while the signed URL remains valid for 6h
    // so range requests and replays skip cold serverless invocations.
    const estMediaBytes =
      key.endsWith(".mp3") || key.endsWith(".m4a") || key.endsWith(".opus") ? 3500000 : 1500000;
    after(async () => {
      await recordBandwidthEgress(key, estMediaBytes);
      await flushBandwidth();
    });

    const response = NextResponse.redirect(cdnUrl, 307);
    // Signed CDN URL is valid for 6h; cache the 307 at edge for 30 min to avoid repeated cold starts
    response.headers.set("Cache-Control", "public, max-age=1800, s-maxage=1800, stale-while-revalidate=300");
    return response;
  } catch (error) {
    console.error("Media stream redirect error:", error);
    return NextResponse.json(
      { error: "Failed to stream media", code: "MEDIA_FAILED" },
      { status: 500 }
    );
  }
}
