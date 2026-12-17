// Verification of the OIDC tokens GitHub Actions issues to workflow runs.
//
// Written against WebCrypto alone, so that the Worker has no runtime
// dependencies and the same module runs unchanged under Node for the tests.

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_JWKS_URL = `${GITHUB_ISSUER}/.well-known/jwks`;

// Clock skew tolerated between GitHub, the runner, and Cloudflare.
const LEEWAY_SECONDS = 60;
// How long a fetched key set is trusted before it is fetched again.
const JWKS_TTL_MS = 60 * 60 * 1000;
// A token naming a key we do not hold makes us refetch, but no more often than
// this, so that garbage tokens cannot make us hammer GitHub.
const JWKS_MIN_REFETCH_MS = 5 * 60 * 1000;

export class TokenError extends Error {}

function b64urlDecode(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJson(part, what) {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(part)));
  } catch {
    throw new TokenError(`the token's ${what} is not valid base64url JSON`);
  }
}

// Caches GitHub's signing keys across requests handled by the same isolate.
export class KeyCache {
  constructor(fetchJwks = defaultFetchJwks, clock = Date.now) {
    this.fetchJwks = fetchJwks;
    this.clock = clock;
    this.keys = new Map();
    this.fetchedAt = -Infinity;
  }

  async get(kid) {
    const age = this.clock() - this.fetchedAt;
    if (age > JWKS_TTL_MS || (!this.keys.has(kid) && age > JWKS_MIN_REFETCH_MS)) {
      await this.refresh();
    }
    const key = this.keys.get(kid);
    if (!key) throw new TokenError(`the token was signed with unknown key ${kid}`);
    return key;
  }

  async refresh() {
    const jwks = await this.fetchJwks();
    const keys = new Map();
    for (const jwk of jwks.keys ?? []) {
      if (jwk.kty !== "RSA" || !jwk.kid) continue;
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    }
    this.keys = keys;
    this.fetchedAt = this.clock();
  }
}

async function defaultFetchJwks() {
  const response = await fetch(GITHUB_JWKS_URL, { cf: { cacheTtl: 3600 } });
  if (!response.ok) throw new Error(`fetching ${GITHUB_JWKS_URL} failed: ${response.status}`);
  return response.json();
}

// Returns the token's claims if it is a valid GitHub Actions token for
// `audience`, and throws TokenError otherwise.
export async function verifyGithubToken(token, { audience, keys, now = Date.now() / 1000 }) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("the token is not a JWT");
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeJson(headerPart, "header");
  // Pinning the algorithm rules out "none" and HMAC-with-the-public-key tricks.
  if (header.alg !== "RS256") throw new TokenError(`unexpected token algorithm ${header.alg}`);
  if (typeof header.kid !== "string") throw new TokenError("the token names no signing key");

  const key = await keys.get(header.kid);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlDecode(signaturePart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) throw new TokenError("the token's signature is invalid");

  const claims = decodeJson(payloadPart, "payload");
  if (claims.iss !== GITHUB_ISSUER) throw new TokenError(`unexpected issuer ${claims.iss}`);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) {
    throw new TokenError(`the token's audience is ${claims.aud}, expected ${audience}`);
  }
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY_SECONDS < now) {
    throw new TokenError("the token has expired");
  }
  if (typeof claims.nbf === "number" && claims.nbf - LEEWAY_SECONDS > now) {
    throw new TokenError("the token is not valid yet");
  }
  return claims;
}
