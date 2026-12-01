import axios from 'axios'
import { Buffer } from 'node:buffer'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { CheckinError } from './laowang.js'
import { createBrowserHttpTransport } from './browser-http.js'

export const XSIJISHE_SITE = 'https://xsijishe.net'
export const WNFLB_SITE = 'https://www.wnflb2023.com'
export const VRMOO_SITE = 'https://www.vrmoo.net'
export const VRWANBA_SITE = 'https://www.vrwanba.com'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36'
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const COOKIE_VALUE = /^[\x20-\x3A\x3C-\x7E]*$/
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function parseCookies(value) {
    if (typeof value !== 'string' || !value || value.length > 32000 || /[\r\n]/.test(value)) {
        throw new CheckinError('COOKIE_INVALID', 'Cookie 格式不正确')
    }
    const cookies = new Map()
    for (const part of value.split(';')) {
        const index = part.indexOf('=')
        if (index < 1) continue
        const name = part.slice(0, index).trim()
        const item = part.slice(index + 1).trim()
        if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(item)) throw new CheckinError('COOKIE_INVALID', 'Cookie 格式不正确')
        if (cookies.has(name)) throw new CheckinError('COOKIE_INVALID', 'Cookie 中存在重复字段')
        cookies.set(name, item)
    }
    if (!cookies.size || cookies.size > 80) throw new CheckinError('COOKIE_INVALID', 'Cookie 格式不正确')
    return cookies
}

export function parseXsijisheCookie(value) {
    const cookies = parseCookies(value)
    if (!cookies.get('SgL6_2132_auth') || !cookies.get('SgL6_2132_saltkey')) {
        throw new CheckinError('COOKIE_INVALID', '请获取包含司机社 auth 和 saltkey 的完整 Cookie')
    }
    return cookies
}

export function parseWnflbCookie(value) {
    const cookies = parseCookies(value)
    const auth = [...cookies.keys()].find((name) => name.endsWith('_auth'))
    if (!auth || !cookies.get(auth.slice(0, -5) + '_saltkey')) {
        throw new CheckinError('COOKIE_INVALID', '请获取包含万能福利吧 auth 和 saltkey 的完整 Cookie')
    }
    return cookies
}

export function parseVrwanbaCookie(value) {
    const cookies = parseCookies(value)
    if (![...cookies.keys()].some((name) => name.startsWith('wordpress_logged_in_'))) {
        throw new CheckinError('COOKIE_INVALID', '请获取包含 wordpress_logged_in 的 VR玩吧 Cookie')
    }
    return cookies
}

function responseBody(data) {
    const safe = data && typeof data === 'object'
        ? Object.fromEntries(['success', 'code', 'msg', 'message'].filter((key) => ['boolean', 'number', 'string'].includes(typeof data[key])).map((key) => [key, String(data[key]).slice(0, 160)]))
        : null
    const text = safe && Object.keys(safe).length ? JSON.stringify(safe) : ''
    return { bytes: Buffer.byteLength(typeof data === 'string' ? data : JSON.stringify(data ?? '')), kind: text ? 'text' : 'omitted', ...(text ? { text } : {}) }
}

class SiteClient {
    constructor(config, { site, transport = axios, cookieParser = null } = {}) {
        this.config = config
        this.site = site
        this.transport = transport
        this.cookieParser = cookieParser
        this.cookies = cookieParser && config.cookie ? cookieParser(config.cookie) : new Map()
        this.agent = config.proxy ? new HttpsProxyAgent(config.proxy) : undefined
        this.diagnostics = []
    }
    cookieHeader() {
        return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    close() {
        this.transport?.close?.()
        this.agent?.destroy()
    }
    connectionLabel() {
        return this.transport?.connectionLabel?.() || (this.agent ? '代理' : '直连')
    }
    async step(name, task) {
        const started = Date.now()
        try {
            const result = await task()
            this.diagnostics.push({ name, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, outcome: 'ok', ...(Number.isInteger(result?.status) ? { httpStatus: result.status } : {}) })
            return result
        } catch (error) {
            const diagnostic = { name, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, outcome: 'error', code: error instanceof CheckinError ? error.code : 'INTERNAL', ...(Number.isInteger(error?.httpStatus) ? { httpStatus: error.httpStatus } : {}) }
            this.diagnostics.push(diagnostic)
            if (error instanceof CheckinError && !error.inspectionDiagnostic) {
                error.inspectionDiagnostic = {
                    stage: name,
                    durationMs: diagnostic.durationMs,
                    connection: this.connectionLabel(),
                    ...(diagnostic.httpStatus ? { upstreamStatus: diagnostic.httpStatus } : {})
                }
            }
            throw error
        }
    }
    updateCookies(response) {
        for (const item of response.headers?.['set-cookie'] || []) {
            const first = item.split(';')[0]
            const index = first.indexOf('=')
            if (index < 1) continue
            const name = first.slice(0, index).trim()
            const value = first.slice(index + 1).trim()
            if (COOKIE_NAME.test(name) && COOKIE_VALUE.test(value)) this.cookies.set(name, value)
        }
    }
    async request(method, path, { body, headers = {}, params, statuses = [200], referer = this.site + '/' } = {}) {
        const url = new URL(path, this.site)
        if (url.origin !== this.site) throw new CheckinError('REQUEST_INVALID', '签到请求目标不受支持')
        let response
        try {
            response = await this.transport.request({
                method,
                url: url.href,
                data: body,
                params,
                headers: { 'User-Agent': USER_AGENT, Referer: referer, ...(this.cookieHeader() ? { Cookie: this.cookieHeader() } : {}), ...headers },
                signal: this.config.signal,
                timeout: 30000,
                maxRedirects: 0,
                maxContentLength: 2 * 1024 * 1024,
                proxy: false,
                httpAgent: this.agent,
                httpsAgent: this.agent,
                validateStatus: () => true
            })
        } catch (error) {
            throw new CheckinError('NETWORK', error.code === 'ECONNABORTED' ? '站点请求超时' : '无法连接签到站点')
        }
        this.updateCookies(response)
        if (response.status >= 300 && response.status < 400) throw new CheckinError('SESSION_EXPIRED', '登录态已失效，请重新获取登录信息')
        if (!statuses.includes(response.status)) {
            const error = new CheckinError('HTTP_ERROR', `站点返回 HTTP ${response.status}`)
            error.httpStatus = response.status
            throw error
        }
        return response
    }
    reserveTrace(method, path, contentType, fields = []) {
        const url = new URL(path, this.site)
        this.submissionTrace = { request: { method, url: url.origin + url.pathname, contentType, fields } }
    }
    finishTrace(response) {
        this.submissionTrace.response = {
            status: response.status,
            location: response.headers?.location || null,
            contentType: response.headers?.['content-type'] || null,
            body: responseBody(response.data)
        }
    }
}

export function parseXsijishePage(html, account) {
    if (typeof html !== 'string' || /<title>\s*Just a moment/i.test(html)) throw new CheckinError('ACCESS_BLOCKED', '司机社要求人机验证，请在浏览器登录后重新获取完整 Cookie')
    if (!new RegExp(`class=["'][^"']*author[^"']*["'][^>]*>\\s*${escapeRegex(account)}\\s*</a>`, 'i').test(html)) {
        throw new CheckinError('ACCOUNT_MISMATCH', '司机社 Cookie 与配置用户名不一致，或登录态已失效')
    }
    const unsigned = html.includes('您今天还没有签到')
    const rank = html.match(/您的签到排名\s*[:：]\s*(\d+)/)?.[1]
    if (unsigned === !!rank) throw new CheckinError('UNKNOWN_STATE', '未能确认司机社今日签到状态')
    const formhash = unsigned ? html.match(/name=["']formhash["']\s+value=["']([a-f0-9]+)["']/i)?.[1] : null
    if (unsigned && !formhash) throw new CheckinError('CSRF_MISSING', '未获取到司机社签到验证字段')
    return { account, signed: !!rank, formhash, counters: rank ? { rank: Number(rank) } : null }
}

function qdFallbackConfigured(config) {
    return config.qdFallbackEnabled === true && !!config.qdUrl && !!config.qdTaskId && !!config.qdEmail && !!config.qdPassword
}

export class QdTaskFallback {
    constructor(config, transport = null) {
        this.config = config
        this.origin = new URL(config.qdUrl).origin
        this.taskId = String(config.qdTaskId)
        this.transport = transport || createBrowserHttpTransport({ origin: this.origin })
        this.ready = false
    }
    async request(method, pathname, body) {
        try {
            return await this.transport.request({
                method,
                url: new URL(pathname, this.origin).href,
                ...(body === undefined ? {} : { data: body }),
                headers: {
                    Referer: this.origin + '/login',
                    ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' })
                },
                signal: this.config.signal,
                timeout: 60000,
                maxContentLength: 2 * 1024 * 1024
            })
        } catch (error) {
            const wrapped = new CheckinError('QD_FALLBACK_NETWORK', '无法连接 QD 后备服务')
            if (Number.isInteger(error?.httpStatus)) wrapped.httpStatus = error.httpStatus
            throw wrapped
        }
    }
    async validate() {
        const body = new URLSearchParams({ email: this.config.qdEmail, password: this.config.qdPassword }).toString()
        const login = await this.request('POST', '/login', body)
        const location = login.headers?.location || ''
        const redirect = new URL(location || '/login', this.origin)
        if (login.status !== 302 || redirect.origin !== this.origin || redirect.pathname !== '/my/') {
            const error = new CheckinError('QD_FALLBACK_LOGIN', 'QD 后备登录失败，请检查地址、邮箱和密码')
            error.httpStatus = login.status
            throw error
        }
        const task = await this.request('GET', `/task/${encodeURIComponent(this.taskId)}/edit`)
        if (task.status !== 200 || typeof task.data !== 'string' || !/<title>\s*修改任务/i.test(task.data) || !/司机社（每日签到）/.test(task.data)) {
            const error = new CheckinError('QD_FALLBACK_TASK', 'QD 后备任务不存在、无权访问或不是司机社任务')
            error.httpStatus = task.status
            throw error
        }
        this.ready = true
        return task
    }
    async run() {
        if (!this.ready) await this.validate()
        const response = await this.request('POST', `/task/${encodeURIComponent(this.taskId)}/run`, '')
        const successHeading = /<h1\b[^>]*class=["'][^"']*\balert-success\b[^"']*["'][^>]*>\s*运行成功\s*<\/h1>/i
        const failureHeading = /<h1\b[^>]*class=["'][^"']*\balert-danger\b[^"']*["'][^>]*>\s*运行失败\s*<\/h1>/i
        if (response.status !== 200 || typeof response.data !== 'string' || !successHeading.test(response.data) || failureHeading.test(response.data)) {
            const error = new CheckinError('QD_FALLBACK_FAILED', 'QD 后备任务未明确确认执行成功')
            error.httpStatus = response.status
            throw error
        }
        return response
    }
    close() {
        this.transport?.close?.()
    }
}

export class XsijisheClient extends SiteClient {
    constructor(config, transport = null, qdTransport = null) {
        super(config, { site: XSIJISHE_SITE, transport: transport || createBrowserHttpTransport({ origin: XSIJISHE_SITE, proxy: config.proxy }), cookieParser: parseXsijisheCookie })
        this.qdTransport = qdTransport
        this.qdClient = null
        this.qdActive = false
    }
    fallbackConfigured() {
        return qdFallbackConfigured(this.config)
    }
    fallbackEligible(error) {
        if (!(error instanceof CheckinError) || !this.fallbackConfigured()) return false
        if (error.code === 'ACCESS_BLOCKED') return true
        return error.code === 'NETWORK' && error.inspectionDiagnostic?.stage === '初始化司机社会话'
    }
    fallback() {
        if (!this.qdClient) this.qdClient = new QdTaskFallback(this.config, this.qdTransport)
        return this.qdClient
    }
    connectionLabel() {
        return this.qdActive && this.qdClient ? this.qdClient.transport?.connectionLabel?.() || 'QD 后备直连' : super.connectionLabel()
    }
    close() {
        this.qdClient?.close()
        super.close()
    }
    async page(initialize = false) {
        if (initialize) {
            await this.step('初始化司机社会话', async () => {
                const initial = await this.request('GET', '/k_misign-sign.html', { statuses: [200, 403] })
                if (initial.status === 403 || (typeof initial.data === 'string' && /<title>\s*Just a moment/i.test(initial.data))) {
                    const error = new CheckinError('ACCESS_BLOCKED', '司机社要求人机验证，请重新获取 Cookie')
                    if (initial.status === 403) error.httpStatus = 403
                    throw error
                }
                return initial
            })
            await delay(2000)
        }
        return this.step('读取司机社签到状态', async () => {
            const response = await this.request('GET', '/k_misign-sign.html')
            return parseXsijishePage(response.data, this.config.account)
        })
    }
    async validateFallback() {
        this.qdActive = true
        return this.step('验证 QD 后备任务', () => this.fallback().validate())
    }
    async inspect() {
        try {
            const { account, signed, counters } = await this.page(true)
            return { account, signed, counters }
        } catch (error) {
            if (!this.fallbackEligible(error)) throw error
            return { account: this.config.account, signed: null, counters: null, message: '司机社直连被 Cloudflare 阻断或初始化网络不可达；QD 后备已配置，检查不会登录或运行任务' }
        }
    }
    async execute({ beforePost }) {
        let before
        try {
            before = await this.page(true)
        } catch (error) {
            if (!this.fallbackEligible(error)) throw error
            await this.validateFallback()
            await beforePost()
            const fallback = this.fallback()
            this.submissionTrace = { request: { method: 'POST', url: 'qd-fallback://task/run', contentType: 'application/x-www-form-urlencoded', fields: [] } }
            const response = await this.step('执行 QD 后备任务', () => fallback.run())
            this.finishTrace(response)
            return { status: 'success', message: '司机社通过 QD 后备任务执行成功', checkinPosts: 1 }
        }
        if (before.signed) return { status: 'skipped', message: '司机社今日已签到', checkinPosts: 0, before: before.counters }
        await beforePost()
        const path = `/plugin.php?id=k_misign:sign&operation=qiandao&formhash=${encodeURIComponent(before.formhash)}&format=empty&inajax=1&ajaxtarget=JD_sign`
        this.reserveTrace('GET', path, 'none', ['id', 'operation', 'formhash', 'format', 'inajax', 'ajaxtarget'])
        const submitted = await this.request('GET', path, { referer: XSIJISHE_SITE + '/k_misign-sign.html' })
        this.finishTrace(submitted)
        const after = await this.page(false)
        if (!after.signed) throw new CheckinError('UNCONFIRMED', '司机社签到请求已发送，但回查未确认成功')
        return { status: 'success', message: `司机社签到成功，排名 ${after.counters.rank}`, checkinPosts: 1, before: before.counters, after: after.counters }
    }
}

export function parseWnflbPage(html, account) {
    const loginControl = /<(?:a|form)\b[^>]*(?:href|action)=["'][^"']*member\.php\?mod=logging(?:&amp;|&)action=login\b/i
    if (typeof html !== 'string' || /您尚未登录，无法进行此操作/i.test(html) || loginControl.test(html)) throw new CheckinError('SESSION_EXPIRED', '万能福利吧登录态已失效，请重新获取 Cookie')
    const formhash = html.match(/formhash=([a-z0-9]+)/i)?.[1]
    const mine = html.match(/<h5>\s*我的签到\s*<\/h5>[\s\S]{0,1500}?<\/ul>/i)?.[0] || html
    const unsigned = /今天未签到|今天签到了吗？/.test(mine)
    const signedLabel = /(?:今天|今日)已签到/.test(mine)
    const total = mine.match(/(?:累计签到|累计:)(?:\s|<[^>]+>)*(\d+)/)?.[1]
    const days = mine.match(/(?:已连续签到|连签:)(?:\s|<[^>]+>)*(\d+)/)?.[1]
    const signed = signedLabel || (!unsigned && !!total && !!days)
    if (unsigned === signed) throw new CheckinError('UNKNOWN_STATE', '未能确认万能福利吧今日签到状态')
    if (unsigned && !formhash) throw new CheckinError('CSRF_MISSING', '未获取到万能福利吧签到验证字段')
    return { account, signed, formhash, counters: total && days ? { lxtdays: Number(total), lxdays: Number(days) } : null }
}

export class WnflbClient extends SiteClient {
    constructor(config, transport = null) {
        super(config, { site: WNFLB_SITE, transport: transport || createBrowserHttpTransport({ origin: WNFLB_SITE, proxy: config.proxy }), cookieParser: parseWnflbCookie })
    }
    async page() {
        return this.step('读取万能福利吧签到状态', async () => {
            const response = await this.request('GET', '/plugin.php?id=fx_checkin%3Alist')
            return parseWnflbPage(response.data, this.config.account)
        })
    }
    async inspect() {
        const { account, signed, counters } = await this.page()
        return { account, signed, counters }
    }
    async execute({ beforePost }) {
        const before = await this.page()
        if (before.signed) return { status: 'skipped', message: '万能福利吧今日已签到', checkinPosts: 0, before: before.counters }
        await beforePost()
        const path = `/plugin.php?id=fx_checkin%3Acheckin&formhash=${encodeURIComponent(before.formhash)}&${encodeURIComponent(before.formhash)}=&infloat=yes&handlekey=fx_checkin&inajax=1&ajaxtarget=fwin_content_fx_checkin`
        this.reserveTrace('GET', path, 'none', ['id', 'formhash', 'infloat', 'handlekey', 'inajax', 'ajaxtarget'])
        const submitted = await this.request('GET', path, { referer: WNFLB_SITE + '/plugin.php?id=fx_checkin%3Alist' })
        this.finishTrace(submitted)
        const after = await this.page()
        if (!after.signed) throw new CheckinError('UNCONFIRMED', '万能福利吧签到请求已发送，但回查未确认成功')
        return { status: 'success', message: `万能福利吧签到成功，累计 ${after.counters.lxtdays} 天`, checkinPosts: 1, before: before.counters, after: after.counters }
    }
}

function missionData(data) {
    const object = typeof data === 'string' ? (() => { try { return JSON.parse(data) } catch { return null } })() : data
    const candidates = [object, object?.data, object?.mission, object?.data?.mission]
    const value = candidates.find((item) => item && typeof item === 'object' && ('date' in item || 'credit' in item || 'my_credit' in item))
    if (!value) return null
    return { date: String(value.date || ''), credit: Number(value.credit), total: Number(value.my_credit) }
}

export class VrmooClient extends SiteClient {
    constructor(config, transport = axios) {
        super(config, { site: VRMOO_SITE, transport })
    }
    async login() {
        const body = new URLSearchParams({ username: this.config.account, password: this.config.password }).toString()
        let response
        try {
            response = await this.step('登录 VR魔趣网', () => this.request('POST', '/wp-json/jwt-auth/v1/token', { body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))
        } catch (error) {
            if (!(error instanceof CheckinError) || error.code !== 'HTTP_ERROR' || error.httpStatus !== 403) throw error
            const rejected = new CheckinError('LOGIN_REJECTED', 'VR魔趣网拒绝登录（HTTP 403），请填写站点登录邮箱和密码，并确认账号未触发风控')
            rejected.httpStatus = 403
            rejected.inspectionDiagnostic = error.inspectionDiagnostic
            throw rejected
        }
        const token = response.data?.token
        if (typeof token !== 'string' || token.length < 20 || token.length > 8192) throw new CheckinError('LOGIN_FAILED', 'VR魔趣网账号密码登录失败')
        this.token = token
        return { account: this.config.account, displayName: response.data?.name || response.data?.user_display_name || this.config.account }
    }
    async mission(path) {
        if (!this.token) await this.login()
        const stage = path.endsWith('/userMission') ? '提交 VR魔趣网签到' : '读取 VR魔趣网签到状态'
        return this.step(stage, () => this.request('POST', path, { headers: { Authorization: `Bearer ${this.token}` } }))
    }
    async state() {
        const response = await this.mission('/wp-json/b2/v1/getUserMission')
        const mission = missionData(response.data)
        if (!mission) throw new CheckinError('UNKNOWN_STATE', '未能读取 VR魔趣网签到状态')
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
        return { account: this.config.account, signed: mission.date.includes(today), counters: null, mission }
    }
    async inspect() {
        const { account, signed, counters } = await this.state()
        return { account, signed, counters }
    }
    async execute({ beforePost }) {
        const before = await this.state()
        if (before.signed) return { status: 'skipped', message: 'VR魔趣网今日已签到', checkinPosts: 0 }
        await beforePost()
        this.reserveTrace('POST', '/wp-json/b2/v1/userMission', 'none', [])
        const submitted = await this.mission('/wp-json/b2/v1/userMission')
        this.finishTrace(submitted)
        const after = await this.state()
        if (!after.signed) throw new CheckinError('UNCONFIRMED', 'VR魔趣网签到请求已发送，但回查未确认成功')
        const reward = Number.isFinite(after.mission.credit) ? `，获得 ${after.mission.credit} 积分` : ''
        return { status: 'success', message: `VR魔趣网签到成功${reward}`, checkinPosts: 1 }
    }
}

function parseVrwanbaBalance(html, account) {
    if (typeof html !== 'string' || /登录后可见|name=["']log["']/i.test(html)) throw new CheckinError('SESSION_EXPIRED', 'VR玩吧登录态已失效，请重新获取 Cookie')
    const points = html.match(/<div class=["']flex jsb["']><span class=["'][^"']*c-yellow[^"']*["']>(\d+)/i)?.[1]
    if (!points) throw new CheckinError('UNKNOWN_STATE', '未能读取 VR玩吧积分页面')
    const nonce = html.match(/\bform-action=["']user_checkin["'][^>]*\bform-data=["'][^"']*(?:&quot;|\\?")_wpnonce(?:&quot;|\\?")\s*:\s*(?:&quot;|\\?")([A-Za-z0-9_-]{6,128})/i)?.[1]
    const visible = html.replace(/\sed-text=(["'])[^"']*\1/gi, '')
    const signed = />[^<]{0,30}(?:今日|今天)?已(?:经)?签到[^<]{0,30}</i.test(visible)
    if (signed === !!nonce) throw new CheckinError('UNKNOWN_STATE', '未能确认 VR玩吧今日签到状态')
    return { account, signed, counters: null, points: Number(points), nonce }
}

export class VrwanbaClient extends SiteClient {
    constructor(config, transport = axios) {
        super(config, { site: VRWANBA_SITE, transport, cookieParser: parseVrwanbaCookie })
    }
    async balance() {
        return this.step('读取 VR玩吧积分状态', async () => {
            const response = await this.request('GET', '/user/balance')
            return parseVrwanbaBalance(response.data, this.config.account)
        })
    }
    async inspect() {
        const { account, signed, counters } = await this.balance()
        return { account, signed, counters }
    }
    async execute({ beforePost }) {
        const before = await this.balance()
        if (before.signed) return { status: 'skipped', message: 'VR玩吧今日已签到', checkinPosts: 0 }
        await beforePost()
        const body = new URLSearchParams({ action: 'user_checkin', _wpnonce: before.nonce }).toString()
        this.reserveTrace('POST', '/wp-admin/admin-ajax.php', 'application/x-www-form-urlencoded', ['action', '_wpnonce'])
        const submitted = await this.step('提交 VR玩吧签到', () => this.request('POST', '/wp-admin/admin-ajax.php', {
            body,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Origin: VRWANBA_SITE },
            referer: VRWANBA_SITE + '/user/balance'
        }))
        this.finishTrace(submitted)
        const message = String(submitted.data?.msg || submitted.data?.data?.msg || '')
        if (!/签到成功|签到完成|(?:今日|今天)?已(?:经)?签到|已经签过到/.test(message)) {
            throw new CheckinError('UNCONFIRMED', `VR玩吧未确认签到成功：${message.slice(0, 80) || '空响应'}`)
        }
        const after = await this.balance()
        if (!after.signed) throw new CheckinError('UNCONFIRMED', 'VR玩吧签到请求已发送，但回查未确认成功')
        return { status: 'success', message: `VR玩吧：${message.slice(0, 120)}，当前积分 ${after.points}`, checkinPosts: 1 }
    }
}
