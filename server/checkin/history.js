import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const text = (value, limit = 250) => typeof value === 'string' ? value.slice(0, limit) : undefined
const number = (value) => Number.isSafeInteger(value) ? value : undefined
const counters = (value) => value && Object.fromEntries(['lxtdays', 'lxdays', 'lxreward', 'lxlevel', 'rank', 'points'].map((key) => [key, number(value[key])]))
const fields = (value) => Array.isArray(value) ? value.slice(0, 40).filter((key) => typeof key === 'string' && /^[\w.[\]-]{1,64}$/.test(key)) : []
const contentType = (value) => text(value?.split?.(';')[0], 100)
const code = (value) => typeof value === 'string' && /^[A-Z0-9_]{1,60}$/.test(value) ? value : undefined
const url = (value) => {
    try {
        const parsed = new URL(value)
        return ['https:', 'http:'].includes(parsed.protocol) ? parsed.origin + parsed.pathname : undefined
    } catch { return undefined }
}

function displayRecord(record, attemptId) {
    const trace = record.submissionTrace
    const response = trace?.response
    const finishedAt = text(record.finishedAt, 40)
    const durationMs = Date.parse(finishedAt) - Date.parse(record.startedAt)
    // Do not retain free-form feedback supplied by an upstream platform.
    const message = text(record.message, 500)?.replace(/^FNAT 免费抽奖：.*$/s, 'FNAT 已确认免费抽奖完成')
        .replace(/^VR玩吧未确认签到成功：.*$/s, 'VR玩吧未确认签到成功')
        .replace(/^VR玩吧：.*$/s, 'VR玩吧已确认签到成功')
    return {
        attemptId, attemptNumber: number(record.attemptNumber) || (number(record.retryCount) ?? 0) + 1,
        date: record.date, account: record.account, source: record.source === 'scheduled' ? 'scheduled' : 'manual',
        network: record.network === 'proxy' ? 'proxy' : 'direct', status: record.status,
        phase: record.phase, startedAt: record.startedAt, finishedAt,
        durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : undefined,
        checkinPosts: number(record.checkinPosts) ?? 0, message: message || '',
        code: code(record.code), responseStatus: number(record.responseStatus), before: counters(record.before), after: counters(record.after),
        diagnostics: Array.isArray(record.diagnostics) ? record.diagnostics.slice(0, 40).map((step) => ({
            name: text(step?.name, 100), startedAt: text(step?.startedAt, 40), durationMs: number(step?.durationMs),
            outcome: step?.outcome === 'error' ? 'error' : 'ok', httpStatus: number(step?.httpStatus), code: code(step?.code)
        })) : undefined,
        submissionTrace: trace ? {
            request: { method: text(trace.request?.method, 8), url: url(trace.request?.url), contentType: contentType(trace.request?.contentType), fields: fields(trace.request?.fields) },
            error: trace.error ? '平台请求未返回可确认结果' : undefined,
            response: response ? {
                status: number(response.status), contentType: contentType(response.contentType), location: null,
                body: { bytes: number(response.body?.bytes) ?? 0, kind: response.body?.kind === 'empty' ? 'empty' : 'omitted' }
            } : undefined
        } : undefined
    }
}

export class CheckinHistory {
    constructor(db) {
        this.db = db
        this.upsert = db.prepare(`INSERT INTO checkin_attempts (id,site,account,kind,business_date,started_at,record)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record`)
        this.importSnapshot = db.prepare(`INSERT INTO checkin_attempts (id,site,account,kind,business_date,started_at,record)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record
            WHERE json_extract(checkin_attempts.record,'$.status') IN ('running','interrupted','unconfirmed')
                AND json_extract(excluded.record,'$.phase') = 'finished'`)
        this.listRows = db.prepare(`SELECT record FROM checkin_attempts WHERE site=? AND account=? AND kind=?
            ORDER BY business_date DESC, started_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        this.count = db.prepare('SELECT count(*) AS total FROM checkin_attempts WHERE site=? AND account=? AND kind=?')
    }
    save(site, kind, record, legacy = false) {
        if (typeof record?.account !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.date) || !Number.isFinite(Date.parse(record.startedAt))) return
        const attemptId = /^[a-f0-9-]{36}$/i.test(record.attemptId) ? record.attemptId : 'legacy-' + createHash('sha256')
            .update(JSON.stringify([site, kind, record.account, record.date, record.startedAt])).digest('hex')
        const sanitized = displayRecord(record, attemptId)
        ;(legacy ? this.importSnapshot : this.upsert).run(attemptId, site, record.account, kind, record.date, record.startedAt, JSON.stringify(sanitized))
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
            CASE WHEN json_extract(record,'$.checkinPosts') > 0 THEN 'unconfirmed' ELSE 'interrupted' END, '$.message',
            CASE WHEN json_extract(record,'$.checkinPosts') > 0 THEN '服务中断，可能已提交，请到站点核对' ELSE '服务中断，未保留提交' END)
            WHERE site=? AND json_extract(record,'$.status')='running'`).run(site)
    }
    list(site, account, kind, page, size) {
        const scope = [site, account, kind]
        return { page, size, total: this.count.get(...scope).total, records: this.listRows.all(...scope, size, (page - 1) * size).map(({ record }) => JSON.parse(record)) }
    }
}
