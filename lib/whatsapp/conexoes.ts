// Vários WhatsApps por conta (migration 0046): qual número executa cada coisa.
//
// - Cobrança (lembretes, "Cobrar agora", confirmação de pagamento, boas-vindas, "Forçar" do Log)
//   sai SEMPRE pelo número principal da conta (decisão do Felippe, 2026-11-17).
// - Disparo, extração de grupo, agendamento e chatbot guardam o número escolhido (conexao_id).
//
// Token da instância: lido com service role, sempre depois de saber a conta do usuário e sempre
// filtrando por conta_id — o id do número vem do navegador, então de outra conta é "não encontrado".
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

/** O que as telas mostram para escolher o número (nunca o token). */
export type NumeroWhatsApp = {
  id: string
  nome: string
  numero: string | null
  status: 'conectado' | 'desconectado' | 'conectando'
  principal: boolean
}

export type ConexaoEnvio = {
  id: string
  contaId: string
  token: string
  numero: string | null
  nome: string
  principal: boolean
}

const uuid = z.string().uuid()

/**
 * Nome da instância de um número NOVO na uazapi. Precisa ser único na plataforma inteira — vem do
 * id do número (uuid), não da conta. O número que cada conta já tinha mantém o nome antigo
 * ("quita" + conta_id), gravado em instancia_nome pela migration.
 */
export function nomeInstanciaNova(conexaoId: string): string {
  return `cbx${conexaoId.replace(/-/g, '').slice(0, 20)}`
}

/** Números da conta, principal primeiro e depois na ordem em que foram criados. */
export async function listarNumeros(supabase: Pick<Admin, 'from'>, contaId: string): Promise<NumeroWhatsApp[]> {
  const { data, error } = await supabase
    .from('conexoes')
    .select('id, nome, numero_conectado, status, principal, created_at')
    .eq('conta_id', contaId)
    .order('created_at', { ascending: true })
  if (error) {
    console.error('[conexoes] leitura dos números falhou', { contaId, error })
    throw new Error('Não foi possível ler os números de WhatsApp.')
  }
  return (data ?? [])
    .map(c => ({ id: c.id, nome: c.nome, numero: c.numero_conectado, status: c.status, principal: c.principal }))
    .sort((a, b) => Number(b.principal) - Number(a.principal))
}

/**
 * Número conectado pronto para enviar. `conexaoId` null = o principal da conta.
 * Devolve { erro } com mensagem para a tela quando não existe, é de outra conta ou está desconectado.
 */
export async function conexaoParaEnvio(
  admin: Admin,
  contaId: string,
  conexaoId: string | null,
): Promise<ConexaoEnvio | { erro: string }> {
  if (conexaoId !== null && !uuid.safeParse(conexaoId).success) return { erro: 'Número de WhatsApp inválido.' }
  let q = admin
    .from('conexoes')
    .select('id, nome, principal, status, uazapi_instance_token, numero_conectado')
    .eq('conta_id', contaId)
  q = conexaoId ? q.eq('id', conexaoId) : q.eq('principal', true)
  const { data, error } = await q.maybeSingle()
  if (error) {
    console.error('[conexoes] leitura da conexão falhou', { contaId, conexaoId, error })
    return { erro: 'Não foi possível ler a conexão do WhatsApp. Tente de novo.' }
  }
  if (!data) return { erro: conexaoId ? 'Número de WhatsApp não encontrado.' : 'Nenhum WhatsApp principal. Conecte um número em Conexão WA.' }
  if (data.status !== 'conectado' || !data.uazapi_instance_token) {
    return { erro: `O WhatsApp "${data.nome}" não está conectado. Conecte em Conexão WA.` }
  }
  return {
    id: data.id, contaId, token: data.uazapi_instance_token, numero: data.numero_conectado,
    nome: data.nome, principal: data.principal,
  }
}

/** Confere que o número é desta conta (sem exigir que esteja conectado). null = não é. */
export async function numeroDaConta(
  supabase: Pick<Admin, 'from'>,
  contaId: string,
  conexaoId: string,
): Promise<{ id: string; nome: string } | null | { erro: string }> {
  if (!uuid.safeParse(conexaoId).success) return null
  const { data, error } = await supabase
    .from('conexoes').select('id, nome').eq('id', conexaoId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error('[conexoes] conferir número da conta falhou', { contaId, conexaoId, error })
    return { erro: 'Não foi possível ler o número de WhatsApp. Tente de novo.' }
  }
  return data
}
