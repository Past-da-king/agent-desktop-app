import type { WorkerEventInput } from '@agent/core'

export const WHATSAPP_PHONE_RPC = 'phone.whatsappMessage'
export const WHATSAPP_WORKER = 'w_whatsapp_android'

/** Match the Windows WhatsApp toast worker so its existing filters and desk see the same payload. */
export function whatsappWorkerInput(deviceId: string, value: unknown): WorkerEventInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid WhatsApp event.')
  const { id, sender, chat, text, time, group } = value as Record<string, unknown>
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
      typeof sender !== 'string' || sender.trim() === '' || sender.length > 256 ||
      typeof chat !== 'string' || chat.trim() === '' || chat.length > 256 ||
      typeof text !== 'string' || text.trim() === '' || text.length > 4000 ||
      typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0 || time > 8.64e15 ||
      typeof group !== 'boolean') throw new Error('Invalid WhatsApp event.')
  return {
    source: 'whatsapp',
    event: 'whatsapp.message',
    // Keep metadata before the preview so the desk's payload excerpt preserves it for a long message.
    payload: { sender, title: chat, time: new Date(time).toISOString(), is_group: group, text },
    dedupeKey: `android-${deviceId}-${id}`,
  }
}
