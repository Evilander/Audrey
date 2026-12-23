from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import httpx
from pydantic import ValidationError

PYTHON_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PYTHON_ROOT.parent

if str(PYTHON_ROOT) not in sys.path:
    sys.path.insert(0, str(PYTHON_ROOT))

from audrey_memory import AsyncAudrey, Audrey, AudreyAPIError, MemorySnapshot, __version__


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class AudreyClientUnitTests(unittest.TestCase):
    def test_status_models_counts_and_health_from_status_endpoint(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.path, "/v1/status")
            return httpx.Response(200, json={
                "episodes": 1, "semantics": 2, "procedures": 3, "healthy": True,
                "vec_episodes": 1, "dimensions": 8, "recall_degraded": False,
            })

        with Audrey(base_url="http://audrey.test", transport=httpx.MockTransport(handler)) as client:
            status = client.status()
        self.assertEqual((status.episodes, status.semantics, status.procedures), (1, 2, 3))
        self.assertEqual(status.episodic, status.episodes)
        self.assertTrue(status.healthy)
        self.assertEqual(status.dimensions, 8)

    def test_context_rejects_non_strings_before_sending(self) -> None:
        requests: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json={"id": "memory"})

        with Audrey(base_url="http://audrey.test", transport=httpx.MockTransport(handler)) as client:
            for value in (0, False, 1, None):
                with self.subTest(value=value), self.assertRaises(ValidationError):
                    client.encode("Context fixture", source="told-by-user", context={"retry": value})
            client.encode("String context", source="told-by-user", context={"project": "billing"})
        self.assertEqual(len(requests), 1)
        self.assertEqual(json.loads(requests[0].content)["context"], {"project": "billing"})

    def test_sync_client_sends_auth_and_agent_headers(self) -> None:
        seen: dict[str, object] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["authorization"] = request.headers.get("Authorization")
            seen["agent"] = request.headers.get("X-Audrey-Agent")
            seen["body"] = json.loads(request.content.decode("utf-8"))
            return httpx.Response(201, json={"id": "mem_123"})

        client = Audrey(
            base_url="http://audrey.test",
            api_key="secret-token",
            agent="python-sdk",
            transport=httpx.MockTransport(handler),
        )
        self.addCleanup(client.close)

        memory_id = client.encode(
            "Stripe returns HTTP 429 above 100 req/s",
            source="direct-observation",
            tags=["stripe"],
        )

        self.assertEqual(memory_id, "mem_123")
        self.assertEqual(seen["authorization"], "Bearer secret-token")
        self.assertEqual(seen["agent"], "python-sdk")
        self.assertEqual(
            seen["body"],
            {
                "content": "Stripe returns HTTP 429 above 100 req/s",
                "source": "direct-observation",
                "tags": ["stripe"],
            },
        )

    def test_sync_client_raises_structured_api_error(self) -> None:
        def handler(_: httpx.Request) -> httpx.Response:
            return httpx.Response(400, json={"error": "content is required"})

        client = Audrey(
            base_url="http://audrey.test",
            transport=httpx.MockTransport(handler),
        )
        self.addCleanup(client.close)

        with self.assertRaises(AudreyAPIError) as exc:
            client.encode("", source="direct-observation")

        self.assertEqual(exc.exception.status_code, 400)
        self.assertEqual(str(exc.exception), "content is required")

    def test_sync_restore_accepts_the_server_imported_response(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.path, "/v1/import")
            payload = json.loads(request.content.decode("utf-8"))
            self.assertEqual(payload["snapshot"]["version"], __version__)
            return httpx.Response(200, json={"imported": True})

        client = Audrey(
            base_url="http://audrey.test",
            transport=httpx.MockTransport(handler),
        )
        self.addCleanup(client.close)

        response = client.restore({"version": __version__})

        self.assertTrue(response.imported)


class AudreyAsyncClientUnitTests(unittest.IsolatedAsyncioTestCase):
    async def test_status_models_counts_and_health_from_status_endpoint(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.path, "/v1/status")
            return httpx.Response(200, json={
                "episodes": 1, "semantics": 0, "procedures": 0, "healthy": True,
            })

        async with AsyncAudrey(base_url="http://audrey.test", transport=httpx.MockTransport(handler)) as client:
            status = await client.status()
        self.assertEqual(status.episodes, 1)
        self.assertEqual(status.episodic, 1)
        self.assertTrue(status.healthy)

    async def test_async_restore_accepts_the_server_imported_response(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.path, "/v1/import")
            return httpx.Response(200, json={"imported": True})

        client = AsyncAudrey(
            base_url="http://audrey.test",
            transport=httpx.MockTransport(handler),
        )
        self.addAsyncCleanup(client.aclose)

        response = await client.restore({"version": __version__})

        self.assertTrue(response.imported)

    async def test_async_client_parses_recall_response(self) -> None:
        # The TS server returns an envelope so degraded-recall diagnostics survive JSON.
        # this test handler returned a {results: [...]} object — that matched
        def handler(request: httpx.Request) -> httpx.Response:
            payload = json.loads(request.content.decode("utf-8"))
            self.assertEqual(payload["query"], "stripe rate limits")
            self.assertEqual(payload["limit"], 2)
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "id": "mem_1",
                            "content": "Stripe returns HTTP 429 above 100 req/s",
                            "type": "episodic",
                            "confidence": 0.92,
                            "relevance": 0.81,
                            "score": 0.88,
                            "source": "direct-observation",
                        },
                        {"id": "mem_2", "content": "From a server without relevance"},
                    ],
                    "partial_failure": True,
                    "errors": [{"type": "fts", "stage": "recall.fts_lookup", "message": "missing FTS table"}],
                },
            )

        client = AsyncAudrey(
            base_url="http://audrey.test",
            transport=httpx.MockTransport(handler),
        )
        self.addAsyncCleanup(client.aclose)

        response = await client.recall_response("stripe rate limits", limit=2)

        self.assertTrue(response.partialFailure)
        self.assertEqual(len(response.results), 2)
        self.assertEqual(response.results[0].id, "mem_1")
        self.assertEqual(response.results[0].relevance, 0.81)
        self.assertIsNone(response.results[1].relevance)
        self.assertEqual(response.errors[0].stage, "recall.fts_lookup")


# Spins up the real TS REST sidecar via `node dist/mcp-server/index.js serve`
# and exercises the Python client end-to-end. Requires the build artifacts
# under dist/, so run `npm run build` before invoking this suite.
class AudreyClientIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.api_key = "integration-secret"
        cls.port = _free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.temp_dir = tempfile.TemporaryDirectory(prefix="audrey-python-sdk-")
        env = os.environ.copy()
        env.update(
            {
                "AUDREY_DATA_DIR": cls.temp_dir.name,
                "AUDREY_EMBEDDING_PROVIDER": "mock",
                "AUDREY_LLM_PROVIDER": "mock",
                "AUDREY_API_KEY": cls.api_key,
                # mcp-server/index.ts parses port from env, not argv.
                "AUDREY_PORT": str(cls.port),
                # snapshot()/restore() in the integration test exercise the
                # admin-only /v1/export and /v1/import routes.
                "AUDREY_ENABLE_ADMIN_TOOLS": "1",
            }
        )
        cls.process = subprocess.Popen(
            ["node", "dist/mcp-server/index.js", "serve"],
            cwd=REPO_ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        cls._wait_for_ready()

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, "process") and cls.process.poll() is None:
            cls.process.terminate()
            try:
                cls.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                cls.process.kill()
                cls.process.wait(timeout=10)
        if hasattr(cls, "temp_dir"):
            cls.temp_dir.cleanup()

    @classmethod
    def _wait_for_ready(cls) -> None:
        deadline = time.time() + 30
        last_error: Exception | None = None
        while time.time() < deadline:
            if cls.process.poll() is not None:
                output = ""
                if cls.process.stdout is not None:
                    output = cls.process.stdout.read()
                raise RuntimeError(
                    f"Audrey server exited before becoming ready (code {cls.process.returncode}):\n{output}"
                )
            try:
                response = httpx.get(
                    f"{cls.base_url}/health",
                    headers={"Authorization": f"Bearer {cls.api_key}"},
                    timeout=1.0,
                )
                if response.status_code == 200:
                    return
            except Exception as exc:  # pragma: no cover - readiness race
                last_error = exc
            time.sleep(0.25)
        raise RuntimeError(f"Timed out waiting for Audrey server readiness: {last_error}")

    def test_sync_end_to_end_against_real_server(self) -> None:
        with Audrey(
            base_url=self.base_url,
            api_key=self.api_key,
            agent="python-sync-test",
        ) as client:
            health = client.health()
            self.assertTrue(health.ok)

            memory_id = client.encode(
                "Python SDK integration remembers Stripe rate limits",
                source="direct-observation",
                tags=["python", "stripe"],
            )
            self.assertTrue(memory_id)

            client.mark_used(memory_id)

            status = client.status()
            self.assertGreaterEqual(status.episodes, 1)
            self.assertEqual(status.episodic, status.episodes)
            self.assertTrue(status.healthy)

            results = client.recall("stripe rate limits", limit=5, scope="agent")
            self.assertGreaterEqual(len(results), 1)
            self.assertIn("Stripe", results[0].content)

            impact = client.impact(window_days=7, limit=3)
            self.assertIn("validatedTotal", impact)
            self.assertGreaterEqual(impact["validatedTotal"], 1)

            snapshot = client.snapshot()
            self.assertIsInstance(snapshot, MemorySnapshot)
            self.assertEqual(snapshot.version, __version__)
            # restore() refuses to import into a non-empty store on purpose.
            # The round-trip test would need to spin up a second server with
            # a fresh data dir; we cover the empty-store import path in unit
            # tests on the TS side and don't replicate the harness here.
            with self.assertRaises(AudreyAPIError) as exc:
                client.restore(snapshot)
            self.assertEqual(exc.exception.status_code, 400)
            self.assertEqual(
                str(exc.exception),
                "Cannot import into a database that is not empty",
            )

    def test_async_end_to_end_against_real_server(self) -> None:
        async def run() -> None:
            async with AsyncAudrey(
                base_url=self.base_url,
                api_key=self.api_key,
                agent="python-async-test",
            ) as client:
                health = await client.health()
                self.assertTrue(health.ok)
                memory_id = await client.encode(
                    "Async Python SDK remembers deployment failures",
                    source="direct-observation",
                )
                self.assertTrue(memory_id)
                results = await client.recall("deployment failures", limit=5, scope="agent")
                self.assertGreaterEqual(len(results), 1)

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
