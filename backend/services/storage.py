"""Emergent Object Storage adapter.

Thin wrapper around the Emergent objstore v1 API. One session-scoped
`storage_key` is fetched at startup (or on-demand) and reused for every
subsequent request. All paths are prefixed with `APP_NAME` to isolate this
tenant's data from other apps sharing the platform.

Public helpers:
- `init_storage()`      – fetch a session key (idempotent)
- `put_object(...)`     – upload raw bytes at a given logical path
- `get_object(...)`     – fetch raw bytes back
- `upload_data_url(...)`- convenience for browser data-URL uploads
"""
import base64
import io
import logging
import os
import re
import uuid
from pathlib import Path
from typing import Optional, Tuple

import requests

logger = logging.getLogger("storage")

STORAGE_URL = "https://integrations.emergentagent.com/objstore/api/v1/storage"
APP_NAME = "designsaga-erp"
_EMERGENT_KEY: Optional[str] = os.environ.get("EMERGENT_LLM_KEY")

_storage_key: Optional[str] = None


MIME_TO_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "application/pdf": "pdf",
}

MAX_LOGO_BYTES = 2 * 1024 * 1024   # 2MB decoded
# SVG is intentionally excluded: it is an active document format (script,
# external references) and cannot be safely sanitised server-side here.
ALLOWED_LOGO_MIME = {"image/png", "image/jpeg", "image/jpg", "image/webp"}
LOGO_PATH_RE = re.compile(r"^" + re.escape("designsaga-erp") + r"/org-logos/[A-Za-z0-9_-]{1,64}/[a-f0-9]{32}\.(png|jpg|webp)$")
# Signatures and stamps live apart from logos and are never served by the public logo proxy.
SIGNATURE_PATH_RE = re.compile(r"^" + re.escape("designsaga-erp") + r"/org-signatures/[A-Za-z0-9_-]{1,64}/[a-f0-9]{32}\.png$")
STAMP_PATH_RE = re.compile(r"^" + re.escape("designsaga-erp") + r"/org-stamps/[A-Za-z0-9_-]{1,64}/[a-f0-9]{32}\.png$")


def sniff_image_mime(raw: bytes) -> Optional[str]:
    """Return the real image type from magic bytes (None if not a raster image)."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def validate_logo_bytes(raw: bytes, declared_mime: str) -> str:
    if not raw:
        raise ValueError("Empty file")
    if len(raw) > MAX_LOGO_BYTES:
        raise ValueError(f"File too large: {len(raw)}B > {MAX_LOGO_BYTES}B")
    real = sniff_image_mime(raw)
    declared = "image/jpeg" if declared_mime == "image/jpg" else declared_mime
    if not real or real != declared:
        raise ValueError("File content does not match an allowed image type (PNG, JPEG, WebP)")
    return real


LOGO_MAX_SIDE = 1200        # px; plenty for a 25 mm print logo at 300 dpi
LOGO_MAX_PIXELS = 60_000_000  # refuse decompression bombs before decoding


def normalize_logo(raw: bytes) -> Tuple[bytes, str]:
    """Trim empty margins and cap the size of an uploaded logo.

    Logos are often exported on a large square canvas with wide plain
    borders (e.g. 6250x6250 with the artwork in the middle), which makes them
    render tiny in the app and PDFs. The border colour is taken from the four
    corners (transparent or a near-uniform solid); everything matching it at
    the edges is cropped, a small even margin is kept, and the result is
    stored as PNG no larger than LOGO_MAX_SIDE. Colours and the artwork
    itself are never altered.
    """
    import io
    from PIL import Image, ImageChops

    with Image.open(io.BytesIO(raw)) as probe:
        if probe.width * probe.height > LOGO_MAX_PIXELS:
            raise ValueError("Logo image dimensions are too large")
    with Image.open(io.BytesIO(raw)) as img:
        img.load()
        rgba = img.convert("RGBA")
    w, h = rgba.size
    corners = [rgba.getpixel(p) for p in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1))]
    bbox = None
    if all(c[3] < 16 for c in corners):
        bbox = rgba.getchannel("A").point(lambda v: 255 if v >= 16 else 0).getbbox()
    else:
        base = corners[0]
        if all(max(abs(c[i] - base[i]) for i in range(4)) <= 24 for c in corners):
            bg = Image.new("RGBA", rgba.size, base)
            diff = ImageChops.difference(rgba, bg).convert("L").point(lambda v: 255 if v > 24 else 0)
            bbox = diff.getbbox()
    if bbox:
        x0, y0, x1, y1 = bbox
        pad = max(2, round(max(x1 - x0, y1 - y0) * 0.04))
        rgba = rgba.crop((max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)))
    if max(rgba.size) > LOGO_MAX_SIDE:
        scale = LOGO_MAX_SIDE / max(rgba.size)
        rgba = rgba.resize((max(1, round(rgba.width * scale)), max(1, round(rgba.height * scale))),
                           Image.LANCZOS)
    out = io.BytesIO()
    rgba.save(out, "PNG", optimize=True)
    return out.getvalue(), "image/png"


def init_storage(force: bool = False) -> Optional[str]:
    """Fetch (or return cached) session storage key.

    Returns None if the Emergent key is unset – callers may then fall back to
    storing the payload inline. Failures are logged but never raised so the
    ERP keeps working even if object storage is temporarily unavailable.
    """
    global _storage_key
    if _storage_key and not force:
        return _storage_key
    key = _EMERGENT_KEY or os.environ.get("EMERGENT_LLM_KEY")
    if not key:
        logger.warning("EMERGENT_LLM_KEY missing – object storage disabled")
        return None
    try:
        resp = requests.post(f"{STORAGE_URL}/init",
                             json={"emergent_key": key}, timeout=15)
        resp.raise_for_status()
        _storage_key = resp.json()["storage_key"]
        return _storage_key
    except Exception as e:  # noqa: BLE001
        logger.error(f"Storage init failed: {e}")
        return None


_LOCAL_EXT_MIME = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


def _local_branding_path(path: str) -> Optional[Path]:
    """Local, backed-up location for logo/signature/stamp objects (strict path allowlist)."""
    if not (LOGO_PATH_RE.match(path or "") or SIGNATURE_PATH_RE.match(path or "") or STAMP_PATH_RE.match(path or "")):
        return None
    root = Path(os.environ.get("FILE_STORAGE_ROOT", "/data/files")) / "branding"
    target = (root / path).resolve()
    if root.resolve() not in target.parents:
        return None
    return target


def _put_local(path: str, data: bytes) -> dict:
    target = _local_branding_path(path)
    if target is None:
        raise RuntimeError("Object storage not initialised")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, target)
    return {"path": path, "size": len(data), "backend": "local"}


def put_object(path: str, data: bytes, content_type: str) -> dict:
    key = init_storage()
    if not key:
        # Self-hosted deployments without the external object store keep
        # logos on the persistent file volume (included in backups).
        return _put_local(path, data)
    resp = requests.put(
        f"{STORAGE_URL}/objects/{path}",
        headers={"X-Storage-Key": key, "Content-Type": content_type},
        data=data, timeout=60,
    )
    if resp.status_code == 403:
        # Session expired – refresh and retry once.
        init_storage(force=True)
        key = _storage_key
        resp = requests.put(
            f"{STORAGE_URL}/objects/{path}",
            headers={"X-Storage-Key": key, "Content-Type": content_type},
            data=data, timeout=60,
        )
    resp.raise_for_status()
    return resp.json()


def get_object(path: str) -> Tuple[bytes, str]:
    local = _local_branding_path(path)
    if local is not None and local.is_file():
        return local.read_bytes(), _LOCAL_EXT_MIME.get(local.suffix.lstrip("."), "application/octet-stream")
    key = init_storage()
    if not key:
        raise RuntimeError("Object storage not initialised")
    resp = requests.get(
        f"{STORAGE_URL}/objects/{path}",
        headers={"X-Storage-Key": key}, timeout=30,
    )
    if resp.status_code == 403:
        init_storage(force=True)
        key = _storage_key
        resp = requests.get(
            f"{STORAGE_URL}/objects/{path}",
            headers={"X-Storage-Key": key}, timeout=30,
        )
    resp.raise_for_status()
    return resp.content, resp.headers.get("Content-Type", "application/octet-stream")


_DATA_URL_RE = re.compile(r"^data:(?P<mime>[^;]+);base64,(?P<data>.+)$", re.DOTALL)


def parse_data_url(data_url: str) -> Tuple[bytes, str]:
    """Decode a browser `data:<mime>;base64,<...>` URL to (bytes, mime)."""
    m = _DATA_URL_RE.match(data_url or "")
    if not m:
        raise ValueError("Invalid data URL")
    mime = m.group("mime").lower()
    try:
        raw = base64.b64decode(m.group("data"))
    except Exception as e:
        raise ValueError(f"base64 decode failed: {e}")
    return raw, mime


def upload_data_url(data_url: str, folder: str, owner_id: str,
                    allowed_mimes: Optional[set] = None,
                    max_bytes: int = MAX_LOGO_BYTES) -> dict:
    """Upload a data URL to object storage.

    Returns a dict: {path, mime, size, object_url}
    Raises ValueError on invalid input.
    """
    raw, mime = parse_data_url(data_url)
    if allowed_mimes and mime not in allowed_mimes:
        raise ValueError(f"Content type {mime} not allowed")
    if len(raw) > max_bytes:
        raise ValueError(f"File too large: {len(raw)}B > {max_bytes}B")
    if allowed_mimes is ALLOWED_LOGO_MIME:
        mime = validate_logo_bytes(raw, mime)
        try:
            raw, mime = normalize_logo(raw)
        except ValueError:
            raise
        except Exception as e:  # noqa: BLE001 - undecodable image
            raise ValueError("The logo image could not be read") from e

    ext = MIME_TO_EXT.get(mime, "bin")
    path = f"{APP_NAME}/{folder}/{owner_id}/{uuid.uuid4().hex}.{ext}"
    result = put_object(path, raw, mime)
    return {
        "path": result.get("path", path),
        "mime": mime,
        "size": result.get("size", len(raw)),
        "etag": result.get("etag"),
    }


def normalize_signature(raw: bytes) -> bytes:
    """Signature photo/scan/drawing -> transparent PNG trimmed to the ink.

    Drawings from the pad (Apple Pencil) arrive transparent. Photos or scans on
    white paper get their near-white background made transparent so the
    signature sits cleanly over the PDF. Size is capped like logos.
    """
    from PIL import Image
    with Image.open(io.BytesIO(raw)) as probe:
        if probe.width * probe.height > LOGO_MAX_PIXELS:
            raise ValueError("Image is too large")
    with Image.open(io.BytesIO(raw)) as img:
        img.load()
        rgba = img.convert("RGBA")
    alpha = rgba.getchannel("A")
    if alpha.getextrema()[0] >= 250:            # no transparency: paper background
        grey = rgba.convert("L")
        # ink = darker than the paper; soft edge between 200 and 235
        mask = grey.point(lambda v: 255 if v < 200 else (0 if v > 235 else int((235 - v) * 255 / 35)))
        rgba.putalpha(mask)
    bbox = rgba.getchannel("A").point(lambda v: 255 if v >= 24 else 0).getbbox()
    if not bbox:
        raise ValueError("The signature is empty")
    x0, y0, x1, y1 = bbox
    pad = 6
    rgba = rgba.crop((max(0, x0 - pad), max(0, y0 - pad), min(rgba.width, x1 + pad), min(rgba.height, y1 + pad)))
    if max(rgba.size) > LOGO_MAX_SIDE:
        scale = LOGO_MAX_SIDE / max(rgba.size)
        rgba = rgba.resize((max(1, round(rgba.width * scale)), max(1, round(rgba.height * scale))), Image.LANCZOS)
    out = io.BytesIO()
    rgba.save(out, "PNG", optimize=True)
    return out.getvalue()


def upload_signature_data_url(data_url: str, owner_id: str) -> dict:
    raw, mime = parse_data_url(data_url)
    if mime not in ALLOWED_LOGO_MIME:
        raise ValueError("Use a PNG, JPEG or WebP image, or draw the signature")
    validate_logo_bytes(raw, mime)
    try:
        png = normalize_signature(raw)
    except ValueError:
        raise
    except Exception as e:  # noqa: BLE001 - undecodable image
        raise ValueError("The signature image could not be read") from e
    path = f"{APP_NAME}/org-signatures/{owner_id}/{uuid.uuid4().hex}.png"
    result = put_object(path, png, "image/png")
    return {"path": result.get("path", path), "size": len(png)}


def upload_stamp_data_url(data_url: str, owner_id: str) -> dict:
    raw, mime = parse_data_url(data_url)
    if mime not in ALLOWED_LOGO_MIME:
        raise ValueError("Use a PNG, JPEG or WebP image for the stamp")
    validate_logo_bytes(raw, mime)
    try:
        png = normalize_signature(raw)
    except ValueError:
        raise
    except Exception as e:  # noqa: BLE001 - undecodable image
        raise ValueError("The stamp image could not be read") from e
    path = f"{APP_NAME}/org-stamps/{owner_id}/{uuid.uuid4().hex}.png"
    result = put_object(path, png, "image/png")
    return {"path": result.get("path", path), "size": len(png)}


def save_generated_stamp_png(png_bytes: bytes, owner_id: str) -> dict:
    if not png_bytes or not png_bytes.startswith(b"\x89PNG"):
        raise ValueError("Generated stamp must be a PNG")
    path = f"{APP_NAME}/org-stamps/{owner_id}/{uuid.uuid4().hex}.png"
    result = put_object(path, png_bytes, "image/png")
    return {"path": result.get("path", path), "size": len(png_bytes)}
