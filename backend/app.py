from __future__ import annotations

import os
import sys
from typing import Any, Optional

from flask import Flask, current_app, g, jsonify, make_response, redirect, render_template, request, send_file, send_from_directory, url_for
from werkzeug.utils import secure_filename

from .config import Config, DPR_POLL_INTERVAL_MS_DEFAULT


def _load_config_class() -> Any:
    """Try to load Config from `config.py`."""
    config_cls = Config()
    if config_cls is not None:
        return config_cls
    raise RuntimeError("No Config class found. Create config.py or use config_example.py.")


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _ca_cert_path() -> Optional[str]:
    """Locate the installable local CA (certs/ca.crt), if present."""
    candidates: list[str] = []
    env = (os.environ.get("APP_SSL_CA") or "").strip()
    if env:
        candidates.append(env if os.path.isabs(env) else os.path.normpath(os.path.join(_project_root(), env)))
    if getattr(sys, "frozen", False):
        candidates.append(os.path.join(os.path.dirname(os.path.abspath(sys.executable)), "certs", "ca.crt"))
    candidates.append(os.path.join(_project_root(), "certs", "ca.crt"))
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def _https_hint_url() -> str:
    """Best-effort HTTPS origin for trust-page instructions."""
    public = (os.environ.get("PUBLIC_BASE_URL") or "").strip().rstrip("/")
    if public.lower().startswith("https://"):
        return public
    ssl_port = os.environ.get("APP_SSL_PORT", "5443")
    host = (request.host or "").split(":")[0] or "127.0.0.1"
    return f"https://{host}:{ssl_port}"


def create_app() -> Flask:
    app = Flask(
        __name__,
        template_folder=os.path.join(os.path.dirname(os.path.dirname(__file__)), "templates"),
        static_folder=os.path.join(os.path.dirname(os.path.dirname(__file__)), "static"),
    )

    config_cls = _load_config_class()
    app.config.from_object(config_cls)
    app.secret_key = app.config.get("JWT_SECRET", "Shrujana")

    from .reports_store import seed_reports_store_from_bundle_if_needed

    seed_reports_store_from_bundle_if_needed()

    from .overview_report_bootstrap import (
        ensure_component_stock_report,
        ensure_nr_dc_stock_report,
        ensure_overview_reports,
    )

    try:
        ensure_overview_reports()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "Overview report bootstrap failed: %s", exc
        )

    try:
        ensure_component_stock_report()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "Component Stock report bootstrap failed: %s", exc
        )

    try:
        ensure_nr_dc_stock_report()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "NR DC Stock report bootstrap failed: %s", exc
        )

    try:
        from .laser_welding import ensure_whitelist_lot_plant_unique

        ensure_whitelist_lot_plant_unique()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "LW lot plant unique migration skipped: %s", exc
        )

    try:
        from .models import (
            ensure_dpr_machine_status_lookup,
            ensure_dpr_machine_status_ot_columns,
            ensure_dpr_row_unique_key,
            ensure_dpr_shift_code,
            ensure_dpr_tool_no_column,
        )

        ensure_dpr_tool_no_column()
        ensure_dpr_shift_code()
        ensure_dpr_machine_status_ot_columns()
        ensure_dpr_row_unique_key()
        ensure_dpr_machine_status_lookup()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "DPR tool_no/shift_code/status_ot migration skipped: %s", exc
        )

    try:
        from .models import ensure_dpr_snapshot_shift

        ensure_dpr_snapshot_shift()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "DPR snapshot shift migration skipped: %s", exc
        )

    try:
        from .bin_cards import ensure_dpr_bin_cards_table

        ensure_dpr_bin_cards_table()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "DPR bin card table migration skipped: %s", exc
        )

    try:
        from .bom_sets import ensure_bom_set_tables

        ensure_bom_set_tables()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "BOM set tables migration skipped: %s", exc
        )

    try:
        from .tool_breakdowns_api import ensure_tool_breakdowns_open_unique

        ensure_tool_breakdowns_open_unique()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "Tool breakdowns open-unique migration skipped: %s", exc
        )

    from .api import api_bp

    app.register_blueprint(api_bp, url_prefix="/api")

    # ── Dashboards blueprints ───────────────────────────────────────
    from .pm_api import pm_bp
    from .tools_api import tools_bp
    from .tool_breakdowns_api import tool_breakdowns_bp
    from .production_api import production_bp
    from .rm_variance_api import rm_variance_bp
    from .rm_correction_api import rm_correction_bp
    from .schedule_api import schedule_bp
    from .reports_api import reports_bp
    from .admin_api import admin_bp

    from .search_api import search_bp
    from .rm_calculator_api import rm_calculator_bp
    from .machine_planning_api import machine_planning_bp
    from .laser_welding_api import laser_welding_bp
    from .scheduler.api import scheduler_bp

    app.register_blueprint(pm_bp)
    app.register_blueprint(tools_bp)
    app.register_blueprint(tool_breakdowns_bp)
    app.register_blueprint(production_bp)
    app.register_blueprint(rm_variance_bp)
    app.register_blueprint(rm_correction_bp)
    app.register_blueprint(schedule_bp)
    app.register_blueprint(reports_bp)
    app.register_blueprint(admin_bp)
    app.register_blueprint(search_bp)
    app.register_blueprint(rm_calculator_bp)
    app.register_blueprint(machine_planning_bp)
    app.register_blueprint(laser_welding_bp)
    app.register_blueprint(scheduler_bp)

    from .auth import (
        create_token,
        get_current_user,
        has_rept_access,
        has_rept_plus_access,
        has_scdl_access,
        has_lw_access,
        is_dpr_editor,
        is_lw_editor,
        login_required,
        verify_credentials,
    )

    @app.route("/")
    def index() -> str:
        user = get_current_user()
        if user:
            return redirect(url_for("hub"))
        return redirect(url_for("login"))

    def _login_html(**kwargs):
        response = make_response(render_template("login.html", **kwargs))
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        return response

    @app.route("/login", methods=["GET", "POST"])
    def login():
        scan_available = bool(request.is_secure)
        if request.method == "GET":
            user = get_current_user()
            if user:
                response = make_response(redirect(url_for("hub")))
                response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
                return response
            next_url = request.args.get("next", "").strip()
            return _login_html(next_url=next_url, scan_available=scan_available)

        login_name = request.form.get("login", "").strip()
        password = request.form.get("password", "").strip()
        next_url = request.form.get("next", "").strip()

        if not login_name or not password:
            return _login_html(
                error="Please enter both username and password.",
                next_url=next_url,
                scan_available=scan_available,
            )

        user_info = verify_credentials(login_name, password)
        if not user_info:
            return _login_html(
                error="Invalid username or password.",
                next_url=next_url,
                scan_available=scan_available,
            )

        token = create_token(user_info)
        dest = url_for("hub")
        if next_url.startswith("/") and not next_url.startswith("//"):
            dest = next_url
        # Bridge page replaces /login in history so Back cannot reopen the form.
        response = make_response(
            render_template("login_redirect.html", dest=dest),
            200,
        )
        response.set_cookie(
            "auth_token",
            token,
            httponly=True,
            samesite="Lax",
            max_age=app.config.get("JWT_EXPIRES_IN", 86400),
        )
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        return response

    @app.route("/api/auth/session")
    def auth_session():
        """Lightweight session probe for login bfcache / client guards."""
        user = get_current_user()
        if not user:
            return jsonify({"ok": False}), 401
        return jsonify({
            "ok": True,
            "user": {
                "login": user.get("login") or user.get("sub"),
                "name": user.get("name"),
            },
        })

    @app.route("/logout")
    def logout():
        response = make_response(redirect(url_for("login")))
        response.delete_cookie("auth_token")
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return response

    # ══════════════════════════════════════════════════════════════
    # CENTRAL OPERATIONS HUB — Unified entry point
    # ══════════════════════════════════════════════════════════════

    # Hub RM Variance partial — off while under development; set True with hub.js RM_VARIANCE_HUB_ENABLED
    RM_VARIANCE_HUB_ENABLED = False

    VALID_SECTIONS = {
        "overview", "production", "inventory", "maintenance",
        "rm-variance", "rm-correction", "rm-calculator", "bom", "reports", "reports-manage",
        "admin", "dpr",         "dispatch-calendar", "production-calendar", "machine-planning",
        "laser-welding", "production-scheduler",
    }

    @app.route("/app")
    @login_required
    def hub() -> str:
        user = g.current_user
        from .auth import is_buffer_editor, is_dpr_editor
        from . import rbac
        perms = rbac.get_effective_permissions(
            user.get("userId", 0),
            user.get("login", ""),
            user.get("userId") == 43,
        )

        return render_template(
            "hub.html",
            config=app.config,
            user=user,
            buffer_edit_allowed=is_buffer_editor(user),
            dpr_edit_allowed=is_dpr_editor(user),
            dpr_poll_interval_ms=app.config.get(
                "DPR_POLL_INTERVAL_MS", DPR_POLL_INTERVAL_MS_DEFAULT
            ),
            has_rept=has_rept_access(user),
            has_rept_plus=has_rept_plus_access(user),
            has_scdl=has_scdl_access(user),
            has_lw=has_lw_access(user),
            lw_edit_allowed=is_lw_editor(user),
            effective_permissions=perms,
        )

    @app.route("/app/section/<name>")
    @login_required
    def hub_section(name: str) -> str:
        if name not in VALID_SECTIONS:
            return "Section not found", 404
        if name == "rm-variance" and not RM_VARIANCE_HUB_ENABLED:
            return "Section not found", 404
        # Legacy deep link: RM Calculator now lives under RM & BOM.
        if name == "rm-calculator":
            name = "bom"

        # RBAC Check for partials
        from . import rbac
        from .auth import is_dpr_editor
        user = g.current_user
        perms = rbac.get_effective_permissions(user.get("userId", 0), user.get("login", ""), user.get("userId") == 43)
        
        # Mapping section name to RBAC key (access list)
        key_map = {
            "production": "production",
            "inventory": "rept",
            # Maintenance page is visible when user has any maintenance subsection access
            "rm-variance": "rm_variance",
            # Backward compatibility: RM Correction can be granted via either key.
            "rm-correction": "rm_correction",
            "reports": "rept",
            "dpr": "rept",  # View access via reports
            "dispatch-calendar": "rept",
            "production-calendar": "rept",
            "bom": "rept",
            "machine-planning": "rept",
            "production-scheduler": "scdl",
            "laser-welding": "lw",
        }

        if name == "maintenance":
            if not any(k in perms["access"] for k in ("tools", "preventive_maintenance", "life_report")):
                return "Access denied", 403
        elif name == "reports-manage":
            if "rept_plus" not in perms.get("plusAccess", []):
                return "Access denied", 403
        elif name == "rm-correction":
            if not any(k in perms["access"] for k in ("rm_correction", "rm_variance")):
                return "Access denied", 403
        elif name in key_map and key_map[name] not in perms["access"]:
            return "Access denied", 403

        if name == "admin" and user.get("userId") != 43:
            return "Access denied", 403

        template_name = f"hub_{name.replace('-', '_')}.html"
        extra = {}
        if name == "dpr":
            extra["dpr_edit_allowed"] = is_dpr_editor(user)
        if name == "overview":
            extra["has_rept"] = "rept" in perms["access"]
        return render_template(template_name, **extra)

    @app.route("/__debug_hub", methods=["POST"])
    def debug_hub_log():
        import json
        from pathlib import Path

        path = Path(app.root_path).resolve().parent / "debug-595054.log"
        payload = request.get_json(force=True, silent=True) or {}
        try:
            with path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
        except OSError:
            pass
        return ("", 204)

    @app.route("/machine/<path:token>")
    def machine_dpr_landing(token: str) -> Any:
        """Shop-floor landing from printed DPR QR (HTTP payload unchanged).

        HTTP opens stay view-only (no redirect). HTTPS (PWA :5443) unlocks Add to bin
        without login; DPR row edits still need an editor session.
        """
        from .auth import get_current_user, is_dpr_editor
        from .models import fetch_dpr_machine_by_qr_token

        tok = str(token or "").strip()
        if not tok:
            return render_template("machine_dpr_not_found.html"), 404
        row = fetch_dpr_machine_by_qr_token(tok)
        if not row:
            return render_template("machine_dpr_not_found.html"), 404
        user = get_current_user()
        return render_template(
            "machine_dpr.html",
            token=tok,
            user=user or {},
            dpr_edit_allowed=is_dpr_editor(user) if user else False,
            machine_bin_allowed=bool(request.is_secure),
            dpr_poll_interval_ms=app.config.get(
                "DPR_POLL_INTERVAL_MS", DPR_POLL_INTERVAL_MS_DEFAULT
            ),
        )

    @app.route("/bin/<token>/tag")
    def bin_tag(token: str) -> Any:
        """Printable in-process identification tag for one bin card.

        HTTPS (PWA floor): printable without login, same unlock as Add to bin.
        HTTP: still requires a DPR editor session.
        """
        from urllib.parse import quote

        from .auth import get_current_user, is_dpr_editor
        from .bin_cards import bin_tag_copies

        if not request.is_secure:
            user = get_current_user()
            nxt = request.full_path if request.query_string else request.path
            if not user:
                return redirect(url_for("login", next=nxt))
            if not is_dpr_editor(user):
                return "You are not allowed to print bin tags.", 403
        raw_bins = (request.args.get("bins") or "").strip()
        bins = None
        if raw_bins:
            try:
                bins = int(raw_bins)
            except ValueError:
                return "Bins must be a number", 400
        try:
            payload = bin_tag_copies(token, bins)
        except ValueError as exc:
            return str(exc), 404
        return render_template(
            "bin_tag.html",
            card=payload["card"],
            copies=payload["copies"],
            posted=payload["posted"],
            qr_src=f"/api/dpr/bin/{quote(str(payload['card']['qrToken']))}/qr.png",
            autoprint=(request.args.get("print") or "").strip() == "1",
        )

    @app.route("/bin/<token>")
    def bin_scan(token: str) -> Any:
        """QR on the tag. Opens weighing for this card, after login if needed."""
        from urllib.parse import quote

        from .auth import get_current_user

        dest = f"/weighing?card={quote(str(token or '').strip())}"
        if not get_current_user():
            return redirect(url_for("login", next=dest))
        return redirect(dest)

    @app.route("/weighing")
    def weighing_station() -> Any:
        """Shop-floor weighing: open a pending bin card and post the ERP production entry."""
        from .auth import get_current_user, is_dpr_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/weighing"
            return redirect(url_for("login", next=nxt))
        if not is_dpr_editor(user):
            return "You are not allowed to post production entries.", 403
        return render_template("weighing.html", user=user)

    @app.route("/qr-codes/<path:filename>")
    def qr_codes_file(filename: str) -> Any:
        """Pre-generated DPR PNGs (`qr-codes/`). Public GET so hub modal and printed paths work without extra auth."""
        from .models import get_dpr_qr_storage_dir

        base = str(get_dpr_qr_storage_dir())
        safe = secure_filename(os.path.basename(filename))
        if not safe:
            return "Not found", 404
        path = os.path.join(base, safe)
        if not path.startswith(base) or not os.path.isfile(path):
            return "Not found", 404
        return send_from_directory(base, safe, mimetype="image/png")

    # ── PWA: root-scoped service worker + offline shell ─────────────
    @app.route("/sw.js")
    def service_worker() -> Any:
        """Serve the service worker at / so it can claim scope '/'."""
        response = make_response(
            send_from_directory(app.static_folder, "js/sw.js", mimetype="application/javascript")
        )
        response.headers["Service-Worker-Allowed"] = "/"
        response.headers["Cache-Control"] = "no-cache"
        return response

    @app.route("/offline")
    def offline() -> str:
        """Public offline fallback page (no auth) for the service worker."""
        return render_template("offline.html")

    @app.route("/ca.crt")
    def download_ca_cert() -> Any:
        """Public CA download so phones/PCs can install trust before using HTTPS."""
        path = _ca_cert_path()
        if not path:
            return "CA certificate not found. Run: python tools/gen_local_ca.py --host <LAN-IP>", 404
        return send_file(
            path,
            mimetype="application/x-x509-ca-cert",
            as_attachment=True,
            download_name="operations-hub-ca.crt",
            max_age=0,
        )

    @app.route("/trust")
    def trust_ca() -> Any:
        """HTTP-friendly instructions + download for installing the local CA (Android PWA)."""
        path = _ca_cert_path()
        return render_template(
            "trust.html",
            ca_available=bool(path),
            https_url=_https_hint_url(),
        )

    from .inventory_snapshot import bootstrap_inventory_report_rows, start_inventory_snapshot_scheduler

    bootstrap_inventory_report_rows(app)
    start_inventory_snapshot_scheduler(app)

    return app


if __name__ == "__main__":
    flask_app = create_app()
    host = os.environ.get("APP_HOST", "0.0.0.0")
    port = int(os.environ.get("APP_PORT", os.environ.get("PORT", "5000")))
    flask_app.run(debug=True, host=host, port=port, threaded=True)
