import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Referral } from "@/models/Referral.model";
import { logActivity } from "@/lib/activityLogger";
import { resolveUserAvatarFields } from "@/lib/b2";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";
import { RESERVED_USERNAMES } from "@/lib/reservedUsernames";
import { findAvailableUsernameSuggestions } from "@/lib/usernameSuggestions";

export const dynamic = "force-dynamic";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription hasCoreProfile isProfileCompleted";

function normalizeVisibility(body: any): "Public" | "Private" | null {
  if (body?.isPrivate === true) return "Private";
  if (body?.isPrivate === false) return "Public";
  const raw = body?.profileVisibility ?? body?.visibility;
  if (raw === "Private") return "Private";
  if (raw === "Public") return "Public";
  return null;
}

export async function POST(req: NextRequest) {
  let requestedConflictUsername = "";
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
      const updatePatch: Record<string, any> = { isProfileCompleted: true };
      if (tier !== 2) {
        updatePatch.hasCoreProfile = true;
      }
      const updated = await User.findOneAndUpdate(
        { email: userEmail },
        { $set: updatePatch },
        { new: true }
      )
        .select(PROFILE_FIELDS)
        .lean();

      if (!updated) {
        return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
      }

      return NextResponse.json({
        success: true,
        user: resolveUserAvatarFields(updated as any),
      });
    }

    const isTier1 = tier === 1;
    const isTier2 = tier === 2;

    await connectMongo();

    // ----------------------------------------------------------------------
    // Tier 2: Profile Polish (Optional Profession, Bio, Interests)
    // Single atomic findOneAndUpdate — zero extra reads before or after.
    // Avatar URLs are strictly managed by /api/user/avatar (never overwritten here).
    // ----------------------------------------------------------------------
    if (isTier2) {
      const updateFields: Record<string, any> = {
        hasCoreProfile: true,
        isProfileCompleted: true,
      };
      if (typeof profession === "string") {
        updateFields.profession = profession.trim().slice(0, 60);
      }
      if (typeof bio === "string") {
        updateFields.bio = bio.trim().slice(0, 160);
      }
      if (Array.isArray(interests)) {
        updateFields.interests = interests
          .filter((i: unknown): i is string => typeof i === "string" && i.trim().length > 0)
          .slice(0, 12);
      }

      const slimUser: any = await User.findOneAndUpdate(
        { email: userEmail },
        { $set: updateFields },
        { new: true }
      )
        .select(PROFILE_FIELDS)
        .lean();

      if (!slimUser) {
        return NextResponse.json(
          { success: false, message: "User not found" },
          { status: 404 }
        );
      }

      const userIdStr = slimUser._id.toString();
      const userNameStr = slimUser.name || userEmail;
      const userHandleStr = slimUser.userId;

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
        user: resolveUserAvatarFields(slimUser),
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
    requestedConflictUsername = cleanUsername;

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

    // Lightweight metadata projection (avoids loading full user doc with likes/recentReads)
    const currentUser: any = await User.findOne({ email: userEmail })
      .select("_id userId isProfileCompleted referredBy")
      .lean();

    if (!currentUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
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

      const existingUser = await User.exists({
        userId: cleanUsername,
        _id: { $ne: currentUser._id },
      });

      if (existingUser) {
        const suggestions = await findAvailableUsernameSuggestions(cleanUsername, 3);
        return NextResponse.json(
          {
            success: false,
            message: "This username is already taken. Please choose another.",
            suggestions,
          },
          { status: 409 }
        );
      }
    }

    const cleanVisibility: "Public" | "Private" = requestedVisibility || "Public";

    const updateFields: Record<string, any> = {
      name: cleanName,
      userId: cleanUsername,
      visibility: cleanVisibility,
      hasCoreProfile: true,
    };

    if (usernameChanged) {
      updateFields.usernameLastChangedAt = new Date();
    }

    if (!isTier1) {
      updateFields.profession = cleanProfession;
      updateFields.bio = typeof bio === "string" ? bio.trim().slice(0, 160) : "";
      updateFields.interests = Array.isArray(interests)
        ? interests
            .filter((i: unknown): i is string => typeof i === "string" && i.trim().length > 0)
            .slice(0, 12)
        : [];
      updateFields.isProfileCompleted = true;
    }

    // NOTE: We intentionally do NOT overwrite currentUser.image here.
    // /api/user/avatar is the single source of truth for canonical B2 avatar URLs.
    // Single atomic update returning slim projected profile (eliminates extra findById round-trip)
    const slimUser: any = await User.findOneAndUpdate(
      { email: userEmail },
      { $set: updateFields },
      { new: true }
    )
      .select(PROFILE_FIELDS)
      .lean();

    if (!slimUser) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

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
      user: resolveUserAvatarFields(slimUser),
    });
  } catch (error: any) {
    console.error("Profile setup error:", error);
    if (error?.code === 11000) {
      const key = error?.keyPattern ? Object.keys(error.keyPattern)[0] : "userId";
      if (key === "userId") {
        const suggestions = requestedConflictUsername
          ? await findAvailableUsernameSuggestions(requestedConflictUsername, 3)
          : [];
        return NextResponse.json(
          {
            success: false,
            message: "This username is already taken. Please choose another.",
            suggestions,
          },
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
