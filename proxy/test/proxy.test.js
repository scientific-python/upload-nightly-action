// Run with `npm test`. Tokens are signed with a key generated here and served
// as a fake JWKS, and anaconda.org is replaced by a recording stub, so nothing
// touches the network.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { handle } from "../src/index.js";
import { KeyCache } from "../src/oidc.js";

const ORG = "scientific-python-nightly-wheels";
const AUDIENCE = "scientific-python-nightly-wheels";
const NOW = 1_800_000_000;
const ENV = {
  ANACONDA_ORG: ORG,
  AUDIENCE,
  UPSTREAM: "https://api.anaconda.org",
  ANACONDA_TOKEN: "real-anaconda-token",
  DRY_RUN: "false",
};
const REGISTRY = {
  "test-package": { repository: "org/repo", repository_id: 1, repository_owner_id: 10 },
  "Other_Package": {
    repository: "org/other",
    repository_id: 2,
    repository_owner_id: 10,
    workflow: ".github/workflows/nightly.yml",
  },
};

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "key-1" };

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

async function sign(claims, { kid = "key-1", alg = "RS256", key = privateKey } = {}) {
  const header = b64url(JSON.stringify({ alg, kid, typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
}

function claims(overrides = {}) {
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: AUDIENCE,
    exp: NOW + 300,
    nbf: NOW - 10,
    iat: NOW - 10,
    repository: "org/repo",
    repository_id: "1",
    repository_owner_id: "10",
    workflow_ref: "org/repo/.github/workflows/ci.yml@refs/heads/main",
    event_name: "schedule",
    run_id: "77",
    ...overrides,
  };
}

let upstreamCalls;
let upstreamReplies;
let upstreamBodies;

async function call(method, path, { token, body, env = ENV } = {}) {
  const headers = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `token ${token}`;
  const request = new Request(`https://proxy.example${path}`, { method, headers, body });
  const keys = new KeyCache(async () => ({ keys: [jwk] }), () => NOW * 1000);
  const upstreamFetch = async (req) => {
    upstreamCalls.push({ method: req.method, url: req.url, authorization: req.headers.get("authorization") });
    upstreamBodies.push(await req.text());
    const reply = upstreamReplies[`${req.method} ${new URL(req.url).pathname}`] ?? {};
    return new Response(JSON.stringify(reply), { status: 200, headers: { "set-cookie": "a=b" } });
  };
  const response = await handle(request, env, { keys, registry: REGISTRY, upstreamFetch, now: NOW });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

beforeEach(() => {
  upstreamCalls = [];
  upstreamReplies = {};
  upstreamBodies = [];
});

describe("authentication", () => {
  it("answers anaconda-client's server check without a token", async () => {
    const { status } = await call("HEAD", "/");
    assert.equal(status, 200);
  });

  it("refuses a request without a token", async () => {
    const { status, body } = await call("GET", `/package/${ORG}/test-package`);
    assert.equal(status, 401);
    assert.match(body.error, /id-token: write/);
  });

  const bad = {
    "a non-JWT": async () => "anaconda-token",
    "a wrong audience": async () => sign(claims({ aud: "pypi" })),
    "a wrong issuer": async () => sign(claims({ iss: "https://evil.example" })),
    "an expired token": async () => sign(claims({ exp: NOW - 120 })),
    "a token not valid yet": async () => sign(claims({ nbf: NOW + 120 })),
    "an unknown key": async () => sign(claims(), { kid: "key-2" }),
    "the none algorithm": async () => (await sign(claims(), { alg: "none" })).replace(/\.[^.]*$/, "."),
    "a tampered payload": async () => {
      const [h, , s] = (await sign(claims())).split(".");
      return `${h}.${b64url(JSON.stringify(claims({ repository_id: "2" })))}.${s}`;
    },
  };
  for (const [what, make] of Object.entries(bad)) {
    it(`refuses ${what}`, async () => {
      const { status } = await call("GET", `/package/${ORG}/test-package`, { token: await make() });
      assert.equal(status, 401);
      assert.equal(upstreamCalls.length, 0);
    });
  }
});

describe("authorization", () => {
  it("forwards a registered repository's call with the real token", async () => {
    const token = await sign(claims());
    upstreamReplies[`POST /stage/${ORG}/test-package/1.0.dev0/test_package-1.0.dev0-py3-none-any.whl`] = { dist_id: "staged-id" };
    const { status, body, headers } = await call("POST", `/stage/${ORG}/test-package/1.0.dev0/test_package-1.0.dev0-py3-none-any.whl`, {
      token,
      body: '{"distribution_type": "pypi"}',
    });
    assert.equal(status, 200);
    assert.notEqual(body.dist_id, "staged-id");
    assert.match(body.dist_id, /^staged-id\./);
    assert.deepEqual(upstreamCalls, [
      {
        method: "POST",
        url: `https://api.anaconda.org/stage/${ORG}/test-package/1.0.dev0/test_package-1.0.dev0-py3-none-any.whl`,
        authorization: "token real-anaconda-token",
      },
    ]);
    assert.equal(headers.get("set-cookie"), null);
  });

  it("matches package names after normalization", async () => {
    const token = await sign(claims({ repository_id: "2", workflow_ref: "org/other/.github/workflows/nightly.yml@refs/heads/main" }));
    const { status } = await call("GET", `/package/${ORG}/other-package`, { token });
    assert.equal(status, 200);
  });

  it("refuses another repository's package", async () => {
    const token = await sign(claims());
    const { status, body } = await call("GET", `/package/${ORG}/other-package`, { token });
    assert.equal(status, 403);
    assert.match(body.error, /may upload test-package, not other-package/);
  });

  it("refuses a repository with the right name but another id", async () => {
    const token = await sign(claims({ repository_id: "99" }));
    const { status, body } = await call("GET", `/package/${ORG}/test-package`, { token });
    assert.equal(status, 403);
    assert.match(body.error, /not registered/);
  });

  it("refuses a workflow other than the registered one", async () => {
    const token = await sign(claims({ repository_id: "2", workflow_ref: "org/other/.github/workflows/ci.yml@refs/heads/main" }));
    const { status } = await call("GET", `/package/${ORG}/other-package`, { token });
    assert.equal(status, 403);
  });

  for (const event_name of ["pull_request", "pull_request_target", "workflow_run", "issue_comment", undefined]) {
    it(`refuses ${event_name} runs`, async () => {
      const token = await sign(claims({ event_name }));
      const { status } = await call("GET", `/package/${ORG}/test-package`, { token });
      assert.equal(status, 403);
      assert.equal(upstreamCalls.length, 0);
    });
  }

  const wheel = "test-package/1.0/test_package-1.0-py3-none-any.whl";
  for (const [path, sent, forwarded] of [
    ["package/ORG/test-package", { public: false, publish: true, public_attrs: { summary: "s" }, extra: 1 },
      { public: true, publish: false, public_attrs: { summary: "s" } }],
    ["release/ORG/test-package/1.0", { announce: "spam", description: "d" }, { announce: null, description: "d" }],
    [`stage/ORG/${wheel}`, { distribution_type: "pypi", channels: ["main"], extra: 1 },
      { distribution_type: "pypi", channels: ["main"] }],
  ]) {
    it(`forwards only known fields to ${path.split("/")[0]}, and no query`, async () => {
      const url = `/${path.replace("ORG", ORG)}`;
      upstreamReplies[`POST ${url}`] = { dist_id: "1" };
      const { status } = await call("POST", `${url}?a=b`, { token: await sign(claims()), body: JSON.stringify(sent) });
      assert.equal(status, 200);
      assert.equal(upstreamCalls[0].url, `https://api.anaconda.org${url}`);
      assert.deepEqual(JSON.parse(upstreamBodies[0]), forwarded);
    });
  }

  describe("commit", () => {
    const stage = async (path, overrides) => {
      upstreamReplies[`POST /stage/${ORG}/${path}`] = { dist_id: "1.x", post_url: "https://s3.example" };
      const { body } = await call("POST", `/stage/${ORG}/${path}`, {
        token: await sign(claims(overrides)),
        body: '{"distribution_type": "pypi"}',
      });
      assert.equal(body.post_url, "https://s3.example");
      upstreamCalls = [];
      upstreamBodies = [];
      return body.dist_id;
    };
    const commit = async (path, dist_id, overrides) =>
      call("POST", `/commit/${ORG}/${path}`, {
        token: await sign(claims(overrides)),
        body: JSON.stringify({ dist_id, extra: 1 }),
      });

    it("forwards the id anaconda.org issued, and nothing else", async () => {
      const { status } = await commit(wheel, await stage(wheel));
      assert.equal(status, 200);
      assert.deepEqual(JSON.parse(upstreamBodies[0]), { dist_id: "1.x" });
    });

    it("refuses an id that was not signed, or was tampered with", async () => {
      const signed = await stage(wheel);
      for (const id of ["1.x", signed.replace("1.x", "2.x"), `1.x.${"0".repeat(64)}`, ""]) {
        assert.equal((await commit(wheel, id)).status, 403, id);
      }
      assert.equal(upstreamCalls.length, 0);
    });

    it("refuses an id staged for another file, run, or repository", async () => {
      const signed = await stage(wheel);
      const otherFile = "test-package/1.0/test_package-1.0-cp314-cp314-win_amd64.whl";
      assert.equal((await commit(otherFile, signed)).status, 403);
      assert.equal((await commit(wheel, signed, { run_id: "78" })).status, 403);
      const other = {
        repository_id: "2",
        workflow_ref: "org/other/.github/workflows/nightly.yml@refs/heads/main",
      };
      const foreign = "Other_Package/1.0/other_package-1.0-py3-none-any.whl";
      assert.equal((await commit(foreign, signed, other)).status, 403);
      assert.equal(upstreamCalls.length, 0);
    });
  });

  for (const [body, expected] of [["not json", 400], ["[]", 400], ["null", 400], ['{"distribution_type": "conda"}', 403]]) {
    it(`refuses to stage with the body ${body}`, async () => {
      const { status } = await call("POST", `/stage/${ORG}/${wheel}`, { token: await sign(claims()), body });
      assert.equal(status, expected);
      assert.equal(upstreamCalls.length, 0);
    });
  }

  it("refuses another channel", async () => {
    const token = await sign(claims());
    const { status } = await call("GET", "/package/someone-else/test-package", { token });
    assert.equal(status, 403);
  });

  it("refuses a wheel of another package staged under one's own", async () => {
    const token = await sign(claims());
    const path = `/stage/${ORG}/test-package/1.0/other_package-1.0-py3-none-any.whl`;
    const { status } = await call("POST", path, { token, body: "{}" });
    assert.equal(status, 403);
  });

  it("refuses anything but a wheel", async () => {
    const token = await sign(claims());
    const { status } = await call("POST", `/stage/${ORG}/test-package/1.0/test-package-1.0.tar.gz`, { token, body: "{}" });
    assert.equal(status, 403);
  });

  for (const [method, path] of [
    ["GET", "/authentications"],
    ["PATCH", `/package/${ORG}/test-package`],
    ["DELETE", `/user/${ORG}`],
    ["POST", `/package/${ORG}/test-package/extra`],
  ]) {
    it(`does not forward ${method} ${path}`, async () => {
      const { status } = await call(method, path, { token: await sign(claims()) });
      assert.ok([404, 405].includes(status), `got ${status}`);
      assert.equal(upstreamCalls.length, 0);
    });
  }

  it("refuses to delete a release that still holds files", async () => {
    upstreamReplies[`GET /release/${ORG}/test-package/1.0`] = { distributions: [{}] };
    const { status } = await call("DELETE", `/release/${ORG}/test-package/1.0`, { token: await sign(claims()) });
    assert.equal(status, 409);
    assert.deepEqual(upstreamCalls.map((c) => c.method), ["GET"]);
  });

  it("deletes an empty release", async () => {
    upstreamReplies[`GET /release/${ORG}/test-package/1.0`] = { distributions: [] };
    const { status } = await call("DELETE", `/release/${ORG}/test-package/1.0`, { token: await sign(claims()) });
    assert.equal(status, 200);
    assert.deepEqual(upstreamCalls.map((c) => c.method), ["GET", "DELETE"]);
  });
});

describe("check endpoint and dry run", () => {
  it("reports what a repository may publish", async () => {
    const { status, body } = await call("GET", "/_check", { token: await sign(claims()) });
    assert.equal(status, 200);
    assert.deepEqual(body.packages, ["test-package"]);
  });

  it("checks a named package", async () => {
    const { status } = await call("GET", "/_check?package=other-package", { token: await sign(claims()) });
    assert.equal(status, 403);
  });

  it("authorizes but does not forward in dry run", async () => {
    const env = { ...ENV, DRY_RUN: "true", ANACONDA_TOKEN: undefined };
    const ok = await call("GET", `/package/${ORG}/test-package`, { token: await sign(claims()), env });
    assert.equal(ok.status, 503);
    assert.match(ok.body.error, /dry run/);
    const refused = await call("GET", `/package/${ORG}/other-package`, { token: await sign(claims()), env });
    assert.equal(refused.status, 403);
    assert.equal(upstreamCalls.length, 0);
  });
});

describe("packages.json", () => {
  it("has the ids of a repository for every package", async () => {
    const { default: registry } = await import("../packages.json", { with: { type: "json" } });
    const names = Object.keys(registry).map((name) => name.toLowerCase().replace(/[-_.]+/g, "-"));
    assert.equal(new Set(names).size, names.length, "a package is registered twice");
    for (const [name, entry] of Object.entries(registry)) {
      assert.match(entry.repository, /^[\w.-]+\/[\w.-]+$/, name);
      assert.ok(Number.isInteger(entry.repository_id), name);
      assert.ok(Number.isInteger(entry.repository_owner_id), name);
      if (entry.workflow !== undefined) assert.match(entry.workflow, /^\.github\/workflows\/[\w.-]+\.ya?ml$/, name);
    }
  });
});
