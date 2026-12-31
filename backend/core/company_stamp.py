"""Programmatic circular company stamp / official seal generator.

Produces a crisp, transparent 600x600 RGBA PNG (rendered at 1200x1200 and
LANCZOS-downsampled) styled as a classic architectural studio rubber seal:
- Concentric double outer ring + fine inner ring
- Curved uppercase studio name along the top arc
- Curved location along the bottom arc (e.g. AHMEDABAD · GUJARAT)
- Side diamond separators at 3 o'clock and 9 o'clock
- Central double-ruled banner with customizable label (e.g. AUTHORISED SIGNATORY)
- Subtle inner monogram above and optional GSTIN line below

Uses only Pillow + standard Python stdlib so it works identically across
Linux containers, CI runners, and Windows without external services.
"""
from __future__ import annotations

import io
import math
import os
import re
from typing import Optional

from PIL import Image, ImageDraw, ImageFont

STAMP_INK_PRESETS = {
    "blue": "#1B3A7A",      # classic Indian studio rubber-stamp ink blue
    "taupe": "#5F5A4B",     # Design Saga signature warm taupe
    "charcoal": "#2C2C2C",  # editorial ink charcoal
    "crimson": "#8F2420",   # ceremonial seal crimson
}
DEFAULT_STAMP_INK = STAMP_INK_PRESETS["blue"]
DEFAULT_STAMP_LABEL = "AUTHORISED SIGNATORY"

_BOLD_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "C:/Windows/Fonts/georgiab.ttf",
)
_REG_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "C:/Windows/Fonts/georgia.ttf",
)


def _load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = _BOLD_FONT_CANDIDATES if bold else _REG_FONT_CANDIDATES
    for path in candidates:
        if os.path.isfile(path):
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _parse_hex(hex_color: Optional[str]) -> tuple[int, int, int]:
    raw = (hex_color or "").strip()
    if raw.lower() in STAMP_INK_PRESETS:
        raw = STAMP_INK_PRESETS[raw.lower()]
    raw = raw.lstrip("#")
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", raw):
        raw = DEFAULT_STAMP_INK.lstrip("#")
    return int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16)


def _initials(name: str) -> str:
    parts = [p for p in re.split(r"[^A-Za-z0-9]+", (name or "").strip()) if p]
    if not parts:
        return "DS"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[1][0]).upper()


def _draw_arc_text(
    canvas: Image.Image,
    text: str,
    center: tuple[int, int],
    radius: float,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    rgba: tuple[int, int, int, int],
    *,
    top: bool = True,
    max_span_deg: float = 136.0,
    stroke_width: int = 0,
) -> None:
    text = (text or "").strip().upper()
    if not text:
        return
    cx, cy = center
    dummy = ImageDraw.Draw(canvas)

    # Measure each glyph advance so letter spacing stays visually even.
    widths = []
    for ch in text:
        bbox = dummy.textbbox((0, 0), ch, font=font, stroke_width=stroke_width)
        adv = max(bbox[2] - bbox[0], font.size * 0.28 if hasattr(font, "size") else 10)
        if ch == " ":
            adv *= 0.9
        widths.append(adv)
    gap = (font.size * 0.16) if hasattr(font, "size") else 6
    total_len = sum(widths) + gap * max(0, len(text) - 1)
    span_rad = min(math.radians(max_span_deg), total_len / radius)
    scale = (span_rad * radius) / total_len if total_len > span_rad * radius else 1.0

    # Place characters symmetrically around -90 deg (top) or +90 deg (bottom).
    cur_arc = -span_rad / 2.0
    for ch, w in zip(text, widths):
        adv_rad = (w * scale) / radius
        mid = cur_arc + adv_rad / 2.0
        cur_arc += ((w + gap) * scale) / radius
        if ch == " ":
            continue

        if top:
            # Top arc reads left-to-right clockwise around 12 o'clock (-pi/2)
            theta = -math.pi / 2.0 + mid
            rot_deg = -math.degrees(mid)
        else:
            # Bottom arc reads left-to-right counter-clockwise around 6 o'clock (+pi/2)
            theta = math.pi / 2.0 - mid
            rot_deg = math.degrees(mid)

        px = cx + radius * math.cos(theta)
        py = cy + radius * math.sin(theta)

        pad = int((font.size if hasattr(font, "size") else 40) * 1.4) + 20
        tile = Image.new("RGBA", (pad * 2, pad * 2), (0, 0, 0, 0))
        td = ImageDraw.Draw(tile)
        td.text(
            (pad, pad),
            ch,
            font=font,
            fill=rgba,
            anchor="mm",
            stroke_width=stroke_width,
            stroke_fill=rgba,
        )
        rotated = tile.rotate(rot_deg, resample=Image.BICUBIC)
        canvas.alpha_composite(rotated, (int(round(px - pad)), int(round(py - pad))))


def _draw_diamond(draw: ImageDraw.ImageDraw, cx: float, cy: float, r: float, rgba: tuple[int, int, int, int]) -> None:
    draw.polygon([(cx, cy - r), (cx + r * 0.85, cy), (cx, cy + r), (cx - r * 0.85, cy)], fill=rgba)


def generate_stamp_png(
    name: str,
    *,
    location: Optional[str] = None,
    label: Optional[str] = None,
    gstin: Optional[str] = None,
    ink_color: Optional[str] = None,
    size: int = 600,
) -> bytes:
    """Return transparent RGBA PNG bytes for a crisp circular company seal."""
    clean_name = re.sub(r"\s+", " ", (name or "COMPANY").strip()).upper()[:32]
    clean_loc = re.sub(r"\s+", " ", (location or "INDIA").strip()).upper()[:34]
    clean_label = re.sub(r"\s+", " ", (label or DEFAULT_STAMP_LABEL).strip()).upper()[:28]
    clean_gstin = re.sub(r"\s+", "", (gstin or "").strip()).upper()[:20]

    r, g, b = _parse_hex(ink_color)
    # Realistic rubber-stamp opacity (~91%) so underlying signature/lines breathe naturally.
    ink = (r, g, b, 232)
    ink_soft = (r, g, b, 175)

    # Render at 2x resolution for crisp anti-aliased rings & curved glyphs.
    S = 1200
    cx = cy = S // 2
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Outer thick ring, crisp inset ring, and inner frame ring.
    draw.ellipse((46, 46, S - 46, S - 46), outline=ink, width=26)
    draw.ellipse((86, 86, S - 86, S - 86), outline=ink, width=7)
    draw.ellipse((248, 248, S - 248, S - 248), outline=ink, width=10)
    draw.ellipse((268, 268, S - 268, S - 268), outline=ink_soft, width=3)

    # Architectural compass tick marks around outer band (between r=514 and r=528)
    for deg in range(0, 360, 15):
        if deg in (0, 180):
            continue
        ang = math.radians(deg)
        r0 = 490 if deg % 90 == 0 else 498
        r1 = 508
        draw.line(
            [(cx + r0 * math.cos(ang), cy + r0 * math.sin(ang)),
             (cx + r1 * math.cos(ang), cy + r1 * math.sin(ang))],
            fill=ink_soft,
            width=4 if deg % 45 == 0 else 2,
        )

    # 3 o'clock & 9 o'clock diamond dividers separating upper & lower arcs.
    _draw_diamond(draw, cx - 432, cy, 20, ink)
    _draw_diamond(draw, cx + 432, cy, 20, ink)

    # Dynamic curved top name font sizing
    top_size = 96 if len(clean_name) <= 13 else (80 if len(clean_name) <= 20 else 64)
    top_font = _load_font(top_size, bold=True)
    _draw_arc_text(img, clean_name, (cx, cy), 432, top_font, ink, top=True, max_span_deg=142.0, stroke_width=1)

    loc_size = 64 if len(clean_loc) <= 20 else 50
    loc_font = _load_font(loc_size, bold=True)
    _draw_arc_text(img, clean_loc, (cx, cy), 432, loc_font, ink, top=False, max_span_deg=138.0, stroke_width=0)

    # Central horizontal double-ruled band for AUTHORISED SIGNATORY / OFFICIAL SEAL
    band_top = cy - 72
    band_bot = cy + 72
    draw.rectangle((146, band_top, S - 146, band_bot), fill=(255, 255, 255, 180))
    draw.line((138, band_top, S - 138, band_top), fill=ink, width=10)
    draw.line((154, band_top + 14, S - 154, band_top + 14), fill=ink_soft, width=3)
    draw.line((138, band_bot, S - 138, band_bot), fill=ink, width=10)
    draw.line((154, band_bot - 14, S - 154, band_bot - 14), fill=ink_soft, width=3)

    # Center band text — auto-shrink to always fit inside the band cleanly
    label_font_sz = 64
    label_font = _load_font(label_font_sz, bold=True)
    while label_font_sz > 28:
        bb = draw.textbbox((0, 0), clean_label, font=label_font, stroke_width=1)
        if (bb[2] - bb[0]) <= (S - 340):
            break
        label_font_sz -= 3
        label_font = _load_font(label_font_sz, bold=True)
    draw.text((cx, cy), clean_label, font=label_font, fill=ink, anchor="mm", stroke_width=1, stroke_fill=ink)

    # Upper inner monogram (subtle architectural crest box)
    mono = _initials(clean_name)
    mono_font = _load_font(92, bold=True)
    draw.text((cx, cy - 166), mono, font=mono_font, fill=ink, anchor="mm", stroke_width=1, stroke_fill=ink)
    draw.line((cx - 72, cy - 108, cx + 72, cy - 108), fill=ink_soft, width=4)
    _draw_diamond(draw, cx, cy - 242, 10, ink_soft)

    # Lower inner sub-line: GSTIN if provided, else EST. / OFFICIAL SEAL micro mark
    sub_text = f"GSTIN: {clean_gstin}" if clean_gstin else "OFFICIAL SEAL"
    sub_font = _load_font(36 if clean_gstin else 38, bold=True)
    while sub_font.size > 22 if hasattr(sub_font, "size") else False:
        bb = draw.textbbox((0, 0), sub_text, font=sub_font)
        if (bb[2] - bb[0]) <= 460:
            break
        sub_font = _load_font(sub_font.size - 2, bold=True)
    draw.text((cx, cy + 150), sub_text, font=sub_font, fill=ink, anchor="mm")
    _draw_diamond(draw, cx, cy + 216, 10, ink_soft)

    # Downsample cleanly to print-ready size
    target = max(240, min(1000, int(size)))
    final = img.resize((target, target), Image.LANCZOS)
    buf = io.BytesIO()
    final.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def stamp_location_from_org(org: Optional[dict]) -> str:
    addr = (org or {}).get("address") or {}
    parts = [str(addr.get("city") or "").strip(), str(addr.get("state") or "").strip()]
    joined = " · ".join(p for p in parts if p)
    if joined:
        return joined
    country = str(addr.get("country") or "").strip()
    return country or "INDIA"
