import { NextRequest, NextResponse } from "next/server";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { b2Client, B2_BUCKET, getB2MediaUrl, uploadBufferToB2 } from "@/lib/b2";
import {
  isAllowedUploadMime,
  isUploadAuthorized,
  sanitizeUploadFolder,
} from "@/lib/uploadPolicy";

export const dynamic = "force-dynamic";

const OPTIMIZABLE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/tiff",
]);

const THUMB_WIDTH = 320;
const THUMB_QUALITY = 78;
const THUMB_FOLDERS = new Set([
  "covers",
  "banners",
  "categories",
  "series",
  "notifications",
  "media",
]);
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function getMaxWidthForFolder(folder: string): number {
  const lower = folder.toLowerCase();
  if (lower.includes("avatar") || lower.includes("profile")) return 512;
  if (lower.includes("categor")) return 800;
  return 1200; // covers, banners, series, media
}

export async function POST(req: NextRequest) {
  try {
    const authorized = await isUploadAuthorized(req);
    if (!authorized) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: authentication required" },
        { status: 401 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const rawFolder = (formData.get("folder") as string) || "media";

    if (!file || typeof file.arrayBuffer !== "function") {
      return NextResponse.json(
        { success: false, message: "No file uploaded" },
        { status: 400 }
      );
    }

    const folder = sanitizeUploadFolder(rawFolder);
    if (!folder) {
      return NextResponse.json(
        { success: false, message: "Invalid upload folder target" },
        { status: 400 }
      );
    }

    const originalType = (file.type || "application/octet-stream").toLowerCase().trim();
    if (!isAllowedUploadMime(originalType)) {
      return NextResponse.json(
        { success: false, message: "Disallowed MIME type for upload" },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    let buffer: Buffer = Buffer.from(arrayBuffer);
    let uploadName = file.name || `upload-${Date.now()}`;
    let uploadType = originalType;
    let thumbBuffer: Buffer | null = null;

    // Compress & resize raster images to WebP at upload time, and generate a
    // deterministic 320px `-sm.webp` thumbnail sibling for catalog/list views.
    // Lazy-load sharp so a missing native binary never crashes route initialization.
    if (OPTIMIZABLE_IMAGE_TYPES.has(uploadType)) {
      try {
        const { default: sharp } = await import("sharp");
        const maxWidth = getMaxWidthForFolder(folder);
        const isAlreadyWebp = uploadType === "image/webp";
        let skipPrimaryReencode = false;

        if (isAlreadyWebp) {
          const meta = await sharp(buffer).metadata().catch(() => null);
          if (meta?.width && meta.width <= maxWidth) {
            skipPrimaryReencode = true;
          }
        }

        if (!skipPrimaryReencode) {
          buffer = await sharp(buffer)
            .rotate() // auto-orient based on EXIF
            .resize({ width: maxWidth, withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer();
        }

        uploadName = uploadName.replace(/\.[^/.]+$/, "") + ".webp";
        uploadType = "image/webp";

        if (THUMB_FOLDERS.has(folder.toLowerCase())) {
          thumbBuffer = await sharp(buffer)
            .rotate()
            .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
            .webp({ quality: THUMB_QUALITY })
            .toBuffer();
        }
      } catch (imgErr) {
        console.warn("Image optimization skipped, uploading original:", imgErr);
      }
    }

    const result = await uploadBufferToB2(
      buffer,
      uploadName,
      uploadType,
      folder
    );

    let thumbKey: string | undefined;
    let thumbUrl: string | undefined;
    if (thumbBuffer && /\.webp$/i.test(result.key)) {
      const candidateThumbKey = result.key.replace(/\.webp$/i, "-sm.webp");
      try {
        await b2Client.send(
          new PutObjectCommand({
            Bucket: B2_BUCKET,
            Key: candidateThumbKey,
            Body: thumbBuffer,
            ContentType: "image/webp",
            CacheControl: IMMUTABLE_CACHE_CONTROL,
          })
        );
        thumbKey = candidateThumbKey;
        thumbUrl = getB2MediaUrl(candidateThumbKey);
      } catch (thumbErr) {
        console.warn("Thumbnail upload skipped:", thumbErr);
      }
    }

    return NextResponse.json({
      success: true,
      url: result.url,
      key: result.key,
      name: uploadName,
      size: buffer.length,
      ...(thumbKey && thumbUrl ? { thumbKey, thumbUrl } : {}),
    });
  } catch (error: any) {
    console.error("Backblaze B2 Upload Error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Internal upload error" },
      { status: 500 }
    );
  }
}
