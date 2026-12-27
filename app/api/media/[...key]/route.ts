import { NextRequest, NextResponse, after } from "next/server";
import { getCdnSignedUrl } from "@/lib/b2";
import { flushBandwidth, recordBandwidthEgress } from "@/lib/bandwidthTracker";

export const dynamic = "force-dynamic";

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

    const key = keySegments.join("/");

    // Only treat actual image extensions or pure image folders as images.
    // Never classify `chapters/` or `books/` blindly as images since PDFs/audios can live there.
    const IMAGE_KEY_PREFIXES = [
      "banners/",
      "covers/",
      "categories/",
      "avatars/",
      "profiles/",
      "series/",
    ];
    const isImage =
      /\.(jpe?g|jfif|png|webp|avif|heic|gif|svg|bmp)$/i.test(key) ||
      IMAGE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));

    // Block direct incognito / browser address-bar downloads of protected audio/PDF assets
    const secFetchDest = (req.headers.get("sec-fetch-dest") || "").toLowerCase();
    const secFetchMode = (req.headers.get("sec-fetch-mode") || "").toLowerCase();
    const acceptHeader = (req.headers.get("accept") || "").toLowerCase();
    const hasAdminCookie = Boolean(req.cookies.get("adminToken")?.value);
    const hasBearerToken = Boolean(req.headers.get("authorization")?.startsWith("Bearer "));

    const isDirectBrowserNav =
      secFetchDest === "document" ||
      secFetchMode === "navigate" ||
      (!isImage && acceptHeader.includes("text/html"));

    if (!isImage && isDirectBrowserNav && !hasAdminCookie && !hasBearerToken) {
      return NextResponse.json(
        { error: "Forbidden: Direct browser access is disabled" },
        { status: 403 }
      );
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
