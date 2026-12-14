"""Coto product search, add check, and emptying the operator cart.

A name becomes `/productos/<slug>`. The result row is chosen by the product
name, and a line counts as added only when the cart API says so. Emptying
removes one line at a time and never uses "Vaciar Carro".
"""

import asyncio
import re
import unicodedata
from urllib.parse import urljoin

from coto_api import api_get, parse_cart
from coto_caja import page_call, page_timeout
from coto_overlays import _normalize, clear_overlays

_ORIGIN = "https://www.coto.com.ar/"
_CART_PAGE = "https://www.coto.com.ar/carrito"
_RESULT = "constructor-result-item"
_PRODUCT_LINK = 'a[href*="/_/R-"]'
_DELETE = '[aria-label="Eliminar producto"]'
_CONFIRM_DELETE = re.compile(r"^si, eliminar$", re.I)
_RESULT_WAIT_MS = 10_000
_POLL_S = 0.5
_AFTER_DELETE_MS = 1500


def search_url(name: str):
    """The search-box URL for `name`, or None when the slug would be empty."""
    folded = name.casefold()
    stripped = "".join(
        char
        for char in unicodedata.normalize("NFKD", folded)
        if unicodedata.category(char) != "Mn"
    )
    slug = re.sub(r"[^a-z0-9]+", "-", stripped).strip("-")
    if not slug:
        return None
    return f"{_ORIGIN}productos/{slug}"


async def _first_visible(locator):
    try:
        count = await locator.count()
    except Exception:
        return None
    for index in range(count):
        item = locator.nth(index)
        try:
            if await item.is_visible():
                return item
        except Exception:
            continue
    return None


_CARD_TITLE = "h3.nombre-producto"


async def _card_title(item) -> str:
    title = item.locator(_CARD_TITLE)
    try:
        if await title.count() < 1:
            return ""
        return str(await title.first.inner_text() or "").strip()
    except Exception:
        return ""


async def open_result(page, name) -> bool:
    """Open the result whose name matches `name`. Never a different product."""
    wanted = _normalize(name)
    if not wanted:
        return False
    items = page.locator(_RESULT)
    try:
        await items.first.wait_for(state="visible", timeout=_RESULT_WAIT_MS)
    except Exception:
        return False
    try:
        count = await items.count()
    except Exception:
        return False
    for index in range(count):
        item = items.nth(index)
        link = item.locator(_PRODUCT_LINK)
        try:
            if await link.count() < 1:
                continue
            # The card's R- link is its image and has no text. The name is the title.
            text = await _card_title(item) or await link.first.inner_text()
            href = await link.first.get_attribute("href")
        except Exception:
            continue
        if _normalize(text) != wanted:
            continue
        if not isinstance(href, str) or not href.strip():
            return False
        absolute = urljoin(_ORIGIN, href.strip())
        if not absolute.startswith(_ORIGIN):
            return False
        await page.goto(absolute, wait_until="domcontentloaded")
        return True
    return False


async def line_added(page, name, *, wait_ms=5000):
    """True when a cart line matches `name`. False when the wait runs out.

    None when every cart read fails. `wait_ms=0` reads the cart once.
    """
    wanted = _normalize(name)
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0, wait_ms) / 1000
    saw = False
    while True:
        data = await api_get(page, "cart")
        if data is not None:
            saw = True
            for line in parse_cart(data)["lines"]:
                if _normalize(line.get("name")) == wanted:
                    return True
        if loop.time() >= deadline:
            return None if not saw else False
        remaining = deadline - loop.time()
        await asyncio.sleep(min(_POLL_S, remaining))


_DELETE_LOOKS = 20
_DELETE_LOOK_MS = 500


async def _wait_for_delete(page) -> None:
    wait = getattr(page, "wait_for_timeout", None)
    for look in range(_DELETE_LOOKS):
        if look and callable(wait):
            await wait(_DELETE_LOOK_MS)
        found = await _first_visible(page.locator("shopping-cart-main").locator(_DELETE))
        if found is not None:
            return


async def cart_is_empty(page):
    """True with no lines, False with lines, None when the cart API cannot be read."""
    data = await api_get(page, "cart")
    if data is None:
        return None
    return parse_cart(data)["count"] == 0


async def empty_cart(page, *, max_rounds=None) -> dict:
    """Remove every line, then check the cart API. Never clicks Vaciar Carro."""
    data = await api_get(page, "cart")
    if data is None:
        return {"needs_human": True, "reason": "cart_api_unavailable"}
    count = parse_cart(data)["count"]
    if count == 0:
        return {"ok": True}
    rounds = count + 2 if max_rounds is None else max_rounds
    if not await page_call(page.goto(_CART_PAGE, wait_until="domcontentloaded")):
        return page_timeout()
    # The location popover opens on /carrito too and takes the delete clicks.
    if callable(getattr(page, "get_by_role", None)):
        try:
            cleared = await clear_overlays(page, {})
        except Exception:
            cleared = {}
        if cleared.get("needs_human"):
            return cleared
    # The cart is an Angular view. Its lines are drawn after domcontentloaded,
    # so the first look can find no delete control on a full cart.
    await _wait_for_delete(page)
    for _ in range(max(0, rounds)):
        delete = await _first_visible(
            page.locator("shopping-cart-main").locator(_DELETE)
        )
        if delete is None:
            break
        if not await page_call(delete.click()):
            return page_timeout()
        dialog = await _first_visible(page.locator("ngb-modal-window[role=dialog]"))
        if dialog is not None:
            confirm = await _first_visible(
                dialog.get_by_role("button", name=_CONFIRM_DELETE)
            )
            if confirm is not None and not await page_call(confirm.click()):
                return page_timeout()
        await page.wait_for_timeout(_AFTER_DELETE_MS)
    again = await api_get(page, "cart")
    if again is None:
        return {"needs_human": True, "reason": "cart_api_unavailable"}
    if parse_cart(again)["count"] == 0:
        return {"ok": True}
    return {"needs_human": True, "reason": "cart_not_empty"}
