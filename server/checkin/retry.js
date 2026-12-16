import { CheckinError } from './laowang.js'

const MAX_RETRIES = 23
const validMinutes = (value) => Number.isInteger(value) && value >= 1 && value < 1440

export function defaultRetryPolicy(siteId) {
    if (siteId === 'laowang') return { enabled: true, mode: 'hourly', maxRetries: MAX_RETRIES }
    return { enabled: true, mode: 'staged', offsets: siteId === 'xsijishe' ? [10, 30, 60, 120, 180] : [10, 30, 60] }
}

export function normalizeRetryPolicy(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.enabled !== 'boolean') {
        throw new CheckinError('CONFIG_INVALID', '请设置自动重试开关')
    }
    const { enabled, mode, offsets, maxRetries, intervalMinutes } = input
    if (mode === 'staged') {
        if (!Array.isArray(offsets) || !offsets.length || offsets.length > MAX_RETRIES ||
            !offsets.every((value, index) => validMinutes(value) && (!index || value > offsets[index - 1]))) {
            throw new CheckinError('CONFIG_INVALID', '分段重试时间须为 1 至 1439 分钟的递增整数，最多 23 次')
        }
        return { enabled, mode, offsets: [...offsets] }
    }
    if (!['fixed', 'hourly'].includes(mode)) throw new CheckinError('CONFIG_INVALID', '请选择有效的重试方式')
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > MAX_RETRIES) {
        throw new CheckinError('CONFIG_INVALID', '每日自动重试次数须为 1 至 23 的整数')
    }
    if (mode === 'hourly') return { enabled, mode, maxRetries }
    if (!validMinutes(intervalMinutes)) throw new CheckinError('CONFIG_INVALID', '重试间隔须为 1 至 1439 分钟的整数')
    return { enabled, mode, maxRetries, intervalMinutes }
}

export function transientHttpStatus(status) {
    return status === 408 || status === 429 || (status >= 500 && status < 600)
}

function temporaryFailure(record) {
    if (['HTTP_ERROR', 'HTTP_STATUS'].includes(record.code)) return transientHttpStatus(record.httpStatus)
    return ['NETWORK', 'PROXY_CONNECT', 'EXECUTION_TIMEOUT', 'ACCESS_BLOCKED', 'UNKNOWN_STATE', 'CAPTCHA_NETWORK', 'CAPTCHA_TIMEOUT'].includes(record.code)
}

export function autoRetryCount(record) {
    return Number.isSafeInteger(record?.retryCount) && record.retryCount >= 0 ? record.retryCount : 0
}

// Called only for a finished failure with no submission reservation or trace.
export function planRetry(policy, record) {
    if (!policy.enabled) return { reason: 'disabled' }
    const finished = Date.parse(record.finishedAt)
    if (!temporaryFailure(record) || !Number.isFinite(finished)) return { reason: 'manual' }
    const count = autoRetryCount(record)
    const limit = policy.mode === 'staged' ? policy.offsets.length : policy.maxRetries
    if (count >= limit) return { reason: 'limit' }
    if (policy.mode === 'staged') {
        // A late wake-up may catch up once, but must not replay elapsed slots in a burst.
        const start = Date.parse(record.firstAttemptAt || record.startedAt)
        const offset = policy.offsets.find((minutes, index) => index >= count && start + minutes * 60000 > finished)
        return offset ? { due: new Date(start + offset * 60000) } : { reason: 'elapsed' }
    }
    if (policy.mode === 'hourly') return { due: new Date((Math.floor(finished / 3600000) + 1) * 3600000) }
    return { due: new Date(finished + policy.intervalMinutes * 60000) }
}
