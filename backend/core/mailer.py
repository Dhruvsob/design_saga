"""Outgoing email for reminders: a plain SMTP account set up on the server.

Free to run: Gmail, or any mail host that offers SMTP, works. Gmail needs an
app password (Google Account > Security > 2-Step Verification > App passwords).
Nothing is sent unless EMAIL_REMINDERS_ENABLED is true and SMTP_HOST and
SMTP_FROM_EMAIL are both set. Credentials come only from environment variables;
they are never returned by the API and never written to logs.

Environment:
  EMAIL_REMINDERS_ENABLED  true to send reminder emails (default false)
  SMTP_HOST                mail server, e.g. smtp.gmail.com
  SMTP_PORT                587 (STARTTLS, the default) or 465 (implicit TLS)
  SMTP_SECURITY            starttls (default), ssl, or none (a local relay only)
  SMTP_USERNAME            login name, usually the sender address
  SMTP_PASSWORD            SMTP or app password
  SMTP_FROM_EMAIL          sender address
  SMTP_FROM_NAME           sender display name (default "Gamaa ERP")
  SMTP_TIMEOUT_SECONDS     connection timeout (default 20)
"""
from __future__ import annotations

import os
import re
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from typing import Callable, Optional

ADDRESS_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$")
MAX_BODY_CHARS = 20_000
SECURITY_MODES = ("starttls", "ssl", "none")


class MailError(Exception):
    """A message could not be sent. The text is safe to show and to store."""


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def configured() -> bool:
    """True when a mail host and a sender address are set (a manual test may run)."""
    return bool(_env("SMTP_HOST") and _env("SMTP_FROM_EMAIL"))


def enabled() -> bool:
    """True when reminder emails are switched on and the mail host is set."""
    return _env("EMAIL_REMINDERS_ENABLED").lower() in {"1", "true", "yes", "on"} and configured()


def valid_address(value) -> bool:
    text = str(value or "").strip()
    return 3 <= len(text) <= 254 and bool(ADDRESS_RE.match(text))


def masked_address(value) -> str:
    """j***@example.com: enough to recognise the inbox, not enough to copy it."""
    text = str(value or "")
    if "@" not in text:
        return ""
    name, _, domain = text.partition("@")
    return f"{name[:1]}***@{domain}"


def clean_line(value, limit: int) -> str:
    """One line of text: no line breaks or control characters, bounded length."""
    return re.sub(r"[\x00-\x1f\x7f]+", " ", str(value or "")).strip()[:limit]


def build_message(to_address: str, subject: str, body: str) -> EmailMessage:
    """A plain-text message. Header values are stripped of line breaks, so a
    title cannot add headers. Auto-Submitted marks it as machine-generated."""
    sender = _env("SMTP_FROM_EMAIL")
    msg = EmailMessage()
    msg["From"] = formataddr((clean_line(_env("SMTP_FROM_NAME") or "Gamaa ERP", 80), sender))
    msg["To"] = clean_line(to_address, 254)
    msg["Subject"] = clean_line(subject, 160)
    msg["Date"] = formatdate(localtime=False, usegmt=True)
    msg["Message-ID"] = make_msgid(domain=sender.rpartition("@")[2] or None)
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(str(body or "")[:MAX_BODY_CHARS])
    return msg


def send(msg: EmailMessage, *, transport: Optional[Callable[[EmailMessage], None]] = None) -> None:
    """Send one message over SMTP. `transport` replaces the connection (tests use it)."""
    if transport is not None:
        transport(msg)
        return
    if not configured():
        raise MailError("Email is not set up on this server yet")
    security = (_env("SMTP_SECURITY") or "starttls").lower()
    if security not in SECURITY_MODES:
        raise MailError("SMTP_SECURITY must be starttls, ssl or none")
    try:
        host = _env("SMTP_HOST")
        port = int(_env("SMTP_PORT") or (465 if security == "ssl" else 587))
        timeout = float(_env("SMTP_TIMEOUT_SECONDS") or 20)
        context = ssl.create_default_context()
        if security == "ssl":
            server = smtplib.SMTP_SSL(host, port, timeout=timeout, context=context)
        else:
            server = smtplib.SMTP(host, port, timeout=timeout)
        with server:
            if security == "starttls":
                server.starttls(context=context)
            username = _env("SMTP_USERNAME")
            if username:
                server.login(username, os.environ.get("SMTP_PASSWORD") or "")
            server.send_message(msg)
    except (smtplib.SMTPException, OSError, ValueError) as exc:
        # Server replies can echo credentials or addresses, so keep only the type.
        raise MailError(f"The mail server did not accept the message ({type(exc).__name__})") from exc
