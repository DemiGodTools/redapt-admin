import { NextRequest, NextResponse } from "next/server";
import { uploadBufferToB2 } from "@/lib/b2";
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

    // Compress & resize raster images to WebP at upload time.
    // Lazy-load sharp so a missing native binary never crashes route initialization.
    if (OPTIMIZABLE_IMAGE_TYPES.has(uploadType)) {
      try {
        const { default: sharp } = await import("sharp");
        const maxWidth = getMaxWidthForFolder(folder);
        buffer = await sharp(buffer)
          .rotate() // auto-orient based on EXIF
          .resize({ width: maxWidth, withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();

        uploadName = uploadName.replace(/\.[^/.]+$/, "") + ".webp";
        uploadType = "image/webp";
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

    return NextResponse.json({
      success: true,
      url: result.url,
      key: result.key,
      name: uploadName,
      size: buffer.length,
    });
  } catch (error: any) {
    console.error("Backblaze B2 Upload Error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Internal upload error" },
      { status: 500 }
    );
  }
}
