import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Referral } from "@/models/Referral.model";
import { logActivity } from "@/lib/activityLogger";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription isProfileCompleted";

const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "readapt",
  "root",
  "support",
  "help",
  "official",
  "moderator",
  "system",
  "api",
  "dev",
  "developer",
  "guest",
  "null",
  "undefined",
]);

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized. Please login again." },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { name, username, profession, bio, interests, visibility, image, profilePhoto, skipOnboarding } = body;

    if (skipOnboarding === true) {
      await connectMongo();
      const updated = await User.findOneAndUpdate(
        { email: userEmail },
        { $set: { isProfileCompleted: true } },
        { new: true }
      ).select("-__v");
      if (!updated) {
        return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
      }
      return NextResponse.json({ success: true, user: updated });
    }

    // Validate Name
    const cleanName = typeof name === "string" ? name.trim() : "";
    if (cleanName.length < 2) {
      return NextResponse.json(
        { success: false, message: "Name must be at least 2 characters" },
        { status: 400 }
      );
    }

    // Validate Username
    const cleanUsername = typeof username === "string" ? username.trim().toLowerCase() : "";
    if (cleanUsername.length < 3 || cleanUsername.length > 20) {
      return NextResponse.json(
        { success: false, message: "Username must be between 3 and 20 characters" },
        { status: 400 }
      );
    }

    const validPattern = /^[a-zA-Z0-9_]+$/;
    if (!validPattern.test(cleanUsername)) {
      return NextResponse.json(
        { success: false, message: "Username can only contain letters, numbers, and underscores" },
        { status: 400 }
      );
    }

    if (RESERVED_USERNAMES.has(cleanUsername)) {
      return NextResponse.json(
        { success: false, message: "This username is reserved and cannot be used" },
        { status: 400 }
      );
    }

    // Validate Profession
    const cleanProfession = typeof profession === "string" ? profession.trim() : "";
    if (!cleanProfession) {
      return NextResponse.json(
        { success: false, message: "Please select a profession" },
        { status: 400 }
      );
    }

    // Clean Bio
    const cleanBio = typeof bio === "string" ? bio.trim().slice(0, 160) : "";

    // Clean Interests
    const cleanInterests = Array.isArray(interests)
      ? interests.filter((i) => typeof i === "string" && i.trim().length > 0).slice(0, 12)
      : [];

    // Clean Visibility
    const cleanVisibility = visibility === "Private" ? "Private" : "Public";

    await connectMongo();

    const currentUser = await User.findOne({ email: userEmail });
    if (!currentUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    // If username is changing, ensure uniqueness; only rate-limit returning users
    // who have already completed initial onboarding.
    if (currentUser.userId !== cleanUsername) {
      if (currentUser.isProfileCompleted) {
        const rateLimit = await checkDistributedRateLimit(
          `update-username:user:${currentUser._id.toString()}`,
          5,
          3_600_000
        );
        if (!rateLimit.allowed) {
          return NextResponse.json(
            {
              success: false,
              message: "Too many username changes. Please try again later.",
            },
            {
              status: 429,
              headers: { "Retry-After": String(rateLimit.retryAfterSec) },
            }
          );
        }
      }

      const existingUser = await User.findOne({
        userId: cleanUsername,
        _id: { $ne: currentUser._id },
      })
        .select("_id")
        .lean();

      if (existingUser) {
        return NextResponse.json(
          { success: false, message: "This username is already taken. Please choose another." },
          { status: 409 }
        );
      }
    }

    // Update user document
    currentUser.name = cleanName;
    currentUser.userId = cleanUsername;
    currentUser.profession = cleanProfession;
    currentUser.bio = cleanBio;
    currentUser.interests = cleanInterests;
    currentUser.visibility = cleanVisibility;
    currentUser.isProfileCompleted = true;
    currentUser.usernameLastChangedAt = new Date();

    const photoToSet = (typeof image === "string" && image.trim()) || (typeof profilePhoto === "string" && profilePhoto.trim());
    if (photoToSet && !photoToSet.startsWith("file://") && !photoToSet.startsWith("content://")) {
      currentUser.image = photoToSet;
    }

    await currentUser.save();

    // Update snapshot in Referral collection if this user was referred
    try {
      await Referral.updateOne(
        { referee: currentUser._id },
        { $set: { refereeName: cleanName, refereeUserId: cleanUsername } }
      );
    } catch {}

    const slimUser = await User.findById(currentUser._id)
      .select(PROFILE_FIELDS)
      .lean();

    logActivity({
      action: "PROFILE_SETUP_COMPLETED",
      category: "auth",
      title: `${cleanName} (@${cleanUsername})`,
      description: `Completed profile setup with profession "${cleanProfession}" and ${cleanVisibility} visibility`,
      performedBy: cleanName || userEmail,
      performedByRole: "user",
      metadata: { userId: currentUser._id.toString() },
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      message: "Profile updated successfully!",
      user: slimUser,
    });
  } catch (error: any) {
    console.error("Profile setup error:", error);
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, message: "Username is already taken" },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to save profile" },
      { status: 500 }
    );
  }
}
