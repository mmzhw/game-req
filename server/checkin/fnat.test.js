import test from 'node:test'
import assert from 'node:assert/strict'
import { captchaFailure, FnatClient, FNAT_SITE, parseFnatPage } from './fnat.js'

const config = { account: 'example', password: 'private-password', allowInsecureLogin: true }
const sessionId = 'test-session'
const page = '<p class="user-name mb-0">example</p><h6>您今天还没有签到哦</h6><p>总计已签到 86 天</p><script>const csrf_token = "abc123def456";</script>'

test('FNAT checks the active account', () => {
    assert.throws(() => parseFnatPage(page, 'another'), { code: 'ACCOUNT_MISMATCH' })
    assert.equal(parseFnatPage(page, config.account).counters.lxtdays, 86)
})

test('FNAT maps safe GeeTest diagnostics to actionable errors', () => {
    assert.equal(captchaFailure('{"code":"DEPENDENCY","kind":"ImportError"}\n').code, 'CAPTCHA_DEPENDENCY')
    assert.equal(captchaFailure('{"code":"RATE_LIMIT","kind":"RequestRateLimited"}\n').code, 'CAPTCHA_RATE_LIMIT')
    assert.equal(captchaFailure('{"code":"NETWORK","kind":"RequestFailed"}\n').code, 'CAPTCHA_NETWORK')
    const unsolved = captchaFailure('internal detail that must not escape\n{"code":"UNSOLVED","kind":"GeeTestSolveFailed"}\n')
    assert.equal(unsolved.code, 'CAPTCHA_FAILED')
    assert.match(unsolved.message, /4 次/)
    assert.doesNotMatch(unsolved.message, /internal detail/)
})

test('FNAT prepares a fresh CSRF value and reserves one write before submitting', async () => {
    const paths = []
    const client = new FnatClient(config, {
        async get(url, options) {
            paths.push(new URL(url).pathname)
            assert.equal(options.maxRedirects, 0)
            assert.equal(options.headers.Cookie, `PHPSESSID=${sessionId}`)
            if (paths.length === 3) assert.equal(options.params.csrf, 'abc123def456')
            return { status: 200, data: paths.length === 3 ? { code: 200 } : page }
        }
    }, undefined, sessionId)
    const result = await client.execute({ beforePost: async () => paths.push('reserved') })
    assert.deepEqual(paths, ['/console/Sign', 'reserved', '/console/Signc/Sign'])
    assert.equal(result.status, 'success')
})

test('FNAT does not submit when automatic login fails or the page is already signed', async () => {
    const expired = new FnatClient(config, { get: async () => ({ status: 302, headers: { location: '/auth/login/' } }) }, undefined, sessionId)
    const beforePost = async () => assert.fail('must not reserve a submission')
    await assert.rejects(() => expired.execute({ beforePost }), { code: 'LOGIN_CHANGED' })
    const signed = new FnatClient(config, { get: async () => ({ status: 200, data: page.replace('您今天还没有签到哦', '您今天已经签到') }) }, undefined, sessionId)
    assert.equal((await signed.execute({ beforePost })).status, 'skipped')
})

test('FNAT requires a password and explicit consent even if a session exists', async () => {
    const transport = { get: async () => assert.fail('must not contact FNAT') }
    const missing = new FnatClient({ account: config.account, cookie: `PHPSESSID=${sessionId}` }, transport)
    await assert.rejects(() => missing.inspect(), { code: 'CONFIG_INVALID' })
    const declined = new FnatClient({ ...config, allowInsecureLogin: false }, transport, undefined, sessionId)
    await assert.rejects(() => declined.inspect(), { code: 'INSECURE_LOGIN_DISABLED' })
})

async function checkPasswordLogin(cachedSession) {
    const calls = []
    const transport = {
        async get(url, options) {
            assert.match(options.headers['User-Agent'], /Chrome\/144/)
            calls.push({ method: 'GET', url, cookie: options.headers.Cookie || '' })
            if (url === FNAT_SITE + '/console/Sign' && options.headers.Cookie === 'PHPSESSID=expired-session') {
                return { status: 200, data: '<form id="loginForm">' }
            }
            if (url === 'https://frp.fnat.cc/auth/login') {
                return { status: 301, headers: { location: 'http://frp.fnat.cc/auth/login/' } }
            }
            if (url === 'http://frp.fnat.cc/auth/login/') {
                return { status: 200, headers: { 'set-cookie': ['PHPSESSID=anonymous-session; path=/'] }, data: '<form id="loginForm"></form><script>var geetestData={gt: "09abc63504b453c349cacd7169b9fc6b"}</script>' }
            }
            return { status: 200, headers: {}, data: page }
        },
        async post(url, body, options) {
            assert.match(options.headers['User-Agent'], /Chrome\/144/)
            calls.push({ method: 'POST', url, body, cookie: options.headers.Cookie || '' })
            return { status: 302, headers: { location: './?status=200', 'set-cookie': ['PHPSESSID=logged-in-session; path=/'] } }
        }
    }
    let solves = 0
    const client = new FnatClient(config, transport, async (captchaId) => {
        solves++
        assert.equal(captchaId, '09abc63504b453c349cacd7169b9fc6b')
        return { captcha_id: captchaId, lot_number: 'lot-number', pass_token: 'pass-token' }
    }, cachedSession)
    const inspected = await client.inspect()
    assert.equal(inspected.account, 'example')
    assert.equal(solves, 1)
    assert.equal(client.cookieHeader(), 'PHPSESSID=logged-in-session')
    const login = calls.find((item) => item.method === 'POST')
    const fields = new URLSearchParams(login.body)
    assert.equal(fields.get('username'), 'example')
    assert.equal(fields.get('password'), 'private-password')
    assert.equal(fields.get('geetest_validate'), 'lot-number')
    assert.equal(login.cookie, 'PHPSESSID=anonymous-session')
    assert.equal(calls.at(-1).cookie, 'PHPSESSID=logged-in-session')
    assert.equal(calls.find((item) => item.url === FNAT_SITE + '/auth/login').cookie, '')
    assert.equal(calls[0].cookie, cachedSession ? 'PHPSESSID=expired-session' : '')
}

test('FNAT logs in with the password when the session is missing', () => checkPasswordLogin())
test('FNAT logs in with the password again when the session expires', () => checkPasswordLogin('expired-session'))

const free = { id: '1', cost_type: 'free', cost_amount: '0.00', daily_limit: '1', user_daily_count: 0, can_draw: true, prizes: [{}] }
const paid = { ...free, id: '2', cost_type: 'balance', cost_amount: '10.00' }
function lotteryClient(configs, post, html = page) {
    return new FnatClient(config, {
        async get(url, options) {
            if (new URL(url).pathname === '/console/Lottery') return { status: 200, data: html }
            if (new URL(url).pathname === '/auth/login') return { status: 302, headers: { location: '/unrecognized' } }
            assert.equal(new URL(url).pathname, '/api/lottery.php')
            assert.deepEqual(options.params, { action: 'get_lottery_info' })
            return { status: 200, data: { success: true, data: { configs } } }
        },
        post
    }, undefined, sessionId)
}

test('FNAT submits the verified free wheel exactly once, after reserving', async () => {
    let reserved = false
    let posts = 0
    const client = lotteryClient([paid, free], async (url, body, options) => {
        assert.equal(reserved, true)
        posts++
        assert.equal(new URL(url).pathname, '/api/lottery.php')
        assert.deepEqual([...body], [['action', 'draw'], ['lottery_id', '1']])
        assert.equal(options.maxRedirects, 0)
        return { status: 200, data: { success: true, data: { prize: { name: '10 金币' }, private: 'do-not-record' } } }
    })
    assert.match((await client.draw({ beforePost: async () => { reserved = true } })).message, /10 金币/)
    assert.equal(posts, 1)
    assert.match(JSON.stringify(client.submissionTrace), /do-not-record/)
    assert.doesNotMatch(JSON.stringify(client.submissionTrace), /test-session/)
})

test('FNAT never reserves exhausted, paid-only, ambiguous, or unauthorized draws', async () => {
    const never = () => assert.fail('must not reserve or submit')
    const hooks = { beforePost: never }
    assert.equal((await lotteryClient([{ ...free, user_daily_count: 1 }, paid], never).draw(hooks)).status, 'skipped')
    for (const configs of [[paid], [free, { ...paid, id: '1' }], [{ ...free, cost_amount: '0.10' }], [{ ...free, daily_limit: 0 }]]) {
        await assert.rejects(() => lotteryClient(configs, never).draw(hooks), { code: 'LOTTERY_UNKNOWN' })
    }
    await assert.rejects(() => lotteryClient([free], never, page.replace('>example<', '>other<')).draw(hooks), { code: 'ACCOUNT_MISMATCH' })
    await assert.rejects(() => lotteryClient([free], never, '<form id="loginForm">').draw(hooks), { code: 'LOGIN_CHANGED' })
})
