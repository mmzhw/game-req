<template>
    <main class="business-panel mail-page" v-loading="loading">
        <header class="mail-header">
            <h1>邮件通知</h1>
            <el-tag v-if="state" :type="state.config.enabled ? 'success' : 'info'" effect="plain">{{ state.config.enabled ? '已启用' : '未启用' }}</el-tag>
        </header>
        <el-alert v-if="loadError" :title="loadError" type="error" :closable="false" show-icon />
        <el-button v-if="loadError" :icon="Refresh" @click="load">重新加载</el-button>
        <template v-if="state">
            <el-form :model="form" label-position="top" :disabled="saving" @submit.prevent="save">
                <div class="switch-row">
                    <label for="checkin-mail-enabled">签到失败通知</label>
                    <el-switch id="checkin-mail-enabled" v-model="form.enabled" aria-label="签到失败通知" />
                </div>
                <div class="mail-config">
                    <section class="mail-sender" aria-labelledby="mail-sender-heading">
                        <h2 id="mail-sender-heading">发件邮箱</h2>
                        <div class="sender-fields">
                            <el-form-item label="SMTP 登录账号">
                                <el-input v-model.trim="form.username" placeholder="邮箱地址或 SMTP 专用账号" maxlength="254" autocomplete="off" />
                            </el-form-item>
                            <el-form-item label="SMTP 授权码或密码">
                                <el-input v-model="form.password" type="password" maxlength="1024" autocomplete="new-password" :placeholder="keepsPassword ? '已保存，留空不修改' : '输入授权码或密码'" />
                            </el-form-item>
                            <el-form-item label="SMTP 服务器">
                                <el-input v-model.trim="form.host" placeholder="smtp.example.com" maxlength="253" />
                            </el-form-item>
                            <el-form-item label="端口">
                                <el-select v-model="form.port">
                                    <el-option v-for="port in ports" :key="port" :value="port" :label="String(port)" />
                                </el-select>
                            </el-form-item>
                            <el-form-item label="加密方式">
                                <el-radio-group v-model="form.mode">
                                    <el-radio-button value="tls">SSL/TLS</el-radio-button>
                                    <el-radio-button value="starttls">STARTTLS</el-radio-button>
                                </el-radio-group>
                            </el-form-item>
                            <el-form-item label="指定发件地址">
                                <el-input v-model.trim="form.fromAddress" placeholder="登录账号是邮箱时可留空" inputmode="email" maxlength="254" />
                            </el-form-item>
                        </div>
                    </section>
                    <section class="mail-recipient" aria-labelledby="mail-recipient-heading">
                        <h2 id="mail-recipient-heading">收件邮箱</h2>
                        <el-form-item label="通知接收地址">
                            <el-input v-model.trim="form.toAddress" placeholder="name@example.com" inputmode="email" maxlength="254" />
                        </el-form-item>
                    </section>
                </div>
                <div class="actions">
                    <el-button type="primary" native-type="submit" :disabled="!dirty" :loading="saving" :icon="Check">保存配置</el-button>
                    <el-button :disabled="dirty || !canTest" :loading="testing" :icon="Message" @click="testMail">发送测试邮件</el-button>
                </div>
            </el-form>
            <section class="mail-history">
                <header class="history-header">
                    <h2>最近发送</h2>
                    <el-button :icon="Refresh" :loading="refreshing" @click="refreshHistory(true)">刷新状态</el-button>
                </header>
                <el-empty v-if="!state.recent.length" class="history-empty" description="暂无发送记录" :image-size="48" />
                <ul v-else class="history-list" aria-label="邮件发送记录">
                    <li v-for="entry in state.recent" :key="entry.id" class="history-item">
                        <div class="entry-main">
                            <strong>{{ entry.site ? `${entry.site} · ` : '' }}{{ kinds[entry.kind] }}</strong>
                            <span>{{ formatTime(entry.occurredAt) }}（北京时间）</span>
                            <span v-if="entry.lastError" class="entry-error">{{ entry.lastError }}</span>
                        </div>
                        <el-tag :type="statuses[entry.status].type" effect="plain" size="small">{{ statuses[entry.status].label }}</el-tag>
                    </li>
                </ul>
            </section>
        </template>
    </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Check, Message, Refresh } from '@element-plus/icons-vue'
import { adminRequest } from '@/utils/admin-api'

type MailConfig = {
    enabled: boolean; host: string; port: number; mode: 'tls' | 'starttls'; username: string; fromAddress: string; toAddress: string; hasPassword: boolean
}
const statuses = {
    pending: { label: '待发送', type: 'info' },
    sending: { label: '发送中', type: 'warning' },
    accepted: { label: 'SMTP 已接收', type: 'success' },
    failed: { label: '发送失败', type: 'danger' },
    cancelled: { label: '已取消', type: 'info' }
} as const
const kinds = { test: '测试邮件', retry: '签到失败 · 将自动重试', final: '今日签到最终失败', unconfirmed: '签到结果未确认' }
type HistoryItem = { id: string; kind: keyof typeof kinds; site: string; occurredAt: string; status: keyof typeof statuses; lastError: string }
type MailState = { config: MailConfig; configured: boolean; recent: HistoryItem[] }
const api = '/api/checkin/mail'
const ports = [25, 465, 587, 2525]
const formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' })
const formatTime = (value: string) => formatter.format(new Date(value))
const form = reactive<Omit<MailConfig, 'hasPassword'> & { password: string }>({
    enabled: false, host: '', port: 465, mode: 'tls', username: '', password: '', fromAddress: '', toAddress: ''
})
const state = ref<MailState>()
const loading = ref(false)
const saving = ref(false)
const refreshing = ref(false)
const testId = ref('')
const testing = ref(false)
const loadError = ref('')
const dirty = computed(() => !!state.value && (form.password !== '' || Object.entries(state.value.config).some(([key, value]) => key !== 'hasPassword' && form[key as keyof typeof form] !== value)))
const keepsPassword = computed(() => state.value?.config.hasPassword && state.value.config.host === form.host.toLowerCase() && state.value.config.username === form.username)
const canTest = computed(() => !!state.value?.configured)
let interval: number | undefined

function setState(value: MailState) {
    state.value = value
    const { hasPassword, ...saved } = value.config
    Object.assign(form, saved, { password: '' })
}
async function load() {
    loading.value = true
    loadError.value = ''
    try {
        setState(await adminRequest<MailState>(api))
    } catch (err) {
        loadError.value = (err as Error).message
    } finally {
        loading.value = false
    }
}
async function save() {
    if (saving.value || !dirty.value) return
    saving.value = true
    try {
        setState(await adminRequest<MailState>(api, { ...form }))
        ElMessage.success('邮件配置已保存')
    } catch (err) {
        ElMessage.error((err as Error).message)
    } finally {
        saving.value = false
    }
}
async function refreshHistory(showError = false) {
    if (!state.value || refreshing.value || saving.value || document.hidden) return
    refreshing.value = true
    try {
        const next = await adminRequest<MailState>(api)
        state.value.recent = next.recent
        const test = next.recent.find((entry) => entry.id === testId.value)
        if (test && !['pending', 'sending'].includes(test.status)) {
            testing.value = false
            testId.value = ''
            if (test.status === 'accepted') ElMessage.success('测试邮件已被 SMTP 接收')
            else ElMessage.error(test.lastError || '测试邮件未发送')
        }
    } catch (err) {
        if (showError) ElMessage.error((err as Error).message)
    } finally {
        refreshing.value = false
    }
}
async function testMail() {
    if (dirty.value || !canTest.value || saving.value || testing.value) return
    testing.value = true
    try {
        const result = await adminRequest<{ id: string }>(api + '/test', {})
        testId.value = result.id
        await refreshHistory()
    } catch (err) {
        testing.value = false
        ElMessage.error((err as Error).message)
    }
}
onMounted(() => {
    void load()
    interval = window.setInterval(() => {
        if (testing.value || state.value?.config.enabled || state.value?.recent.some((entry) => ['pending', 'sending'].includes(entry.status))) void refreshHistory()
    }, 5000)
})
onUnmounted(() => window.clearInterval(interval))
</script>

<style scoped>
.mail-page { min-width: 0; color: var(--ui-text); }
.mail-header, .history-header, .switch-row, .actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.mail-header { margin-bottom: 16px; }
h1, h2 { margin: 0; line-height: 1.4; }
h1 { font-size: 19px; }
h2 { font-size: 15px; }
.switch-row { margin-bottom: 16px; }
.switch-row label { font-weight: 650; }
.mail-config {
    display: grid;
    grid-template-columns: min(66.667%, 860px) minmax(0, 1fr);
    border-block: 1px solid var(--ui-border);
}
.mail-sender, .mail-recipient { min-width: 0; padding-block: 18px; }
.mail-sender { padding-right: 20px; }
.mail-recipient { border-left: 1px solid var(--ui-border); padding-left: 20px; }
.mail-config h2 { margin-bottom: 12px; }
.sender-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 16px; }
.mail-config :deep(.el-form-item) { min-width: 0; margin-bottom: 0; }
.mail-recipient :deep(.el-form-item) { max-width: 400px; }
.sender-fields :deep(.el-select) { width: 100%; }
@media (max-width: 920px) {
    .mail-config { grid-template-columns: minmax(0, 1fr); }
    .mail-sender { padding-right: 0; }
    .mail-recipient { border-left: 0; border-top: 1px solid var(--ui-border); padding-left: 0; }
}
@media (max-width: 560px) {
    .sender-fields { grid-template-columns: minmax(0, 1fr); }
}
.actions { padding-block: 14px; }
.actions :deep(.el-button + .el-button) { margin-left: 0; }
.mail-history { border-top: 1px solid var(--ui-border); padding-top: 14px; }
.history-header { justify-content: space-between; }
.history-empty { padding-block: 24px; }
.history-empty :deep(.el-empty__description) { margin-top: 10px; }
.history-list { padding: 0; margin: 8px 0 0; list-style: none; }
.history-item { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px; border-bottom: 1px solid var(--ui-border); padding: 10px 0; }
.entry-main { display: grid; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
.entry-main span { color: var(--ui-muted); font-size: 13px; }
.entry-main .entry-error { color: var(--el-color-danger-dark-2); }
.mail-page > .el-alert { margin-bottom: 12px; }
</style>
