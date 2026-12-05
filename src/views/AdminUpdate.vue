<template>
    <section class="update-page">
        <ControlServer @changed="onOperationChanged" />
        <section class="history-panel" aria-labelledby="update-history-title">
            <header class="history-header">
                <h2 id="update-history-title">更新与重启日志</h2>
                <el-button :icon="Refresh" :loading="loading" @click="loadHistory()">刷新日志</el-button>
            </header>
            <el-alert v-if="error" class="history-error" :title="error" type="error" :closable="false" show-icon />
            <div v-if="jobs.length" class="history-list">
                <article v-for="job in jobs" :key="job.id" class="history-row">
                    <div class="job-time">
                        <time :datetime="job.createdAt">{{ formatTime(job.createdAt) }}</time>
                        <small>{{ job.dateEstimated ? '旧记录归档时间' : duration(job) }}</small>
                    </div>
                    <div class="job-kind">
                        <strong>{{ updateKinds[job.kind] }}</strong>
                        <small v-if="job.version">目标版本 {{ job.version }}</small>
                    </div>
                    <div class="job-result">
                        <el-tag size="small" :type="updatePhaseType(job.phase)">{{ updatePhases[job.phase] }}</el-tag>
                        <span>{{ job.message }}</span>
                    </div>
                    <el-button :icon="Document" link type="primary" @click="openDetail(job.id)">详情</el-button>
                </article>
            </div>
            <div v-else-if="!error" class="empty-state">{{ loading ? '正在读取更新日志…' : '暂无更新或重启记录' }}</div>
            <footer v-if="total" class="history-footer">
                <span>共 {{ total }} 条 · 北京时间</span>
                <el-pagination :current-page="page" :page-size="limit" :total="total" :page-sizes="[10, 20, 50]" :pager-count="5"
                    layout="sizes, prev, pager, next" small background @current-change="changePage" @size-change="changeSize" />
            </footer>
        </section>

        <ScrollDialog v-model="detailVisible" title="操作详情" width="min(640px, 94vw)" @closed="clearDetail">
            <el-alert v-if="detailError" :title="detailError" type="error" :closable="false" show-icon />
            <p v-else-if="!detail" class="empty-state">正在读取操作详情…</p>
            <template v-if="detail">
                <header class="detail-header">
                    <h3>{{ updateKinds[detail.kind] }}</h3>
                    <el-tag :type="updatePhaseType(detail.phase)">{{ updatePhases[detail.phase] }}</el-tag>
                </header>
                <p class="detail-message">{{ detail.message }}</p>
                <dl class="detail-fields">
                    <div><dt>{{ detail.dateEstimated ? '旧记录归档时间' : '开始时间' }}</dt><dd>{{ formatTime(detail.createdAt) }}</dd></div>
                    <div v-if="!detail.dateEstimated"><dt>{{ detail.finishedAt ? '结束时间' : '最近进展' }}</dt><dd>{{ formatTime(detail.finishedAt || detail.updatedAt) }}</dd></div>
                    <div v-if="!detail.dateEstimated"><dt>耗时</dt><dd>{{ duration(detail) }}</dd></div>
                    <div v-if="detail.fromVersion"><dt>操作前服务端版本</dt><dd>{{ detail.fromVersion }}</dd></div>
                    <div v-if="detail.version"><dt>目标版本</dt><dd>{{ detail.version }}</dd></div>
                    <div v-if="detail.filename"><dt>更新包</dt><dd>{{ detail.filename }}<small v-if="detail.bytes !== undefined">{{ formatBytes(detail.bytes) }}</small></dd></div>
                    <div class="operation-id"><dt>操作编号</dt><dd><code>{{ detail.id }}</code></dd></div>
                </dl>
                <h3 class="timeline-title">执行步骤 <small>北京时间</small></h3>
                <ol class="timeline">
                    <li v-for="(event, index) in detail.events" :key="index">
                        <time :datetime="event.at">{{ formatTime(event.at) }}</time>
                        <span>{{ event.message }}</span>
                    </li>
                </ol>
            </template>
            <template #footer><el-button @click="detailVisible = false">关闭</el-button></template>
        </ScrollDialog>
    </section>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { Document, Refresh } from '@element-plus/icons-vue'
import axios from 'axios'
import ControlServer from '@/components/Control-Server.vue'
import ScrollDialog from '@/components/ScrollDialog.vue'
import { updateKinds, updatePhases, updatePhaseType, updateTerminal, type UpdateJob, type UpdateDetail } from '@/types/update'

const jobs = ref<UpdateJob[]>([])
const page = ref(1)
const limit = ref(10)
const total = ref(0)
const loading = ref(true)
const error = ref('')
const detail = ref<UpdateDetail | null>(null)
const detailVisible = ref(false)
const detailError = ref('')
let request = 0
let detailRequest = 0
let detailId = ''
let timer: number
const formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const formatTime = (date: string) => formatter.format(new Date(date))
const duration = (job: UpdateJob) => {
    if (!job.finishedAt) return '进行中'
    const ms = Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.createdAt))
    if (ms < 1000) return `${ms} 毫秒`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`
    return `${Math.floor(ms / 60_000)} 分 ${Math.floor(ms / 1000) % 60} 秒`
}
const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`

async function loadHistory(quiet = false) {
    const current = ++request
    if (!quiet) loading.value = true
    try {
        const { data } = await axios.get<{ jobs: UpdateJob[]; page: number; total: number }>('/api/update/jobs', { params: { page: page.value, limit: limit.value }, timeout: 5000 })
        if (request !== current) return
        jobs.value = data.jobs
        total.value = data.total
        page.value = data.page
        error.value = ''
    } catch (cause) {
        if (request !== current || quiet) return
        error.value = axios.isAxiosError(cause) && cause.response?.status === 404 ? '当前服务端不支持更新日志，请同时更新服务端。' : '暂时无法读取更新日志。'
    } finally {
        if (request === current) loading.value = false
    }
}
function changePage(value: number) { page.value = value; void loadHistory() }
function changeSize(value: number) { limit.value = value; changePage(1) }
function onOperationChanged() { changePage(1) }
function clearDetail() {
    if (detailVisible.value) return
    detailRequest++
    detailId = ''
    detail.value = null
    detailError.value = ''
}
async function loadDetail(id: string, quiet = false) {
    const current = ++detailRequest
    try {
        const { data } = await axios.get<UpdateDetail>(`/api/update/jobs/${id}`, { timeout: 5000 })
        if (detailRequest !== current || !detailVisible.value) return
        detail.value = data
        detailError.value = ''
    } catch {
        if (detailRequest === current && detailVisible.value && !quiet) detailError.value = '暂时无法读取操作详情。'
    }
}
function openDetail(id: string) {
    detailId = id
    detail.value = null
    detailError.value = ''
    detailVisible.value = true
    void loadDetail(id)
}
onMounted(() => {
    void loadHistory()
    timer = window.setInterval(() => {
        if (!loading.value && jobs.value.some((job) => !updateTerminal(job.phase))) void loadHistory(true)
        if (detailVisible.value && detail.value && !updateTerminal(detail.value.phase)) void loadDetail(detailId, true)
    }, 5500)
})
onUnmounted(() => { window.clearInterval(timer); request++; detailRequest++ })
</script>

<style scoped>
.update-page { display: grid; gap: 16px; min-width: 0; color: var(--ui-text); }
.history-panel { min-width: 0; background: var(--ui-surface); border: 1px solid var(--ui-border); border-radius: var(--ui-radius); }
.history-header, .history-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 12px 16px; }
.history-header h2, .detail-header h3 { margin: 0; font-size: 16px; }
.history-error { margin: 8px 16px; width: auto; }
.history-row { display: grid; grid-template-columns: 156px 128px minmax(0, 1fr) auto; align-items: center; gap: 14px; padding: 10px 16px; min-height: 60px; border-top: 1px solid var(--ui-border); font-size: 13px; }
.history-row:nth-child(even) { background: var(--ui-subtle); }
.history-row .el-button { min-height: 32px; }
.job-time, .job-kind, .job-result, .detail-fields dd { min-width: 0; overflow-wrap: anywhere; }
.job-time { font-variant-numeric: tabular-nums; }
.job-time small, .job-kind small, .detail-fields small { display: block; margin-top: 3px; color: var(--ui-muted); font-size: 12px; }
.job-result { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 9px; }
.history-footer, .empty-state { border-top: 1px solid var(--ui-border); color: var(--ui-muted); font-size: 13px; }
.history-footer :deep(.el-pagination) { max-width: 100%; flex-wrap: wrap; row-gap: 5px; }
.empty-state { margin: 0; padding: 24px 16px; }
.detail-header { display: flex; align-items: center; gap: 10px; }
.detail-message { margin: 8px 0 14px; overflow-wrap: anywhere; }
.detail-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 16px; margin: 0; padding: 12px; background: var(--ui-subtle); border: 1px solid var(--ui-border); border-radius: var(--ui-radius); }
.detail-fields dt, .timeline time, .timeline-title small { color: var(--ui-muted); font-size: 12px; font-weight: 400; }
.detail-fields dd { margin: 4px 0 0; }
.operation-id { grid-column: 1 / -1; }
.timeline-title { margin: 18px 0 8px; font-size: 14px; }
.timeline-title small { margin-inline-start: 5px; }
.timeline { list-style: none; padding: 0; margin: 0; }
.timeline li { display: grid; grid-template-columns: minmax(112px, 140px) minmax(0, 1fr); gap: 8px; padding: 7px 0; border-top: 1px solid var(--ui-border); overflow-wrap: anywhere; }
@media (max-width: 720px) {
    .history-row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 10px; }
    .job-time { grid-area: 1 / 1; }
    .job-kind { grid-area: 2 / 1; }
    .job-result { grid-area: 3 / 1 / 4 / -1; }
    .history-row .el-button { grid-area: 1 / 2 / 3; }
}
@media (max-width: 430px) {
    .timeline li { grid-template-columns: 1fr; gap: 3px; }
}
</style>
