import { randomUUID } from 'node:crypto'
import { transaction } from './db.js'

const RETENTION_MS = 90 * 86400000
const iso = () => new Date().toISOString()
const jobStates = ['running', 'completed', 'interrupted']
const mask = (value) => value.length > 4 ? value.slice(0, 2) + '***' + value.slice(-2) : '***'

export function classifyGameResponse(response) {
    const httpStatus = Number.isSafeInteger(response?.status) ? response.status : null
    if (httpStatus === null) return { status: 'unconfirmed', httpStatus }
    const data = response.data
    const flags = [data?.ok, data?.success].filter((value) => typeof value === 'boolean')
    // A non-2xx response proves an HTTP exchange, not whether a write happened.
    const status = flags.includes(false) && !flags.includes(true) ? 'platform_failed' :
        httpStatus >= 200 && httpStatus < 300 && flags.includes(true) && !flags.includes(false) ? 'platform_success' : 'http_response'
    return { status, httpStatus }
}

export class GameSendHistory {
    constructor(db) {
        this.db = db
        this.insertJob = db.prepare("INSERT INTO game_send_jobs VALUES (?, ?, 'running', ?, ?, NULL)")
        this.insertResult = db.prepare(`INSERT INTO game_send_results (job_id,position,round,request_index,operation,account,method,status)
            VALUES (?,?,?,?,?,?,?,'pending')`)
        this.beginResult = db.prepare("UPDATE game_send_results SET status='sending', started_at=? WHERE job_id=? AND position=? AND status='pending'")
        this.finishResult = db.prepare("UPDATE game_send_results SET status=?, duration_ms=?, http_status=? WHERE job_id=? AND position=? AND status='sending'")
        this.finishJob = db.prepare("UPDATE game_send_jobs SET status='completed', finished_at=? WHERE id=? AND status='running'")
        this.closeOpen = db.prepare(`UPDATE game_send_results SET status=CASE status WHEN 'sending' THEN 'unconfirmed' ELSE 'not_sent' END
            WHERE status IN ('sending','pending') AND job_id IN (SELECT id FROM game_send_jobs WHERE status='running' AND (? IS NULL OR id=?))`)
        this.interruptJobs = db.prepare("UPDATE game_send_jobs SET status='interrupted', finished_at=? WHERE status='running' AND (? IS NULL OR id=?)")
        this.purge = db.prepare('DELETE FROM game_send_jobs WHERE finished_at < ?')
    }
    create(game, requests, rounds) {
        const id = randomUUID()
        transaction(this.db, () => {
            this.insertJob.run(id, game, requests.length * rounds, iso())
            for (let round = 1; round <= rounds; round++) {
                requests.forEach((item, index) => {
                    this.insertResult.run(id, (round - 1) * requests.length + index + 1, round, index + 1, item.operation, mask(item.account), item.realReqMethod)
                })
            }
        })
        return id
    }
    interrupt(id = null) {
        transaction(this.db, () => {
            this.closeOpen.run(id, id)
            this.interruptJobs.run(iso(), id, id)
        })
    }
    prune(now = Date.now()) {
        this.purge.run(new Date(now - RETENTION_MS).toISOString())
    }
    async execute(id, requests, rounds, interval, { send, notify, sleep, repeatGap = rounds > 1 }) {
        let position = 0
        try {
            notify()
            for (let round = 1; round <= rounds; round++) {
                for (const body of requests) {
                    const started = Date.now()
                    if (this.beginResult.run(new Date(started).toISOString(), id, ++position).changes !== 1) throw new Error('Invalid send state')
                    let outcome
                    try {
                        outcome = classifyGameResponse(await send(body))
                    } catch (error) {
                        outcome = error?.gameOperationNotSent ? { status: 'not_sent', httpStatus: null } : classifyGameResponse(error?.response)
                    }
                    this.finishResult.run(outcome.status, Math.max(0, Date.now() - started), outcome.httpStatus, id, position)
                    notify()
                    if (interval) await sleep(interval)
                }
                if (interval && repeatGap) await sleep(interval)
            }
            this.finishJob.run(iso(), id)
        } catch {
            this.interrupt(id)
            console.error('[GAME SEND] 批次中断，未完成的请求不会补发')
        } finally {
            notify()
        }
    }
    list(game, { status = '', from = '', to = '', page = '1', size = '10' }) {
        const paging = pagination(page, size)
        if ((status && !jobStates.includes(status)) || (from && to && from > to)) throw invalidQuery()
        const criteria = ['game=?']
        const values = [game]
        if (status) { criteria.push('status=?'); values.push(status) }
        if (from) { criteria.push('created_at>=?'); values.push(dayBoundary(from)) }
        if (to) { criteria.push('created_at<?'); values.push(dayBoundary(to, 86400000)) }
        const where = criteria.join(' AND ')
        const total = this.db.prepare(`SELECT count(*) AS total FROM game_send_jobs WHERE ${where}`).get(...values).total
        const jobs = this.db.prepare(`SELECT id,game,status,total,created_at,finished_at FROM game_send_jobs WHERE ${where}
            ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...values, paging.size, paging.offset)
        const counts = this.db.prepare('SELECT status, count(*) AS count FROM game_send_results WHERE job_id=? GROUP BY status')
        return { jobs: jobs.map((job) => ({ ...job, counts: Object.fromEntries(counts.all(job.id).map(({ status, count }) => [status, count])) })), total, page: paging.page, size: paging.size }
    }
    details(game, id, { page = '1', size = '20' }) {
        const { page: currentPage, size: pageSize, offset } = pagination(page, size)
        const job = this.db.prepare('SELECT id,game,status,total,created_at,finished_at FROM game_send_jobs WHERE id=? AND game=?').get(id, game)
        if (!job) throw Object.assign(new Error('发送批次不存在'), { status: 404 })
        const results = this.db.prepare(`SELECT position,round,request_index,operation,account,method,status,started_at,duration_ms,http_status
            FROM game_send_results WHERE job_id=? ORDER BY position LIMIT ? OFFSET ?`).all(id, pageSize, offset)
        return { job, results, page: currentPage, size: pageSize, total: job.total }
    }
}

const invalidQuery = () => Object.assign(new Error('发送历史查询条件无效'), { status: 400 })
function pagination(page, size) {
    if (typeof page !== 'string' || typeof size !== 'string' || !/^\d{1,5}$/.test(page) || Number(page) < 1 ||
        !/^\d{1,2}$/.test(size) || Number(size) < 1 || Number(size) > 50) throw invalidQuery()
    return { page: Number(page), size: Number(size), offset: (Number(page) - 1) * Number(size) }
}
function dayBoundary(value, offset = 0) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalidQuery()
    const day = Date.parse(value + 'T00:00:00Z')
    if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value) throw invalidQuery()
    return new Date(day - 8 * 3600000 + offset).toISOString()
}

export function registerGameSendHistoryRoutes(router, history) {
    const route = '/api/games/:key/send-history'
    router.get(route, (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        ctx.body = history.list(ctx.params.key, ctx.query)
    })
    router.get(route + '/:jobId', (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        ctx.body = history.details(ctx.params.key, ctx.params.jobId, ctx.query)
    })
}
