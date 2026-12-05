import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { transaction } from '../admin/db.js'
import { isSmtpHostname, sendSmtp, SMTP_PORTS } from './smtp.js'

const defaults = { enabled: 0, generation: 0, host: '', port: 465, mode: 'tls', username: '', fromAddress: '', toAddress: '', secret: '' }
const retryDelays = [60000, 300000, 900000]
const leaseMs = 60000
const dayMs = 86400000
const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const senderAddress = ({ fromAddress, username }) => fromAddress || (emailPattern.test(username) ? username : '')
const clockText = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' })
const error = (message, status = 400) => Object.assign(new Error(message), { status })
const escapeHtml = (value) => value.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])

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

export function composeMail(job) {
    let title, lead, lines
    if (job.kind === 'test') {
        title = '【签到邮件】SMTP 测试'
        lead = '这是一封签到通知测试邮件。'
        lines = []
    } else {
        if (job.kind === 'unconfirmed') {
            title = '【请核对 · 签到结果未确认】'
            lead = '请先到站点确认是否已签到，不要直接重复提交。'
        } else if (job.kind === 'retry') {
            title = '【签到失败 · 将自动重试】'
            lead = '本次签到失败，今日仍有后续自动重试。'
        } else {
            title = '【需手动处理 · 今日签到最终失败】'
            lead = '今日不会再自动重试，请登录站点处理。'
        }
        lines = [
            `站点：${job.site}`, `时间：${clockText.format(new Date(job.occurredAt))}（北京时间）`,
            `来源：${job.source === 'scheduled' ? '自动签到' : '手动签到'} · 第 ${job.attemptNumber} 次尝试`,
            `原因：${job.reason}`,
            ...(job.retryAt ? [`预计下次自动重试：${clockText.format(new Date(job.retryAt))}（北京时间）`] : [])
        ]
    }
    return {
        subject: title + job.site,
        text: [lead, ...lines].join('\n'),
        html: `<p><strong>${escapeHtml(lead)}</strong></p>` + lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')
    }
}

function smtpError(err) {
    if (err.code === 'SMTP_ADDRESS') return { permanent: true, message: 'SMTP 服务器必须使用公网域名和受支持的端口。' }
    if (err.code === 'SMTP_SECRET') return { permanent: true, message: '无法读取 SMTP 授权码，请重新保存授权码。' }
    if (err.responseCode >= 400 && err.responseCode < 500) return { permanent: false, message: 'SMTP 服务暂时拒绝接收。' }
    if (err.code === 'EAUTH') return { permanent: true, message: 'SMTP 验证失败，请检查登录账号和授权码。' }
    if (err.code === 'ETLS' || err.code === 'EREQUIRETLS' || err.code === 'ECERT') return { permanent: true, message: 'SMTP TLS 校验失败，请检查域名、端口和加密方式。' }
    if (err.code === 'EENVELOPE' || err.responseCode >= 500) return { permanent: true, message: 'SMTP 服务拒绝发件人、收件人或邮件内容。' }
    return { permanent: false, message: '未确认 SMTP 接收，请检查网络和 SMTP 配置。' }
}

export class CheckinMail {
    constructor(db, { keyFile, clock = Date.now, send = sendSmtp } = {}) {
        this.db = db
        this.keyFile = keyFile
        this.clock = clock
        this.send = send
        this.timer = null
        this.busy = false
        this.nextPrune = 0
        db.exec(`
            CREATE TABLE IF NOT EXISTS checkin_mail_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, generation INTEGER NOT NULL,
                host TEXT NOT NULL, port INTEGER NOT NULL, mode TEXT NOT NULL, username TEXT NOT NULL,
                fromAddress TEXT NOT NULL, toAddress TEXT NOT NULL, secret TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS checkin_mail_outbox (
                id TEXT PRIMARY KEY, generation INTEGER NOT NULL, kind TEXT NOT NULL, site TEXT NOT NULL,
                occurredAt TEXT NOT NULL, source TEXT NOT NULL, attemptNumber INTEGER NOT NULL, reason TEXT NOT NULL,
                retryAt TEXT, status TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                nextAt INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, lastError TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS checkin_mail_due ON checkin_mail_outbox (status, nextAt);
            CREATE INDEX IF NOT EXISTS checkin_mail_history ON checkin_mail_outbox (createdAt DESC);
        `)
    }
    config() {
        return this.db.prepare('SELECT * FROM checkin_mail_settings WHERE id = 1').get() || defaults
    }
    get enabledGeneration() {
        const config = this.config()
        return config.enabled ? config.generation : null
    }
    status() {
        const config = this.config()
        const { id, secret, enabled, generation, ...fields } = config
        return {
            config: { ...fields, enabled: !!enabled, hasPassword: !!secret },
            configured: this.complete(config),
            recent: this.db.prepare(`SELECT id, kind, site, occurredAt, status, tries, updatedAt, lastError
                FROM checkin_mail_outbox ORDER BY createdAt DESC, rowid DESC LIMIT 30`).all()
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
        if (key.length !== 32) throw new Error('Invalid SMTP key')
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
            throw Object.assign(new Error('SMTP secret unavailable'), { code: 'SMTP_SECRET' })
        }
    }
    complete(config) {
        return !!(config.host && config.username && senderAddress(config) && config.toAddress && config.secret)
    }
    save(input) {
        if (!input || typeof input.enabled !== 'boolean') throw error('请选择通知开关。')
        const stringField = (name, max, redact = false) => {
            const value = input[name]
            if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw error('SMTP 配置字段不合法。')
            return redact ? value : value.trim()
        }
        const host = stringField('host', 253).toLowerCase()
        const { port, mode } = input
        const username = stringField('username', 254), password = stringField('password', 1024, true)
        const fromAddress = stringField('fromAddress', 254), toAddress = stringField('toAddress', 254)
        if (host && !isSmtpHostname(host)) throw error('请输入 SMTP 服务器的公网域名，不要填写 URL 或 IP 地址。')
        if (!SMTP_PORTS.includes(port)) throw error('SMTP 端口仅支持 25、465、587 和 2525。')
        if (!['tls', 'starttls'].includes(mode)) throw error('请选择 SSL/TLS 或 STARTTLS。')
        if ([fromAddress, toAddress].some((value) => value && !emailPattern.test(value))) throw error('请填写单个有效发件或收件邮箱地址。')

        transaction(this.db, () => {
            const previous = this.config()
            const sameLogin = host === previous.host && username === previous.username
            const keepSecret = sameLogin ? previous.secret : ''
            if (password && (!host || !username)) throw error('保存授权码前请填写服务器和登录账号。')
            const config = { enabled: Number(input.enabled), host, port, mode, username, fromAddress, toAddress, secret: password || keepSecret }
            if (config.enabled && username && !senderAddress(config)) throw error('SMTP 登录账号不是邮箱地址，请填写指定发件地址。')
            if (config.enabled && !this.complete(config)) throw error('请填写完整 SMTP 配置后再启用。更换服务器或登录账号时需重新输入授权码。')
            if (password) config.secret = this.encrypt(password)
            if (Object.keys(config).every((key) => config[key] === previous[key])) return
            this.db.prepare(`INSERT OR REPLACE INTO checkin_mail_settings
                (id, enabled, generation, host, port, mode, username, fromAddress, toAddress, secret)
                VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(config.enabled, previous.generation + 1, host, port, mode, username, fromAddress, toAddress, config.secret)
            // Never redirect already queued mail to credentials or addresses from a later config.
            this.db.prepare("UPDATE checkin_mail_outbox SET status = 'cancelled', updatedAt = ?, lastError = '邮件配置已更改' WHERE status = 'pending'").run(this.clock())
        })
        return this.status()
    }
    insert(job) {
        const now = this.clock()
        this.db.prepare(`INSERT OR IGNORE INTO checkin_mail_outbox
            (id, generation, kind, site, occurredAt, source, attemptNumber, reason, retryAt, status, createdAt, updatedAt, nextAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(job.id, job.generation, job.kind, job.site, job.occurredAt, job.source, job.attemptNumber, job.reason, job.retryAt, now, now, now)
    }
    enqueue(site, record) {
        const notice = record.mailNotice
        if (!notice || !record.attemptId || record.phase !== 'finished' || !['failed', 'unconfirmed'].includes(record.status)) return
        transaction(this.db, () => {
            if (this.enabledGeneration !== notice.generation) return
            this.insert({
                id: record.attemptId, generation: notice.generation,
                kind: record.status === 'unconfirmed' ? 'unconfirmed' : notice.retryAt ? 'retry' : 'final',
                site: site.name, occurredAt: record.finishedAt, source: record.source, attemptNumber: notice.attemptNumber,
                reason: reasonFor(record.code), retryAt: record.status === 'unconfirmed' ? null : notice.retryAt
            })
        })
    }
    queueTest() {
        return transaction(this.db, () => {
            const config = this.config()
            if (!this.complete(config)) throw error('请先保存完整 SMTP 配置。')
            const now = this.clock()
            if (this.db.prepare("SELECT 1 FROM checkin_mail_outbox WHERE kind = 'test' AND (createdAt > ? OR status IN ('pending', 'sending')) LIMIT 1").get(now - 30000)) {
                throw error('已有测试邮件正在发送，或测试过于频繁。', 429)
            }
            const id = randomUUID()
            this.insert({ id, generation: config.generation, kind: 'test', site: '', occurredAt: new Date(now).toISOString(), source: '', attemptNumber: 0, reason: '', retryAt: null })
            return { id }
        })
    }
    claim() {
        return transaction(this.db, () => {
            const now = this.clock()
            const config = this.config()
            this.db.prepare(`UPDATE checkin_mail_outbox SET status = 'cancelled', updatedAt = ?, lastError = '邮件配置已更改'
                WHERE (status = 'pending' OR (status = 'sending' AND nextAt <= ?)) AND generation <> ?`).run(now, now, config.generation)
            this.db.prepare(`UPDATE checkin_mail_outbox SET status = 'failed', updatedAt = ?, lastError = '发送中断，未确认 SMTP 接收'
                WHERE status = 'sending' AND nextAt <= ? AND (kind = 'test' OR tries >= ?)`).run(now, now, retryDelays.length + 1)
            if (this.nextPrune <= now) {
                this.db.prepare("DELETE FROM checkin_mail_outbox WHERE status IN ('accepted', 'failed', 'cancelled') AND updatedAt < ?").run(now - 30 * dayMs)
                this.nextPrune = now + dayMs
            }
            const job = this.db.prepare(`UPDATE checkin_mail_outbox SET status = 'sending', tries = tries + 1, updatedAt = ?, nextAt = ?
                WHERE id = (SELECT id FROM checkin_mail_outbox WHERE status IN ('pending', 'sending') AND nextAt <= ? AND generation = ?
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
                await this.send({ ...config, fromAddress: senderAddress(config), secret: undefined, password: this.decrypt(config.secret) }, {
                    ...composeMail(job), messageId: `<checkin-${job.id}@${config.host}>`
                })
            } catch (err) {
                const failure = smtpError(err)
                lastError = failure.message
                if (job.kind === 'test' || failure.permanent || job.tries > retryDelays.length) status = 'failed'
                else if (this.config().generation !== job.generation) status = 'cancelled'
                else {
                    status = 'pending'
                    delay = retryDelays[job.tries - 1]
                }
            }
            const now = this.clock()
            this.db.prepare(`UPDATE checkin_mail_outbox SET status = ?, updatedAt = ?, nextAt = ?, lastError = ?
                WHERE id = ? AND status = 'sending' AND tries = ?`).run(status, now, now + delay, lastError, job.id, job.tries)
        } finally {
            this.busy = false
        }
    }
    start() {
        if (this.timer) return
        const poll = () => this.processOne().catch(() => console.error('[CHECKIN MAIL] 无法处理邮件队列'))
        void poll()
        this.timer = setInterval(poll, 5000)
        this.timer.unref()
    }
    stop() {
        clearInterval(this.timer)
        this.timer = null
    }
}

export function registerCheckinMailRoutes(router, mail) {
    const route = '/api/checkin/mail'
    router.get(route, (ctx) => { ctx.body = mail.status() })
    router.post(route, (ctx) => { ctx.body = mail.save(ctx.request.body) })
    router.post(route + '/test', (ctx) => {
        ctx.body = mail.queueTest()
        ctx.status = 202
    })
}
