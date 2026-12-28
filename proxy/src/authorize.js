// Which anaconda.org API calls the proxy forwards, and for whom.

import { Refused } from "./refused.js";

// Events that only people with write access to a repository can trigger. Others,
// such as pull_request_target, workflow_run, or issue_comment, run with the
// repository's identity at an outsider's request, so a token from one of them
// proves little about who wrote the code that is asking to upload. Release runs
// are on a tag, never on a branch, so branchAllowed would refuse them anyway.
const ALLOWED_EVENTS = new Set(["schedule", "workflow_dispatch", "push"]);

// The branches that may upload when an entry does not say. A token does not name
// its repository's default branch, so an entry has to when it is another one.
const DEFAULT_BRANCHES = ["main"];

// PEP 503 name normalization, which also matches how wheel filenames escape
// the distribution name.
export function normalize(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

// The anaconda.org API calls `anaconda upload --force --user <org>` makes for a
// wheel, as of anaconda-client 1.14. Anything else is refused.
//   - path segment names; `pkg` must be a package the caller may publish
//   - methods allowed on it
const ROUTES = [
  { prefix: "user", segments: ["owner"], methods: ["GET"] },
  { prefix: "package", segments: ["owner", "pkg"], methods: ["GET", "POST", "DELETE"] },
  { prefix: "release", segments: ["owner", "pkg", "version"], methods: ["GET", "POST", "DELETE"] },
  { prefix: "dist", segments: ["owner", "pkg", "version", "basename"], methods: ["GET", "DELETE"] },
  { prefix: "stage", segments: ["owner", "pkg", "version", "basename"], methods: ["POST"] },
  { prefix: "commit", segments: ["owner", "pkg", "version", "basename"], methods: ["POST"] },
];

// All that names, versions, and wheel filenames are made of. Anything else, such
// as a doubly encoded slash, could mean one path here and another to anaconda.org.
const SEGMENT = /^[A-Za-z0-9._+!-]+$/;

// Parses an API path such as /stage/<org>/<pkg>/<version>/<file>.whl into its
// route and named segments, or throws Refused.
export function parseRoute(method, pathname, org) {
  const [, prefix, ...rest] = pathname.split("/");
  const route = ROUTES.find((r) => r.prefix === prefix && r.segments.length === rest.length);
  if (!route) throw new Refused(404, `the proxy does not forward ${pathname}`);
  if (!route.methods.includes(method)) {
    throw new Refused(405, `the proxy does not forward ${method} ${pathname}`);
  }

  let params;
  try {
    params = Object.fromEntries(route.segments.map((name, i) => [name, decodeURIComponent(rest[i])]));
  } catch {
    throw new Refused(400, `malformed path ${pathname}`);
  }
  if (Object.values(params).some((value) => !SEGMENT.test(value) || /^\.+$/.test(value))) {
    throw new Refused(400, `malformed path ${pathname}`);
  }
  if (params.owner !== org) throw new Refused(403, `the proxy only uploads to ${org}`);
  if (params.basename !== undefined) {
    if (!params.basename.endsWith(".whl")) throw new Refused(403, "the proxy only uploads wheels");
    const distribution = params.basename.split("-")[0];
    if (normalize(distribution) !== normalize(params.pkg)) {
      throw new Refused(403, `${params.basename} is not a wheel of ${params.pkg}`);
    }
  }
  return { route, params };
}

// The path to ask anaconda.org for, built from the segments that were checked
// rather than from the caller's own spelling of them.
export function upstreamPath(route, params) {
  return ["", route.prefix, ...route.segments.map((name) => encodeURIComponent(params[name]))].join("/");
}

function entryMatches(entry, claims) {
  // Compare the numeric ids rather than names: a name can be freed by a rename
  // or deletion and claimed by somebody else, an id cannot.
  if (String(entry.repository_id) !== String(claims.repository_id)) return false;
  if (String(entry.repository_owner_id) !== String(claims.repository_owner_id)) return false;
  // workflow_ref looks like owner/repo/.github/workflows/nightly.yml@refs/heads/main
  if (claims.workflow_ref !== `${claims.repository}/${entry.workflow}@${claims.ref}`) return false;
  if (entry.environment !== undefined && entry.environment !== claims.environment) return false;
  return true;
}

const entryBranches = (entry) => entry.branches ?? DEFAULT_BRANCHES;

// Whether `ref` is a branch, not a tag, whose whole name matches one of the
// entry's patterns. The group keeps the anchors around all of a pattern like a|b.
function branchAllowed(entry, ref) {
  const branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1];
  return branch !== undefined && entryBranches(entry).some((pattern) => new RegExp(`^(?:${pattern})$`).test(branch));
}

// Returns the packages the run behind `claims` may publish, or only `pkg` if it is
// given. Throws Refused if there are none.
export function authorize(claims, registry, pkg) {
  if (!ALLOWED_EVENTS.has(claims.event_name)) {
    throw new Refused(
      403,
      `the proxy does not accept uploads from ${claims.event_name} runs, only ${[...ALLOWED_EVENTS].join(", ")}`,
    );
  }
  const registered = Object.entries(registry).filter(([, entry]) => entryMatches(entry, claims));
  if (registered.length === 0) {
    throw new Refused(
      403,
      `${claims.repository} is not registered to upload to the nightly channel ` +
        "(see https://github.com/scientific-python/upload-nightly-action#trusted-publishing)",
    );
  }
  const allowed = registered.filter(([, entry]) => branchAllowed(entry, claims.ref)).map(([name]) => name);
  if (allowed.length === 0) {
    const branches = [...new Set(registered.flatMap(([, entry]) => entryBranches(entry)))];
    throw new Refused(
      403,
      `${claims.repository} may only upload from branches matching ${branches.join(", ")}, not from ${claims.ref}`,
    );
  }
  if (pkg === undefined) return allowed;
  // Go by the registry's spelling of the name from here on, since anaconda.org
  // may take another spelling for another package.
  const name = allowed.find((name) => normalize(name) === normalize(pkg));
  if (name === undefined) {
    throw new Refused(403, `${claims.repository} may upload ${allowed.join(", ")}, not ${pkg}`);
  }
  return [name];
}

const RELEASE_FIELDS = ["requirements", "description", "home_page"];
const STAGE_FIELDS = ["distribution_type", "description", "attrs", "dependencies", "channels", "sha256"];

const pick = (body, names) => Object.fromEntries(names.filter((name) => name in body).map((name) => [name, body[name]]));

// Rebuilds the JSON body of a POST from what anaconda-client sends for a wheel,
// dropping any other field, so that a caller cannot use the channel's token for
// anything the path does not show. Throws Refused if the body is not one the
// client would send.
export function cleanBody(route, params, text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refused(400, "the request body is not JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Refused(400, "the request body is not a JSON object");
  }
  switch (route.prefix) {
    case "package":
      return { public: true, publish: false, public_attrs: body.public_attrs };
    case "release":
      // An announcement would be emailed to the package's followers.
      return { ...pick(body, RELEASE_FIELDS), version: params.version, announce: null };
    case "stage":
      if (body.distribution_type !== "pypi") throw new Refused(403, "the proxy only uploads wheels");
      return pick(body, STAGE_FIELDS);
    case "commit":
      if (typeof body.dist_id !== "string") throw new Refused(400, "the request names no dist_id");
      return { dist_id: body.dist_id };
    default:
      throw new Refused(405, `the proxy does not forward a body to ${route.prefix}`);
  }
}
