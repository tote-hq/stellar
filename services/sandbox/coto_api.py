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


def _code_zero(data: dict) -> bool:
    """`codigoError` 0 is Coto's success code. It is not an error on its own."""
    code = data.get("codigoError")
    if code not in ("0", 0) or "messageCode" in data:
        return False
    error = data.get("error")
    return not (isinstance(error, dict) and any(key in error for key in _ERROR_KEYS))


def _error_envelope(data) -> bool:
    """True when Coto answered 200 with an error body."""
    if not isinstance(data, dict):
        return False
    if _code_zero(data):
        return False
    if any(key in data for key in _ERROR_KEYS):
        return True
    error = data.get("error")
    return isinstance(error, dict) and any(key in error for key in _ERROR_KEYS)


def is_logged_out(data) -> bool:
    """True when the envelope's messageCode is USER_NOT_AUTHENTICATED."""
    if not isinstance(data, dict):
        return False
    if data.get("messageCode") == "USER_NOT_AUTHENTICATED":
        return True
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


# The session read keeps the HTTP status and whether the body parsed, so an
# `unknown` can say why. GET only, like _READ. It never throws.
_PROBE = (
    "async (url) => {"
    " try {"
    "  const res = await fetch(url, {credentials: 'include'});"
    "  let body = null; let json = false;"
    "  try { body = await res.json(); json = true; } catch (e) { body = null; }"
    "  return {status: res.status, ok: res.ok, json: json, body: body};"
    " } catch (e) {"
    "  return {status: 0, ok: false, json: false, body: null};"
    " }"
    "}"
)

_PROBE_KEYS = {"status", "ok", "json", "body"}
_KEY_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,39}")
_SHORT_CODE = re.compile(r"[A-Za-z0-9_]{1,12}")


def _probe_result(raw) -> tuple[int, bool, object]:
    """(status, json, body). A bare body is a 200 read from an older double."""
    if isinstance(raw, dict) and set(raw.keys()) == _PROBE_KEYS:
        status = raw.get("status")
        status = status if type(status) is int else 0
        return status, raw.get("json") is True, raw.get("body")
    if raw is None:
        return 0, False, None
    return 200, True, raw


def _short(value) -> str:
    text = str(value) if isinstance(value, (str, int)) and not isinstance(value, bool) else ""
    return text if _SHORT_CODE.fullmatch(text) else "-"


def session_shape(status: int, json_ok: bool, body) -> str:
    """One line for an `unknown` read: codes and key names, never a value."""
    keys = "-"
    codigo = "-"
    message = "-"
    if isinstance(body, dict):
        names = sorted(k for k in body.keys() if isinstance(k, str) and _KEY_NAME.fullmatch(k))
        keys = ",".join(names[:12]) or "-"
        if "codigoError" in body:
            codigo = _short(body.get("codigoError"))
        error = body.get("error")
        raw_message = body.get("messageCode")
        if raw_message is None and isinstance(error, dict):
            raw_message = error.get("messageCode")
        if raw_message is not None:
            message = _short(raw_message)
    elif isinstance(body, list):
        keys = "[list]"
    return (
        f"coto-session read=unknown status={status} json={1 if json_ok else 0}"
        f" keys={keys} codigo={codigo} message={message}"
    )


def _has_delivery_lists(body: dict) -> bool:
    return isinstance(body.get("domicilios"), list) or isinstance(body.get("domiciliosPickUp"), list)


async def api_session(page, log=None) -> str:
    """`in`, `out`, or `unknown` from one getDireccionesEntrega read.

    Logged-out envelope: `out`. A 200 JSON object with the delivery lists, or
    with no error envelope (`codigoError` 0 is success): `in`. Anything else is
    `unknown`, and leaves one line saying the status, whether the body parsed,
    its key names and its short codes. No field value is ever written.
    """
    try:
        raw = await page.evaluate(_PROBE, _PATHS["delivery_options"])
    except Exception:
        raw = None
    status, json_ok, body = _probe_result(raw)
    if isinstance(body, dict) and is_logged_out(body):
        return "out"
    if status == 200 and isinstance(body, dict):
        if _has_delivery_lists(body) or not _error_envelope(body):
            return "in"
    line = session_shape(status, json_ok, body)
    try:
        if log is not None:
            log(line)
        else:
            print(line, flush=True)
    except Exception:
        pass
    return "unknown"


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
