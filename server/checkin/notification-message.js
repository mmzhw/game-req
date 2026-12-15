const clockText = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' })
const escapeHtml = (value) => value.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])

const messages = {
    success: ['【签到成功】', '今日签到已完成。'],
    recovered: ['【自动重试成功】', '自动重试后已确认签到成功，无需手动处理。'],
    unconfirmed: ['【请核对 · 签到结果未确认】', '请先到站点确认是否已签到，不要直接重复提交。'],
    retry: ['【签到失败 · 将自动重试】', '本次签到失败，今日仍有后续自动重试。'],
    final: ['【需手动处理 · 今日签到最终失败】', '今日不会再自动重试，请登录站点处理。']
}

export function composeNotification(job) {
    const test = job.kind === 'test'
    const [title, lead] = test
        ? job.provider === 'smtp' ? ['【签到邮件】SMTP 测试', '这是一封签到通知测试邮件。'] : ['【每日签到】微信推送测试', '这是一条签到通知测试消息。']
        : messages[job.kind]
    const lines = test ? [] : [
        `站点：${job.site}`, `时间：${clockText.format(new Date(job.occurredAt))}（北京时间）`,
        `来源：${job.source === 'scheduled' ? '自动签到' : '手动签到'} · 第 ${job.attemptNumber} 次尝试`,
        ...(job.reason ? [`原因：${job.reason}`] : []),
        ...(job.retryAt ? [`预计下次自动重试：${clockText.format(new Date(job.retryAt))}（北京时间）`] : [])
    ]
    return {
        subject: title + job.site,
        text: [lead, ...lines].join('\n'),
        html: `<p><strong>${escapeHtml(lead)}</strong></p>` + lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')
    }
}
