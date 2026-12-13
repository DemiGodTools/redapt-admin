import connectMongo from "@/lib/connectMongo";
import { DailyBandwidth } from "@/models/DailyBandwidth.model";

export function categorizeKey(key: string): "audio" | "pdf" | "image" | "other" {
  const lower = (key || "").toLowerCase();
  if (lower.endsWith(".mp3") || lower.endsWith(".m4a") || lower.endsWith(".wav") || lower.includes("audio")) {
    return "audio";
  }
  if (lower.endsWith(".pdf") || lower.includes("chapter_pdf") || lower.includes("doc")) {
    return "pdf";
  }
  if (
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".png") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".svg") ||
    lower.includes("cover") ||
    lower.includes("banner") ||
    lower.includes("profile")
  ) {
    return "image";
  }
  return "other";
}

type PendingBucket = {
  totalBytes: number;
  totalRequests: number;
  breakdown: Record<string, { bytes: number; hits: number }>;
};

/**
 * In-memory accumulator.
 *
 * Old behaviour: one Atlas upsert per media request (~750k extra writes/day at
 * 30k DAU). Sampling 1-in-100 fixed the writes but made the numbers ~1% off.
 *
 * New behaviour: add every request to a small in-memory bucket and write one
 * upsert per flush. Numbers stay exact (no estimation), and the write count
 * drops to roughly one per 30s per warm instance. A flush also fires early when
 * the bucket gets large, so memory stays bounded.
 */
const FLUSH_INTERVAL_MS = 30_000;
const FLUSH_BYTES_THRESHOLD = 4 * 1024 * 1024; // 4 MB
const MAX_PENDING_BYTES = 64 * 1024 * 1024; // drop beyond this to protect memory

const createBucket = (): PendingBucket => ({
  totalBytes: 0,
  totalRequests: 0,
  breakdown: {},
});

let pending: PendingBucket = createBucket();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;

const scheduleFlush = () => {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushBandwidth();
  }, FLUSH_INTERVAL_MS);
  // Do not keep a serverless instance alive only for analytics
  (flushTimer as any)?.unref?.();
};

/**
 * Writes the accumulated bucket to MongoDB in one upsert.
 * Safe to call at any time; a failure puts the numbers back for the next try.
 */
export async function flushBandwidth(): Promise<void> {
  if (flushing) return;
  if (pending.totalRequests === 0) return;

  const snapshot = pending;
  pending = createBucket();
  flushing = true;

  try {
    await connectMongo();
    const today = new Date().toISOString().split("T")[0]; // "YYYY-MM-DD" UTC

    const inc: Record<string, number> = {
      totalBytes: snapshot.totalBytes,
      totalRequests: snapshot.totalRequests,
    };
    for (const [category, values] of Object.entries(snapshot.breakdown)) {
      inc[`breakdown.${category}.bytes`] = values.bytes;
      inc[`breakdown.${category}.hits`] = values.hits;
    }

    await DailyBandwidth.findOneAndUpdate(
      { date: today },
      { $inc: inc, $setOnInsert: { date: today } },
      { upsert: true, new: true }
    );
  } catch (err) {
    // Put the numbers back so the next flush retries them instead of losing them
    pending.totalBytes += snapshot.totalBytes;
    pending.totalRequests += snapshot.totalRequests;
    for (const [category, values] of Object.entries(snapshot.breakdown)) {
      const current = pending.breakdown[category] || { bytes: 0, hits: 0 };
      pending.breakdown[category] = {
        bytes: current.bytes + values.bytes,
        hits: current.hits + values.hits,
      };
    }
    console.warn("Bandwidth tracking warning:", err);
  } finally {
    flushing = false;
  }
}

/**
 * Asynchronously record bandwidth consumed by media requests.
 * Non-blocking, so media streaming stays snappy.
 */
export async function recordBandwidthEgress(key: string, bytes: number) {
  if (!bytes || bytes <= 0) return;

  if (pending.totalBytes > MAX_PENDING_BYTES) {
    // Something is very wrong (or traffic is huge); flush instead of growing.
    await flushBandwidth();
    if (pending.totalBytes > MAX_PENDING_BYTES) return;
  }

  const category = categorizeKey(key);
  const bucket = pending.breakdown[category] || { bytes: 0, hits: 0 };

  pending.totalBytes += bytes;
  pending.totalRequests += 1;
  pending.breakdown[category] = { bytes: bucket.bytes + bytes, hits: bucket.hits + 1 };

  if (pending.totalBytes >= FLUSH_BYTES_THRESHOLD) {
    await flushBandwidth();
    return;
  }

  scheduleFlush();
}
