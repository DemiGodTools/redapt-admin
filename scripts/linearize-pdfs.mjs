/**
 * Backfill / utility script to inspect and linearize PDFs in Backblaze B2 for Fast Web View
 * (single-roundtrip HTTP 206 Page 1 streaming).
 *
 * Requires `qpdf` installed in PATH and B2_* env vars loaded.
 * Usage:
 *   node scripts/linearize-pdfs.mjs --dry-run
 *   node scripts/linearize-pdfs.mjs
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { execFileSync } from "child_process";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

// Load .env and .env.local without overriding already-exported env vars
const __scriptDir = path.dirname(fileURLToPath(import.meta.url));
const __repoRoot = path.resolve(__scriptDir, "..");
for (const envFile of [".env", ".env.local"]) {
  const fullPath = path.join(__repoRoot, envFile);
  if (!fs.existsSync(fullPath)) continue;
  const content = fs.readFileSync(fullPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const DRY_RUN = process.argv.includes("--dry-run");
const rawEndpoint = process.env.B2_ENDPOINT || "s3.eu-central-003.backblazeb2.com";
const cleanEndpoint = rawEndpoint.replace(/^https?:\/\//, "").trim();
const region = process.env.B2_REGION || cleanEndpoint.split(".")[1] || "eu-central-003";
const bucket = process.env.B2_BUCKET_NAME || "readapt-media";

if (!process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY) {
  console.error("Missing B2_KEY_ID or B2_APPLICATION_KEY in environment (.env / .env.local).");
  process.exit(1);
}

const s3 = new S3Client({
  endpoint: `https://${cleanEndpoint}`,
  region,
  credentials: {
    accessKeyId: process.env.B2_KEY_ID || "",
    secretAccessKey: process.env.B2_APPLICATION_KEY || "",
  },
});

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const require = createRequire(import.meta.url);

function hasNativeQpdf() {
  try {
    execFileSync("qpdf", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

let qpdfWasmInstancePromise = null;
async function getQpdfWasm() {
  if (!qpdfWasmInstancePromise) {
    const qpdfJsPath = path.join(__repoRoot, "public", "wasm", "qpdf.js");
    const qpdfWasmPath = path.join(__repoRoot, "public", "wasm", "qpdf.wasm");
    const wasmBinary = fs.readFileSync(qpdfWasmPath);
    const mod = require(qpdfJsPath);
    const createModule = mod?.default || mod;
    qpdfWasmInstancePromise = createModule({
      wasmBinary,
      locateFile: () => qpdfWasmPath,
    });
  }
  return qpdfWasmInstancePromise;
}

async function linearizeBuffer(fullBuf, useNative) {
  if (useNative) {
    const tmpIn = path.join(os.tmpdir(), `in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.pdf`);
    const tmpOut = path.join(os.tmpdir(), `out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.pdf`);
    try {
      fs.writeFileSync(tmpIn, fullBuf);
      execFileSync("qpdf", ["--linearize", tmpIn, tmpOut]);
      return fs.readFileSync(tmpOut);
    } finally {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    }
  }

  const qpdf = await getQpdfWasm();
  const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inPath = `/in_${uid}.pdf`;
  const outPath = `/out_${uid}.pdf`;
  try {
    qpdf.FS.writeFile(inPath, new Uint8Array(fullBuf));
    const exitCode = qpdf.callMain(["--linearize", inPath, outPath]);
    if (exitCode !== 0 && exitCode !== 3) {
      throw new Error(`qpdf-wasm exited with code ${exitCode}`);
    }
    const outBytes = qpdf.FS.readFile(outPath);
    if (!outBytes || outBytes.byteLength < 512) {
      throw new Error("qpdf-wasm produced empty or invalid output");
    }
    return Buffer.from(outBytes);
  } finally {
    try {
      qpdf.FS.unlink(inPath);
    } catch {}
    try {
      qpdf.FS.unlink(outPath);
    } catch {}
  }
}

async function main() {
  const useNative = !DRY_RUN && hasNativeQpdf();
  if (!DRY_RUN) {
    console.log(`Using ${useNative ? "native qpdf CLI" : "bundled public/wasm/qpdf.wasm"} for linearization.`);
  }

  let continuationToken;
  let scanned = 0;
  let linearized = 0;
  let skipped = 0;
  let failed = 0;

  do {
    const listRes = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );

    for (const obj of listRes.Contents || []) {
      const key = obj.Key || "";
      if (!key.toLowerCase().endsWith(".pdf")) continue;
      scanned += 1;

      const headObj = await s3.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: "bytes=0-1023",
        })
      );
      const headBuf = await streamToBuffer(headObj.Body);
      if (headBuf.toString("ascii").includes("/Linearized")) {
        skipped += 1;
        console.log(`[SKIP] Already linearized: ${key}`);
        continue;
      }

      if (DRY_RUN) {
        console.log(`[DRY-RUN] Needs linearization: ${key} (${obj.Size} bytes)`);
        continue;
      }

      try {
        const fullObj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const fullBuf = await streamToBuffer(fullObj.Body);
        const outBuf = await linearizeBuffer(fullBuf, useNative);
        await s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: outBuf,
            ContentType: "application/pdf",
            CacheControl: "public, max-age=31536000, immutable",
          })
        );
        linearized += 1;
        console.log(`[OK] Linearized & re-uploaded: ${key} (${fullBuf.length} -> ${outBuf.length} bytes)`);
      } catch (fileErr) {
        failed += 1;
        console.error(`[FAIL] ${key}: ${fileErr?.message || fileErr}`);
      }
    }

    continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
  } while (continuationToken);

  console.log(`Done. Scanned ${scanned} PDFs, linearized ${linearized}, skipped ${skipped}, failed ${failed}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
