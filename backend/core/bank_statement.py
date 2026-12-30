"""Parse bank CSV exports without posting or storing transactions."""
import csv
import io
import re
from datetime import datetime, date
from decimal import Decimal, InvalidOperation


def parse_date(value):
    s = str(value or "").strip()
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%d/%m/%y", "%d-%m-%y",
                "%m/%d/%Y", "%d %b %Y", "%d-%b-%Y", "%d-%b-%y"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    try:
        serial = Decimal(s)
        if serial.is_finite() and 1 <= serial <= 2958465:
            return date.fromordinal(date(1899, 12, 30).toordinal() + int(serial)).isoformat()
    except (InvalidOperation, ValueError, OverflowError):
        pass
    return None


def parse_amount(value):
    s = str(value or "").strip().replace(",", "").replace("₹", "").replace("Rs.", "").replace("INR", "").strip()
    negative = s.startswith("(") and s.endswith(")")
    if negative:
        s = s[1:-1]
    try:
        n = Decimal(s)
        if n.is_finite() and abs(n) <= Decimal("1000000000000000"):
            return -abs(n) if negative else n
    except InvalidOperation:
        pass
    return None


def _label(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def _short_date(s):
    return bool(re.fullmatch(r"\d{1,2}/\d{1,2}/\d{2}(?:\d{2})?", s.strip())) and bool(parse_date(s))


def _hdfc_rows(rows, header_index):
    # Some HDFC exports omit empty cells in individual rows. Locate the value
    # date and the two following amounts instead of trusting fixed offsets.
    opening = None
    summary = None
    for i, row in enumerate(rows[:-1]):
        for j, cell in enumerate(row):
            if _label(cell) == "openingbalance" and j < len(rows[i + 1]):
                opening = parse_amount(rows[i + 1][j])
                if opening is not None:
                    labels = {_label(c): k for k, c in enumerate(row) if c}
                    if all(k in labels for k in ("drcount", "crcount", "debits", "credits", "closingbal")):
                        summary = {k: parse_amount(rows[i + 1][labels[k]])
                                   for k in ("drcount", "crcount", "debits", "credits", "closingbal")
                                   if labels[k] < len(rows[i + 1])}
                    break
        if opening is not None:
            break
    result = []
    previous = opening
    active = True
    for index, row in enumerate(rows[header_index + 1:], header_index + 2):
        cells = [c.strip() for c in row]
        if cells and _label(cells[0]) == "date" and "valuedt" in [_label(c) for c in cells]:
            active = True
            continue
        if not cells or not _short_date(cells[0]):
            if active and result and len(cells) > 2 and cells[2] and all(
                    not c for j, c in enumerate(cells) if j != 2):
                result[-1]["description"] += " " + cells[2]
            else:
                active = False
            continue
        active = True
        value_index = next((j for j in range(1, min(len(cells), 10)) if _short_date(cells[j])), None)
        if value_index is None:
            raise ValueError(f"Cannot identify the value date on CSV row {index}.")
        tail = [c for c in cells[value_index + 1:] if c]
        if len(tail) not in (2, 3) or any(parse_amount(c) is None for c in tail):
            raise ValueError(f"Cannot identify the amount and balance on CSV row {index}.")
        values = list(map(parse_amount, tail))
        balance = values[-1]
        if len(values) == 3:
            debit, credit = values[:2]
            if debit < 0 or credit < 0 or bool(debit) == bool(credit):
                raise ValueError(f"Invalid debit/credit columns on CSV row {index}.")
            amount = debit or credit
        else:
            amount = values[0]
        if amount <= 0:
            raise ValueError(f"Invalid transaction amount on CSV row {index}.")
        if previous is None:
            raise ValueError("This bank export needs an opening balance to determine transaction direction.")
        change = balance - previous
        if change == amount:
            signed = amount
        elif change == -amount:
            signed = -amount
        else:
            raise ValueError(f"Running balance does not agree with the amount on CSV row {index}.")
        if len(values) == 3 and signed != credit - debit:
            raise ValueError(f"Debit/credit direction disagrees with the balance on CSV row {index}.")
        desc = " ".join(c for c in cells[1:5] if c)
        reference = " ".join(c for c in cells[5:value_index] if c)
        result.append({"date": parse_date(cells[0]), "description": desc,
                       "reference": reference, "amount": float(signed)})
        previous = balance
    if summary:
        debits = [Decimal(str(-r["amount"])) for r in result if r["amount"] < 0]
        credits = [Decimal(str(r["amount"])) for r in result if r["amount"] > 0]
        actual = {"drcount": len(debits), "crcount": len(credits), "debits": sum(debits),
                  "credits": sum(credits), "closingbal": previous}
        if any(value is None or actual[k] != value for k, value in summary.items()):
            raise ValueError("Transaction totals do not agree with the bank statement summary.")
    return result


def parse_statement(text):
    try:
        rows = list(csv.reader(io.StringIO(text.lstrip("\ufeff")), strict=True))
    except csv.Error as exc:
        raise ValueError("Invalid CSV quoting. Export the statement again as CSV.") from exc
    date_names = {"date", "txndate", "valuedate", "transactiondate"}
    amount_names = {"amount", "debit", "credit", "withdrawal", "deposit", "dr", "cr"}
    for i, row in enumerate(rows[:100]):
        labels = [_label(c) for c in row]
        if "date" in labels and {"narration", "valuedt", "withdrawalamt", "depositamt", "closingbalance"} <= set(labels):
            parsed = _hdfc_rows(rows, i)
            break
        if date_names.intersection(labels) and amount_names.intersection(labels):
            def pick(cells, *names):
                return next((cells[labels.index(n)].strip() for n in names
                             if n in labels and labels.index(n) < len(cells) and cells[labels.index(n)].strip()), "")
            parsed = []
            for cells in rows[i + 1:]:
                d = parse_date(pick(cells, "date", "txndate", "valuedate", "transactiondate"))
                if not d:
                    continue
                amount = parse_amount(pick(cells, "amount"))
                debit = parse_amount(pick(cells, "debit", "withdrawal", "dr"))
                credit = parse_amount(pick(cells, "credit", "deposit", "cr"))
                if amount is None:
                    amount = abs(credit) if credit else -abs(debit) if debit else None
                if not amount:
                    continue
                parsed.append({"date": d, "description": pick(cells, "description", "narration", "particulars", "details"),
                               "reference": pick(cells, "reference", "ref", "utr", "chqno", "chequeno"),
                               "amount": float(amount)})
            break
    else:
        raise ValueError("No supported CSV header found. Include Date and Amount, or Date, Debit and Credit.")
    if not parsed:
        raise ValueError("No valid transactions found. Check the CSV dates and amounts.")
    return parsed
