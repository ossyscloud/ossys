// Sealing (ADR 0078's key, ADR 0106's sealing 2): what is kept in the user's storage that only this account may open,
// sealed with the account's key for suspended sessions. Kept apart, and small, so that the Wimp can seal Edit's recovery
// copies of untitled documents (bound to the role "recovery") without the Checkpoint module's code coming with it.

import { NOT_SEALED, SEALED_1_REFUSED } from "./checkpoint-api.ts";

export const SEALED_1 = "OSSYS-SEALED 1\n", SEALED = "OSSYS-SEALED 2\n";
const hex = (b: Uint8Array): string => { let s = ""; for (const x of b) s += x.toString(16).padStart(2, "0"); return s; };
/** A fresh id for a sealed part (32 hex digits). */
export const freshId = (): string => hex(crypto.getRandomValues(new Uint8Array(16)));

// SEALED ("OSSYS-SEALED 2\n"), the part's id (16 bytes: the keeping that wrote it, or a pack's own id), a 12-byte nonce
// (fresh for each write), then the bytes sealed with AES-256-GCM under the account's key, with SEALED, the label (the
// session's name and the part's; for a pack, the session's id and "pack") and the id as associated data: a file moved to
// another session's place or another part's name, one put back from another keeping where what names it says which
// keeping's it must be (ADR 0106), and a pack under another's id, are refused as surely as one changed or sealed under
// another key. A file sealed by OSSys 1.2.0 to 1.3.5, or by a development build before this one (SEALED_1: a nonce,
// the label alone bound), is refused since 1.5 (REFUSE_SEALED_1).

/**
 * Whether a part sealed as SEALED_1 is refused rather than read: the one place that refusal is switched on.
 *
 * On since 1.5 (the owner's decision of 26 Dec 2026). SEALED_1 binds the label alone, not the keeping, so a part of one
 * keeping of a session could be put back in place of another's. No released OSSys since 1.3.5 wrote it: 1.4.0 seals
 * every part as SEALED (Edit's recovery copies always were), so such a part is only a 1.2 or 1.3 session's `processes`
 * (its `files` were kept unsealed, and are refused as such since 1.4). Those were never thawed by another version anyway
 * (the Filer resumes a session frozen by another OSSys as files and windows only, its programs started again), so
 * refusing them loses nothing that could still be resumed. Where one is met: a resume names nothing by it (`expected` in
 * wimp.ts reads it as naming no parts, as one kept unsealed), a rename moves it as it is, and anything else that opens
 * one is refused with SEALED_1_REFUSED wherever one sealed under another key would be (every part is opened here).
 */
export const REFUSE_SEALED_1 = true;
export { SEALED_1_REFUSED };

const encode = (t: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(t);
const importKey = (key: Uint8Array) => crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt", "decrypt"]);

/** `bytes` sealed under `key`, bound to `label` and `id` (32 hex digits). */
export async function seal(bytes: Uint8Array, key: Uint8Array, label: string, id: string): Promise<Uint8Array> {
  if (key.length !== 32) throw new Error("the key is not 256 bits");
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("a sealed part's id is 128 bits");
  const head = encode(SEALED), ident = Uint8Array.from(id.match(/../g)!, (h) => parseInt(h, 16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const shut = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(`${SEALED}${label}\n${id}`) }, await importKey(key), bytes as Uint8Array<ArrayBuffer>));
  const out = new Uint8Array(head.length + 16 + 12 + shut.length);
  out.set(head);
  out.set(ident, head.length);
  out.set(iv, head.length + 16);
  out.set(shut, head.length + 28);
  return out;
}

/** A sealed file opened: its bytes and its id (null for one of SEALED_1). Throws NOT_SEALED for one not sealed at all. */
export async function unseal(all: Uint8Array, key: Uint8Array, label: string): Promise<{ bytes: Uint8Array; id: string | null }> {
  const mark = new TextDecoder().decode(all.subarray(0, SEALED.length));
  if (mark !== SEALED && mark !== SEALED_1) throw new Error(NOT_SEALED);
  if (mark === SEALED_1 && REFUSE_SEALED_1) throw new Error(SEALED_1_REFUSED);
  const id = mark === SEALED ? hex(all.subarray(SEALED.length, SEALED.length + 16)) : null;
  const at = SEALED.length + (id ? 16 : 0);
  const data = id ? encode(`${SEALED}${label}\n${id}`) : encode(label);
  try {
    const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(at, at + 12), additionalData: data }, await importKey(key), all.subarray(at + 12) as Uint8Array<ArrayBuffer>));
    return { bytes, id };
  } catch {
    throw new Error("it could not be opened with this account's key");
  }
}
