import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { KUKU_SITE, KukuClient, parseKukuCookie } from './community-sites.js'
import { CheckinService } from './service.js'

const cookie = 'BDUSS=fake-test-session'
const config = { account: 'member', cookie }
const activity = { errno: 0, data: [{ conf_value: { activityTid: '123456', lotteryTid: '666' } }] }
const signed = { errno: 0, data: { signed_today: true, total_days: 11, continuous_days: 6 } }
const unsigned = { errno: 0, data: { signed_today: false, total_days: 10, continuous_days: 5 } }
const submitted = { errno: 0, msg: cookie, show_msg: cookie }

function mockTransport(...responses) {
    const calls = []
    return {
        calls,
        async request({ method, url, params, headers }) {
            calls.push([method, url, params?.conf_key ?? params?.tid])
            assert.equal(headers.Cookie, cookie)
            return { status: 200, headers: { 'set-cookie': ['tracking=unrelated'], location: cookie }, data: responses.shift() }
        }
    }
}

test('Kuku accepts only an unambiguous BDUSS and discards unrelated cookies', () => {
    assert.deepEqual([...parseKukuCookie('BAIDUID=a; ' + cookie + '; STOKEN=b')], [['BDUSS', 'fake-test-session']])
    for (const value of ['BDUSS_BFESS=other', 'BDUSS=', cookie + '; BDUSS=another', 'BDUSS=value with spaces', cookie + '\r\nInjected: yes']) {
        assert.throws(() => parseKukuCookie(value), { code: 'COOKIE_INVALID' })
    }
})

test('Kuku inspection and an already signed day only read the activity and calendar', async () => {
    const transport = mockTransport(activity, signed, activity, signed)
    const client = new KukuClient(config, transport)
    assert.deepEqual(await client.inspect(), { account: config.account, signed: true, counters: { lxtdays: 11, lxdays: 6 } })
    const result = await client.execute({ beforePost: () => assert.fail('unexpected reservation') })
    assert.equal(result.status, 'skipped')
    assert.equal(result.checkinPosts, 0)
    assert.equal(client.cookieHeader(), cookie)
    assert.equal(client.submissionTrace, undefined)
    assert.equal(transport.calls.length, 4)
})

test('Kuku reserves a single submission for the current activity and confirms it by readback', async () => {
    const transport = mockTransport(activity, unsigned, submitted, signed)
    const client = new KukuClient(config, transport)
    const result = await client.execute({ beforePost: async () => transport.calls.push('reserved') })
    assert.deepEqual(transport.calls, [
        ['GET', KUKU_SITE + '/act/v2/api/conf', 'kukuSignConf'],
        ['POST', KUKU_SITE + '/act/v2/kukuai30/homepage', '123456'],
        'reserved',
        ['POST', KUKU_SITE + '/act/v2/kukuai30/signin', '123456'],
        ['POST', KUKU_SITE + '/act/v2/kukuai30/homepage', '123456']
    ])
    assert.equal(result.status, 'success')
    assert.equal(result.checkinPosts, 1)
    assert.equal(client.submissionTrace.response.body.kind, 'omitted')
    assert.doesNotMatch(JSON.stringify([result, client.submissionTrace, client.diagnostics]), /fake-test-session/)
})

test('Kuku stops before reservation on unavailable activity, expired login or ambiguous status', async () => {
    for (const [responses, code] of [
        [[{ errno: 0, data: [{ conf_value: { lotteryTid: '666' } }] }], 'UNKNOWN_STATE'],
        [[activity, { errno: 10151 }], 'ACTIVITY_ENDED'],
        [[activity, { errno: -6, show_msg: cookie }], 'SESSION_EXPIRED'],
        [[activity, { errno: 0, data: {} }], 'UNKNOWN_STATE']
    ]) {
        const client = new KukuClient(config, mockTransport(...responses))
        await assert.rejects(() => client.execute({ beforePost: () => assert.fail('unexpected reservation') }), { code })
        assert.equal(client.submissionTrace, undefined)
        assert.doesNotMatch(JSON.stringify(client.diagnostics), /fake-test-session/)
    }
})

test('Kuku stops after a verification challenge without repeating the submission', async () => {
    const transport = mockTransport(activity, unsigned, { errno: 8002, show_msg: cookie })
    const client = new KukuClient(config, transport)
    await assert.rejects(() => client.execute({ beforePost: async () => {} }), { code: 'VERIFICATION_REQUIRED' })
    assert.equal(transport.calls.length, 3)
    assert.doesNotMatch(JSON.stringify([client.diagnostics, client.submissionTrace]), /fake-test-session/)
})

test('Kuku verifies a concurrent App sign-in without claiming another success', async () => {
    const transport = mockTransport(activity, unsigned, { errno: 10152 }, signed)
    const client = new KukuClient(config, transport)
    const result = await client.execute({ beforePost: async () => {} })
    assert.equal(result.status, 'skipped')
    assert.equal(result.checkinPosts, 1)
    assert.equal(transport.calls.length, 4)
})

test('Kuku preserves the daily lock after an unconfirmed submission and restart', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-kuku-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const transport = mockTransport(activity, unsigned, submitted, unsigned)
    const options = {
        dataDir,
        clock: () => new Date('2026-12-16T01:00:00Z'),
        site: { id: 'kuku', name: '库库 AI', url: KUKU_SITE, requiresFingerprint: false, parseCookie: parseKukuCookie },
        clientFactory: (settings) => new KukuClient(settings, transport)
    }
    const service = await new CheckinService(options).init()
    await service.saveConfig({ ...config, enabled: true, time: '08:00' })
    await assert.rejects(() => service.saveConfig({ account: 'other', enabled: true, time: '08:00' }), { code: 'CONFIG_INVALID' })
    assert.equal(service.config.account, config.account)
    const { record } = await service.run()
    assert.equal(record.status, 'unconfirmed')
    assert.equal(record.code, 'UNCONFIRMED')
    assert.equal(record.checkinPosts, 1)
    const restarted = await new CheckinService(options).init()
    assert.equal((await restarted.run()).duplicate, true)
    assert.equal(transport.calls.length, 4)
    assert.doesNotMatch(JSON.stringify([record, await restarted.state()]), /fake-test-session/)
})
