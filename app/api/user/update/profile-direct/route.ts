import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";
import { sniffImageMime } from "@/lib/uploadPolicy";
import {
  deleteOldAvatarObjects,
  resolveDirectCdnUrlIfMediaProxy,
  resolveUserAvatarFields,
  uploadBufferToB2,
} from "@/lib/b2";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription hasCoreProfile isProfileCompleted";

const DIRECT_RATE_LIMIT_MAX = 10;
const DIRECT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized (no user email)" },
        { status: 401 },
      );
    }

    await connectMongo();

    const targetUser: any = await User.findOne({ email: userEmail })
      .select("_id image imageMd imageSm")
      .lean();

    if (!targetUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 },
      );
    }

    const userIdStr = String(targetUser._id);

    // Rate limit: max 10 direct avatar uploads per 10 minutes per user
    const rate = await checkDistributedRateLimit(
      `profile-direct:user:${userIdStr}`,
      DIRECT_RATE_LIMIT_MAX,
      DIRECT_RATE_LIMIT_WINDOW_MS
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
        },
      );
    }

    const body = await req.json().catch(() => null);
    const image = body?.image;

    if (typeof image !== "string" || !image.startsWith("data:image/")) {
      return NextResponse.json(
        { success: false, message: "Invalid image payload" },
        { status: 400 },
      );
    }

    if (image.length > 3_500_000) {
      return NextResponse.json(
        { success: false, message: "Image is too large" },
        { status: 413 },
      );
    }

    const match = image.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
    if (!match) {
      return NextResponse.json(
        { success: false, message: "Invalid image data URI format" },
        { status: 400 },
      );
    }

    const buffer = Buffer.from(match[1], "base64");
    const detectedMime = sniffImageMime(buffer);
    if (!detectedMime) {
      return NextResponse.json(
        {
          success: false,
          message: "Invalid or unsupported image content. Use JPEG, PNG, or WebP.",
        },
        { status: 400 },
      );
    }

    const ext =
      detectedMime === "image/png"
        ? "png"
        : detectedMime === "image/webp"
          ? "webp"
          : "jpg";

    let canonicalUrl = "";
    try {
      const { url } = await uploadBufferToB2(
        buffer,
        `avatar-direct-${Date.now()}.${ext}`,
        detectedMime,
        `profiles/${userIdStr}`
      );
      canonicalUrl = url;
    } catch (uploadErr) {
      console.error("B2 direct avatar upload failed:", uploadErr);
      return NextResponse.json(
        { success: false, message: "Image upload failed, please retry" },
        { status: 502 },
      );
    }

    const user = await User.findByIdAndUpdate(
      targetUser._id,
      {
        $set: {
          image: canonicalUrl,
          imageMd: canonicalUrl,
          imageSm: canonicalUrl,
          updatedAt: new Date(),
        },
      },
      { new: true },
    )
      .select(PROFILE_FIELDS)
      .lean();

    after(async () => {
      await deleteOldAvatarObjects(
        [targetUser.image, targetUser.imageMd, targetUser.imageSm],
        [canonicalUrl]
      ).catch(() => {});
    });

    const signedUrl = resolveDirectCdnUrlIfMediaProxy(canonicalUrl);
    return NextResponse.json({
      success: true,
      url: signedUrl,
      urls: { image: signedUrl, imageMd: signedUrl, imageSm: signedUrl },
      user: user ? resolveUserAvatarFields(user as any) : user,
    });
  } catch (error) {
    console.error("Profile direct upload error:", error);
    return NextResponse.json(
      { success: false, message: "Upload failed" },
      { status: 500 },
    );
  }
}
