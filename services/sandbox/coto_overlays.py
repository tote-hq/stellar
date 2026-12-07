"""Coto page overlays: saved-address popover, cookie banner, and promo dialogs.

`address_popup_action` always confirms. Confirmar only dismisses the tooltip;
the delivery mode is set afterwards. `clear_overlays` applies that decision.
Popup text is an address: it is an input to the decision and never returned.
"""

import re
import unicodedata

_CONFIRM = re.compile(r"^confirmar$", re.I)
_CAMBIAR = re.compile(r"^cambiar$", re.I)
_CLOSE = re.compile(r"cerrar|close|×", re.I)
_REJECT = re.compile(r"rechazar|solo necesarias", re.I)
_ACCEPT = re.compile(r"aceptar", re.I)


def _normalize(text: str) -> str:
    """Casefold, strip accents, and collapse whitespace for address comparison."""
    folded = str(text or "").casefold()
    stripped = "".join(
        char
        for char in unicodedata.normalize("NFD", folded)
        if unicodedata.category(char) != "Mn"
    )
    return re.sub(r"\s+", " ", stripped).strip()


def address_popup_action(popup_text: str, order: dict) -> str:
    """Return confirm for every input.

    Confirmar only dismisses the header tooltip. Pickup and home both set
    the mode afterwards, so Cambiar — which navigates away — is never chosen.
    The text and the order stay the decision inputs and are not returned.
    """
    del popup_text, order
    return "confirm"


async def _first_visible(locator):
    try:
        count = await locator.count()
    except Exception:
        return None
    for index in range(count):
        try:
            item = locator.nth(index)
            if await item.is_visible():
                return item
        except Exception:
            continue
    return None


async def _click_first(locator) -> bool:
    item = await _first_visible(locator)
    if item is None:
        return False
    await item.click()
    return True


async def _has_both_address_buttons(root) -> bool:
    confirm = await _first_visible(root.get_by_role("button", name=_CONFIRM))
    if confirm is None:
        return False
    change = await _first_visible(root.get_by_role("button", name=_CAMBIAR))
    return change is not None


async def _container_with_address_buttons(locator, last: bool):
    try:
        count = await locator.count()
    except Exception:
        return None
    found = None
    for index in range(count):
        try:
            item = locator.nth(index)
            if not await item.is_visible():
                continue
            if await _has_both_address_buttons(item):
                found = item
                if not last:
                    return found
        except Exception:
            continue
    return found


async def _find_address_popup(page):
    # Both buttons have to be on the page. Otherwise there is no popup,
    # and the fallback scan of every element stays idle.
    if await _first_visible(page.get_by_role("button", name=_CONFIRM)) is None:
        return None
    if await _first_visible(page.get_by_role("button", name=_CAMBIAR)) is None:
        return None
    popover = await _container_with_address_buttons(page.locator(".popover-custom"), last=False)
    if popover is not None:
        return popover
    dialog = await _container_with_address_buttons(page.get_by_role("dialog"), last=False)
    if dialog is not None:
        return dialog
    return await _container_with_address_buttons(page.locator("body *"), last=True)


async def _apply_address_action(page, popup, action: str) -> None:
    if action == "confirm":
        await _click_first(popup.get_by_role("button", name=_CONFIRM))
        return
    if action == "change":
        await _click_first(popup.get_by_role("button", name=_CAMBIAR))
        return
    if not await _click_first(popup.get_by_role("button", name=_CLOSE)):
        await page.keyboard.press("Escape")


async def _dismiss_address(page, order: dict) -> str:
    acted = False
    for _try in range(2):
        popup = await _find_address_popup(page)
        if popup is None:
            return "cleared" if acted else "absent"
        action = address_popup_action(await popup.inner_text(), order)
        await _apply_address_action(page, popup, action)
        acted = True
        if await _find_address_popup(page) is None:
            return "cleared"
    return "needs_human"


async def _clear_cookie(page) -> bool:
    if await _click_first(page.get_by_role("button", name=_REJECT)):
        return True
    # "Aceptar" only marks the banner. The click is the close control.
    if await _first_visible(page.get_by_role("button", name=_ACCEPT)) is None:
        return False
    return await _click_first(page.get_by_role("button", name=_CLOSE))


async def _clear_promo(page) -> bool:
    dialogs = page.get_by_role("dialog")
    try:
        count = await dialogs.count()
    except Exception:
        return False
    for index in range(count):
        try:
            dialog = dialogs.nth(index)
            if not await dialog.is_visible():
                continue
        except Exception:
            continue
        if await _first_visible(dialog.get_by_role("textbox")) is not None:
            continue
        if await _first_visible(dialog.get_by_role("radio")) is not None:
            continue
        if await _click_first(dialog.get_by_role("button", name=_CLOSE)):
            return True
    return False


async def clear_overlays(page, order) -> dict:
    """Clear known overlays. At most three passes.

    Returns {"cleared": [...]} or {"needs_human": True, "reason": "address_popup"}
    when the address popup is still visible after a second try.
    """
    order = order or {}
    cleared = []
    for _pass in range(3):
        acted = False
        address = await _dismiss_address(page, order)
        if address == "needs_human":
            return {"needs_human": True, "reason": "address_popup"}
        if address == "cleared":
            cleared.append("address_popup")
            acted = True
        if await _clear_cookie(page):
            cleared.append("cookie_banner")
            acted = True
        if await _clear_promo(page):
            cleared.append("promo_modal")
            acted = True
        if not acted:
            break
    return {"cleared": cleared}
