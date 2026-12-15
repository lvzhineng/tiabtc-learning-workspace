import gzip
import io
import json
import sqlite3
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

import study_server
from workspace_schema import WORKSPACE_SCHEMA_VERSION


FORBIDDEN_SECRET_KEYS = {
    "apiKey",
    "apiSecret",
    "secret",
    "passphrase",
    "password",
    "token",
    "accessKey",
}


def collect_keys(value, seen=None):
    seen = set() if seen is None else seen
    if isinstance(value, dict):
        for key, child in value.items():
            seen.add(key)
            collect_keys(child, seen)
    elif isinstance(value, list):
        for child in value:
            collect_keys(child, seen)
    return seen


class ApiContractTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.addCleanup(setattr, study_server, "DATABASE_FILE", study_server.DATABASE_FILE)
        self.addCleanup(setattr, study_server, "STATE_FILE", study_server.STATE_FILE)
        study_server.DATABASE_FILE = Path(self.temporary_directory.name) / "contract.sqlite"
        study_server.STATE_FILE = Path(self.temporary_directory.name) / "learning-state.json"
        study_server.initialize_database()

        class QuietStudyHandler(study_server.StudyHandler):
            def log_message(self, format, *args):
                return

        self.http_server = ThreadingHTTPServer(("127.0.0.1", 0), QuietStudyHandler)
        self.server_thread = threading.Thread(
            target=self.http_server.serve_forever, daemon=True
        )
        self.server_thread.start()
        self.addCleanup(self._stop_server)
        self.port = self.http_server.server_address[1]

    def _stop_server(self):
        self.http_server.shutdown()
        self.http_server.server_close()
        self.server_thread.join(timeout=3)

    def request(self, method, path, payload=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=5)
        body = None
        headers = {}
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        raw_body = response.read()
        connection.close()
        try:
            parsed_body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed_body = None
        return response.status, parsed_body

    def test_startup_rejects_future_database_before_any_schema_or_journal_change(self):
        future = Path(self.temporary_directory.name) / "future.sqlite"
        with patch.object(study_server, "DATABASE_FILE", future):
            with study_server.database() as connection:
                connection.execute("PRAGMA journal_mode=DELETE")
                connection.execute("CREATE TABLE future_data (value TEXT)")
                connection.execute(f"PRAGMA user_version={WORKSPACE_SCHEMA_VERSION + 1}")
            original = future.read_bytes()
            with self.assertRaisesRegex(RuntimeError, "数据库版本高于"):
                study_server.initialize_database()
            self.assertEqual(future.read_bytes(), original)

    def test_read_snapshot_is_stable_and_rejects_writes(self):
        with study_server.read_database() as reader:
            query = "SELECT value FROM app_settings WHERE key='offline_mode'"
            self.assertEqual(reader.execute(query).fetchone()[0], "true")
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                reader.execute("UPDATE app_settings SET value='false' WHERE key='offline_mode'")
            study_server.set_offline_mode(False)
            self.assertEqual(reader.execute(query).fetchone()[0], "true")
        self.assertFalse(study_server.get_offline_mode())

    def test_error_routes_return_json(self):
        for method, path, expected in (
            ("GET", "/api/unknown", 404),
            ("POST", "/api/unknown", 404),
            ("PUT", "/api/unknown", 404),
            ("DELETE", "/api/unknown", 404),
            ("PATCH", "/api/unknown", 501),
            ("PUT", "/api/state/", 400),
            ("PUT", "/api/state/a%2Fb", 400),
            ("DELETE", "/api/chart/drawings?id=missing-scope", 400),
        ):
            with self.subTest(method=method, path=path):
                status, body = self.request(method, path)
                self.assertEqual(status, expected)
                self.assertEqual(set(body), {"error"})
                self.assertTrue(body["error"])

    def test_access_and_slow_logs_omit_queries_and_bodies(self):
        # Run the real handler synchronously so recording after the write is covered.
        request = Mock()
        request.makefile.return_value = io.BytesIO(
            b"PUT /api/chart/config?example=QUERY_SENTINEL HTTP/1.0\r\n"
            b"Content-Length: 15\r\n\r\n\"BODY_SENTINEL\""
        )
        with patch.object(study_server, "SLOW_REQUEST_LOG_MS", 0), \
             patch.object(study_server, "record_request_duration") as record, \
             patch("builtins.print") as output:
            study_server.StudyHandler(request, ("127.0.0.1", 0), self.http_server)
        logs = " ".join(call.args[0] for call in output.call_args_list)
        self.assertEqual(logs.count("PUT /api/chart/config status=400"), 2)
        self.assertNotIn("SENTINEL", logs)
        self.assertEqual(record.call_args.args[0], "PUT /api/chart/config")
        self.assertEqual(record.call_args.args[2], 400)

    def test_compressed_json_and_head_error(self):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(connection.close)
        payload = {"records": {"example": {"note": "a" * 1500}}}
        with patch.object(study_server, "load_state", return_value=payload):
            connection.request("GET", "/api/state", headers={"Accept-Encoding": "gzip"})
            response = connection.getresponse()
            self.assertEqual(response.getheader("Content-Encoding"), "gzip")
            self.assertEqual(json.loads(gzip.decompress(response.read())), payload)
        connection.request("HEAD", "/api/unknown")
        response = connection.getresponse()
        self.assertEqual(response.status, 501)
        self.assertEqual(response.read(), b"")

    def test_health_and_performance_contract(self):
        status, body = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["service"], "tiabtc-learning-workspace")
        self.assertEqual(body["version"], study_server.API_VERSION)
        self.assertIn("apiOnlyBackend", body["capabilities"])

        status, performance = self.request("GET", "/api/performance")
        self.assertEqual(status, 200)
        self.assertEqual(performance["capacity"], 200)
        self.assertIsInstance(performance["samples"], list)

    def test_core_json_responses_and_error_shape(self):
        status, config = self.request("GET", "/api/chart/config")
        self.assertEqual(status, 200)
        self.assertIsInstance(config["offlineMode"], bool)

        status, symbols = self.request("GET", "/api/symbols")
        self.assertEqual(status, 200)
        self.assertIsInstance(symbols["symbols"], list)
        self.assertTrue({"symbol", "name", "custom"} <= set(symbols["symbols"][0]))

        status, state = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertIsInstance(state["records"], dict)

        status, body = self.request(
            "POST", "/api/position-review/credentials",
            {"venue": "bitget", "apiKey": "SHOULD_NOT_ECHO", "secret": "SHOULD_NOT_ECHO"},
        )
        self.assertEqual(status, 400)
        self.assertIsInstance(body["error"], str)
        self.assertNotIn("SHOULD_NOT_ECHO", json.dumps(body, ensure_ascii=False))

        status, body = self.request(
            "PUT", "/api/chart/config", {"offlineMode": "not-a-boolean"}
        )
        self.assertEqual(status, 400)
        self.assertIn("error", body)

    def test_position_review_state_never_exposes_secret_material(self):
        status, body = self.request("GET", "/api/position-review")
        self.assertEqual(status, 200)
        for key in ("configured", "venues", "positions", "tags", "balance", "balances"):
            self.assertIn(key, body)
        self.assertEqual(
            set(body["venues"]), {"bitget", "gate", "gate-cfd", "exness"}
        )
        keys = collect_keys(body)
        self.assertFalse(keys & FORBIDDEN_SECRET_KEYS)
        # Encrypted setting names must not be echoed either.
        self.assertFalse([key for key in keys if key.endswith("_enc")])


if __name__ == "__main__":
    unittest.main()
