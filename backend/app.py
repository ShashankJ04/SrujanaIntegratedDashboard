from __future__ import annotations

import os
import sys
from typing import Any, Dict, Optional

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


def _apk_path() -> Optional[str]:
    """Locate the sideload APK for /trust, beside the exe or in the project."""
    names = ("OperationsHub.apk", os.path.join("android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"))
    roots: list[str] = []
    if getattr(sys, "frozen", False):
        roots.append(os.path.dirname(os.path.abspath(sys.executable)))
    roots.append(_project_root())
    for root in roots:
        for name in names:
            path = os.path.normpath(os.path.join(root, name))
            if os.path.isfile(path):
                return path
    return None


def _apk_version(path: str) -> Optional[tuple[int, str]]:
    """Read versionCode and versionName written into the APK at build time."""
    import zipfile

    try:
        with zipfile.ZipFile(path) as bundle:
            lines = bundle.read("assets/version.txt").decode("utf-8").strip().splitlines()
    except (KeyError, OSError, zipfile.BadZipFile, UnicodeError):
        return None
    if not lines or not lines[0].isdigit():
        return None
    name = lines[1].strip() if len(lines) > 1 and lines[1].strip() else lines[0]
    return int(lines[0]), name


def _https_hint_url() -> str:
    """Best-effort HTTPS origin for trust-page instructions."""
    public = (os.environ.get("PUBLIC_BASE_URL") or "").strip().rstrip("/")
    if public.lower().startswith("https://"):
        return public
    ssl_port = os.environ.get("APP_SSL_PORT", "5443")
    host = (request.host or "").split(":")[0] or "127.0.0.1"
    return f"https://{host}:{ssl_port}"


SF_MACHINE_PATH_COOKIE = "sf_machine_path"
SF_MACHINE_PATH_MAX_AGE = 30 * 24 * 60 * 60  # 30 days


def _normalize_machine_dpr_path(raw: Any) -> str:
    """Return `/machine/<token>` or empty if the value is not a safe relative path."""
    path = str(raw or "").strip()
    if not path.startswith("/machine/"):
        return ""
    if "://" in path or path.startswith("//") or "\\" in path or "\n" in path or "\r" in path:
        return ""
    rest = path[len("/machine/") :]
    if not rest or ".." in rest.split("/"):
        return ""
    return f"/machine/{rest}"


def _read_machine_dpr_path_cookie() -> str:
    return _normalize_machine_dpr_path(request.cookies.get(SF_MACHINE_PATH_COOKIE))


def _set_machine_dpr_path_cookie(response: Any, token: str) -> Any:
    from urllib.parse import quote

    tok = str(token or "").strip()
    if not tok:
        return response
    path = _normalize_machine_dpr_path(f"/machine/{quote(tok, safe='')}")
    if not path:
        return response
    response.set_cookie(
        SF_MACHINE_PATH_COOKIE,
        path,
        max_age=SF_MACHINE_PATH_MAX_AGE,
        path="/",
        samesite="Lax",
        httponly=False,
    )
    return response


SF_MACHINE_MISS_COOKIE = "sf_machine_miss"


def _machine_dpr_path_for_token(token: str) -> str:
    from urllib.parse import quote

    tok = str(token or "").strip()
    if not tok:
        return ""
    return _normalize_machine_dpr_path(f"/machine/{quote(tok, safe='')}")


def _reject_machine_dpr_path(response: Any, token: str) -> Any:
    """Drop a machine link the server just refused, so the DPR tab does not open it again."""
    path = _machine_dpr_path_for_token(token)
    if not path:
        return response
    response.set_cookie(
        SF_MACHINE_MISS_COOKIE,
        path,
        max_age=120,
        path="/",
        samesite="Lax",
        httponly=False,
    )
    if _read_machine_dpr_path_cookie() == path:
        response.delete_cookie(SF_MACHINE_PATH_COOKIE, path="/", samesite="Lax")
    return response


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
        from .outward_dc import ensure_outward_dc_drafts_table

        ensure_outward_dc_drafts_table()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "Outward drafts table bootstrap failed: %s", exc
        )

    try:
        from .lw_floor import ensure_lw_activity_table

        ensure_lw_activity_table()
    except Exception as exc:
        import logging

        logging.getLogger(__name__).warning(
            "LW activity table bootstrap failed: %s", exc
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
    from .track_api import track_bp
    from .rm_calculator_api import rm_calculator_bp
    from .machine_planning_api import machine_planning_bp
    from .laser_welding_api import laser_welding_bp
    from .lw_floor_api import lw_floor_bp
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
    app.register_blueprint(track_bp)
    app.register_blueprint(rm_calculator_bp)
    app.register_blueprint(machine_planning_bp)
    app.register_blueprint(laser_welding_bp)
    app.register_blueprint(lw_floor_bp)
    app.register_blueprint(scheduler_bp)

    # Warm shop-floor DC modules before the first request. /inward fires
    # pending+posted in parallel; a cold import race can raise
    # "partially initialized module … inward_dc".
    try:
        from . import dc_consumed as _dc_consumed  # noqa: F401
        from . import inward_dc as _inward_dc  # noqa: F401
        from . import outward_dc as _outward_dc  # noqa: F401
        from . import schedule_dispatch as _schedule_dispatch  # noqa: F401
    except Exception:
        import logging

        logging.getLogger(__name__).exception("Shop-floor DC module warm-import failed")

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
        shop_floor_perms,
        verify_credentials,
    )

    @app.context_processor
    def _inject_shop_floor_perms() -> Dict[str, Any]:
        if "sf_perms" not in g:
            g.sf_perms = shop_floor_perms(get_current_user())
        return {"sf_perms": g.sf_perms}

    def _shop_floor_forbidden(need: str, user: Optional[Dict[str, Any]]) -> Any:
        return render_template(
            "shop_floor_forbidden.html",
            user=user or {},
            need=need,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        ), 403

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
        # Same shop-floor scan UI on HTTP and HTTPS (live camera still needs secure context).
        scan_available = True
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

        Add to bin is unlocked without login on both HTTP and HTTPS (machine QR
        token is enough). Full DPR row edits still need an editor session; guests
        get a limited floor edit (operator / tool / machine status).

        A code that is not a registered machine opens Track search with that
        code already filled in, instead of a dead-end page.
        """
        from urllib.parse import quote

        from .auth import get_current_user, is_dpr_editor
        from .models import fetch_dpr_machine_by_qr_token

        tok = str(token or "").strip()
        row = fetch_dpr_machine_by_qr_token(tok) if tok else None
        if not row:
            dest = f"/track?q={quote(tok, safe='')}" if tok else "/track"
            response = make_response(redirect(dest))
            return _reject_machine_dpr_path(response, tok)
        user = get_current_user()
        response = make_response(
            render_template(
                "machine_dpr.html",
                token=tok,
                user=user or {},
                dpr_edit_allowed=is_dpr_editor(user) if user else False,
                machine_bin_allowed=True,
                dpr_poll_interval_ms=app.config.get(
                    "DPR_POLL_INTERVAL_MS", DPR_POLL_INTERVAL_MS_DEFAULT
                ),
            )
        )
        return _set_machine_dpr_path_cookie(response, tok)

    @app.route("/bin/<token>/tag")
    def bin_tag(token: str) -> Any:
        """Printable in-process identification tag for one bin card.

        Printable without login on HTTP and HTTPS (same unlock as Add to bin).
        """
        from urllib.parse import quote

        from .bin_cards import bin_tag_copies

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
        autoprint = (request.args.get("print") or "").strip() == "1"
        opsprint = (request.args.get("opsprint") or "").strip() == "1"
        return render_template(
            "bin_tag.html",
            card=payload["card"],
            copies=payload["copies"],
            posted=payload["posted"],
            qr_src=f"/api/dpr/bin/{quote(str(payload['card']['qrToken']))}/qr.png",
            autoprint=autoprint,
            # opsprint=1: landscape thermal layout for RollCast / system print.
            opsprint=opsprint,
        )

    @app.route("/bin/<token>")
    def bin_scan(token: str) -> Any:
        """QR on the tag: pending card on weighing, posted bin on its lot page."""
        from urllib.parse import quote

        from .auth import get_current_user
        from .bin_cards import bin_qr_href, get_bin_card_by_token

        raw = str(token or "").strip()
        tok = quote(raw, safe="")
        user = get_current_user()
        if not user:
            # Come back here after sign-in so the right destination is picked.
            return redirect(url_for("login", next=f"/bin/{tok}"))
        href = bin_qr_href(raw)
        if href:
            return redirect(href)
        if get_bin_card_by_token(raw):
            return redirect(f"/bin/{tok}/tag")
        return "Tag not found", 404

    def _track_page(kind: str, code: str, next_path: str) -> Any:
        """One tracking page for a lot, DC or QA QR, and for the search page."""
        from .auth import get_current_user

        user = get_current_user()
        if not user:
            return redirect(url_for("login", next=next_path))
        if not shop_floor_perms(user)["track"]:
            return _shop_floor_forbidden("track", user)
        return render_template(
            "track.html",
            user=user,
            track_kind=kind,
            track_code=code,
            sf_track_active=True,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/track")
    def track_search_page() -> Any:
        """Find and follow any bin, lot, DC or QA QR."""
        nxt = request.full_path if request.query_string else "/track"
        return _track_page("search", "", nxt)

    @app.route("/track/bin/<token>")
    def track_bin_legacy(token: str) -> Any:
        """Old bin track URLs → weighing (pending) or lot page (posted)."""
        from .bin_cards import bin_qr_href, get_bin_card_by_token

        raw = str(token or "").strip()
        href = bin_qr_href(raw)
        if href:
            return redirect(href)
        if get_bin_card_by_token(raw):
            from urllib.parse import quote

            return redirect(f"/bin/{quote(raw, safe='')}/tag")
        return "Tag not found", 404

    @app.route("/weighing")
    def weighing_station() -> Any:
        """Shop-floor weighing: open a pending bin card and post the ERP production entry."""
        from .auth import get_current_user, is_weighing_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/weighing"
            return redirect(url_for("login", next=nxt))
        if not is_weighing_editor(user):
            return _shop_floor_forbidden("weighing", user)
        return render_template(
            "weighing.html",
            user=user,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/outward")
    def outward_compose() -> Any:
        """Shop-floor outward DC: scan lots onto one supplier delivery challan."""
        from .auth import get_current_user, is_outward_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/outward"
            return redirect(url_for("login", next=nxt))
        if not is_outward_editor(user):
            return _shop_floor_forbidden("outward", user)
        return render_template(
            "outward.html",
            user=user,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/inward")
    def inward_receive() -> Any:
        """Shop-floor inward: pending outward lines and receive against a DC."""
        from .auth import get_current_user, is_inward_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/inward"
            return redirect(url_for("login", next=nxt))
        if not is_inward_editor(user):
            return _shop_floor_forbidden("inward", user)
        return render_template(
            "inward.html",
            user=user,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/dispatch")
    def schedule_dispatch() -> Any:
        """Shop-floor schedule dispatch: create pre-dispatch from FG lots (→ PDIR)."""
        from .auth import get_current_user, is_dispatch_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/dispatch"
            return redirect(url_for("login", next=nxt))
        if not is_dispatch_editor(user):
            return _shop_floor_forbidden("dispatch", user)
        return render_template(
            "dispatch.html",
            user=user,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/dispatch/cards/<int:sd_id>")
    def dispatch_cards_print(sd_id: int) -> Any:
        """Accepted tags for a posted dispatch. Same layout as ERP printCard.htm."""
        from .auth import get_current_user, is_dispatch_editor
        from .schedule_dispatch import dispatch_print_cards

        user = get_current_user()
        if not user:
            return redirect(url_for("login", next=request.full_path))
        if not is_dispatch_editor(user):
            return _shop_floor_forbidden("dispatch", user)
        autoprint = (request.args.get("print") or "").strip() == "1"
        opsprint = (request.args.get("opsprint") or "").strip() == "1"
        try:
            data = dispatch_print_cards(sd_id)
        except ValueError as exc:
            return render_template(
                "dispatch_cards_print.html",
                error=str(exc),
                cards=[],
                autoprint=False,
                opsprint=opsprint,
            )
        return render_template(
            "dispatch_cards_print.html",
            error="",
            autoprint=autoprint,
            opsprint=opsprint,
            **data,
        )

    @app.route("/cs/<int:cs_id>")
    def schedule_track_view(cs_id: int) -> Any:
        """Schedule QR opens this customer schedule (every dispatch under it)."""
        return _track_page("schedule", str(int(cs_id)), f"/cs/{int(cs_id)}")

    @app.route("/sd/<int:sd_id>")
    def dispatch_track_view(sd_id: int) -> Any:
        """Dispatch QR opens this dispatch's tracking page (status, lots, tags)."""
        return _track_page("dispatch", str(int(sd_id)), f"/sd/{int(sd_id)}")

    @app.route("/lw")
    def lw_floor_page() -> Any:
        """Shop-floor laser welding: badge + lot QR to start a task, badge again to finish."""
        from .auth import get_current_user, is_lw_floor_editor

        user = get_current_user()
        if not user:
            nxt = request.full_path if request.query_string else "/lw"
            return redirect(url_for("login", next=nxt))
        if not is_lw_floor_editor(user):
            return _shop_floor_forbidden("lw", user)
        return render_template(
            "lw_floor.html",
            user=user,
            machine_dpr_path=_read_machine_dpr_path_cookie(),
        )

    @app.route("/lw/badges")
    def lw_badges_print() -> Any:
        """Printable operator badges (one QR per active laser welding operator)."""
        from .auth import get_current_user, is_lw_floor_editor
        from .lw_floor import list_badge_operators

        user = get_current_user()
        if not user:
            return redirect(url_for("login", next="/lw/badges"))
        if not is_lw_floor_editor(user):
            return _shop_floor_forbidden("lw", user)
        ids = {
            int(x) for x in (request.args.get("ids") or "").split(",") if x.strip().isdigit()
        }
        ops = [o for o in list_badge_operators() if not ids or int(o["id"]) in ids]
        return render_template("lw_badges_print.html", operators=ops)

    @app.route("/lw/bins")
    def lw_bins_print() -> Any:
        """Printable output-bin labels: ?activity=<id> (all bins of that step) or ?codes=a,b."""
        from .auth import get_current_user, is_lw_floor_editor
        from . import lw_floor

        user = get_current_user()
        if not user:
            return redirect(url_for("login", next=request.full_path))
        if not is_lw_floor_editor(user):
            return _shop_floor_forbidden("lw", user)
        bins: list = []
        error = ""
        try:
            act = request.args.get("activity", "")
            if act.isdigit():
                bins = lw_floor.activity_bins(int(act))
            for code in [c for c in (request.args.get("codes") or "").split(",") if c.strip()]:
                bins.append(lw_floor.get_bin_for_print(code.strip()))
        except ValueError as exc:
            error = str(exc)
        return render_template(
            "lw_bins_print.html",
            bins=bins,
            error=error,
            autoprint=(request.args.get("print") or "").strip() == "1",
            opsprint=(request.args.get("opsprint") or "").strip() == "1",
        )

    @app.route("/lwbin/<string:code>")
    def lw_bin_scan(code: str) -> Any:
        """A laser welding bin QR: its tracking card (the next step is started from /lw)."""
        return _track_page("lwbin", code, f"/lwbin/{code}")

    @app.route("/badge/<string:code>")
    def lw_badge_scan(code: str) -> Any:
        """A badge scanned with a phone camera opens /lw with that badge (checked there)."""
        from urllib.parse import quote

        return redirect(f"/lw?badge={quote(code, safe='-')}")

    def _return_print_ids() -> list[int]:
        raw = (request.args.get("ids") or "").strip()
        ids: list[int] = []
        for part in raw.split(","):
            part = part.strip()
            if not part.isdigit():
                continue
            qd_id = int(part)
            if qd_id > 0 and qd_id not in ids:
                ids.append(qd_id)
        return ids[:40]

    def _render_return_print(qd_ids: list[int]) -> Any:
        from .auth import get_current_user
        from .inward_dc import return_tag_copies

        user = get_current_user()
        dest = "/return/print?ids=" + ",".join(str(i) for i in qd_ids)
        if not user:
            return redirect(url_for("login", next=dest))
        if not shop_floor_perms(user)["track"]:
            return _shop_floor_forbidden("track", user)
        raw_bins = (request.args.get("bins") or "").strip()
        bins = None
        if raw_bins:
            try:
                bins = int(raw_bins)
            except ValueError:
                return "Bins must be a number", 400
        try:
            payload = return_tag_copies(qd_ids, bins=bins)
        except ValueError as exc:
            return str(exc), 404
        return render_template(
            "inward_return_print.html",
            receipts=payload["receipts"],
            pages=payload["pages"],
            autoprint=(request.args.get("print") or "").strip() == "1",
            opsprint=(request.args.get("opsprint") or "").strip() == "1",
        )

    @app.route("/return/print")
    def inward_returns_print() -> Any:
        """One page of supplier-return QRs, stacked, for the ids just posted."""
        qd_ids = _return_print_ids()
        if not qd_ids:
            return "No QR ids", 400
        return _render_return_print(qd_ids)

    @app.route("/return/<int:qd_id>/print")
    def inward_return_print(qd_id: int) -> Any:
        """Printable return QR for a supplier inward receipt."""
        return _render_return_print([qd_id])

    @app.route("/return/<int:qd_id>")
    def inward_return_view(qd_id: int) -> Any:
        """Scan landing for a QA QR: its tracking page (QA is completed on /inward)."""
        return _track_page("qa", str(int(qd_id)), f"/return/{qd_id}")

    @app.route("/dc/<path:report_no>/print")
    def outward_dc_print(report_no: str) -> Any:
        """Printable JOB ORDER CUM DELIVERY CHALLAN (3 copies) with scan QR."""
        from .auth import get_current_user
        from .db import fetch_one
        from .outward_dc import get_dc_report, normalize_dc_report_no

        user = get_current_user()
        if not user:
            dest = f"/dc/{report_no}/print"
            return redirect(url_for("login", next=dest))
        if not shop_floor_perms(user)["track"]:
            return _shop_floor_forbidden("track", user)
        rn = normalize_dc_report_no(report_no)
        try:
            report = get_dc_report(rn)
        except ValueError as exc:
            return str(exc), 404
        # Global HSN for supplier DCs — erp_properties.EP_ID = 8.
        hsn_row = fetch_one(
            "SELECT EP_VALUE AS hsn FROM erp_properties WHERE EP_ID = %s LIMIT 1",
            (8,),
        )
        hsn_code = str((hsn_row or {}).get("hsn") or "").strip()
        return render_template(
            "outward_dc_print.html",
            report=report,
            hsn_code=hsn_code,
            qr_src=f"/api/outward/dc/{rn}/qr.png",
            copies=("ORIGINAL", "DUPLICATE", "EXTRA COPY"),
            autoprint=(request.args.get("print") or "").strip() == "1",
        )

    @app.route("/dc/<path:report_no>")
    def outward_dc_view(report_no: str) -> Any:
        """DC report QR opens the DC's tracking page (stage, lots, receipts, actions)."""
        from .outward_dc import normalize_dc_report_no

        rn = normalize_dc_report_no(report_no)
        if not rn:
            return "DC number is required", 404
        return _track_page("dc", rn, f"/dc/{rn}")

    @app.route("/lot/<path:lot_no>")
    def lot_trail_view(lot_no: str) -> Any:
        """Lot QR / typed LN opens the lot's tracking page (bins before it, DCs after it)."""
        lot = str(lot_no or "").strip()
        if not lot:
            return "Lot number is required", 404
        return _track_page("lot", lot, f"/lot/{lot}")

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

    @app.route("/operations-hub.apk")
    def download_apk() -> Any:
        """Public APK download so shop-floor phones can install the shell from /trust."""
        path = _apk_path()
        if not path:
            return "Operations Hub app not found. Place OperationsHub.apk next to the server.", 404
        return send_file(
            path,
            mimetype="application/vnd.android.package-archive",
            as_attachment=True,
            download_name="OperationsHub.apk",
            max_age=0,
        )

    @app.route("/app-version")
    def app_version() -> Any:
        """Version of the APK currently served, so the shell can offer an update."""
        path = _apk_path()
        parsed = _apk_version(path) if path else None
        if not parsed:
            return jsonify(available=False), 404
        code, name = parsed
        return jsonify(available=True, versionCode=code, versionName=name)

    @app.route("/trust")
    def trust_ca() -> Any:
        """HTTP-friendly instructions + downloads for the local CA and the shop-floor app."""
        path = _ca_cert_path()
        return render_template(
            "trust.html",
            ca_available=bool(path),
            apk_available=bool(_apk_path()),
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
