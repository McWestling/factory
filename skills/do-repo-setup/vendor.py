"""Copy the selected Verifier files from a single Factory revision."""
import argparse
import json
import re
import subprocess
from pathlib import Path

# The screenshot commands and what they import. A test keeps this in step with packages/verifier/screenshots/.
SCREENSHOTS = ["capture.ts", "config.ts", "read-figures.ts", "run.ts", "shot.ts", "upload.ts"]
PLAYWRIGHT = ["playwright", "@playwright/test", "playwright-core"]


def has_playwright(root):
    """Whether the project root lists Playwright, or has it installed where the screenshot commands look."""
    if any((root / "node_modules" / name / "package.json").exists() for name in PLAYWRIGHT):
        return True
    try:
        manifest = json.loads((root / "package.json").read_text())
    except (FileNotFoundError, ValueError):
        return False
    if not isinstance(manifest, dict):
        return False
    sections = [manifest.get(key) for key in ["dependencies", "devDependencies"]]
    return any(isinstance(section, dict) and name in section for section in sections for name in PLAYWRIGHT)


def vendor(root, autopilot):
    repo = "repos/mcwestling/factory"
    sha = subprocess.check_output(["gh", "api", f"{repo}/commits/main", "--jq", ".sha"]).decode().strip()
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Could not resolve Factory main")
    paths = {
        "scripts/factory-verifier": "factory-verifier",
        ".github/workflows/factory-verifier.yml": "factory-verifier.yml",
    }
    if autopilot:
        paths["scripts/autopilot.mjs"] = "autopilot.mjs"
        paths[".github/workflows/autopilot.yml"] = "autopilot.yml"
        paths[".github/workflows/autopilot-pr.yml"] = "autopilot-pr.yml"
    if has_playwright(root):
        # package.json marks the copies ESM, so they load even in a CommonJS project.
        for name in SCREENSHOTS + ["package.json"]:
            paths[f"scripts/factory-verifier-screenshots/{name}"] = f"screenshots/{name}"
        if not (root / ".factory/screenshots.ts").exists():
            paths[".factory/screenshots.ts"] = "screenshots/starter/screenshots.ts"
            if not (root / ".factory/package.json").exists():
                paths[".factory/package.json"] = "screenshots/package.json"

    staged = {}
    for relative, source in paths.items():
        path = root / relative
        if path.resolve() != root.resolve() / relative:
            raise ValueError(f"Refusing to follow a symlink at {relative}")
        data = subprocess.check_output([
            "gh", "api", "-H", "Accept: application/vnd.github.raw+json",
            f"{repo}/contents/packages/verifier/{source}?ref={sha}",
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
