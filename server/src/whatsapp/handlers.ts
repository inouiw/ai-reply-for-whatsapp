import type { proto, WAMessage } from "baileys";
import type { Message, MessageMedia } from "@ai-reply-for-whatsapp/shared";

/**
 * WhatsApp nests some messages in an envelope: a document with a caption, and
 * anything in a chat with disappearing messages. View-once envelopes are
 * deliberately not opened — that content is not meant to be stored.
 */
export function unwrapMessage(m: proto.IMessage | null | undefined): proto.IMessage | null {
  const inner = m?.ephemeralMessage?.message ?? m?.documentWithCaptionMessage?.message;
  return inner ? unwrapMessage(inner) : (m ?? null);
}

/** Pull the human-readable text out of the many shapes a WhatsApp message can take. */
function extractText(m: proto.IMessage | null | undefined): string | null {
  if (!m) return null;
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    null
  );
}

// url stays null until the download completes (see connection.deliver).
function extractMedia(m: proto.IMessage | null): MessageMedia | null {
  const image = m?.imageMessage;
  if (image) {
    return { kind: "image", url: null, width: image.width ?? null, height: image.height ?? null };
  }
  const document = m?.documentMessage;
  if (document) {
    return {
      kind: "document",
      url: null,
      fileName: document.fileName?.trim() || document.title?.trim() || "Document",
      size: document.fileLength == null ? null : Number(document.fileLength),
    };
  }
  return null;
}

export interface ExtractedMessage {
  message: Message;
  chatName: string | null;
  /** The raw envelope, needed to download attached media. */
  info: WAMessage;
}

export function extractMessages(raw: proto.IWebMessageInfo[]): ExtractedMessage[] {
  const out: ExtractedMessage[] = [];
  for (const info of raw) {
    const key = info.key;
    if (!key) continue;
    const chatId = key.remoteJid;
    if (!chatId || chatId === "status@broadcast") continue;
    const content = unwrapMessage(info.message);
    const media = extractMedia(content);
    const text = extractText(content);
    // Keep pictures and documents (with or without caption); drop everything
    // else textless — including explicit empty-string texts some clients send.
    if (!text && !media) continue;
    const fromMe = key.fromMe === true;
    const sender = fromMe ? "me" : (key.participant ?? chatId);
    const ts =
      typeof info.messageTimestamp === "number"
        ? info.messageTimestamp * 1000
        : Number(info.messageTimestamp ?? 0) * 1000 || Date.now();
    out.push({
      message: {
        id: key.id ?? `unknown-${ts}`,
        chatId,
        sender,
        senderName: info.pushName ?? null,
        fromMe,
        text: text ?? "",
        timestamp: ts,
        media,
        reactions: [],
      },
      // For 1:1 chats the sender's push name doubles as the chat name.
      chatName: !fromMe && !chatId.endsWith("@g.us") ? (info.pushName ?? null) : null,
      // Safe: entries without a key were skipped above.
      info: info as WAMessage,
    });
  }
  return out;
}
