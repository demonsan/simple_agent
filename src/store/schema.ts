/**
 * Ordered, append-only migrations (DESIGN.md §3.4). `PRAGMA user_version` tracks the applied count.
 * Still a single initial migration at M2: no database of this project has been deployed yet, so M2 adjusted it
 * in place (decision eval id, proposal target/digest columns) instead of appending one.
 */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE triggers (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  primary_thread TEXT NOT NULL,
  human INTEGER NOT NULL,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  disposition_json TEXT NOT NULL,
  UNIQUE(source_id, external_id)
);

CREATE TABLE threads (
  thread_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  subscriptions_json TEXT NOT NULL,
  context_json TEXT NOT NULL,
  pending_json TEXT NOT NULL,
  evaluating_json TEXT,
  expired_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  thread_key TEXT NOT NULL,
  eval_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  trigger_ids_json TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  reason_json TEXT NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES campaigns(id),
  title TEXT NOT NULL,
  short_name TEXT NOT NULL UNIQUE,
  worker_profile_id TEXT NOT NULL,
  worker_profile_revision INTEGER NOT NULL,
  workspace_dir TEXT,
  worktrees_json TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_file TEXT,
  decision_id TEXT NOT NULL,
  mandate_json TEXT NOT NULL,
  attention_json TEXT,
  ended_json TEXT,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pr_nodes (
  pr_key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  ticket_id TEXT REFERENCES tickets(id),
  campaign_id TEXT REFERENCES campaigns(id),
  head_branch TEXT,
  base_branch TEXT,
  head_sha TEXT,
  state TEXT NOT NULL,
  ci_state TEXT NOT NULL,
  review_state TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gpu_targets (
  id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  health_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Beyond the §3.4 columns, a lease round-trips its queued (enqueue seq, ttl) and releasing/released
-- (reason, release id, bound runs, per-run clean observations, human override, heartbeat) state.
CREATE TABLE gpu_leases (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE CHECK (seq > 0),
  target_id TEXT NOT NULL REFERENCES gpu_targets(id),
  slot_name TEXT NOT NULL,
  gpus_json TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  purpose TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  granted_at INTEGER,
  ttl_sec REAL,
  expires_at INTEGER,
  heartbeat_at INTEGER,
  run_ids_json TEXT NOT NULL DEFAULT '[]',
  run_unknown INTEGER NOT NULL DEFAULT 0,
  release_reason TEXT,
  release_id TEXT,
  releasing_at INTEGER,
  released_at INTEGER,
  clean_checks_json TEXT NOT NULL DEFAULT '[]',
  override_json TEXT
);

CREATE TABLE remote_jobs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  lease_id TEXT REFERENCES gpu_leases(id),
  target_id TEXT NOT NULL,
  slot_name TEXT,
  kind TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  exit_code INTEGER,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE metric_records (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES campaigns(id),
  ticket_id TEXT REFERENCES tickets(id),
  job_id TEXT REFERENCES remote_jobs(id),
  point TEXT NOT NULL,
  repo_commits_json TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  passed_accuracy INTEGER,
  is_anti_pattern INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE policy_revisions (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  version_hash TEXT NOT NULL,
  origin TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  change_reason TEXT NOT NULL,
  doc_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE policy_proposals (
  id TEXT PRIMARY KEY,
  base_revision INTEGER NOT NULL,
  classification TEXT NOT NULL,
  patch_json TEXT NOT NULL,
  target_json TEXT NOT NULL,
  target_digest TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  reason TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE worker_profiles (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  doc_json TEXT NOT NULL,
  origin TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  trigger_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, revision)
);

-- A Router-made profile change is only a proposal until a person approves it out-of-band (DESIGN.md §3.5).
CREATE TABLE profile_proposals (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  base_revision INTEGER,
  doc_json TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  request_text TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE effects (
  kind TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (kind, effect_key)
);
CREATE INDEX effects_kind_seq ON effects(kind, seq);

CREATE TABLE outbox_receipts (
  id TEXT PRIMARY KEY,
  ticket_id TEXT,
  channel_key TEXT NOT NULL,
  purpose TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);

CREATE TABLE kv (
  k TEXT PRIMARY KEY,
  v_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
];
