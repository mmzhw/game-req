import assert from 'node:assert/strict'
import { test } from 'node:test'
import { KukuClient, parseKukuCookie } from './kuku.js'

const COOKIE = 'BDUSS=private-session-value; STOKEN=private-token-value; unrelated=discarded'
const TID = '291651792210'
const config = { account: 'demo-account', cookie: COOKIE, proxy: '' }
const activity = () => ({ status: 200, headers: {}, data: { errno: 0, data: [{ conf_value: JSON.stringify({ activityTid: TID }) }] } })
const profile = (account = config.account, nickname = 'demo-nickname') => ({ status: 200, headers: {}, data: { errno: 0, data: { account, nickname } } })
const state = (signed, continuous = 12, total = 12) => ({ status: 200, headers: {}, data: { errno: 0, data: { signed_today: signed, continuous_days: continuous, total_days: total } } })

function fakeTransport(handler) {
    const calls = []
    return { calls, async request(options) { calls.push(options); return handler(options, calls.length) }, close() {} }
}

test('Kuku Cookie parser keeps only stable Baidu session fields', () => {
    assert.deepEqual([...parseKukuCookie(COOKIE)], [['BDUSS', 'private-session-value'], ['STOKEN', 'private-token-value']])
    assert.throws(() => parseKukuCookie('BAIDUID=device-only'), { code: 'COOKIE_INVALID' })
    assert.throws(() => parseKukuCookie('BDUSS=one; BDUSS=two'), { code: 'COOKIE_INVALID' })
})

test('inspect resolves the public activity and reads status without side effects', async () => {
    const transport = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        if (path === '/act/api/conf') return activity()
        assert.equal(path, '/act/v2/kukuai30/homepage')
        return state(false)
    })
    const client = new KukuClient(config, transport)
    const result = await client.inspect()
    assert.deepEqual(result, { account: 'demo-account', signed: false, counters: { lxtdays: 12, lxdays: 12 } })
    assert.deepEqual(transport.calls[1].params, { conf_key: 'kukuSignConf' })
    assert.deepEqual(Object.fromEntries(new URLSearchParams(transport.calls[2].data)), { tid: TID })
    assert.deepEqual(transport.calls[2].params, { clienttype: '400', app_id: '123971023', web: '1', channel: 'chunlei', version: '1.21.0' })
    assert.equal(transport.calls.filter((call) => new URL(call.url).pathname.endsWith('/signin')).length, 0)
    assert.doesNotMatch(JSON.stringify(client.diagnostics), /private-session-value|private-token-value/)
})

test('execute skips an already signed account without reserving a POST', async () => {
    const transport = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        return path === '/act/api/conf' ? activity() : state(true)
    })
    const client = new KukuClient(config, transport)
    let reserved = false
    const result = await client.execute({ beforePost: async () => { reserved = true } })
    assert.equal(result.status, 'skipped')
    assert.equal(result.checkinPosts, 0)
    assert.equal(reserved, false)
    assert.equal(transport.calls.length, 3)
})

test('execute reserves once, submits once and requires a signed readback', async () => {
    const order = []
    let signed = false
    const transport = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') { order.push('profile'); return profile() }
        if (path === '/act/api/conf') { order.push('config'); return activity() }
        if (path === '/act/v2/kukuai30/homepage') { order.push(signed ? 'readback' : 'state'); return state(signed, signed ? 13 : 12, signed ? 13 : 12) }
        assert.equal(path, '/act/v2/kukuai30/signin')
        order.push('submit')
        signed = true
        assert.deepEqual(options.params, { clienttype: '400', app_id: '123971023', web: '1', channel: 'chunlei', version: '1.21.0', tid: TID, js_env: 'h5', app: 'universe' })
        assert.equal(options.data, undefined)
        return { status: 200, headers: {}, data: { errno: 0, data: {} } }
    })
    const client = new KukuClient(config, transport)
    const result = await client.execute({ beforePost: async () => { order.push('reserve') } })
    assert.deepEqual(order, ['profile', 'config', 'state', 'reserve', 'submit', 'readback'])
    assert.equal(result.status, 'success')
    assert.equal(result.checkinPosts, 1)
    assert.deepEqual(result.before, { lxtdays: 12, lxdays: 12 })
    assert.deepEqual(result.after, { lxtdays: 13, lxdays: 13 })
    assert.deepEqual(client.submissionTrace.request.fields, ['tid', 'js_env', 'app'])
    assert.equal(client.submissionTrace.response.body.kind, 'omitted')
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /private-session-value|private-token-value/)
})

test('execute never replays an uncertain POST and fails closed when readback is unsigned', async () => {
    let signPosts = 0
    let statusReads = 0
    const transport = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        if (path === '/act/api/conf') return activity()
        if (path === '/act/v2/kukuai30/homepage') { statusReads++; return state(false) }
        signPosts++
        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
    })
    const client = new KukuClient(config, transport)
    await assert.rejects(() => client.execute({ beforePost: async () => {} }), { code: 'UNCONFIRMED' })
    assert.equal(signPosts, 1)
    assert.equal(statusReads, 2)
    assert.equal(client.submissionTrace.error, true)
})

test('validates the logged-in account and maps changed upstream payloads', async () => {
    const mismatch = fakeTransport(() => profile('another-account', 'another-nickname'))
    await assert.rejects(() => new KukuClient(config, mismatch).inspect(), { code: 'ACCOUNT_MISMATCH' })
    assert.equal(mismatch.calls.length, 1)

    const nicknameTransport = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        return path === '/act/api/conf' ? activity() : state(false)
    })
    const nicknameResult = await new KukuClient({ ...config, account: 'demo-nickname' }, nicknameTransport).inspect()
    assert.equal(nicknameResult.account, 'demo-nickname')

    const expired = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        if (path === '/act/api/conf') return activity()
        return { status: 200, headers: {}, data: { errno: -6, show_msg: 'secret upstream text' } }
    })
    await assert.rejects(() => new KukuClient(config, expired).inspect(), (error) => {
        assert.equal(error.code, 'SESSION_EXPIRED')
        assert.doesNotMatch(error.message, /secret upstream text/)
        return true
    })

    const changedActivity = fakeTransport((options) => new URL(options.url).pathname === '/api/genflowpro/settings/profile'
        ? profile()
        : { status: 200, headers: {}, data: { errno: 0, data: [{ conf_value: '{}' }] } })
    await assert.rejects(() => new KukuClient(config, changedActivity).inspect(), { code: 'PAGE_CHANGED' })

    const changedState = fakeTransport((options) => {
        const path = new URL(options.url).pathname
        if (path === '/api/genflowpro/settings/profile') return profile()
        if (path === '/act/api/conf') return activity()
        return { status: 200, headers: {}, data: { errno: 0, data: { signed_today: 'yes' } } }
    })
    await assert.rejects(() => new KukuClient(config, changedState).inspect(), { code: 'UNKNOWN_STATE' })
})
