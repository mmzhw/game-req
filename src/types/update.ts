export type UpdateKind = 'frontend' | 'server' | 'restart'
export type UpdatePhase = 'uploading' | 'queued' | 'installing' | 'switching' | 'restarting' | 'success' | 'failed' | 'rollback_failed' | 'unconfirmed'

export interface UpdateJob {
    id: string
    kind: UpdateKind
    phase: UpdatePhase
    message: string
    createdAt: string
    updatedAt: string
    finishedAt?: string | null
    dateEstimated?: boolean
    fromVersion?: string
    version?: string
    filename?: string
    bytes?: number
}

export interface UpdateDetail extends UpdateJob {
    events: { at: string; phase: UpdatePhase; step: string; message: string }[]
}

export const updateKinds: Record<UpdateKind, string> = { frontend: '前端更新', server: '服务端更新', restart: '重启服务' }
export const updatePhases: Record<UpdatePhase, string> = {
    uploading: '上传中', queued: '等待应用', installing: '准备中', switching: '应用中', restarting: '重启中',
    success: '成功', failed: '失败', rollback_failed: '回退失败', unconfirmed: '待确认'
}
export const updatePhaseType = (phase: UpdatePhase) => phase === 'success' ? 'success' : phase === 'failed' || phase === 'rollback_failed' ? 'danger' : phase === 'unconfirmed' ? 'warning' : 'info'
export const updateTerminal = (phase: UpdatePhase) => ['success', 'failed', 'rollback_failed', 'unconfirmed'].includes(phase)
