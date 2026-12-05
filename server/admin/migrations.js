import { transaction } from './db.js'

const migrations = [
    [1, `
        CREATE TABLE checkin_attempts (
            id TEXT PRIMARY KEY NOT NULL,
            site TEXT NOT NULL,
            account TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('sign', 'draw')),
            business_date TEXT NOT NULL,
            started_at TEXT NOT NULL,
            record TEXT NOT NULL
        );
        CREATE INDEX checkin_attempts_history ON checkin_attempts (site, account, kind, business_date DESC, started_at DESC);
    `],
    [2, `
        CREATE TABLE game_send_jobs (
            id TEXT PRIMARY KEY NOT NULL,
            game TEXT NOT NULL,
            status TEXT NOT NULL,
            total INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            finished_at TEXT
        );
        CREATE INDEX game_send_jobs_history ON game_send_jobs (game, created_at DESC, id DESC);
        CREATE INDEX game_send_jobs_retention ON game_send_jobs (finished_at);
        CREATE TABLE game_send_results (
            job_id TEXT NOT NULL REFERENCES game_send_jobs(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            round INTEGER NOT NULL,
            request_index INTEGER NOT NULL,
            operation TEXT NOT NULL,
            account TEXT NOT NULL,
            method TEXT NOT NULL,
            status TEXT NOT NULL,
            started_at TEXT,
            duration_ms INTEGER,
            http_status INTEGER,
            PRIMARY KEY (job_id, position)
        );
    `],
    [3, `
        CREATE TABLE update_jobs (
            id TEXT PRIMARY KEY NOT NULL,
            created_at TEXT NOT NULL,
            phase TEXT NOT NULL,
            record TEXT NOT NULL
        );
        CREATE INDEX update_jobs_history ON update_jobs (created_at DESC, id DESC);
    `]
]

export function migrateAppDatabase(db) {
    transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS app_schema_migrations (
            version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
        )`)
        const applied = new Set(db.prepare('SELECT version FROM app_schema_migrations').all().map(({ version }) => version))
        const save = db.prepare('INSERT INTO app_schema_migrations VALUES (?, ?)')
        for (const [version, sql] of migrations) {
            if (applied.has(version)) continue
            db.exec(sql)
            save.run(version, new Date().toISOString())
        }
    })
}
