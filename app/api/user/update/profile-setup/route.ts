import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Referral } from "@/models/Referral.model";
import { logActivity } from "@/lib/activityLogger";
import { resolveUserAvatarFields } from "@/lib/b2";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription hasCoreProfile isProfileCompleted";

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

function normalizeVisibility(body: any): "Public" | "Private" | null {
  if (body?.isPrivate === true) return "Private";
  if (body?.isPrivate === false) return "Public";
  const raw = body?.profileVisibility ?? body?.visibility;
  if (raw === "Private") return "Private";
  if (raw === "Public") return "Public";
  return null;
}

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
    const {
      name,
      username,
      userId: bodyUserId,
      profession,
      bio,
      interests,
      skipOnboarding,
      tier,
    } = body;

    const requestedVisibility = normalizeVisibility(body);

    // Explicit skip for onboarding (marks Tier 2 skipped / completed so user enters Home)
    if (skipOnboarding === true) {
      await connectMongo();
      const existing = await User.findOne({ email: userEmail }).select("_id hasCoreProfile");
      if (!existing) {
        return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
      }
      const updatePatch: Record<string, any> = { isProfileCompleted: true };
      if (tier !== 2) {
        updatePatch.hasCoreProfile = true;
      }
      const updated = await User.findByIdAndUpdate(
        existing._id,
        { $set: updatePatch },
        { new: true }
      )
        .select(PROFILE_FIELDS)
        .lean();

      return NextResponse.json({
        success: true,
        user: updated ? resolveUserAvatarFields(updated as any) : updated,
      });
    }

    const isTier1 = tier === 1;
    const isTier2 = tier === 2;

    await connectMongo();

    const currentUser = await User.findOne({ email: userEmail });
    if (!currentUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    // ----------------------------------------------------------------------
    // Tier 2: Profile Polish (Optional Profession, Bio, Interests)
    // Avatar URLs are strictly managed by /api/user/avatar (never overwritten here).
    // ----------------------------------------------------------------------
    if (isTier2) {
      if (typeof profession === "string") {
        currentUser.profession = profession.trim().slice(0, 60);
      }
      if (typeof bio === "string") {
        currentUser.bio = bio.trim().slice(0, 160);
      }
      if (Array.isArray(interests)) {
        currentUser.interests = interests
          .filter((i: unknown): i is string => typeof i === "string" && i.trim().length > 0)
          .slice(0, 12);
      }
      currentUser.hasCoreProfile = true;
      currentUser.isProfileCompleted = true;

      await currentUser.save();

      const slimUser = await User.findById(currentUser._id)
        .select(PROFILE_FIELDS)
        .lean();

      const userIdStr = currentUser._id.toString();
      const userNameStr = currentUser.name || userEmail;
      const userHandleStr = currentUser.userId;

      after(async () => {
        await logActivity({
          action: "PROFILE_SETUP_COMPLETED",
          category: "auth",
          title: `${userNameStr} (@${userHandleStr})`,
          description: "Completed Tier 2 profile polish",
          performedBy: userNameStr,
          performedByRole: "user",
          metadata: { userId: userIdStr, tier: 2 },
        }).catch(() => {});
      });

      return NextResponse.json({
        success: true,
        message: "Profile updated successfully!",
        user: slimUser ? resolveUserAvatarFields(slimUser as any) : slimUser,
      });
    }

    // ----------------------------------------------------------------------
    // Tier 1 (Core Identity & Privacy) or Full Legacy Save
    // ----------------------------------------------------------------------
    const cleanName = typeof name === "string" ? name.trim() : "";
    if (cleanName.length < 2) {
      return NextResponse.json(
        { success: false, message: "Name must be at least 2 characters" },
        { status: 400 }
      );
    }

    const rawHandle = typeof username === "string" ? username : typeof bodyUserId === "string" ? bodyUserId : "";
    const cleanUsername = rawHandle.trim().toLowerCase();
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

    // Full legacy save (no tier specified) validates profession unless caller explicitly
    // sends allowOptionalProfession: true (used by 2-tier progressive onboarding consolidation).
    const allowOptionalProfession = body?.allowOptionalProfession === true;
    const cleanProfession = typeof profession === "string" ? profession.trim().slice(0, 60) : "";
    if (!isTier1 && !allowOptionalProfession && !cleanProfession) {
      return NextResponse.json(
        { success: false, message: "Please select a profession" },
        { status: 400 }
      );
    }

    // Check username uniqueness; rate-limit returning users who already completed onboarding
    const usernameChanged = currentUser.userId !== cleanUsername;
    if (usernameChanged) {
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

    const cleanVisibility: "Public" | "Private" = requestedVisibility || "Public";

    currentUser.name = cleanName;
    currentUser.userId = cleanUsername;
    currentUser.visibility = cleanVisibility;
    currentUser.hasCoreProfile = true;

    if (usernameChanged) {
      currentUser.usernameLastChangedAt = new Date();
    }

    if (!isTier1) {
      currentUser.profession = cleanProfession;
      currentUser.bio = typeof bio === "string" ? bio.trim().slice(0, 160) : "";
      currentUser.interests = Array.isArray(interests)
        ? interests
            .filter((i: unknown): i is string => typeof i === "string" && i.trim().length > 0)
            .slice(0, 12)
        : [];
      currentUser.isProfileCompleted = true;
    }

    // NOTE: We intentionally do NOT overwrite currentUser.image here.
    // /api/user/avatar is the single source of truth for canonical B2 avatar URLs.

    await currentUser.save();

    const slimUser = await User.findById(currentUser._id)
      .select(PROFILE_FIELDS)
      .lean();

    const hasReferrer = Boolean(currentUser.referredBy);
    const userObjectId = currentUser._id;
    const userIdStr = currentUser._id.toString();

    after(async () => {
      if (hasReferrer) {
        await Referral.updateOne(
          { referee: userObjectId },
          { $set: { refereeName: cleanName, refereeUserId: cleanUsername } }
        ).catch(() => {});
      }

      await logActivity({
        action: isTier1 ? "PROFILE_TIER1_COMPLETED" : "PROFILE_SETUP_COMPLETED",
        category: "auth",
        title: `${cleanName} (@${cleanUsername})`,
        description: isTier1
          ? `Completed Tier 1 core profile (${cleanVisibility} visibility)`
          : `Completed profile setup with profession "${cleanProfession}" and ${cleanVisibility} visibility`,
        performedBy: cleanName || userEmail,
        performedByRole: "user",
        metadata: { userId: userIdStr, tier: isTier1 ? 1 : "full" },
      }).catch(() => {});
    });

    return NextResponse.json({
      success: true,
      message: isTier1 ? "Core profile saved!" : "Profile updated successfully!",
      user: slimUser ? resolveUserAvatarFields(slimUser as any) : slimUser,
    });
  } catch (error: any) {
    console.error("Profile setup error:", error);
    if (error?.code === 11000) {
      const key = error?.keyPattern ? Object.keys(error.keyPattern)[0] : "userId";
      if (key === "userId") {
        return NextResponse.json(
          { success: false, message: "This username is already taken. Please choose another." },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { success: false, message: "Conflict saving profile. Please try again." },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to save profile" },
      { status: 500 }
    );
  }
}
