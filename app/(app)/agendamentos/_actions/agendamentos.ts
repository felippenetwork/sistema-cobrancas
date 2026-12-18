'use server'

// Agendamentos: envio para UMA pessoa numa data e hora (envios_agendados, lib/disparo/agendados.ts).
// Cliente cadastrado ou número digitado; a mensagem é a mesma sequência de caixinhas dos modelos.
// Os agendamentos antigos (notificacoes_enviadas tipo 'agendada') continuam saindo pelo cron e só
// podem ser cancelados aqui.

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getConta } from '@/lib/conta'
import { createAdminClient } from '@/lib/supabase/admin'
import { ehMidia, pastaDaConta, schemaPassos, type Passo } from '@/lib/disparo/passos'
import { instanteSP, normalizarCelular } from '@/lib/disparo/progressivo'
import { numeroDaConta } from '@/lib/whatsapp/conexoes'

type Result = { error: string | null; id?: string }

const MAX_ANTECEDENCIA_MS = 366 * 24 * 60 * 60_000

const schemaAgendamento = z.object({
  destino: z.discriminatedUnion('tipo', [
    z.object({ tipo: z.literal('cliente'), clienteId: z.string().uuid('Escolha um cliente.') }),
    z.object({
      tipo: z.literal('numero'),
      celular: z.string().max(40),
      nome: z.string().trim().max(80, 'Nome muito longo (máximo 80 caracteres).'),
    }),
  ]),
  passos: schemaPassos,
  /** Por qual WhatsApp da conta a mensagem sai. */
  conexaoId: z.string().uuid('Escolha por qual WhatsApp a mensagem vai sair.'),
  data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.'),
  hora: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário inválido.'),
})

export type AgendamentoEntrada = z.input<typeof schemaAgendamento>

type Supabase = Awaited<ReturnType<typeof getConta>>['supabase']
type Colunas = { cliente_id: string | null; conexao_id: string; celular: string; nome: string | null; passos: Passo[]; agendado_para: string }

/** Valida a entrada e monta as colunas do envio (mesma regra para agendar e para editar). */
async function colunasDoAgendamento(input: AgendamentoEntrada, supabase: Supabase, contaId: string): Promise<Colunas | { erro: string }> {
  const parsed = schemaAgendamento.safeParse(input)
  if (!parsed.success) return { erro: parsed.error.issues[0]?.message ?? 'Dados inválidos.' }
  const d = parsed.data

  const agendadoPara = instanteSP(d.data, d.hora)
  if (isNaN(agendadoPara.getTime())) return { erro: 'Data ou horário inválido.' }
  if (agendadoPara.getTime() <= Date.now()) return { erro: 'Escolha um horário que ainda não passou.' }
  if (agendadoPara.getTime() - Date.now() > MAX_ANTECEDENCIA_MS) return { erro: 'Agende para no máximo um ano à frente.' }

  // Mídia só da pasta desta conta: nunca aceitar caminho de arquivo de outra conta.
  const passos = d.passos.map(p => (p.tipo === 'texto' ? { ...p, variacoes: p.variacoes.filter(Boolean) } : p))
  if (passos.some(p => ehMidia(p) && !p.caminho.startsWith(pastaDaConta(contaId)))) {
    return { erro: 'Arquivo de mídia inválido. Envie o arquivo de novo.' }
  }

  // Número de outra conta: "não encontrado". Desconectado agora pode: sai quando reconectar.
  const numero = await numeroDaConta(supabase, contaId, d.conexaoId)
  if (numero && 'erro' in numero) return numero
  if (!numero) return { erro: 'Número de WhatsApp não encontrado.' }
  const conexao_id = numero.id

  if (d.destino.tipo === 'cliente') {
    const { data: cliente, error } = await supabase
      .from('clientes').select('id, nome, celular, deleted_at')
      .eq('id', d.destino.clienteId).eq('conta_id', contaId).maybeSingle()
    if (error) {
      console.error('[agendamentos] leitura do cliente falhou', { contaId, error })
      return { erro: 'Não foi possível ler o cliente. Tente de novo.' }
    }
    if (!cliente || cliente.deleted_at) return { erro: 'Cliente não encontrado.' }
    const celular = cliente.celular ? normalizarCelular(cliente.celular) : null
    if (!celular) return { erro: 'Este cliente não tem um celular válido cadastrado. Digite o número.' }
    return { cliente_id: cliente.id, conexao_id, celular, nome: cliente.nome?.trim() || null, passos, agendado_para: agendadoPara.toISOString() }
  }
  const celular = normalizarCelular(d.destino.celular)
  if (!celular) return { erro: 'Número de WhatsApp inválido. Use DDD + número, por exemplo 21 99999-0000.' }
  return { cliente_id: null, conexao_id, celular, nome: d.destino.nome || null, passos, agendado_para: agendadoPara.toISOString() }
}

export async function criarEnvioAgendadoAction(input: AgendamentoEntrada): Promise<Result> {
  try {
    const { supabase, contaId } = await getConta()
    const colunas = await colunasDoAgendamento(input, supabase, contaId)
    if ('erro' in colunas) return { error: colunas.erro }

    const { data, error } = await supabase
      .from('envios_agendados')
      .insert({ conta_id: contaId, ...colunas })
      .select('id')
      .single()
    if (error) {
      console.error('[agendamentos] criar falhou', { contaId, error })
      return { error: 'Não foi possível agendar. Tente de novo.' }
    }

    revalidatePath('/agendamentos')
    return { error: null, id: data.id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Edita pessoa, dia, hora e mensagem de um envio que ainda não saiu — ou reagenda um que não saiu
 * (falhou) ou foi cancelado: volta a ficar pendente no novo horário. Envio que já saiu não muda
 * (a tela oferece "Agendar de novo", que cria outro). Se o cron levou o envio nesse meio-tempo,
 * responde que já saiu.
 */
export async function atualizarEnvioAgendadoAction(id: string, input: AgendamentoEntrada): Promise<Result> {
  if (!z.string().uuid().safeParse(id).success) return { error: 'Agendamento inválido.' }
  try {
    const { supabase, contaId } = await getConta()
    const colunas = await colunasDoAgendamento(input, supabase, contaId)
    if ('erro' in colunas) return { error: colunas.erro }

    const { data, error } = await supabase
      .from('envios_agendados')
      .update({ ...colunas, status: 'pendente', erro: null, aviso: null, enviado_em: null })
      .eq('id', id)
      .eq('conta_id', contaId)
      .in('status', ['pendente', 'falhou', 'cancelado'])
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[agendamentos] editar falhou', { contaId, id, error })
      return { error: 'Não foi possível salvar. Tente de novo.' }
    }
    if (!data) return { error: 'Este envio já saiu, por isso não dá mais para editar. Use "Agendar de novo".' }
    revalidatePath('/agendamentos')
    return { error: null, id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/** Cancela um envio que ainda não saiu. De outra conta, ou já enviado: "não pode mais". */
export async function cancelarEnvioAgendadoAction(id: string): Promise<Result> {
  if (!z.string().uuid().safeParse(id).success) return { error: 'Agendamento inválido.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data, error } = await supabase
      .from('envios_agendados')
      .update({ status: 'cancelado' })
      .eq('id', id)
      .eq('conta_id', contaId)
      .eq('status', 'pendente')
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[agendamentos] cancelar falhou', { contaId, id, error })
      return { error: 'Não foi possível cancelar. Tente de novo.' }
    }
    if (!data) return { error: 'Este envio já saiu ou foi cancelado.' }
    revalidatePath('/agendamentos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Editar um agendamento ANTIGO (mensagem avulsa em notificacoes_enviadas): vira um agendamento
 * novo (envios_agendados, com caixinhas e número escolhido). Se o antigo ainda estava na fila, ele
 * é cancelado — nunca saem os dois; se a criação do novo falhar, o antigo volta para a fila.
 * Antigo que já saiu, falhou ou foi cancelado fica no histórico como está.
 */
export async function substituirAgendamentoAntigoAction(antigoId: string, input: AgendamentoEntrada): Promise<Result> {
  if (!z.string().uuid().safeParse(antigoId).success) return { error: 'Agendamento inválido.' }
  try {
    const { supabase, contaId } = await getConta()
    const colunas = await colunasDoAgendamento(input, supabase, contaId)
    if ('erro' in colunas) return { error: colunas.erro }

    // notificacoes_enviadas não tem policy de UPDATE: service role, escopado por conta_id.
    const admin = createAdminClient()
    const { data: antigo, error: lerErr } = await admin
      .from('notificacoes_enviadas').select('id, status')
      .eq('id', antigoId).eq('conta_id', contaId).eq('tipo', 'agendada').maybeSingle()
    if (lerErr) {
      console.error('[agendamentos] leitura do antigo falhou', { contaId, antigoId, lerErr })
      return { error: 'Não foi possível ler o agendamento. Tente de novo.' }
    }
    if (!antigo) return { error: 'Agendamento não encontrado.' }
    if (antigo.status === 'processando') return { error: 'Este envio está saindo agora. Aguarde um minuto e confira.' }

    let cancelouAntigo = false
    if (antigo.status === 'fila') {
      const { data: cancelado, error: cancErr } = await admin
        .from('notificacoes_enviadas').update({ status: 'cancelado' })
        .eq('id', antigoId).eq('conta_id', contaId).eq('tipo', 'agendada').eq('status', 'fila')
        .select('id').maybeSingle()
      if (cancErr) {
        console.error('[agendamentos] cancelar antigo para substituir falhou', { contaId, antigoId, cancErr })
        return { error: 'Não foi possível salvar. Tente de novo.' }
      }
      if (!cancelado) return { error: 'Este envio acabou de sair. Confira em "Já passaram".' }
      cancelouAntigo = true
    }

    const { data, error } = await supabase
      .from('envios_agendados')
      .insert({ conta_id: contaId, ...colunas })
      .select('id')
      .single()
    if (error) {
      console.error('[agendamentos] criar substituto do antigo falhou', { contaId, antigoId, error })
      if (cancelouAntigo) {
        const { error: voltarErr } = await admin.from('notificacoes_enviadas').update({ status: 'fila' })
          .eq('id', antigoId).eq('conta_id', contaId).eq('status', 'cancelado')
        if (voltarErr) console.error('[agendamentos] devolver antigo para a fila falhou', { contaId, antigoId, voltarErr })
      }
      return { error: 'Não foi possível salvar. Nada mudou — tente de novo.' }
    }

    revalidatePath('/agendamentos')
    return { error: null, id: data.id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/** Agendamento antigo (mensagem avulsa em notificacoes_enviadas): cancelar. */
export async function cancelarAgendamentoAntigoAction(id: string): Promise<Result> {
  if (!z.string().uuid().safeParse(id).success) return { error: 'Agendamento inválido.' }
  try {
    const { contaId } = await getConta()
    // notificacoes_enviadas não tem policy de UPDATE: service role, escopado por conta_id.
    const { data, error } = await createAdminClient()
      .from('notificacoes_enviadas')
      .update({ status: 'cancelado' })
      .eq('id', id)
      .eq('conta_id', contaId)
      .eq('tipo', 'agendada')
      .eq('status', 'fila')
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[agendamentos] cancelar antigo falhou', { contaId, id, error })
      return { error: 'Não foi possível cancelar. Tente de novo.' }
    }
    if (!data) return { error: 'Este envio já saiu ou foi cancelado.' }
    revalidatePath('/agendamentos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}
