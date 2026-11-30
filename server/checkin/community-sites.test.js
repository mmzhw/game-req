import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CheckinService } from './service.js'
import {
    VrmooClient,
    VrwanbaClient,
    WnflbClient,
    XsijisheClient,
    parseVrwanbaCookie,
    parseWnflbCookie,
    parseWnflbPage,
    parseXsijisheCookie,
    parseXsijishePage
} from './community-sites.js'

const xsCookie = 'SgL6_2132_auth=test-auth; SgL6_2132_saltkey=test-salt'
const wnCookie = 'abc_2132_auth=test-auth; abc_2132_saltkey=test-salt'
const vrCookie = 'wordpress_logged_in_hash=test-session'

function transport(handler) {
    return { request: handler }
}

test('community Cookie parsers require each site login key and reject unsafe input', () => {
    assert.deepEqual([...parseXsijisheCookie(xsCookie)].map(([key]) => key), ['SgL6_2132_auth', 'SgL6_2132_saltkey'])
    assert.equal([...parseWnflbCookie(wnCookie)].length, 2)
    assert.equal([...parseVrwanbaCookie(vrCookie)][0][0], 'wordpress_logged_in_hash')
    assert.throws(() => parseXsijisheCookie('SgL6_2132_auth=only'), { code: 'COOKIE_INVALID' })
    assert.throws(() => parseWnflbCookie('abc_2132_auth=one; abc_2132_auth=two; abc_2132_saltkey=x'), { code: 'COOKIE_INVALID' })
    assert.throws(() => parseVrwanbaCookie('wordpress_logged_in_hash=x\r\nInjected: yes'), { code: 'COOKIE_INVALID' })
})

test('driver community page parser fails closed and checks the configured account', () => {
    const unsigned = '<a class="author">driver</a><p>您今天还没有签到</p><input name="formhash" value="a1b2c3d4">'
    assert.equal(parseXsijishePage(unsigned, 'driver').signed, false)
    assert.equal(parseXsijishePage('<a class="author">driver</a><p>您的签到排名：12</p>', 'driver').counters.rank, 12)
    assert.throws(() => parseXsijishePage(unsigned, 'other'), { code: 'ACCOUNT_MISMATCH' })
    assert.throws(() => parseXsijishePage('<title>Just a moment...</title>', 'driver'), { code: 'ACCESS_BLOCKED' })
})

test('driver community reserves its single write and confirms by readback', async () => {
    const client = new XsijisheClient({ account: 'driver', cookie: xsCookie })
    const pages = [
        { account: 'driver', signed: false, formhash: 'abcd1234', counters: null },
        { account: 'driver', signed: true, formhash: null, counters: { rank: 8 } }
    ]
    const order = []
    client.page = async () => pages.shift()
    client.request = async (method, requestPath) => {
        order.push(`${method} ${requestPath}`)
        return { status: 200, headers: {}, data: '' }
    }
    const result = await client.execute({ beforePost: async () => order.push('reserved') })
    assert.equal(result.status, 'success')
    assert.equal(order[0], 'reserved')
    assert.match(order[1], /operation=qiandao/)
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /test-auth|test-salt|abcd1234/)
})

test('welfare client extracts formhash, reserves once, submits and confirms counters', async () => {
    const unsigned = '<a href="x?formhash=abc123">签到</a><p>今天签到了吗？</p>'
    const signed = '<p>累计签到 <b>18</b></p><p>已连续签到 <b>5</b></p>'
    assert.equal(parseWnflbPage(unsigned, 'member').signed, false)
    const order = []
    let reads = 0
    const client = new WnflbClient({ account: 'member', cookie: wnCookie }, transport(async ({ method, url }) => {
        const parsed = new URL(url)
        order.push(`${method} ${parsed.pathname}${parsed.search}`)
        if (parsed.search.includes('fx_checkin%3Acheckin')) return { status: 200, headers: {}, data: 'ok' }
        return { status: 200, headers: {}, data: reads++ ? signed : unsigned }
    }))
    const result = await client.execute({ beforePost: async () => order.push('reserved') })
    assert.equal(result.status, 'success')
    assert.equal(result.after.lxtdays, 18)
    assert.equal(order.filter((item) => item === 'reserved').length, 1)
    assert.match(order[2], /fx_checkin%3Acheckin/)
})

test('VRMOO uses HTTPS password login, one mission write and a verified readback', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
    const order = []
    let stateReads = 0
    const client = new VrmooClient({ account: 'mail@example.com', password: 'private-password' }, transport(async ({ method, url, data, headers }) => {
        const pathname = new URL(url).pathname
        order.push(`${method} ${pathname}`)
        if (pathname.endsWith('/token')) {
            assert.match(data, /password=private-password/)
            return { status: 200, headers: {}, data: { token: 't'.repeat(24), name: 'member' } }
        }
        assert.equal(headers.Authorization, `Bearer ${'t'.repeat(24)}`)
        if (pathname.endsWith('/getUserMission')) return { status: 200, headers: {}, data: { date: stateReads++ ? today : '2000-01-01', credit: 4, my_credit: 88 } }
        return { status: 200, headers: {}, data: { credit: 4 } }
    }))
    const result = await client.execute({ beforePost: async () => order.push('reserved') })
    assert.equal(result.status, 'success')
    assert.deepEqual(order.map((item) => item.replace(/^\w+ /, '')), ['/wp-json/jwt-auth/v1/token', '/wp-json/b2/v1/getUserMission', 'reserved', '/wp-json/b2/v1/userMission', '/wp-json/b2/v1/getUserMission'])
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /private-password|tttttttt/)
})

test('VR Play reserves AJAX check-in once and reads the points page again', async () => {
    const balance = '<div class="flex jsb"><span class="font-bold c-yellow em12">123</span></div>'
    const order = []
    const client = new VrwanbaClient({ account: 'member', cookie: vrCookie }, transport(async ({ method, url, data }) => {
        const pathname = new URL(url).pathname
        order.push(`${method} ${pathname}`)
        if (pathname.endsWith('admin-ajax.php')) {
            assert.equal(data, 'action=user_checkin')
            return { status: 200, headers: {}, data: { msg: '签到成功' } }
        }
        return { status: 200, headers: {}, data: balance }
    }))
    const result = await client.execute({ beforePost: async () => order.push('reserved') })
    assert.equal(result.status, 'success')
    assert.deepEqual(order, ['GET /user/balance', 'reserved', 'POST /wp-admin/admin-ajax.php', 'GET /user/balance'])
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /test-session/)
})

test('password-only HTTPS provider does not require FNAT insecure-login consent', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-vrmoo-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const service = await new CheckinService({
        dataDir,
        site: { id: 'vrmoo', name: 'VR魔趣网', url: 'https://www.vrmoo.net', supportsPassword: true, passwordOnly: true, requiresInsecureLogin: false, requiresFingerprint: false },
        clientFactory: () => ({ close() {} })
    }).init()
    const state = await service.saveConfig({ enabled: true, account: 'mail@example.com', password: 'private-password', scheduleMode: 'fixed', time: '08:00' })
    assert.equal(state.config.authMode, 'password')
    assert.equal(state.config.allowInsecureLogin, false)
    assert.equal(state.config.credentialsReady, true)
})
