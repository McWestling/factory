import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from vendor import SCREENSHOTS, vendor


class VendorTest(unittest.TestCase):
    def test_prepare_preserves_existing_exit_status_without_verifier(self):
        skill = Path(__file__).with_name("SKILL.md").read_text()
        example = re.search(r"`<existing> && (.*?factory-verifier install-hook[^`]*?)`", skill)
        self.assertIsNotNone(example)
        with tempfile.TemporaryDirectory() as directory:
            for command, expected in [("true", 0), ("false", 1)]:
                result = subprocess.run(["sh", "-c", f"{command} && {example[1]}"],
                                        cwd=directory, capture_output=True)
                self.assertEqual(result.returncode, expected)

    def test_one_revision_per_run(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "scripts/factory-verifier"
            pilot = root / ".github/workflows/autopilot.yml"
            first, second = "a" * 40, "b" * 40
            tip = first

            def github(args):
                nonlocal tip
                if args[-1] == ".sha":
                    return tip.encode()
                tip = second
                return args[-1].split("?ref=")[1].encode()

            with patch("subprocess.check_output", github):
                vendor(root, True)
                self.assertTrue(os.access(script, os.X_OK))
                self.assertEqual([p.read_text() for p in root.rglob("*") if p.is_file()], [first] * 5)
                vendor(root, False)
                self.assertEqual(script.read_text(), second)
                self.assertEqual(pilot.read_text(), first)
                self.assertEqual(pilot.with_name("autopilot-pr.yml").read_text(), first)

    def test_failed_download_preserves_existing_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "scripts/factory-verifier"
            script.parent.mkdir()
            script.write_bytes(b"old")
            with patch("subprocess.check_output", side_effect=[
                b"a" * 40, b"new", subprocess.CalledProcessError(1, "gh")
            ]), self.assertRaises(subprocess.CalledProcessError):
                vendor(root, False)
            self.assertEqual(script.read_bytes(), b"old")

    def fake_github(self, sha):
        def github(args):
            if args[-1] == ".sha":
                return sha.encode()
            source, ref = args[-1].split("/contents/")[1].split("?ref=")
            return f"{source}@{ref}".encode()
        return github

    def test_project_with_playwright_gets_screenshots_and_starter_config(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text('{"devDependencies": {"@playwright/test": "1.0.0"}}')
            sha = "a" * 40
            with patch("subprocess.check_output", self.fake_github(sha)):
                vendor(root, False)
            self.assertEqual((root / "scripts/factory-verifier").read_text(),
                             f"packages/verifier/factory-verifier@{sha}")
            folder = root / "scripts/factory-verifier-screenshots"
            for name in ["run.ts", "shot.ts", "upload.ts", "capture.ts", "config.ts", "read-figures.ts"]:
                self.assertEqual((folder / name).read_text(), f"packages/verifier/screenshots/{name}@{sha}")
            self.assertEqual((root / ".factory/screenshots.ts").read_text(),
                             f"packages/verifier/screenshots/starter/screenshots.ts@{sha}")
            for module in [folder / "package.json", root / ".factory/package.json"]:
                self.assertEqual(module.read_text(), f"packages/verifier/screenshots/package.json@{sha}")

    def test_project_without_playwright_gets_verifier_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text('{"devDependencies": {"vitest": "1.0.0"}}')
            with patch("subprocess.check_output", self.fake_github("a" * 40)):
                vendor(root, False)
            self.assertTrue((root / "scripts/factory-verifier").exists())
            self.assertFalse((root / "scripts/factory-verifier-screenshots").exists())
            self.assertFalse((root / ".factory").exists())

    def test_malformed_manifest_skips_screenshots_and_still_installs_verifier(self):
        for manifest in ["[]", '{"dependencies": 1}', '{"devDependencies": ["playwright"]}', "not json"]:
            with self.subTest(manifest=manifest), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "package.json").write_text(manifest)
                with patch("subprocess.check_output", self.fake_github("a" * 40)):
                    vendor(root, False)
                self.assertTrue((root / "scripts/factory-verifier").exists())
                self.assertFalse((root / "scripts/factory-verifier-screenshots").exists())

    def test_existing_config_keeps_its_folder_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text('{"dependencies": {"playwright": "1.0.0"}}')
            (root / ".factory").mkdir()
            (root / ".factory/screenshots.ts").write_text("export default {};")
            with patch("subprocess.check_output", self.fake_github("a" * 40)):
                vendor(root, False)
            self.assertFalse((root / ".factory/package.json").exists())

    def test_second_run_updates_screenshots_and_keeps_edited_config(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text('{"dependencies": {"playwright": "1.0.0"}}')
            config = root / ".factory/screenshots.ts"
            with patch("subprocess.check_output", self.fake_github("a" * 40)):
                vendor(root, False)
            config.write_text("export default { edited: true };")
            second = "b" * 40
            with patch("subprocess.check_output", self.fake_github(second)):
                vendor(root, False)
            self.assertEqual((root / "scripts/factory-verifier-screenshots/run.ts").read_text(),
                             f"packages/verifier/screenshots/run.ts@{second}")
            self.assertEqual(config.read_text(), "export default { edited: true };")

    def test_screenshot_list_matches_the_commands_and_their_imports(self):
        source = Path(__file__).resolve().parents[2] / "packages/verifier/screenshots"
        commands = sorted(p.name for p in source.glob("*.ts") if not p.name.endswith(".test.ts"))
        self.assertEqual(sorted(SCREENSHOTS), commands)
        self.assertTrue((source / "starter/screenshots.ts").exists())


if __name__ == "__main__":
    unittest.main()
