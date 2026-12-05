import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const SCRIPT = fileURLToPath(new URL('./pycurl_fetch.py', import.meta.url))
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function headerObject(input) {
    const out = {}
    for (const [name, value] of Object.entries(input || {})) {
        if (!HEADER_NAME.test(name) || /[\r\n]/.test(String(value))) continue
        out[name] = String(value)
    }
    return out
}

function runPycurl(payload, { command = process.env.CHECKIN_PYCURL_PYTHON || 'python3', signal } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        let stderr = ''
        let settled = false
        const finish = (fn, value) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', abort)
            fn(value)
        }
        const abort = () => {
            child.kill()
            const error = new Error('request canceled')
            error.code = 'ERR_CANCELED'
            finish(reject, error)
        }
        if (signal?.aborted) return abort()
        signal?.addEventListener('abort', abort, { once: true })
        child.stdout.on('data', (chunk) => {
            stdout += chunk
            if (stdout.length > MAX_RESPONSE_BYTES * 2 + 65536) child.kill()
        })
        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096) })
        child.on('error', (cause) => {
            const error = new Error('PycURL 运行组件不可用')
            error.code = 'PYCURL_RUNTIME'
            error.cause = cause
            finish(reject, error)
        })
        child.on('close', (code) => {
            if (settled) return
            if (code !== 0) {
                const error = new Error(stderr.includes('No module named') ? '未安装 PycURL 运行依赖' : 'PycURL 请求执行失败')
                error.code = stderr.includes('No module named') ? 'PYCURL_UNAVAILABLE' : 'PYCURL_FAILED'
                return finish(reject, error)
            }
            try {
                finish(resolve, JSON.parse(stdout))
            } catch (cause) {
                const error = new Error('PycURL 返回了无效结果')
                error.code = 'PYCURL_INVALID'
                error.cause = cause
                finish(reject, error)
            }
        })
        child.stdin.end(JSON.stringify(payload))
    })
}

export class PycurlHttpTransport {
    constructor({ origin, proxy = '', runner = runPycurl } = {}) {
        this.origin = new URL(origin).origin
        this.proxy = proxy
        this.runner = runner
        this.closed = false
    }

    connectionLabel() {
        return this.proxy ? 'PycURL 代理' : 'PycURL 直连'
    }

    async request(options) {
        if (this.closed) {
            const error = new Error('pycurl transport is closed')
            error.code = 'TRANSPORT_CLOSED'
            throw error
        }
        const url = new URL(options.url)
        if (url.origin !== this.origin) {
            const error = new Error('cross-origin request rejected')
            error.code = 'REQUEST_INVALID'
            throw error
        }
        if (options.params) {
            for (const [name, value] of new URLSearchParams(options.params)) url.searchParams.append(name, value)
        }
        const result = await this.runner({
            url: url.href,
            method: String(options.method || 'GET').toUpperCase(),
            headers: headerObject(options.headers),
            body: options.data == null ? null : String(options.data),
            proxy: this.proxy,
            timeoutMs: Math.min(Math.max(Number(options.timeout) || 30000, 1000), 60000),
            maxBytes: Math.min(Math.max(Number(options.maxContentLength) || MAX_RESPONSE_BYTES, 1024), MAX_RESPONSE_BYTES)
        }, { signal: options.signal })
        const raw = Buffer.from(String(result.bodyBase64 || ''), 'base64')
        const limit = Number(options.maxContentLength) || MAX_RESPONSE_BYTES
        if (raw.length > limit) {
            const error = new Error('response body exceeded the configured limit')
            error.code = 'ERR_BAD_RESPONSE'
            throw error
        }
        const headers = result.headers && typeof result.headers === 'object' ? result.headers : {}
        const contentType = String(headers['content-type'] || '')
        let data = raw
        if (/\b(?:application|text)\/(?:[^;]+\+)?json\b/i.test(contentType)) {
            try { data = JSON.parse(raw.toString('utf8')) } catch { data = raw.toString('utf8') }
        } else if (/^text\//i.test(contentType) || /html|xml|javascript/i.test(contentType)) {
            data = raw.toString('utf8')
        }
        return { status: Number(result.status), headers, data }
    }

    close() {
        this.closed = true
    }
}

export function createPycurlHttpTransport(options) {
    return new PycurlHttpTransport(options)
}
