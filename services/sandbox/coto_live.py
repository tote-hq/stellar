"""Playwright driver for one live Coto order.

Constructed only when COTO_REAL_LIVE=1. A missing control becomes needs_human.
Nothing here logs the ops password, the street, or the card.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import re
import socket
import stat
import time
import unicodedata
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import urljoin

from coto_api import (
    _api_raw,
    _error_envelope,
    api_get,
    api_session,
    branch_id_of,
    is_logged_out,
    parse_branches,
    parse_cart,
    parse_delivery_options,
    selected_option,
)
from coto_cookies import restore_session_cookies, save_last_session, save_session_cookies
from coto_caja import advance_to_cvv, caja_slot_ready, page_call, page_timeout
from coto_fields import PICKUP_LABEL
from coto_overlays import _normalize, clear_overlays
from coto_real import run_coto_real
from coto_shop import cart_is_empty, empty_cart as _empty_operator_cart, line_added, open_result, search_url

_COTO_PREFIX = "https://www.coto.com.ar/"
_ORDERS_TRIES = 10
_ADD_WAIT_MS = 10_000
_DETAIL = "app-product-detail"
_MAIN_ADD = "article product-add-show-remove"
LOGIN_FORM_MS = 15_000
# Exact cart labels only. A word boundary after Agregar also matches
# "Agregar a favoritos" and "Agregar a mi lista".
_ADD_BUTTON = re.compile(r"^\s*Agregar(?: al carrito)?\s*$", re.I)
_UNIT_GAP = re.compile(r"(\d)\s+([a-z]+)\b")
_ARS = re.compile(r"(\d{1,3}(?:\.\d{3})+,\d{2}|\d+,\d{2})")
_PAY_BUTTON = re.compile(r"^(Pagar|Confirmar compra|Confirmar Pago)$", re.I)
_OPTIONS_URL = "https://www.coto.com.ar/micuenta/opciones-entrega"
_NEW_ADDRESS_URL = "https://www.coto.com.ar/agregar-domicilio"
_SELECT = re.compile(r"^Seleccionar$", re.I)
_PICKUP_BUTTON = re.compile(r"^Retiro en tienda$", re.I)
_SAVE = re.compile(r"^Guardar$", re.I)
# Coto's delivery pages are drawn by its app after `domcontentloaded`.
_CONTROL_WAIT_MS = 15_000


def _ars_centavos(raw: str) -> int | None:
    text = raw.strip()
    if "," not in text:
        return None
    whole, frac = text.rsplit(",", 1)
    whole = whole.replace(".", "")
    if not whole.isdigit() or not frac.isdigit():
        return None
    return int(whole) * 100 + int(frac.ljust(2, "0")[:2])


def parse_pay_totals(text: str) -> dict | None:
    """Goods, shipping and total from the pay page, in centavos. None when a label is missing."""
    goods = shipping = total = None
    for line in text.splitlines():
        low = line.casefold()
        money = _ARS.search(line)
        if not money:
            continue
        cents = _ars_centavos(money.group(1))
        if cents is None:
            continue
        if "subtotal" in low:
            goods = cents
        elif "env" in low:
            shipping = cents
        elif "total" in low and "subtotal" not in low:
            total = cents
    if goods is None or total is None:
        return None
    return {
        "goods_centavos": goods,
        "shipping_centavos": 0 if shipping is None else shipping,
        "total_centavos": total,
    }


def _sku_rejected(line: str) -> dict:
    failed = {"fail": "sku_rejected"}
    if line:
        failed["line"] = line
    return failed


def _norm_name(text: str) -> str:
    """Case, accents, whitespace, and a unit glued to its number (`1 l` = `1l`)."""
    folded = unicodedata.normalize("NFKD", text)
    folded = "".join(ch for ch in folded if not unicodedata.combining(ch))
    folded = folded.casefold()
    folded = re.sub(r"\s+", " ", folded).strip()
    return _UNIT_GAP.sub(r"\1\2", folded)


def _is_name_search(url: str) -> bool:
    """True for `/productos/<slug>` and not for a catalog URL that already has `/_/R-`."""
    if not isinstance(url, str) or not url.startswith(_COTO_PREFIX) or "/_/R-" in url:
        return False
    path = url[len(_COTO_PREFIX):].split("?", 1)[0].strip("/")
    head, _, slug = path.partition("/")
    return head == "productos" and bool(slug) and "/" not in slug


def _product_target(item: dict) -> str | None:
    """Catalog page when it is on the Coto storefront. Otherwise `/productos/<slug>`.

    A slug is never built from the sku. An off-domain url is not opened.
    """
    url = item.get("url")
    if isinstance(url, str) and url.strip().startswith(_COTO_PREFIX):
        return url.strip()
    name = item.get("name")
    if isinstance(name, str) and name.strip():
        return search_url(name.strip())
    return None


def browser_env() -> dict[str, str]:
    """Chromium on the display x11vnc serves at 127.0.0.1:5901. Same default as sandbox.py."""
    env = dict(os.environ)
    env["DISPLAY"] = os.environ.get("DISPLAY", ":99")
    return env


_ACCOUNT_ID = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
# One profile directory per account. Jobs are already serial; the lock is the
# guarantee that two runs never open that directory together.
_PROFILE_LOCKS: dict[str, asyncio.Lock] = {}


def coto_profile_dir(account_id, env) -> str | None:
    """Persistent Chromium profile for one operator account, or None.

    The directory is mode 0700. An id that is not a single path segment, or a
    missing SANDBOX_DATA_DIR, does not create anything.
    """
    if not isinstance(env, Mapping):
        return None
    root = env.get("SANDBOX_DATA_DIR")
    if not isinstance(root, str) or not root.strip():
        return None
    text = str(account_id or "").strip().lower()
    if _ACCOUNT_ID.fullmatch(text) is None:
        return None
    path = Path(root) / "coto-profiles" / text
    path.parent.mkdir(parents=True, exist_ok=True)
    _keep_traversable(Path(root), path.parent)
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return str(path)



# Coto's login form has a "Mostrar contraseña" eye that turns the filled
# password into plain text inside the shared operator viewer (#279). This init
# script hides the eye and turns any password field back to type=password.
# It never reads an input's value.
PASSWORD_GUARD_JS = r"""
(() => {
  const css = 'a.show-pass, [title="Mostrar contraseña"] { display: none !important; pointer-events: none !important; }';
  const addStyle = () => {
    if (document.getElementById('changuito-password-guard')) return;
    const style = document.createElement('style');
    style.id = 'changuito-password-guard';
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  };
  const watched = new WeakSet();
  const keep = (input) => {
    if (watched.has(input)) return;
    watched.add(input);
    new MutationObserver(() => {
      if (input.getAttribute('type') !== 'password') input.setAttribute('type', 'password');
    }).observe(input, { attributes: true, attributeFilter: ['type'] });
  };
  const scan = () => {
    addStyle();
    document.querySelectorAll('input[type=password]').forEach(keep);
  };
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  scan();
})();
"""


async def guard_password_fields(context) -> bool:
    """Register PASSWORD_GUARD_JS on every page of `context`. Never raises."""
    add = getattr(context, "add_init_script", None)
    if add is None:
        return False
    try:
        await add(script=PASSWORD_GUARD_JS)
    except Exception:
        return False
    return True


_PATH_REPAIRED = False


def _keep_traversable(*dirs: Path) -> None:
    """Chromium runs as the browser user and must reach its profile (#277).

    Adds only the execute bit for group and others; never read or write. The
    path is not logged.
    """
    global _PATH_REPAIRED
    repaired = False
    for directory in dirs:
        try:
            mode = stat.S_IMODE(os.stat(directory).st_mode)
            if mode & 0o011 != 0o011:
                os.chmod(directory, mode | 0o011)
                repaired = True
        except OSError:
            continue
    if repaired and not _PATH_REPAIRED:
        _PATH_REPAIRED = True
        print("coto-profile path=repaired", flush=True)


def _account_lock(account_id: str) -> asyncio.Lock:
    return _PROFILE_LOCKS.setdefault(account_id, asyncio.Lock())


_PROFILE_SINGLETONS = ("SingletonLock", "SingletonSocket", "SingletonCookie")


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def clear_stale_profile_lock(profile: str, *, hostname=None, pid_alive=None) -> str:
    """Remove a Chromium profile lock no live process here holds.

    The profile sits on a volume that outlives the container. A Chromium killed
    by a redeploy leaves SingletonLock -> "<host>-<pid>", and the next container
    has another host name, so Chromium reads the profile as in use elsewhere and
    exits at start. Callers hold the account lock, and browser.sh kills every
    browser process before a launch. Only the three Singleton entries are ever
    removed; links are never followed. Returns "none", "kept" or "cleared".
    Nothing here logs the host, the pid or the path.
    """
    lock = os.path.join(profile, "SingletonLock")
    if not os.path.lexists(lock):
        return "none"
    host = hostname if hostname is not None else socket.gethostname()
    alive = pid_alive or _pid_alive
    stale = True
    try:
        target = os.readlink(lock)
        owner, _, raw_pid = target.rpartition("-")
        if owner and raw_pid.isdigit() and owner == host and alive(int(raw_pid)):
            stale = False
    except OSError:
        stale = True
    if not stale:
        return "kept"
    for name in _PROFILE_SINGLETONS:
        try:
            os.unlink(os.path.join(profile, name))
        except FileNotFoundError:
            pass
    return "cleared"


def _chromium_env(binary: str) -> dict[str, str]:
    """What browser.sh is allowed to see. The service environment stays here."""
    return {
        "PATH": "/usr/bin:/bin",
        "DISPLAY": os.environ.get("DISPLAY", ":99"),
        "CHROMIUM_BINARY": binary,
    }


_CARD_LABEL = re.compile(
    r"cvv|c[oó]digo de seguridad|security code|n[uú]mero de tarjeta|n[uú]mero de la tarjeta|card number",
    re.I,
)
_OTP_LABEL = re.compile(r"c[oó]digo(?!\s+de\s+seguridad)", re.I)
_BANK_PUSH = re.compile(r"app del banco|aplicaci[oó]n del banco|app de tu banco", re.I)
_RECAPTCHA_ATTR = "_changuito_recaptcha"


async def _locator_visible(locator) -> bool:
    try:
        return await locator.count() > 0 and await locator.first.is_visible()
    except Exception:
        return False


_OTP_SUBMIT = re.compile(
    r"continuar|confirmar|enviar|aceptar|verificar|ingresar|validar|listo",
    re.I,
)
# job id -> the page the live run is driving. Not the job dict: a code typed
# into that page must not become a value on the job.
_JOB_PAGES: dict[str, object] = {}


def bind_job_page(job_id: str, page) -> None:
    if job_id and page is not None:
        _JOB_PAGES[str(job_id)] = page


def unbind_job_page(job_id: str) -> None:
    _JOB_PAGES.pop(str(job_id), None)


def bound_job_page(job_id: str):
    return _JOB_PAGES.get(str(job_id))


def _iframe_selector(name: str) -> str:
    escaped = name.replace("\\", "\\\\").replace('"', '\\"')
    return f'iframe[name="{escaped}"]'


async def locate_otp_field(page) -> str | None:
    """Handle for the one-time-code input. A handle, never the code itself."""
    if await _locator_visible(page.get_by_label(_OTP_LABEL)):
        return "page"
    frames = getattr(page, "frames", None)
    if not frames:
        return None
    index = 0
    for frame in list(frames):
        # The main frame is also in page.frames. Its parent is None.
        if getattr(frame, "parent_frame", "absent") is None:
            continue
        try:
            visible = await _locator_visible(frame.get_by_label(_OTP_LABEL))
        except Exception:
            visible = False
        if not visible:
            index += 1
            continue
        name = getattr(frame, "name", "") or ""
        if isinstance(name, str) and name:
            return "frame:" + _iframe_selector(name)
        return f"frame:iframe >> nth={index}"
    return None


async def fill_otp(page, field_ref: str, code: str) -> bool:
    """Type the code into the field the handle names, then submit it.

    The code is the argument to locator.fill and is not written anywhere else.
    """
    if page is None or not isinstance(field_ref, str) or not field_ref:
        return False
    target = page
    if field_ref.startswith("frame:"):
        selector = field_ref[len("frame:"):]
        if not selector or not hasattr(page, "frame_locator"):
            return False
        target = page.frame_locator(selector)
    try:
        box = target.get_by_label(_OTP_LABEL)
        if not await _locator_visible(box):
            return False
        await box.first.fill(code)
    except Exception:
        return False
    await _submit_otp(target, box)
    return True


async def _submit_otp(target, box) -> None:
    try:
        button = target.get_by_role("button", name=_OTP_SUBMIT)
        if await _locator_visible(button):
            await button.first.click()
            return
    except Exception:
        pass
    try:
        await box.first.press("Enter")
    except Exception:
        return


async def _body_text(page) -> str:
    try:
        return await page.locator("body").inner_text()
    except Exception:
        return ""


async def _has_text_input(page) -> bool:
    try:
        if await _locator_visible(page.get_by_label(_CARD_LABEL)):
            return True
        if await _locator_visible(page.get_by_label(_OTP_LABEL)):
            return True
    except Exception:
        return False
    try:
        return await _locator_visible(page.get_by_role("textbox"))
    except Exception:
        return False


async def classify_challenge(page) -> str:
    """What kind of stop the store page is. Card fields win over a one-time code."""
    try:
        if await _locator_visible(page.get_by_label(_CARD_LABEL)):
            return "card"
        if await _locator_visible(page.get_by_label(_OTP_LABEL)):
            return "otp"
    except Exception:
        return "unknown"
    try:
        from checkout import _image_challenge

        if await _image_challenge(page):
            return "captcha"
    except Exception:
        pass
    if getattr(page, _RECAPTCHA_ATTR, None) == "challenge":
        return "captcha"
    if not await _has_text_input(page) and _BANK_PUSH.search(await _body_text(page)):
        return "bank_push"
    return "unknown"


def _note_recaptcha(page, outcome: str) -> None:
    try:
        setattr(page, _RECAPTCHA_ATTR, outcome)
    except Exception:
        return


def _home_match(entry: dict, order: dict) -> bool:
    """True when the saved street and number contain the order's, normalized."""
    street = _normalize(order.get("street"))
    number = _normalize(order.get("number"))
    if not street or not number:
        return False
    return street in _normalize(entry.get("street")) and number in _normalize(entry.get("number"))


def _matching_home(options: dict, order: dict) -> dict | None:
    for entry in options.get("home") or []:
        if isinstance(entry, dict) and _home_match(entry, order):
            return entry
    return None


def _text_has_address(text, street, number) -> bool:
    hay = _normalize(text)
    want_street = _normalize(street)
    want_number = _normalize(number)
    if not want_street or not want_number:
        return False
    return want_street in hay and want_number in hay


def _pickup_saved(options: dict, branch_id: str) -> dict | None:
    for entry in options.get("pickup") or []:
        if isinstance(entry, dict) and str(entry.get("branch_id")) == branch_id:
            return entry
    return None


def _page_speaks_api(page) -> bool:
    """True when `evaluate` can take the URL `api_get` passes.

    A one-argument `evaluate`, or none, is a test double from before delivery
    read Coto's JSON. The live page takes `(expression, arg)`.
    """
    evaluate = getattr(page, "evaluate", None)
    if not callable(evaluate):
        return False
    try:
        signature = inspect.signature(evaluate)
    except (TypeError, ValueError):
        return True
    if any(item.kind is inspect.Parameter.VAR_POSITIONAL for item in signature.parameters.values()):
        return True
    positional = [
        item
        for item in signature.parameters.values()
        if item.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    return len(positional) >= 2


def _branch_options(branches: list, city: str) -> list:
    """Shopper options. Suggested when the order city is in the address or the city."""
    needle = city.casefold().strip()
    options = []
    for branch in branches:
        name = str(branch.get("name") or "")
        address = str(branch.get("address") or "")
        branch_city = str(branch.get("city") or "")
        suggested = bool(needle) and (needle in address.casefold() or needle in branch_city.casefold())
        options.append({"label": name, "value": name, "suggested": suggested})
    return options


_LOGIN_USER_LABEL = re.compile(r"Documento|E-mail|Usuario", re.I)
_LOGIN_PASSWORD_LABEL = re.compile(r"Contraseña", re.I)
_RECAPTCHA_FRAME = 'iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"]'


async def _field_empty(field) -> bool:
    try:
        return not (await field.input_value())
    except Exception:
        return False


async def fill_login_form(page, user: str, password: str, *, only_empty: bool = False) -> bool:
    """Put the account's user and password into Coto's login form.

    Fields are found by label. With only_empty, a field that already holds a
    value keeps it, so a person's typing is never overwritten. Returns False
    when either field is missing. Never clicks, and never logs a value or the
    page URL.
    """
    try:
        user_box = page.get_by_label(_LOGIN_USER_LABEL)
        password_box = page.get_by_label(_LOGIN_PASSWORD_LABEL)
        if await user_box.count() == 0 or await password_box.count() == 0:
            return False
        for box, value in ((user_box.first, user), (password_box.first, password)):
            if only_empty and not await _field_empty(box):
                continue
            await box.fill(value)
        return True
    except Exception:
        return False


async def _recaptcha_visible(page) -> bool:
    try:
        return await _locator_visible(page.locator(_RECAPTCHA_FRAME))
    except Exception:
        return False


class LiveCotoDriver:
    def __init__(self, page, user: str, password: str):
        self.page = page
        self._user = user
        self._password = password
        self._fulfillment = "home"
        self._wanted_branch: str | None = None
        # Set only for a test double that cannot answer the delivery API.
        self._legacy_seen = False
        self._added: set[str] = set()
        self._pending_line: str | None = None
        # Ingresar clicks in this job. A second login while still out must not fill.
        self._login_submits = 0

    def __repr__(self) -> str:
        return "LiveCotoDriver(<redacted>)"

    async def _logged_in(self) -> bool:
        """Account menu or logout on the live header. No navigation and no click.

        coto.com.ar's header-user (the main bundle served 2026-12-07) renders a
        button named "Hola {name}" and a "Cerrar sesión" control only when
        profileService.isLogged is true. Logged out, that element is absent and
        the header shows "Ingresar" instead.
        """
        try:
            header = self.page.locator("header-user")
            menu = header.get_by_role("button", name=re.compile(r"\bhola\b", re.I))
            logout = header.get_by_text(re.compile(r"cerrar sesi[oó]n", re.I))
            if await _locator_visible(menu):
                return True
            return await _locator_visible(logout)
        except Exception:
            return False

    async def login(self) -> dict:
        # One Ingresar click per job. A later call, while the session is still
        # out, must not fill the form again.
        if self._login_submits >= 1:
            if _page_speaks_api(self.page):
                still_out = await api_session(self.page) == "out"
            else:
                still_out = not await self._logged_in()
            if still_out:
                return {"needs_human": True, "reason": "login_unverified"}
        # A page that can answer the delivery read is verified through it.
        # A double from before that read keeps the header check and the form.
        if _page_speaks_api(self.page):
            return await self._login_verified()
        return await self._login_form()

    async def _login_verified(self) -> dict:
        """Ok only after the delivery read says the session is in.

        The form is filled only when that read says out. After Ingresar the
        same read is polled once a second, for up to 15 seconds.
        """
        await self.page.goto(_COTO_PREFIX, wait_until="domcontentloaded")
        state = await api_session(self.page)
        if state == "in":
            return {"ok": True}
        if state != "out":
            return {"needs_human": True, "reason": "login_unverified"}
        submitted = await self._submit_login_form()
        if not submitted.get("submitted"):
            return {"needs_human": True, "reason": "login_unverified"}
        for _ in range(15):
            await self.page.wait_for_timeout(1000)
            if await api_session(self.page) == "in":
                return {"ok": True}
        # Still out. A reCAPTCHA may have cleared the form: put the values
        # back so the operator only solves the check and presses Ingresar.
        await fill_login_form(self.page, self._user, self._password, only_empty=True)
        if await classify_challenge(self.page) == "captcha" or await _recaptcha_visible(self.page):
            return {"needs_human": True, "reason": "login_captcha"}
        return {"needs_human": True, "reason": "login_unverified"}

    async def _login_form(self) -> dict:
        if await self._logged_in():
            return {"ok": True}
        submitted = await self._submit_login_form()
        if not submitted.get("submitted"):
            return submitted
        await self.page.wait_for_timeout(1500)
        if await self._otp():
            return {"needs_human": True}
        return {"ok": True}

    async def _submit_login_form(self) -> dict:
        await self.page.goto("https://www.coto.com.ar/ingresar", wait_until="domcontentloaded")
        user = self.page.get_by_label(_LOGIN_USER_LABEL)
        try:
            await user.first.wait_for(state="visible", timeout=LOGIN_FORM_MS)
        except Exception:
            pass
        if not await fill_login_form(self.page, self._user, self._password):
            return {"needs_human": True}
        button = self.page.get_by_role("button", name=re.compile(r"^Ingresar$", re.I))
        try:
            await button.first.wait_for(state="visible", timeout=5_000)
        except Exception:
            pass
        if await button.count() == 0:
            return {"needs_human": True}
        self._login_submits += 1
        await button.first.click()
        return {"submitted": True}

    async def delivery(self, address: dict) -> dict:
        """Set home or pickup from Coto's delivery JSON, then check it stuck.

        The address, the street and the branch list stay off the log. A branch
        name is returned only as a shopper option.
        """
        order = address if isinstance(address, dict) else {}
        fulfillment = order.get("fulfillment")
        self._fulfillment = fulfillment if fulfillment in ("home", "pickup") else "home"
        self._wanted_branch = (
            branch_id_of(order.get("pickup_branch")) if self._fulfillment == "pickup" else None
        )
        # Revision 2 reads the JSON API. A double that still overrides
        # `_branch_rows` and cannot take that call keeps its old answer.
        if not _page_speaks_api(self.page) and "_branch_rows" in vars(type(self)):
            return await self._deliver_from_rows(order)
        opened = await self._open_delivery_options(order)
        if opened.get("needs_human"):
            return opened
        if self._fulfillment == "pickup":
            return await self._deliver_pickup(order, opened["options"])
        return await self._deliver_home(order, opened["options"])

    async def _open_delivery_options(self, order: dict) -> dict:
        await self.page.goto(_OPTIONS_URL, wait_until="domcontentloaded")
        overlays = await self._clear_delivery_overlays(order)
        if overlays.get("needs_human"):
            return overlays
        # The body before the error filter. A logged-out envelope is not
        # an empty branch list, and it is not a missing API.
        raw = await _api_raw(self.page, "delivery_options")
        if is_logged_out(raw):
            return {"needs_human": True, "reason": "coto_logged_out"}
        if raw is None or _error_envelope(raw):
            return {"needs_human": True, "reason": "delivery_api_unavailable"}
        return {"options": parse_delivery_options(raw)}

    async def _deliver_pickup(self, order: dict, options: dict) -> dict:
        wanted = self._wanted_branch
        if not wanted:
            return await self._ask_branch(order)
        selected = selected_option(options)
        if (
            selected is not None
            and selected[0] == "pickup"
            and str(selected[1].get("branch_id")) == wanted
        ):
            return {"ok": True}
        saved = _pickup_saved(options, wanted)
        if saved is not None:
            name = str(saved.get("name") or "")
            if name:
                await self._wait_address_cards()
                # The location popover can cover the card. Coto also applies
                # Seleccionar a moment after the click, so one read is too soon.
                overlays = await self._clear_delivery_overlays(order)
                if overlays.get("needs_human"):
                    return overlays
                await self._click_address_card(lambda text, name=name: name in str(text))
            return await self._verify_until("pickup", wanted)
        return await self._add_pickup(order, wanted)

    async def _deliver_from_rows(self, order: dict) -> dict:
        try:
            rows = await self._branch_rows()
        except Exception:
            rows = []
        if not isinstance(rows, list):
            rows = []
        options = _branch_options(rows, str(order.get("city") or ""))
        if not options:
            return {"needs_human": True, "reason": "no_branches"}
        return {
            "needs_shopper": {
                "label": PICKUP_LABEL,
                "field_ref": "pickup_branch",
                "options": options,
            }
        }

    async def _ask_branch(self, order: dict) -> dict:
        branches = parse_branches(await api_get(self.page, "pickup_branches"))
        if not branches:
            return {"needs_human": True, "reason": "no_branches"}
        return {
            "needs_shopper": {
                "label": PICKUP_LABEL,
                "field_ref": "pickup_branch",
                "options": _branch_options(branches, str(order.get("city") or "")),
            }
        }

    async def _add_pickup(self, order: dict, branch_id: str) -> dict:
        await self.page.goto(_NEW_ADDRESS_URL, wait_until="domcontentloaded")
        # Coto's app draws the choices, then the address popover over them, a
        # moment after the document. Reading once here stopped a real order
        # with the button on screen (tote-hq/changuito-tasks#284).
        if not await self._wait_named("button", _PICKUP_BUTTON):
            return {"needs_human": True, "reason": "pickup_control_missing"}
        clicked = False
        cards = None
        # The popover can land after it was cleared and take the click.
        for _try in range(2):
            overlays = await self._clear_delivery_overlays(order)
            if overlays.get("needs_human"):
                return overlays
            if not await self._click_named(self.page, "button", _PICKUP_BUTTON):
                continue
            clicked = True
            cards = await self._wait_branch_cards()
            if cards is not None:
                break
        if not clicked:
            return {"needs_human": True, "reason": "pickup_control_missing"}
        if cards is None or not await self._click_branch_card(cards, branch_id):
            return {"needs_human": True, "reason": "no_branches"}
        await self._wait_named("button", _SAVE)
        if not await self._click_named(self.page, "button", _SAVE):
            return {"needs_human": True, "reason": "save_missing"}
        await self._wait_opciones_url()
        return await self._verify("pickup", branch_id)

    async def _deliver_home(self, order: dict, options: dict) -> dict:
        match = _matching_home(options, order)
        if match is None:
            return {"needs_human": True, "reason": "home_address_new"}
        if match.get("selected") is True:
            return {"ok": True}
        street = match.get("street")
        number = match.get("number")
        await self._wait_address_cards()
        overlays = await self._clear_delivery_overlays(order)
        if overlays.get("needs_human"):
            return overlays
        await self._click_address_card(
            lambda text, street=street, number=number: _text_has_address(text, street, number)
        )
        return await self._verify_until("home")

    async def _verify_until(self, kind: str, branch_id: str | None = None, timeout_s: int = 8) -> dict:
        """`_verify` about once a second until it passes or `timeout_s` reads are spent."""
        wait = getattr(self.page, "wait_for_timeout", None)
        result = {"needs_human": True, "reason": "delivery_unverified"}
        for attempt in range(max(1, int(timeout_s))):
            if attempt and callable(wait):
                await wait(1000)
            result = await self._verify(kind, branch_id)
            if result.get("ok") or result.get("reason") == "delivery_api_unavailable":
                return result
        return result

    async def _verify(self, kind: str, branch_id: str | None = None) -> dict:
        raw = await api_get(self.page, "delivery_options")
        if raw is None:
            return {"needs_human": True, "reason": "delivery_api_unavailable"}
        selected = selected_option(parse_delivery_options(raw))
        if selected is None or selected[0] != kind:
            return {"needs_human": True, "reason": "delivery_unverified"}
        if kind == "pickup" and str(selected[1].get("branch_id")) != str(branch_id):
            return {"needs_human": True, "reason": "delivery_unverified"}
        return {"ok": True}

    async def _click_address_card(self, matches) -> bool:
        try:
            cards = self.page.locator("address-card")
            count = await cards.count()
        except Exception:
            return False
        for index in range(count):
            card = cards.nth(index)
            try:
                text = await card.inner_text()
            except Exception:
                continue
            if not matches(text or ""):
                continue
            return await self._click_named(card, "button", _SELECT)
        return False

    async def _wait_branch_cards(self):
        try:
            cards = self.page.locator("sucursal-card")
        except Exception:
            return None
        first = getattr(cards, "first", None)
        wait = getattr(first, "wait_for", None) if first is not None else None
        if callable(wait):
            try:
                await wait(state="visible", timeout=10_000)
            except Exception:
                return None
        else:
            try:
                if await cards.count() == 0:
                    return None
            except Exception:
                return None
        return cards

    async def _click_branch_card(self, cards, branch_id: str) -> bool:
        suffix = f"({branch_id})"
        try:
            count = await cards.count()
        except Exception:
            return False
        for index in range(count):
            card = cards.nth(index)
            try:
                paragraph = card.locator("p")
                first = getattr(paragraph, "first", paragraph)
                text = str(await first.inner_text() or "").strip()
            except Exception:
                continue
            if not text.endswith(suffix):
                continue
            try:
                target = card.locator("div.card-notifation")
                if await target.count() == 0:
                    return False
                click = getattr(target, "first", target)
                await click.click()
                return True
            except Exception:
                return False
        return False

    async def _click_named(self, scope, role: str, pattern) -> bool:
        try:
            found = scope.get_by_role(role, name=pattern)
            if await found.count() == 0:
                return False
            target = found.first if hasattr(found, "first") else found
            await target.click()
            return True
        except Exception:
            return False

    async def _wait_named(self, role: str, pattern) -> bool:
        """True once the named control is visible. False after `_CONTROL_WAIT_MS`."""
        try:
            return await self._wait_shown(self.page.get_by_role(role, name=pattern))
        except Exception:
            return False

    async def _wait_address_cards(self) -> bool:
        """The saved addresses are drawn after the document, like the rest of the page."""
        try:
            return await self._wait_shown(self.page.locator("address-card"))
        except Exception:
            return False

    async def _wait_shown(self, found) -> bool:
        target = getattr(found, "first", found)
        wait = getattr(target, "wait_for", None)
        if not callable(wait):
            return await found.count() > 0
        await wait(state="visible", timeout=_CONTROL_WAIT_MS)
        return True

    async def _wait_opciones_url(self) -> None:
        waiter = getattr(self.page, "wait_for_url", None)
        if not callable(waiter):
            return
        try:
            await waiter(re.compile(r"/micuenta/opciones-entrega"), timeout=10_000)
        except Exception:
            return

    async def _clear_delivery_overlays(self, address: dict) -> dict:
        page = self.page
        if not callable(getattr(page, "get_by_role", None)) or not callable(getattr(page, "locator", None)):
            return {"cleared": []}
        return await clear_overlays(page, address)

    async def apply_answer(self, field_ref: str, value: str) -> dict:
        # The shopper's branch is applied by the next delivery() call, which
        # reads the id from the order. A click here only helps when that
        # name is already on screen.
        if field_ref == "pickup_branch":
            self._wanted_branch = branch_id_of(value)
            try:
                choice = self.page.get_by_text(value, exact=True)
                if await choice.count():
                    target = choice.first if hasattr(choice, "first") else choice
                    await target.click()
            except Exception:
                pass
            return {"ok": True}
        box = self.page.get_by_label(re.compile(re.escape(field_ref), re.I))
        if await box.count() == 0:
            choice = self.page.get_by_text(value, exact=True)
            if await choice.count() == 0:
                return {"fail": "needs_shopper_timeout"}
            await choice.first.click()
            return {"ok": True}
        await box.first.fill(value)
        return {"ok": True}

    def _jev(self):
        if not os.environ.get("TYPESAFE_API_KEY"):
            return None
        try:
            from typesafe_sdk import AsyncTypeSafeClient
        except Exception:
            return None
        client = AsyncTypeSafeClient()

        class Pinned:
            async def system_one(self, *, model, screen):
                return await client.system_one(state=screen, questions=[], model=model)

        return Pinned()

    async def empty_cart(self) -> dict:
        return await _empty_operator_cart(self.page)

    def _note_line(self, line: str, item, outcome: str, reason=None) -> None:
        """line_result for the timeline (#278). Observes only; never raises."""
        hook = getattr(self, "on_line", None)
        if hook is None:
            return
        try:
            sku = item.get("sku") or item.get("skuId") if isinstance(item, dict) else None
            hook(line=line or None, sku=sku if isinstance(sku, str) else None, outcome=outcome, reason=reason)
        except Exception:
            return

    async def shop(self, items: list) -> dict:
        result = await self._shop(items)
        if isinstance(result, dict) and not result.get("ok"):
            line = getattr(self, "_failed_line", "")
            item = getattr(self, "_failed_item", None)
            if result.get("needs_human"):
                self._note_line(line, item, "needs_human", result.get("reason"))
            elif result.get("fail"):
                self._note_line(line, item, "rejected", str(result.get("fail")))
        return result

    async def _shop(self, items: list) -> dict:
        for item in items:
            if not isinstance(item, dict):
                return {"fail": "sku_rejected"}
            name = item.get("name")
            line = name.strip() if isinstance(name, str) else ""
            key = _norm_name(line) if line else ""
            if key and key in self._added:
                continue
            self._failed_line, self._failed_item = line, item
            target = _product_target(item)
            if target is None:
                return _sku_rejected(line)
            if not await page_call(self.page.goto(target, wait_until="domcontentloaded")):
                self._pending_line = line
                return page_timeout()
            # The location popover covers Agregar as it covers the delivery cards.
            await self._clear_delivery_overlays({})
            if _is_name_search(target):
                if not await open_result(self.page, line):
                    # No row for this name is not a rejection.
                    # The product page is what can be missing an add control.
                    self._pending_line = line
                    return {"needs_human": True}
            add = await self._detail_add(line)
            if add == "no_add":
                # The ordered product's page, with no Agregar: not sold here now.
                return _sku_rejected(line)
            if add is None and line and not _is_name_search(target):
                # A catalog URL can land on the home page. Look the name up once.
                fallback = search_url(line)
                if fallback:
                    if not await page_call(self.page.goto(fallback, wait_until="domcontentloaded")):
                        self._pending_line = line
                        return page_timeout()
                    await self._clear_delivery_overlays({})
                    if await open_result(self.page, line):
                        add = await self._detail_add(line)
                        if add == "no_add":
                            return _sku_rejected(line)
            if add is None:
                # Never a page-wide Agregar: on the home page that is a carousel card.
                self._pending_line = line
                return {"needs_human": True, "reason": "product_page_missing"}
            if not await page_call(add.click()):
                # The add may or may not have landed: a person checks the cart.
                self._pending_line = line
                return page_timeout()
            confirmed = await line_added(self.page, line)
            if confirmed is None:
                return {"needs_human": True, "reason": "cart_api_unavailable"}
            if confirmed is False:
                self._pending_line = line
                return {"needs_human": True, "reason": "line_unverified"}
            if key:
                self._added.add(key)
            self._note_line(line, item, "added")
        return {"ok": True}

    async def _detail_add(self, line: str):
        """The ordered product's own Agregar, "no_add", or None.

        None: no product page, or the page is another product's.
        "no_add": the ordered product's page, with no Agregar on it.

        `app-product-detail` also holds the related-products carousel, and
        each card there has an Agregar. Only the button in the product's
        `article` counts, and only when the page's h1 is the ordered name.
        """
        detail = self.page.locator(_DETAIL).first
        try:
            await detail.wait_for(state="visible", timeout=_ADD_WAIT_MS)
        except Exception:
            return None
        try:
            title = await detail.locator("h1").first.inner_text()
        except Exception:
            return None
        if not line or _norm_name(str(title or "")) != _norm_name(line):
            return None
        add = detail.locator(_MAIN_ADD).get_by_role("button", name=_ADD_BUTTON).first
        try:
            await add.wait_for(state="visible", timeout=_ADD_WAIT_MS)
        except Exception:
            return "no_add"
        return add

    async def checkout(self) -> dict:
        resume = getattr(self, "_caja_stop", None) is not None
        if not resume:
            # A takeover cancels the walk. The rerun then goes on from the
            # step the person left, and the poll leaves the page alone.
            self._caja_stop = "running"
        result = await advance_to_cvv(self.page, self._fulfillment, resume=resume)
        if result.get("ok"):
            self._caja_stop = None
            return {"ok": True}
        self._caja_stop = result.get("reason") or "unknown"
        return result

    async def prepare_payment(self) -> dict:
        """Select the saved card and the store checkbox. This does not press Pay."""
        if await self._cvv_visible():
            return {"needs_human": True}
        card = re.compile(r"tarjeta|visa|master|d[eé]bito|cr[eé]dito", re.I)
        try:
            saved = self.page.get_by_role("radio", name=card)
            if await saved.count() == 0:
                saved = self.page.get_by_role("option", name=card)
            found = await saved.count()
        except AssertionError:
            raise
        except Exception:
            return page_timeout()
        if found == 0:
            return {"needs_human": True}
        if not await page_call(saved.first.click()):
            return page_timeout()
        if await self._cvv_visible():
            return {"needs_human": True}
        try:
            from checkout import complete_store_recaptcha
            outcome = await complete_store_recaptcha(self.page)
        except Exception:
            outcome = "challenge"
        _note_recaptcha(self.page, outcome)
        # A challenge is a person solving the store's own widget. Do not press Pay again (R2).
        if outcome == "challenge":
            return {"needs_human": True}
        return {"ok": True}

    async def read_totals(self) -> dict | None:
        return parse_pay_totals(await self._page_text())

    async def press_pay(self) -> dict:
        pay = self.page.get_by_role("button", name=_PAY_BUTTON)
        if await pay.count() == 0:
            return {"needs_human": True}
        await pay.first.click()
        await self.page.wait_for_timeout(1500)
        placed = await self._order_id()
        charged = parse_pay_totals(await self._page_text())
        if placed:
            out = {"placed": placed}
            if charged is not None:
                out["charged_total_centavos"] = charged["total_centavos"]
            return out
        if await self._declined():
            return {"declined": True}
        return {"needs_human": True}

    async def read_orders(self) -> dict:
        """One look at Mis pedidos after a press whose outcome is unknown."""
        try:
            await self._open_orders()
        except Exception:
            return {}
        placed = await self._order_id()
        if not placed:
            return {}
        return {"store_order_id": placed}

    async def cart_lines(self) -> int | None:
        """Lines in the Coto cart. 0 with no session: nobody can buy. None when it cannot be read."""
        data = await api_get(self.page, "cart")
        if data is not None:
            return parse_cart(data)["count"]
        return 0 if await api_session(self.page) == "out" else None

    async def find_order(self, number: str) -> bool | None:
        """Is this order number on the page in front, or in Mis pedidos? None when that list did not open."""
        from manual_finish import number_in

        if number_in(await self._page_text(), number):
            return True
        before = self.page.url
        await self._open_orders()
        if self.page.url == before:
            # /caja has no link to the list. The store's home has it.
            if not await page_call(self.page.goto(_COTO_PREFIX, wait_until="domcontentloaded")):
                return None
            home = self.page.url
            for _ in range(_ORDERS_TRIES):
                await self.page.wait_for_timeout(1000)
                await self._open_orders()
                if self.page.url != home:
                    break
            else:
                return None
        for _ in range(_ORDERS_TRIES):
            if number_in(await self._page_text(), number):
                return True
            await self.page.wait_for_timeout(1000)
        return False

    async def _open_orders(self) -> None:
        try:
            rows = await self.page.evaluate(
                """() => [...document.querySelectorAll('a[href]')].map((a) => ({
                  name: (a.innerText || a.textContent || '').trim(),
                  href: a.getAttribute('href') || ''
                }))"""
            )
        except Exception:
            return
        if not isinstance(rows, list):
            return
        for row in rows:
            if not isinstance(row, dict):
                continue
            label = row.get("name")
            href = row.get("href")
            if not isinstance(label, str) or not isinstance(href, str) or not href.strip():
                continue
            if _norm_name(label) != "mis pedidos":
                continue
            absolute = urljoin(_COTO_PREFIX, href.strip())
            if not absolute.startswith(_COTO_PREFIX):
                continue
            await self.page.goto(absolute, wait_until="domcontentloaded")
            return

    async def payment(self) -> dict:
        prepared = await self.prepare_payment()
        if prepared.get("needs_human") or prepared.get("fail") or prepared.get("declined"):
            return prepared
        return await self.press_pay()

    async def _cvv_visible(self) -> bool:
        field = self.page.get_by_label(re.compile(r"CVV|c[oó]digo de seguridad|security code", re.I))
        try:
            return await field.count() > 0 and await field.first.is_visible()
        except Exception:
            return False

    async def code_on_screen(self) -> bool:
        return await self._cvv_visible()

    async def poll(self, where: str | None = None) -> dict:
        # A card challenge is sealed: the wait must not read the page (R3).
        if getattr(self, "_card_sealed", False):
            return {"waiting": True}
        # Delivery stays open until the pickup or address screen is actually done.
        # Payment signals (an order id, a decline, a one-time code) must not clear it.
        if where == "delivery":
            if await self._delivery_done():
                return {"cleared": True}
            return {"waiting": True}
        if where == "shop":
            if await self._shop_cleared():
                return {"cleared": True}
            return {"waiting": True}
        # Cleared reruns checkout, which reloads /caja/. Only do that once the
        # date and slot are on screen, or the page reloads every poll.
        # Shopping on top of leftover lines would pay for them. Only an API
        # read of zero lines moves on; a failed read keeps waiting.
        if where == "empty_cart":
            return {"cleared": True} if await cart_is_empty(self.page) is True else {"waiting": True}
        if where == "checkout":
            if getattr(self, "_caja_stop", None) in (None, "caja_slot_missing"):
                return {"cleared": True} if await caja_slot_ready(self.page) else {"waiting": True}
            # Any other stop is a person working the steps. Rerunning would
            # reload /caja under them; wait until they reach the code.
            return {"cleared": True} if await self._cvv_visible() else {"waiting": True}
        # No OTP and no captcha is not a solved login. Cleared only when the
        # delivery read says the session is in. Unknown stays waiting.
        # A reCAPTCHA that clears the form gets the values back within one
        # poll. Ingresar is never pressed here: that stays the operator's.
        if where == "login":
            if await api_session(self.page) == "in":
                return {"cleared": True}
            await fill_login_form(self.page, self._user, self._password, only_empty=True)
            return {"waiting": True}
        placed = await self._order_id()
        if placed:
            return {"placed": placed}
        if await self._declined():
            return {"declined": True}
        kind = await classify_challenge(self.page)
        if kind != "unknown":
            return {"waiting": True}
        # An unclassified pay page is the stop, not a signal to continue.
        if where == "payment":
            return {"waiting": True}
        if await self._otp() or await self._challenge():
            return {"waiting": True}
        return {"cleared": True}

    async def classify(self) -> str:
        return await classify_challenge(self.page)

    async def _page_text(self) -> str:
        if getattr(self, "_card_sealed", False):
            return ""
        try:
            return await self.page.locator("body").inner_text()
        except Exception:
            return ""

    async def observe_bank(self) -> dict:
        """One look at a 3DS page. No click and no second read of the text."""
        if getattr(self, "_card_sealed", False):
            return {"waiting": True}
        text = await self._page_text()
        match = re.search(r"(?:pedido|orden)\s*(?:n[°ºo]\.?)?\s*(\d{5,})", text, re.I)
        if match:
            return {"placed": match.group(1)}
        low = text.lower()
        if "rechazad" in low or "no se pudo cobrar" in low:
            return {"declined": True}
        if not await _has_text_input(self.page) and _BANK_PUSH.search(text):
            return {"waiting": True}
        return {"left": True}

    async def _shop_cleared(self) -> bool:
        pending = self._pending_line
        if not isinstance(pending, str) or not pending.strip():
            return False
        # The cart API is the check. Page text can name a product that was not added.
        if await line_added(self.page, pending, wait_ms=0) is not True:
            return False
        self._added.add(_norm_name(pending))
        self._pending_line = None
        return True

    async def _delivery_done(self) -> bool:
        """True when the API's selected option is the one this order asked for.

        Pickup with a known branch id matches that id. Pickup with no id yet
        matches any selected pickup. Home matches a selected home option.
        A page that cannot take the API call keeps the older signal: a
        one-argument evaluate that returns True, or a home page that has
        left agregar-domicilio.
        """
        if not _page_speaks_api(self.page):
            return await self._legacy_delivery_done()
        raw = await api_get(self.page, "delivery_options")
        if raw is None:
            return False
        selected = selected_option(parse_delivery_options(raw))
        if selected is None:
            return False
        kind, entry = selected
        if self._fulfillment == "pickup":
            if kind != "pickup":
                return False
            wanted = self._wanted_branch
            if wanted:
                return str(entry.get("branch_id")) == str(wanted)
            return True
        return kind == "home"

    async def _legacy_delivery_done(self) -> bool:
        chosen = await self._legacy_branch_signal()
        if chosen:
            self._legacy_seen = True
        if self._fulfillment == "pickup":
            if chosen:
                return True
            return self._legacy_seen and self._left_agregar_page()
        if self._left_agregar_page():
            return True
        return chosen

    async def _legacy_branch_signal(self) -> bool:
        evaluate = getattr(self.page, "evaluate", None)
        if not callable(evaluate):
            return False
        try:
            raw = await evaluate("done")
        except Exception:
            return False
        return raw is True

    def _left_agregar_page(self) -> bool:
        try:
            url = self.page.url
        except Exception:
            return False
        if not isinstance(url, str) or not url.startswith("http"):
            return False
        return "agregar-domicilio" not in url

    async def _order_id(self) -> str | None:
        text = await self._page_text()
        match = re.search(r"(?:pedido|orden)\s*(?:n[°ºo]\.?)?\s*(\d{5,})", text, re.I)
        return match.group(1) if match else None

    async def _otp(self) -> bool:
        # Narrowed so "código de seguridad" stays a card field (R3).
        return await _locator_visible(self.page.get_by_label(_OTP_LABEL))

    async def _challenge(self) -> bool:
        try:
            from checkout import _image_challenge
            return await _image_challenge(self.page)
        except Exception:
            return False

    async def _declined(self) -> bool:
        text = (await self._page_text()).lower()
        return "rechazad" in text or "no se pudo cobrar" in text


# A page stuck at the end of a job must not hold the account lock.
_LAST_SESSION_TIMEOUT_S = 5.0


def _safe_account(job) -> str:
    text = str((job or {}).get("account_id") or "").strip().lower()
    if _ACCOUNT_ID.fullmatch(text) is None:
        return ""
    return text


async def _note_last_session(context, profile: str) -> None:
    """One session read as the job ends, for the console. Never changes the job's result."""
    try:
        page = context.pages[0] if context.pages else None
        if page is None or not _page_speaks_api(page):
            return
        session = await asyncio.wait_for(
            api_session(page, log=lambda _line: None), _LAST_SESSION_TIMEOUT_S
        )
        save_last_session(profile, session, int(time.time() * 1000))
    except Exception:
        pass


async def run_live(job, *, user: str, password: str, token: str, origin: str) -> dict:
    from coto_real import _fail

    wrapper = os.environ.get("MANUAL_CHROMIUM_WRAPPER") or ""
    if not wrapper or not os.path.isfile(wrapper):
        return _fail("login", "ops_unavailable", [])

    account = _safe_account(job)
    profile = coto_profile_dir(account, os.environ) if account else None
    async with _account_lock(account or "-"):
        from playwright.async_api import async_playwright

        async with async_playwright() as playwright:
            binary = os.environ.get("MANUAL_CHROMIUM_BINARY") or playwright.chromium.executable_path
            launched = {
                "executable_path": wrapper,
                "headless": False,
                "env": _chromium_env(binary),
            }
            # A profile keeps session cookies that Chromium would drop on close.
            # Restore them before any navigation. Save them again before close
            # so a login done in this job is there for the next one.
            context = None
            restored = 0
            if profile:
                try:
                    state = clear_stale_profile_lock(profile)
                except OSError:
                    state = "error"
                print(f"coto-profile lock={state} account={account}", flush=True)
                context = await playwright.chromium.launch_persistent_context(profile, **launched)
                close = context.close
                guarded = await guard_password_fields(context)
                print(f"coto-guard password={'on' if guarded else 'off'} account={account}", flush=True)
            else:
                browser = await playwright.chromium.launch(**launched)
                close = browser.close
            try:
                if context is not None:
                    restored = await restore_session_cookies(
                        context, profile, int(time.time() * 1000)
                    )
                    page = context.pages[0] if context.pages else await context.new_page()
                else:
                    page = await browser.new_page()
                driver = LiveCotoDriver(page, user, password)
                # The account id is the path segment. The user, the password,
                # the cookies and the directory listing are not logged.
                # `restored` is a count. Once the page can answer the delivery
                # read, the line is that answer, taken after the store opens.
                # A double from before that read keeps the header word.
                who = account or "unknown"
                if _page_speaks_api(page):
                    await page.goto(_COTO_PREFIX, wait_until="domcontentloaded")
                    session = await api_session(page)
                else:
                    reused = await driver._logged_in()
                    session = "reused" if reused else "fresh"
                print(
                    f"coto-pay session={session} account={who} restored={restored}",
                    flush=True,
                )
                return await run_coto_real(
                    job,
                    driver,
                    now_ms=lambda: int(time.time() * 1000),
                    sleep=asyncio.sleep,
                    log=lambda line: print(line, flush=True),
                    token=token,
                    origin=origin,
                )
            finally:
                if context is not None:
                    await save_session_cookies(context, profile, int(time.time() * 1000))
                    await _note_last_session(context, profile)
                await close()
