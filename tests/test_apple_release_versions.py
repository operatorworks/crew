"""Exercise the release scripts' preflight with offline tool banners."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


class AppleReleaseVersions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for script in ("verify-apple", "testflight-ios"):
            shutil.copy(SCRIPTS / script, self.bin)
        for tool, body in {
            "uname": "echo Darwin",
            "xcodebuild": 'test "$*" = -version && echo "Xcode $XCODE"',
            "xcrun": 'test "$*" = "swift --version" && echo "Apple Swift version $SWIFT (fixture)"',
            "xcodegen": 'test "$*" = --version && echo "Version: $GEN"',
            "plutil": "exit 90",
            "codesign": "exit 90",
            "git": "echo reached-source-check >&2; exit 91",
        }.items():
            path = self.bin / tool
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o755)

    def check_preflight(self, script, mode, message, **versions):
        env = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}",
                   XCODE="26.2", SWIFT="6.2", GEN="2.44.1")
        result = subprocess.run(
            [self.bin / script, mode], env={**env, **versions},
            capture_output=True, text=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)

    def test_verify(self):
        # The isolated script has no package lock. Reaching its lock check
        # proves both version gates passed without invoking any build.
        for tool, older, equal, newer, error in (
            ("XCODE", "26.1.9", "26.2", "27.3", "Xcode 26.2 or later"),
            ("SWIFT", "6.1.10", "6.2", "6.4.4", "Swift 6.2 or later"),
        ):
            for version in (older, equal, newer):
                with self.subTest(tool=tool, version=version):
                    message = error if version == older else "CrewKit/Package.resolved is required"
                    self.check_preflight("verify-apple", "macos", message, **{tool: version})

    def test_xcodegen(self):
        for version in ("2.9.0", "2.44.0", "2.44.1", "2.46.0"):
            with self.subTest(version=version):
                rejected = version in ("2.9.0", "2.44.0")
                message = "XcodeGen 2.44.1 or later" if rejected else "reached-source-check"
                self.check_preflight("testflight-ios", "compile", message, GEN=version)


if __name__ == "__main__":
    unittest.main()
