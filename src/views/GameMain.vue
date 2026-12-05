<template>
    <div class="game-page">
        <game-req-new v-if="routeType" :key="routeType" :route-type="routeType" @submitted="submitted" />
        <section class="send-history" aria-labelledby="send-history-title">
            <header class="history-header">
                <div><h2 id="send-history-title">发送历史</h2><p>北京时间 · 保留 90 天</p></div>
                <el-button :icon="Refresh" :loading="loading" @click="refresh">刷新</el-button>
            </header>
            <div class="history-filters">
                <el-date-picker v-model="dates" type="daterange" value-format="YYYY-MM-DD" range-separator="至" start-placeholder="开始日期" end-placeholder="结束日期" aria-label="发送日期" />
                <el-select v-model="status" placeholder="全部批次状态" clearable aria-label="批次状态">
                    <el-option v-for="(label, value) in jobLabels" :key="value" :label="label" :value="value" />
                </el-select>
            </div>
            <el-alert v-if="historyError" :title="historyError" type="error" :closable="false" show-icon />
            <el-table :data="jobs" row-key="id" empty-text="暂无发送记录">
                <el-table-column label="提交时间" min-width="150"><template #default="{ row }">{{ formatTime(row.created_at) }}</template></el-table-column>
                <el-table-column label="批次状态" width="96"><template #default="{ row }"><el-tag size="small" :type="row.status === 'interrupted' ? 'warning' : 'info'">{{ jobLabels[row.status as JobStatus] }}</el-tag></template></el-table-column>
                <el-table-column label="请求处理结果" min-width="260">
                    <template #default="{ row }">
                        <div class="result-summary"><span v-for="item in summarize(row)" :key="item.label">{{ item.label }} {{ item.count }}</span></div>
                    </template>
                </el-table-column>
                <el-table-column label="查看" width="70"><template #default="{ row }"><el-button link type="primary" @click="openJob(row.id)">明细</el-button></template></el-table-column>
            </el-table>
            <el-pagination v-if="total > 10" v-model:current-page="page" small layout="prev, pager, next" :pager-count="5" :page-size="10" :total="total" />
        </section>
        <ScrollDialog v-model="detailsOpen" title="发送批次明细" width="min(880px, calc(100vw - 24px))" @closed="clearDetails">
            <el-alert v-if="detailsError" :title="detailsError" type="error" :closable="false" show-icon />
            <template v-if="details">
                <p class="detail-meta">{{ formatTime(details.job.created_at) }} · {{ jobLabels[details.job.status] }} · 共 {{ details.total }} 条</p>
                <el-table :data="details.results" row-key="position">
                    <el-table-column prop="round" label="轮次" width="55" />
                    <el-table-column prop="request_index" label="顺序" width="55" />
                    <el-table-column prop="operation" label="操作" min-width="100" />
                    <el-table-column prop="account" label="账号" width="84" />
                    <el-table-column prop="method" label="方法" width="65" />
                    <el-table-column label="结果" min-width="125"><template #default="{ row }">{{ resultLabels[row.status as ResultStatus] }}</template></el-table-column>
                    <el-table-column label="HTTP" width="65"><template #default="{ row }">{{ row.http_status ?? '—' }}</template></el-table-column>
                    <el-table-column label="耗时" width="90"><template #default="{ row }">{{ row.duration_ms == null ? '—' : `${row.duration_ms} ms` }}</template></el-table-column>
                </el-table>
                <el-pagination v-if="details.total > 20" v-model:current-page="detailPage" small layout="prev, pager, next" :pager-count="5" :page-size="20" :total="details.total" />
            </template>
        </ScrollDialog>
    </div>
</template>

<script lang="ts" setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Refresh } from '@element-plus/icons-vue'
import GameReqNew from '@/views/GameReq.vue'
import ScrollDialog from '@/components/ScrollDialog.vue'
import { adminRequest } from '@/utils/admin-api'
import type { GameRecord } from '@/utils/game-templates'

const jobLabels = { running: '处理中', completed: '处理完毕', interrupted: '服务中断' }
const resultLabels = { pending: '待发送', sending: '发送中', platform_success: '平台确认成功', platform_failed: '平台确认失败', http_response: '仅 HTTP 响应', not_sent: '未发送', unconfirmed: '结果待确认' }
type JobStatus = keyof typeof jobLabels
type ResultStatus = keyof typeof resultLabels
type Job = { id: string; status: JobStatus; total: number; created_at: string; counts?: Partial<Record<ResultStatus, number>> }
type Result = { position: number; round: number; request_index: number; operation: string; account: string; method: string; status: ResultStatus; http_status: number | null; duration_ms: number | null }
type Details = { job: Job; results: Result[]; total: number }

const route = useRoute()
const routeType = computed(() => String(route.params.id || ''))
const base = computed(() => `/api/games/${encodeURIComponent(routeType.value)}/send-history`)
const jobs = ref<Job[]>([])
const page = ref(1)
const total = ref(0)
const dates = ref<[string, string] | null>(null)
const status = ref<JobStatus | ''>('')
const loading = ref(false)
const historyError = ref('')
const detailsOpen = ref(false)
const details = ref<Details | null>(null)
const detailsError = ref('')
const detailPage = ref(1)
const activeJob = ref('')
let listRequest = 0
let detailRequest = 0
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const formatTime = (value: string) => dateFormat.format(new Date(value))
const summarize = (job: Job) => Object.entries(resultLabels).flatMap(([status, label]) => {
    const count = job.counts?.[status as ResultStatus] || 0
    return count ? [{ label, count }] : []
})

async function loadJobs() {
    if (!routeType.value) return
    const request = ++listRequest
    const query = new URLSearchParams({ page: String(page.value) })
    if (status.value) query.set('status', status.value)
    if (dates.value) { query.set('from', dates.value[0]); query.set('to', dates.value[1]) }
    try {
        const result = await adminRequest<{ jobs: Job[]; total: number }>(`${base.value}?${query}`)
        if (request !== listRequest) return
        total.value = result.total
        const lastPage = Math.max(1, Math.ceil(total.value / 10))
        if (page.value > lastPage) { page.value = lastPage; return }
        jobs.value = result.jobs
        historyError.value = ''
    } catch (error) {
        if (request === listRequest) historyError.value = (error as Error).message
    }
}
async function loadDetails() {
    if (!detailsOpen.value || !activeJob.value) return
    const request = ++detailRequest
    try {
        const record = await adminRequest<Details>(`${base.value}/${encodeURIComponent(activeJob.value)}?page=${detailPage.value}`)
        if (request !== detailRequest) return
        details.value = record
        detailsError.value = ''
    } catch (error) {
        if (request === detailRequest) detailsError.value = (error as Error).message
    }
}
function clearDetails() {
    detailRequest++
    activeJob.value = ''
    details.value = null
    detailsError.value = ''
}
function openJob(jobId: string) {
    clearDetails()
    activeJob.value = jobId
    detailPage.value = 1
    detailsOpen.value = true
    void loadDetails()
}
async function refresh() {
    loading.value = true
    try { await Promise.all([loadJobs(), loadDetails()]) } finally { loading.value = false }
}
function submitted(jobId: string) {
    dates.value = null
    status.value = ''
    page.value = 1
    void loadJobs()
    if (jobId) openJob(jobId)
}

watch(routeType, async (id) => {
    jobs.value = []
    total.value = 0
    historyError.value = ''
    page.value = 1
    dates.value = null
    status.value = ''
    detailsOpen.value = false
    clearDetails()
    if (!id) return
    void loadJobs()
    try {
        const game = await adminRequest<GameRecord>(`/api/games/${encodeURIComponent(id)}`)
        if (routeType.value === id) document.title = `${game.name} - 后台发送`
    } catch { /* The game form handles load failures. */ }
}, { immediate: true })
watch([dates, status], () => { if (page.value !== 1) page.value = 1; else void loadJobs() })
watch(page, loadJobs)
watch(detailPage, loadDetails)

let ws: WebSocket | undefined
let heartbeat: number | undefined
let reconnect: number | undefined
let scheduledRefresh: number | undefined
function scheduleRefresh() {
    if (scheduledRefresh !== undefined) return
    scheduledRefresh = window.setTimeout(() => {
        scheduledRefresh = undefined
        void loadJobs()
        void loadDetails()
    }, 300)
}
function connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    ws = new WebSocket(`${protocol}//${location.host}/ws`)
    ws.onopen = () => {
        scheduleRefresh()
        heartbeat = window.setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.send('ping') }, 10000)
    }
    ws.onmessage = ({ data }) => {
        if (data === 'pong') return
        try {
            const event = JSON.parse(data)
            if (event.type === 'game-send-history' && event.game === routeType.value) scheduleRefresh()
        } catch { /* Ignore unsupported messages from older servers. */ }
    }
    ws.onclose = () => {
        window.clearInterval(heartbeat)
        reconnect = window.setTimeout(connect, 2000)
    }
}
onMounted(connect)
onUnmounted(() => {
    window.clearInterval(heartbeat)
    window.clearTimeout(reconnect)
    window.clearTimeout(scheduledRefresh)
    if (ws) { ws.onclose = null; ws.close() }
})
</script>

<style scoped>
.game-page { display: grid; gap: 20px; min-width: 0; }
.send-history { min-width: 0; padding: 16px 0 0; border-top: 1px solid var(--el-border-color); }
.history-header { display: flex; justify-content: space-between; align-items: start; gap: 12px; }
.history-header h2 { margin: 0; font-size: 17px; }
.history-header p, .detail-meta { margin: 5px 0 12px; color: var(--el-text-color-secondary); font-size: 13px; }
.history-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.history-filters :deep(.el-date-editor) { width: min(100%, 275px); flex: 0 1 auto; }
.history-filters .el-select { width: 148px; }
.result-summary { display: flex; flex-wrap: wrap; gap: 2px 16px; font-size: 13px; }
.el-pagination { margin-top: 12px; justify-content: flex-end; }
@media (max-width: 768px) { .game-page { gap: 14px; } }
</style>
