/**
 * The rule every eye_drive call is held to, whoever sends it: no move is planned past what has been seen. `pastSight`
 * (wing.ts) finds the first move that is; this says so to its writer, before anything opens and before any queue.
 * Pure. THE_EYE_COURSES=1 in the server's environment is the user's switch.
 */
import { HORIZON, parseWing, pastSight } from "./wing.ts";

/** Why an eye_drive call is a course, with the part of it that may be sent now; null when it is not one. */
export function course(i: any): string | null {
  const steps: any[] = Array.isArray(i?.steps) ? i.steps : [];
  const w = typeof i?.wing === "string" && i.wing.trim() ? parseWing(i.wing) : { moves: [] as any[], words: [] as string[] };
  if ("error" in w) return null; // the tool says what is wrong with it, and nothing is sent
  const far = pastSight([...w.moves, ...steps.map((step) => ({ k: "exact", step }))]);
  if (!far) return null;
  const n = far.at - w.moves.length, bad = n < 0 ? w.words[far.at] : `steps[${n}] ${steps[n]?.op}`;
  const now = [far.at > 0 && w.words.length ? `wing:'${w.words.slice(0, far.at).join(" ")}'` : "", n > 0 ? `steps[0…${n - 1}]` : ""].filter(Boolean).join(" with ");
  const why = far.kind === "horizon"
    ? `${bad} is number ${HORIZON + 1} of the presses and lifts in one call. A hand has the one it is on and two more in mind, no further.`
    : far.after === "press"
      ? `${bad} comes after a press and is aimed at what you expect that press to leave on the screen. You have not seen it.`
      : `${bad} presses a place after a scroll. Something else is there now, and you have not seen what.`;
  return `NOT RUN, nothing was sent: this is a course, not driving. ${why}\n`
    + `- Send only the part before it${now ? `: ${now}` : ""}. Leave end off. Read what each press did and what is NEW, then choose the next move from that.\n`
    + (far.kind === "blind" ? `- Or say what you expect and go to it by name: expect:"Save" "Save" tap (steps: {op:"expect", on:"Save"}, {op:"click", on:"Save"}). The hand stops there if it did not come.\n` : "")
    + `Do not write the same course another way: what the app really does is what you are here to find out.`;
}
