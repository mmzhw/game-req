export const CHANNEL = 'game-req-checkin-credential'
export const PROTOCOL_VERSION = 1
export const REQUEST_TYPE = 'credential.request'
export const RESULT_TYPE = 'credential.result'

export function validRequestId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(value)
}

export function validCredentialRequest(message) {
    return !!message &&
        message.channel === CHANNEL &&
        message.version === PROTOCOL_VERSION &&
        message.type === REQUEST_TYPE &&
        validRequestId(message.requestId) &&
        typeof message.provider === 'string'
}

export function resultEnvelope(message, body) {
    return {
        channel: CHANNEL,
        version: PROTOCOL_VERSION,
        type: RESULT_TYPE,
        requestId: message.requestId,
        provider: message.provider,
        ...body
    }
}
