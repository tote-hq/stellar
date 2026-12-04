"""RL-01…RL-06 and RL-10. The web cases are RL-07…RL-09, RL-11 and RL-12."""

import io
import json
import logging
import unittest
from contextlib import redirect_stderr, redirect_stdout

CODE = "847291"
FAR = 9_000_000_000_000


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


class _Grab(logging.Handler):
    def __init__(self):
        super().__init__()
        self.lines = []

    def emit(self, record):
        self.lines.append(record.getMessage())


class _Box:
    def __init__(self, visible, on_fill=None):
        self.visible = visible
        self.first = self
        self.on_fill = on_fill
        self.values = []

    async def count(self):
        return 1 if self.visible else 0

    async def is_visible(self):
        return self.visible

    async def fill(self, value):
        self.values.append(value)
        if self.on_fill is not None:
            self.on_fill(value)

    async def click(self):
        return None

    async def press(self, _key):
        return None


class _Surface:
    def __init__(self, labels, buttons=("Continuar",)):
        self.labels = tuple(labels)
        self.buttons = tuple(buttons)
        self.filled = []

    def get_by_label(self, pattern):
        matched = [name for name in self.labels if pattern.search(name)]
        return _Box(bool(matched), on_fill=self.filled.append)

    def get_by_role(self, role, name=None):
        if role != "button":
            return _Box(False)
        matched = [label for label in self.buttons if name is None or name.search(label)]
        return _Box(bool(matched))


class _Frame:
    def __init__(self, name, surface):
        self.name = name
        self.surface = surface

    def get_by_label(self, pattern):
        return self.surface.get_by_label(pattern)


class _Page:
    def __init__(self, labels=(), frame=None, frame_name="bank"):
        self.main = _Surface(labels)
        self.frame = frame
        self.frame_name = frame_name
        self.frame_calls = []
        self.frames = []
        if frame is not None:
            self.frames = [_Frame(frame_name, frame)]

    def get_by_label(self, pattern):
        return self.main.get_by_label(pattern)

    def get_by_role(self, role, name=None):
        return self.main.get_by_role(role, name)

    def frame_locator(self, selector):
        self.frame_calls.append(selector)
        if self.frame is not None and selector == f'iframe[name="{self.frame_name}"]':
            return self.frame
        return _Surface(())


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class OtpRelayTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import server
        from coto_live import unbind_job_page

        self.server = server
        self._unbind = unbind_job_page
        self._token = server.TOKEN
        server.TOKEN = "relay-test-token"
        self.job_id = "job-otp-relay"
        server.jobs.pop(self.job_id, None)
        unbind_job_page(self.job_id)
        self.page = _Page(labels=("Código",))

    def tearDown(self):
        self.server.jobs.pop(self.job_id, None)
        self._unbind(self.job_id)
        self.server.TOKEN = self._token

    def _open(self, *, kind="otp", challenge_id="ch-otp", expires=FAR, field_ref="page", audience="operator"):
        from coto_live import bind_job_page

        job = {
            "job_id": self.job_id,
            "status": "running",
            "phase": "needs_human",
            "mode": "coto_real",
            "challenge": {
                "id": challenge_id,
                "kind": kind,
                "audience": audience,
                "expires_at": expires,
                "label": "Ingresá el código que te envió el banco.",
                "field_ref": field_ref,
                "screenshot_url": None,
            },
        }
        self.server.jobs[self.job_id] = job
        bind_job_page(self.job_id, self.page)
        return job

    async def _post(self, challenge_id, *, authorization=None):
        if authorization is None:
            authorization = f"Bearer {self.server.TOKEN}"
        body = self.server.ChallengeCode(challenge_id=challenge_id, code=CODE)
        out, err = io.StringIO(), io.StringIO()
        handler = _Grab()
        root = logging.getLogger()
        root.addHandler(handler)
        try:
            with redirect_stdout(out), redirect_stderr(err):
                result = await self.server.challenge(self.job_id, body, authorization=authorization)
        finally:
            root.removeHandler(handler)
        captured = out.getvalue() + err.getvalue() + "\n".join(handler.lines)
        return result, captured

    def _assert_code_absent(self, job, captured):
        self.assertNotIn(CODE, json.dumps(job))
        self.assertNotIn(CODE, captured)
        bucket = job.get("challenge_attempts")
        if isinstance(bucket, dict):
            self.assertNotIn(CODE, bucket)

    async def test_rl01_open_otp_is_typed_once_and_accepted(self):
        job = self._open()
        result, captured = await self._post("ch-otp")
        self.assertEqual(result, {"result": "accepted"})
        self.assertEqual(self.page.main.filled, [CODE])
        self._assert_code_absent(job, captured)
        self.assertEqual(job["challenge_attempts"], {"ch-otp": 1})

    async def test_rl02_expired_challenge_types_nothing(self):
        self._open(expires=1)
        result, _captured = await self._post("ch-otp")
        self.assertEqual(result, {"result": "expired"})
        self.assertEqual(self.page.main.filled, [])

    async def test_rl03_stale_challenge_id_types_nothing(self):
        self._open(challenge_id="ch-new")
        result, _captured = await self._post("ch-old")
        self.assertEqual(result, {"result": "rejected"})
        self.assertEqual(self.page.main.filled, [])

    async def test_rl04_captcha_or_card_is_rejected(self):
        for kind in ("captcha", "card"):
            with self.subTest(kind=kind):
                self.page = _Page(labels=("Código",))
                self._open(kind=kind)
                result, _captured = await self._post("ch-otp")
                self.assertEqual(result, {"result": "rejected"})
                self.assertEqual(self.page.main.filled, [])

    async def test_rl05_iframe_field_is_filled_through_the_frame_locator(self):
        from coto_live import locate_otp_field

        frame = _Surface(("Código",))
        self.page = _Page(labels=(), frame=frame, frame_name="bank")
        ref = await locate_otp_field(self.page)
        self.assertEqual(ref, 'frame:iframe[name="bank"]')
        self._open(field_ref=ref)
        result, captured = await self._post("ch-otp")
        self.assertEqual(result, {"result": "accepted"})
        self.assertEqual(self.page.frame_calls, ['iframe[name="bank"]'])
        self.assertEqual(frame.filled, [CODE])
        self.assertEqual(self.page.main.filled, [])
        self._assert_code_absent(self.server.jobs[self.job_id], captured)

    async def test_rl06_missing_bearer_is_401_and_types_nothing(self):
        from fastapi import HTTPException

        self._open()
        with self.assertRaises(HTTPException) as caught:
            await self.server.challenge(
                self.job_id,
                self.server.ChallengeCode(challenge_id="ch-otp", code=CODE),
                authorization="",
            )
        self.assertEqual(caught.exception.status_code, 401)
        self.assertNotIn(CODE, str(caught.exception.detail))
        self.assertEqual(self.page.main.filled, [])

    async def test_rl10_the_sixth_post_is_rejected_and_the_counter_is_not_the_code(self):
        job = self._open()
        captured = []
        for _ in range(5):
            result, log = await self._post("ch-otp")
            captured.append(log)
            self.assertEqual(result, {"result": "accepted"})
        result, log = await self._post("ch-otp")
        captured.append(log)
        self.assertEqual(result, {"result": "rejected"})
        self.assertEqual(self.page.main.filled, [CODE] * 5)
        self.assertEqual(job["challenge_attempts"], {"ch-otp": 5})
        self._assert_code_absent(job, "\n".join(captured))


if __name__ == "__main__":
    unittest.main()
