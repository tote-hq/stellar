"""changuito's sandbox job API around agent.run_job.

    POST /jobs        {order_id, items: [{name, quantity, sku?, url?}], shopper, card?}  -> {job_id}
    GET  /jobs/{id}   -> {job_id, status, phase, result?, error?}
    POST /jobs/{id}/challenge  {challenge_id, code}  -> {result: accepted|expired|rejected}
    POST /jobs/{id}/resume                         -> {result: accepted|rejected}
    GET  /health      -> {ok, busy, queued}

Auth is `Authorization: Bearer $SANDBOX_TOKEN` on /jobs. The app (apps/web,
lib/checkout/sandbox.ts) starts a job after the shopper's USDC is locked in
the escrow, polls it, and settles or refunds on the result.

`shopper` is the shopper's Día login ({email, password, dni}) plus where to
deliver if their account has no saved address ({postcode, street, number,
phone, complement}), from their encrypted profile in the web app. `card` is
the card to pay with ({pan, cvv, exp_month, exp_year, holder, kind}), from the
web app's `shared_card` row; without it a Día run stops at the payment step.
A `coto_real` job does not store a card. Payment uses the card saved on the
Coto account. A card sent by an older web build is accepted and discarded.
Both live on the in-memory job until the run ends and are then deleted;
`GET /jobs/{id}` never returns them and nothing logs them. Nothing here reads a
login or a card from the environment. A manual session does not take a card on
the job: the shopper submits one later to the viewer, and that value is typed
into the merchant form and then discarded. An operator one-time code posted to
`/challenge` is typed into the store field and then discarded: it is not stored
on the job, not logged, and not returned.

One job at a time, on purpose: one browser, one card, and a cart tied to a
session. The live job stays in memory. Each status or phase change also writes
that job's public view to jobs.sqlite3 under SANDBOX_DATA_DIR: id, order, mode,
account, status, phase, and the result without hidden keys. Delivery, card,
shopper, ticket, and page are never written. With SANDBOX_DATA_DIR unset the
store is off. A restart answers a queued or running job that is no longer in
memory as failed with code instance_restarted, so the app does not see a 404.
A press still writes pay_started to the pay journal first; when the journal has
the job, that answer stays payment unknown and wins over the store.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import time
import traceback
import uuid
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, FileResponse, JSONResponse
from pathlib import Path
import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from agent import run_job
from coto_real import coto_real_worker
from manual import sessions, parent_origins

TOKEN = os.environ.get("SANDBOX_TOKEN", "")
MAX_ITEMS = 25
KEEP_S = 6 * 3600

jobs: dict[str, dict] = {}
queue: asyncio.Queue[str] = asyncio.Queue()
busy = False


def admit(job_id: str, data: dict) -> dict:
    """Put the job in memory and write its public view. Secrets stay on the dict only."""
    from job_store import RememberedJob, note

    job = RememberedJob(data)
    jobs[job_id] = job
    note(job)
    return job


class Item(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    quantity: int = Field(default=1, ge=1, le=50)
    sku: str | None = None
    url: str | None = Field(default=None, max_length=2048)


def item_payload(item: Item) -> dict:
    """Item as stored on the job. A missing catalog url is left out."""
    data = item.model_dump()
    if not data.get("url"):
        data.pop("url", None)
    return data


class Shopper(BaseModel):
    # A 422 must not echo what was sent: for these two models that is a password or a card number.
    model_config = ConfigDict(hide_input_in_errors=True)

    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=128, repr=False)
    dni: str = Field(pattern=r"^\d{7,9}$")
    postcode: str | None = Field(default=None, max_length=12)
    street: str | None = Field(default=None, max_length=120)
    number: str | None = Field(default=None, max_length=20)
    phone: str | None = Field(default=None, max_length=30)
    complement: str | None = Field(default=None, max_length=120)

    def __repr__(self) -> str:  # never print a shopper, even in a traceback
        return "Shopper(<redacted>)"

    __str__ = __repr__


class Card(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    pan: str = Field(pattern=r"^\d{13,19}$", repr=False)
    cvv: str = Field(pattern=r"^\d{3,4}$", repr=False)
    exp_month: str = Field(pattern=r"^(0?[1-9]|1[0-2])$", repr=False)
    exp_year: str = Field(pattern=r"^(\d{2}|\d{4})$", repr=False)
    holder: str = Field(min_length=1, max_length=80, repr=False)
    kind: Literal["debit", "credit"] = "debit"

    def __repr__(self) -> str:  # never print a card, even in a traceback
        return "Card(<redacted>)"

    __str__ = __repr__


class Delivery(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    postalCode: str = Field(min_length=4, max_length=12)
    street: str = Field(min_length=1, max_length=120, repr=False)
    number: str | None = Field(default=None, max_length=20, repr=False)
    city: str = Field(min_length=1, max_length=80, repr=False)

    def __repr__(self) -> str:
        return "Delivery(<redacted>)"

    __str__ = __repr__


class JobIn(BaseModel):
    # Errors in the nested shopper or card are raised from here, so the setting has to be here too.
    model_config = ConfigDict(hide_input_in_errors=True)

    order_id: str = Field(min_length=8, max_length=128)
    items: list[Item] = Field(min_length=1, max_length=MAX_ITEMS)
    shopper: Shopper | None = None
    delivery: Delivery | None = None
    card: Card | None = None
    mode: Literal['legacy', 'manual', 'coto_real', 'dia_operator'] = 'legacy'
    fulfillment: Literal['home', 'pickup'] = 'home'
    city: str | None = Field(default=None, max_length=80, repr=False)
    buyer: str | None = Field(default=None, pattern=r'^[1-9A-HJ-NP-Za-km-z]{32,44}$')
    escrow_deadline: int | None = None
    flow: Literal['viewer', 'guided', 'headless'] = 'viewer'
    account_id: str | None = Field(default=None, max_length=40)
    cap_remaining_centavos: int | None = Field(default=None, ge=0)
    approved_goods_centavos: int | None = Field(default=None, ge=0)
    shipping_provision_centavos: int | None = Field(default=None, ge=0)
    locked_total_centavos: int | None = Field(default=None, ge=0)
    basket_hash: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{64}$")
    operator_wait_ms: int | None = Field(default=None, ge=300_000, le=3_600_000)


_FIELD_CODE = {
    "dni": "invalid_shopper", "email": "invalid_shopper", "password": "invalid_shopper",
    "postcode": "invalid_shopper", "street": "invalid_shopper", "number": "invalid_shopper",
    "phone": "invalid_shopper", "complement": "invalid_shopper",
    "pan": "invalid_card", "cvv": "invalid_card", "exp_month": "invalid_card",
    "exp_year": "invalid_card", "holder": "invalid_card", "kind": "invalid_card",
    "code": "invalid_code", "challenge_id": "invalid_challenge",
    "name": "invalid_item", "quantity": "invalid_item", "sku": "invalid_item", "url": "invalid_item", "items": "invalid_item",
    "flow": "invalid_flow", "mode": "invalid_flow", "to": "invalid_control",
    "order_id": "invalid_order", "buyer": "invalid_order", "escrow_deadline": "invalid_order",
}


def rejection_reason(errors: list) -> tuple[str, str]:
    """A stable code and the field name. Never the submitted value."""
    for err in errors:
        parts = [str(part) for part in err.get("loc", ()) if part != "body" and not str(part).isdigit()]
        if parts:
            field = parts[-1]
            return _FIELD_CODE.get(field, "invalid_order"), field
    return "invalid_order", "body"


def auth(authorization: str = Header(default="")) -> None:
    if not TOKEN:
        raise HTTPException(503, "SANDBOX_TOKEN is not set")
    if not hmac.compare_digest(authorization, f"Bearer {TOKEN}"):
        raise HTTPException(401, "bad token")


def view(job: dict) -> dict:
    from coto_control import control_state, control_view
    from coto_real import public_job
    from manual_finish import finish_view

    from obs import public_events

    shown = public_job(job)
    shown["control"] = control_state(job)
    # The admin route turns this into "mine" or "another operator's".
    shown["holder"] = control_view(job)["holder"]
    shown.update(finish_view(job))
    shown["events"] = public_events(job)
    return shown


async def worker() -> None:
    global busy
    while True:
        job_id = await queue.get()
        job = jobs.get(job_id)
        if not job:
            continue
        busy = True
        if job.get('mode') == 'manual':
            await manual_worker(job_id, job)
            busy = False
            continue
        if job.get('mode') == 'coto_real':
            await coto_real_worker(job)
            busy = False
            continue
        if job.get('mode') == 'dia_operator':
            from checkout import dia_operator_worker

            await dia_operator_worker(job)
            busy = False
            continue
        job.update(status="running", phase="login", started=time.time())

        def on_phase(name: str) -> None:
            job["phase"] = name

        try:
            # Lines with a SKU go into the cart through VTEX's API at their quantity;
            # the rest are searched for by name.
            out = await run_job(job["items"], secrets=job.pop("shopper", None), card=job.pop("card", None),
                                on_phase=on_phase, job_id=job_id)
            job.update(status=out["status"], phase=out["phase"], result=out, error=out.get("error"))
        except Exception as e:  # noqa: BLE001 — a crashed run is a failed job, never a dead worker
            traceback.print_exc()
            job.update(status="failed", error=f"{type(e).__name__}: {e}"[:300])
        finally:
            job.pop("shopper", None)  # gone however the run ended
            job.pop("card", None)
            job["finished"] = time.time()
            busy = False
            for old in [k for k, v in jobs.items() if v.get("finished", time.time()) < time.time() - KEEP_S]:
                jobs.pop(old, None)


@asynccontextmanager
async def lifespan(_: FastAPI):
    from job_store import settle_restarted

    # Memory is empty after a real restart, so queued and running rows become
    # instance_restarted before the worker starts. A journaled job is left as it is.
    settle_restarted(set(jobs))
    sessions.start()
    task = asyncio.create_task(worker())
    outbox = asyncio.create_task(sessions.outbox())
    yield
    task.cancel()
    outbox.cancel()
    await asyncio.gather(task, outbox, return_exceptions=True)


app = FastAPI(title="changuito sandbox", lifespan=lifespan)


@app.exception_handler(RequestValidationError)
async def rejected_job(_request: Request, exc: RequestValidationError) -> JSONResponse:
    code, field = rejection_reason(exc.errors())
    print(f"POST /jobs rejected {code} field={field}", flush=True)
    return JSONResponse(status_code=422, content={"detail": code})


@app.get("/accounts", dependencies=[Depends(auth)])
async def accounts() -> dict:
    """Account ids this worker can log in as. Never a login or a secret."""
    from coto_real import reported_account_ids

    return {"ids": reported_account_ids()}


@app.post("/accounts/{account_id}/session", dependencies=[Depends(auth)])
async def open_account_session(account_id: str) -> dict:
    """Open that account's screen.

    409 when this instance does not report the account, or the profile lock is held.
    """
    from account_session import InvalidAccount, ScreenUnavailable, SessionHeld, open_session
    from coto_real import reported_account_ids

    asked = account_id.strip().lower()
    if asked not in reported_account_ids():
        print("POST /accounts/session rejected coto_real field=account", flush=True)
        raise HTTPException(409, "account_not_here")

    try:
        return await open_session(asked)
    except InvalidAccount:
        raise HTTPException(422, "invalid account") from None
    except SessionHeld:
        raise HTTPException(409, "account busy") from None
    except ScreenUnavailable:
        raise HTTPException(503, "screen unavailable") from None


@app.get("/accounts/{account_id}/session", dependencies=[Depends(auth)])
async def read_account_session(account_id: str) -> dict:
    """`open`, `session`, `since`, and `last` on a closed screen. Nothing else."""
    from account_session import InvalidAccount, session_state

    try:
        return await session_state(account_id)
    except InvalidAccount:
        raise HTTPException(422, "invalid account") from None


@app.delete("/accounts/{account_id}/session", dependencies=[Depends(auth)])
async def close_account_session(account_id: str) -> dict:
    """Close the screen and release the profile lock."""
    from account_session import InvalidAccount, close_session

    try:
        return await close_session(account_id)
    except InvalidAccount:
        raise HTTPException(422, "invalid account") from None


@app.get("/health")
async def health() -> dict:
    return {"ok": True, "busy": busy, "queued": queue.qsize(),
            'callback_ready': sessions.callback_ready, 'manual_ready': await sessions.available()}


@app.post("/jobs", dependencies=[Depends(auth)])
async def create(body: JobIn, x_chg_trace: str | None = Header(default=None)) -> dict:
    from obs import clean_trace

    trace = clean_trace(x_chg_trace)
    created = await _create(body)
    job = jobs.get(created.get("job_id")) if isinstance(created, dict) else None
    if trace and isinstance(job, dict) and job.get("mode") != "manual" and not job.get("trace"):
        job["trace"] = trace
        from obs import log

        log(job, "job_created", phase=str(job.get("phase") or ""))
    return created


async def _create(body: JobIn) -> dict:
    if body.mode == 'dia_operator':
        # Before the Coto branch so that branch's source check still ends at shopper.
        home = body.fulfillment != 'pickup'
        account_id = (body.account_id or "").strip().lower()
        if body.shopper is not None or body.card is not None or not re.fullmatch(r"dia-[0-9]+", account_id):
            print("POST /jobs rejected dia_operator field=account", flush=True)
            raise HTTPException(422, 'invalid dia operator job')
        if home and body.delivery is None:
            print("POST /jobs rejected dia_operator field=delivery", flush=True)
            raise HTTPException(422, 'invalid dia operator job')
        for existing in jobs.values():
            if existing.get("order_id") == body.order_id and existing.get("mode") == "dia_operator":
                return {"job_id": existing["job_id"]}
        job_id = uuid.uuid4().hex
        data = {
            "job_id": job_id, "order_id": body.order_id, "status": "queued", "phase": "queued",
            "mode": "dia_operator", "items": [item_payload(i) for i in body.items], "created": time.time(),
            "fulfillment": body.fulfillment,
            "account_id": account_id,
            "delivery": body.delivery.model_dump() if body.delivery else None,
        }
        if body.city:
            data["city"] = body.city.strip()
        if body.cap_remaining_centavos is not None:
            data["cap_remaining_centavos"] = body.cap_remaining_centavos
        if body.approved_goods_centavos is not None:
            data["approved_goods_centavos"] = body.approved_goods_centavos
        if body.shipping_provision_centavos is not None:
            data["shipping_provision_centavos"] = body.shipping_provision_centavos
        if body.locked_total_centavos is not None:
            data["locked_total_centavos"] = body.locked_total_centavos
        if body.basket_hash:
            data["basket_hash"] = body.basket_hash
        if body.escrow_deadline is not None:
            data["escrow_deadline"] = body.escrow_deadline
        admit(job_id, data)
        await queue.put(job_id)
        return {"job_id": job_id}
    if body.mode == 'coto_real':
        # This instance only runs an account it reports. A missing id is not coto-1.
        from coto_real import reported_account_ids

        account_id = (body.account_id or "").strip().lower()
        if account_id not in reported_account_ids():
            print("POST /jobs rejected coto_real field=account", flush=True)
            raise HTTPException(409, "account_not_here")
        home = body.fulfillment != 'pickup'
        city = (body.city or '').strip() or (body.delivery.city.strip() if body.delivery else '')
        if body.shopper is not None or (home and body.delivery is None) or not city:
            print("POST /jobs rejected coto_real field=delivery", flush=True)
            raise HTTPException(422, 'invalid coto job')
        for existing in jobs.values():
            if existing.get("order_id") == body.order_id:
                return {"job_id": existing["job_id"]}
        job_id = uuid.uuid4().hex
        data = {
            "job_id": job_id, "order_id": body.order_id, "status": "queued", "phase": "queued",
            "mode": "coto_real", "items": [item_payload(i) for i in body.items], "created": time.time(),
            "fulfillment": body.fulfillment,
            "city": city,
            "account_id": account_id,
            "delivery": body.delivery.model_dump() if body.delivery else None,
        }
        if body.cap_remaining_centavos is not None:
            data["cap_remaining_centavos"] = body.cap_remaining_centavos
        if body.approved_goods_centavos is not None:
            data["approved_goods_centavos"] = body.approved_goods_centavos
        if body.shipping_provision_centavos is not None:
            data["shipping_provision_centavos"] = body.shipping_provision_centavos
        if body.locked_total_centavos is not None:
            data["locked_total_centavos"] = body.locked_total_centavos
        if body.basket_hash:
            data["basket_hash"] = body.basket_hash
        if body.escrow_deadline is not None:
            data["escrow_deadline"] = body.escrow_deadline
        if body.operator_wait_ms is not None:
            data["operator_wait_ms"] = body.operator_wait_ms
        admit(job_id, data)
        await queue.put(job_id)
        return {"job_id": job_id}
    if body.shopper is None:
        print("POST /jobs rejected invalid_shopper field=shopper", flush=True)
        raise HTTPException(422, 'invalid shopper')
    if body.mode == 'manual':
        if (body.card or not body.buyer or not body.shopper.postcode or not body.escrow_deadline
                or body.escrow_deadline < time.time() + 60 or not await sessions.available()):
            raise HTTPException(409, 'manual session unavailable')
        if not re.fullmatch(r'[0-9a-f]{64}', body.order_id):
            print("POST /jobs rejected invalid_order field=order_id", flush=True)
            raise HTTPException(422, 'invalid manual order')
        record, created = sessions.store.create(body.order_id, body.buyer)
        if created:
            jobs[record['job_id']] = {'mode': 'manual', 'items': [item_payload(i) for i in body.items],
                                      'escrow_deadline': body.escrow_deadline, 'flow': body.flow,
                                      'shopper': body.shopper.model_dump(exclude_none=True)}
            await queue.put(record['job_id'])
        stored = jobs.get(record['job_id'], {}).get('flow', body.flow)
        return {'job_id': record['job_id'], 'flow': stored if stored in ('viewer', 'guided', 'headless') else 'viewer'}
    # Idempotent per order: a retried start must not shop twice.
    for j in jobs.values():
        if j["order_id"] == body.order_id:
            return {"job_id": j["job_id"]}
    job_id = uuid.uuid4().hex
    admit(job_id, {"job_id": job_id, "order_id": body.order_id, "status": "queued", "phase": "queued",
                   "items": [item_payload(i) for i in body.items], "created": time.time(),
                   "shopper": body.shopper.model_dump(exclude_none=True),
                   "card": body.card.model_dump() if body.card else None})
    await queue.put(job_id)
    return {"job_id": job_id}


class ShopperAnswer(BaseModel):
    field_ref: str = Field(min_length=1, max_length=80)
    value: str = Field(min_length=1, max_length=200)


class ChallengeCode(BaseModel):
    # A 422 must name the field, never the code the operator typed.
    model_config = ConfigDict(hide_input_in_errors=True)

    challenge_id: str = Field(min_length=1, max_length=80)
    code: str = Field(pattern=r"^\d{4,8}$", repr=False)

    def __repr__(self) -> str:
        return "ChallengeCode(<redacted>)"

    __str__ = __repr__


@app.post("/jobs/{job_id}/challenge", dependencies=[Depends(auth)])
async def challenge(job_id: str, body: ChallengeCode, authorization: str = Header(default="")) -> dict:
    """Relay one code into the open otp field. The response is only the result."""
    auth(authorization)
    from coto_real import relay_otp

    result = await relay_otp(
        jobs.get(job_id),
        body.challenge_id,
        body.code,
        now_ms=int(time.time() * 1000),
    )
    return {"result": result}


@app.post("/jobs/{job_id}/resume", dependencies=[Depends(auth)])
async def resume(job_id: str, admin: str | None = None, authorization: str = Header(default="")) -> dict:
    """Hand the page back to the worker. The worker reclassifies before it acts."""
    auth(authorization)
    from coto_real import _ADMIN_STAMP, request_resume

    if admin is not None and _ADMIN_STAMP.fullmatch(admin) is None:
        raise HTTPException(422, "invalid admin")
    result = request_resume(jobs.get(job_id), admin)
    who = admin if admin else "unknown"
    print(f"viewer=resume job={job_id} admin={who} result={result}", flush=True)
    return {"result": result}


class ControlIn(BaseModel):
    # A 422 names the field, never the body the admin sent.
    model_config = ConfigDict(hide_input_in_errors=True)

    to: Literal["human", "agent"]


@app.post("/jobs/{job_id}/control", dependencies=[Depends(auth)])
async def job_control(
    job_id: str,
    body: ControlIn,
    admin: str | None = None,
    authorization: str = Header(default=""),
) -> dict:
    """Hand the Coto browser to a person, or back to the agent.

    The response is the result plus the three control-view fields. It never
    carries the job, a ticket, or a URL.
    """
    auth(authorization)
    from coto_control import control_view, request_handback, request_takeover
    from coto_real import _ADMIN_STAMP

    if admin is not None and _ADMIN_STAMP.fullmatch(admin) is None:
        raise HTTPException(422, "invalid admin")
    job = jobs.get(job_id)
    if body.to == "human":
        result = request_takeover(job, admin)
    else:
        result = request_handback(job, admin)
    who = admin if admin else "unknown"
    print(f"viewer=control job={job_id} to={body.to} admin={who} result={result}", flush=True)
    return {"result": result, **control_view(job)}


class FinishIn(BaseModel):
    # A 422 names the field, never the number the admin sent.
    model_config = ConfigDict(hide_input_in_errors=True)

    order_number: str = Field(pattern=r"^[0-9]{5,20}$")


@app.post("/jobs/{job_id}/finish", dependencies=[Depends(auth)])
async def job_finish(
    job_id: str,
    body: FinishIn,
    admin: str | None = None,
    authorization: str = Header(default=""),
) -> dict:
    """A person bought this basket by hand. The worker checks it before the job ends."""
    auth(authorization)
    from coto_real import _ADMIN_STAMP
    from manual_finish import request_finish

    if admin is not None and _ADMIN_STAMP.fullmatch(admin) is None:
        raise HTTPException(422, "invalid admin")
    result = request_finish(jobs.get(job_id), body.order_number, admin)
    print(f"viewer=finish job={job_id} admin={admin or 'unknown'} result={result}", flush=True)
    return {"result": result}


@app.post("/jobs/{job_id}/answer", dependencies=[Depends(auth)])
async def answer(job_id: str, body: ShopperAnswer) -> dict:
    job = jobs.get(job_id)
    prompt = (job or {}).get("prompt") if isinstance(job, dict) else None
    expected = None if not isinstance(prompt, dict) else (prompt.get("fieldRef") or prompt.get("field_ref"))
    if not job or job.get("phase") != "needs_shopper" or body.field_ref != expected:
        raise HTTPException(409, "no pending question")
    job["shopper_answer"] = {"field_ref": body.field_ref, "value": body.value}
    # The worker wakes up to a poll later. Until then the app must not read the
    # question again and ask it twice (tote-hq/changuito-tasks#284).
    job.pop("prompt", None)
    job.pop("challenge", None)
    return {"ok": True}


@app.get("/jobs/{job_id}/viewer", dependencies=[Depends(auth)])
async def job_viewer(job_id: str, admin: str | None = None) -> dict:
    from coto_real import _ADMIN_STAMP, issue_screen_ticket, screen_open, screen_url, viewer_open

    if admin is not None and _ADMIN_STAMP.fullmatch(admin) is None:
        raise HTTPException(422, "invalid admin")
    job = jobs.get(job_id)
    if job is None:
        # An account screen reuses this ticket route. The key is acct-<id>.
        from account_session import screen_for_key

        job = screen_for_key(job_id)
    if not screen_open(job):
        raise HTTPException(404, "viewer closed")
    now = int(time.time() * 1000)
    ticket = issue_screen_ticket(job, now, admin)
    if not ticket:
        raise HTTPException(404, "viewer closed")
    if viewer_open(job):
        job["viewer_seen"] = now
    origin = os.environ.get("SANDBOX_PUBLIC_URL") or "https://sandbox.local"
    return {
        "url": screen_url(job_id, origin),
        "ticket": ticket,
        "job_id": job_id,
    }


@app.get("/jobs/{job_id}", dependencies=[Depends(auth)])
async def read(job_id: str) -> dict:
    if sessions.store and (record := sessions.store.get(job_id)):
        return sessions.store.event(record) | {'status': record['status']}
    job = jobs.get(job_id)
    if not job:
        from pay_journal import unknown_job
        from job_store import missing_job

        # The journal wins: a press already happened, so this must not look like a clean failure.
        remembered = unknown_job(job_id)
        if remembered:
            return remembered
        stored = missing_job(job_id)
        if stored:
            return stored
        raise HTTPException(404, "unknown job")
    return view(job)


async def manual_worker(job_id: str, job: dict):
    record = sessions.store.get(job_id)
    if record['status'] != 'queued':
        job.clear()
        return
    sessions.store.update(job_id, status='running', preparation='preparing')
    sessions.note_flow(job_id, job.get('flow'))

    def phase(name):
        sessions.store.update(job_id, phase=name)

    async def control(sb):
        await sessions.control(job_id, sb)

    task = asyncio.create_task(run_job(job['items'], secrets=job.pop('shopper'),
                                      on_phase=phase, on_manual=control, job_id=job_id))
    started = time.monotonic()
    try:
        while not task.done():
            r = sessions.store.get(job_id)
            if r['status'] == 'done' or (not r['preparedAt'] and (
                    time.monotonic() - started >= 600 or time.time() >= job['escrow_deadline'] - 60)):
                task.cancel()
                break
            await asyncio.sleep(1)
        await task
        r = sessions.store.get(job_id)
        if not r['preparedAt'] and r['preparation'] != 'cancelled':
            sessions.store.update(job_id, status='failed', preparation='failed', sessionActive=False)
    except asyncio.CancelledError:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        r = sessions.store.get(job_id)
        if r['status'] not in ('done', 'failed'):
            sessions.store.update(job_id, status='failed', preparation='interrupted', sessionActive=False)
        if asyncio.current_task().cancelling():
            raise
    except Exception:
        # User-entered payment values cannot be redacted reliably; never log raw exceptions.
        sessions.store.update(job_id, status='failed', preparation='failed', sessionActive=False)
    finally:
        job.clear()
        jobs.pop(job_id, None)


class TicketIn(BaseModel):
    purpose: Literal['card', 'browser', 'both'] = 'both'


@app.post('/jobs/{job_id}/ticket', dependencies=[Depends(auth)])
async def ticket(job_id: str, body: TicketIn = TicketIn()):
    if not sessions.store or sessions.active != job_id:
        raise HTTPException(409, 'session unavailable')
    try:
        # A card grant and a screen ticket are separate. Asking for the form
        # must not burn the single-use screen ticket.
        out = {}
        if body.purpose in ('browser', 'both'):
            out['ticket'] = sessions.store.ticket(job_id)
        if body.purpose in ('card', 'both'):
            out['cardToken'] = sessions.store.card_grant(job_id)
        return out
    except ValueError:
        raise HTTPException(409, 'session unavailable') from None


@app.post('/jobs/{job_id}/cancel', dependencies=[Depends(auth)])
async def cancel(job_id: str):
    if not sessions.store or not sessions.store.get(job_id):
        raise HTTPException(404, 'unknown manual job')
    r = sessions.store.cancel(job_id)
    await sessions.disconnect(job_id)
    return sessions.store.event(r)


class CancelOrder(BaseModel):
    buyer: str = Field(pattern=r'^[1-9A-HJ-NP-Za-km-z]{32,44}$')


@app.post('/orders/{order_id}/cancel', dependencies=[Depends(auth)])
async def cancel_order(order_id: str, body: CancelOrder):
    if not sessions.store or not re.fullmatch(r'[0-9a-f]{64}', order_id):
        raise HTTPException(409, 'manual service unavailable')
    try:
        record, _ = sessions.store.create(order_id, body.buyer)
    except ValueError:
        raise HTTPException(403, 'owner mismatch') from None
    return await cancel(record['job_id'])


@app.websocket('/viewer/{job_id}/socket')
async def viewer_socket(ws: WebSocket, job_id: str):
    from account_session import screen_for_key

    # The account screen is a coto_real dict in the needs_human phase, so the
    # same relay opens RfbInputGate for the operator.
    await sessions.relay(ws, job_id, screen_for_key(job_id) or jobs.get(job_id))


@app.post('/viewer/{job_id}/card')
async def viewer_card(job_id: str, request: Request):
    """Shopper's browser only. The body is a card and is never logged or stored."""
    public = os.environ.get('SANDBOX_PUBLIC_URL', '').rstrip('/')
    if not public or request.headers.get('origin') != public:
        raise HTTPException(403, 'origin')
    if not re.fullmatch(r'[0-9a-f]{32}', job_id):
        raise HTTPException(404, 'unknown job')
    raw = await request.body()
    if len(raw) > 2048:
        raise HTTPException(413, 'too large')
    header = request.headers.get('authorization', '')
    token = header[7:] if header.startswith('Bearer ') else ''
    if not sessions.store or not token or not sessions.store.card_granted(token, job_id):
        raise HTTPException(401, 'unauthorized')
    try:
        card = Card.model_validate_json(raw)
    except Exception:
        raise HTTPException(422, 'invalid card') from None
    try:
        return await sessions.apply_card(job_id, card.model_dump())
    except PermissionError:
        raise HTTPException(409, 'session unavailable') from None
    except ValueError:
        raise HTTPException(422, 'invalid card') from None
    except Exception:
        raise HTTPException(502, 'card form unavailable') from None


_CARD_FORM_BLOCK = re.compile(
    r'<form id="card-form"[^>]*>.*?</form>\s*',
    re.DOTALL,
)


def viewer_js_hash(path: Path) -> str:
    """First 12 hex chars of sha256, or dev when the built file is not there yet."""
    try:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return "dev"
    return digest[:12]


# Computed once at import. A later request must not name a different build.
VIEWER_JS_DIST = Path(__file__).parent / "viewer" / "dist" / "viewer.js"
VIEWER_JS_HASH = viewer_js_hash(VIEWER_JS_DIST)


def screen_without_card_form(body: str) -> str:
    """Screen mode does not send the card form. Leftover selectors must not name it either."""
    stripped, count = _CARD_FORM_BLOCK.subn('', body, count=1)
    if count != 1:
        return body
    return stripped.replace('card-form', 'card-step')


@app.get('/viewer/')
async def viewer(part: str = ''):
    body = (Path(__file__).parent / 'viewer' / 'index.html').read_text()
    body = body.replace('__PARENTS__', json.dumps(parent_origins()).replace('<', '\\u003c'))
    body = body.replace('src="/viewer/viewer.js"', f'src="/viewer/viewer.js?v={VIEWER_JS_HASH}"')
    if part == 'screen':
        body = screen_without_card_form(body)
    return HTMLResponse(body, headers={
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors " + ' '.join(parent_origins() or ["'none'"]),
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'})


@app.get('/viewer/viewer.js')
async def viewer_script():
    return FileResponse(
        VIEWER_JS_DIST,
        media_type='text/javascript',
        headers={'Cache-Control': 'no-cache', 'ETag': VIEWER_JS_HASH},
    )
