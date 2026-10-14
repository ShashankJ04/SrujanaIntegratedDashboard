"""Reports store — manages report groups and definitions in a JSON file.

Port of dashboards/backend/src/db/reportsStore.ts.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .config import Config

logger = logging.getLogger(__name__)


def _store_path() -> str:
    configured = str(getattr(Config, "REPORTS_STORE_FILE", "") or "").strip()
    if configured:
        return configured
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "data", "reports.json")


def seed_reports_store_from_bundle_if_needed() -> None:
    """Optional one-time seed from a PyInstaller bundle (if data was ever packed).

    Operational data normally lives outside the exe (APP_DATA_DIR / REPORTS_STORE_FILE
    next to Operations.exe). If no bundle copy exists, this is a no-op — runtime
    files under APP_DATA_DIR are used as-is.
    """
    if not getattr(sys, "frozen", False):
        return
    meipass = getattr(sys, "_MEIPASS", None)
    if not meipass:
        return
    bundled_path = Path(meipass) / "data" / "reports.json"
    if not bundled_path.is_file():
        # Expected: data is not packaged; app reads APP_DATA_DIR at runtime.
        return
    dest_path = Path(Config.REPORTS_STORE_FILE)
    try:
        dest_path.parent.mkdir(parents=True, exist_ok=True)

        if not dest_path.is_file():
            shutil.copyfile(bundled_path, dest_path)
            logger.info("Installed reports store from bundle to %s", dest_path)
            return

        try:
            with open(dest_path, encoding="utf-8") as f:
                raw = f.read().strip()
            # Validate runtime JSON. If valid, do not rewrite on every start.
            json.loads(raw) if raw else {"groups": [], "reports": []}
            return
        except (json.JSONDecodeError, OSError):
            shutil.copyfile(bundled_path, dest_path)
            logger.warning("Runtime reports.json was invalid — replaced from bundle (%s).", dest_path)
            return
    except Exception as e:
        logger.warning("Could not sync reports.json from bundle: %s", e)


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ensure_store() -> None:
    path = _store_path()
    d = os.path.dirname(path)
    if not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    if not os.path.isfile(path):
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"groups": [], "reports": []}, f, indent=2)


def _read_store() -> Dict[str, Any]:
    _ensure_store()
    with open(_store_path(), "r", encoding="utf-8") as f:
        content = f.read().strip()
        if not content:
            return {"groups": [], "reports": []}
        parsed = json.loads(content)
    reports = _normalize_reports(parsed.get("reports") or [])
    return {
        "groups": parsed.get("groups") or [],
        "reports": reports,
    }


_hash_cache: Dict[str, Any] = {"key": None, "hash": ""}


def _invalidate_hash_cache() -> None:
    _hash_cache["key"] = None
    _hash_cache["hash"] = ""


def _write_store(data: Dict[str, Any]) -> None:
    _invalidate_hash_cache()
    _ensure_store()
    with open(_store_path(), "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def content_hash() -> str:
    """SHA-256 of the canonical store. Recomputed only when the file changes."""
    path = _store_path()
    _ensure_store()
    try:
        st = os.stat(path)
        key: Any = (getattr(st, "st_mtime_ns", st.st_mtime), st.st_size)
    except OSError:
        key = None
    if key is not None and _hash_cache["key"] == key and _hash_cache["hash"]:
        return str(_hash_cache["hash"])
    store = _read_store()
    payload = json.dumps(
        {"groups": store.get("groups") or [], "reports": store.get("reports") or []},
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    _hash_cache["key"] = key
    _hash_cache["hash"] = digest
    return digest


def get_catalog(pinned_only: bool = False) -> Dict[str, Any]:
    """Groups in store order, each with its reports sorted by name."""
    store = _read_store()
    groups_out: List[Dict[str, Any]] = []
    for group in store.get("groups") or []:
        gid = group.get("id")
        reports = [r for r in (store.get("reports") or []) if r.get("groupId") == gid]
        if pinned_only:
            reports = [r for r in reports if bool(r.get("pinned", False))]
        if pinned_only and not reports:
            continue
        reports.sort(key=lambda r: str(r.get("name") or ""))
        groups_out.append({
            "id": gid,
            "name": group.get("name") or "",
            "reports": reports,
        })
    return {"hash": content_hash(), "groups": groups_out}


def _extract_variables(query_template: str) -> List[str]:
    found: List[str] = []
    seen = set()
    for m in re.finditer(r"\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}", query_template):
        name = m.group(1)
        if name not in seen:
            seen.add(name)
            found.append(name)
    return found


def _is_safe_drilldown_column_name(name: str) -> bool:
    return bool(re.fullmatch(r"[a-zA-Z0-9_ .()/%-]+", str(name or "")))


BUILTIN_REPORT_HANDLERS: Tuple[str, ...] = (
    "lw_activity",
    "lw_stock",
    "lw_qa",
    "lw_scrap",
    "component_stock",
    "nr_dc_stock",
)


def _normalize_handler(value: Any) -> str:
    handler = str(value or "").strip()
    if not handler:
        return ""
    if handler not in BUILTIN_REPORT_HANDLERS:
        raise ValueError(f"Invalid report handler: {handler}")
    return handler


def _normalize_filter_column(value: Any) -> str:
    col = str(value or "").strip()
    if not col:
        return ""
    if not _is_safe_drilldown_column_name(col):
        raise ValueError("Invalid filter column name")
    return col


def _default_variables_for_handler(handler: str) -> List[str]:
    if handler in ("lw_stock", "component_stock", "nr_dc_stock"):
        return []
    return ["from_date", "to_date"]


def _normalize_no_format_columns(raw: Any) -> List[str]:
    """Validate and normalise the noFormatColumns list."""
    if not isinstance(raw, list):
        return []
    out: List[str] = []
    seen: set = set()
    for item in raw:
        col = str(item or "").strip()
        if not col or not _is_safe_drilldown_column_name(col):
            continue
        key = col.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(col)
    return out


# ── Expansions ──────────────────────────────────────────────────────────


def _normalize_expansion(
    expansion: Any,
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    """Normalise a single expansion rule (lenient — drops invalid entries)."""
    if not isinstance(expansion, dict):
        return None
    target_id = str(expansion.get("targetReportId", "")).strip()
    label = str(expansion.get("label", "")).strip()
    mapping = expansion.get("variables")
    if not target_id or not isinstance(mapping, dict):
        return None
    target = report_by_id.get(target_id)
    if not target:
        return None
    target_vars = set(target.get("variables") or [])
    src_vars = list(source_report_vars or [])
    normalized_map: Dict[str, Dict[str, str]] = {}
    for child_var, source_spec in mapping.items():
        t = str(child_var).strip()
        if not t or t not in target_vars:
            continue
        ns = _normalize_source_spec(source_spec, src_vars)
        if not ns:
            continue
        normalized_map[t] = ns
    if not normalized_map:
        return None
    out: Dict[str, Any] = {
        "targetReportId": target_id,
        "variables": normalized_map,
    }
    if label:
        out["label"] = label
    return out


def _normalize_expansions(
    report: Dict[str, Any],
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """Normalise the expansions list on a report (lenient read-path)."""
    raw = report.get("expansions")
    if not isinstance(raw, list):
        return []
    out: List[Dict[str, Any]] = []
    for item in raw:
        norm = _normalize_expansion(item, report_by_id, source_report_vars)
        if norm:
            out.append(norm)
            break  # only one expansion allowed
    return out


def _detect_expansion_cycle(
    report_id: str,
    target_id: str,
    report_by_id: Dict[str, Dict[str, Any]],
) -> bool:
    """Walk the expansion chain from *target_id*; return True if *report_id* is reachable."""
    visited: set = {report_id}
    cursor = target_id
    while cursor:
        if cursor in visited:
            return True
        visited.add(cursor)
        target_report = report_by_id.get(cursor)
        if not target_report:
            break
        expansions = target_report.get("expansions") or []
        if not expansions:
            break
        cursor = str(expansions[0].get("targetReportId") or "").strip()
    return False


def _validate_and_normalize_expansion_from_input(
    expansion: Any,
    report_id: str,
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    """Strict validator for a user-supplied expansion rule."""
    if expansion is None:
        return None
    if not isinstance(expansion, dict):
        raise ValueError("Expansion rule must be an object")

    target_id = str(expansion.get("targetReportId", "")).strip()
    label = str(expansion.get("label", "")).strip()
    mapping = expansion.get("variables")

    if not target_id:
        raise ValueError("Expansion: targetReportId is required")
    if not isinstance(mapping, dict) or not mapping:
        raise ValueError("Expansion: variables mapping is required")

    target = report_by_id.get(target_id)
    if not target:
        raise ValueError("Expansion: target report not found")

    # Circular reference check
    if _detect_expansion_cycle(report_id, target_id, report_by_id):
        raise ValueError(
            "Expansion: circular reference detected — "
            "this would create an infinite expansion chain"
        )

    target_vars = list(target.get("variables") or [])
    target_var_set = set(target_vars)
    src_vars = list(source_report_vars or [])

    normalized_map: Dict[str, Dict[str, str]] = {}
    for child_var, source_spec in mapping.items():
        t = str(child_var).strip()
        if not t:
            raise ValueError("Expansion: child variable name is required")
        if t not in target_var_set:
            raise ValueError(
                f'Expansion: "{t}" is not an input of the target report'
            )
        ns = _normalize_source_spec(source_spec, src_vars)
        if not ns:
            raise ValueError(
                f'Expansion: invalid source mapping for child input "{t}"'
            )
        normalized_map[t] = ns

    # All target variables must be mapped
    if len(target_vars) > 0:
        missing = [v for v in target_vars if v not in normalized_map]
        if missing:
            raise ValueError(
                f'Expansion: target report requires all inputs; missing {", ".join(missing)}'
            )

    out: Dict[str, Any] = {
        "targetReportId": target_id,
        "variables": normalized_map,
    }
    if label:
        out["label"] = label
    return out


def _validate_and_normalize_expansions_from_input(
    expansions: Any,
    report_id: str,
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """Validate user-supplied expansions list (max one entry)."""
    if expansions is None:
        return []
    if not isinstance(expansions, list):
        raise ValueError("expansions must be a list")
    if len(expansions) == 0:
        return []
    # Only the first entry is used
    first = expansions[0] if expansions else None
    norm = _validate_and_normalize_expansion_from_input(
        first, report_id, report_by_id, source_report_vars
    )
    return [norm] if norm else []


def _normalize_reports(reports: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    report_by_id = {
        str(r.get("id")): r
        for r in reports
        if isinstance(r, dict) and isinstance(r.get("id"), str)
    }
    normalized: List[Dict[str, Any]] = []
    for report in reports:
        if not isinstance(report, dict):
            continue
        next_report = dict(report)
        next_report["pinned"] = bool(report.get("pinned", False))
        drilldowns = _normalize_drilldowns(
            report,
            report_by_id,
            source_report_vars=report.get("variables") or [],
        )
        if drilldowns:
            next_report["drilldowns"] = drilldowns
        else:
            next_report.pop("drilldowns", None)
        expansions = _normalize_expansions(
            report,
            report_by_id,
            source_report_vars=report.get("variables") or [],
        )
        if expansions:
            next_report["expansions"] = expansions
        else:
            next_report.pop("expansions", None)
        handler = str(report.get("handler") or "").strip()
        if handler:
            if handler in BUILTIN_REPORT_HANDLERS:
                next_report["handler"] = handler
            else:
                next_report.pop("handler", None)
        else:
            next_report.pop("handler", None)
        filter_col = str(report.get("filterColumn") or "").strip()
        if filter_col and _is_safe_drilldown_column_name(filter_col):
            next_report["filterColumn"] = filter_col
        else:
            next_report.pop("filterColumn", None)
        no_fmt = _normalize_no_format_columns(report.get("noFormatColumns"))
        if no_fmt:
            next_report["noFormatColumns"] = no_fmt
        else:
            next_report.pop("noFormatColumns", None)
        normalized.append(next_report)
    return normalized


def _normalize_source_spec(
    source: Any,
    source_report_vars: List[str],
) -> Optional[Dict[str, str]]:
    # Backward compatible format: "Part No" => column source
    if isinstance(source, str):
        col = source.strip()
        if not col or not _is_safe_drilldown_column_name(col):
            return None
        return {"type": "column", "value": col}

    if not isinstance(source, dict):
        return None

    source_type = str(source.get("type", "")).strip().lower()
    source_value = str(source.get("value", "")).strip()
    if not source_type or not source_value:
        return None

    if source_type == "column":
        if not _is_safe_drilldown_column_name(source_value):
            return None
        return {"type": "column", "value": source_value}

    if source_type == "parentvariable":
        if source_value not in set(source_report_vars or []):
            return None
        return {"type": "parentVariable", "value": source_value}

    return None


def _normalize_drilldowns(
    report: Dict[str, Any],
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    raw = report.get("drilldowns")
    if not isinstance(raw, list):
        return []

    out: List[Dict[str, Any]] = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        column = str(item.get("column", "")).strip()
        target_id = str(item.get("targetReportId", "")).strip()
        mapping = item.get("variables")
        if not column or not target_id or not isinstance(mapping, dict):
            continue
        if not _is_safe_drilldown_column_name(column):
            continue
        target = report_by_id.get(target_id)
        if not target:
            continue
        target_vars = set(target.get("variables") or [])
        normalized_map: Dict[str, Dict[str, str]] = {}
        src_vars = source_report_vars or []
        for target_var, source_spec in mapping.items():
            t = str(target_var).strip()
            if not t:
                continue
            if t not in target_vars:
                continue
            normalized_source = _normalize_source_spec(source_spec, src_vars)
            if not normalized_source:
                continue
            normalized_map[t] = normalized_source
        if not normalized_map:
            continue
        dedupe_key = (column.lower(), target_id)
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        out.append({
            "column": column,
            "targetReportId": target_id,
            "variables": normalized_map,
        })
    return out


def _normalize_drilldowns_from_input(
    drilldowns: Any,
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    if not isinstance(drilldowns, list):
        return []
    return _normalize_drilldowns(
        {"drilldowns": drilldowns},
        report_by_id,
        source_report_vars=source_report_vars or [],
    )


def _validate_and_normalize_drilldowns_from_input(
    drilldowns: Any,
    report_by_id: Dict[str, Dict[str, Any]],
    source_report_vars: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """Strict validator for user-supplied drilldowns.

    Rules:
    1) A hyperlink column can link to only one child report.
    2) If child report has multiple inputs, mapping must include ALL child inputs.
    """
    if drilldowns is None:
        return []
    if not isinstance(drilldowns, list):
        raise ValueError("drilldowns must be a list")

    src_vars = list(source_report_vars or [])
    src_var_set = set(src_vars)
    by_col_target: Dict[Tuple[str, str], Dict[str, Any]] = {}
    column_target: Dict[str, str] = {}

    for idx, item in enumerate(drilldowns):
        if not isinstance(item, dict):
            raise ValueError(f"Invalid drilldown rule at index {idx}")

        column = str(item.get("column", "")).strip()
        target_id = str(item.get("targetReportId", "")).strip()
        mapping = item.get("variables")

        if not column:
            raise ValueError(f"Drilldown rule {idx + 1}: column is required")
        if not _is_safe_drilldown_column_name(column):
            raise ValueError(f"Drilldown rule {idx + 1}: invalid column name")
        if not target_id:
            raise ValueError(f"Drilldown rule {idx + 1}: targetReportId is required")
        if not isinstance(mapping, dict) or not mapping:
            raise ValueError(f"Drilldown rule {idx + 1}: variables mapping is required")

        # A hyperlink column can link to exactly one child report.
        col_key = column.lower()
        existing_target = column_target.get(col_key)
        if existing_target and existing_target != target_id:
            raise ValueError(
                f'Drilldown column "{column}" cannot link to multiple child reports'
            )
        column_target[col_key] = target_id

        target = report_by_id.get(target_id)
        if not target:
            raise ValueError(f"Drilldown rule {idx + 1}: target report not found")
        target_vars = list(target.get("variables") or [])
        target_var_set = set(target_vars)

        normalized_map: Dict[str, Dict[str, str]] = {}
        for child_var, source_spec in mapping.items():
            t = str(child_var).strip()
            if not t:
                raise ValueError(f"Drilldown rule {idx + 1}: child variable is required")
            if t not in target_var_set:
                raise ValueError(
                    f'Drilldown rule {idx + 1}: "{t}" is not an input of child report'
                )
            normalized_source = _normalize_source_spec(source_spec, src_vars)
            if not normalized_source:
                raise ValueError(
                    f'Drilldown rule {idx + 1}: invalid source mapping for child input "{t}"'
                )
            normalized_map[t] = normalized_source

        # If the child report has multiple inputs, all must be mapped.
        if len(target_vars) > 1:
            missing = [v for v in target_vars if v not in normalized_map]
            if missing:
                raise ValueError(
                    f'Drilldown rule {idx + 1}: child report requires all inputs; missing {", ".join(missing)}'
                )

        # Consolidate duplicate rules for same column+target by merging variable mappings.
        key = (col_key, target_id)
        if key not in by_col_target:
            by_col_target[key] = {
                "column": column,
                "targetReportId": target_id,
                "variables": {},
            }
        existing_map = by_col_target[key]["variables"]
        for k, v in normalized_map.items():
            existing_map[k] = v

    # Re-check merged mappings after consolidation.
    out = list(by_col_target.values())
    for item in out:
        target = report_by_id.get(str(item.get("targetReportId", "")))
        if not target:
            continue
        target_vars = list(target.get("variables") or [])
        if len(target_vars) > 1:
            missing = [v for v in target_vars if v not in item["variables"]]
            if missing:
                raise ValueError(
                    f'Drilldown column "{item["column"]}" mapping is incomplete; missing {", ".join(missing)}'
                )
        # Ensure parentVariable mappings still refer to this report's variables.
        for _, src in item["variables"].items():
            if src.get("type") == "parentVariable" and src.get("value") not in src_var_set:
                raise ValueError("Invalid parent variable mapping in drilldown")

    return out


def assert_read_only_query(query_template: str) -> None:
    cleaned = query_template.strip().lstrip("(").lower()
    if not cleaned.startswith("select"):
        raise ValueError("Only read-only SELECT queries are allowed")


def _sanitize_pymysql_percent(sql: str) -> str:
    """PyMySQL treats % in SQL as bind markers. Literal % (e.g. DATE_FORMAT '%%d-%%m-%%Y') must be doubled.

    Leaves %s placeholders intact; all other % become %%.
    """
    out: List[str] = []
    i = 0
    for m in re.finditer(r"%s", sql):
        out.append(sql[i : m.start()].replace("%", "%%"))
        out.append("%s")
        i = m.end()
    out.append(sql[i:].replace("%", "%%"))
    return "".join(out)


def _coerce_variable_value(var_name: str, raw: Any) -> Any:
    """Coerce JSON/form string values to int for MONTH/YEAR/DAY-style parameters."""
    if raw is None:
        raise ValueError(f"Missing value for variable {{{var_name}}}")
    s = str(raw).strip()
    if s == "":
        raise ValueError(f"Missing value for variable {{{var_name}}}")
    u = var_name.upper()

    def _parse_int() -> int:
        try:
            return int(s, 10) if "." not in s else int(float(s))
        except ValueError as e:
            raise ValueError(f"Invalid integer for {{{var_name}}}") from e

    if u == "MONTH" or u.endswith("_MONTH"):
        m = _parse_int()
        if m < 1 or m > 12:
            raise ValueError(f"Month must be 1–12 for {{{var_name}}}")
        return m
    if u == "WEEK" or u.endswith("_WEEK"):
        w = _parse_int()
        if w < 1 or w > 5:
            raise ValueError(f"Week must be 1–5 for {{{var_name}}}")
        return w
    if u in ("YEAR", "Y") or u.endswith("_YEAR"):
        y = _parse_int()
        if y < 1900 or y > 2100:
            raise ValueError(f"Year out of range for {{{var_name}}}")
        return y
    if (u in ("DAY", "DOM") or u == "D") and "DATE" not in u:
        d = _parse_int()
        if d < 1 or d > 31:
            raise ValueError(f"Day must be 1–31 for {{{var_name}}}")
        return d

    # Common numeric report filters (coerce when value is numeric; else keep string)
    if u in (
        "PLANT",
        "PLANT_ID",
        "PLANTID",
        "PID",
        "FACTORY",
        "FACTORY_ID",
        "SM_ID",
        "MC_ID",
        "DEPT_ID",
    ) or u.endswith("_PLANT") or u.endswith("_PID"):
        try:
            return _parse_int()
        except ValueError:
            return s

    return s


def compile_report_query(
    query_template: str,
    provided_variables: Optional[Dict[str, Any]] = None,
) -> Tuple[str, List[Any]]:
    """Compile a query template by replacing {var} placeholders with %s params."""
    query_template = query_template.strip()
    assert_read_only_query(query_template)

    provided = provided_variables or {}
    params: List[Any] = []
    pattern = re.compile(r"\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}")

    def replacer(match: re.Match) -> str:
        var_name = match.group(1)
        if var_name not in provided:
            raise ValueError(f"Missing value for variable {{{var_name}}}")
        raw_value = provided[var_name]
        if raw_value is None:
            raise ValueError(f"Missing value for variable {{{var_name}}}")
        params.append(_coerce_variable_value(var_name, raw_value))
        return "%s"

    sql = pattern.sub(replacer, query_template)
    sql = _sanitize_pymysql_percent(sql)
    return sql, params


# ── Groups ──────────────────────────────────────────────────────────────

def get_groups() -> List[Dict[str, Any]]:
    store = _read_store()
    return sorted(store["groups"], key=lambda g: g.get("name", ""))


def find_group_id_by_name(name: str) -> str:
    """Return group id for an exact name match (case-insensitive), or empty string."""
    target = str(name or "").strip().lower()
    if not target:
        return ""
    for g in get_groups():
        if str(g.get("name") or "").strip().lower() == target:
            return str(g.get("id") or "")
    return ""


def create_group(name: str) -> Dict[str, Any]:
    trimmed = name.strip()
    if not trimmed:
        raise ValueError("Group name is required")

    store = _read_store()
    for g in store["groups"]:
        if g["name"].lower() == trimmed.lower():
            raise ValueError("A group with this name already exists")

    now = _iso_now()
    group = {
        "id": str(uuid.uuid4()),
        "name": trimmed,
        "createdAt": now,
        "updatedAt": now,
    }
    store["groups"].append(group)
    _write_store(store)
    return group


def delete_group(group_id: str) -> None:
    store = _read_store()
    initial = len(store["groups"])
    store["groups"] = [g for g in store["groups"] if g["id"] != group_id]
    if len(store["groups"]) == initial:
        raise ValueError("Group not found")
    store["reports"] = [r for r in store["reports"] if r.get("groupId") != group_id]
    _write_store(store)


# ── Reports ─────────────────────────────────────────────────────────────

def get_reports(group_id: Optional[str] = None, pinned_only: bool = False) -> List[Dict[str, Any]]:
    store = _read_store()
    filtered = store["reports"]
    if group_id:
        filtered = [r for r in filtered if r.get("groupId") == group_id]
    if pinned_only:
        filtered = [r for r in filtered if bool(r.get("pinned", False))]
    return sorted(filtered, key=lambda r: r.get("name", ""))


def get_report_by_id(report_id: str) -> Optional[Dict[str, Any]]:
    store = _read_store()
    for r in store["reports"]:
        if r["id"] == report_id:
            return r
    return None


def _validate_and_normalize_row_colors(row_colors: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    normalized = []
    for rc in row_colors:
        if not isinstance(rc, dict):
            continue
        col = str(rc.get("column") or "").strip()
        op = str(rc.get("operator") or "").strip()
        target_type = str(rc.get("targetType") or "").strip()
        target_val = str(rc.get("targetValue") or "").strip()
        color = str(rc.get("color") or "").strip()
        if not col or not op or not target_type or not target_val or not color:
            continue
        rule: Dict[str, Any] = {
            "column": col,
            "operator": op,
            "targetType": target_type,
            "targetValue": target_val,
            "color": color,
        }
        # Optional second bound (AND condition on the same column)
        op2 = str(rc.get("operator2") or "").strip()
        target_type2 = str(rc.get("targetType2") or "").strip()
        target_val2 = str(rc.get("targetValue2") or "").strip()
        if op2 and target_type2 and target_val2:
            rule["operator2"] = op2
            rule["targetType2"] = target_type2
            rule["targetValue2"] = target_val2
        normalized.append(rule)
    return normalized



def create_report(
    group_id: str,
    name: str,
    query_template: str,
    drilldowns: Optional[List[Dict[str, Any]]] = None,
    pinned: bool = False,
    handler: str = "",
    filter_column: str = "",
    variables: Optional[List[str]] = None,
    no_format_columns: Optional[List[str]] = None,
    expansions: Optional[List[Dict[str, Any]]] = None,
    row_colors: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    group_id = group_id.strip()
    name = name.strip()
    query_template = query_template.strip()
    handler_key = _normalize_handler(handler)

    if not group_id:
        raise ValueError("groupId is required")
    if not name:
        raise ValueError("Report name is required")
    if not handler_key and not query_template:
        raise ValueError("queryTemplate is required")

    if not handler_key:
        assert_read_only_query(query_template)

    store = _read_store()
    if not any(g["id"] == group_id for g in store["groups"]):
        raise ValueError("Group not found")

    for r in store["reports"]:
        if r.get("groupId") == group_id and r["name"].lower() == name.lower():
            raise ValueError("A report with this name already exists in this group")

    now = _iso_now()
    new_report_id = str(uuid.uuid4())
    report_by_id = {
        str(r.get("id")): r
        for r in store["reports"]
        if isinstance(r, dict) and isinstance(r.get("id"), str)
    }
    if handler_key:
        report_vars = list(variables) if variables else _default_variables_for_handler(handler_key)
    else:
        report_vars = _extract_variables(query_template)
    normalized_drilldowns = _validate_and_normalize_drilldowns_from_input(
        drilldowns or [],
        report_by_id,
        source_report_vars=report_vars,
    )
    normalized_expansions = _validate_and_normalize_expansions_from_input(
        expansions or [],
        new_report_id,
        report_by_id,
        source_report_vars=report_vars,
    )
    filter_col = _normalize_filter_column(filter_column)
    normalized_no_fmt = _normalize_no_format_columns(no_format_columns or [])
    report: Dict[str, Any] = {
        "id": new_report_id,
        "groupId": group_id,
        "name": name,
        "queryTemplate": query_template,
        "variables": report_vars,
        "pinned": bool(pinned),
        "drilldowns": normalized_drilldowns,
        "createdAt": now,
        "updatedAt": now,
    }
    if handler_key:
        report["handler"] = handler_key
    if filter_col:
        report["filterColumn"] = filter_col
    if normalized_no_fmt:
        report["noFormatColumns"] = normalized_no_fmt
    if normalized_expansions:
        report["expansions"] = normalized_expansions
    
    normalized_row_colors = _validate_and_normalize_row_colors(row_colors or [])
    if normalized_row_colors:
        report["rowColors"] = normalized_row_colors

    store["reports"].append(report)
    _write_store(store)
    return report


def update_report(
    report_id: str,
    name: str,
    query_template: str,
    drilldowns: Optional[List[Dict[str, Any]]] = None,
    pinned: Optional[bool] = None,
    filter_column: Optional[str] = None,
    no_format_columns: Optional[List[str]] = None,
    expansions: Optional[List[Dict[str, Any]]] = None,
    row_colors: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    name = name.strip()
    query_template = query_template.strip()

    if not name:
        raise ValueError("Report name is required")

    store = _read_store()
    idx = next(
        (i for i, r in enumerate(store["reports"]) if r["id"] == report_id),
        None,
    )
    if idx is None:
        raise ValueError("Report not found")

    current = store["reports"][idx]
    handler_key = str(current.get("handler") or "").strip()

    if handler_key:
        if not query_template:
            query_template = str(current.get("queryTemplate") or "")
    elif not query_template:
        raise ValueError("queryTemplate is required")
    else:
        assert_read_only_query(query_template)

    for r in store["reports"]:
        if (
            r["id"] != report_id
            and r.get("groupId") == current.get("groupId")
            and r["name"].lower() == name.lower()
        ):
            raise ValueError("A report with this name already exists in this group")

    report_by_id = {
        str(r.get("id")): r
        for r in store["reports"]
        if isinstance(r, dict) and isinstance(r.get("id"), str)
    }
    if handler_key:
        report_vars = list(current.get("variables") or _default_variables_for_handler(handler_key))
    else:
        report_vars = _extract_variables(query_template)
    normalized_drilldowns = _validate_and_normalize_drilldowns_from_input(
        drilldowns or [],
        report_by_id,
        source_report_vars=report_vars,
    )

    updated: Dict[str, Any] = {
        **current,
        "name": name,
        "queryTemplate": query_template,
        "variables": report_vars,
        "pinned": bool(current.get("pinned", False)) if pinned is None else bool(pinned),
        "drilldowns": normalized_drilldowns,
        "updatedAt": _iso_now(),
    }
    if expansions is not None:
        normalized_expansions = _validate_and_normalize_expansions_from_input(
            expansions,
            report_id,
            report_by_id,
            source_report_vars=report_vars,
        )
        if normalized_expansions:
            updated["expansions"] = normalized_expansions
        else:
            updated.pop("expansions", None)
    if filter_column is not None:
        filter_col = _normalize_filter_column(filter_column)
        if filter_col:
            updated["filterColumn"] = filter_col
        else:
            updated.pop("filterColumn", None)
    if no_format_columns is not None:
        normalized_no_fmt = _normalize_no_format_columns(no_format_columns)
        if normalized_no_fmt:
            updated["noFormatColumns"] = normalized_no_fmt
        else:
            updated.pop("noFormatColumns", None)
            
    if row_colors is not None:
        normalized_row_colors = _validate_and_normalize_row_colors(row_colors)
        if normalized_row_colors:
            updated["rowColors"] = normalized_row_colors
        else:
            updated.pop("rowColors", None)
            
    store["reports"][idx] = updated
    _write_store(store)
    return updated


def delete_report(report_id: str) -> None:
    store = _read_store()
    initial = len(store["reports"])
    store["reports"] = [r for r in store["reports"] if r["id"] != report_id]
    if len(store["reports"]) == initial:
        raise ValueError("Report not found")
    _write_store(store)


def bundled_catalog_path() -> str:
    """Path to the shipped reports catalog (repo data/reports.json or PyInstaller bundle)."""
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            bundled = Path(meipass) / "data" / "reports.json"
            if bundled.is_file():
                return str(bundled)
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "data", "reports.json")


def overview_reports_seed_path() -> str:
    """Immutable seed for overview-linked reports (separate from runtime reports.json)."""
    candidates: List[Path] = []
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            candidates.append(Path(meipass) / "data" / "overview_reports_seed.json")
    repo_base = Path(__file__).resolve().parent.parent / "data" / "overview_reports_seed.json"
    candidates.append(repo_base)
    try:
        app_data = Path(getattr(Config, "APP_DATA_DIR", "") or "")
        if str(app_data).strip():
            candidates.append(app_data / "overview_reports_seed.json")
    except Exception:
        pass
    for path in candidates:
        if path.is_file():
            return str(path)
    return str(candidates[0])


def load_overview_reports_seed() -> Dict[str, Any]:
    path = overview_reports_seed_path()
    if not os.path.isfile(path):
        logger.warning("Overview reports seed file not found at %s", path)
        return {"groups": [], "reports": []}
    with open(path, "r", encoding="utf-8") as f:
        content = f.read().strip()
        if not content:
            return {"groups": [], "reports": []}
        parsed = json.loads(content)
    return {
        "groups": parsed.get("groups") or [],
        "reports": _normalize_reports(parsed.get("reports") or []),
    }


def load_reports_catalog() -> Dict[str, Any]:
    path = bundled_catalog_path()
    if not os.path.isfile(path):
        return {"groups": [], "reports": []}
    with open(path, "r", encoding="utf-8") as f:
        content = f.read().strip()
        if not content:
            return {"groups": [], "reports": []}
        parsed = json.loads(content)
    return {
        "groups": parsed.get("groups") or [],
        "reports": _normalize_reports(parsed.get("reports") or []),
    }


def ensure_group_by_id(group_id: str, name: str) -> bool:
    """Create a report group with a fixed id when missing. Returns True if created."""
    gid = str(group_id or "").strip()
    label = str(name or "").strip()
    if not gid or not label:
        return False
    store = _read_store()
    if any(g.get("id") == gid for g in store["groups"]):
        return False
    now = _iso_now()
    store["groups"].append({
        "id": gid,
        "name": label,
        "createdAt": now,
        "updatedAt": now,
    })
    _write_store(store)
    return True


def _catalog_report_entry(
    report: Dict[str, Any],
    report_by_id: Dict[str, Dict[str, Any]],
) -> Dict[str, Any]:
    handler_key = str(report.get("handler") or "").strip()
    query_template = str(report.get("queryTemplate") or "").strip()
    if handler_key:
        if handler_key not in BUILTIN_REPORT_HANDLERS:
            handler_key = ""
    if not handler_key and not query_template:
        raise ValueError(f"Catalog report {report.get('id')} has no query or handler")

    if handler_key:
        report_vars = list(report.get("variables") or _default_variables_for_handler(handler_key))
    else:
        report_vars = list(report.get("variables") or _extract_variables(query_template))

    normalized_drilldowns = _normalize_drilldowns(
        report,
        report_by_id,
        source_report_vars=report_vars,
    )
    normalized_expansions = _normalize_expansions(
        report,
        report_by_id,
        source_report_vars=report_vars,
    )
    now = _iso_now()
    entry: Dict[str, Any] = {
        "id": str(report["id"]),
        "groupId": str(report.get("groupId") or "").strip(),
        "name": str(report.get("name") or "").strip(),
        "queryTemplate": query_template,
        "variables": report_vars,
        "pinned": bool(report.get("pinned", False)),
        "createdAt": str(report.get("createdAt") or now),
        "updatedAt": now,
    }
    if handler_key:
        entry["handler"] = handler_key
    filter_col = _normalize_filter_column(report.get("filterColumn"))
    if filter_col:
        entry["filterColumn"] = filter_col
    no_fmt = _normalize_no_format_columns(report.get("noFormatColumns"))
    if no_fmt:
        entry["noFormatColumns"] = no_fmt
    if normalized_drilldowns:
        entry["drilldowns"] = normalized_drilldowns
    if normalized_expansions:
        entry["expansions"] = normalized_expansions
    return entry


def upsert_catalog_report(
    report: Dict[str, Any],
    report_by_id: Dict[str, Dict[str, Any]],
) -> bool:
    """Insert a catalog report by id when missing. Returns True if created."""
    rid = str(report.get("id") or "").strip()
    if not rid or get_report_by_id(rid):
        return False

    group_id = str(report.get("groupId") or "").strip()
    if not group_id:
        raise ValueError(f"Catalog report {rid} is missing groupId")

    entry = _catalog_report_entry(report, report_by_id)
    store = _read_store()
    store["reports"].append(entry)
    _write_store(store)
    report_by_id[rid] = entry
    return True
