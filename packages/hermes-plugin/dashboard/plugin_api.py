"""Index Network Hermes dashboard plugin backend.

Mounted at /api/plugins/index-network/ by Hermes dashboard only in full mode. The routes reuse
the plugin's Index transport so dashboard visibility and writes stay scoped to the
API-key-authenticated principal.

The dashboard is intent-centric: each intent carries its own opportunities
("radar"). Opportunities not tied to an intent land in a "general" bucket.
Networks are returned separately for the Networks view.
"""

from __future__ import annotations

import asyncio
import base64
import importlib.util
import json
import os
import re
import sys
import threading
import types
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import quote

_DASHBOARD_DIR = Path(__file__).resolve().parent
_PLUGIN_ROOT = _DASHBOARD_DIR.parent
_TOOLS_PATH = _PLUGIN_ROOT / "tools.py"

try:
    from fastapi import APIRouter, Body, WebSocket, WebSocketDisconnect
    from fastapi.responses import StreamingResponse
except Exception:  # Allows local smoke tests without dashboard dependencies.
    StreamingResponse = None  # type: ignore

    def Body(default=None, **_kwargs):  # type: ignore
        return default

    class WebSocket:  # type: ignore
        pass

    class WebSocketDisconnect(Exception):  # type: ignore
        pass

    class _FallbackRoute:
        def __init__(self, path: str, method: str):
            self.path = path
            self.methods = {method}

    class APIRouter:  # type: ignore
        def __init__(self):
            self.routes = []

        def _route(self, method, path):
            def decorate(fn):
                self.routes.append(_FallbackRoute(path, method))
                return fn
            return decorate

        def get(self, path, **_kwargs):
            return self._route("GET", path)

        def post(self, path, **_kwargs):
            return self._route("POST", path)

        def put(self, path, **_kwargs):
            return self._route("PUT", path)

        def patch(self, path, **_kwargs):
            return self._route("PATCH", path)

        def delete(self, path, **_kwargs):
            return self._route("DELETE", path)

        def websocket(self, path, **_kwargs):
            return self._route("WEBSOCKET", path)

        def include_router(self, included):
            self.routes.extend(included.routes)


# All broad decorators attach to an internal router. The exported router stays
# empty unless the independently discovered dashboard process authorizes full.
full_router = APIRouter()
router = APIRouter()
_INTENT_PAGE_SIZE = 100
_MAX_INTENT_PAGES = 10
_PREVIEW_CHARS = 240

# Maps raw opportunity status values to the radar status strip buckets.
# stalled (a stalled negotiation) folds into "negotiating". Not a fit (rejected)
# and missed (expired) share the closed bucket.
_STATUS_BUCKET = {
    "pending": "pending",
    "negotiating": "negotiating",
    "stalled": "negotiating",
    "accepted": "accepted",
    "rejected": "closed",
    "expired": "closed",
}

# Raw statuses surfaced in the flat Negotiations view (decoupled from the
# split pending/negotiating display buckets above).
_NEGOTIATION_STATUSES = {"pending", "negotiating", "stalled"}

# Lifecycle statuses the intent radar requests, exactly the set the mac app asks
# for. `stalled` is a negotiation state, not an opportunity lifecycle status, and
# the API rejects the whole query when it appears here.
_RADAR_STATUSES = "pending,negotiating,accepted,rejected,expired"

# Static images the DESKTOP plugin fetches as base64 (its REST bridge cannot
# address the dashboard's static file mount by URL). Allow-list only.
_DESKTOP_ASSETS = {
    "loading-white.webp": "image/webp",
    "loading-black.webp": "image/webp",
    "eye-white.webp": "image/webp",
    "eye-black.webp": "image/webp",
    "loading2-white.webp": "image/webp",
    "loading2.png": "image/png",
}


@full_router.get("/assets/{name}")
async def desktop_asset(name: str) -> dict[str, Any]:
    mime = _DESKTOP_ASSETS.get(name)
    if mime is None:
        return {"success": False, "error": "Unknown asset."}
    try:
        raw = (_DASHBOARD_DIR / "dist" / name).read_bytes()
    except OSError:
        return {"success": False, "error": "Asset unavailable."}
    return {"success": True, "mime": mime, "data": base64.b64encode(raw).decode("ascii")}


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load module {name} from {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_RUNTIME_PACKAGE = "index_network_hermes_dashboard_runtime"


def _runtime_package() -> str:
    """Name a synthetic package rooted at the plugin, so `from .x import y` works."""
    if _RUNTIME_PACKAGE not in sys.modules:
        package = types.ModuleType(_RUNTIME_PACKAGE)
        package.__path__ = [str(_PLUGIN_ROOT)]
        package.__package__ = _RUNTIME_PACKAGE
        sys.modules[_RUNTIME_PACKAGE] = package
    return _RUNTIME_PACKAGE


tools = _load_module(f"{_runtime_package()}.tools", _TOOLS_PATH)
# Loaded under the same package so it can share the transport's API resolver;
# sign-in and every later request must name one Index environment.
auth_login = _load_module(f"{_runtime_package()}.auth_login", _PLUGIN_ROOT / "auth_login.py")
def _call_read_intents() -> dict[str, Any]:
    """Fetch all of the caller's non-archived intents across pages over REST `POST /intents/list`.

    This is the Mac app's intent source: it includes paused intents and carries each intent's
    lifecycle `status`, which the pause/resume control needs.
    """
    all_intents: list[dict[str, Any]] = []
    last_error: dict[str, Any] | None = None
    page = 1
    while page <= _MAX_INTENT_PAGES:
        payload = tools._api_request("POST", "/intents/list", {"limit": _INTENT_PAGE_SIZE, "page": page, "archived": False})
        if payload.get("success") is False:
            last_error = payload
            break
        intents = _list(payload.get("intents"))
        all_intents.extend(intent for intent in intents if isinstance(intent, dict))
        pagination = payload.get("pagination") if isinstance(payload.get("pagination"), dict) else {}
        total_pages = pagination.get("total")
        if isinstance(total_pages, int):
            if page >= total_pages:
                break
        elif len(intents) < _INTENT_PAGE_SIZE:
            break
        page += 1
    if not all_intents and last_error is not None:
        return last_error
    return {"success": True, "data": {"intents": all_intents, "count": len(all_intents)}}


def _web_url() -> str:
    """Return the credential-free public Index origin for outbound links."""
    return tools._app_base_url()


def _update_opportunity(
    opportunity_id: str,
    status: str,
    intent_id: str | None = None,
) -> dict[str, Any]:
    """Accept/skip an opportunity over REST, matching the Mac app."""
    body: dict[str, Any] = {"status": status}
    if intent_id:
        path = f"/intents/{quote(intent_id, safe='')}/opportunities/{quote(opportunity_id, safe='')}/status"
    else:
        path = f"/opportunities/{quote(opportunity_id, safe='')}/status"
    return tools._api_request("PATCH", path, body)


def _start_chat(opportunity_id: str, intent_id: str | None = None) -> dict[str, Any]:
    """Open (or resolve) the DM for an opportunity over REST."""
    if intent_id:
        path = f"/intents/{quote(intent_id, safe='')}/opportunities/{quote(opportunity_id, safe='')}/start-chat"
    else:
        path = f"/opportunities/{quote(opportunity_id, safe='')}/start-chat"
    return tools._api_request("POST", path, {})


def _resolve_user_id() -> str | None:
    """Resolve the current API-key principal's userId via REST `GET /auth/me` (the Mac app's identity source)."""
    user_id = _text(_fetch_me().get("id"))
    return user_id or None


def _fetch_user(user_id: str) -> dict[str, Any]:
    """Fetch the public user row (avatar, socials, intro, location) over REST."""
    payload = tools._api_request("GET", f"/users/{quote(user_id, safe='')}")
    if payload.get("success") is False:
        return payload
    user = payload.get("user")
    return user if isinstance(user, dict) else {}


def _fetch_me() -> dict[str, Any]:
    """Fetch the authenticated user's account row (email, timezone, notif prefs) over REST."""
    payload = tools._api_request("GET", "/auth/me")
    if not isinstance(payload, dict) or payload.get("success") is False:
        return {}
    user = payload.get("user")
    return user if isinstance(user, dict) else {}


def _onboarding_gate(me: dict[str, Any] | None = None) -> dict[str, Any]:
    """Mac-parity first-run gate: missing `profileConfirmedAt` means review is required."""
    row = me if isinstance(me, dict) else _fetch_me()
    onboarding = row.get("onboarding") if isinstance(row.get("onboarding"), dict) else {}
    confirmed_at = _text(onboarding.get("profileConfirmedAt"))
    return {
        "profileConfirmedAt": confirmed_at or None,
        "needsProfileConfirm": bool(row.get("id")) and not bool(confirmed_at),
    }


def _notification_preferences(value: Any) -> dict[str, bool]:
    prefs = value if isinstance(value, dict) else {}
    def on(key: str) -> bool:
        return prefs.get(key) is not False
    return {
        "opportunity": on("opportunity"),
        "accepted": on("accepted"),
        "messages": on("messages"),
        "morningBrief": prefs.get("morningBrief") is True,
    }


_AVATAR_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}


def _decode_data_url(data_url: str) -> tuple[bytes, str, str | None]:
    """Decode a `data:<mime>;base64,<payload>` URL into (bytes, mime, error)."""
    if not data_url or not data_url.startswith("data:"):
        return b"", "", "An image data URL is required."
    header, _, payload = data_url[len("data:"):].partition(",")
    if not payload or "base64" not in header:
        return b"", "", "Only base64-encoded image data URLs are supported."
    content_type = header.split(";", 1)[0].strip().lower() or "image/png"
    if content_type not in _AVATAR_EXTENSIONS:
        return b"", "", "Unsupported image type. Use PNG, JPEG, WebP, or GIF."
    try:
        content = base64.b64decode(payload, validate=False)
    except (ValueError, TypeError) as exc:
        return b"", "", f"Could not decode image data: {exc}"
    if not content:
        return b"", "", "The image data was empty."
    return content, content_type, None


def _avatar_filename(content_type: str) -> str:
    return f"avatar.{_AVATAR_EXTENSIONS.get(content_type, 'png')}"


def _api_multipart(path: str, field: str, filename: str, content: bytes, content_type: str) -> dict[str, Any]:
    """Upload through the transport's bounded start/chunk/finish protocol."""
    try:
        return tools.get_transport().upload(path, field, filename, content, content_type)
    except tools.TransportError as exc:
        return exc.as_payload()
    except Exception as exc:  # noqa: BLE001 - handlers must not raise.
        return {"success": False, "error": f"Avatar upload could not be processed: {exc}"}


def _profile_socials(user: dict[str, Any]) -> list[dict[str, str]]:
    socials: list[dict[str, str]] = []
    for social in _list(user.get("socials")):
        if not isinstance(social, dict):
            continue
        label = _text(social.get("label"))
        value = _text(social.get("value"))
        if label and value:
            socials.append({"label": label, "value": value})
    return socials


# Fields the dashboard reads but does not let the user edit. `email` is sourced
# read-only from `GET /auth/me` (it is not in the profile update schema); every
# other profile field is now both readable and persisted through the API.
_MOCKED_PROFILE_FIELDS = ["email"]


def _sanitize_profile_update(body: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(body, dict):
        return None, "Profile body must be an object."
    update: dict[str, Any] = {}
    for key in ("name", "intro", "location", "timezone"):
        value = body.get(key)
        if value is not None:
            if not isinstance(value, str):
                return None, f"{key} must be a string."
            update[key] = value.strip()
    # The handle in index.network/<username>. Unlike the fields above, an
    # explicit null clears it, so presence is what forwards it.
    if "username" in body:
        username = body.get("username")
        if username is not None and not isinstance(username, str):
            return None, "username must be a string or null."
        update["username"] = username.strip() if isinstance(username, str) else None
    socials = body.get("socials")
    if socials is not None:
        if not isinstance(socials, list):
            return None, "socials must be an array."
        clean_socials: list[dict[str, str]] = []
        for social in socials:
            if not isinstance(social, dict):
                return None, "Each social must be an object."
            label = _text(social.get("label"))
            value = _text(social.get("value"))
            if label and value:
                clean_socials.append({"label": label, "value": value})
        update["socials"] = clean_socials
    prefs = body.get("notificationPreferences")
    if prefs is not None:
        if not isinstance(prefs, dict):
            return None, "notificationPreferences must be an object."
        update["notificationPreferences"] = {
            "opportunity": prefs.get("opportunity") is not False,
            "accepted": prefs.get("accepted") is not False,
            "messages": prefs.get("messages") is not False,
            "morningBrief": prefs.get("morningBrief") is True,
        }
    return update, None


def _fetch_opportunities(query: str = "") -> tuple[list[dict[str, Any]], str | None]:
    """Fetch raw opportunity rows over REST so intent linkage is preserved."""
    payload = tools._api_request("GET", "/opportunities" + query)
    if payload.get("success") is False:
        return [], _section_error(payload)
    rows = payload.get("opportunities")
    if not isinstance(rows, list):
        return [], None
    return [opp for opp in rows if isinstance(opp, dict)], None


def _data(payload: dict[str, Any]) -> Any:
    if payload.get("success") is False:
        return None
    return payload.get("data") if "data" in payload else payload


def _text(value: Any, fallback: str = "") -> str:
    if value is None:
        return fallback
    if isinstance(value, str):
        return value.strip() or fallback
    if isinstance(value, (int, float, bool)):
        return str(value)
    if isinstance(value, dict):
        for key in ("summary", "description", "title", "name", "text", "value"):
            result = _text(value.get(key))
            if result:
                return result
    return fallback


def _truncate(value: Any, limit: int = _PREVIEW_CHARS) -> str:
    clean = re.sub(r"\s+", " ", _text(value)).strip()
    if len(clean) <= limit:
        return clean
    return clean[: limit - 1].rstrip() + "…"


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _count(value: Any) -> int:
    return value if isinstance(value, int) and value > 0 else 0


def _attention_count(intent: dict[str, Any]) -> int:
    """Active intents only: unanswered questions plus opportunities awaiting the user."""
    if intent.get("archivedAt"):
        return 0
    if _text(intent.get("status"), "active").lower() not in ("", "active"):
        return 0
    return _count(intent.get("pendingQuestionCount")) + _count(intent.get("waitingOpportunityCount"))


def _section_error(payload: dict[str, Any]) -> str | None:
    if payload.get("success") is not False:
        return None
    return _text(payload.get("error"), "Index request failed.")


def _opportunity_networks(opp: dict[str, Any], network_titles: dict[str, str]) -> list[str]:
    nets: list[str] = []
    for actor in _list(opp.get("actors")):
        if not isinstance(actor, dict):
            continue
        title = network_titles.get(_text(actor.get("networkId")))
        if title and title not in nets:
            nets.append(title)
    return nets


def _avatar_url(value: Any) -> str:
    """Resolve a stored avatar (S3 key, /api/storage path, or absolute URL) to a public URL."""
    raw = _text(value)
    if not raw:
        return ""
    if raw.startswith("http://") or raw.startswith("https://"):
        return raw
    origin = "https://protocol.index.network"
    path = raw.lstrip("/")
    if not path.startswith("api/storage/"):
        path = "api/storage/" + path
    return f"{origin}/{path}"


def _normalize_member(member: dict[str, Any]) -> dict[str, Any]:
    """Absolutize member avatar keys so the Access-tab list can render them."""
    out = dict(member)
    avatar = _avatar_url(member.get("avatar"))
    if avatar:
        out["avatar"] = avatar
    else:
        out.pop("avatar", None)
    return out


def _counterpart_user_id(opp: dict[str, Any], current_user_id: str | None) -> str:
    """Resolve the displayed counterpart: the first actor who is not the viewer."""
    if not current_user_id:
        return ""
    peer = opp.get("peer") if isinstance(opp.get("peer"), dict) else {}
    uid = _text(peer.get("userId"))
    if uid and uid != current_user_id:
        return uid
    for key in ("userId", "counterpartUserId"):
        uid = _text(opp.get(key))
        if uid and uid != current_user_id:
            return uid
    for actor in _list(opp.get("actors")):
        if not isinstance(actor, dict):
            continue
        uid = _text(actor.get("userId"))
        if not uid or uid == current_user_id:
            continue
        return uid
    return ""


def _visible_counterpart_user_ids(current_user_id: str) -> set[str]:
    """Return user ids visible through the caller's opportunity cards.

    Skeleton cards only. A full list re-runs the presenter, and negotiating
    cards are never cached, so opening a profile would wait on every live
    negotiation just to read counterpart ids.
    """
    visible: set[str] = set()
    opportunities, _ = _fetch_opportunities(
        f"?statuses={_RADAR_STATUSES}&presentation=skeleton"
    )
    for opp in opportunities:
        counterpart_id = _counterpart_user_id(opp, current_user_id)
        if counterpart_id:
            visible.add(counterpart_id)
    return visible


def _opportunity_item(opp: dict[str, Any], current_user_id: str | None = None) -> dict[str, Any]:
    """Build a card-shaped opportunity item aligned with the Index web OpportunityCard."""
    interpretation = opp.get("interpretation") if isinstance(opp.get("interpretation"), dict) else {}
    item: dict[str, Any] = {
        "opportunityId": _text(opp.get("id")),
        "name": _text(opp.get("counterpartName"), "New match"),
        "subtitle": "Suggested connection",
        "mainText": _truncate(interpretation.get("reasoning")),
    }
    avatar = _avatar_url(opp.get("counterpartAvatar"))
    if avatar:
        item["avatar"] = avatar
    status = _text(opp.get("status"))
    if status:
        item["status"] = status
    counterpart_id = _counterpart_user_id(opp, current_user_id)
    if counterpart_id:
        item["counterpartUserId"] = counterpart_id
    return item


def _is_actionable_for_viewer(opp: dict[str, Any], current_user_id: str | None) -> bool:
    """Mirror RadarGraph isActionableForViewer for live radar statuses."""
    if not current_user_id:
        return False
    actors = [actor for actor in _list(opp.get("actors")) if isinstance(actor, dict)]
    viewer_actors = [actor for actor in actors if _text(actor.get("userId")) == current_user_id]
    if not viewer_actors:
        return False

    if _text(opp.get("status")) != "pending":
        return False
    # Acting is per-user, not per-actor-row: re-detection can append duplicate
    # viewer rows without actedAt after the viewer already accepted/rejected.
    return not any(_text(actor.get("actedAt")) for actor in viewer_actors)


def _intent_for_opportunity(opp: dict[str, Any], known_ids: set[str]) -> str | None:
    candidates: list[str] = []
    detection = opp.get("detection")
    if isinstance(detection, dict):
        triggered = _text(detection.get("triggeredBy"))
        if triggered:
            candidates.append(triggered)
    for actor in _list(opp.get("actors")):
        if isinstance(actor, dict):
            actor_intent = _text(actor.get("intent"))
            if actor_intent:
                candidates.append(actor_intent)
    for candidate in candidates:
        if candidate in known_ids:
            return candidate
    return candidates[0] if candidates else None


def _rest_networks(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the raw network rows from a REST `{networks: [...]}` response."""
    rows = payload.get("networks") if isinstance(payload, dict) else None
    return [network for network in _list(rows) if isinstance(network, dict)]


def _network_title_map(networks_payload: dict[str, Any]) -> dict[str, str]:
    """Map of network id -> title from REST `GET /networks`, for labeling opportunities."""
    titles: dict[str, str] = {}
    for network in _rest_networks(networks_payload):
        network_id = _text(network.get("id") or network.get("networkId"))
        if network_id and network_id not in titles:
            titles[network_id] = _text(network.get("title") or network.get("name"), "Untitled network")
    return titles


def _member_count(network: dict[str, Any]) -> int | None:
    for key in ("memberCount", "members"):
        value = network.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
    count_obj = network.get("_count")
    if isinstance(count_obj, dict) and isinstance(count_obj.get("members"), (int, float)):
        return int(count_obj["members"])
    return None


def _normalize_networks(payload: dict[str, Any], discover_payload: dict[str, Any], current_user_id: str | None) -> dict[str, Any]:
    """Normalize the caller's joined networks from REST `GET /networks` for the Networks view."""
    seen: set[str] = set()
    items = []
    for network in _rest_networks(payload):
        network_id = _text(network.get("id") or network.get("networkId"))
        key = network_id or _text(network.get("title"))
        if not key or key in seen:
            continue
        seen.add(key)
        title = _text(network.get("title") or network.get("name"), "Untitled network")
        detail = _truncate(network.get("prompt") or network.get("description"))
        owner = network.get("user") if isinstance(network.get("user"), dict) else {}
        # Prefer viewer membership role from GET /networks; owner-id compare
        # fails when a network has multiple owners.
        api_role = _text(network.get("role"))
        if api_role in ("owner", "member"):
            is_owner = api_role == "owner"
        else:
            is_owner = bool(current_user_id) and _text(owner.get("id")) == current_user_id
        item: dict[str, Any] = {"title": title}
        if network_id:
            item["id"] = network_id
        image_url = _avatar_url(network.get("imageUrl"))
        if image_url:
            item["imageUrl"] = image_url
        member_count = _member_count(network)
        if member_count is not None:
            item["memberCount"] = member_count
        item["role"] = "owner" if is_owner else "member"
        # Access-tab share links need joinPolicy + invitation code (web AccessTab).
        perms = network.get("permissions") if isinstance(network.get("permissions"), dict) else {}
        join_policy = _text(perms.get("joinPolicy") or network.get("joinPolicy"))
        if join_policy in ("anyone", "invite_only"):
            item["joinPolicy"] = join_policy
        invite = perms.get("invitationLink") if isinstance(perms, dict) else None
        if not isinstance(invite, dict):
            invite = network.get("invitationLink") if isinstance(network.get("invitationLink"), dict) else None
        invite_code = _text(invite.get("code")) if isinstance(invite, dict) else ""
        if invite_code:
            item["invitationLink"] = {"code": invite_code}
        net_type = _text(network.get("type"))
        if net_type:
            item["type"] = net_type
        if detail:
            item["detail"] = detail
        pending_joins = _count(network.get("pendingJoinCount"))
        if pending_joins:
            item["pendingJoinCount"] = pending_joins
        items.append(item)
    items.sort(key=lambda n: n.get("title", "").lower())
    return {
        "items": items,
        "count": len(items),
        "discover": _normalize_public_networks(discover_payload),
        "error": _section_error(payload),
    }


def _normalize_public_networks(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Joinable public communities from REST `GET /networks/discovery/public` for the Discover tab."""
    seen: set[str] = set()
    items = []
    for network in _rest_networks(payload):
        network_id = _text(network.get("id") or network.get("networkId"))
        key = network_id or _text(network.get("title"))
        if not key or key in seen:
            continue
        seen.add(key)
        item: dict[str, Any] = {"title": _text(network.get("title") or network.get("name"), "Untitled network")}
        if network_id:
            item["id"] = network_id
        member_count = _member_count(network)
        if member_count is not None:
            item["memberCount"] = member_count
        net_type = _text(network.get("type"))
        if net_type:
            item["type"] = net_type
        detail = _truncate(network.get("prompt") or network.get("description"))
        if detail:
            item["detail"] = detail
        items.append(item)
    items.sort(key=lambda n: n.get("title", "").lower())
    return items


def _empty_status_counts() -> dict[str, int]:
    return {"pending": 0, "negotiating": 0, "accepted": 0, "closed": 0}


def _normalize_intent_list_row(intent: dict[str, Any]) -> dict[str, Any]:
    """Shape one REST intents/list row for the dashboard home view (web DiscoverHome parity)."""
    intent_id = _text(intent.get("id"))
    title = (
        _text(intent.get("description"))
        or _text(intent.get("payload"))
        or _text(intent.get("summary"))
        or "Untitled intent"
    )
    lifecycle = _text(intent.get("status"), "active").lower()
    return {
        "id": intent_id,
        "title": title,
        "lifecycleStatus": lifecycle,
        "status": "paused" if lifecycle == "paused" else "live",
        "pendingCount": _attention_count(intent),
        # Lets the radar time its "looking for your people" window from when the
        # intent was made rather than from each time the page opens it.
        "createdAt": _text(intent.get("createdAt")) or None,
    }


def _radar_item(card: dict[str, Any], intent_id: str | None = None) -> dict[str, Any]:
    """Map a presenter radar card to the Hermes opportunity card shape."""
    peer = card.get("peer") if isinstance(card.get("peer"), dict) else {}
    headline = _text(card.get("headline"))
    item: dict[str, Any] = {
        "opportunityId": _text(card.get("opportunityId")),
        "name": _text(card.get("name") or peer.get("name"), "New match"),
        # One line per card, the mac app's `blurb`: the headline is what the
        # presenter wrote for this pairing, and the long form only stands in
        # when there is no headline.
        "mainText": _truncate(headline or card.get("mainText")),
    }
    if headline:
        item["headline"] = headline
    summary = _text(card.get("personalizedSummary"))
    if summary:
        item["personalizedSummary"] = summary
    created_at = _text(card.get("createdAt"))
    if created_at:
        item["createdAt"] = created_at
    avatar = _avatar_url(card.get("avatar") or peer.get("avatar"))
    if avatar:
        item["avatar"] = avatar
    status = _text(card.get("status"))
    if status:
        item["status"] = status
    if card.get("viewerCommitted") is True:
        item["viewerCommitted"] = True
    if peer.get("emailVerified") is False:
        item["notOnIndex"] = True
    user_id = _text(card.get("userId") or peer.get("userId"))
    if user_id:
        item["counterpartUserId"] = user_id
    if intent_id:
        item["intentScopeId"] = intent_id
    if card.get("presentationPending") is True:
        item["presentationPending"] = True
    introducer = card.get("introducer")
    if isinstance(introducer, dict) and _text(introducer.get("name")):
        intro_row: dict[str, Any] = {
            "userId": _text(introducer.get("userId")),
            "name": _text(introducer.get("name")),
        }
        intro_avatar = _avatar_url(introducer.get("avatar"))
        if intro_avatar:
            intro_row["avatar"] = intro_avatar
        intro_ctx = _text(introducer.get("context"))
        if intro_ctx:
            intro_row["context"] = intro_ctx
        item["introducer"] = intro_row
    score = card.get("score")
    if isinstance(score, (int, float)) and not isinstance(score, bool):
        item["score"] = score
    return item


def _bootstrap_payload() -> dict[str, Any]:
    """Fast home boot: auth metadata + intents list only (web DiscoverHome parity)."""
    me = _fetch_me()
    current_user_id = _text(me.get("id"))
    onboarding = _onboarding_gate(me)
    intents_payload = _call_read_intents()
    intents_data = _data(intents_payload)
    raw_intents = _list(intents_data.get("intents") if isinstance(intents_data, dict) else None)
    intents = [
        _normalize_intent_list_row(intent)
        for intent in raw_intents
        if isinstance(intent, dict) and _text(intent.get("id"))
    ]
    intents.sort(key=lambda item: item["lifecycleStatus"] == "paused")
    errors: dict[str, str] = {}
    intents_error = _section_error(intents_payload)
    if intents_error:
        errors["intents"] = intents_error
    current_user = (
        {
            "id": current_user_id,
            "name": _text(me.get("name")) or None,
            "username": _text(me.get("username")) or None,
            "email": _text(me.get("email")) or None,
            "avatar": _avatar_url(me.get("avatar")),
        }
        if current_user_id
        else None
    )
    return {
        "success": True,
        "webUrl": _web_url(),
        "apiUrl": None,
        "currentUserId": current_user_id or None,
        "currentUser": current_user,
        "onboarding": onboarding,
        "intents": intents,
        "errors": errors,
    }


def _build_dashboard(
    intents_payload: dict[str, Any],
    opps_live: list[dict[str, Any]],
    opps_extra: list[dict[str, Any]],
    network_titles: dict[str, str],
    current_user_id: str | None = None,
) -> dict[str, Any]:
    intents: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    negotiations: list[dict[str, Any]] = []

    def ensure(intent_id: str, title: str | None = None) -> dict[str, Any]:
        existing = intents.get(intent_id)
        if existing is None:
            existing = {
                "id": intent_id,
                "title": title or "Untitled intent",
                "opportunities": [],
                "networks": [],
                "statusCounts": _empty_status_counts(),
                "lifecycleStatus": "active",
                "pendingCount": 0,
            }
            intents[intent_id] = existing
            order.append(intent_id)
        elif title and existing["title"] == "Untitled intent":
            existing["title"] = title
        return existing

    intents_data = _data(intents_payload)
    for intent in _list(intents_data.get("intents") if isinstance(intents_data, dict) else None):
        if not isinstance(intent, dict):
            continue
        intent_id = _text(intent.get("id"))
        if not intent_id:
            continue
        title = (
            _text(intent.get("description"))
            or _text(intent.get("payload"))
            or _text(intent.get("summary"))
            or "Untitled intent"
        )
        obj = ensure(intent_id, title)
        obj["lifecycleStatus"] = _text(intent.get("status"), "active").lower()
        # Row badge: unanswered questions plus opportunities awaiting the user,
        # the same sum the mac shelf shows.
        obj["pendingCount"] = _attention_count(intent)

    known_ids = set(intents.keys())
    seen_opp_ids: set[str] = set()

    general_opportunities: list[dict[str, Any]] = []
    general_status_counts = _empty_status_counts()

    # A not-a-fit row must not cover a live card for the same person. Non-rejected
    # rows are placed first; a rejected row is kept only when that person has
    # no other card.
    live_counterparts: set[str] = set()

    def place_opportunity(opp: dict[str, Any]) -> None:
        intent_id = _intent_for_opportunity(opp, known_ids)
        intent = intents.get(intent_id) if intent_id else None
        opp_id = _text(opp.get("id"))
        if opp_id:
            if opp_id in seen_opp_ids:
                return
            seen_opp_ids.add(opp_id)
        status = _text(opp.get("status"))
        counterpart = _counterpart_user_id(opp, current_user_id)
        if status == "rejected" and counterpart and counterpart in live_counterparts:
            return
        if status == "pending" and not _is_actionable_for_viewer(opp, current_user_id):
            return
        if counterpart and status != "rejected":
            live_counterparts.add(counterpart)
        bucket = _STATUS_BUCKET.get(status, "pending")
        item = _opportunity_item(opp, current_user_id)
        if intent is None:
            general_status_counts[bucket] = general_status_counts.get(bucket, 0) + 1
            general_opportunities.append(item)
            if status in _NEGOTIATION_STATUSES:
                nego = dict(item)
                nego["subtitle"] = "General"
                negotiations.append(nego)
            return
        item["intentScopeId"] = intent_id
        intent["statusCounts"][bucket] = intent["statusCounts"].get(bucket, 0) + 1
        intent["opportunities"].append(item)
        if status in _NEGOTIATION_STATUSES:
            nego = dict(item)
            nego["subtitle"] = intent["title"]
            negotiations.append(nego)
        for net in _opportunity_networks(opp, network_titles):
            if net not in intent["networks"]:
                intent["networks"].append(net)

    def rejected_last(opp: dict[str, Any]) -> bool:
        return _text(opp.get("status")) == "rejected"

    for opp in sorted([*opps_live, *opps_extra], key=rejected_last):
        place_opportunity(opp)

    general_total_opportunity_count = sum(general_status_counts.values())
    general_actionable_opportunity_count = general_status_counts.get("pending", 0)
    totals = {
        "intents": 0,
        # Sidebar/header opportunity counts represent cards the viewer can act on now,
        # matching RadarGraph rather than historical radar totals.
        "opportunities": general_actionable_opportunity_count,
        "totalOpportunities": general_total_opportunity_count,
        "statusCounts": dict(general_status_counts),
    }
    ordered_intents: list[dict[str, Any]] = []
    for intent_id in order:
        intent = intents[intent_id]
        counts = intent["statusCounts"]
        total_opportunity_count = sum(counts.values())
        actionable_opportunity_count = counts.get("pending", 0)
        intent["opportunityCount"] = actionable_opportunity_count
        intent["totalOpportunityCount"] = total_opportunity_count
        intent["networks"] = intent["networks"][:4]
        # Row status mirrors the mac app's real-data behavior: its mapper
        # (apps/mac/api/mappers.mjs) hardcodes matches/pipeline to zero, so the
        # "matched"/"negotiating" branches of intentStatus never fire outside
        # demo data — real rows are only ever paused or live.
        intent["status"] = "paused" if intent["lifecycleStatus"] == "paused" else "live"
        totals["intents"] += 1
        totals["opportunities"] += actionable_opportunity_count
        totals["totalOpportunities"] += total_opportunity_count
        for bucket, value in counts.items():
            totals["statusCounts"][bucket] += value
        ordered_intents.append(intent)

    # Mac-app shelf order: active intents first, paused sink to the bottom
    # (stable, so server order is kept within each group).
    ordered_intents.sort(key=lambda item: item["lifecycleStatus"] == "paused")

    return {
        "intents": ordered_intents,
        "general": {
            "opportunities": general_opportunities,
            "statusCounts": general_status_counts,
            "opportunityCount": general_actionable_opportunity_count,
            "totalOpportunityCount": general_total_opportunity_count,
            "count": general_actionable_opportunity_count,
        },
        "negotiations": {"items": negotiations, "count": len(negotiations)},
        "totals": totals,
    }


negotiator = _load_module(f"{_runtime_package()}.sidecar", _PLUGIN_ROOT / "sidecar.py")


def _negotiator_state_path() -> Path:
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home()) / negotiator.STATE_FILE


def _negotiator_status() -> dict[str, Any]:
    """The gateway's negotiator as recorded in the shared state file."""
    state = negotiator.read_state(_negotiator_state_path())
    running = False
    if isinstance(state["pid"], int):
        try:
            os.kill(state["pid"], 0)
            running = True
        except OSError:
            pass
    needs_login = state["auth"] == "unauthorized"
    status = "Signed out" if needs_login else "Running" if running else "Stopped" if state["paused"] else "Off"
    return {
        "success": True,
        "running": running,
        "paused": state["paused"],
        "needsLogin": needs_login,
        "status": status,
    }


@full_router.get("/negotiator")
def negotiator_status() -> dict[str, Any]:
    """Whether this machine's negotiator process is running."""
    return _negotiator_status()


@full_router.post("/negotiator/start")
def negotiator_start(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Lift the pause. The Hermes server starts the negotiator when this file changes."""
    try:
        agent = tools.selected_agent()
    except Exception as exc:  # noqa: BLE001 - handlers must not raise.
        return {"success": False, "error": str(exc)}
    if not tools.this_install_selected(agent):
        return {"success": False, "error": "This Hermes agent is not the selected negotiator."}
    try:
        state = negotiator.read_state(_negotiator_state_path())
        negotiator.write_state(_negotiator_state_path(), paused=False, recheck=int(state["recheck"]) + 1)
    except OSError as exc:
        return {"success": False, "error": str(exc)}
    return _negotiator_status()


@full_router.post("/negotiator/recheck")
def negotiator_recheck(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Ask the gateway to test its Index session again, e.g. right after a sign-in.

    The gateway watches this file, rebuilds its client from the env file, and
    clears `needsLogin` once Index accepts the session.
    """
    try:
        state = negotiator.read_state(_negotiator_state_path())
        negotiator.write_state(_negotiator_state_path(), recheck=int(state["recheck"]) + 1)
    except OSError as exc:
        return {"success": False, "error": str(exc)}
    return _negotiator_status()


@full_router.post("/negotiator/stop")
def negotiator_stop(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Pause the negotiator. The Hermes server stops it when this file changes."""
    try:
        negotiator.write_state(_negotiator_state_path(), paused=True)
    except OSError as exc:
        return {"success": False, "error": str(exc)}
    return _negotiator_status()


_ENVIRONMENTS = {
    "main": None,
    "dev": "https://protocol.dev.index.network",
    "local": "http://localhost:3001",
}


def _index_env(name: str) -> str:
    """One Index env value from this process or the Hermes env file."""
    module = sys.modules.get(f"{_runtime_package()}.env_transport")
    if module is None:
        return os.environ.get(name, "").strip()
    return module._stored_env(name)


def _environment_name() -> str:
    """Which of main, dev, or local the process is pointed at."""
    blob = " ".join(
        _index_env(name).lower()
        for name in ("INDEX_API_URL", "INDEX_APP_BASE_URL")
    )
    if any(host in blob for host in ("localhost", "127.0.0.1", "::1")):
        return "local"
    if "dev.index.network" in blob:
        return "dev"
    return "main"


def _apply_environment(name: str) -> None:
    """Point the Hermes env file and this process at one Index environment.

    Clears the web-origin override so login follows the API. A session from
    the previous environment is revoked there first, then dropped.
    """
    token = _index_env("INDEX_SESSION_TOKEN")
    if token:
        auth_login.revoke_session(token)
    auth_login.clear_session_token()
    url = _ENVIRONMENTS[name]
    if url:
        auth_login.upsert_env_var("INDEX_API_URL", url)
        os.environ["INDEX_API_URL"] = url
    else:
        auth_login.remove_env_var("INDEX_API_URL")
        os.environ.pop("INDEX_API_URL", None)
    auth_login.remove_env_var("INDEX_APP_BASE_URL")
    os.environ.pop("INDEX_APP_BASE_URL", None)
    tools.reset_transport()
    try:
        mcp = _load_module(f"{_runtime_package()}.mcp", _PLUGIN_ROOT / "mcp.py")
        mcp.sync_index_mcp()
    except Exception:  # noqa: BLE001 - MCP config is optional to the switch.
        pass
    auth_login.clear_session_token()


@full_router.get("/environment")
def environment_get() -> dict[str, Any]:
    """The Index environment this plugin is talking to."""
    return {"success": True, "environment": _environment_name()}


@full_router.post("/environment")
def environment_set(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Switch to main, dev, or local. A real switch signs this device out."""
    name = str((body or {}).get("environment") or "").strip()
    if name not in _ENVIRONMENTS:
        return {"success": False, "error": "Choose main, dev, or local."}
    if name == _environment_name():
        return {"success": True, "environment": name, "needsLogin": False}
    _apply_environment(name)
    return {"success": True, "environment": name, "needsLogin": True}


@full_router.get("/auth/status")
def auth_status() -> dict[str, Any]:
    """Report transport health from the configured API key.

    `needsLogin` is only true for a missing token or a real 401/403. When
    Index cannot be reached (network error, timeout, 5xx) the answer is
    `unreachable` instead, so an outage is not mistaken for being signed out.
    """
    try:
        status = tools.get_transport().status()
    except tools.TransportError as exc:
        payload = exc.as_payload()
        payload.update({"authenticated": False, "needsLogin": True})
        return payload
    except Exception as exc:  # noqa: BLE001 - handlers must not raise.
        status = {"connected": False, "unreachable": True, "error": f"Index status check failed: {exc}"}
    if status.get("unreachable") is True:
        return {
            "success": False,
            "code": "unreachable",
            "error": _text(status.get("error"), "Index could not be reached."),
            "authenticated": False,
            "needsLogin": False,
            "unreachable": True,
            "health": "unreachable",
        }
    connected = status.get("connected") is True and not status.get("reconnectRequired")
    if connected:
        tools.ensure_hermes_agent()
    return {
        "success": True,
        "authenticated": connected,
        "needsLogin": not connected,
        "accountLabel": status.get("accountLabel"),
        "installationId": status.get("installationId"),
        "expiresAt": status.get("expiresAt"),
        "health": status.get("health"),
        "reconnectSoon": status.get("reconnectSoon") is True,
        "reconnectRequired": status.get("reconnectRequired") is True,
        "revocationPending": status.get("revocationPending") is True,
    }


@full_router.post("/auth/login/start")
def auth_login_start(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Start an RFC 8628 device sign-in and optionally open the browser on this host."""
    try:
        started = auth_login.start_login(tools.login_app_base_url())
    except Exception as exc:  # noqa: BLE001 - handlers must not raise.
        return {"success": False, "error": f"Could not start login: {exc}"}
    auth_url = started["authUrl"]
    open_on_host = not isinstance(body, dict) or body.get("openBrowser") is not False
    open_error: str | None = None
    opened = False
    if open_on_host:
        opener = tools._url_opener_command(auth_url)
        open_error = tools._open_url(opener) if opener else "No URL opener is available on this host."
        opened = open_error is None
    return {
        "success": True,
        "started": True,
        "opened": opened,
        "authUrl": auth_url,
        "verificationUri": started["verificationUri"],
        "userCode": started["userCode"],
        "interval": started["interval"],
        "openError": open_error,
    }


@full_router.post("/auth/login/cancel")
def auth_login_cancel(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Cancel any pending device sign-in."""
    auth_login.cancel_login()
    return {"success": True}


@full_router.get("/auth/login/status")
def auth_login_status() -> dict[str, Any]:
    """Poll the pending login; on success the user's API key is persisted."""
    result = auth_login.poll_status()
    if result.get("status") == "success":
        tools.ensure_hermes_agent()
    payload: dict[str, Any] = {"success": result.get("status") != "failed", "status": result.get("status")}
    if result.get("error"):
        payload["error"] = result.get("error")
    return payload


@full_router.post("/auth/logout")
def auth_logout(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Revoke this device's session, then clear the Hermes env file + process.

    A session token may revoke itself, so sign-out reaches the server; the local
    credential is cleared either way so a network failure cannot wedge the
    dashboard in a signed-in state it cannot use.
    """
    token = _index_env("INDEX_SESSION_TOKEN")
    if token:
        auth_login.revoke_session(token)
    auth_login.clear_session_token()
    tools.reset_transport()
    return {"success": True, "needsLogin": True}


@full_router.get("/bootstrap")
def bootstrap() -> dict[str, Any]:
    """Fast home boot: auth metadata + intents list (web DiscoverHome parity)."""
    return _bootstrap_payload()


@full_router.get("/summary")
def summary() -> dict[str, Any]:
    """Deprecated alias for `/bootstrap` (kept for older clients)."""
    return _bootstrap_payload()


@full_router.get("/intents/{intent_id}/radar")
def intent_radar(intent_id: str, presentation: str = "") -> dict[str, Any]:
    """Intent-scoped radar cards via GET /opportunities (web intent page parity)."""
    intent_id = _text(intent_id)
    if not intent_id:
        return {"success": False, "error": "An intent id is required."}
    query = (
        f"/intents/{quote(intent_id, safe='')}/opportunities"
        f"?statuses={_RADAR_STATUSES}"
    )
    if _text(presentation) == "skeleton":
        query += "&presentation=skeleton"
    payload = tools._api_request("GET", query)
    if payload.get("success") is False:
        return payload
    items = [
        _radar_item(card, intent_id)
        for card in _list(payload.get("opportunities"))
        if isinstance(card, dict) and _text(card.get("opportunityId"))
    ]
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    return {"success": True, "items": items, "meta": meta}


@full_router.get("/opportunities")
def list_opportunities(
    statuses: str = "",
    peerUserId: str = "",
    presentation: str = "",
) -> dict[str, Any]:
    """Opportunities radar cards across intents or scoped to one peer (Home + PersonPane)."""
    peer = _text(peerUserId)
    default_statuses = _RADAR_STATUSES if peer else "negotiating,pending,accepted"
    params = [f"statuses={quote(_text(statuses) or default_statuses, safe=',')}"]
    if peer:
        params.append(f"peerUserId={quote(peer, safe='')}")
    else:
        params.append("limit=200")
    if _text(presentation) == "skeleton":
        params.append("presentation=skeleton")
    payload = tools._api_request("GET", f"/opportunities?{'&'.join(params)}")
    if payload.get("success") is False:
        return payload
    items = [
        _radar_item(card)
        for card in _list(payload.get("opportunities"))
        if isinstance(card, dict) and _text(card.get("opportunityId"))
    ]
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    return {"success": True, "items": items, "meta": meta}


@full_router.get("/networks/shared/{user_id}")
def shared_networks(user_id: str) -> dict[str, Any]:
    """Networks shared between the authenticated user and a peer (PersonPane summary)."""
    user_id = _text(user_id)
    if not user_id:
        return {"success": False, "error": "A user id is required."}
    payload = tools._api_request("GET", f"/networks/shared/{quote(user_id, safe='')}")
    if payload.get("success") is False:
        return payload
    return {"success": True, "networks": _list(payload.get("networks"))}


@full_router.get("/networks/home")
def networks_home() -> dict[str, Any]:
    """Joined networks + public discover list (lazy Networks column)."""
    me = _fetch_me()
    current_user_id = _text(me.get("id"))
    with ThreadPoolExecutor(max_workers=2) as pool:
        networks_future = pool.submit(tools._api_request, "GET", "/networks")
        discover_future = pool.submit(tools._api_request, "GET", "/networks/discovery/public")
        networks_payload = networks_future.result()
        discover_payload = discover_future.result()
    return {
        "success": True,
        "networks": _normalize_networks(networks_payload, discover_payload, current_user_id or None),
    }


@full_router.post("/networks/{network_id}/join")
def join_network(network_id: str) -> dict[str, Any]:
    """Self-join an open (joinPolicy 'anyone') community via REST `POST /networks/:id/join`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request("POST", f"/networks/{quote(network_id, safe='')}/join")
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.post("/networks/{network_id}/leave")
def leave_network(network_id: str) -> dict[str, Any]:
    """Leave a network — REST `POST /networks/:id/leave`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request("POST", f"/networks/{quote(network_id, safe='')}/leave")
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.get("/networks/{network_id}/overview")
def network_overview(network_id: str) -> dict[str, Any]:
    """Caller overview for a network — REST `GET /networks/:id/overview`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request("GET", f"/networks/{quote(network_id, safe='')}/overview")
    if payload.get("success") is False:
        return payload
    intents = payload.get("intents") if isinstance(payload, dict) else None
    return {
        "success": True,
        "intents": [row for row in _list(intents) if isinstance(row, dict)],
    }


@full_router.put("/networks/{network_id}")
def update_network(network_id: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Update network settings — REST `PUT /networks/:id`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload_in = body if isinstance(body, dict) else {}
    forward: dict[str, Any] = {}
    if "title" in payload_in:
        title = _text(payload_in.get("title"))
        if not title:
            return {"success": False, "error": "Title cannot be empty."}
        forward["title"] = title[:200]
    if "prompt" in payload_in:
        prompt = payload_in.get("prompt")
        forward["prompt"] = None if prompt is None else _text(prompt)[:2000] or None
    if "imageUrl" in payload_in:
        image_url = payload_in.get("imageUrl")
        forward["imageUrl"] = None if image_url is None else _text(image_url) or None
    if not forward:
        return {"success": False, "error": "No updatable fields provided."}
    payload = tools._api_request("PUT", f"/networks/{quote(network_id, safe='')}", forward)
    if payload.get("success") is False:
        return payload
    network = payload.get("network") if isinstance(payload.get("network"), dict) else payload
    if not isinstance(network, dict):
        return {"success": True, "id": network_id}
    out: dict[str, Any] = {
        "success": True,
        "id": _text(network.get("id") or network_id),
        "title": _text(network.get("title"), "Untitled network"),
        "detail": _truncate(network.get("prompt") or network.get("description")) or "",
    }
    image_url = _text(network.get("imageUrl"))
    if image_url:
        out["imageUrl"] = _avatar_url(image_url) or image_url
    elif "imageUrl" in forward and forward.get("imageUrl") is None:
        out["imageUrl"] = None
    return out


@full_router.delete("/networks/{network_id}")
def delete_network(network_id: str) -> dict[str, Any]:
    """Delete a network — REST `DELETE /networks/:id`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request("DELETE", f"/networks/{quote(network_id, safe='')}")
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.get("/networks/{network_id}/members")
def list_network_members(network_id: str) -> dict[str, Any]:
    """List members — REST `GET /networks/:id/members`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request("GET", f"/networks/{quote(network_id, safe='')}/members")
    if payload.get("success") is False:
        return payload
    members = payload.get("members") if isinstance(payload, dict) else None
    return {
        "success": True,
        "members": [_normalize_member(row) for row in _list(members) if isinstance(row, dict)],
    }


@full_router.post("/networks/{network_id}/members")
def add_network_member(network_id: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Add a member — REST `POST /networks/:id/members`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload_in = body if isinstance(body, dict) else {}
    user_id = _text(payload_in.get("userId"))
    if not user_id:
        return {"success": False, "error": "A userId is required."}
    permissions = payload_in.get("permissions")
    if not isinstance(permissions, list) or not permissions:
        permissions = ["member"]
    payload = tools._api_request(
        "POST",
        f"/networks/{quote(network_id, safe='')}/members",
        {"userId": user_id, "permissions": permissions},
    )
    if payload.get("success") is False:
        return payload
    member = payload.get("member") if isinstance(payload, dict) else None
    return {
        "success": True,
        "member": _normalize_member(member) if isinstance(member, dict) else None,
    }


@full_router.patch("/networks/{network_id}/members/{member_id}")
def update_network_member(
    network_id: str, member_id: str, body: dict[str, Any] | None = Body(default=None)
) -> dict[str, Any]:
    """Update member role — REST `PATCH /networks/:id/members/:memberId`."""
    network_id = _text(network_id)
    member_id = _text(member_id)
    if not network_id or not member_id:
        return {"success": False, "error": "Network id and member id are required."}
    payload_in = body if isinstance(body, dict) else {}
    permissions = payload_in.get("permissions")
    if not isinstance(permissions, list) or not permissions:
        return {"success": False, "error": "permissions must be a non-empty list."}
    payload = tools._api_request(
        "PATCH",
        f"/networks/{quote(network_id, safe='')}/members/{quote(member_id, safe='')}",
        {"permissions": permissions},
    )
    if payload.get("success") is False:
        return payload
    member = payload.get("member") if isinstance(payload, dict) else None
    return {
        "success": True,
        "member": _normalize_member(member) if isinstance(member, dict) else None,
    }


@full_router.delete("/networks/{network_id}/members/{member_id}")
def remove_network_member(network_id: str, member_id: str) -> dict[str, Any]:
    """Remove a member — REST `DELETE /networks/:id/members/:memberId`."""
    network_id = _text(network_id)
    member_id = _text(member_id)
    if not network_id or not member_id:
        return {"success": False, "error": "Network id and member id are required."}
    payload = tools._api_request(
        "DELETE",
        f"/networks/{quote(network_id, safe='')}/members/{quote(member_id, safe='')}",
    )
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.post("/networks/{network_id}/members/invite")
def invite_network_member(network_id: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Invite by email — REST `POST /networks/:id/members/invite`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload_in = body if isinstance(body, dict) else {}
    email = _text(payload_in.get("email"))
    if not email or "@" not in email:
        return {"success": False, "error": "A valid email is required."}
    forward: dict[str, Any] = {"email": email}
    name = _text(payload_in.get("name"))
    if name:
        forward["name"] = name[:200]
    payload = tools._api_request(
        "POST",
        f"/networks/{quote(network_id, safe='')}/members/invite",
        forward,
    )
    if payload.get("success") is False:
        return payload
    out = dict(payload) if isinstance(payload, dict) else {}
    out.setdefault("success", True)
    return out


@full_router.get("/networks/search-users")
def search_network_users(q: str = "", networkId: str = "") -> dict[str, Any]:
    """Search users to add — REST `GET /networks/search-users`."""
    query = _text(q)
    if not query:
        return {"success": True, "users": []}
    path = f"/networks/search-users?q={quote(query)}"
    network_id = _text(networkId)
    if network_id:
        path += f"&networkId={quote(network_id, safe='')}"
    payload = tools._api_request("GET", path)
    if payload.get("success") is False:
        return payload
    users = payload.get("users") if isinstance(payload, dict) else None
    return {
        "success": True,
        "users": [_normalize_member(row) for row in _list(users) if isinstance(row, dict)],
    }


@full_router.patch("/networks/{network_id}/permissions")
def update_network_permissions(network_id: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Owner visibility toggle — REST `PATCH /networks/:id/permissions` (web Access tab)."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload_in = body if isinstance(body, dict) else {}
    join_policy = _text(payload_in.get("joinPolicy"))
    if join_policy not in ("anyone", "invite_only"):
        return {"success": False, "error": "joinPolicy must be 'anyone' or 'invite_only'."}
    payload = tools._api_request(
        "PATCH",
        f"/networks/{quote(network_id, safe='')}/permissions",
        {"joinPolicy": join_policy},
    )
    if payload.get("success") is False:
        return payload
    network = payload.get("network") if isinstance(payload.get("network"), dict) else payload
    if not isinstance(network, dict):
        return {"success": True}
    perms = network.get("permissions") if isinstance(network.get("permissions"), dict) else {}
    out: dict[str, Any] = {"success": True, "id": _text(network.get("id") or network_id)}
    jp = _text(perms.get("joinPolicy") or join_policy)
    if jp in ("anyone", "invite_only"):
        out["joinPolicy"] = jp
    invite = perms.get("invitationLink") if isinstance(perms, dict) else None
    code = _text(invite.get("code")) if isinstance(invite, dict) else ""
    if code:
        out["invitationLink"] = {"code": code}
    return out


@full_router.patch("/networks/{network_id}/regenerate-invitation")
def regenerate_network_invitation(network_id: str) -> dict[str, Any]:
    """Rotate the owner share link — REST `PATCH /networks/:id/regenerate-invitation`."""
    network_id = _text(network_id)
    if not network_id:
        return {"success": False, "error": "A network id is required."}
    payload = tools._api_request(
        "PATCH",
        f"/networks/{quote(network_id, safe='')}/regenerate-invitation",
        {},
    )
    if payload.get("success") is False:
        return payload
    network = payload.get("network") if isinstance(payload.get("network"), dict) else payload
    if not isinstance(network, dict):
        return {"success": True}
    perms = network.get("permissions") if isinstance(network.get("permissions"), dict) else {}
    out: dict[str, Any] = {"success": True, "id": _text(network.get("id") or network_id)}
    invite = perms.get("invitationLink") if isinstance(perms, dict) else None
    code = _text(invite.get("code")) if isinstance(invite, dict) else ""
    if code:
        out["invitationLink"] = {"code": code}
    return out


def _sanitize_network_request_input(body: Any) -> tuple[dict[str, Any] | None, str | None]:
    """Validate/normalize the early-access request form fields before forwarding.

    Same create fields as Mac/create-network (name, purpose/description, imageUrl,
    joinPolicy) plus expectedSize. `notes` remains accepted for older clients.
    """
    if not isinstance(body, dict):
        return None, "Request body must be an object."
    name = _text(body.get("name"))
    if not name:
        return None, "A network name is required."
    payload: dict[str, Any] = {"name": name[:200]}
    for key in ("purpose", "expectedSize", "notes"):
        value = _text(body.get(key))
        if value:
            payload[key] = value[:2000]
    join_policy = _text(body.get("joinPolicy"))
    if join_policy in ("anyone", "invite_only"):
        payload["joinPolicy"] = join_policy
    if "imageUrl" in body:
        image_url = body.get("imageUrl")
        if image_url is None:
            payload["imageUrl"] = None
        else:
            value = _text(image_url)
            if value:
                payload["imageUrl"] = value[:2000]
    return payload, None


def _normalize_network_request(request: Any) -> dict[str, Any]:
    """Shape a NetworkRequest DTO into the fields the dashboard renders."""
    if not isinstance(request, dict):
        return {}
    item: dict[str, Any] = {
        "id": _text(request.get("id")),
        "title": _text(request.get("title") or request.get("name"), "Untitled network"),
        "status": _text(request.get("status"), "pending"),
    }
    for key in ("purpose", "expectedSize", "notes", "reviewNote", "submittedAt", "joinPolicy"):
        value = _text(request.get(key))
        if value:
            item[key] = value
    image_url = _avatar_url(request.get("imageUrl"))
    if image_url:
        item["imageUrl"] = image_url
    return item


@full_router.get("/network-requests")
def list_network_requests() -> dict[str, Any]:
    """The caller's own early-access network requests, plus the staff `canReview` flag."""
    payload = tools._api_request("GET", "/network-requests")
    if payload.get("success") is False:
        return payload
    raw = payload.get("requests")
    items = [_normalize_network_request(r) for r in raw] if isinstance(raw, list) else []
    return {
        "success": True,
        "requests": [r for r in items if r.get("id")],
        "canReview": payload.get("canReview") is True,
    }


@full_router.post("/network-requests")
def create_network_request(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Submit a reviewed "create a network" request via REST `POST /network-requests`."""
    request_body, validation_error = _sanitize_network_request_input(body)
    if validation_error:
        return {"success": False, "error": validation_error}
    payload = tools._api_request("POST", "/network-requests", request_body)
    if payload.get("success") is False:
        return payload
    return {"success": True, "request": _normalize_network_request(payload.get("request"))}


@full_router.patch("/network-requests/{request_id}")
def update_network_request(
    request_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Update and resubmit the caller's own request via REST `PATCH /network-requests/:id`."""
    request_id = _text(request_id)
    if not request_id:
        return {"success": False, "error": "A request id is required."}
    request_body, validation_error = _sanitize_network_request_input(body)
    if validation_error:
        return {"success": False, "error": validation_error}
    payload = tools._api_request("PATCH", f"/network-requests/{quote(request_id, safe='')}", request_body)
    if payload.get("success") is False:
        return payload
    return {"success": True, "request": _normalize_network_request(payload.get("request"))}


@full_router.delete("/network-requests/{request_id}")
def dismiss_network_request(request_id: str) -> dict[str, Any]:
    """Dismiss (withdraw) the caller's own request via REST `DELETE /network-requests/:id`."""
    request_id = _text(request_id)
    if not request_id:
        return {"success": False, "error": "A request id is required."}
    payload = tools._api_request("DELETE", f"/network-requests/{quote(request_id, safe='')}")
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.post("/opportunities/{opportunity_id}/accept")
def accept_opportunity(
    opportunity_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Accept an opportunity via REST `PATCH /opportunities/:id/status` → status=accepted."""
    opportunity_id = _text(opportunity_id)
    if not opportunity_id:
        return {"success": False, "error": "An opportunity id is required."}
    scope_id = _text(body.get("intentId") or body.get("scopeId")) if isinstance(body, dict) else ""
    payload = _update_opportunity(opportunity_id, "accepted", scope_id or None)
    if payload.get("success") is False:
        return payload
    return {"success": True, "status": "accepted"}


@full_router.post("/opportunities/{opportunity_id}/skip")
def skip_opportunity(
    opportunity_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Skip (decline) an opportunity via REST `PATCH /opportunities/:id/status` → status=rejected."""
    opportunity_id = _text(opportunity_id)
    if not opportunity_id:
        return {"success": False, "error": "An opportunity id is required."}
    scope_id = _text(body.get("intentId") or body.get("scopeId")) if isinstance(body, dict) else ""
    payload = _update_opportunity(opportunity_id, "rejected", scope_id or None)
    if payload.get("success") is False:
        return payload
    return {"success": True, "status": "rejected"}


@full_router.post("/opportunities/{opportunity_id}/start-chat")
def start_chat(
    opportunity_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Open (or resolve) the DM for an opportunity via REST `POST /opportunities/:id/start-chat`.

    Returns the conversation id so the dashboard can open the Messages panel.
    """
    opportunity_id = _text(opportunity_id)
    if not opportunity_id:
        return {"success": False, "error": "An opportunity id is required."}
    scope_id = _text(body.get("intentId") or body.get("scopeId")) if isinstance(body, dict) else ""
    payload = _start_chat(opportunity_id, scope_id or None)
    if payload.get("success") is False:
        return payload
    conversation_id = _text(payload.get("conversationId"))
    if not conversation_id:
        return {"success": False, "error": "Start chat did not return a conversation.", "response": payload}
    result: dict[str, Any] = {"success": True, "conversationId": conversation_id}
    counterpart_id = _text(payload.get("counterpartUserId"))
    if counterpart_id:
        result["counterpartUserId"] = counterpart_id
    result["chatUrl"] = f"{_web_url()}/chat/{quote(conversation_id, safe='')}"
    return result


_INTENT_STATUSES = {"active", "paused"}


@full_router.post("/intents/{intent_id}/status")
def set_intent_status(
    intent_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Pause/resume one of the caller's intents via REST `PATCH /intents/:id/status`."""
    intent_id = _text(intent_id)
    if not intent_id:
        return {"success": False, "error": "An intent id is required."}
    status = _text(body.get("status")).lower() if isinstance(body, dict) else ""
    if status not in _INTENT_STATUSES:
        return {"success": False, "error": "status must be one of: active, paused."}
    payload = tools._api_request("PATCH", f"/intents/{quote(intent_id, safe='')}/status", {"status": status})
    if payload.get("success") is False:
        return payload
    return {"success": True, "status": status}


@full_router.get("/profile")
def profile() -> dict[str, Any]:
    """Return the current user's profile.

    Identity (name, intro, location), avatar, and socials come from the public
    `GET /users/:id` — identity lives on the user row, there is no separate
    context record to overlay. Email, timezone, and notification preferences
    are sourced from the API-key-capable `GET /auth/me` (email stays read-only
    — see `_MOCKED_PROFILE_FIELDS`).
    """
    me = _fetch_me()
    user_id = _text(me.get("id"))
    if not user_id:
        return {"success": False, "error": "Could not resolve the current user from the configured API key."}

    user = _fetch_user(user_id)

    profile_obj: dict[str, Any] = {
        "id": user_id,
        "username": _text(user.get("username")),
        "name": _text(user.get("name")),
        "intro": _text(user.get("intro")),
        "location": _text(user.get("location")),
        "avatar": _avatar_url(user.get("avatar")),
        "socials": _profile_socials(user),
        "email": _text(me.get("email")),
        "timezone": _text(me.get("timezone")),
        "notificationPreferences": _notification_preferences(me.get("notificationPreferences")),
    }
    return {
        "success": True,
        "profile": profile_obj,
        "onboarding": _onboarding_gate(me),
        "mockedFields": _MOCKED_PROFILE_FIELDS,
    }


@full_router.get("/profile/{user_id}")
def public_profile(user_id: str) -> dict[str, Any]:
    """Return another user's public, read-only profile (web `/u/:id` equivalent).

    Backed entirely by the public `GET /users/:id` (avatar, socials, name, intro,
    location) — identity lives on the user row, there is no separate context
    record to overlay.
    """
    user_id = _text(user_id)
    if not user_id:
        return {"success": False, "error": "A user id is required."}

    current_user_id = _resolve_user_id()
    if not current_user_id:
        return {"success": False, "error": "Could not resolve the current user from the configured API key."}
    if user_id == current_user_id:
        user = _fetch_user(user_id)
    else:
        # The user row does not depend on the visibility list, so fetch it
        # while that list is in flight instead of after it returns.
        with ThreadPoolExecutor(max_workers=2) as pool:
            visible_future = pool.submit(_visible_counterpart_user_ids, current_user_id)
            user_future = pool.submit(_fetch_user, user_id)
            if user_id not in visible_future.result():
                return {"success": False, "error": "Profile is not visible from the current dashboard."}
            user = user_future.result()
    if isinstance(user, dict) and user.get("success") is False:
        return user

    profile_obj: dict[str, Any] = {
        "id": user_id,
        "username": _text(user.get("username")),
        "name": _text(user.get("name")),
        "intro": _text(user.get("intro")),
        "location": _text(user.get("location")),
        "avatar": _avatar_url(user.get("avatar")),
        "socials": _profile_socials(user),
    }
    return {"success": True, "profile": profile_obj, "readOnly": True}


@full_router.patch("/profile")
def update_profile(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Persist a profile update via the API-key-capable `PATCH /auth/profile/update`.

    Accepts name, username (null clears it), intro, location, timezone, socials[],
    notificationPreferences, and an optional avatar URL (produced by `POST /profile/avatar`).
    """
    update, validation_error = _sanitize_profile_update(body)
    if validation_error:
        return {"success": False, "error": validation_error}
    avatar = _text(body.get("avatar")) if isinstance(body, dict) else ""
    if avatar:
        update = dict(update or {})
        update["avatar"] = avatar
    if not update:
        return {"success": True, "applied": {}}
    payload = tools._api_request("PATCH", "/auth/profile/update", update)
    if payload.get("success") is False:
        return payload
    if "notificationPreferences" in update:
        import time
        negotiator.write_state(_negotiator_state_path(), morning=time.time())
    return {"success": True, "applied": update}


@full_router.post("/profile/avatar")
def upload_avatar(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Upload an avatar image (data URL) to `POST /storage/avatars`, returning its public URL.

    The client sends the picked file as a base64 `dataUrl`; this decodes it and
    re-forwards it as multipart/form-data (field `avatar`) with the plugin API key.
    """
    data_url = _text(body.get("dataUrl")) if isinstance(body, dict) else ""
    content, content_type, decode_error = _decode_data_url(data_url)
    if decode_error:
        return {"success": False, "error": decode_error}
    filename = _avatar_filename(content_type)
    payload = _api_multipart("/storage/avatars", "avatar", filename, content, content_type)
    if payload.get("success") is False:
        return payload
    avatar_url = _text(payload.get("avatarUrl"))
    if not avatar_url:
        return {"success": False, "error": "Avatar upload did not return a URL.", "response": payload}
    return {"success": True, "avatarUrl": _avatar_url(avatar_url)}


@full_router.post("/network-images")
def upload_network_image(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Upload a network picture (data URL) to `POST /storage/network-images`.

    Same data-URL → multipart pattern as `/profile/avatar`, field name `image`.
    """
    data_url = _text(body.get("dataUrl")) if isinstance(body, dict) else ""
    content, content_type, decode_error = _decode_data_url(data_url)
    if decode_error:
        return {"success": False, "error": decode_error}
    filename = f"network.{_AVATAR_EXTENSIONS.get(content_type, 'png')}"
    payload = _api_multipart("/storage/network-images", "image", filename, content, content_type)
    if payload.get("success") is False:
        return payload
    image_url = _text(payload.get("imageUrl"))
    if not image_url:
        return {"success": False, "error": "Network image upload did not return a URL.", "response": payload}
    return {"success": True, "imageUrl": _avatar_url(image_url)}


@full_router.post("/profile/intro")
def generate_intro(_body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Research public profile data via `POST /enrichment/enrich` and return intro."""
    payload = tools._api_request("POST", "/enrichment/enrich")
    if payload.get("success") is False:
        return payload
    profile = payload.get("profile") if isinstance(payload.get("profile"), dict) else {}
    intro = _text(profile.get("intro") or payload.get("intro"))
    return {"success": True, "intro": intro}


@full_router.post("/onboarding/enrich")
def onboarding_enrich(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Run Mac-parity sync public research (`POST /enrichment/enrich`) for first-run review.

    The name the person confirmed on the first-run card is forwarded as the hint,
    since the account name from a browser handshake is often a handle or wrong.
    """
    hints = {"name": _text((body or {}).get("name"))}
    payload = tools._api_request("POST", "/enrichment/enrich", hints)
    if payload.get("success") is False:
        return payload
    profile = payload.get("profile") if isinstance(payload.get("profile"), dict) else {}
    socials = [
        {"label": _text(s.get("label")), "value": _text(s.get("value"))}
        for s in _list(profile.get("socials"))
        if isinstance(s, dict) and _text(s.get("label")) and _text(s.get("value"))
    ]
    return {
        "success": True,
        "enriched": bool(payload.get("enriched", True)),
        "profile": {
            "name": _text(profile.get("name")) or None,
            "intro": _text(profile.get("intro")) or None,
            "location": _text(profile.get("location")) or None,
            "avatar": _avatar_url(profile.get("avatar")) or None,
            "socials": socials,
        },
    }


@full_router.post("/onboarding/confirm")
def onboarding_confirm(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Confirm the first-run profile review (Mac settings `enrich` path).

    Writes name/intro/location/socials via `PATCH /auth/profile/update`, then
    confirms the profile via `POST /auth/onboarding/confirm-profile` (sets
    `onboarding.profileConfirmedAt`).
    """
    if not isinstance(body, dict):
        return {"success": False, "error": "Confirm body must be an object."}
    update, validation_error = _sanitize_profile_update(body)
    if validation_error:
        return {"success": False, "error": validation_error}
    if not update:
        return {"success": False, "error": "Name, intro, location, or socials are required."}

    payload = tools._api_request("PATCH", "/auth/profile/update", update)
    if payload.get("success") is False:
        return payload

    confirm = tools._api_request("POST", "/auth/onboarding/confirm-profile")
    if confirm.get("success") is False:
        return confirm

    return {"success": True, "onboarding": _onboarding_gate(), "applied": update}


@full_router.patch("/intents/{intent_id}/archive")
def archive_intent(intent_id: str) -> dict[str, Any]:
    """Archive one of the caller's intents via `PATCH /intents/:id/archive`."""
    intent_id = _text(intent_id)
    if not intent_id:
        return {"success": False, "error": "An intent id is required."}
    payload = tools._api_request("PATCH", f"/intents/{quote(intent_id, safe='')}/archive")
    if payload.get("success") is False:
        return payload
    return {"success": True}


@full_router.post("/intents/prepare")
def prepare_intent(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Prepare a draft intent via REST `POST /intents/prepare`.

    @returns `{ status: "ready", payload, preparationReceipt }` or
             `{ status, payload, feedback, recovery }` when the draft needs answers.
    """
    body = body if isinstance(body, dict) else {}
    payload_text = _text(body.get("payload"))
    if not payload_text:
        return {"success": False, "error": "Say what you're looking for first."}
    answers = body.get("answers") if isinstance(body.get("answers"), list) else []
    request: dict[str, Any] = {"payload": payload_text, "answers": answers}
    # Follow-up answers go in as a second pass, as Index Web sends them.
    turn = body.get("turn")
    if isinstance(turn, int) and not isinstance(turn, bool) and 1 <= turn <= 2:
        request["turn"] = turn
    return tools._api_request("POST", "/intents/prepare", request)


@full_router.post("/intents")
def create_intent(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Create a prepared intent via REST `POST /intents`.

    @returns `{ success: True, intentId }` or the API's error payload.
    """
    body = body if isinstance(body, dict) else {}
    description = body.get("description") if isinstance(body.get("description"), str) else ""
    if not description.strip():
        return {"success": False, "error": "An intent description is required."}
    request: dict[str, Any] = {"description": description}
    receipt = _text(body.get("preparationReceipt"))
    if receipt:
        request["preparationReceipt"] = receipt
    payload = tools._api_request("POST", "/intents", request)
    if payload.get("success") is False:
        return payload
    return {"success": True, "intentId": payload.get("intentId")}


# ─────────────────────────────────────────────────────────────────────────────
# Conversations / realtime DMs
#
# All endpoints are participant-gated server-side. The list is normalized to a
# dashboard-safe counterpart summary; messages are passed through mostly raw so
# the client normalizes both REST and SSE payloads through one code path.
# ─────────────────────────────────────────────────────────────────────────────


def parse_sse_data_line(line: bytes) -> dict[str, Any] | None:
    """Parse one complete dictionary-valued SSE ``data:`` line.

    Comments, other SSE fields, partial EOF data, malformed UTF-8/JSON, and
    non-object JSON values are deliberately ignored.
    """
    if not isinstance(line, bytes) or not line.endswith(b"\n"):
        return None
    content = line[:-1]
    if content.endswith(b"\r"):
        content = content[:-1]
    if not content.startswith(b"data:"):
        return None
    payload = content[len(b"data:"):]
    if payload.startswith(b" "):
        payload = payload[1:]
    try:
        parsed = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


async def _watch_websocket_disconnect(websocket: WebSocket) -> None:
    """Return when the Hermes client disconnects, independent of relay writes."""
    try:
        while True:
            message = await websocket.receive()
            if not isinstance(message, dict) or message.get("type") == "websocket.disconnect":
                return
    except WebSocketDisconnect:
        return


async def _relay_sse_to_websocket(websocket: WebSocket, path: str) -> None:
    """Relay transport-owned SSE frames to a dashboard WebSocket."""
    await websocket.accept()
    iterator = tools.get_transport().stream_sse(path)
    relay_task: asyncio.Task[None] | None = None
    disconnect_task: asyncio.Task[None] | None = None

    def next_frame() -> bytes | None:
        try:
            return next(iterator)
        except StopIteration:
            return None

    async def relay_upstream() -> None:
        while True:
            line = await asyncio.to_thread(next_frame)
            if line is None:
                return
            event = parse_sse_data_line(line)
            if event is not None:
                await websocket.send_json(event)

    try:
        relay_task = asyncio.create_task(relay_upstream())
        disconnect_task = asyncio.create_task(_watch_websocket_disconnect(websocket))
        done, _pending = await asyncio.wait(
            {relay_task, disconnect_task}, return_when=asyncio.FIRST_COMPLETED
        )
        if relay_task in done:
            await relay_task
    except WebSocketDisconnect:
        return
    except Exception as exc:  # noqa: BLE001
        try:
            await websocket.send_json({"type": "error", "error": str(exc)})
        except Exception:  # noqa: BLE001
            pass
    finally:
        for task in (relay_task, disconnect_task):
            if task is not None and not task.done():
                task.cancel()
        await asyncio.gather(
            *(task for task in (relay_task, disconnect_task) if task is not None),
            return_exceptions=True,
        )
        close = getattr(iterator, "close", None)
        if callable(close):
            await asyncio.to_thread(close)

def _message_text(parts: Any) -> str:
    # Message text lives either in a data part (data.message /
    # data.assessment.reasoning) or in a plain text part. Parts use `kind`
    # (agent A2A) or `type` (plain) as the discriminator.
    data_part: dict[str, Any] | None = None
    text_part: str = ""
    for part in _list(parts):
        if not isinstance(part, dict):
            continue
        if data_part is None and (part.get("kind") == "data" or part.get("type") == "data"):
            if isinstance(part.get("data"), dict):
                data_part = part
        if not text_part:
            text = _text(part.get("text"))
            if text:
                text_part = text
    if data_part is not None:
        data = data_part.get("data") or {}
        message = _text(data.get("message"))
        if message:
            return message
        assessment = data.get("assessment") if isinstance(data.get("assessment"), dict) else {}
        reasoning = _text(assessment.get("reasoning"))
        if reasoning:
            return reasoning
    return text_part


def _counterpart_participant(conversation: dict[str, Any], current_user_id: str) -> dict[str, Any]:
    # The caller may appear either as the bare userId (DMs) or as the
    # `agent:<userId>` participant (negotiation/opportunity threads); skip both
    # so agent threads don't pick the user's own agent as the counterpart.
    self_ids = {current_user_id, "agent:" + current_user_id} if current_user_id else set()
    for participant in _list(conversation.get("participants")):
        if isinstance(participant, dict) and _text(participant.get("participantId")) not in self_ids:
            return participant
    return {}


def _is_h2h(conversation: dict[str, Any]) -> bool:
    # Human-to-human, matching the web app's Messages filter (ChatSidebar): a
    # conversation with exactly two participants, both of `participantType`
    # 'user'. Excludes human-to-agent and agent-to-agent (negotiation) threads.
    participants = [p for p in _list(conversation.get("participants")) if isinstance(p, dict)]
    return len(participants) == 2 and all(_text(p.get("participantType")) == "user" for p in participants)


def _conversation_kind(conversation: dict[str, Any]) -> str:
    for participant in _list(conversation.get("participants")):
        if not isinstance(participant, dict):
            continue
        if _text(participant.get("participantType")) == "agent" or _text(participant.get("participantId")).startswith("agent:"):
            return "negotiation"
    return "dm"


def _normalize_conversation(conversation: dict[str, Any], current_user_id: str) -> dict[str, Any]:
    counterpart = _counterpart_participant(conversation, current_user_id)
    metadata = conversation.get("metadata") if isinstance(conversation.get("metadata"), dict) else {}
    # Agent participants expose the human behind them via `ownerName`.
    counterpart_name = _text(counterpart.get("ownerName")) or _text(counterpart.get("name"))
    last_message = conversation.get("lastMessage") if isinstance(conversation.get("lastMessage"), dict) else None
    return {
        "id": _text(conversation.get("id")),
        "title": _text(metadata.get("title")) or counterpart_name or "Conversation",
        "counterpartUserId": _text(counterpart.get("participantId")),
        "counterpartName": counterpart_name,
        "avatar": _avatar_url(counterpart.get("avatar")),
        "kind": _conversation_kind(conversation),
        "lastMessageAt": _text(conversation.get("lastMessageAt")),
        "lastMessagePreview": _truncate(_message_text(last_message.get("parts")), 120) if last_message else "",
        "unreadCount": int(conversation.get("unreadCount") or 0),
    }


@full_router.get("/conversations")
def list_conversations() -> dict[str, Any]:
    """List the caller's conversations (participant-gated) as counterpart summaries."""
    # Negotiation-graph rewrite (#1494): this used to also fire an off-thread
    # negotiation_wake tick here (piggy-backing desktop's 15s poll as a cheap
    # pickup heartbeat, since the REST bridge buffers SSE). Pickup is gone,
    # and so is negotiation_wake.py itself (#1494 round-3, Option A) --
    # external-agent negotiation dispatch is offline, so there is no
    # server-side intent left to tick or wake on at all.
    current_user_id = _resolve_user_id()
    if not current_user_id:
        return {"success": False, "error": "Could not resolve the current user from the configured API key."}
    payload = tools._api_request("GET", "/conversations")
    if payload.get("success") is False:
        return payload
    conversations = [
        _normalize_conversation(row, current_user_id)
        for row in _list(payload.get("conversations"))
        if isinstance(row, dict) and _is_h2h(row)
    ]
    return {"success": True, "conversations": conversations, "currentUserId": current_user_id}


@full_router.post("/conversations/dm")
def create_dm(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Get or create a direct-message conversation with a peer user."""
    peer_user_id = _text(body.get("peerUserId")) if isinstance(body, dict) else ""
    if not peer_user_id:
        return {"success": False, "error": "peerUserId is required."}
    payload = tools._api_request("POST", "/conversations/dm", {"peerUserId": peer_user_id})
    if payload.get("success") is False:
        return payload
    conversation = payload.get("conversation") if isinstance(payload.get("conversation"), dict) else {}
    current_user_id = _resolve_user_id() or ""
    return {"success": True, "conversation": _normalize_conversation(conversation, current_user_id)}


@full_router.get("/conversations/{conversation_id}/messages")
def list_messages(conversation_id: str) -> dict[str, Any]:
    """Return a conversation's messages (raw parts) plus the caller's userId for normalization."""
    conversation_id = _text(conversation_id)
    if not conversation_id:
        return {"success": False, "error": "A conversation id is required."}
    current_user_id = _resolve_user_id() or ""
    payload = tools._api_request("GET", f"/conversations/{quote(conversation_id, safe='')}/messages")
    if payload.get("success") is False:
        return payload
    messages = [row for row in _list(payload.get("messages")) if isinstance(row, dict)]
    return {"success": True, "messages": messages, "currentUserId": current_user_id}


@full_router.post("/conversations/{conversation_id}/messages")
def send_message(conversation_id: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Send a text message into a conversation."""
    conversation_id = _text(conversation_id)
    if not conversation_id:
        return {"success": False, "error": "A conversation id is required."}
    text = _text(body.get("text")) if isinstance(body, dict) else ""
    if not text:
        return {"success": False, "error": "Message text is required."}
    payload = tools._api_request(
        "POST",
        f"/conversations/{quote(conversation_id, safe='')}/messages",
        {"parts": [{"type": "text", "text": text}]},
    )
    if payload.get("success") is False:
        return payload
    message = payload.get("message") if isinstance(payload.get("message"), dict) else payload
    return {"success": True, "message": message}


@full_router.get("/opportunities/{opportunity_id}/counterpart")
def opportunity_counterpart(opportunity_id: str) -> dict[str, Any]:
    """Resolve an opportunity to the person on the other side of it.

    A notification names the opportunity; the panel it opens is that person's
    profile, so the tap needs this one hop. `intentId` is the viewer's own
    intent, so the profile can open on that intent instead of whatever was
    already selected.
    """
    opportunity_id = _text(opportunity_id)
    if not opportunity_id:
        return {"success": False, "error": "An opportunity id is required."}
    current_user_id = _resolve_user_id()
    if not current_user_id:
        return {"success": False, "error": "Could not resolve the current user from the configured API key."}
    payload = tools._api_request("GET", f"/opportunities/{quote(opportunity_id, safe='')}")
    if payload.get("success") is False:
        return payload
    opp = payload.get("opportunity") if isinstance(payload.get("opportunity"), dict) else payload
    counterpart_id = _counterpart_user_id(opp, current_user_id)
    if not counterpart_id:
        return {"success": False, "error": "That opportunity has no counterpart to open."}
    result: dict[str, Any] = {"success": True, "userId": counterpart_id}
    intent_id = _text(opp.get("intentId"))
    if intent_id:
        result["intentId"] = intent_id
    return result


@full_router.get("/opportunities/{opportunity_id}/negotiation")
def opportunity_negotiation(opportunity_id: str) -> dict[str, Any]:
    """The A2A transcript behind a match: each turn, its action, and who took it.

    A negotiating row says only that two agents are talking; this is what they
    said, so the owner can read it before accepting or passing.
    """
    opportunity_id = _text(opportunity_id)
    if not opportunity_id:
        return {"success": False, "error": "An opportunity id is required."}
    current_user_id = _resolve_user_id()
    payload = tools._api_request(
        "GET",
        f"/opportunities/{quote(opportunity_id, safe='')}/negotiation",
    )
    if payload.get("success") is False:
        return payload
    negotiation = payload.get("negotiation") if isinstance(payload.get("negotiation"), dict) else {}
    counterparty = negotiation.get("counterparty")
    counterparty = counterparty if isinstance(counterparty, dict) else {}
    name = _text(counterparty.get("name"), "Match")
    turns: list[dict[str, Any]] = []
    for turn in _list(negotiation.get("turns")):
        if not isinstance(turn, dict):
            continue
        seat = _text(turn.get("seatUserId"))
        mine = bool(current_user_id) and seat == current_user_id
        turns.append({
            "id": _text(turn.get("id")),
            "mine": mine,
            "name": "your agent" if mine else f"{name}'s agent",
            "action": _text(turn.get("action")),
            "text": _text(turn.get("message")),
            "createdAt": _text(turn.get("createdAt")),
            "roles": [
                _text(role.get("role") if isinstance(role, dict) else role)
                for role in _list(turn.get("suggestedRoles"))
            ],
        })
    return {
        "success": True,
        "negotiation": {
            "name": name,
            "status": _text(negotiation.get("status")),
            "turns": turns,
        },
    }


@full_router.get("/questions")
def personal_questions() -> dict[str, Any]:
    """Cross-intent grouped questions waiting on the user (web Home parity)."""
    payload = tools._api_request("GET", "/personal-agent/questions")
    if payload.get("success") is False:
        return payload
    groups = []
    for raw in _list(payload.get("groups")):
        if not isinstance(raw, dict):
            continue
        card = dict(raw)
        matches = []
        for match in _list(raw.get("matches")):
            if not isinstance(match, dict):
                continue
            m = dict(match)
            cp = m.get("counterparty")
            if isinstance(cp, dict):
                cp_copy = dict(cp)
                av = _avatar_url(cp_copy.get("avatar"))
                if av:
                    cp_copy["avatar"] = av
                m["counterparty"] = cp_copy
            matches.append(m)
        card["matches"] = matches
        groups.append(card)
    return {"success": True, "groups": groups}


@full_router.get("/negotiations")
def list_negotiations(state: str = "", intentId: str = "") -> dict[str, Any]:
    """Live/settled agent negotiations with latest turns (Home 'in progress' wire)."""
    params = []
    if _text(state) in ("open", "settled"):
        params.append(f"state={quote(_text(state), safe='')}")
    if _text(intentId):
        params.append(f"intentId={quote(_text(intentId), safe='')}")
    query = f"/negotiations?{'&'.join(params)}" if params else "/negotiations"
    payload = tools._api_request("GET", query)
    if payload.get("success") is False:
        return payload
    rows = []
    for raw in _list(payload.get("negotiations")):
        if not isinstance(raw, dict):
            continue
        item = dict(raw)
        cp = item.get("counterparty")
        if isinstance(cp, dict):
            cp_copy = dict(cp)
            av = _avatar_url(cp_copy.get("avatar"))
            if av:
                cp_copy["avatar"] = av
            item["counterparty"] = cp_copy
        rows.append(item)
    return {"success": True, "negotiations": rows}


@full_router.get("/users/{user_id}/negotiations")
def user_negotiations(user_id: str) -> dict[str, Any]:
    """Every negotiation the owner's agent has run, via REST `GET /users/:id/negotiations`.

    @returns `{ success, negotiations }`: counterparty, outcome, turn count, timestamps.
    """
    user_id = _text(user_id)
    if not user_id:
        return {"success": False, "error": "A user id is required."}
    payload = tools._api_request("GET", f"/users/{quote(user_id, safe='')}/negotiations?limit=50")
    if payload.get("success") is False:
        return payload
    return {"success": True, "negotiations": _list(payload.get("negotiations"))}


@full_router.get("/agent/conversation")
def agent_conversation(intentId: str = "") -> dict[str, Any]:
    """Return this intent's H2A transcript and the questions still waiting on the owner."""
    intent_id = _text(intentId)
    if not intent_id:
        return {"success": False, "error": "An intent id is required."}
    payload = tools._api_request(
        "GET",
        f"/conversations/agent/messages?intentId={quote(intent_id, safe='')}",
    )
    if payload.get("success") is False:
        return payload
    agent = payload.get("agent") if isinstance(payload.get("agent"), dict) else {}
    return {
        "success": True,
        "conversationId": _text(payload.get("conversationId")),
        "messages": [row for row in _list(payload.get("messages")) if isinstance(row, dict)],
        "agent": {
            "status": _text(agent.get("status"), "hosted"),
            "questions": [row for row in _list(agent.get("questions")) if isinstance(row, dict)],
        },
    }


@full_router.post("/agent/message")
def agent_message(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Send the owner's own words to this intent's personal agent."""
    intent_id = _text(body.get("intentId")) if isinstance(body, dict) else ""
    text = _text(body.get("text")) if isinstance(body, dict) else ""
    if not intent_id or not text:
        return {"success": False, "error": "An intent id and message text are required."}
    return tools._api_request(
        "POST",
        "/conversations/agent/messages",
        {"parts": [{"kind": "text", "text": text}], "metadata": {"intentId": intent_id}},
    )


@full_router.post("/agent/answers")
def agent_answers(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Answer several questions at once, naming each so a stale answer is refused rather than mis-filed."""
    intent_id = _text(body.get("intentId")) if isinstance(body, dict) else ""
    answers = [
        {"questionId": _text(row.get("questionId")), "text": _text(row.get("text"))}
        for row in (_list(body.get("answers")) if isinstance(body, dict) else [])
        if isinstance(row, dict)
    ]
    answers = [row for row in answers if row["questionId"] and row["text"]]
    if not intent_id or not answers:
        return {"success": False, "error": "An intent id and at least one answered question are required."}
    return tools._api_request(
        "POST",
        "/conversations/agent/answers",
        {"intentId": intent_id, "answers": answers},
    )


def _agent_row(agent: Any) -> dict[str, Any]:
    """Map one `/agents` entity onto the negotiator selector's row shape."""
    row = agent if isinstance(agent, dict) else {}
    return {
        "id": _text(row.get("id")),
        "name": _text(row.get("name"), "agent"),
        "description": _text(row.get("description")),
        "status": _text(row.get("status"), "active"),
        "handleNegotiations": row.get("handleNegotiations") is True,
    }


@full_router.get("/agents")
def list_agents() -> dict[str, Any]:
    """The owner's registered agents, and which one currently handles negotiations.

    System agents are dropped: the hosted Index negotiator is the selector's
    "no external agent selected" state, not a row the owner can bind.
    """
    payload = tools._api_request("GET", "/agents")
    if payload.get("success") is False:
        return payload
    rows = [
        _agent_row(agent)
        for agent in _list(payload.get("agents"))
        if isinstance(agent, dict) and _text(agent.get("type")) == "external"
    ]
    rows = [row for row in rows if row["id"]]
    selected = next((row["id"] for row in rows if row["handleNegotiations"]), "")
    return {"success": True, "agents": rows, "selectedAgentId": selected or None}


@full_router.post("/agents")
def create_agent(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    """Register an external agent via REST `POST /agents` (session-only upstream)."""
    name = _text(body.get("name")) if isinstance(body, dict) else ""
    if not name:
        return {"success": False, "error": "An agent name is required."}
    request_body: dict[str, Any] = {"name": name}
    description = _text(body.get("description")) if isinstance(body, dict) else ""
    if description:
        request_body["description"] = description
    payload = tools._api_request("POST", "/agents", request_body)
    if payload.get("success") is False:
        return payload
    agent = _agent_row(payload.get("agent"))
    if name.lower() == "hermes" and agent["id"]:
        tools.remember_local_agent(agent["id"])
    return {"success": True, "agent": agent}


@full_router.patch("/agents/{agent_id}")
def update_agent(
    agent_id: str,
    body: dict[str, Any] | None = Body(default=None),
) -> dict[str, Any]:
    """Bind or release this agent's negotiation executor slot.

    `handleNegotiations: false` is how the hosted Index negotiator is chosen:
    the API clears the owner's binding rather than naming a hosted agent.
    The gateway follows `agent.configuration` on `GET /events` and reads
    `GET /agents/me` to start or stop the sidecar.
    """
    agent_id = _text(agent_id)
    if not agent_id:
        return {"success": False, "error": "An agent id is required."}
    handle = body.get("handleNegotiations") if isinstance(body, dict) else None
    if not isinstance(handle, bool):
        return {"success": False, "error": "handleNegotiations must be true or false."}
    payload = tools._api_request(
        "PATCH",
        f"/agents/{quote(agent_id, safe='')}",
        {"handleNegotiations": handle},
    )
    if payload.get("success") is False:
        return payload
    agent = _agent_row(payload.get("agent"))
    if handle and str(agent.get("name") or "").lower() == "hermes" and agent["id"]:
        tools.remember_local_agent(agent["id"])
    return {"success": True, "agent": agent}


def _conversation_stream():
    """Relay transport-owned, bounded SSE polling to the dashboard tab."""
    try:
        yield from tools.get_transport().stream_sse("/events")
    except Exception as exc:  # noqa: BLE001 - surface a sanitized stream frame.
        message = json.dumps({"type": "error", "error": str(exc)})
        yield f"data: {message}\n\n".encode("utf-8")


@full_router.get("/conversations/stream")
def conversations_stream():
    """SSE proxy for the user's realtime events (messages and notifications)."""
    if StreamingResponse is None:
        return {"success": False, "error": "Streaming is not available in this environment."}
    return StreamingResponse(
        _conversation_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@full_router.websocket("/conversations/socket")
async def conversations_socket(websocket: WebSocket) -> None:
    """Authenticated Hermes WebSocket relay for the user's realtime events."""
    await _relay_sse_to_websocket(websocket, "/events")


router.include_router(full_router)
