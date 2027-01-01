// Types for Cloud Inbox, which imports these rules; the Actions version runs the .mjs alone.
export type GithubRequest = (path: string, body?: Record<string, any> | null, method?: string) => Promise<any>;
export function run(options: {
  request: GithubRequest; repo: string; number: number | string; eventName: string; event: Record<string, any>;
  merge?: string; changesOnly?: boolean; sleep?: (ms: number) => Promise<unknown>;
}): Promise<void>;
export function github(api: string, token: string, fetchFn?: typeof fetch): GithubRequest;
