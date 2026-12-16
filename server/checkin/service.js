import process from 'node:process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { LaowangClient, CheckinError, parseCookieHeader, SITE } from './laowang.js'
import { noticeKind } from './notifications.js'
import { autoRetryCount, defaultRetryPolicy, normalizeRetryPolicy, planRetry } from './retry.js'

const TIME_ZONE = 'Asia/Shanghai'
const DEFAULT_DATA_DIR = fileURLToPath(new URL('../data/checkin/', import.meta.url))
export function shanghaiDate(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}
function scheduledAt(date, time) {
    return new Date(date + 'T' + time + ':00+08:00')
}
function tomorrow(date) {
    return shanghaiDate(new Date(scheduledAt(date, '00:00').getTime() + 86400000))
}
const isTime = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
const toMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
function dailyDue(config, date) {
    if (config.scheduleMode !== 'random') return scheduledAt(date, config.time)
    const start = toMinutes(config.randomStart)
    const end = toMinutes(config.randomEnd)
    // Keep the draw for each date stable across restarts and Cookie updates.
    const draw = createHash('sha256').update(`${config.scheduleSeed}|${date}`).digest().readUInt32BE()
    return new Date(scheduledAt(date, '00:00').getTime() + (start + (draw % (end - start + 1))) * 60000)
}
export function nextRun(config, now, alreadyClaimed) {
    const date = shanghaiDate(now),
        due = dailyDue(config, date)
    return (alreadyClaimed || new Date(config.activatedAt || now) > due ? dailyDue(config, tomorrow(date)) : due).toISOString()
}
export function recordName(account, date) {
    return (
        createHash('sha256')
            .update(SITE + '|' + account)
            .digest('hex')
            .slice(0, 20) +
        '-' +
        date +
        '.json'
    )
}
const defaults = { enabled: false, time: '08:00', scheduleMode: 'fixed', randomStart: '08:00', randomEnd: '10:00', scheduleSeed: '', timeZone: TIME_ZONE, account: '', authMode: 'cookie', cookie: '', password: '', allowInsecureLogin: false, fingerprint: '', proxy: '', activatedAt: null, credentialsUpdatedAt: null }
const DEFAULT_EXECUTION_TIMEOUT_MS = 180000
function withDeadline(task, timeoutMs, abort) {
    let timer
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new CheckinError('EXECUTION_TIMEOUT', '签到任务执行超时，已中止'))
            abort()
        }, timeoutMs)
        timer.unref?.()
    })
    return Promise.race([task, timeout]).finally(() => clearTimeout(timer))
}
function retryLock(file, record) {
    // Claim the failed attempt, not the new Cookie, so different credential saves cannot race.
    const attempt = createHash('sha256').update(record.attemptId || `${record.startedAt}|${record.finishedAt}`).digest('hex')
    return `${file}.retry-${attempt}.lock`
}
function drawRetryLock(file, record, config) {
    if (record?.status !== 'failed' || record.phase !== 'finished' || record.code !== 'SESSION_EXPIRED' ||
        record.checkinPosts !== 0 || record.submissionTrace ||
        !(Date.parse(config.credentialsUpdatedAt) > Date.parse(record.finishedAt))) return null
    return retryLock(file, record)
}
async function lockExists(file) {
    try {
        await fs.stat(file)
        return true
    } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
    }
}
async function atomicWrite(file, value) {
    const temp = file + '.' + randomUUID() + '.tmp'
    const handle = await fs.open(temp, 'wx', 0o600)
    try {
        await handle.writeFile(JSON.stringify(value, null, 2) + '\n')
        await handle.sync()
    } finally {
        await handle.close()
    }
    await fs.rename(temp, file)
}

export class CheckinService {
    constructor({ dataDir = process.env.CHECKIN_DATA_DIR || DEFAULT_DATA_DIR, clientFactory = (config) => new LaowangClient(config), clock = () => new Date(), mail, notifications = mail ? [mail] : [], historyStore, site = { id: 'laowang', name: '老王论坛', url: SITE, requiresFingerprint: true, parseCookie: parseCookieHeader } } = {}) {
        this.site = site
        this.notifications = notifications
        this.historyStore = historyStore
        this.dataDir = site.id === 'laowang' ? dataDir : path.join(dataDir, site.id)
        this.runsDir = path.join(this.dataDir, 'runs')
        this.drawsDir = site.supportsLottery ? path.join(this.dataDir, 'draws') : null
        this.configFile = path.join(this.dataDir, 'config.json')
        this.clientFactory = clientFactory
        this.clock = clock
        this.config = { ...defaults, retryPolicy: defaultRetryPolicy(site.id) }
        if (site.passwordOnly) {
            this.config.authMode = 'password'
            delete this.config.cookie
        }
        if (site.credentialFormat) this.config.credentialFormat = site.credentialFormat
        this.passwordSession = undefined
        this.running = false
        this.timer = null
        this.writeQueue = Promise.resolve()
        this.startedAt = clock().toISOString()
    }
    async init() {
        await fs.mkdir(this.runsDir, { recursive: true, mode: 0o700 })
        if (this.drawsDir) await fs.mkdir(this.drawsDir, { recursive: true, mode: 0o700 })
        try {
            const saved = JSON.parse(await fs.readFile(this.configFile, 'utf8'))
            const obsoleteQdKeys = ['qdFallbackEnabled', 'qdUrl', 'qdTaskId', 'qdEmail', 'qdPassword']
            const purgeQdFallback = this.site.id === 'xsijishe' && obsoleteQdKeys.some((key) => Object.hasOwn(saved, key))
            const resetCredential = !!this.site.credentialFormat && saved.credentialFormat !== this.site.credentialFormat
            if (purgeQdFallback) {
                for (const key of obsoleteQdKeys) delete saved[key]
            }
            if (resetCredential) {
                delete saved.password
                saved.credentialFormat = this.site.credentialFormat
                saved.enabled = false
                saved.activatedAt = null
                saved.credentialsUpdatedAt = null
            }
            if (saved.retryPolicy !== undefined) saved.retryPolicy = normalizeRetryPolicy(saved.retryPolicy)
            this.config = { ...this.config, ...saved }
            if (this.site.passwordOnly) delete this.config.cookie
            if (purgeQdFallback || resetCredential) await atomicWrite(this.configFile, this.config)
        } catch (error) {
            if (error.code !== 'ENOENT') throw error
        }
        if (this.historyStore) {
            await this.historyStore.importFiles(this.site.id, 'sign', this.runsDir)
            if (this.drawsDir) await this.historyStore.importFiles(this.site.id, 'draw', this.drawsDir)
            this.historyStore.recoverInterrupted(this.site.id)
        }
        await this.recoverNotifications()
        return this
    }
    persistConfig() {
        this.writeQueue = this.writeQueue.catch(() => {}).then(() => atomicWrite(this.configFile, this.config))
        return this.writeQueue
    }
    credentialsReady(config = this.config) {
        if (this.site.supportsPassword && config.authMode === 'password') {
            return !!config.account && !!config.password && (this.site.requiresInsecureLogin === false || config.allowInsecureLogin === true)
        }
        if (this.site.passwordOnly) return false
        return !!config.cookie && (!this.site.requiresFingerprint || !!config.fingerprint)
    }
    executionTimeoutMs() {
        const value = Number(this.site.executionTimeoutMs)
        return Number.isSafeInteger(value) && value >= 10 && value <= 600000 ? value : DEFAULT_EXECUTION_TIMEOUT_MS
    }
    async saveConfig(input) {
        if (!input || typeof input !== 'object' || typeof input.enabled !== 'boolean' || !isTime(input.time)) throw new CheckinError('CONFIG_INVALID', '请选择每天执行时间，并设置自动签到开关')
        const { scheduleMode = this.config.scheduleMode, randomStart = this.config.randomStart, randomEnd = this.config.randomEnd } = input
        if (!['fixed', 'random'].includes(scheduleMode)) throw new CheckinError('CONFIG_INVALID', '请选择固定时间或每日随机')
        if (!isTime(randomStart) || !isTime(randomEnd) || randomStart >= randomEnd) throw new CheckinError('CONFIG_INVALID', '随机时间段的结束时间必须晚于开始时间（不跨天）')
        const retryPolicy = input.retryPolicy === undefined ? this.config.retryPolicy : normalizeRetryPolicy(input.retryPolicy)
        const account = String(input.account || '').trim()
        if (!account || account.length > 64 || /[\r\n<>]/.test(account)) throw new CheckinError('CONFIG_INVALID', '请填写有效的站点用户名')
        const proxy = String(input.proxy || '').trim()
        if (proxy) {
            let url
            try {
                url = new URL(proxy)
            } catch {
                throw new CheckinError('CONFIG_INVALID', '代理地址格式不正确')
            }
            if (!['http:', 'https:'].includes(url.protocol) || url.hash || url.search) throw new CheckinError('CONFIG_INVALID', '代理需使用 http:// 或 https:// 地址')
        }
        const credentialName = this.site.credentialName || '密码'
        const passwordModeName = this.site.credentialName ? `账号和${credentialName}认证` : '账号密码登录'
        const authMode = this.site.passwordOnly ? 'password' : this.site.supportsPassword ? String(input.authMode || this.config.authMode || 'cookie') : 'cookie'
        if (this.site.passwordOnly && input.authMode !== undefined && input.authMode !== 'password') throw new CheckinError('CONFIG_INVALID', `${this.site.name}仅支持${passwordModeName}`)
        if (!['cookie', 'password'].includes(authMode)) throw new CheckinError('CONFIG_INVALID', '请选择 Cookie 或账号密码登录')
        let cookie = this.config.cookie,
            password = this.config.password,
            fingerprint = this.config.fingerprint
        const newCookie = authMode === 'cookie' && typeof input.cookie === 'string' && input.cookie.trim()
        const newPassword = this.site.supportsPassword && typeof input.password === 'string' && input.password
        if (newCookie) cookie = [...this.site.parseCookie(newCookie)].map(([key, value]) => key + '=' + value).join('; ')
        if (this.site.id === 'kuku' && cookie && !newCookie && account !== this.config.account) {
            throw new CheckinError('CONFIG_INVALID', '切换库库 AI 账号时请重新导入 HAR 或填写 Cookie')
        }
        if (newPassword) {
            if (this.site.parsePassword) password = this.site.parsePassword(input.password)
            else {
                if (input.password.length > 256 || /[\r\n]/.test(input.password)) throw new CheckinError('CONFIG_INVALID', `${this.site.name}${credentialName}格式不正确`)
                password = input.password
            }
        }
        if (authMode === 'password' && account !== this.config.account && !newPassword) throw new CheckinError('CONFIG_INVALID', `切换账号时请重新填写${credentialName}`)
        if (input.fingerprint !== undefined) {
            if (!/^[a-f0-9]{32}$/i.test(input.fingerprint)) throw new CheckinError('CONFIG_INVALID', '浏览器标识格式不正确')
            fingerprint = input.fingerprint
        }
        const requiresInsecureLogin = this.site.supportsPassword && this.site.requiresInsecureLogin !== false
        const allowInsecureLogin = requiresInsecureLogin && authMode === 'password' ? input.allowInsecureLogin === true : false
        const credentialsReady = authMode === 'password' ? !!password && (!requiresInsecureLogin || allowInsecureLogin) : !!cookie && (!this.site.requiresFingerprint || !!fingerprint)
        if (input.enabled && !credentialsReady) throw new CheckinError('CONFIG_INVALID', authMode === 'password' ? `请填写${this.site.name}${credentialName}${requiresInsecureLogin ? '并确认 HTTP 登录风险' : ''}` : '请先保存完整的登录信息')
        const now = this.clock().toISOString()
        const scheduleChanged = scheduleMode !== this.config.scheduleMode || (scheduleMode === 'fixed' ? input.time !== this.config.time : randomStart !== this.config.randomStart || randomEnd !== this.config.randomEnd)
        const newActivation = input.enabled && (!this.config.enabled || scheduleChanged || account !== this.config.account)
        const scheduleSeed = this.config.scheduleSeed || (scheduleMode === 'random' ? randomUUID() : '')
        const credentialsChanged = !!newCookie || !!newPassword || authMode !== this.config.authMode || account !== this.config.account || allowInsecureLogin !== this.config.allowInsecureLogin
        this.config = { ...this.config, enabled: input.enabled, time: input.time, scheduleMode, randomStart, randomEnd, scheduleSeed, retryPolicy, account, proxy, authMode, cookie, password, allowInsecureLogin, fingerprint, timeZone: TIME_ZONE, activatedAt: newActivation ? now : this.config.activatedAt, credentialsUpdatedAt: credentialsChanged ? now : this.config.credentialsUpdatedAt, updatedAt: now }
        if (this.site.passwordOnly) {
            delete this.config.cookie
            this.passwordSession = undefined
        }
        if (this.drawsDir && typeof input.lotteryEnabled === 'boolean') {
            this.config.lotteryEnabled = input.lotteryEnabled
            if (input.lotteryEnabled && !this.config.lotteryActivatedAt) this.config.lotteryActivatedAt = now
            if (!input.lotteryEnabled) this.config.lotteryActivatedAt = null
        }
        if (this.drawsDir && this.config.lotteryEnabled && (!this.config.enabled || !this.credentialsReady(this.config))) {
            this.config.lotteryEnabled = false
            this.config.lotteryActivatedAt = null
        }
        await this.persistConfig()
        return this.state()
    }
    async readRecord(account, date, dir = this.runsDir) {
        const file = path.join(dir, recordName(account, date))
        try {
            return JSON.parse(await fs.readFile(file, 'utf8'))
        } catch (error) {
            if (error.code !== 'ENOENT') throw error
            try {
                const stat = await fs.stat(file + '.lock')
                return { date, account, status: 'running', phase: 'reserved', source: 'scheduled', startedAt: stat.birthtime.toISOString(), checkinPosts: 0, message: '已有执行锁，等待结果确认' }
            } catch (lockError) {
                if (lockError.code === 'ENOENT') return null
                throw lockError
            }
        }
    }
    async history(dir = this.runsDir) {
        if (this.historyStore) return this.historyStore.list(this.site.id, this.config.account, dir === this.runsDir ? 'sign' : 'draw', 1, 5).records
        const records = await Promise.all((await fs.readdir(dir)).filter((name) => name.endsWith('.json')).map(async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))))
        return records
            .filter((record) => record.account === this.config.account)
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, 30)
    }
    historyPage({ kind = 'sign', page = '1', size = '10' } = {}) {
        if (!['sign', 'draw'].includes(kind) || (kind === 'draw' && !this.drawsDir) ||
            !/^\d{1,5}$/.test(page) || Number(page) < 1 || !/^\d{1,2}$/.test(size) || Number(size) < 1 || Number(size) > 50) {
            throw new CheckinError('CONFIG_INVALID', '执行记录查询条件无效')
        }
        return this.historyStore.list(this.site.id, this.config.account, kind, Number(page), Number(size))
    }
    saveHistory(record, draw) {
        try {
            this.historyStore?.save(this.site.id, draw ? 'draw' : 'sign', record)
        } catch {
            // The daily snapshot remains authoritative for scheduling and submission locks.
            console.error('[CHECKIN] 无法保存 SQLite 执行历史')
        }
    }
    async drawClaimed(config, date) {
        const record = await this.readRecord(config.account, date, this.drawsDir)
        if (!record) return false
        const lock = drawRetryLock(path.join(this.drawsDir, recordName(config.account, date)), record, config)
        return !lock || await lockExists(lock)
    }
    signRetry(config, date, record) {
        const failedBeforeSubmit = record?.status === 'failed' && record.phase === 'finished' &&
            record.checkinPosts === 0 && !record.submissionTrace
        const staleBeforeSubmit = record?.status === 'running' && record.phase === 'reserved' &&
            record.checkinPosts === 0 && !record.submissionTrace &&
            this.clock().getTime() - Date.parse(record.startedAt) >= this.executionTimeoutMs()
        const legacyVrwanbaRejection = this.site.id === 'vrwanba' && record?.status === 'success' && record.phase === 'finished' &&
            record.checkinPosts === 1 && record.submissionTrace?.request?.method === 'POST' &&
            record.submissionTrace.request.url === 'https://www.vrwanba.com/wp-admin/admin-ajax.php' &&
            Array.isArray(record.submissionTrace.request.fields) && record.submissionTrace.request.fields.length === 1 &&
            record.submissionTrace.request.fields[0] === 'action' && record.submissionTrace.response?.status === 200 &&
            /环境异常，请刷新页面后稍候再试/.test(record.submissionTrace.response.body?.text || '')
        if (!failedBeforeSubmit && !staleBeforeSubmit && !legacyVrwanbaRejection) return null
        const file = path.join(this.runsDir, recordName(config.account, date))
        const lock = retryLock(file, record)
        if (!failedBeforeSubmit) return { lock, reason: 'manual' }
        const plan = planRetry(config.retryPolicy, record)
        if (plan.due && shanghaiDate(plan.due) !== date) return { lock, reason: 'midnight' }
        return { lock, ...plan }
    }
    async scheduleState(config, now) {
        const date = shanghaiDate(now)
        const today = await this.readRecord(config.account, date)
        const retry = this.signRetry(config, date, today)
        const retryAvailable = !!retry && !(await lockExists(retry.lock))
        const canSchedule = config.enabled && this.credentialsReady(config)
        const drawPending = this.drawsDir && config.lotteryEnabled && new Date(config.lotteryActivatedAt) <= dailyDue(config, date) &&
            !(await this.readRecord(config.account, date, this.drawsDir))
        const regularAt = canSchedule ? nextRun(config, now, !!today && !drawPending) : null
        const retryAt = canSchedule && retryAvailable ? retry.due?.toISOString() : null
        const nextIsRetry = !!retryAt && retryAt <= regularAt
        return {
            running: this.running,
            nextRunAt: nextIsRetry ? retryAt : regularAt,
            todayClaimed: !!today && !retryAvailable,
            retryAvailable,
            nextIsRetry,
            retryCount: autoRetryCount(today),
            retryReason: canSchedule && retryAvailable ? retry.reason ?? null : null
        }
    }
    async state() {
        const config = this.config
        const { enabled, time, scheduleMode, randomStart, randomEnd, account, authMode, cookie, password, allowInsecureLogin, fingerprint, credentialsUpdatedAt, proxy } = config
        const now = this.clock()
        const runtime = await this.scheduleState(config, now)
        return {
            config: { enabled, time, scheduleMode, randomStart, randomEnd, retryPolicy: config.retryPolicy, timeZone: TIME_ZONE, account, site: this.site.url, authMode, hasCookie: !!cookie, hasPassword: !!password, allowInsecureLogin, hasFingerprint: !!fingerprint, credentialsReady: this.credentialsReady(config), credentialsUpdatedAt, proxy,
                capabilities: { supportsPassword: this.site.supportsPassword === true, passwordOnly: this.site.passwordOnly === true, requiresInsecureLogin: this.site.supportsPassword === true && this.site.requiresInsecureLogin !== false, requiresFingerprint: this.site.requiresFingerprint === true, supportsLottery: this.site.supportsLottery === true } },
            runtime: { ...runtime, schedulerActive: !!this.timer, serverTime: now.toISOString(), serverStartedAt: this.startedAt },
            records: await this.history(),
            ...(this.drawsDir ? {
                lottery: {
                    enabled: config.lotteryEnabled === true,
                    todayClaimed: await this.drawClaimed(config, shanghaiDate(now)),
                    records: await this.history(this.drawsDir)
                }
            } : {})
        }
    }
    async saveRetryPolicy(input) {
        const retryPolicy = normalizeRetryPolicy(input)
        const previous = this.config.retryPolicy
        this.config.retryPolicy = retryPolicy
        try {
            await this.persistConfig()
        } catch (error) {
            if (this.config.retryPolicy === retryPolicy) this.config.retryPolicy = previous
            throw error
        }
        return { retryPolicy }
    }
    async siteSummary() {
        const config = this.config
        const { running, nextRunAt, nextIsRetry } = await this.scheduleState(config, this.clock())
        return { id: this.site.id, name: this.site.name, site: this.site.url, enabled: config.enabled, scheduleMode: config.scheduleMode, running, nextRunAt, nextIsRetry, retryPolicy: config.retryPolicy }
    }
    async saveSession(client, config) {
        if (this.site.passwordOnly) {
            // Cache only sessions issued through the password flow, never in config.json.
            if (this.config === config) this.passwordSession = client.sessionId
            return
        }
        const cookie = client.cookieHeader()
        if (cookie && this.config.credentialsUpdatedAt === config.credentialsUpdatedAt) {
            this.config.cookie = cookie
            await this.persistConfig()
        }
    }
    async inspect() {
        if (this.running) throw new CheckinError('BUSY', '正在签到，请稍后检查登录态')
        const config = this.config
        if (this.site.passwordOnly && !this.credentialsReady(config)) {
            const credentialName = this.site.credentialName || '密码'
            const credentialConfigName = this.site.credentialName ? `账号和${credentialName}` : '账号密码'
            throw new CheckinError('CONFIG_INVALID', `请先保存完整的${credentialConfigName}配置`)
        }
        const controller = new AbortController()
        const client = this.clientFactory({ ...config, signal: controller.signal }, this.passwordSession)
        try {
            const result = await withDeadline(Promise.resolve().then(() => client.inspect()), this.executionTimeoutMs(), () => controller.abort())
            await this.saveSession(client, config)
            return { account: result.account, signed: result.signed, counters: result.counters, checkedAt: this.clock().toISOString() }
        } finally {
            controller.abort()
            client.close()
        }
    }
    enqueueNotifications(record) {
        for (const channel of this.notifications) {
            if (!record?.[channel.marker ?? 'mailNotice']) continue
            try {
                channel.enqueue(this.site, record)
            } catch {
                console.error(`[CHECKIN] 无法将签到结果加入${channel.label}队列`)
            }
        }
    }
    activeChannels() {
        const active = []
        for (const channel of this.notifications) {
            try {
                const { generation, kinds } = channel.policy ?? { generation: channel.enabledGeneration, kinds: ['final', 'retry', 'unconfirmed'] }
                if (generation !== null) active.push({ marker: channel.marker ?? 'mailNotice', generation, kinds })
            } catch {
                console.error(`[CHECKIN] 无法读取${channel.label}配置`)
            }
        }
        return active
    }
    async recoverNotifications() {
        if (!this.activeChannels().length) return
        try {
            const cutoff = shanghaiDate(new Date(this.clock().getTime() - 7 * 86400000))
            const files = await fs.readdir(this.runsDir)
            for (const name of files) {
                if (!/^[a-f0-9]{20}-\d{4}-\d{2}-\d{2}\.json$/.test(name) || name.slice(21, -5) < cutoff) continue
                try {
                    this.enqueueNotifications(JSON.parse(await fs.readFile(path.join(this.runsDir, name), 'utf8')))
                } catch {
                    console.error('[CHECKIN] 无法读取待恢复的签到结果')
                }
            }
        } catch {
            console.error('[CHECKIN] 无法恢复签到通知')
        }
    }
    async finishRecord(file, record, draw) {
        if (!draw && ['failed', 'unconfirmed', 'success'].includes(record.status)) {
            try {
                const active = this.activeChannels()
                if (active.length) {
                    const config = this.config
                    const retry = record.status === 'failed' && config.account === record.account && config.enabled &&
                        this.credentialsReady(config) && shanghaiDate(this.clock()) === record.date && this.signRetry(config, record.date, record)
                    const retryAt = retry?.due && !(await lockExists(retry.lock)) ? retry.due.toISOString() : null
                    // Persist replay markers only for channels subscribed at the time of the attempt.
                    const kind = noticeKind(record, retryAt)
                    for (const { marker, generation, kinds } of active) {
                        if (kinds.includes(kind)) record[marker] = { generation, retryAt, attemptNumber: record.attemptNumber }
                    }
                }
            } catch {
                console.error('[CHECKIN] 无法准备签到通知')
            }
        }
        await atomicWrite(file, record)
        this.saveHistory(record, draw)
        if (!draw) this.enqueueNotifications(record)
    }
    async run(source = 'manual', draw = false) {
        const dir = draw ? this.drawsDir : this.runsDir
        if (!dir) throw new CheckinError('CONFIG_INVALID', '此站点不支持免费抽奖')
        const action = draw ? '免费抽奖' : '签到'
        if (this.running) throw new CheckinError('BUSY', '已有签到任务正在执行')
        const config = this.config,
            date = shanghaiDate(this.clock())
        if (!this.credentialsReady(config)) throw new CheckinError('CONFIG_INVALID', '请先保存完整的登录信息')
        this.running = true
        const file = path.join(dir, recordName(config.account, date))
        let record, client, controller
        try {
            const previous = !draw || source === 'manual'
                ? await this.readRecord(config.account, date, dir) : null
            const signRetry = !draw && this.signRetry(config, date, previous)
            const mayRetrySign = signRetry && (source === 'manual' || (config.enabled && signRetry.due && this.clock() >= signRetry.due))
            const retry = draw ? drawRetryLock(file, previous, config) : mayRetrySign ? signRetry.lock : null
            if (previous && !retry) return { duplicate: true, record: previous, message: `今日已有执行记录，已阻止重复${action}` }
            const lockFile = retry || file + '.lock'
            let lock
            try {
                lock = await fs.open(lockFile, 'wx', 0o600)
            } catch (error) {
                if (error.code === 'EEXIST') return { duplicate: true, record: await this.readRecord(config.account, date, dir), message: `今日已有执行记录，已阻止重复${action}` }
                throw error
            }
            record = { date, account: config.account, source, network: config.proxy ? 'proxy' : 'direct', status: 'running', phase: 'reserved', startedAt: this.clock().toISOString(), checkinPosts: 0, message: `正在检查登录态和${action}状态` }
            record.attemptId = randomUUID()
            record.attemptNumber = retry ? (previous.attemptNumber ?? (previous.retryCount ?? 0) + 1) + 1 : 1
            if (!draw) {
                this.enqueueNotifications(previous)
                record.retryCount = autoRetryCount(previous) + (mayRetrySign && source === 'scheduled' ? 1 : 0)
                record.firstAttemptAt = previous?.firstAttemptAt || previous?.startedAt || record.startedAt
            }
            try {
                await lock.writeFile(JSON.stringify({ date, account: config.account, startedAt: record.startedAt }))
                await lock.sync()
            } finally {
                await lock.close()
            }
            await atomicWrite(file, record)
            this.saveHistory(record, draw)
            controller = new AbortController()
            client = this.clientFactory({ ...config, signal: controller.signal }, this.config === config ? this.passwordSession : undefined)
            let result
            try {
                const task = (draw ? client.draw : client.execute).call(client, {
                    beforePost: async () => {
                        if (controller.signal.aborted) throw new CheckinError('EXECUTION_TIMEOUT', '签到任务执行超时，已中止')
                        if (shanghaiDate(this.clock()) !== date) throw new CheckinError('DATE_CHANGED', '日期已变化，已停止提交')
                        // Persist before the only final POST so restarts cannot send it twice.
                        record.phase = 'post_reserved'
                        record.checkinPosts = 1
                        record.message = '已保留本次提交，正在确认结果'
                        if (client.diagnostics?.length) record.diagnostics = [...client.diagnostics]
                        await atomicWrite(file, record)
                        this.saveHistory(record, draw)
                        if (controller.signal.aborted) throw new CheckinError('EXECUTION_TIMEOUT', '签到任务执行超时，已中止')
                    }
                })
                result = await withDeadline(task, this.executionTimeoutMs(), () => controller.abort())
            } finally {
                if (client.submissionTrace) record.submissionTrace = client.submissionTrace
                if (client.diagnostics?.length) record.diagnostics = client.diagnostics
            }
            Object.assign(record, result, { phase: 'finished', finishedAt: this.clock().toISOString() })
            await this.finishRecord(file, record, draw)
            await this.saveSession(client, config).catch(() => console.error('[CHECKIN] 无法保存站点会话'))
            return { duplicate: false, record }
        } catch (error) {
            if (!record) throw error
            record.status = record.checkinPosts ? 'unconfirmed' : 'failed'
            record.phase = 'finished'
            record.finishedAt = this.clock().toISOString()
            record.code = error instanceof CheckinError ? error.code : 'INTERNAL'
            if (error instanceof CheckinError && Number.isInteger(error.httpStatus)) record.httpStatus = error.httpStatus
            record.message = error instanceof CheckinError ? error.message : draw && record.checkinPosts ? '抽奖已尝试提交，但未确认结果，请到 FNAT 核对开奖记录' : `${action}服务异常，请查看服务日志`
            await this.finishRecord(file, record, draw)
            return { duplicate: false, record }
        } finally {
            controller?.abort()
            client?.close()
            this.running = false
        }
    }
    async tick() {
        const config = this.config
        if (this.running || !config.enabled || !this.credentialsReady(config)) return
        const now = this.clock(),
            date = shanghaiDate(now),
            due = dailyDue(config, date)
        const scheduledToday = now >= due && new Date(config.activatedAt || now) <= due
        if (!scheduledToday && !config.retryPolicy.enabled) return
        const signed = await this.readRecord(config.account, date)
        const retry = this.signRetry(config, date, signed)
        const retryDue = retry?.due && now >= retry.due && !(await lockExists(retry.lock))
        if (this.running || this.config !== config || shanghaiDate(this.clock()) !== date) return
        if ((!signed && scheduledToday) || retryDue) {
            const result = await this.run('scheduled')
            console.log('[CHECKIN]', date, result.record?.status, result.record?.message)
        }
        if (scheduledToday && this.drawsDir && config.lotteryEnabled && new Date(config.lotteryActivatedAt || now) <= due &&
            !(await this.readRecord(config.account, date, this.drawsDir)) &&
            !this.running && this.config === config && shanghaiDate(this.clock()) === date) {
            const result = await this.run('scheduled', true)
            console.log('[CHECKIN LOTTERY]', date, result.record?.status)
        }
    }
    start() {
        if (this.timer) return
        this.tick().catch((error) => console.error('[CHECKIN] scheduler:', error.code || error.name))
        this.timer = setInterval(() => this.tick().catch((error) => console.error('[CHECKIN] scheduler:', error.code || error.name)), 10000)
    }
}

export function registerCheckinRoutes(router, service, otherSites = []) {
    const wrap = (handler) => async (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        const origin = ctx.get('Origin')
        if (ctx.method !== 'GET' && origin) {
            let host
            try {
                host = new URL(origin).hostname
            } catch {
                ctx.throw(403)
            }
            if (host !== ctx.hostname) {
                ctx.status = 403
                ctx.body = { error: '请从当前服务页面操作' }
                return
            }
        }
        try {
            ctx.body = await handler(ctx)
        } catch (error) {
            ctx.status = error.code === 'BUSY' ? 409 : error instanceof CheckinError ? 400 : 500
            ctx.body = { error: error instanceof CheckinError ? error.message : '签到配置读取或保存失败', code: error.code || 'INTERNAL', ...(ctx.path.endsWith('/inspect') && error instanceof CheckinError && error.inspectionDiagnostic ? { diagnostic: { ...error.inspectionDiagnostic, checkedAt: new Date().toISOString() } } : {}) }
        }
    }
    router.get(
        '/api/checkin/sites',
        wrap(() => Promise.all([service, ...otherSites].map((item) => item.siteSummary())))
    )
    for (const item of [service, ...otherSites]) {
        const base = item === service ? '/api/checkin' : '/api/checkin/' + item.site.id
        router.get(base, wrap(() => item.state()))
        if (item.historyStore) router.get(base + '/history', wrap((ctx) => item.historyPage(ctx.query)))
        router.put(base + '/config', wrap((ctx) => item.saveConfig(ctx.request.body)))
        router.put(base + '/retry', wrap((ctx) => item.saveRetryPolicy(ctx.request.body)))
        router.post(base + '/inspect', wrap(() => item.inspect()))
        router.post(base + '/run', wrap(() => item.run('manual')))
        if (item.drawsDir) router.post(base + '/lottery/run', wrap(() => item.run('manual', true)))
    }
}
