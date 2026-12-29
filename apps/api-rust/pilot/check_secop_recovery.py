"""Exercise slow and independently unavailable SECOP datasets over HTTP."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Thread
from time import sleep
from urllib.parse import parse_qs, urlsplit

import httpx

from compare import free_port, origin, service
from serve import SECOP_I, SECOP_II, fixture_rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve(strict=True)
    fixtures = fixture_rows()
    failures = set()
    delayed = True
    empty_secop_ii_minima = False

    class Source(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            dataset = url.path.rsplit("/", 1)[-1]
            if delayed:
                sleep(5.2)
            if dataset in failures:
                self.send_error(503)
                return
            params = parse_qs(url.query)
            limit = int(params["$limit"][0])
            rows = fixtures[dataset]
            condition = params["$where"][0]
            if "modalidad_de_contratacion" in condition:
                rows = [row for row in rows if "mínima cuantía" in row["modalidad_de_contratacion"].lower()]
                if dataset == SECOP_II and empty_secop_ii_minima:
                    rows = []
            rows = rows[:limit]
            payload = json.dumps(rows).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    source = ThreadingHTTPServer(("127.0.0.1", 0), Source)
    worker = Thread(target=source.serve_forever, daemon=True)
    worker.start()
    source_port = source.server_address[1]
    api_port = free_port()
    try:
        with service("Laravel Rust", binary, api_port, source_port, False), httpx.Client(trust_env=False, timeout=38) as client:
            url = origin(api_port) + "/api/v1/tenders"
            response = client.get(url, params={"limit": 12})
            response.raise_for_status()
            assert response.headers.get("x-secop-data-source") is None
            assert {row["source_platform"] for row in response.json()} == {"SECOP_I", "SECOP_II"}
            delayed = False

            # The general dashboard includes minima from SECOP I. Selecting the modality
            # must still return them when SECOP II has no matching active opportunities.
            empty_secop_ii_minima = True
            params = {"limit": 12, "modality": "minima_cuantia"}
            response = client.get(url, params=params)
            response.raise_for_status()
            assert response.headers.get("x-secop-data-source") is None
            assert response.json() and all(row["source_platform"] == "SECOP_I" and row["is_minima_cuantia"] for row in response.json())
            assert client.get(url, params={**params, "platform": "SECOP_I"}).json() == response.json()
            assert client.get(url, params={**params, "platform": "SECOP_II"}).json() == []
            empty_secop_ii_minima = False
            response = client.get(url, params=params)
            assert response.status_code == 200 and response.headers.get("x-secop-data-source") is None
            assert {row["source_platform"] for row in response.json()} == {"SECOP_I", "SECOP_II"}
            assert all(row["is_minima_cuantia"] for row in response.json())

            failures.add(SECOP_I)
            for _ in range(3):
                response = client.get(url, params={"limit": 12})
                response.raise_for_status()
                assert response.headers["x-secop-data-source"] == "partial"
                rows = response.json()
                assert {row["source_platform"] for row in rows} == {"SECOP_I", "SECOP_II"}
                assert all(row["requires_secop_verification"] for row in rows if row["source_platform"] == "SECOP_I")

            health = client.get(origin(api_port) + "/api/v1/health/circuit-breaker").json()["platforms"]
            assert health["SECOP_I"]["state"] == "OPEN"
            assert health["SECOP_II"]["state"] == "CLOSED"
            response = client.get(url, params={"platform": "SECOP_II", "limit": 5})
            response.raise_for_status()
            assert response.headers.get("x-secop-data-source") is None
            assert response.json()

            failures.add(SECOP_II)
            response = client.get(url, params={"limit": 12})
            response.raise_for_status()
            assert response.headers["x-secop-data-source"] == "snapshot"
            assert response.json() and all(row["requires_secop_verification"] for row in response.json())
        print("Slow live sources, minima for both platforms, isolated failure and marked snapshots verified.")
    finally:
        source.shutdown()
        source.server_close()
        worker.join()


if __name__ == "__main__":
    main()
