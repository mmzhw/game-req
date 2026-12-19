import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

// Persist the attempt record exactly as the service and site client produced it,
// so execution details show the real request, platform response and error text.
function displayRecord(record, attemptId) {
    const finishedAt = typeof record.finishedAt === 'string' ? record.finishedAt : undefined
    const durationMs = Date.parse(finishedAt) - Date.parse(record.startedAt)
    return {
        ...record,
        attemptId,
        attemptNumber: Number.isSafeInteger(record.attemptNumber) ? record.attemptNumber : (Number.isSafeInteger(record.retryCount) ? record.retryCount : 0) + 1,
        finishedAt,
        ...(Number.isFinite(durationMs) ? { durationMs: Math.max(0, durationMs) } : {})
    }
}

export class CheckinHistory {
    constructor(db) {
        this.db = db
        this.upsert = db.prepare(`INSERT INTO checkin_attempts (id,site,account,kind,business_date,started_at,record)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record`)
        this.listRows = db.prepare(`SELECT record FROM checkin_attempts WHERE site=? AND account=? AND kind=?
            ORDER BY business_date DESC, started_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        this.count = db.prepare('SELECT count(*) AS total FROM checkin_attempts WHERE site=? AND account=? AND kind=?')
    }
    save(site, kind, record, legacy = false) {
        if (typeof record?.account !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.date) || !Number.isFinite(Date.parse(record.startedAt))) return
        const attemptId = /^[a-f0-9-]{36}$/i.test(record.attemptId) ? record.attemptId : 'legacy-' + createHash('sha256')
            .update(JSON.stringify([site, kind, record.account, record.date, record.startedAt])).digest('hex')
        // Snapshot files are authoritative and can also repair older redacted
        // history rows, so legacy imports overwrite the stored record as well.
        this.upsert.run(attemptId, site, record.account, kind, record.date, record.startedAt, JSON.stringify(displayRecord(record, attemptId)))
    }
    async importFiles(site, kind, dir) {
        for (const name of await fs.readdir(dir)) {
            if (!/^[a-f0-9]{20}-\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue
            let record
            try {
                record = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))
            } catch {
                console.error('[CHECKIN] 无法读取旧执行快照')
                continue
            }
            this.save(site, kind, record, true)
        }
    }
    recoverInterrupted(site) {
        this.db.prepare(`UPDATE checkin_attempts SET record=json_set(record, '$.status',
            CASE WHEN json_extract(record,'$.checkinPosts') > 0 THEN 'unconfirmed' ELSE 'interrupted' END)
            WHERE site=? AND json_extract(record,'$.status')='running'`).run(site)
    }
    list(site, account, kind, page, size) {
        const scope = [site, account, kind]
        return { page, size, total: this.count.get(...scope).total, records: this.listRows.all(...scope, size, (page - 1) * size).map(({ record }) => JSON.parse(record)) }
    }
}
