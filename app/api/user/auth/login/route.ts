import crypto from "crypto";
import { logActivity } from "@/lib/activityLogger";
import { after, NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import { createRemoteJWKSet, jwtVerify } from "jose";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import "@/models/Chapter.model";
import "@/models/Category.model";
import "@/models/Series.model";
import { Comment } from "@/models/Comment.model";
import { ensureUserReferralCode } from "@/lib/referralHelper";
import { checkRateLimit, getClientIp, getJwtSigningSecret } from "@/lib/userAuth";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";
import {
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
  resolveUserAvatarFields,
} from "@/lib/b2";

const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs")
);
const GOOGLE_FETCH_TIMEOUT_MS = 4500;
const REMOTE_CONFIG_TIMEOUT_MS = 1500;

interface GoogleTokenInfo {
  email?: string;
  email_verified?: boolean | string;
  aud?: string;
  azp?: string;
  name?: string;
  picture?: string;
  sub?: string;
  error_description?: string;
}

const DEFAULT_GOOGLE_CLIENT_ID =
  "1001972321456-g4vaean9s9k5401fnhqaum1erft9q2vh.apps.googleusercontent.com";

function getAllowedGoogleAudiences(): Set<string> {
  const allowed = new Set<string>();
  const envWebId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID?.replace(/["']/g, "").trim();
  const envServerId = process.env.GOOGLE_CLIENT_ID?.replace(/["']/g, "").trim();
  if (envWebId) allowed.add(envWebId);
  if (envServerId) allowed.add(envServerId);
  allowed.add(DEFAULT_GOOGLE_CLIENT_ID);
  return allowed;
}

function generateUniqueHandle(email: string, suffixLength: number = 6): string {
  const baseId = email.split("@")[0] || "reader";
  const cleaned = baseId.replace(/[^a-zA-Z]/g, "").toLowerCase();
  const prefix = cleaned.slice(0, 12) || "reader";
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, suffixLength);
  return `${prefix}_${suffix}`;
}

export async function POST(req: Request) {
  try {
    // 1. Sliding-window IP rate limit to block brute-force / bot token spamming
    const clientIp = getClientIp(req);
    const rate = checkRateLimit(`login:${clientIp}`, 15, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "Too many sign-in attempts. Please wait a minute and try again.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(rate.retryAfterSec) },
        }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { success: false, message: "Invalid request payload" },
        { status: 400 }
      );
    }

    const { googleAccessToken, idToken } = body;

    const isJwt = (t?: unknown): boolean =>
      typeof t === "string" &&
      t.length >= 20 &&
      t.length <= 4096 &&
      (t.startsWith("ey") || t.split(".").length === 3);

    // Determine candidate ID token and access token
    const candidateIdToken: string | undefined = isJwt(idToken)
      ? (idToken as string)
      : isJwt(googleAccessToken)
      ? (googleAccessToken as string)
      : undefined;
    const candidateAccessToken: string | undefined =
      typeof googleAccessToken === "string" && !isJwt(googleAccessToken) && googleAccessToken.length <= 4096
        ? googleAccessToken
        : typeof idToken === "string" && !isJwt(idToken) && idToken.length <= 4096
        ? idToken
        : undefined;

    if (!candidateIdToken && !candidateAccessToken) {
      return NextResponse.json(
        { success: false, message: "Missing or invalid Google token" },
        { status: 400 }
      );
    }

    const allowedAudiences = getAllowedGoogleAudiences();
    let email: string | undefined;
    let name: string | undefined;
    let picture: string | undefined;

    // 2. Cryptographically verify Google ID token locally via JWKS (cached, <1ms warm),
    // with bounded-timeout tokeninfo fallback if JWKS verification errors
    if (candidateIdToken) {
      try {
        const { payload } = await jwtVerify(candidateIdToken, GOOGLE_JWKS, {
          issuer: ["https://accounts.google.com", "accounts.google.com"],
        });
        const tokenEmail = typeof payload?.email === "string" ? payload.email : "";
        const isEmailVerified =
          payload?.email_verified === true || payload?.email_verified === "true";
        const tokenAud = typeof payload?.aud === "string" ? payload.aud.trim() : "";
        const isAudValid = Boolean(tokenAud && allowedAudiences.has(tokenAud));

        if (tokenEmail && isEmailVerified && isAudValid) {
          email = tokenEmail.trim().toLowerCase();
          name = typeof payload?.name === "string" ? payload.name : undefined;
          picture = typeof payload?.picture === "string" ? payload.picture : undefined;
        } else if (tokenEmail && !isAudValid) {
          console.warn("Rejected Google id_token with foreign audience:", tokenAud);
          return NextResponse.json(
            { success: false, message: "Unauthorized OAuth client audience" },
            { status: 401 }
          );
        }
      } catch (jwksErr) {
        console.warn("JWKS ID token verification failed, trying tokeninfo fallback:", jwksErr);
        try {
          const googleRes = await fetch(
            `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(candidateIdToken)}`,
            { signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS) }
          );
          if (googleRes.ok) {
            const data: GoogleTokenInfo = await googleRes.json();
            const isEmailVerified =
              data?.email_verified === true || data?.email_verified === "true";
            const tokenAud = (data?.aud || "").trim();
            const isAudValid = Boolean(tokenAud && allowedAudiences.has(tokenAud));

            if (data?.email && isEmailVerified && isAudValid) {
              email = data.email.trim().toLowerCase();
              name = data.name;
              picture = data.picture;
            } else if (data?.email && !isAudValid) {
              console.warn("Rejected Google id_token with foreign audience:", tokenAud);
              return NextResponse.json(
                { success: false, message: "Unauthorized OAuth client audience" },
                { status: 401 }
              );
            }
          }
        } catch (err) {
          console.warn("ID tokeninfo fallback failed:", err);
        }
      }
    }

    // 3. Fallback to access token verification (must also verify audience & verified email)
    if (!email && candidateAccessToken) {
      try {
        const [tokenInfoRes, userInfoRes] = await Promise.all([
          fetch(
            `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(candidateAccessToken)}`,
            { signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS) }
          ),
          fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: {
              Authorization: `Bearer ${candidateAccessToken}`,
            },
            signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
          }),
        ]);

        if (tokenInfoRes.ok && userInfoRes.ok) {
          const tokenMeta: GoogleTokenInfo = await tokenInfoRes.json();
          const googleUser: GoogleTokenInfo = await userInfoRes.json();
          const tokenAud = (tokenMeta?.aud || tokenMeta?.azp || "").trim();
          const isAudValid = Boolean(tokenAud && allowedAudiences.has(tokenAud));
          const isEmailVerified =
            googleUser?.email_verified === true ||
            googleUser?.email_verified === "true" ||
            tokenMeta?.email_verified === true ||
            tokenMeta?.email_verified === "true";

          if (googleUser?.email && isEmailVerified && isAudValid) {
            email = googleUser.email.trim().toLowerCase();
            name = googleUser.name;
            picture = googleUser.picture;
          } else if (googleUser?.email && !isAudValid) {
            console.warn("Rejected Google access_token with foreign audience:", tokenAud);
          }
        }
      } catch (err) {
        console.warn("Access token verification failed:", err);
      }
    }

    if (!email) {
      return NextResponse.json(
        { success: false, message: "Invalid or expired Google token" },
        { status: 401 }
      );
    }

    // 4. Connect DB & Find/Create User cleanly
    await connectMongo();

    // Race Remote Config with a short timeout so cold Firebase calls never stall login
    const remoteConfigPromise = Promise.race([
      getSystemRemoteConfig(),
      new Promise<{ earlyReaderPhase: boolean; isEarlyBadgeLive: boolean }>((resolve) =>
        setTimeout(
          () =>
            resolve({
              earlyReaderPhase: process.env.EARLY_READER_PHASE === "true",
              isEarlyBadgeLive: process.env.EARLY_BADGE_LIVE === "true",
            }),
          REMOTE_CONFIG_TIMEOUT_MS
        )
      ),
    ]);

    let [user, remoteConfig] = await Promise.all([
      User.findOne({ email }),
      remoteConfigPromise,
    ]);

    // If this specific user's 48h deletion grace period already expired, purge & treat as new
    if (
      user &&
      user.deletionStatus === "PENDING_DELETION" &&
      user.deletionScheduledAt &&
      new Date(user.deletionScheduledAt).getTime() <= Date.now()
    ) {
      await User.deleteOne({ _id: user._id }).catch(() => {});
      user = null;
    }

    let isNewUser = !user;
    let wasDeletionCancelled = false;
    const isEarlyReaderPhase = remoteConfig.earlyReaderPhase;

    if (!user) {
      const createUserWithHandle = async (suffixLen: number) => {
        const userId = generateUniqueHandle(email!, suffixLen);
        return await User.create({
          email,
          name: name || email!.split("@")[0] || "Reader",
          userId,
          image: picture,
          isEarlyReader: isEarlyReaderPhase,
          hasClaimedEarlyBadge: false,
        });
      };

      try {
        user = await createUserWithHandle(6);
      } catch (createErr: any) {
        if (createErr?.code === 11000) {
          // Concurrent double-tap signup on same email -> safely fetch existing account
          if (createErr?.keyPattern?.email) {
            user = await User.findOne({ email });
            isNewUser = false;
          } else {
            // 1-in-16M handle collision -> atomic retry with 8-char suffix
            user = await createUserWithHandle(8);
          }
        } else {
          throw createErr;
        }
      }

      if (user && isNewUser) {
        await ensureUserReferralCode(user);
      }
    }

    if (!user) {
      return NextResponse.json(
        { success: false, message: "Failed to create user session" },
        { status: 500 }
      );
    }

    // Cancel pending deletion on sign-in & normalize profile completion / subscription expiry
    let needsSave = false;
    if (user.deletionStatus === "PENDING_DELETION") {
      user.deletionStatus = "ACTIVE";
      user.deletionScheduledAt = undefined;
      user.deletionToken = undefined;
      wasDeletionCancelled = true;
      needsSave = true;
    }

    if (user.subscription?.plan > 0 && user.subscription?.expiresOn) {
      const expiryMs = new Date(user.subscription.expiresOn).getTime();
      if (!isNaN(expiryMs) && expiryMs <= Date.now()) {
        user.subscription.plan = 0;
        needsSave = true;
      }
    }

    // Auto-heal existing users who already filled profession/profile via Profile Edit
    if (
      !isNewUser &&
      user.isProfileCompleted === false &&
      typeof user.profession === "string" &&
      user.profession.trim().length > 0
    ) {
      user.isProfileCompleted = true;
      user.hasCoreProfile = true;
      needsSave = true;
    } else if (!isNewUser && user.isProfileCompleted && !user.hasCoreProfile) {
      user.hasCoreProfile = true;
      needsSave = true;
    }

    if (!user.referralCode) {
      await ensureUserReferralCode(user);
    }
    if (user.isEarlyReader === undefined) {
      user.isEarlyReader = isEarlyReaderPhase;
      needsSave = true;
    }

    if (needsSave) {
      await user.save();
    }

    // Update user login status & relink past comments non-blockingly
    await User.collection.updateOne(
      { _id: user._id },
      {
        $set: {
          isLoggedIn: true,
          lastLoginAt: new Date(),
        },
      }
    );

    // 5. Issue internal JWT with canonical normalized secret
    const jwtSecret = getJwtSigningSecret();

    const userIdStr = user._id.toString();
    const userEmailStr = user.email;
    const userNameStr = user.name;
    const userHandleStr = user.userId;
    const userImageStr = user.image;

    after(async () => {
      if (isNewUser) {
        await Comment.updateMany(
          { userEmail: userEmailStr, by: { $exists: false } },
          {
            $set: {
              by: user._id,
              userName: userNameStr,
              userHandle: userHandleStr,
              userImage: userImageStr,
            },
          }
        ).catch((err) => {
          console.warn("Could not relink comments on login:", err);
        });

        await logActivity({
          action: "USER_SIGNUP",
          category: "auth",
          title: userNameStr ? `${userNameStr} (${userEmailStr})` : userEmailStr,
          description: "New user registered with Google account",
          performedBy: userNameStr || userEmailStr,
          performedByRole: "user",
          metadata: { userId: userIdStr },
        }).catch(() => {});
      } else if (wasDeletionCancelled) {
        await logActivity({
          action: "DELETION_CANCELLED",
          category: "auth",
          title: userEmailStr,
          description: "User logged in and cancelled pending deletion request",
          performedBy: userNameStr || userEmailStr,
          performedByRole: "user",
        }).catch(() => {});
      }
    });

    const token = jwt.sign(
      {
        _id: user._id,
        email: user.email,
        userId: user.userId || user._id?.toString() || "user",
        tokenVersion: typeof user.tokenVersion === "number" ? user.tokenVersion : 0,
      },
      jwtSecret,
      { expiresIn: "30d" }
    );

    let userObj: any;
    if (isNewUser) {
      userObj = user.toObject ? user.toObject() : { ...user };
      delete userObj.__v;
      userObj.isLoggedIn = true;
    } else {
      const populatedUser = await User.findById(user._id)
        .populate({
          path: "likes",
          select: "title cover type for author category series",
          populate: { path: "series", select: "title type cover", strictPopulate: false },
          strictPopulate: false,
        })
        .populate({
          path: "recentReads.chapter",
          select: "title cover type for author category series media duration total",
          populate: [
            { path: "category", select: "name", strictPopulate: false },
            { path: "series", select: "title type cover", strictPopulate: false },
          ],
          strictPopulate: false,
        })
        .select("-__v -deletionToken -lastSyncBatchId")
        .lean();

      userObj = populatedUser || (user.toObject ? user.toObject() : { ...user });
    }
    await getB2MediaDownloadAuthToken();
    userObj = resolveUserAvatarFields(userObj);
    if (Array.isArray(userObj.likes)) {
      userObj.likes = userObj.likes.map((ch: any) =>
        ch && typeof ch === "object" && ch.cover
          ? { ...ch, cover: resolveDirectCdnUrlIfMediaProxy(ch.cover) }
          : ch
      );
    }
    if (Array.isArray(userObj.recentReads)) {
      userObj.recentReads = userObj.recentReads.map((entry: any) => {
        if (!entry?.chapter || typeof entry.chapter !== "object") return entry;
        return {
          ...entry,
          chapter: {
            ...entry.chapter,
            ...(entry.chapter.cover
              ? { cover: resolveDirectCdnUrlIfMediaProxy(entry.chapter.cover) }
              : {}),
            ...(entry.chapter.media
              ? { streamUrl: resolveDirectCdnUrlIfMediaProxy(entry.chapter.media) }
              : {}),
          },
        };
      });
    }
    userObj.isEarlyBadgeLive = remoteConfig.isEarlyBadgeLive;

    return NextResponse.json({
      success: true,
      token,
      expiry: Date.now() + 1000 * 60 * 60 * 24 * 30,
      user: userObj,
      isNewUser: Boolean(isNewUser),
      wasDeletionCancelled,
    });
  } catch (error) {
    console.error("Google Login Error:", error);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
