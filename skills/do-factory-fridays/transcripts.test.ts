import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const skillDir = import.meta.dirname;

function writeJsonl(filePath: string, rows: unknown[]) {
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function makeFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'ff-transcripts-'));
  const claudeDir = join(home, '.claude', 'projects', 'sample');
  const codexDir = join(home, '.codex', 'sessions', '2026', '01', '04');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });

  // Claude session 1: in range (2026-01-03), claude-opus-5-6 ($3.36 / 1M weighted)
  // msg_1: 1M in + 5*200k out = 2.0M weighted -> $6.72
  // msg_2: 0.1*1M cr + 2*500k cw1h = 1.1M weighted -> $3.696
  // Session 1 total: $10.416 ($10 rounded, $10.42/sess)
  writeJsonl(join(claudeDir, 'sess-1.jsonl'), [
    { type: 'ai-title', aiTitle: 'Polish member header' },
    {
      type: 'user',
      uuid: 'u-slash',
      timestamp: '2026-01-03T12:00:00.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      gitBranch: 'hopper/abc-101-polish-header',
      promptSource: 'sdk',
      turnOrigin: 'sdk',
      message: { role: 'user', content: '<command-name>/do-implement</command-name>' },
    },
    {
      type: 'user',
      uuid: 'u-1',
      timestamp: '2026-01-03T12:01:00.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      promptSource: 'typed',
      turnOrigin: 'human',
      message: { role: 'user', content: "Let's do an /impeccable pass on this" },
    },
    {
      type: 'assistant',
      timestamp: '2026-01-03T12:01:30.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-6',
        content: [{ type: 'tool_use', id: 'tool_1', name: 'Bash', input: { command: 'scripts/factory-verifier preflight' } }],
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 200_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
    {
      type: 'user',
      uuid: 'u-2',
      timestamp: '2026-01-03T12:03:00.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      promptSource: 'typed',
      turnOrigin: 'human',
      message: { role: 'user', content: 'Please resolve the merge conflict' },
    },
    {
      type: 'assistant',
      timestamp: '2026-01-03T12:03:30.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      message: {
        id: 'msg_2',
        model: 'claude-opus-5-6',
        content: [{ type: 'text', text: 'Resolved.' }],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 1_000_000,
          cache_creation_input_tokens: 500_000,
          cache_creation: { ephemeral_1h_input_tokens: 500_000 },
        },
      },
    },
    // Out-of-range record in the same file: must be excluded by the date window.
    {
      type: 'assistant',
      timestamp: '2025-12-20T10:00:00.000Z',
      cwd: '/Users/me/orca/workspaces/piumosso/task-1',
      message: {
        id: 'msg_old',
        model: 'claude-fable-5-2',
        content: [{ type: 'text', text: 'Old turn.' }],
        usage: {
          input_tokens: 99_000_000,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
  ]);

  // Claude session 2: in range (2026-01-05), claude-fable-5-2 ($5.78 / 1M weighted)
  // msg_3: 500k in + 5*100k out + 1.25*400k cw5 = 1.5M weighted -> $8.67 ($9 rounded, $8.67/sess)
  writeJsonl(join(claudeDir, 'sess-2.jsonl'), [
    { type: 'ai-title', aiTitle: 'Investigate roster sorting' },
    {
      type: 'user',
      uuid: 'u-3',
      timestamp: '2026-01-05T14:00:00.000Z',
      cwd: '/Users/me/orca/workspaces/factory/task-2',
      promptSource: 'typed',
      turnOrigin: 'human',
      message: { role: 'user', content: 'Check why the concert roster sorts violins before violas on mobile' },
    },
    {
      type: 'assistant',
      timestamp: '2026-01-05T14:00:30.000Z',
      cwd: '/Users/me/orca/workspaces/factory/task-2',
      message: {
        id: 'msg_3',
        model: 'claude-fable-5-2',
        content: [{ type: 'text', text: 'Checking.' }],
        usage: {
          input_tokens: 500_000,
          output_tokens: 100_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 400_000,
        },
      },
    },
  ]);

  // Codex session: in range (2026-01-04)
  writeJsonl(join(codexDir, 'codex-1.jsonl'), [
    {
      type: 'session_meta',
      timestamp: '2026-01-04T10:00:00.000Z',
      payload: { session_id: 'codex-sess-1', cwd: '/Users/me/orca/workspaces/piumosso/codex-1', source: 'cli' },
    },
    {
      type: 'response_item',
      ordinal: 1,
      timestamp: '2026-01-04T10:00:10.000Z',
      payload: {
        id: 'cx-u-1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Could you show me desktop and mobile screenshots?' }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] },
      },
    },
    {
      type: 'token_usage_record',
      ordinal: 2,
      timestamp: '2026-01-04T10:00:20.000Z',
      payload: {
        response_id: 'cx-r-1',
        model: 'gpt-5-codex',
        usage: {
          input_tokens: 2_000_000,
          cached_input_tokens: 1_000_000,
          cache_write_input_tokens: 0,
          output_tokens: 500_000,
        },
      },
    },
  ]);

  return home;
}

test('extract, analyze, deep, and patterns run over fixture transcripts with accurate counts and dollars', () => {
  const home = makeFixtureHome();
  const outDir = mkdtempSync(join(tmpdir(), 'ff-out-'));
  const dataPath = join(outDir, 'data.json');
  const env = { ...process.env, HOME: home };

  try {
    // Run from a separate working directory to prove scripts do not depend on cwd.
    execFileSync('node', [join(skillDir, 'extract.ts'), '2026-01-01', '2026-01-07', dataPath], { cwd: outDir, env, encoding: 'utf8' });

    const extracted = JSON.parse(readFileSync(dataPath, 'utf8'));
    assert.equal(extracted.from, '2026-01-01');
    assert.equal(extracted.to, '2026-01-07');
    assert.equal(extracted.usage.length, 4, '3 in-range Claude calls + 1 Codex call; out-of-range record excluded');
    assert.equal(extracted.prompts.length, 5, '4 Claude user messages (including slash) + 1 Codex user message');
    assert.equal(extracted.skills.length, 1);
    assert.equal(extracted.skills[0].skill, 'do-implement');

    const spendOut = execFileSync('node', [join(skillDir, 'analyze.ts'), dataPath, 'spend'], { cwd: outDir, env, encoding: 'utf8' });
    // Total Claude: $10.416 + $8.67 = $19.086 -> $19 across 2 sessions.
    assert.match(spendOut, /Claude: \$19 API-equivalent, .* 2 sessions/);
    assert.match(spendOut, /Codex: .* 1 sessions/);
    assert.match(spendOut, /piumosso\s+\$   10\s+55%.*\$10\.42\/sess/);
    assert.match(spendOut, /factory\s+\$    9\s+45%.*\$8\.67\/sess/);
    assert.match(spendOut, /2026-01-01\+/, 'week bucket uses the actual year-month rather than hardcoded Dec');
    assert.doesNotMatch(spendOut, /Dec 01\+/, 'non-December transcripts must not be labeled Dec');
    assert.match(spendOut, /factory-verifier: 1 calls in 1 sessions/);

    const promptsOut = execFileSync('node', [join(skillDir, 'analyze.ts'), dataPath, 'prompts'], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(promptsOut, /Human prompts: 5 \(claude 4, codex 1\) in 3 sessions/);

    const deepOut = execFileSync('node', [join(skillDir, 'deep.ts'), dataPath], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(deepOut, /## Cache-write dollars by cause/);
    // msg_3 is session start: 1.25 * 400k * $5.78 / 1M = $2.89 -> $3 rounded.
    assert.match(deepOut, /session start\s+\$    3/);
    assert.match(deepOut, /2026-01-01\+ claude-opus-5-6/);
    assert.doesNotMatch(deepOut, /Dec 01\+/);

    const patternsOut = execFileSync('node', [join(skillDir, 'patterns.ts'), dataPath, 'unmatched', '10'], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(patternsOut, /\b1\s+ask for Impeccable/);
    assert.match(patternsOut, /\b1\s+fix the merge conflicts/);
    assert.match(patternsOut, /\b1\s+show me/);
    assert.match(patternsOut, /matched 3, unmatched 2/);
    assert.match(patternsOut, /Check why the concert roster sorts violins before violas on mobile/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('transcript scripts handle an empty date window without crashing', () => {
  const home = mkdtempSync(join(tmpdir(), 'ff-empty-home-'));
  const outDir = mkdtempSync(join(tmpdir(), 'ff-empty-out-'));
  const dataPath = join(outDir, 'data.json');
  const env = { ...process.env, HOME: home };

  try {
    execFileSync('node', [join(skillDir, 'extract.ts'), '2026-02-01', '2026-02-07', dataPath], { cwd: outDir, env, encoding: 'utf8' });
    const spendOut = execFileSync('node', [join(skillDir, 'analyze.ts'), dataPath, 'spend'], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(spendOut, /Claude: \$0 API-equivalent, 0\.00B tokens, 0 sessions/);
    assert.match(spendOut, /factory-verifier: 0 calls in 0 sessions/);

    const deepOut = execFileSync('node', [join(skillDir, 'deep.ts'), dataPath], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(deepOut, /no-skill sessions: 0, \$0/);

    const patternsOut = execFileSync('node', [join(skillDir, 'patterns.ts'), dataPath, 'unmatched', '10'], { cwd: outDir, env, encoding: 'utf8' });
    assert.match(patternsOut, /0 human prompts/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
