/**
 * High-Reliability Client Uploader with Real-Time Progress Tracking.
 * Uses direct S3 Presigned PUT to Backblaze B2 for files > 3.5 MB so large
 * audios and PDFs (50MB, 100MB, 500MB+) bypass Vercel's 4.5 MB body limit.
 */
const OPTIMIZABLE_CLIENT_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
]);

function getMaxWidthForFolder(folder: string): number {
  const lower = folder.toLowerCase();
  if (lower.includes("avatar") || lower.includes("profile")) return 512;
  if (lower.includes("categor")) return 800;
  return 1200; // covers, banners, series, notifications, media
}

/**
 * Compresses & resizes large raster images to WebP in the browser before upload
 * so files > 3.5 MB do not bypass server-side sharp optimization via direct B2 presign.
 */
async function optimizeImageInBrowser(file: File, folder: string): Promise<File> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return file;
  }
  const type = (file.type || "").toLowerCase().trim();
  if (!OPTIMIZABLE_CLIENT_IMAGE_TYPES.has(type)) {
    return file;
  }
  try {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Failed to decode image"));
        el.src = objectUrl;
      });
      const maxWidth = getMaxWidthForFolder(folder);
      const scale = img.naturalWidth > maxWidth ? maxWidth / img.naturalWidth : 1;
      const targetWidth = Math.max(1, Math.round(img.naturalWidth * scale));
      const targetHeight = Math.max(1, Math.round(img.naturalHeight * scale));

      const canvas = document.createElement("canvas");
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/webp", 0.82)
      );
      if (!blob || (blob.size >= file.size && scale === 1)) {
        return file;
      }
      const nextName = file.name.replace(/\.[^/.]+$/, "") + ".webp";
      return new File([blob], nextName, { type: "image/webp" });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return file;
  }
}

export async function uploadFileSmart(
  file: File,
  folder: string = "media",
  onProgress?: (percent: number) => void
): Promise<string> {
  // Linearize PDFs in browser before upload for Fast Web View (instant Page 1 streaming)
  const isPdf =
    file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const DIRECT_UPLOAD_THRESHOLD = 3.5 * 1024 * 1024; // 3.5 MB
  const IMAGE_COMPRESS_THRESHOLD = 150 * 1024; // 150 KB
  const isImage = OPTIMIZABLE_CLIENT_IMAGE_TYPES.has((file.type || "").toLowerCase().trim());
  const uploadTarget = isPdf
    ? await import("./pdfLinearizer").then((m) => m.linearizePdfInBrowser(file))
    : isImage && file.size > IMAGE_COMPRESS_THRESHOLD
      ? await optimizeImageInBrowser(file, folder)
      : file;

  if (uploadTarget.size > DIRECT_UPLOAD_THRESHOLD) {
    const contentType = uploadTarget.type || "application/octet-stream";

    // 1. Get presigned S3 PUT URL from backend
    const presignRes = await fetch("/api/upload/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: uploadTarget.name,
        contentType,
        folder,
      }),
    });

    const presignData = await presignRes.json();
    if (!presignRes.ok || !presignData?.success || !presignData?.uploadUrl || !presignData?.publicUrl) {
      throw new Error(presignData?.error || presignData?.message || "Failed to initialize direct upload");
    }

    // 2. Upload directly to Backblaze B2 via XHR PUT with live progress
    return new Promise<string>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", presignData.uploadUrl, true);
      xhr.setRequestHeader("Content-Type", contentType);
      if (presignData.cacheControl) {
        xhr.setRequestHeader("Cache-Control", presignData.cacheControl);
      }

      if (xhr.upload && onProgress) {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            const percent = Math.round((event.loaded / event.total) * 100);
            onProgress(percent);
          }
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(presignData.publicUrl);
        } else {
          reject(new Error(`Direct B2 upload failed (HTTP ${xhr.status})`));
        }
      };

      xhr.onerror = () => {
        reject(new Error("Network error during direct B2 file upload"));
      };

      xhr.send(uploadTarget);
    });
  }

  // Standard small-file upload via /api/upload
  return new Promise<string>((resolve, reject) => {
    const formData = new FormData();
    formData.append("file", uploadTarget);
    formData.append("folder", folder);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload", true);

    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.round((event.loaded / event.total) * 100);
          onProgress(percent);
        }
      };
    }

    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300 && data?.success && data?.url) {
          resolve(data.url);
        } else {
          reject(new Error(data?.message || data?.error || `Upload failed (HTTP ${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (HTTP ${xhr.status}): unexpected non-JSON server response`));
      }
    };

    xhr.onerror = () => {
      reject(new Error("Network error during file upload"));
    };

    xhr.send(formData);
  });
}
