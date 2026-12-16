import axios from 'axios'
import { Buffer } from 'node:buffer'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { CheckinError } from './laowang.js'
import { createBrowserHttpTransport } from './browser-http.js'
import { createPycurlHttpTransport } from './pycurl-http.js'

export const XSIJISHE_SITE = 'https://xsijishe.net'
export const WNFLB_SITE = 'https://www.wnflb2023.com'
export const VRMOO_SITE = 'https://www.vrmoo.net'
export const VRWANBA_SITE = 'https://www.vrwanba.com'
export const BBXY_SITE = 'https://bbxy.buzz'
export const KUKU_SITE = 'https://kuku.baidu.com'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36'
const XSIJISHE_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'
const XSIJISHE_SIGN_PAGE = XSIJISHE_SITE + '/k_misign-sign.html'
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

export function parseKukuCookie(value) {
    const bduss = parseCookies(value).get('BDUSS')
    if (!bduss || !/^[A-Za-z0-9._~%+=/-]{1,4096}$/.test(bduss)) {
        throw new CheckinError('COOKIE_INVALID', '请导入库库 AI 的 HAR 或粘贴包含 BDUSS 的 Cookie')
    }
    return new Map([['BDUSS', bduss]])
}

function responseBody(data) {
    const safe = data && typeof data === 'object'
        ? Object.fromEntries(['success', 'code', 'msg', 'message'].filter((key) => ['boolean', 'number', 'string'].includes(typeof data[key])).map((key) => [key, String(data[key]).slice(0, 160)]))
        : null
    const text = safe && Object.keys(safe).length ? JSON.stringify(safe) : ''
    return { bytes: Buffer.byteLength(typeof data === 'string' ? data : JSON.stringify(data ?? '')), kind: text ? 'text' : 'omitted', ...(text ? { text } : {}) }
}

const TRANSPORT_FAILURES = new Map([
    ['PROXY_CONNECT', '无法通过已配置的代理建立连接'],
    ['PYCURL_RUNTIME', '兼容传输所需的 Python 无法启动'],
    ['PYCURL_UNAVAILABLE', '当前 Python 未安装 PycURL，无法使用兼容传输'],
    ['PYCURL_FAILED', 'PycURL 请求执行失败'],
    ['PYCURL_INVALID', 'PycURL 返回了无效结果']
])

function isDriverChallenge(response) {
    return /^challenge$/i.test(response?.headers?.['cf-mitigated'] || '') ||
        (typeof response?.data === 'string' && /<title[^>]*>\s*(?:Just a moment|Attention Required![^<]*Cloudflare)/i.test(response.data))
}

function isDriverBootstrap(response) {
    return response?.status === 403 &&
        !isDriverChallenge(response) &&
        typeof response.data === 'string' &&
        /window\.location\.href\s*=\s*["']\/k_misign-sign\.html["']\s*;?/i.test(response.data)
}

function driverAccessError(response) {
    const html = typeof response?.data === 'string' ? response.data : ''
    const title = html.match(/<title[^>]*>\s*([^<]{0,120})/i)?.[1]?.trim() || ''
    const text = html
        .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160)
    const cloudflareChallenge = isDriverChallenge(response)
    const cfRay = response?.headers?.['cf-ray']
    const error = new CheckinError(
        cloudflareChallenge ? 'ACCESS_BLOCKED' : 'HTTP_ERROR',
        cloudflareChallenge
            ? '司机社返回 Cloudflare 验证页面'
            : `司机社初始化请求被拒绝（HTTP 403${title ? `，页面标题：${title}` : ''}）`
    )
    error.httpStatus = Number(response?.status) || 0
    error.inspectionDetails = {
        cloudflareChallenge,
        ...(typeof cfRay === 'string' && /^[0-9a-f]{16,32}(?:-[A-Z0-9]{3,8})?$/i.test(cfRay) ? { cfRay } : {}),
        responseTitle: title || null,
        responseText: text || null,
        responseBytes: Buffer.byteLength(html),
        upstreamServer: String(response?.headers?.server || '').slice(0, 80) || null,
        contentType: String(response?.headers?.['content-type'] || '').slice(0, 120) || null
    }
    return error
}

class SiteClient {
    constructor(config, { site, transport = axios, cookieParser = null, userAgent = USER_AGENT } = {}) {
        this.config = config
        this.site = site
        this.transport = transport
        this.cookieParser = cookieParser
        this.userAgent = userAgent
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
                    ...(diagnostic.httpStatus ? { upstreamStatus: diagnostic.httpStatus } : {}),
                    ...(error.inspectionDetails || {})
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
    checkResponse() {}
    async request(method, path, { body, headers = {}, params, statuses = [200], referer = this.site + '/', validateResponse = true } = {}) {
        const url = new URL(path, this.site)
        if (url.origin !== this.site) throw new CheckinError('REQUEST_INVALID', '签到请求目标不受支持')
        let response
        try {
            response = await this.transport.request({
                method,
                url: url.href,
                data: body,
                params,
                headers: { 'User-Agent': this.userAgent, ...(referer ? { Referer: referer } : {}), ...(this.cookieHeader() ? { Cookie: this.cookieHeader() } : {}), ...headers },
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
            const code = error?.code
            const transportMessage = TRANSPORT_FAILURES.get(code)
            const failure = new CheckinError('NETWORK', transportMessage || (code === 'ECONNABORTED' ? '站点请求超时' : '无法连接签到站点'))
            if (transportMessage) failure.inspectionDetails = { transportCode: code }
            throw failure
        }
        this.updateCookies(response)
        if (validateResponse) this.checkResponse(response)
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
    finishTrace(response, { sensitive = false } = {}) {
        const body = sensitive
            ? { bytes: Buffer.byteLength(typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '')), kind: 'omitted' }
            : responseBody(response.data)
        this.submissionTrace.response = {
            status: response.status,
            location: sensitive ? null : response.headers?.location || null,
            contentType: sensitive ? null : response.headers?.['content-type'] || null,
            body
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

export class XsijisheClient extends SiteClient {
    constructor(config, transport = null, fallbackTransport = null) {
        super(config, {
            site: XSIJISHE_SITE,
            transport: transport || createBrowserHttpTransport({ origin: XSIJISHE_SITE, proxy: config.proxy }),
            cookieParser: parseXsijisheCookie,
            userAgent: XSIJISHE_USER_AGENT
        })
        this.fallbackTransport = fallbackTransport || (transport ? null : createPycurlHttpTransport({ origin: XSIJISHE_SITE, proxy: config.proxy }))
    }
    checkResponse(response) {
        if (isDriverChallenge(response)) throw driverAccessError(response)
    }
    async page(initialize = false) {
        if (initialize) {
            const requestInitial = (stage, { allowBootstrap = false, allowFallback = false } = {}) => this.step(stage, async () => {
                const initial = await this.request('GET', '/k_misign-sign.html', { statuses: [200, 403], referer: null, validateResponse: false })
                if (isDriverChallenge(initial)) throw driverAccessError(initial)
                if (initial.status === 403 && !(allowBootstrap && isDriverBootstrap(initial)) && !allowFallback) {
                    throw driverAccessError(initial)
                }
                return initial
            })
            let primary = await requestInitial('初始化司机社会话', { allowBootstrap: true, allowFallback: !!this.fallbackTransport })
            if (isDriverBootstrap(primary)) {
                primary = await requestInitial('刷新司机社防护状态', { allowFallback: !!this.fallbackTransport })
            }
            if (primary.status === 403) {
                const transport = this.transport
                this.transport = this.fallbackTransport
                try {
                    await requestInitial('初始化司机社会话（兼容传输）')
                } catch (error) {
                    this.transport = transport
                    if (error.code === 'NETWORK' && error.inspectionDiagnostic) error.inspectionDiagnostic.initialUpstreamStatus = primary.status
                    throw error
                }
                transport?.close?.()
                this.fallbackTransport = null
            }
            await delay(2000)
        }
        return this.step('读取司机社签到状态', async () => {
            const response = await this.request('GET', '/k_misign-sign.html', { referer: XSIJISHE_SIGN_PAGE })
            return parseXsijishePage(response.data, this.config.account)
        })
    }
    async inspect() {
        const { account, signed, counters } = await this.page(true)
        return { account, signed, counters }
    }
    async execute({ beforePost }) {
        const before = await this.page(true)
        if (before.signed) return { status: 'skipped', message: '司机社今日已签到', checkinPosts: 0, before: before.counters }
        await beforePost()
        const path = `/plugin.php?id=k_misign:sign&operation=qiandao&formhash=${encodeURIComponent(before.formhash)}&format=empty&inajax=1&ajaxtarget=JD_sign`
        this.reserveTrace('GET', path, 'none', ['id', 'operation', 'formhash', 'format', 'inajax', 'ajaxtarget'])
        const submitted = await this.request('GET', path, {
            referer: XSIJISHE_SIGN_PAGE,
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        })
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

function bbxyData(response) {
    const data = response?.data?.data
    return data && typeof data === 'object' ? data : null
}

function validBbxyToken(value) {
    return typeof value === 'string' && value.length >= 20 && value.length <= 8192 && !/[\s\r\n]/.test(value)
}

function bbxyRewardMessage(value) {
    if (typeof value !== 'string') return ''
    const reward = value.match(/(?:获得|奖励)\s*(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)\b/i)
    return reward ? `百变小樱签到成功，获得 ${reward[1]} ${reward[2].toUpperCase()} 流量` : ''
}

export function parseBbxyToken(value) {
    const token = typeof value === 'string' ? value.trim() : ''
    if (!validBbxyToken(token)) throw new CheckinError('TOKEN_INVALID', '百变小樱 Token 格式不正确')
    return token
}

export class BbxyClient extends SiteClient {
    constructor(config, transport = axios) {
        super(config, { site: BBXY_SITE, transport })
        this.token = parseBbxyToken(config.password)
    }
    async api(method, path, { body, stage } = {}) {
        try {
            return await this.step(stage, () => this.request(method, path, {
                body,
                headers: {
                    Accept: 'application/json',
                    Authorization: this.token,
                    'Content-Language': 'zh-CN',
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
                },
                referer: BBXY_SITE + '/user'
            }))
        } catch (error) {
            const expired = error instanceof CheckinError && error.code === 'HTTP_ERROR' && [401, 403].includes(error.httpStatus)
            if (!expired) throw error
            const rejected = new CheckinError('SESSION_EXPIRED', '百变小樱 Token 已失效，请重新获取并保存')
            rejected.httpStatus = error.httpStatus
            rejected.inspectionDiagnostic = error.inspectionDiagnostic
            throw rejected
        }
    }
    async state() {
        const response = await this.api('GET', '/api/v1/bbxy/checkin', { stage: '读取百变小樱签到状态' })
        const data = bbxyData(response)
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
        if (typeof data?.checked_in !== 'boolean' || data.date !== today) throw new CheckinError('UNKNOWN_STATE', '未能确认百变小樱今日签到状态')
        return { account: this.config.account, signed: data.checked_in, counters: null }
    }
    async inspect() {
        return this.state()
    }
    async execute({ beforePost }) {
        const before = await this.state()
        if (before.signed) return { status: 'skipped', message: '百变小樱今日已签到', checkinPosts: 0 }
        await beforePost()
        this.reserveTrace('POST', '/api/v1/bbxy/checkin', 'application/json', [])
        const submitted = await this.api('POST', '/api/v1/bbxy/checkin', { body: {}, stage: '提交百变小樱签到' })
        this.finishTrace(submitted, { sensitive: true })
        const result = bbxyData(submitted)
        const code = typeof result?.code === 'string' ? result.code : ''
        const rewardMessage = bbxyRewardMessage(result?.msg)
        const after = await this.state()
        if (!after.signed) {
            if (!['ok', 'already'].includes(code)) throw new CheckinError('UNCONFIRMED', '百变小樱签到结果未确认')
            throw new CheckinError('UNCONFIRMED', '百变小樱签到请求已发送，但回查未确认成功')
        }
        const confirmedMessage = ['ok', 'already'].includes(code)
            ? rewardMessage || (code === 'already' ? '百变小樱今日已签到' : '百变小樱签到成功')
            : '百变小樱签到状态已通过回查确认'
        return { status: 'success', message: confirmedMessage, checkinPosts: 1 }
    }
}

const KUKU_SIGN_PATH = '/act/v2/kukuai30/signin'

export class KukuClient extends SiteClient {
    constructor(config, transport = axios) {
        super(config, { site: KUKU_SITE, transport, cookieParser: parseKukuCookie })
    }
    // Keep only the imported BDUSS. The activity also sets unrelated tracking cookies.
    updateCookies() {}
    async api(stage, method, path, params) {
        const response = await this.step(stage, async () => {
            const result = await this.request(method, path, {
                params,
                body: method === 'POST' ? {} : undefined,
                headers: { Accept: 'application/json', Origin: KUKU_SITE, 'X-Requested-With': 'XMLHttpRequest' },
                referer: KUKU_SITE + '/operation/activitys/kukuNaSignAct/main?clienttype=404&app_id=123971023'
            })
            const submitting = path === KUKU_SIGN_PATH
            if (submitting) this.finishTrace(result, { sensitive: true })
            const code = result.data?.errno
            if (code === 0 || (submitting && code === 10152)) return result
            if (code === -6) throw new CheckinError('SESSION_EXPIRED', '库库 AI 登录已过期，请重新导入 HAR 或更新 Cookie')
            if ([2401, 10151].includes(code)) throw new CheckinError('ACTIVITY_ENDED', '库库 AI 签到活动已结束')
            if ([8001, 8002, 8011, 8024].includes(code)) throw new CheckinError('VERIFICATION_REQUIRED', '库库 AI 要求验证或限制了请求，请在 App 内核对签到状态')
            const detail = Number.isSafeInteger(code) ? '（错误码 ' + code + '）' : ''
            if (submitting) throw new CheckinError('UNCONFIRMED', '库库 AI 未确认签到结果' + detail)
            throw new CheckinError('UNKNOWN_STATE', '未能读取库库 AI 签到信息' + detail)
        })
        return response.data
    }
    async activityId() {
        if (!this.cookies.has('BDUSS')) throw new CheckinError('COOKIE_INVALID', '请先保存库库 AI 登录信息')
        const result = await this.api('读取库库 AI 签到活动', 'GET', '/act/v2/api/conf', { conf_key: 'kukuSignConf' })
        const config = result.data?.[0]?.conf_value
        const tid = config?.activityTid
        if (!(typeof tid === 'string' || Number.isSafeInteger(tid)) || !/^[1-9]\d{0,19}$/.test(tid)) {
            throw new CheckinError('UNKNOWN_STATE', '未能获取库库 AI 签到活动 ID')
        }
        const now = Date.now()
        if (now < Date.parse(config.startTime + '+08:00')) throw new CheckinError('ACTIVITY_PENDING', '库库 AI 签到活动尚未开始')
        if (now > Date.parse(config.endTime + '+08:00')) throw new CheckinError('ACTIVITY_ENDED', '库库 AI 签到活动已结束')
        return tid
    }
    async calendar(tid) {
        const { data } = await this.api('读取库库 AI 签到日历', 'POST', '/act/v2/kukuai30/homepage', { tid })
        if (typeof data?.signed_today !== 'boolean') throw new CheckinError('UNKNOWN_STATE', '未能确认库库 AI 今日签到状态')
        const counters = {}
        if (Number.isSafeInteger(data.total_days)) counters.lxtdays = data.total_days
        if (Number.isSafeInteger(data.continuous_days)) counters.lxdays = data.continuous_days
        return { account: this.config.account, signed: data.signed_today, counters }
    }
    async inspect() {
        return this.calendar(await this.activityId())
    }
    async execute({ beforePost }) {
        const tid = await this.activityId()
        const before = await this.calendar(tid)
        if (before.signed) return { status: 'skipped', message: '库库 AI 今日已签到', checkinPosts: 0, before: before.counters }
        const params = { tid, js_env: 'h5', app: 'android', clienttype: 404 }
        await beforePost()
        this.reserveTrace('POST', KUKU_SIGN_PATH, 'application/json', Object.keys(params))
        const submitted = await this.api('提交库库 AI 签到', 'POST', KUKU_SIGN_PATH, params)
        const after = await this.calendar(tid)
        if (!after.signed) throw new CheckinError('UNCONFIRMED', '库库 AI 签到已提交，回查未确认成功，请在 App 内核对')
        const alreadySigned = submitted.errno === 10152
        return {
            status: alreadySigned ? 'skipped' : 'success',
            message: alreadySigned ? '库库 AI 今日已签到' : '库库 AI 签到成功',
            checkinPosts: 1, before: before.counters, after: after.counters
        }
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
