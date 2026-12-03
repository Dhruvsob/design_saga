// Number boxes in forms.
//
// A box for an amount someone has not entered yet starts blank, so its grey hint
// ("Amount *", "Rate %", "Min purchase to earn (₹)") stays visible, and a typed
// amount never lands after a pre-filled 0. Clearing a box leaves it blank instead
// of snapping back to 0. When the form is saved, a blank box counts as 0.

/** Value for state from an <input type="number"> change: "" stays "", text becomes a number. */
export function typedNumber(value) {
  if (value === "" || value === null || value === undefined) return "";
  const n = Number(value);
  return Number.isFinite(n) ? n : "";
}

/** Value to send to the server: blank, missing or unreadable means 0. */
export function amountOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Saved settings show blank for a 0 that only means "not set", so the hint shows again. */
export function blankIfZero(value) {
  return value === 0 || value === "0" || value === null || value === undefined ? "" : value;
}

// Scrolling the page with the pointer over a focused number box changes the amount in
// Chrome and Edge (₹25,000 becomes ₹24,999 without anyone noticing). Taking the focus
// off the box first lets the page scroll and leaves the amount alone.
export function shouldBlurOnWheel(target, active) {
  return Boolean(target && target === active && target.tagName === "INPUT"
    && String(target.type).toLowerCase() === "number");
}

export function installNumberWheelGuard(doc) {
  const onWheel = (event) => {
    if (shouldBlurOnWheel(event.target, doc.activeElement)) event.target.blur();
  };
  doc.addEventListener("wheel", onWheel, { passive: true, capture: true });
  return () => doc.removeEventListener("wheel", onWheel, { capture: true });
}
