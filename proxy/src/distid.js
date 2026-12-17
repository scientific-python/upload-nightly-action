// Ties the dist_id that anaconda.org's `stage` call returns to the upload it was
// issued for.
//
// `commit` names the staged file by that id alone, so with the channel's token
// behind it, a caller could otherwise commit an id staged for somebody else's
// package. The proxy keeps no state: it hands the client the id with a signature
// appended, which the client sends back as is, and checks it on `commit`.

import { Refused } from "./authorize.js";

const encoder = new TextEncoder();

// The anaconda.org token doubles as the key, which saves managing a second
// secret. It is random, so signatures made with it do not help to guess it.
function importKey(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function message(distId, claims, params) {
  const { owner, pkg, version, basename } = params;
  const context = [String(claims.repository_id), String(claims.run_id), owner, pkg, version, basename];
  return encoder.encode(JSON.stringify(["upload-nightly-proxy dist_id", distId, ...context]));
}

export async function signDistId(distId, { secret, claims, params }) {
  const signature = await crypto.subtle.sign("HMAC", await importKey(secret), message(distId, claims, params));
  const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${distId}.${hex}`;
}

// Returns the id anaconda.org issued, or throws Refused unless `signed` came from
// a `stage` call of the same workflow run for the same file.
export async function verifyDistId(signed, { secret, claims, params }) {
  const match = /^(.+)\.([0-9a-f]{64})$/.exec(signed);
  if (match) {
    const [, distId, hex] = match;
    const signature = Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
    const key = await importKey(secret);
    if (await crypto.subtle.verify("HMAC", key, signature, message(distId, claims, params))) return distId;
  }
  throw new Refused(403, "the dist_id was not staged by this run for this file");
}
