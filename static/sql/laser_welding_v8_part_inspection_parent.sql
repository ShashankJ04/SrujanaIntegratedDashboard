-- Laser Welding v8: Part Inspection whitelist by component parent (CO_PARENTID)

CREATE TABLE IF NOT EXISTS lw_non_lw_part (
  parent_id    INT NOT NULL PRIMARY KEY COMMENT 'components.CO_PARENTID — stable component family id',
  is_active    TINYINT(1) NOT NULL DEFAULT 1,
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT IGNORE INTO lw_non_lw_part (parent_id) VALUES
  (1624),
  (1775),
  (1776),
  (1782),
  (1656),
  (1654),
  (1655),
  (1668),
  (1538),
  (1539),
  (1540);
