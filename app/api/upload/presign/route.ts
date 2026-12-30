import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { b2Client, B2_BUCKET, getB2PublicUrl } from "@/lib/b2";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";
import {
  ALLOWED_UPLOAD_FOLDERS,
  isAllowedUploadMime,
  isUploadAuthorized,
  sanitizeUploadFolder,
} from "@/lib/uploadPolicy";

export const dynamic = "force-dynamic";

const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB per avatar variant
const AVATAR_PRESIGN_EXPIRES_SEC = 180; // 3 minutes
const ADMIN_PRESIGN_EXPIRES_SEC = 1800; // 30 minutes for large admin media
const PRESIGN_RATE_LIMIT_MAX = 15;
const PRESIGN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const ALLOWED_AVATAR_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { error: "Invalid request payload" },
        { status: 400 }
      );
    }

    const { filename, contentType, folder = "media", fileSize } = body;

    if (!filename || typeof filename !== "string") {
      return NextResponse.json(
        { error: "Valid filename is required" },
        { status: 400 }
      );
    }

    const cleanFolder = sanitizeUploadFolder(folder);
    if (!cleanFolder) {
      return NextResponse.json(
        { error: `Invalid folder target. Allowed: ${Array.from(ALLOWED_UPLOAD_FOLDERS).join(", ")}` },
        { status: 400 }
      );
    }

    const isProfileUpload = cleanFolder === "profiles" || cleanFolder === "avatars";
    const cleanContentType = (contentType || "application/octet-stream").toLowerCase().trim();

    if (isProfileUpload) {
      // Strictly require an authenticated user for profile avatar presigned URLs
      const authUser = await getAuthenticatedUser(req);
      if (!authUser?.email) {
        return NextResponse.json(
          { error: "Unauthorized: valid user session required for avatar uploads" },
          { status: 401 }
        );
      }

      // Rate limit: max 15 presign requests per 10 minutes per user
      await connectMongo();
      const dbUser = await User.findOne({ email: authUser.email })
        .select("_id")
        .lean();
      if (!dbUser?._id) {
        return NextResponse.json(
          { error: "User not found" },
          { status: 404 }
        );
      }
      const userIdStr = dbUser._id.toString();

      const rate = await checkDistributedRateLimit(
        `presign:user:${userIdStr}`,
        PRESIGN_RATE_LIMIT_MAX,
        PRESIGN_RATE_LIMIT_WINDOW_MS
      );
      if (!rate.allowed) {
        return NextResponse.json(
          { error: "Too many upload requests. Please try again later." },
          {
            status: 429,
            headers: { "Retry-After": String(rate.retryAfterSec) },
          }
        );
      }

      if (!ALLOWED_AVATAR_MIMES.has(cleanContentType)) {
        return NextResponse.json(
          { error: "Unsupported avatar MIME type. Use JPEG, PNG, or WebP." },
          { status: 400 }
        );
      }

      const parsedSize = Number(fileSize);
      if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
        return NextResponse.json(
          { error: "Valid fileSize (in bytes) is required for avatar uploads" },
          { status: 400 }
        );
      }
      if (parsedSize > MAX_AVATAR_BYTES) {
        return NextResponse.json(
          { error: "Avatar file size exceeds 2 MB limit" },
          { status: 413 }
        );
      }

      const normalizedMime = cleanContentType === "image/jpg" ? "image/jpeg" : cleanContentType;
      const sanitizedName = filename.replace(/[^a-zA-Z0-9.-]/g, "_");
      const uniqueSuffix = crypto.randomBytes(4).toString("hex");
      const key = `profiles/${userIdStr}/${Date.now()}-${uniqueSuffix}-${sanitizedName}`;

      const cacheControl = "public, max-age=31536000, immutable";
      const command = new PutObjectCommand({
        Bucket: B2_BUCKET,
        Key: key,
        ContentType: normalizedMime,
        ContentLength: Math.floor(parsedSize),
        CacheControl: cacheControl,
      });

      const uploadUrl = await getSignedUrl(b2Client, command, {
        expiresIn: AVATAR_PRESIGN_EXPIRES_SEC,
      });
      const publicUrl = getB2PublicUrl(key);

      return NextResponse.json({
        success: true,
        uploadUrl,
        publicUrl,
        key,
        cacheControl,
        expiresIn: AVATAR_PRESIGN_EXPIRES_SEC,
      });
    }

    // Non-avatar (admin/media) presign path
    const authorized = await isUploadAuthorized(req);
    if (!authorized) {
      return NextResponse.json(
        { error: "Unauthorized: authentication required to request upload presigned URLs" },
        { status: 401 }
      );
    }

    const authUser = await getAuthenticatedUser(req).catch(() => null);
    const rateKey = authUser?.email
      ? `presign:admin:${authUser.email}`
      : `presign:ip:${req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"}`;
    const rate = await checkDistributedRateLimit(
      rateKey,
      PRESIGN_RATE_LIMIT_MAX,
      PRESIGN_RATE_LIMIT_WINDOW_MS
    );
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Too many upload requests. Please try again later." },
        {
          status: 429,
          headers: { "Retry-After": String(rate.retryAfterSec) },
        }
      );
    }

    if (!isAllowedUploadMime(cleanContentType)) {
      return NextResponse.json(
        { error: "Disallowed MIME type for upload" },
        { status: 400 }
      );
    }

    const sanitizedName = filename.replace(/[^a-zA-Z0-9.-]/g, "_");
    const uniqueSuffix = crypto.randomBytes(4).toString("hex");
    const key = `${cleanFolder}/${Date.now()}-${uniqueSuffix}-${sanitizedName}`;

    const parsedSize = Number(fileSize);
    const cacheControl = "public, max-age=31536000, immutable";
    const command = new PutObjectCommand({
      Bucket: B2_BUCKET,
      Key: key,
      ContentType: cleanContentType,
      ...(Number.isFinite(parsedSize) && parsedSize > 0
        ? { ContentLength: Math.floor(parsedSize) }
        : {}),
      CacheControl: cacheControl,
    });

    const uploadUrl = await getSignedUrl(b2Client, command, {
      expiresIn: ADMIN_PRESIGN_EXPIRES_SEC,
    });
    const publicUrl = getB2PublicUrl(key);

    return NextResponse.json({
      success: true,
      uploadUrl,
      publicUrl,
      key,
      cacheControl,
      expiresIn: ADMIN_PRESIGN_EXPIRES_SEC,
    });
  } catch (error: any) {
    console.error("Presign error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to generate upload URL" },
      { status: 500 }
    );
  }
}
