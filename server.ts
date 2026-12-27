import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  buildInviteString,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  formatSixDigitCode,
  generateDeviceId,
  generateRoomCredentials,
  normalizeRelayUrl,
  parseCodeOrInvite,
} from "./lib/crypto.js";
import { RelayClient } from "./lib/relay-client.js";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
const POLL_INTERVAL_MS = 3_500;
const DROP_UPDATED_CHANNEL = "drop-updated";

export const messageKindSchema = z.enum(["note", "command", "agent-reply", "file"]);
export type MessageKind = z.infer<typeof messageKindSchema>;

export const attachmentMetaSchema = z.object({
  blobId: z.string(),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  isImage: z.boolean(),
});
export type AttachmentMeta = z.infer<typeof attachmentMetaSchema>;

export const dropMessageSchema = z.object({
  seq: z.number(),
  id: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  isMine: z.boolean(),
  kind: messageKindSchema,
  text: z.string(),
  attachment: attachmentMetaSchema.nullable(),
  createdAt: z.number(),
  readAt: z.number().nullable(),
});
export type DropMessage = z.infer<typeof dropMessageSchema>;

export const activeInviteSchema = z.object({
  code: z.string(),
  formattedCode: z.string(),
  inviteString: z.string(),
  expiresAt: z.number(),
});
export type ActiveInvite = z.infer<typeof activeInviteSchema>;

export const recentThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  status: z.string(),
});
export type RecentThread = z.infer<typeof recentThreadSchema>;

export const projectOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type ProjectOption = z.infer<typeof projectOptionSchema>;

export const dropStateSchema = z.object({
  configured: z.boolean(),
  relayUrl: z.string(),
  displayName: z.string(),
  roomId: z.string().nullable(),
  deviceId: z.string().nullable(),
  unreadCount: z.number(),
  lastSyncAt: z.number().nullable(),
  syncError: z.string().nullable(),
  activeInvite: activeInviteSchema.nullable(),
  messages: z.array(dropMessageSchema),
});
export type DropState = z.infer<typeof dropStateSchema>;

export const rpcContract = defineRpcContract({
  state_get: {
    input: z.null(),
    output: dropStateSchema,
  },
  room_create: {
    input: z.object({
      relayUrl: z.string().trim().min(1),
      displayName: z.string().trim().min(1).max(40),
    }),
    output: z.object({
      roomId: z.string(),
      invite: activeInviteSchema,
    }),
  },
  room_invite: {
    input: z.null(),
    output: activeInviteSchema,
  },
  room_join: {
    input: z.object({
      codeOrInvite: z.string().trim().min(1),
      relayUrl: z.string().trim().optional(),
      displayName: z.string().trim().min(1).max(40),
    }),
    output: z.object({
      roomId: z.string(),
      relayUrl: z.string(),
    }),
  },
  room_leave: {
    input: z.object({ clearHistory: z.boolean().optional() }).optional(),
    output: z.object({ left: z.boolean() }),
  },
  profile_update: {
    input: z.object({
      displayName: z.string().trim().min(1).max(40),
    }),
    output: z.object({ displayName: z.string() }),
  },
  messages_send: {
    input: z.object({
      kind: messageKindSchema.default("note"),
      text: z.string().max(100_000).default(""),
      attachment: z
        .object({
          name: z.string().trim().min(1).max(200),
          mimeType: z.string().trim().min(1).max(120),
          base64: z.string().min(1),
        })
        .optional(),
    }),
    output: dropMessageSchema,
  },
  messages_mark_read: {
    input: z.null(),
    output: z.object({ unreadCount: z.number() }),
  },
  messages_sync_now: {
    input: z.null(),
    output: z.object({ added: z.number(), lastSyncAt: z.number() }),
  },
  threads_list_recent: {
    input: z.null(),
    output: z.object({
      threads: z.array(recentThreadSchema),
      projects: z.array(projectOptionSchema),
    }),
  },
  message_to_new_thread: {
    input: z.object({
      messageId: z.string().min(1),
      projectId: z.string().optional(),
      customPrompt: z.string().max(10_000).optional(),
    }),
    output: z.object({ threadId: z.string() }),
  },
  message_to_existing_thread: {
    input: z.object({
      messageId: z.string().min(1),
      threadId: z.string().min(1),
      customPrompt: z.string().max(10_000).optional(),
    }),
    output: z.object({ threadId: z.string() }),
  },
  message_save_to_disk: {
    input: z.object({ messageId: z.string().min(1) }),
    output: z.object({ savedPath: z.string() }),
  },
});

interface StoredRoomFile {
  roomId: string;
  roomSecret: string;
  relayUrl: string;
  deviceId: string;
}

interface DecryptedMessagePayload {
  senderName: string;
  kind: MessageKind;
  text: string;
  attachment: AttachmentMeta | null;
}

interface SqlMessageRow {
  seq: number;
  id: string;
  sender_id: string;
  sender_name: string;
  is_mine: number;
  kind: string;
  text: string;
  attachment_json: string | null;
  created_at: number;
  read_at: number | null;
}

function defaultDisplayName(): string {
  try {
    return userInfo().username || "Me";
  } catch {
    return "Me";
  }
}

function sanitizeFilename(name: string): string {
  const base = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return base || "attachment.bin";
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("bb-drop loaded");

  const settings = bb.settings.define({
    relayUrl: {
      type: "string",
      label: "Cloudflare Relay URL",
      default: "",
    },
    displayName: {
      type: "string",
      label: "Your display name",
      default: defaultDisplayName(),
    },
    notifyDesktop: {
      type: "boolean",
      label: "Desktop notifications on incoming drops",
      default: true,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER NOT NULL,
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      is_mine INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'note',
      text TEXT NOT NULL DEFAULT '',
      attachment_json TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq)`,
  ]);

  const filesDir = bb.storage.experimental_directory();
  const blobsDir = join(filesDir, "blobs");
  const roomFilePath = join(filesDir, "room.json");
  await mkdir(blobsDir, { recursive: true });

  let lastSyncAt: number | null = null;
  let syncError: string | null = null;
  let activeInvite: ActiveInvite | null = null;
  let syncInFlight: Promise<number> | null = null;

  async function readRoom(): Promise<StoredRoomFile | null> {
    try {
      const raw = await readFile(roomFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredRoomFile>;
      if (
        typeof parsed.roomId === "string" &&
        typeof parsed.roomSecret === "string" &&
        typeof parsed.relayUrl === "string" &&
        typeof parsed.deviceId === "string"
      ) {
        return parsed as StoredRoomFile;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function writeRoom(room: StoredRoomFile): Promise<void> {
    await writeFile(roomFilePath, JSON.stringify(room, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async function deleteRoom(): Promise<void> {
    try {
      await unlink(roomFilePath);
    } catch {
      // ignore if missing
    }
  }

  function rowToMessage(row: SqlMessageRow): DropMessage {
    let attachment: AttachmentMeta | null = null;
    if (row.attachment_json) {
      try {
        attachment = attachmentMetaSchema.parse(JSON.parse(row.attachment_json));
      } catch {
        attachment = null;
      }
    }
    const parsedKind = messageKindSchema.safeParse(row.kind);
    return {
      seq: row.seq,
      id: row.id,
      senderId: row.sender_id,
      senderName: row.sender_name,
      isMine: row.is_mine === 1,
      kind: parsedKind.success ? parsedKind.data : "note",
      text: row.text,
      attachment,
      createdAt: row.created_at,
      readAt: row.read_at,
    };
  }

  function listLocalMessages(roomId: string, limit = 150): DropMessage[] {
    const rows = db
      .prepare(
        `SELECT seq, id, sender_id, sender_name, is_mine, kind, text, attachment_json, created_at, read_at
         FROM messages
         WHERE room_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(roomId, limit) as SqlMessageRow[];
    return rows.reverse().map(rowToMessage);
  }

  function getMessageById(roomId: string, messageId: string): DropMessage | null {
    const row = db
      .prepare(
        `SELECT seq, id, sender_id, sender_name, is_mine, kind, text, attachment_json, created_at, read_at
         FROM messages
         WHERE room_id = ? AND id = ?`,
      )
      .get(roomId, messageId) as SqlMessageRow | undefined;
    return row ? rowToMessage(row) : null;
  }

  function getUnreadCount(roomId: string): number {
    const row = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM messages WHERE room_id = ? AND is_mine = 0 AND read_at IS NULL`,
      )
      .get(roomId) as { cnt: number };
    return row?.cnt ?? 0;
  }

  function getLastSeq(roomId: string): number {
    const row = db
      .prepare(`SELECT COALESCE(MAX(seq), 0) as max_seq FROM messages WHERE room_id = ?`)
      .get(roomId) as { max_seq: number };
    return row?.max_seq ?? 0;
  }

  function publishUpdated(roomId: string | null): void {
    const unreadCount = roomId ? getUnreadCount(roomId) : 0;
    bb.realtime.publish(DROP_UPDATED_CHANNEL, {
      unreadCount,
      lastSyncAt,
    });
  }

  async function notifyIncoming(msg: DropMessage): Promise<void> {
    const cfg = await settings.get();
    if (!cfg.notifyDesktop) return;

    const preview =
      msg.text.trim() ||
      (msg.attachment
        ? msg.attachment.isImage
          ? `📷 Скриншот: ${msg.attachment.name}`
          : `📎 Файл: ${msg.attachment.name}`
        : "Новое сообщение");

    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: `BB Drop · ${msg.senderName}`,
          body: preview.slice(0, 160),
        },
        outputSchema: z.object({
          ok: z.literal(true),
          channels: z.array(z.enum(["web", "desktop", "mobile"])),
        }),
      });
    } catch (err) {
      bb.log.debug(`push-notifications skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function ensureBlobBytes(room: StoredRoomFile, blobId: string): Promise<Buffer> {
    if (!/^[a-zA-Z0-9_-]{6,80}$/.test(blobId)) {
      throw new Error("Invalid blob id");
    }
    const cachePath = join(blobsDir, blobId);
    try {
      return await readFile(cachePath);
    } catch {
      // Download & decrypt from relay
    }

    const client = new RelayClient(room.relayUrl);
    const { ciphertext, iv } = await client.downloadEncryptedBlob({
      roomId: room.roomId,
      roomSecret: room.roomSecret,
      blobId,
    });
    const decrypted = decryptBytes(ciphertext, iv, room.roomSecret);
    await writeFile(cachePath, decrypted, { mode: 0o600 });
    return decrypted;
  }

  async function syncFromRelay(signal?: AbortSignal): Promise<number> {
    if (syncInFlight) return syncInFlight;

    syncInFlight = (async () => {
      const room = await readRoom();
      if (!room) return 0;

      try {
        const client = new RelayClient(room.relayUrl);
        let afterSeq = getLastSeq(room.roomId);
        let totalAdded = 0;
        const newlyIncoming: DropMessage[] = [];

        while (!signal?.aborted) {
          const batch = await client.listMessages(
            {
              roomId: room.roomId,
              roomSecret: room.roomSecret,
              afterSeq,
              limit: 50,
            },
            signal,
          );

          if (batch.messages.length === 0) break;

          const insertStmt = db.prepare(
            `INSERT OR IGNORE INTO messages
             (seq, id, room_id, sender_id, sender_name, is_mine, kind, text, attachment_json, created_at, read_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );

          for (const raw of batch.messages) {
            let payload: DecryptedMessagePayload;
            try {
              payload = decryptJson<DecryptedMessagePayload>(
                raw.ciphertext,
                raw.iv,
                room.roomSecret,
              );
            } catch (err) {
              bb.log.warn(`Failed to decrypt message ${raw.id}: ${String(err)}`);
              continue;
            }

            const isMine = raw.senderId === room.deviceId;
            const info = insertStmt.run(
              raw.seq,
              raw.id,
              room.roomId,
              raw.senderId,
              payload.senderName || (isMine ? "Me" : "Partner"),
              isMine ? 1 : 0,
              payload.kind || "note",
              payload.text || "",
              payload.attachment ? JSON.stringify(payload.attachment) : null,
              raw.createdAt,
              isMine ? raw.createdAt : null,
            );

            if (info.changes > 0) {
              totalAdded += 1;
              if (!isMine) {
                newlyIncoming.push({
                  seq: raw.seq,
                  id: raw.id,
                  senderId: raw.senderId,
                  senderName: payload.senderName || "Partner",
                  isMine: false,
                  kind: payload.kind || "note",
                  text: payload.text || "",
                  attachment: payload.attachment ?? null,
                  createdAt: raw.createdAt,
                  readAt: null,
                });
              }
            }
          }

          afterSeq = batch.latestSeq;
          if (batch.messages.length < 50) break;
        }

        lastSyncAt = Date.now();
        syncError = null;

        if (totalAdded > 0) {
          publishUpdated(room.roomId);
          const latest = newlyIncoming[newlyIncoming.length - 1];
          if (latest) {
            await notifyIncoming(latest);
          }
        }
        return totalAdded;
      } catch (err) {
        if (!signal?.aborted) {
          syncError = err instanceof Error ? err.message : String(err);
          bb.log.warn(`Relay sync failed: ${syncError}`);
        }
        return 0;
      } finally {
        syncInFlight = null;
      }
    })();

    return syncInFlight;
  }

  async function sendDropMessage(input: {
    kind: MessageKind;
    text: string;
    attachment?: { name: string; mimeType: string; base64: string };
  }): Promise<DropMessage> {
    const room = await readRoom();
    if (!room) {
      throw new Error("Сначала создайте комнату или подключитесь по 6-значному коду.");
    }

    const trimmedText = input.text.trim();
    if (!trimmedText && !input.attachment) {
      throw new Error("Введите текст или прикрепите скриншот/файл.");
    }

    const cfg = await settings.get();
    const senderName = cfg.displayName.trim() || defaultDisplayName();
    const client = new RelayClient(room.relayUrl);

    let attachmentMeta: AttachmentMeta | null = null;
    if (input.attachment) {
      const rawBytes = Buffer.from(input.attachment.base64, "base64");
      if (rawBytes.byteLength === 0) {
        throw new Error("Файл пустой.");
      }
      if (rawBytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Файл слишком большой (максимум ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} МБ).`);
      }

      const blobId = `blob_${randomUUID().replace(/-/g, "")}`;
      const encrypted = encryptBytes(rawBytes, room.roomSecret);
      await client.uploadEncryptedBlob({
        roomId: room.roomId,
        roomSecret: room.roomSecret,
        blobId,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
      });

      // Cache plaintext locally so our own UI renders it immediately
      await writeFile(join(blobsDir, blobId), rawBytes, { mode: 0o600 });

      attachmentMeta = {
        blobId,
        name: sanitizeFilename(input.attachment.name),
        mimeType: input.attachment.mimeType || "application/octet-stream",
        sizeBytes: rawBytes.byteLength,
        isImage: (input.attachment.mimeType || "").startsWith("image/"),
      };
    }

    const payload: DecryptedMessagePayload = {
      senderName,
      kind: input.kind,
      text: trimmedText,
      attachment: attachmentMeta,
    };
    const encryptedMsg = encryptJson(payload, room.roomSecret);
    const id = `msg_${randomUUID().replace(/-/g, "")}`;

    const posted = await client.postMessage({
      roomId: room.roomId,
      roomSecret: room.roomSecret,
      id,
      senderId: room.deviceId,
      ciphertext: encryptedMsg.ciphertext,
      iv: encryptedMsg.iv,
    });

    db.prepare(
      `INSERT OR IGNORE INTO messages
       (seq, id, room_id, sender_id, sender_name, is_mine, kind, text, attachment_json, created_at, read_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      posted.seq,
      posted.id,
      room.roomId,
      room.deviceId,
      senderName,
      payload.kind,
      payload.text,
      payload.attachment ? JSON.stringify(payload.attachment) : null,
      posted.createdAt,
      posted.createdAt,
    );

    lastSyncAt = Date.now();
    syncError = null;
    publishUpdated(room.roomId);

    return {
      seq: posted.seq,
      id: posted.id,
      senderId: room.deviceId,
      senderName,
      isMine: true,
      kind: payload.kind,
      text: payload.text,
      attachment: payload.attachment,
      createdAt: posted.createdAt,
      readAt: posted.createdAt,
    };
  }

  async function buildPromptBlocksForMessage(
    room: StoredRoomFile,
    message: DropMessage,
    projectId: string,
    customPrompt?: string,
  ) {
    const blocks: Array<
      | { type: "text"; text: string; mentions: [] }
      | { type: "localImage"; path: string }
      | { type: "localFile"; path: string; name?: string; mimeType?: string; sizeBytes?: number }
    > = [];

    const header =
      message.kind === "command"
        ? `Выполни команду / инструкцию от ${message.senderName} (передано через BB Drop):`
        : `Входящее от ${message.senderName} (BB Drop):`;

    const parts: string[] = [];
    if (customPrompt && customPrompt.trim()) {
      parts.push(customPrompt.trim());
    } else {
      parts.push(header);
    }
    if (message.text.trim()) {
      parts.push(message.text.trim());
    }
    blocks.push({ type: "text", text: parts.join("\n\n"), mentions: [] });

    if (message.attachment) {
      const bytes = await ensureBlobBytes(room, message.attachment.blobId);
      const uploaded = await bb.sdk.projects.attachments.upload({
        projectId,
        clientFile: new Uint8Array(bytes),
        filename: message.attachment.name,
        mimeType: message.attachment.mimeType,
      });

      if (message.attachment.isImage) {
        blocks.push({ type: "localImage", path: uploaded.path });
      } else {
        blocks.push({
          type: "localFile",
          path: uploaded.path,
          name: message.attachment.name,
          mimeType: message.attachment.mimeType,
          sizeBytes: message.attachment.sizeBytes,
        });
      }
    }

    return blocks;
  }

  async function resolveDefaultProjectId(preferredId?: string): Promise<string> {
    if (preferredId) return preferredId;
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    if (projects.length === 0) {
      throw new Error("В BB нет доступных проектов для создания треда.");
    }
    return projects[0]!.id;
  }

  // Serve decrypted attachments over local-auth HTTP route so <img> and downloads stay fast
  bb.http.route(
    "GET",
    "/blob",
    async (c) => {
      const room = await readRoom();
      if (!room) return c.text("Not connected to a room", 404);

      const blobId = c.req.query("id") ?? "";
      const name = sanitizeFilename(c.req.query("name") ?? "attachment.bin");
      const mime = c.req.query("mime") ?? "application/octet-stream";
      const download = c.req.query("download") === "1";

      if (!blobId) return c.text("Missing id", 400);

      try {
        const bytes = await ensureBlobBytes(room, blobId);
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": mime,
            "content-disposition": `${download ? "attachment" : "inline"}; filename="${name.replace(/"/g, "")}"`,
            "cache-control": "private, max-age=86400",
          },
        });
      } catch (err) {
        return c.text(err instanceof Error ? err.message : "Failed to load blob", 404);
      }
    },
    { auth: "local" },
  );

  bb.rpc.register(rpcContract, {
    async state_get() {
      const cfg = await settings.get();
      const room = await readRoom();
      if (activeInvite && activeInvite.expiresAt <= Date.now()) {
        activeInvite = null;
      }
      if (!room) {
        return {
          configured: false,
          relayUrl: cfg.relayUrl,
          displayName: cfg.displayName,
          roomId: null,
          deviceId: null,
          unreadCount: 0,
          lastSyncAt,
          syncError,
          activeInvite: null,
          messages: [],
        };
      }
      return {
        configured: true,
        relayUrl: room.relayUrl,
        displayName: cfg.displayName,
        roomId: room.roomId,
        deviceId: room.deviceId,
        unreadCount: getUnreadCount(room.roomId),
        lastSyncAt,
        syncError,
        activeInvite,
        messages: listLocalMessages(room.roomId, 150),
      };
    },

    async room_create({ relayUrl, displayName }) {
      const cleanUrl = normalizeRelayUrl(relayUrl);
      const creds = generateRoomCredentials();
      const client = new RelayClient(cleanUrl);
      const created = await client.createRoom({
        roomId: creds.roomId,
        roomSecret: creds.roomSecret,
      });

      const stored: StoredRoomFile = {
        roomId: creds.roomId,
        roomSecret: creds.roomSecret,
        relayUrl: cleanUrl,
        deviceId: creds.deviceId,
      };
      await writeRoom(stored);
      await settings.experimental_set({ relayUrl: cleanUrl, displayName });

      const invite: ActiveInvite = {
        code: created.inviteCode,
        formattedCode: formatSixDigitCode(created.inviteCode),
        inviteString: buildInviteString(created.inviteCode, cleanUrl),
        expiresAt: created.expiresAt,
      };
      activeInvite = invite;
      syncError = null;
      lastSyncAt = Date.now();
      publishUpdated(stored.roomId);

      return { roomId: stored.roomId, invite };
    },

    async room_invite() {
      const room = await readRoom();
      if (!room) throw new Error("Комната не подключена.");
      const client = new RelayClient(room.relayUrl);
      const created = await client.createInvite({
        roomId: room.roomId,
        roomSecret: room.roomSecret,
      });
      const invite: ActiveInvite = {
        code: created.inviteCode,
        formattedCode: formatSixDigitCode(created.inviteCode),
        inviteString: buildInviteString(created.inviteCode, room.relayUrl),
        expiresAt: created.expiresAt,
      };
      activeInvite = invite;
      return invite;
    },

    async room_join({ codeOrInvite, relayUrl, displayName }) {
      const cfg = await settings.get();
      const parsed = parseCodeOrInvite(codeOrInvite, relayUrl || cfg.relayUrl);
      const client = new RelayClient(parsed.relayUrl);
      const redeemed = await client.redeemInvite(parsed.code);

      const stored: StoredRoomFile = {
        roomId: redeemed.roomId,
        roomSecret: redeemed.invitePayload,
        relayUrl: parsed.relayUrl,
        deviceId: generateDeviceId(),
      };
      await writeRoom(stored);
      await settings.experimental_set({ relayUrl: parsed.relayUrl, displayName });
      activeInvite = null;
      syncError = null;

      await syncFromRelay();
      publishUpdated(stored.roomId);

      return { roomId: stored.roomId, relayUrl: parsed.relayUrl };
    },

    async room_leave(input) {
      const room = await readRoom();
      if (room && input?.clearHistory) {
        db.prepare(`DELETE FROM messages WHERE room_id = ?`).run(room.roomId);
      }
      await deleteRoom();
      activeInvite = null;
      syncError = null;
      publishUpdated(null);
      return { left: true };
    },

    async profile_update({ displayName }) {
      await settings.experimental_set({ displayName });
      return { displayName };
    },

    async messages_send(input) {
      return sendDropMessage({
        kind: input.kind,
        text: input.text,
        attachment: input.attachment,
      });
    },

    async messages_mark_read() {
      const room = await readRoom();
      if (!room) return { unreadCount: 0 };
      db.prepare(
        `UPDATE messages SET read_at = ? WHERE room_id = ? AND is_mine = 0 AND read_at IS NULL`,
      ).run(Date.now(), room.roomId);
      publishUpdated(room.roomId);
      return { unreadCount: 0 };
    },

    async messages_sync_now() {
      const added = await syncFromRelay();
      return { added, lastSyncAt: lastSyncAt ?? Date.now() };
    },

    async threads_list_recent() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });

      type RawThreadRow = {
        id: string;
        title?: string | null;
        titleFallback?: string | null;
        projectId?: string | null;
        status?: string;
        updatedAt?: number | null;
        createdAt?: number | null;
        lastReadAt?: number | null;
      };

      const allRaw: RawThreadRow[] = [];
      const pageSize = 100;
      for (let offset = 0; offset < 400; offset += pageSize) {
        const page = await bb.sdk.threads.list({
          limit: pageSize,
          offset,
          archived: false,
        });
        const items = (
          Array.isArray(page) ? page : (page as { items?: unknown[] }).items ?? []
        ) as RawThreadRow[];
        allRaw.push(...items);
        if (items.length < pageSize) break;
      }

      const sortKey = (t: RawThreadRow): number =>
        Math.max(t.updatedAt ?? 0, t.lastReadAt ?? 0, t.createdAt ?? 0);

      allRaw.sort((a, b) => {
        if (a.status === "active" && b.status !== "active") return -1;
        if (b.status === "active" && a.status !== "active") return 1;
        return sortKey(b) - sortKey(a);
      });

      const mappedThreads: RecentThread[] = allRaw.slice(0, 10).map((raw) => ({
        id: raw.id,
        title: raw.title || raw.titleFallback || `Thread ${raw.id.slice(0, 8)}`,
        projectId: raw.projectId ?? null,
        status: raw.status ?? "idle",
      }));

      return {
        threads: mappedThreads,
        projects: projects.map((p) => ({ id: p.id, name: p.name })),
      };
    },

    async message_to_new_thread({ messageId, projectId, customPrompt }) {
      const room = await readRoom();
      if (!room) throw new Error("Комната не подключена.");
      const message = getMessageById(room.roomId, messageId);
      if (!message) throw new Error("Сообщение не найдено.");

      const targetProjectId = await resolveDefaultProjectId(projectId);
      const inputBlocks = await buildPromptBlocksForMessage(
        room,
        message,
        targetProjectId,
        customPrompt,
      );

      const titleBase =
        message.text.trim().slice(0, 48) ||
        message.attachment?.name ||
        `Drop от ${message.senderName}`;

      const spawned = await bb.sdk.threads.spawn({
        projectId: targetProjectId,
        environment: { type: "project-default" },
        input: inputBlocks,
        title: `Drop: ${titleBase}`,
      });

      return { threadId: spawned.id };
    },

    async message_to_existing_thread({ messageId, threadId, customPrompt }) {
      const room = await readRoom();
      if (!room) throw new Error("Комната не подключена.");
      const message = getMessageById(room.roomId, messageId);
      if (!message) throw new Error("Сообщение не найдено.");

      const thread = await bb.sdk.threads.get({ threadId });
      const targetProjectId = await resolveDefaultProjectId(thread.projectId ?? undefined);
      const inputBlocks = await buildPromptBlocksForMessage(
        room,
        message,
        targetProjectId,
        customPrompt,
      );

      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: inputBlocks,
      });

      return { threadId };
    },

    async message_save_to_disk({ messageId }) {
      const room = await readRoom();
      if (!room) throw new Error("Комната не подключена.");
      const message = getMessageById(room.roomId, messageId);
      if (!message?.attachment) throw new Error("У сообщения нет вложения.");

      const bytes = await ensureBlobBytes(room, message.attachment.blobId);
      const downloadsDir = join(homedir(), "Downloads");
      await mkdir(downloadsDir, { recursive: true });
      const safeName = sanitizeFilename(message.attachment.name);
      const targetPath = join(downloadsDir, `${Date.now()}_${safeName}`);
      await writeFile(targetPath, bytes);
      return { savedPath: targetPath };
    },
  });

  // Background relay poller
  bb.background.service("relay-sync", {
    async start(signal) {
      while (!signal.aborted) {
        const room = await readRoom();
        if (room) {
          await syncFromRelay(signal);
        }
        await sleepAbortable(POLL_INTERVAL_MS, signal);
      }
    },
  });

  // CLI: `bb bb-drop ...`
  const cliUsage = [
    "Usage:",
    "  bb bb-drop status [--json]",
    "  bb bb-drop list [--limit N] [--json]",
    "  bb bb-drop send <text> [--kind note|command|agent-reply] [--file <path>] [--json]",
  ].join("\n");

  bb.cli.register({
    name: "bb-drop",
    summary: "Send and receive encrypted drops (screenshots, commands, files) between BB IDEs",
    commands: [
      { name: "status", summary: "Show connection and unread status", usage: "bb bb-drop status [--json]" },
      { name: "list", summary: "List recent messages", usage: "bb bb-drop list [--limit 20] [--json]" },
      {
        name: "send",
        summary: "Send a text, command, or file to the paired BB IDE",
        usage: "bb bb-drop send <text> [--kind note|command|agent-reply] [--file <path>] [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const filtered = argv.filter((a) => a !== "--json");
      const [cmd, ...rest] = filtered;
      const reply = (data: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(data) : text,
      });

      if (!cmd || cmd === "help" || cmd === "--help") {
        return { exitCode: 0, stdout: cliUsage };
      }

      if (cmd === "status") {
        const room = await readRoom();
        const cfg = await settings.get();
        const unread = room ? getUnreadCount(room.roomId) : 0;
        const data = {
          configured: room !== null,
          relayUrl: room?.relayUrl ?? cfg.relayUrl,
          displayName: cfg.displayName,
          roomId: room?.roomId ?? null,
          unreadCount: unread,
          syncError,
        };
        return reply(
          data,
          room
            ? `Connected to room ${room.roomId} (${room.relayUrl}) · unread: ${unread}`
            : "Not connected. Open BB Drop in the sidebar to create or join a room.",
        );
      }

      if (cmd === "list") {
        const room = await readRoom();
        if (!room) return { exitCode: 1, stderr: "Not connected to a BB Drop room." };
        await syncFromRelay();
        const limitIdx = rest.indexOf("--limit");
        const limit =
          limitIdx >= 0 && rest[limitIdx + 1]
            ? Math.min(Math.max(Number(rest[limitIdx + 1]) || 20, 1), 100)
            : 20;
        const messages = listLocalMessages(room.roomId, limit);
        return reply(
          messages,
          messages.length === 0
            ? "No messages yet."
            : messages
                .map((m) => {
                  const tag = m.kind !== "note" ? ` [${m.kind}]` : "";
                  const att = m.attachment ? ` (attachment: ${m.attachment.name})` : "";
                  return `#${m.seq} ${m.senderName}${tag}: ${m.text}${att}`;
                })
                .join("\n"),
        );
      }

      if (cmd === "send") {
        let kind: MessageKind = "note";
        let filePath: string | null = null;
        const textParts: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
          const arg = rest[i]!;
          if (arg === "--kind" && rest[i + 1]) {
            const parsed = messageKindSchema.safeParse(rest[i + 1]);
            if (!parsed.success) return { exitCode: 1, stderr: "Invalid --kind value." };
            kind = parsed.data;
            i += 1;
          } else if (arg === "--file" && rest[i + 1]) {
            filePath = rest[i + 1]!;
            i += 1;
          } else {
            textParts.push(arg);
          }
        }

        let attachment: { name: string; mimeType: string; base64: string } | undefined;
        if (filePath) {
          const bytes = await readFile(filePath);
          const name = basename(filePath);
          const lower = name.toLowerCase();
          const mimeType = lower.endsWith(".png")
            ? "image/png"
            : lower.endsWith(".jpg") || lower.endsWith(".jpeg")
              ? "image/jpeg"
              : lower.endsWith(".webp")
                ? "image/webp"
                : lower.endsWith(".md")
                  ? "text/markdown"
                  : lower.endsWith(".pdf")
                    ? "application/pdf"
                    : "application/octet-stream";
          attachment = { name, mimeType, base64: bytes.toString("base64") };
        }

        const msg = await sendDropMessage({
          kind,
          text: textParts.join(" "),
          attachment,
        });
        return reply(msg, `Sent #${msg.seq} (${msg.id})`);
      }

      return { exitCode: 1, stderr: cliUsage };
    },
  });

  bb.onDispose(() => {
    bb.log.info("bb-drop disposed");
  });
}
