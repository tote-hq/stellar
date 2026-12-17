"""Manual browser ownership, lifecycle and authenticated binary VNC relay."""
from __future__ import annotations

import asyncio
import json
import os
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import WebSocket, WebSocketDisconnect

from coto_control import control_state
from coto_real import consume_screen_ticket, screen_open, screen_ticket_admin, watch_coto_viewer
from manual_store import ManualStore
from rfb_gate import RfbInputGate
from screen_lease import FULL_CLOSE, SEALED_CLOSE, ScreenViewers


class _LiveInput:
    """Whether this socket holds the job. The gate reads it on every message.

    With no viewer set it is the job-level check alone (one socket per job).
    """

    def __init__(self, job: dict, viewers: ScreenViewers | None = None, sock=None) -> None:
        self._job = job
        self._viewers = viewers
        self._sock = sock

    def __bool__(self) -> bool:
        if self._viewers is None:
            return control_state(self._job) == "human"
        return self._viewers.may_input(self._job, self._sock)


# How often a watcher checks whether a card challenge opened.
SEAL_POLL_S = 0.25

# Close-line labels for input types. Other types are listed by number.
_COUNT_LABEL = {4: "k4", 5: "p5", 6: "c6"}


def format_viewer_counts(counts: dict, dropped: dict) -> str:
    """Counts for the viewer=close line. No key codes, coordinates, or text."""
    forwarded = [
        f"{_COUNT_LABEL[kind]}:{counts[kind]}"
        for kind in (4, 5, 6)
        if counts.get(kind)
    ]
    other = [
        str(kind)
        for kind in sorted(counts)
        if kind not in _COUNT_LABEL and counts[kind]
    ]
    drops = [
        f"{_COUNT_LABEL.get(kind, str(kind))}:{dropped[kind]}"
        for kind in sorted(dropped)
        if dropped[kind]
    ]
    drop = ",".join(drops) if drops else "0"
    return f"in={','.join(forwarded)} drop={drop} other={','.join(other)}"


def log_viewer_input_first(job_id: str, *, saw: bool, logged: bool) -> bool:
    """Print once when a key or pointer message was forwarded."""
    if saw and not logged:
        print(f"viewer=input-first job={job_id}", flush=True)
        return True
    return logged


def parent_origins() -> list[str]:
    return [s.strip() for s in os.environ.get('VIEWER_PARENT_ORIGINS', '').split(',')
            if s.strip().startswith(('https://', 'http://localhost:', 'http://127.0.0.1:'))
            and urlsplit(s.strip()).path in ('', '/')]


def should_pay_unattended(flow: str, missing: list) -> bool:
    """Headless pays only after every card field landed. Guided waits for the shopper."""
    return flow == 'headless' and not missing


def blocks_unattended_purchase(challenge: bool, refused: bool) -> bool:
    """An image challenge or CHK0082 must not be recorded as a placed order."""
    return challenge or refused


def closed_purchase(purchase: str) -> str:
    """What ending the session means. Typing a card, or sending it, is not a placed order."""
    if purchase == 'not_started':
        return 'abandoned'
    if purchase == 'in_progress':
        return 'unknown'
    return purchase


def purchase_with_store_order(current: str, store_order_id: str | None) -> str:
    """A purchase becomes placed only when the store returned an order id."""
    if store_order_id:
        return 'placed'
    return current if current != 'placed' else 'in_progress'


class ManualSessions:
    def __init__(self):
        self.store: ManualStore | None = None
        self.active: str | None = None
        self.sandbox = None
        self.page_lock = asyncio.Lock()
        self.controllers: dict[str, WebSocket] = {}
        # Coto screens: every admin socket stays open, one holds input (#268).
        self.viewers = ScreenViewers()
        self.callback_ready = False
        self.flows: dict[str, str] = {}
        self.tasks: set[asyncio.Task] = set()

    def start(self):
        data = os.environ.get('SANDBOX_DATA_DIR')
        if data:
            self.store = ManualStore(str(Path(data) / 'manual.sqlite3'))
            self.store.recover()

    def note_flow(self, job_id: str, flow: str | None) -> None:
        self.flows[job_id] = flow if flow in ('guided', 'headless') else 'viewer'

    async def available(self) -> bool:
        if (not self.store or not self.callback_ready or not parent_origins() or not os.environ.get('SANDBOX_CALLBACK_URL')
                or not os.environ.get('SANDBOX_PUBLIC_URL')
                or not Path(os.environ.get('MANUAL_CHROMIUM_WRAPPER', '/not-configured')).is_file()
                or not (Path(__file__).parent / 'viewer' / 'dist' / 'viewer.js').is_file()):
            return False
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection('127.0.0.1', 5901), 2)
            banner = await asyncio.wait_for(reader.readexactly(12), 2)
            writer.close()
            await writer.wait_closed()
            return banner.startswith(b'RFB ')
        except (OSError, TimeoutError, asyncio.IncompleteReadError):
            return False

    async def control(self, job_id: str, sb):
        if not await self.available():
            raise RuntimeError('viewer unavailable')
        self.active = job_id
        self.store.ready(job_id)
        page = sb.main

        def request(req):
            if (req.method == 'POST' and urlsplit(req.url).path.endswith('/transaction')
                    and self.store.get(job_id)['sessionActive']):
                self.store.update(job_id, purchase='in_progress')

        async def response(resp):
            # Do not read arbitrary response bodies or payment request payloads.
            path = urlsplit(resp.url).path
            if '/api/checkout/pub/orderForm/' in path and path.endswith('/transaction'):
                if not self.store.get(job_id)['sessionActive']:
                    return
                if resp.status == 403 and blocks_unattended_purchase(False, True):
                    self.store.update(job_id, purchase='verification_required')
                elif 200 <= resp.status < 300:
                    self.store.update(job_id, purchase='in_progress')

        sb.context.on('request', request)
        sb.context.on('response', response)
        sb.allow_payment = True  # manual submission now explicitly authorized by the shopper's mode
        try:
            self.sandbox = sb
            while True:
                r = self.store.get(job_id)
                if not r['sessionActive'] or time.time() * 1000 >= r['viewerExpiresAt']:
                    break
                # Card entry uses the same page. Hold the lock so a fill and this
                # poll do not drive Playwright at the same time.
                async with self.page_lock:
                    r = self.store.get(job_id)
                    if not r['sessionActive'] or time.time() * 1000 >= r['viewerExpiresAt']:
                        break
                    if 'orderPlaced' in page.url:
                        # A redirect alone is not proof: confirm the group through the merchant API.
                        from urllib.parse import parse_qs
                        group = parse_qs(urlsplit(page.url).query).get('og', [''])[0]
                        if group and len(group) <= 100:
                            orders = await page.evaluate('''async group => {
                              try {
                                const orders = await window.vtexjs.checkout.getOrders(group);
                                return orders.map(o => ({id:o.orderId, group:o.orderGroup}));
                              } catch { return []; }
                            }''', group)
                            order = next((o for o in orders if o.get('group') == group and o.get('id')), None)
                            if order:
                                self.store.update(
                                    job_id,
                                    purchase=purchase_with_store_order(r['purchase'], order['id']),
                                    store_order_id=order['id'])
                                break
                await asyncio.sleep(1)
        finally:
            async with self.page_lock:
                if self.sandbox is sb:
                    self.sandbox = None
            sb.allow_payment = False
            sb.context.remove_listener('request', request)
            sb.context.remove_listener('response', response)
            r = self.store.get(job_id)
            self.store.update(job_id, status='done', sessionActive=False,
                              purchase=closed_purchase(r['purchase']))
            await self.disconnect(job_id)
            self.active = None

    async def apply_card(self, job_id: str, card: dict) -> dict:
        """Type a shopper's card into the open merchant form. Values stay in the browser only."""
        async with self.page_lock:
            record = self.store.get(job_id) if self.store else None
            if (self.active != job_id or self.sandbox is None or not record or not record['sessionActive']
                    or record['viewerExpiresAt'] <= time.time() * 1000 or record['purchase'] != 'not_started'):
                raise PermissionError('session unavailable')
            from checkout import fill_card, normalize_card
            normalized = normalize_card(card)
            if not normalized:
                raise ValueError('incomplete card')
            try:
                result = await fill_card(self.sandbox, normalized)
            except Exception:
                raise RuntimeError('card form unavailable') from None
            record = self.store.get(job_id)
            if not record or record['purchase'] != 'not_started':
                raise PermissionError('session unavailable')
            filled = list(result.get('filled') or [])
            missing = list(result.get('missing') or [])
            schedule = should_pay_unattended(self.flows.get(job_id, 'viewer'), missing)
        if schedule:
            task = asyncio.create_task(self.pay_unattended(job_id))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        return {'filled': filled, 'missing': missing}

    async def pay_unattended(self, job_id: str) -> None:
        """Press the store's own pay button on the headed Xvfb browser.

        Hiding the viewer is the product change. A real headless Chrome is what
        already came back with CHK0082 and no captcha frame, so this stays headed.
        An image challenge or a refused transaction is not a placed order.
        """
        try:
            async with self.page_lock:
                record = self.store.get(job_id) if self.store else None
                if (self.active != job_id or self.sandbox is None or not record
                        or record['purchase'] != 'not_started'):
                    return
                from checkout import complete_store_recaptcha, press_store_pay
                outcome = await complete_store_recaptcha(self.sandbox.main)
                if blocks_unattended_purchase(outcome == 'challenge', False):
                    self.store.update(job_id, purchase='verification_required')
                    return
                if not await press_store_pay(self.sandbox):
                    self.store.update(job_id, purchase='verification_required')
        except Exception:
            record = self.store.get(job_id) if self.store else None
            if record and record['purchase'] == 'not_started':
                self.store.update(job_id, purchase='verification_required')

    async def disconnect(self, job_id):
        if ws := self.controllers.pop(job_id, None):
            try:
                await ws.close(code=1000)
            except (RuntimeError, WebSocketDisconnect):
                pass

    async def _relay_coto(self, ws: WebSocket, job: dict):
        """Coto's Chromium is the same x11vnc display. Does not touch the Día session.

        Several sockets can watch one job; x11vnc runs -shared and each socket
        has its own upstream. Input is forwarded only from the socket that
        holds control (screen_lease). A card challenge closes every other one.
        """
        protocols = ws.scope.get('subprotocols', [])
        origin = os.environ.get('SANDBOX_PUBLIC_URL', '').rstrip('/')
        job_id = str(job.get('job_id') or '')
        ticket = protocols[1] if len(protocols) == 2 and protocols[0] == 'changuito.viewer' else ''
        now = int(time.time() * 1000)
        # Read the admin before consume drops the ticket. A rejected socket
        # writes no audit line, and the line never contains the ticket.
        who = screen_ticket_admin(ticket)
        if (ws.headers.get('origin') != origin or not ticket or not screen_open(job)
                or not consume_screen_ticket(ticket, job_id, now)):
            await ws.close(code=1008)
            return
        if not self.viewers.add(job_id, ws, who):
            print(f"viewer=full job={job_id} admin={who}", flush=True)
            await ws.close(code=FULL_CLOSE)
            return
        if self.viewers.must_close(job, ws):
            self.viewers.remove(job_id, ws)
            print(f"viewer=sealed job={job_id} admin={who}", flush=True)
            await ws.close(code=SEALED_CLOSE)
            return
        await ws.accept(subprotocol='changuito.viewer')
        opened = time.monotonic()
        print(f"viewer=open job={job_id} admin={who} viewers={self.viewers.count(job_id)}", flush=True)
        close_code = None
        writer = None
        tasks = []
        gate = None
        input_logged = False
        try:
            reader, writer = await asyncio.open_connection('127.0.0.1', 5901)
            # One gate per connection. allow_input is re-read on each framed
            # message, so a takeover mid-session starts forwarding on the next one.
            gate = RfbInputGate()
            gate.allow_input = _LiveInput(job, self.viewers, ws)

            async def upstream():
                nonlocal input_logged
                while True:
                    data = await ws.receive_bytes()
                    if len(data) > 1_048_576:
                        return
                    try:
                        before = gate.counts.get(4, 0) + gate.counts.get(5, 0)
                        forwarded = gate.feed(data)
                    except ValueError:
                        return
                    after = gate.counts.get(4, 0) + gate.counts.get(5, 0)
                    if after > before:
                        # From here a refund needs proof that nothing was bought (manual_finish).
                        job["person_input"] = True
                    input_logged = log_viewer_input_first(
                        job_id, saw=after > before, logged=input_logged)
                    if forwarded:
                        writer.write(forwarded)
                        await writer.drain()

            async def downstream():
                while data := await reader.read(65536):
                    await ws.send_bytes(data)

            async def seal():
                nonlocal close_code
                while not self.viewers.must_close(job, ws):
                    await asyncio.sleep(SEAL_POLL_S)
                close_code = SEALED_CLOSE

            tasks = [
                asyncio.create_task(upstream()),
                asyncio.create_task(downstream()),
                asyncio.create_task(watch_coto_viewer(job)),
                asyncio.create_task(seal()),
            ]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, RuntimeError, WebSocketDisconnect):
            pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if writer:
                writer.close()
                await writer.wait_closed()
            self.viewers.remove(job_id, ws)
            secs = max(0, int(time.monotonic() - opened))
            line = f"viewer=close job={job_id} admin={who} secs={secs}"
            if close_code == SEALED_CLOSE:
                line += " sealed"
            if gate is not None:
                line += " " + format_viewer_counts(gate.counts, gate.dropped)
            print(line, flush=True)
            try:
                import obs

                counts = gate.counts if gate is not None else {}
                obs.event(job, "operator_input", admin=who if isinstance(who, str) and len(who) == 12 and all(c in "0123456789abcdef" for c in who) else None, ms=secs * 1000,
                          clicks=int(counts.get(5, 0)), keys=int(counts.get(4, 0)),
                          outcome="sealed" if close_code == SEALED_CLOSE else "closed")
            except Exception:
                pass
            try:
                await ws.close(code=close_code or 1000)
            except (RuntimeError, WebSocketDisconnect):
                pass

    async def relay(self, ws: WebSocket, job_id: str, coto_job=None):
        if isinstance(coto_job, dict) and coto_job.get('mode') == 'coto_real':
            await self._relay_coto(ws, coto_job)
            return
        protocols = ws.scope.get('subprotocols', [])
        if (not self.store or ws.headers.get('origin') != os.environ.get('SANDBOX_PUBLIC_URL', '').rstrip('/')
                or len(protocols) != 2 or protocols[0] != 'changuito.viewer'
                or not self.store.consume(protocols[1], job_id)):
            await ws.close(code=1008)
            return
        r = self.store.get(job_id)
        if self.active != job_id or not r or not r['sessionActive'] or r['viewerExpiresAt'] <= time.time() * 1000:
            await ws.close(code=1008)
            return
        await self.disconnect(job_id)
        await ws.accept(subprotocol='changuito.viewer')
        self.controllers[job_id] = ws
        writer = None
        tasks = []
        try:
            reader, writer = await asyncio.open_connection('127.0.0.1', 5901)

            async def upstream():
                while True:
                    data = await ws.receive_bytes()
                    if len(data) > 1_048_576:
                        return
                    writer.write(data)
                    await writer.drain()

            async def downstream():
                while data := await reader.read(65536):
                    await ws.send_bytes(data)

            async def expiry():
                while self.active == job_id and self.store.get(job_id)['sessionActive']:
                    if time.time() * 1000 >= r['viewerExpiresAt']:
                        break
                    await asyncio.sleep(1)

            tasks = [asyncio.create_task(fn()) for fn in (upstream, downstream, expiry)]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, RuntimeError, WebSocketDisconnect):
            pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if writer:
                writer.close()
                await writer.wait_closed()
            if self.controllers.get(job_id) is ws:
                self.controllers.pop(job_id, None)
            try:
                await ws.close()
            except (RuntimeError, WebSocketDisconnect):
                pass

    async def outbox(self):
        while True:
            if self.store:
                # Recover funded starts even if the shopper closed the tab between
                # fee confirmation and /start. The app dispatches through the normal
                # authenticated jobs API; this response contains no shopper secrets.
                def recover_start():
                    request = urllib.request.Request(os.environ['SANDBOX_CALLBACK_URL'],
                        headers={'authorization': 'Bearer ' + os.environ.get('SANDBOX_TOKEN', '')})
                    with urllib.request.urlopen(request, timeout=20) as response:
                        return response.status == 200 and json.load(response).get('ok') is True
                try:
                    self.callback_ready = await asyncio.to_thread(recover_start)
                except Exception:
                    self.callback_ready = False
                for r in self.store.pending():
                    def send():
                        request = urllib.request.Request(
                            os.environ['SANDBOX_CALLBACK_URL'], method='POST',
                            data=json.dumps(self.store.event(r)).encode(),
                            headers={'content-type': 'application/json',
                                     'authorization': 'Bearer ' + os.environ.get('SANDBOX_TOKEN', '')})
                        with urllib.request.urlopen(request, timeout=15) as response:
                            return json.load(response).get('resolved') is True
                    try:
                        if await asyncio.to_thread(send):
                            self.store.delivered(r['job_id'], r['sequence'])
                    except Exception:
                        pass  # retries; never log response bodies, URLs or credentials
            await asyncio.sleep(5)


sessions = ManualSessions()
