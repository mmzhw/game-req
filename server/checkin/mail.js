import { transaction } from '../admin/db.js'
import { isSmtpHostname, sendSmtp, SMTP_PORTS } from './smtp.js'
import { configError as error, NotificationChannel } from './notifications.js'
import { composeNotification as composeMail } from './notification-message.js'

export { composeMail }
const defaults = { host: '', port: 465, mode: 'tls', username: '', fromAddress: '', toAddress: '', kinds: 'final,unconfirmed,retry' }
const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const senderAddress = ({ fromAddress, username }) => fromAddress || (emailPattern.test(username) ? username : '')

export class CheckinMail extends NotificationChannel {
    constructor(db, { send = sendSmtp, ...options } = {}) {
        super(db, 'mail', defaults, { ...options, send })
        transaction(db, () => {
            db.exec(`CREATE TABLE IF NOT EXISTS checkin_mail_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, generation INTEGER NOT NULL,
                host TEXT NOT NULL, port INTEGER NOT NULL, mode TEXT NOT NULL, username TEXT NOT NULL,
                fromAddress TEXT NOT NULL, toAddress TEXT NOT NULL, secret TEXT NOT NULL,
                kinds TEXT NOT NULL DEFAULT '${defaults.kinds}'
            )`)
            if (!db.prepare('PRAGMA table_info(checkin_mail_settings)').all().some(({ name }) => name === 'kinds')) {
                db.exec(`ALTER TABLE checkin_mail_settings ADD COLUMN kinds TEXT NOT NULL DEFAULT '${defaults.kinds}'`)
            }
        })
    }
    complete(config) {
        return !!(config.host && config.username && senderAddress(config) && config.toAddress && config.secret)
    }
    normalize(input, previous) {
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
        const sameLogin = host === previous.host && username === previous.username
        if (password && (!host || !username)) throw error('保存授权码前请填写服务器和登录账号。')
        const config = { host, port, mode, username, fromAddress, toAddress, secret: password || (sameLogin ? previous.secret : '') }
        if (input.enabled && username && !senderAddress(config)) throw error('SMTP 登录账号不是邮箱地址，请填写指定发件地址。')
        if (input.enabled && !this.complete(config)) throw error('请填写完整 SMTP 配置后再启用。更换服务器或登录账号时需重新输入授权码。')
        if (password) config.secret = this.encrypt(password)
        return config
    }
    deliver(config, job) {
        return this.send({ ...config, fromAddress: senderAddress(config), secret: undefined, password: this.decrypt(config.secret) }, {
            ...composeMail(job), messageId: `<checkin-${job.id}@${config.host}>`
        })
    }
    describeError(err) {
        if (err.code === 'SMTP_ADDRESS') return { permanent: true, message: 'SMTP 服务器必须使用公网域名和受支持的端口。' }
        if (err.responseCode >= 400 && err.responseCode < 500) return { permanent: false, message: 'SMTP 服务暂时拒绝接收。' }
        if (err.code === 'EAUTH') return { permanent: true, message: 'SMTP 验证失败，请检查登录账号和授权码。' }
        if (err.code === 'ETLS' || err.code === 'EREQUIRETLS' || err.code === 'ECERT') return { permanent: true, message: 'SMTP TLS 校验失败，请检查域名、端口和加密方式。' }
        if (err.code === 'EENVELOPE' || err.responseCode >= 500) return { permanent: true, message: 'SMTP 服务拒绝发件人、收件人或邮件内容。' }
        return { permanent: false, message: '未确认 SMTP 接收，请检查网络和 SMTP 配置。' }
    }
}
