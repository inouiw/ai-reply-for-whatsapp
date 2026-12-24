import { Directory, File, Paths } from "expo-file-system";
import { API_BASE_URL, AUTH_HEADERS } from "../config";

/** Types iOS' web view renders itself. Everything else (HTML included) only goes to the share sheet. */
const PREVIEWABLE = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "txt", "csv", "jpg", "jpeg", "png", "gif",
]);

const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

export const isPreviewable = (file: File) => PREVIEWABLE.has(extensionOf(file.uri));

/** The sender's file name, made safe as a path and given the extension the server stored. */
function localName(fileName: string, storedName: string): string {
  const extension = extensionOf(storedName);
  // NFC: names from macOS often carry umlauts as letter + combining mark.
  const clean = fileName.normalize("NFC").replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/^\.+/, "") || "Document";
  const stem = extensionOf(clean) === extension ? clean.slice(0, -(extension.length + 1)) : clean;
  return `${stem.slice(0, 80) || "Document"}.${extension}`;
}

/**
 * Downloads a document into the cache (once) and returns the local file. It
 * keeps the sender's file name, because that is what the share sheet shows.
 */
export async function fetchDocument(mediaUrl: string, fileName: string): Promise<File> {
  const storedName = mediaUrl.slice(mediaUrl.lastIndexOf("/") + 1);
  // One directory per message: different messages can carry equal file names.
  const directory = new Directory(Paths.cache, "documents", storedName);
  directory.create({ intermediates: true, idempotent: true });
  const file = new File(directory, localName(fileName, storedName));
  if (file.exists) return file;
  return File.downloadFileAsync(`${API_BASE_URL}${mediaUrl}`, file, { headers: AUTH_HEADERS });
}
