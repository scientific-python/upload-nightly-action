# Trusted publishing proxy

A Cloudflare Worker that lets projects upload nightly wheels with their GitHub Actions OIDC token instead of an anaconda.org token of their own.
The channel's maintainers hold the only anaconda.org token, as a secret of the Worker.

## How it works

With `use_trusted_publishing: true`, `upload_wheels.sh` points anaconda-client at the Worker as its API server and passes the workflow's OIDC token, with the channel's name as its audience, where the client would pass its own token.
For every call the Worker:

1. Verifies the token's signature against GitHub's published keys, along with its issuer, audience, and expiry.
2. Looks the calling repository up in `packages.json` by its numeric repository and owner ids, not by name, so that a renamed or deleted repository's name cannot be claimed by somebody else.
   An entry may also require a given `workflow` file or deployment `environment`.
   Only `schedule`, `workflow_dispatch`, `push`, and `release` runs are accepted, since outsiders can trigger some of the others.
3. Forwards only the calls `anaconda upload --force` makes for a wheel of a package the repository is registered for, swapping in the real token and passing on only the JSON fields the client sends.
   It refuses to delete a package or release unless anaconda.org confirms that it holds no files.
   anaconda.org identifies a staged wheel by a `dist_id` alone, so the Worker signs the one it hands out and only commits it for the same run and file.

The wheel does not pass through the Worker.
anaconda.org's `stage` call returns a presigned S3 URL and anaconda-client uploads straight to it, so only small JSON requests reach the Worker and Cloudflare's request size limits do not matter.

Every authorized call is logged with the repository, workflow, commit, and run, because anaconda.org will attribute all uploads to the account whose token the Worker holds.

`GET /_check?package=<name>` with the token as a `Bearer` header says whether a workflow may publish a package, without touching anaconda.org.

## Testing on the free plan

The free plan limits a Worker to 10 ms of CPU time per request.
Checking an RS256 signature with WebCrypto takes about 0.15 ms, and importing GitHub's keys on a cold start about 1.4 ms, measured under Node, so the limit should leave plenty of room.
To confirm it on Cloudflare without uploading anything:

1. Deploy with `DRY_RUN` set to `"true"` in `cloudflare.config.ts`.
   In dry run mode the Worker checks and authorizes every call but forwards none.
   Every project's uploads fail for as long as it lasts, so on the live Worker this is also how to pause them all.

   ```sh
   cd proxy
   npm ci
   npx cf auth login
   npx cf deploy
   ```

   `cf` is Cloudflare's successor to wrangler, which it still uses to bundle the Worker; it needs a recent Node.js 22, 24, or 26.
   Instead of logging in, you can set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, for example to a token limited to this Worker.

2. Run the **Trusted publishing proxy dry run** workflow with the URL `cf` printed.
   It checks that a token for another audience and a request for an unregistered package are both refused, sends a few hundred token checks, and runs the action itself through the proxy, which should stop at the first call it would have forwarded.
3. In the Cloudflare dashboard, look at the Worker's **Observability** logs: each request records its CPU time.
   A request over the limit would fail with error 1102 and make the workflow fail.

## Going live

- Create an organization token for `scientific-python-nightly-wheels` itself, with the API write and Python upload scopes, from the organization's Access settings or with `anaconda auth --create --org scientific-python-nightly-wheels`.
  No extra account is needed, and uploads are attributed to the organization.
- Set it as the Worker's `ANACONDA_TOKEN` secret in the Cloudflare dashboard.
  Or put `ANACONDA_TOKEN=<token>` in a file outside the repository, deploy with `npx cf deploy --secrets-file <file>`, and delete the file.
- Deploy with `DRY_RUN` set to `"false"`, as it is in `cloudflare.config.ts`.
- Deploy from a workflow on `main` rather than from a laptop, so that the registry in `packages.json` is reviewed before it takes effect.
  Whoever can deploy the Worker can upload anything to the channel.

## Registering a package

Add an entry to `packages.json`, keyed by the package name as it is spelled on the channel, for example `Cython` or `scikit_build_core`:

```json
"numpy": {
  "repository": "numpy/numpy",
  "repository_id": 908607,
  "repository_owner_id": 288276
}
```

The ids come from `gh api repos/<owner>/<repo> --jq '{id, owner_id: .owner.id}'`.
`repository` is only there for people reading the file; the Worker matches on the ids.

## Development

[`plan.md`](plan.md) lists what is left to do before projects can rely on this.

`npm test` runs the tests under Node, with a locally generated signing key and a stub in place of anaconda.org.
`npx cf dev` runs the Worker locally.
