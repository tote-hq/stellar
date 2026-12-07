"""Managed Chrome policy: keep the URL blocklist and turn off password save and autofill."""

import json
import unittest
from pathlib import Path

POLICY = Path(__file__).parent / 'chromium-policy.json'


class ChromiumPolicyTest(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(POLICY.read_text())

    def test_policy_is_valid_json_object(self):
        self.assertIsInstance(self.policy, dict)

    def test_policy_keeps_url_blocklist(self):
        blocklist = self.policy['URLBlocklist']
        for entry in ('file://*', 'chrome://*', 'devtools://*', 'view-source:*'):
            self.assertIn(entry, blocklist)

    def test_policy_disables_password_manager_and_autofill(self):
        for key in (
            'PasswordManagerEnabled',
            'AutofillAddressEnabled',
            'AutofillCreditCardEnabled',
        ):
            value = self.policy[key]
            self.assertIsInstance(value, bool)
            self.assertIs(value, False)


if __name__ == '__main__':
    unittest.main()
