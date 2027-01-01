/** A WhatsApp chat (1:1 or group). `id` is the WhatsApp JID. */
export interface Chat {
  id: string;
  name: string;
  isGroup: boolean;
  lastMessageAt: number;
  lastMessageText: string | null;
  /**
   * Number of incoming messages newer than the last outgoing one that have
   * not been read on the phone. Replying or reading the chat in WhatsApp
   * clears it.
   */
  unansweredCount: number;
}

interface DownloadedMedia {
  /**
   * Server-relative URL, e.g. "/media/ABC123.jpg" — prefix with the API base.
   * Null while the download is still pending or has failed; a later
   * redelivery or retry can fill it in (announced via a "media" live event).
   */
  url: string | null;
}

export interface ImageMedia extends DownloadedMedia {
  kind: "image";
  /** Pixel dimensions when WhatsApp supplied them, for aspect-ratio layout. */
  width: number | null;
  height: number | null;
}

/** A file sent as a WhatsApp document (PDF, Word, …). */
export interface DocumentMedia extends DownloadedMedia {
  kind: "document";
  /** Name chosen by the sender — display only, never a safe path. */
  fileName: string;
  /** Size in bytes, when WhatsApp supplied it. */
  size: number | null;
}

/** An emoji someone put on a message. Everyone has at most one per message. */
export interface Reaction {
  emoji: string;
  fromMe: boolean;
}

/** An attachment, downloaded and re-served by the backend. */
export type MessageMedia = ImageMedia | DocumentMedia;

export interface Message {
  id: string;
  chatId: string;
  /** Sender JID; for 1:1 chats this equals the chat id on incoming messages. */
  sender: string;
  /** Display name of the sender, when known. */
  senderName: string | null;
  fromMe: boolean;
  /** Message text or media caption; empty string for media without a caption. */
  text: string;
  /** Attached image or document, when the message carried one. */
  media: MessageMedia | null;
  /** Oldest first. */
  reactions: Reaction[];
  /** Unix millis. */
  timestamp: number;
}

export type DraftStatus = "pending" | "sent" | "discarded";

export interface Draft {
  id: number;
  chatId: string;
  /** The user's spoken/typed instruction of what to reply. */
  prompt: string;
  /** Claude's generated reply text. */
  draft: string;
  status: DraftStatus;
  createdAt: number;
}

/** "replaced": another server took over this WhatsApp session. */
export type ConnectionStatus = "connecting" | "waiting_qr" | "open" | "logged_out" | "replaced";
