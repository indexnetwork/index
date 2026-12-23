import { createHash } from "node:crypto";

/** Fixed namespace, so ids from different hosts never collide with ours. */
const NAMESPACE = "6f1d8a52-3c7e-4b9a-9e2f-1a4c5d7b8e90";

/**
 * A UUID that is the same every time for the same key (v5-style: SHA-1 of a
 * namespace and the key, with the version and variant bits set). A step that
 * runs again after a restart writes the same ids, so Index drops the repeat.
 *
 * @param key - What the id stands for, e.g. a task and the turn it takes.
 * @returns A UUID derived from the key alone.
 */
export function uuidFromKey(key: string): string {
  const bytes = createHash("sha1").update(NAMESPACE).update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
