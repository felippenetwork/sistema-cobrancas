// URL do webhook de mensagens de UM número da conta (registrada na uazapi pelo /chatbot e ao
// conectar). `cx` identifica o número; URLs antigas, sem `cx`, valem para o número principal.
export function urlDoWebhook(contaId: string, conexaoId: string, segredo: string): string | null {
  const base = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '')
  if (!base) return null
  return `${base}/api/webhooks/chatbot?conta=${contaId}&cx=${conexaoId}&s=${segredo}`
}
