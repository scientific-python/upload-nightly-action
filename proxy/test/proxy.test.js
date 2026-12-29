// Run with `npm test`. Tokens are signed with a key generated here and checked
// against a local key set, and anaconda.org is replaced by a recording stub, so
// nothing touches the network.

import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

import { normalize } from "../src/authorize.js";
import { handle } from "../src/index.js";

const ORG = "scientific-python-nightly-wheels";
const NOW = 1_800_000_000;
const ENV = {
  ANACONDA_ORG: ORG,
  UPSTREAM: "https://api.anaconda.org",
  ANACONDA_TOKEN: "real-anaconda-token",
  DRY_RUN: "false",
};
const workflow = ".github/workflows/ci.yml";
const REGISTRY = {
  "test-package": { repository: "org/repo", repository_id: 1, repository_owner_id: 10, workflow },
  "Other_Package": {
    repository: "org/other",
    repository_id: 2,
    repository_owner_id: 10,
    workflow: ".github/workflows/nightly.yml",
  },
  "guarded": { repository: "org/guarded", repository_id: 3, repository_owner_id: 10, workflow, environment: "nightly" },
  "branchy": {
    repository: "org/branchy",
    repository_id: 4,
    repository_owner_id: 10,
    workflow,
    branches: ["master|develop", "v[0-9]+\\.x", "release/.*"],
  },
};

const { privateKey, publicKey } = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "key-1" }] });
const handleOptions = { keys, registry: REGISTRY, now: new Date(NOW * 1000) };

const b64url = (text) => Buffer.from(text).toString("base64url");

const sign = (claims, { kid = "key-1" } = {}) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid }).sign(privateKey);

function claims(overrides = {}) {
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: ORG,
    exp: NOW + 300,
    nbf: NOW - 10,
    iat: NOW - 10,
    repository: "org/repo",
    repository_id: "1",
    repository_owner_id: "10",
    workflow_ref: "org/repo/.github/workflows/ci.yml@refs/heads/main",
    ref: "refs/heads/main",
    event_name: "schedule",
    run_id: "77",
    ...overrides,
  };
}

let upstreamCalls;
let upstreamReplies;
let upstreamBodies;
let upstreamTypes;

async function call(method, path, { token, body, env = ENV, type = "application/json" } = {}) {
  const headers = { "content-type": type };
  if (token !== undefined) headers.authorization = `token ${token}`;
  const request = new Request(`https://proxy.example${path}`, { method, headers, body });
  const upstreamFetch = async (req) => {
    upstreamCalls.push({ method: req.method, url: req.url, authorization: req.headers.get("authorization") });
    upstreamBodies.push(await req.text());
    // Node's fetch is not involved here, so check what it would be asked to do
    assert.equal(req.redirect, "manual");
    upstreamTypes.push(req.headers.get("content-type"));
    const reply = upstreamReplies[`${req.method} ${new URL(req.url).pathname}`] ?? {};
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify(reply), { status: 200, headers: { "set-cookie": "a=b" } });
  };
  const response = await handle(request, env, { ...handleOptions, upstreamFetch });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

beforeEach(() => {
  upstreamCalls = [];
  upstreamReplies = {};
  upstreamBodies = [];
  upstreamTypes = [];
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
    "a token without an expiry": async () => sign(claims({ exp: undefined })),
    "the none algorithm": async () => `${b64url('{"alg":"none","kid":"key-1"}')}.${(await sign(claims())).split(".")[1]}.`,
    "a null header": async () => `${b64url("null")}.e30.AAAA`,
    "a signature that is not base64": async () => (await sign(claims())).replace(/\.[^.]*$/, ".%%%"),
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
    assert.deepEqual(upstreamCalls, [
      {
        method: "POST",
        url: `https://api.anaconda.org/stage/${ORG}/test-package/1.0.dev0/test_package-1.0.dev0-py3-none-any.whl`,
        authorization: "token real-anaconda-token",
      },
    ]);
    assert.equal(headers.get("set-cookie"), null);
  });

  it("accepts a Bearer token", async () => {
    const request = new Request("https://proxy.example/_check", { headers: { authorization: `Bearer ${await sign(claims())}` } });
    assert.equal((await handle(request, ENV, handleOptions)).status, 200);
  });

  it("reveals only the login of the channel's account", async () => {
    upstreamReplies[`GET /user/${ORG}`] = { login: ORG, email: "private@example.org" };
    const { status, body } = await call("GET", `/user/${ORG}`, { token: await sign(claims()) });
    assert.equal(status, 200);
    assert.deepEqual(body, { login: ORG });
  });

  it("forwards the calls that replace a wheel", async () => {
    const path = `/dist/${ORG}/test-package/1.0.dev0+git1/test_package-1.0.dev0%2Bgit1-py3-none-any.whl`;
    for (const method of ["GET", "DELETE"]) {
      assert.equal((await call(method, path, { token: await sign(claims()) })).status, 200);
    }
    assert.deepEqual(upstreamCalls.map((c) => c.method), ["GET", "DELETE"]);
  });

  it("forwards the registry's spelling of a package, whatever the caller's", async () => {
    const token = await sign(claims({ repository_id: "2", repository: "org/other", workflow_ref: "org/other/.github/workflows/nightly.yml@refs/heads/main" }));
    const { status } = await call("GET", `/package/${ORG}/other--PACKAGE`, { token });
    assert.equal(status, 200);
    assert.equal(upstreamCalls[0].url, `https://api.anaconda.org/package/${ORG}/Other_Package`);
  });

  for (const version of ["..%252F..%252Fother%252F1.0", "..%5C..%5Cother", "%2e%2e%252Fother", "1%3Fx", "1%00", "1%20", "...", "%E2%84%AA"]) {
    it(`refuses the version ${version}`, async () => {
      const { status } = await call("DELETE", `/release/${ORG}/test-package/${version}`, { token: await sign(claims()) });
      assert.equal(status, 400);
      assert.equal(upstreamCalls.length, 0);
    });
  }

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

  it("refuses a repository that changed owners", async () => {
    const token = await sign(claims({ repository_owner_id: "99" }));
    assert.equal((await call("GET", `/package/${ORG}/test-package`, { token })).status, 403);
  });

  it("holds an entry to its environment", async () => {
    for (const [environment, expected] of [["nightly", 200], ["other", 403], [undefined, 403]]) {
      const token = await sign(claims({ repository_id: "3", repository: "org/guarded", workflow_ref: `org/guarded/${workflow}@refs/heads/main`, environment }));
      assert.equal((await call("GET", `/package/${ORG}/guarded`, { token })).status, expected);
    }
  });

  const onRef = (repository, repository_id, ref) =>
    sign(claims({ repository, repository_id, ref, workflow_ref: `${repository}/${workflow}@${ref}` }));

  for (const [ref, expected] of [
    ["refs/heads/main", 200],
    ["refs/heads/main2", 403],
    ["refs/heads/not-main", 403],
    ["refs/heads/feature/main", 403],
    ["refs/heads/Main", 403],
    ["refs/tags/main", 403],
    ["refs/pull/1/merge", 403],
    ["main", 403],
    [undefined, 403],
  ]) {
    it(`by default ${expected === 200 ? "accepts" : "refuses"} ${ref}`, async () => {
      const { status } = await call("GET", `/package/${ORG}/test-package`, { token: await onRef("org/repo", "1", ref) });
      assert.equal(status, expected);
      assert.equal(upstreamCalls.length, expected === 200 ? 1 : 0);
    });
  }

  for (const [branch, expected] of [
    ["master", 200],
    ["develop", 200],
    ["v12.x", 200],
    ["release/1.0", 200],
    // main is only the default, not always allowed
    ["main", 403],
    // Each alternative of a|b is anchored at both ends
    ["master-fork", 403],
    ["my-develop", 403],
    ["v12.x-test", 403],
    ["v12-x", 403],
  ]) {
    it(`${expected === 200 ? "accepts" : "refuses"} ${branch} where an entry lists patterns`, async () => {
      const token = await onRef("org/branchy", "4", `refs/heads/${branch}`);
      assert.equal((await call("GET", `/package/${ORG}/branchy`, { token })).status, expected);
    });
  }

  it("says which branches may upload", async () => {
    const { body } = await call("GET", "/_check", { token: await onRef("org/repo", "1", "refs/heads/dev") });
    assert.equal(body.error, "org/repo may only upload from branches matching main, not from refs/heads/dev");
  });

  it("refuses a workflow from another ref than the run's", async () => {
    const token = await sign(claims({ workflow_ref: `org/repo/${workflow}@refs/heads/dev` }));
    assert.equal((await call("GET", `/package/${ORG}/test-package`, { token })).status, 403);
  });

  it("refuses a workflow whose name only starts like the registered one", async () => {
    const workflow_ref = "org/other/.github/workflows/nightly.yml@x.yml@refs/heads/main";
    const token = await sign(claims({ repository_id: "2", repository: "org/other", workflow_ref }));
    assert.equal((await call("GET", `/package/${ORG}/other-package`, { token })).status, 403);
  });

  it("refuses a workflow other than the registered one", async () => {
    const token = await sign(claims({ repository_id: "2", repository: "org/other", workflow_ref: "org/other/.github/workflows/ci.yml@refs/heads/main" }));
    const { status } = await call("GET", `/package/${ORG}/other-package`, { token });
    assert.equal(status, 403);
  });

  for (const event_name of ["pull_request", "pull_request_target", "workflow_run", "issue_comment", "release", undefined]) {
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
    ["release/ORG/test-package/1.0", { announce: "spam", description: "d", version: "2.0", package: "other" },
      { announce: null, description: "d", version: "1.0" }],
    [`stage/ORG/${wheel}`, { distribution_type: "pypi", channels: ["main"], extra: 1 },
      { distribution_type: "pypi", channels: ["main"] }],
  ]) {
    it(`forwards only known fields to ${path.split("/")[0]}, and no query`, async () => {
      const url = `/${path.replace("ORG", ORG)}`;
      upstreamReplies[`POST ${url}`] = { dist_id: "1" };
      const { status } = await call("POST", `${url}?a=b`, { token: await sign(claims()), body: JSON.stringify(sent), type: "text/plain" });
      assert.equal(status, 200);
      assert.equal(upstreamTypes[0], "application/json");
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
      const [header, , signature] = signed.split(".");
      const forged = `${header}.${b64url('{"dist_id":"2.x"}')}.${signature}`;
      for (const id of ["1.x", forged, signed.slice(0, -2), ""]) {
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
        repository: "org/other",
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

  it("refuses a body that is too large", async () => {
    const body = JSON.stringify({ distribution_type: "pypi", description: "x".repeat(1024 * 1024) });
    const { status } = await call("POST", `/stage/${ORG}/${wheel}`, { token: await sign(claims()), body });
    assert.equal(status, 413);
  });

  it("does not follow or pass on a redirect", async () => {
    upstreamReplies[`GET /package/${ORG}/test-package`] = new Response(null, { status: 302, headers: { location: "/elsewhere" } });
    const { status, headers } = await call("GET", `/package/${ORG}/test-package`, { token: await sign(claims()) });
    assert.equal(status, 502);
    assert.equal(headers.get("location"), null);
    assert.equal(upstreamCalls.length, 1);
  });

  for (const [what, reply, expected] of [
    ["that still holds files", { files: [{}] }, 409],
    ["whose files are not listed", {}, 409],
    ["that does not exist", new Response("{}", { status: 404 }), 404],
    ["that cannot be looked up", new Response("{}", { status: 500 }), 502],
  ]) {
    it(`refuses to delete a package ${what}`, async () => {
      upstreamReplies[`GET /package/${ORG}/test-package`] = reply;
      const { status } = await call("DELETE", `/package/${ORG}/test-package`, { token: await sign(claims()) });
      assert.equal(status, expected);
      assert.deepEqual(upstreamCalls.map((c) => c.method), ["GET"]);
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

describe("audit log", () => {
  it("records who staged which wheel under which labels", async () => {
    const log = mock.method(console, "log", () => {});
    const body = JSON.stringify({ distribution_type: "pypi", sha256: "abc", channels: ["main"] });
    upstreamReplies[`POST /stage/${ORG}/test-package/1.0/test_package-1.0-py3-none-any.whl`] = { dist_id: "1" };
    await call("POST", `/stage/${ORG}/test-package/1.0/test_package-1.0-py3-none-any.whl`, { token: await sign(claims()), body });
    const entry = JSON.parse(log.mock.calls[0].arguments[0]);
    log.mock.restore();
    assert.deepEqual(
      { ...entry, path: undefined },
      { action: "authorized", method: "POST", path: undefined, repository: "org/repo", repository_id: "1",
        workflow_ref: "org/repo/.github/workflows/ci.yml@refs/heads/main", ref: "refs/heads/main", event_name: "schedule", run_id: "77",
        sha256: "abc", labels: ["main"] },
    );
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

describe("going live", () => {
  for (const DRY_RUN of ["True", "1", "", undefined]) {
    it(`takes more than DRY_RUN = ${JSON.stringify(DRY_RUN)}`, async () => {
      const { status } = await call("GET", `/user/${ORG}`, { token: await sign(claims()), env: { ...ENV, DRY_RUN } });
      assert.equal(status, 503);
      assert.equal(upstreamCalls.length, 0);
    });
  }

  it("takes a token", async () => {
    const env = { ...ENV, ANACONDA_TOKEN: undefined };
    assert.equal((await call("GET", `/user/${ORG}`, { token: await sign(claims()), env })).status, 502);
    assert.equal(upstreamCalls.length, 0);
  });
});

describe("packages.json", () => {
  it("has the ids of a repository and a workflow for every package", async () => {
    const { default: registry } = await import("../packages.json", { with: { type: "json" } });
    const names = Object.keys(registry).map(normalize);
    assert.equal(new Set(names).size, names.length, "a package is registered twice");
    const known = ["repository", "repository_id", "repository_owner_id", "workflow", "environment", "branches"];
    for (const [name, entry] of Object.entries(registry)) {
      // A misspelled restriction would otherwise be no restriction at all
      for (const key of Object.keys(entry)) assert.ok(known.includes(key), `${name} has an unknown key ${key}`);
      assert.match(entry.repository, /^[\w.-]+\/[\w.-]+$/, name);
      assert.ok(Number.isInteger(entry.repository_id), name);
      assert.ok(Number.isInteger(entry.repository_owner_id), name);
      assert.match(entry.workflow, /^\.github\/workflows\/[\w.-]+\.ya?ml$/, name);
      if (entry.branches !== undefined) {
        assert.ok(Array.isArray(entry.branches) && entry.branches.length > 0, `${name}: branches must be a list`);
        for (const pattern of entry.branches) {
          assert.ok(typeof pattern === "string" && pattern !== "", `${name}: a branch pattern must be a string`);
          assert.doesNotThrow(() => new RegExp(`^(?:${pattern})$`), `${name}: ${pattern}`);
          assert.doesNotMatch(pattern, /^\^|^refs\/|\$$/, `${name}: ${pattern} must be a bare branch name or pattern`);
        }
      }
    }
  });
});
