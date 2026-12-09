// lib/referralHelper.ts
import { User } from "@/models/User.model";

// Ambiguous characters (0, O, 1, I, L) removed for crystal-clear readability
const ALPHANUMERIC_SAFE = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/**
 * Generates a clean, human-friendly 6-8 character referral code.
 * Example: RD + 5 characters -> "RD7K92M" or initials + chars -> "AMAN84P"
 */
export function generateCandidateReferralCode(userOrHandle?: any): string {
  let uId = "";
  let uName = "";
  let uEmail = "";

  if (typeof userOrHandle === "string") {
    uId = userOrHandle;
  } else if (userOrHandle && typeof userOrHandle === "object") {
    uId = userOrHandle.userId || "";
    uName = userOrHandle.name || "";
    uEmail = userOrHandle.email ? userOrHandle.email.split("@")[0] : "";
  }

  const rawId = uId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const rawName = uName.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const rawEmail = uEmail.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();

  // 1. If username is between 5 and 12 chars, use direct clean username (e.g. "TRILLIONARE")
  if (rawId.length >= 5 && rawId.length <= 12) {
    return rawId;
  }
  // 2. If name is between 5 and 10 chars, use direct name
  if (rawName.length >= 5 && rawName.length <= 10) {
    return rawName;
  }
  // 3. If email handle is between 5 and 12 chars, use email handle
  if (rawEmail.length >= 5 && rawEmail.length <= 12) {
    return rawEmail;
  }

  // 4. Fallback with suffix
  const base = rawName || rawId || "READ";
  let randomPart = "";
  for (let i = 0; i < 3; i++) {
    const idx = Math.floor(Math.random() * ALPHANUMERIC_SAFE.length);
    randomPart += ALPHANUMERIC_SAFE[idx];
  }
  return `${base.slice(0, 7)}${randomPart}`.slice(0, 10);
}

/**
 * Ensures user has a permanent unique referral code.
 * If user does not have one, generates one, checks uniqueness, and saves it.
 */
export async function ensureUserReferralCode(userDoc: any): Promise<string> {
  if (userDoc.referralCode && typeof userDoc.referralCode === "string" && userDoc.referralCode.trim().length >= 4) {
    return userDoc.referralCode.toUpperCase().trim();
  }

  // Generate up to 5 candidate codes and check uniqueness in a single DB query
  const candidates: string[] = [];
  const baseCandidate = generateCandidateReferralCode(userDoc);
  candidates.push(baseCandidate);
  for (let i = 2; i <= 5; i++) {
    let suffix = "";
    for (let j = 0; j < 2; j++) {
      suffix += ALPHANUMERIC_SAFE[Math.floor(Math.random() * ALPHANUMERIC_SAFE.length)];
    }
    candidates.push(`${baseCandidate.slice(0, 8)}${suffix}`);
  }

  const existingDocs = await User.find({ referralCode: { $in: candidates } })
    .select("referralCode")
    .lean();
  const takenSet = new Set(
    existingDocs.map((d: any) => String(d.referralCode || "").toUpperCase())
  );

  let code = candidates.find((c) => !takenSet.has(c)) || "";
  if (!code) {
    code = `RD${Date.now().toString(36).toUpperCase().slice(-5)}`;
  }

  userDoc.referralCode = code;
  try {
    await User.updateOne({ _id: userDoc._id }, { $set: { referralCode: code } });
  } catch (err: any) {
    if (err?.code === 11000) {
      code = `RD${Date.now().toString(36).toUpperCase().slice(-6)}`;
      userDoc.referralCode = code;
      await User.updateOne({ _id: userDoc._id }, { $set: { referralCode: code } });
    } else {
      throw err;
    }
  }
  return code;
}
