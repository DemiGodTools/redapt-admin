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
import { execFileSync } from "child_process";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

const DRY_RUN = process.argv.includes("--dry-run");
const rawEndpoint = process.env.B2_ENDPOINT || "s3.eu-central-003.backblazeb2.com";
const cleanEndpoint = rawEndpoint.replace(/^https?:\/\//, "").trim();
const region = process.env.B2_REGION || cleanEndpoint.split(".")[1] || "eu-central-003";
const bucket = process.env.B2_BUCKET_NAME || "readapt-media";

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

async function main() {
  let continuationToken;
  let scanned = 0;
  let linearized = 0;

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
        console.log(`[SKIP] Already linearized: ${key}`);
        continue;
      }

      if (DRY_RUN) {
        console.log(`[DRY-RUN] Needs linearization: ${key} (${obj.Size} bytes)`);
        continue;
      }

      const fullObj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const fullBuf = await streamToBuffer(fullObj.Body);
      const tmpIn = path.join(os.tmpdir(), `in_${Date.now()}.pdf`);
      const tmpOut = path.join(os.tmpdir(), `out_${Date.now()}.pdf`);

      try {
        fs.writeFileSync(tmpIn, fullBuf);
        execFileSync("qpdf", ["--linearize", tmpIn, tmpOut]);
        const outBuf = fs.readFileSync(tmpOut);
        await s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: outBuf,
            ContentType: "application/pdf",
          })
        );
        linearized += 1;
        console.log(`[OK] Linearized & re-uploaded: ${key}`);
      } finally {
        if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      }
    }

    continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
  } while (continuationToken);

  console.log(`Done. Scanned ${scanned} PDFs, linearized ${linearized}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
