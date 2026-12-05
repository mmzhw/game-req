import fs from 'node:fs/promises'
import path from 'node:path'
import { jobPath, readJson, updateStep, updateTerminal, validJobId } from './common.js'

const kinds = ['frontend', 'server', 'restart']
const phases = ['uploading', 'queued', 'installing', 'switching', 'restarting', 'success', 'failed', 'rollback_failed', 'unconfirmed']
const pending = `phase NOT IN ('success', 'failed', 'rollback_failed', 'unconfirmed')`
const decode = (row) => row ? JSON.parse(row.record) : null
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))

export class UpdateHistory {
    constructor(db, root) {
        this.root = root
        this.getRow = db.prepare('SELECT record FROM update_jobs WHERE id = ?')
        this.saveRow = db.prepare(`INSERT INTO update_jobs (id, created_at, phase, record) VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET phase = excluded.phase, record = excluded.record
            WHERE update_jobs.${pending} AND (
                json_extract(excluded.record, '$.updatedAt') > json_extract(update_jobs.record, '$.updatedAt') OR (
                    json_extract(excluded.record, '$.updatedAt') = json_extract(update_jobs.record, '$.updatedAt')
                    AND json_array_length(excluded.record, '$.events') > json_array_length(update_jobs.record, '$.events')
                )
            )`)
        this.pending = db.prepare(`SELECT record FROM update_jobs WHERE ${pending}`)
        this.count = db.prepare('SELECT count(*) AS total FROM update_jobs')
        this.page = db.prepare('SELECT record FROM update_jobs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
    }

    save(job) {
        const { changes } = this.saveRow.run(job.id, job.createdAt, job.phase, JSON.stringify(job))
        return changes ? job : this.get(job.id)
    }

    get(id) { return decode(this.getRow.get(id)) }

    list(query) {
        const { total } = this.count.get()
        const limit = [10, 20, 50].includes(Number(query.limit)) ? Number(query.limit) : 10
        const page = Math.min(Math.max(1, Math.ceil(total / limit)), Math.max(1, Number.parseInt(query.page, 10) || 1))
        const jobs = this.page.all(limit, (page - 1) * limit).map((row) => {
            const { events, ...job } = decode(row)
            return job
        })
        return { page, limit, total, jobs }
    }

    async importSnapshots() {
        const folders = await fs.readdir(path.join(this.root, '.updates'), { withFileTypes: true }).catch((error) => {
            if (error.code === 'ENOENT') return []
            throw error
        })
        for (const folder of folders) {
            if (!folder.isDirectory() || !validJobId(folder.name)) continue
            const row = this.get(folder.name)
            if (!row || !updateTerminal(row.phase)) await this.sync(folder.name)
        }
    }

    async sync(id) {
        const file = path.join(jobPath(this.root, id), 'status.json')
        let state, modified
        try {
            // Read the snapshot and timestamp from the same inode across atomic renames.
            const handle = await fs.open(file, 'r')
            try {
                state = JSON.parse(await handle.readFile('utf8'))
                modified = (await handle.stat()).mtime.toISOString()
            } finally {
                await handle.close()
            }
        } catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error
            return this.get(id)
        }
        const current = this.get(id)
        if (state?.id !== id || !kinds.includes(state.kind) || !phases.includes(state.phase) || typeof state.message !== 'string' || updateTerminal(current?.phase)) return current
        const snapshotEvents = Array.isArray(state.events) ? state.events : []
        const meta = { id, kind: state.kind, version: state.version ?? current?.version, fromVersion: state.fromVersion ?? current?.fromVersion, filename: state.filename ?? current?.filename, bytes: state.bytes ?? current?.bytes, createdAt: current?.createdAt ?? (timestamp(state.createdAt) ? state.createdAt : modified), dateEstimated: current?.dateEstimated ?? !timestamp(state.createdAt) }
        const at = timestamp(state.updatedAt) && snapshotEvents.at(-1)?.phase === state.phase && snapshotEvents.at(-1)?.message === state.message ? state.updatedAt : modified
        if (current && at < current.updatedAt) return current
        const events = [...(current?.events ?? [])]
        for (const event of snapshotEvents) {
            if (!events.some((known) => known.at === event.at && known.step === event.step && known.message === event.message)) events.push(event)
        }
        const observed = current?.phase === state.phase && current.message === state.message
        if (!observed && (events.at(-1)?.phase !== state.phase || events.at(-1)?.message !== state.message)) events.push({ at, phase: state.phase, step: 'legacy', message: state.message })
        if (current?.phase === state.phase && current.message === state.message && current.events.length === events.length) return current
        return this.save({ ...current, ...meta, phase: state.phase, message: state.message, updatedAt: at, finishedAt: updateTerminal(state.phase) ? at : null, events })
    }

    async reconcile({ stagingId, startup = false } = {}) {
        const active = await readJson(path.join(this.root, '.updates', 'active.json')).catch((error) => {
            if (error.code === 'ENOENT') return null
            throw error
        })
        for (const row of this.pending.all()) {
            const job = await this.sync(decode(row).id)
            if (!job || updateTerminal(job.phase) || job.id === active?.id || job.id === stagingId) continue
            if (job.phase === 'uploading' && startup) this.save(updateStep(job, 'failed', 'interrupted', '上传或校验时服务中断，未应用更新包'))
            else if (Date.now() - Date.parse(job.updatedAt) > 30_000) {
                this.save(updateStep(job, 'unconfirmed', 'interrupted', '无法确认操作结果，请检查当前版本和容器日志'))
            }
        }
    }
}
