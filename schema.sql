-- AegisFarm KR Cloudflare D1 Database Schema

CREATE TABLE IF NOT EXISTS cattle_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sido TEXT NOT NULL,
  sigun TEXT NOT NULL,
  hanwoo_farms INTEGER NOT NULL DEFAULT 0,
  hanwoo_head INTEGER NOT NULL DEFAULT 0,
  beef_farms INTEGER NOT NULL DEFAULT 0,
  beef_head INTEGER NOT NULL DEFAULT 0,
  total_farms INTEGER NOT NULL DEFAULT 0,
  total_head INTEGER NOT NULL DEFAULT 0,
  base_ym TEXT NOT NULL DEFAULT '2025-12',
  source TEXT NOT NULL DEFAULT 'SEED',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(sido, sigun)
);

CREATE INDEX IF NOT EXISTS idx_cattle_sido ON cattle_stats(sido);
CREATE INDEX IF NOT EXISTS idx_cattle_total_head ON cattle_stats(total_head DESC);

CREATE TABLE IF NOT EXISTS simulation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  disease_type TEXT NOT NULL,
  target_sigun TEXT NOT NULL,
  outbreak_farms INTEGER NOT NULL DEFAULT 1,
  cull_head INTEGER NOT NULL DEFAULT 0,
  vaccine_doses INTEGER NOT NULL DEFAULT 0,
  vial_count INTEGER NOT NULL DEFAULT 0,
  adjacent_count INTEGER NOT NULL DEFAULT 0,
  estimated_budget_krw INTEGER NOT NULL DEFAULT 0,
  risk_level TEXT DEFAULT '보통',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sim_created_at ON simulation_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS ingestion_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ingest_type TEXT NOT NULL,
  source_detail TEXT NOT NULL,
  raw_rows INTEGER NOT NULL DEFAULT 0,
  affected_regions INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ingest_created_at ON ingestion_logs(created_at DESC);
