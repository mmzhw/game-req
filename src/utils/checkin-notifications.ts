import { computed, onMounted, onUnmounted, reactive, ref, shallowRef } from 'vue'
import { ElMessage } from 'element-plus'
import { adminRequest } from './admin-api'

export const kinds = {
    final: '今日签到最终失败', unconfirmed: '签到结果未确认', retry: '签到失败，将自动重试',
    success: '签到成功', recovered: '自动重试后恢复成功'
}
export type Kind = keyof typeof kinds
type Channel = 'wechat' | 'mail'
type Policy = { enabled: boolean; kinds: Kind[] }
type Delivery = {
    id: string; kind: Kind | 'test'; provider: 'smtp' | 'serverchan'; site: string; occurredAt: string
    status: 'pending' | 'sending' | 'accepted' | 'failed' | 'cancelled'; lastError: string; tries: number; nextAt: number
}
type ChannelState<T> = { config: T; configured: boolean; recent: Delivery[] }

export type MailConfig = Policy & {
    host: string; port: number; mode: 'tls' | 'starttls'; username: string; fromAddress: string; toAddress: string; hasPassword: boolean
}
export type WechatConfig = Policy & { provider: 'serverchan'; hasToken: boolean }

function snapshot(form: Policy) {
    return JSON.stringify({ ...form, kinds: [...form.kinds].sort() })
}

export function useChannel<C extends Policy, F extends Policy>(id: Channel, draft: (config: C) => F) {
    const api = '/api/checkin/' + id
    const label = id === 'mail' ? '邮件' : '微信'
    const state = shallowRef<ChannelState<C>>()
    const form = ref<F>()
    const recent = ref<Delivery[]>([])
    const loading = ref(false)
    const saving = ref(false)
    const refreshing = ref(false)
    const testing = ref(false)
    const loadError = ref('')
    const dirty = computed(() => !!form.value && !!state.value && snapshot(form.value) !== snapshot(draft(state.value.config)))
    let testId = ''
    let interval: number | undefined

    function apply(value: ChannelState<C>) {
        state.value = value
        form.value = draft(value.config)
        recent.value = value.recent
    }
    async function load() {
        loading.value = true
        loadError.value = ''
        try {
            apply(await adminRequest<ChannelState<C>>(api))
        } catch (err) {
            loadError.value = (err as Error).message
        } finally {
            loading.value = false
        }
    }
    async function save() {
        if (saving.value || !dirty.value || testing.value) return
        saving.value = true
        try {
            apply(await adminRequest<ChannelState<C>>(api, form.value))
            ElMessage.success(`${label}通知配置已保存`)
        } catch (err) {
            ElMessage.error((err as Error).message)
        } finally {
            saving.value = false
        }
    }
    async function refresh(showError = false) {
        if (!state.value || refreshing.value || saving.value || document.hidden) return
        refreshing.value = true
        const before = state.value
        try {
            const next = await adminRequest<ChannelState<C>>(api)
            // A late poll must never replace a newly saved config or overwrite a draft.
            if (before !== state.value) return
            recent.value = next.recent
            const test = next.recent.find((entry) => entry.id === testId)
            if (test && !['pending', 'sending'].includes(test.status)) {
                testing.value = false
                testId = ''
                if (test.status === 'accepted') ElMessage.success(id === 'mail' ? 'SMTP 已接收测试邮件' : '平台已受理测试消息，请在微信确认')
                else ElMessage.error(test.lastError || `${label}测试未发送`)
            }
        } catch (err) {
            if (showError) ElMessage.error((err as Error).message)
        } finally {
            refreshing.value = false
        }
    }
    async function test() {
        if (dirty.value || !state.value?.configured || saving.value || testing.value) return
        testing.value = true
        try {
            testId = (await adminRequest<{ id: string }>(api + '/test', {})).id
            await refresh()
        } catch (err) {
            testing.value = false
            ElMessage.error((err as Error).message)
        }
    }
    onMounted(() => {
        void load()
        interval = window.setInterval(() => {
            if (testing.value || state.value?.config.enabled || recent.value.some((entry) => ['pending', 'sending'].includes(entry.status))) void refresh()
        }, 5000)
    })
    onUnmounted(() => window.clearInterval(interval))
    return reactive({ id, label, form, state, recent, loading, saving, refreshing, testing, loadError, dirty, load, save, refresh, test })
}
