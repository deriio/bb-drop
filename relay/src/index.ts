export interface Env {
  DB: D1Database;
}

const INVITE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_CHUNK_BASE64_LEN = 800_000; // ~585 KiB binary per chunk
const MAX_CHUNKS_PER_BLOB = 45; // ~22.5 MiB max encrypted file (covers 20 MiB plaintext)

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errorJson(message: string, status = 400): Response {
  return json({ ok: false, error: message }, status);
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateSixDigitCode(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0]! % 1_000_000).padStart(6, "0");
}

function isValidId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{6,80}$/.test(value);
}

async function parseJsonBody<T>(request: Request, maxBytes = 1_000_000): Promise<T | null> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > maxBytes) return null;
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function authenticateRoom(
  request: Request,
  env: Env,
  roomId: string,
): Promise<boolean> {
  if (!isValidId(roomId)) return false;
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice("Bearer ".length).trim();
  if (!token) return false;

  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT token_hash FROM rooms WHERE id = ?",
  )
    .bind(roomId)
    .first<{ token_hash: string }>();

  return row !== null && row.token_hash === tokenHash;
}

async function createUniqueInvite(
  env: Env,
  roomId: string,
  payload: string,
): Promise<{ code: string; expiresAt: number }> {
  const now = Date.now();
  const expiresAt = now + INVITE_TTL_MS;
  await env.DB.prepare("DELETE FROM invites WHERE expires_at < ?")
    .bind(now)
    .run();

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = generateSixDigitCode();
    try {
      await env.DB.prepare(
        "INSERT INTO invites (code, room_id, payload, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(code, roomId, payload, expiresAt, now)
        .run();
      return { code, expiresAt };
    } catch {
      // Collision on 6-digit code; retry.
    }
  }
  throw new Error("Could not allocate invite code");
}

async function pruneOldData(env: Env): Promise<void> {
  const cutoff = Date.now() - RETENTION_MS;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE created_at < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM blob_chunks WHERE blob_id IN (SELECT id FROM blobs WHERE created_at < ?)").bind(cutoff),
    env.DB.prepare("DELETE FROM blobs WHERE created_at < ?").bind(cutoff),
  ]);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    if (method === "GET" && (path === "/" || path === "/health")) {
      return json({ ok: true, service: "bb-drop-relay", version: "0.1.0" });
    }

    // POST /v1/rooms — create a new room + initial 6-digit invite
    if (method === "POST" && path === "/v1/rooms") {
      const body = await parseJsonBody<{
        roomId?: string;
        tokenHash?: string;
        invitePayload?: string;
      }>(request, 32_768);
      if (
        !body ||
        typeof body.roomId !== "string" ||
        !isValidId(body.roomId) ||
        typeof body.tokenHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.tokenHash) ||
        typeof body.invitePayload !== "string" ||
        body.invitePayload.length < 16 ||
        body.invitePayload.length > 4096
      ) {
        return errorJson("Invalid room registration payload", 400);
      }

      const now = Date.now();
      try {
        await env.DB.prepare(
          "INSERT INTO rooms (id, token_hash, created_at) VALUES (?, ?, ?)",
        )
          .bind(body.roomId, body.tokenHash, now)
          .run();
      } catch {
        return errorJson("Room already exists", 409);
      }

      const invite = await createUniqueInvite(env, body.roomId, body.invitePayload);
      return json({
        ok: true,
        roomId: body.roomId,
        inviteCode: invite.code,
        expiresAt: invite.expiresAt,
      });
    }

    // POST /v1/invites/redeem — one-time 6-digit invite redemption
    if (method === "POST" && path === "/v1/invites/redeem") {
      const body = await parseJsonBody<{ code?: string }>(request, 4096);
      const rawCode = typeof body?.code === "string" ? body.code.replace(/\D/g, "") : "";
      if (rawCode.length !== 6) {
        return errorJson("Invite code must be 6 digits", 400);
      }

      const now = Date.now();
      const row = await env.DB.prepare(
        "SELECT code, room_id, payload, expires_at FROM invites WHERE code = ?",
      )
        .bind(rawCode)
        .first<{ code: string; room_id: string; payload: string; expires_at: number }>();

      if (!row) {
        return errorJson("Invite code not found or already used", 404);
      }

      // Consume immediately (one-time use)
      await env.DB.prepare("DELETE FROM invites WHERE code = ?").bind(rawCode).run();

      if (row.expires_at < now) {
        return errorJson("Invite code expired", 410);
      }

      return json({
        ok: true,
        roomId: row.room_id,
        invitePayload: row.payload,
      });
    }

    // Room-scoped routes: /v1/rooms/:roomId/...
    const roomMatch = /^\/v1\/rooms\/([^/]+)(\/.*)$/.exec(path);
    if (!roomMatch) {
      return errorJson("Not found", 404);
    }

    const roomId = decodeURIComponent(roomMatch[1]!);
    const subPath = roomMatch[2]!;

    const authorized = await authenticateRoom(request, env, roomId);
    if (!authorized) {
      return errorJson("Unauthorized", 401);
    }

    // POST /v1/rooms/:roomId/invite — mint a fresh 6-digit code
    if (method === "POST" && subPath === "/invite") {
      const body = await parseJsonBody<{ invitePayload?: string }>(request, 8192);
      if (
        !body ||
        typeof body.invitePayload !== "string" ||
        body.invitePayload.length < 16 ||
        body.invitePayload.length > 4096
      ) {
        return errorJson("Invalid invite payload", 400);
      }
      const invite = await createUniqueInvite(env, roomId, body.invitePayload);
      return json({
        ok: true,
        inviteCode: invite.code,
        expiresAt: invite.expiresAt,
      });
    }

    // GET /v1/rooms/:roomId/messages?afterSeq=0&limit=50
    if (method === "GET" && subPath === "/messages") {
      const afterSeqRaw = Number(url.searchParams.get("afterSeq") ?? "0");
      const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw >= 0 ? Math.floor(afterSeqRaw) : 0;
      const limitRaw = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(limitRaw)
        ? Math.min(Math.max(Math.floor(limitRaw), 1), 100)
        : 50;

      const { results } = await env.DB.prepare(
        "SELECT seq, id, sender_id, ciphertext, iv, created_at FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
        .bind(roomId, afterSeq, limit)
        .all<{
          seq: number;
          id: string;
          sender_id: string;
          ciphertext: string;
          iv: string;
          created_at: number;
        }>();

      const messages = (results ?? []).map((row) => ({
        seq: row.seq,
        id: row.id,
        senderId: row.sender_id,
        ciphertext: row.ciphertext,
        iv: row.iv,
        createdAt: row.created_at,
      }));
      const latestSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : afterSeq;
      return json({ ok: true, messages, latestSeq });
    }

    // POST /v1/rooms/:roomId/messages
    if (method === "POST" && subPath === "/messages") {
      const body = await parseJsonBody<{
        id?: string;
        senderId?: string;
        ciphertext?: string;
        iv?: string;
      }>(request, 512_000);

      if (
        !body ||
        typeof body.id !== "string" ||
        !isValidId(body.id) ||
        typeof body.senderId !== "string" ||
        !isValidId(body.senderId) ||
        typeof body.ciphertext !== "string" ||
        body.ciphertext.length === 0 ||
        typeof body.iv !== "string" ||
        body.iv.length === 0
      ) {
        return errorJson("Invalid message payload", 400);
      }

      const now = Date.now();
      const result = await env.DB.prepare(
        "INSERT INTO messages (id, room_id, sender_id, ciphertext, iv, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind(body.id, roomId, body.senderId, body.ciphertext, body.iv, now)
        .run();

      ctx.waitUntil(pruneOldData(env));

      return json({
        ok: true,
        seq: Number(result.meta.last_row_id),
        id: body.id,
        createdAt: now,
      });
    }

    // PUT /v1/rooms/:roomId/blobs/:blobId/meta
    const blobMetaMatch = /^\/blobs\/([^/]+)\/meta$/.exec(subPath);
    if (blobMetaMatch) {
      const blobId = decodeURIComponent(blobMetaMatch[1]!);
      if (!isValidId(blobId)) return errorJson("Invalid blob id", 400);

      if (method === "PUT") {
        const body = await parseJsonBody<{
          iv?: string;
          sizeBytes?: number;
          chunkCount?: number;
        }>(request, 8192);
        if (
          !body ||
          typeof body.iv !== "string" ||
          !body.iv ||
          typeof body.sizeBytes !== "number" ||
          body.sizeBytes <= 0 ||
          typeof body.chunkCount !== "number" ||
          body.chunkCount < 1 ||
          body.chunkCount > MAX_CHUNKS_PER_BLOB
        ) {
          return errorJson("Invalid blob metadata", 400);
        }

        await env.DB.prepare(
          "INSERT OR REPLACE INTO blobs (id, room_id, iv, size_bytes, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(blobId, roomId, body.iv, Math.floor(body.sizeBytes), Math.floor(body.chunkCount), Date.now())
          .run();
        return json({ ok: true, blobId });
      }

      if (method === "GET") {
        const row = await env.DB.prepare(
          "SELECT iv, size_bytes, chunk_count, created_at FROM blobs WHERE id = ? AND room_id = ?",
        )
          .bind(blobId, roomId)
          .first<{ iv: string; size_bytes: number; chunk_count: number; created_at: number }>();
        if (!row) return errorJson("Blob not found", 404);
        return json({
          ok: true,
          blobId,
          iv: row.iv,
          sizeBytes: row.size_bytes,
          chunkCount: row.chunk_count,
          createdAt: row.created_at,
        });
      }
    }

    // PUT/GET /v1/rooms/:roomId/blobs/:blobId/chunks/:index
    const blobChunkMatch = /^\/blobs\/([^/]+)\/chunks\/(\d+)$/.exec(subPath);
    if (blobChunkMatch) {
      const blobId = decodeURIComponent(blobChunkMatch[1]!);
      const chunkIndex = Number(blobChunkMatch[2]!);
      if (!isValidId(blobId) || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= MAX_CHUNKS_PER_BLOB) {
        return errorJson("Invalid blob chunk reference", 400);
      }

      if (method === "PUT") {
        const body = await parseJsonBody<{ data?: string }>(request, MAX_CHUNK_BASE64_LEN + 2048);
        if (!body || typeof body.data !== "string" || body.data.length === 0 || body.data.length > MAX_CHUNK_BASE64_LEN) {
          return errorJson("Invalid chunk data", 400);
        }
        await env.DB.prepare(
          "INSERT OR REPLACE INTO blob_chunks (blob_id, chunk_index, room_id, data) VALUES (?, ?, ?, ?)",
        )
          .bind(blobId, chunkIndex, roomId, body.data)
          .run();
        return json({ ok: true, blobId, chunkIndex });
      }

      if (method === "GET") {
        const row = await env.DB.prepare(
          "SELECT data FROM blob_chunks WHERE blob_id = ? AND chunk_index = ? AND room_id = ?",
        )
          .bind(blobId, chunkIndex, roomId)
          .first<{ data: string }>();
        if (!row) return errorJson("Blob chunk not found", 404);
        return json({ ok: true, blobId, chunkIndex, data: row.data });
      }
    }

    return errorJson("Not found", 404);
  },
};
