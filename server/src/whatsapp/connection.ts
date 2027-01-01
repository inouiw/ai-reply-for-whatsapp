import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  areJidsSameUser,
  jidNormalizedUser,
  DisconnectReason,
  proto,
  type Contact,
  type WAMessage,
  type WASocket,
  type WAVersion,
} from "baileys";
import { Boom } from "@hapi/boom";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { IMAGE_EXT_BY_MIME, type ConnectionStatus, type Message } from "@ai-reply-for-whatsapp/shared";
import type { MessageRef } from "../db/repo.js";
import { documentExtension, extractPdfText } from "./documents.js";
import { extractMessages, unwrapMessage, type ExtractedMessage } from "./handlers.js";

export interface NameEntry {
  id: string;
  name: string;
  /** True when the name is the contact's self-chosen push name (lowest tier). */
  fromPush: boolean;
}

export interface WhatsAppEvents {
  onMessage: (message: Message, chatName: string | null) => void;
  onConnection: (status: ConnectionStatus, qr: string | null) => void;
  /** Display names learned from contact/history sync, keyed by JID or LID. */
  onNames: (names: NameEntry[]) => void;
  /** A group's subject, which is that chat's display name. */
  onGroupSubject: (groupId: string, subject: string) => void;
  /**
   * The chat was read on the phone. `messageIds` names the messages when the
   * signal was a per-message read receipt; null means the whole chat.
   */
  onRead: (chatId: string, messageIds: string[] | null) => void;
  /** A message's attachment finished downloading; `file` is the name under DATA_DIR/media. */
  onMediaReady: (chatId: string, messageId: string, file: string) => void;
  /** Text was extracted from a downloaded PDF. Fires after onMediaReady. */
  onDocumentText: (messageId: string, text: string) => void;
  /** Someone reacted to a message; a null emoji removes their reaction. */
  onReaction: (reaction: ReactionEvent) => void;
}

export interface ReactionEvent {
  messageId: string;
  /** "me" or the JID of the person who reacted. */
  sender: string;
  emoji: string | null;
  /** Unix millis. */
  timestamp: number;
}

/**
 * For people missing from a chat's synced contact data, WhatsApp delivers a
 * masked phone number ("+49∙∙∙∙∙∙∙∙12") in the name field. That is no name, and
 * storing it would shadow the real one.
 */
function realName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && !/^\+[\d\s\u2219]*\u2219[\d\s\u2219]*$/.test(trimmed) ? trimmed : null;
}

function toReactionEvent(messageId: string, reaction: proto.IReaction): ReactionEvent | null {
  const key = reaction.key;
  const reactor = key?.participant || key?.remoteJid;
  if (!key || !reactor) return null;
  return {
    messageId,
    sender: key.fromMe ? "me" : jidNormalizedUser(reactor),
    emoji: reaction.text || null,
    timestamp: Number(reaction.senderTimestampMs ?? 0) || Date.now(),
  };
}

/**
 * WhatsApp exposes several name fields of differing quality: `name` is what the
 * user saved in their own address book and `verifiedName` is a business's
 * verified name (both authoritative), while `notify` is the push name the
 * contact chose for themselves (fallback only — it must not shadow the others).
 *
 * A contact may also be delivered keyed by phone number while its chat is
 * addressed by LID (or vice versa), so record the name under every identifier
 * it carries.
 */
function nameEntries(contacts: Partial<Contact>[]): NameEntry[] {
  const out: NameEntry[] = [];
  for (const c of contacts) {
    const authoritative = realName(c.name) ?? realName(c.verifiedName);
    const name = authoritative ?? realName(c.notify);
    if (!name) continue;
    for (const id of [c.id, c.lid, c.phoneNumber]) {
      if (id) out.push({ id, name, fromPush: !authoritative });
    }
  }
  return out;
}

const logger = pino({ level: "warn" });

/** Kill a stalled download; a re-upload round-trip via the phone can otherwise pend forever. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Documents can be far larger than photos (see MAX_DOCUMENT_BYTES). */
const DOCUMENT_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** Parsing runs on the download queue, so a PDF that never finishes would block it. */
const PDF_TEXT_TIMEOUT_MS = 30_000;
/** Downloads are buffered in memory and WhatsApp allows 2 GB documents; larger ones are listed but not fetched. */
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_RECONNECT_DELAY_MS = 60_000;
const VERSION_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * The WhatsApp Web revision to announce. WhatsApp rejects revisions it has
 * retired with a 405 on connect, and the one Baileys pins in its repo lags
 * behind by weeks — so ask web.whatsapp.com for the live revision first and
 * use Baileys' pin only when that lookup fails.
 *
 * Both lookups are bounded: a stalled request must not leave start() pending,
 * or the reconnect loop would never retry. Null means neither answered in
 * time, and the socket then falls back to the revision bundled with Baileys.
 */
async function currentWaVersion(): Promise<WAVersion | null> {
  const live = await fetchLatestWaWebVersion({
    signal: AbortSignal.timeout(VERSION_LOOKUP_TIMEOUT_MS),
  });
  if (live.isLatest) return live.version;
  logger.warn({ err: live.error }, "could not read the live WhatsApp Web revision");
  // This helper takes no abort signal, so race it against a timer instead.
  // It never rejects (it reports failures in its result).
  return new Promise<WAVersion | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), VERSION_LOOKUP_TIMEOUT_MS);
    void fetchLatestBaileysVersion().then((pinned) => {
      clearTimeout(timer);
      resolve(pinned.version);
    });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export class WhatsApp {
  private sock: WASocket | null = null;
  private mediaDir: string;
  /**
   * Serializes media downloads: one at a time, so a reconnect burst of media
   * messages cannot fan out into unbounded parallel CDN fetches, each
   * buffering a whole file in memory. The chain never rejects (every link
   * catches), so one failed download cannot poison the queue.
   */
  private downloadChain: Promise<void> = Promise.resolve();
  /** Consecutive failed connection attempts; drives the reconnect backoff. */
  private reconnectAttempts = 0;
  status: ConnectionStatus = "connecting";
  qr: string | null = null;

  constructor(
    private dataDir: string,
    private events: WhatsAppEvents,
  ) {
    this.mediaDir = join(dataDir, "media");
    mkdirSync(this.mediaDir, { recursive: true });
  }

  async start(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(join(this.dataDir, "auth"));
    const version = await currentWaVersion();

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      // We approve every reply manually, so no automated read receipts.
      markOnlineOnConnect: false,
    });
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        this.status = "waiting_qr";
        this.qr = qr;
        this.events.onConnection(this.status, qr);
        console.log("Scan this QR with WhatsApp (Linked devices > Link a device):");
        void import("qrcode-terminal").then((qrt) => qrt.default.generate(qr, { small: true }));
      }
      if (connection === "open") {
        this.reconnectAttempts = 0;
        this.status = "open";
        this.qr = null;
        // Names the "message yourself" chat the way WhatsApp does.
        const me = sock.user;
        if (me) {
          const name = me.name ? `${me.name} (You)` : "You";
          const ids = [me.id, me.lid].flatMap((id) => (id ? [jidNormalizedUser(id)] : []));
          this.events.onNames(ids.map((id) => ({ id, name, fromPush: true })));
        }
        this.events.onConnection(this.status, null);
        console.log("WhatsApp connection established.");
      }
      if (connection === "close") {
        const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          this.status = "logged_out";
          this.events.onConnection(this.status, null);
          console.error(
            `Logged out by WhatsApp. Delete ${join(this.dataDir, "auth")} and restart to re-link.`,
          );
        } else if (code === DisconnectReason.connectionReplaced) {
          // Reconnecting would kick the other instance off, which then kicks
          // this one off again, forever.
          this.status = "replaced";
          this.events.onConnection(this.status, null);
          console.error(
            "Another server is using this WhatsApp session. Stop it, then restart this one.",
          );
        } else {
          this.status = "connecting";
          this.events.onConnection(this.status, null);
          console.log(`Connection closed (code ${code ?? "unknown"}), reconnecting...`);
          this.scheduleReconnect();
        }
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      this.events.onNames(nameEntries(contacts));
    });
    sock.ev.on("contacts.update", (updates) => {
      this.events.onNames(nameEntries(updates));
    });

    // Bulk sync delivered after linking, and the main source of names for
    // chats you started yourself (which carry no incoming push name).
    sock.ev.on("messaging-history.set", ({ contacts, chats }) => {
      this.events.onNames(nameEntries(contacts));
      for (const chat of chats) {
        const name = realName(chat.name);
        const id = chat.id;
        if (id && name) this.events.onNames([{ id, name, fromPush: false }]);
      }
    });

    const onGroups = (groups: { id?: string | null; subject?: string | null }[]) => {
      for (const g of groups) {
        if (g.id && g.subject?.trim()) this.events.onGroupSubject(g.id, g.subject.trim());
      }
    };
    sock.ev.on("groups.upsert", onGroups);
    sock.ev.on("groups.update", onGroups);

    sock.ev.on("messages.upsert", ({ messages }) => {
      for (const extracted of extractMessages(messages)) {
        this.deliver(extracted);
      }
      // A reaction arriving in the same burst as its message (typically after
      // a reconnect) is folded into the message instead of getting an event.
      for (const { key, reactions } of messages) {
        for (const reaction of reactions ?? []) this.emitReaction(key.id, reaction);
      }
    });
    sock.ev.on("messages.reaction", (updates) => {
      for (const { key, reaction } of updates) this.emitReaction(key.id, reaction);
    });

    // Reading a chat on the phone reaches the companion on three paths:
    // per-message "read-self" receipts (messages.update with a READ status in
    // 1:1 chats, message-receipt.update in groups) and the app-state "chat
    // read" sync (chats.update with unreadCount 0). Handle all of them —
    // receipts are precise but per-message, the app-state sync also covers
    // reads that happened while this server was down.
    sock.ev.on("messages.update", (updates) => {
      const idsByChat = new Map<string, string[]>();
      for (const { key, update } of updates) {
        const status = update.status;
        if (status == null || status < proto.WebMessageInfo.Status.READ) continue;
        if (!key.remoteJid || !key.id) continue;
        const ids = idsByChat.get(key.remoteJid) ?? [];
        ids.push(key.id);
        idsByChat.set(key.remoteJid, ids);
      }
      for (const [chatId, ids] of idsByChat) this.emitRead(chatId, ids);
    });

    // In group chats the phone's "read-self" receipt is emitted per
    // participant as message-receipt.update, not messages.update. A read
    // receipt whose reader is this account means the chat was read on the phone.
    sock.ev.on("message-receipt.update", (updates) => {
      const idsByChat = new Map<string, string[]>();
      for (const { key, receipt } of updates) {
        const reader = receipt.userJid ?? undefined;
        if (!receipt.readTimestamp || !reader || !key.remoteJid || !key.id) continue;
        const me = sock.user;
        const isSelf =
          areJidsSameUser(reader, me?.id ?? undefined) ||
          areJidsSameUser(reader, me?.lid ?? undefined);
        if (!isSelf) continue;
        const ids = idsByChat.get(key.remoteJid) ?? [];
        ids.push(key.id);
        idsByChat.set(key.remoteJid, ids);
      }
      for (const [chatId, ids] of idsByChat) this.emitRead(chatId, ids);
    });

    sock.ev.on("chats.update", (updates) => {
      for (const update of updates) {
        // Known limitation: Baileys drops markChatAsReadAction.messageRange,
        // so this clear cannot be bounded to the messages the phone actually
        // read. In the rare replay where a stale read marker is processed
        // after newer offline messages were inserted, those get marked read
        // too. Bounding it would also suppress the common case (badge
        // clearing after a server restart), so the unbounded clear stays.
        if (update.id && update.unreadCount === 0) this.emitRead(update.id, null);
      }
    });
  }

  private emitReaction(messageId: string | null | undefined, reaction: proto.IReaction): void {
    const event = messageId ? toReactionEvent(messageId, reaction) : null;
    if (!event) return;
    try {
      this.events.onReaction(event);
    } catch (error) {
      // As in deliver(): a store failure must not bubble into Baileys' emitter.
      logger.error({ err: error, messageId }, "failed to store reaction");
    }
  }

  /**
   * Phone-number JIDs for the given privacy LIDs, as far as known locally.
   * (The opposite lookup can fall back to a network query, so it is no fit
   * for bulk use.)
   */
  async phoneNumbersFor(lids: string[]): Promise<{ lid: string; pn: string }[]> {
    const pairs = await this.sock?.signalRepository.lidMapping.getPNsForLIDs(lids);
    return (pairs ?? []).map(({ lid, pn }) => ({ lid, pn: jidNormalizedUser(pn) }));
  }

  /** Exponential backoff (1 s doubling up to a minute), retrying failed starts too. */
  private scheduleReconnect(): void {
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempts += 1;
    setTimeout(() => {
      this.start().catch((error: unknown) => {
        logger.error({ err: error }, "reconnect failed");
        this.scheduleReconnect();
      });
    }, delay);
  }

  /**
   * A 1:1 chat is addressed by two interchangeable JIDs — the phone-number
   * form and the privacy LID — and a read signal often arrives under the
   * opposite form from the one the messages were stored under (receipts and
   * the app-state "chat read" sync are typically PN-addressed, while Baileys 7
   * delivers messages LID-addressed). Resolve the alternate identity and emit
   * the read under both, so it lands on the stored rows either way.
   */
  private emitRead(rawChatId: string, messageIds: string[] | null): void {
    // Receipts may carry a device-suffixed JID; chats are stored bare.
    const chatId = jidNormalizedUser(rawChatId) || rawChatId;
    this.events.onRead(chatId, messageIds);
    const mapping = this.sock?.signalRepository.lidMapping;
    if (!mapping) return;
    const alt = chatId.endsWith("@lid")
      ? mapping.getPNForLID(chatId)
      : chatId.endsWith("@s.whatsapp.net")
        ? mapping.getLIDForPN(chatId)
        : null;
    if (!alt) return;
    alt.then(
      (altId) => {
        // Normalized: the mapping can return a device-suffixed JID
        // ("…:0@s.whatsapp.net"), but chats are stored under the bare form.
        if (altId) this.events.onRead(jidNormalizedUser(altId), messageIds);
      },
      () => {
        // No stored mapping (or lookup failed) — the direct form was already tried.
      },
    );
  }

  /**
   * Stores and broadcasts the message immediately — before any media I/O —
   * so read receipts arriving moments later find the row, and batch order is
   * preserved. The attachment (if any) downloads afterwards on a serial queue and
   * is attached via onMediaReady.
   */
  private deliver({ message, chatName, info }: ExtractedMessage): void {
    try {
      this.events.onMessage(message, chatName);
    } catch (error) {
      // A transient store failure must not bubble into Baileys' emitter
      // (or, previously, an unhandled rejection) and take the server down.
      logger.error({ err: error, messageId: message.id }, "failed to store incoming message");
      return;
    }
    const media = message.media;
    if (!media) return;
    if (media.kind === "document" && (media.size ?? 0) > MAX_DOCUMENT_BYTES) {
      logger.warn({ messageId: message.id, size: media.size }, "document too large, not downloaded");
      return;
    }
    this.downloadChain = this.downloadChain
      .then(() => this.downloadMedia(info, message))
      .catch((error: unknown) => {
        logger.warn({ err: error, messageId: message.id }, "media processing failed");
      });
  }

  private async downloadMedia(info: WAMessage, message: Message): Promise<void> {
    const buffer = await withTimeout(
      downloadMediaMessage(
        info,
        "buffer",
        {},
        {
          logger,
          // Lets WhatsApp re-upload media whose original CDN copy expired.
          reuploadRequest: this.sock!.updateMediaMessage,
        },
      ),
      message.media?.kind === "document" ? DOCUMENT_DOWNLOAD_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS,
      `download of ${message.id}`,
    );
    const content = unwrapMessage(info.message);
    const extension =
      message.media?.kind === "document"
        ? documentExtension(message.media.fileName, content?.documentMessage?.mimetype)
        : (IMAGE_EXT_BY_MIME[content?.imageMessage?.mimetype ?? ""] ?? "jpg");
    const file = `${message.id.replace(/[^A-Za-z0-9_-]/g, "")}.${extension}`;
    await writeFile(join(this.mediaDir, file), buffer);
    this.events.onMediaReady(message.chatId, message.id, file);
    if (message.media?.kind === "document" && extension === "pdf") {
      const result = await withTimeout(
        extractPdfText(buffer),
        PDF_TEXT_TIMEOUT_MS,
        `reading PDF text of ${message.id}`,
      );
      if (!result.ok) {
        logger.warn({ err: result.error, messageId: message.id }, "could not read PDF text");
      } else if (result.text) {
        this.events.onDocumentText(message.id, result.text);
      }
    }
  }

  /**
   * Asks WhatsApp for a group's subject. Groups have no push name, so this is
   * the only way to name one that predates this server's history sync.
   */
  async fetchGroupSubject(groupId: string): Promise<string | null> {
    if (!this.sock || this.status !== "open") return null;
    try {
      const metadata = await this.sock.groupMetadata(groupId);
      return metadata.subject?.trim() || null;
    } catch {
      return null;
    }
  }

  /** Reacts to a message as me; a null emoji removes my reaction. */
  async react(message: MessageRef, emoji: string | null): Promise<void> {
    if (!this.sock || this.status !== "open") {
      throw new Error("WhatsApp is not connected");
    }
    const needsParticipant = message.chatId.endsWith("@g.us") && !message.fromMe;
    await this.sock.sendMessage(message.chatId, {
      react: {
        text: emoji ?? "",
        key: {
          remoteJid: message.chatId,
          id: message.id,
          fromMe: message.fromMe,
          ...(needsParticipant ? { participant: message.sender } : {}),
        },
      },
    });
  }

  async send(chatId: string, text: string): Promise<Message> {
    if (!this.sock || this.status !== "open") {
      throw new Error("WhatsApp is not connected");
    }
    const result = await this.sock.sendMessage(chatId, { text });
    return {
      id: result?.key.id ?? `local-${Date.now()}`,
      chatId,
      sender: "me",
      senderName: null,
      fromMe: true,
      text,
      timestamp: Date.now(),
      media: null,
      reactions: [],
    };
  }
}
