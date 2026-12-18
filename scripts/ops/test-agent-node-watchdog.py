import runpy
import unittest

check = runpy.run_path(__file__.replace("test-agent-node-watchdog.py", "agent-node-watchdog.py"))["check"]


class WatchdogTest(unittest.TestCase):
    def test_outage_and_recovery(self):
        state, calls = {}, []
        def tick(now, healthy=False, active=True):
            check(state, now, active, healthy, lambda: calls.append("restart"), lambda: calls.append("notify"))

        tick(0, active=False)
        tick(10)
        tick(129)
        self.assertEqual(calls, [])
        tick(130)
        tick(131, active=False)
        tick(150)
        self.assertEqual(calls, ["restart"])
        tick(160, healthy=True)
        tick(170, healthy=True)
        self.assertEqual(calls, ["restart", "notify"])

    def test_transient_failures_do_not_accumulate(self):
        state, calls = {}, []
        for now, healthy in [(0, False), (60, True), (120, False), (180, False)]:
            check(state, now, True, healthy, lambda: calls.append("restart"), lambda: calls.append("notify"))
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
