import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface RoomCredentials {
  roomId: string;
  roomSecret: string; // 32-byte base64url key used for AES-256-GCM + auth derivation
  deviceId: string;
}

export function generateRoomCredentials(): RoomCredentials {
  return {
    roomId: randomBytes(12).toString("hex"),
    roomSecret: randomBytes(32).toString("base64url"),
    deviceId: `dev_${randomBytes(8).toString("hex")}`,
  };
}

export function generateDeviceId(): string {
  return `dev_${randomBytes(8).toString("hex")}`;
}

export function deriveRoomToken(roomSecret: string): string {
  return createHash("sha256")
    .update(`bb-drop:auth-token:v1:${roomSecret}`)
    .digest("hex");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function deriveAesKey(roomSecret: string): Buffer {
  return createHash("sha256")
    .update(`bb-drop:aes-key:v1:${roomSecret}`)
    .digest();
}

export function encryptBytes(
  plaintext: Uint8Array,
  roomSecret: string,
): { ciphertext: Buffer; iv: string } {
  const key = deriveAesKey(roomSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: Buffer.concat([encrypted, authTag]),
    iv: iv.toString("base64url"),
  };
}

export function decryptBytes(
  ciphertextWithTag: Uint8Array,
  ivBase64Url: string,
  roomSecret: string,
): Buffer {
  if (ciphertextWithTag.byteLength < 16) {
    throw new Error("Ciphertext too short");
  }
  const key = deriveAesKey(roomSecret);
  const iv = Buffer.from(ivBase64Url, "base64url");
  const encrypted = ciphertextWithTag.subarray(0, ciphertextWithTag.byteLength - 16);
  const authTag = ciphertextWithTag.subarray(ciphertextWithTag.byteLength - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

export function encryptJson(
  value: unknown,
  roomSecret: string,
): { ciphertext: string; iv: string } {
  const raw = Buffer.from(JSON.stringify(value), "utf8");
  const { ciphertext, iv } = encryptBytes(raw, roomSecret);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv,
  };
}

export function decryptJson<T>(
  ciphertextBase64: string,
  ivBase64Url: string,
  roomSecret: string,
): T {
  const raw = decryptBytes(Buffer.from(ciphertextBase64, "base64"), ivBase64Url, roomSecret);
  return JSON.parse(raw.toString("utf8")) as T;
}

export function formatSixDigitCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length === 6) {
    return `${digits.slice(0, 3)}-${digits.slice(3)}`;
  }
  return code;
}

export function buildInviteString(code: string, relayUrl: string): string {
  const cleanUrl = normalizeRelayUrl(relayUrl);
  const digits = code.replace(/\D/g, "");
  return `bbdrop://${digits}@${cleanUrl}`;
}

export function normalizeRelayUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Relay URL must start with https:// or http://");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function parseCodeOrInvite(
  rawInput: string,
  fallbackRelayUrl?: string,
): { code: string; relayUrl: string } {
  const trimmed = rawInput.trim();
  const inviteMatch = /^bbdrop:\/\/(\d{3}-?\d{3})@(.+)$/i.exec(trimmed);
  if (inviteMatch) {
    const code = inviteMatch[1]!.replace(/\D/g, "");
    const relayUrl = normalizeRelayUrl(inviteMatch[2]!);
    return { code, relayUrl };
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length !== 6) {
    throw new Error("Введите 6-значный код (например 482-917) или строку приглашения bbdrop://...");
  }
  const relayUrl = normalizeRelayUrl(fallbackRelayUrl ?? "");
  if (!relayUrl) {
    throw new Error("Укажите Relay URL или вставьте полную строку приглашения bbdrop://...");
  }
  return { code: digits, relayUrl };
}
