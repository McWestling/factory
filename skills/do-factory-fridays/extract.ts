// Extracts user prompts, skill invocations and token usage from Claude Code and
// Codex transcripts into one compact JSON file. Never prints transcript content.
// Usage: node extract.ts <from YYYY-MM-DD> <to YYYY-MM-DD> <out.json>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const [from, to, out] = process.argv.slice(2);
if (!from || !to || !out) throw new Error("usage: extract.ts <from YYYY-MM-DD> <to YYYY-MM-DD> <out.json>");
if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
  throw new Error("from and to must be YYYY-MM-DD");
}
if (from > to) throw new Error(`from (${from}) must be on or before to (${to})`);
const loMs = Date.parse(`${from}T00:00:00.000Z`);
const toDay = new Date(`${to}T00:00:00.000Z`);
if (
  !Number.isFinite(loMs) ||
  !Number.isFinite(toDay.getTime()) ||
  new Date(loMs).toISOString().slice(0, 10) !== from ||
  toDay.toISOString().slice(0, 10) !== to
) {
  throw new Error("from and to must be valid YYYY-MM-DD dates");
}
toDay.setUTCDate(toDay.getUTCDate() + 1);
const hiExclusiveMs = toDay.getTime();
const parseInRange = (ts: unknown): string | null => {
  if (typeof ts !== "string" || !ts) return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms) || ms < loMs || ms >= hiExclusiveMs) return null;
  return new Date(ms).toISOString();
};
const sinceMs = loMs - 86_400_000;

type Usage = { src: string; session: string; ts: string; cwd: string; model: string; side: boolean; in: number; cw: number; cw1h: number; cr: number; out: number; kinds?: string[] };
type Prompt = { src: string; session: string; ts: string; cwd: string; text: string; meta: Record<string, unknown> };
type Skill = { session: string; ts: string; skill: string; how: string };

const usage = new Map<string, Usage>();
const prompts = new Map<string, Prompt>();
const skills: Skill[] = [];
const costs = new Map<string, { usd: number; cwd: string; models: unknown }>();
const titles: Record<string, string> = {};
const tools: Record<string, number> = {};
const seenTool = new Set<string>();
const bashKind = (cmd: string) =>
  /factory-verifier/.test(cmd) ? "factory-verifier" : /gh (pr checks|run (watch|view|list))/.test(cmd) ? "ci-poll" : /(^|[;&|] *)sleep \d/.test(cmd) ? "sleep"
  : /npm (run )?test|vitest|playwright|pnpm test/.test(cmd) ? "tests" : /git push/.test(cmd) ? "git-push" : "other";
const branches: Record<string, string> = {};
const counts: Record<string, number> = {};
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

function walk(dir: string, files: string[] = []): string[] {
  if (!fs.existsSync(dir)) return files;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, files);
    else if (e.name.endsWith(".jsonl") && fs.statSync(p).mtimeMs >= sinceMs) files.push(p);
  }
  return files;
}

async function lines(file: string, fn: (line: string, index: number) => void) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let idx = 0;
  for await (const line of rl) {
    idx++;
    try {
      fn(line, idx);
    } catch {
      bump("bad-line");
    }
  }
}

const TASK = "=== TASK ===";
const task = (t: string) => (t.includes("You are a dispatched worker") && t.includes(TASK) ? "[dispatched] " + t.slice(t.indexOf(TASK) + TASK.length).trim() : t);
const rawTextOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((c) => c?.type === "text" || c?.type === "input_text").map((c) => c.text).join("\n")
      : "";
const textOf = (content: unknown): string => task(rawTextOf(content));

async function claude(file: string) {
  const parts = file.split(path.sep);
  const sub = parts.includes("subagents");
  const session = sub ? parts[parts.indexOf("subagents") - 1] : path.basename(file, ".jsonl");
  let lastCwd = "";
  await lines(file, (line, idx) => {
    if (line.startsWith('{"type":"api-request') || line.startsWith('{"type":"call-started"')) return;
    if (line.startsWith('{"type":"ai-title"')) return void (titles[session] = JSON.parse(line).aiTitle);
    const isCost = line.startsWith('{"type":"cost-state"');
    if (!isCost && !line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return;
    const o = JSON.parse(line);
    if (isCost) {
      if ((o.totalCostUSD ?? 0) >= (costs.get(file)?.usd ?? 0)) costs.set(file, { usd: o.totalCostUSD ?? 0, cwd: lastCwd, models: o.modelUsage });
      return;
    }
    if (o.cwd) lastCwd = o.cwd;
    if (o.gitBranch && !sub) branches[session] = o.gitBranch;
    const ts = parseInRange(o.timestamp);
    if (!ts) return;
    const m = o.message;
    if (o.type === "assistant" && m?.usage && m.id) {
      const u = m.usage;
      // Blocks of one response repeat its usage; the last row carries the final output count.
      const kinds = new Set<string>(usage.get(m.id)?.kinds ?? []);
      for (const c of Array.isArray(m.content) ? m.content : [])
        if (c.type === "tool_use") kinds.add(c.name === "Bash" ? bashKind(String(c.input?.command ?? "")) : c.name.startsWith("mcp__") ? c.name.split("__")[1] : c.name);
      usage.set(m.id, { kinds: [...kinds], src: "claude", session, ts, cwd: o.cwd ?? lastCwd, model: m.model ?? "?", side: sub || !!o.isSidechain,
        in: u.input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0, cw1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, out: u.output_tokens ?? 0 });
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c.type === "tool_use" && !seenTool.has(c.id)) {
          seenTool.add(c.id);
          const k = `${session}\t${c.name}\t${c.name === "Bash" ? bashKind(String(c.input?.command ?? "")) : ""}`;
          tools[k] = (tools[k] ?? 0) + 1;
        }
        if (c.type === "tool_use" && c.name === "Skill" && c.input?.skill)
          skills.push({ session, ts, skill: String(c.input.skill), how: "tool" });
      }
    } else if (o.type === "user" && m?.role === "user") {
      const text = textOf(m.content);
      if (!text) return;
      const cmd = text.match(/<command-name>\/?([^<]+)<\/command-name>/);
      if (cmd) skills.push({ session, ts, skill: cmd[1].trim(), how: "slash" });
      if (sub || o.isSidechain) return bump("claude-sidechain-user");
      prompts.set(o.uuid ?? `${file}:${idx}`, { src: "claude", session, ts, cwd: o.cwd ?? lastCwd, text: text.slice(0, 6000),
        meta: { promptSource: o.promptSource, turnOrigin: o.turnOrigin, rowSource: o.rowSource, isMeta: o.isMeta, entrypoint: o.entrypoint, len: text.length } });
    }
  });
}

async function codex(file: string) {
  let session = path.basename(file, ".jsonl");
  let cwd = "";
  let source = "";
  await lines(file, (line, idx) => {
    const head = line.slice(0, 200);
    const kind = head.match(/"type":"([a-z_]+)"/)?.[1];
    if (kind !== "session_meta" && kind !== "turn_context" && kind !== "token_usage_record" && !(kind === "response_item" && line.includes('"role":"user"'))) return;
    const o = JSON.parse(line);
    const p = o.payload ?? {};
    if (o.type === "session_meta") {
      session = p.session_id ?? p.id ?? session;
      cwd = p.cwd ?? cwd;
      source = `${p.source ?? ""}/${p.thread_source ?? ""}/${p.originator ?? ""}`;
    } else if (o.type === "turn_context") cwd = p.cwd ?? cwd;
    else {
      const ts = parseInRange(o.timestamp);
      if (!ts) return;
      if (o.type === "token_usage_record" && p.usage) {
        const u = p.usage;
        const cached = u.cached_input_tokens ?? 0;
        usage.set(p.response_id ?? `${file}:${o.ordinal ?? idx}`, { src: "codex", session, ts, cwd, model: p.model ?? "?", side: /subagent|spawn/i.test(source),
          in: (u.input_tokens ?? 0) - cached - (u.cache_write_input_tokens ?? 0), cw: u.cache_write_input_tokens ?? 0, cw1h: 0, cr: cached, out: u.output_tokens ?? 0 });
      } else if (o.type === "response_item" && p.type === "message" && p.role === "user") {
        const text = textOf(p.content);
        if (text) prompts.set(p.id ?? `${file}:${o.ordinal ?? idx}`, { src: "codex", session, ts, cwd, text: text.slice(0, 6000),
          meta: { source, client_authored: o.metadata?.client_authored, kinds: p.internal_chat_message_metadata_passthrough?.content_item_kinds, len: text.length } });
      }
    }
  });
}

const home = os.homedir();
const cFiles = walk(path.join(home, ".claude/projects"));
const xFiles = walk(path.join(home, ".codex/sessions"));
for (const f of cFiles) await claude(f);
for (const f of xFiles) await codex(f);
const payload = JSON.stringify({ from, to, files: { claude: cFiles.length, codex: xFiles.length }, counts,
  usage: [...usage.values()], prompts: [...prompts.values()], skills, costs: [...costs.values()], tools, titles, branches });
const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
const fd = fs.openSync(out, flags, 0o600);
try {
  fs.fchmodSync(fd, 0o600);
  fs.writeFileSync(fd, payload, "utf8");
} finally {
  fs.closeSync(fd);
}
console.log({ claudeFiles: cFiles.length, codexFiles: xFiles.length, usage: usage.size, prompts: prompts.size, skills: skills.length, costs: costs.size, counts });
