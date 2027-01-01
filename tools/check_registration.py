#!/usr/bin/env python
"""Check a pull request that registers packages in ``proxy/packages.json``.

Exits with 0, for a green check, only if nothing is left for a reviewer to work out:
the pull request does nothing but add packages, and for each of them

- PyPI's latest release was published from the same repository, going by its ids,
- the submitter is publicly an owner, member, or collaborator of that repository,
- only the repository's default branch may upload, and the workflow exists there.

Anything else is listed in the job summary and fails the check until a maintainer has
looked at it and applies APPROVAL_LABEL. Mistakes in the file itself, such as ids that
are not the repository's, cannot be waved through.

Runs with write access on behalf of strangers (see ``check-registration.yml``), so it
treats everything in the pull request as data.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

import requests
from cryptography import x509
from github import Auth, Github, GithubException
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

APPROVAL_LABEL = "registration-approved"
REGISTRY = "proxy/packages.json"
REGISTRY_FILE = Path(__file__).resolve().parent.parent / REGISTRY
CHANNEL_API = "https://api.anaconda.org/packages/scientific-python-nightly-wheels"

# What GitHub calls people who own a repository, belong to its organization, or were
# invited to it. Whether they can push is only shown to those who can themselves.
AFFILIATED = {"OWNER", "MEMBER", "COLLABORATOR"}

# Files of a release to look for provenance on; some projects attest only a few
MAX_FILES = 5

# Extensions of a Sigstore certificate, from
# https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md
REPOSITORY_ID_OID = x509.ObjectIdentifier("1.3.6.1.4.1.57264.1.15")
OWNER_ID_OID = x509.ObjectIdentifier("1.3.6.1.4.1.57264.1.17")

# The fields of an entry, and what each must look like. The strict patterns also keep
# markup out of the summary and odd paths out of the API calls.
NAME = re.compile(r"[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?")
REPOSITORY = re.compile(r"[A-Za-z0-9-]+/(?!\.+$)[A-Za-z0-9._-]+")
WORKFLOW = re.compile(r"\.github/workflows/[A-Za-z0-9._-]+\.ya?ml")
REQUIRED = {"repository", "repository_id", "repository_owner_id", "workflow"}
OPTIONAL = {"environment", "branches"}

GITHUB_URL = re.compile(r"https?://(?:www\.)?github\.com/([^/]+/[^/#?]+)", re.IGNORECASE)

SESSION = requests.Session()
SESSION.headers["User-Agent"] = "scientific-python-upload-nightly-action"
SESSION.mount(
    "https://",
    HTTPAdapter(
        max_retries=Retry(total=3, backoff_factor=2, status_forcelist=(429, 500, 502, 503, 504))
    ),
)

OK, REVIEW, INVALID = "✅", "⚠️", "❌"


@dataclass
class Report:
    """What was found out about one entry, as (OK, REVIEW, or INVALID, text) pairs."""

    title: str
    findings: list = field(default_factory=list)

    def add(self, level, text):
        self.findings.append((level, text))


def fetch(url):
    """Read JSON from a public API, or None if there is nothing there."""
    response = SESSION.get(url, timeout=60)
    if response.status_code == 404:
        return None
    response.raise_for_status()
    return response.json()


def normalize(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def code(value):
    """Quote text from the pull request so that it cannot break out of the summary."""
    return "`" + re.sub(r"[`\r\n]", "?", str(value)) + "`"


def parse_registry(text):
    """Load packages.json, refusing repeated keys, of which JSON would keep the last."""

    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError("a key is repeated")
        return dict(pairs)

    registry = json.loads(text, object_pairs_hook=unique)
    if not isinstance(registry, dict):
        raise ValueError("it is not an object")
    return registry


def problems(name, entry):
    """List what makes an entry malformed."""
    if not NAME.fullmatch(name):
        return [f"{code(name)} is not a package name"]
    if not isinstance(entry, dict):
        return ["the entry is not an object"]
    found = [f"{code(key)} is missing" for key in sorted(REQUIRED - entry.keys())]
    # The Worker ignores these, so a misspelled `branches` would go unnoticed
    found += [
        f"{code(key)} is not a known field" for key in sorted(entry.keys() - REQUIRED - OPTIONAL)
    ]
    valid = {
        "repository": lambda v: isinstance(v, str) and REPOSITORY.fullmatch(v),
        "repository_id": lambda v: type(v) is int,
        "repository_owner_id": lambda v: type(v) is int,
        "workflow": lambda v: isinstance(v, str) and WORKFLOW.fullmatch(v),
        "environment": lambda v: isinstance(v, str) and v,
        "branches": lambda v: isinstance(v, list) and v and all(isinstance(b, str) for b in v),
    }
    for key, is_valid in valid.items():
        if key in entry and not is_valid(entry[key]):
            found.append(f"{code(key)} is malformed: {code(entry[key])}")
    return found


def certificate_id(certificate, oid):
    try:
        value = certificate.extensions.get_extension_for_oid(oid).value.value
    except x509.ExtensionNotFound:
        return None
    # A DER UTF8String: a type byte, a length byte, and for an id only digits
    digits = value[2:].decode()
    return int(digits) if digits.isdecimal() else None


def publisher(name, project):
    """Return who published the latest release: (repository, its id, its owner's id).

    None if it carries no provenance from GitHub. PyPI verified the attestations when
    it accepted them, against the trusted publisher that uploaded the file, so this
    takes PyPI's word for it rather than verifying their signatures again.
    """
    version = project["info"]["version"]
    for file in project["urls"][:MAX_FILES]:
        provenance = fetch(
            f"https://pypi.org/integrity/{name}/{version}/{file['filename']}/provenance"
        )
        for bundle in (provenance or {}).get("attestation_bundles", []):
            if bundle["publisher"]["kind"] != "GitHub":
                continue
            for attestation in bundle["attestations"]:
                der = base64.b64decode(attestation["verification_material"]["certificate"])
                certificate = x509.load_der_x509_certificate(der)
                return (
                    bundle["publisher"]["repository"],
                    certificate_id(certificate, REPOSITORY_ID_OID),
                    certificate_id(certificate, OWNER_ID_OID),
                )
    return None


def linked_repositories(project):
    """Return the GitHub repositories a project's PyPI page links to, in lower case."""
    urls = [*(project["info"].get("project_urls") or {}).values(), project["info"].get("home_page")]
    matches = [GITHUB_URL.match(url or "") for url in urls]
    return {match[1].removesuffix(".git").lower() for match in matches if match}


def check_pypi(report, name, entry):
    project = fetch(f"https://pypi.org/pypi/{name}/json")
    if project is None:
        report.add(REVIEW, "there is no such package on PyPI")
        return
    found = publisher(name, project)
    repository = entry["repository"]
    release = f"PyPI's {project['info']['version']} release"
    if found and found[1:] == (entry["repository_id"], entry["repository_owner_id"]):
        report.add(OK, f"{release} was published from this repository")
        return
    if found:
        origin = f"{release} was published from {code(found[0])}, not from this repository"
    else:
        origin = f"{release} does not say which repository it was published from"
    if repository.lower() in linked_repositories(project):
        report.add(REVIEW, f"{origin}, but the project's PyPI page links to {code(repository)}")
    else:
        report.add(REVIEW, f"{origin}, nor does its PyPI page link to {code(repository)}")


def association(repo, login):
    """Return GitHub's public word for what ``login`` is to ``repo``, or None.

    It is only attached to what somebody posted, so read it off any issue or pull
    request of theirs there.
    """
    for issue in repo.get_issues(state="all", creator=login):
        return issue.raw_data.get("author_association")
    return None


def check_submitter(report, repo, login):
    if login.lower() == repo.owner.login.lower():
        found = "OWNER"
    else:
        try:
            found = association(repo, login)
        except GithubException as exc:
            report.add(
                REVIEW, f"could not look up what @{login} is to the repository: {exc.status}"
            )
            return
    if found in AFFILIATED:
        report.add(OK, f"GitHub lists @{login} as {code(found)} of the repository")
    elif found is None:
        report.add(
            REVIEW,
            f"@{login} never opened an issue or pull request in the repository, so GitHub does "
            "not say what they are to it",
        )
    else:
        report.add(
            REVIEW,
            f"GitHub lists @{login} only as {code(found)} of the repository; they may still be a "
            "private member of its organization",
        )


def check_uploads(report, repo, entry):
    """Check which workflow and branches may upload."""
    default = repo.default_branch
    # Ignore escapes: the registration form writes release-1.0 as release-1\.0
    others = [
        pattern
        for pattern in entry.get("branches", ["main"])
        if re.sub(r"\\([^A-Za-z0-9])", r"\1", pattern) != default
    ]
    if others:
        listed = ", ".join(map(code, others))
        report.add(
            REVIEW, f"uploads are allowed from {listed}; the default branch is {code(default)}"
        )
    else:
        report.add(OK, f"only the default branch, {code(default)}, may upload")
    try:
        repo.get_contents(entry["workflow"], ref=default)
    except GithubException as exc:
        if exc.status != 404:
            raise
        report.add(REVIEW, f"{code(entry['workflow'])} does not exist on {code(default)}")
    else:
        report.add(OK, f"{code(entry['workflow'])} exists")


def check_entry(gh, name, entry, login, taken, channel):
    """Check a new or changed entry. ``taken`` and ``channel`` hold other spellings."""
    report = Report(code(name))
    for problem in problems(name, entry):
        report.add(INVALID, problem)
    if report.findings:
        return report

    if taken.get(normalize(name), name) != name:
        report.add(INVALID, f"already registered as {code(taken[normalize(name)])}")
    spelling = channel.get(normalize(name), name)
    if spelling != name:
        report.add(INVALID, f"the channel spells this package {code(spelling)}")

    try:
        repo = gh.get_repo(entry["repository"])
    except GithubException as exc:
        if exc.status != 404:
            raise
        report.add(INVALID, f"there is no public repository {code(entry['repository'])}")
        return report
    ids = (repo.id, repo.owner.id)
    if ids != (entry["repository_id"], entry["repository_owner_id"]):
        report.add(INVALID, f"the ids of {code(entry['repository'])} are {ids[0]}, owner {ids[1]}")
        return report

    check_pypi(report, name, entry)
    check_submitter(report, repo, login)
    check_uploads(report, repo, entry)
    return report


def check_changes(gh, before, after, login, current):
    """Report on every entry that differs. ``current`` is the registry on main."""
    changed = [name for name in after if name not in before or after[name] != before[name]]
    taken = {normalize(name): name for name in {**current, **after} if name not in changed}
    channel = {}
    if changed:
        channel = {normalize(p["name"]): p["name"] for p in fetch(CHANNEL_API) or []}
    reports = []
    for name in changed:
        report = check_entry(gh, name, after[name], login, taken, channel)
        if name in before:
            report.add(REVIEW, "this changes a package that is already registered")
        taken.setdefault(normalize(name), name)
        reports.append(report)
    for name in before.keys() - after.keys():
        reports.append(Report(code(name), [(REVIEW, "this removes a registered package")]))
    return reports


def check_pull_request(gh, home, base_sha, head_sha, login):
    # Compare with where the pull request forked off: main may have moved on since,
    # and its new entries would look like removals
    comparison = home.compare(base_sha, head_sha)

    def registry_at(sha):
        return parse_registry(home.get_contents(REGISTRY, ref=sha).decoded_content)

    reports = []
    if any(file.filename != REGISTRY for file in comparison.files):
        finding = (REVIEW, f"it changes more than {code(REGISTRY)}")
        reports.append(Report("This pull request", [finding]))
    before = registry_at(comparison.merge_base_commit.sha)
    try:
        after = registry_at(head_sha)
    except (ValueError, GithubException) as exc:
        reason = "it is missing" if isinstance(exc, GithubException) else exc
        return [Report(code(REGISTRY), [(INVALID, f"cannot be read: {code(reason)}")])]
    current = parse_registry(REGISTRY_FILE.read_text())
    return reports + check_changes(gh, before, after, login, current)


def verdict(reports, approved):
    """Return whether the check passes, and why."""
    levels = {level for report in reports for level, _ in report.findings}
    if INVALID in levels:
        return False, "There are mistakes to fix; the label does not override these."
    if REVIEW not in levels:
        return True, "Everything checks out."
    if approved:
        return True, f"A maintainer reviewed this and applied {code(APPROVAL_LABEL)}."
    return False, (
        f"Not everything could be confirmed automatically. Once a maintainer is satisfied with "
        f"the points marked {REVIEW}, applying the {code(APPROVAL_LABEL)} label turns this green."
    )


def summarize(reports, passed, reason, head_sha):
    lines = [f"## Trusted publishing registration {OK if passed else REVIEW}", "", reason]
    for report in reports:
        lines += ["", f"### {report.title}", ""]
        lines += [f"- {level} {text}" for level, text in report.findings]
    lines += ["", f"Checked at {head_sha}."]
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("event", type=Path, help="the pull_request_target event, as JSON")
    args = parser.parse_args(argv)

    event = json.loads(args.event.read_text())
    gh = Github(auth=Auth.Token(os.environ["GITHUB_TOKEN"]))
    home = gh.get_repo(event["repository"]["full_name"])
    pull = home.get_pull(event["number"])
    head_sha = event["pull_request"]["head"]["sha"]

    approved = APPROVAL_LABEL in {label.name for label in pull.labels}
    if approved and event["action"] in ("synchronize", "reopened"):
        # The approval was for what was there before
        pull.remove_from_labels(APPROVAL_LABEL)
        approved = False

    reports = check_pull_request(
        gh,
        home,
        event["pull_request"]["base"]["sha"],
        head_sha,
        event["pull_request"]["user"]["login"],
    )
    passed, reason = verdict(reports, approved)
    summary = summarize(reports, passed, reason, head_sha)
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as fid:
            fid.write(summary + "\n")
    if not passed:
        print(f"::error title=Trusted publishing registration::{reason} See the job summary.")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
