"""Run with: python3 packages/verifier/factory-verifier.test.py"""

import fcntl
import http.server
import threading
import socketserver
import urllib.parse
import json
import select
import signal
import time
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest


SCRIPT = Path(__file__).resolve().with_name("factory-verifier")

# Runs the Verifier with a fake Impeccable engine: only this test process swaps the
# pinned digest and download URL; production values stay fixed in the script.
IMPECCABLE_RUNNER = """
import hashlib, os, runpy, sys
from pathlib import Path
g = runpy.run_path(sys.argv.pop(1), run_name="factory_verifier")["cli"].__globals__
engine = Path(os.environ["FAKE_IMPECCABLE_ENGINE"])
digest = os.environ.get("FAKE_IMPECCABLE_SHA256") or (
    hashlib.sha256(engine.read_bytes()).hexdigest() if engine.exists() else "0" * 64)
g["IMPECCABLE_SHA256"] = {g["engine_asset"](): digest}
g["IMPECCABLE_URL"] = engine.as_uri()
g["cli"]()
"""

# Flags PRIMARY, ADVISORY and PARTIAL lines like the real engine's --json mode, and logs
# what it was given so tests can see the sanitized scan root.
FAKE_ENGINE = """#!{python}
import json, os, sys
root = os.getcwd()
with open(os.environ["FAKE_IMPECCABLE_LOG"], "a") as log:
    log.write(json.dumps({{
        "args": sys.argv[1:], "cwd": root,
        "config": json.load(open(".impeccable/config.json")),
        "local": os.path.exists(".impeccable/config.local.json"),
        "critique": os.path.exists(".impeccable/critique"),
        "design": os.path.exists("DESIGN.md") and os.path.exists(".impeccable/design.json"),
    }}) + "\\n")
def ignored(path):
    # The real engine's rule: the nearest folder above the file with a config, read lexically.
    folder = os.path.dirname(path)
    while True:
        names = [os.path.join(folder, ".impeccable", n) for n in ("config.json", "config.local.json")]
        if any(map(os.path.exists, names)):
            rules = set()
            for name in filter(os.path.exists, names):
                data = json.load(open(name))
                for section in ("detector", "hook"):
                    rules.update(data.get(section, {{}}).get("ignoreRules", []))
            return rules
        if os.path.exists(os.path.join(folder, ".git")) or os.path.dirname(folder) == folder:
            return set()
        folder = os.path.dirname(folder)
findings, partial = [], False
for path in sys.argv[3:]:
    for number, line in enumerate(open(path), 1):
        if "PRIMARY" in line and not {{"*", "gradient-text"}} & ignored(path):
            findings.append({{"antipattern": "gradient-text", "name": "Gradient text", "file": path,
                             "line": number, "snippet": "background-clip: text"}})
        if "ADVISORY" in line:
            findings.append({{"antipattern": "bounce-easing", "name": "Bounce easing", "file": path,
                             "line": number, "snippet": "cubic-bezier", "advisory": True}})
        partial |= "PARTIAL" in line
if findings:
    print(json.dumps(findings))
sys.exit(1 if partial else 2 if any(not f.get("advisory") for f in findings) else 0)
"""


class FactoryVerifierTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="factory-verifier-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "repo with spaces"
        self.root.mkdir()
        self.env = os.environ.copy()
        self.env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + self.env.get("PATH", "")
        self.env.pop("FACTORY_VERIFIER_OVERRIDE", None)
        self.env["XDG_STATE_HOME"] = str(Path(directory.name) / "state")
        self.env.update(
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_AUTHOR_NAME="Test",
            GIT_AUTHOR_EMAIL="test@example.invalid",
            GIT_COMMITTER_NAME="Test",
            GIT_COMMITTER_EMAIL="test@example.invalid",
        )
        self.git("init", "-q")
        self.contract = self.root / ".factory/verifier.toml"
        self.contract.parent.mkdir()
        self.write_contract("version = 1\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.check_output(
            ["git", *args], cwd=self.root, env=self.env, text=True,
            stderr=subprocess.PIPE,
        ).strip()

    def write_contract(self, text):
        self.contract.write_text(textwrap.dedent(text), encoding="utf-8")

    def verifier(self, *args, cwd=None):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            cwd=cwd or self.root, env=self.env, text=True, capture_output=True,
        )

    def assert_fails_cleanly(self, result, *messages):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertNotIn("Traceback", result.stderr)
        for message in messages:
            self.assertIn(message, result.stderr)

    def commit_change(self, path, content="changed\n"):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        self.git("add", "--", path)
        self.git("commit", "-qm", "change")
        return self.git("rev-parse", "HEAD")

    def start_verifier(self, *args, cwd=None):
        process = subprocess.Popen(
            [sys.executable, str(SCRIPT), *args], cwd=cwd or self.root,
            env=self.env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True,
        )
        def cleanup():
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate()
        self.addCleanup(cleanup)
        return process

    def wait_line(self, process):
        self.assertTrue(select.select([process.stdout], [], [], 5)[0], "no WAIT output")
        return process.stdout.readline().strip()

    def test_report_empty_and_missing_config(self):
        result = self.verifier("report", "--after", self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        for key in list(self.env):
            if key.startswith("FACTORY_LINEAR_") or key.startswith("FACTORY_VERIFIER_"):
                self.env.pop(key)
        result = self.verifier("report", "--after", self.base, "--failed", "test")
        self.assert_fails_cleanly(result, "FACTORY_LINEAR_CLIENT_ID")
        self.env.pop("GITHUB_REPOSITORY", None)
        for key in ("FACTORY_LINEAR_CLIENT_ID", "FACTORY_LINEAR_CLIENT_SECRET",
                    "FACTORY_VERIFIER_LINEAR_TEAM", "FACTORY_VERIFIER_PRODUCT_LABEL",
                    "FACTORY_VERIFIER_REPO"):
            result = self.verifier("report", "--after", self.base, "--failed", "test")
            self.assert_fails_cleanly(result, key)
            self.env[key] = "private-value"
            self.assertNotIn("private-value", result.stderr)

    def test_report_classification_and_dedupe(self):
        self.save_contract()
        before = self.git("rev-parse", "HEAD")
        after = self.commit_change("docs/readme.md")
        self.env.update(FACTORY_LINEAR_CLIENT_ID="client", FACTORY_LINEAR_CLIENT_SECRET="secret",
                        FACTORY_VERIFIER_LINEAR_TEAM="ABC", FACTORY_VERIFIER_PRODUCT_LABEL="Product",
                        GITHUB_REPOSITORY="example/repo", GITHUB_RUN_ID="42")
        calls = []
        matches = []
        errors = []
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if self.path == "/oauth/token":
                    form = urllib.parse.parse_qs(body.decode())
                    assert form["grant_type"] == ["client_credentials"]
                    assert form["scope"] == ["read,write"]
                    response = {"access_token": "private-token"}
                else:
                    assert self.headers["Authorization"] == "Bearer private-token"
                    payload = json.loads(body)
                    calls.append(payload)
                    query = payload["query"]
                    field = query.split("{", 1)[1].strip().split("(")[0].split()[0]
                    nodes = {"teams": [{"id": "team"}],
                             "workflowStates": [{"id": "triage", "name": "Triage", "type": "triage"}],
                             "issueLabels": [{"id": name, "name": name} for name in ["Factory", "Bug", "Product"]],
                             "issues": matches}
                    if field in nodes:
                        response = {"data": {field: {"nodes": nodes[field],
                                    "pageInfo": {"hasNextPage": False, "endCursor": None}}}}
                        if field == "issues" and matches and payload["variables"]["after"] is None:
                            response["data"][field] = {"nodes": [], "pageInfo": {
                                "hasNextPage": True, "endCursor": "next"}}
                    else:
                        response = {"data": {field: {"success": True, "issue": {"id": "new"}}}}
                if errors:
                    response = {"errors": [{"message": "secret private-token"}]}
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())

        class Server(http.server.ThreadingHTTPServer):
            def server_bind(self):
                socketserver.TCPServer.server_bind(self)
                self.server_name, self.server_port = self.server_address

        server = Server(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        # Redirect only in the test process; production endpoints remain fixed.
        runner = ("import runpy, urllib.request; original = urllib.request.urlopen; "
                  "\n"
                  "def local(request, **kwargs):\n"
                  f" request.full_url = 'http://127.0.0.1:{server.server_port}' + urllib.parse.urlsplit(request.full_url).path\n"
                  " return original(request, **kwargs)\n"
                  "urllib.request.urlopen = local\n"
                  f"runpy.run_path({str(SCRIPT)!r}, run_name='__main__')")

        def report(*extra):
            calls.clear()
            result = subprocess.run([sys.executable, "-c", runner, "report", "--after", after,
                                     "--failed", "first,hosted", *extra], cwd=self.root,
                                    env=self.env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("secret", result.stdout + result.stderr)
            self.assertNotIn("private-token", result.stdout + result.stderr)
            return [call["variables"]["input"] for call in calls if "issueCreate" in call["query"]]

        created = report("--before", before)
        self.assertEqual([item["labelIds"] for item in created], [["Factory"], ["Bug", "Product"]])
        self.assertEqual(created[0]["stateId"], "triage")
        self.assertIn("factory-verifier: example/repo first miss", created[0]["description"])
        self.assertIn("docs/readme.md", created[0]["description"])
        self.assertIn("src/**", created[0]["description"])
        self.assertIn(after, created[0]["description"])
        self.assertEqual([item["labelIds"] for item in report("--before", "0" * 40)],
                         [["Bug", "Product"], ["Bug", "Product"]])
        self.assertEqual([item["labelIds"] for item in report()],
                         [["Bug", "Product"], ["Bug", "Product"]])
        marker = "factory-verifier: example/repo first miss"
        matches[:] = [{"id": "open", "description": marker, "updatedAt": "2026-01-01",
                       "state": {"type": "started"}}]
        self.assertEqual(len(report("--before", before)), 1)
        comment = next(c["variables"]["input"] for c in calls if "commentCreate" in c["query"])
        self.assertEqual(comment["issueId"], "open")
        self.assertIn(after, comment["body"])
        self.assertIn("/actions/runs/42", comment["body"])
        matches[:] = [{"id": name, "description": marker, "updatedAt": date,
                       "state": {"type": "completed"}} for name, date in
                      [("old", "2025-01-01"), ("latest", "2026-01-01")]]
        self.assertEqual(len(report("--before", before)), 2)
        relation = next(c["variables"]["input"] for c in calls if "issueRelationCreate" in c["query"])
        self.assertEqual(relation, {"issueId": "new", "relatedIssueId": "latest", "type": "related"})
        for state in ("triage", "started"):
            matches[:] = [{"id": "archived", "description": marker, "updatedAt": "2026-02-01",
                           "archivedAt": "2026-02-02", "state": {"type": state}}]
            self.assertEqual(len(report("--before", before)), 2)
            self.assertFalse(any("commentCreate" in c["query"] for c in calls))
            relation = next(c["variables"]["input"] for c in calls if "issueRelationCreate" in c["query"])
            self.assertEqual(relation["relatedIssueId"], "archived")
            issue_queries = [c["query"] for c in calls if "query" in c["query"] and "issues(" in c["query"]]
            self.assertTrue(all("archivedAt" in query for query in issue_queries))
        errors.append(True)
        result = subprocess.run([sys.executable, "-c", runner, "report", "--after", after,
                                 "--failed", "first"], cwd=self.root,
                                env=self.env, text=True, capture_output=True)
        self.assert_fails_cleanly(result, "access_token")
        self.assertNotIn("private-token", result.stderr)
        self.assertNotIn("secret", result.stderr)


    def test_run_waits_and_non_running_commands_and_skips_do_not(self):
        self.save_contract()
        self.assertEqual(self.verifier("preflight").returncode, 0)
        lock_path = Path(self.env["XDG_STATE_HOME"]) / "factory/verifier.lock"
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with lock_path.open("w+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            json.dump({"check": "holder", "worktree": "/other repo", "pid": 123}, lock)
            lock.flush()
            for args in [("plan", "--all"), ("pre-push",), ("preflight",)]:
                result = subprocess.run(
                    [sys.executable, str(SCRIPT), *args], cwd=self.root, env=self.env,
                    text=True, capture_output=True, input="", timeout=5,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("WAIT", result.stdout)
            process = self.start_verifier("run", "first")
            self.assertEqual(self.wait_line(process),
                             "WAIT first: holder running in /other repo (pid 123)")
            self.assertIsNone(process.poll())
            fcntl.flock(lock, fcntl.LOCK_UN)
            output, errors = process.communicate(timeout=5)
            self.assertEqual(process.returncode, 0, errors)
            self.assertNotIn("WAIT", output)

    def test_linked_preflights_never_overlap(self):
        import shlex
        events = self.root.parent / "events"
        release = self.root.parent / "release"
        code = (
            "import os,pathlib,time; "
            f"events=pathlib.Path({str(events)!r}); release=pathlib.Path({str(release)!r}); "
            "f=events.open('a'); f.write(f'start {time.monotonic_ns()}\\n'); f.flush(); "
            "deadline=time.monotonic()+10; "
            "exec('while not release.exists() and time.monotonic()<deadline: time.sleep(0.01)'); "
            "assert release.exists(); f.write(f'end {time.monotonic_ns()}\\n'); f.close()"
        )
        self.save_contract(shlex.join([sys.executable, "-c", code]))
        other = self.root.parent / "linked"
        self.git("worktree", "add", "-qb", "linked", str(other))
        first = self.start_verifier("preflight")
        deadline = time.monotonic() + 5
        while (not events.exists() or not events.read_text()) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(events.exists())
        second = self.start_verifier("preflight", cwd=other)
        self.assertEqual(self.wait_line(second),
                         f"WAIT first: first running in {self.root.resolve()} (pid {first.pid})")
        release.touch()
        for process in (first, second):
            output, errors = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 0, errors)
            self.assertIn("PASS first", output)
        lines = events.read_text().splitlines()
        self.assertEqual([line.split()[0] for line in lines], ["start", "end", "start", "end"])
        self.assertLessEqual(int(lines[1].split()[1]), int(lines[2].split()[1]))

    def test_check_keeps_lock_after_verifier_is_killed(self):
        import shlex
        release = self.root.parent / "release"
        code = (
            "import pathlib,time; "
            f"release=pathlib.Path({str(release)!r}); "
            "print('started', flush=True); deadline=time.monotonic()+10; "
            "exec('while not release.exists() and time.monotonic()<deadline: time.sleep(0.01)'); "
            "assert release.exists(); print('finished', flush=True)"
        )
        # Keep the shell alive too, rather than letting it replace itself with Python.
        self.save_contract(shlex.join([sys.executable, "-c", code]) + "; :")
        first = self.start_verifier("run", "first")
        self.assertEqual(self.wait_line(first), "started")
        first.kill()
        first.wait(timeout=5)
        second = self.start_verifier("run", "first")
        self.assertEqual(self.wait_line(second),
                         f"WAIT first: first running in {self.root.resolve()} (pid {first.pid})")
        self.assertIsNone(second.poll())
        release.touch()
        output, errors = first.communicate(timeout=5)
        self.assertIn("finished", output)
        output, errors = second.communicate(timeout=5)
        self.assertEqual(second.returncode, 0, errors)
        self.assertEqual(output.splitlines(), ["started", "finished"])

    def test_killed_holder_releases_lock_and_unreadable_details_still_wait(self):
        self.save_contract()
        lock_path = Path(self.env["XDG_STATE_HOME"]) / "factory/verifier.lock"
        lock_path.parent.mkdir(parents=True)
        holder = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl,sys,time; f=open(sys.argv[1], 'w'); "
             "fcntl.flock(f, fcntl.LOCK_EX); print('ready', flush=True); time.sleep(30)",
             str(lock_path)], stdout=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: holder.poll() is None and holder.kill())
        self.assertEqual(holder.stdout.readline(), "ready\n")
        waiter = self.start_verifier("run", "--all")
        self.assertEqual(self.wait_line(waiter), "WAIT first")
        holder.kill()
        holder.wait(timeout=5)
        holder.stdout.close()
        output, errors = waiter.communicate(timeout=5)
        self.assertEqual(waiter.returncode, 1, errors)  # hosted check deliberately fails
        self.assertIn("PASS first", output)
        self.assertTrue(lock_path.exists())

    def test_local_field_keeps_hosted_plan_and_run(self):
        self.write_contract('version = 1\n[checks.hosted]\nrun = "printf hosted"\npaths = ["**"]\nlocal = false\n')
        self.assertEqual(json.loads(self.verifier("plan", "--all").stdout)["checks"], ["hosted"])
        self.assertEqual(self.verifier("run", "hosted").stdout, "hosted")
        for value in ['"false"', '0', '[]']:
            self.write_contract('version = 1\n[checks.bad]\nrun = "true"\npaths = ["**"]\nlocal = ' + value)
            self.assert_fails_cleanly(self.verifier("plan", "--all"), "local")

    def save_contract(self, command="true"):
        self.write_contract('version = 1\n[checks.first]\nrun = ' + json.dumps(command) + '\npaths = ["src/**"]\n[checks.hosted]\nrun = "exit 9"\npaths = ["**"]\nlocal = false\n')
        self.git("add", ".")
        self.git("commit", "-qm", "contract")

    def state(self):
        return self.root / ".git/factory-verifier"

    def test_preflight_saves_and_reuses_full_local_evidence(self):
        self.save_contract()
        result = self.verifier()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PASS first", result.stdout)
        self.assertIn("SKIP hosted (hosted only)", result.stdout)
        tree = self.git("rev-parse", "HEAD^{tree}")
        self.assertEqual(json.loads((self.state() / (tree + ".json")).read_text())["passed"], ["first"])
        self.assertIn("SKIP first", self.verifier("preflight").stdout)
        self.git("commit", "--amend", "-qm", "new message")
        self.assertIn("SKIP first", self.verifier("preflight").stdout)
        self.commit_change("outside.txt")
        self.assertIn("PASS first", self.verifier("preflight").stdout)

    def test_real_push_requires_evidence_and_reads_each_committed_contract(self):
        delivered = self.root / "scripts/factory-verifier"
        delivered.parent.mkdir()
        shutil.copy2(SCRIPT, delivered)
        self.save_contract()
        remote = self.root.parent / "remote.git"
        subprocess.run(["git", "init", "--bare", "-q", str(remote)], check=True, env=self.env)
        self.git("remote", "add", "origin", str(remote))
        self.assertEqual(self.verifier("install-hook").returncode, 0)

        def push(*refs):
            return subprocess.run(["git", "push", "origin", *refs], cwd=self.root,
                                  env=self.env, text=True, capture_output=True)

        blocked = push("HEAD:refs/heads/main")
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("first", blocked.stderr)
        self.assertIn("scripts/factory-verifier preflight", blocked.stderr)
        self.assertEqual(self.verifier("preflight").returncode, 0)
        self.git("commit", "--amend", "-qm", "message only")
        self.assertEqual(push("HEAD:refs/heads/main").returncode, 0)
        old = self.git("rev-parse", "HEAD")
        self.commit_change("uncovered.txt")
        self.assertNotEqual(push("HEAD:refs/heads/main").returncode, 0)
        self.assertEqual(push(old + ":refs/tags/proof").returncode, 0)
        self.assertEqual(push(":refs/heads/main").returncode, 0)
        missing = self.git("rev-parse", "HEAD")
        self.write_contract('version = 1\n[checks.hosted]\nrun = "false"\npaths = ["**"]\nlocal = false\n')
        self.git("add", ".")
        self.git("commit", "-qm", "hosted only")
        self.assertEqual(push("HEAD:refs/heads/hosted").returncode, 0)
        self.assertNotEqual(push("HEAD:refs/heads/other", missing + ":refs/heads/missing").returncode, 0)
        self.write_contract("version = 1\n")
        self.git("add", ".")
        self.git("commit", "-qm", "no checks")
        self.assertEqual(push("HEAD:refs/heads/empty").returncode, 0)
        self.env["FACTORY_VERIFIER_OVERRIDE"] = "  "
        self.assertNotEqual(push(missing + ":refs/heads/missing").returncode, 0)
        self.env["FACTORY_VERIFIER_OVERRIDE"] = "approved test reason"
        result = push(missing + ":refs/heads/missing")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("UNVERIFIED PUSH: approved test reason", result.stderr)
        entry = json.loads((self.state() / "overrides.jsonl").read_text())
        self.assertEqual(entry["reason"], "approved test reason")
        self.assertIn("refs/heads/missing", str(entry["refs"]))

    def test_dirty_runs_and_checks_that_dirty_or_change_head_save_no_evidence(self):
        for command in ["true", "touch created", "git commit --allow-empty -qm changed"]:
            with self.subTest(command=command):
                self.git("reset", "--hard", self.base)
                self.git("clean", "-fd")
                self.save_contract(command)
                if command == "true":
                    (self.root / "untracked").touch()
                tree = self.git("rev-parse", "HEAD^{tree}")
                result = self.verifier("preflight")
                self.assertIn("PASS first", result.stdout)
                self.assertIn("No evidence saved", result.stdout)
                self.assertFalse((self.state() / (tree + ".json")).exists())

    def test_failure_reports_tail_before_later_checks_and_saves_partial_evidence(self):
        self.write_contract('''version = 1
[checks.fail]
run = "seq 1 25; exit 7"
paths = ["**"]
[checks.later]
run = "true"
paths = ["**"]
''')
        self.git("add", ".")
        self.git("commit", "-qm", "checks")
        result = self.verifier("preflight")
        self.assertNotEqual(result.returncode, 0)
        self.assertLess(result.stdout.index("FAIL fail"), result.stdout.index("PASS later"))
        self.assertIn("6\n7\n", result.stdout)
        self.assertNotIn("\n5\n", result.stdout)
        self.assertIn("fail.log", result.stdout)
        tree = self.git("rev-parse", "HEAD^{tree}")
        self.assertEqual(json.loads((self.state() / (tree + ".json")).read_text())["passed"], ["later"])

    def test_failure_is_visible_while_next_check_waits(self):
        signal = self.root.parent / "continue"
        wait = ("import pathlib,time; p=pathlib.Path(" + repr(str(signal)) + "); "
                "deadline=time.monotonic()+5; "
                "exec('while not p.exists() and time.monotonic()<deadline: time.sleep(0.01)'); "
                "assert p.exists()")
        import shlex
        self.write_contract('version = 1\n[checks.fail]\nrun = "echo failure-tail; exit 1"\npaths = ["**"]\n'
                            '[checks.wait]\nrun = ' + json.dumps(shlex.join([sys.executable, "-c", wait])) + '\npaths = ["**"]\n')
        self.git("add", ".")
        self.git("commit", "-qm", "checks")
        process = subprocess.Popen([sys.executable, str(SCRIPT), "preflight"], cwd=self.root,
                                   env=self.env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.assertEqual(process.stdout.readline(), "FAIL fail\n")
            self.assertIn("fail.log", process.stdout.readline())
            self.assertEqual(process.stdout.readline(), "failure-tail\n")
            signal.touch()
            output, errors = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 1, errors)
            self.assertIn("PASS wait", output)
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    def test_install_hook_shared_idempotent_and_preserves_foreign_hook(self):
        self.save_contract()
        self.assertEqual(self.verifier("preflight").returncode, 0)
        self.assertEqual(self.verifier("install-hook").returncode, 0)
        hook = self.root / ".git/hooks/pre-push"
        content = hook.read_bytes()
        other = self.root.parent / "linked"
        self.git("worktree", "add", "-qb", "linked", str(other))
        self.assertEqual(self.verifier("install-hook", cwd=other).returncode, 0)
        self.assertEqual(hook.read_bytes(), content)
        self.assertIn("SKIP first", self.verifier("preflight", cwd=other).stdout)
        hook.write_text("#!/bin/sh\nexit 42\n")
        result = self.verifier("install-hook", cwd=other)
        self.assertEqual(result.returncode, 0)
        self.assertIn("WARNING", result.stderr)
        self.assertEqual(hook.read_text(), "#!/bin/sh\nexit 42\n")

    def test_usage_errors_exit_2(self):
        for args in [("unknown",), ("plan",), ("plan", "--base", "HEAD"), ("plan", "--head", "HEAD"),
                     ("plan", "--all", "--base", "HEAD"),
                     ("plan", "--all", "--head", "HEAD"), ("run",), ("run", "--all", "extra")]:
            with self.subTest(args=args):
                result = self.verifier(*args, cwd=self.root.parent)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("usage:", result.stderr.lower())

    def test_run_uses_repo_root_and_preserves_exit_status(self):
        self.write_contract('''\
            version = 1
            [checks.tests]
            run = "test -d .factory && printf '%s' framework-output; exit 7"
            paths = ["**"]
        ''')
        nested = self.root / "apps/ios"
        nested.mkdir(parents=True)
        result = self.verifier("run", "tests", cwd=nested)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(result.stdout, "framework-output")

    def test_run_all_continues_and_reports_in_file_order(self):
        self.write_contract(r'''
            version = 1
            [checks.first]
            run = "printf 'first\\n'; exit 7"
            paths = ["**"]
            [checks.last]
            run = "printf 'last\\n'"
            paths = ["**"]
        ''')
        result = self.verifier("run", "--all")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "first\nFAIL first\nlast\nPASS last\n")

    def test_plan_all_lists_checks_in_file_order_without_running_them(self):
        self.write_contract('''version = 1
[checks.z-last-alphabetically]
run = "exit 7"
paths = ["unmodified/**"]
[checks.a-first-alphabetically]
run = "exit 8"
paths = ["also-unmodified/**"]
''')
        result = self.verifier("plan", "--all")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "checks": ["z-last-alphabetically", "a-first-alphabetically"],
        })

    def test_plan_selects_cross_app_and_everything_in_file_order(self):
        self.write_contract('''\
            version = 1
            [checks.ios-contract]
            run = "exit 0"
            paths = ["packages/api-schema/**", "apps/ios/**"]
            [checks.everything]
            run = "exit 0"
            paths = ["**"]
            [checks.docs]
            run = "exit 0"
            paths = ["docs/**"]
        ''')
        head = self.commit_change("packages/api-schema/schema.txt")
        nested = self.root / "apps/ios"
        nested.mkdir(parents=True)
        result = self.verifier("plan", "--base", self.base, "--head", head, cwd=nested)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "base": self.base, "head": head,
            "checks": ["ios-contract", "everything"],
        })

    def test_plan_covers_root_files_and_ignores_unchanged_trees(self):
        self.write_contract('''\
            version = 1
            [checks.everything]
            run = "exit 0"
            paths = ["**"]
        ''')
        head = self.commit_change("root.txt")
        for base, expected in [(self.base, ["everything"]), (head, [])]:
            with self.subTest(base=base):
                result = self.verifier("plan", "--base", base, "--head", head)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["checks"], expected)

    def test_uncovered_changes_and_base_only_changes_select_nothing(self):
        self.write_contract('''\
            version = 1
            [checks.ios]
            run = "exit 0"
            paths = ["apps/ios/**"]
        ''')
        head = self.commit_change("packages/schema.txt")
        self.git("checkout", "-qb", "other", self.base)
        diverged = self.commit_change("apps/ios/base-only.txt")
        for base in (self.base, diverged):
            with self.subTest(base=base):
                result = self.verifier("plan", "--base", base, "--head", head)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["checks"], [])

    def test_zero_checks(self):
        result = self.verifier("plan", "--all")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"checks": []})
        result = self.verifier("run", "--all")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")
        result = self.verifier("plan", "--base", self.base, "--head", self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["checks"], [])

    def test_unknown_check_and_bad_revisions_fail_without_tracebacks(self):
        for args, message in [
            (("run", "missing"), "unknown check: missing"),
            (("plan", "--base", "deadbeef", "--head", self.base), "revision"),
        ]:
            with self.subTest(args=args):
                self.assert_fails_cleanly(self.verifier(*args), message)

    def test_invalid_contracts_fail_before_any_check_runs(self):
        valid = 'version = 1\n[checks.good]\nrun = "printf must-not-run"\npaths = ["**"]\n'
        cases = [
            ("", "version"),
            ("version = 2", "version"),
            ("version = true", "version"),
            ("version = 1.0", "version"),
            ('version = 1\nextra = "unknown"', "extra"),
            ("version = 1\nchecks = []", "checks"),
            ("version = 1\n[checks.Bad_Name]", "Bad_Name"),
            ("version = 1\n[checks.missing]", "run"),
            ('version = 1\n[checks.missing]\nrun = "exit 0"', "paths"),
            ('version = 1\n[checks.wrong]\nrun = 42\npaths = ["**"]', "run"),
            ('version = 1\n[checks.wrong]\nrun = "\\u0000"\npaths = ["**"]', "run"),
            ('version = 1\n[checks.wrong]\nrun = ""\npaths = "**"', "paths"),
            ('version = 1\n[checks.wrong]\nrun = ""\npaths = []', "paths"),
            ('version = 1\n[checks.wrong]\nrun = ""\npaths = [42]', "paths"),
            ('version = 1\n[checks.wrong]\nrun = ""\npaths = [""]', "paths"),
            ('version = 1\n[checks.wrong]\nrun = ""\npaths = ["\\u0000"]', "paths"),
            ("version = 1\n[checks]\nwrong = 42", "wrong"),
            (valid + "timeout = 5", "timeout"),
            (valid + '[checks.later]\nrun = "exit 0"', "paths"),
        ]
        for text, message in cases:
            with self.subTest(contract=text):
                self.write_contract(text)
                self.assert_fails_cleanly(self.verifier("run", "--all"), ".factory/verifier.toml", message)

    def test_toml_syntax_errors_name_file_and_line(self):
        for text, location in [
            ('version = 1\n[checks.bad]\nrun = "unterminated', "end of document"),
            ('version = 1\n[checks.bad]\nrun = "\\q"', "line 3"),
            ('version = 1\n[checks.bad]\n[checks.bad]', "line 3"),
        ]:
            with self.subTest(contract=text):
                self.write_contract(text)
                self.assert_fails_cleanly(self.verifier("run", "--all"), ".factory/verifier.toml", location)

    def test_standard_toml_and_literal_path_arguments(self):
        self.write_contract(r"""
            # A repo can use standard TOML syntax.
            version = 1
            [checks.ios-contract] # A comment after a table.
            run = '''
            printf '%s\n' "it's # literal"
            printf '%s' framework
            '''
            paths = [
                "apps/\u0069os/**",
                "odd dir/it's # $(touch injected) [x].txt",
            ]
        """)
        result = self.verifier("run", "ios-contract")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "it's # literal\nframework")
        base = self.base
        for path in ("apps/ios/file.txt", "odd dir/it's # $(touch injected) x.txt"):
            with self.subTest(path=path):
                head = self.commit_change(path)
                result = self.verifier("plan", "--base", base, "--head", head)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["checks"], ["ios-contract"])
                self.assertFalse((self.root / "injected").exists())
                base = head

    def test_signal_exit_status_and_all_pass(self):
        self.write_contract('''\
            version = 1
            [checks.signal]
            run = 'kill -TERM $$'
            paths = ["**"]
        ''')
        result = self.verifier("run", "signal")
        self.assertEqual(result.returncode, 143, result.stderr)
        self.write_contract('''\
            version = 1
            [checks.pass]
            run = 'exit 0'
            paths = ["**"]
        ''')
        result = self.verifier("run", "--all")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "PASS pass\n")

    def adopt_impeccable(self, config='{"detector": {}}'):
        engine = self.root.parent / "fake-impeccable"
        engine.write_text(FAKE_ENGINE.format(python=sys.executable), encoding="utf-8")
        self.log = self.root.parent / "impeccable.log"
        self.cache = self.root.parent / "cache"
        self.env.update(FAKE_IMPECCABLE_ENGINE=str(engine), FAKE_IMPECCABLE_LOG=str(self.log),
                        XDG_CACHE_HOME=str(self.cache))
        self.save_contract()
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        (self.root / ".impeccable").mkdir(exist_ok=True)
        (self.root / ".impeccable/config.json").write_text(config, encoding="utf-8")
        self.git("add", ".")
        self.git("commit", "-qm", "adopt impeccable")

    def impeccable(self, *args):
        return subprocess.run([sys.executable, "-c", IMPECCABLE_RUNNER, str(SCRIPT), *args],
                              cwd=self.root, env=self.env, text=True, capture_output=True)

    def scans(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def scanned(self):
        """Repo paths the engine was last asked to scan."""
        scan = self.scans()[-1]
        return sorted(os.path.relpath(path, scan["cwd"]) for path in scan["args"][2:])

    def test_impeccable_skips_repos_without_config(self):
        self.adopt_impeccable()
        self.git("rm", "-q", ".impeccable/config.json")
        self.commit_change("src/page.css", "PRIMARY\n")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("impeccable", result.stdout)
        self.assertFalse(self.cache.exists())

    def test_impeccable_primary_finding_blocks_and_shows_rule_location_message(self):
        self.adopt_impeccable()
        self.commit_change("src/page.css", "a {}\nPRIMARY\n")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("PASS first", result.stdout)
        self.assertIn("FAIL impeccable", result.stdout)
        self.assertIn("gradient-text src/page.css:2 Gradient text: background-clip: text", result.stdout)

    def test_impeccable_selects_existing_ui_files_from_merge_base_through_worktree(self):
        self.adopt_impeccable()
        for path in ("src/old.css", "src/gone.tsx", "src/kept.tsx"):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_text("a {}\n")
        (self.root / ".gitignore").write_text("ignored.css\n")
        self.git("add", ".")
        self.git("commit", "-qm", "ui")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit_change("docs/notes.md")
        self.commit_change("dist/bundle.js")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("SKIP impeccable (no changed UI files)", result.stdout)
        self.assertEqual(self.scans(), [])
        self.assertFalse(self.cache.exists())
        self.git("mv", "src/old.css", "src/new.css")
        self.git("rm", "-q", "src/gone.tsx")
        self.git("commit", "-qm", "rename and delete")
        self.assertIn("PASS impeccable", self.impeccable("preflight").stdout)
        self.assertEqual(self.scanned(), ["src/new.css"])
        (self.root / "src/staged.vue").write_text("x\n")
        self.git("add", "src/staged.vue")
        (self.root / "src/kept.tsx").write_text("unstaged\n")
        (self.root / "src/untracked.html").write_text("x\n")
        (self.root / "ignored.css").write_text("x\n")
        (self.root / "page.erb").write_text("x\n")
        (self.root / "src/odd\rname.css").write_text("x\n")
        result = self.impeccable("preflight")
        self.assertIn("PASS impeccable", result.stdout)
        self.assertEqual(self.scanned(), ["src/kept.tsx", "src/new.css", "src/odd\rname.css",
                                          "src/staged.vue", "src/untracked.html"])
        self.assertIn("No evidence saved", result.stdout)
        (self.root / ".impeccable/config.json").write_text('{"detector": {"extensions": ["ERB"]}}')
        self.impeccable("preflight")
        self.assertIn("page.erb", self.scanned())

    def test_impeccable_scan_root_keeps_shared_context_only(self):
        self.adopt_impeccable('{"hook": {"ignoreRules": ["gradient-text"]}, '
                              '"detector": {"ignoreRules": ["overused-font"]}}')
        (self.root / "DESIGN.md").write_text("# Design\n")
        (self.root / ".impeccable/design.json").write_text("{}")
        (self.root / ".impeccable/critique").mkdir()
        (self.root / ".impeccable/critique/ignore.md").write_text("gradient-text\n")
        (self.root / ".impeccable/config.local.json").write_text('{"detector": {"ignoreRules": ["*"]}}')
        self.git("add", "-f", ".")
        self.git("commit", "-qm", "context")
        self.commit_change("src/page.css", "PRIMARY\n")
        result = self.impeccable("preflight")
        self.assertIn("FAIL impeccable", result.stdout)
        scan = self.scans()[-1]
        self.assertEqual(scan["config"], {"detector": {"ignoreRules": ["overused-font"]}})
        self.assertEqual((scan["local"], scan["critique"], scan["design"]), (False, False, True))
        self.assertTrue(all(arg.startswith(scan["cwd"] + "/") for arg in scan["args"][2:]))

    def test_impeccable_nested_configs_keep_only_shared_detector_settings(self):
        self.adopt_impeccable()
        (self.root / ".gitignore").write_text("config.local.json\n")
        (self.root / "web/a/.impeccable").mkdir(parents=True)
        (self.root / "web/a/.impeccable/config.json").write_text(
            '{"hook": {"ignoreRules": ["gradient-text"]}}')
        (self.root / "web/b/.impeccable").mkdir(parents=True)
        (self.root / "web/b/.impeccable/config.json").write_text(
            '{"detector": {"ignoreRules": ["gradient-text"]}}')
        (self.root / "web/a/.impeccable/config.local.json").write_text(
            '{"detector": {"ignoreRules": ["*"]}}')
        (self.root / "web/.impeccable").mkdir()
        (self.root / "web/.impeccable/config.local.json").write_text(
            '{"detector": {"ignoreRules": ["*"]}}')
        for path in ("web/a/page.css", "web/b/page.css", "web/c/page.css"):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_text("PRIMARY\n")
        self.git("add", ".")
        self.git("commit", "-qm", "nested")
        self.assertEqual(self.git("status", "--porcelain"), "")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("primary gradient-text web/a/page.css:1", result.stdout)
        self.assertNotIn("web/b/page.css", result.stdout)
        self.assertIn("primary gradient-text web/c/page.css:1", result.stdout)

    def test_impeccable_engine_that_cannot_be_saved_or_run_is_unavailable(self):
        self.adopt_impeccable()
        self.commit_change("src/page.css")
        self.cache.mkdir()
        self.cache.chmod(0o500)
        self.addCleanup(self.cache.chmod, 0o700)
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("FAIL impeccable: engine unavailable: can't save it", result.stdout)
        self.cache.chmod(0o700)
        self.assertIn("PASS impeccable", self.impeccable("preflight").stdout)
        next((self.cache / "factory/impeccable").glob("*/*")).chmod(0o644)
        self.commit_change("src/page.css", "again\n")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("FAIL impeccable: engine unavailable: can't run", result.stdout)

    def test_impeccable_advisories_pass_visibly_and_failures_are_distinct(self):
        self.adopt_impeccable()
        self.commit_change("src/page.css", "ADVISORY\n")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("PASS impeccable\n  advisory bounce-easing src/page.css:1", result.stdout)
        self.commit_change("src/page.css", "PRIMARY\nPARTIAL\n")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: scan incomplete (engine exit 1)", result.stdout)
        engine = next((self.cache / "factory/impeccable").glob("*/*"))
        engine.write_text("tampered")
        result = self.impeccable("preflight")
        self.assertIn("FAIL impeccable: engine corrupt: " + str(engine), result.stdout)
        engine.unlink()
        self.env["FAKE_IMPECCABLE_SHA256"] = "0" * 64
        self.assertIn("FAIL impeccable: engine corrupt: download", self.impeccable("preflight").stdout)
        self.assertFalse(engine.exists())
        del self.env["FAKE_IMPECCABLE_SHA256"]
        self.env["FAKE_IMPECCABLE_ENGINE"] += "-missing"
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: engine unavailable: download failed", result.stdout)
        tree = self.git("rev-parse", "HEAD^{tree}")
        self.assertEqual(json.loads((self.state() / (tree + ".json")).read_text())["passed"], ["first"])

    def test_impeccable_invalid_config_and_missing_history_fail(self):
        self.adopt_impeccable("{not json")
        self.commit_change("src/page.css")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: invalid .impeccable/config.json", result.stdout)
        for config in ('[]', '{"detector": []}', '{"detector": {"extensions": "erb"}}'):
            (self.root / ".impeccable/config.json").write_text(config)
            self.assertIn("FAIL impeccable: invalid", self.impeccable("preflight").stdout)
        self.git("checkout", "-q", ".")
        (self.root / ".impeccable/config.json").write_text("{}")
        self.git("commit", "-qam", "fix config")
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        result = self.impeccable("preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: missing history", result.stdout)

    def test_impeccable_proof_reuses_tree_and_merge_base_and_pre_push_rejects_stale(self):
        delivered = self.root / "scripts/factory-verifier"
        delivered.parent.mkdir()
        shutil.copy2(SCRIPT, delivered)
        self.adopt_impeccable()
        self.commit_change("src/page.css", "ADVISORY\n")
        remote = self.root.parent / "remote.git"
        subprocess.run(["git", "init", "--bare", "-q", str(remote)], check=True, env=self.env)
        self.git("remote", "add", "origin", str(remote))
        self.assertEqual(self.verifier("install-hook").returncode, 0)

        def push():
            return subprocess.run(["git", "push", "--force", "origin", "HEAD:refs/heads/topic"], cwd=self.root,
                                  env=self.env, text=True, capture_output=True)

        self.assertIn("missing checks: first, impeccable:", push().stderr)
        self.assertIn("PASS impeccable", self.impeccable("preflight").stdout)
        result = self.impeccable("preflight")
        self.assertIn("SKIP first (already passed)", result.stdout)
        self.assertIn("SKIP impeccable (already passed)", result.stdout)
        self.assertEqual(len(self.scans()), 1)
        self.assertEqual(push().returncode, 0)
        # The same tree on a newer main: other proof stands, Impeccable reruns.
        main = self.git("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "main moved")
        self.git("update-ref", "refs/remotes/origin/main", main)
        self.git("reset", "-q", "--hard",
                 self.git("commit-tree", "HEAD^{tree}", "-p", main, "-m", "same tree, new base"))
        blocked = push()
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("missing checks: impeccable:", blocked.stderr)
        self.assertNotIn("first", blocked.stderr)
        result = self.impeccable("preflight")
        self.assertIn("SKIP first (already passed)", result.stdout)
        self.assertIn("PASS impeccable", result.stdout)
        self.assertEqual(push().returncode, 0)
        self.commit_change("src/page.css", "PRIMARY\n")
        self.assertNotEqual(push().returncode, 0)
        self.env["FACTORY_VERIFIER_OVERRIDE"] = "approved test reason"
        self.assertEqual(push().returncode, 0)

    def pr_merge(self, path, content):
        """A PR commit on a branch, a UI change on main after it, and GitHub's merge checkout."""
        main = self.git("rev-parse", "HEAD")
        self.git("checkout", "-qb", "topic")
        head = self.commit_change(path, content)
        self.git("checkout", "-q", "--detach", main)
        base = self.commit_change("src/base-only.css", "PRIMARY\n")
        self.git("merge", "-q", "--no-ff", "-m", "merge", head)
        return base, head

    def test_pr_plan_scans_only_pr_ui_paths_in_the_merge_checkout(self):
        self.adopt_impeccable()
        base, head = self.pr_merge("src/page.css", "ADVISORY\n")
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout), {"base": base, "head": head,
                                                     "checks": ["first", "hosted"]})
        self.assertEqual(self.scanned(), ["src/page.css"])
        self.assertIn("PASS impeccable\n  advisory bounce-easing src/page.css:1", result.stderr)

    def test_pr_plan_fails_on_primary_findings_and_operational_errors(self):
        self.adopt_impeccable()
        base, head = self.pr_merge("src/page.css", "a {}\nPRIMARY\n")
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)["checks"], ["first", "hosted"])
        self.assertIn("FAIL impeccable: primary findings\n  primary gradient-text src/page.css:2",
                      result.stderr)
        self.env["FAKE_IMPECCABLE_SHA256"] = "0" * 64
        shutil.rmtree(self.cache)
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: engine corrupt: download", result.stderr)
        (self.root / ".impeccable/config.json").write_text("{not json")
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL impeccable: invalid .impeccable/config.json", result.stderr)

    def test_pr_plan_skips_engine_without_config_or_ui_paths_and_full_plans_never_scan(self):
        self.adopt_impeccable()
        base, head = self.pr_merge("docs/notes.md", "PRIMARY\n")
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)["checks"], ["hosted"])
        self.assertIn("SKIP impeccable (no changed UI files)", result.stderr)
        self.git("checkout", "-q", "topic")
        head = self.commit_change("src/page.css", "PRIMARY\n")
        result = self.impeccable("plan", "--all")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout), {"checks": ["first", "hosted"]})
        self.assertEqual(result.stderr, "")
        self.git("rm", "-q", ".impeccable/config.json")
        self.git("commit", "-qm", "drop config")
        result = self.impeccable("plan", "--base", base, "--head", head)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertFalse(self.cache.exists())

    def test_missing_file_and_invalid_encoding(self):
        self.contract.unlink()
        self.assert_fails_cleanly(self.verifier("run", "--all"), ".factory/verifier.toml")
        self.contract.write_bytes(b"version = 1\n# \xff")
        self.assert_fails_cleanly(self.verifier("run", "--all"), ".factory/verifier.toml")


if __name__ == "__main__":
    unittest.main()
