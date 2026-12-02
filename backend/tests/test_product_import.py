"""Library link import (owner, 2026-12): reading product pages safely, filling the right
fields, refusing private addresses, and storing the photo the user keeps."""
import asyncio
import io
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException

import core.product_import as pi
import routes.products as products
import services.local_files as lf
from core.product_import import ProductImportError, parse_product_page

JSON_LD_PAGE = """
<html><head><title>Renesa+ | Shop</title>
<script type="application/ld+json">
{"@context": "https://schema.org", "@type": "Product",
 "name": "Atomberg Renesa+ 1200 mm BLDC Ceiling Fan",
 "brand": {"@type": "Brand", "name": "Atomberg"}, "sku": "RENESA-1200", "model": "Renesa+",
 "image": ["/img/renesa.jpg"],
 "description": "<p>Energy saving <b>BLDC</b> fan.</p>",
 "offers": {"@type": "Offer", "price": "2499.00", "priceCurrency": "INR"},
 "additionalProperty": [{"name": "Sweep", "value": "1200 mm"}, {"name": "Colour", "value": "Matt Black"}]}
</script></head><body></body></html>
"""

AMAZON_PAGE = """
<html><head><title>Amazon.in: Atomberg fan</title></head><body>
<a id="bylineInfo" href="/stores/Atomberg">Visit the Atomberg Store</a>
<span id="productTitle" class="a-size-large">  Atomberg Renesa+ 1200 mm BLDC Ceiling Fan with Remote  </span>
<div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">₹2,499.00</span></span></div>
<img id="landingImage" src="https://m.media-amazon.com/small.jpg" data-old-hires="https://m.media-amazon.com/big.jpg" />
<div id="feature-bullets"><ul><li><span class="a-list-item">Energy saving 28 W motor</span></li>
<li><span>Works with any remote</span></li></ul></div>
<table id="productDetails_techSpec_section_1"><tr><th>Colour</th><td>Matt Black</td></tr>
<tr><th>Model Name</th><td>Renesa+ 1200</td></tr><tr><th>Date First Available</th><td>1 May 2026</td></tr></table>
<div id="detailBullets_feature_div"><ul><li><span><span>Item Weight :</span> <span>4.5 kg</span></span></li></ul></div>
</body></html>
"""

OG_PAGE = """
<html><head><title>Usha Striker 1200 mm | Usha Shop</title>
<meta property="og:type" content="product">
<meta property="og:title" content="Usha Striker 1200 mm Ceiling Fan">
<meta property="og:image" content="/media/striker.webp">
<meta property="product:price:amount" content="1899">
<meta property="product:price:currency" content="INR">
<meta name="description" content="Silent, high air delivery fan.">
</head><body></body></html>
"""

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def public_dns(monkeypatch):
    async def fake(host, port):
        return ["93.184.216.34"]
    monkeypatch.setattr(pi, "_resolve_addresses", fake)


# ---------------------------------------------------------------- reading the page
def test_json_ld_product_fills_the_form_fields():
    d = parse_product_page(JSON_LD_PAGE, "https://shop.example.in/p/renesa")
    assert d["name"] == "Atomberg Renesa+ 1200 mm BLDC Ceiling Fan"
    assert d["brand"] == "Atomberg" and d["sku"] == "RENESA-1200" and d["model"] == "Renesa+"
    assert d["price"] == 2499.0 and d["currency"] == "INR"
    assert d["image_url"] == "https://shop.example.in/img/renesa.jpg"
    assert d["finish"] == "Matt Black" and d["dimensions"] is None and d["warranty"] is None
    assert d["description"] == "Energy saving BLDC fan."
    assert {"label": "Sweep", "value": "1200 mm"} in d["specs"]
    assert d["source_site"] == "shop.example.in" and d["warnings"] == []
    assert {"name", "brand", "sku", "price", "photo", "specs"} <= set(d["found"])


def test_amazon_style_page_is_read_from_its_own_fields():
    d = parse_product_page(AMAZON_PAGE, "https://www.amazon.in/dp/B0TEST")
    assert d["name"] == "Atomberg Renesa+ 1200 mm BLDC Ceiling Fan with Remote"
    assert d["brand"] == "Atomberg" and d["price"] == 2499.0 and d["currency"] == "INR"
    assert d["image_url"] == "https://m.media-amazon.com/big.jpg"
    assert d["finish"] == "Matt Black" and d["model"] == "Renesa+ 1200"
    assert d["source_site"] == "amazon.in"
    labels = [s["label"] for s in d["specs"]]
    assert "Item Weight" in labels and "Date First Available" not in labels
    assert "• Energy saving 28 W motor" in d["description"]
    assert any("Amazon pages" in w for w in d["warnings"])


def test_open_graph_only_page_still_gives_name_price_and_photo():
    d = parse_product_page(OG_PAGE, "https://shop.example.in/striker")
    assert d["name"] == "Usha Striker 1200 mm Ceiling Fan"
    assert d["price"] == 1899.0 and d["currency"] == "INR"
    assert d["image_url"] == "https://shop.example.in/media/striker.webp"
    assert d["description"] == "Silent, high air delivery fan."


def test_robot_check_page_is_reported_not_guessed():
    html = "<html><title>Sorry</title><body>Enter the characters you see below</body></html>"
    with pytest.raises(ProductImportError) as exc:
        parse_product_page(html, "https://www.amazon.in/dp/X")
    assert "robot check" in str(exc.value) and "by hand" in str(exc.value)


def test_page_that_is_not_a_product_says_so():
    with pytest.raises(ProductImportError) as exc:
        parse_product_page("<html><title>Home</title><p>Welcome</p></html>", "https://shop.example.in/")
    assert "No product details" in str(exc.value)


@pytest.mark.parametrize("raw, expected", [
    ("₹1,299.00", 1299.0), ("Rs. 2,50,000", 250000.0), ("1299", 1299.0), (1299, 1299.0),
    ("₹1,299 - ₹1,599", 1299.0), ("Free", None), ("", None), (True, None), (-5, None),
])
def test_money_reading(raw, expected):
    assert pi._money(raw) == expected


# ---------------------------------------------------------------- where it may connect
@pytest.mark.parametrize("addr", ["127.0.0.1", "10.1.2.3", "192.168.0.5", "172.16.9.9", "169.254.169.254",
                                  "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "::ffff:127.0.0.1", "224.0.0.1"])
def test_non_public_addresses_are_refused(addr):
    assert pi._public_address(addr) is False


def test_public_addresses_are_allowed():
    assert pi._public_address("8.8.8.8") and pi._public_address("2606:4700:4700::1111")


@pytest.mark.parametrize("url", [
    "file:///etc/passwd", "ftp://files.example.in/x.pdf", "https://user:pw@shop.example.in/p",
    "https://shop.example.in:8443/p", "http://localhost/admin", "http://127.0.0.1:8001/api",
    "http://169.254.169.254/latest/meta-data/", "not a url",
])
def test_only_public_standard_web_addresses_are_fetched(url):
    with pytest.raises(ProductImportError):
        run(pi.read_product_page(url))


def test_redirect_into_the_private_network_is_refused(public_dns):
    def handler(request):
        return httpx.Response(302, headers={"location": "http://169.254.169.254/latest/meta-data/"})
    with pytest.raises(ProductImportError):
        run(pi.read_product_page("https://shop.example.in/p", transport=httpx.MockTransport(handler)))


def test_safe_redirect_is_followed_and_the_final_address_kept(public_dns):
    def handler(request):
        if request.url.path == "/p":
            return httpx.Response(301, headers={"location": "/product/renesa"})
        return httpx.Response(200, headers={"content-type": "text/html"}, text=JSON_LD_PAGE)
    d = run(pi.read_product_page("https://shop.example.in/p", transport=httpx.MockTransport(handler)))
    assert d["product_url"] == "https://shop.example.in/product/renesa" and d["brand"] == "Atomberg"


def test_blocking_status_is_reported_in_plain_words(public_dns):
    transport = httpx.MockTransport(lambda request: httpx.Response(403))
    with pytest.raises(ProductImportError) as exc:
        run(pi.read_product_page("https://shop.example.in/p", transport=transport))
    assert "refused automatic reading" in str(exc.value)


def test_oversized_page_is_refused(public_dns):
    big = "<html><title>x</title>" + "a" * (pi.MAX_PAGE_BYTES + 10) + "</html>"
    transport = httpx.MockTransport(lambda request: httpx.Response(
        200, headers={"content-type": "text/html"}, text=big))
    with pytest.raises(ProductImportError) as exc:
        run(pi.read_product_page("https://shop.example.in/p", transport=transport))
    assert "too large" in str(exc.value)


def test_photo_must_be_a_real_image(public_dns):
    ok = httpx.MockTransport(lambda request: httpx.Response(
        200, headers={"content-type": "image/png"}, content=PNG))
    raw, name = run(pi.fetch_product_photo("https://shop.example.in/img/renesa.png", transport=ok))
    assert raw == PNG and name == "renesa.png"
    html = httpx.MockTransport(lambda request: httpx.Response(
        200, headers={"content-type": "text/html"}, text="<html></html>"))
    with pytest.raises(ProductImportError):
        run(pi.fetch_product_photo("https://shop.example.in/img/renesa.png", transport=html))


# ---------------------------------------------------------------- routes
DESIGNER = {"user_id": "u_des", "org_id": "org_a", "name": "Riya",
            "permissions": ["quotations.read", "quotations.create", "quotations.update"]}
EMPLOYEE = {"user_id": "u_emp", "org_id": "org_a", "name": "Amit", "permissions": ["vendors.read"]}


def _png_bytes():
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), "white").save(buf, "PNG")
    return buf.getvalue()


class _Products:
    def __init__(self):
        self.rows = [{"id": "prd_1", "org_id": "org_a", "name": "BLDC fan", "images": [], "datasheets": []}]

    async def find_one(self, query, projection=None):
        for row in self.rows:
            if row["id"] == query["id"]:
                return {k: v for k, v in row.items() if k != "org_id"}
        return None

    async def update_one(self, query, update):
        for row in self.rows:
            if row["id"] == query["id"]:
                for field, entry in update.get("$push", {}).items():
                    row.setdefault(field, []).append(entry)
                row.update(update.get("$set", {}))
                return SimpleNamespace(modified_count=1)
        return SimpleNamespace(modified_count=0)


@pytest.fixture
def routes_env(monkeypatch, tmp_path):
    state = {"user": DESIGNER, "audits": []}

    async def who(*_a, **_k):
        return state["user"]

    async def record(actor, action, **kw):
        state["audits"].append(action)

    async def no_quota(_org):
        return None

    monkeypatch.setattr(products, "require_user", who)
    monkeypatch.setattr(products, "audit", record)
    monkeypatch.setattr(products, "tenant_storage_quota_bytes", no_quota)
    monkeypatch.setattr(products, "user_org_id", lambda u: u["org_id"])
    monkeypatch.setattr(products, "sdb", SimpleNamespace(products=_Products()))
    monkeypatch.setattr(lf, "STORAGE_ROOT", tmp_path)
    return SimpleNamespace(state=state, tmp=tmp_path, monkeypatch=monkeypatch)


def test_import_link_needs_manage_access_and_reports_errors_plainly(routes_env):
    async def fake_read(url, **_k):
        raise ProductImportError("The site refused automatic reading (it blocks robots).")
    routes_env.monkeypatch.setattr(products, "read_product_page", fake_read)
    body = products.LinkIn(url="https://shop.example.in/p/renesa")
    routes_env.state["user"] = EMPLOYEE
    with pytest.raises(HTTPException) as no:
        run(products.import_product_link(body, request=None))
    assert no.value.status_code == 403
    routes_env.state["user"] = DESIGNER
    with pytest.raises(HTTPException) as bad:
        run(products.import_product_link(body, request=None))
    assert bad.value.status_code == 422 and "refused automatic reading" in bad.value.detail


def test_import_link_returns_the_draft_and_saves_nothing(routes_env, public_dns):
    async def fake_read(url, **_k):
        return parse_product_page(JSON_LD_PAGE, url)
    routes_env.monkeypatch.setattr(products, "read_product_page", fake_read)
    draft = run(products.import_product_link(products.LinkIn(url="https://shop.example.in/p/renesa"), request=None))
    assert draft["name"] == "Atomberg Renesa+ 1200 mm BLDC Ceiling Fan" and draft["price"] == 2499.0
    assert routes_env.state["audits"] == ["product.link.read"]
    assert products.sdb.products.rows[0]["images"] == []          # nothing stored until the user saves


def test_image_from_link_is_stored_as_a_product_photo(routes_env):
    async def fake_photo(url, **_k):
        return _png_bytes(), "renesa.png"
    routes_env.monkeypatch.setattr(products, "fetch_product_photo", fake_photo)
    out = run(products.image_from_link("prd_1", products.LinkIn(url="https://shop.example.in/img/renesa.png"),
                                       request=None))
    assert [img["name"] for img in out["images"]] == ["renesa.png"]
    assert out["cover_url"] == f"/api/products/prd_1/files/{out['images'][0]['id']}"
    assert "storage_key" not in str(out)
    assert any(p.is_file() for p in routes_env.tmp.rglob("*.png"))
    assert routes_env.state["audits"] == ["product.file.add"]


def test_image_from_link_refuses_a_non_image_with_a_clear_message(routes_env):
    async def fake_photo(url, **_k):
        raise ProductImportError("That link is not a product page or a photo")
    routes_env.monkeypatch.setattr(products, "fetch_product_photo", fake_photo)
    with pytest.raises(HTTPException) as exc:
        run(products.image_from_link("prd_1", products.LinkIn(url="https://shop.example.in/p"), request=None))
    assert exc.value.status_code == 422 and "photo" in exc.value.detail
    assert products.sdb.products.rows[0]["images"] == []
