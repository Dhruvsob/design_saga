import api from "./api";
import { confirmAction } from "./confirm";
import { duplicateBody, duplicateTitle } from "./duplicates";

/** Look-alike records for a client, vendor or lead about to be added.
 *  Resolves [] when the check cannot run: a failed check never blocks saving. */
export async function findDuplicates(kind, fields) {
  try {
    const { data } = await api.post("/duplicates/check", { kind, ...fields });
    return Array.isArray(data?.matches) ? data.matches : [];
  } catch {
    return [];
  }
}

/** True when nothing like it exists, or the person chose to add it anyway. */
export async function confirmNotDuplicate(kind, fields) {
  const matches = await findDuplicates(kind, fields);
  if (!matches.length) return true;
  return confirmAction({
    title: duplicateTitle(matches, kind),
    body: duplicateBody(matches, kind),
    confirmLabel: "Add anyway",
    cancelLabel: "Go back",
  });
}
