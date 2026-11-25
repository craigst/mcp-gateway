import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import remy_watchers as watchers


class CaptureDelivery:
    def __init__(self):
        self.sent = []

    def send(self, event_id, payload):
        self.sent.append(event_id)
        return True


def settings(classes, *, enabled=True, delivery="instant", times=None):
    return {
        "enabled": True,
        "mode": "all",
        "selected": [],
        "review": {
            "enabled": enabled,
            "delivery": delivery,
            "classes": classes,
            "times": times or ["09:00", "18:00"],
        },
    }


def dm_event():
    return {
        "source": "instagram",
        "event_id": "instagram:thread:1",
        "timestamp": "2026-01-01T08:00:00+00:00",
        "message_id": "1",
        "sender_username": "livecleo",
        "conversation": {"id": "thread", "name": "Cleo"},
        "text": "hello",
    }


def mention_event():
    return {
        "source": "instagram",
        "event_id": "instagram:mention:2",
        "timestamp": "2026-01-01T08:01:00+00:00",
        "message_id": "2",
        "sender_username": "livecleo",
        "conversation": {"id": "ig-media:1", "name": "Instagram activity"},
        "activity_kind": "mention",
        "text": "@cra1gst hi",
    }


class ReviewPolicyTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.store = watchers.StateStore(Path(self.directory.name) / "state.sqlite3")
        self.delivery = CaptureDelivery()

    def tearDown(self):
        self.store.close()
        self.directory.cleanup()

    def test_instagram_dm_only_skips_mentions(self):
        self.assertTrue(watchers.event_allowed(dm_event(), settings(["dm"])))
        self.assertFalse(watchers.event_allowed(mention_event(), settings(["dm"])))
        self.assertTrue(watchers.event_allowed(mention_event(), settings(["dm", "mention"])))

    def test_review_off_drops_without_sending(self):
        watchers.process_events(
            self.store, "instagram", [dm_event()], self.delivery,
            settings=settings(["dm"], enabled=False),
        )
        self.assertEqual(self.delivery.sent, [])
        self.assertEqual(self.store.pending(source="instagram"), [])

    def test_scheduled_holds_until_due_then_releases_once(self):
        policy = settings(["dm"], delivery="scheduled", times=["09:00", "18:00"])
        watchers.process_events(self.store, "instagram", [dm_event()], self.delivery, settings=policy)
        self.assertEqual(self.delivery.sent, [])

        now = datetime(2026, 1, 1, 9, 5, tzinfo=ZoneInfo("Europe/London"))
        watchers.release_scheduled(self.store, "instagram", self.delivery, policy, now=now)
        self.assertEqual(self.delivery.sent, ["instagram:thread:1"])

        watchers.release_scheduled(self.store, "instagram", self.delivery, policy, now=now)
        self.assertEqual(self.delivery.sent, ["instagram:thread:1"])

    def test_scheduled_drops_a_class_unchecked_before_release(self):
        policy = settings(["mention"], delivery="scheduled", times=["09:00"])
        watchers.process_events(self.store, "instagram", [dm_event()], self.delivery, settings=policy)
        now = datetime(2026, 1, 1, 9, 5, tzinfo=ZoneInfo("Europe/London"))
        watchers.release_scheduled(self.store, "instagram", self.delivery, policy, now=now)
        self.assertEqual(self.delivery.sent, [])


if __name__ == "__main__":
    unittest.main()
