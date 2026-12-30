import { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { getJwtVerifySecrets } from "@/lib/userAuth";

export const ALLOWED_UPLOAD_FOLDERS = new Set([
  "media",
  "covers",
  "banners",
  "avatars",
  "profiles",
  "books",
  "chapters",
  "categories",
  "series",
  "notifications",
]);

export const ALLOWED_UPLOAD_MIME_PREFIXES = [
  "image/",
  "audio/",
  "application/pdf",
  "application/octet-stream",
];

/**
 * Normalizes and validates the target B2 folder against the allowlist.
 * Returns null when the folder is not permitted.
 */
export function sanitizeUploadFolder(folder?: string | null): string | null {
  const clean = (folder || "media").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return ALLOWED_UPLOAD_FOLDERS.has(clean) ? clean : null;
}

/**
 * Checks whether a MIME type is permitted for upload.
 */
export function isAllowedUploadMime(contentType?: string | null): boolean {
  const clean = (contentType || "application/octet-stream").toLowerCase().trim();
  return ALLOWED_UPLOAD_MIME_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

/**
 * Verifies admin secret header, admin cookie JWT, or bearer JWT.
 */
export async function isUploadAuthorized(req: NextRequest): Promise<boolean> {
  const adminSecret = req.headers.get("x-admin-secret") || req.headers.get("admin-secret");
  if (adminSecret && process.env.ADMIN_SECRET && adminSecret === process.env.ADMIN_SECRET) {
    return true;
  }

  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  const cookieToken = req.cookies.get("adminToken")?.value;
  const candidateToken = authHeader?.startsWith("Bearer ")
    ? authHeader.replace(/^Bearer\s+/i, "").trim()
    : cookieToken;

  if (candidateToken && candidateToken !== "undefined" && candidateToken !== "null") {
    for (const s of getJwtVerifySecrets()) {
      try {
        const secret = new TextEncoder().encode(s);
        await jwtVerify(candidateToken, secret);
        return true;
      } catch {}
    }
  }

  if (process.env.NODE_ENV !== "production") {
    return true;
  }

  return false;
}

/**
 * Verifies the real image file signature (magic bytes) instead of trusting
 * client-supplied Content-Type or data URI prefixes.
 */
export function sniffImageMime(buffer: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}
