// Offline envelope and digest shared by blinded benchmarks and historical result readers.
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

export function seal(data: unknown, k: Buffer, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = cipher.update(JSON.stringify(data));
  const bytes = Buffer.concat([encrypted, cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
}

export function open(vault: string, k: Buffer, context: string) {
  const bytes = Buffer.from(vault, "base64");
  const iv = bytes.subarray(0, 12);
  const cipher = createDecipheriv("aes-256-gcm", k, iv);
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const decrypted = cipher.update(bytes.subarray(28));
  const payload = Buffer.concat([decrypted, cipher.final()]);
  return JSON.parse(payload.toString());
}

export const fingerprint = (obj: unknown) =>
  createHash("sha256").update(JSON.stringify(obj)).digest("hex");
