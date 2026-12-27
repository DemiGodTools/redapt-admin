import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { b2Client, B2_BUCKET, getB2PublicUrl } from "@/lib/b2";
import {
  ALLOWED_UPLOAD_FOLDERS,
  isAllowedUploadMime,
  isUploadAuthorized,
  sanitizeUploadFolder,
} from "@/lib/uploadPolicy";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const authorized = await isUploadAuthorized(req);
    if (!authorized) {
      return NextResponse.json(
        { error: "Unauthorized: authentication required to request upload presigned URLs" },
        { status: 401 }
      );
    }

    const body = await req.json();
    const { filename, contentType, folder = "media" } = body;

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

    const cleanContentType = (contentType || "application/octet-stream").toLowerCase().trim();
    if (!isAllowedUploadMime(cleanContentType)) {
      return NextResponse.json(
        { error: "Disallowed MIME type for upload" },
        { status: 400 }
      );
    }

    const sanitizedName = filename.replace(/[^a-zA-Z0-9.-]/g, "_");
    const uniqueSuffix = crypto.randomBytes(4).toString("hex");
    const key = `${cleanFolder}/${Date.now()}-${uniqueSuffix}-${sanitizedName}`;

    const cacheControl = "public, max-age=31536000, immutable";
    const command = new PutObjectCommand({
      Bucket: B2_BUCKET,
      Key: key,
      ContentType: cleanContentType,
      CacheControl: cacheControl,
    });

    // 30-minute validity for large file uploads
    const uploadUrl = await getSignedUrl(b2Client, command, { expiresIn: 1800 });
    const publicUrl = getB2PublicUrl(key);

    return NextResponse.json({
      success: true,
      uploadUrl,
      publicUrl,
      key,
      cacheControl,
    });
  } catch (error: any) {
    console.error("Presign error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to generate upload URL" },
      { status: 500 }
    );
  }
}
