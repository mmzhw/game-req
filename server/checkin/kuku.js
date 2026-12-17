import { Buffer } from 'node:buffer'
import { CheckinError } from './laowang.js'
import { createBrowserHttpTransport } from './browser-http.js'

export const KUKU_SITE = 'https://kuku.baidu.com'

const PROFILE_PATH = '/api/genflowpro/settings/profile'
const CONFIG_PATH = '/act/api/conf'
const STATUS_PATH = '/act/v2/kukuai30/homepage'
const SIGN_PATH = '/act/v2/kukuai30/signin'
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const COOKIE_VALUE = /^[\x20-\x3A\x3C-\x7E]*$/
const SESSION_COOKIES = new Set(['BDUSS', 'BDUSS_BFESS'])
const PRESERVED_COOKIES = new Set([...SESSION_COOKIES, 'STOKEN', 'BAIDUID', 'BAIDUID_BFESS', 'BIDUPSID', 'PSTM'])
const CLIENT_PARAMS = Object.freeze({ clienttype: '400', app_id: '123971023', web: '1', channel: 'chunlei', version: '1.21.0' })

function cookiePairs(value) {
    if (typeof value !== 'string' || !value || value.length > 32000 || /[\r\n]/.test(value)) throw new CheckinError('COOKIE_INVALID', '百度库库 Cookie 格式不正确')
    const cookies = new Map()
    for (const part of value.split(';')) {
        const index = part.indexOf('=')
        if (index < 1) continue
        const name = part.slice(0, index).trim()
        const item = part.slice(index + 1).trim()
        if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(item)) throw new CheckinError('COOKIE_INVALID', '百度库库 Cookie 格式不正确')
        if (cookies.has(name)) throw new CheckinError('COOKIE_INVALID', '百度库库 Cookie 中存在重复字段')
        cookies.set(name, item)
    }
    if (!cookies.size || cookies.size > 80) throw new CheckinError('COOKIE_INVALID', '百度库库 Cookie 格式不正确')
    return cookies
}

export function parseKukuCookie(value) {
    const source = cookiePairs(value)
    const cookies = new Map([...source].filter(([name]) => PRESERVED_COOKIES.has(name)))
    if (![...SESSION_COOKIES].some((name) => cookies.get(name))) throw new CheckinError('COOKIE_INVALID', '请获取包含 BDUSS 的百度库库登录 Cookie')
    return cookies
}

function bodyBytes(value) {
    if (typeof value === 'string') return Buffer.byteLength(value)
    try { return Buffer.byteLength(JSON.stringify(value ?? '')) } catch { return 0 }
}

function envelope(value, stage, { array = false, write = false } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CheckinError('UNKNOWN_STATE', `库库${stage}响应格式发生变化`)
    const code = value.errno ?? value.code
    if (!Number.isSafeInteger(code)) throw new CheckinError('UNKNOWN_STATE', `库库${stage}响应缺少状态码`)
    if (code === -6) throw new CheckinError('SESSION_EXPIRED', '百度库库登录态已失效，请重新获取 Cookie')
    if (code !== 0) {
        const errorCode = write ? 'SIGNIN_REJECTED' : code === 2 ? 'REQUEST_INVALID' : 'UPSTREAM_REJECTED'
        throw new CheckinError(errorCode, `库库${stage}请求被拒绝（错误码 ${code}）`)
    }
    const data = value.data ?? value.result
    if (array ? !Array.isArray(data) : (!data || typeof data !== 'object' || Array.isArray(data))) throw new CheckinError('UNKNOWN_STATE', `库库${stage}响应数据为空`)
    return data
}

function activityTid(value) {
    const row = value[0]
    if (!row || typeof row !== 'object') throw new CheckinError('PAGE_CHANGED', '库库签到活动配置为空')
    let config = row.conf_value
    if (typeof config === 'string') {
        try { config = JSON.parse(config) } catch { throw new CheckinError('PAGE_CHANGED', '库库签到活动配置格式发生变化') }
    }
    const tid = config?.activityTid
    if (typeof tid !== 'string' || !/^\d{6,24}$/.test(tid)) throw new CheckinError('PAGE_CHANGED', '库库签到活动缺少有效活动编号')
    return tid
}

function profileAccount(value, configured) {
    const candidates = [value.account, value.nickname].filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    if (!candidates.length) throw new CheckinError('UNKNOWN_STATE', '未能识别当前百度库库登录账号')
    const expected = typeof configured === 'string' ? configured.trim() : ''
    if (!expected || !candidates.includes(expected)) throw new CheckinError('ACCOUNT_MISMATCH', '当前百度库库登录账号与配置账号不一致')
    return expected
}

function stateData(value, account) {
    const signed = value.signed_today
    const continuous = value.continuous_days
    const total = value.total_days
    if (typeof signed !== 'boolean' || !Number.isSafeInteger(continuous) || continuous < 0 || !Number.isSafeInteger(total) || total < 0) throw new CheckinError('UNKNOWN_STATE', '未能确认百度库库今日签到状态')
    return { account, signed, counters: { lxtdays: total, lxdays: continuous } }
}

export class KukuClient {
    constructor(config, transport = createBrowserHttpTransport({ origin: KUKU_SITE, proxy: config.proxy })) {
        this.config = config
        this.transport = transport
        this.cookies = parseKukuCookie(config.cookie)
        this.diagnostics = []
        this.cachedTid = null
    }
    cookieHeader() { return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
    close() { this.transport?.close?.() }
    connectionLabel() { return this.transport?.connectionLabel?.() || (this.config.proxy ? '浏览器代理' : '浏览器直连') }
    async step(name, task) {
        const started = Date.now()
        try {
            const result = await task()
            this.diagnostics.push({ name, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, outcome: 'ok', ...(Number.isInteger(result?.status) ? { httpStatus: result.status } : {}) })
            return result
        } catch (error) {
            const diagnostic = { name, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, outcome: 'error', code: error instanceof CheckinError ? error.code : 'INTERNAL', ...(Number.isInteger(error?.httpStatus) ? { httpStatus: error.httpStatus } : {}) }
            this.diagnostics.push(diagnostic)
            if (error instanceof CheckinError && !error.inspectionDiagnostic) error.inspectionDiagnostic = { stage: name, durationMs: diagnostic.durationMs, connection: this.connectionLabel(), ...(diagnostic.httpStatus ? { upstreamStatus: diagnostic.httpStatus } : {}) }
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
            if (PRESERVED_COOKIES.has(name) && COOKIE_VALUE.test(value)) this.cookies.set(name, value)
        }
    }
    async request(method, path, { body, headers = {}, params, stage } = {}) {
        const url = new URL(path, KUKU_SITE)
        if (url.origin !== KUKU_SITE) throw new CheckinError('REQUEST_INVALID', '库库签到请求目标不受支持')
        return this.step(stage, async () => {
            let response
            try {
                response = await this.transport.request({ method, url: url.href, data: body, params, headers: { Accept: 'application/json, text/plain, */*', Referer: KUKU_SITE + '/', Cookie: this.cookieHeader(), ...(method === 'POST' ? { Origin: KUKU_SITE } : {}), ...headers }, signal: this.config.signal, timeout: 30000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024, validateStatus: () => true })
            } catch (error) {
                if (error instanceof CheckinError) throw error
                if (error?.code === 'REQUEST_INVALID') throw new CheckinError('REQUEST_INVALID', '库库签到请求目标不受支持')
                throw new CheckinError('NETWORK', '无法连接百度库库')
            }
            this.updateCookies(response)
            if ([401, 403].includes(response.status) || (response.status >= 300 && response.status < 400)) {
                const expired = new CheckinError('SESSION_EXPIRED', '百度库库登录态已失效，请重新获取 Cookie')
                expired.httpStatus = response.status
                throw expired
            }
            if (response.status !== 200) {
                const failure = new CheckinError('HTTP_ERROR', `百度库库返回 HTTP ${response.status}`)
                failure.httpStatus = response.status
                throw failure
            }
            return response
        })
    }
    async getAccount() {
        const response = await this.request('GET', PROFILE_PATH, { stage: '验证库库登录账号' })
        return profileAccount(envelope(response.data, '账号资料'), this.config.account)
    }
    async getActivityTid() {
        if (this.cachedTid) return this.cachedTid
        const response = await this.request('GET', CONFIG_PATH, { params: { conf_key: 'kukuSignConf' }, stage: '读取库库签到活动配置' })
        this.cachedTid = activityTid(envelope(response.data, '活动配置', { array: true }))
        return this.cachedTid
    }
    async readState(tid = null, stage = '读取库库签到状态', account = this.config.account) {
        const activity = tid || await this.getActivityTid()
        const body = new URLSearchParams({ tid: activity }).toString()
        const response = await this.request('POST', STATUS_PATH, { body, params: CLIENT_PARAMS, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, stage })
        return stateData(envelope(response.data, '签到状态'), account)
    }
    async inspect() {
        const account = await this.getAccount()
        return this.readState(null, '读取库库签到状态', account)
    }
    reserveTrace() { this.submissionTrace = { request: { method: 'POST', url: KUKU_SITE + SIGN_PATH, contentType: null, fields: ['tid', 'js_env', 'app'] } } }
    finishTrace(response) { this.submissionTrace.response = { status: response.status, location: null, contentType: null, body: { bytes: bodyBytes(response.data), kind: 'omitted' } } }
    async execute({ beforePost }) {
        const account = await this.getAccount()
        const tid = await this.getActivityTid()
        const before = await this.readState(tid, '读取库库签到状态', account)
        if (before.signed) return { status: 'skipped', message: '百度库库今日已签到', before: before.counters, after: before.counters, checkinPosts: 0 }
        await beforePost()
        this.reserveTrace()
        let responseStatus = null
        try {
            const submitted = await this.request('POST', SIGN_PATH, { params: { ...CLIENT_PARAMS, tid, js_env: 'h5', app: 'universe' }, stage: '提交库库签到' })
            responseStatus = submitted.status
            this.finishTrace(submitted)
            envelope(submitted.data, '签到', { write: true })
        } catch { this.submissionTrace.error = true }
        let after
        try { after = await this.readState(tid, '回查库库签到状态', account) } catch { throw new CheckinError('UNCONFIRMED', '百度库库签到请求已发送，但回查失败；已停止重试，请到站点核对') }
        if (!after.signed) throw new CheckinError('UNCONFIRMED', '百度库库签到请求已发送，但回查未确认成功；已停止重试，请到站点核对')
        return { status: 'success', message: '百度库库签到成功，已读回确认', before: before.counters, after: after.counters, checkinPosts: 1, responseStatus }
    }
}
