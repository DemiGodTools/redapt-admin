export const RESERVED_USERNAMES = new Set([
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

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

/**
 * Generates up to 6 clean, valid, non-reserved username candidates derived
 * from the requested base handle (no DB calls).
 */
export function buildUsernameCandidates(baseUsername: string): string[] {
  const clean = baseUsername
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  const root = clean.length >= 2 ? clean : "reader";
  const twoDigits = String(10 + Math.floor(Math.random() * 89));

  const suffixes = ["_01", "_reads", twoDigits, "_in", "_app", `_${twoDigits}`];
  const candidates: string[] = [];
  const seen = new Set<string>([clean]);

  for (const suffix of suffixes) {
    const maxRootLen = 20 - suffix.length;
    const trimmedRoot = root.slice(0, Math.max(2, maxRootLen)).replace(/_+$/g, "");
    const candidate = `${trimmedRoot || "reader"}${suffix}`;

    if (
      !seen.has(candidate) &&
      USERNAME_PATTERN.test(candidate) &&
      !RESERVED_USERNAMES.has(candidate)
    ) {
      seen.add(candidate);
      candidates.push(candidate);
    }

    if (candidates.length >= 6) break;
  }

  return candidates;
}
