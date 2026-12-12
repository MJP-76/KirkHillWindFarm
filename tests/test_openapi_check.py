"""Tests for the fetch guard and the two gates in scripts/openapi_check.py.

The dashboard stopped serving the spec anonymously in its 2026-10-23 release
and, in its 2026-12 release, moved it to ``/api/docs/openapi.yaml`` behind an
API key: an unauthenticated request answers
``401 {"message": "Use an API key in the Authorization: Bearer header."}``.

These tests pin the guard -- HTML, a redirect away from the spec and a non-200
status must all be reported as a named failure rather than a PyYAML scanner
error -- and the two gates that decide whether the spec is fetched at all: the
release stamp on the home page, then the ETag recorded for the last spec we
saw. The API key itself is never asserted on, only that it is read, sent and
never written down.
"""

from __future__ import annotations

import importlib.util
import sys
from email.message import Message
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest

ROOT = Path(__file__).parent.parent
HOME_URL = "https://dashboard.kirkhillcoop.org/"
KEY_BODY = '{"message":"Use an API key in the Authorization: Bearer header."}'
SPEC_BODY = "openapi: 3.1.0\npaths: {}\n"
OLD_RELEASE = "20261008T151851Z-ce4aaa47b8cd"
NEW_RELEASE = "20261212T172311Z-99f4a2f4b471"


def _load_openapi_check():
    """Import scripts/openapi_check.py without requiring it to be a package."""
    spec = importlib.util.spec_from_file_location("openapi_check", ROOT / "scripts" / "openapi_check.py")
    module = importlib.util.module_from_spec(spec)
    # The module must be importable by name for dataclasses to resolve its
    # string annotations (``from __future__ import annotations``).
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def checker():
    return _load_openapi_check()


def _response(checker, *, status=200, content_type="application/yaml", body=SPEC_BODY, final_url=None, etag=""):
    return checker.HttpResponse(
        url=checker.SPEC_URL,
        final_url=final_url or checker.SPEC_URL,
        status=status,
        content_type=content_type,
        body=body,
        etag=etag,
    )


class TestApiKey:
    def test_a_missing_key_is_named_instead_of_failing_later(self, checker, monkeypatch):
        monkeypatch.delenv(checker.KEY_ENV, raising=False)

        with pytest.raises(SystemExit) as excinfo:
            checker.api_key()

        message = str(excinfo.value)
        assert "KH_API_KEY is not set" in message
        assert "Account -> API keys" in message

    def test_the_key_is_read_stripped(self, checker, monkeypatch):
        monkeypatch.setenv(checker.KEY_ENV, "  kh_live_example  \n")

        assert checker.api_key() == "kh_live_example"

    def test_run_check_reads_the_key_before_it_fetches_anything(self, checker, monkeypatch):
        monkeypatch.delenv(checker.KEY_ENV, raising=False)
        monkeypatch.setattr(
            checker,
            "fetch_release_id",
            lambda: pytest.fail("the release id must not be fetched without a key"),
        )

        with pytest.raises(SystemExit, match="KH_API_KEY is not set"):
            checker.run_check(dry_run=True, summary=None, github_output=None)


class TestFetchSpecGuard:
    def test_an_upstream_401_is_reported_with_its_own_message(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: _response(checker, status=401, content_type="application/json", body=KEY_BODY),
        )

        with pytest.raises(SystemExit) as excinfo:
            checker.fetch_spec_text()

        message = str(excinfo.value)
        assert "refused the API key" in message
        assert "401" in message
        assert "Use an API key in the Authorization: Bearer header." in message
        assert "KH_API_KEY" in message
        # The key itself must never appear in a failure message.
        assert "kh_live_example" not in message

    def test_a_blocked_account_is_reported_as_the_password_gate(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: _response(checker, status=423, content_type="application/json", body="{}"),
        )

        with pytest.raises(SystemExit, match="dashboard password"):
            checker.fetch_spec_text()

    def test_redirect_to_the_home_page_is_reported_with_the_final_url(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: _response(
                checker,
                status=200,
                content_type="text/html",
                body="<!doctype html><html><head><title>Dashboard</title></head></html>",
                final_url=HOME_URL,
            ),
        )

        with pytest.raises(SystemExit) as excinfo:
            checker.fetch_spec_text()

        message = str(excinfo.value)
        assert "text/html" in message
        assert f"after redirecting to {HOME_URL}" in message

    def test_html_is_refused_even_when_it_is_labelled_yaml(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker, "http_get", lambda url, headers=None: _response(checker, body="<!doctype html><html></html>")
        )

        with pytest.raises(SystemExit) as excinfo:
            checker.fetch_spec_text()

        assert "could not be read" in str(excinfo.value)

    def test_yaml_is_returned_as_the_response(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(checker, "http_get", lambda url, headers=None: _response(checker))

        response = checker.fetch_spec_text()

        assert response.status == 200
        assert response.body == SPEC_BODY

    def test_the_key_and_the_recorded_etag_are_both_sent(self, checker, monkeypatch):
        captured = {}
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: captured.update(headers=headers) or _response(checker),
        )

        checker.fetch_spec_text(etag='"spec-v2"')

        assert captured["headers"] == {
            "Authorization": "Bearer kh_live_example",
            "If-None-Match": '"spec-v2"',
        }

    def test_no_etag_is_sent_when_none_is_recorded(self, checker, monkeypatch):
        captured = {}
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: captured.update(headers=headers) or _response(checker),
        )

        checker.fetch_spec_text()

        assert captured["headers"] == {"Authorization": "Bearer kh_live_example"}

    def test_a_304_is_returned_as_is(self, checker, monkeypatch):
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: _response(checker, status=304, content_type="", body="", etag='"spec-v2"'),
        )

        response = checker.fetch_spec_text(etag='"spec-v2"')

        assert response.status == 304
        assert response.body == ""


class TestHttpGet:
    def test_an_http_error_is_returned_as_a_response(self, checker, monkeypatch):
        headers = Message()
        headers["Content-Type"] = "application/json"
        error = HTTPError(checker.SPEC_URL, 401, "Unauthorized", headers, BytesIO(KEY_BODY.encode()))
        monkeypatch.setattr(
            checker.urllib.request,
            "urlopen",
            lambda request, timeout: (_ for _ in ()).throw(error),
        )

        response = checker.http_get(checker.SPEC_URL)

        assert response.status == 401
        assert response.content_type == "application/json"
        assert response.body == KEY_BODY

    def test_a_transport_error_still_fails_loudly(self, checker, monkeypatch):
        monkeypatch.setattr(
            checker.urllib.request,
            "urlopen",
            lambda request, timeout: (_ for _ in ()).throw(URLError("unreachable")),
        )

        with pytest.raises(SystemExit, match="Could not fetch"):
            checker.http_get(checker.SPEC_URL)


class TestEtagRecord:
    def test_the_etag_is_recorded_with_a_trailing_newline(self, checker, monkeypatch, tmp_path):
        monkeypatch.setattr(checker, "ETAG_FILE", tmp_path / "openapi-etag")

        checker.record_etag('"spec-v2"')

        assert (tmp_path / "openapi-etag").read_text(encoding="utf-8") == '"spec-v2"\n'
        assert checker.read_recorded_etag() == '"spec-v2"'

    def test_no_etag_is_recorded_when_upstream_sends_none(self, checker, monkeypatch, tmp_path):
        monkeypatch.setattr(checker, "ETAG_FILE", tmp_path / "openapi-etag")

        checker.record_etag("")

        assert not (tmp_path / "openapi-etag").exists()
        assert checker.read_recorded_etag() == ""

    def test_a_missing_record_reads_as_no_etag(self, checker, monkeypatch, tmp_path):
        monkeypatch.setattr(checker, "ETAG_FILE", tmp_path / "openapi-etag")

        assert checker.read_recorded_etag() == ""


class TestEtagGate:
    """The run_check path: what is written when the spec has not changed."""

    @pytest.fixture
    def sandbox(self, checker, monkeypatch, tmp_path):
        monkeypatch.setattr(checker, "SPEC_FILE", tmp_path / "openapi.yaml")
        monkeypatch.setattr(checker, "RELEASE_FILE", tmp_path / "openapi-release-id")
        monkeypatch.setattr(checker, "ETAG_FILE", tmp_path / "openapi-etag")
        monkeypatch.setattr(checker, "api_key", lambda: "kh_live_example")
        monkeypatch.setattr(checker, "fetch_release_id", lambda: NEW_RELEASE)
        monkeypatch.setattr(checker, "read_recorded_release", lambda: OLD_RELEASE)
        return tmp_path

    def test_a_304_writes_nothing_and_reports_no_change(self, checker, sandbox, monkeypatch):
        monkeypatch.setattr(checker, "read_recorded_etag", lambda: '"spec-v2"')
        requested = {}
        monkeypatch.setattr(
            checker,
            "fetch_spec_text",
            lambda etag="": requested.update(etag=etag) or _response(checker, status=304, content_type="", body=""),
        )
        outputs = sandbox / "outputs.txt"

        checker.run_check(dry_run=False, summary=None, github_output=outputs)

        assert requested["etag"] == '"spec-v2"'
        assert outputs.read_text(encoding="utf-8") == f"changed=false\nrelease={NEW_RELEASE}\n"
        assert list(sandbox.glob("openapi*")) == []

    def test_unchanged_content_records_the_new_etag_without_a_pr(self, checker, sandbox, monkeypatch):
        (sandbox / "openapi.yaml").write_text(SPEC_BODY, encoding="utf-8")
        (sandbox / "openapi-release-id").write_text(f"{OLD_RELEASE}\n", encoding="utf-8")
        monkeypatch.setattr(checker, "read_recorded_etag", lambda: '"spec-v1"')
        monkeypatch.setattr(
            checker,
            "fetch_spec_text",
            lambda etag="": _response(checker, etag='"spec-v2"'),
        )
        outputs = sandbox / "outputs.txt"

        checker.run_check(dry_run=False, summary=None, github_output=outputs)

        assert outputs.read_text(encoding="utf-8") == f"changed=false\nrelease={NEW_RELEASE}\n"
        assert (sandbox / "openapi-etag").read_text(encoding="utf-8") == '"spec-v2"\n'
        # Nothing is synced, so the release record must not move either.
        assert (sandbox / "openapi-release-id").read_text(encoding="utf-8") == f"{OLD_RELEASE}\n"

    def test_a_dry_run_leaves_the_recorded_etag_alone(self, checker, sandbox, monkeypatch):
        (sandbox / "openapi.yaml").write_text(SPEC_BODY, encoding="utf-8")
        (sandbox / "openapi-release-id").write_text(f"{OLD_RELEASE}\n", encoding="utf-8")
        monkeypatch.setattr(checker, "read_recorded_etag", lambda: "")
        monkeypatch.setattr(
            checker,
            "fetch_spec_text",
            lambda etag="": _response(checker, etag='"spec-v2"'),
        )
        outputs = sandbox / "outputs.txt"

        checker.run_check(dry_run=True, summary=None, github_output=outputs)

        assert not (sandbox / "openapi-etag").exists()


class TestReleaseStamp:
    def test_the_stamp_is_still_read_from_the_home_page(self, checker, monkeypatch):
        monkeypatch.setattr(
            checker,
            "http_get",
            lambda url, headers=None: checker.HttpResponse(
                url=url,
                final_url=HOME_URL,
                status=200,
                content_type="text/html",
                body=f'<html data-release-id="{NEW_RELEASE}">',
            ),
        )

        assert checker.fetch_release_id() == NEW_RELEASE


class TestParseSpec:
    def test_html_fails_as_html_not_as_a_yaml_scanner_error(self, checker):
        with pytest.raises(SystemExit) as excinfo:
            checker.parse_spec("<!doctype html>\n<html></html>", "The upstream spec")

        assert "is HTML, not YAML" in str(excinfo.value)
