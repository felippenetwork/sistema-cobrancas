// Cliente HTTP do painel IPTV ("manager-api"). Sem documentação pública: o contrato abaixo foi
// mapeado em 2026-12-21 chamando a própria API, só com login e leitura:
//   - login:  POST ?action=login, header X-App-Key = "Chave do painel", JSON {username, password}
//             → { token, expires_in (s) }. A "chave pessoal" do painel NÃO serve aqui (invalid_app_key).
//   - client: GET  ?action=client&username=X, Authorization: Bearer <token>
//             → { client: { username, status, exp_date (unix s), exp_date_iso, days_left } }
//   - renew:  ?action=renew&username=X (aceita username, igual a client). O nome do parâmetro de
//             meses NÃO foi confirmado: a API acusa "client_not_found" antes de validar os meses, e
//             testar num cliente real gasta crédito. Por isso a chamada de renovar só acontece com
//             PAINEL_IPTV_RENOVACAO_LIGADA=true (ver config.ts), ligada depois do teste com o Felippe.

import { configPainel, PARAM_MESES_RENOVACAO } from './config'

const TIMEOUT_MS = 15_000

export type ClientePainel = { usuario: string; status: string; vencimento: Date }

export class ErroPainel extends Error {
  // semResposta = a chamada pode ter chegado ao painel (timeout/rede): não dá para saber se renovou.
  constructor(message: string, readonly codigo: string, readonly semResposta = false, cause?: unknown) {
    super(message, { cause })
  }
}

type RespostaPainel = { success?: boolean; error?: string; message?: string; [k: string]: unknown }

async function chamar(url: string, init: RequestInit): Promise<RespostaPainel> {
  let res: Response
  try {
    res = await fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (e) {
    throw new ErroPainel('O painel não respondeu.', 'sem_resposta', true, e)
  }
  let corpo: RespostaPainel
  try {
    corpo = (await res.json()) as RespostaPainel
  } catch {
    throw new ErroPainel(`O painel respondeu algo inesperado (HTTP ${res.status}).`, 'resposta_invalida', res.status >= 500)
  }
  if (!res.ok || corpo.success !== true) {
    throw new ErroPainel(traduzirErro(corpo), corpo.error ?? `http_${res.status}`, res.status >= 500)
  }
  return corpo
}

function traduzirErro(corpo: RespostaPainel): string {
  switch (corpo.error) {
    case 'client_not_found': return 'Usuário não encontrado no painel. Confira o usuário no cadastro do cliente.'
    case 'invalid_app_key':  return 'A chave do painel foi recusada. Confira PAINEL_IPTV_APP_KEY.'
    case 'invalid_login':
    case 'invalid_credentials': return 'Usuário ou senha de revenda recusados pelo painel.'
    default: return typeof corpo.message === 'string' && corpo.message
      ? `Painel: ${corpo.message}`
      : 'O painel recusou o pedido.'
  }
}

async function entrar(): Promise<string> {
  const cfg = configPainel()
  const corpo = await chamar(`${cfg.url}?action=login`, {
    method: 'POST',
    headers: { 'X-App-Key': cfg.appKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.usuario, password: cfg.senha }),
  })
  if (typeof corpo.token !== 'string' || !corpo.token) {
    throw new ErroPainel('O painel não devolveu o acesso no login.', 'sem_token')
  }
  return corpo.token
}

function lerCliente(corpo: RespostaPainel): ClientePainel {
  const c = corpo.client as { username?: unknown; status?: unknown; exp_date?: unknown } | undefined
  if (!c || typeof c.username !== 'string' || typeof c.exp_date !== 'number') {
    throw new ErroPainel('O painel devolveu o cliente num formato inesperado.', 'cliente_invalido')
  }
  return { usuario: c.username, status: String(c.status ?? ''), vencimento: new Date(c.exp_date * 1000) }
}

// Uma sessão por renovação: login + leituras/renovação com o mesmo token. Volume baixo (uma baixa
// por vez, feita à mão), então não vale guardar token entre requisições.
export async function sessaoPainel() {
  const cfg   = configPainel()
  const token = await entrar()
  const auth  = { Authorization: `Bearer ${token}` }

  return {
    async consultar(usuario: string): Promise<ClientePainel> {
      const q = new URLSearchParams({ action: 'client', username: usuario })
      return lerCliente(await chamar(`${cfg.url}?${q}`, { method: 'GET', headers: auth }))
    },
    async renovar(usuario: string, meses: number): Promise<void> {
      const q = new URLSearchParams({ action: 'renew', username: usuario, [PARAM_MESES_RENOVACAO]: String(meses) })
      await chamar(`${cfg.url}?${q}`, { method: 'POST', headers: auth })
    },
  }
}
