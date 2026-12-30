// Fetches GitHub Actions billing per repo (discovering user + orgs via gh)
// and splits spend per workflow using daily runs and job timings.
// Usage: node actions.ts <from YYYY-MM-DD> <to YYYY-MM-DD> [--bill-only] [--limit <calls>] [--json]
import { execFileSync } from "node:child_process";
import path from "node:path";

export type JobTiming = {
  name?: string;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
};

export type WorkflowRun = {
  id: number;
  path?: string;
  name?: string;
  event?: string;
  conclusion?: string | null;
  created_at?: string;
  head_branch?: string;
};

export type UsageItem = {
  date?: string;
  product?: string;
  sku?: string;
  repositoryName?: string;
  unitType?: string;
  quantity?: number;
  grossAmount?: number;
  netAmount?: number;
};

export type WorkflowSpend = {
  workflow: string;
  path: string;
  runs: number;
  skippedRuns: number;
  billedMinutes: number;
  estimatedFromBill: boolean;
  shortJobs: number;
  events: Record<string, number>;
};

export type RepoSpend = {
  repo: string;
  billedMinutes: number;
  grossAmount: number;
  netAmount: number;
  deleted: boolean;
  note?: string;
  workflows: WorkflowSpend[];
};

export type ActionsReport = {
  from: string;
  to: string;
  accounts: string[];
  callsUsed: number;
  hourlyLimit: number;
  totalMinutes: number;
  totalGross: number;
  totalNet: number;
  storageGross: number;
  storageNet: number;
  repos: RepoSpend[];
};

export type ApiPage = {
  data: unknown;
  nextEndpoint?: string | null;
};

export type ApiClient = (endpoint: string) => Promise<unknown>;

export class ActionsApiError extends Error {
  status: number;
  endpoint: string;

  constructor(status: number, endpoint: string, detail: string) {
    const reason =
      status === 403
        ? endpoint.includes("/settings/billing/usage")
          ? `GitHub API returned HTTP 403 on ${endpoint} (missing 'user' scope on gh, missing org billing access, or API rate limit); stopped without checking rate_limit. (${detail})`
          : `GitHub API returned HTTP 403 on ${endpoint} (API rate limit or missing permission); stopped without checking rate_limit. (${detail})`
        : `GitHub API returned HTTP ${status || "error"} on ${endpoint}: ${detail}`;
    super(reason);
    this.name = "ActionsApiError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

export class ActionsBudgetError extends Error {
  callsUsed: number;
  hourlyLimit: number;
  endpoint: string;
  incomplete = true;

  constructor(callsUsed: number, hourlyLimit: number, endpoint: string, detail?: string) {
    super(
      detail ??
        `Hourly API call budget exhausted (${callsUsed}/${hourlyLimit}) before requesting ${endpoint}; coverage is incomplete.`,
    );
    this.name = "ActionsBudgetError";
    this.callsUsed = callsUsed;
    this.hourlyLimit = hourlyLimit;
    this.endpoint = endpoint;
  }
}

export function detectHttpStatus(stderr: string, stdout: string): number {
  const fromHeader = stderr.match(/HTTP\s+(\d{3})\b/i);
  if (fromHeader) return Number(fromHeader[1]);
  const fromBody = `${stderr}\n${stdout}`.match(/"status"\s*:\s*"?(\d{3})"?/);
  if (fromBody) return Number(fromBody[1]);
  return 0;
}

export function parseNextLink(linkHeader: string | undefined): string | null {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<([^>]+)>[^,]*;\s*rel="?next"?/i);
  if (!match) return null;
  try {
    const url = new URL(match[1], "https://api.github.com");
    if (url.origin !== "https://api.github.com") return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function parseGhIncludeOutput(raw: string): ApiPage {
  let rest = raw;
  let lastHeaders = "";
  while (/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(rest)) {
    const sep = rest.match(/\r?\n\r?\n/);
    if (!sep || sep.index === undefined) break;
    lastHeaders = rest.slice(0, sep.index);
    rest = rest.slice(sep.index + sep[0].length);
  }
  const linkMatch = lastHeaders.match(/^link:\s*(.+)$/im);
  const nextEndpoint = parseNextLink(linkMatch?.[1]);
  const body = rest.trim();
  return {
    data: body ? JSON.parse(body) : null,
    nextEndpoint,
  };
}

export function createGhApiClient(): ApiClient {
  return async (endpoint) => {
    const args = ["api", "-i", endpoint];
    try {
      const stdout = execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return parseGhIncludeOutput(stdout);
    } catch (err: any) {
      const stderr = String(err?.stderr ?? err?.message ?? "").trim();
      const stdout = String(err?.stdout ?? "").trim();
      const status = detectHttpStatus(stderr, stdout);
      const detail = stderr.split("\n")[0] || stdout.slice(0, 200) || "gh api failed";
      throw new ActionsApiError(status, endpoint, detail);
    }
  };
}

export function billedMinutesForJob(job: JobTiming): number {
  if (job.conclusion === "skipped") return 0;
  if (!job.started_at || !job.completed_at) return 0;
  const startMs = Date.parse(job.started_at);
  const endMs = Date.parse(job.completed_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  const seconds = (endMs - startMs) / 1000;
  return Math.max(1, Math.ceil(seconds / 60));
}

function isShortJob(job: JobTiming): boolean {
  if (billedMinutesForJob(job) === 0) return false;
  const seconds = (Date.parse(job.completed_at!) - Date.parse(job.started_at!)) / 1000;
  return seconds < 20;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function datesInRange(from: string, to: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error("from and to must be YYYY-MM-DD");
  }
  if (from > to) throw new Error(`from (${from}) must be on or before to (${to})`);
  const out: string[] = [];
  const cur = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function monthsInRange(dates: string[]): Array<{ year: number; month: number }> {
  const seen = new Set<string>();
  const out: Array<{ year: number; month: number }> = [];
  for (const d of dates) {
    const ym = d.slice(0, 7);
    if (seen.has(ym)) continue;
    seen.add(ym);
    out.push({ year: Number(ym.slice(0, 4)), month: Number(ym.slice(5, 7)) });
  }
  return out;
}

function workflowLabel(run: WorkflowRun): string {
  if (run.path) {
    const base = path.posix.basename(run.path).replace(/\.ya?ml$/i, "");
    if (base) return base;
  }
  return run.name || "unknown";
}

function isApiPage(value: unknown): value is ApiPage {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && "data" in (value as Record<string, unknown>));
}

function setPageParam(endpoint: string, page: number): string {
  if (/([?&])page=\d+/.test(endpoint)) {
    return endpoint.replace(/([?&])page=\d+/, `$1page=${page}`);
  }
  return `${endpoint}${endpoint.includes("?") ? "&" : "?"}page=${page}`;
}

function extractPageItems<T>(data: unknown, field?: string): T[] {
  if (!data) return [];
  if (field && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>)[field])) {
    return (data as Record<string, unknown>)[field] as T[];
  }
  if (Array.isArray(data)) {
    if (!field) return data as T[];
    const out: T[] = [];
    for (const item of data) {
      if (item && typeof item === "object" && Array.isArray((item as Record<string, unknown>)[field])) {
        out.push(...((item as Record<string, unknown>)[field] as T[]));
      } else {
        out.push(item as T);
      }
    }
    return out;
  }
  return [];
}

export async function collectActionsSpend(options: {
  from: string;
  to: string;
  hourlyLimit?: number;
  billOnly?: boolean;
  api?: ApiClient;
}): Promise<ActionsReport> {
  const { from, to, billOnly = false } = options;
  const hourlyLimit = options.hourlyLimit ?? 4500;
  if (!Number.isFinite(hourlyLimit) || hourlyLimit <= 0) {
    throw new Error("hourlyLimit must be a positive number");
  }
  const rawApi = options.api ?? createGhApiClient();

  let callsUsed = 0;
  const callSinglePage = async (endpoint: string): Promise<ApiPage> => {
    if (callsUsed >= hourlyLimit) {
      throw new ActionsBudgetError(callsUsed, hourlyLimit, endpoint);
    }
    callsUsed++;
    const raw = await rawApi(endpoint);
    if (isApiPage(raw)) {
      return raw;
    }
    return { data: raw };
  };

  const callJson = async (endpoint: string): Promise<unknown> => (await callSinglePage(endpoint)).data;

  const fetchAllPages = async <T>(baseEndpoint: string, field?: string): Promise<T[]> => {
    const out: T[] = [];
    let endpoint: string | null = baseEndpoint;
    let pageNum = 1;

    while (endpoint) {
      const page = await callSinglePage(endpoint);
      const items = extractPageItems<T>(page.data, field);
      out.push(...items);

      if (page.nextEndpoint !== undefined) {
        endpoint = page.nextEndpoint;
      } else {
        const totalCount =
          page.data && typeof page.data === "object" && !Array.isArray(page.data) && typeof (page.data as any).total_count === "number"
            ? Number((page.data as any).total_count)
            : undefined;
        const hasMore =
          totalCount !== undefined ? out.length < totalCount && items.length > 0 : items.length >= 100;
        if (hasMore) {
          pageNum++;
          endpoint = setPageParam(baseEndpoint, pageNum);
        } else {
          endpoint = null;
        }
      }
    }

    return out;
  };

  const dates = datesInRange(from, to);
  const months = monthsInRange(dates);

  // Discover personal account and organizations from gh (never hard-coded).
  const userObj = (await callJson("/user")) as { login?: string };
  if (!userObj?.login) throw new Error("Could not discover signed-in GitHub login from /user");
  const personalLogin = userObj.login;

  const rawOrgs = await fetchAllPages<{ login?: string }>("/user/orgs?per_page=100");
  const orgLogins = rawOrgs
    .map((o) => o?.login)
    .filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  const accounts = [personalLogin, ...orgLogins];

  // Fetch billing usage reports for every discovered account and month in range.
  // Keep unrounded sums across rows and repos; round only final output amounts.
  const repoTotals = new Map<string, { billedMinutes: number; grossAmount: number; netAmount: number }>();
  let storageGrossRaw = 0;
  let storageNetRaw = 0;

  const recordItems = (account: string, payload: unknown) => {
    const items: UsageItem[] = Array.isArray((payload as any)?.usageItems) ? (payload as any).usageItems : [];
    for (const item of items) {
      const day = (item.date ?? "").slice(0, 10);
      if (!day || day < from || day > to) continue;
      const product = item.product ?? "";
      if (product && !/actions/i.test(product)) continue;
      const gross = Number(item.grossAmount ?? 0);
      const net = Number(item.netAmount ?? 0);
      if (item.unitType === "Minutes") {
        const rawRepo = item.repositoryName ?? "";
        const fullRepo = !rawRepo
          ? `${account}/(unattributed)`
          : rawRepo.includes("/")
            ? rawRepo
            : `${account}/${rawRepo}`;
        const cur = repoTotals.get(fullRepo) ?? { billedMinutes: 0, grossAmount: 0, netAmount: 0 };
        cur.billedMinutes += Number(item.quantity ?? 0);
        cur.grossAmount += gross;
        cur.netAmount += net;
        repoTotals.set(fullRepo, cur);
      } else {
        storageGrossRaw += gross;
        storageNetRaw += net;
      }
    }
  };

  for (const { year, month } of months) {
    const personalUsage = await callJson(`/users/${personalLogin}/settings/billing/usage?year=${year}&month=${month}`);
    recordItems(personalLogin, personalUsage);
    for (const org of orgLogins) {
      const orgUsage = await callJson(`/organizations/${org}/settings/billing/usage?year=${year}&month=${month}`);
      recordItems(org, orgUsage);
    }
  }

  const sortedRepos = [...repoTotals.entries()]
    .filter(([, v]) => v.billedMinutes > 0)
    .sort((a, b) => b[1].billedMinutes - a[1].billedMinutes || a[0].localeCompare(b[0]));

  const rawMinutesByRepo = new Map<string, number>(sortedRepos.map(([repo, v]) => [repo, v.billedMinutes]));

  const repos: RepoSpend[] = sortedRepos.map(([repo, v]) => ({
    repo,
    billedMinutes: round2(v.billedMinutes),
    grossAmount: round2(v.grossAmount),
    netAmount: round2(v.netAmount),
    deleted: false,
    workflows: [],
  }));

  if (!billOnly) {
    type WorkflowBucket = {
      workflow: string;
      path: string;
      activeRuns: WorkflowRun[];
      skippedRuns: number;
      events: Record<string, number>;
      skipJobFetch: boolean;
      billedMinutes: number;
      shortJobs: number;
    };

    const repoBuckets = new Map<string, Map<string, WorkflowBucket>>();

    // Step 1: fetch runs one day at a time per billed repo. Tolerate 404 for deleted repos.
    for (const repoEntry of repos) {
      if (repoEntry.repo.endsWith("/(unattributed)")) {
        repoEntry.note = "unattributed billing row; no workflow split";
        continue;
      }
      const seenRunIds = new Set<number>();
      const buckets = new Map<string, WorkflowBucket>();
      let deleted = false;

      for (const day of dates) {
        let runs: WorkflowRun[];
        try {
          runs = await fetchAllPages<WorkflowRun>(
            `/repos/${repoEntry.repo}/actions/runs?created=${day}&per_page=100`,
            "workflow_runs",
          );
        } catch (err) {
          if (err instanceof ActionsApiError && err.status === 404) {
            deleted = true;
            break;
          }
          throw err;
        }
        for (const run of runs) {
          if (seenRunIds.has(run.id)) continue;
          seenRunIds.add(run.id);
          const label = workflowLabel(run);
          const bucket = buckets.get(label) ?? {
            workflow: label,
            path: run.path ?? "",
            activeRuns: [],
            skippedRuns: 0,
            events: {},
            skipJobFetch: false,
            billedMinutes: 0,
            shortJobs: 0,
          };
          if (run.conclusion === "skipped") {
            bucket.skippedRuns++;
          } else {
            bucket.activeRuns.push(run);
            if (run.event) bucket.events[run.event] = (bucket.events[run.event] ?? 0) + 1;
          }
          buckets.set(label, bucket);
        }
      }

      if (deleted) {
        repoEntry.deleted = true;
        repoEntry.note = "repo returned 404 (deleted or inaccessible); no workflow split";
      } else {
        repoBuckets.set(repoEntry.repo, buckets);
      }
    }

    // Step 2: check hourly API budget and apply bill-minus-the-rest to highest-count workflow(s) when needed.
    let plannedJobCalls = 0;
    const highestPerRepo: Array<{ repo: string; bucket: WorkflowBucket }> = [];
    for (const [repo, buckets] of repoBuckets.entries()) {
      let best: WorkflowBucket | undefined;
      for (const b of buckets.values()) {
        plannedJobCalls += b.activeRuns.length;
        if (!best || b.activeRuns.length > best.activeRuns.length || (b.activeRuns.length === best.activeRuns.length && b.workflow < best.workflow)) {
          best = b;
        }
      }
      if (best && best.activeRuns.length > 0) highestPerRepo.push({ repo, bucket: best });
    }

    if (callsUsed + plannedJobCalls > hourlyLimit) {
      highestPerRepo.sort((a, b) => b.bucket.activeRuns.length - a.bucket.activeRuns.length);
      for (const candidate of highestPerRepo) {
        if (callsUsed + plannedJobCalls <= hourlyLimit) break;
        candidate.bucket.skipJobFetch = true;
        plannedJobCalls -= candidate.bucket.activeRuns.length;
      }
    }

    if (callsUsed + plannedJobCalls > hourlyLimit) {
      throw new ActionsBudgetError(
        callsUsed,
        hourlyLimit,
        "job-fetch-plan",
        `Hourly API call budget (${hourlyLimit}) would be exceeded: need ${callsUsed + plannedJobCalls} calls even after bill-minus-the-rest split; coverage is incomplete.`,
      );
    }

    // Step 3: fetch job timings for every remaining non-skipped run and compute billed minutes.
    for (const repoEntry of repos) {
      const buckets = repoBuckets.get(repoEntry.repo);
      if (!buckets) continue;

      let fetchedMinutesTotal = 0;
      for (const bucket of buckets.values()) {
        if (bucket.skipJobFetch) continue;
        for (const run of bucket.activeRuns) {
          const jobs = await fetchAllPages<JobTiming>(
            `/repos/${repoEntry.repo}/actions/runs/${run.id}/jobs?per_page=100&filter=all`,
            "jobs",
          );
          for (const job of jobs) {
            const mins = billedMinutesForJob(job);
            bucket.billedMinutes += mins;
            if (isShortJob(job)) bucket.shortJobs++;
          }
        }
        fetchedMinutesTotal += bucket.billedMinutes;
      }

      const rawRepoMinutes = rawMinutesByRepo.get(repoEntry.repo) ?? repoEntry.billedMinutes;
      for (const bucket of buckets.values()) {
        if (bucket.skipJobFetch) {
          bucket.billedMinutes = Math.max(0, round2(rawRepoMinutes - fetchedMinutesTotal));
        }
      }

      repoEntry.workflows = [...buckets.values()]
        .map((b) => ({
          workflow: b.workflow,
          path: b.path,
          runs: b.activeRuns.length,
          skippedRuns: b.skippedRuns,
          billedMinutes: b.billedMinutes,
          estimatedFromBill: b.skipJobFetch,
          shortJobs: b.shortJobs,
          events: b.events,
        }))
        .sort((a, b) => b.billedMinutes - a.billedMinutes || b.runs - a.runs || a.workflow.localeCompare(b.workflow));
    }
  }

  return {
    from,
    to,
    accounts,
    callsUsed,
    hourlyLimit,
    totalMinutes: round2(sortedRepos.reduce((s, [, v]) => s + v.billedMinutes, 0)),
    totalGross: round2(sortedRepos.reduce((s, [, v]) => s + v.grossAmount, 0)),
    totalNet: round2(sortedRepos.reduce((s, [, v]) => s + v.netAmount, 0)),
    storageGross: round2(storageGrossRaw),
    storageNet: round2(storageNetRaw),
    repos,
  };
}

export function formatActionsReport(report: ActionsReport): string {
  const lines: string[] = [];
  lines.push(`Window: ${report.from} to ${report.to} (UTC days)`);
  lines.push(`Accounts: ${report.accounts.join(", ")}`);
  lines.push(`Totals: ${report.totalMinutes} billed minutes, $${report.totalGross.toFixed(2)} gross, $${report.totalNet.toFixed(2)} net (storage: $${report.storageNet.toFixed(2)} net)`);
  lines.push(`API calls used: ${report.callsUsed} / ${report.hourlyLimit}`);
  lines.push("");
  lines.push("## Spend per repo");
  for (const r of report.repos) {
    const note = r.note ? `  (${r.note})` : "";
    lines.push(`${r.repo.padEnd(44)} ${String(r.billedMinutes).padStart(7)} min  $${r.grossAmount.toFixed(2).padStart(7)} gross  $${r.netAmount.toFixed(2).padStart(7)} net${note}`);
  }
  const hasWorkflows = report.repos.some((r) => r.workflows.length > 0);
  if (hasWorkflows) {
    lines.push("");
    lines.push("## Per-workflow split");
    for (const r of report.repos) {
      if (!r.workflows.length) continue;
      lines.push(`\n### ${r.repo} (${r.billedMinutes} min billed)`);
      for (const w of r.workflows) {
        const est = w.estimatedFromBill ? " [bill minus rest]" : "";
        const skip = w.skippedRuns ? ` (+${w.skippedRuns} skipped)` : "";
        const short = !w.estimatedFromBill && w.shortJobs ? `, ${w.shortJobs} jobs <20s` : "";
        lines.push(`  ${w.workflow.padEnd(32)} ${String(w.billedMinutes).padStart(7)} min  ${String(w.runs).padStart(5)} runs${skip}${short}${est}`);
      }
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const from = args[0];
  const to = args[1];
  if (!from || !to) {
    console.error("Usage: node actions.ts <from YYYY-MM-DD> <to YYYY-MM-DD> [--bill-only] [--limit <calls>] [--json]");
    process.exit(1);
  }
  const billOnly = args.includes("--bill-only");
  const jsonOut = args.includes("--json");
  const limitIdx = args.indexOf("--limit");
  const hourlyLimit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : undefined;
  if (limitIdx >= 0 && (!Number.isFinite(hourlyLimit) || (hourlyLimit ?? 0) <= 0)) {
    console.error("--limit must be a positive number");
    process.exit(1);
  }
  try {
    const report = await collectActionsSpend({ from, to, billOnly, hourlyLimit });
    console.log(jsonOut ? JSON.stringify(report, null, 2) : formatActionsReport(report));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
