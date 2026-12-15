<template>
    <section class="business-panel notifications">
        <header class="page-header">
            <h1>消息通知</h1>
            <div v-if="current.form" class="toggle">
                <label for="channel-enabled">启用{{ current.label }}通知</label>
                <el-switch id="channel-enabled" v-model="current.form.enabled" :disabled="current.saving || current.testing" :aria-label="`启用${current.label}通知`" />
            </div>
        </header>
        <el-tabs v-model="active" class="channels">
            <el-tab-pane v-for="item in channels" :key="item.id" :name="item.id">
                <template #label>
                    <span class="tab-label">
                        <el-icon><component :is="item.id === 'wechat' ? ChatDotRound : Message" /></el-icon>
                        {{ item.label }}通知
                        <small v-if="item.dirty" class="changed">未保存</small>
                        <small v-else-if="item.state" :class="{ enabled: item.state.config.enabled }">{{ item.state.config.enabled ? '已启用' : '未启用' }}</small>
                    </span>
                </template>
            </el-tab-pane>
        </el-tabs>
        <div v-if="current.loadError" class="load-error">
            <el-alert :title="current.loadError" type="error" :closable="false" show-icon />
            <el-button :icon="Refresh" @click="current.load()">重新加载</el-button>
        </div>
        <el-skeleton v-else-if="!current.form" :rows="5" animated />
        <el-form v-else :key="current.id" label-position="top" :disabled="current.saving || current.testing" @submit.prevent="current.save()">
            <div class="settings">
                <div v-if="active === 'wechat' && wechat.form" class="fields push-fields">
                    <div>
                        <div class="credential-label">
                            <label for="push-token">Server酱 Turbo SendKey</label>
                            <a href="https://sct.ftqq.com/sendkey/" target="_blank" rel="noreferrer">
                                获取 SendKey <el-icon><TopRight /></el-icon>
                            </a>
                        </div>
                        <el-input id="push-token" v-model.trim="wechat.form.token" type="password" maxlength="256" autocomplete="new-password"
                            :placeholder="wechat.state?.config.hasToken ? '已保存，留空不修改' : '输入 SCT 开头的 SendKey'" />
                        <p class="hint">接收渠道：Server酱默认通道，需包含微信服务号</p>
                    </div>
                </div>
                <div v-else-if="mail.form" class="fields mail-fields">
                    <el-form-item label="SMTP 登录账号">
                        <el-input v-model.trim="mail.form.username" placeholder="邮箱地址或 SMTP 专用账号" maxlength="254" autocomplete="off" />
                    </el-form-item>
                    <el-form-item label="SMTP 授权码或密码">
                        <el-input v-model="mail.form.password" type="password" maxlength="1024" autocomplete="new-password" :placeholder="keepsPassword ? '已保存，留空不修改' : '输入授权码或密码'" />
                    </el-form-item>
                    <el-form-item label="SMTP 服务器">
                        <el-input v-model.trim="mail.form.host" placeholder="smtp.example.com" maxlength="253" />
                    </el-form-item>
                    <el-form-item label="端口">
                        <el-select v-model="mail.form.port">
                            <el-option v-for="port in [25, 465, 587, 2525]" :key="port" :value="port" :label="String(port)" />
                        </el-select>
                    </el-form-item>
                    <el-form-item label="加密方式" class="encryption">
                        <el-radio-group v-model="mail.form.mode">
                            <el-radio-button value="tls">SSL/TLS</el-radio-button>
                            <el-radio-button value="starttls">STARTTLS</el-radio-button>
                        </el-radio-group>
                    </el-form-item>
                    <el-form-item label="指定发件地址">
                        <el-input v-model.trim="mail.form.fromAddress" placeholder="默认使用邮箱登录账号" maxlength="254" inputmode="email" />
                    </el-form-item>
                    <el-form-item label="收件邮箱">
                        <el-input v-model.trim="mail.form.toAddress" placeholder="name@example.com" maxlength="254" inputmode="email" />
                    </el-form-item>
                </div>
                <section class="policy">
                    <h2>通知类型</h2>
                    <el-checkbox-group v-model="current.form.kinds" aria-label="通知类型">
                        <el-checkbox v-for="(label, kind) in kinds" :key="kind" :value="kind">{{ label }}</el-checkbox>
                    </el-checkbox-group>
                    <p v-if="!current.form.kinds.length" class="error" role="alert">请至少选择一种通知类型</p>
                </section>
            </div>
            <div class="actions">
                <el-button type="primary" native-type="submit" :disabled="!current.dirty || !current.form.kinds.length" :loading="current.saving" :icon="Check">保存配置</el-button>
                <el-button :disabled="current.dirty || !current.state?.configured" :loading="current.testing" :icon="active === 'mail' ? Message : ChatDotRound" @click="test">
                    {{ active === 'mail' ? '发送测试邮件' : '发送测试消息' }}
                </el-button>
            </div>
        </el-form>
        <section class="history">
            <header class="history-header">
                <h2>最近发送</h2>
                <el-radio-group v-model="filter" size="small" aria-label="按渠道筛选">
                    <el-radio-button value="all">全部</el-radio-button>
                    <el-radio-button value="wechat">微信</el-radio-button>
                    <el-radio-button value="mail">邮件</el-radio-button>
                </el-radio-group>
                <el-button class="refresh" :icon="Refresh" :loading="channels.some(item => item.refreshing)" @click="refresh">刷新状态</el-button>
            </header>
            <el-empty v-if="!recent.length" description="暂无发送记录" :image-size="58" />
            <ul v-else class="history-list" aria-label="消息发送记录">
                <li v-for="entry in recent" :key="entry.provider + entry.id">
                    <span class="provider"><el-icon><component :is="entry.provider === 'smtp' ? Message : ChatDotRound" /></el-icon>{{ providers[entry.provider] }}</span>
                    <div class="event">
                        <strong>{{ entry.kind === 'test' ? '测试消息' : `${entry.site} · ${kinds[entry.kind]}` }}</strong>
                        <p v-if="entry.lastError" :class="entry.status === 'cancelled' ? 'hint' : 'error'">{{ entry.lastError }}</p>
                        <p v-if="entry.status === 'pending' && entry.tries" class="hint">下次发送：{{ formatTime(entry.nextAt) }}</p>
                    </div>
                    <span class="time">{{ formatTime(entry.occurredAt) }}（北京时间）</span>
                    <span class="delivery">
                        <small v-if="entry.tries > 1">第 {{ entry.tries }} 次</small>
                        <el-tag :type="statuses[entry.status].type" effect="plain">{{ entry.status === 'accepted' && entry.provider === 'smtp' ? 'SMTP 已接收' : statuses[entry.status].label }}</el-tag>
                    </span>
                </li>
            </ul>
        </section>
    </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { ChatDotRound, Check, Message, Refresh, TopRight } from '@element-plus/icons-vue'
import { kinds, useChannel, type WechatConfig, type MailConfig } from '@/utils/checkin-notifications'

const providers = { smtp: '邮件', serverchan: 'Server酱 Turbo' }
const statuses = {
    pending: { label: '待发送', type: 'info' },
    sending: { label: '发送中', type: 'warning' },
    accepted: { label: '平台已受理', type: 'success' },
    failed: { label: '发送失败', type: 'danger' },
    cancelled: { label: '已取消', type: 'info' }
} as const
const formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' })
const formatTime = (value: string | number) => formatter.format(new Date(value))
const active = ref<'wechat' | 'mail'>(useRoute().path === '/checkin/mail' ? 'mail' : 'wechat')
const filter = ref<'all' | 'wechat' | 'mail'>('all')
const wechat = useChannel('wechat', ({ hasToken, ...saved }: WechatConfig) => ({ ...saved, kinds: [...saved.kinds], token: '' }))
const mail = useChannel('mail', ({ hasPassword, ...saved }: MailConfig) => ({ ...saved, kinds: [...saved.kinds], password: '' }))
const channels = [wechat, mail]
const current = computed(() => active.value === 'wechat' ? wechat : mail)
const keepsPassword = computed(() => mail.state?.config.hasPassword && mail.state.config.host === mail.form?.host.toLowerCase() && mail.state.config.username === mail.form?.username)
const recent = computed(() => channels.filter((item) => filter.value === 'all' || filter.value === item.id)
    .flatMap((item) => item.recent).sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)))

function test() {
    if (filter.value !== 'all') filter.value = active.value
    void current.value.test()
}
function refresh() {
    for (const item of channels) void item.refresh(true)
}
</script>

<style scoped>
.notifications { min-width: 0; }
.page-header, .toggle, .credential-label, .actions, .history-header, .load-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
}
.page-header, .credential-label { justify-content: space-between; }
.toggle, .credential-label { font-weight: 600; }
h1 { font-size: 19px; }
h2 { font-size: 15px; }
.channels { margin-top: 10px; }
.channels :deep(.el-tabs__header) { margin: 0; }
.channels :deep(.el-tabs__nav-wrap::after) { height: 1px; }
.tab-label, .provider, .delivery { display: inline-flex; align-items: center; gap: 7px; }
.tab-label { font-weight: 600; }
small, .time, .hint, .error { color: var(--ui-muted); font-size: 13px; font-weight: 400; }
.tab-label small { font-size: 12px; }
.tab-label .enabled { color: var(--ui-accent); }
.tab-label .changed { color: var(--el-color-warning); }
.settings {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(240px, 1fr);
    padding-block: 20px;
    gap: 24px;
}
.fields { display: grid; gap: 14px 16px; align-content: start; min-width: 0; }
.push-fields { grid-template-columns: minmax(0, 1fr); max-width: 620px; }
.mail-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.fields :deep(.el-form-item) { margin-bottom: 0; }
.encryption { grid-column: 1 / -1; }
.credential-label { margin-bottom: 8px; }
.credential-label a { display: inline-flex; align-items: center; gap: 2px; color: var(--ui-accent); text-decoration: none; font-size: 13px; }
.credential-label a:hover { text-decoration: underline; }
.hint, .error { margin-top: 5px; }
.error { color: var(--el-color-danger); }
.policy { border-left: 1px solid var(--ui-border); padding-left: 24px; }
.policy h2 { margin-bottom: 6px; }
.policy :deep(.el-checkbox-group) { display: grid; }
.policy :deep(.el-checkbox) { margin-right: 0; }
.actions { padding-bottom: 18px; }
.actions :deep(.el-button + .el-button) { margin-left: 0; }
.load-error, .el-skeleton { margin-block: 18px; }
.history { border-top: 1px solid var(--ui-border); padding-top: 16px; }
.refresh { margin-left: auto; }
.history-list { list-style: none; padding: 0; margin: 12px 0 0; }
.history-list li {
    display: grid;
    grid-template-columns: 140px minmax(0, 1fr) auto 150px;
    gap: 4px 12px;
    align-items: center;
    border-top: 1px solid var(--ui-border);
    padding-block: 12px;
}
.event { overflow-wrap: anywhere; }
.event strong { font-weight: 600; }
.delivery { justify-self: end; }
.time { font-variant-numeric: tabular-nums; }
@media (max-width: 1080px) {
    .history-list li { grid-template-columns: minmax(0, 1fr) auto; }
    .delivery { grid-row: 1; grid-column: 2; }
    .event, .time { grid-column: 1 / -1; }
}
@media (max-width: 940px) {
    .settings { grid-template-columns: minmax(0, 1fr); gap: 16px; }
    .policy { border: 0; border-top: 1px solid var(--ui-border); padding: 12px 0 0; }
    .policy :deep(.el-checkbox-group) { grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); }
}
@media (max-width: 560px) {
    .mail-fields { grid-template-columns: minmax(0, 1fr); }
    .settings { padding-block: 14px; }
    .tab-label { gap: 4px; }
    .channels :deep(.el-tabs__item) { padding-inline: 9px; }
    .channels :deep(.el-tabs__item:first-child) { padding-left: 0; }
    .history-header .el-radio-group { order: 1; flex-basis: 100%; }
    .history-header :deep(.el-radio-button) { flex: 1; }
    .history-header :deep(.el-radio-button__inner) { width: 100%; }
    .history-list li { gap: 6px; }
    .delivery { gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
}
@media (max-width: 359px) {
    .actions :deep(.el-button) { flex: 1; padding-inline: 6px; }
    .history-list li { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
