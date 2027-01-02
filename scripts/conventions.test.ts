// Repo rules a machine can check, so AGENTS.md doesn't have to say them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import vm from 'node:vm';

const root = join(import.meta.dirname, '..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const files = git('ls-files').split('\n').filter((f) => f && existsSync(join(root, f)));
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const shebang = (f: string) => (f.endsWith('.png') ? '' : read(f).split('\n', 1)[0]);
const frontmatter = (text: string) =>
  Object.fromEntries([...(text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '').matchAll(/^(\w+):\s*(.*)$/gm)].map((m) => [m[1], m[2]]));

test('every skill has SKILL.md named after its folder, with a description, and agents/openai.yaml', () => {
  for (const name of readdirSync(join(root, 'skills'))) {
    const meta = frontmatter(read(`skills/${name}/SKILL.md`));
    assert.equal(meta.name, name, `skills/${name}/SKILL.md name`);
    assert.ok(meta.description, `skills/${name}/SKILL.md needs a description`);
    assert.ok(files.includes(`skills/${name}/agents/openai.yaml`), `skills/${name}/agents/openai.yaml is missing`);
  }
});

test('scripts are TypeScript, stdlib-only Python, or short shell', () => {
  // Shell scripts that predate the rule. Don't add to this list: write TypeScript instead.
  const longShell = new Set(['packages/hopper/runner/launchd/install.sh', 'packages/hopper/runner/launchd/install.test.sh', 'skills/do-repo-setup/dev-port', 'skills/do-repo-setup/dev-port.test.sh']);
  for (const f of files) {
    assert.ok(!/\.rb$|^#!.*ruby/.test(f.endsWith('.rb') ? f : shebang(f)), `${f}: no Ruby`);
    assert.ok(basename(f) !== '.gitkeep', `${f}: add a folder with its first real file instead`);
    if ((f.endsWith('.sh') || /^#!.*\b(sh|bash|zsh)$/.test(shebang(f))) && !longShell.has(f))
      assert.ok(read(f).trimEnd().split('\n').length <= 12, `${f}: shell scripts stay a few lines; write longer ones in TypeScript`);
  }
  const python = files.filter((f) => f.endsWith('.py') || /^#!.*python/.test(shebang(f)));
  const stdlib = new Set(execFileSync(process.env.PYTHON ?? 'python3', ['-c', 'import sys; print(*sys.stdlib_module_names)'], { encoding: 'utf8' }).split(' ').map((s) => s.trim()));
  for (const f of python) {
    const local = new Set(readdirSync(join(root, dirname(f))).map((n) => n.replace(/\.py$/, '')));
    for (const [, mod] of read(f).matchAll(/^\s*(?:from|import)\s+([A-Za-z_]\w*)/gm))
      assert.ok(stdlib.has(mod) || local.has(mod) || mod === '__future__', `${f} imports ${mod}: Python tools use the standard library only`);
  }
});

test('the public page has its frontmatter, and its drawings come from draw.ts in grays only', () => {
  const meta = frontmatter(read('docs/public-page/README.md'));
  for (const key of ['name', 'pitch', 'created', 'updated']) assert.ok(meta[key], `public page frontmatter needs ${key}`);
  for (const key of ['created', 'updated']) assert.match(meta[key], /^\d{4}-\d{2}-\d{2}$/, `public page ${key}`);
  assert.ok(meta.updated >= meta.created, 'public page updated is before created');

  const out = mkdtempSync(join(tmpdir(), 'draw-'));
  try {
    execFileSync('node', ['docs/public-page/draw.ts', out], { cwd: root });
    const committed = readdirSync(join(root, 'docs/public-page/images')).sort();
    assert.deepEqual(readdirSync(out).sort(), committed, 'images/ differs from what draw.ts writes: rerun node docs/public-page/draw.ts');
    for (const name of committed) {
      const svg = readFileSync(join(out, name), 'utf8');
      assert.equal(svg, read(`docs/public-page/images/${name}`), `images/${name} was edited by hand or is stale: change draw.ts and rerun it`);
      for (const [hex] of svg.matchAll(/#[0-9a-f]{3}\b|#[0-9a-f]{6}\b/gi)) {
        const h = hex.length === 4 ? hex.slice(1).split('') : hex.slice(1).match(/../g)!;
        assert.ok(h.every((c) => c.toLowerCase() === h[0].toLowerCase()), `images/${name} uses ${hex}: drawings are black, white and grays only`);
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a branch that changes the public page sets its updated date', (t) => {
  const base = spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  if (!base) return t.skip('no origin/main to compare with');
  const changed = git('diff', '--name-only', base, '--', 'docs/public-page/').trim();
  if (!changed) return;
  const before = frontmatter(git('show', `${base}:docs/public-page/README.md`)).updated;
  // A second edit on the same day already has the right date.
  const editDate = git('log', '-1', '--format=%as', `${base}..HEAD`, '--', 'docs/public-page/').trim();
  if (before === editDate) return;
  assert.notEqual(frontmatter(read('docs/public-page/README.md')).updated, before, `this branch changes docs/public-page/ but not its updated date:\n${changed}`);
});

test('nothing private is committed: real ticket ids, home paths, real Worker URLs or real email addresses', () => {
  const tracker = 'docs/issue-tracker.md';
  const key = read(tracker).match(/\*\*Key:\*\* `([A-Z]+)`/)![1];
  // `@2x.png` is a Retina image name, not an address.
  const emailOk = /@(example\.(com|test|invalid)|inbox\.example|github\.com|anthropic\.com|\d+x\.png)$/;
  const problems: string[] = [];
  for (const f of files) {
    // The principles link the issues that decided them, like the tracker doc names its workspace.
    if (f === tracker || f === 'docs/principles.md' || f.endsWith('package-lock.json') || /\.(png|jpe?g|webp)$/.test(f)) continue;
    read(f).split('\n').forEach((line, i) => {
      const at = `${f}:${i + 1}`;
      if (new RegExp(`\\b${key}-\\d+\\b`).test(line)) problems.push(`${at} real ticket id; use ABC-123`);
      if (/(?<![\w.-])(\/Users\/(?!me\b)[a-z]\w*|\/home\/[a-z]\w*)/.test(line)) problems.push(`${at} home path`);
      if (/[\w-]+\.(?!(example|someone)\.workers\.dev)[\w-]+\.workers\.dev/.test(line)) problems.push(`${at} Worker URL`);
      for (const [email] of line.matchAll(/[\w.%+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}\b/gi)) if (!emailOk.test(email)) problems.push(`${at} email ${email}`);
    });
  }
  assert.deepEqual(problems, []);
});

test('AGENTS.md keeps the sections the Factory skills read', () => {
  const agents = read('AGENTS.md');
  assert.match(agents, /^## Issue tracker\n[\s\S]*\]\(docs\/issue-tracker\.md\)/m, 'do-* skills find the tracker doc through this link');
  assert.match(agents, /^## Pull requests\n[\s\S]*\*\*Review:\*\*/m, 'do-implement reads the Review rule');
  assert.match(agents, /^## Scripts\n/m, 'do-repo-setup checks the Scripts section against the Tool Stack');
  assert.match(agents, /\bnpm test\b/, 'do-implement runs the full check AGENTS.md names');
  const pushRule = agents.match(/^Integrate the latest default branch.* A tree that already passed preflight needs no second run\..*$/m)?.[0];
  assert.ok(pushRule && read('skills/do-repo-setup/SKILL.md').includes(`> ${pushRule}\n`), 'AGENTS.md and the do-repo-setup snippet carry the same push rule');
  assert.doesNotMatch(read('skills/do-review/reviewer-brief.md'), /\*\*Full check:|\b(re)?run the full check|full check passed/i, 'the push hook and hosted checks gate every head, so the reviewer never runs the full check');
});

test('Factory skills agree on the ## Help heading and Help brief contract', () => {
  const helpSkills = [
    'skills/do-refine/brief-template.md',
    'skills/do-refine/dispatch-gates.md',
    'skills/do-refine/SKILL.md',
    'skills/do-implement/SKILL.md',
    'skills/do-review/reviewer-brief.md',
    'skills/do-review/SKILL.md',
    'skills/do-repo-setup/SKILL.md',
  ];
  for (const file of helpSkills) {
    assert.match(read(file), /`## Help`/, `${file} must name the ## Help heading the same way`);
  }

  const brief = read('skills/do-refine/brief-template.md');
  const requirements = brief.match(/^### Requirements\n([\s\S]*?)\n### /m)?.[1] ?? '';
  assert.match(requirements, /^\*\*Help:\*\* </m, 'brief-template.md needs a **Help:** line under Requirements');
  const fillingIn = brief.match(/^## Filling it in\n([\s\S]*)$/m)?.[1] ?? '';
  assert.match(fillingIn, /^- \*\*Help:\*\*/m, 'brief-template.md needs a Help note under Filling it in');

  const gates = read('skills/do-refine/dispatch-gates.md');
  assert.match(gates, /^\|\s*\*\*Help\*\*\s*\|/m, 'dispatch-gates.md needs a Help gate row');

  const reviewer = read('skills/do-review/reviewer-brief.md');
  const reviewerBrief = reviewer.match(/^## Brief\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(reviewerBrief, /^- \*\*Help:\*\*/m, 'reviewer-brief.md needs a **Help:** line under Brief');
  for (const [name, text] of [['brief-template.md', brief], ['dispatch-gates.md', gates], ['reviewer-brief.md', reviewer]]) {
    assert.match(text, /`None:`/, `${name} must name the None: reason convention`);
  }
});

test('Factory skills and tracker docs agree on the PR Evidence screenshot contract', () => {
  const dateline = 'YYYY-MM-DD — Evidence: screenshots at <short sha>';
  assert.ok(read('packages/verifier/screenshots/upload.ts').includes('— Evidence: screenshots at '), 'upload.ts must emit the Evidence dateline');
  for (const file of ['docs/issue-tracker.md', 'skills/do-repo-setup/tracker-template.md']) {
    const text = read(file);
    assert.ok(text.includes(dateline), `${file} must list the Evidence dateline`);
    assert.match(text, /Evidence.*PR comment/, `${file} must note the Evidence dateline is a PR comment`);
  }

  const prTemplate = read('skills/do-implement/pr-template.md');
  const prFullForm = read('skills/do-implement/pr-full-form.md');
  assert.ok(prTemplate.includes('(pr-full-form.md)'), 'pr-template.md must link pr-full-form.md');
  const evidenceSection = prFullForm.match(/^## Evidence\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.ok(
    evidenceSection.includes('Screenshots are in the latest Evidence comment.'),
    'pr-full-form.md Evidence section must carry the fixed pointer line',
  );
  assert.doesNotMatch(prTemplate, /!\[/, 'pr-template.md must not contain image syntax');
  assert.doesNotMatch(prFullForm, /!\[/, 'pr-full-form.md must not contain image syntax');
  const neverCut = prTemplate.match(/Never cut[^\n]+/)?.[0] ?? '';
  assert.match(neverCut, /Evidence/i, 'pr-template.md never-cut list must include the Evidence screenshots line');

  const implement = read('skills/do-implement/SKILL.md');
  const screenshots = read('skills/do-implement/screenshots.md');
  assert.ok(implement.includes('(screenshots.md)'), 'do-implement must link screenshots.md');
  assert.ok(screenshots.includes('scripts/factory-verifier-screenshots/shot.ts'), 'screenshots.md must name shot.ts');
  assert.ok(screenshots.includes('scripts/factory-verifier-screenshots/upload.ts'), 'screenshots.md must name upload.ts');
  assert.ok(screenshots.includes('.factory/screenshots.ts'), 'screenshots.md must check for .factory/screenshots.ts');
  assert.match(screenshots, /--page[\s\S]*--out <file\.png>/i, 'screenshots.md must require --out after every --page');
  assert.match(screenshots, /unique basename/i, 'screenshots.md must require unique basenames per upload');
  assert.match(screenshots, /new.*comment/i, 'screenshots.md must post screenshots as a new PR comment');
  assert.match(screenshots, /never edit|don't edit/i, 'screenshots.md must forbid editing older Evidence comments');

  const review = read('skills/do-review/SKILL.md');
  assert.match(review, /Evidence comment/i, 'do-review must read and refresh Evidence comments');
  assert.match(review, /missing or stale/i, 'do-review must allow same-head refresh for missing or stale screenshots');
  assert.match(review, /except to resolve an accepted screenshot Evidence finding/i, 'do-review must exempt accepted screenshot Evidence findings from the no-visible-change rule');
  assert.match(review, /no ticket[\s\S]*--issue/i, 'do-review must define a no-ticket fallback for upload.ts');
  assert.match(review, /never edit|don't edit/i, 'do-review must forbid editing older Evidence comments');

  const reviewer = read('skills/do-review/reviewer-brief.md');
  const reviewerBrief = reviewer.match(/^## Brief\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(reviewerBrief, /^- \*\*Evidence:\*\*/m, 'reviewer-brief.md needs an **Evidence:** line under Brief');
  assert.match(reviewerBrief, /\*\*Evidence:\*\*[^\n]*or "\(none\)", plus any off-state/i, 'reviewer-brief.md must pass any off-state line even alongside an older comment');
  assert.match(reviewer, /\*\*Read-only\.\*\*/, 'reviewer-brief.md must keep the reviewer read-only');
  const meetsBrief = reviewer.match(/^1\. \*\*Meets the brief\.\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(
    meetsBrief,
    /unless the PR body's \*\*Evidence\*\* section says screenshots are off or upload is unavailable.*no Evidence comment.*predates.*finding/i,
    'reviewer-brief.md Meets the brief must exempt off/unavailable Evidence and flag both missing and stale Evidence as a finding',
  );
});

test('do-deep-dive template and SKILL.md agree on section order, jump links, and phone rules', () => {
  const html = read('skills/do-deep-dive/report-template.html');
  const skill = read('skills/do-deep-dive/SKILL.md');

  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? '';
  const blocks = [...main.matchAll(/<(header|footer)\b|<section\b[^>]*\bid="([^"]+)"|<nav\b[^>]*\bclass="[^"]*\btoc\b[^"]*"/g)].map(
    (m) => (m[1] ? m[1] : m[2] ? `section#${m[2]}` : 'nav.toc'),
  );
  assert.deepEqual(
    blocks,
    ['header', 'section#verdict', 'section#top-recommendation', 'nav.toc', 'section#answers', 'section#part-3', 'section#found', 'section#open', 'footer'],
    'report-template.html sections must follow the settled order',
  );

  const headings = new Map(
    [...main.matchAll(/<section\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<h2\b[^>]*>([^<]+)<\/h2>/g)].map((m) => [m[1], m[2].trim()]),
  );
  const toc = main.match(/<nav\b[^>]*\bclass="[^"]*\btoc\b[^"]*"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? '';
  const jumpLinks = [...toc.matchAll(/<a\b[^>]*\bhref="#([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => [m[1], m[2].trim()]);
  assert.deepEqual(
    jumpLinks.map(([id]) => id),
    ['answers', 'part-3', 'found', 'open'],
    'jump links must point to every section that follows the nav',
  );
  for (const [id, label] of jumpLinks) {
    assert.equal(label, headings.get(id), `jump link #${id} must match its section heading`);
  }

  assert.match(html, /@media\s*\(max-width:\s*640px\)/, 'report-template.html must define a 640px phone breakpoint');
  assert.match(html, /\.tbl\s+td\[data-label\]:not\(:first-child\)::before[\s\S]*attr\(data-label\)/, 'phone table cards must label cells after the first from data-label');
  assert.match(html, /mermaid\.initialize\(\{\s*startOnLoad:\s*false/, 'report-template.html must let the phone layout script drive Mermaid renders');
  const beforeFlag = html.split('<!-- ===== Flag layer: copy unchanged ===== -->')[0] ?? '';
  const phoneScript = beforeFlag.match(/<!-- Phone layout:[\s\S]*?<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  assert.ok(phoneScript, 'report-template.html must include the phone layout script before the flag layer');

  const step3 = skill.match(/^## Step 3: write the report\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(step3, /same for every topic and version/i, 'Step 3 must say the skeleton is the same for every topic and version');
  assert.match(step3, /What is decided, and what is open/, 'Step 3 must allow the rewrite swap on the answers section');
  assert.match(step3, /no other section is swapped/i, 'Step 3 must forbid swapping other sections');
  assert.match(step3, /template's look/i, 'Step 3 must require keeping the template look');
  assert.match(step3, /one-off block[\s\S]*phone/i, 'Step 3 must restrict extra styles to one-off blocks that fit a phone');
  assert.doesNotMatch(skill, /directly under the verdict/i, 'SKILL.md must not place Framing I assumed directly under the verdict');
  assert.match(skill, /Framing I assumed[\s\S]*after the jump links/i, 'SKILL.md must place Framing I assumed after the jump links');

  const step3Items = [...step3.matchAll(/^\d+\.\s+\*\*([^*]+)\*\*/gm)].map((m) => m[1].replace(/[.:]+$/, '').trim());
  assert.deepEqual(
    step3Items,
    [
      'Header',
      'Verdict',
      'Top recommendation',
      'Jump links',
      'Your answers, and what each one costs',
      'The parts from the brief',
      'Found on the way',
      'Open questions, and calls I made',
      'Footer',
    ],
    'SKILL.md Step 3 must list the sections in the exact template order and names',
  );
});

test('do-deep-dive phone layout script labels tables and rerenders LR/RL diagrams across 640px transitions', async () => {
  const html = read('skills/do-deep-dive/report-template.html');
  const beforeFlag = html.split('<!-- ===== Flag layer: copy unchanged ===== -->')[0] ?? '';
  const phoneScript = beforeFlag.match(/<!-- Phone layout:[\s\S]*?<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  assert.ok(phoneScript, 'expected phone layout script before flag layer');

  const runHarness = async (initialNarrow: boolean) => {
    type FakePre = {
      name: string;
      innerHTML: string;
      attrs: Record<string, string>;
      removeAttribute: (name: string) => void;
    };
    const cells = [{ dataset: {} as Record<string, string> }, { dataset: {} as Record<string, string> }, { dataset: {} as Record<string, string> }];
    const table = {
      querySelectorAll: (sel: string) => {
        if (sel === 'thead th') return [{ textContent: ' Where ' }, { textContent: ' What ' }, { textContent: ' Status ' }];
        if (sel === 'tbody tr') return [{ cells }];
        return [];
      },
    };
    const makePre = (name: string, src: string): FakePre => ({
      name,
      innerHTML: src,
      attrs: {},
      removeAttribute(attr: string) {
        delete this.attrs[attr];
      },
    });
    const lr = makePre('lr', '\nflowchart LR\n  A[One<br>Two] --&gt; B[Three<br/>Four]\n');
    const rl = makePre('rl', '\ngraph RL\n  X[Right<br>Side] --&gt; Y[Left]\n');
    const seq = makePre('seq', '\nsequenceDiagram\n  A-&gt;&gt;B: Stay put\n');
    const pres = [lr, rl, seq];

    const mqListeners: Array<() => void> = [];
    const winListeners: Record<string, Array<() => void>> = {};
    const mq = {
      matches: initialNarrow,
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'change') mqListeners.push(fn);
      },
    };
    const runs: Array<Array<{ name: string; innerHTML: string; hadProcessedAttr: boolean }>> = [];
    const win: Record<string, unknown> = {
      addEventListener: (ev: string, fn: () => void) => {
        (winListeners[ev] ??= []).push(fn);
      },
    };
    const ctx = {
      window: win,
      document: {
        querySelectorAll: (sel: string) => {
          if (sel === '.tbl') return [table];
          if (sel === 'pre.mermaid') return pres;
          return [];
        },
      },
      matchMedia: (query: string) => {
        assert.equal(query, '(max-width: 640px)');
        return mq;
      },
    };
    vm.runInNewContext(phoneScript, ctx);

    const fireReady = async () => {
      win.__mermaid = {
        run: async ({ nodes }: { nodes: FakePre[] }) => {
          runs.push(
            Array.from(nodes, (n) => ({
              name: n.name,
              innerHTML: n.innerHTML,
              hadProcessedAttr: 'data-processed' in n.attrs,
            })),
          );
          for (const n of nodes) {
            n.attrs['data-processed'] = 'true';
            n.innerHTML = `<svg data-rendered="${n.name}"></svg>`;
          }
        },
      };
      for (const fn of winListeners['mermaid:ready'] ?? []) await fn();
    };
    const setNarrow = async (next: boolean) => {
      mq.matches = next;
      for (const fn of mqListeners) await fn();
    };
    return { cells, lr, rl, seq, runs, fireReady, setNarrow };
  };

  // Start wide (1280px), narrow to 390px, then widen back to 1280px without reload.
  const wideStart = await runHarness(false);
  assert.deepEqual(
    wideStart.cells.map((c) => c.dataset.label),
    ['Where', 'What', 'Status'],
    'table cells receive column labels from thead th before Mermaid loads',
  );
  await wideStart.fireReady();
  assert.equal(wideStart.runs.length, 1);
  assert.deepEqual(wideStart.runs[0].map((r) => r.name), ['lr', 'rl', 'seq']);
  assert.match(wideStart.runs[0][0].innerHTML, /flowchart LR/, 'wide initial render preserves LR');
  assert.match(wideStart.runs[0][0].innerHTML, /One<br>Two[\s\S]*Three<br\/>Four/, 'wide initial render preserves <br> tags');
  assert.match(wideStart.runs[0][1].innerHTML, /graph RL/, 'wide initial render preserves RL');

  await wideStart.setNarrow(true);
  assert.equal(wideStart.runs.length, 2, 'narrowing across 640px rerenders responsive diagrams');
  assert.deepEqual(wideStart.runs[1].map((r) => r.name), ['lr', 'rl'], 'only LR/RL diagrams rerender on breakpoint change');
  assert.equal(wideStart.runs[1][0].hadProcessedAttr, false, 'data-processed is cleared before rerender');
  assert.match(wideStart.runs[1][0].innerHTML, /flowchart TB/, 'narrowing switches flowchart LR to TB');
  assert.match(wideStart.runs[1][0].innerHTML, /One<br>Two[\s\S]*Three<br\/>Four/, 'narrowing preserves <br> tags');
  assert.match(wideStart.runs[1][1].innerHTML, /graph TB/, 'narrowing switches graph RL to TB');

  await wideStart.setNarrow(false);
  assert.equal(wideStart.runs.length, 3, 'widening across 640px rerenders responsive diagrams');
  assert.deepEqual(wideStart.runs[2].map((r) => r.name), ['lr', 'rl'], 'widening rerenders only LR/RL diagrams');
  assert.equal(wideStart.runs[2][0].hadProcessedAttr, false, 'data-processed is cleared before widening rerender');
  assert.match(wideStart.runs[2][0].innerHTML, /flowchart LR/, 'widening restores original LR direction');
  assert.match(wideStart.runs[2][0].innerHTML, /One<br>Two[\s\S]*Three<br\/>Four/, 'widening preserves <br> tags');
  assert.match(wideStart.runs[2][1].innerHTML, /graph RL/, 'widening restores original RL direction');

  // Start narrow (390px), then rotate to wide (>640px) without reload.
  const narrowStart = await runHarness(true);
  await narrowStart.fireReady();
  assert.equal(narrowStart.runs.length, 1);
  assert.match(narrowStart.runs[0][0].innerHTML, /flowchart TB/, 'narrow initial render switches LR to TB');
  assert.match(narrowStart.runs[0][1].innerHTML, /graph TB/, 'narrow initial render switches RL to TB');
  assert.match(narrowStart.runs[0][2].innerHTML, /sequenceDiagram/, 'narrow initial render leaves non-LR/RL diagrams unchanged');

  await narrowStart.setNarrow(false);
  assert.equal(narrowStart.runs.length, 2, 'rotating from narrow to wide rerenders responsive diagrams');
  assert.deepEqual(narrowStart.runs[1].map((r) => r.name), ['lr', 'rl']);
  assert.match(narrowStart.runs[1][0].innerHTML, /flowchart LR/, 'rotating to wide restores original LR direction');
  assert.match(narrowStart.runs[1][1].innerHTML, /graph RL/, 'rotating to wide restores original RL direction');
});

test('do-implement Step 10, PR autopilot bullet, and Final check agree on stopping when only Autopilot waits on review', () => {
  const implement = read('skills/do-implement/SKILL.md');
  const hostedChecks = read('skills/do-implement/hosted-checks.md');
  const autopilot = read('packages/verifier/autopilot.mjs');
  assert.ok(autopilot.includes("'waiting on: '"), 'autopilot.mjs must emit waiting on: pending descriptions');

  const skillStep10 = implement.match(/^## 10\. Work the hosted checks\n([\s\S]*?)\n### Final check$/m)?.[1] ?? '';
  assert.ok(skillStep10.includes('(hosted-checks.md)'), 'do-implement Step 10 must link hosted-checks.md');
  const skillFinalCheck = implement.match(/^### Final check\n([\s\S]*?)\n## After the merge$/m)?.[1] ?? '';
  assert.ok(skillFinalCheck.includes('(hosted-checks.md#final-check)'), 'do-implement Final check must link hosted-checks.md#final-check');

  const step10 = hostedChecks.match(/^# Work the hosted checks\n([\s\S]*?)\n## Final check$/m)?.[1] ?? '';
  assert.ok(step10, 'hosted-checks.md must have Work the hosted checks before Final check');
  const step10Intro = step10.split('\n- **PR autopilot**')[0] ?? '';
  const autopilotBullet = step10.match(/^- \*\*PR autopilot\*\*[^\n]+/m)?.[0] ?? '';
  const noAutopilotBullet = step10.match(/^- \*\*No PR autopilot:\*\*[^\n]+/m)?.[0] ?? '';
  const finalCheck = hostedChecks.match(/^## Final check\n([\s\S]*)$/m)?.[1] ?? '';
  assert.ok(finalCheck, 'hosted-checks.md must have Final check');
  const item1 = finalCheck.match(/^1\. \*\*One read\.\*\*[\s\S]*?(?=\n2\. \*\*)/m)?.[0] ?? '';
  const item3 = finalCheck.match(/^3\. \*\*Checks on that head\.\*\*[\s\S]*?(?=\n4\. \*\*)/m)?.[0] ?? '';
  const item6 = finalCheck.match(/^6\. \*\*Report per Comment shape\.\*\*[\s\S]*$/m)?.[0] ?? '';

  for (const [name, text] of [['Step 10 intro', step10Intro], ['PR autopilot bullet', autopilotBullet], ['Final check item 3', item3]]) {
    assert.match(text, /waiting on: review/, `${name} must name the exact Autopilot waiting on: review description`);
    assert.match(text, /`autopilot`[\s\S]*`review`|`review`[\s\S]*`autopilot`/, `${name} must scope the pending exception to autopilot and review`);
  }

  for (const [name, text] of [['PR autopilot bullet', autopilotBullet], ['Final check item 3', item3]]) {
    assert.match(text, /other pending[\s\S]*description/i, `${name} must keep waiting on any other pending autopilot description`);
  }

  for (const [name, text] of [['Step 10', step10], ['Final check item 1', item1]]) {
    assert.match(text, /commits\/<sha>\/status/, `${name} must give the commits/<sha>/status command for autopilot description`);
    assert.match(text, /statusCheckRollup[\s\S]*description/i, `${name} must note statusCheckRollup omits commit status descriptions`);
  }

  assert.match(autopilotBullet, /On "ready"/, 'PR autopilot bullet must keep handling ready verdicts');
  assert.match(autopilotBullet, /On "needs a fix"/, 'PR autopilot bullet must keep handling needs-a-fix verdicts');

  for (const [name, text] of [['Step 10', step10], ['Final check item 6', item6]]) {
    assert.match(text, /watcher[\s\S]*background command|end any[\s\S]*watcher/i, `${name} must require ending any watcher or background command before finishing`);
  }

  assert.match(item6, /waiting for (?:its )?review/i, 'Final check report must say the PR is waiting for its review');

  // The do-review path and non-Autopilot repos keep their current instructions.
  assert.match(step10Intro, /When `do-review`'s final check sent you here, stop watching once only its own `review` status, and an `autopilot` status waiting on it, are pending, and go back to the \[final check\]\(#final-check\)\./);
  assert.match(item3, /its own `review` status, and an `autopilot` status waiting on it, may be pending, since the review's report settles them\./);
  assert.match(noAutopilotBullet, /when every check passes, run the \[final check\]\(#final-check\), then stop and report the PR\. The maintainer reviews, marks it ready and merges\./);
});

test('installed workflows match the packaged ones, and only the checks matrix uses the full-size runner', () => {
  const runners: Record<string, Record<string, string>> = {
    'factory-verifier.yml': { plan: 'ubuntu-slim', checks: 'ubuntu-latest', verifier: 'ubuntu-slim', report: 'ubuntu-slim' },
    'autopilot.yml': { find: 'ubuntu-slim', evaluate: 'ubuntu-slim' },
    'autopilot-pr.yml': { notify: 'ubuntu-slim' },
  };
  for (const [name, expected] of Object.entries(runners)) {
    const packaged = read(`packages/verifier/${name}`);
    assert.equal(read(`.github/workflows/${name}`), packaged, `.github/workflows/${name} must stay identical to packages/verifier/${name}`);
    const jobs = packaged.split(/^jobs:\n/m)[1].split(/^  (?=[\w-]+:)/m).slice(1);
    assert.deepEqual(Object.fromEntries(jobs.map((job) => [job.match(/^[\w-]+/)?.[0], job.match(/^    runs-on: (.+)$/m)?.[1]])), expected, name);
  }
});

test('Verifier main-run reporting skips manual cancellations but reports timed-out checks', async () => {
  const packaged = read('packages/verifier/factory-verifier.yml');

  const reportBlock = packaged.split(/^  report:\n/m)[1]?.split(/^  \w+:/m)[0] ?? '';
  assert.ok(reportBlock, 'factory-verifier.yml must define a report job');

  // Extract report job's top-level if: condition (4-space indent under report:).
  const rawIf = reportBlock.match(/^    if:\s*(.+)$/m)?.[1]?.trim() ?? '';
  assert.ok(rawIf, 'report job must have an if condition');
  // A leading `!` in unquoted YAML is parsed as a YAML tag, not boolean negation.
  assert.ok(!rawIf.startsWith('!'), 'report if condition starting with ! must be wrapped in ${{ ... }}');
  const ifExpr = rawIf.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');

  // Evaluate a GitHub Actions job-level `if:` expression per GitHub Actions status-check rules:
  // - If no status check function is mentioned, GitHub implicitly prepends `success() && (...)`.
  // - `cancelled()` returns true only when the workflow run itself was cancelled (not when a needed job timed out).
  const evalReportIf = (ctx: {
    runCancelled: boolean;
    eventName: string;
    ref: string;
    planResult?: string;
    checksResult?: string;
    after?: string;
  }) => {
    const planResult = ctx.planResult ?? 'success';
    const checksResult = ctx.checksResult ?? 'success';
    const hasStatusFn = /\b(always|success|failure|cancelled)\s*\(\s*\)/.test(ifExpr);
    const expr = hasStatusFn ? ifExpr : `success() && (${ifExpr})`;
    const sandbox = {
      always: () => true,
      cancelled: () => ctx.runCancelled,
      success: () => !ctx.runCancelled && planResult === 'success' && checksResult === 'success',
      failure: () => !ctx.runCancelled && (planResult === 'failure' || checksResult === 'failure'),
      github: { event_name: ctx.eventName, ref: ctx.ref },
      needs: {
        plan: { result: planResult, outputs: { after: ctx.after ?? '' } },
        checks: { result: checksResult },
      },
    };
    return Boolean(vm.runInNewContext(expr, sandbox));
  };

  // Manual cancellation of a main run (push or workflow_dispatch): report job must NOT run.
  assert.equal(
    evalReportIf({ runCancelled: true, eventName: 'push', ref: 'refs/heads/main', checksResult: 'cancelled' }),
    false,
    'hand-cancelled push to main must skip the report job',
  );
  assert.equal(
    evalReportIf({ runCancelled: true, eventName: 'workflow_dispatch', ref: 'refs/heads/main', after: 'abc123', checksResult: 'cancelled' }),
    false,
    'hand-cancelled workflow_dispatch on main must skip the report job',
  );

  // Job timeout on main: the check job ends as cancelled, but the workflow run itself was NOT cancelled.
  assert.equal(
    evalReportIf({ runCancelled: false, eventName: 'push', ref: 'refs/heads/main', checksResult: 'cancelled' }),
    true,
    'timed-out check on push to main must still run the report job',
  );
  assert.equal(
    evalReportIf({ runCancelled: false, eventName: 'workflow_dispatch', ref: 'refs/heads/main', after: 'abc123', checksResult: 'cancelled' }),
    true,
    'timed-out check on workflow_dispatch to main must still run the report job',
  );

  // Regular check failure on main still runs; non-main and unvalidated dispatch skip.
  assert.equal(
    evalReportIf({ runCancelled: false, eventName: 'push', ref: 'refs/heads/main', checksResult: 'failure' }),
    true,
    'failed check on push to main must run the report job',
  );
  assert.equal(
    evalReportIf({ runCancelled: false, eventName: 'pull_request', ref: 'refs/pull/1/merge', checksResult: 'failure' }),
    false,
    'pull_request runs must skip the report job',
  );
  assert.equal(
    evalReportIf({ runCancelled: false, eventName: 'workflow_dispatch', ref: 'refs/heads/main', after: '', checksResult: 'failure' }),
    false,
    'workflow_dispatch without a validated after SHA must skip the report job',
  );

  // Run the actual Collect failed checks script against a timed-out check (`conclusion: 'cancelled'`)
  // and other check conclusions to confirm timed-out checks are still collected.
  const scriptMatch = reportBlock.match(/script:\s*\|\n((?: {12}.*\n?)+)/);
  assert.ok(scriptMatch, 'report job must contain the Collect failed checks script');
  const collectorScript = scriptMatch[1].replace(/^ {12}/gm, '');

  const runPrefix = 'https://github.com/example/repo/actions/runs/99/';
  const checkRuns = [
    { name: 'unit', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/1`, conclusion: 'cancelled' },
    { name: 'lint', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/2`, conclusion: 'failure' },
    { name: 'e2e', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/3`, conclusion: 'timed_out' },
    { name: 'passing', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/4`, conclusion: 'success' },
    { name: 'unit', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/5`, conclusion: 'cancelled' },
    { name: 'other-run', app: { slug: 'github-actions' }, details_url: 'https://github.com/example/repo/actions/runs/88/job/6', conclusion: 'failure' },
    { name: 'external', app: { slug: 'other-app' }, details_url: `${runPrefix}job/7`, conclusion: 'failure' },
    { name: 'unplanned', app: { slug: 'github-actions' }, details_url: `${runPrefix}job/8`, conclusion: 'cancelled' },
  ];
  assert.match(reportBlock, /^          PLANNED: \$\{\{ needs\.plan\.outputs\.checks \}\}$/m);
  const outputs: Record<string, string> = {};
  const fn = vm.runInNewContext(`(async (github, context, core, process) => {\n${collectorScript}\n})`, { Set, JSON });
  const collect = (planned: string) => fn(
    {
      rest: { checks: { listForRef: 'listForRef' } },
      paginate: async () => checkRuns,
    },
    {
      repo: { owner: 'example', repo: 'repo' },
      sha: 'deadbeef',
      serverUrl: 'https://github.com',
      runId: 99,
    },
    {
      setOutput: (k: string, v: string) => { outputs[k] = v; },
    },
    { env: { PLANNED: planned } },
  );
  await collect('["unit","lint","e2e","passing","other-run","external"]');
  assert.equal(outputs.checks, 'unit,lint,e2e', 'collector must include timed-out (cancelled), failed, and timed_out checks from this run');
  await collect('["lint"]');
  assert.equal(outputs.checks, 'lint', 'collector must ignore a failure an earlier attempt left on a check this attempt skipped');
  for (const planned of ['[]', '']) {
    await collect(planned);
    assert.equal(outputs.checks, '', 'collector must report nothing when no check was planned');
  }
});

// Runs the plan job's real skip script against a fake GitHub. `prs` maps a PR head SHA to its tree and jobs.
// `attempt: 'earlier'` is a job a rerun replaced, which GitHub lists only on request.
type FakeCheck = { name: string; conclusion: string | null; workflow?: string; event?: string; attempt?: 'earlier'; step?: string };
type FakePr = { tree: string; checks: FakeCheck[]; merged?: boolean };
async function planOnMain(opts: { prs: Record<string, FakePr>; planned?: string[]; after?: string; failing?: string }) {
  const packaged = read('packages/verifier/factory-verifier.yml');
  const planBlock = packaged.split(/^  plan:\n/m)[1].split(/^  \w+:/m)[0];
  const script = planBlock.match(/script:\s*\|\n((?: {12}.*\n?)+)/)?.[1].replace(/^ {12}/gm, '');
  assert.ok(script, 'plan job must contain the skip script');
  const planned = opts.planned ?? ['unit', 'e2e'];
  const verified = opts.after || 'pushed';
  const call = (name: string, result: (args: any) => unknown) => async (args: any) => {
    if (opts.failing === name) throw new Error(`${name} failed`);
    return { data: result(args) };
  };
  const rest = {
    repos: {
      listPullRequestsAssociatedWithCommit: call('pulls', ({ commit_sha }) => commit_sha !== verified ? [] :
        Object.entries(opts.prs).map(([sha, pr]) => ({ head: { sha }, merged_at: pr.merged === false ? null : '2026-12-30T00:00:00Z' }))),
    },
    git: {
      getCommit: call('commits', ({ commit_sha }) => ({ tree: { sha: commit_sha === verified ? 'tree' : opts.prs[commit_sha].tree } })),
    },
    actions: {
      listWorkflowRuns: call('runs', ({ workflow_id, event, head_sha }) => [{ id: { workflow_id, event, head_sha } }]),
      listJobsForWorkflowRun: call('jobs', ({ run_id, filter }) => opts.prs[run_id.head_sha].checks.filter((check) =>
        (check.workflow ?? 'factory-verifier.yml') === run_id.workflow_id && (check.event ?? 'pull_request') === run_id.event &&
        (filter === 'all' || !check.attempt)).map(({ step, ...job }) => ({ ...job, steps: [{ name: step ?? 'Run check' }] }))),
    },
  };
  const outputs: Record<string, string> = {};
  const fn = vm.runInNewContext(`(async (github, context, core, process) => {\n${script}\n})`, { Set, JSON });
  await fn(
    { rest, paginate: async (method: (args: any) => Promise<{ data: unknown }>, args: any) => (await method(args)).data },
    { repo: { owner: 'example', repo: 'repo' }, sha: opts.after ? 'main-tip' : 'pushed' },
    { setOutput: (k: string, v: string) => { outputs[k] = v; } },
    { env: { AFTER: opts.after ?? '', CHECKS: JSON.stringify(planned) } },
  );
  // The job output falls back to the full plan when the step sets nothing.
  return JSON.parse(outputs.checks || JSON.stringify(planned));
}
const passed = (name: string) => ({ name, conclusion: 'success' });

test('A main run skips checks its merged PR passed on the same tree, and still runs untriggered ones', async () => {
  assert.deepEqual(await planOnMain({ prs: { head: { tree: 'tree', checks: [passed('unit')] } } }), ['e2e']);
});

test('A main run with every check proven plans an empty matrix, which the verifier gate passes', async () => {
  assert.deepEqual(await planOnMain({ prs: { head: { tree: 'tree', checks: [passed('unit'), passed('e2e')] } } }), []);
  const gate = read('packages/verifier/factory-verifier.yml').match(/PASSED: \$\{\{ (.+) \}\}/)?.[1] ?? '';
  const needs = { plan: { result: 'success', outputs: { checks: '[]' } }, checks: { result: 'skipped' } };
  assert.equal(vm.runInNewContext(gate, { needs }), true);
});

test("A main run does not take Verifier's own plan or verifier job as proof of a check with that name", async () => {
  const own = [{ ...passed('plan'), step: 'Set up job' }, { ...passed('verifier'), step: 'Require successful checks' }];
  assert.deepEqual(await planOnMain({ planned: ['plan', 'verifier', 'unit'], prs: { head: { tree: 'tree', checks: [...own, passed('unit')] } } }), ['plan', 'verifier']);
  const checksJob = read('packages/verifier/factory-verifier.yml').split(/^  checks:\n/m)[1].split(/^  \w+:/m)[0];
  assert.match(checksJob, /^      - name: Run check$/m, 'the skip rule finds matrix jobs by this step name');
});

test('A dispatched main run applies the skip rule to its after commit, not the tip of main', async () => {
  assert.deepEqual(await planOnMain({ after: 'squash', prs: { head: { tree: 'tree', checks: [passed('unit')] } } }), ['e2e']);
});

test('A main run without proof runs every check and never fails planning', async () => {
  const all = ['unit', 'e2e'];
  const proven = { tree: 'tree', checks: [passed('unit'), passed('e2e')] };
  const cases: Record<string, Parameters<typeof planOnMain>[0]> = {
    'no PR': { prs: {} },
    'only an unmerged PR': { prs: { head: { ...proven, merged: false } } },
    'a differing tree': { prs: { head: { ...proven, tree: 'other' } } },
    'two merged PRs, one with a differing tree': { prs: { head: proven, second: { ...proven, tree: 'other' } } },
    'two merged PRs, one without the checks': { prs: { head: proven, second: { ...proven, checks: [] } } },
    'failed pull request lookup': { prs: { head: proven }, failing: 'pulls' },
    'failed commit lookup': { prs: { head: proven }, failing: 'commits' },
    'failed run lookup': { prs: { head: proven }, failing: 'runs' },
    'failed job lookup': { prs: { head: proven }, failing: 'jobs' },
    'passed only in another workflow': { prs: { head: { tree: 'tree', checks: all.map((name) => ({ ...passed(name), workflow: 'ci.yml' })) } } },
    'passed only in a dispatched run': { prs: { head: { tree: 'tree', checks: all.map((name) => ({ ...passed(name), event: 'workflow_dispatch' })) } } },
    'failed, then passed on a rerun': { prs: { head: { tree: 'tree', checks: [...proven.checks, ...all.map((name) => ({ name, conclusion: 'failure', attempt: 'earlier' as const }))] } } },
    'passed and failed runs of the same check': { prs: { head: { tree: 'tree', checks: [...proven.checks, ...all.map((name) => ({ name, conclusion: 'failure' }))] } } },
  };
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral', null])
    cases[`concluded ${conclusion}`] = { prs: { head: { tree: 'tree', checks: all.map((name) => ({ name, conclusion })) } } };
  for (const [name, opts] of Object.entries(cases)) assert.deepEqual(await planOnMain(opts), all, name);
});

test('The skip lookups stay read-only, run only on main, and cannot fail or stall the plan job', () => {
  const planBlock = read('packages/verifier/factory-verifier.yml').split(/^  plan:\n/m)[1].split(/^  \w+:/m)[0];
  assert.deepEqual([...(planBlock.match(/^    permissions:\n((?: {6}.+\n)+)/m)?.[1] ?? '').matchAll(/^ {6}(.+)$/gm)].map((m) => m[1]),
    ['actions: read', 'contents: read', 'pull-requests: read']);
  assert.match(planBlock, /^      checks: \$\{\{ steps\.unproven\.outputs\.checks \|\| steps\.plan\.outputs\.checks \}\}$/m);
  const step = planBlock.split(/^      - /m).find((block) => block.startsWith('id: unproven')) ?? '';
  assert.match(step, /^        if: github\.event_name != 'pull_request'$/m);
  assert.match(step, /^        continue-on-error: true$/m);
  assert.ok(Number(step.match(/^        timeout-minutes: (\d+)$/m)?.[1]) < Number(planBlock.match(/^    timeout-minutes: (\d+)$/m)?.[1]));
  assert.match(step, /^          AFTER: \$\{\{ steps\.merge\.outputs\.after \}\}$/m);
});

test('do-refine SKILL.md and maps.md agree on slice tickets and Refine next delegation', () => {
  const maps = read('skills/do-refine/maps.md');
  const skill = read('skills/do-refine/SKILL.md');

  // maps.md defines Slice ticket next to Chart ticket, before Implementation issues.
  const chartPos = maps.indexOf('### Chart ticket');
  const slicePos = maps.indexOf('### Slice ticket');
  const implPos = maps.indexOf('### Implementation issues');
  assert.ok(chartPos >= 0 && slicePos > chartPos && implPos > slicePos, 'maps.md must place ### Slice ticket between ### Chart ticket and ### Implementation issues');

  const sliceSection = maps.slice(slicePos, implPos);
  assert.match(sliceSection, /\*\*Title:\*\*\s*`Slice <what>`/, 'Slice ticket must specify title `Slice <what>`');
  assert.match(
    sliceSection,
    /\*\*Labels:\*\*[^\n]*`wayfinder:grilling`[^\n]*\*\*Labels\*\*[^\n]*product issue/i,
    'Slice ticket must carry wayfinder:grilling plus the shared Labels product-issue labels',
  );
  assert.match(sliceSection, /\*\*Status:\*\*[^\n]*ready status[^\n]*no assignee[^\n]*flat in the map/i, 'Slice ticket must use ready status, no assignee, flat in the map');
  const sliceBody = sliceSection.match(/```markdown\n([\s\S]*?)```/)?.[1] ?? '';
  assert.ok(sliceBody, 'Slice ticket must include a markdown body template');
  assert.match(sliceBody, /Delegate this ticket to Hopper to slice[\s\S]*`do-refine`/, 'Slice ticket body must say to delegate to Hopper to slice with do-refine');
  assert.match(sliceBody, /^\s*## Question$/m, 'Slice ticket body must include a ## Question heading');
  assert.match(sliceBody.split(/^\s*## Question$/m)[1] ?? '', /settled build work/i, 'Slice ticket ## Question must name the settled build work to slice');

  // Choosing a mode routes named slice tickets to Slice a map before Resolve a decision,
  // excludes work covered by claimed slice tickets, and reports in progress when only claimed work remains.
  const choosingMode = skill.match(/^## Choosing a mode\n([\s\S]*?)\n### Chart a map$/m)?.[1] ?? '';
  assert.ok(choosingMode, 'do-refine must have Choosing a mode before Chart a map');
  assert.match(choosingMode, /\[slice ticket\]\(maps\.md#slice-ticket\)/, 'Choosing a mode must reference the slice ticket');
  const sliceModeRow = choosingMode.indexOf('[Slice a map](#slice-a-map)');
  const resolveModeRow = choosingMode.indexOf('[Resolve a decision](#resolve-a-decision)');
  assert.ok(sliceModeRow >= 0 && resolveModeRow > sliceModeRow, 'Choosing a mode must match a named slice ticket before Resolve a decision');
  assert.match(choosingMode, /not covered by a claimed slice ticket/i, 'Choosing a mode must exclude work covered by a claimed slice ticket from entering Slice a map');
  assert.match(choosingMode, /another session's claimed ticket[\s\S]*Report it in progress/i, 'Choosing a mode must report work in progress when only claimed work remains');

  // Resolve a decision leaves a slice ticket when settled build work isn't sliced now.
  const resolveSection = skill.match(/^### Resolve a decision\n([\s\S]*?)\n### Slice a map$/m)?.[1] ?? '';
  assert.match(resolveSection, /\[slice ticket\]\(maps\.md#slice-ticket\)/, 'Resolve a decision must create a slice ticket when settled build work is left unsliced');

  // Slice a map claims and closes/releases a slice ticket, sets started status on first claim, and skips other sessions' claims.
  const sliceMapSection = skill.match(/^### Slice a map\n([\s\S]*?)\n### Wrap up$/m)?.[1] ?? '';
  assert.match(sliceMapSection, /\[slice ticket\]\(maps\.md#slice-ticket\)[\s\S]*\[claim\]\(#blocking-and-the-frontier\)/, 'Slice a map must claim the slice ticket before other work');
  assert.match(sliceMapSection, /first claim on the map, set the project to a started status/i, 'Slice a map must move the project to a started status on first claim');
  assert.match(sliceMapSection, /other session's claimed slice ticket/i, 'Slice a map must skip work covered by another session’s claimed slice ticket');
  assert.match(sliceMapSection, /Close or release the slice ticket[\s\S]*Decision resolved[\s\S]*done status/i, 'Slice a map must close the slice ticket once all its implementation issues are written');
  assert.match(sliceMapSection, /narrow the slice ticket[\s\S]*ready status, no assignee[\s\S]*ready, unassigned \[slice ticket\]/i, 'Slice a map must handle partial slicing by narrowing/releasing or creating a ready successor');
  assert.match(sliceMapSection, /no implementation issues were written[\s\S]*release the slice ticket unchanged \(ready status, no assignee\)/i, 'Slice a map must release the slice ticket unchanged when zero issues were written');
  assert.match(sliceMapSection, /no line in \*\*Decisions so far\*\*/i, 'Slice a map must keep closed slice tickets out of Decisions so far');

  // Wrap up settles this session's slice-ticket claim first (zero-issue release or partial narrow/successor),
  // then ensures remaining uncovered settled build work has an unclaimed slice ticket,
  // and Refine next names an unclaimed ticket with no fenced /do-refine command.
  const wrapUp = skill.match(/^### Wrap up\n([\s\S]*)$/m)?.[1] ?? '';
  assert.ok(wrapUp, 'do-refine must have a Wrap up section');
  const settleClaimIdx = wrapUp.search(/settle that claim first[\s\S]*release it unchanged \(ready status, no assignee\) when no implementation issues were written[\s\S]*only part was sliced[\s\S]*ready, unassigned successor/i);
  const uncoveredWorkIdx = wrapUp.search(/remaining settled build work[\s\S]*unclaimed slice ticket[\s\S]*other session's claimed slice ticket[\s\S]*\[slice ticket\]\(maps\.md#slice-ticket\)/i);
  assert.ok(settleClaimIdx >= 0, 'Wrap up must settle this session’s slice-ticket claim for zero-issue and partial-slicing exits');
  assert.ok(uncoveredWorkIdx > settleClaimIdx, 'Wrap up must settle this session’s claim before checking for remaining uncovered settled build work');
  const refineNext = wrapUp.match(/^\s*- \*\*Refine next:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(refineNext, 'Wrap up must have a Refine next bullet');
  assert.match(refineNext, /unclaimed ticket to delegate/i, 'Refine next must name an unclaimed ticket to delegate');
  assert.match(refineNext, /frontier decision ticket[\s\S]*open, unclaimed \[slice ticket\]/i, 'Refine next must cover both frontier decision tickets and open, unclaimed slice tickets');
  assert.doesNotMatch(refineNext, /\/do-refine/, 'Refine next must not include a /do-refine paste command');
  assert.doesNotMatch(wrapUp, /```text[\s\S]*\/do-refine|in a fenced `text` block/, 'Wrap up must not instruct emitting a fenced /do-refine command');
});

test('do-triage and do-closeout next steps delegate tickets in the tracker with no fenced /do-refine command', () => {
  const pasteInstruction = /```text|fenced `text` block|\/do-refine <map URL>/i;

  const nextSteps = read('skills/do-triage/SKILL.md').match(/^## 6\. What you can do next\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  const chartNext = nextSteps.match(/^- \*\*Chart next:\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(chartNext, /first chart ticket id to delegate in the tracker[\s\S]*do-order[\s\S]*stub map after its ticket/i, 'do-triage Chart next must delegate chart tickets in the tracker, in do-order');
  assert.match(chartNext, /don't emit a fenced `\/do-refine` command/i, 'do-triage Chart next must forbid a fenced /do-refine command');
  assert.doesNotMatch(nextSteps, pasteInstruction, 'do-triage must not instruct emitting a fenced /do-refine command');

  const nextTicket = read('skills/do-closeout/SKILL.md').match(/^## 7\. Suggested next ticket\n([\s\S]*)$/m)?.[1] ?? '';
  for (const kind of ['Implementation issue', 'Decision ticket']) {
    const bullet = nextTicket.split('\n').find((line) => line.startsWith(`- **${kind}`)) ?? '';
    assert.match(bullet, /delegate it [^\n]*in the tracker/i, `do-closeout ${kind} must be delegated in the tracker`);
  }
  assert.match(nextTicket, /`wayfinder:` label[^\n]*no fenced `\/do-refine` command, paste block, repo or level/i, 'do-closeout decision tickets must carry no fenced /do-refine command, paste block, repo or level');
  assert.doesNotMatch(nextTicket, pasteInstruction, 'do-closeout must not instruct emitting a fenced /do-refine command');
});

test('Factory skills, PR template, README, and public page agree on the one-round Impeccable design review contract', () => {
  const implement = read('skills/do-implement/SKILL.md');
  const seeItWorkPos = implement.indexOf('## 5. See it work');
  const designReviewPos = implement.indexOf('## 6. Design review');
  const reviewDiffPos = implement.indexOf('## 7. Review your own diff');
  assert.ok(
    seeItWorkPos >= 0 && designReviewPos > seeItWorkPos && reviewDiffPos > designReviewPos,
    'do-implement must place ## 6. Design review between ## 5. See it work and ## 7. Review your own diff',
  );

  const step6Stub = implement.slice(designReviewPos, reviewDiffPos);
  assert.match(step6Stub, /\.impeccable\/config\.json/, 'Design review must require .impeccable/config.json at repo root');
  assert.match(step6Stub, /UI files a person can see/i, 'Design review must trigger only when UI files a person can see changed');
  assert.ok(step6Stub.includes('(design-review.md)'), 'Design review step must link design-review.md');

  const step6 = read('skills/do-implement/design-review.md');
  assert.match(step6, /\.impeccable\/config\.json/, 'design-review.md must require .impeccable/config.json at repo root');
  assert.match(step6, /UI files a person can see/i, 'design-review.md must trigger only when UI files a person can see changed');
  assert.match(step6, /delegated no-questions mode/i, 'Design review must run critique in delegated no-questions mode');
  assert.match(step6, /critique once, fix once/i, 'Design review must enforce a one-round limit');
  assert.match(step6, /never re-critique/i, 'Design review must forbid re-critiquing on this or later pushes');
  assert.match(step6, /DESIGN\.md[\s\S]*PRODUCT\.md[\s\S]*AGENTS\.md/, 'Design review must decline findings contradicting DESIGN.md, PRODUCT.md, or AGENTS.md');
  assert.match(step6, /no finding blocks the push/i, 'Design review must state no finding blocks the push');
  assert.match(step6, /judgment call/i, 'Design review must define judgment calls');
  const applied = step6.match(/^- \*\*Judgment calls you apply:\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(applied, /clear recommended option[\s\S]*easy to undo[\s\S]*doesn't change a claim or scope[\s\S]*without asking[\s\S]*whether or not someone is in the session[\s\S]*\*\*Questions along the way\*\*/i, 'Design review must apply recommended, easy-to-undo judgment calls that leave claims and scope alone without asking, attended or not, and list them under Questions along the way');
  const heldBack = step6.match(/^- \*\*Judgment calls you hold back:\*\*[^\n]+(?:\n  - [^\n]+)+/m)?.[0] ?? '';
  assert.match(heldBack, /no clear winner[\s\S]*hard to undo[\s\S]*changes a claim or scope/i, 'Design review must hold back only the three named kinds of judgment call');
  assert.match(heldBack, /Someone in the session[\s\S]*ask before fixing/i, 'Design review must ask live about held-back findings when someone is in the session');
  assert.match(heldBack, /Nobody in the session[\s\S]*\*\*Needs you\*\*[\s\S]*numbered choice/i, 'Design review must leave held-back findings unfixed under Needs you as a numbered choice when nobody is in the session');
  const defaultCalls = implement.match(/^- \*\*Default calls\.\*\*[^\n]+/m)?.[0] ?? '';
  const boundaries = implement.match(/^## Boundaries\n([\s\S]*)/m)?.[1] ?? '';
  for (const [name, text] of [['Default calls', defaultCalls], ['Boundaries', boundaries]]) {
    assert.match(text, /except design-review findings \[step 6\]\(#6-design-review\) holds back/i, `${name} must except only the design-review findings step 6 holds back`);
  }
  assert.match(step6, /Design review: 24\/40, 14 of 17 findings fixed\./, 'Design review must show the Evidence record line');
  assert.match(step6, /declined findings[\s\S]*detail comment/i, 'Design review must route declined findings to the issue detail comment');
  assert.match(step6, /Design review not run: <reason>\./, 'Design review must define the can\'t-run Evidence line');
  assert.match(step6, /never a stop/i, 'Design review can\'t-run must never stop the run');

  const prTemplate = read('skills/do-implement/pr-template.md');
  const prFullForm = read('skills/do-implement/pr-full-form.md');
  const neverCut = prTemplate.match(/Never cut[^\n]+/)?.[0] ?? '';
  assert.match(neverCut, /Design review:/, 'pr-template.md never-cut list must include the Design review line');
  assert.match(neverCut, /Design review not run:/, 'pr-template.md never-cut list must include the Design review not run line');

  assert.match(prTemplate, /^  3\. \*\*Questions along the way:\*\*[^\n]*brief why for each applied design-review choice/m, 'pr-template.md length cuts must keep the why for applied design-review choices');

  const shortForm = prTemplate.match(/^## Short form\n([\s\S]*?)\n## Full form$/m)?.[1] ?? '';
  const fullEvidence = prFullForm.match(/^## Evidence\n([\s\S]*?)\n## /m)?.[1] ?? '';
  for (const [name, text] of [['Short form', shortForm], ['Full form Evidence', fullEvidence]]) {
    assert.match(text, /Design review:/, `${name} must include the Design review line`);
    assert.match(text, /Design review not run:/, `${name} must include the Design review not run line`);
  }
  const questions = prFullForm.match(/^## Questions along the way\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(questions, /nobody in the session[\s\S]*design-review choice[\s\S]*with or without someone in the session/i, 'pr-full-form.md must allow applied design-review choices under Questions along the way in attended runs');

  const reviewer = read('skills/do-review/reviewer-brief.md');
  const reviewerBrief = reviewer.match(/^## Brief\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(reviewerBrief, /^- \*\*Evidence:\*\*[^\n]*Design review:/m, 'reviewer-brief.md Brief Evidence line must pass any Design review line');
  const meetsBrief = reviewer.match(/^1\. \*\*Meets the brief\.\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(
    meetsBrief,
    /\.impeccable\/config\.json[\s\S]*UI files[\s\S]*Design review:[\s\S]*Design review not run:[\s\S]*finding/i,
    'reviewer-brief.md Meets the brief must flag missing design review line only for UI changes in repos with .impeccable/config.json',
  );

  const review = read('skills/do-review/SKILL.md');
  assert.match(review, /Design review:[\s\S]*Design review not run:/, 'do-review SKILL.md must pass the design-review line in the reviewer brief');
  assert.match(review, /#8-verify-and-push|step 8/, 'do-review SKILL.md must point at updated do-implement verify-and-push step');
  assert.match(review, /#9-open-the-draft-pr/, 'do-review SKILL.md must point at updated do-implement open-the-draft-pr step');
  const reviewStep5 = review.match(/^5\. \*\*Verify and push\*\*[^\n]+/m)?.[0] ?? '';
  assert.doesNotMatch(reviewStep5, /\ban(?: accepted)? Evidence finding\b/i, 'do-review step 5 must scope screenshot refreshes to screenshot Evidence findings, not generic Evidence findings');
  assert.match(reviewStep5, /accepted a screenshot Evidence finding[\s\S]*accepted screenshot Evidence finding/i, 'do-review step 5 must narrow both screenshot refresh triggers to screenshot Evidence findings');
  assert.match(reviewStep5, /Design review:[\s\S]*Design review not run:[\s\S]*current pushed head[\s\S]*without refreshing screenshots or repeating a completed critique/i, 'do-review step 5 must allow fixing a missing design-review line on the same head without refreshing screenshots or repeating a completed critique');

  const readme = read('README.md');
  assert.match(readme, /`do-implement`[\s\S]*one design review on UI changes/i, 'README.md must describe do-implement running one design review on UI changes');

  const publicPage = read('docs/public-page/README.md');
  const howChecked = publicPage.match(/^## How the work gets checked\n([\s\S]*?)\n## /m)?.[1] ?? '';
  assert.match(howChecked, /reviews its own screens with Impeccable[\s\S]*fixes what it finds[\s\S]*before opening the pull request/i, 'public page must describe the agent reviewing its own screens with Impeccable under How the work gets checked');
});

test('Rate merge risk rates the diff, and keeps rebuildable test data apart from deployed data', () => {
  const rubric = read('skills/do-implement/pr-template.md').match(/^## Rate merge risk\n([\s\S]*?)\n## /m)?.[1] ?? '';
  const undo = rubric.match(/^- \*\*Undo:\*\*[^\n]+/m)?.[0] ?? '';
  assert.doesNotMatch(undo, /test and seed data count the same as live data/i, 'Undo must not treat every test row as live data');
  assert.match(undo, /data a command rebuilds from the repo is `Two-way door`[^.]*local or CI test database/i, 'Undo must rate rebuildable data as a two-way door');
  assert.match(undo, /seed or demo data in a deployed environment counts the same as live data, even when a command can reload it: [^.]*rewrites or deletes it is `One-way door`, and a step that only adds stays `Two-way door`/i, 'Undo must rate deployed seed data like live data');

  const steps = rubric.match(/^\*\*Rate from the diff, not the ticket\.\*\*[^\n]*\n\n((?:\d\. [^\n]+\n)+)/m)?.[1] ?? '';
  assert.deepEqual([...steps.matchAll(/^\d\. \*\*([^*]+):\*\*/gm)].map((m) => m[1]), ['Undo', 'Blast radius', 'Relearning']);
  assert.match(steps, /leave out what the \*\*Undo\*\* rule calls rebuildable, but keep deployed seed or demo data/i, 'step 1 must leave out rebuildable data and keep deployed data');
  assert.match(steps, /anything people already use that is moved, renamed/i, 'step 3 must not rate new things beside old ones');

  const glossary = read('GLOSSARY.md').match(/^\*\*Undo\*\*:\n([^\n]+)/m)?.[1] ?? '';
  assert.match(glossary, /data a command rebuilds from the repo doesn't count/i, 'GLOSSARY.md Undo must leave out rebuildable data');
  assert.match(glossary, /except seed or demo data in a deployed environment/i, 'GLOSSARY.md Undo must count deployed seed data');
});

test('Comment shape and the six workflow skills put the first action first and cut non-action lines', () => {
  const commentShape = (text: string) => text.match(/^## Comment shape\n([\s\S]*?)\n## /m)?.[1] ?? '';
  const trackerShape = commentShape(read('docs/issue-tracker.md'));
  const templateShape = commentShape(read('skills/do-repo-setup/tracker-template.md'));
  assert.ok(trackerShape, 'docs/issue-tracker.md must have a ## Comment shape section');
  assert.ok(templateShape, 'tracker-template.md must have a ## Comment shape section');
  const key = read('docs/issue-tracker.md').match(/\*\*Key:\*\* `([A-Z]+)`/)![1];
  assert.equal(
    templateShape.replaceAll('{{KEY}}', key),
    trackerShape,
    'tracker-template.md ## Comment shape must match docs/issue-tracker.md once {{KEY}} is filled',
  );

  const orderLine = trackerShape.match(/^- \*\*Order:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(orderLine, 'Comment shape must keep an **Order:** bullet');
  assert.doesNotMatch(orderLine, /what was done|then checks/i, 'Comment shape Order must not ask for what was done or checks');

  const actionFirst = templateShape.match(/^- \*\*Action first:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(actionFirst, 'Comment shape must define **Action first:**');
  assert.match(actionFirst, /opens with the action/i, 'Action first must open bullets/sentences with the reader action');
  assert.match(actionFirst, /order the reader does them/i, 'Action first must order steps in do-order');
  assert.match(actionFirst, /Dispatch now: \{\{KEY\}\}-2315 first, then \{\{KEY\}\}-2314\. No overlap\./, 'Action first must include the settled Dispatch now example');

  const relevance = trackerShape.match(/^- \*\*Relevance test:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(relevance, 'Comment shape must define **Relevance test:**');
  assert.match(relevance, /act differently|couldn't act/i, 'Relevance test must state the actionability bar');
  assert.match(relevance, /delete|deleted/i, 'Relevance test must delete failing lines');
  assert.match(relevance, /not moved|never move/i, 'Relevance test must not move failing lines to the detail comment');
  assert.match(relevance, /changed or was fixed/i, 'Relevance test must fail Changed/Fixed lists');
  assert.match(relevance, /gist of what was done/i, 'Relevance test must fail done-gists');
  assert.match(relevance, /passing checks/i, 'Relevance test must fail passing checks');
  assert.match(relevance, /reasons outside required dateline fields/i, 'Relevance test must exempt required dateline fields from failing as reasons');
  assert.match(relevance, /Follow-ups: none/i, 'Relevance test must fail empty sections');
  assert.match(relevance, /later session/i, 'Relevance test must fail later-session items');
  assert.match(relevance, /verdict[\s\S]*\*\*Needs you\*\*[\s\S]*next action[\s\S]*risk[\s\S]*failed, skipped or still-running check[\s\S]*follow-up/i, 'Relevance test must name what always passes');

  const presentState = trackerShape.match(/^- \*\*Present state:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(presentState, 'Comment shape must define **Present state:**');
  assert.match(presentState, /behaves now/i, 'Present state must describe current behavior');
  assert.match(presentState, /never[\s\S]*before-and-after/i, 'Present state must forbid before-and-after comparisons');

  const links = trackerShape.match(/^- \*\*Links:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(links, 'Comment shape must define **Links:**');
  assert.match(links, /only what the reader would open next/i, 'Links must limit the list to what the reader opens next');
  assert.match(links, /order of the actions/i, 'Links must follow action order');
  assert.match(links, /at most one context link/i, 'Links must allow at most one context link');
  assert.match(links, /only mentioned gets no link/i, 'Links must exclude merely mentioned issues');

  // do-refine wrap-up
  const refineWrapUp = read('skills/do-refine/SKILL.md').match(/^### Wrap up\n([\s\S]*)$/m)?.[1] ?? '';
  assert.doesNotMatch(refineWrapUp, /short gist of what the session finished/i, 'do-refine wrap-up must not include a done-gist');
  assert.doesNotMatch(refineWrapUp, /\*\*Changed:\*\*/, 'do-refine wrap-up must drop **Changed:**');
  assert.doesNotMatch(refineWrapUp, /every ticket named/i, 'do-refine wrap-up links must not list every ticket named');
  const refineDispatch = refineWrapUp.match(/^\s*- \*\*Dispatch now:\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(refineDispatch, /first issue to delegate/i, 'do-refine Dispatch now must open with the first issue to delegate');
  assert.doesNotMatch(refineDispatch, /say which to delegate first/i, 'do-refine Dispatch now must not bury which to delegate first at the end');
  assert.match(refineWrapUp, /act on next[\s\S]*at most one context link/i, 'do-refine wrap-up links must follow act-on + at most one context link');

  // do-triage wrap-up and step 6
  const triage = read('skills/do-triage/SKILL.md');
  const triageWrapUp = triage.match(/^## 5\. Wrap up\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  assert.doesNotMatch(triageWrapUp, /\*\*Routed:\*\*/, 'do-triage wrap-up must drop **Routed:**');
  assert.doesNotMatch(triageWrapUp, /every resulting issue/i, 'do-triage wrap-up links must not list every resulting issue');
  const triageDispatch = triageWrapUp.match(/^\s*- \*\*Dispatch now:\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(triageDispatch, /first issue to delegate/i, 'do-triage Dispatch now must open with the first issue to delegate');
  assert.doesNotMatch(triageDispatch, /say which to delegate first/i, 'do-triage Dispatch now must not bury which to delegate first at the end');
  assert.match(triageWrapUp, /open next[\s\S]*at most one context link/i, 'do-triage wrap-up links must follow act-on + at most one context link');

  // do-closeout completion comment, verdict, and suggested next ticket
  const closeout = read('skills/do-closeout/SKILL.md');
  const closeoutTracker = closeout.match(/^## 2\. Tracker closeout\n([\s\S]*?)\n## 3\./m)?.[1] ?? '';
  assert.doesNotMatch(closeoutTracker, /dateline per \*\*Comment shape\*\*: what landed/i, 'do-closeout completion comment must not ask for what landed');
  assert.match(closeoutTracker, /4\. \*\*Completion comment\.\*\* Waits for \[the verdict\]\(#6-verdict\)/, 'do-closeout step 2 must defer the completion comment to step 6');
  const closeoutVerdict = closeout.match(/^## 6\. Verdict\n([\s\S]*)$/m)?.[1] ?? '';
  assert.doesNotMatch(closeoutVerdict, /\*\*Fixed:\*\*/, 'do-closeout verdict must drop **Fixed:**');
  assert.doesNotMatch(closeoutVerdict, /alongside the closed issue and PR/i, 'do-closeout next-ticket links must not include two context links');
  assert.match(closeoutVerdict, /act-on links[\s\S]*at most one context link/i, 'do-closeout verdict links must follow act-on + at most one context link');
  assert.match(
    closeoutVerdict,
    /\*\*Completion comment\.\*\* For a merged PR that wasn't \[partial\]\(#2-tracker-closeout\), post one completion comment[\s\S]*once the verdict is settled[\s\S]*same verdict and open items/i,
    'do-closeout step 6 must post the completion comment once the verdict is settled while preserving partial-landing and rerun rules',
  );

  // do-review short issue comment and session report (full report reference detail stays intact)
  const review = read('skills/do-review/SKILL.md');
  const reviewReport = review.match(/^## 5\. Report\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  assert.match(reviewReport, /\*\*Reference detail:\*\*/, 'do-review must keep its Reference detail full report');
  const reviewShort = reviewReport.slice(reviewReport.indexOf('3. **Short issue comment:**'));
  assert.doesNotMatch(reviewShort, /\*\*Fixed:\*\*/, 'do-review short report must drop **Fixed:**');
  assert.doesNotMatch(reviewShort, /<✅ or ❌> \*\*Checks:\*\*/, 'do-review short report must not require an unconditional Checks line');
  assert.match(reviewShort, /only when a check failed, was skipped, or is still running\./i, 'do-review short comment must limit Checks strictly to failed, skipped, or running checks');
  const reviewSessionTemplate = reviewShort.match(/```markdown\n([\s\S]*?)```/)?.[1] ?? '';
  const reviewTemplateChecks = reviewSessionTemplate.match(/^❌ \*\*Checks:\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(reviewTemplateChecks, 'do-review session template must keep the conditional Checks line');
  assert.match(reviewTemplateChecks, /failed, skipped or still-running check; omit when checks pass/i, 'do-review session template Checks line must cover only failed, skipped, or running checks');
  assert.doesNotMatch(reviewTemplateChecks, /mergeable/i, 'do-review session template Checks line must not include mergeability state');
  assert.match(reviewShort, /act-on links in action order[\s\S]*at most one context link/i, 'do-review short report links must follow act-on + at most one context link');

  // do-implement PR opened comment and Final check report
  const implement = read('skills/do-implement/SKILL.md');
  const hostedChecks = read('skills/do-implement/hosted-checks.md');
  const prOpenedLine = implement.match(/^- Post the \*\*PR opened\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(prOpenedLine, /no done-gist or passing checks/i, 'do-implement PR opened comment must omit done-gist and passing checks');
  const finalReport = hostedChecks.match(/^6\. \*\*Report per Comment shape\.\*\*[^\n]+/m)?.[0] ?? '';
  assert.doesNotMatch(finalReport, /then what was built/i, 'do-implement final check report must omit what was built');
  assert.doesNotMatch(finalReport, /`✅ \*\*Checks:\*\*`/, 'do-implement final check report must not require a passing Checks line');
  assert.match(finalReport, /only when a check failed, was skipped, or is still running\./i, 'do-implement final check report must limit Checks strictly to failed, skipped, or running checks');
  assert.match(finalReport, /act-on links in action order[\s\S]*at most one context link/i, 'do-implement final check links must follow act-on + at most one context link');

  // do-post-its report
  const postItsReport = read('skills/do-post-its/SKILL.md').match(/^### 6\. Report\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  assert.doesNotMatch(postItsReport, /\*\*By source note:\*\*/, 'do-post-its report must drop By source note list');
  assert.doesNotMatch(postItsReport, /every new or updated issue/i, 'do-post-its report links must not list every filed issue');
  assert.match(postItsReport, /open next[\s\S]*at most one context link/i, 'do-post-its report links must follow act-on + at most one context link');
});

test('do-review, issue-format, and GLOSSARY agree on the Orca Needs you unread alert and ask-last question card', () => {
  const review = read('skills/do-review/SKILL.md');
  const report = review.match(/^## 5\. Report\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  assert.ok(report, 'do-review must have a ## 5. Report section before ## Boundaries');

  // Alert: unread dot set in the same step as the 👍/👎 mark in Orca when nobody is in the session and items remain under Needs you.
  const markIdx = report.search(/\*\*In Orca\*\*, once the reports are posted, replace the 🔍 mark/);
  assert.ok(markIdx >= 0, 'do-review Report must have the Orca 👍/👎 mark step');
  const sessionReportIdx = report.indexOf('```markdown', markIdx);
  assert.ok(sessionReportIdx > markIdx, 'do-review Report must have the short session report after the Orca mark step');
  const markSection = report.slice(markIdx, sessionReportIdx);

  assert.match(markSection, /orca worktree set --worktree current[^\n]*--unread/, 'do-review Orca mark step must set --unread');
  assert.match(markSection, /items remain under \*\*Needs you\*\*/i, 'do-review Orca mark step must scope --unread to remaining Needs you items');
  assert.match(markSection, /nothing under \*\*Needs you\*\*[\s\S]*no dot/i, 'do-review Orca mark step must set no dot when nothing is under Needs you');
  assert.match(markSection, /ignore a failure/i, 'do-review Orca mark step must ignore a failure');

  // Ask-last order: the question step comes after the PR/issue reports, the review status, the 👍/👎 mark, and the short session report.
  const prCommentIdx = report.indexOf('1. **PR comment:**');
  const reviewStatusIdx = report.indexOf("the last round's result", prCommentIdx);
  const shortIssueIdx = report.indexOf('3. **Short issue comment:**');
  const sessionReportEnd = report.indexOf('```', sessionReportIdx + 3);
  assert.ok(sessionReportEnd > sessionReportIdx, 'do-review Report must close the short session report block');
  const askIdx = report.search(/AskUserQuestion|question tool/);
  assert.ok(prCommentIdx >= 0, 'do-review Report must list PR comment step');
  assert.ok(reviewStatusIdx > prCommentIdx, 'do-review Report must post review status with PR comment');
  assert.ok(shortIssueIdx > reviewStatusIdx, 'do-review Report must list short issue comment after PR comment');
  assert.ok(markIdx > shortIssueIdx, 'do-review Orca mark step must follow the PR and issue reports');
  assert.ok(askIdx > sessionReportEnd, 'do-review question step must come after the reports, review status, 👍/👎 mark, and short session report');

  const askSection = report.slice(sessionReportEnd + 3);
  assert.match(askSection, /ORCA_\*/, 'do-review ask step must scope to Orca (ORCA_* env var)');
  assert.match(report, /outside Orca/i, 'do-review must preserve existing behavior outside Orca');
  assert.match(askSection, /AskUserQuestion/, 'do-review ask step must name AskUserQuestion');
  assert.match(askSection, /recommended[\s\S]*first/i, 'do-review ask step must put the recommended option first');
  assert.match(askSection, /"Other"/, 'do-review ask step must rely on the tool\'s own Other option');
  assert.match(askSection, /without lettered options[\s\S]*alert only/i, 'do-review ask step must give alert-only for items without lettered options');
  assert.match(askSection, /no question tool[\s\S]*ends/i, 'do-review ask step must alert and end when the agent has no question tool');
  assert.match(askSection, /never wait before posting/i, 'do-review must state the never-wait rule');
  assert.match(askSection, /dismissed or never answered/i, 'do-review must say a dismissed or unanswered card leaves the review as posted');
  assert.match(askSection, /verify-and-push[\s\S]*three-round cap/i, 'do-review act-on-answer must follow verify-and-push and the three-round cap');
  assert.match(askSection, /no fourth review/i, 'do-review act-on-answer must keep the three-review limit with no fourth review');
  assert.match(askSection, /follow-up comment[\s\S]*issue[\s\S]*PR/i, 'do-review act-on-answer must post a short follow-up comment on the issue and PR');
  assert.match(askSection, /always post the final `review` commit status on a new re-reviewed commit[\s\S]*even if the pass\/fail result did not change/i, 'do-review act-on-answer must always finalize a new re-reviewed commit even when pass/fail is unchanged');
  assert.match(askSection, /when no new round ran, recompute the last reviewed commit's `review` status[\s\S]*link the PR follow-up comment[\s\S]*leave any unreviewed head past it unmarked/i, 'do-review act-on-answer must recompute last reviewed status on no-new-round answers and leave unreviewed heads unmarked');
  assert.match(askSection, /`review`[\s\S]*👍\/👎/i, 'do-review act-on-answer must update the review status and 👍/👎 mark if the verdict changed');
  assert.match(askSection, /orca worktree set --worktree current[^\n]*--read/, 'do-review act-on-answer must clear the unread dot with --read when nothing is left');

  const loopSection = review.match(/^## 4\. The loop\n([\s\S]*?)\n## 5\. Report$/m)?.[1] ?? '';
  assert.match(loopSection, /After round 3[\s\S]*explicitly directs when settling \*\*Needs you\*\* items[\s\S]*no fourth review/i, 'do-review loop must permit maintainer-directed Needs you fixes after round 3 without a fourth review');
  assert.match(markSection, /end the session unless \*\*Ask last\*\* applies below/i, 'do-review session report intro must continue to Ask last when applicable');

  // Docs: issue-format.md and GLOSSARY.md describe the question card and held launch while keeping the Runner prompt line.
  const issueFormat = read('docs/issue-format.md');
  assert.match(issueFormat, /Delegated run: nobody is watching this session\./, 'docs/issue-format.md must keep the Runner delegated prompt line');
  assert.match(issueFormat, /question card/i, 'docs/issue-format.md must mention ending on a question card in Orca');
  assert.match(issueFormat, /holds Hopper's next launch/i, 'docs/issue-format.md must note an open card holds Hopper\'s next launch');

  const glossary = read('GLOSSARY.md');
  const delegatedEntry = glossary.match(/^\*\*Delegated run\*\*:\n([\s\S]*?)\n_Avoid_:/m)?.[1] ?? '';
  assert.ok(delegatedEntry, 'GLOSSARY.md must have a Delegated run entry');
  assert.match(delegatedEntry, /question card/i, 'GLOSSARY.md Delegated run must mention ending on a question card in Orca');
  assert.match(delegatedEntry, /holds Hopper's next launch/i, 'GLOSSARY.md Delegated run must note an open card holds Hopper\'s next launch');
});

test('do-factory-fridays skill, tracker doc, README, and public page agree on the Factory Fridays contract', () => {
  const skill = read('skills/do-factory-fridays/SKILL.md');
  const meta = frontmatter(skill);
  assert.equal(meta.name, 'do-factory-fridays');
  assert.match(skill, /^disable-model-invocation:\s*true$/m, 'do-factory-fridays must disable model invocation');
  assert.match(skill, /2026-12-30/, 'do-factory-fridays must state the 2026-12-30 first window start');
  assert.match(skill, /Factory Fridays: <start> to <end>/, 'do-factory-fridays must name the report document title pattern');
  assert.match(skill, /\*\*Factory Fridays\*\*/, 'do-factory-fridays must read the reports initiative from the tracker doc');
  for (const inputFile of ['transcripts.md', 'actions-bill.md', 'actions-split.md', 'linear-friction.md']) {
    assert.ok(files.includes(`skills/do-factory-fridays/${inputFile}`), `skills/do-factory-fridays/${inputFile} must exist`);
    assert.ok(skill.includes(`(${inputFile})`), `do-factory-fridays SKILL.md must link ${inputFile}`);
  }
  assert.match(skill, /Write the report \*\*before\*\* asking/i, 'do-factory-fridays must write the report before asking');
  assert.match(skill, /File nothing unticked/i, 'do-factory-fridays must file only ticked findings');
  assert.match(skill, /Missing inputs never stop the run/i, 'do-factory-fridays must carry on when an input is missing');
  assert.doesNotMatch(skill, /through today/i, 'do-factory-fridays must not run the window through an incomplete current day');
  assert.match(skill, /last complete UTC day/i, 'do-factory-fridays must end the window on the last complete UTC day');
  assert.match(skill, /all four inputs/i, 'do-factory-fridays must apply the inclusive UTC window across all four inputs');
  assert.match(skill, /`<start>`[\s\S]*after `<end>`[\s\S]*stop before collecting/i, 'do-factory-fridays must stop before collecting or publishing when no full UTC day remains');
  assert.match(skill, /API-equivalent estimates?[\s\S]*actual billing|not actual billing|not money paid/i, 'do-factory-fridays SKILL.md must distinguish API-equivalent estimates from actual billing in the report');
  assert.match(skill, /unused[\s\S]*capacity|remaining[\s\S]*allowance/i, 'do-factory-fridays SKILL.md must weigh remaining plan allowance or unused capacity before recommending a model switch');
  assert.match(skill, /weekly reset/i, 'do-factory-fridays SKILL.md must weigh weekly reset timing before recommending a model switch');
  assert.match(skill, /unknown[\s\S]*saved/i, 'do-factory-fridays SKILL.md must state when allowance or reset timing is unknown instead of assuming savings');

  const transcriptsDoc = read('skills/do-factory-fridays/transcripts.md');
  assert.doesNotMatch(transcriptsDoc, /mktemp[^\n]+\)\.json/, 'transcripts.md must use exact mktemp path without appending .json');
  assert.match(transcriptsDoc, /trap 'rm -f "\$DATA"' EXIT/, 'transcripts.md must arrange EXIT cleanup for the temp extraction file');
  assert.match(transcriptsDoc, /UTC/i, 'transcripts.md must specify UTC days for the window');
  assert.match(transcriptsDoc, /API-equivalent estimates?[\s\S]*actual billing|not actual billing|not money paid/i, 'transcripts.md must distinguish API-equivalent estimates from actual billing');
  assert.match(transcriptsDoc, /unused[\s\S]*capacity|remaining[\s\S]*allowance/i, 'transcripts.md must weigh remaining plan allowance or unused capacity before recommending a switch');
  assert.match(transcriptsDoc, /weekly reset/i, 'transcripts.md must weigh weekly reset timing before recommending a switch');
  assert.match(transcriptsDoc, /unknown[\s\S]*saved/i, 'transcripts.md must state when allowance or reset timing is unknown instead of assuming savings');

  const linearDoc = read('skills/do-factory-fridays/linear-friction.md');
  assert.match(linearDoc, /"\$on"\s*:\s*"<start>"/, 'linear-friction.md must use $on for a one-day window');
  assert.match(linearDoc, /"\$within"\s*:\s*\["<start>",\s*"<day-after-end>"\]/, 'linear-friction.md must pass <day-after-end> to half-open $within so <end> is included');
  assert.match(linearDoc, /half-open/i, 'linear-friction.md must explain that Linear $within is half-open (upper bound excluded)');
  assert.match(linearDoc, /comment's `createdAt` falls within `<start>` through `<end>`/i, 'linear-friction.md must restrict comment signals by createdAt within the window');
  assert.match(linearDoc, /transition's `startedAt` falls within `<start>` through `<end>`/i, 'linear-friction.md must restrict state-transition signals by startedAt within the window');
  assert.match(linearDoc, /earlier `stateHistory` entries[\s\S]*classify/i, 'linear-friction.md must keep earlier stateHistory entries only for classifying in-window transitions');
  const grepPatternLiteral = linearDoc.match(/"pattern"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
  assert.ok(grepPatternLiteral, 'linear-friction.md must declare a valid JSON grep pattern in the ListIssues query');
  const grepPattern = JSON.parse(grepPatternLiteral) as string;
  const grepRe = new RegExp(grepPattern, 'i');
  assert.match('👉 Merge PR #358', grepRe, 'linear-friction.md grep pattern must match 👉 Merge without a colon');
  assert.match('👉 Merge: PR #358', grepRe, 'linear-friction.md grep pattern must match 👉 Merge with a colon');
  assert.match('👉 Merge', grepRe, 'linear-friction.md grep pattern must match 👉 Merge at end of line');
  assert.doesNotMatch('👉 Merged PR #358', grepRe, 'linear-friction.md grep pattern must not match 👉 Merged');
  assert.doesNotMatch('👉 Mergeable', grepRe, 'linear-friction.md grep pattern must not match 👉 Mergeable');
  assert.match(linearDoc, /with or without (?:a |the )?colon/i, 'linear-friction.md must document matching merge prompts with or without a colon');
  assert.match(linearDoc, /followed by a colon, whitespace, or end of line/i, 'linear-friction.md Signal 7 must require a delimiter after 👉 Merge');
  assert.match(linearDoc, /Coverage limit[\s\S]*updatedAt[\s\S]*after `<end>`/i, 'linear-friction.md must document the updatedAt coverage limit for issues edited after <end>');

  const tracker = read('docs/issue-tracker.md');
  const trackerRef = read('docs/tracker-reference.md');
  assert.match(tracker, /^## Factory Fridays\n[\s\S]*tracker-reference\.md#factory-fridays/m, 'docs/issue-tracker.md must link Factory Fridays in tracker-reference.md');
  assert.match(trackerRef, /^## Factory Fridays\n[\s\S]*\*\*Reports initiative:\*\*/m, 'docs/tracker-reference.md must declare the Factory Fridays reports initiative');

  const readme = read('README.md');
  assert.match(readme, /^\|\s*`do-factory-fridays`\s*\|/m, 'README.md Skills table must include do-factory-fridays');
  assert.match(readme, /`do-factory-fridays` runs/m, 'README.md must note where do-factory-fridays runs');

  const publicPage = read('docs/public-page/README.md');
  assert.match(publicPage, /do-factory-fridays/, 'docs/public-page/README.md must name do-factory-fridays');
});

test('do-implement, do-closeout, issue-format, and GLOSSARY agree on the Orca Needs you unread alert and ask-last question card', () => {
  const assertCommonAskLast = (skillName: string, askSection: string) => {
    assert.match(askSection, /ORCA_\*/, `${skillName} Ask last must scope to Orca (ORCA_* env var)`);
    assert.match(askSection, /never wait before posting/i, `${skillName} Ask last must state the never-wait rule`);
    assert.match(askSection, /dismissed or never answered/i, `${skillName} Ask last must leave posted state intact when dismissed or unanswered`);
    assert.match(askSection, /AskUserQuestion/, `${skillName} Ask last must name AskUserQuestion`);
    assert.match(askSection, /one question per item/i, `${skillName} Ask last must ask one question per numbered item`);
    assert.match(askSection, /recommended[\s\S]*first/i, `${skillName} Ask last must put the recommended option first`);
    assert.match(askSection, /"Other"/, `${skillName} Ask last must rely on the tool's own Other option`);
    assert.match(askSection, /without lettered options[\s\S]*alert only/i, `${skillName} Ask last must give alert-only for items without lettered options`);
    assert.match(askSection, /no question tool[\s\S]*ends/i, `${skillName} Ask last must alert and end when the agent has no question tool`);
    assert.match(askSection, /outside Orca/i, `${skillName} Ask last must skip outside Orca`);
    assert.match(askSection, /orca worktree set --worktree current[^\n]*--read/, `${skillName} act-on-answer must clear the unread dot with --read when nothing is left`);
  };

  // do-implement: default calls stay during the run; blocked stops get unread only (no card); Final check alerts and asks last.
  const implement = read('skills/do-implement/SKILL.md');
  const implDelegated = implement.match(/^## Delegated runs\n([\s\S]*?)\n## 1\./m)?.[1] ?? '';
  assert.ok(implDelegated, 'do-implement must have a ## Delegated runs section');
  assert.match(implDelegated, /Never stop during the run to ask/i, 'do-implement must still forbid asking during a delegated run');
  assert.match(implDelegated, /blocked stop[\s\S]*unread dot only[\s\S]*never a question card/i, 'do-implement blocked stops must get the unread dot only and never a question card');
  assert.match(implDelegated, /orca worktree set --worktree current[^\n]*--unread/, 'do-implement Orca mark on stops must set --unread in delegated runs');

  const finalCheck = read('skills/do-implement/hosted-checks.md').match(/^## Final check\n([\s\S]*)$/m)?.[1] ?? '';
  assert.ok(finalCheck, 'hosted-checks.md must have ## Final check');
  const item6Idx = finalCheck.indexOf('6. **Report per Comment shape.**');
  const watcherIdx = finalCheck.search(/end any checks watcher or other background command/i);
  const implAskIdx = finalCheck.search(/^\*\*Ask last \(delegated runs in Orca\):\*\*/m);
  assert.ok(item6Idx >= 0 && watcherIdx > item6Idx, 'do-implement Final check item 6 must end watchers before reporting');
  assert.ok(implAskIdx > watcherIdx, 'do-implement Ask last must come after item 6 and ending background commands');

  const item6Text = finalCheck.slice(item6Idx, implAskIdx);
  assert.match(item6Text, /orca worktree set --worktree current[^\n]*--unread/, 'do-implement Final check report must set --unread when Needs you items remain');
  assert.match(item6Text, /nothing under \*\*Needs you\*\*[\s\S]*no dot/i, 'do-implement Final check report must set no dot when nothing is under Needs you');
  assert.match(item6Text, /ignoring failure|ignore a failure/i, 'do-implement Final check unread alert must ignore failure');
  assert.match(item6Text, /outside Orca/i, 'do-implement Final check must preserve behavior outside Orca');
  assert.match(
    item6Text,
    /stop verdict[\s\S]*❌ \*\*Blocked\.\*\*[\s\S]*⚠️ \*\*Not confirmed mergeable\.\*\*[\s\S]*without opening a question card[\s\S]*end after the report/i,
    'do-implement Final check item 6 must end Blocked and Not confirmed mergeable stop verdicts before Ask last',
  );
  assert.match(item6Text, /non-stop report[\s\S]*continue to \*\*Ask last\*\* below/i, 'do-implement Final check item 6 must hand off only non-stop reports to Ask last for delegated runs in Orca');

  const implAsk = finalCheck.slice(implAskIdx);
  assertCommonAskLast('do-implement', implAsk);
  assert.match(
    implAsk,
    /non-stop closing report[\s\S]*never a `❌ \*\*Blocked\.\*\*` or `⚠️ \*\*Not confirmed mergeable\.\*\*` stop/i,
    'do-implement Ask last must exclude Blocked and Not confirmed mergeable stops',
  );
  assert.match(implAsk, /verify-and-push[\s\S]*final-check|#8-verify-and-push[\s\S]*#final-check/i, 'do-implement act-on-answer must follow verify-and-push and final-check rules');
  assert.match(implAsk, /PR body's \*\*Needs you\*\*/i, 'do-implement act-on-answer must update the PR body Needs you section');
  assert.match(implAsk, /follow-up[\s\S]*issue[\s\S]*\*\*Comment shape\*\*/i, 'do-implement act-on-answer must post a short follow-up on the issue per Comment shape');

  // do-closeout: no questions before closing report; Verdict alerts with --unread and asks last after completion comment and Orca mark.
  const closeout = read('skills/do-closeout/SKILL.md');
  const closeoutDelegated = closeout.match(/^## Delegated runs\n([\s\S]*?)\n## 1\./m)?.[1] ?? '';
  assert.ok(closeoutDelegated, 'do-closeout must have a ## Delegated runs section');
  assert.match(closeoutDelegated, /Never ask before the closing report/i, 'do-closeout must still forbid questions before the closing report in a delegated run');

  const closeoutChange = closeout.match(/^## What you may change\n([\s\S]*?)\n## 6\. Verdict$/m)?.[1] ?? '';
  assert.ok(closeoutChange, 'do-closeout must have ## What you may change before ## 6. Verdict');
  assert.match(closeoutChange, /nobody is asked before the closing report/i, 'do-closeout What you may change must forbid asking before the closing report in delegated runs');
  assert.match(closeoutChange, /read\/unread/i, 'do-closeout Never rule must allow Orca read/unread updates');

  const verdict = closeout.match(/^## 6\. Verdict\n([\s\S]*?)\n## 7\. Suggested next ticket$/m)?.[1] ?? '';
  assert.ok(verdict, 'do-closeout must have ## 6. Verdict before ## 7. Suggested next ticket');
  const statusIdx = verdict.indexOf('**Status.**');
  const commentIdx = verdict.indexOf('**Completion comment.**');
  const markIdx = verdict.indexOf('**Orca mark.**');
  const closeoutAskIdx = verdict.search(/^\*\*Ask last \(delegated runs in Orca\):\*\*/m);
  assert.ok(statusIdx >= 0 && commentIdx > statusIdx && markIdx > commentIdx, 'do-closeout Verdict must order Status, Completion comment, then Orca mark');
  assert.ok(closeoutAskIdx > markIdx, 'do-closeout Ask last must come after Status, Completion comment, and Orca mark');
  assert.match(verdict.slice(0, statusIdx), /continue to \*\*Ask last\*\* below/i, 'do-closeout Verdict intro must hand off to Ask last for delegated runs in Orca');

  const closeoutMark = verdict.slice(markIdx, closeoutAskIdx);
  assert.match(closeoutMark, /orca worktree set --worktree current[^\n]*--unread/, 'do-closeout Orca mark step must set --unread when Needs you items remain');
  assert.match(closeoutMark, /nothing under \*\*Needs you\*\*[\s\S]*no dot/i, 'do-closeout Orca mark step must set no dot when nothing is under Needs you');
  assert.match(closeoutMark, /ignore a failure|ignoring failure/i, 'do-closeout unread alert must ignore failure');

  const closeoutAsk = verdict.slice(closeoutAskIdx);
  assertCommonAskLast('do-closeout', closeoutAsk);
  assert.match(closeoutAsk, /approval \*\*Ask first\*\* requires/i, 'do-closeout act-on-answer must treat a yes as the approval Ask first requires');
  assert.match(closeoutAsk, /recheck the verdict/i, 'do-closeout act-on-answer must recheck the verdict');
  assert.match(closeoutAsk, /completion comment[\s\S]*✅/i, 'do-closeout act-on-answer must update the completion comment and ✅ mark if the verdict changed');

  // Docs: issue-format.md and GLOSSARY.md cover all three skills and state an open card at the end of an implement run holds the automatic review.
  const issueFormat = read('docs/issue-format.md');
  assert.match(issueFormat, /`do-implement`[\s\S]*`do-review`[\s\S]*`do-closeout`/, 'docs/issue-format.md must cover do-implement, do-review, and do-closeout');
  assert.match(issueFormat, /end of an implement run holds the automatic review/i, 'docs/issue-format.md must say an open card at the end of an implement run holds the automatic review');

  const glossary = read('GLOSSARY.md');
  const delegatedEntry = glossary.match(/^\*\*Delegated run\*\*:\n([\s\S]*?)\n_Avoid_:/m)?.[1] ?? '';
  assert.match(delegatedEntry, /`do-implement`[\s\S]*`do-review`[\s\S]*`do-closeout`/, 'GLOSSARY.md Delegated run must cover do-implement, do-review, and do-closeout');
  assert.match(delegatedEntry, /end of an implement run holds the automatic review/i, 'GLOSSARY.md Delegated run must say an open card at the end of an implement run holds the automatic review');
});

test('do-review SKILL.md and reviewer-brief.md keep screenshot findings non-blocking and scope merge staleness to touched PR files', () => {
  const review = read('skills/do-review/SKILL.md');
  const reviewer = read('skills/do-review/reviewer-brief.md');

  // reviewer-brief.md: screenshot findings never hold up happy, beside nits and merge-risk; Design review line unchanged.
  const findingsSection = reviewer.match(/^## Findings\n([\s\S]*?)\n## Re-reviews$/m)?.[1] ?? '';
  assert.ok(findingsSection, 'reviewer-brief.md must have a ## Findings section before ## Re-reviews');
  assert.match(
    findingsSection,
    /Nits,\s*merge-risk findings,\s*and missing or stale screenshot Evidence findings never hold up `happy`/i,
    'reviewer-brief.md Findings must place screenshot Evidence findings beside nits and merge-risk findings as never holding up happy',
  );
  assert.match(
    findingsSection,
    /still report them/i,
    'reviewer-brief.md Findings must tell the reviewer to still report screenshot Evidence findings',
  );
  assert.match(
    findingsSection,
    /Design review:[\s\S]*Design review not run:[\s\S]*still holds up `happy`/i,
    'reviewer-brief.md Findings must keep missing Design review lines holding up happy',
  );

  // reviewer-brief.md: Scope, A merged default branch, Meets the brief, and Re-reviews carry the merge-staleness rule.
  const scopeSection = reviewer.match(/^\*\*Scope:\*\*\s*[^\n]*\n([\s\S]*?)\n## Brief$/m)?.[1] ?? '';
  assert.ok(scopeSection, 'reviewer-brief.md must have a Scope section before ## Brief');
  assert.match(scopeSection, /touch no PR files[\s\S]*touch PR files/i, 'reviewer-brief.md Scope must carry the merge-overlap result beside the merged-default-branch note');

  const mergedSection = reviewer.match(/^## A merged default branch\n([\s\S]*?)\n## Five lenses$/m)?.[1] ?? '';
  assert.ok(mergedSection, 'reviewer-brief.md must have ## A merged default branch before ## Five lenses');
  assert.match(
    mergedSection,
    /merge of the default branch alone doesn't make Evidence stale[\s\S]*touch files the PR itself changes/i,
    'reviewer-brief.md A merged default branch must state merges alone do not make Evidence stale unless they touch PR files',
  );

  const meetsBrief = reviewer.match(/^1\. \*\*Meets the brief\.\*\*[^\n]+/m)?.[0] ?? '';
  assert.match(
    meetsBrief,
    /PR commit of its own that changes what a person sees[\s\S]*merge of the default branch whose merged-in changes touch files the PR itself changes/i,
    'reviewer-brief.md Meets the brief must keep PR commits making Evidence stale while narrowing merge staleness to touched PR files',
  );
  assert.match(
    meetsBrief,
    /merge of the default branch alone does not make Evidence stale/i,
    'reviewer-brief.md Meets the brief must state a merge of the default branch alone does not make Evidence stale',
  );

  const reReviews = reviewer.match(/^## Re-reviews\n([\s\S]*)$/m)?.[1] ?? '';
  assert.ok(reReviews, 'reviewer-brief.md must have a ## Re-reviews section');
  assert.doesNotMatch(reReviews, /when only Evidence changed/i, 'reviewer-brief.md Re-reviews must not imply re-reviews run when only Evidence changed');
  assert.match(reReviews, /without holding up `happy`/i, 'reviewer-brief.md Re-reviews must keep screenshot Evidence findings from holding up happy');

  // SKILL.md: step 2 mechanical merge-overlap test and brief handoff.
  const briefStep = review.match(/^## 2\. Brief the reviewer\n([\s\S]*?)\n## 3\. Start the reviewer$/m)?.[1] ?? '';
  assert.ok(briefStep, 'do-review SKILL.md must have ## 2. Brief the reviewer');
  assert.match(briefStep, /git rev-list --first-parent --merges <evidence>\.\.HEAD/, 'do-review step 2 must inspect merges after <evidence>');
  assert.match(briefStep, /git diff --name-only "\$m\^1" "\$m"/, 'do-review step 2 must inspect each merge commit diff via $m^1 $m');
  assert.match(briefStep, /git diff --name-only "\$m\^2\.\.\.\$m\^1"/, 'do-review step 2 must include pre-merge PR files via $m^2...$m^1');
  assert.match(briefStep, /git diff --name-only origin\/<default>\.\.\.HEAD/, 'do-review step 2 must compare against the PR changed files');
  assert.match(briefStep, /merge-overlap test result/i, 'do-review step 2 must pass the merge-overlap test result in the brief');

  // SKILL.md: step 4 loop checks read-only before terminal refreshes, restates malformed screenshot-only not-happy verdicts within the same round, stops on screenshot-only findings, resolves on current head, never re-reviews or posts pending on unchanged head for screenshots, and lists unrefreshable screenshots under Needs you.
  const loopSection = review.match(/^## 4\. The loop\n([\s\S]*?)\n## 5\. Report$/m)?.[1] ?? '';
  assert.ok(loopSection, 'do-review SKILL.md must have ## 4. The loop');
  assert.match(
    loopSection,
    /loop stops when the reviewer's verdict is `happy`, when a round's only open findings are missing or stale screenshot Evidence findings, or after round 3's verdict/i,
    'do-review loop must stop when only missing or stale screenshot Evidence findings remain open',
  );
  const readOnlyPos = loopSection.indexOf('git status --porcelain');
  const terminalRefreshPos = loopSection.indexOf('resolve it on the current pushed head');
  assert.ok(readOnlyPos >= 0 && terminalRefreshPos >= 0 && readOnlyPos < terminalRefreshPos, 'do-review loop must run the read-only check before any terminal screenshot refresh');
  assert.match(
    loopSection,
    /without capturing or uploading screenshots[\s\S]*\*\*Needs you\*\*/i,
    'do-review loop must route a read-only violation to Needs you without capturing or uploading screenshots',
  );
  assert.match(
    loopSection,
    /returns `not happy` holding up `happy` only on missing or stale screenshot Evidence findings, treat it as a malformed verdict and ask the reviewer once within the same round to restate/i,
    'do-review loop must treat a screenshot-only not-happy verdict as malformed and ask once to restate within the same round',
  );
  assert.match(
    loopSection,
    /Do not run a re-review round or post `review` as `pending` on the unchanged head for it/i,
    'do-review loop must forbid re-review rounds and pending statuses on an unchanged head for screenshot refreshes',
  );
  assert.match(
    loopSection,
    /List each resolved screenshot finding in the report as fixed, naming the new Evidence comment/i,
    'do-review loop must record resolved screenshot findings as fixed naming the new Evidence comment',
  );
  assert.match(
    loopSection,
    /If you can't refresh the screenshots, list the finding under \*\*Needs you\*\*, so the `review` status is `failure`/i,
    'do-review loop must route unrefreshable screenshot findings to Needs you so review status is failure',
  );

  const step6 = loopSection.match(/^6\. \*\*Ask for a re-review\.\*\*[^\n]+/m)?.[0] ?? '';
  assert.ok(step6, 'do-review loop must have step 6');
  assert.doesNotMatch(step6, /same head when only Evidence changed/i, 'do-review step 6 must no longer ask for a re-review on the same head when only Evidence changed');
  assert.match(step6, /never on an unchanged head for a screenshot-only refresh/i, 'do-review step 6 must forbid unchanged-head re-reviews for screenshot-only refreshes');
  assert.match(step6, /merge-overlap test result/i, 'do-review step 6 must pass the merge-overlap test result on re-reviews');

  // SKILL.md: step 5 Report Findings template supports fixing via Evidence comment.
  const reportSection = review.match(/^## 5\. Report\n([\s\S]*?)\n## Boundaries$/m)?.[1] ?? '';
  assert.match(reportSection, /Fixed in Evidence comment <URL>/, 'do-review Report Findings template must include Fixed in Evidence comment <URL>');
});

test('do-review mechanical merge-overlap command detects only merges that touch PR files', () => {
  const review = read('skills/do-review/SKILL.md');
  const briefStep = review.match(/^## 2\. Brief the reviewer\n([\s\S]*?)\n## 3\. Start the reviewer$/m)?.[1] ?? '';
  const shBlocks = [...briefStep.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  const overlapScript = shBlocks.find((block) => block.includes('<evidence>') && block.includes('<default>'));
  assert.ok(overlapScript, 'do-review step 2 must contain a fenced sh merge-overlap command using <evidence> and <default>');

  const tmp = mkdtempSync(join(tmpdir(), 'merge-overlap-'));
  try {
    const bare = join(tmp, 'origin.git');
    const work = join(tmp, 'work');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitEnv,
      }).trim();
    const write = (rel: string, content: string) => {
      const full = join(work, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    run(tmp, 'init', '--bare', '--initial-branch=main', bare);
    run(tmp, 'clone', bare, work);
    write('ui/card.tsx', 'export const card = "v1";\n');
    write('ui/header.tsx', 'export const header = "v1";\n');
    write('other/file.ts', 'export const other = "v1";\n');
    run(work, 'add', '.');
    run(work, 'commit', '-m', 'Initial');
    run(work, 'push', '-u', 'origin', 'main');

    // PR branch edits ui/card.tsx and ui/header.tsx; Evidence is taken at this commit.
    run(work, 'checkout', '-b', 'pr-branch');
    write('ui/card.tsx', 'export const card = "pr-v1";\n');
    write('ui/header.tsx', 'export const header = "pr-v1";\n');
    run(work, 'add', 'ui/card.tsx', 'ui/header.tsx');
    run(work, 'commit', '-m', 'Update card and header UI');
    const evidenceSha = run(work, 'rev-parse', '--short', 'HEAD');

    const runOverlap = () => {
      const cmd = overlapScript.replaceAll('<evidence>', evidenceSha).replaceAll('<default>', 'main');
      const res = spawnSync('sh', ['-c', cmd], { cwd: work, encoding: 'utf8', env: gitEnv });
      assert.equal(res.status, 0, `overlap script failed: ${res.stderr}`);
      return res.stdout.trim();
    };

    // Main changes an unrelated file and is merged into the PR -> no overlap.
    run(work, 'checkout', 'main');
    write('other/file.ts', 'export const other = "v2";\n');
    run(work, 'add', 'other/file.ts');
    run(work, 'commit', '-m', 'Main unrelated 1');
    run(work, 'push', 'origin', 'main');

    run(work, 'checkout', 'pr-branch');
    run(work, 'merge', '--no-edit', 'origin/main');
    assert.equal(runOverlap(), '', 'merge touching only unrelated files must not flag overlap');

    // Second merge touches the same unrelated file, and main advances further without merging -> still no overlap.
    run(work, 'checkout', 'main');
    write('other/file.ts', 'export const other = "v3";\n');
    run(work, 'add', 'other/file.ts');
    run(work, 'commit', '-m', 'Main unrelated 2');
    run(work, 'push', 'origin', 'main');

    run(work, 'checkout', 'pr-branch');
    run(work, 'merge', '--no-edit', 'origin/main');

    run(work, 'checkout', 'main');
    write('other/third.ts', 'export const third = 1;\n');
    run(work, 'add', 'other/third.ts');
    run(work, 'commit', '-m', 'Main ahead of merge');
    run(work, 'push', 'origin', 'main');

    run(work, 'checkout', 'pr-branch');
    run(work, 'fetch', 'origin');
    assert.equal(runOverlap(), '', 'repeated merges of the same unrelated file and unmerged main commits must not flag overlap');

    // Main changes a file the PR itself changes (ui/card.tsx) and is merged into the PR -> flags ui/card.tsx.
    run(work, 'checkout', 'main');
    write('ui/card.tsx', 'export const card = "v1";\nexport const extra = true;\n');
    run(work, 'add', 'ui/card.tsx');
    run(work, 'commit', '-m', 'Main touches card');
    run(work, 'push', 'origin', 'main');

    run(work, 'checkout', 'pr-branch');
    const mergeAttempt = spawnSync('git', ['merge', '--no-edit', 'origin/main'], {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv,
    });
    if (mergeAttempt.status !== 0) {
      assert.ok(existsSync(join(work, '.git', 'MERGE_HEAD')), `expected merge conflict, got: ${mergeAttempt.stderr}`);
      // Resolve conflict by accepting main's version entirely, removing ui/card.tsx from origin/main...HEAD while ui/header.tsx stays changed.
      write('ui/card.tsx', 'export const card = "v1";\nexport const extra = true;\n');
      run(work, 'add', 'ui/card.tsx');
      run(work, 'commit', '-m', 'Merge main accepting main card');
    }
    assert.equal(run(work, 'diff', '--name-only', 'origin/main...HEAD'), 'ui/header.tsx', 'ui/card.tsx must be absent from origin/main...HEAD after accepting main');
    assert.equal(runOverlap(), 'ui/card.tsx', 'merge conflict resolved entirely to main must still report ui/card.tsx');

    // Also confirm a conflict keeping PR edits in a merged file is reported.
    run(work, 'checkout', 'main');
    write('ui/header.tsx', 'export const header = "main-v2";\n');
    run(work, 'add', 'ui/header.tsx');
    run(work, 'commit', '-m', 'Main touches header');
    run(work, 'push', 'origin', 'main');

    run(work, 'checkout', 'pr-branch');
    const headerMerge = spawnSync('git', ['merge', '--no-edit', 'origin/main'], {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv,
    });
    if (headerMerge.status !== 0) {
      assert.ok(existsSync(join(work, '.git', 'MERGE_HEAD')), `expected merge conflict, got: ${headerMerge.stderr}`);
      write('ui/header.tsx', 'export const header = "pr-v1-and-main-v2";\n');
      run(work, 'add', 'ui/header.tsx');
      run(work, 'commit', '-m', 'Merge main keeping header edits');
    }
    assert.equal(runOverlap(), 'ui/card.tsx\nui/header.tsx', 'subsequent merge touching another PR file must report both files');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('do-design-review states the remote rule, closes the loop through do-implement, offers five options, and re-critiques for the score only', () => {
  const skill = read('skills/do-design-review/SKILL.md');
  assert.match(skill, /^disable-model-invocation:\s*true$/m, 'do-design-review must disable model invocation');
  assert.match(read('skills/do-design-review/agents/openai.yaml'), /allow_implicit_invocation:\s*false/, 'do-design-review must forbid implicit invocation');
  assert.doesNotMatch(skill, /```mermaid/, 'do-design-review ships as prose, with no diagram');

  const section = (heading: string) => skill.match(new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=\\n## |$(?![\\s\\S]))`, 'm'))?.[1] ?? '';
  const remote = section('The remote rule');
  assert.match(remote, /only through a pushed Preview and an Evidence comment/i, 'the remote rule must say how the maintainer sees a change');
  assert.match(remote, /never ends? with unpushed edits or an offer to push/i, 'the remote rule must forbid unpushed edits and offers to push');
  assert.match(remote, /calling this skill is the authorization to push/i, 'the remote rule must say that calling the skill authorizes the push');
  assert.match(remote, /only a failed preflight or a held-back choice/i, 'the remote rule must name the only two things that stop a push');

  const batch = section('Each batch');
  const steps = [...batch.matchAll(/^### \d\. (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(steps, ['Critique', 'Sort the findings', 'Offer five options', 'Close the loop', 'Re-critique for the score', 'Report']);
  const step = (name: string) => batch.split(/^### \d\. /m).find((s) => s.startsWith(`${name}\n`))?.slice(name.length) ?? '';
  assert.match(step('Critique'), /re-critique, drop every detector finding whose rule is listed in `detector\.ignoreRules`[^.]*`\.impeccable\/config\.json`/i, 'both critiques must drop findings for rules the repo turned off, which the browser overlay still reports');
  assert.match(step('Offer five options'), /build five options locally/i, 'layout and look changes must get five built options');
  assert.match(step('Offer five options'), /put all five in the question/i, 'the question must show all five options');
  assert.match(step('Offer five options'), /the PR has no ticket/i, 'a PR with no ticket has no upload links, so its options are held back');
  assert.match(step('Offer five options'), /never push/i, 'the options must stay local');
  assert.match(step('Close the loop'), /\(\.\.\/do-implement\/SKILL\.md#8-verify-and-push\)/, 'Close the loop must link do-implement step 8');
  assert.match(step('Close the loop'), /\(\.\.\/do-implement\/SKILL\.md#9-open-the-draft-pr\)/, 'Close the loop must link do-implement step 9');
  assert.match(step('Close the loop'), /the PR has no ticket/i, 'a PR with no ticket must record the missing screenshots');
  assert.match(section('Before you start'), /fetch and compare the checkout with the PR's head/i, 'the pass must settle a branch that differs from the PR before editing');
  assert.match(step('Report'), /if this pass left edits or commits unpushed/i, 'only this pass\'s own leftovers may send the agent back to step 4');
  assert.match(step('Re-critique for the score'), /once, for the score only/i, 'the re-critique must run once, for the score only');
  assert.match(step('Re-critique for the score'), /without fixing them/i, 'the re-critique must not start another round of fixes');
});

test('Comment shape and GLOSSARY define the Next move line that ends every session report', () => {
  for (const file of ['docs/issue-tracker.md', 'skills/do-repo-setup/tracker-template.md']) {
    const shape = read(file).match(/^## Comment shape\n([\s\S]*?)\n## /m)?.[1] ?? '';
    const rule = shape.match(/^- \*\*Next move:\*\*[^\n]+(?:\n  - [^\n]+)*/m)?.[0] ?? '';
    assert.ok(rule, `${file} Comment shape must define **Next move:**`);
    assert.match(rule, /after the closing link list/i, `${file} must put the line after the links`);
    assert.match(rule, /in chat only/i, `${file} must keep the line out of comments and PR bodies`);
    assert.ok(rule.includes('`👉 **Next move: you.** <first action, or "N items above">`'), `${file} must show the you form`);
    assert.ok(rule.includes('`⏳ **Next move: <actor>.** <what it is doing>; nothing needed from you.`'), `${file} must show the waiting form`);
    assert.ok(rule.includes('`✅ **Next move: nobody.** Close this thread.`'), `${file} must show the nobody form`);
    assert.match(rule, /exactly one name\. `you` whenever anything is under \*\*Needs you\*\*; otherwise a running or queued agent or automation, by its glossary name \([^)]*\); otherwise `you` when the work still waits on the reader, such as a PR to merge; otherwise `nobody`\.$/m, `${file} must state the one-name tie-break in order`);
    assert.match(rule, /this thread's work[\s\S]*never makes? it `you`/i, `${file} must scope the line to this thread`);
    const emojis = shape.match(/^- \*\*Emojis:\*\*[^\n]+/m)?.[0] ?? '';
    assert.match(emojis, /⏳ \([^)]*Next move[^)]*only\)/, `${file} must allow ⏳ for the Next move line only`);
  }
  assert.match(read('GLOSSARY.md'), /^\*\*Next move line\*\*:\n[^\n]+\n_Avoid_:/m, 'GLOSSARY.md must define the Next move line');
});

test('every skill that spells out its session report ends it on the Next move line, and no comment or PR body carries it', () => {
  const between = (file: string, start: string, end: string) => {
    const text = read(file);
    const from = text.indexOf(start);
    const to = text.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `${file} must have ${start} before ${end}`);
    return text.slice(from, to);
  };
  // The stretch of each skill that shapes the session report, and the links it must follow.
  const reports: [string, string, string, string][] = [
    ['skills/do-implement/hosted-checks.md', '6. **Report per Comment shape.**', '\n**Ask last', 'Close with a bullet list of labeled links'],
    ['skills/do-review/SKILL.md', 'Send a short session report', '\n**Ask last', '- [Full report](<PR comment URL>)'],
    ['skills/do-closeout/SKILL.md', 'Send the closing verdict', '**Status.**', '- [<Label>](<URL>)'],
    ['skills/do-refine/SKILL.md', 'End every session with a short wrap-up report', 'Every next step under', '**Links:**'],
    ['skills/do-triage/SKILL.md', '## 5. Wrap up', '## 6.', '**Links:**'],
    ['skills/do-post-its/SKILL.md', '### 6. Report', '## Boundaries', '**Links:**'],
    ['skills/do-factory-fridays/SKILL.md', '5. End with a short report', '## Boundaries', 'close with the labeled link list'],
    ['skills/do-design-review/SKILL.md', '### 6. Report', 'Then stop.', '**Links:**'],
  ];
  for (const [file, start, end, links] of reports) {
    const report = between(file, start, end);
    const linksIdx = report.indexOf(links);
    assert.ok(linksIdx >= 0, `${file} session report must close with links`);
    assert.match(report.slice(linksIdx), /\*\*Next move/, `${file} session report must end on the Next move line, after the links`);
    assert.match(report, /\*\*Comment shape\*\*|per Comment shape/, `${file} must cite Comment shape for the line`);
  }

  // It is the only next-action line in a session report.
  assert.doesNotMatch(read('skills/do-review/SKILL.md'), /👉 \*\*Next:\*\*/, 'do-review must drop its **Next:** line');
  assert.doesNotMatch(read('skills/do-implement/SKILL.md'), /next action for the reader/i, 'do-implement must drop its next-action sentence');
  assert.doesNotMatch(read('skills/do-implement/hosted-checks.md'), /next action for the reader/i, 'hosted-checks.md must drop its next-action sentence');

  // A running research subagent never hides an open question, and has a glossary name for the line.
  const refine = between('skills/do-refine/SKILL.md', 'End every session with a short wrap-up report', 'Every next step under');
  assert.match(refine, /research subagent still running as the agent when \*\*Needs you\*\* is empty/, 'do-refine must name a research subagent only when nothing is under **Needs you**');
  assert.match(read('GLOSSARY.md'), /^\*\*Research subagent\*\*:$/m, 'GLOSSARY.md must name the research subagent');

  // Automatic reviews are a pool switch the session can't read, so the line never promises one.
  const implement = between('skills/do-implement/hosted-checks.md', '6. **Report per Comment shape.**', '\n**Ask last');
  assert.match(implement, /names Hopper only when the repo's review rule in `AGENTS\.md` says Hopper reviews its drafts\./, 'do-implement must name Hopper only for a confirmed automatic review');
  assert.match(implement, /Without that rule you can't tell, so name `you`: `Check whether a review is queued/, 'do-implement must name you when it cannot tell whether a review will start');

  // Question card: the report points at the card, and the follow-up after an answer restates the line.
  const implAsk = read('skills/do-implement/hosted-checks.md').slice(read('skills/do-implement/hosted-checks.md').indexOf('\n**Ask last'));
  for (const [name, ask] of [
    ['do-implement', implAsk],
    ['do-review', between('skills/do-review/SKILL.md', '\n**Ask last', '## Boundaries')],
    ['do-closeout', between('skills/do-closeout/SKILL.md', '\n**Ask last', '## 7.')],
  ]) {
    assert.ok(ask.includes('`👉 **Next move: you.** Answer the card below.`'), `${name} Ask last must point the report at the card`);
    assert.match(ask, /dismissed or never answered[^\n]*\*\*Next move\*\* line/i, `${name} must leave the first line standing when the card goes unanswered`);
    assert.match(ask, /\*\*Act on the answer\.\*\*[^\n]*session[^\n]*fresh \*\*Next move\*\* line/i, `${name} follow-up must end on a fresh Next move line`);
  }

  // Chat only: PR bodies and Linear comments keep closing on their links.
  for (const file of ['skills/do-implement/pr-template.md', 'skills/do-implement/pr-full-form.md', 'skills/do-refine/brief-template.md', 'skills/do-refine/maps.md']) {
    assert.doesNotMatch(read(file), /Next move/, `${file} must not carry the Next move line`);
  }
  for (const [skill, start] of [['do-implement', '- Post the **PR opened**'], ['do-review', '3. **Short issue comment:**'], ['do-closeout', '**Completion comment.** For a merged PR'], ['do-triage', 'On every routed issue, post one']]) {
    assert.doesNotMatch(between(`skills/${skill}/SKILL.md`, start, '\n'), /Next move/, `${skill} comments must not carry the Next move line`);
  }
});

test('do-closeout runs every step with an exact command in both kinds of run, and the PR template, setup and AGENTS.md agree', () => {
  const section = (text: string, start: string, end: string) => {
    const from = text.indexOf(`\n${start}\n`);
    const to = text.indexOf(`\n${end}`, from + 1);
    assert.ok(from >= 0 && to > from, `missing ${start} before ${end}`);
    return text.slice(from, to);
  };
  const closeout = read('skills/do-closeout/SKILL.md');
  const rule = section(closeout, '## Running steps', '## Delegated runs');
  assert.match(rule, /attended and delegated runs alike/i, 'one rule covers both kinds of run');
  assert.match(rule, /merge is the approval[^\n]*without asking/i, 'the merge approves the steps');
  assert.match(rule, /\*\*What runs\.\*\*[^\n]*\*\*After merge\*\*[^\n]*\*\*After pulling\*\*[^\n]*`AGENTS\.md`[^\n]*exact command/, 'an exact command is enough');
  assert.match(rule, /not its \*\*Closeout runs it\*\* or \*\*You run it\*\* label/, 'the label never decides');
  assert.match(rule, /\*\*Before merge\*\* steps never run/, 'before-merge steps never run');
  assert.match(rule, /without (?:one|a `Pass:` line) passes on exit code 0[^\n]*exit code only/i, 'no Pass: line means exit code 0, and the report says so');
  assert.match(rule, /\*\*Edited after the merge\.\*\*[^\n]*userContentEdits[^\n]*anyone but the signed-in account[^\n]*at or after `mergedAt`[^\n]*`hasNextPage` is true[^\n]*stays open/, 'a PR body someone else edited after the merge is not approved');
  assert.match(rule, /\*\*Steps with no box\.\*\*[^\n]*partial landing[^\n]*\*\*Repo steps \(PR #<n>\):\*\*[^\n]*later closeout of the same PR skips/, 'AGENTS.md items are recorded per PR, partial landings included');
  assert.match(closeout, /^\*\*Partial landing\.\*\*[^\n]*\*\*Repo steps\*\* line/m, 'a partial landing keeps the record too');
  assert.match(rule, /git pull --ff-only <remote> <default branch>[^\n]*merge-base --is-ancestor <merge commit> HEAD/, 'the pull names its target and the checkout must hold the merge');
  assert.match(rule, /git pull --ff-only[^\n]*clean[^\n]*default branch[^\n]*fast-forward[^\n]*no stash, no branch switch/i, 'the guarded pull applies to both kinds of run');
  assert.match(rule, /\*\*Production deploys\.\*\*[^\n]*only when the repo's `AGENTS\.md`[^\n]*doubtful case counts as a deploy/i, 'deploys need the repo switch');
  assert.match(rule, /Stop at the first step that fails[^\n]*no retry/i, 'the first failure stops the run');

  // The rule lives in one place: nothing else narrows it by kind of run or asks before a runnable step.
  assert.doesNotMatch(closeout, /only in delegated runs|clear pass condition|ask whether to run the runnable commands/i, 'no leftover delegated-only or ask-first step rule');
  const verdict = section(closeout, '## 6. Verdict', '## 7. Suggested next ticket');
  assert.match(verdict, /\*\*Ask last \(attended runs\):\*\*/, 'an attended run asks about by-hand checks after the report');
  for (const option of ['Done', 'Dismiss', 'Later']) assert.match(verdict, new RegExp(`- \\*\\*${option}:\\*\\*`), `the step card offers ${option}`);
  assert.match(verdict, /- \*\*Done:\*\*[^\n]*tick/i, 'Done ticks the PR box');
  assert.match(verdict, /no failed step before them is still open[^\n]*never counts as a guard passing/, 'a dismissal never releases a guarded or later step');

  const template = read('skills/do-implement/pr-full-form.md');
  const label = template.match(/^- \*\*Closeout runs it:\*\*.*$/m)?.[0] ?? '';
  assert.match(label, /exact command/, 'pr-full-form.md: an exact command earns the label');
  assert.doesNotMatch(label, /and a `Pass:` line/, 'pr-full-form.md: a Pass: line does not decide the label');
  assert.match(label, /deploy[^\n]*`AGENTS\.md`/i, 'pr-full-form.md: a deploy step carries the label only where the repo allows it');
  assert.match(template, /^- \*\*New shell:\*\*[^\n]*Never rehearse a command that changes a live service/m, 'pr-full-form.md: a deploy is never rehearsed before the merge');
  assert.match(template, /^- \*\*Something to paste:\*\*[^\n]*`Pass:` line/m, 'pr-full-form.md: every pasteable step still has a Pass: line');

  // Setup writes the same line closeout reads and this repo carries.
  const allow = '- **Deploys:** Closeout may run production deploys.';
  assert.ok(section(read('AGENTS.md'), '## Pull requests', '## ').includes(allow), 'AGENTS.md opts in');
  assert.ok(rule.includes(allow.slice(2)), 'do-closeout names the line it reads');
  const setup = read('skills/do-repo-setup/SKILL.md');
  assert.ok(setup.includes(allow), 'do-repo-setup writes the same line');
  assert.match(setup, /^- \*\*Closeout deploys:\*\*[^\n]*\*\*Keep deploys off\*\* \(default\)[^\n]*Never infer consent/m, 'do-repo-setup offers it, off by default');
});

test('do-implement and do-review keep Merge Danger correct through later PR body updates', () => {
  const step = read('skills/do-implement/SKILL.md').match(/^4\. Once the PR is open[^\n]*/m)?.[0] ?? '';
  assert.match(step, /live body[^\n]*`gh pr view <number> --json body -q \.body > <path>`[^\n]*never from a file saved earlier/, 'do-implement step 8 must start each body update from the live PR body');
  assert.match(step, /rate the whole diff again per \*\*Rate merge risk\*\*[^\n]*raise any rating[^\n]*only the maintainer lowers one/i, 'do-implement step 8 must re-rate the whole diff after a later push');

  const loop = read('skills/do-review/SKILL.md').split(/^## 4\. The loop$/m)[1]?.split(/^## /m)[0] ?? '';
  const raise = loop.split('\n').find((line) => line.includes('**raise each merge-risk rating**')) ?? '';
  assert.match(raise, /correct a reason or result line that no longer matches the diff, keeping its rating/, 'do-review must correct a wrong reason without changing its rating');
  assert.match(raise, /every PR body update[^\n]*live body[^\n]*\(\.\.\/do-implement\/SKILL\.md#8-verify-and-push\)/, 'do-review body updates must follow do-implement step 8\'s live-body rule');
  assert.doesNotMatch(loop, /--json body/, 'do-review must cite the live-body rule, not copy it');
  assert.match(loop, /^After round 3[^\n]*correcting Merge Danger reasons/m, 'do-review must still allow the reason fix after round 3');
});

test('do-implement, do-review and the launched reviewer read code in ranges', () => {
  const context = read('skills/do-implement/SKILL.md').match(/^5\. \*\*Context\.\*\*[^\n]*/m)?.[0] ?? '';
  const brief = read('skills/do-review/SKILL.md').split(/^## 2\. Brief the reviewer$/m)[1]?.split(/^## /m)[0] ?? '';
  // The reviewer sees only the text below the line, so the rule must be in it.
  const reviewer = read('skills/do-review/reviewer-brief.md').split(/^---$/m)[1]?.split(/^## Rules$/m)[1]?.split(/^## /m)[0] ?? '';
  for (const [name, text] of Object.entries({ 'do-implement Context': context, 'do-review step 2': brief, 'reviewer-brief.md Rules': reviewer })) {
    assert.match(text, /search first[^\n]*range you need[^\n]*`cat`[^\n]*`sed`[^\n]*whole file only when it's short or [^\n]*most of it/i, `${name} must say to search first and read only the range needed`);
  }
});

test('core do-implement files stay at least 25% under the 64,594-byte baseline and every citation resolves', () => {
  const coreFiles = ['skills/do-implement/SKILL.md', 'skills/do-implement/pr-template.md', 'docs/issue-tracker.md'];
  const totalBytes = coreFiles.reduce((sum, f) => sum + Buffer.byteLength(read(f), 'utf8'), 0);
  const maxBytes = Math.floor(64594 * 0.75);
  assert.ok(totalBytes <= maxBytes, `core files total ${totalBytes} bytes, exceeding 25%-cut ceiling of ${maxBytes}`);

  // GitHub-style heading slugger for markdown files.
  const slugsOf = (text: string) => {
    const counts = new Map<string, number>();
    const slugs = new Set<string>();
    let inFence = false;
    for (const line of text.split('\n')) {
      if (/^```/.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;
      const m = line.match(/^#{1,6}\s+(.+)$/);
      if (!m) continue;
      const base = m[1]
        .trim()
        .toLowerCase()
        .replace(/[`*_~]/g, '')
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-');
      const n = counts.get(base) ?? 0;
      counts.set(base, n + 1);
      slugs.add(n === 0 ? base : `${base}-${n}`);
    }
    return slugs;
  };

  const allFiles = git('ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter((f) => f && existsSync(join(root, f)));
  const mdFiles = allFiles.filter((f) => f.endsWith('.md'));
  const targets = new Set(['skills/do-implement/', 'docs/issue-tracker.md', 'docs/tracker-reference.md']);
  const isTarget = (rel: string) => rel.startsWith('skills/do-implement/') || targets.has(rel);

  const dangling: string[] = [];
  for (const f of mdFiles) {
    const dir = dirname(f);
    let inFence = false;
    for (const line of read(f).split('\n')) {
      if (/^```/.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;
      for (const [, raw] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#)/.test(raw)) {
          if (raw.startsWith('#') && isTarget(f)) {
            const anchor = raw.slice(1);
            if (!slugsOf(read(f)).has(anchor)) dangling.push(`${f} -> ${raw}`);
          }
          continue;
        }
        const [pathPart, anchor] = raw.split('#');
        if (!pathPart.endsWith('.md')) continue;
        const resolved = join(dir, pathPart).replace(/\\/g, '/');
        if (!isTarget(resolved) && !isTarget(f)) continue;
        if (!existsSync(join(root, resolved))) {
          dangling.push(`${f} -> ${raw} (missing file ${resolved})`);
          continue;
        }
        if (anchor && !slugsOf(read(resolved)).has(anchor)) {
          dangling.push(`${f} -> ${raw} (missing anchor #${anchor} in ${resolved})`);
        }
      }
    }
  }
  assert.deepEqual(dangling, []);
});

test('do-implement preserves lifecycle, glossary, and fallback rules', () => {
  const implement = read('skills/do-implement/SKILL.md');
  assert.match(implement, /read the lifecycle from \[brief-template\.md\]\(\.\.\/do-refine\/brief-template\.md\)/i, 'do-implement must read the lifecycle from brief-template.md');
  assert.match(implement, /use the repo's domain language if it keeps a glossary/i, 'do-implement must require using the repo glossary domain language');
  assert.match(implement, /per \*\*Pull requests\*\* \(if silent, the tracker's `gitBranchName`\)/i, 'do-implement must fall back to gitBranchName only when Pull requests is silent');
  assert.match(implement, /Confirm seams with the user before writing tests in an interactive run/i, 'do-implement must confirm seams with the user before writing tests interactively');
  assert.match(implement, /Skill tool if present; otherwise read `SKILL\.md`/i, 'do-implement must fall back to reading SKILL.md only when the Skill tool is absent');
  assert.match(implement, /run `scripts\/setup` once \(if absent, the `orca\.yaml` setup command\)/i, 'do-implement must fall back to orca.yaml setup only when scripts/setup is absent');
});
