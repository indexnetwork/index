"""RFC 8628 device authorization login for the Hermes Index plugin.

Works identically on local Desktop, local web dashboard, remote/hosted Hermes
web instances, Docker containers, and headless SSH hosts without needing a
localhost callback listener:

1. Request a short-lived `(device_code, user_code)` pair from
   `POST /api/auth/device/code`.
2. Direct the user to `{appUrl}/device?user_code=XXXX-XXXX` to approve it.
3. Poll `POST /api/auth/device/token` until approved, denied, or expired.
4. Persist the issued device session token (`INDEX_SESSION_TOKEN`).

Only one login runs at a time.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from .env_transport import api_origin, remove_index_env, upsert_index_env

_SESSION_ENV = "INDEX_SESSION_TOKEN"
_DEFAULT_EXPIRES_SECONDS = 300.0
_DEFAULT_POLL_INTERVAL = 1.5
_DEVICE_CLIENT_ID = "index-device"
_USER_AGENT = "Index-Hermes"


def api_root() -> str:
    """Resolve the API root (including its `/api` prefix) for auth calls.

    Shares the transport's resolver so the code approved in the browser is
    redeemed against the same environment every later request uses.
    """
    return api_origin() + "/api"


_lock = threading.Lock()
_session: "_LoginSession | None" = None


def upsert_env_var(name: str, value: str, path: Path | None = None) -> None:
    """Insert or update `NAME=value` in the Hermes `.env`, leaving other vars intact."""
    upsert_index_env(name, value, path)


def remove_env_var(name: str, path: Path | None = None) -> None:
    """Remove every `NAME=` (or `export NAME=`) entry from the Hermes `.env`.

    A leftover Index var on the negotiator profile is removed with it.
    """
    remove_index_env(name, path)


def persist_session_token(token: str) -> None:
    """Persist the device session and the API host that issued it.

    The host has to be stored with the token. A later process that sees only the
    token otherwise calls production with a dev or local session.
    """
    upsert_env_var(_SESSION_ENV, token)
    os.environ[_SESSION_ENV] = token
    from .env_transport import remember_api_origin

    remember_api_origin(api_origin())
    from .transport import reset_transport

    reset_transport()
    from .mcp import sync_index_mcp

    sync_index_mcp()


def clear_session_token() -> None:
    """Remove the persisted session token from the Hermes env file and the process."""
    remove_env_var(_SESSION_ENV)
    os.environ.pop(_SESSION_ENV, None)
    from .mcp import sync_index_mcp

    sync_index_mcp()


def _parse_http_error(exc: urllib.error.HTTPError) -> tuple[str | None, str]:
    """Extract `(error_code, summary)` from an HTTP error response."""
    try:
        raw = exc.read().decode("utf-8", errors="replace")[:300].strip()
    except Exception:  # noqa: BLE001 - the status alone is still worth reporting.
        return None, ""
    finally:
        try:
            exc.close()
        except Exception:  # noqa: BLE001
            pass
    if not raw:
        return None, ""
    try:
        parsed = json.loads(raw)
    except ValueError:
        return None, f": {raw}"
    if isinstance(parsed, dict):
        code = parsed.get("error") if isinstance(parsed.get("error"), str) else None
        described = parsed.get("error_description") or code
        if described:
            return code, f": {described}"
    return None, f": {raw}"


def _format_user_code(code: str) -> str:
    """Format an 8-character device code as `XXXX-XXXX`."""
    clean = code.strip().upper().replace("-", "")
    return f"{clean[:4]}-{clean[4:]}" if len(clean) == 8 else clean


def revoke_session(token: str) -> bool:
    """Revoke a device session server-side using the session's own token.

    :param token: The session token to revoke.
    :returns: Whether the server confirmed the revocation.
    """
    request = urllib.request.Request(
        f"{api_root()}/auth/sign-out",
        data=b"",
        headers={"Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return 200 <= response.status < 300
    except Exception:  # noqa: BLE001 - best-effort; local state is cleared anyway.
        return False


class _LoginSession:
    def __init__(self, device_code: str, user_code: str, expires_in: float, interval: float) -> None:
        self.device_code = device_code
        self.user_code = user_code
        self.interval = max(1.0, interval)
        self.expires_at = time.monotonic() + max(30.0, expires_in)
        self.next_poll_at = 0.0
        self.polling = False


def start_login(app_base_url: str) -> dict[str, Any]:
    """Mint a device authorization code and return the verification URL + code."""
    global _session
    endpoint = f"{api_root()}/auth/device/code"
    request = urllib.request.Request(
        endpoint,
        data=json.dumps({"client_id": _DEVICE_CLIENT_ID, "scope": "openid profile"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": _USER_AGENT},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        _, detail = _parse_http_error(exc)
        raise RuntimeError(f"{endpoint} rejected device login ({exc.code}{detail}).") from exc
    except Exception as exc:  # noqa: BLE001 - surface transport/JSON failure cleanly.
        raise RuntimeError(f"Could not reach {endpoint}: {exc}") from exc

    device_code = payload.get("device_code") if isinstance(payload, dict) else None
    user_code = payload.get("user_code") if isinstance(payload, dict) else None
    if not isinstance(device_code, str) or not device_code or not isinstance(user_code, str) or not user_code:
        raise RuntimeError(f"{endpoint} returned an incomplete device authorization response.")

    expires_in = float(payload.get("expires_in") or _DEFAULT_EXPIRES_SECONDS)
    interval = max(_DEFAULT_POLL_INTERVAL, float(payload.get("interval") or _DEFAULT_POLL_INTERVAL))
    formatted = _format_user_code(user_code)
    session = _LoginSession(device_code, formatted, expires_in, interval)
    with _lock:
        _session = session

    verification_uri = f"{app_base_url.rstrip('/')}/device"
    auth_url = f"{verification_uri}?{urlencode({'user_code': formatted})}"
    return {
        "authUrl": auth_url,
        "verificationUri": verification_uri,
        "userCode": formatted,
        "interval": interval,
        "expiresIn": expires_in,
    }


def cancel_login() -> None:
    """Discard any pending login session."""
    global _session
    with _lock:
        _session = None


def _clear_if_current(session: _LoginSession) -> None:
    global _session
    with _lock:
        if _session is session:
            _session = None


def _poll_device_token(device_code: str) -> tuple[str, str | None]:
    """Poll `POST /api/auth/device/token` once.

    :returns: `(outcome, value)` where `outcome` is one of:
        `success` (`value` = access token), `pending`, `slow_down`,
        `transient`, or `failed` (`value` = error message).
    """
    endpoint = f"{api_root()}/auth/device/token"
    request = urllib.request.Request(
        endpoint,
        data=json.dumps(
            {
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                "device_code": device_code,
                "client_id": _DEVICE_CLIENT_ID,
            }
        ).encode("utf-8"),
        # The session records this request's user agent, and that is what names
        # the device in Index settings.
        headers={"Content-Type": "application/json", "User-Agent": _USER_AGENT},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        code, detail = _parse_http_error(exc)
        if code == "authorization_pending":
            return "pending", None
        if code == "slow_down":
            return "slow_down", None
        if code == "access_denied":
            return "failed", "Sign-in was denied."
        if code == "expired_token":
            return "failed", "Login timed out. Please try again."
        if code == "invalid_grant":
            return "failed", "Sign-in code is no longer valid. Please try again."
        return "failed", f"{endpoint} rejected the device code ({exc.code}{detail})."
    except Exception:  # noqa: BLE001 - transient network hiccup; keep polling until expiry.
        return "transient", None

    token = payload.get("access_token") if isinstance(payload, dict) else None
    if isinstance(token, str) and token:
        return "success", token
    return "failed", f"{endpoint} returned no access token."


def poll_status() -> dict[str, Any]:
    """Poll the pending device authorization and persist the session on approval.

    Returns `{status: idle|pending|success|failed, error?}`. Success and
    failure are terminal.
    """
    global _session
    now = time.monotonic()
    with _lock:
        session = _session
        if session is None:
            return {"status": "idle"}
        if now > session.expires_at:
            _session = None
            return {"status": "failed", "error": "Login timed out. Please try again."}
        if session.polling or now < session.next_poll_at:
            return {"status": "pending"}
        session.polling = True
        device_code = session.device_code

    outcome, value = _poll_device_token(device_code)

    if outcome == "success" and value:
        _clear_if_current(session)
        persist_session_token(value)
        return {"status": "success"}

    if outcome in ("pending", "slow_down", "transient"):
        with _lock:
            if _session is session:
                if outcome == "slow_down":
                    session.interval = min(session.interval + 1.0, 10.0)
                delay = max(session.interval, 2.0) if outcome == "transient" else session.interval
                session.next_poll_at = time.monotonic() + delay
                session.polling = False
        return {"status": "pending"}

    _clear_if_current(session)
    return {"status": "failed", "error": value or "Login failed."}
