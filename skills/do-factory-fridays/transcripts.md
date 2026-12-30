# Input 1: Transcripts and token spend

Read local Claude Code (`~/.claude/projects/`) and Codex (`~/.codex/sessions/`) transcripts on **this machine only** for `<start>` through `<end>`. Never read raw `.jsonl` transcript files directly into context.

## Commands

All four scripts sit in this skill folder and run directly with Node (no install). Write the intermediate JSON file to the exact private file `mktemp` creates outside any repo (do not append `.json`, which would create a separate world-readable file under default umask) and arrange `EXIT` cleanup so it is deleted even if a run is interrupted; never commit or upload it. `extract.ts` also enforces owner-only (`0600`) permissions on the file it writes.

```sh
DATA="$(mktemp -t ff-transcripts-XXXXXX)"
trap 'rm -f "$DATA"' EXIT
node <skill-dir>/extract.ts <start> <end> "$DATA"
node <skill-dir>/analyze.ts "$DATA" spend
node <skill-dir>/analyze.ts "$DATA" prompts
node <skill-dir>/deep.ts "$DATA"
node <skill-dir>/patterns.ts "$DATA"
node <skill-dir>/patterns.ts "$DATA" unmatched 40
```

Use `node <skill-dir>/patterns.ts "$DATA" show '<name prefix>' 20` or `node <skill-dir>/analyze.ts "$DATA" grep '<regex>' ['<skill regex>'] [limit]` to inspect specific clusters when ranking findings. The `EXIT` trap removes `"$DATA"` when the shell exits.

## Finding new recurring asks

`patterns.ts` holds hand-named regexes for known recurring prompts. Do **not** only count the known patterns:

1. Always read the `patterns.ts ... unmatched 40` output and the `analyze.ts ... prompts` clusters and 4-word phrases.
2. Group any newly recurring asks you spot, count them with `analyze.ts ... grep`, and include them in the ranked prompt table alongside the known patterns.
3. For each top repeated ask, note which skill or moment it follows and propose a concrete fix (`New skill`, `Skill edit`, or `Nothing`).

## Interpreting spend

- Claude dollars are API-equivalent estimates from the `RATE` table in `analyze.ts` and `deep.ts`, not a bill. Codex transcripts carry token counts only.
- Check the `Claude by model` table: if a new model shows `$0` with non-zero tokens, note in the report that its rate is missing from `RATE`.
- Rank the costliest habits (model choice, review loops, verifier reruns, compactions, cold cache resumes, startup context) with a proposed fix or `Nothing`.

## Failure handling

If neither `~/.claude/projects/` nor `~/.codex/sessions/` exists, or extraction fails, record **Agent transcripts** under **Missing inputs** with the reason and continue with the other inputs.
