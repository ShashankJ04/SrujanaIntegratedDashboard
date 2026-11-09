from __future__ import annotations

import os
import sys
import threading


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


def _start_https_thread(flask_app, host: str, ssl_paths: tuple[str, str]) -> int:
    """Serve the same Flask app over HTTPS on APP_SSL_PORT (default 5443)."""
    from werkzeug.serving import make_server

    ssl_port = int(os.environ.get("APP_SSL_PORT", "5443"))
    cert, key = ssl_paths
    server = make_server(
        host,
        ssl_port,
        flask_app,
        threaded=True,
        ssl_context=(cert, key),
    )

    thread = threading.Thread(
        target=server.serve_forever,
        name="ops-hub-https",
        daemon=True,
    )
    thread.start()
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
