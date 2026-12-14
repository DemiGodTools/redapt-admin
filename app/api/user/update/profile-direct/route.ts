import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getAuthenticatedUser } from "@/lib/userAuth";
import { deleteOldAvatarObjects, resolveDirectCdnUrlIfMediaProxy, uploadBufferToB2 } from "@/lib/b2";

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

    let finalUrl = image;
    const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (match) {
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
        finalUrl = resolveDirectCdnUrlIfMediaProxy(url);
      } catch {
        // Fallback to storing data URI if B2 upload fails
      }
    }

    const prevUser: any = await User.findOneAndUpdate(
      { email: userEmail },
      {
        $set: {
          image: finalUrl,
          imageMd: finalUrl,
          imageSm: finalUrl,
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

    deleteOldAvatarObjects(
      [prevUser.image, prevUser.imageMd, prevUser.imageSm],
      [finalUrl]
    ).catch(() => {});

    return NextResponse.json({
      success: true,
      url: finalUrl,
      urls: { image: finalUrl, imageMd: finalUrl, imageSm: finalUrl },
      user,
    });
  } catch (error) {
    console.error("Profile direct upload error:", error);
    return NextResponse.json(
      { success: false, message: "Upload failed" },
      { status: 500 },
    );
  }
}
