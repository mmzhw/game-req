import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { transaction } from '../admin/db.js'

const kinds = ['final', 'unconfirmed', 'retry', 'success', 'recovered']
const retryDelays = [60000, 300000, 900000]
const leaseMs = 60000
const dayMs = 86400000
export const configError = (message, status = 400) => Object.assign(new Error(message), { status })

export function noticeKind(record, retryAt) {
    if (record.status === 'unconfirmed') return 'unconfirmed'
    if (record.status === 'failed') return retryAt ? 'retry' : 'final'
    if (record.status === 'success') return record.source === 'scheduled' && record.attemptNumber > 1 ? 'recovered' : 'success'
}

function reasonFor(code) {
    if (typeof code !== 'string') return '站点未确认本次签到成功。'
    if (['AUTH_REQUIRED', 'COOKIE_INVALID', 'SESSION_EXPIRED', 'LOGIN_FAILED', 'LOGIN_REJECTED', 'ACCOUNT_MISMATCH'].includes(code)) return '登录失败或会话失效，请检查站点登录配置。'
    if (['NETWORK', 'HTTP_ERROR', 'HTTP_STATUS', 'PROXY_CONNECT', 'EXECUTION_TIMEOUT'].includes(code)) return '网络请求失败或超时。'
    if (code === 'ACCESS_BLOCKED') return '站点限制了本次访问。'
    if (code.startsWith('CAPTCHA_')) return '站点验证码未通过。'
    if (['CSRF_MISSING', 'LOGIN_CHANGED', 'PAGE_CHANGED', 'UNKNOWN_PAGE', 'UNKNOWN_STATE', 'BAD_ROUTE'].includes(code)) return '站点响应异常，未能识别签到状态。'
    if (code === 'DATE_CHANGED') return '执行期间已跨日，未继续提交。'
    if (code === 'INTERNAL') return '签到服务异常，请查看后台执行记录。'
    return '站点未确认本次签到成功。'
}

// One queue, credential file, worker and config generation per channel. Table names are never supplied by the client.
export class NotificationChannel {
    constructor(db, channel, defaults, { keyFile, clock = Date.now, send }) {
        if (!['mail', 'wechat'].includes(channel)) throw new Error('Invalid notification channel')
        this.channel = channel
        this.marker = channel + 'Notice'
        this.label = channel === 'mail' ? '邮件' : '微信'
        this.settings = `checkin_${channel}_settings`
        this.outbox = `checkin_${channel}_outbox`
        this.defaults = { enabled: 0, generation: 0, secret: '', ...defaults }
        this.db = db
        this.keyFile = keyFile
        this.clock = clock
        this.send = send
        this.timer = null
        this.busy = false
        this.nextPrune = 0
        transaction(db, () => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS ${this.outbox} (
                    id TEXT PRIMARY KEY, generation INTEGER NOT NULL, kind TEXT NOT NULL, site TEXT NOT NULL,
                    occurredAt TEXT NOT NULL, source TEXT NOT NULL, attemptNumber INTEGER NOT NULL, reason TEXT NOT NULL,
                    retryAt TEXT, status TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                    nextAt INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, lastError TEXT NOT NULL DEFAULT '',
                    provider TEXT NOT NULL DEFAULT 'smtp'
                );
                CREATE INDEX IF NOT EXISTS checkin_${channel}_due ON ${this.outbox} (status, nextAt);
                CREATE INDEX IF NOT EXISTS checkin_${channel}_history ON ${this.outbox} (createdAt DESC);
            `)
            if (!db.prepare(`PRAGMA table_info(${this.outbox})`).all().some(({ name }) => name === 'provider')) {
                db.exec(`ALTER TABLE ${this.outbox} ADD COLUMN provider TEXT NOT NULL DEFAULT 'smtp'`)
            }
        })
    }
    config() {
        return this.db.prepare(`SELECT * FROM ${this.settings} WHERE id = 1`).get() || this.defaults
    }
    get policy() {
        const { enabled, generation, kinds } = this.config()
        return { generation: enabled ? generation : null, kinds: kinds.split(',') }
    }
    get enabledGeneration() {
        return this.policy.generation
    }
    status() {
        const config = this.config()
        const { id, secret, enabled, generation, kinds, ...fields } = config
        return {
            config: { ...fields, enabled: !!enabled, kinds: kinds.split(','), [this.channel === 'mail' ? 'hasPassword' : 'hasToken']: !!secret },
            configured: this.complete(config),
            recent: this.db.prepare(`SELECT id, provider, kind, site, occurredAt, status, tries, updatedAt, nextAt, lastError
                FROM ${this.outbox} ORDER BY createdAt DESC, rowid DESC LIMIT 30`).all()
        }
    }
    readKey(create = false) {
        let key
        try {
            key = readFileSync(this.keyFile)
        } catch (err) {
            if (!create || err.code !== 'ENOENT') throw err
            key = randomBytes(32)
            writeFileSync(this.keyFile, key, { flag: 'wx', mode: 0o600, flush: true })
        }
        if (key.length !== 32) throw new Error('Invalid notification key')
        return key
    }
    encrypt(password) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', this.readKey(true), iv)
        return Buffer.concat([iv, cipher.update(password, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
    }
    decrypt(secret) {
        try {
            const bytes = Buffer.from(secret, 'base64')
            const decipher = createDecipheriv('aes-256-gcm', this.readKey(), bytes.subarray(0, 12))
            decipher.setAuthTag(bytes.subarray(-16))
            return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
        } catch {
            throw Object.assign(new Error('Notification secret unavailable'), { code: 'NOTIFICATION_SECRET' })
        }
    }
    save(input) {
        if (typeof input?.enabled !== 'boolean') throw configError('请选择通知开关。')
        transaction(this.db, () => {
            const previous = this.config()
            // Older mail clients do not send a policy. Preserve the saved selection in that case.
            const selected = input.kinds === undefined ? previous.kinds.split(',') : input.kinds
            if (!Array.isArray(selected) || !selected.length || selected.length > kinds.length ||
                selected.some((kind) => !kinds.includes(kind)) || new Set(selected).size !== selected.length) {
                throw configError('请至少选择一种有效的通知类型。')
            }
            const config = { enabled: Number(input.enabled), kinds: kinds.filter((kind) => selected.includes(kind)).join(','), ...this.normalize(input, previous) }
            if (Object.keys(config).every((key) => config[key] === previous[key])) return
            const columns = Object.keys(this.defaults).filter((key) => key !== 'generation')
            this.db.prepare(`INSERT OR REPLACE INTO ${this.settings} (id, generation, ${columns.join(',')})
                VALUES (1, ?, ${columns.map(() => '?').join(',')})`).run(previous.generation + 1, ...columns.map((key) => config[key]))
            this.db.prepare(`UPDATE ${this.outbox} SET status = 'cancelled', updatedAt = ?, lastError = ? WHERE status = 'pending'`)
                .run(this.clock(), this.label + '配置已更改')
        })
        return this.status()
    }
    insert(job) {
        const now = this.clock()
        this.db.prepare(`INSERT OR IGNORE INTO ${this.outbox}
            (id, generation, provider, kind, site, occurredAt, source, attemptNumber, reason, retryAt, status, createdAt, updatedAt, nextAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(job.id, job.generation, job.provider || 'smtp', job.kind, job.site, job.occurredAt, job.source, job.attemptNumber, job.reason, job.retryAt, now, now, now)
    }
    enqueue(site, record) {
        const notice = record?.[this.marker]
        if (!notice || !record.attemptId || record.phase !== 'finished') return
        const kind = noticeKind(record, notice.retryAt)
        if (!kind) return
        transaction(this.db, () => {
            const config = this.config()
            if (!config.enabled || config.generation !== notice.generation || !config.kinds.split(',').includes(kind)) return
            this.insert({
                id: record.attemptId, generation: notice.generation, provider: config.provider, kind,
                site: site.name, occurredAt: record.finishedAt, source: record.source, attemptNumber: notice.attemptNumber,
                reason: record.status === 'success' ? '' : reasonFor(record.code), retryAt: kind === 'retry' ? notice.retryAt : null
            })
        })
    }
    queueTest() {
        return transaction(this.db, () => {
            const config = this.config()
            if (!this.complete(config)) throw configError(`请先保存完整的${this.label}配置。`)
            const now = this.clock()
            if (this.db.prepare(`SELECT 1 FROM ${this.outbox} WHERE kind = 'test' AND (createdAt > ? OR status IN ('pending', 'sending')) LIMIT 1`).get(now - 30000)) {
                throw configError('该渠道正在测试或测试过于频繁，请稍后再试。', 429)
            }
            const id = randomUUID()
            this.insert({ id, generation: config.generation, provider: config.provider, kind: 'test', site: '', occurredAt: new Date(now).toISOString(), source: '', attemptNumber: 0, reason: '', retryAt: null })
            return { id }
        })
    }
    claim() {
        return transaction(this.db, () => {
            const now = this.clock()
            const config = this.config()
            this.db.prepare(`UPDATE ${this.outbox} SET status = 'cancelled', updatedAt = ?, lastError = ?
                WHERE (status = 'pending' OR (status = 'sending' AND nextAt <= ?)) AND generation <> ?`).run(now, this.label + '配置已更改', now, config.generation)
            this.db.prepare(`UPDATE ${this.outbox} SET status = 'failed', updatedAt = ?, lastError = '发送中断，未确认服务端接收'
                WHERE status = 'sending' AND nextAt <= ? AND (kind = 'test' OR tries >= ?)`).run(now, now, retryDelays.length + 1)
            if (this.nextPrune <= now) {
                this.db.prepare(`DELETE FROM ${this.outbox} WHERE status IN ('accepted', 'failed', 'cancelled') AND updatedAt < ?`).run(now - 30 * dayMs)
                this.nextPrune = now + dayMs
            }
            const job = this.db.prepare(`UPDATE ${this.outbox} SET status = 'sending', tries = tries + 1, updatedAt = ?, nextAt = ?
                WHERE id = (SELECT id FROM ${this.outbox} WHERE status IN ('pending', 'sending') AND nextAt <= ? AND generation = ?
                    AND (kind = 'test' OR ?) ORDER BY (kind = 'test') DESC, nextAt, rowid LIMIT 1) RETURNING *`)
                .get(now, now + leaseMs, now, config.generation, config.enabled)
            return { job, config }
        })
    }
    async processOne() {
        if (this.busy) return
        this.busy = true
        try {
            const { job, config } = this.claim()
            if (!job) return
            let status = 'accepted', lastError = '', delay = 0
            try {
                await this.deliver(config, job)
            } catch (err) {
                const failure = err?.code === 'NOTIFICATION_SECRET'
                    ? { permanent: true, message: `无法读取${this.label}凭据，请重新保存。` }
                    : this.describeError(err)
                lastError = failure.message
                if (job.kind === 'test' || failure.permanent || job.tries > retryDelays.length) status = 'failed'
                else if (this.config().generation !== job.generation) status = 'cancelled'
                else {
                    status = 'pending'
                    delay = retryDelays[job.tries - 1]
                }
            }
            const now = this.clock()
            this.db.prepare(`UPDATE ${this.outbox} SET status = ?, updatedAt = ?, nextAt = ?, lastError = ?
                WHERE id = ? AND status = 'sending' AND tries = ?`).run(status, now, now + delay, lastError, job.id, job.tries)
        } finally {
            this.busy = false
        }
    }
    start() {
        if (this.timer) return
        const poll = () => this.processOne().catch(() => console.error(`[CHECKIN] 无法处理${this.label}通知队列`))
        void poll()
        this.timer = setInterval(poll, 5000)
        this.timer.unref()
    }
    stop() {
        clearInterval(this.timer)
        this.timer = null
    }
}

export function registerNotificationRoutes(router, channel) {
    const route = '/api/checkin/' + channel.channel
    router.get(route, (ctx) => { ctx.body = channel.status() })
    router.post(route, (ctx) => { ctx.body = channel.save(ctx.request.body) })
    router.post(route + '/test', (ctx) => {
        ctx.body = channel.queueTest()
        ctx.status = 202
    })
}
