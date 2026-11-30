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
        assert(line(idle.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"DO-1535\",\"sessionId\":\"s1\"}")) == "Working on DO-1535")
        assert(line(idle.replacingOccurrences(of: "\"watching\":[]", with: "\"watching\":[{\"identifier\":\"DO-1535\",\"since\":\"2026-01-15T07:00:00Z\"}]")) == "Waiting for a PR")
        let off = idle.replacingOccurrences(of: "\"paused\":false", with: "\"paused\":true")
        assert(line(off) == "Off")
        assert(line(off.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"DO-1535\",\"sessionId\":\"s1\"}")) == "Turning off after the current job")
        assert(line(idle.replacingOccurrences(of: "\"status\":\"ok\"", with: "\"status\":\"unreachable\"")) == "Can't reach Cloud Inbox")
        assert(line(idle.replacingOccurrences(of: "\"lastError\":null", with: "\"lastError\":{\"identifier\":\"DO-1535\",\"outcome\":\"failed\",\"time\":\"2026-01-15T08:00:00Z\"}")) == "Last job failed")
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
        {"identifier":null,"outcome":"job-failed","time":"2026-01-15T07:00:00Z"}]
        """)
        assert(runnerState(json: Data(recent.utf8), launchAgentLoaded: true, now: now).snapshot!.recent.map { recentLine($0, now: now) } == [
            "🗺️ ABC-1 · launched · 1 hour ago", "🛠️ ABC-2 · launched · 1 hour ago",
            "🧹 ABC-3 · closeout-launched · 1 hour ago", "Unknown · job-failed · 1 hour ago",
        ])

        // GET /pool, with the Runners' status.json snapshots as they arrive.
        let pool = """
        {"queueDepth":2,"machines":[
          {"name":"imac","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(idle.replacingOccurrences(of: "\"current\":null", with: "\"current\":{\"identifier\":\"DO-1535\",\"sessionId\":\"s1\"}"))},
          {"name":"laptop","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(idle)},
          {"name":"mini","online":true,"lastSeenAt":"2026-01-15T08:00:00Z","snapshot":\(off)},
          {"name":"old","online":false,"lastSeenAt":"2026-01-14T08:00:00Z","snapshot":\(idle)},
          {"name":"new","online":false,"lastSeenAt":null,"snapshot":null}
        ]}
        """
        assert(poolLines(json: Data(pool.utf8)) == [
            "imac · working · DO-1535", "laptop · idle", "mini · off", "old · offline", "new · offline", "2 jobs waiting",
        ])
        assert(poolLines(json: Data(#"{"queueDepth":1,"machines":[]}"#.utf8)) == ["1 job waiting"])
        assert(poolLines(json: Data(#"{"queueDepth":0,"machines":[{"name":"odd","online":true,"lastSeenAt":null,"snapshot":{}}]}"#.utf8)) == ["odd · idle", "No jobs waiting"])
        assert(poolLines(json: Data("<html>".utf8)) == nil)

        // config.json's model routing, read for the Models section and edited one level at a time.
        let config = #"{"inboxUrl":"https://inbox.example/delegator","bearerSecret":"s","paused":true,"allowedCreatorIds":["u1"],"models":{"Opus":{"agent":"claude","model":"opus"},"Luna":{"agent":"codex","model":"luna","effort":"high"}},"levels":{"light":"Luna","standard":"Opus","deep":"Opus"},"refineRepo":"owner/repo"}"#
        let routing = modelRouting(json: Data(config.utf8))!
        assert(routing.models == ["Luna", "Opus"])
        assert(routing.levels == ["light": "Luna", "standard": "Opus", "deep": "Opus"])
        assert(modelRouting(json: Data("{}".utf8)) == nil)
        let edited = settingLevel("deep", to: "Luna", in: Data(config.utf8))!
        let before = try! JSONSerialization.jsonObject(with: Data(config.utf8)) as! NSDictionary
        let after = try! JSONSerialization.jsonObject(with: edited) as! NSDictionary
        let expected = before.mutableCopy() as! NSMutableDictionary
        expected["levels"] = ["light": "Luna", "standard": "Opus", "deep": "Luna"]
        assert(after == expected)
        assert(modelRouting(json: edited)!.levels["deep"] == "Luna")
        assert(settingLevel("deep", to: "Unknown", in: Data(config.utf8)) == nil)
        assert(settingLevel("deep", to: "Luna", in: Data("[]".utf8)) == nil)
    }
}
