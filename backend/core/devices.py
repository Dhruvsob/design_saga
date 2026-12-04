"""Signed-in devices (2026-12-04): where an account is signed in, so a person can
spot a phone or laptop they no longer use and sign it out.

Each browser sign-in is one row in ``user_sessions``. The row's token digest
stays on the server; the screen gets a short id derived from it. No IP address
is stored: the browser and system are enough to recognise a device.
"""
import hashlib
from datetime import timedelta

# The session row notes when it was last used at most this often, so an
# active screen costs one small write every few minutes, not one per request.
TOUCH_EVERY = timedelta(minutes=5)
USER_AGENT_MAX = 300

# Order matters: Edge, Opera and Samsung Internet also say "Chrome", and
# Chrome says "Safari"; an iPhone says "like Mac OS X" and Android says "Linux".
_BROWSERS = (
    ("Edg/", "Edge"), ("EdgA/", "Edge"), ("EdgiOS/", "Edge"), ("OPR/", "Opera"),
    ("SamsungBrowser/", "Samsung Internet"), ("FxiOS/", "Firefox"), ("Firefox/", "Firefox"),
    ("CriOS/", "Chrome"), ("Chrome/", "Chrome"), ("Safari/", "Safari"),
)
_SYSTEMS = (
    ("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Windows", "Windows"),
    ("CrOS", "Chromebook"), ("Mac OS X", "Mac"), ("Macintosh", "Mac"), ("Linux", "Linux"),
)


def device_label(user_agent) -> str:
    """'Chrome on Windows', 'Safari on iPhone', or a plain fallback."""
    ua = str(user_agent or "")
    if not ua:
        return "Unknown device"
    browser = next((name for key, name in _BROWSERS if key in ua), None)
    system = next((name for key, name in _SYSTEMS if key in ua), None)
    if browser and system:
        return f"{browser} on {system}"
    return browser or system or "Other device"


def is_phone(user_agent) -> bool:
    ua = str(user_agent or "")
    return any(key in ua for key in ("iPhone", "Android", "Mobile"))


def session_public_id(token_digest: str) -> str:
    """A stable id for one session that reveals nothing about its token."""
    return hashlib.sha256(f"device:{token_digest}".encode("utf-8")).hexdigest()[:20]


def clean_user_agent(value) -> str:
    return str(value or "")[:USER_AGENT_MAX]
