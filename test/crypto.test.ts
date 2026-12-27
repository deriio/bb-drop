import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildInviteString,
  decryptBytes,
  decryptJson,
  deriveRoomToken,
  encryptBytes,
  encryptJson,
  formatSixDigitCode,
  generateRoomCredentials,
  parseCodeOrInvite,
} from "../lib/crypto.ts";

test("E2EE JSON round-trip and tamper detection", () => {
  const creds = generateRoomCredentials();
  const payload = {
    senderName: "Мама",
    kind: "command",
    text: "Поправь кнопку в хедере",
  };
  const encrypted = encryptJson(payload, creds.roomSecret);
  assert.notEqual(encrypted.ciphertext, JSON.stringify(payload));

  const decrypted = decryptJson<typeof payload>(
    encrypted.ciphertext,
    encrypted.iv,
    creds.roomSecret,
  );
  assert.deepEqual(decrypted, payload);

  // Wrong key must fail authentication tag
  const otherCreds = generateRoomCredentials();
  assert.throws(() =>
    decryptJson(encrypted.ciphertext, encrypted.iv, otherCreds.roomSecret),
  );
});

test("E2EE binary round-trip and tamper detection", () => {
  const creds = generateRoomCredentials();
  const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 99]);
  const { ciphertext, iv } = encryptBytes(original, creds.roomSecret);
  const restored = decryptBytes(ciphertext, iv, creds.roomSecret);
  assert.deepEqual(restored, original);

  // Flip one bit -> GCM must reject
  const tampered = Buffer.from(ciphertext);
  tampered[0] = tampered[0]! ^ 0xff;
  assert.throws(() => decryptBytes(tampered, iv, creds.roomSecret));
});

test("Invite string and 6-digit code parsing", () => {
  assert.equal(formatSixDigitCode("482917"), "482-917");
  const str = buildInviteString("482917", "https://bb-drop-relay.example.workers.dev/");
  assert.equal(str, "bbdrop://482917@https://bb-drop-relay.example.workers.dev");

  const parsedFull = parseCodeOrInvite(str);
  assert.deepEqual(parsedFull, {
    code: "482917",
    relayUrl: "https://bb-drop-relay.example.workers.dev",
  });

  const parsedShort = parseCodeOrInvite("482-917", "https://bb-drop-relay.example.workers.dev");
  assert.deepEqual(parsedShort, {
    code: "482917",
    relayUrl: "https://bb-drop-relay.example.workers.dev",
  });

  assert.throws(() => parseCodeOrInvite("12345", "https://example.com"));
  assert.throws(() => parseCodeOrInvite("482-917"));
});

test("Room token derivation is deterministic and distinct per secret", () => {
  const a = generateRoomCredentials();
  const b = generateRoomCredentials();
  assert.equal(deriveRoomToken(a.roomSecret), deriveRoomToken(a.roomSecret));
  assert.notEqual(deriveRoomToken(a.roomSecret), deriveRoomToken(b.roomSecret));
});
