const MAX_WASM_PDF_BYTES = 120 * 1024 * 1024; // 120 MB safe browser WASM limit

let qpdfInstancePromise: Promise<any> | null = null;

function loadQpdfScript(): Promise<any> {
  return new Promise((resolve, reject) => {
    const win = window as any;
    if (typeof win.Module === "function") {
      resolve(win.Module);
      return;
    }

    const existing = document.querySelector('script[data-qpdf-wasm="1"]') as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener("load", () => resolve((window as any).Module), { once: true });
      existing.addEventListener("error", () => reject(new Error("Failed to load qpdf.js")), { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = "/wasm/qpdf.js";
    script.async = true;
    script.dataset.qpdfWasm = "1";
    script.onload = () => {
      if (typeof (window as any).Module === "function") {
        resolve((window as any).Module);
      } else {
        reject(new Error("qpdf Module global not found"));
      }
    };
    script.onerror = () => reject(new Error("Failed to load /wasm/qpdf.js"));
    document.head.appendChild(script);
  });
}

async function getQpdfInstance() {
  if (!qpdfInstancePromise) {
    qpdfInstancePromise = (async () => {
      const createModule = await loadQpdfScript();
      return await createModule({
        locateFile: () => "/wasm/qpdf.wasm",
      });
    })().catch((err) => {
      qpdfInstancePromise = null;
      throw err;
    });
  }
  return qpdfInstancePromise;
}

/**
 * Linearizes a PDF in the browser using qpdf-wasm for Fast Web View
 * (single-roundtrip Page 1 HTTP 206 streaming).
 * Falls back cleanly to the original File on unsupported/huge/encrypted PDFs.
 */
export async function linearizePdfInBrowser(file: File): Promise<File> {
  if (typeof window === "undefined") return file;
  const isPdf =
    file.type === "application/pdf" ||
    file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf) return file;
  if (file.size <= 0 || file.size > MAX_WASM_PDF_BYTES) return file;

  try {
    // Fast skip if already linearized
    const headText = await file.slice(0, 1024).text();
    if (headText.includes("/Linearized")) {
      return file;
    }

    const qpdf = await getQpdfInstance();
    const inputBytes = new Uint8Array(await file.arrayBuffer());

    const uniqueId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const inPath = `/in_${uniqueId}.pdf`;
    const outPath = `/out_${uniqueId}.pdf`;

    try {
      qpdf.FS.writeFile(inPath, inputBytes);
      const exitCode = qpdf.callMain(["--linearize", inPath, outPath]);
      // qpdf exit code 0 = success, 3 = success with warnings
      if (exitCode !== 0 && exitCode !== 3) {
        return file;
      }

      const outBytes: Uint8Array = qpdf.FS.readFile(outPath);
      if (!outBytes || outBytes.byteLength < 512) {
        return file;
      }

      // Copy into a fresh ArrayBuffer so File constructor is strictly typed
      const cleanCopy = new Uint8Array(outBytes.byteLength);
      cleanCopy.set(outBytes);

      return new File([cleanCopy], file.name, {
        type: "application/pdf",
        lastModified: Date.now(),
      });
    } finally {
      try {
        qpdf.FS.unlink(inPath);
      } catch {}
      try {
        qpdf.FS.unlink(outPath);
      } catch {}
    }
  } catch (err) {
    console.warn("Browser PDF linearization skipped, uploading original:", err);
    return file;
  }
}
