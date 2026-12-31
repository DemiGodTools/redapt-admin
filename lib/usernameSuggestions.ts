import { User } from "@/models/User.model";
import { buildUsernameCandidates } from "@/lib/reservedUsernames";

/**
 * Filters generated username candidates in a single lightweight MongoDB query
 * and returns up to `limit` available handles.
 */
export async function findAvailableUsernameSuggestions(
  baseUsername: string,
  limit: number = 3
): Promise<string[]> {
  const candidates = buildUsernameCandidates(baseUsername);
  if (candidates.length === 0) return [];

  try {
    const takenDocs = await User.find({ userId: { $in: candidates } })
      .select("userId")
      .lean();

    const takenSet = new Set(
      takenDocs
        .map((doc: any) =>
          typeof doc?.userId === "string" ? doc.userId.toLowerCase() : ""
        )
        .filter(Boolean)
    );

    return candidates.filter((c) => !takenSet.has(c)).slice(0, limit);
  } catch (err) {
    console.warn("Failed to compute username suggestions:", err);
    return [];
  }
}
