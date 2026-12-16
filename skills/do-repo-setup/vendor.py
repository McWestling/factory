"""Copy the selected Verifier files from a single Factory revision."""
import argparse
import re
import subprocess
from pathlib import Path


def vendor(root, autopilot):
    repo = "repos/mcwestling/factory"
    sha = subprocess.check_output(["gh", "api", f"{repo}/commits/main", "--jq", ".sha"]).decode().strip()
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Could not resolve Factory main")
    paths = ["scripts/factory-verifier", ".github/workflows/factory-verifier.yml"]
    if autopilot:
        paths += ["scripts/autopilot.mjs", ".github/workflows/autopilot.yml"]

    staged = {}
    for relative in paths:
        path = root / relative
        if path.resolve() != root.resolve() / relative:
            raise ValueError(f"Refusing to follow a symlink at {relative}")
        data = subprocess.check_output([
            "gh", "api", "-H", "Accept: application/vnd.github.raw+json",
            f"{repo}/contents/packages/verifier/{path.name}?ref={sha}",
        ])
        if not data:
            raise ValueError(f"Empty download for {relative}")
        staged[path] = data

    for path, data in staged.items():
        if not path.exists() or path.read_bytes() != data:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        if path.name == "factory-verifier" and not path.stat().st_mode & 0o100:
            path.chmod(path.stat().st_mode | 0o111)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--autopilot", action="store_true")
    vendor(Path.cwd(), parser.parse_args().autopilot)
