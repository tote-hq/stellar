"""A Chromium profile lock left on the volume by a container that is gone."""

import os
import tempfile
import unittest
from pathlib import Path

from coto_live import clear_stale_profile_lock

_NAMES = ("SingletonLock", "SingletonSocket", "SingletonCookie")


def _plant(profile: Path, target: str) -> None:
    os.symlink(target, profile / "SingletonLock")
    os.symlink("/tmp/does-not-exist-socket", profile / "SingletonSocket")
    os.symlink("/tmp/does-not-exist-cookie", profile / "SingletonCookie")


class ProfileLockTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.profile = Path(self._tmp.name) / "coto-1"
        (self.profile / "Default").mkdir(parents=True)
        (self.profile / "Default" / "Preferences").write_text("{}")

    def tearDown(self):
        self._tmp.cleanup()

    def _gone(self):
        for name in _NAMES:
            self.assertFalse(os.path.lexists(self.profile / name), name)
        self.assertTrue((self.profile / "Default" / "Preferences").exists())

    def test_no_lock_returns_none(self):
        self.assertEqual(clear_stale_profile_lock(str(self.profile), hostname="thishost"), "none")
        self.assertTrue((self.profile / "Default" / "Preferences").exists())

    def test_lock_from_other_host_is_cleared(self):
        _plant(self.profile, "otherhost-123")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: True)
        self.assertEqual(got, "cleared")
        self._gone()

    def test_lock_from_this_host_dead_pid_is_cleared(self):
        _plant(self.profile, "thishost-999")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: False)
        self.assertEqual(got, "cleared")
        self._gone()

    def test_lock_from_this_host_live_pid_is_kept(self):
        _plant(self.profile, "thishost-999")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: True)
        self.assertEqual(got, "kept")
        for name in _NAMES:
            self.assertTrue(os.path.lexists(self.profile / name), name)

    def test_unparseable_lock_is_cleared(self):
        _plant(self.profile, "garbage")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: True)
        self.assertEqual(got, "cleared")
        self._gone()

    def test_lock_that_is_a_regular_file_is_cleared(self):
        (self.profile / "SingletonLock").write_text("x")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: True)
        self.assertEqual(got, "cleared")
        self._gone()

    def test_never_follows_the_link(self):
        outside = Path(self._tmp.name) / "outside.txt"
        outside.write_text("keep me")
        os.symlink(str(outside), self.profile / "SingletonLock")
        got = clear_stale_profile_lock(str(self.profile), hostname="thishost", pid_alive=lambda _p: True)
        self.assertEqual(got, "cleared")
        self.assertTrue(outside.exists())
        self.assertFalse(os.path.lexists(self.profile / "SingletonLock"))


if __name__ == "__main__":
    unittest.main()
