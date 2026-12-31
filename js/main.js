// the-eye show-off: wires the page together. Each section is its own module; they share one clock (meter.js).
import { cutAll } from "./squircle.js";
import { tilt } from "./spring.js";
import { iris } from "./iris.js";
import { hero, freeze } from "./hero.js";
import { witness, notice } from "./witness.js";
import { puck } from "./puck.js";
import { replay } from "./replay.js";
import { corner } from "./corner.js";
import { outside } from "./outside.js";

cutAll();
for (const el of document.querySelectorAll("[data-tilt]")) tilt(el);

iris(document.getElementById("iris"));
witness();
hero();
puck();
corner();
outside();
replay().catch((e) => { document.getElementById("replay-report").textContent = `The recording did not load: ${e.message}.`; });

// The install line runs the repo straight from GitHub; as a plugin it is two commands, and Claude Code takes one at a
// time, so each has its own button. Both ways lie in the same place and only one shows.
const how = document.getElementById("how"), cmdNote = document.getElementById("cmd-note");
const NOTE = {
  server: "Fetches the repo from GitHub and runs it with Bun, no checkout needed. The manual's outline reaches the agent as the server's instructions.",
  plugin: "Two commands, one after the other, inside Claude Code. Brings the server and the manual as a skill together, and runs bun install by itself on its first start. Use one or the other, not both: two servers would queue behind each other.",
};
const showHow = () => {
  const picked = new FormData(how).get("how");
  for (const el of document.querySelectorAll("[data-how]")) el.classList.toggle("off", el.dataset.how !== picked);
  cmdNote.textContent = NOTE[picked];
};
how.addEventListener("input", showHow);
how.addEventListener("submit", (e) => e.preventDefault());
showHow(); // a reload may bring the other choice back
for (const btn of document.querySelectorAll("[data-copy]")) {
  const code = document.getElementById(btn.dataset.copy);
  let back = 0;
  btn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(code.textContent); btn.textContent = "Copied"; notice(`on your clipboard, ${code.textContent.length} characters`); }
    catch { btn.textContent = "Select it and copy"; }
    clearTimeout(back);
    back = setTimeout(() => { btn.textContent = "Copy"; }, 1600);
  });
}
// The server's answer says what each chapter of the manual costs to read, off the disk.
fetch("config.json").then((r) => r.json()).then((c) => {
  for (const el of document.querySelectorAll("[data-chapter]")) {
    const n = c.manual?.[el.dataset.chapter];
    if (n) el.textContent = n.toLocaleString("en-US");
  }
}).catch(() => {});
