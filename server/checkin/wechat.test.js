import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openDatabase } from '../admin/db.js'
import { CheckinMail } from './mail.js'
import { CheckinService } from './service.js'
import { CheckinWechat, sendWechat } from './wechat.js'

const sct = { enabled: true, provider: 'serverchan', token: 'SCT123TestOnly' }
const smtp = { enabled: true, host: 'mail.example.com', username: 'sender@example.com', fromAddress: '', toAddress: 'recipient@example.com', password: 'secret-smtp', port: 465, mode: 'tls' }
const site = { id: 'laowang', name: '模拟站点', parseCookie: (raw) => [['session', raw]], supportsLottery: true }
const message = { subject: '签到通知', text: '第一行\n第二行' }

async function fixture(t) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-notify-'))
    const db = openDatabase(path.join(tmp, 'app.db'))
    t.after(async () => {
        db.close()
        assert.equal(path.dirname(path.resolve(tmp)), path.resolve(os.tmpdir()))
        assert.ok(path.basename(tmp).startsWith('game-req-notify-'))
        await fs.rm(tmp, { recursive: true, force: true })
    })
    let now = Date.parse('2026-12-05T00:00:00Z')
    const clock = () => now
    const wechat = (send = async () => {}) => new CheckinWechat(db, { keyFile: path.join(tmp, 'checkin-wechat.key'), clock, send })
    const mail = (send = async () => {}) => new CheckinMail(db, { keyFile: path.join(tmp, 'checkin-mail.key'), clock, send })
    const queue = (channel, id = 'attempt', status = 'failed') => channel.enqueue(site, {
        status, attemptId: id, phase: 'finished', finishedAt: new Date(now).toISOString(), source: 'manual',
        code: 'AUTH_REQUIRED', message: 'raw-private-response', account: 'private-account',
        [channel.marker]: { generation: channel.enabledGeneration, retryAt: null, attemptNumber: 1 }
    })
    return { tmp, db, wechat, mail, queue, clock, advance: (ms) => { now += ms } }
}

test('WeChat posts only to the ServerChan HTTPS endpoint and checks the business response, not HTTP 200 alone', async () => {
    const calls = []
    const request = async (url, options) => {
        calls.push({ url, ...options })
        return Response.json({ code: 0, data: { errno: 0 } })
    }
    await sendWechat(sct, message, request)
    for (const options of calls) {
        assert.equal(options.method, 'POST')
        assert.equal(options.redirect, 'manual')
        assert.ok(options.signal instanceof AbortSignal)
    }
    assert.equal(calls[0].url, 'https://sctapi.ftqq.com/SCT123TestOnly.send')
    assert.deepEqual(Object.fromEntries(calls[0].body), { title: message.subject, desp: '第一行\n\n第二行' })
    await assert.rejects(sendWechat(sct, message, async () => Response.json({ code: 0, data: { errno: 1024 } })), /未受理/)
    await assert.rejects(sendWechat(sct, message, async () => Response.json({ code: 40001 })), /未受理/)
    await assert.rejects(sendWechat(sct, message, async () => new Response('not json')), { permanent: false })
    await assert.rejects(sendWechat(sct, message, async () => new Response('', { status: 302 })), { permanent: true })
    await assert.rejects(sendWechat(sct, message, async () => new Response('', { status: 503 })), { permanent: false })
    await assert.rejects(sendWechat({ ...sct, token: 'SCT123/../bad' }, message, request), /凭据/)
    assert.equal(calls.length, 1)
})

test('independent encrypted credentials, test rate limits and queue generations survive restart and key changes', async (t) => {
    const { db, wechat, mail, queue, advance } = await fixture(t)
    const wx = wechat()
    const email = mail()
    assert.equal(wx.status().config.enabled, false)
    assert.throws(() => wx.queueTest(), /完整/)
    for (const input of [{ ...sct, provider: 'custom' }, { ...sct, token: 'https://invalid.example' }, { ...sct, token: 'sctp123tExample' },
        { ...sct, kinds: [] }, { ...sct, kinds: ['test'] }, { ...sct, kinds: ['retry', 'retry'] }]) {
        assert.throws(() => wx.save(input), { status: 400 })
    }
    email.save(smtp)
    const saved = wx.save({ ...sct, enabled: false })
    assert.equal(saved.config.hasToken, true)
    assert.doesNotMatch(JSON.stringify(saved), /SCT123TestOnly|secret|"token"/)
    assert.notEqual(db.prepare('SELECT secret FROM checkin_wechat_settings').get().secret, sct.token)
    wx.queueTest()
    email.queueTest()
    assert.throws(() => wx.queueTest(), { status: 429 })
    const calls = []
    const restarted = wechat(async (...args) => { calls.push(args) })
    await restarted.processOne()
    assert.equal(calls[0][0].token, sct.token)
    assert.match(calls[0][1].subject, /微信推送测试/)
    assert.equal(wx.status().recent[0].status, 'accepted')
    wx.save({ ...sct, token: '' })
    queue(wx)
    queue(wx)
    queue(email)
    wx.save({ ...sct, token: 'SCTreplacement' })
    advance(31000)
    wx.queueTest()
    await restarted.processOne()
    assert.equal(calls[1][0].token, 'SCTreplacement')
    assert.deepEqual(wx.status().recent.map((item) => [item.provider, item.status]), [['serverchan', 'accepted'], ['serverchan', 'cancelled'], ['serverchan', 'accepted']])
    assert.deepEqual(email.status().recent.map((item) => item.status), ['pending', 'pending'])
    assert.equal(wx.save({ ...sct, token: '', enabled: false }).config.hasToken, true)
})

test('legacy mail settings, credentials and pending attempts upgrade without redirecting or resending', async (t) => {
    const { db, mail, wechat, queue } = await fixture(t)
    const original = mail()
    original.save(smtp)
    queue(original)
    const { secret, generation } = original.config()
    // Recreate the previous schema, including an already queued delivery.
    db.exec('ALTER TABLE checkin_mail_settings DROP COLUMN kinds; ALTER TABLE checkin_mail_outbox DROP COLUMN provider')
    const sent = []
    const upgraded = mail(async (options) => { sent.push(options.password) })
    assert.equal(upgraded.config().secret, secret)
    assert.equal(upgraded.enabledGeneration, generation)
    assert.deepEqual(upgraded.status().config.kinds, ['final', 'unconfirmed', 'retry'])
    const wx = wechat()
    wx.save(sct)
    const legacy = { phase: 'finished', status: 'failed', attemptId: 'attempt', finishedAt: '2026-12-05T00:00:00Z', source: 'scheduled', mailNotice: { generation, attemptNumber: 1, retryAt: null } }
    upgraded.enqueue(site, legacy)
    wx.enqueue(site, legacy)
    assert.equal(wx.status().recent.length, 0)
    assert.equal(upgraded.status().recent.length, 1)
    assert.equal(upgraded.status().recent[0].provider, 'smtp')
    await upgraded.processOne()
    assert.deepEqual(sent, [smtp.password])
    upgraded.save({ ...smtp, password: '', kinds: ['success'] })
    assert.deepEqual(upgraded.save({ ...smtp, password: '' }).config.kinds, ['success'])
})

test('temporary failures retry only WeChat; rejected credentials, secrets and upstream details stay out of history', async (t) => {
    const { wechat, mail, queue, advance, db, tmp } = await fixture(t)
    const sent = []
    const email = mail(async (_, msg) => { sent.push(msg) })
    let tries = 0
    const send = (config, msg) => sendWechat(config, msg, async () => {
        sent.push(msg)
        tries++
        if (tries === 1) throw new Error('network failure: ' + config.token)
        return Response.json(tries === 2 ? { code: 0 } : { code: 40001, data: 'sensitive ' + config.token })
    })
    const wx = wechat(send)
    wx.save(sct)
    email.save(smtp)
    queue(email)
    queue(wx)
    await Promise.all([email.processOne(), wx.processOne(), wx.processOne()])
    assert.equal(email.status().recent[0].status, 'accepted')
    assert.equal(wx.status().recent[0].status, 'pending')
    advance(60000)
    await wechat(send).processOne()
    assert.equal(wx.status().recent[0].status, 'accepted')
    assert.equal(wx.status().recent[0].tries, 2)
    queue(wx, 'rejected')
    await wx.processOne()
    assert.equal(wx.status().recent[0].status, 'failed')
    assert.match(wx.status().recent[0].lastError, /40001/)
    assert.equal(email.status().recent[0].tries, 1)
    assert.equal(tries, 3)
    assert.doesNotMatch(JSON.stringify([wx.status(), sent, db.prepare('SELECT * FROM checkin_wechat_outbox').all()]), /SCT123TestOnly|raw-private|sensitive|private-account/)
    await fs.unlink(path.join(tmp, 'checkin-wechat.key'))
    queue(wx, 'no-key')
    await wx.processOne()
    assert.equal(wx.status().recent[0].status, 'failed')
    assert.match(wx.status().recent[0].lastError, /重新保存/)
    assert.equal(tries, 3)
})

test('real sign-in flow separates retry, recovery, success and unconfirmed, never draws or duplicate actions', async (t) => {
    const { tmp, clock, advance, mail, wechat, db } = await fixture(t)
    const sent = []
    const wx = wechat(async (_, msg) => { sent.push(msg) })
    const email = mail()
    wx.save({ ...sct, kinds: ['success', 'recovered', 'unconfirmed', 'final'] })
    email.save(smtp)
    let count = 0
    const settings = {
        site, notifications: [email, wx], dataDir: path.join(tmp, 'checkin'), clock: () => new Date(clock()),
        clientFactory: () => ({
            cookieHeader: () => '', close() {}, draw: async () => ({ status: 'success' }),
            async execute({ beforePost }) {
                count++
                if (count === 1) return { status: 'failed', code: 'NETWORK', message: 'upstream-private' }
                if (count === 4) {
                    await beforePost()
                    throw new Error('sensitive body')
                }
                if (count === 5) return { status: 'already_signed' }
                return { status: 'success', message: 'sensitive body' }
            }
        })
    }
    let service = await new CheckinService(settings).init()
    await service.saveConfig({ account: 'private-account', cookie: 'private-cookie', time: '08:00', enabled: true })
    await service.tick()
    assert.equal(email.status().recent[0].kind, 'retry')
    assert.equal(wx.status().recent.length, 0)
    advance(3600000)
    await service.tick()
    assert.equal(wx.status().recent[0].kind, 'recovered')
    assert.equal((await service.run('manual')).duplicate, true)
    await service.run('manual', true)
    assert.equal(wx.status().recent.length, 1)
    await wx.processOne()
    assert.match(sent[0].subject, /自动重试成功/)
    assert.doesNotMatch(sent[0].text, /原因|敏感|sensitive|private/)
    advance(86400000)
    await service.tick()
    advance(86400000)
    await service.tick()
    db.exec("DELETE FROM checkin_wechat_outbox WHERE kind = 'unconfirmed'")
    service = await new CheckinService(settings).init()
    await service.tick()
    assert.deepEqual(wx.status().recent.map((job) => job.kind), ['unconfirmed', 'success', 'recovered'])
    assert.deepEqual(email.status().recent.map((job) => job.kind), ['unconfirmed', 'retry'])
    advance(86400000)
    await service.tick()
    assert.equal(wx.status().recent.length, 3)
    assert.equal(count, 5)
    wx.save({ ...sct, kinds: ['retry'] })
    await new CheckinService(settings).init()
    assert.deepEqual(wx.status().recent.map((job) => job.status), ['cancelled', 'cancelled', 'accepted'])
})
