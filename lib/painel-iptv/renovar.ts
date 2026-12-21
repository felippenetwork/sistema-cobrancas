// Renovação de um cliente no painel IPTV depois da baixa de uma parcela.
// Regras (pedido do Felippe, 2026-12-21):
//  - Só clientes com `usuario_painel` e só quando a baixa informou quantos meses (o modal sempre pergunta).
//  - A baixa já está registrada quando isto roda: falha aqui NUNCA desfaz o pagamento; vira
//    `falhou` com motivo legível e o modal oferece "tentar de novo".
//  - Cada renovação gasta crédito no painel: uma parcela renova no máximo uma vez. A trava é o
//    unique de renovacoes_painel.parcela_id + a troca de status `falhou` → `processando`
//    condicional (dois cliques simultâneos: só um passa).

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { sessaoPainel, ErroPainel } from './api'
import { renovacaoLigada } from './config'

type Db = SupabaseClient<Database>

export type ResultadoRenovacao =
  | { ok: true;  mensagem: string }
  | { ok: false; mensagem: string; podeTentarDeNovo: boolean }

const DIA_MS = 86_400_000
const COLUNAS = 'id, conta_id, cliente_id, parcela_id, usuario_painel, meses, status, erro, vencimento_antes, vencimento_painel, criado_em, atualizado_em'

const fmtData = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })

type Linha = Database['public']['Tables']['renovacoes_painel']['Row']

// Primeira tentativa (vinda da baixa): cria a linha e renova.
export async function renovarAposBaixa(
  db: Db,
  input: { contaId: string; clienteId: string; parcelaId: string; usuarioPainel: string; meses: number },
): Promise<ResultadoRenovacao> {
  const { data, error } = await db.from('renovacoes_painel').insert({
    conta_id:       input.contaId,
    cliente_id:     input.clienteId,
    parcela_id:     input.parcelaId,
    usuario_painel: input.usuarioPainel,
    meses:          input.meses,
    status:         'processando',
  }).select(COLUNAS).single()

  if (error) {
    if (error.code === '23505') return { ok: false, mensagem: 'Esta parcela já teve a renovação pedida.', podeTentarDeNovo: false }
    console.error('[painel-iptv] insert renovacao', error, { contaId: input.contaId, parcelaId: input.parcelaId })
    return { ok: false, mensagem: 'Pagamento registrado, mas não deu para iniciar a renovação no painel.', podeTentarDeNovo: false }
  }
  return executar(db, data)
}

// Nova tentativa de uma renovação que falhou (botão do modal).
// Usa o usuário do cadastro ATUAL do cliente: o erro mais comum é login digitado errado, que se
// corrige no cadastro antes de tentar de novo.
export async function tentarRenovarDeNovo(db: Db, contaId: string, parcelaId: string): Promise<ResultadoRenovacao> {
  const { data: atual, error: errAtual } = await db.from('renovacoes_painel')
    .select('cliente_id, clientes!inner(usuario_painel)')
    .eq('conta_id', contaId).eq('parcela_id', parcelaId).maybeSingle()
  if (errAtual) {
    console.error('[painel-iptv] ler renovacao', errAtual, { contaId, parcelaId })
    return { ok: false, mensagem: 'Não deu para tentar de novo agora.', podeTentarDeNovo: true }
  }
  const usuario = atual?.clientes.usuario_painel
  if (!usuario) return { ok: false, mensagem: 'O cliente está sem usuário no painel. Preencha no cadastro dele.', podeTentarDeNovo: true }

  const { data, error } = await db.from('renovacoes_painel')
    .update({ status: 'processando', erro: null, usuario_painel: usuario, atualizado_em: new Date().toISOString() })
    .eq('conta_id', contaId)
    .eq('parcela_id', parcelaId)
    .eq('status', 'falhou')
    .select(COLUNAS)
    .maybeSingle()

  if (error) {
    console.error('[painel-iptv] retomar renovacao', error, { contaId, parcelaId })
    return { ok: false, mensagem: 'Não deu para tentar de novo agora.', podeTentarDeNovo: true }
  }
  if (!data) return { ok: false, mensagem: 'Essa renovação já foi feita ou está em andamento.', podeTentarDeNovo: false }
  return executar(db, data)
}

async function concluir(db: Db, linha: Linha, campos: Database['public']['Tables']['renovacoes_painel']['Update']) {
  const { error } = await db.from('renovacoes_painel')
    .update({ ...campos, atualizado_em: new Date().toISOString() })
    .eq('id', linha.id)
    .eq('conta_id', linha.conta_id)
  if (error) console.error('[painel-iptv] atualizar renovacao', error, { contaId: linha.conta_id, renovacaoId: linha.id, campos })
}

async function falhar(db: Db, linha: Linha, mensagem: string, podeTentarDeNovo = true): Promise<ResultadoRenovacao> {
  await concluir(db, linha, { status: 'falhou', erro: mensagem.slice(0, 500) })
  return { ok: false, mensagem, podeTentarDeNovo }
}

async function executar(db: Db, linha: Linha): Promise<ResultadoRenovacao> {
  const ctx = { contaId: linha.conta_id, parcelaId: linha.parcela_id, usuario: linha.usuario_painel, meses: linha.meses }
  const meses = `${linha.meses} ${linha.meses === 1 ? 'mês' : 'meses'}`

  if (!renovacaoLigada()) {
    return falhar(db, linha, `A renovação automática no painel ainda está desligada. Renove ${meses} do usuário ${linha.usuario_painel} direto no painel.`)
  }

  try {
    const painel = await sessaoPainel()
    const antes  = await painel.consultar(linha.usuario_painel)

    // Nova tentativa depois de "sem resposta": se o vencimento já andou desde a 1ª tentativa,
    // o painel renovou naquela vez. Não renovar de novo (seria crédito gasto em dobro).
    if (linha.vencimento_antes) {
      const avancou = antes.vencimento.getTime() - new Date(linha.vencimento_antes).getTime()
      if (avancou > 20 * DIA_MS) {
        await concluir(db, linha, { status: 'renovado', erro: null, vencimento_painel: antes.vencimento.toISOString() })
        return { ok: true, mensagem: `O painel já estava renovado: vence em ${fmtData(antes.vencimento)}.` }
      }
    } else {
      await concluir(db, linha, { vencimento_antes: antes.vencimento.toISOString() })
    }

    await painel.renovar(linha.usuario_painel, linha.meses)
    const depois = await painel.consultar(linha.usuario_painel)

    const ganhoDias = (depois.vencimento.getTime() - antes.vencimento.getTime()) / DIA_MS
    if (ganhoDias <= 0) {
      return falhar(db, linha, 'O painel aceitou o pedido, mas o vencimento do cliente não mudou. Confira no painel.', false)
    }
    // Pediu N meses e o painel deu bem menos: provável parâmetro de meses ignorado (renovou o padrão).
    if (ganhoDias < linha.meses * 28 - 3) {
      console.error('[painel-iptv] renovou menos que o pedido', { ...ctx, ganhoDias })
      await concluir(db, linha, {
        status: 'falhou',
        erro: `O painel renovou só ${Math.round(ganhoDias)} dias (pedido: ${meses}). Vence em ${fmtData(depois.vencimento)}. Complete no painel.`,
        vencimento_painel: depois.vencimento.toISOString(),
      })
      return { ok: false, mensagem: `O painel renovou só ${Math.round(ganhoDias)} dias, não ${meses}. Vence em ${fmtData(depois.vencimento)}. Complete o restante direto no painel.`, podeTentarDeNovo: false }
    }

    await concluir(db, linha, { status: 'renovado', erro: null, vencimento_painel: depois.vencimento.toISOString() })
    return { ok: true, mensagem: `Renovado no painel por ${meses}: vence em ${fmtData(depois.vencimento)}.` }
  } catch (e) {
    console.error('[painel-iptv] renovacao falhou', e, ctx)
    if (e instanceof ErroPainel) {
      const msg = e.semResposta
        ? 'O painel não respondeu a tempo. Pode tentar de novo: o sistema confere antes se a renovação já entrou.'
        : e.message
      return falhar(db, linha, msg)
    }
    return falhar(db, linha, 'Erro inesperado ao renovar no painel.')
  }
}
