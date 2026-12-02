import { randomBytes } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** 128 random bits as 26 lowercase RFC 4648 base32 characters; safe in an email local part. */
export function newReplyToken(): string {
  return encodeReplyToken(randomBytes(16));
}

/** Base32 (lowercase, unpadded) of 16 bytes. Exported so the synthetic seed can derive fixed tokens. */
export function encodeReplyToken(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error("a reply token encodes exactly 16 bytes");
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff; // at most 12 unread bits are ever pending
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
