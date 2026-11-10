"""BOM Sets — one customer, an automatic name, and BOM or child-part lines."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from .bom_requirements import explode_bom_per_unit, fetch_latest_bom
from .db import execute, execute_insert, fetch_all, fetch_one


def ensure_bom_set_tables() -> None:
    execute(
        """
        CREATE TABLE IF NOT EXISTS bom_set (
            set_id INT NOT NULL AUTO_INCREMENT,
            cust_id INT NULL,
            name VARCHAR(128) NOT NULL,
            sort_order INT NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL,
            updated_at DATETIME NOT NULL,
            PRIMARY KEY (set_id),
            UNIQUE KEY uq_bom_set_cust_name (cust_id, name),
            INDEX idx_bom_set_sort (cust_id, sort_order, name)
        ) ENGINE=InnoDB
        """
    )
    execute(
        """
        CREATE TABLE IF NOT EXISTS bom_set_line (
            line_id INT NOT NULL AUTO_INCREMENT,
            set_id INT NOT NULL,
            line_type VARCHAR(8) NOT NULL DEFAULT 'BOM',
            bom_id VARCHAR(64) NULL,
            part_no VARCHAR(128) NULL,
            qty_per_set DECIMAL(18, 6) NOT NULL,
            sort_order INT NOT NULL DEFAULT 0,
            PRIMARY KEY (line_id),
            UNIQUE KEY uq_bom_set_line_bom (set_id, bom_id),
            INDEX idx_bom_set_line_set (set_id),
            CONSTRAINT fk_bom_set_line_set
                FOREIGN KEY (set_id) REFERENCES bom_set (set_id)
                ON DELETE CASCADE
        ) ENGINE=InnoDB
        """
    )
    _migrate_bom_set_tables()


def _has_column(table: str, column: str) -> bool:
    row = fetch_one(
        """
        SELECT 1 AS ok
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = %s
          AND COLUMN_NAME = %s
        LIMIT 1
        """,
        (table, column),
    )
    return bool(row)


def _has_index(table: str, index: str) -> bool:
    row = fetch_one(
        """
        SELECT 1 AS ok
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = %s
          AND INDEX_NAME = %s
        LIMIT 1
        """,
        (table, index),
    )
    return bool(row)


def _migrate_bom_set_tables() -> None:
    if _has_column("bom_set", "customer_label"):
        if not _has_column("bom_set", "cust_id"):
            execute("ALTER TABLE bom_set ADD COLUMN cust_id INT NULL AFTER set_id")
        execute(
            """
            UPDATE bom_set s
            INNER JOIN customer c ON TRIM(c.CU_Name) = TRIM(s.customer_label)
            SET s.cust_id = c.CU_Id
            WHERE s.cust_id IS NULL AND TRIM(IFNULL(s.customer_label, '')) <> ''
            """
        )
        _dedupe_set_names()
        if _has_index("bom_set", "uq_bom_set_customer_name"):
            execute("ALTER TABLE bom_set DROP INDEX uq_bom_set_customer_name")
        if _has_index("bom_set", "idx_bom_set_sort"):
            execute("ALTER TABLE bom_set DROP INDEX idx_bom_set_sort")
        if not _has_index("bom_set", "uq_bom_set_cust_name"):
            execute("ALTER TABLE bom_set ADD UNIQUE KEY uq_bom_set_cust_name (cust_id, name)")
        if not _has_index("bom_set", "idx_bom_set_sort"):
            execute("ALTER TABLE bom_set ADD INDEX idx_bom_set_sort (cust_id, sort_order, name)")
        execute("ALTER TABLE bom_set DROP COLUMN customer_label")

    if not _has_column("bom_set_line", "line_type"):
        execute(
            """
            ALTER TABLE bom_set_line
            ADD COLUMN line_type VARCHAR(8) NOT NULL DEFAULT 'BOM' AFTER set_id
            """
        )
    if not _has_column("bom_set_line", "part_no"):
        execute(
            "ALTER TABLE bom_set_line ADD COLUMN part_no VARCHAR(128) NULL AFTER bom_id"
        )
    execute("ALTER TABLE bom_set_line MODIFY bom_id VARCHAR(64) NULL")
    execute(
        """
        UPDATE bom_set s
        INNER JOIN (
            SELECT l.set_id, MIN(b.cust_id) AS cust_id
            FROM bom_set_line l
            INNER JOIN bom b ON b.bom_id = l.bom_id AND b.is_latest_version = 'Y'
            WHERE l.line_type = 'BOM' AND b.cust_id IS NOT NULL
            GROUP BY l.set_id
            HAVING COUNT(DISTINCT b.cust_id) = 1
        ) x ON x.set_id = s.set_id
        SET s.cust_id = x.cust_id
        WHERE s.cust_id IS NULL
        """
    )
    _rename_plain_set_names()


def _dedupe_set_names() -> None:
    rows = fetch_all(
        "SELECT set_id, cust_id, name FROM bom_set ORDER BY set_id"
    )
    seen = set()
    for row in rows:
        cust_id = row.get("cust_id")
        name = str(row.get("name") or "")
        key = (cust_id, name)
        if key not in seen:
            seen.add(key)
            continue
        n = 2
        while (cust_id, f"{name} ({n})") in seen:
            n += 1
        renamed = f"{name} ({n})"
        execute(
            "UPDATE bom_set SET name = %s WHERE set_id = %s",
            (renamed, int(row["set_id"])),
        )
        seen.add((cust_id, renamed))


def _now() -> datetime:
    return datetime.now().replace(microsecond=0)


def _customer(cust_id: int) -> Optional[Dict[str, Any]]:
    return fetch_one(
        """
        SELECT CU_Id AS cust_id, TRIM(CU_Name) AS customer_name
        FROM customer
        WHERE CU_Id = %s
        LIMIT 1
        """,
        (int(cust_id),),
    )


_PLAIN_SET_NAME = re.compile(r"^Set (\d+)$")
_SET_SERIAL = re.compile(r"Set (\d+)\s*$")


def _customer_token(customer_name: str) -> str:
    return " ".join(str(customer_name or "").split()) or "Customer"


def _used_serials(names) -> set:
    used = set()
    for name in names:
        match = _SET_SERIAL.search(str(name or "").strip())
        if match:
            used.add(int(match.group(1)))
    return used


def _next_set_name(cust_id: int, customer_name: str, extra_names=()) -> str:
    token = _customer_token(customer_name)
    rows = fetch_all(
        "SELECT name FROM bom_set WHERE cust_id = %s",
        (int(cust_id),),
    )
    taken = {str(r.get("name") or "") for r in rows}
    taken.update(str(name or "") for name in extra_names)
    used = _used_serials(taken)
    n = 1
    while n in used or f"{token} Set {n}" in taken:
        n += 1
    return f"{token} Set {n}"


def _rename_plain_set_names() -> None:
    """Turn legacy 'Set 1' names into '{Customer} Set 1'."""
    rows = fetch_all(
        """
        SELECT s.set_id, s.cust_id, s.name, TRIM(c.CU_Name) AS customer_name
        FROM bom_set s
        LEFT JOIN customer c ON c.CU_Id = s.cust_id
        WHERE s.cust_id IS NOT NULL
        ORDER BY s.set_id
        """
    )
    taken: Dict[Any, set] = {}
    for row in rows:
        taken.setdefault(row.get("cust_id"), set()).add(str(row.get("name") or ""))
    for row in rows:
        match = _PLAIN_SET_NAME.fullmatch(str(row.get("name") or "").strip())
        if not match or not str(row.get("customer_name") or "").strip():
            continue
        token = _customer_token(row.get("customer_name") or "")
        names = taken[row.get("cust_id")]
        names.discard(str(row.get("name") or ""))
        n = int(match.group(1))
        proposed = f"{token} Set {n}"
        while proposed in names:
            n += 1
            proposed = f"{token} Set {n}"
        execute(
            "UPDATE bom_set SET name = %s WHERE set_id = %s",
            (proposed, int(row["set_id"])),
        )
        names.add(proposed)


def _set_row_to_dict(row: Dict[str, Any], line_count: Optional[int] = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "setId": int(row["set_id"]),
        "custId": int(row["cust_id"]) if row.get("cust_id") is not None else None,
        "customerName": row.get("customer_name") or "",
        "name": row.get("name") or "",
        "sortOrder": int(row.get("sort_order") or 0),
        "createdAt": row.get("created_at").isoformat(sep=" ")
        if hasattr(row.get("created_at"), "isoformat")
        else (str(row.get("created_at")) if row.get("created_at") is not None else None),
        "updatedAt": row.get("updated_at").isoformat(sep=" ")
        if hasattr(row.get("updated_at"), "isoformat")
        else (str(row.get("updated_at")) if row.get("updated_at") is not None else None),
    }
    if line_count is not None:
        out["lineCount"] = int(line_count)
    elif "line_count" in row:
        out["lineCount"] = int(row.get("line_count") or 0)
    return out


def part_rm_map(part_nos: List[str]) -> Dict[str, str]:
    keys = []
    seen = set()
    for raw in part_nos:
        key = str(raw or "").strip()
        if not key or key in seen:
            continue
        seen.add(key)
        keys.append(key)
    if not keys:
        return {}
    placeholders = ", ".join(["%s"] * len(keys))
    rows = fetch_all(
        f"""
        SELECT TRIM(c.CO_PARTNO) AS partNo, m.MM_RawMtPartNo AS rmCode
        FROM components c
        INNER JOIN components_tool ct ON ct.CT_COMPID = c.CO_ID
            AND ct.CT_ActiveYN = 'Y'
            AND ct.CT_ID = (
                SELECT MAX(ct2.CT_ID)
                FROM components_tool ct2
                WHERE ct2.CT_COMPID = c.CO_ID
                  AND ct2.CT_ActiveYN = 'Y'
            )
        LEFT JOIN materialmaster m ON ct.CT_RMID = m.MM_Id
        WHERE c.CO_ACTIVEYN = 'Y'
          AND TRIM(c.CO_PARTNO) IN ({placeholders})
        """,
        tuple(keys),
    )
    out: Dict[str, str] = {}
    for row in rows:
        part_no = str(row.get("partNo") or "").strip()
        if part_no and part_no not in out:
            out[part_no] = str(row.get("rmCode") or "").strip()
    return out


def fetch_active_part(
    part_no: str,
    cust_id: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    key = str(part_no or "").strip()
    if not key:
        return None
    params: List[Any] = [key]
    cust_sql = ""
    if cust_id is not None:
        cust_sql = " AND CO_CUSTID = %s"
        params.append(int(cust_id))
    row = fetch_one(
        f"""
        SELECT TRIM(CO_PARTNO) AS partNo, MIN(TRIM(CO_PARTNAME)) AS partName
        FROM components
        WHERE CO_ACTIVEYN = 'Y' AND TRIM(CO_PARTNO) = %s
        {cust_sql}
        GROUP BY TRIM(CO_PARTNO)
        LIMIT 1
        """,
        tuple(params),
    )
    if not row:
        return None
    part = str(row.get("partNo") or "").strip()
    return {
        "partNo": part,
        "partName": str(row.get("partName") or "").strip(),
        "rmCode": part_rm_map([part]).get(part, ""),
    }


def search_child_parts(
    query: str,
    cust_id: Optional[int] = None,
    limit: int = 40,
) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if len(q) < 1:
        return []
    like = f"%{q}%"
    params: List[Any] = [like, like]
    cust_sql = ""
    if cust_id is not None:
        cust_sql = " AND CO_CUSTID = %s"
        params.append(int(cust_id))
    params.append(max(1, min(int(limit), 50)))
    rows = fetch_all(
        f"""
        SELECT TRIM(CO_PARTNO) AS partNo, MIN(TRIM(CO_PARTNAME)) AS partName
        FROM components
        WHERE CO_ACTIVEYN = 'Y'
          AND (
                TRIM(CO_PARTNO) LIKE %s
             OR TRIM(CO_PARTNAME) LIKE %s
          )
          {cust_sql}
        GROUP BY TRIM(CO_PARTNO)
        ORDER BY partNo
        LIMIT %s
        """,
        tuple(params),
    )
    parts = [
        {
            "partNo": str(r.get("partNo") or "").strip(),
            "partName": str(r.get("partName") or "").strip(),
        }
        for r in rows
        if str(r.get("partNo") or "").strip()
    ]
    rm = part_rm_map([p["partNo"] for p in parts])
    for part in parts:
        part["rmCode"] = rm.get(part["partNo"], "")
    return parts


def explode_bom_lines(bom_id: str, qty_per_set: float) -> List[Dict[str, Any]]:
    leaves = explode_bom_per_unit(bom_id)
    rm = part_rm_map([str(leaf.get("partNo") or "") for leaf in leaves])
    qty = float(qty_per_set or 0)
    return [
        {
            "partNo": leaf["partNo"],
            "partName": leaf.get("partName") or "",
            "category": leaf.get("category") or "",
            "rmCode": rm.get(leaf["partNo"], ""),
            "qtyPerUnit": float(leaf.get("qtyPerUnit") or 0),
            "qty": qty * float(leaf.get("qtyPerUnit") or 0),
        }
        for leaf in leaves
    ]


def list_bom_sets() -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            s.set_id,
            s.cust_id,
            COALESCE(c.CU_Name, '') AS customer_name,
            s.name,
            s.sort_order,
            s.created_at,
            s.updated_at,
            COUNT(l.line_id) AS line_count
        FROM bom_set s
        LEFT JOIN customer c ON c.CU_Id = s.cust_id
        LEFT JOIN bom_set_line l ON l.set_id = s.set_id
        GROUP BY
            s.set_id, s.cust_id, c.CU_Name, s.name, s.sort_order, s.created_at, s.updated_at
        ORDER BY customer_name, s.sort_order, s.name
        """
    )
    return [_set_row_to_dict(r) for r in rows]


def _line_to_dict(row: Dict[str, Any], qty: float) -> Dict[str, Any]:
    line_type = str(row.get("line_type") or "BOM").strip().upper()
    if line_type not in ("BOM", "CP"):
        line_type = "BOM"
    payload: Dict[str, Any] = {
        "lineId": int(row["line_id"]) if row.get("line_id") is not None else None,
        "lineType": line_type,
        "qtyPerSet": float(qty),
        "sortOrder": int(row.get("sort_order") or 0),
    }
    if line_type == "CP":
        part_no = str(row.get("part_no") or "").strip()
        active = fetch_active_part(part_no) or {}
        payload.update(
            {
                "partNo": part_no,
                "partName": active.get("partName") or "",
                "rmCode": active.get("rmCode") or "",
                "parts": [
                    {
                        "partNo": part_no,
                        "partName": active.get("partName") or "",
                        "rmCode": active.get("rmCode") or "",
                        "qtyPerUnit": 1,
                        "qty": float(qty),
                    }
                ]
                if part_no
                else [],
            }
        )
        return payload

    bom_id = str(row.get("bom_id") or "").strip()
    payload.update(
        {
            "bomId": bom_id,
            "bomNo": row.get("bom_no") or "",
            "productName": row.get("product_name") or "",
            "parts": explode_bom_lines(bom_id, qty) if bom_id else [],
        }
    )
    return payload


def get_bom_set(set_id: int) -> Optional[Dict[str, Any]]:
    row = fetch_one(
        """
        SELECT
            s.set_id,
            s.cust_id,
            COALESCE(c.CU_Name, '') AS customer_name,
            s.name,
            s.sort_order,
            s.created_at,
            s.updated_at
        FROM bom_set s
        LEFT JOIN customer c ON c.CU_Id = s.cust_id
        WHERE s.set_id = %s
        LIMIT 1
        """,
        (int(set_id),),
    )
    if not row:
        return None

    lines = fetch_all(
        """
        SELECT
            l.line_id,
            l.line_type,
            l.bom_id,
            l.part_no,
            l.qty_per_set,
            l.sort_order,
            b.bom_no,
            b.product_name
        FROM bom_set_line l
        LEFT JOIN bom b ON b.bom_id = l.bom_id AND b.is_latest_version = 'Y'
        WHERE l.set_id = %s
        ORDER BY l.sort_order, l.line_id
        """,
        (int(set_id),),
    )
    payload = _set_row_to_dict(row, line_count=len(lines))
    payload["lines"] = [
        _line_to_dict(line, float(line.get("qty_per_set") or 0)) for line in lines
    ]
    return payload


def _normalize_set_name(name: Any) -> str:
    return " ".join(str(name or "").split()).strip()


def _set_name_taken(cust_id: int, name: str, exclude_set_id: Optional[int] = None) -> bool:
    if exclude_set_id is None:
        row = fetch_one(
            "SELECT set_id FROM bom_set WHERE cust_id = %s AND name = %s LIMIT 1",
            (int(cust_id), name),
        )
    else:
        row = fetch_one(
            """
            SELECT set_id FROM bom_set
            WHERE cust_id = %s AND name = %s AND set_id <> %s
            LIMIT 1
            """,
            (int(cust_id), name, int(exclude_set_id)),
        )
    return row is not None


def create_bom_set(
    cust_id: Any,
    name: Any = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    try:
        cid = int(cust_id)
    except (TypeError, ValueError):
        return None, "custId is required"
    cust = _customer(cid)
    if not cust:
        return None, "Customer not found"
    cleaned = _normalize_set_name(name)
    if cleaned:
        if _set_name_taken(cid, cleaned):
            return None, "A set with that name already exists for this customer"
        set_name = cleaned
    else:
        set_name = _next_set_name(cid, cust.get("customer_name") or "")
    now = _now()
    new_id = execute_insert(
        """
        INSERT INTO bom_set (cust_id, name, sort_order, created_at, updated_at)
        VALUES (%s, %s, 0, %s, %s)
        """,
        (cid, set_name, now, now),
    )
    return get_bom_set(new_id), None


def update_bom_set(
    set_id: int,
    cust_id: Any,
    name: Any = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    sid = int(set_id)
    current = fetch_one(
        "SELECT set_id, cust_id, name FROM bom_set WHERE set_id = %s LIMIT 1",
        (sid,),
    )
    if not current:
        return None, "BOM set not found"
    try:
        cid = int(cust_id)
    except (TypeError, ValueError):
        return None, "custId is required"
    cust = _customer(cid)
    if not cust:
        return None, "Customer not found"

    same_customer = int(current.get("cust_id") or 0) == cid
    cleaned = _normalize_set_name(name)
    if cleaned:
        set_name = cleaned
    elif same_customer:
        set_name = str(current.get("name") or "").strip()
    else:
        set_name = _next_set_name(cid, cust.get("customer_name") or "")

    if not set_name:
        return None, "Set name is required"
    if _set_name_taken(cid, set_name, exclude_set_id=sid):
        return None, "A set with that name already exists for this customer"

    if not same_customer:
        bom_lines = fetch_all(
            """
            SELECT bom_id FROM bom_set_line
            WHERE set_id = %s AND line_type = 'BOM' AND bom_id IS NOT NULL
            """,
            (sid,),
        )
        for line in bom_lines:
            meta = fetch_latest_bom(str(line.get("bom_id") or ""))
            if meta and meta.get("custId") not in (None, cid):
                return None, "Remove BOM lines before changing the customer"

    if same_customer and set_name == str(current.get("name") or "").strip():
        return get_bom_set(sid), None

    execute(
        """
        UPDATE bom_set
        SET cust_id = %s, name = %s, updated_at = %s
        WHERE set_id = %s
        """,
        (cid, set_name, _now(), sid),
    )
    return get_bom_set(sid), None


def delete_bom_set(set_id: int) -> Tuple[bool, Optional[str]]:
    sid = int(set_id)
    row = fetch_one("SELECT set_id FROM bom_set WHERE set_id = %s LIMIT 1", (sid,))
    if not row:
        return False, "BOM set not found"
    execute("DELETE FROM bom_set WHERE set_id = %s", (sid,))
    return True, None


def parse_set_lines(
    raw_lines: Any,
    cust_id: Optional[int],
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    if raw_lines is None:
        return [], "lines is required"
    if not isinstance(raw_lines, list):
        return [], "lines must be an array"

    normalized: List[Dict[str, Any]] = []
    seen_boms: set[str] = set()
    seen_parts: set[str] = set()
    for idx, item in enumerate(raw_lines):
        if not isinstance(item, dict):
            return [], f"lines[{idx}] must be an object"
        line_type = str(item.get("lineType") or "BOM").strip().upper()
        if line_type not in ("BOM", "CP"):
            return [], f"lines[{idx}].lineType must be BOM or CP"
        qty_raw = item.get("qtyPerSet", item.get("quantity"))
        if qty_raw in (None, ""):
            return [], f"lines[{idx}].qtyPerSet is required"
        try:
            qty = float(qty_raw)
        except (TypeError, ValueError):
            return [], f"lines[{idx}].qtyPerSet is invalid"
        if qty <= 0:
            return [], f"lines[{idx}].qtyPerSet must be greater than 0"

        if line_type == "BOM":
            bom_id = str(item.get("bomId") or "").strip()
            if not bom_id:
                return [], f"lines[{idx}].bomId is required"
            if bom_id in seen_boms:
                return [], f"Duplicate BOM in lines: {bom_id}"
            seen_boms.add(bom_id)
            meta = fetch_latest_bom(bom_id)
            if not meta:
                return [], f"BOM not found or not latest version: {bom_id}"
            if cust_id is not None and meta.get("custId") not in (None, int(cust_id)):
                return [], f"{meta.get('bomNo') or bom_id} belongs to another customer"
            normalized.append({"lineType": "BOM", "bomId": bom_id, "partNo": None, "qtyPerSet": qty})
            continue

        part_no = str(item.get("partNo") or "").strip()
        if not part_no:
            return [], f"lines[{idx}].partNo is required"
        key = part_no.lower()
        if key in seen_parts:
            return [], f"Duplicate child part in lines: {part_no}"
        seen_parts.add(key)
        active = fetch_active_part(part_no, cust_id)
        if not active:
            if cust_id is not None and fetch_active_part(part_no):
                return [], f"Child part {part_no} does not belong to this customer"
            return [], f"Child part is not active: {part_no}"
        normalized.append({"lineType": "CP", "bomId": None, "partNo": part_no, "qtyPerSet": qty})
    return normalized, None


def replace_bom_set_lines(
    set_id: int,
    raw_lines: Any,
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    sid = int(set_id)
    row = fetch_one(
        "SELECT set_id, cust_id FROM bom_set WHERE set_id = %s LIMIT 1",
        (sid,),
    )
    if not row:
        return None, "BOM set not found"
    cust_id = int(row["cust_id"]) if row.get("cust_id") is not None else None
    lines, err = parse_set_lines(raw_lines, cust_id)
    if err:
        return None, err

    execute("DELETE FROM bom_set_line WHERE set_id = %s", (sid,))
    for order, line in enumerate(lines):
        execute(
            """
            INSERT INTO bom_set_line
                (set_id, line_type, bom_id, part_no, qty_per_set, sort_order)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (
                sid,
                line["lineType"],
                line["bomId"],
                line["partNo"],
                line["qtyPerSet"],
                order,
            ),
        )
    execute(
        "UPDATE bom_set SET updated_at = %s WHERE set_id = %s",
        (_now(), sid),
    )
    return get_bom_set(sid), None
