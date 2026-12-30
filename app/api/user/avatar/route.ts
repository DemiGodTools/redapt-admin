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
import { checkDistributedRateLimit } from "@/lib/userAuth";
import { sniffImageMime } from "@/lib/uploadPolicy";

export const dynamic = "force-dynamic";

const MAX_VARIANT_BYTES = 3 * 1024 * 1024;
const AVATAR_RATE_LIMIT_MAX = 10;
const AVATAR_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const VARIANTS = [
  { field: "sm", column: "imageSm", suffix: "sm" },
  { field: "md", column: "imageMd", suffix: "md" },
  { field: "lg", column: "image", suffix: "lg" },
] as const;

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription hasCoreProfile isProfileCompleted";

function validateUserAvatarKey(
  rawKey: unknown,
  userIdStr: string
): { ok: true; key: string } | { ok: false; status: 400 | 403; message: string } {
  if (typeof rawKey !== "string") {
    return { ok: false, status: 400, message: "Invalid avatar storage key" };
  }
  const key = rawKey.trim();
  if (!key || key.includes("..") || key.includes("\\") || key.startsWith("/")) {
    return { ok: false, status: 400, message: "Invalid avatar storage key" };
  }
  if (!key.startsWith("profiles/")) {
    return { ok: false, status: 400, message: "Invalid avatar storage key" };
  }
  const expectedPrefix = `profiles/${userIdStr}/`;
  if (!key.startsWith(expectedPrefix)) {
    return {
      ok: false,
      status: 403,
      message: "Forbidden: avatar key does not belong to this user",
    };
  }
  return { ok: true, key };
}

/**
 * Multi-resolution profile photo upload.
 *
 * Supports:
 *   1. JSON commit path for direct-to-B2 presigned uploads:
 *      - { keys: { lg: "profiles/<uid>/...", md?: "...", sm?: "..." } }
 *      - legacy single { key: "profiles/<uid>/..." }
 *   2. Multipart fallback path (128 / 256 / 512 JPEGs).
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

    const userIdStr = String(user._id);

    // Rate limit: max 10 avatar uploads/commits per 10 minutes per user
    const rate = await checkDistributedRateLimit(
      `avatar:user:${userIdStr}`,
      AVATAR_RATE_LIMIT_MAX,
      AVATAR_RATE_LIMIT_WINDOW_MS
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "Too many profile photo updates. Please try again later.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(rate.retryAfterSec) },
        }
      );
    }

    const contentType = req.headers.get("content-type") || "";

    // Fast path: Direct-to-B2 presigned upload commit
    if (contentType.includes("application/json")) {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return NextResponse.json(
          { success: false, message: "Invalid commit payload" },
          { status: 400 }
        );
      }

      const rawLg = body?.keys?.lg ?? body?.key;
      const lgCheck = validateUserAvatarKey(rawLg, userIdStr);
      if (!lgCheck.ok) {
        return NextResponse.json(
          { success: false, message: lgCheck.message },
          { status: lgCheck.status }
        );
      }

      let mdKey = lgCheck.key;
      if (body?.keys?.md !== undefined && body?.keys?.md !== null && body?.keys?.md !== "") {
        const mdCheck = validateUserAvatarKey(body.keys.md, userIdStr);
        if (!mdCheck.ok) {
          return NextResponse.json(
            { success: false, message: mdCheck.message },
            { status: mdCheck.status }
          );
        }
        mdKey = mdCheck.key;
      }

      let smKey = mdKey;
      if (body?.keys?.sm !== undefined && body?.keys?.sm !== null && body?.keys?.sm !== "") {
        const smCheck = validateUserAvatarKey(body.keys.sm, userIdStr);
        if (!smCheck.ok) {
          return NextResponse.json(
            { success: false, message: smCheck.message },
            { status: smCheck.status }
          );
        }
        smKey = smCheck.key;
      }

      // Store permanent non-expiring canonical URLs in MongoDB; return fresh signed CDN URLs to client
      const setFields = {
        image: getB2MediaUrl(lgCheck.key),
        imageMd: getB2MediaUrl(mdKey),
        imageSm: getB2MediaUrl(smKey),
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
        await deleteOldAvatarObjects(oldAvatarUrls, Object.values(setFields)).catch(() => {});
      });

      const responseUrls = {
        image: resolveDirectCdnUrlIfMediaProxy(setFields.image),
        imageMd: resolveDirectCdnUrlIfMediaProxy(setFields.imageMd),
        imageSm: resolveDirectCdnUrlIfMediaProxy(setFields.imageSm),
      };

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
    const uploads = await Promise.all(
      prepared.map(async (item) => {
        const { url } = await uploadBufferToB2(
          item.buffer,
          `avatar-${item.suffix}-${ts}.${item.extension}`,
          item.mime,
          `profiles/${userIdStr}`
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
