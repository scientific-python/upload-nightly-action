// Ties the dist_id that anaconda.org's `stage` call returns to the upload it was
// issued for.
//
// `commit` names the staged file by that id alone, so with the channel's token
// behind it, a caller could otherwise commit an id staged for somebody else's
// package. The proxy keeps no state: in place of the id it hands the client a
// signed token holding it, which the client sends back as is on `commit`.

import { jwtVerify, SignJWT } from "jose";

import { Refused } from "./refused.js";

// The anaconda.org token doubles as the key, which saves managing a second
// secret. It is random, so signatures made with it do not help to guess it.
const key = (secret) => new TextEncoder().encode(secret);

// The workflow run and file an id was staged for.
const subject = ({ claims, params }) =>
  JSON.stringify([claims.repository_id, claims.run_id, params.owner, params.pkg, params.version, params.basename].map(String));

export function signDistId(dist_id, upload) {
  return new SignJWT({ dist_id }).setProtectedHeader({ alg: "HS256" }).setSubject(subject(upload)).sign(key(upload.secret));
}

// Returns the id anaconda.org issued, or throws Refused unless `signed` came from
// a `stage` call of the same workflow run for the same file.
export async function verifyDistId(signed, upload) {
  try {
    const options = { algorithms: ["HS256"], subject: subject(upload) };
    return (await jwtVerify(signed, key(upload.secret), options)).payload.dist_id;
  } catch {
    throw new Refused(403, "the dist_id was not staged by this run for this file");
  }
}
