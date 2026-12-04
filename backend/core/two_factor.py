"""Two-step sign-in with an authenticator app (owner, 2026-12-04).

Time-based one-time codes (TOTP, RFC 6238): HMAC-SHA1, 6 digits, a new code
every 30 seconds. Google Authenticator, Microsoft Authenticator, Authy, 1Password
and every other authenticator app use this standard, so no paid service and no
extra library is needed.

What is stored, per person (collection `user_two_factor`):
  * the 160-bit secret, encrypted (Fernet) with a key derived from the server's
    AUDIT_HMAC_KEY under its own label, so a database copy or backup alone
    cannot produce codes;
  * the last 30-second step a code was accepted for, so a code is used once;
  * ten one-time recovery codes, as SHA-256 hashes only.

A sign-in that passed the password but still needs the code holds a short-lived
challenge (collection `two_factor_challenges`): a random 256-bit value whose
SHA-256 hash is stored, valid for 5 minutes, at most 5 wrong codes. No session
exists until the code is right.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import struct
import time
from typing import Optional
from urllib.parse import quote

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

DIGITS = 6
PERIOD = 30
WINDOW = 1                       # accept the previous and next code too (clock drift)
SECRET_BYTES = 20                # 160 bits, as RFC 4226 recommends
RECOVERY_COUNT = 10
RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"     # no 0/o, 1/l/i
CHALLENGE_SECONDS = 5 * 60
CHALLENGE_MAX_ATTEMPTS = 5
SETUP_SECONDS = 10 * 60
ISSUER = "Gamaa ERP"
_KEY_INFO = b"gamaa two-step sign-in secret v1"


class TwoFactorUnavailable(RuntimeError):
    """The server has no key to protect authenticator secrets."""


# ------------------------------------------------------------------ codes
def new_secret() -> str:
    """A new base32 secret, without padding (32 characters)."""
    return base64.b32encode(secrets.token_bytes(SECRET_BYTES)).decode("ascii").rstrip("=")


def _secret_bytes(secret: str) -> bytes:
    clean = "".join(str(secret or "").split()).upper()
    return base64.b32decode(clean + "=" * (-len(clean) % 8))


def code_at(secret: str, step: int) -> str:
    """The code for one 30-second step (RFC 4226 dynamic truncation)."""
    digest = hmac.new(_secret_bytes(secret), struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(value % (10 ** DIGITS)).zfill(DIGITS)


def current_step(at: Optional[float] = None) -> int:
    return int((time.time() if at is None else at) // PERIOD)


def clean_code(code: str) -> str:
    """Digits only, so '123 456' and '123-456' are read as typed."""
    return "".join(ch for ch in str(code or "") if ch.isdigit())


def matching_step(secret: str, code: str, at: Optional[float] = None) -> Optional[int]:
    """The step the code belongs to, within the drift window, or None."""
    typed = clean_code(code)
    if len(typed) != DIGITS:
        return None
    now = current_step(at)
    found = None
    for step in range(now - WINDOW, now + WINDOW + 1):
        # Check every step without stopping early, so timing says nothing.
        if hmac.compare_digest(code_at(secret, step), typed):
            found = step
    return found


def otpauth_uri(secret: str, account: str, issuer: str = ISSUER) -> str:
    """The link an authenticator app reads (also what a QR code would hold)."""
    label = quote(f"{issuer}:{account}", safe="")
    return (f"otpauth://totp/{label}?secret={secret}&issuer={quote(issuer, safe='')}"
            f"&algorithm=SHA1&digits={DIGITS}&period={PERIOD}")


def grouped(secret: str) -> str:
    """'ABCD EFGH IJKL …' for typing into an app by hand."""
    return " ".join(secret[i:i + 4] for i in range(0, len(secret), 4))


# ------------------------------------------------------------------ recovery codes
def new_recovery_codes(count: int = RECOVERY_COUNT) -> list[str]:
    """'abcd-efgh' style codes, about 40 bits each."""
    out = []
    for _ in range(count):
        raw = "".join(secrets.choice(RECOVERY_ALPHABET) for _ in range(8))
        out.append(f"{raw[:4]}-{raw[4:]}")
    return out


def clean_recovery(code: str) -> str:
    return "".join(ch for ch in str(code or "").lower() if ch.isalnum())


def recovery_hash(code: str) -> str:
    return hashlib.sha256(b"gamaa-recovery-v1:" + clean_recovery(code).encode("ascii", "ignore")).hexdigest()


def looks_like_recovery(code: str) -> bool:
    """Recovery codes have 8 characters; app codes have 6 digits."""
    return len(clean_recovery(code)) == 8


# ------------------------------------------------------------------ challenge
def new_challenge() -> tuple[str, str]:
    """(value for the browser, hash to store)."""
    value = secrets.token_urlsafe(32)
    return value, challenge_hash(value)


def challenge_hash(value: str) -> str:
    return hashlib.sha256(b"gamaa-2fa-challenge:" + str(value or "").encode("utf-8")).hexdigest()


# ------------------------------------------------------------------ secret at rest
def _fernet() -> Fernet:
    master = os.environ.get("AUDIT_HMAC_KEY", "")
    if len(master) < 16:
        raise TwoFactorUnavailable("Two-step sign-in is not available on this server yet (no server key).")
    key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=_KEY_INFO).derive(master.encode("utf-8"))
    return Fernet(base64.urlsafe_b64encode(key))


def available() -> bool:
    try:
        _fernet()
        return True
    except TwoFactorUnavailable:
        return False


def seal(secret: str) -> str:
    return _fernet().encrypt(secret.encode("ascii")).decode("ascii")


def unseal(token: str) -> str:
    try:
        return _fernet().decrypt(str(token or "").encode("ascii")).decode("ascii")
    except (InvalidToken, ValueError, TypeError) as exc:
        raise TwoFactorUnavailable("The saved authenticator key cannot be read. Ask an admin to reset two-step sign-in.") from exc
