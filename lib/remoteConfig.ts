import { getRemoteConfig } from "firebase-admin/remote-config";
import { getFirebaseAdminApp } from "./firebaseAdmin";
import type { ICountdownConfig } from "@/models/SystemConfig.model";

export interface SystemRemoteConfig {
  earlyReaderPhase: boolean;
  isEarlyBadgeLive: boolean;
  minSupportedVersionAndroid: string;
  latestVersionAndroid: string;
  minSupportedVersionIos: string;
  latestVersionIos: string;
  playStoreUrl: string;
  appStoreUrl: string;
  updateTitle: string;
  updateMessage: string;
  releaseNotes: string[];
  countdown: ICountdownConfig;
}

const CACHE_TTL_MS = 60_000; // 60 seconds in-memory cache
let cachedConfig: { data: SystemRemoteConfig; expiresAt: number } | null = null;
let inflightFetch: Promise<SystemRemoteConfig> | null = null;

function getEnvDefaults(): SystemRemoteConfig {
  const minFallback = process.env.MIN_SUPPORTED_VERSION || "1.0.0";
  const latestFallback = process.env.LATEST_VERSION || "1.0.0";

  return {
    // Fail-closed: only active when explicitly "true"
    earlyReaderPhase: process.env.EARLY_READER_PHASE === "true",
    isEarlyBadgeLive: process.env.EARLY_BADGE_LIVE === "true",
    minSupportedVersionAndroid: process.env.MIN_SUPPORTED_VERSION_ANDROID || minFallback,
    latestVersionAndroid: process.env.LATEST_VERSION_ANDROID || latestFallback,
    minSupportedVersionIos: process.env.MIN_SUPPORTED_VERSION_IOS || minFallback,
    latestVersionIos: process.env.LATEST_VERSION_IOS || latestFallback,
    playStoreUrl:
      process.env.PLAY_STORE_URL ||
      "https://play.google.com/store/apps/details?id=com.readapt.app",
    appStoreUrl: process.env.APP_STORE_URL || "",
    updateTitle: process.env.UPDATE_TITLE || "Update Available",
    updateMessage:
      process.env.UPDATE_MESSAGE ||
      "A new version of READAPT is available with new modules, features, and performance improvements.",
    releaseNotes: [
      "New exclusive book series and daily reading tracks",
      "Enhanced audio playback and smoother chapter reading",
      "Performance optimizations and security improvements",
    ],
    countdown: {
      enabled: false,
      label: "Launching in",
      targetAt: null,
      infoText: "",
    },
  };
}

function readParamString(
  parameters: Record<string, any>,
  key: string,
  fallback: string
): string {
  const val = parameters?.[key]?.defaultValue?.value;
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return fallback;
}

function readParamBoolean(
  parameters: Record<string, any>,
  key: string,
  fallback: boolean
): boolean {
  const val = parameters?.[key]?.defaultValue?.value;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return fallback;
}

function readParamCountdown(
  parameters: Record<string, any>,
  fallback: ICountdownConfig
): ICountdownConfig {
  const val = parameters?.countdown_config?.defaultValue?.value;
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      return {
        enabled: Boolean(parsed?.enabled),
        label:
          typeof parsed?.label === "string" && parsed.label.trim()
            ? parsed.label.trim()
            : fallback.label,
        targetAt:
          typeof parsed?.targetAt === "string" && parsed.targetAt.trim()
            ? parsed.targetAt.trim()
            : null,
        infoText: typeof parsed?.infoText === "string" ? parsed.infoText : "",
        updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : undefined,
      };
    } catch {
      // Ignore malformed JSON
    }
  }
  return fallback;
}

function readParamJsonArray(
  parameters: Record<string, any>,
  key: string,
  fallback: string[]
): string[] {
  const val = parameters?.[key]?.defaultValue?.value;
  if (typeof val === "string" && val.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item)).filter(Boolean);
      }
    } catch {
      // Ignore malformed JSON and use fallback
    }
  }
  return fallback;
}

/**
 * Fetches live flags from Firebase Remote Config (cached 60s) with safe .env fallback.
 * Keeps backend APIs in sync with the mobile app's Remote Config values without redeploys.
 */
export async function getSystemRemoteConfig(): Promise<SystemRemoteConfig> {
  const now = Date.now();
  if (cachedConfig && now < cachedConfig.expiresAt) {
    return cachedConfig.data;
  }

  if (inflightFetch) {
    return inflightFetch;
  }

  inflightFetch = (async () => {
    const defaults = getEnvDefaults();
    try {
      const app = getFirebaseAdminApp();
      const template = await Promise.race([
        getRemoteConfig(app).getTemplate(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Remote Config timeout (2500ms)")), 2500)
        ),
      ]);
      const params = (template.parameters || {}) as Record<string, any>;

      const data: SystemRemoteConfig = {
        earlyReaderPhase: readParamBoolean(
          params,
          "early_reader_phase",
          defaults.earlyReaderPhase
        ),
        isEarlyBadgeLive: readParamBoolean(
          params,
          "is_early_badge_live",
          defaults.isEarlyBadgeLive
        ),
        minSupportedVersionAndroid: readParamString(
          params,
          "min_supported_version_android",
          defaults.minSupportedVersionAndroid
        ),
        latestVersionAndroid: readParamString(
          params,
          "latest_version_android",
          defaults.latestVersionAndroid
        ),
        minSupportedVersionIos: readParamString(
          params,
          "min_supported_version_ios",
          defaults.minSupportedVersionIos
        ),
        latestVersionIos: readParamString(
          params,
          "latest_version_ios",
          defaults.latestVersionIos
        ),
        playStoreUrl: readParamString(params, "play_store_url", defaults.playStoreUrl),
        appStoreUrl: readParamString(params, "app_store_url", defaults.appStoreUrl),
        updateTitle: readParamString(params, "update_title", defaults.updateTitle),
        updateMessage: readParamString(params, "update_message", defaults.updateMessage),
        releaseNotes: readParamJsonArray(
          params,
          "update_release_notes",
          defaults.releaseNotes
        ),
        countdown: readParamCountdown(params, defaults.countdown),
      };

      cachedConfig = { data, expiresAt: Date.now() + CACHE_TTL_MS };
      return data;
    } catch (err) {
      console.warn("Remote Config fetch failed, using .env defaults:", err);
      cachedConfig = { data: defaults, expiresAt: Date.now() + 15_000 };
      return defaults;
    } finally {
      inflightFetch = null;
    }
  })();

  return inflightFetch;
}

/**
 * Publishes countdown_config directly to Firebase Remote Config and clears/updates cache.
 */
export async function publishCountdownToRemoteConfig(
  countdown: ICountdownConfig
): Promise<{ published: boolean; error?: string }> {
  try {
    const app = getFirebaseAdminApp();
    const rc = getRemoteConfig(app);
    const template = await rc.getTemplate();

    template.parameters = template.parameters || {};
    template.parameters.countdown_config = {
      defaultValue: {
        value: JSON.stringify({
          enabled: Boolean(countdown.enabled),
          label: countdown.label || "Launching in",
          targetAt: countdown.targetAt || null,
          infoText: countdown.infoText || "",
          updatedAt: countdown.updatedAt || new Date().toISOString(),
        }),
      },
      valueType: "JSON",
      description: "Global Home screen countdown pill configuration",
    };

    await rc.publishTemplate(template);

    // Refresh in-memory cache immediately if present
    if (cachedConfig) {
      cachedConfig = {
        data: { ...cachedConfig.data, countdown },
        expiresAt: Date.now() + CACHE_TTL_MS,
      };
    } else {
      cachedConfig = null;
    }

    return { published: true };
  } catch (err: any) {
    console.error("Failed to publish countdown_config to Firebase Remote Config:", err);
    return { published: false, error: err?.message || "Firebase publish failed" };
  }
}
