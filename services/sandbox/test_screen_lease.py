"""Several viewers per Coto job, one holder (changuito-tasks#268)."""

import unittest

from screen_lease import FULL_CLOSE, MAX_VIEWERS, SEALED_CLOSE, ScreenViewers, claimant

JOB = "ab" * 16
A = "abcdef012345"
B = "0123456789ab"


def _job(phase="needs_human", log=None, kind=None):
    job = {"job_id": JOB, "mode": "coto_real", "status": "running", "phase": phase}
    if log is not None:
        job["control_log"] = log
    if kind:
        job["challenge"] = {"kind": kind}
    return job


def _claim(admin):
    return [{"to": "human", "at": 1, "admin": admin}]


class ScreenLeaseTest(unittest.TestCase):
    def test_two_watchers_coexist(self):
        viewers = ScreenViewers()
        self.assertTrue(viewers.add(JOB, "s1", A))
        self.assertTrue(viewers.add(JOB, "s2", B))
        self.assertEqual(viewers.count(JOB), 2)
        job = _job(phase="shop")
        self.assertFalse(viewers.may_input(job, "s1"))
        self.assertFalse(viewers.may_input(job, "s2"))

    def test_unclaimed_human_control_goes_to_the_newest_socket(self):
        viewers = ScreenViewers()
        viewers.add(JOB, "s1", A)
        viewers.add(JOB, "s2", B)
        job = _job()
        self.assertIs(viewers.holder(job), "s2")
        self.assertTrue(viewers.may_input(job, "s2"))
        self.assertFalse(viewers.may_input(job, "s1"))
        # A handback entry is not a claim.
        job["control_log"] = [{"to": "human", "at": 1, "admin": A}, {"to": "agent", "at": 2, "admin": A}]
        self.assertIsNone(claimant(job))
        self.assertIs(viewers.holder(job), "s2")

    def test_claimed_control_goes_to_that_admins_newest_socket(self):
        viewers = ScreenViewers()
        viewers.add(JOB, "a-laptop", A)
        viewers.add(JOB, "a-phone", A)
        viewers.add(JOB, "b", B)
        job = _job(log=_claim(A))
        self.assertIs(viewers.holder(job), "a-phone")
        self.assertFalse(viewers.may_input(job, "b"))
        self.assertFalse(viewers.may_input(job, "a-laptop"))
        job["control_log"] = _claim(A) + _claim(B)
        self.assertIs(viewers.holder(job), "b")

    def test_a_claimant_without_a_socket_leaves_nobody_in_control(self):
        viewers = ScreenViewers()
        viewers.add(JOB, "b", B)
        job = _job(log=_claim(A))
        self.assertIsNone(viewers.holder(job))
        self.assertFalse(viewers.may_input(job, "b"))

    def test_agent_control_lets_no_socket_input(self):
        viewers = ScreenViewers()
        viewers.add(JOB, "a", A)
        job = _job(phase="shop", log=_claim(A))
        self.assertIsNone(viewers.holder(job))
        self.assertFalse(viewers.may_input(job, "a"))

    def test_cap_refuses_past_max_viewers(self):
        viewers = ScreenViewers()
        for n in range(MAX_VIEWERS):
            self.assertTrue(viewers.add(JOB, f"s{n}", A))
        self.assertFalse(viewers.add(JOB, "extra", A))
        self.assertEqual(viewers.count(JOB), MAX_VIEWERS)
        self.assertTrue(viewers.add("cd" * 16, "other-job", A))
        self.assertEqual(FULL_CLOSE, 1013)

    def test_remove_frees_the_slot(self):
        viewers = ScreenViewers(cap=1)
        viewers.add(JOB, "s1", A)
        self.assertFalse(viewers.add(JOB, "s2", A))
        viewers.remove(JOB, "s1")
        self.assertEqual(viewers.count(JOB), 0)
        self.assertTrue(viewers.add(JOB, "s2", A))
        viewers.remove(JOB, "missing")
        viewers.remove("nope", "s2")

    def test_card_challenge_closes_every_socket_but_the_holder(self):
        viewers = ScreenViewers()
        viewers.add(JOB, "a", A)
        viewers.add(JOB, "b", B)
        job = _job(log=_claim(A), kind="card")
        self.assertFalse(viewers.must_close(job, "a"))
        self.assertTrue(viewers.must_close(job, "b"))
        job["challenge"] = {"kind": "captcha"}
        self.assertFalse(viewers.must_close(job, "b"))
        # A card with nobody holding control closes everyone.
        job = _job(log=_claim("ffffffffffff"), kind="card")
        self.assertTrue(viewers.must_close(job, "a"))
        self.assertTrue(viewers.must_close(job, "b"))
        self.assertEqual(SEALED_CLOSE, 4001)


if __name__ == "__main__":
    unittest.main()
