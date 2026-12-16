<template>
    <ScrollDialog v-model="visible" :title="batch ? '批量设置重试' : sites[0].name + ' · 重试设置'" width="min(540px, 95vw)"
        :show-close="!busy" :close-on-click-modal="false" :close-on-press-escape="!busy" @closed="emit('close')">
        <el-form label-position="top" :disabled="busy" @submit.prevent>
            <section v-if="batch" class="targets">
                <div class="selection">
                    <strong>已选 {{ selected.length }} / {{ sites.length }} 个站点</strong>
                    <el-checkbox :model-value="selected.length === sites.length" :indeterminate="selected.length > 0 && selected.length < sites.length"
                        @change="selected = $event ? sites.map(site => site.id) : []">全选</el-checkbox>
                </div>
                <el-checkbox-group v-model="selected" class="grid" aria-label="签到站点">
                    <el-checkbox v-for="site in sites" :key="site.id" :value="site.id">{{ site.name }}</el-checkbox>
                </el-checkbox-group>
            </section>
            <el-form-item label="签到失败后自动重试">
                <el-switch v-model="retry.enabled" active-text="开启" inactive-text="关闭" />
            </el-form-item>
            <template v-if="retry.enabled">
                <el-form-item label="重试方式">
                    <el-radio-group v-model="retry.mode" size="small">
                        <el-radio-button value="staged">分段重试</el-radio-button>
                        <el-radio-button value="fixed">固定间隔</el-radio-button>
                        <el-radio-button value="hourly">每小时整点</el-radio-button>
                    </el-radio-group>
                </el-form-item>
                <el-form-item v-if="retry.mode === 'staged'" label="距首次尝试的时间（分钟）">
                    <el-input v-model="retry.offsetText" placeholder="10, 30, 60" maxlength="140" />
                    <p v-if="retryError" class="field-help retry-error" role="alert">{{ retryError }}</p>
                    <p v-else class="field-help">每个数字对应一次重试，按从小到大的顺序用逗号分隔。</p>
                </el-form-item>
                <div v-else class="form-row retry-numbers">
                    <el-form-item v-if="retry.mode === 'fixed'" label="失败后等待（分钟）">
                        <el-input-number v-model="retry.intervalMinutes" :min="1" :max="1439" :step="1" step-strictly controls-position="right" />
                    </el-form-item>
                    <el-form-item label="每日最多重试（次）">
                        <el-input-number v-model="retry.maxRetries" :min="1" :max="23" :step="1" step-strictly controls-position="right" />
                    </el-form-item>
                </div>
                <p v-if="retry.mode !== 'staged' && retryError" class="field-help retry-error" role="alert">{{ retryError }}</p>
            </template>
            <p v-else-if="batch" class="field-help">关闭后保留各站原有的重试时间和次数。</p>
            <el-alert v-if="failure" :title="failure" type="error" :closable="false" />
        </el-form>
        <template #footer>
            <el-button :disabled="busy" @click="visible = false">取消</el-button>
            <el-button type="primary" :loading="busy" :disabled="!selected.length || !!retryError" @click="save">
                {{ batch ? '应用到 ' + selected.length + ' 个站点' : '保存设置' }}
            </el-button>
        </template>
    </ScrollDialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import ScrollDialog from './ScrollDialog.vue'
import { adminFetch } from '@/utils/admin-api'
import { parseRetry, retryDraft, type RetryPolicy } from '@/utils/checkin-retry'

const props = defineProps<{ sites: { id: string; name: string; retryPolicy: RetryPolicy }[]; batch?: boolean }>()
const emit = defineEmits(['saved', 'close'])
const visible = ref(true)
const selected = ref<string[]>(props.batch ? [] : [props.sites[0].id])
const busy = ref(false)
const failure = ref('')
const retry = reactive(retryDraft(props.batch ? { enabled: true, mode: 'staged', offsets: [10, 30, 60] } : props.sites[0].retryPolicy))
const parsed = computed(() => parseRetry(retry))
const retryError = computed(() => retry.enabled && typeof parsed.value === 'string' ? parsed.value : '')

async function save() {
    if (busy.value || retryError.value || !selected.value.length) return
    busy.value = true
    failure.value = ''
    const targets = props.sites.filter(site => selected.value.includes(site.id))
    const results = await Promise.allSettled(targets.map(async site => {
        const policy = retry.enabled ? parsed.value : { ...site.retryPolicy, enabled: false }
        const base = site.id === 'laowang' ? '/api/checkin' : '/api/checkin/' + site.id
        const response = await adminFetch(base + '/retry', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(policy)
        })
        const data = await response.json()
        if (!response.ok || !data.retryPolicy) throw new Error(data.error || '保存失败')
    }))
    busy.value = false
    const failed = targets.filter((_, index) => results[index].status === 'rejected')
    if (failed.length < targets.length) emit('saved')
    if (failed.length) {
        selected.value = failed.map(site => site.id)
        failure.value = failed.map(site => site.name).join('、') + ' 保存失败，请重试。'
        return
    }
    ElMessage.success(props.batch ? '已更新 ' + targets.length + ' 个站点的重试设置' : '重试设置已保存')
    visible.value = false
}
</script>

<style scoped>
.targets { padding-bottom: 14px; margin-bottom: 16px; border-bottom: 1px solid var(--ui-border); }
.selection { display: flex; align-items: center; justify-content: space-between; }
.grid, .form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 0 12px; }
.grid :deep(.el-checkbox) { margin: 0; }
.retry-numbers :deep(.el-input-number) { width: 100%; }
.field-help { margin: 6px 0 0; color: var(--ui-muted); font-size: 13px; line-height: 1.6; }
.retry-error { color: var(--el-color-danger); }
</style>
