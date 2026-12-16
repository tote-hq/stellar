"""Control of a Coto operator job: agent, person, or nobody."""

import unittest

from coto_control import (
    control_state,
    control_view,
    held_by_person,
    request_handback,
    request_takeover,
)


def _job(**overrides):
    job = {"mode": "coto_real", "status": "running", "phase": "shop"}
    job.update(overrides)
    return job


class ControlStateTest(unittest.TestCase):
    def test_none_for_a_job_that_is_not_running(self):
        self.assertIsNone(control_state(_job(status="done")))

    def test_none_for_a_job_that_is_not_coto(self):
        self.assertIsNone(control_state(_job(mode="dia")))

    def test_agent_while_running_in_shop(self):
        self.assertEqual(control_state(_job()), "agent")

    def test_human_in_needs_human(self):
        self.assertEqual(control_state(_job(phase="needs_human")), "human")

    def test_human_in_needs_shopper(self):
        self.assertEqual(control_state(_job(phase="needs_shopper")), "human")

    def test_human_while_takeover_is_requested(self):
        self.assertEqual(control_state(_job(takeover_requested=True)), "human")


class RequestTakeoverTest(unittest.TestCase):
    def test_accepted_sets_the_flag_and_appends_the_log(self):
        job = _job()
        self.assertEqual(request_takeover(job, admin="abcdef012345"), "accepted")
        self.assertIs(job["takeover_requested"], True)
        self.assertEqual(len(job["control_log"]), 1)
        entry = job["control_log"][0]
        self.assertEqual(entry["to"], "human")
        self.assertIsInstance(entry["at"], int)
        self.assertGreater(entry["at"], 1_700_000_000_000)
        self.assertEqual(entry["admin"], "abcdef012345")
        self.assertEqual(set(entry), {"to", "at", "admin"})

    def test_a_second_call_is_accepted_and_does_not_log_again(self):
        job = _job()
        request_takeover(job, admin="abcdef012345")
        logged = list(job["control_log"])
        self.assertEqual(request_takeover(job, admin="abcdef012345"), "accepted")
        self.assertEqual(job["control_log"], logged)
        self.assertIs(job["takeover_requested"], True)

    def test_another_admin_takes_over_from_a_person_and_logs(self):
        job = _job()
        request_takeover(job, admin="abcdef012345")
        job.pop("takeover_requested")
        job["phase"] = "needs_human"
        self.assertEqual(request_takeover(job, admin="0123456789ab"), "accepted")
        self.assertEqual(len(job["control_log"]), 2)
        self.assertEqual(job["control_log"][-1]["to"], "human")
        self.assertEqual(job["control_log"][-1]["admin"], "0123456789ab")
        self.assertNotIn("takeover_requested", job)
        # The same admin again changes nothing.
        self.assertEqual(request_takeover(job, admin="0123456789ab"), "accepted")
        self.assertEqual(len(job["control_log"]), 2)

    def test_a_claim_without_an_admin_while_human_changes_nothing(self):
        job = _job(phase="needs_human")
        self.assertEqual(request_takeover(job, admin=None), "accepted")
        self.assertNotIn("control_log", job)
        self.assertNotIn("takeover_requested", job)

    def test_no_claim_while_the_shopper_answers(self):
        job = _job(phase="needs_shopper")
        self.assertEqual(request_takeover(job, admin="0123456789ab"), "accepted")
        self.assertNotIn("control_log", job)

    def test_rejected_on_a_finished_job(self):
        job = _job(status="done")
        self.assertEqual(request_takeover(job), "rejected")
        self.assertNotIn("takeover_requested", job)
        self.assertNotIn("control_log", job)

    def test_the_log_keeps_only_the_last_20_entries(self):
        job = _job()
        job["control_log"] = [{"to": "human", "at": i, "admin": None} for i in range(20)]
        self.assertEqual(request_takeover(job, admin=None), "accepted")
        self.assertEqual(len(job["control_log"]), 20)
        self.assertEqual(job["control_log"][0]["at"], 1)
        self.assertEqual(job["control_log"][-1]["to"], "human")
        self.assertIsNone(job["control_log"][-1]["admin"])
        self.assertNotEqual(job["control_log"][-1]["at"], 19)


class RequestHandbackTest(unittest.TestCase):
    def test_accepted_for_takeover_sets_resume_requested(self):
        job = _job(phase="needs_human", challenge={"kind": "takeover"})
        self.assertEqual(request_handback(job, admin=None), "accepted")
        self.assertIs(job["resume_requested"], True)
        self.assertEqual(len(job["control_log"]), 1)
        entry = job["control_log"][0]
        self.assertEqual(entry["to"], "agent")
        self.assertIsInstance(entry["at"], int)
        self.assertIsNone(entry["admin"])

    def test_accepted_for_the_other_screen_kinds(self):
        for kind in ("captcha", "card", "unknown"):
            job = _job(phase="needs_human", challenge={"kind": kind})
            self.assertEqual(request_handback(job), "accepted", kind)
            self.assertIs(job["resume_requested"], True)

    def test_rejected_while_the_agent_runs(self):
        job = _job(phase="shop", challenge={"kind": "takeover"})
        self.assertEqual(request_handback(job), "rejected")
        self.assertNotIn("resume_requested", job)
        self.assertNotIn("control_log", job)

    def test_rejected_for_otp(self):
        job = _job(phase="needs_human", challenge={"kind": "otp"})
        self.assertEqual(request_handback(job), "rejected")
        self.assertNotIn("resume_requested", job)
        self.assertNotIn("control_log", job)


class ControlViewTest(unittest.TestCase):
    def test_exactly_control_phase_since_and_holder(self):
        job = _job(phase="shop")
        view = control_view(job)
        self.assertEqual(set(view), {"control", "phase", "since", "holder"})
        self.assertEqual(view["control"], "agent")
        self.assertEqual(view["phase"], "shop")
        self.assertIsNone(view["since"])

        request_takeover(job, admin=None)
        view = control_view(job)
        self.assertEqual(set(view), {"control", "phase", "since", "holder"})
        self.assertEqual(view["control"], "human")
        self.assertEqual(view["phase"], "shop")
        self.assertEqual(view["since"], job["control_log"][-1]["at"])
        self.assertIsNone(view["holder"])

    def test_the_holder_is_the_admin_who_took_control_until_the_hand_back(self):
        job = _job(phase="needs_human", challenge={"kind": "unknown"})
        self.assertIsNone(control_view(job)["holder"])
        self.assertFalse(held_by_person(job))
        request_takeover(job, "abcdef012345")
        self.assertEqual(control_view(job)["holder"], "abcdef012345")
        self.assertTrue(held_by_person(job))
        self.assertEqual(request_handback(job, "abcdef012345"), "accepted")
        self.assertIsNone(control_view(job)["holder"])
        self.assertFalse(held_by_person(job))

    def test_oc_03_a_takeover_while_pay_is_pressed_is_rejected(self):
        job = _job(phase="payment", pay_started=True)
        self.assertEqual(request_takeover(job, "abcdef012345"), "rejected")
        self.assertNotIn("takeover_requested", job)
        job["phase"] = "needs_human"
        self.assertEqual(request_takeover(job, "abcdef012345"), "accepted")


if __name__ == "__main__":
    unittest.main()
