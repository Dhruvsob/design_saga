import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleNavGroups } from "./navigation.js";
import { roundPaise } from "./format.js";
import { documentExpiryState } from "./documents.js";
import { gateSummary } from "./phaseGate.js";
import { UNBILLED_STATUS_LABEL, phaseShareWarning, unbilledNote } from "./unbilled.js";
import { dictationErrorMessage, parseDictatedTask, speechRecognitionCtor } from "./dictation.js";
import { amountOrZero, blankIfZero, installNumberWheelGuard, shouldBlurOnWheel, typedNumber } from "./numbers.js";
import { describeMatch, duplicateBody, duplicateTitle, returningClient } from "./duplicates.js";
import { lastActiveText, otherDevicesCount } from "./devices.js";
import { cardState, connectionsSummary, everyText, jobState } from "./connections.js";
import { NO_SOURCE, overallWinRate, winRateBySource } from "./leadStats.js";
import {
  appCodeReady, cleanAppCode, cleanRecoveryCode, recoveryCodeReady, recoveryCodesText, twoStepFailure,
} from "./twoStep.js";
import {
  alertSupport, alertsWanted, lastSeen, lockedAlertText, planAlerts, setAlertsWanted, setLastSeen,
} from "./desktopAlerts.js";

test("number boxes stay blank until typed in, and a blank box is saved as 0", () => {
  assert.equal(typedNumber(""), "");          // cleared box stays empty (no 0 snapping back)
  assert.equal(typedNumber("2500"), 2500);
  assert.equal(typedNumber("0.5"), 0.5);
  assert.equal(typedNumber("0"), 0);          // a typed 0 is kept
  assert.equal(typedNumber(undefined), "");
  assert.equal(amountOrZero(""), 0);
  assert.equal(amountOrZero("1250.75"), 1250.75);
  assert.equal(amountOrZero(undefined), 0);
  assert.equal(amountOrZero("abc"), 0);
  assert.equal(blankIfZero(0), "");           // "not set" shows the hint again
  assert.equal(blankIfZero(null), "");
  assert.equal(blankIfZero(12.5), 12.5);
});

test("scrolling over a focused amount box takes the focus off instead of changing the amount", () => {
  const amount = { tagName: "INPUT", type: "number", blurred: false, blur() { this.blurred = true; } };
  const name = { tagName: "INPUT", type: "text", blurred: false, blur() { this.blurred = true; } };
  assert.equal(shouldBlurOnWheel(amount, amount), true);
  assert.equal(shouldBlurOnWheel(amount, name), false);   // the box is not the focused one
  assert.equal(shouldBlurOnWheel(name, name), false);     // text boxes are left alone
  assert.equal(shouldBlurOnWheel(null, null), false);
  const listeners = {};
  const doc = { activeElement: amount, addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener: (type) => { delete listeners[type]; } };
  const remove = installNumberWheelGuard(doc);
  listeners.wheel({ target: amount });
  assert.equal(amount.blurred, true);
  remove();
  assert.equal(listeners.wheel, undefined);
});

// Friday 4 December 2026, the day these rules were written against.
const DICTATION_TODAY = new Date(2026, 11, 4);
const heard = (text) => parseDictatedTask(text, DICTATION_TODAY);

test("dictation reads relative days and strips them from the title", () => {
  assert.deepEqual(heard("call the client tomorrow about the elevation drawings"), {
    title: "Call the client about the elevation drawings", due_date: "2026-12-05", priority: "", date_text: "tomorrow",
  });
  assert.equal(heard("day after tomorrow send samples").due_date, "2026-12-06");
  assert.equal(heard("day after tomorrow send samples").title, "Send samples");
  assert.equal(heard("check the structure in 3 days").due_date, "2026-12-07");
  assert.equal(heard("within two weeks finish the BOQ").due_date, "2026-12-18");
  assert.equal(heard("within two weeks finish the BOQ").title, "Finish the BOQ");
  const eod = heard("Add a task to call the structural consultant by end of day");
  assert.deepEqual([eod.title, eod.due_date], ["Call the structural consultant", "2026-12-04"]);
});

test("dictation reads weekdays: this week's day, or next week's for 'next'", () => {
  assert.deepEqual([heard("Submit the BOQ by Friday").title, heard("Submit the BOQ by Friday").due_date],
    ["Submit the BOQ", "2026-12-04"]);
  assert.equal(heard("send the drawings Monday").due_date, "2026-12-07");
  assert.equal(heard("send the drawings next Monday").due_date, "2026-12-07");
  assert.equal(heard("next Friday review the plans").due_date, "2026-12-11");
  assert.equal(heard("next Friday review the plans").title, "Review the plans");
  assert.equal(heard("this Sunday site photos").due_date, "2026-12-06");
});

test("dictation reads calendar dates, day first, and rolls a passed date to next year", () => {
  assert.deepEqual([heard("site visit on 15th December").title, heard("site visit on 15th December").due_date],
    ["Site visit", "2026-12-15"]);
  assert.equal(heard("renew the licence on 3 December").due_date, "2027-12-03");
  assert.equal(heard("pay the vendor by 12/1").due_date, "2027-01-12");
  assert.equal(heard("handover on 5 January 2027").due_date, "2027-01-05");
  assert.equal(heard("2026-12-20 hand over keys").due_date, "2026-12-20");
  assert.equal(heard("December 18 tender upload").due_date, "2026-12-18");
});

test("dictation leaves words alone when they are not a date", () => {
  assert.deepEqual(heard("Meeting on 31 February"),
    { title: "Meeting on 31 February", due_date: "", priority: "", date_text: "" });
  assert.equal(heard("may need to call the vendor").due_date, "");
  assert.equal(heard("may need to call the vendor").title, "May need to call the vendor");
  assert.equal(heard("review today's site photos").due_date, "");
  assert.equal(heard("review today's site photos").title, "Review today's site photos");
  assert.deepEqual(heard(""), { title: "", due_date: "", priority: "", date_text: "" });
});

test("dictation reads priority words and openers", () => {
  const urgent = heard("urgent fix the leak today");
  assert.deepEqual([urgent.title, urgent.priority, urgent.due_date], ["Fix the leak", "urgent", "2026-12-04"]);
  assert.equal(heard("high priority send the invoice").priority, "high");
  assert.equal(heard("high priority send the invoice").title, "Send the invoice");
  assert.equal(heard("Remind me to call Ravi").title, "Call Ravi");
  assert.equal(heard("Remind me to call Ravi").due_date, "");
});

test("dictation is offered only where the browser can do it", () => {
  const Recognizer = function Recognizer() {};
  assert.equal(speechRecognitionCtor({}), null);
  assert.equal(speechRecognitionCtor(undefined), null);
  assert.equal(speechRecognitionCtor({ webkitSpeechRecognition: Recognizer }), Recognizer);
  assert.equal(speechRecognitionCtor({ SpeechRecognition: Recognizer }), Recognizer);
  assert.equal(dictationErrorMessage("aborted"), "");
  assert.match(dictationErrorMessage("not-allowed"), /blocked/);
  assert.match(dictationErrorMessage("something-new"), /Try again/);
});

test("unbilled note says what is earned and what is still to invoice", () => {
  const money = (n) => `₹${n}`;
  assert.equal(unbilledNote({ status: "unbilled", unbilled: 20000 }, money),
    "₹20000 earned on completed phases, not invoiced yet");
  assert.equal(unbilledNote({ status: "billed_ahead", unbilled: -20000 }, money),
    "₹20000 invoiced ahead of completed phases");
  assert.equal(unbilledNote({ status: "up_to_date", unbilled: 0 }, money),
    "Everything earned so far has been invoiced");
  assert.match(unbilledNote({ status: "fee_not_set" }), /Set the fee on the project/);
  assert.match(unbilledNote({ status: "no_phase_plan" }), /phase plan/);
});

test("every unbilled fee status has a label", () => {
  for (const status of ["unbilled", "billed_ahead", "up_to_date", "no_phase_plan", "fee_not_set"]) {
    assert.ok(UNBILLED_STATUS_LABEL[status], status);
  }
});

test("warns only when phase shares do not add to 100%", () => {
  assert.equal(phaseShareWarning({ phases_total: 0, phase_share_total_pct: 0 }), "");
  assert.equal(phaseShareWarning({ phases_total: 8, phase_share_total_pct: 100 }), "");
  assert.equal(phaseShareWarning({ phases_total: 7, phase_share_total_pct: 90 }),
    "Phase shares add to 90%, not 100%");
});

const groups = [
  { id: "home", label: null, items: [{ to: "/dashboard", perm: "dashboard.read" }] },
  { id: "sales", label: "Sales", items: [
    { to: "/crm", perm: "leads.read", module: "crm" },
    { to: "/clients", perm: "clients.read", module: "clients" },
  ] },
  { id: "admin", label: "Administration", items: [{ to: "/settings/audit", perm: "*.*" }] },
];

test("hides items without permission and drops empty groups", () => {
  const perms = new Set(["dashboard.read", "clients.read"]);
  const out = visibleNavGroups(groups, (p) => perms.has(p));
  assert.deepEqual(out.map((g) => g.id), ["home", "sales"]);
  assert.deepEqual(out[1].items.map((i) => i.to), ["/clients"]);
});

test("respects disabled tenant modules even with permission", () => {
  const out = visibleNavGroups(groups, () => true, { crm: false, clients: false });
  assert.deepEqual(out.map((g) => g.id), ["home", "admin"]);
});

test("admin links follow permission, not role name", () => {
  const out = visibleNavGroups(groups, (p) => p === "*.*");
  assert.deepEqual(out.map((g) => g.id), ["admin"]);
});

test("roundPaise matches backend half-up policy", () => {
  assert.equal(roundPaise(2.675), 2.68);
  assert.equal(roundPaise(1.005), 1.01);
  assert.equal(roundPaise(0.1 + 0.2), 0.3);
  assert.equal(roundPaise(3 * 33.335), 100.01);
  assert.equal(roundPaise("bad"), 0);
});

import { createElement as h, Fragment } from "react";
import { readOptions } from "./selectOptions.js";

test("SearchSelect reads native <option>/<optgroup> children unchanged", () => {
  const children = [
    h("option", { key: "e", value: "" }, "Select client"),
    [1, 2].map((n) => h("option", { key: n, value: `c${n}` }, "Client ", n)),
    false && h("option", { value: "hidden" }, "never"),
    h(Fragment, { key: "f" }, h("optgroup", { label: "Bank" }, h("option", { value: "b1", disabled: true }, "HDFC"))),
  ];
  assert.deepEqual(readOptions(children), [
    { value: "", label: "Select client", disabled: false, group: "" },
    { value: "c1", label: "Client 1", disabled: false, group: "" },
    { value: "c2", label: "Client 2", disabled: false, group: "" },
    { value: "b1", label: "HDFC", disabled: true, group: "Bank" },
  ]);
});

// ---------------------------------------------------------------- stale bundles after a deploy
import { isChunkError, reloadForNewVersion, withChunkReload } from "./chunks.js";

function fakeWindow({ storageThrows = false } = {}) {
  const store = new Map();
  const win = {
    reloads: 0,
    location: { reload: () => { win.reloads += 1; } },
    sessionStorage: {
      getItem: (k) => { if (storageThrows) throw new Error("blocked"); return store.get(k) ?? null; },
      setItem: (k, v) => { if (storageThrows) throw new Error("blocked"); store.set(k, v); },
    },
  };
  globalThis.window = win;
  return win;
}

test("recognises the browsers' stale-bundle errors and nothing else", () => {
  assert.ok(isChunkError(new TypeError("Failed to fetch dynamically imported module: https://gamaa.in/assets/Library-6iu.js")));
  assert.ok(isChunkError(new TypeError("Importing a module script failed.")));
  assert.ok(isChunkError(new TypeError("error loading dynamically imported module")));
  assert.ok(!isChunkError(new TypeError("Cannot read properties of undefined (reading 'map')")));
  assert.ok(!isChunkError(null));
});

test("reloads once for a stale bundle, then lets the error through instead of looping", async () => {
  const win = fakeWindow();
  const stale = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: x.js"));
  const pending = withChunkReload(stale)();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.reloads, 1);                                   // first failure: reload, keep loading
  assert.equal(await Promise.race([pending, Promise.resolve("still loading")]), "still loading");
  await assert.rejects(withChunkReload(stale)(), /dynamically imported/);   // again within a minute: show it
  assert.equal(win.reloads, 1);
});

test("never reloads when it cannot remember having reloaded, and rethrows real page errors", async () => {
  const win = fakeWindow({ storageThrows: true });
  assert.equal(reloadForNewVersion(), false);
  assert.equal(win.reloads, 0);
  fakeWindow();
  await assert.rejects(withChunkReload(() => Promise.reject(new Error("render bug")))(), /render bug/);
});

// ---------------------------------------------------------------- 422 lists become text once
import { normalizeErrorDetail } from "./errors.js";

test("a FastAPI validation list becomes readable text a toast can render", () => {
  const list = [{ type: "string_too_long", loc: ["body", "client_name"], msg: "String should have at most 160 characters" }];
  const err = normalizeErrorDetail({ response: { status: 422, data: { detail: list } } });
  assert.equal(err.response.data.detail, "Client name: String should have at most 160 characters");
  assert.deepEqual(err.response.data.errors, list);
});

test("string and structured details are left alone", () => {
  const structured = { code: "visit_open", message: "Finish the open visit first" };
  assert.equal(normalizeErrorDetail({ response: { data: { detail: "Leave dates overlap" } } }).response.data.detail, "Leave dates overlap");
  assert.equal(normalizeErrorDetail({ response: { data: { detail: structured } } }).response.data.detail, structured);
  assert.doesNotThrow(() => normalizeErrorDetail({ message: "Network Error" }));
  assert.doesNotThrow(() => normalizeErrorDetail({ response: { data: "<html>502</html>" } }));
});

test("a server restart or lost connection is not a sign-out; a refused session is", async () => {
  const { serverUnreachable } = await import("./errors.js");
  assert.equal(serverUnreachable({ message: "Network Error" }), true);              // no answer at all
  assert.equal(serverUnreachable({ response: { status: 502 } }), true);              // proxy: server restarting
  assert.equal(serverUnreachable({ response: { status: 503 } }), true);
  assert.equal(serverUnreachable({ response: { status: 500 } }), true);
  assert.equal(serverUnreachable({ response: { status: 429 } }), true);              // too many tries, wait
  assert.equal(serverUnreachable({ response: { status: 401 } }), false);             // signed out
  assert.equal(serverUnreachable({ response: { status: 403 } }), false);
  assert.equal(serverUnreachable({ response: { status: 404 } }), false);
});

test("errorItems keeps each validation problem with its field for the error summary", async () => {
  const { errorItems, normalizeErrorDetail } = await import("./errors.js");
  const err = { response: { status: 422, data: { detail: [
    { loc: ["body", "first_name"], msg: "Field required" },
    { loc: ["body", "email"], msg: "Value error, value is not a valid email address" },
  ] } } };
  normalizeErrorDetail(err);   // what the API layer does first
  assert.deepEqual(errorItems(err), [
    { field: "first_name", text: "Field required" },
    { field: "email", text: "value is not a valid email address" },
  ]);
  assert.deepEqual(errorItems({ response: { data: { detail: "Email already in use" } } }),
    [{ field: null, text: "Email already in use" }]);
  assert.deepEqual(errorItems({ code: "ERR_NETWORK" }, "x"),
    [{ field: null, text: "No connection to the server. Check your internet and try again." }]);
});

test("errorItems keeps the line number for a problem in an invoice line", async () => {
  const { errorItems } = await import("./errors.js");
  const err = { response: { status: 422, data: { detail: [
    { loc: ["body", "items", 2, "rate"], msg: "Input should be greater than or equal to 0" },
  ] } } };
  assert.deepEqual(errorItems(err), [{ field: "items.2.rate", text: "Input should be greater than or equal to 0" }]);
});

test("staff document expiry: expired, due soon, valid and undated", () => {
  const today = new Date(2026, 11, 3); // 3 Dec 2026
  assert.deepEqual(documentExpiryState("2026-11-01", today), { tone: "danger", days: -32, label: "Expired" });
  assert.deepEqual(documentExpiryState("2026-12-03", today), { tone: "warning", days: 0, label: "Expires today" });
  assert.deepEqual(documentExpiryState("2026-12-04", today), { tone: "warning", days: 1, label: "Expires in 1 day" });
  assert.deepEqual(documentExpiryState("2027-02-01", today), { tone: "warning", days: 60, label: "Expires in 60 days" });
  assert.deepEqual(documentExpiryState("2027-02-02", today), { tone: "ok", days: 61, label: "Valid" });
  assert.equal(documentExpiryState("", today), null);
  assert.equal(documentExpiryState("not a date", today), null);
});

test("stage gate: a phase is done only when every checklist item is ticked", () => {
  assert.deepEqual(gateSummary([]), { total: 0, ticked: 0, open: 0, labels: [], complete: true });
  assert.deepEqual(gateSummary(undefined), { total: 0, ticked: 0, open: 0, labels: [], complete: true });
  assert.deepEqual(gateSummary([{ label: "A", done: true }, { label: "B", done: false }]),
    { total: 2, ticked: 1, open: 1, labels: ["B"], complete: false });
  assert.equal(gateSummary([{ label: "A", done: true }]).complete, true);
});

test("the duplicate warning says what matched and offers the existing client for a lead", () => {
  const client = { id: "cli_1", kind: "client", name: "KPR Associates", archived: false, matched_on: ["phone", "name"] };
  const openLead = { id: "lead_1", kind: "lead", name: "Meet Patel", archived: false, matched_on: ["email"] };
  const inactive = { id: "vnd_1", kind: "vendor", name: "Light House", archived: true, matched_on: ["gstin"] };
  assert.equal(describeMatch(client, "client"), "KPR Associates: same phone number and name");
  assert.equal(describeMatch(client, "lead"), "KPR Associates (existing client): same phone number and name");
  assert.equal(describeMatch(inactive, "vendor"), "Light House (inactive): same GSTIN");
  const body = duplicateBody([openLead], "lead");
  assert.match(body, /^• Meet Patel: same email/);
  assert.match(body, /followed up twice\. Add a new lead anyway\?$/);
  assert.match(duplicateBody([client], "client"), /split their history and accounts\. Add a new client anyway\?$/);
  assert.equal(returningClient([openLead, client]), client);
  assert.equal(returningClient([openLead, { ...client, archived: true }]), null);
  assert.equal(returningClient(undefined), null);
  // A lead that only matches a client is a returning client, not a duplicate lead.
  assert.equal(duplicateTitle([client], "lead"), "This may be a returning client");
  assert.match(duplicateBody([client], "lead"), /put the new project under the existing client\.$/);
  assert.equal(duplicateTitle([openLead, client], "lead"), "This lead may already exist");
  assert.equal(duplicateTitle([client], "client"), "This client may already exist");
});

test("signed-in devices say when each was last used, in plain words", () => {
  const now = new Date(2026, 11, 4, 15, 0);
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).toISOString();
  assert.equal(lastActiveText(at(4, 14, 55), now), "Active now");
  assert.equal(lastActiveText(at(4, 14, 30), now), "Active 30 minutes ago");
  assert.equal(lastActiveText(at(4, 13, 0), now), "Active 2 hours ago");
  assert.equal(lastActiveText(at(3, 22, 0), now), "Active yesterday");
  assert.equal(lastActiveText(at(1, 9, 0), now), "Active 3 days ago");
  assert.equal(lastActiveText(new Date(2026, 10, 20, 9, 0).toISOString(), now), "Last active 20/11/2026");
  assert.equal(lastActiveText(null, now), "Last use not known");
  assert.equal(otherDevicesCount([{ current: true }, { current: false }, { current: false }]), 2);
  assert.equal(otherDevicesCount(null), 0);
});

test("the Connections page names each state and schedule in plain words", () => {
  assert.equal(everyText(1), "Every minute");
  assert.equal(everyText(15), "Every 15 minutes");
  assert.equal(everyText(360), "Every 6 hours");
  assert.equal(cardState("attention").label, "Needs a look");
  assert.equal(cardState("unknown").label, "Not set up");
  assert.equal(jobState("failing").chip, "chip-high");
  assert.equal(connectionsSummary([{ state: "ok" }, { state: "ok" }, { state: "attention" }, { state: "off" }]),
    "2 working · 1 needs a look · 1 not set up");
  assert.equal(connectionsSummary([{ state: "attention" }, { state: "attention" }]), "2 need a look");
  assert.equal(connectionsSummary([]), "");
});

test("win rate by lead source counts only closed leads", () => {
  const leads = [
    { source: "Referral", stage: "Won" },
    { source: "Referral", stage: "Proposal", converted_project_id: "prj_1" },   // converted counts as won
    { source: "Referral", stage: "Lost" },
    { source: "Instagram", stage: "Lost" },
    { source: "Instagram", stage: "New" },
    { source: " ", stage: "New" },
  ];
  const rows = winRateBySource(leads);
  assert.deepEqual(rows.map((r) => [r.source, r.total, r.won, r.lost, r.open, r.winRate]), [
    ["Referral", 3, 2, 1, 0, 67],
    ["Instagram", 2, 0, 1, 1, 0],
    [NO_SOURCE, 1, 0, 0, 1, null],                // nothing closed yet: no rate, not 0%
  ]);
  const all = overallWinRate(rows);
  assert.deepEqual([all.total, all.won, all.lost, all.open, all.winRate], [6, 2, 2, 2, 50]);
  assert.equal(overallWinRate([]).winRate, null);
  assert.deepEqual(winRateBySource(undefined), []);
});

import { clientUpdateText, crewSummary, crewTotal, recentDays, reportForm, reportPayload, whatsappHref } from "./siteReports.js";
import { categoryLabel, lessonFields, needsLessons, splitLessons } from "./lessons.js";
import { basisText, chargeFor, cleanMarkup, selectedTotal } from "./recoverableCosts.js";

test("a site report's client update keeps hold-ups, visitors and head counts inside the studio", () => {
  const report = { report_date: "2026-12-04", work_done: "Kitchen carcass fixed", materials: "40 ply sheets",
    issues: "No power till noon", visitors: "Society secretary", crew: [{ trade: "Carpenter", count: 6 }],
    progress_pct: 45, next_day_plan: "Laminate on wardrobes" };
  const text = clientUpdateText(report, "Mehta Residence");
  assert.match(text, /^Site update · Mehta Residence · 04\/12\/2026/);
  assert.match(text, /Kitchen carcass fixed/);
  assert.match(text, /Materials received: 40 ply sheets/);
  assert.match(text, /Overall progress: 45%/);
  assert.match(text, /Next on site: Laminate on wardrobes/);
  for (const hidden of ["No power", "Society secretary", "Carpenter"]) assert.ok(!text.includes(hidden), hidden);
  assert.ok(!clientUpdateText({ ...report, progress_pct: null }, "X").includes("progress"));
  assert.equal(whatsappHref("919812345678", "a b"), "https://wa.me/919812345678?text=a%20b");
  assert.equal(whatsappHref(null, "a"), "https://wa.me/?text=a");
});

test("site report crew, the 7-day strip and the form round trip", () => {
  const crew = [{ trade: "Carpenter", count: 6 }, { trade: "Electrician", count: "2" }, { trade: "", count: 3 }, { trade: "Helper", count: 0 }];
  assert.equal(crewTotal(crew), 11);
  assert.equal(crewSummary(crew), "Carpenter 6 · Electrician 2");
  const days = recentDays([{ report_date: "2026-12-03", id: "r1" }], "2026-12-04");
  assert.equal(days.length, 7);
  assert.deepEqual(days.slice(0, 2).map((d) => [d.day, d.label, d.report?.id || null]),
    [["2026-12-04", "Fri 4", null], ["2026-12-03", "Thu 3", "r1"]]);
  assert.equal(days[6].day, "2026-11-28");
  assert.deepEqual(recentDays([], "not a day"), []);
  const blank = reportForm(null, "2026-12-04");
  assert.equal(blank.report_date, "2026-12-04");
  assert.deepEqual(blank.crew, [{ trade: "", count: "", contractor: "" }]);
  const payload = reportPayload({ ...blank, work_done: "  Tiling  ", progress_pct: "140", materials: "  ",
    crew: [{ trade: " Mason ", count: "3.6", contractor: "" }, { trade: "  ", count: "9" }] });
  assert.deepEqual(payload.crew, [{ trade: "Mason", count: 4, contractor: null }]);
  assert.equal(payload.work_done, "Tiling");
  assert.equal(payload.materials, null);
  assert.equal(payload.progress_pct, 100);
  assert.equal(reportPayload({ ...blank, work_done: "x", progress_pct: "" }).progress_pct, null);
  assert.equal(reportForm({ report_date: "2026-12-01", crew: [{ trade: "Mason", count: 2 }], progress_pct: 0 }, "2026-12-04").progress_pct, 0);
});

test("lessons split by kind, ask for lessons only at the last stage, and edit with their own values", () => {
  const groups = splitLessons([{ id: 1, kind: "went_well" }, { id: 2, kind: "improve" }, { id: 3, kind: "odd" }]);
  assert.deepEqual(groups.went_well.map((l) => l.id), [1]);
  assert.deepEqual(groups.improve.map((l) => l.id), [2, 3]);
  const stages = ["Concept", "Execution", "Handover"];
  assert.equal(needsLessons("Handover", stages, 0), true);
  assert.equal(needsLessons("Handover", stages, 2), false);
  assert.equal(needsLessons("Execution", stages, 0), false);
  assert.equal(needsLessons("Handover", [], 0), false);
  assert.equal(categoryLabel("cost"), "Cost & fees");
  assert.equal(categoryLabel("nope"), "Other");
  const fields = Object.fromEntries(lessonFields({ kind: "went_well", category: "site", title: "T", next_time: "N" }).map((f) => [f.name, f.defaultValue]));
  assert.deepEqual(fields, { kind: "went_well", category: "site", title: "T", next_time: "N", detail: "" });
  assert.equal(lessonFields(null).find((f) => f.name === "kind").defaultValue, "improve");
});

test("vendor costs passed to the client: markup in whole paise, totals of chosen rows, typed markup checked", () => {
  assert.equal(chargeFor(10000, 10), 11000);
  assert.equal(chargeFor(333.33, 12.5), 375);        // 33333 + 4166.6 → 4167 paise
  assert.equal(chargeFor(100.01, 0), 100.01);
  const rows = [{ bill_id: "a", state: "to_bill", charge: 1100.1 }, { bill_id: "b", state: "to_bill", charge: 0.2 },
    { bill_id: "c", state: "billed", charge: 500 }];
  assert.equal(selectedTotal(rows, ["a", "b", "c"]), 1100.3);
  assert.equal(selectedTotal(rows, []), 0);
  assert.equal(cleanMarkup(""), 0);
  assert.equal(cleanMarkup(" 12.345 "), 12.35);
  assert.equal(cleanMarkup("101"), null);
  assert.equal(cleanMarkup("-1"), null);
  assert.equal(cleanMarkup("abc"), null);
  assert.match(basisText("before_gst"), /before GST/);
  assert.match(basisText("with_gst"), /include the GST/);
});


test("two-step codes are read the way people type them", () => {
  assert.equal(cleanAppCode("123 456"), "123456");
  assert.equal(cleanAppCode("123-4567"), "123456");          // extra digits are dropped
  assert.equal(cleanAppCode(undefined), "");
  assert.ok(appCodeReady("12 34 56") && !appCodeReady("12345"));
  assert.equal(cleanRecoveryCode("ABCD EFGH"), "abcd-efgh");
  assert.equal(cleanRecoveryCode("abcdefgh123"), "abcd-efgh");
  assert.equal(cleanRecoveryCode("ab"), "ab");
  assert.ok(recoveryCodeReady("abcd-efgh") && !recoveryCodeReady("abcd-efg"));
  const text = recoveryCodesText(["abcd-efgh", "jkmn-pqrs"], "asha@studio.in", new Date(2026, 11, 4));
  assert.match(text, /Account: asha@studio\.in/);
  assert.match(text, / 1\. abcd-efgh\n 2\. jkmn-pqrs/);
  assert.match(text, /Each code works once/);
});

test("a failed code says what to do, and a timed-out sign-in goes back to the password", () => {
  const fail = (status, detail) => twoStepFailure({ response: { status, data: { detail } } });
  assert.deepEqual(fail(400, "That code is not right. 4 tries left."),
                   { message: "That code is not right. 4 tries left.", restart: false });
  assert.equal(fail(410, "This sign-in timed out. Enter your password again.").restart, true);
  assert.equal(fail(429, "Too many failed attempts.").restart, true);
  assert.equal(fail(422).message, "Type the 6-digit code from your app.");
  assert.match(twoStepFailure({}).message, /Can't reach the server/);
});

test("desktop alerts: first check is quiet, then new ones pop up once", () => {
  const items = [
    { id: "n3", title: "Invoice INV-7 is due", body: "Rs 40,000", link: "/invoices", created_at: "2026-12-04T10:03:00" },
    { id: "n2", title: "Task assigned", body: "", link: "/tasks", created_at: "2026-12-04T10:02:00" },
  ];
  const check = { unread_count: 2, newest_unread_at: "2026-12-04T10:03:00", locked: false, items };
  // Never checked on this computer: note the newest, show nothing.
  assert.deepEqual(planAlerts(check, null), { alerts: [], seen: "2026-12-04T10:03:00" });
  // Seen up to 10:02 -> only the 10:03 one.
  const next = planAlerts(check, "2026-12-04T10:02:00");
  assert.deepEqual(next.alerts, [{ tag: "n3", title: "Invoice INV-7 is due", body: "Rs 40,000", link: "/invoices" }]);
  assert.equal(next.seen, "2026-12-04T10:03:00");
  // Nothing newer: nothing again.
  assert.deepEqual(planAlerts(check, next.seen).alerts, []);
  // Looking at Gamaa right now: no pop-up, but it counts as seen.
  assert.deepEqual(planAlerts(check, "2026-12-04T10:00:00", { quiet: true }), { alerts: [], seen: "2026-12-04T10:03:00" });
  // Nothing unread at first, then one arrives.
  assert.deepEqual(planAlerts({ unread_count: 0, newest_unread_at: null, items: [] }, null).seen, "");
  assert.equal(planAlerts(check, "").alerts.length, 2);
});

test("desktop alerts say nothing about the content while the app is locked, and group bursts", () => {
  const locked = planAlerts({ unread_count: 3, newest_unread_at: "2026-12-04T11:00:00", locked: true, items: [] },
                            "2026-12-04T10:00:00");
  assert.deepEqual(locked.alerts, [{ tag: "gamaa-locked-2026-12-04T11:00:00", title: "Gamaa",
                                     body: "3 new notifications. Unlock Gamaa to read them.", link: null }]);
  assert.equal(lockedAlertText(1), "1 new notification. Unlock Gamaa to read it.");
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `n${i}`, title: `T${i}`, created_at: `2026-12-04T10:0${i}:00` }));
  const burst = planAlerts({ unread_count: 5, newest_unread_at: "2026-12-04T10:04:00", locked: false, items: many },
                           "2026-12-04T09:00:00");
  assert.equal(burst.alerts.length, 1);
  assert.equal(burst.alerts[0].title, "5 new notifications");
  assert.equal(burst.alerts[0].body, "T0 · T1 · T2");
});

test("desktop alerts are a per-person choice on each computer", () => {
  const data = new Map();
  const win = { localStorage: { getItem: (k) => (data.has(k) ? data.get(k) : null),
                                setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) } };
  assert.equal(alertsWanted("u1", win), false);
  setAlertsWanted("u1", true, win);
  assert.equal(alertsWanted("u1", win), true);
  assert.equal(alertsWanted("u2", win), false);              // someone else on the same computer
  assert.equal(lastSeen("u1", win), null);
  setLastSeen("u1", "2026-12-04T10:00:00", win);
  assert.equal(lastSeen("u1", win), "2026-12-04T10:00:00");
  setAlertsWanted("u1", false, win);                          // off also forgets where it was
  assert.equal(lastSeen("u1", win), null);
  assert.equal(alertsWanted("u1", { get localStorage() { throw new Error("blocked"); } }), false);
  assert.equal(alertSupport({}), "unsupported");
  function N() {}
  N.permission = "denied";
  assert.equal(alertSupport({ Notification: N }), "blocked");
  N.permission = "default";
  assert.equal(alertSupport({ Notification: N }), "supported");
});

import { alignmentPositions, byteCapacity, formatBits, makeQr, qrPath, rsRemainder, versionBits } from "./qrcode.js";

test("QR code: error correction and format bits match the standard's examples", () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.equal(formatBits(0, 0).toString(2).padStart(15, "0"), "101010000010010");
  assert.equal(formatBits(0, 5).toString(2).padStart(15, "0"), "100000011001110");
  assert.equal(versionBits(7), 0x7c94);
  assert.deepEqual([1, 2, 5, 9, 10, 20].map(byteCapacity), [14, 26, 84, 180, 213, 666]);
  assert.deepEqual(alignmentPositions(20), [6, 34, 62, 90]);
});

test("QR code: an authenticator link fits, with finder squares in three corners", () => {
  const uri = "otpauth://totp/Gamaa%20ERP:someone%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Gamaa%20ERP&algorithm=SHA1&digits=6&period=30";
  const qr = makeQr(uri);
  assert.equal(qr.size, qr.version * 4 + 17);
  for (const [x, y] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
    assert.equal(qr.modules[y][x], true);
    assert.equal(qr.modules[y + 1][x + 1], false);
    assert.equal(qr.modules[y + 3][x + 3], true);
  }
  assert.equal(qr.modules[qr.size - 8][8], true);
  assert.match(qrPath(qr), /^M\d+,\d+h1v1h-1z/);
  assert.throws(() => makeQr("x".repeat(700)), /too long/);
});

import { plainEntryText } from "./format.js";

test("old entry text shows the payment method in plain words", () => {
  assert.equal(plainEntryText("Payment received via bank_transfer"), "Payment received by bank transfer");
  assert.equal(plainEntryText("Paid via credit_card"), "Paid by credit card");
  assert.equal(plainEntryText("Fee for the via_duct project"), "Fee for the via_duct project");
  assert.equal(plainEntryText(null), null);
});

test("buildCsv escapes quotes and neutralizes spreadsheet formula injection", async () => {
  const { buildCsv } = await import("./csv.js");
  const out = buildCsv(["Name", "Formula", "Amount"], [
    ['Alice "A"', "=CMD|'/c calc'!A0", 1250],
    ["Bob", "+SUM(1,2)", "-50"],
  ]);
  assert.equal(out, [
    '"Name","Formula","Amount"',
    '"Alice ""A""","\'=CMD|\'/c calc\'!A0","1250"',
    '"Bob","\'+SUM(1,2)","\'-50"',
  ].join("\r\n"));
});
