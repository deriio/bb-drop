import { deriveRoomToken, normalizeRelayUrl, sha256Hex } from "./crypto.js";

const CHUNK_BINARY_BYTES = 512 * 1024; // 512 KiB binary -> ~682 KiB base64 (safe under D1 limits)
const DEFAULT_TIMEOUT_MS = 20_000;

export interface RelayMessageRow {
  seq: number;
  id: string;
  senderId: string;
  ciphertext: string;
  iv: string;
  createdAt: number;
}

async function fetchJson<T>(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });

    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const msg =
        (parsed && typeof parsed.error === "string" && parsed.error) ||
        `Relay HTTP ${response.status}`;
      throw new Error(msg);
    }

    return parsed as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

export class RelayClient {
  private readonly baseUrl: string;

  constructor(relayUrl: string) {
    const clean = normalizeRelayUrl(relayUrl);
    if (!clean) throw new Error("Relay URL is required");
    this.baseUrl = clean;
  }

  async checkHealth(signal?: AbortSignal): Promise<{ ok: boolean; service?: string }> {
    return fetchJson(`${this.baseUrl}/health`, { method: "GET" }, signal);
  }

  async createRoom(args: {
    roomId: string;
    roomSecret: string;
  }, signal?: AbortSignal): Promise<{ inviteCode: string; expiresAt: number }> {
    const token = deriveRoomToken(args.roomSecret);
    const tokenHash = sha256Hex(token);
    return fetchJson(
      `${this.baseUrl}/v1/rooms`,
      {
        method: "POST",
        body: JSON.stringify({
          roomId: args.roomId,
          tokenHash,
          invitePayload: args.roomSecret,
        }),
      },
      signal,
    );
  }

  async createInvite(args: {
    roomId: string;
    roomSecret: string;
  }, signal?: AbortSignal): Promise<{ inviteCode: string; expiresAt: number }> {
    const token = deriveRoomToken(args.roomSecret);
    return fetchJson(
      `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/invite`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ invitePayload: args.roomSecret }),
      },
      signal,
    );
  }

  async redeemInvite(
    code: string,
    signal?: AbortSignal,
  ): Promise<{ roomId: string; invitePayload: string }> {
    return fetchJson(
      `${this.baseUrl}/v1/invites/redeem`,
      {
        method: "POST",
        body: JSON.stringify({ code }),
      },
      signal,
    );
  }

  async listMessages(args: {
    roomId: string;
    roomSecret: string;
    afterSeq: number;
    limit?: number;
  }, signal?: AbortSignal): Promise<{ messages: RelayMessageRow[]; latestSeq: number }> {
    const token = deriveRoomToken(args.roomSecret);
    const params = new URLSearchParams({
      afterSeq: String(args.afterSeq),
      limit: String(args.limit ?? 50),
    });
    return fetchJson(
      `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/messages?${params.toString()}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      },
      signal,
    );
  }

  async postMessage(args: {
    roomId: string;
    roomSecret: string;
    id: string;
    senderId: string;
    ciphertext: string;
    iv: string;
  }, signal?: AbortSignal): Promise<{ seq: number; id: string; createdAt: number }> {
    const token = deriveRoomToken(args.roomSecret);
    return fetchJson(
      `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          id: args.id,
          senderId: args.senderId,
          ciphertext: args.ciphertext,
          iv: args.iv,
        }),
      },
      signal,
    );
  }

  async uploadEncryptedBlob(args: {
    roomId: string;
    roomSecret: string;
    blobId: string;
    ciphertext: Buffer;
    iv: string;
  }, signal?: AbortSignal): Promise<void> {
    const token = deriveRoomToken(args.roomSecret);
    const chunkCount = Math.max(1, Math.ceil(args.ciphertext.byteLength / CHUNK_BINARY_BYTES));

    await fetchJson(
      `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/blobs/${encodeURIComponent(args.blobId)}/meta`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          iv: args.iv,
          sizeBytes: args.ciphertext.byteLength,
          chunkCount,
        }),
      },
      signal,
    );

    for (let i = 0; i < chunkCount; i += 1) {
      const start = i * CHUNK_BINARY_BYTES;
      const end = Math.min(start + CHUNK_BINARY_BYTES, args.ciphertext.byteLength);
      const chunkB64 = args.ciphertext.subarray(start, end).toString("base64");
      await fetchJson(
        `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/blobs/${encodeURIComponent(args.blobId)}/chunks/${i}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ data: chunkB64 }),
        },
        signal,
      );
    }
  }

  async downloadEncryptedBlob(args: {
    roomId: string;
    roomSecret: string;
    blobId: string;
  }, signal?: AbortSignal): Promise<{ ciphertext: Buffer; iv: string }> {
    const token = deriveRoomToken(args.roomSecret);
    const meta = await fetchJson<{ iv: string; chunkCount: number }>(
      `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/blobs/${encodeURIComponent(args.blobId)}/meta`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      },
      signal,
    );

    const parts: Buffer[] = [];
    for (let i = 0; i < meta.chunkCount; i += 1) {
      const chunk = await fetchJson<{ data: string }>(
        `${this.baseUrl}/v1/rooms/${encodeURIComponent(args.roomId)}/blobs/${encodeURIComponent(args.blobId)}/chunks/${i}`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
        },
        signal,
      );
      parts.push(Buffer.from(chunk.data, "base64"));
    }

    return {
      ciphertext: Buffer.concat(parts),
      iv: meta.iv,
    };
  }
}
