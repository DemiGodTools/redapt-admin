import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";
import { RESERVED_USERNAMES } from "@/lib/reservedUsernames";
import { findAvailableUsernameSuggestions } from "@/lib/usernameSuggestions";

export const dynamic = "force-dynamic";

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription hasCoreProfile isProfileCompleted";

const cleanSingleLineText = (value: unknown, max: number): string =>
  typeof value === "string"
    ? value.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max)
    : "";

const cleanMultilineBio = (value: unknown): string =>
  typeof value === "string"
    ? value
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        // Strip ASCII control chars except newline (\n)
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
        // Collapse horizontal runs of spaces/tabs without flattening intentional newlines
        .replace(/[ \t]+/g, " ")
        // Trim trailing/leading spaces on each line
        .split("\n")
        .map((line) => line.trim())
        .join("\n")
        // Collapse 3+ consecutive newlines to a single blank line
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : "";

/**
 * Lightweight, partial-update-safe profile edit endpoint used by the mobile
 * "Edit profile" sheet.
 *
 * - Pure-crypto JWT auth (0 extra DB round-trip when username is unchanged).
 * - Single atomic findOneAndUpdate for bio/name/profession/visibility/interests.
 * - Preserves intentional multi-line bio formatting (normalized \n, max 160 chars).
 * - Returns up to 3 available username suggestions on 409 conflict.
 */
export async function POST(req: NextRequest) {
  let requestedConflictUsername = "";

  try {
    // Pure-crypto JWT verification before touching MongoDB
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email?.toLowerCase().trim() || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized. Please log in again." },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { success: false, message: "Invalid request body" },
        { status: 400 }
      );
    }

    const updates: Record<string, unknown> = {};
    const errors: Record<string, string> = {};

    // Partial-field updates only: validate strictly what was explicitly provided
    if (body.name !== undefined) {
      const name = cleanSingleLineText(body.name, 40);
      if (name.length < 2) {
        errors.name = "Name must be at least 2 characters";
      } else if (name.length > 40) {
        errors.name = "Name must be 40 characters or fewer";
      } else {
        updates.name = name;
      }
    }

    const rawUsername = body.username !== undefined ? body.username : body.userId;
    let nextUsername: string | null = null;
    if (rawUsername !== undefined) {
      const username = String(rawUsername ?? "").trim().toLowerCase();
      if (!USERNAME_PATTERN.test(username)) {
        errors.username = "Use 3–20 letters, numbers or underscores";
      } else if (RESERVED_USERNAMES.has(username)) {
        errors.username = "That username is reserved";
      } else {
        nextUsername = username;
      }
    }

    if (body.bio !== undefined) {
      const bio = cleanMultilineBio(body.bio);
      if (bio.length > 160) {
        errors.bio = "Bio must be 160 characters or fewer";
      } else {
        updates.bio = bio;
      }
    }

    if (body.profession !== undefined) {
      const cleanedProfession = cleanSingleLineText(body.profession, 60);
      updates.profession = cleanedProfession;
      if (cleanedProfession.length > 0) {
        updates.isProfileCompleted = true;
      }
    }

    if (body.interests !== undefined) {
      const interests = Array.isArray(body.interests)
        ? body.interests
            .filter((item: unknown): item is string => typeof item === "string")
            .map((item: string) => cleanSingleLineText(item, 32))
            .filter(Boolean)
            .slice(0, 12)
        : [];
      updates.interests = interests;
    }

    if (body.visibility !== undefined) {
      updates.visibility = body.visibility === "Private" ? "Private" : "Public";
    }

    if (Object.keys(errors).length > 0) {
      return NextResponse.json(
        { success: false, message: Object.values(errors)[0], errors },
        { status: 400 }
      );
    }

    await connectMongo();

    const userFilter: Record<string, any> =
      authUser?.userId && Types.ObjectId.isValid(String(authUser.userId))
        ? { _id: authUser.userId }
        : { email: userEmail };

    // Only touch username rate-limit & conflict checks when a username field was actually sent
    if (nextUsername) {
      requestedConflictUsername = nextUsername;

      const currentUser: any = await User.findOne(userFilter)
        .select("_id userId")
        .lean();

      if (!currentUser) {
        return NextResponse.json(
          { success: false, message: "User not found" },
          { status: 404 }
        );
      }

      if (nextUsername !== currentUser.userId) {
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

        const taken = await User.exists({
          userId: nextUsername,
          _id: { $ne: currentUser._id },
        });
        if (taken) {
          const suggestions = await findAvailableUsernameSuggestions(nextUsername, 3);
          return NextResponse.json(
            {
              success: false,
              message: "That username is already taken",
              errors: { username: "That username is already taken" },
              suggestions,
            },
            { status: 409 }
          );
        }

        updates.userId = nextUsername;
        updates.usernameLastChangedAt = new Date();
      }
    }

    if (Object.keys(updates).length === 0) {
      // Caller sent only their unchanged current username — return fresh user profile cleanly
      if (nextUsername) {
        const existing = await User.findOne(userFilter).select(PROFILE_FIELDS).lean();
        if (!existing) {
          return NextResponse.json(
            { success: false, message: "User not found" },
            { status: 404 }
          );
        }
        return NextResponse.json(
          { success: true, message: "Profile updated", user: existing },
          { headers: { "Cache-Control": "private, no-store" } }
        );
      }
      return NextResponse.json(
        { success: false, message: "Nothing to update" },
        { status: 400 }
      );
    }

    const updated = await User.findOneAndUpdate(
      userFilter,
      { $set: updates },
      { new: true, runValidators: true }
    )
      .select(PROFILE_FIELDS)
      .lean();

    if (!updated) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { success: true, message: "Profile updated", user: updated },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error: any) {
    console.error("UPDATE DETAILS ERROR:", error);
    // Mongo duplicate key from a concurrent rename.
    if (error?.code === 11000) {
      const suggestions = requestedConflictUsername
        ? await findAvailableUsernameSuggestions(requestedConflictUsername, 3).catch(
            () => []
          )
        : [];
      return NextResponse.json(
        {
          success: false,
          message: "That username is already taken",
          errors: { username: "That username is already taken" },
          suggestions,
        },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { success: false, message: "Could not update profile" },
      { status: 500 }
    );
  }
}
