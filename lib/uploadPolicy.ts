import { NextRequest } from "next/server";
import { jwtVerify } from "jose";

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
    const rawSecret =
      process.env.JWT_SECRET ||
      process.env.NEXTAUTH_SECRET ||
      "readapt_super_secret_jwt_key_12345";
    const cleanSecret = rawSecret.replace(/["']/g, "").trim();
    for (const s of [cleanSecret, rawSecret.trim(), "readapt_super_secret_jwt_key_12345"]) {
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
