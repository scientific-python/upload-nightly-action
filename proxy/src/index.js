// A Cloudflare Worker that lets GitHub Actions workflows upload nightly wheels
// to anaconda.org with their OIDC token in place of an anaconda.org token.
//
// anaconda-client is pointed at this Worker as its API server and passes the
// workflow's OIDC token where it would pass its own token. The Worker checks
// the token, checks that the repository is registered for the package in
// packages.json, and forwards the call with the channel's real token. The wheel
// itself never passes through here: the API hands anaconda-client a presigned
// S3 URL and the client uploads straight to it.

import registry from "../packages.json" with { type: "json" };
import { Refused, authorize, cleanBody, parseRoute } from "./authorize.js";
import { signDistId, verifyDistId } from "./distid.js";
import { KeyCache, TokenError, verifyGithubToken } from "./oidc.js";

// Kept at module scope so that it survives across requests in one isolate.
const keys = new KeyCache();

export default {
  fetch(request, env) {
    return handle(request, env, { keys, registry });
  },
};

const FORWARDED_REQUEST_HEADERS = ["accept", "content-type", "user-agent"];

export async function handle(request, env, { keys, registry, upstreamFetch = fetch, now }) {
  const url = new URL(request.url);
  try {
    // anaconda-client sends HEAD / before anything else to check the server is there.
    if (url.pathname === "/") {
      return json(request.method === "HEAD" ? null : { service: "upload-nightly-proxy" });
    }

    const claims = await authenticate(request, env, keys, now);

    // Lets a workflow ask whether it is registered, without touching anaconda.org.
    if (url.pathname === "/_check") {
      const pkg = url.searchParams.get("package") ?? undefined;
      const packages = authorize(claims, registry, { pkg });
      log("check", claims, request, url);
      return json({ repository: claims.repository, packages, dry_run: env.DRY_RUN === "true" });
    }

    const { route, params } = parseRoute(request.method, url.pathname, env.ANACONDA_ORG);
    authorize(claims, registry, params);
    // Only small JSON bodies come through here, so buffering them is cheap.
    const body = request.method === "POST" ? cleanBody(route, await request.text()) : undefined;
    log("forward", claims, request, url);

    if (env.DRY_RUN === "true") {
      return json(
        { error: `dry run: would have forwarded ${request.method} ${url.pathname} for ${claims.repository}` },
        503,
      );
    }

    const upstream = (path, init) =>
      upstreamFetch(
        new Request(`${env.UPSTREAM}${path}`, {
          ...init,
          headers: { ...init.headers, authorization: `token ${env.ANACONDA_TOKEN}` },
        }),
      );

    const upload = { secret: env.ANACONDA_TOKEN, claims, params };
    if (route.prefix === "commit") body.dist_id = await verifyDistId(body.dist_id, upload);

    // anaconda-client only deletes a package or release to clean up one it
    // created for an upload that then failed, so refuse to delete anything
    // that still holds files.
    if (request.method === "DELETE" && (route.prefix === "package" || route.prefix === "release")) {
      const current = await upstream(url.pathname, { method: "GET", headers: { accept: "application/json" } });
      if (current.ok) {
        const body = await current.json();
        const files = route.prefix === "package" ? body.files : body.distributions;
        if (files?.length) throw new Refused(409, `the proxy does not delete ${url.pathname}, it still holds files`);
      }
    }

    const headers = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    // The query string is dropped: anaconda-client sends none on these calls.
    const response = await upstream(url.pathname, {
      method: request.method,
      headers,
      body: body && JSON.stringify(body),
    });
    if (route.prefix === "stage" && response.ok) {
      const staged = await response.json();
      if (typeof staged.dist_id !== "string") throw new Error("anaconda.org staged a file without a dist_id");
      return json({ ...staged, dist_id: await signDistId(staged.dist_id, upload) });
    }
    const out = new Response(response.body, response);
    out.headers.delete("set-cookie");
    return out;
  } catch (error) {
    if (error instanceof Refused) return json({ error: error.message }, error.status);
    if (error instanceof TokenError) return json({ error: `invalid OIDC token: ${error.message}` }, 401);
    console.error(error);
    return json({ error: "the upload proxy failed, see its logs" }, 502);
  }
}

async function authenticate(request, env, keys, now) {
  // anaconda-client sends "token <value>"; accept "Bearer" too for curl users.
  const match = /^(?:token|bearer)\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) {
    throw new Refused(401, "no OIDC token: give the workflow `permissions: id-token: write`");
  }
  return verifyGithubToken(match[1], { audience: env.AUDIENCE, keys, now });
}

function log(action, claims, request, url) {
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
    }),
  );
}

function json(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
