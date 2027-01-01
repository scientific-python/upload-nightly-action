# Trusted publishing proxy

A Cloudflare Worker that lets projects upload nightly wheels with their GitHub Actions OIDC token instead of an anaconda.org token of their own.
The channel's maintainers hold the only anaconda.org token, as a secret of the Worker.

## How it works

With `use_trusted_publishing: true`, `upload_wheels.sh` points anaconda-client at the Worker as its API server and passes the workflow's OIDC token, with the channel's name as its audience, where the client would pass its own token.
For every call the Worker:

1. Verifies the token's signature against GitHub's published keys, along with its issuer, audience, and expiry, using [`jose`](https://github.com/panva/jose).
2. Looks the calling repository up in `packages.json` by its numeric repository and owner ids, not by name, so that a renamed or deleted repository's name cannot be claimed by somebody else.
   An entry also names the `workflow` file that may upload, as PyPI's trusted publishers do, and may require a deployment `environment`.
   Only `schedule`, `workflow_dispatch`, and `push` runs are accepted, since outsiders can trigger some of the others, and only from the branches the entry allows, `main` by default.
3. Forwards only the calls `anaconda upload --force` makes for a wheel of a package the repository is registered for, swapping in the real token and passing on only the JSON fields the client sends.
   It refuses to delete a package or release unless anaconda.org confirms that it holds no files.
   anaconda.org identifies a staged wheel by a `dist_id` alone, so the Worker signs the one it hands out and only commits it for the same run and file.
   The signing key is the anaconda.org token, so changing that token fails the uploads that are between `stage` and `commit` at that moment.

The wheel does not pass through the Worker.
anaconda.org's `stage` call returns a presigned S3 URL and anaconda-client uploads straight to it, so only small JSON requests reach the Worker and Cloudflare's request size limits do not matter.

Every authorized call is logged with the repository, workflow, commit, and run, and a `stage` call also with the wheel's SHA-256 and labels, because anaconda.org will attribute all uploads to the account whose token the Worker holds.

GitHub issues OIDC tokens for five minutes, and the Worker allows one more for clock skew.
`upload_wheels.sh` therefore fetches a token per wheel, and each wheel has to get from `stage` through its upload to S3 to `commit` within that time.
A wheel too large for that fails at `commit` with a 401, and its project should keep uploading with a token of its own.

`GET /_check?package=<name>` with the token as a `Bearer` header says whether a workflow may publish a package, without touching anaconda.org.

## Deploying

The [Deploy the trusted publishing proxy](https://github.com/scientific-python/upload-nightly-action/actions/workflows/deploy-proxy.yml) workflow deploys every change to `proxy/` that is merged into `main`, and can be run by hand there.
It tests and deploys with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets of the `deploy-proxy` environment; the token needs only to edit Workers scripts on the account.

To deploy from your own machine instead:

```sh
cd proxy
npm ci
npx cf auth login
npx cf deploy
```

`cf` is Cloudflare's successor to wrangler, which it still uses to bundle the Worker; it needs a recent Node.js 22, 24, or 26.
Instead of logging in, you can set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, for example to a token limited to this Worker.

With `DRY_RUN` set to anything but `"false"`, the Worker checks and authorizes every call but forwards none.
Every project's uploads then fail, so this is also how to pause them all.

The free plan limits a Worker to 10 ms of CPU time per request, and a request over it fails with error 1102.
The slowest request of ipython's first upload took 6 ms.
Each request's CPU time is in the Worker's **Observability** logs in the Cloudflare dashboard.

## Going live

- Create an organization token for `scientific-python-nightly-wheels` itself, with the API write and Python upload scopes, from the organization's Access settings or with `anaconda auth --create --org scientific-python-nightly-wheels`.
  No extra account is needed, and uploads are attributed to the organization.
- Set it as the Worker's `ANACONDA_TOKEN` secret in the Cloudflare dashboard.
  Or put `ANACONDA_TOKEN=<token>` in a file outside the repository, deploy with `npx cf deploy --secrets-file <file>`, and delete the file.
- Deploy with `DRY_RUN` set to `"false"`, as it is in `cloudflare.config.ts`.
- Deploy from a workflow on `main` rather than from a laptop, so that the registry in `packages.json` is reviewed before it takes effect.
  Whoever can deploy the Worker can upload anything to the channel.

## Registering a package

The [registration form](https://tools.scientific-python.org/nightly-wheels/) looks a repository up and writes its entry, ready to paste into `packages.json`.

To write one by hand, add an entry to `packages.json`, keyed by the package name as it is spelled on the channel, for example `Cython` or `scikit_build_core`:

```json
"numpy": {
  "repository": "numpy/numpy",
  "repository_id": 908607,
  "repository_owner_id": 288276,
  "workflow": ".github/workflows/wheels.yml"
}
```

The ids and the default branch come from `gh api repos/<owner>/<repo> --jq '{id, owner_id: .owner.id, default_branch}'`.
`repository` is only there for people reading the file; the Worker matches on the ids.
`workflow` is required: only runs of that workflow file may upload.

`branches` is an optional list of regular expressions for the branches that may upload, `["main"]` if it is left out:

```json
"branches": ["main", "v[0-9]+\\.x"]
```

Each must match the whole branch name, so `main` does not allow `main-test`, and needs no `^` or `$`.
A list replaces the default, so include `main` if it should still be allowed.
Tags never match, so runs for a tag or a release cannot upload.
GitHub's token does not say which branch is the default one, so a project whose default branch is not `main` has to list it, and to update its entry if it renames that branch.

### Reviewing a registration

The [Check trusted publishing registrations](https://github.com/scientific-python/upload-nightly-action/actions/workflows/check-registration.yml) workflow looks at every pull request that changes `packages.json`.
It is green when the pull request only adds packages, and for each of them:

- The latest release on PyPI was published from the same repository, going by the ids in its [provenance](https://docs.pypi.org/api/integrity/).
- The submitter is publicly an owner, member, or collaborator of that repository.
- Only the default branch may upload, and the workflow file exists there.

Otherwise it is red, and its job summary says what could not be confirmed.
That is common, and not necessarily a problem: some projects publish without provenance, or from another repository than they build nightlies in (numpy, scikit-learn, and matplotlib all do), and GitHub hides private organization members.
A maintainer who is satisfied applies the `registration-approved` label, which turns the check green until new commits are pushed.
The label does not override mistakes in the file, such as ids that are not the repository's.

A green check does not approve anything by itself: merging deploys the registration.

## Development

[`plan.md`](plan.md) lists what is left to do before projects can rely on this.

`npm test` runs the tests under Node, with a locally generated signing key and a stub in place of anaconda.org.
`npx cf dev` runs the Worker locally.
