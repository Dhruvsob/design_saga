// Dictated tasks: one spoken sentence becomes a draft task (title, due date and
// priority) that the person checks before saving. Pure functions; `today` is
// injectable so the rules can be tested without the clock. Dates are local
// calendar days in YYYY-MM-DD, the format of the form's date input.

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july",
  "august", "september", "october", "november", "december"];
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10 };

// Words that lead into a date ("due on", "by", "before" …), removed with it.
const LEAD = "(?:(?:due|deadline)\\s+(?:on\\s+|by\\s+)?|by\\s+|on\\s+|for\\s+|before\\s+|until\\s+|till\\s+)?";
const ORDINAL = "(?:st|nd|rd|th)?";
const NOT_POSSESSIVE = "(?!['’]s)";
const MONTH_RE = MONTHS.join("|");
const WEEKDAY_RE = WEEKDAYS.join("|");

function iso(day) {
  const mm = String(day.getMonth() + 1).padStart(2, "0");
  const dd = String(day.getDate()).padStart(2, "0");
  return `${day.getFullYear()}-${mm}-${dd}`;
}

function addDays(day, n) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + n);
}

// A real calendar date, or null (31 February is not one).
function makeDate(year, monthIndex, day) {
  const d = new Date(year, monthIndex, day);
  return d.getFullYear() === year && d.getMonth() === monthIndex && d.getDate() === day ? d : null;
}

// A day and month said without a year: the next time it comes round, today included.
function nextOccurrence(start, monthIndex, day) {
  const thisYear = makeDate(start.getFullYear(), monthIndex, day);
  if (thisYear && thisYear >= start) return thisYear;
  return makeDate(start.getFullYear() + 1, monthIndex, day);
}

function dayMonth(start, day, monthName, year) {
  const month = MONTHS.indexOf(String(monthName).toLowerCase());
  if (month < 0) return null;
  return year ? makeDate(Number(year), month, day) : nextOccurrence(start, month, day);
}

// Numbers are day first, as written in India: 12/1 is 12 January.
function numericDate(start, day, month, year) {
  if (month < 1 || month > 12) return null;
  if (!year) return nextOccurrence(start, month - 1, day);
  const full = year.length === 2 ? 2000 + Number(year) : Number(year);
  return makeDate(full, month - 1, day);
}

// "Friday" or "this Friday": the next Friday, today included.
// "next Friday": the Friday of next week (weeks start on Monday).
function weekday(start, which, name) {
  const target = WEEKDAYS.indexOf(String(name).toLowerCase());
  const todayDow = start.getDay();
  if (String(which || "").toLowerCase() === "next") {
    const sinceMonday = (todayDow + 6) % 7;
    return addDays(start, 7 - sinceMonday + ((target + 6) % 7));
  }
  return addDays(start, (target - todayDow + 7) % 7);
}

const DATE_RULES = [
  { re: new RegExp(`\\b${LEAD}(\\d{4})-(\\d{2})-(\\d{2})\\b`, "i"),
    when: (m) => makeDate(Number(m[1]), Number(m[2]) - 1, Number(m[3])) },
  { re: new RegExp(`\\b${LEAD}(?:the\\s+)?day after tomorrow\\b`, "i"),
    when: (m, start) => addDays(start, 2) },
  { re: new RegExp(`\\b${LEAD}(?:today|tonight|(?:the\\s+)?end of (?:the\\s+)?day|eod)\\b${NOT_POSSESSIVE}`, "i"),
    when: (m, start) => start },
  { re: new RegExp(`\\b${LEAD}tomorrow\\b${NOT_POSSESSIVE}`, "i"),
    when: (m, start) => addDays(start, 1) },
  { re: new RegExp(`\\b(?:due\\s+|by\\s+)?(?:with)?in\\s+(\\d{1,3}|${Object.keys(NUMBER_WORDS).join("|")})\\s+(days?|weeks?)\\b`, "i"),
    when: (m, start) => {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1].toLowerCase()];
      return addDays(start, /^week/i.test(m[2]) ? n * 7 : n);
    } },
  { re: new RegExp(`\\b${LEAD}(?:the\\s+)?(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?(${MONTH_RE})(?:,?\\s+(\\d{4}))?\\b`, "i"),
    when: (m, start) => dayMonth(start, Number(m[1]), m[2], m[3]) },
  { re: new RegExp(`\\b${LEAD}(${MONTH_RE})\\s+(?:the\\s+)?(\\d{1,2})${ORDINAL}(?:,?\\s+(\\d{4}))?\\b`, "i"),
    when: (m, start) => dayMonth(start, Number(m[2]), m[1], m[3]) },
  { re: new RegExp(`\\b${LEAD}(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?\\b`, "i"),
    when: (m, start) => numericDate(start, Number(m[1]), Number(m[2]), m[3]) },
  { re: new RegExp(`\\b${LEAD}(?:(this|next|coming)\\s+)?(${WEEKDAY_RE})\\b${NOT_POSSESSIVE}`, "i"),
    when: (m, start) => weekday(start, m[1], m[2]) },
];

const PRIORITY_RULES = [
  { re: /\b(?:urgent(?:ly)?|asap|as soon as possible|immediately|right away)\b[,:]?/i, priority: "urgent" },
  { re: /\b(?:high priority|priority high)\b[,:]?/i, priority: "high" },
];

// Openers people say before the task itself.
const FILLER = /^(?:(?:please|okay|ok)\s+)?(?:(?:add|create|make|new)\s+(?:a\s+)?task\s*(?:to|for|:)?\s+|remind me to\s+|(?:i|we) need to\s+|task\s*:\s*)/i;

function cut(text, match) {
  return `${text.slice(0, match.index)} ${text.slice(match.index + match[0].length)}`;
}

function tidy(text) {
  let t = String(text || "").replace(/\s+/g, " ").replace(/\s+([,.;:!?])/g, "$1").trim();
  t = t.replace(/^[\s,.;:!?-]+/, "").replace(/[\s,.;:!?-]+$/, "");
  t = t.replace(FILLER, "");
  t = t.replace(/\s+(?:by|on|due|for|before|until|till|at)$/i, "").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "";
}

/**
 * A draft task from dictated text: { title, due_date, priority, date_text }.
 * `due_date` is "" when no date was heard; `priority` is "", "high" or "urgent";
 * `date_text` is the words the date was read from, to show back to the person.
 */
export function parseDictatedTask(text, today = new Date()) {
  const spoken = String(text || "").replace(/\s+/g, " ").trim();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  let rest = spoken;
  let dueDate = "";
  let dateText = "";
  for (const rule of DATE_RULES) {
    const m = rest.match(rule.re);
    if (!m) continue;
    const when = rule.when(m, start);
    if (!when) continue;
    dueDate = iso(when);
    dateText = m[0].trim();
    rest = cut(rest, m);
    break;
  }
  let priority = "";
  for (const rule of PRIORITY_RULES) {
    const m = rest.match(rule.re);
    if (!m) continue;
    priority = rule.priority;
    rest = cut(rest, m);
    break;
  }
  return { title: tidy(rest) || tidy(spoken), due_date: dueDate, priority, date_text: dateText };
}

/** The browser's speech recogniser, or null where there is none (Firefox, older Safari). */
export function speechRecognitionCtor(win = globalThis) {
  return (win && (win.SpeechRecognition || win.webkitSpeechRecognition)) || null;
}

const ERROR_MESSAGES = {
  "not-allowed": "Microphone access is blocked. Allow it for this site to dictate.",
  "service-not-allowed": "This browser does not allow dictation here.",
  "audio-capture": "No microphone was found.",
  "no-speech": "Nothing was heard. Try again.",
  network: "Dictation needs an internet connection.",
  "language-not-supported": "Dictation is not available in this language.",
};

/** What to tell the person when dictation stops with an error; "" when they stopped it. */
export function dictationErrorMessage(code) {
  if (code === "aborted") return "";
  return ERROR_MESSAGES[code] || "Dictation stopped. Try again.";
}
