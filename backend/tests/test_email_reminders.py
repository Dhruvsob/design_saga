"""Reminder emails: SMTP settings, the outbox, per-person grouping, retries, the
daily cap, opt-outs, and the timing rules for calendar and document reminders.

The mail server is never contacted: `transport=` captures messages instead.
The database is an in-memory stand-in for the few collections these paths use.
"""
import asyncio
import copy
from datetime import date, datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

import core.email_outbox as email_outbox
import core.mailer as mailer
import core.notifications as notifications
import core.personal_reminders as personal_reminders
from routes.notifications import _preference_response

IST = ZoneInfo("Asia/Kolkata")
EMAIL_ENV = (
    "EMAIL_REMINDERS_ENABLED", "SMTP_HOST", "SMTP_FROM_EMAIL", "SMTP_FROM_NAME", "SMTP_USERNAME",
    "SMTP_PASSWORD", "SMTP_SECURITY", "SMTP_PORT", "EMAIL_DAILY_LIMIT_PER_PERSON", "APP_BASE_URL",
)


# ---------------------------------------------------------------- in-memory database
def _match(doc, query):
    for key, cond in (query or {}).items():
        if key == "$or":
            if not any(_match(doc, alternative) for alternative in cond):
                return False
            continue
        value = doc.get(key)
        if isinstance(cond, dict) and any(str(op).startswith("$") for op in cond):
            for op, arg in cond.items():
                if op == "$in" and value not in arg:
                    return False
                if op == "$nin" and value in arg:
                    return False
                if op == "$ne" and value == arg:
                    return False
                if op == "$lt" and not (value is not None and value < arg):
                    return False
                if op == "$lte" and not (value is not None and value <= arg):
                    return False
                if op == "$gte" and not (value is not None and value >= arg):
                    return False
                if op == "$exists" and (value is not None) != bool(arg):
                    return False
        elif value != cond:
            return False
    return True


def _apply(doc, update, inserting=False):
    for key, value in (update.get("$set") or {}).items():
        doc[key] = copy.deepcopy(value)
    if inserting:
        for key, value in (update.get("$setOnInsert") or {}).items():
            doc[key] = copy.deepcopy(value)
    for key, value in (update.get("$inc") or {}).items():
        doc[key] = (doc.get(key) or 0) + value


class _Cursor:
    def __init__(self, rows):
        self._rows = rows

    def __aiter__(self):
        self._it = iter(copy.deepcopy(self._rows))
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration

    async def to_list(self, n=None):
        return copy.deepcopy(self._rows[:n] if n else self._rows)


class _Collection:
    def __init__(self):
        self.rows = []

    def _matching(self, query):
        return [row for row in self.rows if _match(row, query)]

    def find(self, query=None, projection=None):
        return _Cursor(self._matching(query))

    async def find_one(self, query=None, projection=None):
        rows = self._matching(query)
        return copy.deepcopy(rows[0]) if rows else None

    async def find_one_and_update(self, query, update, projection=None):
        for row in self.rows:
            if _match(row, query):
                _apply(row, update)
                return copy.deepcopy(row)
        return None

    async def insert_many(self, docs, ordered=True):
        for doc in docs:
            self.rows.append(copy.deepcopy(dict(doc)))
        return SimpleNamespace(inserted_ids=[])

    async def update_one(self, query, update, upsert=False):
        for row in self.rows:
            if _match(row, query):
                _apply(row, update)
                return SimpleNamespace(matched_count=1, modified_count=1, upserted_id=None)
        if upsert:
            new = {k: v for k, v in query.items() if not k.startswith("$") and not isinstance(v, dict)}
            _apply(new, update, inserting=True)
            self.rows.append(new)
            return SimpleNamespace(matched_count=0, modified_count=0, upserted_id=new.get("dedup_id", "new"))
        return SimpleNamespace(matched_count=0, modified_count=0, upserted_id=None)

    async def update_many(self, query, update):
        count = 0
        for row in self.rows:
            if _match(row, query):
                _apply(row, update)
                count += 1
        return SimpleNamespace(modified_count=count)

    async def count_documents(self, query):
        return len(self._matching(query))

    async def delete_many(self, query):
        keep = [row for row in self.rows if not _match(row, query)]
        deleted = len(self.rows) - len(keep)
        self.rows = keep
        return SimpleNamespace(deleted_count=deleted)


class _FakeDB:
    def __init__(self):
        self.users = _Collection()
        self.notification_preferences = _Collection()
        self.notifications = _Collection()
        self.email_outbox = _Collection()


@pytest.fixture(autouse=True)
def _clean_email_env(monkeypatch):
    for name in EMAIL_ENV:
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def fake(monkeypatch):
    database = _FakeDB()
    monkeypatch.setattr(notifications, "db", database)
    monkeypatch.setattr(email_outbox, "db", database)
    database.users.rows.append({"user_id": "u1", "org_id": "org1", "email": "ana@example.com",
                                "name": "Ana Rao", "is_active": True, "approval_status": "approved"})
    return database


def _enable(monkeypatch):
    monkeypatch.setenv("EMAIL_REMINDERS_ENABLED", "true")
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    monkeypatch.setenv("APP_BASE_URL", "https://gamaa.in")


def _emit(user_ids, kind, title, **kwargs):
    return asyncio.run(notifications.emit(user_ids, kind, title, kwargs.pop("body", ""), **kwargs))


# ---------------------------------------------------------------- SMTP and message building
def test_message_is_plain_text_and_cannot_add_headers(monkeypatch):
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    msg = mailer.build_message("ana@example.com", "Task due today\r\nBcc: victim@example.com", "Hello\n- item")
    assert msg["Subject"] == "Task due today Bcc: victim@example.com"
    assert msg.get_all("Bcc") is None
    assert msg["Auto-Submitted"] == "auto-generated"
    assert msg.get_content_type() == "text/plain"


def test_smtp_failure_is_reported_without_credentials(monkeypatch):
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    monkeypatch.setenv("SMTP_USERNAME", "reminders@example.com")
    monkeypatch.setenv("SMTP_PASSWORD", "hunter2-secret")

    class _Unreachable:
        def __init__(self, *args, **kwargs):
            raise OSError("cannot log in as reminders@example.com with hunter2-secret")

    monkeypatch.setattr(mailer.smtplib, "SMTP", _Unreachable)
    msg = mailer.build_message("ana@example.com", "Subject", "Body")
    with pytest.raises(mailer.MailError) as err:
        mailer.send(msg)
    assert "hunter2" not in str(err.value)
    assert "example.com" not in str(err.value)
    assert "OSError" in str(err.value)


def test_status_reports_flags_and_never_the_password(monkeypatch):
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    monkeypatch.setenv("SMTP_PASSWORD", "secret-pass")
    status = email_outbox.status()
    assert status == {"configured": True, "enabled": False, "daily_limit": 40}
    assert "secret-pass" not in repr(status)
    assert "smtp.example.com" not in repr(status)


def test_email_needs_both_the_switch_and_a_mail_host(monkeypatch):
    monkeypatch.setenv("EMAIL_REMINDERS_ENABLED", "true")
    assert mailer.enabled() is False
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    assert mailer.enabled() is True


# ---------------------------------------------------------------- queueing from the bell
def test_nothing_is_queued_while_email_is_off(fake):
    _emit(["u1"], "task_due", "Task due today · Plan", body="Due 04/12/2026", link="/tasks/t1")
    assert len(fake.notifications.rows) == 1
    assert fake.email_outbox.rows == []


def test_only_reminder_kinds_are_queued(monkeypatch, fake):
    _enable(monkeypatch)
    _emit(["u1"], "task_due", "Task due today · Plan")
    _emit(["u1"], "checkout_reminder", "You haven't checked out today")
    assert [row["kind"] for row in fake.email_outbox.rows] == ["task_due"]


def test_a_duplicate_dedup_key_is_queued_once(monkeypatch, fake):
    _enable(monkeypatch)
    _emit(["u1"], "task_due", "Task due today · Plan", dedup_key="task-due:t1:2026-12-04:today")
    _emit(["u1"], "task_due", "Task due today · Plan", dedup_key="task-due:t1:2026-12-04:today")
    assert len(fake.email_outbox.rows) == 1


def test_a_person_who_switched_email_off_gets_nothing(monkeypatch, fake):
    _enable(monkeypatch)
    fake.notification_preferences.rows.append({"user_id": "u1", "org_id": "org1", "email": False})
    _emit(["u1"], "task_due", "Task due today · Plan")
    assert len(fake.notifications.rows) == 1
    assert fake.email_outbox.rows == []


# ---------------------------------------------------------------- sending
def test_one_email_carries_all_of_a_persons_reminders(monkeypatch, fake):
    _enable(monkeypatch)
    _emit(["u1"], "task_due", "Task due today · Plan", body="Due 04/12/2026", link="/tasks/t1")
    _emit(["u1"], "meeting", "Starting in 15 min · Site review", body="Starts at 10:00", link="/calendar")
    sent = []
    result = asyncio.run(email_outbox.drain(transport=sent.append))
    assert len(sent) == 1
    assert sent[0]["To"] == "ana@example.com"
    assert sent[0]["Subject"] == "2 reminders from Gamaa ERP"
    body = sent[0].get_content()
    assert "https://gamaa.in/tasks/t1" in body and "Starts at 10:00" in body
    assert "untick" in body
    assert result["sent"] == 2
    assert all(row["status"] == "sent" for row in fake.email_outbox.rows)


def test_a_single_reminder_is_the_subject(monkeypatch, fake):
    _enable(monkeypatch)
    _emit(["u1"], "task_due", "Task due tomorrow · Drawings")
    sent = []
    asyncio.run(email_outbox.drain(transport=sent.append))
    assert sent[0]["Subject"] == "Task due tomorrow · Drawings"


def test_people_without_a_usable_address_are_skipped(monkeypatch, fake):
    _enable(monkeypatch)
    fake.users.rows.append({"user_id": "u2", "org_id": "org1", "email": "",
                            "name": "No Mail", "is_active": True, "approval_status": "approved"})
    _emit(["u2"], "task_due", "Task due today · Plan")
    sent = []
    result = asyncio.run(email_outbox.drain(transport=sent.append))
    assert sent == []
    assert result["skipped"] == 1
    assert fake.email_outbox.rows[0]["status"] == "skipped"


def test_a_failed_send_is_retried_and_then_given_up(monkeypatch, fake):
    _enable(monkeypatch)
    _emit(["u1"], "task_due", "Task due today · Plan")

    def down(message):
        raise mailer.MailError("The mail server did not accept the message (SMTPServerDisconnected)")

    first = asyncio.run(email_outbox.drain(transport=down))
    row = fake.email_outbox.rows[0]
    assert first["retry"] == 1
    assert row["status"] == "pending" and row["attempts"] == 1 and row["next_attempt_at"]
    for _ in range(email_outbox.MAX_ATTEMPTS):
        row["next_attempt_at"] = "2000-01-01T00:00:00+00:00"
        asyncio.run(email_outbox.drain(transport=down))
    assert fake.email_outbox.rows[0]["status"] == "failed"
    assert "SMTPServerDisconnected" in fake.email_outbox.rows[0]["last_error"]


def test_the_daily_limit_keeps_extra_reminders_in_the_bell(monkeypatch, fake):
    _enable(monkeypatch)
    monkeypatch.setenv("EMAIL_DAILY_LIMIT_PER_PERSON", "1")
    _emit(["u1"], "task_due", "Task due today · A")
    _emit(["u1"], "task_due", "Task due today · B")
    sent = []
    result = asyncio.run(email_outbox.drain(transport=sent.append))
    assert len(sent) == 1
    assert result["sent"] == 1 and result["skipped"] == 1
    held = [row for row in fake.email_outbox.rows if row["status"] == "skipped"]
    assert held and held[0]["reason"] == "daily limit reached"
    assert len(fake.notifications.rows) == 2


def test_the_test_email_goes_only_to_the_given_address(monkeypatch):
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM_EMAIL", "reminders@example.com")
    sent = []
    asyncio.run(email_outbox.send_test("ana@example.com", "Ana Rao", transport=sent.append))
    assert sent[0]["To"] == "ana@example.com"
    assert sent[0]["Subject"] == "Test email from Gamaa ERP"
    assert sent[0].get_content().startswith("Hello Ana,")


def test_links_are_plain_paths_when_no_base_url_is_set(monkeypatch):
    monkeypatch.delenv("APP_BASE_URL", raising=False)
    subject, body = email_outbox.compose(
        [{"title": "Task due today · Plan", "body": "Due 04/12/2026", "link": "/tasks/t1"}], "Ana Rao")
    assert subject == "Task due today · Plan"
    assert body.startswith("Hello Ana,")
    assert "Open in Gamaa ERP: /tasks/t1" in body


# ---------------------------------------------------------------- timing rules
def test_a_calendar_reminder_is_due_only_inside_its_window():
    now = datetime(2026, 12, 4, 9, 50, tzinfo=IST)
    assert personal_reminders.event_reminder_due("10:00", 15, now) == 10
    assert personal_reminders.event_reminder_due("10:00", 5, now) is None
    assert personal_reminders.event_reminder_due("10:00", None, now) is None
    assert personal_reminders.event_reminder_due("bad", 15, now) is None
    assert personal_reminders.event_reminder_due("10:00", 15, datetime(2026, 12, 4, 10, 3, tzinfo=IST)) == -3
    assert personal_reminders.event_reminder_due("10:00", 15, datetime(2026, 12, 4, 10, 6, tzinfo=IST)) is None


def test_document_reminders_fall_on_the_thresholds():
    today = date(2026, 12, 4)
    assert personal_reminders.doc_expiry_bucket("2027-01-03", today) == "d30"
    assert personal_reminders.doc_expiry_bucket("2026-12-18", today) == "d14"
    assert personal_reminders.doc_expiry_bucket("2026-12-11", today) == "d7"
    assert personal_reminders.doc_expiry_bucket("2026-12-05", today) == "d1"
    assert personal_reminders.doc_expiry_bucket("2026-12-04", today) == "d0"
    assert personal_reminders.doc_expiry_bucket("2026-12-10", today) is None
    year, week, _ = today.isocalendar()
    assert personal_reminders.doc_expiry_bucket("2026-12-03", today) == f"expired-{year}-W{week:02d}"
    assert personal_reminders.doc_expiry_bucket("", today) is None
    assert personal_reminders.doc_expiry_bucket("not-a-date", today) is None


def test_the_email_preference_defaults_to_on():
    assert _preference_response(None)["email"] is True
    assert _preference_response({"email": False})["email"] is False
    assert _preference_response({"tasks": False})["email"] is True
