"""Run upstream cases plus focused checks for their command-line behavior."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import time
import unittest


def ptpsim_checks(loader):
    upstream = runpy.run_path("/work/ci/github-linux-changes.test.py")
    selection_tests = upstream["SelectionTests"]

    class CheckoutCli(selection_tests):
        def test_cli_uses_the_merge_checkout_for_docs(self):
            self.git("checkout", "--quiet", "-b", "feature")
            head = self.add("docs/reference.md")
            self.git("checkout", "--quiet", "main")
            base = self.add("docs/newer.md")
            self.git("merge", "--quiet", "--no-ff", head, "-m", "Synthetic merge")
            Path("event.json").write_text(json.dumps(self.pr(head=head)))
            result = subprocess.run([sys.executable, str(upstream["SCRIPT"])], capture_output=True, text=True, env={
                **os.environ, "GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": "event.json",
                "GITHUB_OUTPUT": "job-output", "GITHUB_SHA": self.git("rev-parse", "HEAD"),
            })
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = Path("job-output").read_text().splitlines()
            self.assertIn(f"docs_base={base}", lines)
            self.assertIn(f"lint_range={self.base}..{head}", lines)

    return [loader.loadTestsFromTestCase(selection_tests), CheckoutCli("test_cli_uses_the_merge_checkout_for_docs")]


def nenpi_checks(loader):
    from tests.test_drain import DrainIntervalRules, MeasuredAttribution

    class WindowCli(MeasuredAttribution):
        def test_terminal_shows_peak_and_attributed_drain(self):
            resets = int(time.time()) + 7200
            self.write_two_concurrent_sessions(resets, resets)
            result = self.run_tool("windows", "--harness", "codex")
            self.assertEqual(result.returncode, 0, result.stderr)
            text = result.stdout.decode()
            self.assertRegex(text, r"(?i)\bpeak\b[^\n]*?\b14(?:\.0+)?%")
            self.assertRegex(text, r"(?i)\battributed\s+drain\b[^\n]*?\b4(?:\.0+)?%")

    return [loader.loadTestsFromTestCase(DrainIntervalRules), loader.loadTestsFromTestCase(MeasuredAttribution),
            WindowCli("test_terminal_shows_peak_and_attributed_drain")]


if __name__ == "__main__":
    checks = {"ptpsim-pr-docs-base": ptpsim_checks, "nenpi-resumed-rollouts": nenpi_checks}
    suite = unittest.TestSuite(checks[sys.argv[1]](unittest.TestLoader()))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
