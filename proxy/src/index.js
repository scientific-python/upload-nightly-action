// A Cloudflare Worker that lets GitHub Actions workflows upload nightly wheels
// to anaconda.org with their OIDC token in place of an anaconda.org token.
//
// anaconda-client is pointed at this Worker as its API server and passes the
// workflow's OIDC token where it would pass its own token. The Worker checks
// the token, checks that the repository is registered for the package in
// packages.json, and forwards the call with the channel's real token. The wheel
// itself never passes through here: the API hands anaconda-client a presigned
// S3 URL and the client uploads straight to it.

import { createRemoteJWKSet, errors, jwtVerify } from "jose";

import registry from "../packages.json" with { type: "json" };
import { authorize, cleanBody, parseRoute, upstreamPath } from "./authorize.js";
import { signDistId, verifyDistId } from "./distid.js";
import { Refused } from "./refused.js";

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

// GitHub's signing keys. Kept at module scope so that they are cached across
// requests in one isolate; jose fetches them again when they are ten minutes
// old or a token names an unknown key, the latter at most every 30 seconds.
const keys = createRemoteJWKSet(new URL(`${GITHUB_ISSUER}/.well-known/jwks`));

export default {
  fetch(request, env) {
    return handle(request, env, { keys, registry });
  },
};

const FORWARDED_REQUEST_HEADERS = ["accept", "user-agent"];

// Plenty for a package's metadata and description, which is all that is sent here.
const MAX_BODY_BYTES = 1024 * 1024;

export async function handle(request, env, { keys, registry, upstreamFetch = fetch, now }) {
  const url = new URL(request.url);
  // Anything but an explicit "false" is a dry run, so that a typo cannot go live.
  const dryRun = env.DRY_RUN !== "false";
  try {
    // anaconda-client sends HEAD / before anything else to check the server is there.
    if (url.pathname === "/") {
      return json(request.method === "HEAD" ? null : { service: "upload-nightly-proxy" });
    }

    const claims = await authenticate(request, env, keys, now);

    // Lets a workflow ask whether it is registered, without touching anaconda.org.
    if (url.pathname === "/_check") {
      const pkg = url.searchParams.get("package") ?? undefined;
      const packages = authorize(claims, registry, pkg);
      log("check", claims, request, url);
      return json({ repository: claims.repository, packages, dry_run: dryRun });
    }

    const { route, params } = parseRoute(request.method, url.pathname, env.ANACONDA_ORG);
    const allowed = authorize(claims, registry, params.pkg);
    if (params.pkg !== undefined) [params.pkg] = allowed;
    const path = upstreamPath(route, params);
    const body = request.method === "POST" ? cleanBody(route, params, await readText(request)) : undefined;
    // What a staged wheel holds and the labels it gets are in no later call.
    const staged = route.prefix === "stage" ? { sha256: body.sha256, labels: body.channels } : {};
    log(dryRun ? "dry-run" : "authorized", claims, request, url, staged);

    if (dryRun) {
      return json(
        { error: `dry run: would have forwarded ${request.method} ${url.pathname} for ${claims.repository}` },
        503,
      );
    }

    if (!env.ANACONDA_TOKEN) throw new Error("the ANACONDA_TOKEN secret is not set");
    const upstream = async (method, headers, body) => {
      const response = await upstreamFetch(
        new Request(`${env.UPSTREAM}${path}`, {
          method,
          headers: { ...headers, authorization: `token ${env.ANACONDA_TOKEN}` },
          body,
          // Following one would take the token to a path that was not checked.
          redirect: "manual",
        }),
      );
      if (response.status >= 300 && response.status < 400) throw new Error(`anaconda.org redirected ${path}`);
      return response;
    };

    const upload = { secret: env.ANACONDA_TOKEN, claims, params };
    if (route.prefix === "commit") body.dist_id = await verifyDistId(body.dist_id, upload);

    // anaconda-client only deletes a package or release to clean up one it
    // created for an upload that then failed, so refuse to delete anything
    // that still holds files.
    if (request.method === "DELETE" && (route.prefix === "package" || route.prefix === "release")) {
      const current = await upstream("GET", { accept: "application/json" });
      if (current.status === 404) throw new Refused(404, `${path} does not exist`);
      if (!current.ok) throw new Error(`looking up ${path} before deleting it failed: ${current.status}`);
      const existing = await current.json();
      const files = route.prefix === "package" ? existing.files : existing.distributions;
      if (!Array.isArray(files) || files.length > 0) {
        throw new Refused(409, `the proxy does not delete ${path}, it still holds files`);
      }
    }

    const headers = body === undefined ? {} : { "content-type": "application/json" };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    // The query string is dropped: anaconda-client sends none on these calls.
    const response = await upstream(request.method, headers, body && JSON.stringify(body));
    if (route.prefix === "stage" && response.ok) {
      const staged = await response.json();
      if (typeof staged.dist_id !== "string") throw new Error("anaconda.org staged a file without a dist_id");
      return json({ ...staged, dist_id: await signDistId(staged.dist_id, upload) });
    }
    if (route.prefix === "user" && response.ok) {
      // Asked for with the channel's token, so it may hold more than is public.
      const { login } = await response.json();
      return json({ login });
    }
    const out = new Response(response.body, response);
    out.headers.delete("set-cookie");
    return out;
  } catch (error) {
    if (error instanceof Refused) return json({ error: error.message }, error.status);
    if (error instanceof errors.JOSEError) return json({ error: `invalid OIDC token: ${error.message}` }, 401);
    console.error(error);
    return json({ error: "the upload proxy failed, see its logs" }, 502);
  }
}

async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new Refused(413, "the request body is too large");
    chunks.push(chunk);
  }
  return new Blob(chunks).text();
}

async function authenticate(request, env, keys, now) {
  // anaconda-client sends "token <value>"; accept "Bearer" too for curl users.
  const match = /^(?:token|bearer)\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) {
    throw new Refused(401, "no OIDC token: give the workflow `permissions: id-token: write`");
  }
  const { payload } = await jwtVerify(match[1], keys, {
    issuer: GITHUB_ISSUER,
    audience: env.ANACONDA_ORG,
    // Pinning the algorithm rules out "none" and HMAC-with-the-public-key tricks.
    algorithms: ["RS256"],
    requiredClaims: ["exp"],
    // Clock skew tolerated between GitHub, the runner, and Cloudflare, in seconds.
    clockTolerance: 60,
    currentDate: now,
  });
  return payload;
}

function log(action, claims, request, url, extra = {}) {
  // Picked up by Workers Logs: the audit trail for uploads that anaconda.org
  // will attribute to the proxy's own account.
  console.log(
    JSON.stringify({
      action,
      method: request.method,
      path: url.pathname,
      repository: claims.repository,
      repository_id: claims.repository_id,
      workflow_ref: claims.workflow_ref,
      event_name: claims.event_name,
      ref: claims.ref,
      sha: claims.sha,
      run_id: claims.run_id,
      run_attempt: claims.run_attempt,
      ...extra,
    }),
  );
}

function json(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
