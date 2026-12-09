import crypto from "crypto";
import { Types } from "mongoose";
import { User } from "@/models/User.model";
import { Series } from "@/models/Series.model";

/**
 * Masks an email for privacy, e.g. "rohit.sharma@example.com" -> "ro***@example.com"
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes("@")) return "u***@domain.com";
  const [localPart, domain] = email.split("@");
  if (localPart.length <= 2) {
    return `${localPart[0]}***@${domain}`;
  }
  return `${localPart.slice(0, 2)}***@${domain}`;
}

/**
 * Generates a cryptographically secure random token for account deletion verification.
 */
export function generateDeletionToken(): string {
  return "del_" + crypto.randomBytes(20).toString("hex");
}

/**
 * Purges accounts whose 48-hour deletion grace period has expired.
 * Preserves comments so discussion flow remains intact, but deletes
 * the personal User record and references.
 */
export async function purgeExpiredDeletions(): Promise<number> {
  try {
    const now = new Date();
    const expiredUsers = await User.find({
      deletionStatus: "PENDING_DELETION",
      deletionScheduledAt: { $lte: now },
    })
      .select("_id email joinedSeries")
      .lean();

    if (!expiredUsers || expiredUsers.length === 0) {
      return 0;
    }

    const expiredIds = expiredUsers.map((u: any) => u._id);

    // 1. Remove deleted users from Series.joinedBy and decrement Series.joinedCount accurately
    try {
      const countsBySeries = new Map<string, number>();
      for (const u of expiredUsers as any[]) {
        if (u?.joinedSeries) {
          const sid = String(u.joinedSeries);
          countsBySeries.set(sid, (countsBySeries.get(sid) || 0) + 1);
        }
      }

      if (countsBySeries.size > 0) {
        await Promise.all(
          Array.from(countsBySeries.entries()).map(([sid, decCount]) =>
            Series.collection
              .updateOne(
                { _id: new Types.ObjectId(sid) },
                [
                  {
                    $set: {
                      joinedBy: {
                        $filter: {
                          input: { $ifNull: ["$joinedBy", []] },
                          as: "member",
                          cond: { $not: [{ $in: ["$$member", expiredIds] }] },
                        },
                      },
                    },
                  },
                  {
                    $set: {
                      joinedCount: {
                        $max: [
                          0,
                          { $subtract: [{ $ifNull: ["$joinedCount", 0] }, decCount] },
                        ],
                      },
                    },
                  },
                ] as any
              )
              .catch(() => {})
          )
        );
      } else {
        await Series.updateMany(
          { joinedBy: { $in: expiredIds } },
          { $pull: { joinedBy: { $in: expiredIds } } }
        ).catch(() => {});
      }
    } catch {}

    // 2. Permanently delete User documents (comments remain intact)
    const result = await User.deleteMany({
      _id: { $in: expiredIds },
    });

    console.log(`[Account Deletion] Purged ${result.deletedCount} expired user accounts.`);
    return result.deletedCount || 0;
  } catch (error) {
    console.error("[Account Deletion] Error purging expired deletions:", error);
    return 0;
  }
}

