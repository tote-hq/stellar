"""Control route and the Coto viewer gate that follows who holds the browser."""

import asyncio
import io
import json
import os
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

# 12-byte version, security type None (1), ClientInit (1).
HANDSHAKE = b"RFB 003.008\n" + bytes([1, 1])


def _pointer() -> bytes:
    return bytes([5, 1]) + (15).to_bytes(2, "big") + (25).to_bytes(2, "big")


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


async def _call(app, method, path, *, headers=None, body=None, query=""):
    """One HTTP call through the ASGI app. No extra client library."""
    payload = b"" if body is None else json.dumps(body).encode()
    raw = [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
    if body is not None:
        raw.append((b"content-type", b"application/json"))
    sent = {"body": b""}

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            sent["status"] = message["status"]
        elif message["type"] == "http.response.body":
            sent["body"] += message.get("body") or b""

    scope = {
        "type": "http",
        "asgi": {"spec_version": "2.3", "version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "headers": raw,
        "client": ("127.0.0.1", 50000),
        "server": ("sandbox", 80),
    }
    await app(scope, receive, send)
    return sent


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class ControlRouteTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import server

        self.server = server
        self._token = server.TOKEN
        server.TOKEN = "control-test-token"
        self.job_id = "job-control"
        server.jobs.pop(self.job_id, None)

    def tearDown(self):
        self.server.jobs.pop(self.job_id, None)
        self.server.TOKEN = self._token

    def _job(self, phase="shop"):
        job = {
            "job_id": self.job_id,
            "order_id": "order-control",
            "status": "running",
            "phase": phase,
            "mode": "coto_real",
        }
        self.server.jobs[self.job_id] = job
        return job

    def _headers(self, token=True):
        if not token:
            return {}
        return {"authorization": f"Bearer {self.server.TOKEN}"}

    async def _send(self, method, path, *, token=True, body=None, query=""):
        return await _call(
            self.server.app, method, path, headers=self._headers(token), body=body, query=query,
        )

    async def test_mf_06_finish_checks_the_number_and_never_logs_it(self):
        job = self._job("needs_human")
        job["challenge"] = {"kind": "unknown"}
        for bad in ("1234", "12a45", ""):
            res = await self._send("POST", f"/jobs/{self.job_id}/finish", body={"order_number": bad}, query="admin=abcdef012345")
            self.assertEqual(res["status"], 422)
        self.assertNotIn("manual_order", job)
        buf = io.StringIO()
        with redirect_stdout(buf):
            res = await self._send("POST", f"/jobs/{self.job_id}/finish", body={"order_number": "12345678"}, query="admin=abcdef012345")
        self.assertEqual(json.loads(res["body"]), {"result": "accepted"})
        self.assertEqual(job["manual_order"], "12345678")
        self.assertNotIn("12345678", buf.getvalue())
        read = await self.server.read(self.job_id)
        self.assertEqual(read["finish"], "checking")
        self.assertNotIn("12345678", json.dumps(read))

    async def test_oc_06_the_job_read_names_who_holds_control(self):
        job = self._job("needs_human")
        job["challenge"] = {"kind": "unknown"}
        self.assertIsNone((await self.server.read(self.job_id))["holder"])
        await self._send("POST", f"/jobs/{self.job_id}/control", body={"to": "human"}, query="admin=abcdef012345")
        self.assertEqual((await self.server.read(self.job_id))["holder"], "abcdef012345")
        await self._send("POST", f"/jobs/{self.job_id}/control", body={"to": "agent"}, query="admin=abcdef012345")
        self.assertIsNone((await self.server.read(self.job_id))["holder"])

    async def test_pb_03_an_answered_question_leaves_the_job_before_the_worker_wakes(self):
        job = self._job("needs_shopper")
        job["prompt"] = {"label": "¿En qué sucursal retirás?", "fieldRef": "pickup_branch"}
        job["challenge"] = {"kind": "question"}
        body = self.server.ShopperAnswer(field_ref="pickup_branch", value="Sucursal (56)")
        self.assertEqual(await self.server.answer(self.job_id, body), {"ok": True})
        self.assertEqual(job["shopper_answer"], {"field_ref": "pickup_branch", "value": "Sucursal (56)"})
        self.assertNotIn("prompt", job)
        self.assertNotIn("challenge", job)
        # A second send of the same question is refused, and the first answer stays.
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as caught:
            await self.server.answer(self.job_id, body)
        self.assertEqual(caught.exception.status_code, 409)

    async def test_takeover_on_a_running_coto_job_is_accepted_and_sets_the_flag(self):
        from coto_control import control_view

        job = self._job()
        buf = io.StringIO()
        with redirect_stdout(buf):
            response = await self._send(
                "POST",
                f"/jobs/{self.job_id}/control",
                body={"to": "human"},
                query="admin=abcdef012345",
            )
        self.assertEqual(response["status"], 200)
        body = json.loads(response["body"])
        self.assertEqual(set(body), {"result", "control", "phase", "since", "holder"})
        self.assertEqual(body, {"result": "accepted", **control_view(job)})
        self.assertEqual(body["control"], "human")
        self.assertIs(job.get("takeover_requested"), True)
        text = buf.getvalue()
        self.assertIn(
            f"viewer=control job={self.job_id} to=human admin=abcdef012345 result=accepted",
            text,
        )
        self.assertNotIn("http", text)
        self.assertNotIn("ticket", text)

    async def test_handback_while_the_agent_runs_is_rejected(self):
        from coto_control import control_view

        job = self._job()
        buf = io.StringIO()
        with redirect_stdout(buf):
            response = await self._send(
                "POST", f"/jobs/{self.job_id}/control", body={"to": "agent"},
            )
        self.assertEqual(response["status"], 200)
        body = json.loads(response["body"])
        self.assertEqual(body, {"result": "rejected", **control_view(job)})
        self.assertEqual(body["control"], "agent")
        self.assertFalse(job.get("takeover_requested"))
        self.assertFalse(job.get("resume_requested"))
        self.assertIn(
            f"viewer=control job={self.job_id} to=agent admin=unknown result=rejected",
            buf.getvalue(),
        )

    async def test_a_bad_body_is_422_and_a_missing_token_is_401(self):
        job = self._job()
        bad = await self._send("POST", f"/jobs/{self.job_id}/control", body={"to": "robot"})
        self.assertEqual(bad["status"], 422)
        missing = await self._send(
            "POST", f"/jobs/{self.job_id}/control", body={"to": "human"}, token=False,
        )
        self.assertEqual(missing["status"], 401)
        self.assertFalse(job.get("takeover_requested"))

    async def test_an_invalid_admin_stamp_is_422(self):
        job = self._job()
        response = await self._send(
            "POST",
            f"/jobs/{self.job_id}/control",
            body={"to": "human"},
            query="admin=not-an-admin",
        )
        self.assertEqual(response["status"], 422)
        self.assertFalse(job.get("takeover_requested"))

    async def test_get_job_includes_control(self):
        self._job()
        response = await self._send("GET", f"/jobs/{self.job_id}")
        self.assertEqual(response["status"], 200)
        body = json.loads(response["body"])
        self.assertEqual(body["control"], "agent")
        self.assertNotIn("ticket", body)
        self.assertNotIn("url", body)


    async def test_post_job_stores_trace(self):
        """#278: x-chg-trace is kept on the job; a non-hex trace is not."""
        from unittest.mock import patch

        order = "ab" * 32
        body = {
            "order_id": order, "mode": "coto_real", "fulfillment": "pickup", "city": "CABA",
            "account_id": "coto-1", "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        }
        env = {"OPERATOR_COTO_1_USER": "u-sentinel", "OPERATOR_COTO_1_PASSWORD": "p-sentinel"}
        created = []
        try:
            with patch.dict(os.environ, env, clear=False):
                headers = {**self._headers(), "x-chg-trace": order}
                response = await _call(self.server.app, "POST", "/jobs", headers=headers, body=body)
                self.assertEqual(response["status"], 200)
                job_id = json.loads(response["body"])["job_id"]
                created.append(job_id)
                self.assertEqual(self.server.jobs[job_id]["trace"], order)

                other = {**body, "order_id": "cd" * 32}
                headers = {**self._headers(), "x-chg-trace": "not-hex"}
                response = await _call(self.server.app, "POST", "/jobs", headers=headers, body=other)
                job_id = json.loads(response["body"])["job_id"]
                created.append(job_id)
                self.assertNotIn("trace", self.server.jobs[job_id])
        finally:
            for job_id in created:
                self.server.jobs.pop(job_id, None)
            while not self.server.queue.empty():
                self.server.queue.get_nowait()

    async def test_get_job_returns_events(self):
        """#278: GET /jobs/{id} returns the job's event list."""
        import obs

        job = self._job()
        obs.event(job, "phase", phase="shop", street="Aguirre 325")
        response = await self._send("GET", f"/jobs/{self.job_id}")
        self.assertEqual(response["status"], 200)
        events = json.loads(response["body"])["events"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["kind"], "phase")
        self.assertEqual(events[0]["seq"], 1)
        self.assertEqual(events[0]["phase"], "shop")
        self.assertNotIn("street", events[0])

class _Socket:
    def __init__(self, ticket, origin="https://sandbox.example"):
        self.scope = {"subprotocols": ["changuito.viewer", ticket]}
        self.headers = {"origin": origin}
        self.closed = []
        self._chunks = asyncio.Queue()

    def push(self, data: bytes) -> None:
        self._chunks.put_nowait(data)

    async def accept(self, subprotocol=None):
        self.accepted = subprotocol

    async def close(self, code=1000):
        self.closed.append(code)

    async def receive_bytes(self):
        return await self._chunks.get()

    async def send_bytes(self, _data):
        return None


class _Reader:
    async def read(self, _n):
        await asyncio.Event().wait()
        return b""


class _Writer:
    def __init__(self):
        self.written = bytearray()

    def write(self, data):
        self.written.extend(data)

    async def drain(self):
        return None

    def close(self):
        return None

    async def wait_closed(self):
        return None


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class ControlRelayTest(unittest.IsolatedAsyncioTestCase):
    async def _open(self, writer):
        async def open_connection(*_args, **_kwargs):
            return _Reader(), writer

        return open_connection

    async def _until(self, writer, expected, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if bytes(writer.written) == expected:
                return
            await asyncio.sleep(0.01)
        self.assertEqual(bytes(writer.written), expected)

    async def test_pointer_is_dropped_for_the_agent_and_forwarded_for_a_person(self):
        from coto_real import issue_screen_ticket
        from manual import ManualSessions

        job = {
            "job_id": "ab" * 16,
            "mode": "coto_real",
            "status": "running",
            "phase": "shop",
        }
        now = int(time.time() * 1000)
        ticket = issue_screen_ticket(job, now, "abcdef012345")
        ws = _Socket(ticket)
        writer = _Writer()
        sessions = ManualSessions()
        task = None
        try:
            with patch.dict(os.environ, {"SANDBOX_PUBLIC_URL": "https://sandbox.example"}):
                with patch("manual.asyncio.open_connection", await self._open(writer)):
                    task = asyncio.create_task(sessions._relay_coto(ws, job))
                    ws.push(HANDSHAKE + _pointer())
                    await self._until(writer, HANDSHAKE)
                    job["takeover_requested"] = True
                    ws.push(_pointer())
                    await self._until(writer, HANDSHAKE + _pointer())
        finally:
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_an_unknown_client_message_closes_the_socket(self):
        from coto_real import issue_screen_ticket
        from manual import ManualSessions

        job = {
            "job_id": "cd" * 16,
            "mode": "coto_real",
            "status": "running",
            "phase": "shop",
        }
        ticket = issue_screen_ticket(job, int(time.time() * 1000))
        ws = _Socket(ticket)
        writer = _Writer()
        sessions = ManualSessions()
        with patch.dict(os.environ, {"SANDBOX_PUBLIC_URL": "https://sandbox.example"}):
            with patch("manual.asyncio.open_connection", await self._open(writer)):
                task = asyncio.create_task(sessions._relay_coto(ws, job))
                ws.push(HANDSHAKE)
                await self._until(writer, HANDSHAKE)
                ws.push(bytes([99]))
                await asyncio.wait_for(task, 2)
        self.assertEqual(bytes(writer.written), HANDSHAKE)
        self.assertTrue(ws.closed)


if __name__ == "__main__":
    unittest.main()
