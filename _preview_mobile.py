"""Temporary phone-layout preview. Does not touch the database."""
from flask import Flask, render_template

app = Flask(__name__, template_folder="templates", static_folder="static")
USER = {"name": "Preview", "login": "preview", "userId": 1}
PERMS = {
    "access": ["rept", "production", "scdl", "lw", "tools", "preventive_maintenance", "life_report"],
    "plusAccess": ["rept_plus"],
}


@app.route("/login")
def login():
    return render_template("login.html", error="Invalid username or password.", next_url="")


@app.route("/app")
def hub():
    return render_template(
        "hub.html",
        user=USER,
        buffer_edit_allowed=False,
        dpr_edit_allowed=False,
        dpr_poll_interval_ms=30000,
        has_rept=True,
        has_rept_plus=True,
        has_scdl=True,
        has_lw=True,
        lw_edit_allowed=False,
        effective_permissions=PERMS,
    )


@app.route("/app/section/<name>")
def section(name):
    ctx = {"dpr_edit_allowed": False, "has_rept": True}
    return render_template(f"hub_{name.replace('-', '_')}.html", **ctx)


@app.route("/weighing")
def weighing():
    return render_template("weighing.html", user=USER)


@app.route("/machine/preview")
def machine_dpr():
    return render_template(
        "machine_dpr.html",
        token="preview",
        user=USER,
        dpr_edit_allowed=False,
        dpr_poll_interval_ms=30000,
    )


@app.route("/machine-missing")
def machine_missing():
    return render_template("machine_dpr_not_found.html")


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5055, threaded=True)
