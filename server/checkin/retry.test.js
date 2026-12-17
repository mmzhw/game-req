import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BbxyClient, parseBbxyToken } from './community-sites.js'
import { FnatClient } from './fnat.js'
import { CheckinError } from './laowang.js'
import { CheckinService, shanghaiDate } from './service.js'
import { noticeKind } from './notifications.js'

const bbxy = { id: 'bbxy', name: '百变小樱', supportsPassword: true, passwordOnly: true, requiresInsecureLogin: false, credentialFormat: 'bbxy-token-v1', parsePassword: parseBbxyToken }
const token = 'private-bbxy-test-token'
const settings = { account: 'demo', time: '08:00', enabled: true }
const fixed = { enabled: true, mode: 'fixed', intervalMinutes: 5, maxRetries: 2 }
const start = Date.parse('2026-12-16T08:00:00+08:00')
const at = (minute) => new Date(start + minute * 60000).toISOString()

async function fixture(t, options = {}) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-retry-'))
    t.after(async () => {
        assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()))
        assert.ok(path.basename(dataDir).startsWith('game-req-retry-'))
        await fs.rm(dataDir, { recursive: true, force: true })
    })
    let minute = 0
    const notices = new Map()
    const channel = {
        policy: { generation: 1, kinds: ['retry', 'final', 'unconfirmed', 'recovered'] },
        enqueue(site, record) {
            const retryAt = record.mailNotice.retryAt
            notices.set(record.attemptId, [noticeKind(record, retryAt), retryAt])
        }
    }
    const open = (overrides) => new CheckinService({
        dataDir, clock: () => new Date(at(minute)), notifications: [channel], site: bbxy,
        clientFactory: () => ({ close() {}, async execute() { throw new CheckinError('NETWORK', '连接失败') } }),
        ...options, ...overrides
    }).init()
    return { open, notices, advanceTo: (value) => { minute = value } }
}

test('BBXY retries only the failed preflight, survives restart and sends recovery at the scheduled time', async (t) => {
    const methods = []
    const transport = {
        async request({ method }) {
            methods.push(method)
            if (methods.length === 1) throw Object.assign(new Error(), { code: 'ECONNABORTED' })
            if (methods.length === 2) return { status: 503 }
            if (method === 'POST') return { status: 200, data: { data: { code: 'ok' } } }
            return { status: 200, data: { data: { checked_in: methods.includes('POST'), date: shanghaiDate() } } }
        }
    }
    const { open, notices, advanceTo } = await fixture(t, { clientFactory: (config) => new BbxyClient(config, transport) })
    let service = await open()
    const saved = await service.saveConfig({ ...settings, password: token })
    assert.deepEqual(saved.config.retryPolicy, { enabled: true, mode: 'staged', offsets: [10, 30, 60] })
    await service.tick()
    assert.equal((await service.siteSummary()).nextIsRetry, true)
    assert.equal((await service.state()).runtime.nextRunAt, at(10))
    advanceTo(9)
    await service.tick()
    assert.deepEqual(methods, ['GET'])
    advanceTo(10)
    await service.tick()
    service = await open()
    const pending = await service.state()
    assert.equal(pending.runtime.retryCount, 1)
    assert.equal(pending.runtime.nextRunAt, at(30))
    assert.ok(!JSON.stringify(pending).includes(token))
    advanceTo(30)
    await service.tick()
    advanceTo(60)
    await service.tick()
    assert.equal((await service.run()).duplicate, true)
    assert.deepEqual(methods, ['GET', 'GET', 'GET', 'POST', 'GET'])
    assert.deepEqual([...notices.values()], [['retry', at(10)], ['retry', at(30)], ['recovered', null]])
})

test('BBXY stops for expired credentials and never retries a timeout after submission', async (t) => {
    const methods = []
    const transport = {
        async request({ method }) {
            methods.push(method)
            if (methods.length === 1) return { status: 401 }
            if (methods.length === 2) return { status: 200, data: { data: { checked_in: false, date: shanghaiDate() } } }
            if (method === 'POST') return { status: 200, data: { data: { code: 'ok' } } }
            throw new Error('readback timeout')
        }
    }
    const { open, advanceTo, notices } = await fixture(t, { clientFactory: (config) => new BbxyClient(config, transport) })
    const service = await open()
    await service.saveConfig({ ...settings, password: token })
    await service.tick()
    assert.equal((await service.state()).runtime.retryReason, 'manual')
    advanceTo(10)
    await service.tick()
    assert.deepEqual(methods, ['GET'])
    await service.saveConfig({ ...settings, password: token + '-new', retryPolicy: fixed })
    assert.equal((await service.run()).record.status, 'unconfirmed')
    advanceTo(30)
    const restarted = await open()
    await restarted.tick()
    assert.equal((await restarted.run()).duplicate, true)
    assert.deepEqual(methods, ['GET', 'GET', 'POST', 'GET'])
    assert.deepEqual([...notices.values()], [['final', null], ['unconfirmed', null]])
})

test('all eight sites have independent defaults and support fixed, hourly and staged retries', async (t) => {
    const { open } = await fixture(t)
    for (const id of ['laowang', 'kuku', 'xsijishe', 'bbxy', 'vrmoo', 'vrwanba', 'wnflb', 'fnat']) {
        const site = { id, name: id, parseCookie: () => new Map([['session', 'demo']]) }
        const service = await open({ site })
        const initial = (await service.state()).config.retryPolicy
        if (id === 'laowang') assert.deepEqual(initial, { enabled: true, mode: 'hourly', maxRetries: 23 })
        else assert.deepEqual(initial, { enabled: true, mode: 'staged', offsets: id === 'xsijishe' ? [10, 30, 60, 120, 180] : [10, 30, 60] })
        await service.saveConfig({ ...settings, cookie: 'session=demo', retryPolicy: fixed })
        await service.tick()
        assert.equal((await service.state()).runtime.nextRunAt, at(5))
        const hourly = await service.saveConfig({ ...settings, retryPolicy: { enabled: true, mode: 'hourly', maxRetries: 1 } })
        assert.equal(hourly.runtime.nextRunAt, at(60))
        const staged = { enabled: true, mode: 'staged', offsets: [7, 15, 45] }
        await service.saveConfig({ ...settings, retryPolicy: staged })
        await service.saveConfig(settings)
        const reloaded = await (await open({ site })).state()
        assert.deepEqual(reloaded.config.retryPolicy, staged)
        assert.equal(reloaded.runtime.nextRunAt, at(7))
    }
})

test('fixed retry count is durable and independent of manual attempts, scheduler and policy switches', async (t) => {
    const { open, advanceTo, notices } = await fixture(t)
    const service = await open()
    const config = { ...settings, time: '12:00', password: token, retryPolicy: fixed }
    await service.saveConfig(config)
    await service.run()
    advanceTo(5)
    await service.tick()
    assert.equal((await service.state()).runtime.retryCount, 1)
    advanceTo(6)
    await service.run()
    assert.equal((await service.state()).runtime.nextRunAt, at(11))
    const off = await service.saveConfig({ ...config, retryPolicy: { ...fixed, enabled: false } })
    assert.equal(off.runtime.retryReason, 'disabled')
    assert.equal(off.runtime.retryAvailable, true)
    advanceTo(11)
    await service.tick()
    await service.saveConfig({ ...config, enabled: false })
    await service.tick()
    assert.equal(notices.size, 3)
    await service.saveConfig(config)
    const restarted = await open()
    await restarted.tick()
    advanceTo(240)
    await restarted.tick()
    const final = await restarted.state()
    assert.equal(final.runtime.retryCount, 2)
    assert.equal(final.runtime.retryReason, 'limit')
    assert.equal(final.records[0].attemptNumber, 4)
    assert.deepEqual([...notices.values()], [['retry', at(5)], ['retry', at(10)], ['retry', at(11)], ['final', null]])
    assert.equal((await restarted.run()).duplicate, false)
    assert.equal((await restarted.state()).runtime.retryReason, 'limit')
})

test('an overdue stage catches up just once, missed stages are skipped and retries never cross midnight', async (t) => {
    const { open, advanceTo } = await fixture(t)
    const service = await open()
    await service.saveConfig({ ...settings, password: token })
    await service.tick()
    advanceTo(40)
    const restarted = await open()
    await restarted.tick()
    await restarted.tick()
    const next = await restarted.state()
    assert.equal(next.runtime.retryCount, 1)
    assert.equal(next.runtime.nextRunAt, at(60))
    advanceTo(60)
    await restarted.tick()
    assert.equal((await restarted.state()).runtime.retryReason, 'elapsed')
    advanceTo(959)
    await restarted.saveConfig({ ...settings, retryPolicy: { ...fixed, maxRetries: 4 } })
    await restarted.run()
    const late = await restarted.state()
    assert.equal(late.runtime.retryReason, 'midnight')
    assert.equal(late.runtime.nextRunAt, at(1440))
    advanceTo(960)
    await restarted.tick()
    assert.equal((await restarted.state()).runtime.retryCount, 0)
})

test('invalid retry settings are rejected without disturbing the active configuration', async (t) => {
    const { open } = await fixture(t)
    const service = await open()
    await service.saveConfig({ ...settings, password: token, retryPolicy: fixed })
    const invalid = [null, false, {}, { ...fixed, enabled: 'false' }, { ...fixed, mode: 'other' },
        ...[0, 1.5, '2', 24].map((maxRetries) => ({ ...fixed, maxRetries })),
        ...[0, 1.5, '2', 1440].map((intervalMinutes) => ({ ...fixed, intervalMinutes })),
        ...[[], '1,2', [0], [2, 1], [2, 2], [1, '2'], [1440], Array.from({ length: 24 }, (_, i) => i + 1)]
            .map((offsets) => ({ mode: 'staged', enabled: true, offsets }))]
    for (const retryPolicy of invalid) {
        await assert.rejects(() => service.saveConfig({ ...settings, retryPolicy }), { code: 'CONFIG_INVALID' })
    }
    assert.deepEqual((await service.state()).config.retryPolicy, fixed)
})

test('FNAT classifies transport failures before login and never schedules a second draw', async (t) => {
    let requests = 0, draws = 0
    const { open, advanceTo } = await fixture(t, {
        site: { id: 'fnat', name: 'FNAT', supportsPassword: true, passwordOnly: true, supportsLottery: true },
        clientFactory: (config) => {
            const client = new FnatClient(config, { async get() {
                if (++requests === 1) throw new Error('connection lost')
                return { status: 502 }
            } })
            client.draw = async () => { draws++; throw new CheckinError('NETWORK', '连接失败') }
            return client
        }
    })
    const service = await open()
    await service.saveConfig({ ...settings, password: 'test', allowInsecureLogin: true, lotteryEnabled: true })
    await service.tick()
    assert.equal((await service.state()).runtime.nextRunAt, at(10))
    advanceTo(10)
    await service.tick()
    assert.equal((await service.state()).runtime.nextRunAt, at(30))
    assert.equal(requests, 2)
    assert.equal(draws, 1)
})
