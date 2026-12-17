# Plan for the trusted publishing proxy

Where this is heading, and what is left before projects can rely on it.
[README.md](README.md) explains how the proxy works.

## Where we are (2026-12-17)

- The proxy is deployed at <https://upload-nightly-proxy.scientific-python.workers.dev> in dry run mode, with no anaconda.org token.
- [ipython's nightly](https://github.com/ipython/ipython/actions/runs/50029121932) was authenticated and authorized there with a real OIDC token, using 2 ms of CPU out of the free plan's 10 ms.
- The same code, run locally with a token that can only publish ipython, replaced the ipython nightly on anaconda.org.
- Not tested yet: both halves together, on Cloudflare.

ipython's `main` already uses the proxy, so **its nightlies are stopped until step 1 is done**.
The current one is deleted about 2027-01-16, 30 days after its upload.
ipython pins a commit of the `trusted-publishing-proxy` branch of Carreau/upload-nightly-action, so do not rewrite or delete that branch before step 3.

## 1. Live test with ipython

Needs somebody who may change the Worker's secrets.

- [ ] Set a token that can only publish ipython as the `ANACONDA_TOKEN` secret, and `DRY_RUN` to `"false"`.
- [ ] Run ipython's nightly workflow, then check the upload time on anaconda.org and the Worker's logs.

A redeploy from this branch turns dry run back on, because that is what `cloudflare.config.ts` says.

## 2. Deploy from GitHub

Whoever can deploy the Worker can read its token, and so upload anything to the channel.
Deploying only from reviewed commits on `main` also makes merging a change to `packages.json` the whole of registering a project.

- [ ] Add `.github/workflows/deploy-proxy.yml`, run on pushes to `main` that touch `proxy/`, and by hand.
      It installs with `npm ci --ignore-scripts`, runs the tests, and runs `npx cf deploy`.
- [ ] Keep `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in a GitHub environment limited to `main`, with a required reviewer.
      Cloudflare documents no way to deploy with an OIDC token instead, so this is a stored token: limit it to Editor on this one Worker.
- [ ] Give only the deploy step those secrets, never a pull request.
- [ ] After deploying, call `/_check` with the workflow's own OIDC token, and compare its `dry_run` with what is expected.
- [ ] Call `report-failure.yml` when it fails, as the other workflows do.
- [ ] Set `DRY_RUN` to `"false"` and declare `ANACONDA_TOKEN: bindings.secret()` in `cloudflare.config.ts`.
      Check that a deploy keeps the secret, and fails if there is none.
- [ ] Protect `proxy/` with required reviews, for instance through `CODEOWNERS`.
- [ ] Revoke the token used for the first manual deploys.

The alternative is Cloudflare's own Git integration, Workers Builds.
It needs no stored token, but gives Cloudflare's GitHub app access to the repository and puts the checks and logs outside GitHub.

## 3. Open it to a few projects

- [ ] Set the channel's token as the secret, with only the scopes the proxy needs, and note its expiry date somewhere that reminds us.
      Every project's uploads stop when it expires.
- [ ] Support a `ref` in `packages.json`, and require `refs/heads/main` for ipython.
      Today anyone who can push a branch to a registered repository can upload from it.
- [ ] Decide whether `workflow` should be required of every entry.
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
