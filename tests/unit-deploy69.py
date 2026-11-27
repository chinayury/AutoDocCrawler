"""部署和探测共用的 SSH 目标及主机公钥检查。运行 python tests/unit-deploy69.py。"""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "deploy69"))
import deploy69


class DeploymentConnectionTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"ADC_DEPLOY_CREDS": "dummy"}))
        self.source = self.enterContext(patch.object(Path, "read_text"))
        self.factory = self.enterContext(patch.object(deploy69.paramiko, "SSHClient"))
        self.client = self.factory.return_value
        self.source.return_value = f'HOST = "{deploy69.TEST_HOST}"\nUSER = "root"'

    def test_target_must_match_before_connecting(self):
        for config in ('', 'HOST = "192.0.2.1"\nUSER = "root"',
                       f'HOST = "{deploy69.TEST_HOST}"\nUSER = "guest"'):
            with self.subTest(config=config):
                self.source.return_value = config
                with self.assertRaises(SystemExit):
                    deploy69.connect()
                self.factory.assert_not_called()

    def test_trusted_host_keys_required_before_auth(self):
        self.assertIs(deploy69.connect(), self.client)
        self.assertEqual([call[0] for call in self.client.method_calls],
                         ["load_system_host_keys", "set_missing_host_key_policy", "connect"])
        policy, = self.client.set_missing_host_key_policy.call_args.args
        self.assertIsInstance(policy, deploy69.paramiko.RejectPolicy)
        self.assertEqual(self.client.connect.call_args.args, (deploy69.TEST_HOST, 22, "root"))

    def test_verification_error_aborts_without_retry(self):
        self.client.connect.side_effect = deploy69.paramiko.SSHException("untrusted host key")
        with self.assertRaises(deploy69.paramiko.SSHException):
            deploy69.connect()
        self.client.connect.assert_called_once()
        self.client.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
