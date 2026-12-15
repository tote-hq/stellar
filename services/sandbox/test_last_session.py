"""LS-03 to LS-05. The last session state kept in the profile for the console."""

import asyncio
import json
import os
import stat
import tempfile
import time
import unittest
from unittest.mock import patch

from coto_cookies import LAST_FILE, MAX_AGE_MS, load_last_session, save_last_session
import coto_live


class LastSessionFileTest(unittest.TestCase):
    def test_ls_03_old_or_malformed_is_not_returned(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(load_last_session(tmp, 0))
            self.assertTrue(save_last_session(tmp, "in", 1000))
            self.assertEqual(load_last_session(tmp, 1000 + MAX_AGE_MS), {"session": "in", "at": 1000})
            self.assertIsNone(load_last_session(tmp, 1001 + MAX_AGE_MS))
            for body in ("not json", "[]", '{"session":"maybe","at":1}', '{"session":"in","at":true}', '{"session":["in"],"at":1}'):
                with open(os.path.join(tmp, LAST_FILE), "w", encoding="utf-8") as handle:
                    handle.write(body)
                self.assertIsNone(load_last_session(tmp, 1), body)

    def test_ls_04_the_file_is_private_and_holds_two_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            save_last_session(tmp, "out", 7)
            path = os.path.join(tmp, LAST_FILE)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
            with open(path, encoding="utf-8") as handle:
                self.assertEqual(json.load(handle), {"session": "out", "at": 7})
            self.assertEqual(os.listdir(tmp), [LAST_FILE])

    def test_unknown_and_a_missing_directory_write_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertFalse(save_last_session(tmp, "unknown", 1))
            self.assertEqual(os.listdir(tmp), [])
            self.assertFalse(save_last_session(os.path.join(tmp, "gone"), "in", 1))


class _Page:
    def __init__(self, answer):
        self.answer = answer

    async def evaluate(self, _script, _arg=None):
        return await self.answer()


class _Context:
    def __init__(self, page):
        self.pages = [page] if page else []


class JobEndTest(unittest.IsolatedAsyncioTestCase):
    async def _note(self, answer):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(coto_live, "_LAST_SESSION_TIMEOUT_S", 0.05):
                await coto_live._note_last_session(_Context(_Page(answer) if answer else None), tmp)
            last = load_last_session(tmp, int(time.time() * 1000))
        return last and last["session"]

    async def test_ls_05_a_job_end_writes_what_the_page_answers(self):
        async def logged_in():
            return {"domicilios": []}

        async def logged_out():
            return {"error": {"messageCode": "USER_NOT_AUTHENTICATED"}}

        self.assertEqual(await self._note(logged_in), "in")
        self.assertEqual(await self._note(logged_out), "out")

    async def test_ls_05_a_read_that_fails_or_hangs_is_dropped(self):
        async def crash():
            raise RuntimeError("closed")

        async def hang():
            await asyncio.sleep(60)

        self.assertIsNone(await self._note(crash))
        self.assertIsNone(await asyncio.wait_for(self._note(hang), 2))
        self.assertIsNone(await self._note(None))


if __name__ == "__main__":
    unittest.main()
