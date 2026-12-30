// Reads extract.ts output and prints token-spend tables and repeated-prompt clusters.
// Usage: node analyze.ts <data.json> [spend|prompts|grep <regex>]
import fs from "node:fs";

const d = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const mode = process.argv[3] ?? "spend";

// API-equivalent $ per million input-equivalent tokens, derived from the transcripts' own cost-state rows.
const RATE: Record<string, number> = { "claude-fable-5-2": 5.78, "claude-opus-5-6": 3.36, "claude-opus-5-5": 3.02, "claude-sonnet-5-6": 1.79, "claude-sonnet-5-5": 1.48, "claude-haiku-5-5": 0.2 };
const weighted = (u: any) => u.in + 5 * u.out + 0.1 * u.cr + 1.25 * (u.cw - u.cw1h) + 2 * u.cw1h;
const usd = (u: any) => (u.src === "claude" ? (weighted(u) * (RATE[u.model] ?? 0)) / 1e6 : 0);
const raw = (u: any) => u.in + u.out + u.cr + u.cw;
const weekBucket = (ts: string) => {
  const day = +ts.slice(8, 10);
  return `${ts.slice(0, 7)}-${String(Math.floor((day - 1) / 7) * 7 + 1).padStart(2, "0")}+`;
};

const repoOf = (cwd: string) => {
  const p = cwd.replace(/^\/(?:Users|home)\/[^/]+\//, "");
  const m = p.match(/^orca\/workspaces\/([^/]+)/) ?? p.match(/^Code\/[^/]+\/([^/]+)/) ?? p.match(/orca-workspaces-([a-z]+)/);
  return m ? m[1] : p.split("/").slice(0, 2).join("/") || "(none)";
};

// Skill timelines. Workflow skills are slash commands (Claude) or $name / <skill> (Codex).
const events: Record<string, { ts: string; skill: string; how: string }[]> = {};
const push = (s: string, e: any) => (events[s] ??= []).push(e);
for (const s of d.skills) push(s.session, s);
for (const p of d.prompts)
  if (p.src === "codex") {
    const m = p.text.trimStart().match(/^\$([a-z][a-z-]+)/) ?? p.text.match(/^\s*<skill>\s*<name>([^<]+)<\/name>/);
    if (m) push(p.session, { ts: p.ts, skill: m[1], how: "slash" });
  }
for (const l of Object.values(events)) l.sort((a, b) => (a.ts < b.ts ? -1 : 1));
const skillAt = (session: string, ts: string, any = false) => {
  let s = "(no skill)";
  for (const e of events[session] ?? []) {
    if (e.ts > ts) break;
    if (any || e.how === "slash") s = e.skill;
  }
  return s.replace(/^mattpocock-skills:/, "");
};

const table = (title: string, rows: any[], key: (r: any) => string, n = 15) => {
  const t: Record<string, any> = {};
  for (const r of rows) {
    const a = (t[key(r)] ??= { usd: 0, raw: 0, out: 0, turns: 0, sessions: new Set() });
    a.usd += usd(r); a.raw += raw(r); a.out += r.out; a.turns++; a.sessions.add(r.session);
  }
  const total = rows.reduce((s, r) => s + usd(r), 0);
  console.log(`\n## ${title}`);
  for (const [k, a] of Object.entries(t).sort((x, y) => y[1].usd - x[1].usd || y[1].raw - x[1].raw).slice(0, n))
    console.log(`${k.padEnd(52)} $${a.usd.toFixed(0).padStart(5)} ${total ? ((a.usd / total) * 100).toFixed(0).padStart(3) + "%" : ""} ${(a.raw / 1e6).toFixed(0).padStart(6)}M tok ${(a.out / 1e6).toFixed(1).padStart(5)}M out ${String(a.sessions.size).padStart(4)} sess ${String(a.turns).padStart(6)} calls  $${(a.usd / a.sessions.size).toFixed(2)}/sess`);
};

if (mode === "spend") {
  const U = d.usage.filter((u: any) => u.model !== "<synthetic>");
  const C = U.filter((u: any) => u.src === "claude"), X = U.filter((u: any) => u.src === "codex");
  console.log(`Claude: $${C.reduce((s: number, u: any) => s + usd(u), 0).toFixed(0)} API-equivalent, ${(C.reduce((s: number, u: any) => s + raw(u), 0) / 1e9).toFixed(2)}B tokens, ${new Set(C.map((u: any) => u.session)).size} sessions`);
  console.log(`Codex: ${(X.reduce((s: number, u: any) => s + raw(u), 0) / 1e9).toFixed(2)}B tokens, ${new Set(X.map((u: any) => u.session)).size} sessions (no dollar figure in transcripts)`);
  const parts = { in: 0, out: 0, cr: 0, cw5: 0, cw1h: 0 };
  for (const u of C) { const r = (RATE[u.model] ?? 0) / 1e6; parts.in += u.in * r; parts.out += 5 * u.out * r; parts.cr += 0.1 * u.cr * r; parts.cw5 += 1.25 * (u.cw - u.cw1h) * r; parts.cw1h += 2 * u.cw1h * r; }
  console.log("Claude $ by token class:", Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])));
  table("Claude by repo", C, (u) => repoOf(u.cwd));
  table("Codex by repo", X, (u) => repoOf(u.cwd));
  table("Claude by workflow skill", C, (u) => skillAt(u.session, u.ts));
  table("Claude by most recent skill of any kind", C, (u) => skillAt(u.session, u.ts, true), 20);
  table("Codex by workflow skill", X, (u) => skillAt(u.session, u.ts));
  table("Claude by model", C, (u) => u.model);
  table("Claude by skill x model", C, (u) => `${skillAt(u.session, u.ts)} | ${u.model}`, 20);
  table("Claude main thread vs subagents", C, (u) => (u.side ? "subagent" : "main"));
  table("Claude by week", C, (u) => weekBucket(u.ts));
  table("Claude by repo x skill", C, (u) => `${repoOf(u.cwd)} | ${skillAt(u.session, u.ts)}`, 20);
  table("Costliest Claude sessions", C, (u) => `${repoOf(u.cwd)} | ${(d.branches[u.session] ?? "").split("/").pop()?.slice(0, 22)} | ${(d.titles[u.session] ?? "").slice(0, 40)}`, 20);

  // Habits
  const bySession: Record<string, any[]> = {};
  for (const u of C) if (!u.side) (bySession[u.session] ??= []).push(u);
  let idle1h = 0, idle5m = 0, idleN = 0, late = 0, lateTurns = 0;
  const sessUsd: number[] = [];
  for (const rows of Object.values(bySession)) {
    rows.sort((a, b) => (a.ts < b.ts ? -1 : 1));
    sessUsd.push(rows.reduce((s, r) => s + usd(r), 0));
    rows.forEach((r, i) => {
      const r$ = (RATE[r.model] ?? 0) / 1e6;
      if (i) {
        const gap = (Date.parse(r.ts) - Date.parse(rows[i - 1].ts)) / 60000;
        const rewrite = (1.25 * (r.cw - r.cw1h) + 2 * r.cw1h) * r$;
        if (gap > 60 && r.cw > 20000) { idle1h += rewrite; idleN++; } else if (gap > 5 && r.cw > 20000 && r.cr < r.cw) idle5m += rewrite;
      }
      if (r.cr + r.cw + r.in > 200_000) { late += usd(r); lateTurns++; }
    });
  }
  sessUsd.sort((a, b) => b - a);
  const tot = sessUsd.reduce((s, v) => s + v, 0);
  console.log("\n## Habits (Claude main threads)");
  console.log(`Cache rebuilt after >1h idle: $${idle1h.toFixed(0)} over ${idleN} resumes; after 5-60 min with a cold cache: $${idle5m.toFixed(0)}`);
  console.log(`Calls made with >200K tokens of context: ${lateTurns} calls, $${late.toFixed(0)}`);
  if (sessUsd.length && tot > 0) {
    console.log(`Top 10 sessions: ${((sessUsd.slice(0, 10).reduce((s, v) => s + v, 0) / tot) * 100).toFixed(0)}% of spend; top 50: ${((sessUsd.slice(0, 50).reduce((s, v) => s + v, 0) / tot) * 100).toFixed(0)}%; median session $${sessUsd[Math.floor(sessUsd.length / 2)].toFixed(2)}; ${sessUsd.filter((v) => v > 20).length} sessions over $20`);
  }
  const comp = d.prompts.filter((p: any) => p.text.startsWith("This session is being continued"));
  const ct: Record<string, number> = {};
  for (const p of comp) { const k = skillAt(p.session, p.ts); ct[k] = (ct[k] ?? 0) + 1; }
  console.log(`Compactions: ${comp.length} in ${new Set(comp.map((p: any) => p.session)).size} sessions`, ct);
  const tt: Record<string, number> = {}, bs: Record<string, number> = {};
  for (const [k, n] of Object.entries(d.tools as Record<string, number>)) { const [s, name, kind] = k.split("\t"); tt[name] = (tt[name] ?? 0) + n; if (kind) bs[kind] = (bs[kind] ?? 0) + n; void s; }
  console.log("Tool calls:", Object.entries(tt).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k} ${v}`).join(", "));
  console.log("Bash kinds:", bs);
  const fv: Record<string, number> = {};
  for (const [k, n] of Object.entries(d.tools as Record<string, number>)) { const [s, , kind] = k.split("\t"); if (kind === "factory-verifier") fv[s] = n; }
  const fvs = Object.values(fv).sort((a, b) => b - a);
  if (fvs.length) {
    console.log(`factory-verifier: ${fvs.reduce((s, v) => s + v, 0)} calls in ${fvs.length} sessions; max ${fvs[0]}, median ${fvs[Math.floor(fvs.length / 2)]}`);
  } else {
    console.log("factory-verifier: 0 calls in 0 sessions");
  }
}

// ---------- prompts ----------
const clean = (t: string) =>
  t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, " [paste] ")
    .replace(/\[Image[^\]]*\]/g, " ").replace(/\[Pasted text[^\]]*\]/g, " [paste] ").replace(/\s+/g, " ").trim();
const human = d.prompts
  .filter((p: any) => (p.src === "claude" ? (p.meta.promptSource === "sdk" || p.meta.promptSource === "typed") && (p.meta.turnOrigin === "sdk" || p.meta.turnOrigin === "human") && !/^<(wake|relay|task-notification)/.test(p.text.trimStart()) : (p.meta.kinds ?? []).includes("user.text")))
  .map((p: any) => ({ ...p, text: clean(p.text) }))
  .filter((p: any) => p.text && !/^(Name this chat from|Generate a short git branch name|──── From: |<wake )/i.test(p.text))
  .filter((p: any) => (process.env.WHO === "dispatched") === p.text.startsWith("[dispatched]"));
const redact = (t: string) =>
  t
    .replace(/eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g, "[redacted]")
    .replace(/[A-Za-z0-9_\-]{28,}/g, "[redacted]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]");
const norm = (t: string) => redact(t).toLowerCase().replace(/\b[a-z]{2,6}-\d+\b/g, "id-n").replace(/#\d+/g, "#n").replace(/https?:\/\/\S+/g, "url").replace(/[^a-z0-9#\s-]/g, " ").replace(/\s+/g, " ").trim();

if (mode === "prompts") {
  console.log(`Human prompts: ${human.length} (claude ${human.filter((p: any) => p.src === "claude").length}, codex ${human.filter((p: any) => p.src === "codex").length}) in ${new Set(human.map((p: any) => p.session)).size} sessions`);
  const words = human.map((p: any) => norm(p.text).split(" ").length).sort((a: number, b: number) => a - b);
  if (words.length) console.log(`Median ${words[words.length >> 1]} words; ${words.filter((w: number) => w <= 12).length} of them 12 words or fewer`);
  // Greedy near-duplicate clustering on word-bigram Jaccard.
  const items = human.map((p: any) => { const w = norm(p.text).split(" ").slice(0, 80); const g = new Set<string>(w.length < 3 ? [w.join(" ")] : w.slice(0, -1).map((x: string, i: number) => `${x} ${w[i + 1]}`)); return { p, g, n: w.length }; });
  const clusters: { rep: any; members: any[] }[] = [];
  for (const it of items) {
    let best: any, bs = 0;
    for (const c of clusters) {
      if (Math.min(c.rep.n, it.n) / Math.max(c.rep.n, it.n) < 0.5) continue;
      let inter = 0;
      for (const g of it.g) if (c.rep.g.has(g)) inter++;
      const j = inter / (it.g.size + c.rep.g.size - inter);
      if (j > bs) { bs = j; best = c; }
    }
    if (best && bs >= 0.55) best.members.push(it); else clusters.push({ rep: it, members: [it] });
  }
  console.log(`\n## Near-identical prompt clusters (3+ uses)`);
  for (const c of clusters.filter((c) => c.members.length >= 3).sort((a, b) => b.members.length - a.members.length).slice(0, 70)) {
    const tally = (f: (m: any) => string) => { const t: Record<string, number> = {}; for (const m of c.members) t[f(m)] = (t[f(m)] ?? 0) + 1; return Object.entries(t).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} ${v}`).join(", "); };
    console.log(`${String(c.members.length).padStart(4)}x ${String(new Set(c.members.map((m) => m.p.session)).size).padStart(3)} sess | ${tally((m) => m.p.src)} | after: ${tally((m) => skillAt(m.p.session, m.p.ts, true))} | repo: ${tally((m) => repoOf(m.p.cwd))}\n      "${redact(c.rep.p.text).slice(0, 220)}"`);
  }
  // Recurring phrases inside otherwise different prompts.
  const grams: Record<string, Set<string>> = {};
  for (const p of human) { const w = norm(p.text).split(" "); const seen = new Set<string>(); for (let i = 0; i + 4 <= w.length; i++) seen.add(w.slice(i, i + 4).join(" ")); for (const g of seen) (grams[g] ??= new Set()).add(p.session); }
  console.log(`\n## 4-word phrases by distinct sessions`);
  console.log(Object.entries(grams).sort((a, b) => b[1].size - a[1].size).slice(0, 120).map(([g, s]) => `${s.size} ${g}`).join("\n"));
}

if (mode === "grep") {
  const re = new RegExp(process.argv[4], "i");
  const scope = process.argv[5]; // optional: only prompts whose most recent skill matches
  const hits = human.filter((p: any) => re.test(p.text) && (!scope || new RegExp(scope).test(skillAt(p.session, p.ts, true))));
  console.log(`${hits.length} prompts in ${new Set(hits.map((p: any) => p.session)).size} sessions`);
  for (const p of hits.slice(0, +(process.argv[6] ?? 60))) console.log(`- [${p.ts.slice(5, 10)} ${repoOf(p.cwd).replace(/ /g, "_")} ${skillAt(p.session, p.ts, true)}] ${redact(p.text).slice(0, +(process.argv[6] ?? 0) > 1000 ? 4000 : 320)}`);
}
