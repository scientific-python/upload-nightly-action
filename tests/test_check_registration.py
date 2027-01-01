#!/usr/bin/env python
"""Tests for ``tools/check_registration.py``: what goes green, and what must not."""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))

import check_registration as cr

ENTRY = {
    "repository": "ipython/ipython",
    "repository_id": 658518,
    "repository_owner_id": 230453,
    "workflow": ".github/workflows/nightly-wheel-build.yml",
}
SAME_REPOSITORY = ("ipython/ipython", 658518, 230453)


def check(monkeypatch, after, before=None, association="MEMBER", publisher=SAME_REPOSITORY):
    """Check a change to the registry, with PyPI and GitHub stubbed out."""
    project = {"info": {"version": "1", "project_urls": {}}, "urls": []}
    channel = [{"name": "ipython"}, {"name": "Cython"}]
    monkeypatch.setattr(cr, "fetch", lambda url: channel if url == cr.CHANNEL_API else project)
    monkeypatch.setattr(cr, "publisher", lambda name, project: publisher)
    repo = SimpleNamespace(
        id=658518,
        owner=SimpleNamespace(id=230453, login="ipython"),
        default_branch="main",
        get_issues=lambda **kwargs: (
            [SimpleNamespace(raw_data={"author_association": association})] if association else []
        ),
        get_contents=lambda path, ref: None,
    )
    gh = SimpleNamespace(get_repo=lambda name: repo)
    before = before or {}
    return cr.check_changes(gh, before, after, "someone", before)


def passes(reports):
    """Whether the check is green (without the label, with it)."""
    return cr.verdict(reports, approved=False)[0], cr.verdict(reports, approved=True)[0]


def test_confirmed_registration_is_green(monkeypatch):
    assert passes(check(monkeypatch, {"ipython": ENTRY})) == (True, True)


@pytest.mark.parametrize(
    "change",
    [
        {"association": "CONTRIBUTOR"},
        {"association": None},
        {"publisher": None},
        # Sharing an owner is not enough: pydata and scikit-hep own unrelated packages
        {"publisher": ("ipython/other", 1, 230453)},
        {"after": {"ipython": {**ENTRY, "branches": ["main", ".*"]}}},
        {"before": {"ipython": {**ENTRY, "environment": "nightly"}}},
        {"before": {"ipython": ENTRY}, "after": {}},
    ],
)
def test_unconfirmed_needs_the_label(monkeypatch, change):
    assert passes(check(monkeypatch, **{"after": {"ipython": ENTRY}, **change})) == (False, True)


@pytest.mark.parametrize(
    "after",
    [
        {"ipython": {**ENTRY, "repository_id": 1}},
        {"ipython": {**ENTRY, "branch": ["main"]}},
        {"cython": ENTRY},  # the channel has Cython
    ],
)
def test_mistakes_cannot_be_approved(monkeypatch, after):
    assert passes(check(monkeypatch, after)) == (False, False)


@pytest.mark.parametrize(("action", "code"), [("labeled", 0), ("synchronize", 1)])
def test_new_commits_take_the_approval_off(monkeypatch, tmp_path, action, code):
    removed = []
    pull = SimpleNamespace(
        labels=[SimpleNamespace(name=cr.APPROVAL_LABEL)], remove_from_labels=removed.append
    )
    home = SimpleNamespace(get_pull=lambda number: pull)
    monkeypatch.setattr(cr, "Github", lambda auth: SimpleNamespace(get_repo=lambda name: home))
    needs_review = [cr.Report("x", [(cr.REVIEW, "y")])]
    monkeypatch.setattr(cr, "check_pull_request", lambda *args: needs_review)
    monkeypatch.setenv("GITHUB_TOKEN", "x")
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    refs = {"head": {"sha": "a"}, "base": {"sha": "b"}, "user": {"login": "someone"}}
    event = {"action": action, "number": 1, "repository": {"full_name": "o/r"}}
    path = tmp_path / "event.json"
    path.write_text(json.dumps({**event, "pull_request": refs}))
    assert cr.main([str(path)]) == code
    assert bool(removed) == bool(code)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
