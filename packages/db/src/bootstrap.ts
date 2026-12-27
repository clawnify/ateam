import type { SqliteExecutor } from "./types";

/**
 * Create all tables/indexes if absent. For an MVP local app this explicit DDL
 * is simpler and more deterministic than wiring drizzle-kit migrations into the
 * Electron build; it must stay in sync with schema.ts. The DDL is idempotent.
 * Accepts any executor with `.exec()` (better-sqlite3 or bun:sqlite Database).
 */
export function bootstrap(db: SqliteExecutor): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			repo_path TEXT NOT NULL,
			name TEXT NOT NULL,
			default_branch TEXT,
			github_owner TEXT,
			github_name TEXT,
			worktrees_root TEXT,
			color TEXT,
			last_opened_at INTEGER,
			created_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS projects_repo_path_idx ON projects (repo_path);
		CREATE INDEX IF NOT EXISTS projects_last_opened_idx ON projects (last_opened_at);

		CREATE TABLE IF NOT EXISTS tasks (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			name_auto INTEGER NOT NULL DEFAULT 0,
			description TEXT,
			slug TEXT NOT NULL,
			branch TEXT NOT NULL,
			base_branch TEXT NOT NULL,
			worktree_path TEXT NOT NULL,
			"column" TEXT NOT NULL DEFAULT 'todo',
			agent_status TEXT,
			agent_id TEXT,
			pr_number INTEGER,
			pr_url TEXT,
			pr_state TEXT,
			git_status TEXT,
			last_event_at INTEGER,
			is_unread INTEGER DEFAULT 0,
			tags TEXT,
			waiting_reason TEXT,
			waiting_until INTEGER,
			waiting_fired_at INTEGER,
			browser_used_at INTEGER,
			browser_host TEXT,
			archived_at INTEGER,
			restored_at INTEGER,
			last_reply TEXT,
			last_reply_at INTEGER,
			summary TEXT,
			summary_as_of INTEGER,
			question TEXT,
			queued_questions TEXT,
			page TEXT,
			proposals TEXT,
			terminal_proposals TEXT,
			proposal_outcomes TEXT,
			undelivered TEXT,
			created_by TEXT NOT NULL DEFAULT 'ateam',
			created_at INTEGER,
			updated_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks (project_id);
		CREATE INDEX IF NOT EXISTS tasks_branch_idx ON tasks (branch);
		CREATE INDEX IF NOT EXISTS tasks_column_idx ON tasks ("column");

		CREATE TABLE IF NOT EXISTS agent_sessions (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			agent_id TEXT NOT NULL,
			account_id TEXT,
			terminal_id TEXT NOT NULL UNIQUE,
			label TEXT,
			agent_session_id TEXT,
			peer_route_id TEXT,
			peer_initial_conversation TEXT,
			status TEXT NOT NULL DEFAULT 'idle',
			pid INTEGER,
			cwd TEXT NOT NULL,
			started_at INTEGER,
			last_event_at INTEGER,
			exited_at INTEGER,
			exit_reason TEXT,
			browser_route TEXT
		);
		CREATE INDEX IF NOT EXISTS agent_sessions_task_idx ON agent_sessions (task_id);

		CREATE TABLE IF NOT EXISTS agent_events (
			id TEXT PRIMARY KEY,
			session_id TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,
			terminal_id TEXT NOT NULL,
			event_type TEXT NOT NULL,
			raw_agent_session_id TEXT,
			created_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS agent_events_terminal_idx ON agent_events (terminal_id, created_at);

		CREATE TABLE IF NOT EXISTS layouts (
			task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
			state TEXT,
			updated_at INTEGER
		);

		CREATE TABLE IF NOT EXISTS settings (
			id INTEGER PRIMARY KEY DEFAULT 1,
			default_worktrees_root TEXT,
			default_agent_id TEXT DEFAULT 'claude',
			default_merge_strategy TEXT DEFAULT 'squash',
			default_update_strategy TEXT DEFAULT 'merge',
			delete_remote_branch_on_merge INTEGER DEFAULT 0,
			delete_local_branch_on_remove INTEGER DEFAULT 1,
			hook_port INTEGER,
			terminal_font_family TEXT,
			terminal_font_size INTEGER,
			notifications_muted INTEGER
		);
		INSERT OR IGNORE INTO settings (id) VALUES (1);

		-- One row per observed ordinary directed link on the desktop. After removal
		-- either endpoint may acknowledge first, or return months later.
		CREATE TABLE IF NOT EXISTS board_link_cleanup (
			key TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT, target TEXT NOT NULL,
			device TEXT, issuer TEXT,
			removing INTEGER NOT NULL DEFAULT 0,
			source_done INTEGER NOT NULL DEFAULT 0, target_done INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS board_link_cleanup_removing ON board_link_cleanup(removing);

		CREATE TABLE IF NOT EXISTS loops (
			id TEXT PRIMARY KEY,
			definition_id TEXT NOT NULL,
			scope_key TEXT,
			kind TEXT NOT NULL DEFAULT 'builtin',
			template_id TEXT,
			name TEXT,
			project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
			config TEXT,
			cadence_mode TEXT,
			interval_ms INTEGER,
			cron TEXT,
			time_zone TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			last_run_at INTEGER,
			next_run_at INTEGER,
			last_status TEXT,
			last_summary TEXT,
			last_error TEXT,
			runs INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER,
			updated_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS loops_definition_idx ON loops (definition_id);

		CREATE TABLE IF NOT EXISTS board_changes (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			from_column TEXT NOT NULL,
			to_column TEXT NOT NULL,
			reason TEXT NOT NULL,
			source TEXT NOT NULL DEFAULT 'organizer',
			created_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS board_changes_task_idx ON board_changes (task_id);

		CREATE TABLE IF NOT EXISTS peer_messages (
			id TEXT PRIMARY KEY,
			from_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
			from_terminal_id TEXT,
			from_remote TEXT,
			from_tab_label TEXT,
			to_terminal_id TEXT,
			to_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			body TEXT NOT NULL,
			hop INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER,
			delivered_at INTEGER,
			delivered_via TEXT,
			error TEXT
		);
		CREATE INDEX IF NOT EXISTS peer_messages_to_idx ON peer_messages (to_task_id, delivered_at);

		CREATE TABLE IF NOT EXISTS task_pages (
			task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
			html TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS saved_task_pages (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			page TEXT NOT NULL,
			html TEXT NOT NULL,
			at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS saved_task_pages_task_idx ON saved_task_pages (task_id, at);

		CREATE TABLE IF NOT EXISTS task_change_steps (
			task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
			diff_key TEXT NOT NULL,
			body TEXT NOT NULL,
			made_at INTEGER NOT NULL
		);

			CREATE TABLE IF NOT EXISTS hosts (
				host_alias TEXT PRIMARY KEY,
				transport TEXT NOT NULL DEFAULT 'ssh',
				server_version TEXT,
				engine_release TEXT,
				agents_available TEXT,
				last_seen INTEGER,
				hidden INTEGER NOT NULL DEFAULT 0,
				wake TEXT,
				sleeps INTEGER,
				snapshot TEXT,
				created_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS hosts_last_seen_idx ON hosts (last_seen);

		CREATE TABLE IF NOT EXISTS agent_accounts (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			label TEXT NOT NULL,
			dir TEXT NOT NULL,
			email TEXT,
			plan TEXT,
			org_name TEXT,
			logged_in INTEGER NOT NULL DEFAULT 0,
			is_default INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER,
			last_used_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS agent_accounts_agent_idx ON agent_accounts (agent_id);

		CREATE TABLE IF NOT EXISTS account_quotas (
			account_key TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			windows_json TEXT NOT NULL,
			credits_json TEXT,
			updated_at INTEGER NOT NULL,
			error TEXT
		);
		CREATE INDEX IF NOT EXISTS account_quotas_agent_idx ON account_quotas (agent_id);
	`);

	// Migrations for databases created before a column existed. SQLite has no
	// "ADD COLUMN IF NOT EXISTS", so attempt and ignore the "duplicate" error.
	for (const sql of [
		"ALTER TABLE tasks ADD COLUMN agent_id TEXT",
		"ALTER TABLE tasks ADD COLUMN description TEXT",
		"ALTER TABLE tasks ADD COLUMN issue_url TEXT",
		"ALTER TABLE tasks ADD COLUMN merge_status TEXT",
		"ALTER TABLE tasks ADD COLUMN tags TEXT",
		"ALTER TABLE tasks ADD COLUMN waiting_reason TEXT",
		"ALTER TABLE tasks ADD COLUMN waiting_until INTEGER",
		"ALTER TABLE tasks ADD COLUMN waiting_fired_at INTEGER",
		"ALTER TABLE tasks ADD COLUMN browser_used_at INTEGER",
		"ALTER TABLE tasks ADD COLUMN browser_host TEXT",
		"ALTER TABLE tasks ADD COLUMN archived_at INTEGER",
		"ALTER TABLE tasks ADD COLUMN restored_at INTEGER",
		"ALTER TABLE tasks ADD COLUMN last_reply TEXT",
		"ALTER TABLE tasks ADD COLUMN last_reply_at INTEGER",
		"ALTER TABLE tasks ADD COLUMN question TEXT",
		"ALTER TABLE tasks ADD COLUMN queued_questions TEXT",
		"ALTER TABLE tasks ADD COLUMN page TEXT",
		"ALTER TABLE tasks ADD COLUMN proposals TEXT",
		"ALTER TABLE tasks ADD COLUMN terminal_proposals TEXT",
		"ALTER TABLE tasks ADD COLUMN proposal_outcomes TEXT",
		"ALTER TABLE tasks ADD COLUMN undelivered TEXT",
		// Every row that predates it carries a name someone chose or the six words
		// already shown for months: either way, not one to rename now.
		"ALTER TABLE tasks ADD COLUMN name_auto INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE tasks ADD COLUMN summary TEXT",
		"ALTER TABLE tasks ADD COLUMN summary_as_of INTEGER",
		"ALTER TABLE loops ADD COLUMN kind TEXT NOT NULL DEFAULT 'builtin'",
		"ALTER TABLE loops ADD COLUMN template_id TEXT",
		"ALTER TABLE loops ADD COLUMN name TEXT",
		"ALTER TABLE loops ADD COLUMN project_id TEXT",
		"ALTER TABLE loops ADD COLUMN config TEXT",
		"ALTER TABLE loops ADD COLUMN cadence_mode TEXT",
		"ALTER TABLE loops ADD COLUMN interval_ms INTEGER",
		"ALTER TABLE loops ADD COLUMN cron TEXT",
		"ALTER TABLE loops ADD COLUMN time_zone TEXT",
		// Every row that predates this column is an ssh_config alias — the only
		// kind of connection that existed — so the default backfills correctly.
		"ALTER TABLE hosts ADD COLUMN transport TEXT NOT NULL DEFAULT 'ssh'",
		"ALTER TABLE hosts ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
		// Null for every box that predates it: none had a provider to wake it.
		"ALTER TABLE hosts ADD COLUMN wake TEXT",
		// Null for every box that predates it: no board seen yet to keep.
		"ALTER TABLE hosts ADD COLUMN snapshot TEXT",
		"ALTER TABLE hosts ADD COLUMN engine_release TEXT",
		// Null for every box that predates it: none had said whether it sleeps.
		"ALTER TABLE hosts ADD COLUMN sleeps INTEGER",
		// Both null for every session that predates them, which reads correctly:
		// no known conversation to resume, and no claim about how it ended — so
		// history is never mistaken for tabs that were open at shutdown.
		"ALTER TABLE agent_sessions ADD COLUMN agent_session_id TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN peer_route_id TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN peer_initial_conversation TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN exit_reason TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN browser_route TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN label TEXT",
		"ALTER TABLE agent_sessions ADD COLUMN account_id TEXT",
		// Null until the first login-shell probe succeeds on this machine.
		"ALTER TABLE settings ADD COLUMN login_path TEXT",
		"ALTER TABLE settings ADD COLUMN installation_id TEXT",
		// Null until an app reports the user's zone in system:hello.
		"ALTER TABLE settings ADD COLUMN user_time_zone TEXT",
		"ALTER TABLE peer_messages ADD COLUMN from_remote TEXT",
		"ALTER TABLE peer_messages ADD COLUMN from_tab_label TEXT",
		"ALTER TABLE peer_messages ADD COLUMN to_terminal_id TEXT",
	]) {
		try {
			db.exec(sql);
		} catch {
			/* column already exists */
		}
	}
	db.exec(
		"UPDATE settings SET installation_id = lower(hex(randomblob(16))) WHERE installation_id IS NULL",
	);
	// The column must exist before an older database can create this index.
	db.exec(
		"CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_peer_route_idx ON agent_sessions (peer_route_id)",
	);
	db.exec("CREATE INDEX IF NOT EXISTS tasks_issue_url_idx ON tasks (issue_url)");
}
