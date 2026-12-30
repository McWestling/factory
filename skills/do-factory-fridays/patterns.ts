// Counts hand-named recurring asks across human prompts.
// Usage: node patterns.ts <data.json> [show '<name prefix>' N | unmatched N]
import { execFileSync } from "node:child_process";
import path from "node:path";

export const PATTERNS: Record<string, RegExp> = {
  "wrap-up ritual: commit, push, update PR, evidence comment, get it mergeable": /evidence comment|(commit|push)[^.]{0,60}(update the pr|pr description)|get (this|the pr|it|everything)[^.]{0,20}(ready|merg)|ready to merge|all the normal checks|update the pr\b/i,
  "status check: good to close? anything needed from me? what am I waiting for?": /good to close|needed from me|what (do i|should i) do next|what am i waiting|is everything pushed|anything (else )?(from this thread|we need to (push|save))|what'?s next|are we done|is (this|it) (done|ready|merged|good)|should i be doing|how are we looking|are we good|still sitting|taking so lo|anything to clean/i,
  "show me: screenshot, desktop and mobile, Storybook, demo, can't see it": /screenshot|desktop and mobile|storybook|run a demo|can'?t see|show me|can (we|i) see|preview (url|link|build)|where can i (see|look)/i,
  "retry, a preview slot should be free": /(slot|space) should be free|try again|retry/i,
  "file it: make a triage issue / Linear ticket for this": /triage issue|(file|make|create|open|worth) (a|an|some)[^.]{0,25}(issue|ticket)|needs? another ticket|linear issue/i,
  "match Opal: reuse the pattern we already worked out there": /\bopal/i,
  "ask for Impeccable: pass, review, critique, discuss": /impeccable/i,
  "N prototypes or mocks to react to": /prototype|mock (all|up|\w+ of)|\b(5|five|three|3) (new )?(designs|options|ideas|versions)/i,
  "fix the merge conflicts": /merge conflict|conflicts? with main|merge main/i,
  "get the checks green / CI": /checks? (are |is |all )?(green|ready|pass)|\bci\b|preflight/i,
  "run the next skill: /do-review, /do-closeout, I merged it": /do-review|do-closeout|i merged|kick off the (new )?review|re-?review/i,
  "less copy: excessive, wordy, simplify, trim": /excessive|wordy|too (much|many|long|busy)|simplif|trim |shorter|concise|plain(er)? (english|language)/i,
  "help article for this feature": /help (article|page|content|doc)/i,
  "let's discuss / I don't understand / why": /discuss|i don'?t (fully )?understand|not sure i (fully )?understand|what makes you think|explain/i,
  "give me a checklist / exact steps for my part": /checklist|step by step|walk me through|what do i (need|have) to do/i,
  "dispatch or delegate it": /^(?!\$do-).*(dispatch|delegat)/i,
  "I did my manual step, carry on": /i (did|ran|added|merged|just did|have done|'ve (just )?done)\b|it'?s done|it worked|tick it/i,
  "do it for me: mark it ready, set it to done, clean it up": /for me\b|mark it ready|set it to done|clean(ed)? up/i,
};

if (import.meta.main) {
  const data = process.argv[2];
  if (!data) throw new Error("usage: patterns.ts <data.json> [show '<name prefix>' N | unmatched N]");
  const analyzePath = path.join(import.meta.dirname, "analyze.ts");
  const out = execFileSync("node", [analyzePath, data, "grep", ".", "", "100000"], { encoding: "utf8", maxBuffer: 1e9 }).split("\n").filter((l) => l.startsWith("- ["));
  const rows = out.map((l) => ({ l, text: l.slice(l.indexOf("] ") + 2), ctx: l.slice(3, l.indexOf("]")) }));
  console.log(`${rows.length} human prompts`);
  const hit = new Set<number>();
  const res = Object.entries(PATTERNS).map(([name, re]) => {
    const m = rows.filter((r, i) => !/^[/$]do-\w+ [A-Z]+-\d+ (Delegated|Attended) run/.test(r.text) && re.test(r.text) && (hit.add(i), true));
    const skills: Record<string, number> = {};
    for (const r of m) { const s = r.ctx.split(" ").pop()!; skills[s] = (skills[s] ?? 0) + 1; }
    return { name, n: m.length, skills: Object.entries(skills).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(", "), ex: m };
  }).sort((a, b) => b.n - a.n);
  for (const r of res) console.log(`${String(r.n).padStart(4)}  ${r.name}\n        after: ${r.skills}`);
  console.log(`matched ${hit.size}, unmatched ${rows.length - hit.size}`);
  if (process.argv[3] === "unmatched") {
    const limit = +(process.argv[4] ?? 40);
    const un = rows.filter((_, i) => !hit.has(i) && _.text.split(" ").length >= 6);
    const step = Math.max(1, Math.floor(un.length / limit));
    un.filter((_, i) => i % step === 0).forEach((r) => console.log(`- [${r.ctx.split(" ").pop()}] ${r.text.slice(0, 170)}`));
  }
  if (process.argv[3] === "show") {
    const limit = +(process.argv[5] ?? 20);
    res.find((r) => r.name.startsWith(process.argv[4]))?.ex.slice(0, limit).forEach((r) => console.log(`- [${r.ctx}] ${r.text.slice(0, 200)}`));
  }
}
