"""RFC 8628 device authorization login flow in auth_login.py."""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import types
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parent.parent
_PACKAGE = "index_network_auth_login_under_test"


def _load_auth_login():
    package = types.ModuleType(_PACKAGE)
    package.__path__ = [str(_ROOT)]
    sys.modules[_PACKAGE] = package

    env_stub = types.ModuleType(f"{_PACKAGE}.env_transport")
    env_stub.api_origin = lambda: "https://protocol.index.network"
    env_stub.upsert_index_env = mock.MagicMock()
    env_stub.remove_index_env = mock.MagicMock()
    env_stub.remember_api_origin = mock.MagicMock()
    sys.modules[env_stub.__name__] = env_stub

    transport_stub = types.ModuleType(f"{_PACKAGE}.transport")
    transport_stub.reset_transport = mock.MagicMock()
    sys.modules[transport_stub.__name__] = transport_stub

    mcp_stub = types.ModuleType(f"{_PACKAGE}.mcp")
    mcp_stub.sync_index_mcp = mock.MagicMock()
    sys.modules[mcp_stub.__name__] = mcp_stub

    spec = importlib.util.spec_from_file_location(f"{_PACKAGE}.auth_login", _ROOT / "auth_login.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class _FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._raw = json.dumps(payload).encode("utf-8")
        self.status = 200

    def read(self) -> bytes:
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def _http_error(code: int, payload: dict) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        url="https://protocol.index.network/api/auth/device/token",
        code=code,
        msg="Bad Request",
        hdrs={},
        fp=io.BytesIO(json.dumps(payload).encode("utf-8")),
    )


class AuthLoginTest(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = _load_auth_login()
        self.mod.cancel_login()

    def test_start_and_poll_until_approved(self) -> None:
        code_resp = _FakeResponse({
            "device_code": "dev-secret-123",
            "user_code": "abcd1234",
            "expires_in": 300,
            "interval": 1,
        })
        token_resp = _FakeResponse({"access_token": "sess-token-xyz"})

        with mock.patch("urllib.request.urlopen", return_value=code_resp):
            started = self.mod.start_login("https://index.network")

        self.assertEqual(started["userCode"], "ABCD-1234")
        self.assertEqual(started["verificationUri"], "https://index.network/device")
        self.assertEqual(started["authUrl"], "https://index.network/device?user_code=ABCD-1234")

        with mock.patch("urllib.request.urlopen", side_effect=_http_error(400, {"error": "authorization_pending"})):
            self.assertEqual(self.mod.poll_status(), {"status": "pending"})

        # Immediate follow-up within interval returns pending without hitting upstream.
        with mock.patch("urllib.request.urlopen") as urlopen:
            self.assertEqual(self.mod.poll_status(), {"status": "pending"})
            urlopen.assert_not_called()

        # Advance past next_poll_at and approve.
        self.mod._session.next_poll_at = 0.0
        with mock.patch("urllib.request.urlopen", return_value=token_resp), \
                mock.patch.object(self.mod, "persist_session_token") as persist:
            self.assertEqual(self.mod.poll_status(), {"status": "success"})
            persist.assert_called_once_with("sess-token-xyz")

        self.assertEqual(self.mod.poll_status(), {"status": "idle"})

    def test_slow_down_backs_off_without_failing(self) -> None:
        code_resp = _FakeResponse({"device_code": "dev-1", "user_code": "WXYZ9876", "expires_in": 300, "interval": 1})
        with mock.patch("urllib.request.urlopen", return_value=code_resp):
            self.mod.start_login("https://index.network")
        initial_interval = self.mod._session.interval

        with mock.patch("urllib.request.urlopen", side_effect=_http_error(400, {"error": "slow_down"})):
            self.assertEqual(self.mod.poll_status(), {"status": "pending"})
        self.assertGreater(self.mod._session.interval, initial_interval)

    def test_access_denied_fails_and_clears_session(self) -> None:
        code_resp = _FakeResponse({"device_code": "dev-2", "user_code": "WXYZ9876", "expires_in": 300, "interval": 1})
        with mock.patch("urllib.request.urlopen", return_value=code_resp):
            self.mod.start_login("https://index.network")

        with mock.patch("urllib.request.urlopen", side_effect=_http_error(400, {"error": "access_denied"})):
            res = self.mod.poll_status()
        self.assertEqual(res["status"], "failed")
        self.assertIn("denied", res["error"].lower())
        self.assertEqual(self.mod.poll_status(), {"status": "idle"})

    def test_cancel_login_resets_to_idle(self) -> None:
        code_resp = _FakeResponse({"device_code": "dev-3", "user_code": "WXYZ9876", "expires_in": 300, "interval": 1})
        with mock.patch("urllib.request.urlopen", return_value=code_resp):
            self.mod.start_login("https://index.network")
        self.mod.cancel_login()
        self.assertEqual(self.mod.poll_status(), {"status": "idle"})


if __name__ == "__main__":
    unittest.main()
