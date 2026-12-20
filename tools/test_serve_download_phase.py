"""Offline regression tests for the local download server and public static surface."""
import contextlib
from datetime import date, datetime, timezone
from functools import partial
from http.server import ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

SPEC = importlib.util.spec_from_file_location("tt_serve_download_phase", Path(__file__).with_name("serve.py"))
assert SPEC is not None and SPEC.loader is not None
serve = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(serve)

ROW_BID = (int(datetime(2025, 1, 6, tzinfo=timezone.utc).timestamp()), 1.1, 1.2, 1.0, 1.15, 12)
ROW_ASK = (ROW_BID[0], 2.1, 2.2, 2.0, 2.15, 14)


class DownloadPhaseTests(unittest.TestCase):
    def test_bid_ask_day_cache_remains_separate_and_reused(self):
        with tempfile.TemporaryDirectory() as root:
            day = date(2025, 1, 6)
            calls = []
            def fetch(symbol, d, price):
                calls.append(price)
                return [ROW_BID if price == "BID" else ROW_ASK]
            with patch.object(serve, "_fetch_day", side_effect=fetch):
                for price, row in (("BID", ROW_BID), ("ASK", ROW_ASK), ("BID", ROW_BID), ("ASK", ROW_ASK)):
                    self.assertEqual(serve._fetch_day_cached(root, "EURUSD", day, price), [row])
            self.assertEqual(calls, ["BID", "ASK"])
            self.assertNotEqual(serve._cache_path(root, "EURUSD", day, "BID"),
                                serve._cache_path(root, "EURUSD", day, "ASK"))

    def test_partial_failure_is_error_and_csv_is_not_downloadable(self):
        with tempfile.TemporaryDirectory() as root:
            days = [date(2025, 1, 6), date(2025, 1, 7)]
            def fetch(_root, _symbol, d, _price):
                if d == days[1]:
                    raise RuntimeError("upstream offline")
                path = serve._cache_path(root, "EURUSD", d, "BID")
                Path(path).parent.mkdir(parents=True, exist_ok=True)
                Path(path).write_text("datetime,open,high,low,close,volume\n2025-01-06 00:00:00,1,2,0,1,1\n", encoding="utf-8")
                return [ROW_BID]
            job = {"symbol": "EURUSD", "root": root, "price": "BID", "csvPath": str(Path(root) / "job.csv"),
                   "state": "running", "error": None, "bars": 0, "skipped": 0, "done": 0, "cancel": False,
                   "id": "abc123", "total": 2, "tf": "M1", "source": "dukascopy"}
            with patch.object(serve, "_fetch_day_cached", side_effect=fetch):
                serve._run_job(job, days)
            self.assertEqual(job["state"], "error")
            self.assertEqual(job["failedDays"], 1)
            self.assertIn("2025-01-07", job["error"])
            self.assertFalse(Path(job["csvPath"]).exists())
            with local_server(root) as base, patch.dict(serve.JOBS, {job["id"]: job}):
                status, payload = request(base, "/api/job/abc123")
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(payload)["failedDays"], 1)
                self.assertEqual(request(base, "/api/job/abc123/csv")[0], 409)

    def test_current_binance_month_does_not_reuse_stale_partial_cache(self):
        with tempfile.TemporaryDirectory() as root:
            today = date.today()
            ym = (today.year, today.month)
            path = Path(serve._binance_cache_path(root, "BTCUSDT", ym))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("datetime,open,high,low,close,volume\n" +
                            "2025-01-01 00:00:00,1,2,0,1,1\n" * 2, encoding="utf-8")
            fresh = (ROW_BID[0], 9, 10, 8, 9, 1)
            with patch.object(serve, "_binance_fetch_zip", return_value=[fresh]) as fetch:
                self.assertEqual(serve._fetch_binance_month(root, "BTCUSDT", ym), [fresh])
                self.assertTrue(fetch.called)
            with patch.object(serve, "_binance_fetch_zip", side_effect=RuntimeError("upstream unavailable")):
                with self.assertRaisesRegex(RuntimeError, "upstream unavailable"):
                    serve._fetch_binance_month(root, "BTCUSDT", ym)

    def test_completed_binance_month_keeps_cache(self):
        with tempfile.TemporaryDirectory() as root:
            ym = (2020, 1)
            path = Path(serve._binance_cache_path(root, "BTCUSDT", ym))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("datetime,open,high,low,close,volume\n" +
                            "2020-01-01 00:00:00,1,2,0,1,1\n" * 2, encoding="utf-8")
            with patch.object(serve, "_binance_fetch_zip", side_effect=AssertionError("should not fetch")):
                self.assertEqual(len(serve._fetch_binance_month(root, "BTCUSDT", ym)), 2)


@contextlib.contextmanager
def local_server(root, bin_dir=None):
    server = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
    server.daemon_threads = True
    setattr(server, "root", root)
    if bin_dir:
        setattr(server, "bin_dir", bin_dir)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)


def request(base, path, method="GET"):
    req = urllib.request.Request(base + path, method=method)
    try:
        with urllib.request.urlopen(req, timeout=3) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, exc.read()


class StaticSurfaceTests(unittest.TestCase):
    def test_default_routes_open_the_dashboard(self):
        with tempfile.TemporaryDirectory() as root:
            app = Path(root) / "app"
            app.mkdir()
            (app / "dashboard.html").write_text("dashboard")
            (app / "index.html").write_text("chart")
            with local_server(root) as base:
                for alias in ("/", "/app", "/app/"):
                    with self.subTest(alias=alias):
                        with urllib.request.urlopen(base + alias + "?ui=legacy", timeout=5) as response:
                            self.assertEqual(response.geturl(), base + "/app/dashboard.html?ui=legacy")
                            self.assertEqual(response.read(), b"dashboard")
                self.assertEqual(request(base, "/app/index.html?session=example"), (200, b"chart"))

    def test_only_public_assets_and_fixture_are_served(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as bins:
            for name in ("app/index.html", "app/src/main.js", "app/vendor/lib.js",
                         "app/assets/icon.svg", "app/styles.css", "app/manifest.webmanifest",
                         "app/fixtures/example.pine", "data/manifest.json", "data/bin/market.bin",
                         "tools/fixtures/sample.zip", "server.log", "app/private.txt", "data/private.txt"):
                p = Path(root) / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(name)
            (Path(bins) / "external.bin").write_bytes(b"external")
            with local_server(root, bins) as base:
                for path in ("/app/index.html", "/app/src/main.js", "/app/vendor/lib.js", "/app/assets/icon.svg",
                             "/app/styles.css", "/app/manifest.webmanifest", "/app/fixtures/example.pine",
                             "/data/manifest.json", "/data/bin/market.bin", "/tools/fixtures/sample.zip",
                             "/data/bin/external.bin"):
                    with self.subTest(path=path):
                        self.assertEqual(request(base, path)[0], 200)
                        self.assertEqual(request(base, path, "HEAD")[0], 200)
                for path in ("/server.log", "/app/private.txt", "/data/private.txt", "/tools/serve.py",
                             "/.cache/jobs/private.csv", "/.chrome-profile/secret", "/app/src/", "/data/",
                             "/app/src/../private.txt", "/app/%2e%2e/server.log",
                             "/data/bin/../manifest.json", "/data/bin/%2e%2e/%2e%2e/server.log",
                             "/data/bin/external.bin/../external.bin", "/app/src/main.js%00"):
                    with self.subTest(path=path):
                        self.assertEqual(request(base, path)[0], 404)
                        self.assertEqual(request(base, path, "HEAD")[0], 404)

    def test_percent_encoded_paths_do_not_bypass_license_gate(self):
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        def status_of(url):
            try:
                with opener.open(url, timeout=3) as res:
                    return res.status
            except urllib.error.HTTPError as exc:
                with exc:
                    return exc.code
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as home:
            for name in ("app/dashboard.html", "app/src/main.js", "data/manifest.json", "data/bin/market.bin"):
                p = Path(root) / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(name)
            server = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
            server.daemon_threads = True
            server.root = root
            server.bin_dir = None
            server.license_home = home
            server.license_enforced = True
            server.server_token = "test-token"
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            base = f"http://127.0.0.1:{server.server_port}"
            try:
                for path, expected in (("/data%2Fmanifest.json", 403), ("/data%2Fbin%2Fmarket.bin", 403),
                                       ("/data/manifest.json", 403), ("/app%2Fdashboard.html", 302)):
                    with self.subTest(path=path):
                        self.assertEqual(status_of(base + path), expected)
            finally:
                server.shutdown()
                server.server_close()
                worker.join(timeout=2)

    def test_symlink_cannot_escape_public_root_or_external_bin_directory(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as external:
            secret = Path(external) / "secret.js"
            secret.write_text("secret")
            (Path(root) / "app/src").mkdir(parents=True)
            try:
                (Path(root) / "app/src/secret.js").symlink_to(secret)
                (Path(external) / "escape.bin").symlink_to(secret)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks unavailable")
            with local_server(root, external) as base:
                self.assertEqual(request(base, "/app/src/secret.js")[0], 404)
                self.assertEqual(request(base, "/data/bin/escape.bin")[0], 404)


if __name__ == "__main__":
    unittest.main()
