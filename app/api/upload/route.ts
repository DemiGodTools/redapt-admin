import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { uploadBufferToB2 } from "@/lib/b2";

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
    const formData = await req.formData();
    const file = formData.get("file") as File;
    const folder = (formData.get("folder") as string) || "media";

    if (!file) {
      return NextResponse.json(
        { success: false, message: "No file uploaded" },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    let buffer: Buffer = Buffer.from(arrayBuffer);
    let uploadName = file.name;
    let uploadType = file.type || "application/octet-stream";

    // Compress & resize raster images to WebP at upload time
    if (OPTIMIZABLE_IMAGE_TYPES.has(uploadType.toLowerCase())) {
      try {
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
