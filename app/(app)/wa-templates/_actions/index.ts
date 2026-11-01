'use server'

// Modelos de disparo (/disparos), enviados via uazapi: uma sequência de mensagens ("caixinhas"
// de texto/mídia, cada uma com o próprio "digitando…") — lib/disparo/passos.ts. O disparo copia a
// sequência do modelo quando é criado; editar o modelo atualiza essa cópia nos disparos ainda em
// aberto (o cron relê antes de cada contato), e quem já recebeu não recebe de novo.

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getConta } from '@/lib/conta'
import { ehMidia, pastaDaConta, resumoDosPassos, schemaPassos, type Passo } from '@/lib/disparo/passos'
import { lerAcoes, schemaAcoes, type Acao } from '@/lib/disparo/acoes'

type Result = { error: string | null; id?: string }
type Supabase = Awaited<ReturnType<typeof getConta>>['supabase']

const DISPARO_EM_ABERTO = ['rascunho', 'agendada', 'enviando', 'pausada'] as const

const schemaModelo = z.object({
  nome:   z.string().trim().min(1, 'Informe o nome do modelo.').max(80, 'Nome muito longo (máximo 80 caracteres).'),
  passos: schemaPassos,
  acoes:  schemaAcoes.default([]),
})

export type ModeloEntrada = z.input<typeof schemaModelo>

/** Valida e monta as colunas do modelo; mídia só da pasta desta conta. */
function colunasDoModelo(input: ModeloEntrada, contaId: string) {
  const parsed = schemaModelo.safeParse(input)
  if (!parsed.success) return { erro: parsed.error.issues[0]?.message ?? 'Dados inválidos.' }
  const passos = parsed.data.passos.map(p => (p.tipo === 'texto' ? { ...p, variacoes: p.variacoes.filter(Boolean) } : p))
  if (passos.some(p => ehMidia(p) && !p.caminho.startsWith(pastaDaConta(contaId)))) {
    return { erro: 'Arquivo de mídia inválido. Envie o arquivo de novo.' }
  }
  return { colunas: { nome: parsed.data.nome, passos, corpo: resumoDosPassos(passos), acoes: parsed.data.acoes } }
}

export async function criarModeloAction(input: ModeloEntrada): Promise<Result> {
  try {
    const { supabase, contaId } = await getConta()
    const r = colunasDoModelo(input, contaId)
    if ('erro' in r) return { error: r.erro ?? 'Dados inválidos.' }

    const { data, error } = await supabase
      .from('modelos_wa')
      .insert({ conta_id: contaId, ...r.colunas, status: 'aprovado' }) // uazapi: sem processo de aprovação
      .select('id')
      .single()
    if (error) {
      console.error('[modelos] criar falhou', { contaId, error })
      return { error: 'Não foi possível criar o modelo. Tente de novo.' }
    }

    revalidatePath('/wa-templates')
    revalidatePath('/disparos')
    return { error: null, id: data.id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

export async function atualizarModeloAction(modeloId: string, input: ModeloEntrada): Promise<Result> {
  if (!z.string().uuid().safeParse(modeloId).success) return { error: 'Modelo inválido.' }
  try {
    const { supabase, contaId } = await getConta()
    const r = colunasDoModelo(input, contaId)
    if ('erro' in r) return { error: r.erro ?? 'Dados inválidos.' }

    // Ações de antes da edição: o disparo que ainda usa as do modelo acompanha a mudança.
    const { data: antes, error: antesErr } = await supabase
      .from('modelos_wa').select('acoes').eq('id', modeloId).eq('conta_id', contaId).maybeSingle()
    if (antesErr) {
      console.error('[modelos] leitura antes de atualizar falhou', { contaId, modeloId, antesErr })
      return { error: 'Não foi possível salvar o modelo. Tente de novo.' }
    }
    if (!antes) return { error: 'Modelo não encontrado.' }

    const { data, error } = await supabase
      .from('modelos_wa')
      .update({ ...r.colunas, atualizado_em: new Date().toISOString() })
      .eq('id', modeloId)
      .eq('conta_id', contaId)
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[modelos] atualizar falhou', { contaId, modeloId, error })
      return { error: 'Não foi possível salvar o modelo. Tente de novo.' }
    }
    if (!data) return { error: 'Modelo não encontrado.' }

    const ok = await atualizarDisparosEmAberto(supabase, contaId, modeloId, r.colunas.passos, lerAcoes(antes.acoes), r.colunas.acoes)
    revalidatePath('/wa-templates')
    revalidatePath('/disparos')
    if (!ok) return { error: 'O modelo foi salvo, mas o disparo em andamento não foi atualizado. Salve de novo.' }
    return { error: null, id: modeloId }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Leva a mensagem nova para os disparos deste modelo que ainda não terminaram. As ações só
 * mudam no disparo que estava com as mesmas do modelo; se foram trocadas no próprio disparo,
 * ficam como estão. Disparo antigo, sem cópia (passos nulo), já lê o texto do modelo.
 */
async function atualizarDisparosEmAberto(
  supabase: Supabase, contaId: string, modeloId: string, passos: Passo[], acoesAntes: Acao[], acoesNovas: Acao[],
): Promise<boolean> {
  const { data: abertos, error } = await supabase
    .from('campanhas_wa')
    .select('id, passos, acoes')
    .eq('conta_id', contaId)
    .eq('modelo_id', modeloId)
    .in('status', [...DISPARO_EM_ABERTO])
  if (error) {
    console.error('[modelos] leitura dos disparos em aberto falhou', { contaId, modeloId, error })
    return false
  }

  let ok = true
  for (const c of (abertos ?? []).filter(c => c.passos !== null)) {
    const mesmasAcoes = JSON.stringify(lerAcoes(c.acoes)) === JSON.stringify(acoesAntes)
    const { error: updErr } = await supabase
      .from('campanhas_wa')
      .update(mesmasAcoes ? { passos, acoes: acoesNovas } : { passos })
      .eq('id', c.id)
      .eq('conta_id', contaId)
      .in('status', [...DISPARO_EM_ABERTO])
    if (updErr) {
      console.error('[modelos] atualizar disparo em aberto falhou', { contaId, modeloId, campanhaId: c.id, updErr })
      ok = false
    }
  }
  return ok
}

export async function excluirModeloAction(modeloId: string): Promise<Result> {
  if (!z.string().uuid().safeParse(modeloId).success) return { error: 'Modelo inválido.' }
  try {
    const { supabase, contaId } = await getConta()

    // Disparo antigo (de antes da cópia da sequência) ainda em aberto lê o texto do modelo.
    const { data: emUso, error: usoErr } = await supabase
      .from('campanhas_wa')
      .select('id')
      .eq('conta_id', contaId)
      .eq('modelo_id', modeloId)
      .is('passos', null)
      .in('status', ['rascunho', 'agendada', 'enviando', 'pausada'])
      .limit(1)
    if (usoErr) {
      console.error('[modelos] checagem de uso falhou', { contaId, modeloId, usoErr })
      return { error: 'Não foi possível excluir o modelo. Tente de novo.' }
    }
    if (emUso?.length) return { error: 'Este modelo está num disparo em andamento. Conclua ou cancele o disparo antes de excluir.' }

    const { error } = await supabase
      .from('modelos_wa')
      .delete()
      .eq('id', modeloId)
      .eq('conta_id', contaId)
    if (error) {
      console.error('[modelos] excluir falhou', { contaId, modeloId, error })
      return { error: 'Não foi possível excluir o modelo. Tente de novo.' }
    }

    revalidatePath('/wa-templates')
    revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}
