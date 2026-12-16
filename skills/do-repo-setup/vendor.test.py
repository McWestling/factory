import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from vendor import vendor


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
                self.assertEqual([p.read_text() for p in root.rglob("*") if p.is_file()], [first] * 4)
                vendor(root, False)
                self.assertEqual(script.read_text(), second)
                self.assertEqual(pilot.read_text(), first)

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


if __name__ == "__main__":
    unittest.main()
