import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tools import lexusctl


class FakeKeychain:
    def __init__(self, values):
        self.values = dict(values)

    def get(self, name):
        return self.values[name]

    def set(self, name, value):
        self.values[name] = value


class LexusCtlTests(unittest.TestCase):
    def test_refresh_rotates_saved_refresh_token(self):
        keychain = FakeKeychain({"refresh-token": "old"})
        transport = mock.Mock()
        transport.form.return_value = {
            "access_token": "access",
            "id_token": "id",
            "refresh_token": "new",
        }

        tokens = lexusctl.refresh_tokens(keychain, transport)

        self.assertEqual(tokens["access_token"], "access")
        self.assertEqual(keychain.values["refresh-token"], "new")

    def test_refresh_keeps_the_saved_token_when_lexus_sends_none(self):
        keychain = FakeKeychain({"refresh-token": "old"})
        transport = mock.Mock()
        transport.form.return_value = {"error": "invalid_request"}
        with self.assertRaisesRegex(RuntimeError, "invalid_request"):
            lexusctl.refresh_tokens(keychain, transport)
        transport.form.return_value = {"access_token": "access", "id_token": "id"}
        lexusctl.refresh_tokens(keychain, transport)
        self.assertEqual(keychain.values["refresh-token"], "old")

    def test_command_is_submitted_once_and_verified(self):
        # An explicit command is sent even when the snapshot already shows its result
        for before in ("Unlocked", "Locked"):
            with self.subTest(before=before):
                transport = mock.Mock()
                transport.json.side_effect = [
                    {"payload": {"status": status(before, "2026-07-23T19:00:00Z")}},
                    {"payload": {"returnCode": "000000"}},
                    {"payload": {"status": status("Locked", "2026-07-23T19:00:05Z")}},
                ]
                with tempfile.TemporaryDirectory() as directory:
                    result = lexusctl.run_command(
                        transport,
                        headers={},
                        action="lock",
                        state_path=Path(directory) / "state.json",
                        poll_seconds=0,
                        max_polls=1,
                    )

                commands = [
                    call.kwargs["body"]["command"]
                    for call in transport.json.call_args_list
                    if call.kwargs.get("method") == "POST"
                ]
                self.assertEqual(commands, ["door-lock"])
                self.assertTrue(result["verified"])

    def test_command_that_fails_is_not_sent_again(self):
        # Lexus may have taken it all the same, so a failure holds off the next one too
        failures = [RuntimeError("Network error"), {"payload": {"returnCode": "40009"}}]
        for failure in failures:
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                transport = mock.Mock()
                before = {"payload": {"status": status("Locked", "2026-07-23T19:00:00Z")}}
                transport.json.side_effect = [before, failure]
                state_path = Path(directory) / "state.json"
                with self.assertRaisesRegex(RuntimeError, "Network error|rejected"):
                    lexusctl.run_command(
                        transport, headers={}, action="unlock", state_path=state_path
                    )
                with self.assertRaisesRegex(RuntimeError, "cooldown"):
                    lexusctl.run_command(
                        transport, headers={}, action="unlock", state_path=state_path
                    )
                self.assertEqual(transport.json.call_count, 2)

    def test_only_a_newer_report_of_every_door_verifies_a_command(self):
        before = status("Locked", "2026-07-23T19:00:00Z")
        half = status("Unlocked", "2026-07-23T19:00:05Z")
        half["vehicleStatus"] += before["vehicleStatus"]
        doorless = {"occurrenceDate": half["occurrenceDate"], "vehicleStatus": []}
        for after in (before, half, doorless):
            with self.subTest(after=after), tempfile.TemporaryDirectory() as directory:
                transport = mock.Mock()
                transport.json.side_effect = [
                    {"payload": {"status": before}},
                    {"payload": {"returnCode": "000000"}},
                    {"payload": {"status": after}},
                ]
                result = lexusctl.run_command(
                    transport,
                    headers={},
                    action="lock" if after == before else "unlock",
                    state_path=Path(directory) / "state.json",
                    poll_seconds=0,
                    max_polls=1,
                )
                self.assertTrue(result["submitted"])
                self.assertFalse(result["verified"])

    def test_cooldown_ends_with_its_seconds(self):
        with tempfile.TemporaryDirectory() as directory:
            state_path = Path(directory) / "state.json"
            lexusctl.save_submission(state_path, "lock")
            sent = json.loads(state_path.read_text())["submitted_at"]
            with mock.patch.object(lexusctl, "now_epoch", return_value=sent + 89):
                with self.assertRaisesRegex(RuntimeError, "cooldown active for 1s"):
                    lexusctl.guard_cooldown(state_path, cooldown_seconds=90)
            with mock.patch.object(lexusctl, "now_epoch", return_value=sent + 90):
                lexusctl.guard_cooldown(state_path, cooldown_seconds=90)


def status(lock_state, occurrence):
    return {
        "occurrenceDate": occurrence,
        "vehicleStatus": [
            {
                "category": "Doors",
                "sections": [
                    {
                        "section": "Door",
                        "values": [
                            {"value": "Closed", "status": 0},
                            {"value": lock_state, "status": 0},
                        ],
                    }
                ],
            }
        ],
    }


if __name__ == "__main__":
    unittest.main()
