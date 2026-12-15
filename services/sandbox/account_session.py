"""Operator screen for one Coto account, outside a job.

`open_session` takes the account's profile lock without waiting. A lock a job
already holds, or a screen already open, is refused. The browser is the
persistent profile a job would use, opened at `/ingresar`, with the operator
driving. The viewer key is `acct-<id>`.

Session cookies are put back on the context before `/ingresar` and written
into the profile on close. The close line carries the count, never a cookie.

When the session is out, the login form is filled from the account's own
variables (`coto_real.credentials_for`), and refilled on each idle wake if a
reCAPTCHA cleared it. Ingresar is never pressed here: the operator solves the
check and presses it. The credentials stay in this Chromium; they are never
put in the view, a response, or a log line.

Nothing here logs a cookie, a credential, an address, or a page URL.
"""

from __future__ import annotations

import asyncio
import os
import time

from coto_api import api_session
from coto_cookies import (
    load_last_session,
    restore_session_cookies,
    save_last_session,
    save_session_cookies,
)
import coto_real
from coto_live import (
    _ACCOUNT_ID,
    _account_lock,
    _chromium_env,
    clear_stale_profile_lock,
    coto_profile_dir,
    fill_login_form,
    guard_password_fields,
)

# Twenty minutes without a connected viewer. The relay refreshes `viewer_seen`
# while the socket is open, so a person at the screen keeps it up.
IDLE_MS = 20 * 60 * 1000
_POLL_S = 5.0
_INGRESAR = "https://www.coto.com.ar/ingresar"

_SESSIONS: dict[str, dict] = {}
_HELD: set[str] = set()
_generation = 0


class InvalidAccount(Exception):
    """The id is not a single profile path segment."""


class SessionHeld(Exception):
    """The profile lock is taken. The route answers 409."""


class ScreenUnavailable(Exception):
    """No profile directory, or the browser did not start."""


def session_key(account_id: str) -> str:
    return f"acct-{account_id}"


def screen_for_key(key: str) -> dict | None:
    """The screen dict the job viewer and the socket already know how to open."""
    if not isinstance(key, str) or not key.startswith("acct-"):
        return None
    record = _SESSIONS.get(key[len("acct-"):])
    if record is None:
        return None
    return record.get("screen")


def _normalize(account_id: str) -> str | None:
    text = str(account_id or "").strip().lower()
    if _ACCOUNT_ID.fullmatch(text) is None:
        return None
    return text


def _now_ms() -> int:
    return int(time.time() * 1000)


async def _sleep(seconds: float) -> None:
    await asyncio.sleep(seconds)


def _next_generation() -> int:
    global _generation
    _generation += 1
    return _generation


def _last_activity(record: dict) -> int:
    seen = record["screen"].get("viewer_seen")
    since = record["since"]
    if type(seen) is int and seen > since:
        return seen
    return since


async def _fill(account_id: str, page, *, only_empty: bool) -> bool:
    """Fill the login form with this account's variables. Never clicks."""
    _aid, user, password = coto_real.credentials_for(account_id)
    if not user or not password:
        return False
    return await fill_login_form(page, user, password, only_empty=only_empty)


def _quiet(_line: str) -> None:
    """The idle wake reads the session every few seconds; its shape line is noise."""


async def _refill(account_id: str, record: dict) -> None:
    """Put back what a reCAPTCHA cleared. A person's typing is kept."""
    try:
        page = record.get("page")
        if page is None or await api_session(page, log=_quiet) != "out":
            return
        await _fill(account_id, page, only_empty=True)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(
            f"account-session refill failed account={account_id} error={type(exc).__name__}",
            flush=True,
        )


async def _idle_close(account_id: str, generation: int, sleep, now_ms) -> None:
    try:
        while True:
            await sleep(_POLL_S)
            record = _SESSIONS.get(account_id)
            if record is None or record.get("generation") != generation:
                return
            if now_ms() - _last_activity(record) >= IDLE_MS:
                await close_session(account_id)
                return
            await _refill(account_id, record)
    except asyncio.CancelledError:
        return


def _closed(account_id: str) -> dict:
    """No browser is open, so `session` is unknown. `last` is what one last showed."""
    view = {"open": False, "session": "unknown", "since": None}
    root = os.environ.get("SANDBOX_DATA_DIR") or ""
    if root.strip():
        # Not `coto_profile_dir`: that one creates the directory, and this is a read.
        profile = os.path.join(root, "coto-profiles", account_id)
        last = load_last_session(profile, _now_ms())
        if last is not None:
            view["last"] = last
    return view


async def _view(record: dict) -> dict:
    try:
        session = await api_session(record["page"])
    except Exception:
        session = "unknown"
    if session not in ("in", "out", "unknown"):
        session = "unknown"
    return {"open": True, "session": session, "since": record["since"]}


async def _open_fill(account_id: str, page) -> None:
    """Fill the form when the session is out. A failure opens the screen as before."""
    try:
        if await api_session(page) != "out":
            return
        filled = await _fill(account_id, page, only_empty=False)
    except Exception:
        filled = False
    if not filled:
        print(f"account-session fill=missing account={account_id}", flush=True)


def _release(account_id: str, lock) -> None:
    if lock is not None and lock.locked():
        lock.release()
    _HELD.discard(account_id)


async def open_session(account_id: str, *, launch=None, sleep=None, now_ms=None) -> dict:
    """Open the account screen. Does not wait on the profile lock."""
    text = _normalize(account_id)
    if text is None:
        raise InvalidAccount()
    lock = _account_lock(text)
    if text in _HELD or lock.locked():
        raise SessionHeld()
    _HELD.add(text)
    context = None
    try:
        await lock.acquire()
        profile = coto_profile_dir(text, os.environ)
        if not profile:
            raise ScreenUnavailable()
        opener = launch or _launch
        clock = now_ms or _now_ms
        # A lock left on the volume by a container that is gone makes Chromium
        # exit at start (TargetClosedError). We hold the account lock here.
        try:
            lock_state = clear_stale_profile_lock(profile)
        except OSError:
            lock_state = "error"
        print(f"coto-profile lock={lock_state} account={text}", flush=True)
        try:
            context, page = await opener(profile)
            # The opener is replaceable. `/ingresar` is the next call, so the
            # cookies have to be on this context before goto, not only inside
            # `_launch`. `_launch` restores as well, on the raw browser context.
            await restore_session_cookies(context, profile, clock())
            await page.goto(_INGRESAR, wait_until="domcontentloaded")
        except ScreenUnavailable:
            raise
        except Exception as exc:
            print(
                f"account-session open failed account={text} error={type(exc).__name__} lock={lock_state}",
                flush=True,
            )
            raise ScreenUnavailable() from None
        await _open_fill(text, page)
        since = clock()
        generation = _next_generation()
        # needs_human is operator control: the viewer gate forwards input.
        screen = {
            "job_id": session_key(text),
            "mode": "coto_real",
            "status": "running",
            "phase": "needs_human",
            "account_id": text,
        }
        record = {
            "account_id": text,
            "context": context,
            "page": page,
            "since": since,
            "generation": generation,
            "screen": screen,
            "lock": lock,
            "profile": profile,
        }
        _SESSIONS[text] = record
        record["idle"] = asyncio.create_task(
            _idle_close(text, generation, sleep or _sleep, clock),
            name=f"account-session-{text}",
        )
        await asyncio.sleep(0)
        print(f"account-session open account={text} control=operator", flush=True)
        return await _view(record)
    except BaseException:
        if text in _SESSIONS:
            await close_session(text)
        else:
            if context is not None:
                try:
                    await context.close()
                except Exception as exc:
                    print(
                        f"account-session close failed account={text} error={type(exc).__name__}",
                        flush=True,
                    )
            _release(text, lock)
        raise


async def session_state(account_id: str) -> dict:
    """`open`, `session` (`in` | `out` | `unknown` from `api_session`), and `since`.

    A closed screen adds `last` when a browser on this profile showed one.
    """
    text = _normalize(account_id)
    if text is None:
        raise InvalidAccount()
    record = _SESSIONS.get(text)
    if record is None:
        return _closed(text)
    return await _view(record)


async def close_session(account_id: str) -> dict:
    """Close the context and release the profile lock."""
    text = _normalize(account_id)
    if text is None:
        raise InvalidAccount()
    record = _SESSIONS.pop(text, None)
    if record is None:
        _HELD.discard(text)
        return _closed(text)
    idle = record.get("idle")
    if idle is not None and idle is not asyncio.current_task():
        idle.cancel()
        await asyncio.gather(idle, return_exceptions=True)
    session = "unknown"
    page = record.get("page")
    if page is not None:
        try:
            session = await api_session(page)
        except Exception:
            session = "unknown"
    if session not in ("in", "out", "unknown"):
        session = "unknown"
    carried = 0
    context = record.get("context")
    profile = record.get("profile")
    if context is not None and isinstance(profile, str) and profile:
        carried = await save_session_cookies(context, profile, _now_ms())
        save_last_session(profile, session, _now_ms())
    if context is not None:
        try:
            await context.close()
        except Exception as exc:
            print(
                f"account-session close failed account={text} error={type(exc).__name__}",
                flush=True,
            )
    _release(text, record.get("lock"))
    print(
        f"account-session close account={text} session={session} carried={carried}",
        flush=True,
    )
    return _closed(text)


async def _launch(profile: str):
    """Persistent Chromium on the operator display. The caller closes it."""
    wrapper = os.environ.get("MANUAL_CHROMIUM_WRAPPER") or ""
    if not wrapper or not os.path.isfile(wrapper):
        raise ScreenUnavailable()
    from playwright.async_api import async_playwright

    playwright = await async_playwright().start()
    context = None
    try:
        binary = os.environ.get("MANUAL_CHROMIUM_BINARY") or playwright.chromium.executable_path
        context = await playwright.chromium.launch_persistent_context(
            profile,
            executable_path=wrapper,
            headless=False,
            env=_chromium_env(binary),
        )
        guarded = await guard_password_fields(context)
        print(
            f"coto-guard password={'on' if guarded else 'off'} account={os.path.basename(profile)}",
            flush=True,
        )
        await restore_session_cookies(context, profile, _now_ms())
        page = context.pages[0] if context.pages else await context.new_page()
    except Exception:
        if context is not None:
            try:
                await context.close()
            except Exception:
                pass
        await playwright.stop()
        raise

    class _Hold:
        async def close(self) -> None:
            try:
                await context.close()
            finally:
                await playwright.stop()

        async def cookies(self):
            return await context.cookies()

        async def add_cookies(self, cookies):
            await context.add_cookies(cookies)

    return _Hold(), page
