import crypto from "crypto";
import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const rawEndpoint = process.env.B2_ENDPOINT || "s3.eu-central-003.backblazeb2.com";
const cleanEndpoint = rawEndpoint.replace(/^https?:\/\//, "").trim();

const defaultRegion = cleanEndpoint.split(".")[1] || "eu-central-003";
const region = process.env.B2_REGION || defaultRegion;

export const B2_BUCKET = process.env.B2_BUCKET_NAME || "readapt-media";

const b2KeyId = process.env.B2_KEY_ID || "";
const b2AppKey = process.env.B2_APPLICATION_KEY || "";

if (!b2KeyId || !b2AppKey) {
  if (process.env.NODE_ENV === "production") {
    console.warn("⚠️ Warning: B2_KEY_ID or B2_APPLICATION_KEY environment variables are missing!");
  }
}

export const b2Client = new S3Client({
  endpoint: `https://${cleanEndpoint}`,
  region: region,
  credentials: {
    accessKeyId: b2KeyId,
    secretAccessKey: b2AppKey,
  },
});

/**
 * Returns a clean stream URL for our Private Backblaze B2 bucket
 */
export function getB2MediaUrl(key: string): string {
  const cleanKey = key.replace(/^\/+/, "");
  const baseUrl = process.env.NEXTAUTH_URL 
    ? process.env.NEXTAUTH_URL.replace(/\/+$/, "")
    : (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://redapt-admin.vercel.app");

  return `${baseUrl}/api/media/${cleanKey}`;
}

export const getB2PublicUrl = getB2MediaUrl;

/**
 * Generates an on-the-fly secure presigned download/stream URL for a key
 */
export async function getB2SignedDownloadUrl(key: string, expiresInSeconds: number = 3600): Promise<string> {
  const cleanKey = key.replace(/^\/+/, "");
  const cmd = new GetObjectCommand({
    Bucket: B2_BUCKET,
    Key: cleanKey,
  });
  return await getSignedUrl(b2Client, cmd, { expiresIn: expiresInSeconds });
}

const CDN_BASE_URL = (process.env.CDN_BASE_URL || "https://cdn.373767.xyz").replace(/\/+$/, "");
const B2_CDN_BASE_URL = (process.env.B2_CDN_BASE_URL || "https://b2cdn.373767.xyz").replace(/\/+$/, "");

export const PROTECTED_MEDIA_PREFIXES = ["media/", "chapters/", "books/"] as const;
export const PUBLIC_IMAGE_PREFIXES = [
  "covers/",
  "banners/",
  "categories/",
  "series/",
  "profiles/",
  "avatars/",
  "notifications/",
] as const;

export function isPublicImageKey(key: string): boolean {
  const clean = key.replace(/^\/+/, "").toLowerCase();
  if (!clean) return false;
  if (/\.(jpe?g|jfif|png|webp|avif|heic|gif|svg|bmp)$/i.test(clean)) {
    return true;
  }
  return PUBLIC_IMAGE_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

export function isProtectedMediaKey(key: string): boolean {
  const clean = key.replace(/^\/+/, "").toLowerCase();
  if (!clean) return false;
  if (isPublicImageKey(clean)) return false;
  return PROTECTED_MEDIA_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

/**
 * DEPRECATED — Security Lockdown:
 * Previously minted a bucket-wide (`fileNamePrefix: ""`) Backblaze B2 download
 * authorization token valid for 6h and leaked it to clients, exposing every object
 * in the private bucket. Retained only as a safe no-op returning `null` so all
 * callers resolve per-key HMAC-signed URLs via `cdn.373767.xyz` instead.
 */
export async function getB2MediaDownloadAuthToken(): Promise<string | null> {
  return null;
}

function encodeB2KeyPath(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => {
      try {
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join("/");
}

/**
 * Synchronous formatter returning a per-key HMAC-signed Cloudflare CDN URL
 * (`https://cdn.373767.xyz/<key>?exp=<ms>&sig=<hmac>`).
 * Never emits a bucket-wide Backblaze `?Authorization=` token.
 */
export function buildWorkerlessB2CdnUrlSync(
  mediaUrl?: string | null,
  _token?: string | null
): string {
  return resolveDirectCdnUrlIfMediaProxy(mediaUrl);
}

/**
 * Async helper returning a per-key HMAC-signed Cloudflare CDN URL with an explicit
 * `exp` timestamp parameter so the mobile client can proactively refresh before expiry.
 */
export async function resolveWorkerlessMediaStreamUrl(
  mediaUrl?: string | null,
  expiresInSeconds: number = DEFAULT_CDN_EXP_BUCKET_SECONDS
): Promise<string> {
  if (!mediaUrl || typeof mediaUrl !== "string") return "";
  return resolveDirectCdnUrlIfMediaProxy(mediaUrl, expiresInSeconds);
}

function getCdnSigningSecret(): string {
  const secret = process.env.CDN_SIGNING_SECRET?.trim();
  if (!secret) {
    throw new Error("CDN_SIGNING_SECRET environment variable is missing");
  }
  return secret;
}

const DEFAULT_CDN_EXP_BUCKET_SECONDS = 21600; // 6h deterministic UTC bucket

/**
 * Generates a per-key expiring HMAC-signed URL served through Cloudflare CDN Worker:
 *   https://cdn.373767.xyz/<encodedKey>?exp=<ms>&sig=<hmac>
 * Always includes an explicit `exp` parameter (bucketed into coarse UTC windows so
 * URLs and ETags stay byte-identical and edge-cacheable across requests).
 * Never uses a bucket-wide Backblaze B2 `?Authorization=` token.
 */
export function getCdnSignedUrl(
  key: string,
  expiresInSeconds: number = DEFAULT_CDN_EXP_BUCKET_SECONDS
): string {
  const cleanKey = key.replace(/^\/+/, "");
  const encodedKey = encodeB2KeyPath(cleanKey);

  // Bucket expiration into coarse UTC windows (6h by default) so URLs and ETags stay
  // byte-identical across requests/users instead of busting cache every millisecond.
  const bucketMs = Math.max(60, expiresInSeconds || DEFAULT_CDN_EXP_BUCKET_SECONDS) * 1000;
  const exp = String(Math.floor(Date.now() / bucketMs) * bucketMs + bucketMs * 2);
  const sig = crypto
    .createHmac("sha256", getCdnSigningSecret())
    .update(`${cleanKey}:${exp}`)
    .digest("hex");
  return `${CDN_BASE_URL}/${encodedKey}?exp=${exp}&sig=${sig}`;
}

/**
 * Resolves a `/api/media/<key>` proxy URL directly to a signed Cloudflare CDN URL
 * so mobile audio/PDF streaming bypasses the Vercel serverless 307 redirect hop.
 */
export function resolveDirectCdnUrlIfMediaProxy(
  mediaUrl?: string | null,
  expiresInSeconds: number = 21600
): string {
  if (!mediaUrl || typeof mediaUrl !== "string") return "";
  const trimmed = mediaUrl.trim();
  if (!trimmed || trimmed.startsWith("data:")) return trimmed;
  if (!process.env.CDN_SIGNING_SECRET?.trim()) return trimmed;

  // 1. Proxy URLs: .../api/media/<key>
  if (trimmed.includes("/api/media/")) {
    try {
      const afterMedia = trimmed.split("/api/media/")[1]?.split("?")[0];
      if (!afterMedia) return trimmed;
      const decodedKey = afterMedia
        .split("/")
        .map((seg) => {
          try {
            return decodeURIComponent(seg);
          } catch {
            return seg;
          }
        })
        .join("/");
      return getCdnSignedUrl(decodedKey, expiresInSeconds);
    } catch {
      return trimmed;
    }
  }

  // 2. Self-heal already-saved expiring CDN / b2cdn URLs (re-sign with fresh token/exp)
  if (trimmed.startsWith(CDN_BASE_URL + "/") || trimmed.startsWith(B2_CDN_BASE_URL + "/")) {
    try {
      const parsed = new URL(trimmed);
      let rawPath = parsed.pathname.replace(/^\/+/, "");
      if (rawPath.startsWith("file/")) {
        rawPath = rawPath.replace(/^file\/[^/]+\/+/, "");
      }
      if (!rawPath) return trimmed;
      const decodedKey = rawPath
        .split("/")
        .map((seg) => {
          try {
            return decodeURIComponent(seg);
          } catch {
            return seg;
          }
        })
        .join("/");
      return getCdnSignedUrl(decodedKey, expiresInSeconds);
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

/**
 * Normalizes any B2/CDN/proxy avatar or media URL to a non-expiring canonical
 * `/api/media/<key>` URL for safe permanent storage in MongoDB.
 */
export function toCanonicalMediaUrl(urlOrKey?: string | null): string {
  if (!urlOrKey || typeof urlOrKey !== "string") return "";
  const trimmed = urlOrKey.trim();
  if (!trimmed || trimmed.startsWith("data:")) return trimmed;
  if (
    trimmed.startsWith(CDN_BASE_URL + "/") ||
    trimmed.startsWith(B2_CDN_BASE_URL + "/") ||
    trimmed.includes("/api/media/")
  ) {
    const rawKey = extractB2KeyFromUrl(trimmed);
    const key = rawKey ? rawKey.replace(/^file\/[^/]+\//, "") : null;
    if (key) return getB2MediaUrl(key);
  }
  return trimmed;
}

/**
 * Returns fresh signed CDN URLs for a user's avatar fields without mutating the DB doc.
 */
export function resolveUserAvatarFields<
  T extends { image?: string | null; imageMd?: string | null; imageSm?: string | null }
>(doc: T): T {
  if (!doc || typeof doc !== "object") return doc;
  const copy: any = { ...doc };
  if (copy.image) copy.image = resolveDirectCdnUrlIfMediaProxy(copy.image);
  if (copy.imageMd) copy.imageMd = resolveDirectCdnUrlIfMediaProxy(copy.imageMd);
  if (copy.imageSm) copy.imageSm = resolveDirectCdnUrlIfMediaProxy(copy.imageSm);
  return copy;
}

/**
 * Format bytes to readable string (KB, MB, GB)
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0 || !Number.isFinite(bytes)) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

let cachedB2SizeMap: { map: Map<string, number>; rawContents: any[]; expiresAt: number } | null = null;

/**
 * Lists all objects in the B2 bucket using ContinuationToken pagination.
 */
export async function listAllB2Objects(): Promise<any[]> {
  const allContents: any[] = [];
  let continuationToken: string | undefined;

  do {
    const cmd = new ListObjectsV2Command({
      Bucket: B2_BUCKET,
      MaxKeys: 1000,
      ContinuationToken: continuationToken,
    });
    const res = await b2Client.send(cmd);
    if (res.Contents?.length) {
      allContents.push(...res.Contents);
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  return allContents;
}

/**
 * Lists B2 objects with short in-memory cache to quickly look up file sizes
 */
export async function getB2ObjectSizeMap(): Promise<{ map: Map<string, number>; rawContents: any[] }> {
  const now = Date.now();
  if (cachedB2SizeMap && cachedB2SizeMap.expiresAt > now) {
    return cachedB2SizeMap;
  }

  try {
    const contents = await listAllB2Objects();
    const map = new Map<string, number>();

    contents.forEach((item) => {
      if (item.Key && item.Size !== undefined) {
        const fullKey = item.Key.toLowerCase().trim();
        map.set(fullKey, item.Size);

        const filename = fullKey.split("/").pop();
        if (filename && !map.has(filename)) {
          map.set(filename, item.Size);
        }
      }
    });

    cachedB2SizeMap = { map, rawContents: contents, expiresAt: now + 30000 };
    return cachedB2SizeMap;
  } catch (err) {
    console.warn("Failed to query B2 object map:", err);
    return cachedB2SizeMap || { map: new Map(), rawContents: [] };
  }
}

/**
 * Extract size in bytes from URL or storage key
 */
export function getFileSizeFromUrlOrKey(urlOrKey?: string | null, sizeMap?: Map<string, number>): number {
  if (!urlOrKey || !sizeMap) return 0;
  const raw = String(urlOrKey).trim().toLowerCase();
  if (sizeMap.has(raw)) return sizeMap.get(raw)!;

  // Check without query string
  const cleanUrl = raw.split("?")[0];
  if (sizeMap.has(cleanUrl)) return sizeMap.get(cleanUrl)!;

  // Check key after /api/media/
  if (cleanUrl.includes("/api/media/")) {
    const mediaKey = cleanUrl.split("/api/media/")[1];
    if (mediaKey && sizeMap.has(mediaKey)) return sizeMap.get(mediaKey)!;
  }

  // Check raw filename
  const filename = cleanUrl.split("/").pop();
  if (filename && sizeMap.has(filename)) return sizeMap.get(filename)!;

  return 0;
}

/**
 * Upload Buffer directly to Backblaze B2 private bucket
 */
export async function uploadBufferToB2(
  buffer: Buffer | Uint8Array,
  fileName: string,
  contentType: string,
  folder: string = "media"
): Promise<{ url: string; key: string }> {
  const sanitizedName = fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `${folder}/${Date.now()}-${sanitizedName}`;

  await b2Client.send(
    new PutObjectCommand({
      Bucket: B2_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  return {
    url: getB2MediaUrl(key),
    key,
  };
}

/**
 * Extracts a B2 object key from a CDN URL, /api/media/ proxy URL, or raw key.
 */
export function extractB2KeyFromUrl(urlOrKey?: string | null): string | null {
  if (!urlOrKey || typeof urlOrKey !== "string") return null;
  const trimmed = urlOrKey.trim();
  if (!trimmed || trimmed.startsWith("data:")) return null;

  let path = trimmed;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      path = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }

  path = path.split("?")[0].replace(/^\/+/, "");
  if (path.startsWith("api/media/")) {
    path = path.slice("api/media/".length);
  }
  // Strip Backblaze B2 native path prefix (/file/<bucketName>/) used by b2cdn URLs
  if (path.startsWith("file/")) {
    path = path.replace(/^file\/[^/]+\/+/, "");
  }
  return path || null;
}

/**
 * Best-effort background deletion of replaced avatar objects in B2.
 * Scoped strictly to `profiles/` keys so unrelated media can never be touched.
 */
export async function deleteOldAvatarObjects(
  oldUrls: Array<string | null | undefined>,
  keepUrls: Array<string | null | undefined> = []
): Promise<void> {
  const keepKeys = new Set(
    keepUrls.map(extractB2KeyFromUrl).filter((k): k is string => Boolean(k))
  );
  const keysToDelete = Array.from(
    new Set(
      oldUrls
        .map(extractB2KeyFromUrl)
        .filter((k): k is string => Boolean(k))
        .filter((k) => k.startsWith("profiles/") && !keepKeys.has(k))
    )
  );
  if (keysToDelete.length === 0) return;

  await Promise.allSettled(
    keysToDelete.map((Key) =>
      b2Client.send(new DeleteObjectCommand({ Bucket: B2_BUCKET, Key }))
    )
  );
}
