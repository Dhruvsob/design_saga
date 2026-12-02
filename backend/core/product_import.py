"""Read a product page for the library (owner, 2026-12).

Paste an Amazon, brand or shop product link into the library form and the name,
brand, model, price, specifications, description and photo are filled in. Nothing
is saved here: the form shows what was found, the user checks it, then saves.

This module makes outbound requests on a user's behalf, so it is strict:
- http or https only, on ports 80 and 443, with no embedded credentials;
- every host is resolved and refused unless each address is public. Private,
  loopback, link-local (including the 169.254.169.254 metadata address), shared
  and reserved ranges are all refused, and every redirect hop is checked the same way;
- redirects are followed by hand (at most four), with timeouts and size caps;
- only HTML pages and JPEG, PNG or WebP photos are accepted.

Residual risk: DNS could change between the check and the connection. The check
runs on every hop, which keeps that window to one lookup.
Sites that block robots (Amazon often does) are reported to the user, not bypassed.
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import re
import socket
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import httpx

from core.url_security import external_http_url

MAX_PAGE_BYTES = 2_000_000
MAX_PHOTO_BYTES = 8_000_000
MAX_REDIRECTS = 4
ALLOWED_PORTS = (80, 443)
TIMEOUT = httpx.Timeout(8.0, connect=5.0)
HEADERS = {
    "User-Agent": "Gamaa-Library/1.0 (product page reader)",
    "Accept": "text/html,application/xhtml+xml,image/jpeg,image/png,image/webp;q=0.8",
    "Accept-Language": "en-IN,en;q=0.9",
}
PAGE_TYPES = {"text/html", "application/xhtml+xml"}
PHOTO_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
REDIRECT_CODES = {301, 302, 303, 307, 308}
REFUSED_CODES = {401, 403, 429, 503}
BOT_MARKERS = ("enter the characters you see below", "robot check", "to discuss automated access",
               "not a robot", "captcha")
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr"}
TEXT_IDS = {"productTitle", "bylineInfo", "productDescription", "priceblock_ourprice", "priceblock_dealprice"}
SPEC_IDS = {"productDetails_techSpec_section_1", "productDetails_techSpec_section_2",
            "productDetails_detailBullets_sections1", "detailBullets_feature_div",
            "productOverview_feature_div", "technicalSpecifications_section_1"}
BULLET_IDS = {"feature-bullets"}
PRICE_CLASS = "a-offscreen"
WATCHED = TEXT_IDS | SPEC_IDS | BULLET_IDS
NOISE = re.compile(r"best sellers|customer reviews?|date first|^asin|is discontinued")
BRAND = re.compile(r"^(brand|brand name|manufacturer)$")
MODEL = re.compile(r"^(model|model name|model number|item model number)$")
SKU = re.compile(r"^(sku|part number|item part number|item code|mpn|manufacturer part number)$")
FINISH = re.compile(r"^(colou?r|colou?r family|finish|finish type)$")
DIMENSIONS = re.compile(r"dimension")
WARRANTY = re.compile(r"warranty")


class ProductImportError(Exception):
    """Carries a sentence the user can read in the library form."""


# ------------------------------------------------------------------ safe fetching
def _public_address(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


async def _resolve_addresses(host: str, port: int) -> list[str]:
    try:
        infos = await asyncio.to_thread(socket.getaddrinfo, host, port, 0, socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as exc:
        raise ProductImportError("Could not find that website. Check the link.") from exc
    return sorted({info[4][0] for info in infos})


async def _check_target(url: str) -> None:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme not in ("http", "https") or not host:
        raise ProductImportError("Only web addresses (http or https) can be read")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    if port not in ALLOWED_PORTS:
        raise ProductImportError("Only standard web ports (80 and 443) can be read")
    try:
        ipaddress.ip_address(host)
        addresses = [host]
    except ValueError:
        addresses = await _resolve_addresses(host, port)
    if not addresses or not all(_public_address(a) for a in addresses):
        raise ProductImportError("That address is not a public web page, so it cannot be read")


def _normalise(url: str) -> str:
    try:
        return external_http_url(url)
    except ValueError as exc:
        raise ProductImportError(str(exc) or "Check the link") from exc


async def _fetch(url: str, *, types: set[str], limit: int, transport=None) -> tuple[bytes, str, str]:
    """GET with checked redirects. Returns (body, content type, final address)."""
    current = _normalise(url)
    async with httpx.AsyncClient(follow_redirects=False, timeout=TIMEOUT, headers=HEADERS,
                                 transport=transport) as client:
        for _hop in range(MAX_REDIRECTS + 1):
            await _check_target(current)
            try:
                async with client.stream("GET", current) as resp:
                    if resp.status_code in REDIRECT_CODES:
                        location = resp.headers.get("location", "")
                        if not location:
                            raise ProductImportError("The site sent an empty redirect")
                        current = _normalise(urljoin(current, location))
                        continue
                    if resp.status_code in REFUSED_CODES:
                        raise ProductImportError("The site refused automatic reading (it blocks robots). "
                                                 "Fill the details in by hand.")
                    if resp.status_code >= 400:
                        raise ProductImportError(f"The page could not be opened (the site answered {resp.status_code})")
                    ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                    if ctype not in types:
                        raise ProductImportError("That link is not a product page or a photo")
                    try:
                        declared = int(resp.headers.get("content-length") or 0)
                    except ValueError:
                        declared = 0
                    if declared > limit:
                        raise ProductImportError("That file is too large to read")
                    body = bytearray()
                    async for chunk in resp.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > limit:
                            raise ProductImportError("That file is too large to read")
                    return bytes(body), ctype, current
            except httpx.HTTPError as exc:
                raise ProductImportError("Could not reach that website. Try again, or fill the details in by hand.") from exc
        raise ProductImportError("The link redirects too many times")


async def read_product_page(url: str, *, transport=None) -> dict:
    """Return what the product page says. Nothing is saved."""
    body, _ctype, final = await _fetch(url, types=PAGE_TYPES, limit=MAX_PAGE_BYTES, transport=transport)
    return parse_product_page(body.decode("utf-8", errors="replace"), final)


async def fetch_product_photo(url: str, *, transport=None) -> tuple[bytes, str]:
    """Return the photo bytes and a file name with the right extension."""
    body, ctype, final = await _fetch(url, types=set(PHOTO_TYPES), limit=MAX_PHOTO_BYTES, transport=transport)
    stem = urlsplit(final).path.rsplit("/", 1)[-1].rsplit(".", 1)[0]
    stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem).strip("-")[:60] or "photo"
    return body, f"{stem}{PHOTO_TYPES[ctype]}"


# ------------------------------------------------------------------ reading the page
def _clean(text: str | None) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def _cut(value: str, limit: int) -> str | None:
    return _clean(value)[:limit] or None


def _plain(text: str) -> str:
    """Description text without markup, keeping line breaks between points."""
    text = re.sub(r"<br\s*/?>|</p>|</li>", "\n", text or "", flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    return re.sub(r"\n\s*\n+", "\n", text).strip()


def _text_of(value) -> str:
    if isinstance(value, dict):
        value = value.get("name") or value.get("value") or ""
    if isinstance(value, (str, int, float)) and not isinstance(value, bool):
        return _clean(str(value))
    return ""


def _first(values) -> str:
    return next((v for v in values or [] if v), "")


def _money(value) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        amount = float(value)
    else:
        match = re.search(r"\d[\d,]*(?:\.\d{1,2})?", str(value or ""))
        if not match:
            return None
        amount = float(match.group(0).replace(",", ""))
    return round(amount, 2) if 0 <= amount <= 1_000_000_000 else None


def _currency_of(text) -> str | None:
    t = str(text or "")
    if "₹" in t or re.search(r"\bRs\.?|\bINR\b", t):
        return "INR"
    if "$" in t:
        return "USD"
    if "€" in t:
        return "EUR"
    if "£" in t:
        return "GBP"
    return None


def _image_of(value) -> str:
    if isinstance(value, list):
        value = next((v for v in value if v), "")
    if isinstance(value, dict):
        value = value.get("url") or value.get("contentUrl") or ""
    return value if isinstance(value, str) else ""


def _byline_brand(text: str) -> str:
    text = re.sub(r"^(visit the|brand:)\s*", "", _clean(text), flags=re.I)
    return re.sub(r"\s+store$", "", text, flags=re.I)


def _title_of(title: str) -> str:
    return re.split(r"\s[|–-]\s", _clean(title))[0]


def _spec(pairs: list[tuple[str, str]], rx: re.Pattern) -> str | None:
    for label, value in pairs:
        if rx.search(label.lower()):
            return value
    return None


def _clean_specs(pairs) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for label, value in pairs:
        label, value = _clean(label)[:60], _clean(value)[:200]
        key = label.lower()
        if not label or not value or key in seen or NOISE.search(key):
            continue
        seen.add(key)
        out.append((label, value))
        if len(out) == 40:
            break
    return out


def _ld_specs(ld: dict):
    props = ld.get("additionalProperty")
    if isinstance(props, dict):
        props = [props]
    for item in props if isinstance(props, list) else []:
        if isinstance(item, dict):
            yield _text_of(item.get("name")), _text_of(item.get("value"))


def _offer_of(ld: dict) -> dict:
    offers = ld.get("offers")
    if isinstance(offers, list):
        return next((o for o in offers if isinstance(o, dict) and ("price" in o or "lowPrice" in o)), {})
    return offers if isinstance(offers, dict) else {}


def _walk(data):
    if isinstance(data, list):
        for item in data:
            yield from _walk(item)
    elif isinstance(data, dict):
        yield data
        for value in data.values():
            if isinstance(value, (dict, list)):
                yield from _walk(value)


def _json_ld_product(blocks: list[str]) -> dict:
    for block in blocks:
        try:
            data = json.loads(block)
        except ValueError:
            continue
        for node in _walk(data):
            kinds = node.get("@type")
            kinds = kinds if isinstance(kinds, list) else [kinds]
            if "Product" in kinds:
                return node
    return {}


class _PageScan(HTMLParser):
    """One pass over the page: meta tags, JSON-LD, the title, and the watched
    containers (Amazon-style ids and classes) whose text and table rows we keep."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.meta: dict[str, str] = {}
        self.ld_blocks: list[str] = []
        self.title = ""
        self.texts: dict[str, list[str]] = {}
        self.spec_rows: list[tuple[str, str]] = []
        self.bullets: list[str] = []
        self.landing_image = ""
        self._stack: list[str] = []
        self._open: list[dict] = []
        self._script = ""
        self._script_parts: list[str] = []
        self._in_title = False
        self._cell: list[str] | None = None
        self._row: list[str] | None = None
        self._item: tuple[str, list[str]] | None = None

    def _remember(self, key, content) -> None:
        key = (key or "").strip().lower()
        content = (content or "").strip()
        if key and content and key not in self.meta:
            self.meta[key] = content

    def _in_specs(self) -> bool:
        return any(c["key"] in SPEC_IDS for c in self._open)

    def _in_bullets(self) -> bool:
        return any(c["key"] in BULLET_IDS for c in self._open)

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        if tag == "meta":
            self._remember(a.get("property") or a.get("name") or a.get("itemprop"), a.get("content"))
            return
        if tag == "img":
            if a.get("id") == "landingImage" and not self.landing_image:
                self.landing_image = a.get("data-old-hires") or a.get("src", "")
            return
        if a.get("itemprop"):
            self._remember(a["itemprop"], a.get("content"))
        if tag == "title":
            self._in_title = True
        if tag == "script":
            self._script = "ld" if "ld+json" in a.get("type", "").lower() else "other"
            self._script_parts = []
        elif tag == "style":
            self._script = "other"
        if tag in VOID or tag in ("script", "style"):
            return
        self._stack.append(tag)
        ident = a.get("id", "")
        if ident in WATCHED:
            self._open.append({"key": ident, "depth": len(self._stack), "parts": []})
        elif PRICE_CLASS in a.get("class", "").split():
            self._open.append({"key": PRICE_CLASS, "depth": len(self._stack), "parts": []})
        if self._in_specs():
            if tag == "tr":
                self._row = []
            elif tag in ("td", "th"):
                self._cell = []
        if tag == "li":
            if self._in_specs():
                self._item = ("spec", [])
            elif self._in_bullets():
                self._item = ("bullet", [])

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag in ("script", "style"):
            if self._script == "ld":
                self.ld_blocks.append("".join(self._script_parts))
            self._script, self._script_parts = "", []
            return
        if tag in VOID or tag not in self._stack:
            return
        if tag in ("td", "th"):
            self._finish_cell()
        elif tag == "tr":
            self._finish_cell()
            if self._row is not None and len(self._row) >= 2:
                self.spec_rows.append((self._row[0], self._row[1]))
            self._row = None
        elif tag == "li" and self._item is not None:
            self._finish_item()
        while self._stack:
            depth = len(self._stack)
            name = self._stack.pop()
            self._close_captures(depth)
            if name == tag:
                break

    def handle_data(self, data):
        if self._script:
            if self._script == "ld":
                self._script_parts.append(data)
            return
        if self._in_title:
            self.title += data
        for capture in self._open:
            capture["parts"].append(data)
        if self._cell is not None:
            self._cell.append(data)
        if self._item is not None:
            self._item[1].append(data)

    def _finish_cell(self) -> None:
        if self._cell is not None:
            if self._row is not None:
                self._row.append(_clean("".join(self._cell)))
            self._cell = None

    def _finish_item(self) -> None:
        kind, parts = self._item
        text = _clean("".join(parts))
        if kind == "bullet" and text:
            self.bullets.append(text[:300])
        elif kind == "spec" and ":" in text:
            label, _, value = text.partition(":")
            self.spec_rows.append((label, value))
        self._item = None

    def _close_captures(self, depth: int) -> None:
        for capture in [c for c in self._open if c["depth"] == depth]:
            self._open.remove(capture)
            self.texts.setdefault(capture["key"], []).append(_clean("".join(capture["parts"])))


def parse_product_page(html: str, page_url: str) -> dict:
    """Pull product details out of one page. Raises ProductImportError when the page
    is not a product page or is a robot check."""
    scan = _PageScan()
    scan.feed(html)
    scan.close()
    ld = _json_ld_product(scan.ld_blocks)
    meta, texts = scan.meta, scan.texts
    specs = _clean_specs(list(_ld_specs(ld)) + scan.spec_rows)
    offer = _offer_of(ld)
    host = (urlsplit(page_url).hostname or "").lower().removeprefix("www.")

    price, price_text = None, ""
    for raw in [offer.get("price"), offer.get("lowPrice"), meta.get("product:price:amount"),
                meta.get("og:price:amount"), meta.get("price"), *texts.get("priceblock_ourprice", []),
                *texts.get("priceblock_dealprice", []), *texts.get(PRICE_CLASS, [])]:
        amount = _money(raw)
        if amount is not None:
            price, price_text = amount, str(raw)
            break
    currency = (offer.get("priceCurrency") or meta.get("product:price:currency")
                or meta.get("og:price:currency") or _currency_of(price_text) or None)
    currency = str(currency).upper()[:3] if currency else None

    has_product = bool(ld) or meta.get("og:type", "").lower().startswith("product") \
        or price is not None or bool(texts.get("productTitle"))
    if not has_product:
        if any(marker in html[:600_000].lower() for marker in BOT_MARKERS):
            raise ProductImportError("The site showed a robot check, so the page could not be read. "
                                     "Fill the details in by hand, or try again later.")
        raise ProductImportError("No product details were found on that page. Check that the link opens the product itself.")

    name = _cut(_text_of(ld.get("name")) or _first(texts.get("productTitle"))
                or meta.get("og:title", "") or meta.get("twitter:title", "") or _title_of(scan.title), 160)
    brand = _cut(_text_of(ld.get("brand")) or _byline_brand(_first(texts.get("bylineInfo")))
                 or meta.get("product:brand", "") or _spec(specs, BRAND) or "", 80)
    model = _cut(_text_of(ld.get("model")) or _spec(specs, MODEL) or "", 80)
    sku = _cut(_text_of(ld.get("sku")) or _text_of(ld.get("mpn")) or _spec(specs, SKU) or "", 60)
    category = _cut(_text_of(ld.get("category")), 80)
    finish = _cut(_spec(specs, FINISH) or "", 120)
    dimensions = _cut(_spec(specs, DIMENSIONS) or "", 120)
    warranty = _cut(_spec(specs, WARRANTY) or "", 120)

    photo = _image_of(ld.get("image")) or meta.get("og:image", "") or meta.get("twitter:image", "") \
        or scan.landing_image
    image_url = urljoin(page_url, photo) if photo else ""
    if not image_url.startswith(("http://", "https://")):
        image_url = ""

    description = _plain(_text_of(ld.get("description")) or meta.get("description", "")
                         or meta.get("og:description", "") or _first(texts.get("productDescription"))
                         or "\n".join(f"• {b}" for b in scan.bullets))[:2000] or None

    warnings = []
    if not name:
        warnings.append("The name was not found; type it in.")
    if price is None:
        warnings.append("No price was found; enter it by hand.")
    elif currency not in (None, "INR"):
        warnings.append(f"The price is in {currency}. Convert it to rupees before saving.")
    if price is not None and "amazon" in host:
        warnings.append("Amazon pages can show a list price and an offer price. Check the price is the one you want.")

    found = [label for label, value in (("name", name), ("brand", brand), ("model", model), ("sku", sku),
                                        ("category", category), ("finish", finish), ("dimensions", dimensions),
                                        ("warranty", warranty), ("price", price), ("photo", image_url or None),
                                        ("description", description)) if value not in (None, "")]
    if specs:
        found.append("specs")
    return {
        "name": name, "brand": brand, "model": model, "sku": sku, "category": category,
        "finish": finish, "dimensions": dimensions, "warranty": warranty,
        "description": description, "price": price, "currency": currency,
        "image_url": image_url or None,
        "specs": [{"label": label, "value": value} for label, value in specs],
        "product_url": page_url, "source_site": host or None,
        "found": found, "warnings": warnings,
    }
