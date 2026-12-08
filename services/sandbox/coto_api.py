"""Read-only Coto JSON helpers.

`api_get` may call three GET endpoints, through the page's own session.
Anything else is refused. An error envelope is not data: `api_get` returns
`None` for it. The parsers turn the remaining payloads into the fields
delivery needs. They never log the values: addresses are personal data.
"""

import re

# Same-origin GETs. The script is a string so a test can see that it never
# posts and never sets a request method.
_READ = (
    "async (url) => {"
    " const res = await fetch(url, {credentials: 'include'});"
    " if (!res.ok) return null;"
    " return await res.json();"
    "}"
)

_PATHS = {
    "delivery_options": (
        "/rest/model/atg/actors/cProfileActor/getDireccionesEntrega"
        "?pushSite=CotoDigital"
    ),
    "pickup_branches": (
        "/rest/model/atg/actors/cCarritoActor/getSucursalesPickUp"
        "?pushSite=CotoDigital"
    ),
    "cart": (
        "/rest/model/atg/actors/cCarritoActor/getCarrito"
        "?grp=0&pushSite=CotoDigital"
    ),
}

_BRANCH_ID = re.compile(r"\((\d+)\)")

# A 200 body that carries one of these is an error envelope, not a payload.
# `messageCode` is read on the body and on a nested `error` object.
_ERROR_KEYS = ("codigoError", "messageCode")


def _error_envelope(data) -> bool:
    """True when Coto answered 200 with an error body."""
    if not isinstance(data, dict):
        return False
    if any(key in data for key in _ERROR_KEYS):
        return True
    error = data.get("error")
    return isinstance(error, dict) and any(key in error for key in _ERROR_KEYS)


def is_logged_out(data) -> bool:
    """True when the envelope's messageCode is USER_NOT_AUTHENTICATED."""
    if not isinstance(data, dict):
        return False
    error = data.get("error")
    if not isinstance(error, dict):
        return False
    return error.get("messageCode") == "USER_NOT_AUTHENTICATED"


def _empty_options():
    return {"home": [], "pickup": []}


def _selected(value) -> bool:
    return value is True


async def _api_raw(page, name: str):
    """GET one allowed Coto read. The body comes back before the error filter."""
    url = _PATHS.get(name)
    if url is None:
        raise ValueError(name)
    try:
        return await page.evaluate(_READ, url)
    except Exception:
        return None


async def api_get(page, name: str):
    """GET one allowed Coto read. `None` on any error, a non-200, or an error envelope."""
    data = await _api_raw(page, name)
    if _error_envelope(data):
        return None
    return data


async def api_session(page) -> str:
    """`in`, `out`, or `unknown` from one getDireccionesEntrega read.

    A raise or a non-dict is `unknown`. The logged-out envelope is `out`.
    """
    try:
        data = await _api_raw(page, "delivery_options")
    except Exception:
        return "unknown"
    if not isinstance(data, dict):
        return "unknown"
    if is_logged_out(data):
        return "out"
    if _error_envelope(data):
        return "unknown"
    return "in"


def parse_delivery_options(data) -> dict:
    """Home and pickup options. A bad shape yields two empty lists."""
    if not isinstance(data, dict):
        return _empty_options()
    homes = data.get("domicilios", [])
    picks = data.get("domiciliosPickUp", [])
    if not isinstance(homes, list) or not isinstance(picks, list):
        return _empty_options()
    home = []
    for row in homes:
        if not isinstance(row, dict):
            continue
        home.append(
            {
                "id": row.get("ID"),
                "selected": _selected(row.get("DIRECCION_SELECCIONADA")),
                "street": row.get("DSCALLELARGA"),
                "number": row.get("NUMERO"),
            }
        )
    pickup = []
    for row in picks:
        if not isinstance(row, dict):
            continue
        branch = row.get("IDSUCURSAL")
        pickup.append(
            {
                "id": row.get("ID"),
                "selected": _selected(row.get("DIRECCION_SELECCIONADA")),
                "branch_id": None if branch is None else str(branch),
                "name": row.get("NICKNAME"),
            }
        )
    return {"home": home, "pickup": pickup}


def selected_option(parsed):
    """The selected home or pickup entry, or `None`."""
    if not isinstance(parsed, dict):
        return None
    for kind in ("home", "pickup"):
        rows = parsed.get(kind)
        if not isinstance(rows, list):
            continue
        for entry in rows:
            if isinstance(entry, dict) and entry.get("selected") is True:
                return (kind, entry)
    return None


def parse_branches(data) -> list:
    """Pickup branches in API order. Rows with no `idSuc` are skipped."""
    if not isinstance(data, dict):
        return []
    rows = data.get("sucursalesPickUp")
    if not isinstance(rows, list):
        return []
    branches = []
    for row in rows:
        if not isinstance(row, dict) or "idSuc" not in row:
            continue
        branch_id = row.get("idSuc")
        if branch_id is None or branch_id == "":
            continue
        branch_id = str(branch_id)
        name = row.get("nombre") or ""
        branches.append(
            {
                "branch_id": branch_id,
                "name": f"Sucursal {name} ({branch_id})",
                "address": row.get("direccion"),
                "city": row.get("localidad"),
                "zone": row.get("zona"),
            }
        )
    return branches


def parse_cart(data) -> dict:
    """Item count from `totalCarro`, and one line per `productoItems` entry."""
    if not isinstance(data, dict):
        return {"count": 0, "lines": []}
    output = data.get("output")
    if not isinstance(output, dict):
        output = {}
    raw_count = output.get("totalCarro") or 0
    try:
        count = int(raw_count)
    except (TypeError, ValueError):
        count = 0
    items = output.get("productoItems")
    lines = []
    if isinstance(items, dict):
        for product_id, item in items.items():
            if not isinstance(item, dict):
                continue
            product = item.get("producto")
            if not isinstance(product, dict):
                product = {}
            lines.append(
                {
                    "product_id": str(product_id),
                    "sku": product.get("skuId"),
                    "name": product.get("nombre"),
                    "qty": item.get("cantidad"),
                    "total": item.get("total"),
                }
            )
    return {"count": count, "lines": lines}


def branch_id_of(text) -> str | None:
    """Digits inside the last `(NNN)` of `text`, or `None`."""
    if not isinstance(text, str):
        return None
    found = _BRANCH_ID.findall(text)
    if not found:
        return None
    return found[-1]
