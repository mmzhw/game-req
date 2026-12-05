import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openDatabase } from '../admin/db.js'
import { CheckinMail, composeMail } from './mail.js'
import { CheckinError } from './laowang.js'
import { parseXsijisheCookie } from './community-sites.js'
import { CheckinService } from './service.js'
import { isPublicSmtpAddress, sendSmtp } from './smtp.js'

const config = {
    enabled: true, host: 'smtp.example.com', port: 587, mode: 'starttls', username: 'smtp-login',
    fromAddress: 'sender@example.com', toAddress: 'receiver@example.com', password: 'smtp-secret-do-not-expose'
}
const site = { id: 'xsijishe', name: '司机社', url: 'https://checkin.example.com', parseCookie: parseXsijisheCookie }
const failure = { status: 'failed', phase: 'finished', attemptId: 'attempt-1', finishedAt: '2026-12-05T00:00:00Z', source: 'scheduled', code: 'NETWORK', message: 'secret raw response' }

async function fixture(t, send = async () => {}) {
    const tmp = path.resolve(await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-mail-')))
    const db = openDatabase(path.join(tmp, 'app.db'))
    t.after(async () => {
        db.close()
        assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()))
        assert.ok(path.basename(tmp).startsWith('game-req-mail-'))
        await fs.rm(tmp, { recursive: true, force: true })
    })
    let now = Date.parse(failure.finishedAt)
    const options = { keyFile: path.join(tmp, 'checkin-mail.key'), clock: () => now, send }
    const mail = new CheckinMail(db, options)
    const queueFailure = (info = {}, mailer = mail) => mailer.enqueue(site, {
        ...failure, mailNotice: { generation: mailer.enabledGeneration, retryAt: null, attemptNumber: 1 }, ...info
    })
    return { tmp, db, options, mail, queueFailure, setNow: (value) => { now = Date.parse(value) }, advance: (ms) => { now += ms } }
}

test('SMTP settings default off, encrypt credentials, and do not forward a saved password to a new login', async (t) => {
    const { db, mail, options } = await fixture(t)
    assert.equal(mail.status().config.enabled, false)
    assert.throws(() => mail.queueTest(), /完整/)
    assert.throws(() => mail.save({ ...config, toAddress: 'one@example.com,two@example.com' }), /单个/)
    assert.throws(() => mail.save({ ...config, host: '127.0.0.1' }), /公网域名/)
    assert.throws(() => mail.save({ ...config, port: 80 }), /端口/)
    assert.throws(() => mail.save({ ...config, fromAddress: 'sender@example.com\r\nBCC: outsider@example.com' }), /不合法/)
    const saved = mail.save(config)
    assert.equal(saved.config.hasPassword, true)
    assert.doesNotMatch(JSON.stringify(saved), /smtp-secret|"secret"|"password"/)
    const encrypted = db.prepare('SELECT secret FROM checkin_mail_settings').get().secret
    assert.ok(encrypted)
    assert.notEqual(encrypted, config.password)
    const restarted = new CheckinMail(db, options)
    assert.equal(restarted.decrypt(encrypted), config.password)
    assert.equal(restarted.save({ ...config, password: '' }).config.hasPassword, true)
    assert.equal(mail.config().secret, encrypted)
    assert.throws(() => mail.save({ ...config, host: 'other.example.com', password: '' }), /重新输入/)
    assert.equal(mail.save({ ...config, enabled: false, username: 'next', password: '' }).config.hasPassword, false)
})

test('SMTP uses an email login as the default sender and honors an explicit sender', async (t) => {
    const senders = []
    const { mail, queueFailure } = await fixture(t, async (settings) => { senders.push(settings.fromAddress) })
    const defaultSender = { ...config, fromAddress: '', username: 'login@example.com' }
    assert.throws(() => mail.save({ ...config, fromAddress: '' }), /指定发件地址/)
    assert.equal(mail.save({ ...config, enabled: false, fromAddress: '' }).configured, false)
    assert.throws(() => mail.queueTest(), /完整/)
    const saved = mail.save(defaultSender)
    assert.equal(saved.config.fromAddress, '')
    assert.equal(saved.config.enabled, true)
    assert.equal(saved.configured, true)
    mail.queueTest()
    await mail.processOne()
    mail.save({ ...defaultSender, fromAddress: 'alias@example.com', password: '' })
    queueFailure()
    await mail.processOne()
    assert.deepEqual(senders, ['login@example.com', 'alias@example.com'])
})

test('queue uses attempt-level deduplication, persists delivery retries, and sends test mail while disabled', async (t) => {
    const sent = []
    const { db, mail, options, queueFailure, advance } = await fixture(t, async (settings, msg) => {
        sent.push(msg)
        assert.equal(settings.password, config.password)
        if (sent.length === 1) throw Object.assign(new Error('raw SMTP secret that must not be returned'), { responseCode: 451 })
    })
    queueFailure()
    assert.equal(mail.status().recent.length, 0)
    mail.save(config)
    queueFailure()
    queueFailure()
    queueFailure({ attemptId: 'attempt-2', status: 'unconfirmed', source: 'manual' })
    assert.equal(mail.status().recent.length, 2)
    await mail.processOne()
    const failedTry = mail.status().recent.find((item) => item.id === 'attempt-1')
    assert.equal(failedTry.status, 'pending')
    assert.equal(failedTry.tries, 1)
    assert.doesNotMatch(JSON.stringify(failedTry), /raw SMTP secret/)
    const restarted = new CheckinMail(db, options)
    await restarted.processOne()
    await restarted.processOne()
    assert.equal(sent.length, 2)
    assert.match(sent[1].subject, /结果未确认/)
    advance(60000)
    await restarted.processOne()
    assert.equal(sent.length, 3)
    assert.equal(sent[0].messageId, sent[2].messageId)
    assert.match(sent[2].subject, /需手动处理/)
    assert.match(sent[2].html, /<strong>今日不会再自动重试/)
    assert.doesNotMatch(JSON.stringify(sent), /secret|smtp-login/)
    queueFailure({ attemptId: 'attempt-3' })
    mail.save({ ...config, enabled: false, password: '' })
    assert.equal(mail.status().recent.find((item) => item.id === 'attempt-3').status, 'cancelled')
    const { id } = restarted.queueTest()
    assert.throws(() => restarted.queueTest(), { status: 429 })
    await restarted.processOne()
    assert.equal(mail.status().recent.find((item) => item.id === id).status, 'accepted')
    assert.match(sent[3].subject, /SMTP 测试/)
    assert.equal(sent.length, 4)
})

test('transient errors have a retry limit and a permanent SMTP rejection is not retried', async (t) => {
    let permanent = false
    const { mail, queueFailure, advance } = await fixture(t, async () => {
        throw Object.assign(new Error('do not expose the raw reply'), { responseCode: permanent ? 550 : 421 })
    })
    mail.save(config)
    queueFailure()
    for (const delay of [0, 60000, 300000, 900000, 900000]) {
        advance(delay)
        await mail.processOne()
    }
    assert.equal(mail.status().recent[0].status, 'failed')
    assert.equal(mail.status().recent[0].tries, 4)
    permanent = true
    queueFailure({ attemptId: 'permanent' })
    await mail.processOne()
    assert.equal(mail.status().recent[0].tries, 1)
    assert.equal(mail.status().recent[0].status, 'failed')
})

test('sign-in reports each real failure and recovers a persisted notice across restart', async (t) => {
    const { tmp, db, mail, options, setNow } = await fixture(t)
    setNow('2026-12-04T23:59:00Z')
    mail.save(config)
    let executeCount = 0
    const serviceOptions = {
        dataDir: path.join(tmp, 'checkin'), mail, site, clock: () => new Date(options.clock()),
        clientFactory: () => ({
            close() {}, cookieHeader: () => '', inspect: async () => ({ signed: false }),
            async execute({ beforePost }) {
                executeCount++
                if (executeCount === 1) return { status: 'failed', code: 'NETWORK', message: 'private response' }
                if (executeCount === 2) throw new CheckinError('NETWORK', 'private exception')
                if (executeCount === 3) return { status: 'failed', code: 'AUTH_REQUIRED', message: 'private response again' }
                if (executeCount === 4) {
                    await beforePost()
                    throw new CheckinError('NETWORK', 'unknown raw response')
                }
                return { status: 'success' }
            }
        })
    }
    let service = await new CheckinService(serviceOptions).init()
    const checkinConfig = { enabled: true, time: '08:00', account: 'private-site-account', cookie: 'SgL6_2132_auth=private-site-cookie; SgL6_2132_saltkey=private-test-salt' }
    await service.saveConfig(checkinConfig)
    await service.inspect()
    setNow('2026-12-05T00:00:00Z')
    await service.tick()
    await service.tick()
    setNow('2026-12-05T00:10:00Z')
    await service.tick()
    await service.run('manual')
    let jobs = db.prepare('SELECT * FROM checkin_mail_outbox ORDER BY rowid').all()
    assert.deepEqual(jobs.map(({ kind, source, attemptNumber }) => [kind, source, attemptNumber]), [['retry', 'scheduled', 1], ['retry', 'scheduled', 2], ['final', 'manual', 3]])
    assert.deepEqual(jobs.map(({ retryAt }) => retryAt), ['2026-12-05T00:10:00.000Z', '2026-12-05T00:30:00.000Z', null])
    assert.doesNotMatch(JSON.stringify(jobs), /private-site|private response|private exception/)
    db.prepare('DELETE FROM checkin_mail_outbox WHERE id = ?').run(jobs[2].id) // Simulate exit after final record write but before enqueue.
    service = await new CheckinService(serviceOptions).init()
    assert.equal(mail.status().recent.length, 3)
    const unknown = await service.run('manual')
    assert.equal(unknown.record.status, 'unconfirmed')
    assert.equal((await service.run('manual')).duplicate, true)
    jobs = db.prepare('SELECT * FROM checkin_mail_outbox ORDER BY rowid').all()
    assert.equal(jobs[3].kind, 'unconfirmed')
    assert.equal(jobs[3].retryAt, null)
    assert.match(composeMail(jobs[0]).text, /预计下次自动重试.*08:10:00/)
    assert.equal(executeCount, 4)
    setNow('2026-12-06T00:00:00Z')
    await service.tick()
    assert.equal(executeCount, 5)
    assert.equal(mail.status().recent.length, 4)
})

test('SMTP refuses nonpublic DNS results and transmits only to a vetted IP with hostname-verified TLS', async () => {
    for (const ip of ['127.2.3.4', '10.0.0.1', '169.254.169.254', '100.64.0.1', '198.18.0.1', '192.0.2.1', '224.1.2.3', '::1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fe80::1%4', 'fd00::1', '2001:db8::1', '2002:a00:1::']) {
        assert.equal(isPublicSmtpAddress(ip), false, ip)
    }
    assert.equal(isPublicSmtpAddress('1.1.1.1'), true)
    assert.equal(isPublicSmtpAddress('2606:4700::1111'), true)
    await assert.rejects(sendSmtp(config, {}, {
        resolve: async () => [{ address: '1.1.1.1' }, { address: '192.168.1.1' }],
        createTransport: () => assert.fail('must not connect')
    }), { code: 'SMTP_ADDRESS' })
    for (const mode of ['tls', 'starttls']) {
        await sendSmtp({ ...config, mode }, { subject: 'test' }, {
            resolve: async (host) => {
                assert.equal(host, config.host + '.')
                return [{ address: '1.1.1.1', family: 4 }]
            },
            createTransport: (params) => {
                assert.equal(params.host, '1.1.1.1')
                assert.deepEqual(params.tls, { servername: config.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' })
                assert.equal(params.secure, mode === 'tls')
                assert.equal(params.requireTLS, mode === 'starttls')
                return { sendMail: async (mail) => {
                    assert.equal(mail.to.address, config.toAddress)
                    assert.ok(mail.signal instanceof AbortSignal)
                    return { accepted: [config.toAddress] }
                } }
            }
        })
    }
})
