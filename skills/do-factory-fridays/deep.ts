// Reads extract.ts output and prints cache-write causes, cost by tool launched, and costly no-skill sessions.
// Usage: node deep.ts <data.json>
import fs from "node:fs";

const dataPath = process.argv[2] ?? "data.json";
const d = JSON.parse(fs.readFileSync(dataPath, "utf8"));
const RATE: Record<string, number> = { "claude-fable-5-2": 5.78, "claude-opus-5-6": 3.36, "claude-opus-5-5": 3.02, "claude-sonnet-5-6": 1.79, "claude-sonnet-5-5": 1.48, "claude-haiku-5-5": 0.2 };
const usd = (u: any) => ((u.in + 5 * u.out + 0.1 * u.cr + 1.25 * (u.cw - u.cw1h) + 2 * u.cw1h) * (RATE[u.model] ?? 0)) / 1e6;
const cwUsd = (u: any) => ((1.25 * (u.cw - u.cw1h) + 2 * u.cw1h) * (RATE[u.model] ?? 0)) / 1e6;
const weekBucket = (ts: string) => {
  const day = +ts.slice(8, 10);
  return `${ts.slice(0, 7)}-${String(Math.floor((day - 1) / 7) * 7 + 1).padStart(2, "0")}+`;
};
const C = d.usage.filter((u: any) => u.src === "claude" && !u.side && RATE[u.model]);
const by: Record<string, any[]> = {};
for (const u of C) (by[u.session] ??= []).push(u);
const comp: Record<string, string[]> = {};
for (const p of d.prompts) if (p.text.startsWith("This session is being continued")) (comp[p.session] ??= []).push(p.ts);
const cause: Record<string, { n: number; usd: number; tok: number }> = {};
const add = (k: string, u: any) => { const a = (cause[k] ??= { n: 0, usd: 0, tok: 0 }); a.n++; a.usd += cwUsd(u); a.tok += u.cw; };
const starts: number[] = [], peak: number[] = [], calls: number[] = [];
const kindUsd: Record<string, { n: number; usd: number }> = {};
for (const [s, rows] of Object.entries(by)) {
  rows.sort((a, b) => (a.ts < b.ts ? -1 : 1));
  starts.push(rows[0].cw + rows[0].in + rows[0].cr);
  peak.push(Math.max(...rows.map((r) => r.cw + r.in + r.cr)));
  calls.push(rows.length);
  rows.forEach((r, i) => {
    for (const k of r.kinds ?? []) { const a = (kindUsd[k] ??= { n: 0, usd: 0 }); a.n++; a.usd += usd(r) / r.kinds.length; }
    const ctx = r.cw + r.in + r.cr;
    if (i === 0) return add("session start", r);
    const prev = rows[i - 1];
    const gap = (Date.parse(r.ts) - Date.parse(prev.ts)) / 60000;
    const full = r.cw > 15000 && r.cr < 0.5 * ctx;
    if (!full) return add("incremental (new turns and tool results)", r);
    if ((comp[s] ?? []).some((t) => t > prev.ts && t <= r.ts)) return add("after compaction", r);
    if (gap > 60) return add("after >1h idle", r);
    if (r.model !== prev.model) return add("after model switch", r);
    add(gap > 5 ? "cold cache after 5-60 min" : "other cache miss mid-session", r);
  });
}
console.log("## Cache-write dollars by cause");
for (const [k, a] of Object.entries(cause).sort((x, y) => y[1].usd - x[1].usd)) console.log(`${k.padEnd(45)} $${a.usd.toFixed(0).padStart(5)} ${String(a.n).padStart(6)} calls  avg ${(a.tok / a.n / 1000).toFixed(1)}K tok`);
const q = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.floor(a.length * p)];
if (starts.length) {
  console.log(`First-call context: median ${(q(starts, 0.5) / 1000).toFixed(0)}K, p90 ${(q(starts, 0.9) / 1000).toFixed(0)}K. Peak context: median ${(q(peak, 0.5) / 1000).toFixed(0)}K, p90 ${(q(peak, 0.9) / 1000).toFixed(0)}K, max ${(q(peak, 0.999) / 1000).toFixed(0)}K. Calls/session: median ${q(calls, 0.5)}, p90 ${q(calls, 0.9)}`);
}
console.log("## Dollars of API calls by the tool they launched");
for (const [k, a] of Object.entries(kindUsd).sort((x, y) => y[1].usd - x[1].usd).slice(0, 16)) console.log(`${k.padEnd(28)} $${a.usd.toFixed(0).padStart(5)} ${String(a.n).padStart(6)} calls  $${(a.usd / a.n).toFixed(3)}/call`);
const wk: Record<string, number> = {};
for (const u of C) { const k = `${weekBucket(u.ts)} ${u.model}`; wk[k] = (wk[k] ?? 0) + usd(u); }
console.log("## Week x model", Object.fromEntries(Object.entries(wk).sort().map(([k, v]) => [k, Math.round(v)])));
// no-skill sessions: titles of the costliest
const ns: Record<string, number> = {};
const hasSkill = new Set(d.skills.filter((s: any) => s.how === "slash").map((s: any) => s.session));
for (const u of C) if (!hasSkill.has(u.session)) ns[u.session] = (ns[u.session] ?? 0) + usd(u);
console.log("## Costliest sessions with no workflow skill");
for (const [s, v] of Object.entries(ns).sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`$${v.toFixed(0).padStart(3)} ${(by[s][0].cwd.split("/").slice(-1)[0] ?? "").slice(0, 38).padEnd(38)} ${by[s][0].model.replace("claude-", "").padEnd(10)} ${(d.titles[s] ?? "").slice(0, 60)}`);
console.log(`no-skill sessions: ${Object.keys(ns).length}, $${Object.values(ns).reduce((a, b) => a + b, 0).toFixed(0)}; under $1: ${Object.values(ns).filter((v) => v < 1).length}`);
