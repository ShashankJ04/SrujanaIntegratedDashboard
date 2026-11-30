from __future__ import annotations

import os
import socket
import sys
import threading
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures.thread import _threads_queues, _worker


def _env_dir() -> str:
    """Directory where `.env` lives: next to the .exe when frozen, else project root."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def _load_env() -> None:
    try:
        from dotenv import load_dotenv
    except ImportError:
        return
    load_dotenv(os.path.join(_env_dir(), ".env"))


def _resolve_path(value: str) -> str:
    """Resolve relative paths against the env/exe directory."""
    if os.path.isabs(value):
        return value
    return os.path.normpath(os.path.join(_env_dir(), value))


def _ssl_paths() -> tuple[str, str] | None:
    cert = _resolve_path(os.environ.get("APP_SSL_CERT", os.path.join("certs", "cert.pem")))
    key = _resolve_path(os.environ.get("APP_SSL_KEY", os.path.join("certs", "key.pem")))
    if os.path.isfile(cert) and os.path.isfile(key):
        return cert, key
    return None


class _DaemonPool(ThreadPoolExecutor):
    """Same pool as the stdlib, but workers are daemons.

    a2wsgi runs Flask on these threads. Non-daemon workers would keep the
    process alive after Waitress stops.
    """

    def _adjust_thread_count(self) -> None:
        if self._idle_semaphore.acquire(timeout=0):
            return

        if len(self._threads) >= self._max_workers:
            return

        def _wake(_ref: object, q=self._work_queue) -> None:
            q.put(None)

        thread = threading.Thread(
            name="%s_%d" % (self._thread_name_prefix or "https", len(self._threads)),
            target=_worker,
            daemon=True,
            args=(
                weakref.ref(self, _wake),
                self._work_queue,
                self._initializer,
                self._initargs,
            ),
        )
        thread.start()
        self._threads.add(thread)
        _threads_queues[thread] = self._work_queue


def _start_https_thread(flask_app, host: str, ssl_paths: tuple[str, str]) -> int:
    """Serve the same Flask app over HTTPS on APP_SSL_PORT (default 5443).

    Uvicorn accepts the TCP connection first and runs each TLS handshake on
    its own task. A handshake that does not finish, and a connection that
    goes idle, are both aborted after HTTPS_KEEPALIVE_TIMEOUT seconds.
    """
    import asyncio

    import uvicorn
    import uvicorn.protocols.http.h11_impl as h11_impl
    from a2wsgi import WSGIMiddleware

    class _AbortingH11(h11_impl.H11Protocol):
        """Drop idle and half-open phones instead of leaving the socket up.

        Uvicorn's keep-alive path calls transport.close(), which waits for a
        TLS shutdown the phone never answers. abort() resets the TCP socket.
        data_received() also cancels the timer on any byte and does not arm it
        again, so a stall after a partial read would otherwise live forever.
        """

        def connection_made(self, transport) -> None:
            super().connection_made(transport)
            self._arm_idle_close()

        def data_received(self, data: bytes) -> None:
            super().data_received(data)
            self._arm_idle_close()

        def _arm_idle_close(self) -> None:
            transport = self.transport
            if transport is None or transport.is_closing():
                return
            cycle = self.cycle
            if cycle is not None and not cycle.response_complete:
                return
            if self.timeout_keep_alive_task is not None:
                return
            self.timeout_keep_alive_task = self.loop.call_later(
                self.timeout_keep_alive, self.timeout_keep_alive_handler
            )

        def timeout_keep_alive_handler(self) -> None:
            self.timeout_keep_alive_task = None
            transport = self.transport
            if transport is not None and not transport.is_closing():
                transport.abort()

    ssl_port = int(os.environ.get("APP_SSL_PORT", "5443"))
    cert, key = ssl_paths
    threads = max(1, int(os.environ.get("WAITRESS_THREADS", "4")))
    keepalive = int(os.environ.get("HTTPS_KEEPALIVE_TIMEOUT", "15"))

    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, ssl_port))
        sock.listen(2048)
    except OSError:
        sock.close()
        raise

    wrapped = WSGIMiddleware(flask_app, workers=threads)
    wrapped.executor.shutdown(wait=False)
    wrapped.executor = _DaemonPool(max_workers=threads, thread_name_prefix="ops-hub-https")

    config = uvicorn.Config(
        wrapped,
        host=host,
        port=ssl_port,
        ssl_certfile=cert,
        ssl_keyfile=key,
        lifespan="off",
        http=_AbortingH11,
        ws="none",
        loop="asyncio",
        access_log=False,
        log_level="warning",
        proxy_headers=False,
        timeout_keep_alive=keepalive,
        backlog=2048,
    )
    server = uvicorn.Server(config)
    errors: list[BaseException] = []

    def _serve() -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        create_server = loop.create_server

        async def create_server_with_handshake_timeout(*args, **kwargs):
            if kwargs.get("ssl") is not None:
                kwargs["ssl_handshake_timeout"] = keepalive
            return await create_server(*args, **kwargs)

        loop.create_server = create_server_with_handshake_timeout
        try:
            loop.run_until_complete(server.serve(sockets=[sock]))
        except BaseException as exc:
            errors.append(exc)
        finally:
            loop.close()

    thread = threading.Thread(target=_serve, name="ops-hub-https", daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if server.started or errors or not thread.is_alive():
            break
        time.sleep(0.05)
    if errors or not server.started:
        sock.close()
        if errors:
            raise errors[0]
        raise RuntimeError(f"HTTPS server failed to start on https://{host}:{ssl_port}")

    print(f"HTTPS listening on https://{host}:{ssl_port}")
    return ssl_port


_load_env()

# Dev: project root on path. Frozen: PyInstaller extracts here; `backend` package resolves.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from backend.app import create_app

app = create_app()


def main() -> None:
    host = os.environ.get("APP_HOST", "127.0.0.1")
    port = int(os.environ.get("APP_PORT", "5000"))
    use_dev = os.environ.get("APP_USE_DEV_SERVER", "").lower() in ("1", "true", "yes")

    ssl_paths = _ssl_paths()
    if ssl_paths:
        _start_https_thread(app, host, ssl_paths)
    else:
        print(
            "HTTPS disabled (no certs). Generate with: "
            "python tools/gen_local_ca.py --host <LAN-IP> --host localhost"
        )

    print(f"HTTP listening on http://{host}:{port}")

    if use_dev:
        # Dev server is HTTP-only here; HTTPS (if enabled) already runs on APP_SSL_PORT.
        app.run(host=host, port=port, threaded=True)
        return

    from waitress import serve

    threads = int(os.environ.get("WAITRESS_THREADS", "4"))
    connection_limit = int(os.environ.get("WAITRESS_CONNECTION_LIMIT", "200"))
    channel_timeout = int(os.environ.get("WAITRESS_CHANNEL_TIMEOUT", "120"))
    cleanup_interval = int(os.environ.get("WAITRESS_CLEANUP_INTERVAL", "30"))
    serve(
        app,
        host=host,
        port=port,
        threads=threads,
        connection_limit=connection_limit,
        channel_timeout=channel_timeout,
        cleanup_interval=cleanup_interval,
    )


if __name__ == "__main__":
    main()
