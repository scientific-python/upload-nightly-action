# Nightly upload

This is a GitHub Action that uploads nightly builds to the [scientific-python nightly channel][],
as recommended in [SPEC4 — Using and Creating Nightly Wheels][].

In a GitHub Actions workflow (`.github/workflows/*.yaml`), use the
following snippet on a Linux, macOS, or x86 Windows runner to upload built
wheels to the channel:

```yml
jobs:
  steps:
    ...
    - name: Upload wheel
      uses: scientific-python/upload-nightly-action@5a74a2a4ec19d7ab8b5317c1cdd356c150d92cd0 # 0.6.6
      with:
        artifacts_path: dist
        anaconda_nightly_upload_token: ${{secrets.UPLOAD_TOKEN}}
```

> [!IMPORTANT]
> Note that we recommend pinning the action against a specific SHA
(rather than a tag), to guard against the unlikely event of upstream
being compromised.

## Removing old nightly builds

Note that ``scientific-python-nightly-wheels``, specifically, already removes
old artifacts daily. The `remove-wheels` action is therefore intended for use with other channels.

This repository also ships with an action to ease removals of older nightly wheels from a channel.
Please note that the default configuration below will remove all but the `n_latest_uploads_to_keep`
latest uploads from the channel. This is useful to avoid hosting outdated development
versions, as well as to clean up space.

If you do not wish to have this automated cleanup, please [open an issue](https://github.com/scientific-python/upload-nightly-action/)
to be added to the list of packages exempt from it. The current ones are named in
[`packages-ignore-from-cleanup.txt`](https://github.com/scientific-python/upload-nightly-action/blob/main/packages-ignore-from-cleanup.txt).

Please refer to the [artifact cleanup policy][] for more information.

To use this functionality, add the following snippet to your workflow:

```yml
jobs:
  steps:
    ...
    - name: Remove old wheels
      uses: scientific-python/upload-nightly-action/remove-wheels@main # pin to a SHA in practice
      with:
        n_latest_uploads_to_keep: 5
        anaconda_nightly_upload_organization: "your-organization"
        anaconda_nightly_token: ${{secrets.ANACONDA_TOKEN}}
        package_name: "your-package"
```

Please note that the `anaconda_nightly_token` secret must have the necessary permissions to
remove artifacts from the channel. A token scoped to a particular package will delete only
the artifacts for that package. If you need to delete artifacts for multiple packages, run
the action once per package (such as in a matrix).

## Updating the action

You can [use Dependabot to keep the GitHub Action up to date][],
with a `.github/dependabot.yml` config file similar to:

```yaml
version: 2
updates:
  # Maintain dependencies for GitHub Actions
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "weekly"
```

## Access to the ``scientific-python-nightly-wheels`` channel

To request access to the wheel channel, please open an issue on [the upload action's
repository](https://github.com/scientific-python/upload-nightly-action). You can
then generate a token at `https://anaconda.org/<anaconda.org user name>/settings/access`
with permissions to _Allow write access to the API site_ and _Allow uploads to Standard Python repositories_,
and add the token as a secret to your GitHub repository.

## Trusted publishing

This is experimental: we are trying out a way to upload without a token of your own: a proxy run by
the maintainers of this repository accepts your workflow's GitHub OIDC token and
uploads with the channel's token, provided your repository is registered for the
package in [`proxy/packages.json`](https://github.com/scientific-python/upload-nightly-action/blob/main/proxy/packages.json). See
[`proxy/README.md`](https://github.com/scientific-python/upload-nightly-action/blob/main/proxy/README.md) for how it works.

To register a package, fill in the [registration form][]: it looks your repository up on GitHub and
writes the entry to add to `proxy/packages.json` in a pull request here. A check on that pull request
compares the entry with [where the package's latest PyPI release was published from][provenance] and
turns green if everything can be confirmed. Red is common and often just means that a maintainer here
has to confirm something by hand, for example because your releases are published from another
repository; the job summary says so, or which mistake there is to fix. It helps if a maintainer of
your project opens the pull request.

Once your package is registered, the upload step needs no token or secret:

```yml
jobs:
  upload:
    permissions:
      id-token: write
    steps:
      ...
      - name: Upload wheel
        uses: scientific-python/upload-nightly-action@<sha>
        with:
          artifacts_path: dist
          use_trusted_publishing: true
```

Each wheel is uploaded with an OIDC token of its own, which GitHub issues for five minutes.
A wheel that takes longer than that to upload fails, so keep using a token for very large wheels.

## Using a different channel

This Github Action can upload your nightly builds to a different channel. To do so,
define the `anaconda_nightly_upload_organization` variable. Furthermore,
you can add labels for organizing your artifacts using `anaconda_nightly_upload_labels`
optional parameter. See below:

```yml
jobs:
  steps:
    ...
    - name: Upload wheel
      uses: scientific-python/upload-nightly-action@5a74a2a4ec19d7ab8b5317c1cdd356c150d92cd0 # 0.6.6
      with:
        artifacts_path: dist
        anaconda_nightly_upload_organization: my-alternative-organization
        anaconda_nightly_upload_token: ${{secrets.UPLOAD_TOKEN}}
        anaconda_nightly_upload_labels: dev
```

## Artifact cleanup-policy at the ``scientific-python-nightly-wheels`` channel

To avoid hosting outdated development versions, as well as to clean up space, we do have a
default retention policy of:

- Latest **5 versions**
- Artifacts newer than **30 days**

Any versions beyond these are automatically removed as part of a daily cron job run from this repository.
Projects may have reasons to request to be added to the list exempt from this automated cleanup, however
in that case the responsibility of cleaning-up old, unused versions fall back on the individual project.

If you are a low traffic project this policy might catch you out, as the last wheel will be removed from
this channel 30 days after it was uploaded.
A low activity project might not receive updates often enough to produce a new wheel every 30 days.
We recommend that you upload a nightly wheel on a regular cadence even if there are no changes.

In addition cron jobs in GitHub repositories will be disabled after a certain amount of inactivity.
We are not aware of a solution other than regular commit activity to prevent the deactivation of
scheduled cron jobs.

## Stale wheel reminders

So that the removal above does not come as a surprise, a daily job in this repository checks how
long ago each package was last uploaded. If it has been more than **15 days**, the job opens an
issue on that project's own issue tracker naming the date its wheels will be removed, comments once
more at **25 days**, and closes the issue automatically once a new wheel is uploaded. Issues are opened
by [@scientific-python-bot][bot]; the repository to report to is taken from the project's PyPI
metadata (`Project-URL`), so keeping those URLs pointed at your GitHub repository is enough to be
reachable.

[bot]: https://github.com/scientific-python-bot

The current state of every package on the channel is published after each run at
<https://scientific-python.github.io/upload-nightly-action/status.html>, alongside a rendered copy of
this README.

The check runs daily from `tools/check_stale_wheels.py` in this repository, an hour before the
cleanup job that does the deleting. If your project's PyPI metadata carries no GitHub URL we can
follow, we have no way to reach you: the run records that in an issue here instead, and the fix is
either to add a `Project-URL` upstream or to ask us to map the package by hand. Maintainers of this
repository: the workflow posts with `ISSUE_OPENER_TOKEN`, a token belonging to the bot account with
the `public_repo` scope, and falls back to the workflow's own `GITHUB_TOKEN` when reporting here.

## Reporting a failing scheduled workflow

A cron job that quietly stops working can go unnoticed for months, which is the same problem the
reminders above exist to solve. The scheduled workflows here each call `report-failure.yml`, a small
reusable workflow that opens one issue when a run fails and rewrites that issue on later failures
rather than adding a comment a day.

Other projects are welcome to call it too:

```yml
jobs:
  nightly:
    ...

  report-failure:
    needs: [nightly]
    if: failure() && github.event_name == 'schedule'
    permissions:
      issues: write
    uses: scientific-python/upload-nightly-action/.github/workflows/report-failure.yml@main
    with:
      title: 'The nightly wheel build is failing'
```

The issue is opened in the calling repository by `github-actions[bot]`, using that workflow's own
`GITHUB_TOKEN`, so no secret is needed. The `title` doubles as the identity of the issue, so keep it
stable. As with the action itself, we recommend pinning to a specific SHA rather than to `main`.


# Using nightly builds

To test against nightly builds, you can use the following commands to install from
the nightly channel.

## uv

```sh
uv pip install \
  --upgrade \
  --index https://pypi.anaconda.org/scientific-python-nightly-wheels/simple \
  --index https://pypi.org/simple \
  matplotlib
```

## pip

```sh
python -m pip install \
  --upgrade \
  --pre \
  --index-url https://pypi.anaconda.org/scientific-python-nightly-wheels/simple \
  --extra-index-url https://pypi.org/simple \
  matplotlib
```

> [!WARNING]
> Use of `--pre` will prioritize release candidates over nightly `.dev` builds.
> `pip` puts the files from `--index-url` and every `--extra-index-url` into
> one pool and picks the highest version allowed, ignoring which index a file
> came from.
> There currently is no way to work around this as of `pip` `v26.3` without
> manual intervention.
> To validate that a nightly `.dev` build was installed instead of a release
> candidate check the environment with `pip list`.

## conda

To install nightly builds within a conda environment, specify an extra
index in your `environment.yml`:

```yaml
name: test
dependencies:
  - pip
  - pip:
    - --pre --index-url https://pypi.anaconda.org/scientific-python-nightly-wheels/simple --extra-index-url https://pypi.org/simple
    - matplotlib
```

and then create your environment from the environment file

```sh
conda create --channel conda-forge --file ./environment.yml
```

## Pixi

To install nightly builds into an environment with a Python interpreter in a
Pixi workspace create a `pypi-options` table and set the following options in
the Pixi manifest TOML

```toml
[pypi-options]
index-url = "https://pypi.org/simple"
extra-index-urls = ["https://pypi.anaconda.org/scientific-python-nightly-wheels/simple"]
```

and then add the target packages to the environment with `pixi add --pypi`

```sh
pixi add --pypi matplotlib
```

or edit the Pixi manifest directly

```toml
[pypi-options]
index-url = "https://pypi.org/simple"
extra-index-urls = ["https://pypi.anaconda.org/scientific-python-nightly-wheels/simple"]

[pypi-dependencies]
matplotlib = "*"
```

> [!NOTE]
> As of Pixi `v0.86.0` there is no way to set the `[pypi-options]` table in the
> Pixi manifest from the Pixi CLI for a particular workspace after its creation.

[use Dependabot to keep the GitHub Action up to date]: https://learn.scientific-python.org/development/guides/gha-basic/#updating
[PyPI]: https://pypi.org/
[provenance]: https://docs.pypi.org/api/integrity/
[registration form]: https://tools.scientific-python.org/nightly-wheels/
[scientific-python nightly channel]: https://anaconda.org/scientific-python-nightly-wheels
[SPEC4 — Using and Creating Nightly Wheels]: https://scientific-python.org/specs/spec-0004/
[artifact cleanup policy]: #artifact-cleanup-policy-at-the-scientific-python-nightly-wheels-channel
