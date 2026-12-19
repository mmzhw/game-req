import axios from 'axios'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { CheckinError } from './laowang.js'
import { transientHttpStatus } from './retry.js'
import { pushExchange, requestTrace, sentFields, traceData, visibleHeaders } from './request-log.js'

export const FNAT_SITE = 'https://frp.fnat.cc'
const PAGE = '/console/Sign'
const LOTTERY_PAGE = '/console/Lottery'
const LOTTERY_API = '/api/lottery.php'
const LOGIN_START = FNAT_SITE + '/auth/login'
const LOGIN_PAGE = 'http://frp.fnat.cc/auth/login/'
const LOGIN_SUBMIT = 'http://frp.fnat.cc/auth/login/login?r_u=%2F'
const SOLVER = fileURLToPath(new URL('./geetest_solver.py', import.meta.url))
const FNAT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36'
const brief = (value, limit = 400) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
    return text.length > limit ? text.slice(0, limit) + '…' : text
}

export function captchaFailure(stderr) {
    let detail = null
    for (const line of String(stderr || '').trim().split(/\r?\n/).reverse()) {
        try {
            const value = JSON.parse(line)
            if (value && typeof value.code === 'string') {
                detail = value
                break
            }
        } catch {}
    }
    const code = detail?.code
    if (code === 'DEPENDENCY' || String(stderr).includes('ModuleNotFoundError')) {
        return new CheckinError('CAPTCHA_DEPENDENCY', 'FNAT 自动登录缺少 GeeTest 完整依赖，请更新服务镜像')
    }
    if (code === 'RATE_LIMIT') return new CheckinError('CAPTCHA_RATE_LIMIT', 'GeeTest 暂时限制验证码请求，请稍后重试或配置可用代理')
    if (code === 'NETWORK') return new CheckinError('CAPTCHA_NETWORK', 'FNAT 验证码服务连接失败，请检查容器网络或代理')
    if (code === 'UNSOLVED') return new CheckinError('CAPTCHA_FAILED', 'FNAT 人机验证未通过，已自动尝试 4 次')
    return new CheckinError('CAPTCHA_RUNTIME', 'FNAT 自动登录组件运行失败，请检查 Python 与 PyPasser')
}

export function solveFnatCaptcha(captchaId, proxy) {
    return new Promise((resolve, reject) => {
        const command = process.env.FNAT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
        const child = spawn(command, [SOLVER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
            child.kill()
            reject(new CheckinError('CAPTCHA_TIMEOUT', 'FNAT 验证码求解超时'))
        }, 160000)
        child.stdout.on('data', (chunk) => {
            stdout += chunk
            if (stdout.length > 65536) child.kill()
        })
        child.stderr.on('data', (chunk) => {
            stderr += chunk
            if (stderr.length > 8192) child.kill()
        })
        child.on('error', () => {
            clearTimeout(timer)
            reject(new CheckinError('CAPTCHA_RUNTIME', 'FNAT 自动登录组件不可用，请检查 Python 与 PyPasser'))
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            if (code !== 0) {
                reject(captchaFailure(stderr))
                return
            }
            try {
                const value = JSON.parse(stdout)
                if (!value.captcha_id || !value.lot_number || !value.pass_token) throw new Error()
                resolve(value)
            } catch {
                reject(new CheckinError('CAPTCHA_FAILED', 'FNAT 人机验证返回格式异常'))
            }
        })
        child.stdin.end(JSON.stringify({ captchaId, proxy, userAgent: FNAT_USER_AGENT }))
    })
}

const isLoginPage = (html) => typeof html === 'string' && /id=["']loginForm["']/i.test(html)
const expiredSession = () => new CheckinError('SESSION_EXPIRED', 'FNAT 登录态已失效，请检查账号密码配置后重试')

function assertAccount(html, account) {
    if (isLoginPage(html)) throw expiredSession()
    if (typeof html !== 'string') throw new CheckinError('UNKNOWN_PAGE', '未能识别 FNAT 登录页面信息')
    const name = html.match(/<p\b[^>]*\bclass=["'][^"']*\buser-name\b[^"']*["'][^>]*>([^<]+)<\/p>/i)?.[1].trim()
    if (!name) throw new CheckinError('UNKNOWN_PAGE', '未能识别 FNAT 登录页面信息')
    if (name !== account) throw new CheckinError('ACCOUNT_MISMATCH', 'FNAT 登录账号与配置不一致')
}

export function parseFnatPage(html, account) {
    assertAccount(html, account)
    const unsigned = /您今天还没有签到哦/.test(html)
    const signed = /<h6\b[^>]*>[\s\S]{0,90}?(?:今日已签到|您今天已经签到|您今天已签到|今日签到已完成)/.test(html)
    if (signed === unsigned) throw new CheckinError('UNKNOWN_STATE', '未能确认 FNAT 今日签到状态')
    const csrf = html.match(/\bconst\s+csrf_token\s*=\s*(['"])([A-Za-z0-9_-]{8,256})\1/)?.[2]
    if (unsigned && !csrf) throw new CheckinError('CSRF_MISSING', '未获取到 FNAT 签到页面的验证字段')
    const days = html.match(/总计已签到\s*(\d+)\s*天/)
    return { account, signed, csrf, counters: days ? { lxtdays: Number(days[1]) } : null }
}

export class FnatClient {
    constructor(config, transport = axios, captchaSolver = solveFnatCaptcha, sessionId) {
        this.config = config
        this.sessionId = sessionId
        this.agent = config.proxy ? new HttpsProxyAgent(config.proxy) : undefined
        this.transport = transport
        this.captchaSolver = captchaSolver
        this.exchanges = []
        this.submissionTrace = null
    }
    cookieHeader() {
        return this.sessionId ? 'PHPSESSID=' + this.sessionId : ''
    }
    close() {
        this.agent?.destroy()
    }
    async get(path, options = {}) {
        return this.request('get', path, options)
    }
    updateCookies(response) {
        for (const item of response.headers?.['set-cookie'] || []) {
            const first = item.split(';')[0]
            const index = first.indexOf('=')
            if (index < 1 || first.slice(0, index) !== 'PHPSESSID') continue
            const value = first.slice(index + 1)
            if (/^[A-Za-z0-9,-]{0,256}$/.test(value)) this.sessionId = value || undefined
        }
    }
    async send(method, url, options = {}, body) {
        const cookie = this.cookieHeader()
        const contentType = options.headers?.['Content-Type'] || options.headers?.['content-type'] || null
        const exchange = pushExchange(this, {
            step: options.step || null,
            request: requestTrace({
                method, url, contentType,
                headers: visibleHeaders(options.headers || {}),
                fields: options.includeBody === false ? [] : sentFields(method.toUpperCase(), url, body),
                body: options.includeBody === false || typeof body !== 'string' ? undefined : body
            })
        })
        const requestOptions = {
            ...options,
            headers: { 'User-Agent': FNAT_USER_AGENT, ...(cookie ? { Cookie: cookie } : {}), ...(options.headers || {}) },
            maxRedirects: 0,
            maxContentLength: 2 * 1024 * 1024,
            signal: this.config.signal,
            timeout: 30000,
            proxy: false,
            httpAgent: this.agent,
            httpsAgent: this.agent,
            validateStatus: () => true
        }
        let response
        try {
            response = method === 'post'
                ? await this.transport.post(url, body, requestOptions)
                : await this.transport.get(url, requestOptions)
        } catch (error) {
            if (error instanceof CheckinError) throw error
            const message = `FNAT 网络请求失败：${error?.code || error?.name || 'ERROR'} · ${error?.message || String(error)}`
            exchange.error = message
            throw new CheckinError('NETWORK', message)
        }
        this.updateCookies(response)
        exchange.response = {
            status: response.status,
            location: response.headers?.location || null,
            contentType: response.headers?.['content-type'] || null,
            headers: visibleHeaders(response.headers || {}),
            body: traceData(response.data, response.headers?.['content-type'])
        }
        if (transientHttpStatus(response.status)) {
            throw Object.assign(new CheckinError('HTTP_ERROR', `FNAT 返回 HTTP ${response.status}`), { httpStatus: response.status })
        }
        return response
    }
    async request(method, path, options = {}, body) {
        const response = await this.send(method, FNAT_SITE + path, {
            ...options,
            headers: { Referer: FNAT_SITE + PAGE, ...(options.headers || {}) }
        }, body)
        if (this.submissionTrace && !this.submissionTrace.response) {
            const exchange = [...this.exchanges].reverse().find((item) => item.response)
            if (exchange) this.submissionTrace.response = exchange.response
        }
        if (response.status === 401 || (response.status >= 300 && response.status < 400 && String(response.headers?.location).includes('/auth/login'))) {
            throw expiredSession()
        }
        if (response.status !== 200) throw new CheckinError('HTTP_ERROR', `FNAT 返回 HTTP ${response.status}`)
        return response.data
    }
    async login() {
        this.sessionId = undefined
        const start = await this.send('get', LOGIN_START)
        if (start.status !== 301 || start.headers?.location !== LOGIN_PAGE) throw new CheckinError('LOGIN_CHANGED', 'FNAT 登录入口跳转发生变化，已停止自动登录')
        const page = await this.send('get', LOGIN_PAGE, { headers: { Referer: LOGIN_START } })
        if (page.status !== 200 || typeof page.data !== 'string') throw new CheckinError('LOGIN_CHANGED', '无法读取 FNAT 登录页面')
        const captchaId = page.data.match(/\bgt:\s*['"]([a-f0-9]{32})['"]/i)?.[1]
        if (!captchaId || !/id=["']loginForm["']/i.test(page.data)) throw new CheckinError('LOGIN_CHANGED', '未识别到 FNAT 登录验证参数')
        const verification = await this.captchaSolver(captchaId, this.config.proxy)
        const form = new URLSearchParams({
            username: this.config.account,
            password: this.config.password,
            geetest_challenge: verification.captcha_id,
            geetest_validate: verification.lot_number,
            geetest_seccode: verification.pass_token
        }).toString()
        const submitted = await this.send('post', LOGIN_SUBMIT, {
            includeBody: false,
            headers: {
                Referer: LOGIN_PAGE,
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        }, form)
        const location = String(submitted.headers?.location || '')
        let loginSucceeded = false
        try {
            const redirected = new URL(location, LOGIN_SUBMIT)
            loginSucceeded = redirected.searchParams.get('status') === '200' || redirected.pathname.startsWith('/console/')
        } catch {
            loginSucceeded = false
        }
        if (submitted.status !== 302 || !loginSucceeded) throw new CheckinError('LOGIN_FAILED', `FNAT 登录失败：HTTP ${submitted.status}${location ? ' · Location: ' + location : ''}`)
        if (!this.sessionId) throw new CheckinError('LOGIN_FAILED', 'FNAT 登录后未返回有效会话')
    }
    async authenticatedGet(path, options = {}) {
        if (!this.config.account || !this.config.password) throw new CheckinError('CONFIG_INVALID', '请先保存 FNAT 账号和密码')
        if (this.config.allowInsecureLogin !== true) throw new CheckinError('INSECURE_LOGIN_DISABLED', 'FNAT 登录会降级到 HTTP，请先确认风险后启用账号密码登录')
        const load = async () => {
            const page = await this.get(path, options)
            if (isLoginPage(page)) throw expiredSession()
            return page
        }
        if (!this.sessionId) {
            await this.login()
            return load()
        }
        try {
            return await load()
        } catch (error) {
            if (!(error instanceof CheckinError) || error.code !== 'SESSION_EXPIRED') throw error
            await this.login()
            return load()
        }
    }
    async page() {
        return parseFnatPage(await this.authenticatedGet(PAGE), this.config.account)
    }
    async inspect() {
        const { account, signed, counters } = await this.page()
        return { account, signed, counters }
    }
    async draw({ beforePost }) {
        const headers = { Referer: FNAT_SITE + LOTTERY_PAGE }
        assertAccount(await this.authenticatedGet(LOTTERY_PAGE, { headers }), this.config.account)
        const result = await this.get(LOTTERY_API, { headers, params: { action: 'get_lottery_info' } })
        const configs = result?.data?.configs
        const free = Array.isArray(configs) ? configs.filter((config) => config?.cost_type === 'free') : []
        const wheel = free[0]
        const id = String(wheel?.id)
        const integer = (value) => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value))
        if (result?.success !== true || free.length !== 1 || !/^[1-9]\d*$/.test(id) ||
            configs.filter((config) => String(config?.id) === id).length !== 1 ||
            !/^0(?:\.0+)?$/.test(String(wheel.cost_amount)) || !integer(wheel.daily_limit) ||
            Number(wheel.daily_limit) < 1 || !integer(wheel.user_daily_count)) {
            throw new CheckinError('LOTTERY_UNKNOWN', '无法确认零费用转盘和当日配额，已停止抽奖')
        }
        if (Number(wheel.user_daily_count) >= Number(wheel.daily_limit)) {
            return { status: 'skipped', message: 'FNAT 今日免费次数已用完', checkinPosts: 0 }
        }
        if (wheel.can_draw !== true || !Array.isArray(wheel.prizes) || wheel.prizes.length === 0) {
            throw new CheckinError('LOTTERY_UNAVAILABLE', 'FNAT 当前不允许免费抽奖')
        }
        const body = new FormData()
        body.append('action', 'draw')
        body.append('lottery_id', id)
        await beforePost()
        this.submissionTrace = {
            request: { method: 'POST', url: FNAT_SITE + LOTTERY_API, contentType: 'multipart/form-data', fields: ['action=draw', `lottery_id=${id}`] }
        }
        const drawn = await this.request('post', LOTTERY_API, {
            headers: { ...headers, Origin: FNAT_SITE }
        }, body)
        if (drawn?.success === false) {
            return { status: 'failed', message: `FNAT 抽奖未成功：${brief(drawn)}`, checkinPosts: 1 }
        }
        if (drawn?.success !== true || !drawn.data || typeof drawn.data !== 'object') {
            throw new CheckinError('UNCONFIRMED', 'FNAT 未返回可识别的抽奖结果')
        }
        const prize = drawn.data.prize?.name
        return { status: 'success', message: typeof prize === 'string' && prize.trim() ? `FNAT 免费抽奖：${prize.trim()}` : `FNAT 抽奖返回：${brief(drawn)}`, checkinPosts: 1 }
    }
    async execute({ beforePost }) {
        const state = await this.page()
        if (state.signed) return { status: 'skipped', message: 'FNAT 今日已签到', checkinPosts: 0 }
        await beforePost()
        const url = new URL('/console/Signc/Sign', FNAT_SITE)
        url.searchParams.set('csrf', state.csrf)
        this.submissionTrace = {
            request: requestTrace({ method: 'GET', url: url.href, fields: [`csrf=${state.csrf}`], headers: visibleHeaders({ Referer: FNAT_SITE + PAGE, 'X-Requested-With': 'XMLHttpRequest' }) })
        }
        const result = await this.get('/console/Signc/Sign', { params: { csrf: state.csrf }, headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        const code = String(result?.code)
        if (code === '137') return { status: 'failed', message: `FNAT 签到返回：${brief(result)}`, checkinPosts: 1 }
        if (code !== '200') throw Object.assign(new CheckinError('UNCONFIRMED', `FNAT 签到返回：${brief(result)}`), { result })
        return { status: 'success', message: `FNAT 签到返回：${brief(result)}`, checkinPosts: 1 }
    }
}
