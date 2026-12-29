import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getAuthenticatedUser } from "@/lib/userAuth";
import {
  deleteOldAvatarObjects,
  resolveDirectCdnUrlIfMediaProxy,
  resolveUserAvatarFields,
  uploadBufferToB2,
} from "@/lib/b2";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription isProfileCompleted";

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

    const body = await req.json();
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

    let canonicalUrl = "";
    const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) {
      return NextResponse.json(
        { success: false, message: "Invalid image data URI format" },
        { status: 400 },
      );
    }

    try {
      const mime = match[1].toLowerCase();
      const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
      const buffer = Buffer.from(match[2], "base64");
      const { url } = await uploadBufferToB2(
        buffer,
        `avatar-direct-${Date.now()}.${ext}`,
        mime,
        "profiles"
      );
      canonicalUrl = url;
    } catch (uploadErr) {
      console.error("B2 direct avatar upload failed:", uploadErr);
      return NextResponse.json(
        { success: false, message: "Image upload failed, please retry" },
        { status: 502 },
      );
    }

    const prevUser: any = await User.findOneAndUpdate(
      { email: userEmail },
      {
        $set: {
          image: canonicalUrl,
          imageMd: canonicalUrl,
          imageSm: canonicalUrl,
          updatedAt: new Date(),
        },
      },
      { new: false },
    )
      .select("_id image imageMd imageSm")
      .lean();

    if (!prevUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 },
      );
    }

    const user = await User.findById(prevUser._id).select(PROFILE_FIELDS).lean();

    after(async () => {
      await deleteOldAvatarObjects(
        [prevUser.image, prevUser.imageMd, prevUser.imageSm],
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
