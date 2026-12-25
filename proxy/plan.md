# Plan for the trusted publishing proxy

Where this is heading, and what is left before projects can rely on it.
[README.md](README.md) explains how the proxy works.

## Where we are (2026-12-17)

- The proxy is live at <https://upload-nightly-proxy.scientific-python.workers.dev>, with a token that can only publish ipython.
- [ipython's nightly](https://github.com/ipython/ipython/actions/runs/50122894158) is uploaded through it from GitHub Actions, without a token of ipython's own.
  The slowest request of that upload used 6 ms of CPU out of the free plan's 10 ms.

ipython pins a commit of the `trusted-publishing-proxy` branch of Carreau/upload-nightly-action, so do not rewrite or delete that branch before step 3.

## 1. Live test with ipython

- [x] Set a token that can only publish ipython as the `ANACONDA_TOKEN` secret, and `DRY_RUN` to `"false"`.
- [x] Run ipython's nightly workflow, then check the upload time on anaconda.org and the Worker's logs.

## 2. Deploy from GitHub

Whoever can deploy the Worker can read its token, and so upload anything to the channel.
Deploying only from reviewed commits on `main` also makes merging a change to `packages.json` the whole of registering a project.

- [ ] Add `.github/workflows/deploy-proxy.yml`, run on pushes to `main` that touch `proxy/`, and by hand.
      It installs with `npm ci --ignore-scripts`, runs the tests, and runs `npx cf deploy`.
- [ ] Keep `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in a GitHub environment limited to `main`, with a required reviewer.
      Cloudflare documents no way to deploy with an OIDC token instead, so this is a stored token: limit it to Editor on this one Worker.
- [ ] Give only the deploy step those secrets, never a pull request.
- [ ] After deploying, call `/_check` with the workflow's own OIDC token, and compare its `dry_run` with what is expected.
      Check too that a token for another audience gets a 401, and an unregistered package a 403.
- [ ] Call `report-failure.yml` when it fails, as the other workflows do.
- [x] Set `DRY_RUN` to `"false"` and declare `ANACONDA_TOKEN: bindings.secret()` in `cloudflare.config.ts`.
- [ ] Check that a deploy keeps the secret, and fails if there is none.
- [ ] Protect `proxy/` with required reviews, for instance through `CODEOWNERS`.
- [ ] Revoke the token used for the first manual deploys.

The alternative is Cloudflare's own Git integration, Workers Builds.
It needs no stored token, but gives Cloudflare's GitHub app access to the repository and puts the checks and logs outside GitHub.

### To be decided: registering projects without a redeploy

`packages.json` is bundled into the Worker, so registering or removing a project takes a deploy.
The Worker could instead read the file from this repository's `main` every few minutes.
Merging would then be enough, and deploys, with the token they need, would be left for changes to the code.

It would make GitHub's copy of the file decide who may upload, so `packages.json` on `main` needs required reviews before we do this.
To settle first:

- How long a copy may be used: that is also how long a removed project can go on uploading.
- What to do when GitHub cannot be reached or the file is invalid.
  Keeping the last good copy for a limited time, then refusing uploads, seems safest.
  Falling back to the bundled copy could let a removed project back in.
- Where to keep the copy: in memory, as for GitHub's signing keys, each Worker instance fetches its own; Cloudflare's cache or KV would share it.
- What checking the file on each fetch does to the CPU time, and whether CI should check it against a schema before it is merged.

## 3. Open it to a few projects

- [ ] Set the channel's token as the secret, with only the scopes the proxy needs, and note its expiry date somewhere that reminds us.
      Every project's uploads stop when it expires.
- [x] Restrict which branches may upload: `branches` in `packages.json`, `main` by default.
      Without it, anyone who can push a branch to a registered repository could upload from it, by changing the registered workflow there.
- [x] Decide whether `workflow` should be required of every entry: it is, as on PyPI.
- [ ] Release the action, and move ipython's pin from the fork to it.
- [ ] Register two or three volunteers, including one that uploads many wheels.
- [ ] Update SPEC 4 and the README, and drop the word "experimental".

## 4. Rate limiting

One wheel takes about 9 requests, so a project with 40 wheels makes about 360 in a few minutes.
The free plan allows 100,000 requests a day for the whole Cloudflare account, shared with its other Workers.

- [ ] Add a [rate limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) keyed by `repository_id`, checked once the token is verified.
      Start around 600 requests a minute, answer 429 beyond that, and log it.
      Check that it is available on the free plan.
- [ ] Make the upload script wait and retry on 429, so that a large project is slowed down rather than failed.
- [ ] Alert on the daily request count.

Those limits are approximate and counted per Cloudflare location: they contain a runaway job, they are not a quota.
They also do nothing about requests without a valid token, which still count towards the daily allowance.
If that becomes a problem, put the Worker on a domain of ours, where Cloudflare's firewall rules apply, or move to the paid plan.

## 5. Later

- [ ] Alert when uploads start failing for everyone, such as when the token expires or anaconda.org changes its API.
- [ ] Write down how to revoke the token and roll back the Worker in an emergency.
- [ ] Keep the audit log for longer than Cloudflare does by default, if we want to trace an upload later.
- [ ] Limit the labels a project may upload to.

## Decided

- **The wheel never passes through the Worker.** Only small JSON requests do, which keeps it within the free plan.
  The proxy therefore vouches for who uploads, not for what is inside the wheel.
- **No state.** Upload ids are signed rather than stored, so there is no database to run.
- **Projects opt in.** Uploading with a token keeps working as before.
