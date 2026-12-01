import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CheckinService } from './service.js'
import {
    QdTaskFallback,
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

test('driver community maps an initialization HTTP 403 to a human-verification error', async () => {
    const client = new XsijisheClient({ account: 'driver', cookie: xsCookie }, transport(async () => ({ status: 403, headers: { 'cf-ray': 'test-ray' }, data: '' })))
    await assert.rejects(() => client.inspect(), (error) => {
        assert.equal(error.code, 'ACCESS_BLOCKED')
        assert.equal(error.inspectionDiagnostic.stage, '初始化司机社会话')
        assert.equal(error.inspectionDiagnostic.upstreamStatus, 403)
        return true
    })
})

test('driver community QD fallback keeps inspection passive and reserves before one official task run', async () => {
    const config = {
        account: 'driver',
        cookie: xsCookie,
        qdFallbackEnabled: true,
        qdUrl: 'https://qd.example.com/',
        qdTaskId: '17',
        qdEmail: 'member@example.com',
        qdPassword: 'private-qd-password'
    }
    const primary = transport(async () => ({ status: 403, headers: { 'cf-ray': 'test-ray' }, data: '' }))
    const calls = []
    const qdTransport = transport(async ({ method, url, data }) => {
        const pathname = new URL(url).pathname
        calls.push(`${method} ${pathname}`)
        if (pathname === '/login') {
            const fields = new URLSearchParams(data)
            assert.equal(fields.get('email'), 'member@example.com')
            assert.equal(fields.get('password'), 'private-qd-password')
            return { status: 302, headers: { location: '/my/' }, data: '' }
        }
        if (pathname.endsWith('/edit')) return { status: 200, headers: {}, data: '<title>修改任务</title><option>司机社（每日签到）</option>' }
        if (pathname.endsWith('/run')) return { status: 200, headers: {}, data: '<h1 class="alert alert-success text-center">运行成功</h1>' }
        assert.fail(`unexpected QD path: ${pathname}`)
    })
    qdTransport.close = () => calls.push('closed')

    const inspected = await new XsijisheClient(config, primary, qdTransport).inspect()
    assert.equal(inspected.signed, null)
    assert.match(inspected.message, /检查不会登录或运行任务/)
    assert.deepEqual(calls, [])

    const timeout = new Error('connect ETIMEDOUT')
    timeout.code = 'ETIMEDOUT'
    const networkInspected = await new XsijisheClient(config, transport(async () => { throw timeout }), qdTransport).inspect()
    assert.equal(networkInspected.signed, null)
    assert.match(networkInspected.message, /网络不可达/)
    assert.deepEqual(calls, [])

    const client = new XsijisheClient(config, primary, qdTransport)
    const result = await client.execute({ beforePost: async () => calls.push('reserved') })
    assert.equal(result.status, 'success')
    assert.deepEqual(calls, ['POST /login', 'GET /task/17/edit', 'reserved', 'POST /task/17/run'])
    assert.equal(client.submissionTrace.request.url, 'qd-fallback://task/run')
    assert.doesNotMatch(JSON.stringify({ diagnostics: client.diagnostics, trace: client.submissionTrace, result }), /private-qd-password|member@example\.com|qd\.example\.com|\/17/)
})

test('QD fallback fails closed on foreign redirects and non-official success text', async () => {
    const config = { qdUrl: 'https://qd.example.com/', qdTaskId: '17', qdEmail: 'member@example.com', qdPassword: 'secret' }
    const foreign = new QdTaskFallback(config, transport(async () => ({ status: 302, headers: { location: 'https://attacker.example/my/' }, data: '' })))
    await assert.rejects(() => foreign.validate(), { code: 'QD_FALLBACK_LOGIN' })

    for (const body of ['<div>运行成功</div>', '<h1 class="alert alert-danger text-center">运行失败</h1>', '<h1 class="alert alert-success text-center">运行成功</h1><h1 class="alert alert-danger text-center">运行失败</h1>']) {
        const client = new QdTaskFallback(config, transport(async ({ url }) => {
            const pathname = new URL(url).pathname
            if (pathname === '/login') return { status: 302, headers: { location: '/my/' }, data: '' }
            if (pathname.endsWith('/edit')) return { status: 200, headers: {}, data: '<title>修改任务</title><option>司机社（每日签到）</option>' }
            return { status: 200, headers: {}, data: body }
        }))
        await assert.rejects(() => client.run(), { code: 'QD_FALLBACK_FAILED' })
    }
})

test('driver community QD fallback credentials stay out of state responses', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-xsijishe-qd-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const service = await new CheckinService({
        dataDir,
        site: { id: 'xsijishe', name: '司机社', url: 'https://xsijishe.net', requiresFingerprint: false, supportsQdFallback: true, parseCookie: parseXsijisheCookie },
        clientFactory: () => ({ close() {} })
    }).init()
    const state = await service.saveConfig({ enabled: true, time: '08:00', scheduleMode: 'fixed', account: 'driver', cookie: '', proxy: '', qdFallbackEnabled: true, qdUrl: 'https://qd.example.com/', qdTaskId: '17', qdEmail: 'member@example.com', qdPassword: 'private-qd-password' })
    assert.equal(state.config.credentialsReady, true)
    assert.equal(state.config.qdFallbackReady, true)
    assert.equal(state.config.hasQdConfig, true)
    assert.equal(state.config.hasQdPassword, true)
    assert.doesNotMatch(JSON.stringify(state), /private-qd-password|member@example\.com|qd\.example\.com|"17"/)
    const preserved = await service.saveConfig({ enabled: true, time: '08:00', scheduleMode: 'fixed', account: 'driver', cookie: '', proxy: '', qdFallbackEnabled: true, qdUrl: '', qdTaskId: '', qdEmail: '', qdPassword: '' })
    assert.equal(preserved.config.qdFallbackReady, true)
    await assert.rejects(() => service.saveConfig({ enabled: true, time: '08:00', scheduleMode: 'fixed', account: 'driver', cookie: '', proxy: '', qdFallbackEnabled: true, qdUrl: 'https://other-qd.example.com/', qdTaskId: '', qdEmail: '', qdPassword: '' }), { code: 'CONFIG_INVALID' })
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
    const currentUnsigned = '<table><th>累计签到</th><td>0</td></table><a href="plugin.php?id=fx_checkin:checkin&formhash=abc123">签到</a><h5>我的签到</h5><span class="label">今天未签到</span><ul><li>连签:<span>1</span>天,累计:<span>1122</span>天</li></ul>'
    const signed = '<a href="member.php?mod=logging&amp;action=logout">退出</a><script>window.chat={"loginUrl":"member.php?mod=logging&action=login"}</script><p>累计签到 <b>18</b></p><p>已连续签到 <b>5</b></p>'
    const loggedOut = '<a href="member.php?mod=logging&amp;action=login">登录</a>'
    assert.equal(parseWnflbPage(unsigned, 'member').signed, false)
    assert.deepEqual(parseWnflbPage(currentUnsigned, 'member'), { account: 'member', signed: false, formhash: 'abc123', counters: { lxtdays: 1122, lxdays: 1 } })
    assert.equal(parseWnflbPage(signed, 'member').signed, true)
    assert.throws(() => parseWnflbPage(loggedOut, 'member'), { code: 'SESSION_EXPIRED' })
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

test('VR Play reserves AJAX check-in once, submits the page nonce and confirms by readback', async () => {
    const unsignedBalance = '<script>window.loginRoute="/user-sign"</script><a class="initiate-checkin" form-action="user_checkin" form-data="{&quot;_wpnonce&quot;:&quot;nonce123&quot;}" ed-text="今日已签到">签到</a><div class="flex jsb"><span class="font-bold c-yellow em12">123</span></div>'
    const signedBalance = '<span>今日已签到</span><div class="flex jsb"><span class="font-bold c-yellow em12">128</span></div>'
    const order = []
    let balanceReads = 0
    const client = new VrwanbaClient({ account: 'member', cookie: vrCookie }, transport(async ({ method, url, data, headers }) => {
        const pathname = new URL(url).pathname
        order.push(`${method} ${pathname}`)
        if (pathname.endsWith('admin-ajax.php')) {
            const fields = new URLSearchParams(data)
            assert.equal(fields.get('action'), 'user_checkin')
            assert.equal(fields.get('_wpnonce'), 'nonce123')
            assert.equal(headers.Origin, 'https://www.vrwanba.com')
            assert.equal(headers.Referer, 'https://www.vrwanba.com/user/balance')
            return { status: 200, headers: {}, data: { msg: '签到成功' } }
        }
        return { status: 200, headers: {}, data: balanceReads++ ? signedBalance : unsignedBalance }
    }))
    const result = await client.execute({ beforePost: async () => order.push('reserved') })
    assert.equal(result.status, 'success')
    assert.match(result.message, /当前积分 128/)
    assert.deepEqual(order, ['GET /user/balance', 'reserved', 'POST /wp-admin/admin-ajax.php', 'GET /user/balance'])
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /test-session|nonce123/)
})

test('VR Play fails closed when AJAX does not explicitly confirm check-in', async () => {
    const balance = '<a class="initiate-checkin" form-action="user_checkin" form-data="{&quot;_wpnonce&quot;:&quot;nonce123&quot;}" ed-text="今日已签到">签到</a><div class="flex jsb"><span class="font-bold c-yellow em12">123</span></div>'
    const client = new VrwanbaClient({ account: 'member', cookie: vrCookie }, transport(async ({ url }) => {
        if (new URL(url).pathname.endsWith('admin-ajax.php')) {
            return { status: 200, headers: {}, data: { msg: '环境异常，请刷新页面后稍候再试' } }
        }
        return { status: 200, headers: {}, data: balance }
    }))
    await assert.rejects(
        () => client.execute({ beforePost: async () => {} }),
        (error) => error.code === 'UNCONFIRMED' && /环境异常/.test(error.message)
    )
})

test('VR Play skips an already-signed page without reserving a write', async () => {
    const balance = '<span>今日已签到</span><div class="flex jsb"><span class="font-bold c-yellow em12">128</span></div>'
    const client = new VrwanbaClient({ account: 'member', cookie: vrCookie }, transport(async () => ({ status: 200, headers: {}, data: balance })))
    const result = await client.execute({ beforePost: async () => assert.fail('must not reserve a completed check-in') })
    assert.equal(result.status, 'skipped')
    assert.equal(result.checkinPosts, 0)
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

test('VRMOO maps a token endpoint 403 to an actionable login diagnostic', async () => {
    const client = new VrmooClient({ account: 'mail@example.com', password: 'private-password' }, transport(async () => ({ status: 403, headers: {}, data: { code: 'forbidden' } })))
    await assert.rejects(() => client.inspect(), (error) => {
        assert.equal(error.code, 'LOGIN_REJECTED')
        assert.match(error.message, /登录邮箱和密码/)
        assert.equal(error.inspectionDiagnostic.stage, '登录 VR魔趣网')
        assert.equal(error.inspectionDiagnostic.upstreamStatus, 403)
        return true
    })
    assert.equal(client.diagnostics[0].code, 'HTTP_ERROR')
    assert.equal(client.diagnostics[0].httpStatus, 403)
})
