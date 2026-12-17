import Foundation

@main
enum StatusCheck {
    static func main() {
        assert(RunnerState.ready.badge == nil)
        assert(RunnerState.waiting.badge == nil)
        assert(RunnerState.working("ABC-123").badge == "circle.fill")
        assert(RunnerState.turningOff.badge == "circle.fill")
        assert(RunnerState.off.badge == "pause.fill")
        assert(RunnerState.failed.badge == "exclamationmark")
        assert(RunnerState.starting.badge == "exclamationmark")
        assert(RunnerState.cloudInboxUnreachable.badge == "exclamationmark")
        let now = ISO8601DateFormatter().date(from: "2026-01-15T08:00:00Z")!
        func line(_ json: String?, loaded: Bool = true) -> String {
            runnerState(json: json.map { Data($0.utf8) }, launchAgentLoaded: loaded, now: now).state.line
        }
        let idle = #"{"version":1,"updatedAt":"2026-01-15T08:00:00Z","inbox":{"status":"ok","lastOkAt":"2026-01-15T08:00:00Z"},"paused":false,"current":null,"watching":[],"lastError":null,"recent":[]}"#
        assert(line(idle) == "Runner ready")
        assert(line(idle.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"ABC-123\",\"sessionId\":\"s1\"}")) == "Working on ABC-123")
        assert(line(idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[{\"identifier\":\"ABC-123\",\"since\":\"2026-01-15T07:00:00Z\"}]")) == "Waiting for a PR")
        let off = idle.replacingOccurrences(of: "\"paused\":false", with: "\"paused\":true")
        assert(line(off) == "Off")
        assert(line(off.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"ABC-123\",\"sessionId\":\"s1\"}")) == "Turning off after the current job")
        assert(line(idle.replacingOccurrences(of: "\"status\":\"ok\"", with: "\"status\":\"unreachable\"")) == "Can't reach Cloud Inbox")
        assert(line(idle.replacingOccurrences(of: "\"lastError\":null", with: "\"lastError\":{\"identifier\":\"ABC-123\",\"outcome\":\"failed\",\"time\":\"2026-01-15T08:00:00Z\"}")) == "Last job failed")
        func notice(_ json: String) -> String? { runnerState(json: Data(json.utf8), launchAgentLoaded: true, now: now).snapshot?.notice }
        assert(notice(idle) == nil)
        let noticed = idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[],\"notice\":\"Cloud Inbox needs a deploy.\"")
        assert(notice(noticed) == "Cloud Inbox needs a deploy.")
        assert(line(noticed) == "Runner ready")
        assert(runnerState(json: Data(noticed.utf8), launchAgentLoaded: true, now: now) != runnerState(json: Data(idle.utf8), launchAgentLoaded: true, now: now))
        assert(line(nil, loaded: false) == "Off")
        assert(line(nil) == "Starting Runner…")
        assert(line(idle.replacingOccurrences(of: "2026-01-15T08:00:00Z", with: "2026-01-15T07:59:00Z")) == "Starting Runner…")
        let initial = runnerState(json: Data(idle.utf8), launchAgentLoaded: true, now: now)
        assert(initial.snapshot!.state(paused: true) == .off)
        assert(initial.snapshot!.state(paused: false) == .ready)
        let draining = runnerState(json: Data(off.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"ABC-123\",\"sessionId\":\"s1\"}").utf8), launchAgentLoaded: true, now: now)
        assert(draining.snapshot!.state(paused: true) == .turningOff)
        assert(draining.snapshot!.state(paused: false) == .working("ABC-123"))
        let refreshed = idle.replacingOccurrences(of: "2026-01-15T08:00:00Z", with: "2026-01-15T08:00:05Z")
        assert(initial == runnerState(json: Data(refreshed.utf8), launchAgentLoaded: true, now: now.addingTimeInterval(5)))
        assert(relativeTime("2026-01-15T07:00:00Z", now: now) == "1 hour ago")
        assert(relativeTime("2026-01-15T06:59:59.877Z", now: now) == "1 hour ago")
        assert(relativeTime("not a date", now: now) == "not a date")
        assert(initial != runnerState(json: Data(idle.replacingOccurrences(of: "\"paused\":false", with: "\"paused\":true").utf8), launchAgentLoaded: true, now: now))

        // Recent rows lead with the job's stage emoji; records written before the Runner kept stages have none.
        let recent = idle.replacingOccurrences(of: "\"recent\":[]", with: """
        "recent":[{"identifier":"ABC-1","outcome":"launched","stage":"refine","time":"2026-01-15T07:00:00Z"},\
        {"identifier":"ABC-2","outcome":"launched","stage":"implement","time":"2026-01-15T07:00:00Z"},\
        {"identifier":"ABC-3","outcome":"closeout-launched","stage":"closeout","time":"2026-01-15T07:00:00Z"},\
        {"identifier":"ABC-4","outcome":"review-launched","stage":"review","time":"2026-01-15T07:00:00Z"},\
        {"identifier":null,"outcome":"job-failed","time":"2026-01-15T07:00:00Z"}]
        """)
        assert(runnerState(json: Data(recent.utf8), launchAgentLoaded: true, now: now).snapshot!.recent.map { recentLine($0, now: now) } == [
            "🗺️ ABC-1 · launched · 1 hour ago", "🛠️ ABC-2 · launched · 1 hour ago",
            "🧹 ABC-3 · closeout-launched · 1 hour ago", "🔍 ABC-4 · review-launched · 1 hour ago",
            "Unknown · job-failed · 1 hour ago",
        ])

        // GET /pool, with the Runners' status.json snapshots as they arrive.
        let pool = """
        {"queueDepth":2,"machines":[
          {"name":"imac","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(idle.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"ABC-123\",\"sessionId\":\"s1\"}"))},
          {"name":"laptop","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(idle)},
          {"name":"mini","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(off)},
          {"name":"old","online":false,"lastSeenAt":"2026-01-14T08:00:00Z","snapshot":\(idle)},
          {"name":"new","online":false,"lastSeenAt":null,"snapshot":null}
        ]}
        """
        assert(poolLines(json: Data(pool.utf8)) == [
            "imac · working · ABC-123", "laptop · idle", "mini · off", "old · offline", "new · offline", "2 jobs waiting",
        ])
        assert(poolLines(json: Data(#"{"queueDepth":1,"machines":[]}"#.utf8)) == ["1 job waiting"])
        assert(poolLines(json: Data(#"{"queueDepth":0,"machines":[{"name":"odd","online":true,"lastSeenAt":null,"snapshot":{}}]}"#.utf8)) == ["odd · idle", "No jobs waiting"])
        assert(poolLines(json: Data("<html>".utf8)) == nil)

        // Clear finished worktrees: the Runner's list mode, as it prints it, becomes the confirm dialog.
        let listed = """
        [
          {"name":"🛠️ abc-1-fix-login","repo":"acme/web","branch":"agent/abc-1-fix-login","path":"/w/abc-1","identifier":"ABC-1"},
          {"name":"abc-2","repo":"","branch":"abc-2","path":"/w/abc-2","identifier":"ABC-2"}
        ]
        """
        assert(clearList(output: listed, error: "") == .confirm(title: "Clear 2 finished worktrees?", lines: ["acme/web · 🛠️ abc-1-fix-login", "abc-2"]))
        assert(clearList(output: #"[{"name":"abc-2","repo":"","branch":"abc-2","path":"/w/abc-2","identifier":"ABC-2"}]"#, error: "").title == "Clear 1 finished worktree?")
        assert(clearList(output: "[]\n", error: "") == .nothing)
        assert(ClearList.nothing.title == "Nothing to clear")
        assert(ClearList.nothing.detail == "No worktree on this Mac belongs to a finished issue.")
        assert(clearList(output: "", error: "factory-runner: cloud-inbox-unreachable; nothing removed") == .failed("Can't reach Cloud Inbox. Nothing was removed."))
        assert(clearList(output: "", error: "factory-runner: orca-unreachable; nothing removed") == .failed("Can't reach Orca. Nothing was removed."))
        assert(clearList(output: "", error: "zsh: command not found: node") == .failed("zsh: command not found: node"))
        assert(clearList(output: "", error: "factory-runner: cloud-inbox-500; nothing removed") == .failed("cloud-inbox-500. Nothing was removed."))
        assert(clearList(output: "oops", error: "") == .failed("The Runner sent no worktree list."))

        // The remove mode's outcomes become the counts shown when it ends, with each failure's reason.
        let removed = """
        [
          {"name":"a","repo":"acme/web","branch":"a","path":"/w/a","identifier":"ABC-1","outcome":"removed"},
          {"name":"b","repo":"acme/web","branch":"b","path":"/w/b","identifier":"ABC-2","outcome":"removed"},
          {"name":"c","repo":"acme/web","branch":"c","path":"/w/c","identifier":"ABC-3","outcome":"kept","reason":"no-longer-finished"},
          {"name":"d","repo":"acme/api","branch":"d","path":"/w/d","identifier":"ABC-4","outcome":"failed","reason":"orca-archive_hook_failed"}
        ]
        """
        assert(clearOutcome(output: removed, error: "") == ClearOutcome(
            title: "Removed 2 worktrees, 1 failed",
            detail: "Kept 1 that is no longer finished.\nacme/api · d: orca-archive_hook_failed"))
        assert(clearOutcome(output: #"[{"name":"a","repo":"r","outcome":"removed"}]"#, error: "") == ClearOutcome(title: "Removed 1 worktree, 0 failed", detail: ""))
        assert(clearOutcome(output: "", error: "factory-runner: orca-unreachable; nothing removed") == ClearOutcome(
            title: "Couldn't clear finished worktrees", detail: "Can't reach Orca. Nothing was removed."))
        assert(clearOutcome(output: "oops", error: "").title == "Couldn't clear finished worktrees")

        // Recent shows the last clearing run from runner.log among the Runner's jobs, by time; entries with string counts are skipped.
        let log = Data("""
        {"event":"worktrees","outcome":"worktrees-cleared","removed":2,"kept":0,"failed":1,"time":"2026-01-15T06:00:00Z"}
        {"event":"watch","session":"s1","outcome":"no-pr-yet"}
        {"event":"worktrees","outcome":"worktrees-cleared","removed":3,"kept":1,"failed":0,"time":"2026-01-15T07:30:00.000Z"}
        {"event":"worktrees","outcome":"worktrees-cleared","removed":"9","kept":"0","failed":"0","time":"2026-01-15T07:45:00Z"}
        node: some warning
        {"event":"job","session":"s2","outcome":"launched"}

        """.utf8)
        let cleared = lastClearedRun(log: log)!
        assert(cleared == ClearedRun(removed: 3, kept: 1, failed: 0, time: "2026-01-15T07:30:00.000Z"))
        assert(lastClearedRun(log: Data(#"{"event":"job","outcome":"launched"}"#.utf8)) == nil)
        let jobs = runnerState(json: Data(recent.utf8), launchAgentLoaded: true, now: now).snapshot!.recent
        let early = RunnerSnapshot.Outcome(identifier: "ABC-0", outcome: "launched", stage: nil, time: "2026-01-15T06:00:00Z")
        assert(recentLines([early] + jobs.prefix(1), cleared: cleared, now: now) == [
            "ABC-0 · launched · 2 hours ago", "🗺️ ABC-1 · launched · 1 hour ago", "Cleared worktrees · 3 removed, 1 kept, 0 failed · 30 minutes ago",
        ])
        assert(recentLines([], cleared: cleared, now: now) == ["Cleared worktrees · 3 removed, 1 kept, 0 failed · 30 minutes ago"])
        assert(recentLines(Array(jobs.prefix(1)), cleared: nil, now: now) == ["🗺️ ABC-1 · launched · 1 hour ago"])

        // Cloud Inbox base URL: a single trailing slash, or nil when missing or invalid.
        assert(inboxURL("https://inbox.example/hopper")?.absoluteString == "https://inbox.example/hopper/")
        assert(inboxURL("https://inbox.example/hopper/")?.absoluteString == "https://inbox.example/hopper/")
        assert(inboxURL("https://inbox.example/hopper///")?.absoluteString == "https://inbox.example/hopper/")
        assert(inboxURL("https://inbox.example:8443/hopper")?.absoluteString == "https://inbox.example:8443/hopper/")
        assert(inboxURL("https://inbox.example")?.absoluteString == "https://inbox.example/")
        assert(inboxURL("https://inbox.example/hopper")?.appending(path: "pool").absoluteString == "https://inbox.example/hopper/pool")
        assert(inboxURL(nil) == nil)
        assert(inboxURL("") == nil)
        assert(inboxURL("   ") == nil)
        assert(inboxURL("http://inbox.example/hopper") == nil)
        assert(inboxURL("file:///etc/passwd") == nil)
        assert(inboxURL("https:///hopper") == nil)
        assert(inboxURL("https://inbox.example/hopper?x=1") == nil)
        assert(inboxURL("https://inbox.example/hopper#top") == nil)
        assert(inboxURL("https://user:pass@inbox.example/hopper") == nil)

        // Deep Dives reports server status in status.json: serving, port-in-use, failed, absent or stale.
        func reports(_ json: String?, loaded: Bool = true) -> ReportsState {
            runnerState(json: json.map { Data($0.utf8) }, launchAgentLoaded: loaded, now: now).reports
        }
        assert(reports(idle) == .notServing)
        assert(reports(idle).line == "Deep Dives: not serving")
        assert(reports(nil, loaded: false) == .notServing)
        let serving = idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[],\"reports\":\"serving\"")
        let portInUse = idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[],\"reports\":\"port-in-use\"")
        let failedReports = idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[],\"reports\":\"failed\"")
        let nullReports = idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[],\"reports\":null")
        assert(reports(serving) == .serving)
        assert(reports(serving).line == "Deep Dives: serving")
        assert(reports(portInUse) == .portInUse)
        assert(reports(portInUse).line == "Deep Dives: not serving (port 8765 in use)")
        assert(reports(failedReports) == .notServing)
        assert(reports(nullReports) == .notServing)
        // Paused Runner still reports serving while its process is up.
        let pausedServing = serving.replacingOccurrences(of: "\"paused\":false", with: "\"paused\":true")
        let pausedStatus = runnerState(json: Data(pausedServing.utf8), launchAgentLoaded: true, now: now)
        assert(pausedStatus.state == .off && pausedStatus.reports == .serving)
        // Unloaded Runner stops reporting serving immediately, even while its last snapshot is still fresh.
        assert(reports(serving, loaded: false) == .notServing)
        assert(reports(portInUse, loaded: false) == .notServing)
        assert(runnerState(json: Data(serving.utf8), launchAgentLoaded: true, now: now) != runnerState(json: Data(serving.utf8), launchAgentLoaded: false, now: now))
        // Changing reports state changes RunnerStatus equality so the menu updates.
        assert(runnerState(json: Data(serving.utf8), launchAgentLoaded: true, now: now) != runnerState(json: Data(idle.utf8), launchAgentLoaded: true, now: now))
        assert(runnerState(json: Data(serving.utf8), launchAgentLoaded: true, now: now) != runnerState(json: Data(portInUse.utf8), launchAgentLoaded: true, now: now))
    }
}
