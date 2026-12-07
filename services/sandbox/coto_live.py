"""Playwright driver for one live Coto order.

Constructed only when COTO_REAL_LIVE=1. A missing control becomes needs_human.
Nothing here logs the ops password, the street, or the card.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
import unicodedata
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import quote, urljoin

from coto_fields import pickup_branches, plan_delivery
from coto_overlays import clear_overlays
from coto_real import run_coto_real

_COTO_PREFIX = "https://www.coto.com.ar/"
_ADD_WAIT_MS = 10_000
LOGIN_FORM_MS = 15_000
# Exact cart labels only. A word boundary after Agregar also matches
# "Agregar a favoritos" and "Agregar a mi lista".
_ADD_BUTTON = re.compile(r"^\s*Agregar(?: al carrito)?\s*$", re.I)
_UNIT_GAP = re.compile(r"(\d)\s+([a-z]+)\b")
_ARS = re.compile(r"(\d{1,3}(?:\.\d{3})+,\d{2}|\d+,\d{2})")
_PAY_BUTTON = re.compile(r"^(Pagar|Confirmar compra)$", re.I)
# "Retiro en tienda" is the app's own copy. The shorter words stay so a
# control that only says "Retiro" or "Sucursal" still matches.
_PICKUP_CONTROL = re.compile(
    r"retiro en tienda|retirar en tienda|retiro|retirar|sucursal",
    re.I,
)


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
    return url.startswith(_COTO_PREFIX) and "/search?" in url and "Ntt=" in url


def _product_target(item: dict) -> str | None:
    """Catalog page when it is on the Coto storefront. Otherwise a name search.

    A slug is never built from the sku. An off-domain url is not opened.
    """
    url = item.get("url")
    if isinstance(url, str) and url.strip().startswith(_COTO_PREFIX):
        return url.strip()
    name = item.get("name")
    if isinstance(name, str) and name.strip():
        return "https://www.coto.com.ar/search?Ntt=" + quote(name.strip(), safe="")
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
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return str(path)


def _account_lock(account_id: str) -> asyncio.Lock:
    return _PROFILE_LOCKS.setdefault(account_id, asyncio.Lock())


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


class LiveCotoDriver:
    def __init__(self, page, user: str, password: str):
        self.page = page
        self._user = user
        self._password = password
        self._fulfillment = "home"
        self._branch_seen = False
        self._added: set[str] = set()
        self._pending_line: str | None = None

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
        if await self._logged_in():
            return {"ok": True}
        await self.page.goto("https://www.coto.com.ar/ingresar", wait_until="domcontentloaded")
        user = self.page.get_by_label(re.compile(r"Documento|E-mail|Usuario", re.I))
        password = self.page.get_by_label(re.compile(r"Contraseña", re.I))
        try:
            await user.first.wait_for(state="visible", timeout=LOGIN_FORM_MS)
        except Exception:
            pass
        if await user.count() == 0 or await password.count() == 0:
            return {"needs_human": True}
        await user.first.fill(self._user)
        await password.first.fill(self._password)
        button = self.page.get_by_role("button", name=re.compile(r"^Ingresar$", re.I))
        try:
            await button.first.wait_for(state="visible", timeout=5_000)
        except Exception:
            pass
        if await button.count() == 0:
            return {"needs_human": True}
        await button.first.click()
        await self.page.wait_for_timeout(1500)
        if await self._otp():
            return {"needs_human": True}
        return {"ok": True}

    async def delivery(self, address: dict) -> dict:
        fulfillment = address.get("fulfillment")
        self._fulfillment = fulfillment if fulfillment in ("home", "pickup") else "home"
        await self.page.goto("https://www.coto.com.ar/agregar-domicilio", wait_until="domcontentloaded")
        overlays = await self._clear_delivery_overlays(address)
        if overlays.get("needs_human"):
            return overlays
        if self._fulfillment == "pickup":
            found = await self._choose_pickup_control()
            # False means the page was asked and nothing matched. None means
            # the page cannot answer, and the branch list is still read.
            if found is False:
                return {"needs_human": True, "reason": "pickup_control_missing"}
            screen = await self._pickup_screen(choose=found is not True)
            if not screen.get("branches"):
                return {"needs_human": True, "reason": "no_branches"}
        else:
            screen = await self._delivery_screen()
        plan = plan_delivery(screen, address)
        if plan.get("needs_shopper") or plan.get("needs_human") or plan.get("fail"):
            return plan
        if plan.get("choose_new_address"):
            fresh = self.page.get_by_role("button", name=re.compile(r"nueva direcci[oó]n|agregar direcci[oó]n", re.I))
            if await fresh.count():
                await fresh.first.click()
        for fill in plan.get("fills") or []:
            if fill.get("field") in ("meat", "pickup_branch"):
                choice = self.page.get_by_text(fill["value"], exact=True)
                if await choice.count() == 0:
                    return {"needs_shopper": {"label": str(fill["value"]), "field_ref": fill["field"], "options": None}}
                await choice.first.click()
                if fill.get("field") == "pickup_branch":
                    self._branch_seen = True
                continue
            box = self.page.get_by_label(re.compile(re.escape(str(fill["field"])), re.I))
            if await box.count() == 0:
                return {"needs_shopper": {"label": str(fill["field"]), "field_ref": fill["field"], "options": None}}
            await box.first.fill(str(fill["value"]))
        save = self.page.get_by_role("button", name=re.compile(r"^Guardar$", re.I))
        if await save.count() == 0:
            return {"needs_human": True, "reason": "save_missing"}
        await save.first.click()
        if await self._confirm_saved(address):
            return {"ok": True}
        return {"needs_human": True, "reason": "delivery_unverified"}

    async def _clear_delivery_overlays(self, address: dict) -> dict:
        page = self.page
        if not callable(getattr(page, "get_by_role", None)) or not callable(getattr(page, "locator", None)):
            return {"cleared": []}
        return await clear_overlays(page, address)

    async def _pause(self, ms: int) -> None:
        wait = getattr(self.page, "wait_for_timeout", None)
        if callable(wait):
            await wait(ms)
            return
        await asyncio.sleep(ms / 1000)

    async def _confirm_saved(self, address: dict) -> bool:
        """True only after Guardar actually stuck.

        Poll for 5s, every 500ms. Pickup needs a chosen branch. Home needs
        to have left agregar-domicilio. Then one more overlay clear and one
        last look.
        """
        for step in range(11):
            if await self._delivery_done():
                return True
            if step == 10:
                break
            await self._pause(500)
        await self._clear_delivery_overlays(address)
        return await self._delivery_done()

    async def apply_answer(self, field_ref: str, value: str) -> dict:
        box = self.page.get_by_label(re.compile(re.escape(field_ref), re.I))
        if await box.count() == 0:
            choice = self.page.get_by_text(value, exact=True)
            if await choice.count() == 0:
                return {"fail": "needs_shopper_timeout"}
            await choice.first.click()
            if field_ref == "pickup_branch":
                self._branch_seen = True
            return {"ok": True}
        await box.first.fill(value)
        return {"ok": True}

    async def _pickup_screen(self, *, choose: bool = True) -> dict:
        # A page that cannot name controls still yields its rows. A page
        # that can, and has no pickup control, never reaches this read.
        if choose:
            try:
                await self._choose_pickup_control()
            except Exception:
                pass
        try:
            rows = await self._branch_rows()
        except Exception:
            return {"kind": "pickup", "branches": []}
        return {"kind": "pickup", "branches": pickup_branches(rows)}

    async def _choose_pickup_control(self) -> bool | None:
        """Click Retiro / Retiro en tienda. False when none of the roles match.

        None when this page cannot answer a role query. The branch list is
        still read in that case.
        """
        page = self.page
        if not callable(getattr(page, "get_by_role", None)):
            return None
        for role in ("radio", "button", "tab"):
            try:
                control = page.get_by_role(role, name=_PICKUP_CONTROL)
                matched = await control.count()
            except Exception:
                return None
            if matched:
                await control.first.click()
                await self._pause(400)
                return True
        return False

    async def _branch_rows(self) -> list:
        """Plain rows from the pickup radios. Overridable without a browser.

        The label is the wrapping <label> text, never the input name: radios
        that share a name would otherwise collapse into one option. Radios
        that share a name with a fulfillment toggle never reach Python.
        """
        raw = await self.page.evaluate(
            """() => {
              const mode = /^(retiro|retirar)( en sucursal| por sucursal)?$|^(env[ií]o|entrega)( a domicilio)?$|^domicilio$/;
              const linesOf = (el) => {
                const wrap = el.closest('label');
                const text = wrap ? (wrap.innerText || '') : '';
                return text.split(/\\n/).map((line) => line.trim()).filter(Boolean);
              };
              const radios = [...document.querySelectorAll('input[type="radio"], [role="radio"]')];
              const toggleNames = new Set();
              for (const el of radios) {
                const lines = linesOf(el);
                if (!lines.length || !mode.test(lines[0].toLowerCase())) continue;
                const group = el.getAttribute('name');
                if (group) toggleNames.add(group);
              }
              const rows = [];
              for (const el of radios) {
                const group = el.getAttribute('name');
                if (group && toggleNames.has(group)) continue;
                const lines = linesOf(el);
                if (!lines.length) continue;
                rows.push({ name: lines[0], address: lines.slice(1).join(' ') });
              }
              return rows;
            }"""
        )
        return raw if isinstance(raw, list) else []

    async def _delivery_screen(self) -> dict:
        try:
            meat = self.page.get_by_text("Quiero recibir un producto similar", exact=True)
            if await meat.count():
                return {"kind": "meat", "meat_options": ["Quiero recibir un producto similar"]}
            fresh = self.page.get_by_role("button", name=re.compile(r"nueva direcci[oó]n|agregar direcci[oó]n", re.I))
            if await fresh.count():
                return {"kind": "new_address", "new_address": True, "fields": {}}
        except Exception:
            return {"kind": "unknown"}
        return {"kind": "unknown"}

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
        await self.page.goto("https://www.coto.com.ar/carrito", wait_until="domcontentloaded")
        return {"ok": True}

    async def shop(self, items: list) -> dict:
        for item in items:
            if not isinstance(item, dict):
                return {"fail": "sku_rejected"}
            name = item.get("name")
            line = name.strip() if isinstance(name, str) else ""
            key = _norm_name(line) if line else ""
            if key and key in self._added:
                continue
            target = _product_target(item)
            if target is None:
                return _sku_rejected(line)
            await self.page.goto(target, wait_until="domcontentloaded")
            if _is_name_search(target):
                if not await self._open_named_result(line):
                    # A search page with no row for this name is not a rejection.
                    # The product page is what can be missing an add control.
                    self._pending_line = line
                    return {"needs_human": True}
            add = self.page.get_by_role("button", name=_ADD_BUTTON)
            try:
                await add.first.wait_for(state="visible", timeout=_ADD_WAIT_MS)
            except Exception:
                return _sku_rejected(line)
            await add.first.click()
            if key:
                self._added.add(key)
        return {"ok": True}

    async def _open_named_result(self, line: str) -> bool:
        """Open the result whose visible name is this line. Never a different product."""
        wanted = _norm_name(line)
        if not wanted:
            return False
        try:
            rows = await self.page.evaluate(
                """() => [...document.querySelectorAll('a[href]')].map((a) => ({
                  name: (a.innerText || a.textContent || '').trim(),
                  href: a.getAttribute('href') || ''
                }))"""
            )
        except Exception:
            return False
        if not isinstance(rows, list):
            return False
        for row in rows:
            if not isinstance(row, dict):
                continue
            label = row.get("name")
            href = row.get("href")
            if not isinstance(label, str) or not isinstance(href, str) or not href.strip():
                continue
            if _norm_name(label) != wanted:
                continue
            absolute = urljoin(_COTO_PREFIX, href.strip())
            if not absolute.startswith(_COTO_PREFIX):
                continue
            await self.page.goto(absolute, wait_until="domcontentloaded")
            return True
        return False

    async def checkout(self) -> dict:
        await self.page.goto("https://www.coto.com.ar/caja", wait_until="domcontentloaded")
        return {"ok": True}

    async def prepare_payment(self) -> dict:
        """Select the saved card and the store checkbox. This does not press Pay."""
        if await self._cvv_visible():
            return {"needs_human": True}
        saved = self.page.get_by_role("radio", name=re.compile(r"tarjeta|visa|master|d[eé]bito|cr[eé]dito", re.I))
        if await saved.count() == 0:
            saved = self.page.get_by_role("option", name=re.compile(r"tarjeta|visa|master|d[eé]bito|cr[eé]dito", re.I))
        if await saved.count() == 0:
            return {"needs_human": True}
        await saved.first.click()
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

    def _left_delivery_page(self) -> bool:
        try:
            url = self.page.url
        except Exception:
            return False
        if not isinstance(url, str) or not url.startswith("http"):
            return False
        return "agregar-domicilio" not in url

    async def _branch_chosen(self) -> bool:
        try:
            raw = await self.page.evaluate(
                """() => {
                  const mode = /^(retiro|retirar)( en sucursal| por sucursal)?$|^(env[ií]o|entrega)( a domicilio)?$|^domicilio$/;
                  const linesOf = (el) => {
                    const wrap = el.closest('label');
                    const text = wrap ? (wrap.innerText || '') : '';
                    return text.split(/\\n/).map((line) => line.trim()).filter(Boolean);
                  };
                  const radios = [...document.querySelectorAll('input[type="radio"], [role="radio"]')];
                  const toggleNames = new Set();
                  for (const el of radios) {
                    const lines = linesOf(el);
                    if (!lines.length || !mode.test(lines[0].toLowerCase())) continue;
                    const group = el.getAttribute('name');
                    if (group) toggleNames.add(group);
                  }
                  for (const el of radios) {
                    const group = el.getAttribute('name');
                    if (group && toggleNames.has(group)) continue;
                    const checked = el.checked === true || el.getAttribute('aria-checked') === 'true';
                    if (!checked) continue;
                    const lines = linesOf(el);
                    if (!lines.length || mode.test(lines[0].toLowerCase())) continue;
                    return true;
                  }
                  return false;
                }"""
            )
        except Exception:
            return False
        return raw is True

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

    def _on_cart(self) -> bool:
        try:
            url = self.page.url
        except Exception:
            return False
        return isinstance(url, str) and "/carrito" in url

    async def _shop_cleared(self) -> bool:
        pending = self._pending_line
        if not isinstance(pending, str) or not pending.strip():
            return False
        if not self._on_cart():
            return False
        if _norm_name(pending) not in _norm_name(await self._page_text()):
            return False
        self._added.add(_norm_name(pending))
        self._pending_line = None
        return True

    async def _delivery_done(self) -> bool:
        # Pickup stays open until a branch was actually chosen. Leaving
        # agregar-domicilio with nothing checked used to look like success
        # and the line was then refunded.
        chosen = await self._branch_chosen()
        if chosen:
            self._branch_seen = True
        if self._fulfillment == "pickup":
            if chosen:
                return True
            return self._branch_seen and self._left_delivery_page()
        if self._left_delivery_page():
            return True
        return chosen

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


def _safe_account(job) -> str:
    text = str((job or {}).get("account_id") or "").strip().lower()
    if _ACCOUNT_ID.fullmatch(text) is None:
        return ""
    return text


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
            if profile:
                context = await playwright.chromium.launch_persistent_context(profile, **launched)
                page = context.pages[0] if context.pages else await context.new_page()
                close = context.close
            else:
                browser = await playwright.chromium.launch(**launched)
                page = await browser.new_page()
                close = browser.close
            try:
                driver = LiveCotoDriver(page, user, password)
                reused = await driver._logged_in()
                # The account id is the path segment. The user, the password,
                # the cookies and the directory listing are not logged.
                who = account or "unknown"
                print(f"coto-pay session={'reused' if reused else 'fresh'} account={who}", flush=True)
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
                await close()
