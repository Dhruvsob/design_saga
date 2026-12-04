// Two-step sign-in with an authenticator app (2026-12-04): small pure helpers
// shared by the sign-in page and the Security dialog.

/** Digits only, at most 6: "123 456" and "123-456" are read as typed. */
export function cleanAppCode(value) {
  return String(value ?? "").replace(/\D/g, "").slice(0, 6);
}

/** Recovery codes look like "abcd-efgh"; case and the dash do not matter. */
export function cleanRecoveryCode(value) {
  const raw = String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

export const appCodeReady = (value) => cleanAppCode(value).length === 6;
export const recoveryCodeReady = (value) => cleanRecoveryCode(value).replace("-", "").length === 8;

/** The text saved by "Download" next to the recovery codes. */
export function recoveryCodesText(codes, account, when = new Date()) {
  const day = when.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  return [
    "Gamaa ERP: recovery codes for two-step sign-in",
    `Account: ${account || ""}`,
    `Made on: ${day}`,
    "",
    "Use one of these if you cannot use your authenticator app.",
    "Each code works once. Keep them somewhere safe, away from your phone.",
    "",
    ...(codes || []).map((c, i) => `${String(i + 1).padStart(2, " ")}. ${c}`),
    "",
  ].join("\n");
}

/** What to tell the person when the code step fails, and whether they must
 *  go back and enter their password again (the sign-in timed out). */
export function twoStepFailure(error) {
  if (!error?.response) {
    return { message: "Can't reach the server. Check your internet connection and try again.", restart: false };
  }
  const { status, data } = error.response;
  const detail = typeof data?.detail === "string" ? data.detail : "";
  if (status === 410) return { message: detail || "This sign-in timed out. Enter your password again.", restart: true };
  if (status === 429) return { message: detail || "Too many wrong codes. Wait 15 minutes and try again.", restart: true };
  if (status === 422) return { message: "Type the 6-digit code from your app.", restart: false };
  if (status >= 500) return { message: detail || "The server had a problem. Please try again in a moment.", restart: false };
  return { message: detail || "That code is not right. Type the newest code from your app.", restart: false };
}
