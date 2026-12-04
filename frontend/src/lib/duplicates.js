// Wording for the "this may already exist" check (pure, unit-tested).
// The server says which fields matched (core/duplicates.py); it never sends
// the stored phone number or email back.

const FIELD_WORDS = { name: "name", phone: "phone number", email: "email", gstin: "GSTIN" };
const KIND_WORDS = { client: "client", vendor: "vendor", lead: "lead" };

function joinWords(words) {
  if (words.length < 2) return words[0] || "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** "KPR Associates (existing client, archived): same phone number and name" */
export function describeMatch(match, noun) {
  const notes = [];
  if (match.kind && match.kind !== noun) notes.push(`existing ${KIND_WORDS[match.kind] || match.kind}`);
  if (match.archived) notes.push(match.kind === "vendor" ? "inactive" : "archived");
  const label = notes.length ? `${match.name} (${notes.join(", ")})` : match.name;
  const fields = (match.matched_on || []).map((k) => FIELD_WORDS[k] || k);
  return fields.length ? `${label}: same ${joinWords(fields)}` : label;
}

/** A lead whose only look-alikes are clients is a returning client, not a duplicate. */
function onlyClientsForLead(matches, noun) {
  return noun === "lead" && matches.length > 0 && matches.every((m) => m.kind === "client");
}

export function duplicateTitle(matches, noun) {
  return onlyClientsForLead(matches, noun) ? "This may be a returning client" : `This ${noun} may already exist`;
}

/** Why a second record hurts, in the words of each kind. */
function duplicateAdvice(matches, noun) {
  if (onlyClientsForLead(matches, noun)) {
    return "Add the lead anyway? When you convert it, you can put the new project under the existing client.";
  }
  if (noun === "lead") {
    return "Two open leads for one enquiry get followed up twice. Add a new lead anyway?";
  }
  return `Two records for one ${noun} split their history and accounts. Add a new ${noun} anyway?`;
}

/** Dialog text listing the look-alike records, one per line. */
export function duplicateBody(matches, noun) {
  const lines = matches.map((m) => `• ${describeMatch(m, noun)}`);
  return `${lines.join("\n")}\n\n${duplicateAdvice(matches, noun)}`;
}

/** The first existing, non-archived client among the matches, if any. */
export function returningClient(matches) {
  return (matches || []).find((m) => m.kind === "client" && !m.archived) || null;
}
