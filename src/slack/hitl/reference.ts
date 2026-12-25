import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Legacy controls carry the request id. Long ids use a distinct short key. */
export type RequestReference = { r: string } | { k: string };

const BUTTON_VALUE_LIMIT = 2_000;
const encoder = new TextEncoder();

export function requestReference(requestId: string): RequestReference {
  // The same reference is used by Answer, Back and private metadata. Allow
  // enough room for a page number in addition to the JSON-escaped request id.
  if (
    encoder.encode(JSON.stringify({ r: requestId, p: Number.MAX_SAFE_INTEGER }))
      .byteLength <= BUTTON_VALUE_LIMIT
  ) {
    return { r: requestId };
  }
  return { k: bytesToHex(sha256(encoder.encode(JSON.stringify(requestId)))) };
}
