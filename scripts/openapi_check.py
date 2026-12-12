"""Refresh openapi.yaml at the repo root when the upstream dashboard gets a new release.

The dashboard publishes two things this check uses:

- ``https://dashboard.kirkhillcoop.org/api/docs/openapi.yaml`` -- the spec,
  read with an API key in ``Authorization: Bearer …``.
- ``https://dashboard.kirkhillcoop.org/`` -- an HTML page carrying
  ``data-release-id="<UTC timestamp>-<git sha>"``, a build stamp that changes
  exactly when the dashboard is redeployed.

``.github/openapi-release-id`` records the release the committed spec was last
synced against, so a daily run costs one small page fetch while nothing moves.
When the stamp changes, the spec is downloaded and compared with the committed
copy. Only a *content* difference counts: the committed file is byte-identical
to upstream only after a sync, so reformatting alone must not open a PR.

A content difference is then classified for the PR body:

- **New features** -- endpoints, schemas, properties, fields that became
  required, response/parameter components, an ``info.version`` bump.
- **Documentation only** -- descriptions and prose. Still synced (the file
  should track upstream), but labelled so nobody hunts for an endpoint that
  is not there.

This script only writes files locally. Committing, pushing and opening the PR
is the workflow's job (``.github/workflows/openapi-check.yml``), which also runs
``tests/test_openapi_contract.py`` against the refreshed spec and reports the
result in the PR body.

The dashboard stopped serving the spec anonymously in its 2026-10-23 release,
and its 2026-12 release moved the spec to ``/api/docs/openapi.yaml`` and
replaced the sign-in session with an API key: an unauthenticated request is
answered ``401 {"message": "Use an API key in the Authorization: Bearer
header."}``. The key comes from ``KH_API_KEY`` in the environment (a
repository secret) and is sent as ``Authorization: Bearer …``; its value is
never printed or written down.

The spec is also fetched conditionally: ``If-None-Match`` carries the ETag
recorded in ``.github/openapi-etag``, so a spec that has not changed answers
``304 Not Modified`` and is not downloaded again. Either way the body is
checked before it reaches the YAML parser, so an HTML page or an auth gate
fails with an explicit message instead of a PyYAML scanner error pointing at
a ``<script>`` block.

Run ``python scripts/openapi_check.py check --dry-run`` to see what would
change without touching anything.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
SPEC_FILE = ROOT / "openapi.yaml"
RELEASE_FILE = ROOT / ".github" / "openapi-release-id"
ETAG_FILE = ROOT / ".github" / "openapi-etag"
BASE_URL = "https://dashboard.kirkhillcoop.org"
HOME_URL = f"{BASE_URL}/"
DOCS_URL = f"{BASE_URL}/api/docs"
SPEC_URL = f"{DOCS_URL}/openapi.yaml"
KEY_ENV = "KH_API_KEY"
RELEASE_RE = re.compile(r'data-release-id="([^"]+)"')
HTTP_METHODS = ("get", "post", "put", "patch", "delete", "head", "options")


@dataclass(frozen=True)
class HttpResponse:
    """A fetch, after redirects, with enough context to explain a bad body."""

    url: str
    final_url: str
    status: int
    content_type: str
    body: str
    etag: str = ""

    @property
    def looks_like_html(self) -> bool:
        if self.content_type in ("text/html", "application/xhtml+xml"):
            return True
        return self.body.lstrip().startswith("<")


def _open(request: urllib.request.Request) -> HttpResponse:
    """Perform ``request``. An HTTP error is returned, not raised: the body explains it."""
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return HttpResponse(
                url=request.full_url,
                final_url=response.geturl(),
                status=response.status,
                content_type=response.headers.get_content_type(),
                body=response.read().decode("utf-8"),
                etag=response.headers.get("ETag", ""),
            )
    except urllib.error.HTTPError as error:
        return HttpResponse(
            url=request.full_url,
            final_url=error.geturl(),
            status=error.code,
            content_type=error.headers.get_content_type() if error.headers else "",
            body=error.read().decode("utf-8", errors="replace"),
            etag=error.headers.get("ETag", "") if error.headers else "",
        )
    except (urllib.error.URLError, TimeoutError, UnicodeDecodeError) as error:
        # A transport problem must fail the run loudly: silently reporting "no
        # change" on an unreachable API is how drift goes unnoticed.
        raise SystemExit(f"Could not fetch {request.full_url}: {error}") from error


def http_get(url: str, headers: dict[str, str] | None = None) -> HttpResponse:
    request = urllib.request.Request(url, headers={"User-Agent": "kirkhill-openapi-check/1.0", **(headers or {})})
    return _open(request)


def api_key() -> str:
    """The dashboard API key, read from the environment.

    ``KH_API_KEY`` is a repository secret, so the value is never printed,
    logged or written to a file. A missing key fails here, before any request,
    so a run that cannot authenticate says so on the day it happens rather
    than the next time upstream ships.
    """
    key = os.environ.get(KEY_ENV, "").strip()
    if not key:
        raise SystemExit(
            f"{KEY_ENV} is not set. Create a key in the dashboard under "
            f"Account -> API keys and store it as a repository secret named {KEY_ENV}; "
            "the daily sync cannot read the spec without it."
        )
    return key


def _message(body: str) -> str:
    """The human-readable part of an upstream JSON error, if there is one."""
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return ""
    if not isinstance(payload, dict):
        return ""
    message = payload.get("message")
    return message if isinstance(message, str) else ""


def _spec_unavailable(response: HttpResponse) -> str:
    """Explain, in one line, why the spec could not be read as YAML."""
    details = f"{SPEC_URL} answered {response.status}"
    if response.content_type:
        details += f" ({response.content_type})"
    if response.final_url != SPEC_URL:
        details += f" after redirecting to {response.final_url}"
    # Upstream's own words, quoted verbatim: the trailing period is theirs.
    message = _message(response.body)
    if message:
        details += f' with "{message}"'
    if response.status in (401, 403):
        return (
            f"The upstream spec refused the API key: {details}. "
            f"Check the {KEY_ENV} repository secret -- a key expires after 90 days "
            "of inactivity and must be reactivated in the dashboard account settings."
        )
    if response.status == 423:
        return (
            f"The upstream API is held until the dashboard password is changed: {details}. "
            "Change it in the dashboard account settings, then refresh the key."
        )
    return (
        f"The upstream spec could not be read: {details}, so there is nothing to parse. "
        f"Check the {KEY_ENV} secret and the {SPEC_URL} path, which the dashboard "
        "moved in its 2026-12 release."
    )


def fetch_release_id() -> str:
    response = http_get(HOME_URL)
    match = RELEASE_RE.search(response.body)
    if not match:
        raise SystemExit(
            f"No data-release-id found at {response.final_url} "
            f"(HTTP {response.status}, {response.content_type or 'no content type'}); "
            "the upstream home page may have changed shape."
        )
    return match.group(1)


def fetch_spec_text(*, etag: str = "") -> HttpResponse:
    """Fetch the upstream spec, returning the response rather than the body.

    The key goes out as ``Authorization: Bearer …`` on every call, and
    ``If-None-Match`` carries the last recorded ETag when we have one, so a
    spec that has not changed answers ``304 Not Modified`` and is not
    downloaded again. The body is still guarded: a redirect to the dashboard
    home page reached ``yaml.safe_load`` once and failed inside an inline
    ``<script>`` block with a scanner error that hid the real cause (the auth
    gate), so anything that is not a 200 with a YAML body is refused here.
    """
    headers = {"Authorization": f"Bearer {api_key()}"}
    if etag:
        headers["If-None-Match"] = etag
    response = http_get(SPEC_URL, headers=headers)
    if response.status == 304:
        return response
    if response.status != 200 or response.looks_like_html:
        raise SystemExit(_spec_unavailable(response))
    return response


def read_recorded_release() -> str:
    return RELEASE_FILE.read_text(encoding="utf-8").strip() if RELEASE_FILE.exists() else ""


def read_recorded_etag() -> str:
    return ETAG_FILE.read_text(encoding="utf-8").strip() if ETAG_FILE.exists() else ""


def record_etag(value: str) -> None:
    """Remember the ETag of the spec we last saw, for the next If-None-Match.

    Nothing is written when upstream sends no ETag: an empty file would be
    worse than no file, since it would suppress the conditional request
    without ever satisfying it.
    """
    if value:
        ETAG_FILE.write_text(f"{value}\n", encoding="utf-8")


def parse_spec(text: str, label: str) -> dict:
    if text.lstrip().startswith("<"):
        raise SystemExit(f"{label} is HTML, not YAML: it starts with {text.lstrip()[:40]!r}.")
    try:
        spec = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise SystemExit(f"{label} is not valid YAML: {error}") from error
    if not isinstance(spec, dict) or "paths" not in spec:
        raise SystemExit(f"{label} does not look like an OpenAPI document (no 'paths').")
    return spec


def _components(spec: dict, kind: str) -> dict:
    return (spec.get("components") or {}).get(kind) or {}


def _names(items: set | dict) -> list[str]:
    return sorted(items)


def _tick(names: list[str]) -> str:
    return ", ".join(f"`{name}`" for name in names)


def operations(spec: dict) -> set[str]:
    """Every ``METHOD path`` pair the document defines."""
    found: set[str] = set()
    for path, item in (spec.get("paths") or {}).items():
        if not isinstance(item, dict):
            continue
        for key in item:
            if key.lower() in HTTP_METHODS:
                found.add(f"{key.upper()} {path}")
    return found


def describe_features(old: dict, new: dict) -> list[str]:
    """What a reader would call new features, in the order they'd care about."""
    features: list[str] = []

    old_ops, new_ops = operations(old), operations(new)
    features += [f"New endpoint: `{op}`" for op in _names(new_ops - old_ops)]
    features += [f"Removed endpoint: `{op}`" for op in _names(old_ops - new_ops)]

    old_schemas, new_schemas = _components(old, "schemas"), _components(new, "schemas")
    features += [f"New schema: `{name}`" for name in _names(set(new_schemas) - set(old_schemas))]
    features += [f"Removed schema: `{name}`" for name in _names(set(old_schemas) - set(new_schemas))]

    for name in _names(set(old_schemas) & set(new_schemas)):
        old_props = set((old_schemas[name] or {}).get("properties") or {})
        new_props = set((new_schemas[name] or {}).get("properties") or {})
        added, removed = _names(new_props - old_props), _names(old_props - new_props)
        if added:
            features.append(f"`{name}` gained properties: {_tick(added)}")
        if removed:
            features.append(f"`{name}` dropped properties: {_tick(removed)}")
        old_required = set((old_schemas[name] or {}).get("required") or [])
        new_required = set((new_schemas[name] or {}).get("required") or [])
        now_required, no_longer = _names(new_required - old_required), _names(old_required - new_required)
        if now_required:
            # Called out explicitly: a field that became required breaks any
            # fixture or payload pinned to the old shape, which is exactly
            # what tests/test_openapi_contract.py asserts.
            features.append(f"`{name}` now requires: {_tick(now_required)}")
        if no_longer:
            features.append(f"`{name}` no longer requires: {_tick(no_longer)}")

    for kind, label in (("responses", "response"), ("parameters", "parameter")):
        old_items, new_items = _components(old, kind), _components(new, kind)
        features += [f"New {label} component: `{name}`" for name in _names(set(new_items) - set(old_items))]
        features += [f"Removed {label} component: `{name}`" for name in _names(set(old_items) - set(new_items))]

    old_version = (old.get("info") or {}).get("version")
    new_version = (new.get("info") or {}).get("version")
    if old_version != new_version:
        features.append(f"Spec `info.version` bumped: {old_version} -> {new_version}")

    return features


def render_summary(*, new_release: str, old_release: str, features: list[str], old_lines: int, new_lines: int) -> str:
    """PR body up to (but not including) the contract-test section.

    The workflow appends the test result: it can only run the test after this
    script has written the refreshed spec.
    """
    lines = [
        "## Sync `openapi.yaml` from the upstream dashboard",
        "",
        f"- Upstream release: `{new_release}`",
        f"- Previously recorded: `{old_release}`" if old_release else "- Previously recorded: *none*",
        f"- Spec: {SPEC_URL}",
        f"- `openapi.yaml`: {old_lines} -> {new_lines} lines",
        "",
    ]
    if features:
        lines += ["### New features", ""]
        lines += [f"- {feature}" for feature in features]
    else:
        lines += [
            "### Documentation only",
            "",
            "No new endpoints, schemas, properties or response components -- only descriptions changed.",
        ]
    lines += [
        "",
        "### Files in this PR",
        "",
        "- `openapi.yaml` -- refreshed from upstream",
        "- `.github/openapi-release-id` -- records the release this sync came from",
        "",
        # Ends on a blank line: the workflow appends the "### Contract test"
        # heading directly after this file, so without it the heading lands
        # glued to the last bullet.
        "",
    ]
    return "\n".join(lines)


def write_outputs(path: Path | None, values: dict[str, str]) -> None:
    """Append ``key=value`` lines for GitHub Actions, if asked to."""
    if path is None:
        return
    with path.open("a", encoding="utf-8") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")


def run_check(*, dry_run: bool, summary: Path | None, github_output: Path | None) -> None:
    # Read the key first, even when the release id has not moved: a missing or
    # expired key should be reported on the day it happens, not the next time
    # upstream ships.
    api_key()

    new_release = fetch_release_id()
    old_release = read_recorded_release()
    print(f"Upstream release: {new_release}")
    print(f"Recorded release: {old_release or '(none recorded)'}")

    # The release id is only a cheap early exit -- it also moves for
    # front-end-only deploys, so the spec content is what decides whether
    # there is anything to sync. The id is recorded only when it is.
    if old_release == new_release:
        print("No new upstream release; nothing to do.")
        write_outputs(github_output, {"changed": "false", "release": new_release})
        return

    # The ETag is the second gate: a deploy that moved the stamp but not the
    # spec answers 304 here, so the document is not downloaded again.
    etag = read_recorded_etag()
    response = fetch_spec_text(etag=etag)
    if response.status == 304:
        print(f"Release {new_release} moved; the spec content is unchanged (ETag {etag}).")
        write_outputs(github_output, {"changed": "false", "release": new_release})
        return

    new_text = response.body
    new_spec = parse_spec(new_text, "The upstream spec")
    old_text = SPEC_FILE.read_text(encoding="utf-8")
    old_spec = parse_spec(old_text, "openapi.yaml")

    if new_spec == old_spec:
        # Compare parsed documents, not bytes: upstream may reformat without
        # changing meaning, and a formatting-only PR is noise.
        print(f"Release {new_release} changed the build but not the spec content; nothing to sync.")
        if not dry_run:
            record_etag(response.etag)
        write_outputs(github_output, {"changed": "false", "release": new_release})
        return

    features = describe_features(old_spec, new_spec)
    old_lines, new_lines = len(old_text.splitlines()), len(new_text.splitlines())
    kind = "New features" if features else "Documentation-only changes"
    print(f"Spec content changed ({old_lines} -> {new_lines} lines): {kind}")
    for feature in features:
        print(f"- {feature}")

    summary_text = render_summary(
        new_release=new_release,
        old_release=old_release,
        features=features,
        old_lines=old_lines,
        new_lines=new_lines,
    )
    if summary is not None:
        summary.write_text(summary_text, encoding="utf-8")
        print(f"Wrote summary to {summary}")

    if dry_run:
        print("Dry run: openapi.yaml, the release record and the ETag were left untouched.")
    else:
        SPEC_FILE.write_text(new_text, encoding="utf-8")
        RELEASE_FILE.write_text(f"{new_release}\n", encoding="utf-8")
        record_etag(response.etag)
        print(f"Refreshed {SPEC_FILE} and recorded release {new_release}.")

    write_outputs(
        github_output, {"changed": "true", "features": "true" if features else "false", "release": new_release}
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync openapi.yaml from the upstream dashboard release.")
    subparsers = parser.add_subparsers(dest="command", required=True)
    check_parser = subparsers.add_parser(
        "check",
        help="Detect a new upstream release and refresh openapi.yaml if its content changed.",
    )
    check_parser.add_argument("--dry-run", action="store_true", help="Report changes without writing any file.")
    check_parser.add_argument("--summary", type=Path, help="Write the PR-body markdown summary to this path.")
    check_parser.add_argument("--github-output", type=Path, help="Append changed/features/release outputs for Actions.")
    args = parser.parse_args()

    if args.command == "check":
        run_check(dry_run=args.dry_run, summary=args.summary, github_output=args.github_output)
        return

    raise SystemExit(f"Unknown command: {args.command}")


if __name__ == "__main__":
    main()
