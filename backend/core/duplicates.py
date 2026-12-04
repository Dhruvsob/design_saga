"""Possible-duplicate detection for clients, vendors and leads.

A studio that adds "K.P.R. Associates" today and "KPR Associates Pvt Ltd" next
month ends up with two ledgers for one party. Before a record is added, the
screen asks the server whether a record with the same phone, email, GSTIN or
name already exists, and the person decides: open the existing one, or add
anyway. Nothing is ever blocked or merged automatically.

The functions here are pure (no database); routes/duplicates.py feeds them.
"""
import re
from typing import Iterable, Optional

# Words that do not tell two parties apart: legal forms and honorifics.
_NOISE_WORDS = {
    "pvt", "private", "ltd", "limited", "llp", "inc", "co", "company", "corp",
    "the", "ms", "m/s", "mr", "mrs", "miss", "dr", "shri", "smt", "sri",
    "and", "enterprises", "enterprise",
}

MAX_MATCHES = 5


def norm_phone(value) -> Optional[str]:
    """The last 10 digits, so +91 98250 12345, 098250-12345 and 9825012345 match.
    Fewer than 7 digits is not a usable phone number."""
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) < 7:
        return None
    return digits[-10:]


def norm_email(value) -> Optional[str]:
    email = str(value or "").strip().lower()
    return email if "@" in email else None


def norm_gstin(value) -> Optional[str]:
    gstin = re.sub(r"\s", "", str(value or "")).upper()
    return gstin if len(gstin) == 15 else None


def norm_name(value) -> Optional[str]:
    """Lower case, '&' read as 'and', punctuation and dots dropped (K.P.R. -> kpr),
    legal forms and honorifics removed."""
    text = str(value or "").lower().replace("&", " and ")
    text = re.sub(r"\b(m/s)\b", " ", text)
    text = re.sub(r"(?<=\b[a-z])\.(?=[a-z]\b)", "", text)    # K.P.R -> KPR
    text = re.sub(r"[^\w\s]", " ", text)
    words = [w for w in text.split() if w not in _NOISE_WORDS]
    joined = " ".join(words)
    # "k p r" (initials typed with spaces) reads the same as "kpr".
    if words and all(len(w) == 1 for w in words):
        joined = "".join(words)
    return joined or None


def keys_for(record: dict) -> dict:
    return {
        "phone": norm_phone(record.get("phone")),
        "email": norm_email(record.get("email")),
        "gstin": norm_gstin(record.get("gstin")),
        "name": norm_name(record.get("name")),
        "company": norm_name(record.get("company")),
    }


def find_matches(candidate: dict, rows: Iterable[dict], *, use_contacts: bool = True,
                 exclude_id: Optional[str] = None, kind: str = "") -> list:
    """Existing rows that look like the candidate, most matching fields first.

    ``use_contacts`` is False when the person may not read the stored phone
    numbers, emails and GSTINs; matching on them would let them probe for
    those values.
    Each result names what matched, never the stored contact values.
    """
    want = keys_for(candidate)
    names = {n for n in (want["name"], want["company"]) if n}
    out = []
    for row in rows:
        if exclude_id and row.get("id") == exclude_id:
            continue
        have = keys_for(row)
        matched = []
        if names and names & {n for n in (have["name"], have["company"]) if n}:
            matched.append("name")
        if use_contacts:
            if want["phone"] and want["phone"] == have["phone"]:
                matched.append("phone")
            if want["email"] and want["email"] == have["email"]:
                matched.append("email")
            if want["gstin"] and want["gstin"] == have["gstin"]:
                matched.append("gstin")
        if matched:
            out.append({
                "id": row.get("id"),
                "kind": kind,
                "name": row.get("name") or row.get("company") or "(no name)",
                "company": row.get("company") or None,
                "archived": bool(row.get("archived") or row.get("active") is False),
                "matched_on": matched,
            })
    out.sort(key=lambda m: (-len(m["matched_on"]), m["archived"], m["name"].lower()))
    return out[:MAX_MATCHES]
