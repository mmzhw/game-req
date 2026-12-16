export type RetryPolicy = { enabled: boolean } & (
    | { mode: 'staged'; offsets: number[] }
    | { mode: 'fixed'; maxRetries: number; intervalMinutes: number }
    | { mode: 'hourly'; maxRetries: number }
)

export const retryReasons = {
    disabled: '自动重试已关闭', manual: '仅可手动重试', limit: '今日自动重试次数已用完',
    elapsed: '今日重试时段已过', midnight: '重试时间跨日，已停止'
}

export function retrySummary(policy: RetryPolicy) {
    if (!policy.enabled) return '自动重试已关闭'
    const mode = policy.mode === 'fixed' ? '每 ' + policy.intervalMinutes + ' 分钟' : policy.mode === 'hourly' ? '每小时整点' : '分段重试'
    return mode + ' · 最多 ' + retryLimit(policy) + ' 次'
}

export function retryLimit(policy: RetryPolicy) {
    return policy.mode === 'staged' ? policy.offsets.length : policy.maxRetries
}

export function retryDraft(policy: RetryPolicy) {
    return {
        enabled: policy.enabled, mode: policy.mode,
        offsetText: policy.mode === 'staged' ? policy.offsets.join(', ') : '10, 30, 60',
        intervalMinutes: policy.mode === 'fixed' ? policy.intervalMinutes : 10,
        maxRetries: policy.mode === 'staged' ? policy.offsets.length : policy.maxRetries
    }
}

export function parseRetry(draft: ReturnType<typeof retryDraft>): RetryPolicy | string {
    const { enabled, mode, maxRetries, intervalMinutes, offsetText } = draft
    if (mode === 'staged') {
        const offsets = offsetText.split(/[,，]/).map((part) => /^\d+$/.test(part.trim()) ? Number(part) : NaN)
        if (offsets.length > 23 || !offsets.every((n, i) => n >= 1 && n <= 1439 && (!i || n > offsets[i - 1]))) {
            return '请输入 1 至 1439 之间的递增整数，用逗号分隔，最多 23 次。'
        }
        return { enabled, mode, offsets }
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 23) return '每日最多重试 1 至 23 次。'
    if (mode === 'hourly') return { enabled, mode, maxRetries }
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1439) return '重试间隔须为 1 至 1439 分钟。'
    return { enabled, mode, maxRetries, intervalMinutes }
}
