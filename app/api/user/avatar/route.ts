import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import {
  deleteOldAvatarObjects,
  getB2MediaUrl,
  resolveDirectCdnUrlIfMediaProxy,
  resolveUserAvatarFields,
  uploadBufferToB2,
} from "@/lib/b2";
import { User } from "@/models/User.model";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";

export const dynamic = "force-dynamic";

const MAX_VARIANT_BYTES = 3 * 1024 * 1024;
const VARIANTS = [
  { field: "sm", column: "imageSm", suffix: "sm" },
  { field: "md", column: "imageMd", suffix: "md" },
  { field: "lg", column: "image", suffix: "lg" },
] as const;

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription isProfileCompleted";

/**
 * Verifies the real file signature instead of trusting the client-supplied
 * Content-Type. An .exe renamed to .jpg, or a PNG claiming to be JPEG, is
 * rejected here before it ever reaches storage.
 */
function sniffImageMime(buffer: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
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

/**
 * Multi-resolution profile photo upload.
 *
 * The client resizes locally and posts up to three square JPEGs (128/256/512).
 * Storing all three means a 32px comment avatar downloads ~6 KB instead of the
 * full-size photo, while the profile header still gets a crisp 512px image.
 */
export async function POST(req: NextRequest) {
  try {
    // Auth resolves the user from Mongo, so connect before that lookup.
    await connectMongo();

    const { user } = await getVerifiedUserAndEntitlement(req);
    if (!user) {
      return NextResponse.json(
        { success: false, message: "Unauthorized. Please log in again." },
        { status: 401 }
      );
    }

    const contentType = req.headers.get("content-type") || "";

    // Fast path: Direct-to-B2 presigned upload commit ({ key: "profiles/..." })
    if (contentType.includes("application/json")) {
      const body = await req.json().catch(() => null);
      const rawKey = typeof body?.key === "string" ? body.key.trim() : "";
      if (!rawKey || !rawKey.startsWith("profiles/") || rawKey.includes("..")) {
        return NextResponse.json(
          { success: false, message: "Invalid avatar storage key" },
          { status: 400 }
        );
      }

      // Store permanent non-expiring canonical URL in MongoDB; return fresh signed CDN URL to client
      const canonicalUrl = getB2MediaUrl(rawKey);
      const setFields = {
        image: canonicalUrl,
        imageMd: canonicalUrl,
        imageSm: canonicalUrl,
      };
      const oldAvatarUrls = [user.image, (user as any).imageMd, (user as any).imageSm];

      const updated = await User.findByIdAndUpdate(
        user._id,
        { $set: setFields },
        { new: true }
      )
        .select(PROFILE_FIELDS)
        .lean();

      after(async () => {
        await deleteOldAvatarObjects(oldAvatarUrls, [canonicalUrl]).catch(() => {});
      });

      const cdnUrl = resolveDirectCdnUrlIfMediaProxy(canonicalUrl);
      const responseUrls = { image: cdnUrl, imageMd: cdnUrl, imageSm: cdnUrl };

      return NextResponse.json(
        {
          success: true,
          urls: responseUrls,
          user: updated ? resolveUserAvatarFields(updated as any) : updated,
        },
        { headers: { "Cache-Control": "private, no-store" } }
      );
    }

    if (!contentType.includes("multipart/form-data")) {
      return NextResponse.json(
        { success: false, message: "Expected a multipart image upload" },
        { status: 415 }
      );
    }

    const formData = await req.formData().catch(() => null);
    if (!formData) {
      return NextResponse.json(
        { success: false, message: "Could not read the uploaded image" },
        { status: 400 }
      );
    }

    const prepared: Array<{
      column: string;
      suffix: string;
      buffer: Buffer;
      mime: "image/jpeg" | "image/png" | "image/webp";
      extension: string;
    }> = [];

    for (const variant of VARIANTS) {
      const file = formData.get(variant.field);
      if (!(file instanceof File)) continue;

      if (file.size > MAX_VARIANT_BYTES) {
        return NextResponse.json(
          {
            success: false,
            message: "That image is too large. Please choose one under 10 MB.",
          },
          { status: 413 }
        );
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      const mime = sniffImageMime(buffer);
      if (!mime) {
        return NextResponse.json(
          {
            success: false,
            message: "Unsupported image format. Use JPG, PNG or WebP.",
          },
          { status: 415 }
        );
      }

      const extension = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
      prepared.push({
        column: variant.column,
        suffix: variant.suffix,
        buffer,
        mime,
        extension,
      });
    }

    if (prepared.length === 0) {
      return NextResponse.json(
        { success: false, message: "No image was uploaded" },
        { status: 400 }
      );
    }

    const ts = Date.now();
    const userIdStr = String(user._id);
    const uploads = await Promise.all(
      prepared.map(async (item) => {
        const { url } = await uploadBufferToB2(
          item.buffer,
          `avatar-${userIdStr}-${item.suffix}-${ts}.${item.extension}`,
          item.mime,
          "profiles"
        );
        return {
          column: item.column,
          canonicalUrl: url,
          cdnUrl: resolveDirectCdnUrlIfMediaProxy(url),
        };
      })
    );

    const setFields: Record<string, string> = {};
    const responseUrls: Record<string, string> = {};
    for (const upload of uploads) {
      setFields[upload.column] = upload.canonicalUrl;
      responseUrls[upload.column] = upload.cdnUrl;
    }

    // A single variant must still be usable across all avatar sizes.
    if (!setFields.image) {
      setFields.image = uploads[0].canonicalUrl;
      responseUrls.image = uploads[0].cdnUrl;
    }
    if (!setFields.imageMd) {
      setFields.imageMd = setFields.image;
      responseUrls.imageMd = responseUrls.image;
    }
    if (!setFields.imageSm) {
      setFields.imageSm = setFields.imageMd;
      responseUrls.imageSm = responseUrls.imageMd;
    }

    const oldAvatarUrls = [user.image, (user as any).imageMd, (user as any).imageSm];

    const updated = await User.findByIdAndUpdate(
      user._id,
      { $set: setFields },
      { new: true }
    )
      .select(PROFILE_FIELDS)
      .lean();

    // Clean up replaced B2 avatar objects after flushing response
    after(async () => {
      await deleteOldAvatarObjects(oldAvatarUrls, Object.values(setFields)).catch(() => {});
    });

    return NextResponse.json(
      {
        success: true,
        urls: responseUrls,
        user: updated ? resolveUserAvatarFields(updated as any) : updated,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error: any) {
    console.error("AVATAR UPLOAD ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Could not upload the photo. Please try again." },
      { status: 500 }
    );
  }
}
