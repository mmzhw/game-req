import { NotificationChannel, configError } from './notifications.js'
import { composeNotification } from './notification-message.js'

const defaults = { provider: 'serverchan', kinds: 'final,unconfirmed' }

// Never persist an upstream error, URL or response: these can include the SendKey or Token.
class PushError extends Error {
    constructor(message, permanent = true) {
        super(message)
        this.permanent = permanent
    }
}

function validToken(provider, token) {
    return provider === 'serverchan' && typeof token === 'string' && /^SCT[A-Za-z0-9_-]{5,253}$/.test(token)
}

export async function sendWechat({ provider, token }, { subject, text }, request = fetch) {
    if (!validToken(provider, token)) throw new PushError('推送凭据格式错误，请重新保存。')
    const url = `https://sctapi.ftqq.com/${token}.send`
    const response = await request(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title: subject, desp: text.replaceAll('\n', '\n\n') })
    })
    if (!response.ok) {
        const { status } = response
        await response.body?.cancel()
        throw new PushError(`推送平台请求失败（HTTP ${status}）。`, status < 500 && ![408, 429].includes(status))
    }
    const result = await response.json().catch(() => null)
    if (!Number.isSafeInteger(result?.code)) throw new PushError('推送平台返回异常，未确认消息受理。', false)
    const code = result.code || result.data?.errno || 0
    if (code !== 0 && code !== '0') {
        const description = Number.isSafeInteger(code) ? `（${code}）` : ''
        throw new PushError(`Server酱未受理${description}，请检查 SendKey、消息通道和额度。`, code !== 500)
    }
}

export class CheckinWechat extends NotificationChannel {
    constructor(db, { send = sendWechat, ...options } = {}) {
        super(db, 'wechat', defaults, { ...options, send })
        db.exec(`CREATE TABLE IF NOT EXISTS checkin_wechat_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, generation INTEGER NOT NULL,
            provider TEXT NOT NULL, secret TEXT NOT NULL, kinds TEXT NOT NULL
        )`)
    }
    complete(config) {
        return !!config.secret
    }
    normalize({ provider, token = '', enabled }, previous) {
        if (provider !== 'serverchan') throw configError('仅支持 Server酱 Turbo。')
        if (typeof token !== 'string' || (token && !validToken(provider, token))) {
            throw configError('请输入 SCT 开头的 Server酱 Turbo SendKey。')
        }
        const keep = previous.secret
        if (enabled && !token && !keep) throw configError('请先填写 Server酱 SendKey。')
        return { provider, secret: token ? this.encrypt(token) : keep }
    }
    deliver(config, job) {
        return this.send({ provider: config.provider, token: this.decrypt(config.secret) }, composeNotification(job))
    }
    describeError(err) {
        if (err instanceof PushError) return { permanent: err.permanent, message: err.message }
        return { permanent: false, message: '未确认推送平台受理，请检查服务器网络。' }
    }
}
