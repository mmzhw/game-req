<template>
    <div class="checkin-page" v-loading="loading">
        <header class="page-header">
            <div class="retry-action">
                <el-button type="primary" :icon="Timer" :disabled="!state || saving" @click="retryOpen = true">重试设置</el-button>
                <span v-if="state">{{ retrySummary(state.config.retryPolicy) }}</span>
            </div>
            <el-button @click="refresh()" :loading="refreshing">刷新状态</el-button>
        </header>
        <CheckinRetryDialog v-if="retryOpen && state" :key="provider" :sites="[{ id: provider, name: siteName, retryPolicy: state.config.retryPolicy }]"
            @saved="refresh(false, true)" @close="retryOpen = false" />

        <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="page-alert" />

        <section class="overview" v-if="state">
            <div class="summary-item">
                <span class="summary-label">自动签到</span>
                <strong><i :class="['status-dot', { active: state.config.enabled }]" />{{ state.config.enabled ? '已开启' : '未开启' }}</strong>
                <small>北京时间 · {{ state.config.scheduleMode === 'random' ? `每日随机 ${state.config.randomStart}–${state.config.randomEnd}` : `每天 ${state.config.time}` }}</small>
            </div>
            <div class="summary-item">
                <span class="summary-label">{{ state.runtime.nextIsRetry ? '下次自动重试' : '下次执行' }}</span>
                <strong>{{ state.runtime.running ? '正在执行' : formatTime(state.runtime.nextRunAt) }}</strong>
                <small v-if="state.runtime.nextIsRetry">第 {{ state.runtime.retryCount + 1 }} 次重试 · 今日上限 {{ retryLimit(state.config.retryPolicy) }} 次</small>
                <small v-else>{{ state.runtime.nextRunAt ? '由后台服务自动触发' : '保存配置并开启后开始计时' }}</small>
            </div>
            <div class="summary-item">
                <span class="summary-label">今日签到结果</span>
                <strong>{{ latest ? statusLabel(latest.status) : '今日暂无记录' }}</strong>
                <small>{{ latest ? formatTime(latest.finishedAt || latest.startedAt) : '北京时间' }}<template v-if="state.runtime.retryReason"> · {{ retryReasons[state.runtime.retryReason] }}</template></small>
            </div>
        </section>

        <div class="page-columns">
            <el-card shadow="never" class="config-card">
                <template #header>
                    <div class="card-heading">
                        <div class="card-title">
                            <h2>{{ siteName }}</h2>
                            <a :href="signPage" target="_blank" rel="noreferrer">打开站点 ↗</a>
                        </div>
                        <el-tag effect="plain">{{ authLabel }}</el-tag>
                    </div>
                </template>
                <el-form label-position="top" @submit.prevent="save">
                    <div class="form-row">
                        <el-form-item label="自动签到">
                            <el-switch v-model="form.enabled" active-text="开启" inactive-text="关闭" />
                        </el-form-item>
                        <el-form-item label="执行方式">
                            <el-radio-group v-model="form.scheduleMode">
                                <el-radio-button value="fixed">固定时间</el-radio-button>
                                <el-radio-button value="random">每日随机</el-radio-button>
                            </el-radio-group>
                        </el-form-item>
                    </div>
                    <el-form-item v-if="form.scheduleMode === 'fixed'" label="每日执行时间（北京时间）">
                        <el-time-picker v-model="form.time" format="HH:mm" value-format="HH:mm" :clearable="false" style="width: 100%" />
                    </el-form-item>
                    <div v-else class="form-row">
                        <el-form-item label="最早执行时间（北京时间）">
                            <el-time-picker v-model="form.randomStart" format="HH:mm" value-format="HH:mm" :clearable="false" style="width: 100%" />
                        </el-form-item>
                        <el-form-item label="最晚执行时间（北京时间）">
                            <el-time-picker v-model="form.randomEnd" format="HH:mm" value-format="HH:mm" :clearable="false" style="width: 100%" />
                        </el-form-item>
                    </div>
                    <el-form-item :label="accountLabel">
                        <el-input v-model="form.account" :placeholder="accountPlaceholder" maxlength="64" />
                        <p v-if="accountHelp" class="field-help">{{ accountHelp }}</p>
                    </el-form-item>
                    <el-form-item v-if="!usesPassword">
                        <template #label>
                            <div class="credential-label">
                                <span>Cookie <el-tag v-if="state?.config.hasCookie" size="small" type="success">已保存</el-tag></span>
                                <template v-if="provider === 'kuku'">
                                    <input ref="kukuHarInput" type="file" accept=".har,.json" hidden @change="importKukuHar" />
                                    <el-button link type="primary" :icon="FolderOpened" :loading="readingHar" :disabled="saving" @click="kukuHarInput?.click()">导入 HAR</el-button>
                                </template>
                                <button v-if="canRequestCredential" type="button" class="credential-button" @click="requestCredential">从浏览器获取</button>
                            </div>
                        </template>
                        <el-input v-model="form.cookie" type="password" show-password autocomplete="off" :disabled="readingHar" :placeholder="state?.config.hasCookie ? '已保存登录信息，留空会保留；更新时重新获取或粘贴' : providerConfig.credentialPlaceholder || '从浏览器获取，或粘贴完整 Cookie'" />
                        <p v-if="provider === 'kuku'" class="field-help">HAR 仅在本机解析。保存时只保留 kuku.baidu.com 的 BDUSS。</p>
                        <p v-else class="field-help">先在同一浏览器登录{{ siteName }}，再获取 Cookie，最后点击“保存配置”。</p>
                        <el-button v-if="canRequestCredential" link type="primary" @click="helperDialog = true">凭据助手没有反应？查看设置方法</el-button>
                        <p class="field-help" v-if="state?.config.credentialsUpdatedAt">上次更新：{{ formatTime(state.config.credentialsUpdatedAt) }}</p>
                    </el-form-item>
                    <template v-if="usesPassword">
                        <el-form-item>
                            <template #label>
                                <div class="credential-label">
                                    <span>{{ credentialLabel }} <el-tag v-if="state?.config.hasPassword" size="small" type="success">已保存</el-tag></span>
                                    <button v-if="canRequestCredential" type="button" class="credential-button" @click="requestCredential">从浏览器获取</button>
                                </div>
                            </template>
                            <el-input v-model="form.password" type="password" show-password autocomplete="new-password" :placeholder="state?.config.hasPassword ? credentialSavedPlaceholder : credentialPlaceholder" />
                            <p class="field-help">{{ credentialHelp }}</p>
                            <el-button v-if="canRequestCredential" link type="primary" @click="helperDialog = true">凭据助手没有反应？查看设置方法</el-button>
                        </el-form-item>
                        <template v-if="requiresInsecureLogin">
                            <el-alert title="本项目的 FNAT 自动登录会通过 HTTP 提交账号密码，可能被网络中间方读取。" type="warning" :closable="false" show-icon class="login-warning" />
                            <el-checkbox v-model="form.allowInsecureLogin" class="risk-confirm">我确认并允许通过 FNAT 当前的 HTTP 登录入口自动登录</el-checkbox>
                        </template>
                    </template>
                    <el-collapse class="advanced-settings">
                        <el-collapse-item title="网络与首次配置" name="network">
                            <el-form-item label="代理地址（留空直连）">
                                <el-input v-model="form.proxy" placeholder="例如 http://192.168.0.150:7890" />
                            </el-form-item>
                            <el-form-item v-if="requiresFingerprint" label="站点浏览器标识">
                                <el-input v-model="form.fingerprint" type="password" show-password :placeholder="state?.config.hasFingerprint ? '已保存，日常更新 Cookie 无需修改' : '首次配置时填写站点标识'" />
                                <p class="field-help">首次验证时已保存；更新 Cookie 时会继续保留。</p>
                            </el-form-item>
                        </el-collapse-item>
                    </el-collapse>
                    <div class="form-actions">
                        <el-button type="primary" :loading="saving" :disabled="readingHar" @click="save">保存配置</el-button>
                        <el-button :loading="inspecting" :disabled="!state?.config.credentialsReady || state?.runtime.running" @click="inspect">检查登录态</el-button>
                        <el-button :loading="running" :disabled="!state?.config.credentialsReady || state?.runtime.todayClaimed || state?.runtime.running || drawing" @click="run()">{{ state?.runtime.retryAvailable ? '立即重试' : '立即签到' }}</el-button>
                    </div>
                    <p class="field-help guard-note">每天最多提交一次。提交前失败可手动重试，不占自动重试次数。已提交或结果不明时不重试。检查登录态不会签到。</p>
                    <template v-if="isFnat && state?.lottery">
                        <el-divider />
                        <el-form-item label="自动免费抽奖（随签到计划执行）">
                            <el-switch v-model="form.lotteryEnabled" :disabled="!form.enabled" active-text="开启" inactive-text="关闭" />
                        </el-form-item>
                        <el-button :loading="drawing" :disabled="!state.config.credentialsReady || state.runtime.running || state.lottery.todayClaimed || running" @click="run(true)">立即免费抽奖</el-button>
                    </template>
                    <el-alert v-if="inspection" :type="inspection.signed ? 'success' : 'info'" :title="inspection.account + ' · ' + (inspection.signed ? '今日已签到' : '登录有效，今日尚未签到') + (inspection.counters ? ' · ' + counterSummary(inspection.counters) : '')" :closable="false" show-icon />
                </el-form>
            </el-card>

            <el-card shadow="never" class="record-card">
                <template #header>
                    <div class="card-heading">
                        <h2 id="checkin-history-title">执行记录</h2>
                        <span class="subtle">北京时间</span>
                    </div>
                </template>
                <el-tabs v-if="isFnat" class="history-tabs" :model-value="historyKind" @tab-change="changeHistoryKind">
                    <el-tab-pane label="签到" name="sign" />
                    <el-tab-pane label="免费抽奖" name="draw" />
                </el-tabs>
                <div ref="historyViewport" class="history-scroll" role="region" aria-labelledby="checkin-history-title" :tabindex="historyRecords.length && !historyError ? 0 : undefined">
                    <el-alert v-if="historyError" class="history-error" :title="historyError" type="error" :closable="false" show-icon />
                    <el-empty v-else-if="!historyRecords.length" description="暂无执行记录" :image-size="72" />
                    <table v-else class="history-table" aria-labelledby="checkin-history-title">
                        <colgroup><col class="time-col" /><col class="status-col" /><col /><col class="action-col" /></colgroup>
                        <thead>
                            <tr><th scope="col">执行时间</th><th scope="col">状态</th><th scope="col">执行摘要</th><th scope="col">操作</th></tr>
                        </thead>
                        <tbody>
                            <tr v-for="record in historyRecords" :key="record.attemptId">
                                <td>
                                    <time class="history-time" :datetime="record.startedAt">
                                        {{ record.date }}<small>{{ historyClock.format(new Date(record.startedAt)) }}</small>
                                    </time>
                                </td>
                                <td><el-tag :type="statusType(record.status)" size="small">{{ historyKind === 'draw' && record.status === 'skipped' ? '次数已用完' : statusLabel(record.status, historyKind === 'draw') }}</el-tag></td>
                                <td>
                                    <span class="history-message" :title="record.message">{{ record.message || '—' }}</span>
                                    <small class="history-meta">{{ sourceLabel(record) }} · 第 {{ record.attemptNumber }} 次</small>
                                </td>
                                <td><el-button class="history-details" link type="primary" :icon="Tickets" @click="showRequest(record, historyKind === 'draw')">详情</el-button></td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div v-if="!historyError && historyTotal" class="history-toolbar">
                    <span class="subtle">共 {{ historyTotal }} 条</span>
                    <el-pagination v-if="historyTotal > historyPageSize" small layout="prev, pager, next" :pager-count="5"
                        :total="historyTotal" :page-size="historyPageSize" :current-page="historyPage" @update:current-page="changeHistoryPage" />
                </div>
            </el-card>
        </div>

        <footer>后台时间：{{ formatTime(state?.runtime.serverTime) }} · 时区 Asia/Shanghai <span>关闭本页面不影响后台执行</span></footer>

        <ScrollDialog v-model="inspectionDialog" title="登录态检查失败" width="min(560px, 94vw)">
            <div class="request-details"><pre>{{ inspectionFailure }}</pre></div>
            <textarea ref="inspectionCopyInput" class="diagnostic-copy-input" aria-hidden="true" tabindex="-1" />
            <template #footer>
                <el-button :icon="CopyDocument" @click="copyDiagnosticText(inspectionFailure, inspectionCopyInput)">复制诊断</el-button>
                <el-button type="primary" @click="inspectionDialog = false">关闭</el-button>
            </template>
        </ScrollDialog>

        <ScrollDialog v-model="requestDialog" title="执行详情" width="min(672px, 94vw)">
            <template v-if="selectedRecord">
                <p class="request-summary">{{ selectedRecord.date }} · {{ sourceLabel(selectedRecord) }} · {{ statusLabel(selectedRecord.status, selectedAction === '抽奖') }}</p>
                <div class="request-details">
                    <section v-for="section in diagnosticSections" :key="section.title">
                        <h3>{{ section.title }}</h3>
                        <pre>{{ section.text }}</pre>
                    </section>
                </div>
                <textarea ref="diagnosticCopyInput" class="diagnostic-copy-input" readonly tabindex="-1" aria-hidden="true" />
            </template>
            <template #footer>
                <el-button :icon="CopyDocument" @click="copyDiagnostics">复制诊断</el-button>
                <el-button type="primary" @click="requestDialog = false">关闭</el-button>
            </template>
        </ScrollDialog>

        <ScrollDialog v-if="canRequestCredential" v-model="helperDialog" title="使用签到凭据助手" width="min(560px, 92vw)">
            <ol class="helper-steps">
                <li>在 Chrome 扩展管理页打开开发者模式，加载仓库中的 <code>chrome-extension</code> 目录。</li>
                <li>保持当前页面打开，点击浏览器工具栏中的“签到凭据助手”，授权当前来源：<code>{{ localOrigin }}</code></li>
                <li>在同一浏览器登录{{ siteName }}。</li>
                <li v-if="provider === 'bbxy'">百变小樱使用会话存储登录时，需要保留实际登录标签页。</li>
                <li>返回本页点击“从浏览器获取”，在新窗口中确认获取{{ browserCredentialName }}，最后点击“保存配置”。</li>
            </ol>
            <p v-if="requiresFingerprint" class="field-help">老王论坛首次配置仍需在“网络与首次配置”中手工填写 32 位站点浏览器标识，更新 Cookie 时会保留已有值。</p>
            <template #footer><el-button type="primary" @click="helperDialog = false">知道了</el-button></template>
        </ScrollDialog>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, FolderOpened, Tickets } from '@element-plus/icons-vue'
import ScrollDialog from '@/components/ScrollDialog.vue'
import { adminFetch } from '@/utils/admin-api'
import { parseKukuHar } from '@/utils/kuku-har'
import { Timer } from '@element-plus/icons-vue'
import CheckinRetryDialog from '@/components/CheckinRetryDialog.vue'
import { retrySummary, retryLimit, retryReasons, type RetryPolicy } from '@/utils/checkin-retry'

type Counters = { lxtdays?: number; lxdays?: number; lxreward?: number; lxlevel?: number; rank?: number; points?: number }
type PlatformRequest = { method: string; url: string; contentType: string; fields: string[] }
type ResponseBody = { bytes: number; kind: 'empty' | 'text' | 'omitted'; text?: string; truncated?: boolean }
type PlatformResponse = { status: number; location: string | null; contentType: string | null; body: ResponseBody }
type SubmissionTrace = { request: PlatformRequest; response?: PlatformResponse; error?: string }
type DiagnosticStep = { name: string; startedAt: string; durationMs: number; outcome: 'ok' | 'error'; httpStatus?: number; code?: string }
type RunRecord = { attemptId: string; attemptNumber: number; date: string; account: string; source: string; status: string; message: string; startedAt: string; finishedAt?: string; durationMs?: number; checkinPosts: number; responseStatus?: number | null; submissionTrace?: SubmissionTrace; code?: string; network?: 'direct' | 'proxy'; diagnostics?: DiagnosticStep[]; before?: Counters; after?: Counters }
type ScheduleMode = 'fixed' | 'random'
type CheckinState = {
    config: { enabled: boolean; time: string; scheduleMode?: ScheduleMode; randomStart?: string; randomEnd?: string; retryPolicy: RetryPolicy; account: string; hasCookie: boolean; hasPassword?: boolean; allowInsecureLogin?: boolean; credentialsReady?: boolean; hasFingerprint: boolean; credentialsUpdatedAt?: string; proxy: string }
    runtime: { running: boolean; serverTime: string; nextRunAt: string | null; todayClaimed: boolean; retryAvailable: boolean; nextIsRetry: boolean; retryCount: number; retryReason: keyof typeof retryReasons | null }
    records: RunRecord[]
    lottery?: { enabled: boolean; todayClaimed: boolean; records: RunRecord[] }
}
type Provider = 'laowang' | 'fnat' | 'xsijishe' | 'wnflb' | 'vrmoo' | 'bbxy' | 'vrwanba' | 'kuku'
type BrowserCredentialKind = 'cookie' | 'token'
type CookieEntry = { name: string; value: string }
type ProviderConfig = { name: string; page: string; passwordOnly?: boolean; browserCredential?: BrowserCredentialKind; requiresInsecureLogin?: boolean; requiresFingerprint?: boolean; authLabel?: string; accountLabel?: string; accountPlaceholder?: string; accountHelp?: string; credentialLabel?: string; credentialPlaceholder?: string; credentialHelp?: string; cookieCheck?: (data: Record<string, unknown>) => boolean }
const providers: Record<Provider, ProviderConfig> = {
    laowang: { name: '老王论坛', page: 'https://laowang.vip/plugin.php?id=k_misign:sign', browserCredential: 'cookie', requiresFingerprint: true, cookieCheck: (data) => !!data.X9wU_2132_auth && !!data.X9wU_2132_saltkey },
    fnat: { name: 'FNAT', page: 'https://frp.fnat.cc/console/Sign', passwordOnly: true, requiresInsecureLogin: true },
    xsijishe: { name: '司机社', page: 'https://xsijishe.net/k_misign-sign.html', browserCredential: 'cookie', cookieCheck: (data) => !!data.SgL6_2132_auth && !!data.SgL6_2132_saltkey },
    wnflb: { name: '万能福利吧', page: 'https://www.wnflb2023.com/plugin.php?id=fx_checkin:list', browserCredential: 'cookie', cookieCheck: (data) => Object.keys(data).some((key) => key.endsWith('_auth') && !!data[key.slice(0, -5) + '_saltkey']) },
    vrmoo: { name: 'VR魔趣网', page: 'https://www.vrmoo.net', passwordOnly: true, accountLabel: '登录邮箱', accountPlaceholder: '填写 VR魔趣网登录邮箱', accountHelp: '必须填写站点登录邮箱，不是昵称或论坛用户名。' },
    bbxy: { name: '百变小樱', page: 'https://bbxy.buzz/user', passwordOnly: true, browserCredential: 'token', authLabel: 'Token 登录', accountLabel: '账号标识', accountPlaceholder: '填写邮箱或昵称', accountHelp: '仅用于区分签到配置和执行记录，请保持稳定。', credentialLabel: '百变小樱 Token', credentialPlaceholder: '从浏览器获取，或粘贴登录 Token', credentialHelp: '先在同一浏览器登录百变小樱并保留登录标签页，再通过凭据助手获取；Token 也可手工粘贴。' },
    vrwanba: { name: 'VR玩吧', page: 'https://www.vrwanba.com', browserCredential: 'cookie', cookieCheck: (data) => Object.keys(data).some((key) => key.startsWith('wordpress_logged_in_')) },
    kuku: {
        name: '库库 AI',
        page: 'https://kuku.baidu.com/operation/activitys/kukuNaSignAct/main?executerefresh=1&theme=light&locale=zh-CN&version=1.14.1&clienttype=404&app_id=123971023&report_source=direct',
        accountLabel: '账号标识',
        accountPlaceholder: '填写账号备注或昵称',
        accountHelp: '用于区分签到记录，同一账号请保持一致。',
        credentialPlaceholder: '导入 App 请求的 HAR，或粘贴 BDUSS=…'
    }
}
const props = withDefaults(defineProps<{ provider?: Provider }>(), { provider: 'laowang' })
const provider = computed(() => props.provider)
const providerConfig = computed(() => providers[provider.value])
const isFnat = computed(() => provider.value === 'fnat')
const usesPassword = computed(() => providerConfig.value.passwordOnly === true)
const browserCredentialKind = computed(() => providerConfig.value.browserCredential)
const canRequestCredential = computed(() => !!browserCredentialKind.value)
const browserCredentialName = computed(() => browserCredentialKind.value === 'token' ? ' Token' : ' Cookie')
const requiresInsecureLogin = computed(() => providerConfig.value.requiresInsecureLogin === true)
const requiresFingerprint = computed(() => providerConfig.value.requiresFingerprint === true)
const siteName = computed(() => providerConfig.value.name)
const signPage = computed(() => providerConfig.value.page)
const authLabel = computed(() => providerConfig.value.authLabel || (usesPassword.value ? '账号密码登录' : 'Cookie 登录'))
const accountLabel = computed(() => providerConfig.value.accountLabel || '站点用户名')
const accountPlaceholder = computed(() => providerConfig.value.accountPlaceholder || (usesPassword.value ? `${siteName.value}登录账号或邮箱` : '需与 Cookie 对应的账号一致'))
const accountHelp = computed(() => providerConfig.value.accountHelp || '')
const credentialLabel = computed(() => providerConfig.value.credentialLabel || `${siteName.value}登录密码`)
const credentialPlaceholder = computed(() => providerConfig.value.credentialPlaceholder || `输入${siteName.value}登录密码`)
const credentialSavedPlaceholder = computed(() => providerConfig.value.credentialLabel ? `${credentialLabel.value}已保存，留空会保留` : '密码已保存，留空会保留')
const credentialHelp = computed(() => providerConfig.value.credentialHelp || '密码只保存在后台签到数据目录，状态接口和执行记录不会返回原文。')
const state = ref<CheckinState | null>(null)
const loading = ref(true),
    refreshing = ref(false),
    saving = ref(false),
    inspecting = ref(false),
    running = ref(false),
    drawing = ref(false)
const error = ref(''),
    helperDialog = ref(false)
const inspection = ref<{ account: string; signed: boolean; counters: Counters | null } | null>(null)
const requestDialog = ref(false)
const inspectionDialog = ref(false)
const inspectionFailure = ref('')
const inspectionCopyInput = ref<HTMLTextAreaElement | null>(null)
const kukuHarInput = ref<HTMLInputElement | null>(null)
const readingHar = ref(false)
const selectedRecord = ref<RunRecord | null>(null)
const selectedAction = ref('签到')
const diagnosticCopyInput = ref<HTMLTextAreaElement | null>(null)
const localOrigin = window.location.origin
const form = reactive({ enabled: false, lotteryEnabled: false, time: '08:00', scheduleMode: 'fixed' as ScheduleMode, randomStart: '08:00', randomEnd: '10:00', account: '', cookie: '', password: '', allowInsecureLogin: false, proxy: '', fingerprint: '' })
const retryOpen = ref(false)
const shanghaiDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
const historyClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const latest = computed(() => state.value?.records.find((record) => record.date === shanghaiDay.format(new Date(state.value!.runtime.serverTime))))
const historyKind = ref<'sign' | 'draw'>('sign')
const historyPageSize = 10
const historyPage = ref(1)
const historyTotal = ref(0)
const historyRecords = ref<RunRecord[]>([])
const historyError = ref('')
const historyViewport = ref<HTMLDivElement | null>(null)
let historyRequest = 0
const diagnosticSections = computed(() => {
    const record = selectedRecord.value
    if (!record) return []
    const sections = [
        {
            title: '执行摘要',
            text: ['开始：' + formatTime(record.startedAt), '结束：' + formatTime(record.finishedAt), '尝试：第 ' + record.attemptNumber + ' 次', record.durationMs != null && '耗时：' + record.durationMs + ' ms', record.network && '网络：' + (record.network === 'proxy' ? '代理' : '直连'), selectedAction.value + '提交：' + record.checkinPosts + ' 次', record.code && '错误码：' + record.code, record.message].filter(Boolean).join('\n')
        }
    ]
    if (record.diagnostics?.length) sections.push({ title: '执行过程（北京时间）', text: record.diagnostics.map(formatStep).join('\n') })
    const trace = record.submissionTrace
    if (trace) {
        sections.push({ title: '发送的请求（脱敏）', text: formatRequest(trace.request) })
        sections.push({ title: '平台返回', text: trace.response ? formatResponse(trace.response) : trace.error || '未收到响应' })
        if (trace.response) sections.push({ title: selectedAction.value === '抽奖' ? '响应摘要（脱敏）' : '响应正文 · ' + trace.response.body.bytes + ' 字节', text: formatResponseBody(trace.response.body) })
    } else {
        const status = record.responseStatus != null ? '已记录状态：HTTP ' + record.responseStatus + '\n' : ''
        sections.push({ title: '平台请求详情', text: status + (record.checkinPosts ? '这条记录未保存请求地址、表单或响应正文。' : `没有记录到最终${selectedAction.value}提交。`) })
    }
    const after = record.after
    if (after) sections.push({ title: '站点回查', text: counterSummary(after, record.before) })
    return sections
})
let timer: ReturnType<typeof setInterval> | undefined
let credentialPopup: Window | null = null
const CREDENTIAL_CHANNEL = 'game-req-checkin-credential'
const CREDENTIAL_VERSION = 1
async function api(route: string, body?: unknown, method = 'POST') {
    const suffix = provider.value === 'laowang' ? '' : '/' + provider.value
    const response = await adminFetch('/api/checkin' + suffix + route, { method: body === undefined ? 'GET' : method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: body === undefined ? undefined : JSON.stringify(body) })
    const value = await response.json()
    if (!response.ok) throw Object.assign(new Error(value.error || '请求失败，请确认后台服务已启动'), { code: value.code, diagnostic: value.diagnostic })
    return value
}
function formatTime(value?: string | null) {
    return value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value)) : '—'
}
function statusLabel(status: string, draw = false) {
    return ({ success: draw ? '抽奖成功' : '签到成功', skipped: draw ? '今日免费次数已用完' : '今日已签到', already_signed: '今日已签到', failed: '执行失败', unconfirmed: '结果待确认', interrupted: '服务中断', running: '执行中' } as Record<string, string>)[status] || status
}
async function loadHistory() {
    const request = ++historyRequest
    try {
        const value = await api(`/history?kind=${historyKind.value}&page=${historyPage.value}&size=${historyPageSize}`) as { total: number; records: RunRecord[] }
        if (request !== historyRequest) return
        historyTotal.value = value.total
        const lastPage = Math.max(1, Math.ceil(value.total / historyPageSize))
        if (historyPage.value > lastPage) return changeHistoryPage(lastPage)
        historyRecords.value = value.records
        historyError.value = ''
    } catch (reason) {
        if (request === historyRequest) historyError.value = (reason as Error).message
    }
}
function changeHistoryPage(page: number) {
    historyPage.value = page
    if (historyViewport.value) historyViewport.value.scrollTop = 0
    void loadHistory()
}
function changeHistoryKind(kind: string | number) {
    historyKind.value = kind === 'draw' ? 'draw' : 'sign'
    historyRecords.value = []
    historyTotal.value = 0
    changeHistoryPage(1)
}
function statusType(status: string) {
    return ['success', 'already_signed', 'skipped'].includes(status) ? 'success' : status === 'failed' ? 'danger' : 'warning'
}
function sourceLabel({ source, attemptNumber }: RunRecord) {
    if (source === 'scheduled' && attemptNumber > 1) return '自动重试'
    return ({ scheduled: '定时执行', manual: '手动执行', verified: '首次验证' } as Record<string, string>)[source] || source
}
function showRequest(record: RunRecord, draw = false) {
    selectedAction.value = draw ? '抽奖' : '签到'
    selectedRecord.value = record
    requestDialog.value = true
}
function formatRequest(request: PlatformRequest) {
    return [request.method + ' ' + request.url, 'Content-Type: ' + request.contentType, '', ...request.fields.map((field) => field + '=[已隐藏]')].join('\n').trimEnd()
}
function formatResponse(response: PlatformResponse) {
    return ['HTTP ' + response.status, response.location && 'Location: ' + response.location, response.contentType && 'Content-Type: ' + response.contentType].filter(Boolean).join('\n')
}
function formatResponseBody(body: ResponseBody) {
    if (body.kind === 'empty') return '（响应正文为空）'
    if (body.kind === 'omitted') return '（响应格式、大小或内容不适合记录，未保存正文）'
    return (body.text || '') + (body.truncated ? '\n…（预览已截断）' : '')
}
function counterSummary(value: Counters, before?: Counters) {
    const items: Array<[keyof Counters, string, string]> = [
        ['lxtdays', '累计', '天'],
        ['lxdays', '连续', '天'],
        ['lxreward', '奖励', ''],
        ['rank', '排名', ''],
        ['points', '积分', '']
    ]
    return items.filter(([key]) => value[key] != null).map(([key, label, unit]) => {
        const current = value[key]
        const previous = before?.[key]
        const change = previous != null && previous !== current ? `${previous} → ` : ''
        return `${label}：${change}${current}${unit}`
    }).join(' · ') || '状态已确认'
}
function formatStep(step: DiagnosticStep) {
    const names: Record<string, string> = { initial_state: '检查登录和签到状态', verification_page: '加载验证页面', verification_resources: '加载验证资源', verification_image: '加载验证图片', verification_check: '本地检查验证数据', verification_result: '站点验证', submit: '提交签到', readback: '回查签到状态' }
    return [formatTime(step.startedAt), names[step.name] || step.name, step.outcome === 'ok' ? '已完成' : '失败', step.httpStatus != null && 'HTTP ' + step.httpStatus, step.code, step.durationMs + ' ms'].filter(Boolean).join(' · ')
}
async function copyDiagnostics() {
    const record = selectedRecord.value
    if (!record) return
    const text = [siteName.value + ' · ' + record.date + ' · ' + sourceLabel(record) + ' · ' + statusLabel(record.status, selectedAction.value === '抽奖'), ...diagnosticSections.value.map((section) => '[' + section.title + ']\n' + section.text)].join('\n\n')
    await copyDiagnosticText(text, diagnosticCopyInput.value)
}
async function copyDiagnosticText(text: string, input: HTMLTextAreaElement | null) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
        } else {
            if (!input) throw new Error()
            input.value = text
            input.select()
            if (!document.execCommand('copy')) throw new Error()
        }
        ElMessage.success('诊断日志已复制')
    } catch {
        ElMessage.warning('无法访问剪贴板，可选中弹窗中的日志复制')
    }
}
async function refresh(initial = false, quiet = false) {
    if (!quiet) refreshing.value = true
    try {
        const requestedProvider = provider.value
        const nextState = await api('')
        if (requestedProvider !== provider.value) return
        state.value = nextState
        if (initial && state.value) {
            const { enabled, time, scheduleMode = 'fixed', randomStart = '08:00', randomEnd = '10:00', account, allowInsecureLogin = false, proxy } = state.value.config
            Object.assign(form, { enabled, time, scheduleMode, randomStart, randomEnd, account, allowInsecureLogin, proxy, lotteryEnabled: state.value.lottery?.enabled ?? false })
        }
        error.value = ''
        await loadHistory()
    } catch (reason) {
        error.value = (reason as Error).message
    } finally {
        loading.value = false
        refreshing.value = false
    }
}
async function save() {
    if (readingHar.value) return
    saving.value = true
    try {
        const { cookie, password, allowInsecureLogin, fingerprint, ...settings } = form
        const credentials = usesPassword.value
            ? { authMode: 'password', password, allowInsecureLogin }
            : { authMode: 'cookie', cookie, fingerprint: fingerprint || undefined }
        const requestedProvider = provider.value
        const saved: CheckinState = await api('/config', { ...settings, ...credentials }, 'PUT')
        if (requestedProvider !== provider.value) return
        state.value = saved
        form.lotteryEnabled = saved.lottery?.enabled ?? false
        form.cookie = ''
        form.password = ''
        form.fingerprint = ''
        inspection.value = null
        changeHistoryPage(1)
        ElMessage.success('配置已保存')
    } catch (reason) {
        ElMessage.error((reason as Error).message)
    } finally {
        saving.value = false
    }
}
async function inspect() {
    inspecting.value = true
    try {
        inspection.value = await api('/inspect', {})
        ElMessage.success('已检查登录态，未提交签到')
    } catch (reason) {
        inspection.value = null
        const error = reason as Error & { code?: string; diagnostic?: { stage: string; durationMs: number; connection: string; upstreamStatus?: number; initialUpstreamStatus?: number; transportCode?: string; cfRay?: string; checkedAt: string } }
        const detail = error.diagnostic
        inspectionFailure.value = [
            `站点：${siteName.value}`,
            `错误：${error.message}`,
            error.code && `错误代码：${error.code}`,
            detail && `检查时间：${formatTime(detail.checkedAt)}（北京时间）`,
            detail && `失败阶段：${detail.stage}`,
            detail && `耗时：${detail.durationMs} ms`,
            detail && `连接方式：${detail.connection}`,
            detail?.upstreamStatus && `上游 HTTP 状态：${detail.upstreamStatus}`,
            detail?.initialUpstreamStatus && `初始请求 HTTP 状态：${detail.initialUpstreamStatus}`,
            detail?.transportCode && `传输错误：${detail.transportCode}`,
            detail?.cfRay && `CF-Ray：${detail.cfRay}`
        ].filter(Boolean).join('\n')
        inspectionDialog.value = true
    } finally {
        inspecting.value = false
        await refresh(false, true)
    }
}
async function run(draw = false) {
    const busy = draw ? drawing : running
    busy.value = true
    try {
        const result = await api(draw ? '/lottery/run' : '/run', {})
        if (!draw) inspection.value = null
        const message = result.message || result.record?.message
        if (['failed', 'unconfirmed'].includes(result.record?.status)) ElMessage.warning(message)
        else ElMessage.success(message)
    } catch (reason) {
        ElMessage.error((reason as Error).message)
    } finally {
        busy.value = false
        await refresh(false, true)
    }
}
async function importKukuHar() {
    const input = kukuHarInput.value
    const file = input?.files?.[0]
    if (!input || !file) return
    input.value = ''
    readingHar.value = true
    try {
        const text = await file.text()
        if (input !== kukuHarInput.value) return
        form.cookie = parseKukuHar(text)
        if (!form.account.trim()) form.account = state.value?.config.account || siteName.value
        inspection.value = null
        ElMessage.success('已读取库库 AI 登录信息，请点击保存配置')
    } catch (reason) {
        if (input === kukuHarInput.value) ElMessage.error(reason instanceof Error ? reason.message : '无法读取 HAR 文件')
    } finally {
        if (input === kukuHarInput.value) readingHar.value = false
    }
}
function requestCredential() {
    if (!canRequestCredential.value) return
    if (credentialPopup && !credentialPopup.closed) {
        credentialPopup.focus()
        return
    }
    const url = new URL('./checkin-credential.html', window.location.href)
    credentialPopup = window.open(url, '_blank', 'popup,width=540,height=300')
    if (!credentialPopup) ElMessage.warning('获取窗口被浏览器拦截，请允许本站打开弹窗，或手动粘贴登录凭据')
}
function closeCredentialPopup() {
    credentialPopup?.close()
    credentialPopup = null
}
function receiveCredential(event: MessageEvent) {
    if (!credentialPopup || event.source !== credentialPopup || event.origin !== localOrigin || !canRequestCredential.value) return
    const message = event.data
    if (!message || message.channel !== CREDENTIAL_CHANNEL || message.version !== CREDENTIAL_VERSION) return
    if (message.type === 'helper.ready') {
        credentialPopup.postMessage({
            channel: CREDENTIAL_CHANNEL,
            version: CREDENTIAL_VERSION,
            type: 'helper.configure',
            provider: provider.value,
            siteName: siteName.value,
            credentialKind: browserCredentialKind.value
        }, localOrigin)
        return
    }
    if (message.type !== 'helper.result') return
    closeCredentialPopup()
    const response = message.response
    if (!response || response.channel !== CREDENTIAL_CHANNEL || response.version !== CREDENTIAL_VERSION || response.provider !== provider.value || response.type !== 'credential.result' || !/^[A-Za-z0-9_-]{16,80}$/.test(response.requestId)) {
        ElMessage.error('凭据助手返回了不匹配的站点结果')
        return
    }
    if (!response.ok) {
        ElMessage.error(response.error?.message || '未获取到浏览器登录凭据')
        return
    }
    const credential = response.credential
    if (!credential || credential.kind !== browserCredentialKind.value) {
        ElMessage.error('凭据助手返回了不匹配的凭据类型')
        return
    }
    if (credential.kind === 'token') {
        if (typeof credential.value !== 'string' || credential.value.length < 20 || credential.value.length > 8192 || /\s/.test(credential.value)) {
            ElMessage.error('插件返回的 Token 格式不正确')
            return
        }
        form.password = credential.value
        ElMessage.success('已获取' + siteName.value + ' Token，请点击保存配置')
        return
    }
    const entries = credential.entries
    const config = providerConfig.value
    if (!Array.isArray(entries) || !entries.length || entries.length > 80) {
        ElMessage.error('插件返回的 Cookie 格式不正确')
        return
    }
    const seen = new Set<string>()
    const pairs: string[] = []
    const data: Record<string, string> = {}
    for (const entry of entries as CookieEntry[]) {
        if (!entry || typeof entry.name !== 'string' || typeof entry.value !== 'string' || !/^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/.test(entry.name) || !/^[\x20-\x3A\x3C-\x7E]*$/.test(entry.value) || seen.has(entry.name)) {
            ElMessage.error('插件返回的 Cookie 格式不正确')
            return
        }
        seen.add(entry.name)
        data[entry.name] = entry.value
        pairs.push(entry.name + '=' + entry.value)
    }
    const cookie = pairs.join('; ')
    if (cookie.length > 32000 || !config.cookieCheck?.(data)) {
        ElMessage.error('未获取到' + siteName.value + '的完整登录信息，请确认该站点已登录')
        return
    }
    form.cookie = cookie
    ElMessage.success('已获取' + siteName.value + ' Cookie，请点击保存配置')
}
watch(provider, async () => {
    historyRequest++
    readingHar.value = false
    if (historyViewport.value) historyViewport.value.scrollTop = 0
    historyKind.value = 'sign'
    historyPage.value = 1
    historyTotal.value = 0
    historyRecords.value = []
    historyError.value = ''
    closeCredentialPopup()
    helperDialog.value = false
    retryOpen.value = false
    state.value = null
    inspection.value = null
    error.value = ''
    Object.assign(form, { account: '', cookie: '', password: '', fingerprint: '', allowInsecureLogin: false })
    loading.value = true
    await refresh(true)
})
onMounted(async () => {
    window.addEventListener('message', receiveCredential)
    await refresh(true)
    timer = setInterval(() => refresh(false, true), 5000)
})
onUnmounted(() => {
    clearInterval(timer)
    closeCredentialPopup()
    window.removeEventListener('message', receiveCredential)
})
</script>

<style scoped lang="scss">
.checkin-page {
    min-width: 0;
    color: var(--ui-text);
}
.page-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px 16px;
    margin-bottom: 12px;
    p {
        color: var(--ui-muted);
        font-size: 14px;
    }
}
.page-alert {
    margin-bottom: 18px;
}
.overview {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    margin-bottom: 12px;
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius);
}
.summary-item {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    padding: 10px 16px;
    overflow-wrap: anywhere;
    & + & {
        border-left: 1px solid var(--ui-border);
    }
    strong {
        font-size: 18px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
    }
    small {
        color: var(--ui-muted);
        line-height: 1.5;
    }
}
.summary-label,
.subtle {
    color: var(--ui-muted);
    font-size: 13px;
}
.status-dot {
    width: 8px;
    height: 8px;
    display: inline-block;
    margin-right: 9px;
    border-radius: 50%;
    background: var(--el-color-info);
    &.active {
        background: var(--el-color-success);
    }
}
.page-columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
    gap: 16px;
}
.config-card,
.record-card {
    min-width: 0;
    --el-card-border-color: var(--ui-border);
    --el-card-border-radius: var(--ui-radius);
    --el-card-padding: 16px;
    --el-card-bg-color: var(--ui-surface);
    > :deep(.el-card__header) {
        padding-block: 11px;
    }
}
h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
}
.card-heading {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px 12px;
    min-height: 30px;
    a {
        color: var(--ui-accent);
        font-size: 13px;
        text-decoration: none;
        &:hover,
        &:focus-visible {
            text-decoration: underline;
        }
    }
}
.card-title {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 12px;
}
.config-card :deep(.el-form-item) {
    margin-bottom: 14px;
}
.form-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr);
    gap: 14px;
}
.credential-label {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    width: 100%;
    gap: 4px 8px;
}
:deep(.el-form-item__label) {
    width: 100%;
}
.credential-button {
    border: 0;
    background: transparent;
    color: var(--ui-accent);
    cursor: pointer;
    font-size: 13px;
    padding: 4px 0;
    &:hover,
    &:focus-visible {
        text-decoration: underline;
    }
}
.config-card :deep(.el-button.is-link) {
    height: auto;
    white-space: normal;
    text-align: left;
}
.field-help {
    margin: 6px 0 0;
    width: 100%;
    color: var(--ui-muted);
    font-size: 13px;
    line-height: 1.6;
    overflow-wrap: anywhere;
}
.advanced-settings {
    margin: 0 0 18px;
    border-top: 0;
}
.retry-action { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; color: var(--ui-muted); font-size: 13px; }
.form-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    :deep(.el-button) {
        margin-left: 0;
    }
}
.guard-note {
    margin: 12px 0 16px;
}
.login-warning {
    margin-bottom: 12px;
}
.risk-confirm {
    align-items: flex-start;
    height: auto;
    max-width: 100%;
    margin: 0 0 18px;
    white-space: normal;
    :deep(.el-checkbox__input) {
        flex: none;
        margin-top: 2px;
    }
    :deep(.el-checkbox__label) {
        line-height: 1.6;
        white-space: normal;
    }
}
.record-card > :deep(.el-card__body) {
    padding: 0;
}
.history-tabs {
    padding-inline: var(--el-card-padding);
    border-bottom: 1px solid var(--ui-border);
    :deep(.el-tabs__header) { margin: 0; }
    :deep(.el-tabs__nav-wrap::after) { display: none; }
}
.history-scroll {
    max-height: min(55vh, 440px);
    max-height: min(55dvh, 440px);
    overflow: auto;
    scrollbar-gutter: stable;
    &:focus-visible { outline-offset: -2px; }
}
.history-error {
    margin: 12px;
    width: auto;
}
.history-table {
    width: 100%;
    table-layout: fixed;
    border-spacing: 0;
    font-size: 13px;
    line-height: 1.45;
    .time-col { width: 104px; }
    .status-col { width: 96px; }
    .action-col { width: 70px; }
    th, td {
        padding: 8px 10px;
        border-bottom: 1px solid var(--ui-border);
        text-align: left;
        vertical-align: middle;
    }
    th {
        position: sticky;
        top: 0;
        z-index: 1;
        background: var(--ui-subtle);
        color: var(--ui-muted);
        font-size: 12px;
        font-weight: 650;
    }
    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:nth-child(even) { background: var(--ui-subtle); }
    tbody tr:hover, tbody tr:focus-within { background: var(--ui-accent-soft); }
}
.history-time {
    white-space: nowrap;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}
.history-time small,
.history-meta {
    display: block;
    margin-top: 2px;
    color: var(--ui-muted);
    font-size: 12px;
    font-weight: 400;
}
.history-message {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.history-toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px var(--el-card-padding);
    border-top: 1px solid var(--ui-border);
    .el-pagination { margin-left: auto; }
}
.request-summary {
    margin: 0 0 12px;
    color: var(--ui-muted);
    overflow-wrap: anywhere;
}
.request-details {
    section + section {
        margin-top: 16px;
    }
    h3 {
        margin: 0 0 6px;
        font-size: 14px;
        font-weight: 600;
    }
    pre {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--ui-border);
        border-radius: var(--ui-radius);
        background: var(--ui-bg);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        font-size: 12px;
        line-height: 1.6;
    }
}
.diagnostic-copy-input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
}
footer {
    margin-top: 10px;
    font-size: 12px;
    color: var(--ui-muted);
    display: flex;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}
.helper-steps {
    margin: 0;
    padding-left: 20px;
    li {
        margin-bottom: 12px;
        line-height: 1.7;
    }
    code {
        display: block;
        padding: 5px 10px;
        margin-top: 6px;
        border: 1px solid var(--ui-border);
        border-radius: 4px;
        background: var(--ui-bg);
        color: var(--ui-text);
        overflow-wrap: anywhere;
    }
}
@media (max-width: 1000px) {
    .page-columns {
        grid-template-columns: minmax(0, 1fr);
    }
}
@media (min-width: 1001px) and (min-height: 520px) {
    .checkin-page {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
    }
    .page-header, .page-alert, .overview, footer { flex: none; }
    .page-columns {
        flex: 1;
        min-height: 0;
        grid-template-rows: minmax(0, 1fr);
    }
    .config-card, .record-card {
        min-height: 0;
        display: flex;
        flex-direction: column;
        > :deep(.el-card__header) { flex: none; }
        > :deep(.el-card__body) { flex: 1; min-height: 0; }
    }
    .config-card > :deep(.el-card__body) { overflow: auto; }
    .record-card > :deep(.el-card__body) {
        display: flex;
        flex-direction: column;
    }
    .history-tabs, .history-toolbar { flex: none; }
    .history-scroll {
        flex: 1;
        min-height: 0;
        max-height: none;
        overscroll-behavior: contain;
    }
}
@media (max-width: 600px) {
    .overview,
    .form-row {
        grid-template-columns: minmax(0, 1fr);
    }
    .form-row {
        gap: 0;
    }
    .summary-item {
        padding: 10px 12px;
        & + & {
            border-top: 1px solid var(--ui-border);
            border-left: 0;
        }
    }
    .config-card,
    .record-card {
        --el-card-padding: 12px;
    }
    .history-table {
        .time-col { width: 81px; }
        .status-col { width: 72px; }
        .action-col { width: 48px; }
        th, td { padding: 7px 4px; }
        th:first-child, td:first-child { padding-left: 8px; }
        :deep(.el-tag) { padding-inline: 3px; }
    }
    .history-details :deep(.el-icon) { display: none; }
    .history-meta { overflow-wrap: anywhere; }
}
</style>
