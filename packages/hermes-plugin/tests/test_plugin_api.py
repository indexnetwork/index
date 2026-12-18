"""Tests for the web-parity read routes and payload normalizers in plugin_api."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

_API_PATH = Path(__file__).resolve().parent.parent / "dashboard" / "plugin_api.py"
_SPEC = importlib.util.spec_from_file_location("index_plugin_api_test", _API_PATH)
assert _SPEC and _SPEC.loader
plugin_api = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(plugin_api)


class PluginApiWebParityTest(unittest.TestCase):
    def test_radar_item_includes_home_and_person_pane_fields(self) -> None:
        card = {
            "opportunityId": "opp-1",
            "status": "pending",
            "headline": "Both exploring local-first agent orchestration",
            "personalizedSummary": "Shared interest in plugin architecture.",
            "createdAt": "2026-01-02T03:04:05Z",
            "peer": {
                "userId": "user-2",
                "name": "Peer One",
                "avatar": "/avatars/peer-1.png",
                "emailVerified": False,
            },
            "introducer": {
                "userId": "user-3",
                "name": "Introducer A",
                "avatar": "/avatars/intro-a.png",
                "context": "Connected from a shared group",
            },
            "primaryIntent": {"intentId": "int-1", "payload": "Find collaborators"},
        }
        item = plugin_api._radar_item(card)
        self.assertEqual(item["opportunityId"], "opp-1")
        self.assertEqual(item["headline"], "Both exploring local-first agent orchestration")
        self.assertEqual(item["personalizedSummary"], "Shared interest in plugin architecture.")
        self.assertEqual(item["createdAt"], "2026-01-02T03:04:05Z")
        self.assertTrue(item["notOnIndex"])
        self.assertEqual(item["introducer"]["name"], "Introducer A")
        self.assertEqual(item["introducer"]["context"], "Connected from a shared group")

    def test_list_opportunities_forwards_filters_and_normalizes(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_req(method: str, path: str, **_kwargs):
            calls.append((method, path))
            return {
                "opportunities": [
                    {
                        "opportunityId": "opp-9",
                        "status": "pending",
                        "match": {"userId": "user-9", "name": "Peer Nine"},
                    }
                ],
                "meta": {"total": 1},
            }

        with patch.object(plugin_api.tools, "_api_request", side_effect=fake_req):
            res = plugin_api.list_opportunities(
                statuses="pending,accepted",
                peerUserId="user-9",
                presentation="skeleton",
            )
        self.assertTrue(res["success"])
        self.assertEqual(len(res["items"]), 1)
        self.assertEqual(res["items"][0]["opportunityId"], "opp-9")
        self.assertEqual(
            calls[0],
            ("GET", "/opportunities?statuses=pending,accepted&peerUserId=user-9&presentation=skeleton"),
        )

    def test_list_opportunities_home_defaults_to_live_statuses_and_limit(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_req(method: str, path: str, **_kwargs):
            calls.append((method, path))
            return {"opportunities": [], "meta": {}}

        with patch.object(plugin_api.tools, "_api_request", side_effect=fake_req):
            res = plugin_api.list_opportunities()
        self.assertTrue(res["success"])
        self.assertEqual(calls[0], ("GET", "/opportunities?statuses=negotiating,pending,accepted&limit=200"))

    def test_normalize_conversation_preserves_unread_count(self) -> None:
        conv = {
            "id": "conv-1",
            "unreadCount": 3,
            "lastMessageAt": "2026-01-02T03:04:05Z",
            "participants": [
                {"participantType": "user", "participantId": "me-1", "name": "Me"},
                {"participantType": "user", "participantId": "peer-2", "name": "Peer Two"},
            ],
        }
        row = plugin_api._normalize_conversation(conv, "me-1")
        self.assertEqual(row["unreadCount"], 3)

    def test_shared_networks_proxies_user_id(self) -> None:
        with patch.object(
            plugin_api.tools,
            "_api_request",
            return_value={"networks": [{"id": "net-1", "title": "Builders"}]},
        ) as mocked:
            res = plugin_api.shared_networks("user-7")
        self.assertTrue(res["success"])
        self.assertEqual(res["networks"][0]["title"], "Builders")
        mocked.assert_called_once_with("GET", "/networks/shared/user-7")

    def test_personal_questions_resolves_counterparty_avatars(self) -> None:
        with patch.object(
            plugin_api.tools,
            "_api_request",
            return_value={
                "groups": [
                    {
                        "id": "grp-1",
                        "question": "Open to async intros?",
                        "matches": [
                            {
                                "opportunityId": "opp-2",
                                "counterparty": {
                                    "id": "user-4",
                                    "name": "Peer Four",
                                    "avatar": "/avatars/peer-4.png",
                                },
                            }
                        ],
                    }
                ]
            },
        ), patch.object(plugin_api, "_avatar_url", return_value="https://example.test/a.png"):
            res = plugin_api.personal_questions()
        self.assertTrue(res["success"])
        cp = res["groups"][0]["matches"][0]["counterparty"]
        self.assertEqual(cp["avatar"], "https://example.test/a.png")

    def test_list_negotiations_filters_state_and_intent(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_req(method: str, path: str, **_kwargs):
            calls.append((method, path))
            return {
                "negotiations": [
                    {
                        "opportunityId": "opp-5",
                        "state": "open",
                        "counterparty": {"id": "user-5", "name": "Peer Five", "avatar": "/a.png"},
                    }
                ]
            }

        with patch.object(plugin_api.tools, "_api_request", side_effect=fake_req), patch.object(
            plugin_api, "_avatar_url", return_value="https://example.test/p5.png"
        ):
            res = plugin_api.list_negotiations(state="open", intentId="int-5")
        self.assertTrue(res["success"])
        self.assertEqual(res["negotiations"][0]["counterparty"]["avatar"], "https://example.test/p5.png")
        self.assertEqual(calls[0], ("GET", "/negotiations?state=open&intentId=int-5"))


if __name__ == "__main__":
    unittest.main()
