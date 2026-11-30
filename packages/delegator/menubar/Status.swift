import Foundation

struct RunnerSnapshot: Decodable {
    struct Inbox: Decodable, Equatable { let status: String; let lastOkAt: String? }
    struct Current: Decodable, Equatable { let identifier: String; let sessionId: String }
    struct Watch: Decodable, Equatable { let identifier: String; let since: String }
    struct Outcome: Decodable, Equatable { let identifier: String?; let outcome: String; let stage: String?; let time: String }

    let version: Int
    let updatedAt: String
    let inbox: Inbox
    let paused: Bool
    let current: Current?
    let watching: [Watch]
    let lastError: Outcome?
    let recent: [Outcome]
}

enum RunnerState: Equatable {
    case ready, working(String), waiting, turningOff, off, cloudInboxUnreachable
    case failed, starting

    var line: String {
        switch self {
        case .ready: "Runner ready"
        case .working(let id): "Working on \(id)"
        case .waiting: "Waiting for a PR"
        case .turningOff: "Turning off after the current job"
        case .off: "Off"
        case .cloudInboxUnreachable: "Can't reach Cloud Inbox"
        case .failed: "Last job failed"
        case .starting: "Starting Runner…"
        }
    }

    var badge: String? {
        switch self {
        case .ready, .waiting: nil
        case .working, .turningOff: "circle.fill"
        case .off: "pause.fill"
        case .cloudInboxUnreachable, .failed, .starting: "exclamationmark"
        }
    }
}

struct RunnerStatus: Equatable {
    let state: RunnerState
    let snapshot: RunnerSnapshot?

    var paused: Bool { snapshot?.paused ?? false }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.state == rhs.state &&
            lhs.snapshot?.current?.identifier == rhs.snapshot?.current?.identifier &&
            lhs.snapshot?.watching == rhs.snapshot?.watching &&
            lhs.snapshot?.lastError == rhs.snapshot?.lastError &&
            lhs.snapshot?.recent == rhs.snapshot?.recent
    }
}

func runnerState(json: Data?, launchAgentLoaded: Bool, now: Date) -> RunnerStatus {
    let snapshot = json.flatMap { try? JSONDecoder().decode(RunnerSnapshot.self, from: $0) }
    guard let snapshot, snapshot.version == 1,
          let updatedAt = isoDate(snapshot.updatedAt), now.timeIntervalSince(updatedAt) <= 30 else {
        return RunnerStatus(state: launchAgentLoaded ? .starting : .off, snapshot: nil)
    }
    return RunnerStatus(state: snapshot.state(paused: snapshot.paused), snapshot: snapshot)
}

extension RunnerSnapshot {
    func state(paused: Bool) -> RunnerState {
        if paused { return current == nil ? .off : .turningOff }
        if let current { return .working(current.identifier) }
        if inbox.status != "ok" { return .cloudInboxUnreachable }
        if !watching.isEmpty { return .waiting }
        if lastError != nil { return .failed }
        return .ready
    }
}

/// Each stage's emoji: the same set as GLOSSARY.md's **Stage** and the Runner's `STAGES`.
let stageEmoji = ["refine": "🗺️", "implement": "🛠️", "closeout": "🧹"]

/// A Recent row: the job's stage emoji when its record has one, then its issue, outcome and time.
func recentLine(_ entry: RunnerSnapshot.Outcome, now: Date) -> String {
    let line = "\(entry.identifier ?? "Unknown") · \(entry.outcome) · \(relativeTime(entry.time, now: now))"
    return entry.stage.flatMap { stageEmoji[$0] }.map { "\($0) \(line)" } ?? line
}

/// A fixed string, worked out once per render. `Text(date, style: .relative)` must not be used in the menu:
/// its self-scheduled updates re-render the `.menu` MenuBarExtra in a loop and crash the app.
func relativeTime(_ iso: String, now: Date) -> String {
    isoDate(iso).map { RelativeDateTimeFormatter().localizedString(for: $0, relativeTo: now) } ?? iso
}

func isoDate(_ value: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    if let date = formatter.date(from: value) { return date }
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: value)
}

/// `GET /pool`: each machine's latest `status.json`, as its Runner last sent it, plus the jobs waiting for a claim.
struct Pool: Decodable {
    struct Machine: Decodable {
        struct Snapshot: Decodable { let paused: Bool?; let current: Current? }
        struct Current: Decodable { let identifier: String }
        let name: String
        let online: Bool
        let snapshot: Snapshot?
    }
    let queueDepth: Int
    let machines: [Machine]
}

/// The Pool section's lines: one per machine (working, idle, off or offline), then the jobs waiting.
/// Nil when the response isn't a pool.
func poolLines(json: Data) -> [String]? {
    guard let pool = try? JSONDecoder().decode(Pool.self, from: json) else { return nil }
    let machines = pool.machines.map { machine in
        guard machine.online, let snapshot = machine.snapshot else { return "\(machine.name) · offline" }
        if let current = snapshot.current { return "\(machine.name) · working · \(current.identifier)" }
        return "\(machine.name) · \(snapshot.paused == true ? "off" : "idle")"
    }
    let waiting = pool.queueDepth == 0 ? "No jobs waiting" : "\(pool.queueDepth) job\(pool.queueDepth == 1 ? "" : "s") waiting"
    return machines + [waiting]
}

/// The Models section's choices: `config.json`'s model names and the one each level uses. Nil when the config has neither.
struct ModelRouting: Equatable {
    let models: [String]
    let levels: [String: String]
}

func modelRouting(json: Data) -> ModelRouting? {
    guard let config = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
          let models = config["models"] as? [String: Any], !models.isEmpty,
          let levels = config["levels"] as? [String: String] else { return nil }
    return ModelRouting(models: models.keys.sorted(), levels: levels)
}

/// `config.json` with only `levels.<level>` set to a configured model; every other key is kept. Nil when that can't be done.
func settingLevel(_ level: String, to model: String, in json: Data) -> Data? {
    guard var config = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
          let models = config["models"] as? [String: Any], models[model] != nil,
          var levels = config["levels"] as? [String: Any] else { return nil }
    levels[level] = model
    config["levels"] = levels
    return try? JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
}

/// One row of the Runner's `--list-finished-worktrees` or `--remove-finished-worktrees` output.
struct FinishedWorktree: Decodable {
    let name: String
    let repo: String
    let outcome: String?
    let reason: String?

    var line: String { repo.isEmpty ? name : "\(repo) · \(name)" }
}

/// What a click on Clear finished worktrees shows once the list mode ends.
enum ClearList: Equatable {
    case confirm(title: String, lines: [String])
    case nothing
    case failed(String)

    var title: String {
        switch self {
        case .confirm(let title, _): title
        case .nothing: "Nothing to clear"
        case .failed: "Couldn't clear finished worktrees"
        }
    }

    var detail: String {
        switch self {
        case .confirm: "Each one's archive script runs first, and its local branch is deleted only if it merged."
        case .nothing: "No worktree on this Mac belongs to a finished issue."
        case .failed(let reason): reason
        }
    }
}

/// The list mode's stdout, or its error when it exited non-zero, as the dialog to show.
func clearList(output: String, error: String) -> ClearList {
    guard error.isEmpty else { return .failed(clearProblem(error)) }
    guard let list = try? JSONDecoder().decode([FinishedWorktree].self, from: Data(output.utf8)) else {
        return .failed("The Runner sent no worktree list.")
    }
    if list.isEmpty { return .nothing }
    return .confirm(title: "Clear \(list.count) finished worktree\(list.count == 1 ? "" : "s")?", lines: list.map(\.line))
}

/// The Runner says `factory-runner: <reason>; nothing removed` when Orca or Cloud Inbox can't answer.
private func clearProblem(_ error: String) -> String {
    let reasons = ["cloud-inbox-unreachable": "Can't reach Cloud Inbox.", "orca-unreachable": "Can't reach Orca."]
    guard let match = error.firstMatch(of: #/^factory-runner: (.+); nothing removed$/#) else { return error }
    return "\(reasons[String(match.1)] ?? String(match.1)) Nothing was removed."
}

/// What the app shows when the remove mode ends.
struct ClearOutcome: Equatable {
    let title: String
    let detail: String
}

/// The remove mode's stdout, or its error when it exited non-zero: the removed and failed counts, then why each failure failed.
func clearOutcome(output: String, error: String) -> ClearOutcome {
    guard error.isEmpty, let results = try? JSONDecoder().decode([FinishedWorktree].self, from: Data(output.utf8)) else {
        let list = clearList(output: output, error: error)
        return ClearOutcome(title: list.title, detail: list.detail)
    }
    let count = { (outcome: String) in results.filter { $0.outcome == outcome }.count }
    let removed = count("removed"), kept = count("kept")
    let failures = results.filter { $0.outcome == "failed" }.map { "\($0.line): \($0.reason ?? "unknown")" }
    return ClearOutcome(
        title: "Removed \(removed) worktree\(removed == 1 ? "" : "s"), \(failures.count) failed",
        detail: ((kept == 0 ? [] : ["Kept \(kept) that \(kept == 1 ? "is" : "are") no longer finished."]) + failures).joined(separator: "\n"))
}

/// runner.log's `worktrees-cleared` entry: one run of the remove mode.
struct ClearedRun: Decodable, Equatable {
    let removed: Int
    let kept: Int
    let failed: Int
    let time: String
}

/// The latest `worktrees-cleared` entry in runner.log's text; entries from before the counts were numbers are skipped.
func lastClearedRun(log: Data) -> ClearedRun? {
    struct Entry: Decodable { let outcome: String? }
    for line in log.split(separator: UInt8(ascii: "\n")).reversed() {
        guard (try? JSONDecoder().decode(Entry.self, from: line))?.outcome == "worktrees-cleared",
              let run = try? JSONDecoder().decode(ClearedRun.self, from: line) else { continue }
        return run
    }
    return nil
}

/// The Recent menu: the Runner's recent jobs and the last clearing run, oldest first.
func recentLines(_ recent: [RunnerSnapshot.Outcome], cleared: ClearedRun?, now: Date) -> [String] {
    var rows = recent.map { (time: isoDate($0.time) ?? .distantPast, line: recentLine($0, now: now)) }
    if let cleared {
        rows.append((isoDate(cleared.time) ?? .distantPast,
                     "Cleared worktrees · \(cleared.removed) removed, \(cleared.kept) kept, \(cleared.failed) failed · \(relativeTime(cleared.time, now: now))"))
    }
    return rows.enumerated().sorted { ($0.element.time, $0.offset) < ($1.element.time, $1.offset) }.map(\.element.line)
}
