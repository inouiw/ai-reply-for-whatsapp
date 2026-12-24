import { getDocumentProxy } from "unpdf";

/** Enough for a long contract; more would only crowd the drafting prompt. */
export const MAX_DOCUMENT_TEXT_CHARS = 30_000;
/** Bounds the work a huge (or image-only) PDF can cause on the server's only thread. */
const MAX_PDF_PAGES = 100;

/**
 * Extension for the stored copy. Sender-controlled, so only a short
 * alphanumeric one is accepted — which is also the shape /media serves.
 */
export function documentExtension(fileName: string, mimetype: string | null | undefined): string {
  if (mimetype === "application/pdf") return "pdf";
  return /\.([a-z0-9]{1,8})$/.exec(fileName.toLowerCase())?.[1] ?? "bin";
}

export type PdfTextResult = { ok: true; text: string } | { ok: false; error: unknown };

/** Text of a PDF, truncated to MAX_DOCUMENT_TEXT_CHARS. Empty for scans, which carry no text layer. */
export async function extractPdfText(data: Uint8Array): Promise<PdfTextResult> {
  // Third-party boundary: pdf.js throws on encrypted and malformed files.
  try {
    // Copied because pdf.js takes ownership of the buffer it is given.
    const pdf = await getDocumentProxy(new Uint8Array(data));
    try {
      const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
      let text = "";
      for (let n = 1; n <= pages && text.length < MAX_DOCUMENT_TEXT_CHARS; n++) {
        const page = await pdf.getPage(n);
        const { items } = await page.getTextContent();
        const pageText = items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
          .join("");
        text += `${pageText.trim()}\n\n`;
        page.cleanup();
      }
      return { ok: true, text: text.trim().slice(0, MAX_DOCUMENT_TEXT_CHARS) };
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    return { ok: false, error };
  }
}
