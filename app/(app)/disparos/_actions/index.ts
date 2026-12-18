'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { getConta } from '@/lib/conta'
import { createAdminClient } from '@/lib/supabase/admin'
import { instanteSP, interpretarLista, minutosDoDia, normalizarCelular } from '@/lib/disparo/progressivo'
import { BUCKET_MIDIA, TAMANHO_MAX_MIDIA, TIPOS_MIDIA, ehMidia, pastaDaConta, passosDoModelo, type Passo, type TipoMidia } from '@/lib/disparo/passos'
import { lerAcoes, schemaAcoes, type Acao } from '@/lib/disparo/acoes'
import type { LinhaRelatorio } from '@/lib/disparo/relatorio'
import { extrairContatos, paraLinhas, resumirGrupos, type PreferenciaNome, type ResumoGrupo } from '@/lib/disparo/extracao'
import { listGroups, listLabels, listSavedContacts, UazapiRateLimitError, type UazapiEtiqueta } from '@/lib/uazapi'
import { conexaoParaEnvio, numeroDaConta } from '@/lib/whatsapp/conexoes'

type Result = { error: string | null }
type Supabase = Awaited<ReturnType<typeof getConta>>['supabase']

const LOTE = 500

export async function criarCampanhaAction(
  _prev: { error: string | null; id?: string },
  formData: FormData,
): Promise<{ error: string | null; id?: string }> {
  try {
    const { supabase, contaId } = await getConta()

    const nome     = (formData.get('nome')      as string)?.trim()
    const modeloId = (formData.get('modelo_id') as string) || ''

    if (!nome) return { error: 'Informe o nome da campanha.' }
    const numero = await numeroEscolhido(supabase, contaId, (formData.get('conexao_id') as string) || '')
    if ('erro' in numero) return { error: numero.erro }
    const seq = await sequenciaDoModelo(supabase, contaId, modeloId)
    if ('erro' in seq) return { error: seq.erro }
    const fluxo = await fluxoDaConta(supabase, contaId, (formData.get('fluxo_id') as string) || null)
    if (typeof fluxo === 'object' && fluxo !== null) return { error: fluxo.erro }
    const acoesDoForm = lerAcoesDoForm(formData)
    if ('erro' in acoesDoForm) return { error: acoesDoForm.erro }

    const campos = {
      conexao_id: numero.id, nome, modelo_id: modeloId, passos: seq.passos, fluxo_id: fluxo,
      registrar_enviados:  formData.get('registrar_enviados') === 'on',
      excluir_ja_enviados: formData.get('excluir_ja_enviados') === 'on',
      acoes: acoesDoForm.acoes ?? seq.acoes,
    }

    // Disparo já criado — rascunho ("Continuar", ou voltou ao passo 1) ou normal pausado ("Editar"):
    // atualiza em vez de criar outro. Em andamento precisa pausar antes (o envio não mexe no pausado).
    const campanhaId = (formData.get('campanha_id') as string) || ''
    if (campanhaId) {
      if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Disparo não encontrado.' }
      const { data, error } = await supabase
        .from('campanhas_wa')
        .update(campos)
        .eq('id', campanhaId)
        .eq('conta_id', contaId)
        .in('status', STATUS_EDITAVEIS)
        .neq('tipo', 'progressivo')
        .select('id')
        .maybeSingle()
      if (error) {
        console.error('[disparos] atualizar disparo falhou', { contaId, campanhaId, error })
        return { error: 'Não foi possível salvar o disparo. Tente de novo.' }
      }
      if (!data) return { error: MSG_NAO_EDITAVEL }
      revalidatePath('/disparos')
      return { error: null, id: data.id }
    }

    const { data, error } = await supabase
      .from('campanhas_wa')
      .insert({ conta_id: contaId, status: 'rascunho', ...campos })
      .select('id')
      .single()

    if (error) return { error: error.message }

    revalidatePath('/disparos')
    return { error: null, id: data.id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/** Disparo normal só é editado em rascunho, agendado (até a hora) ou pausado: o envio automático não mexe nesses. */
const STATUS_EDITAVEIS = ['rascunho', 'agendada', 'pausada'] as const
const MSG_NAO_EDITAVEL = 'Este disparo não pode ser editado agora. Pause o envio antes de editar.'

const schemaAvulsos = z.array(z.object({
  nome:    z.string().trim().max(80, 'O nome pode ter no máximo 80 letras.'),
  celular: z.string().max(30),
})).max(10_000)

/**
 * Destinatários do disparo normal: celulares de clientes cadastrados (marcados na lista) e
 * contatos avulsos digitados na hora (nome + número, sem cadastro no sistema). O nome digitado
 * vale para o {{nome}}; se o número for de um cliente, o disparo fica ligado a ele.
 */
export async function adicionarDestinatariosAction(
  campanhaId: string,
  celulares: string[],
  avulsos: { nome: string; celular: string }[] = [],
): Promise<Result> {
  return gravarLista(campanhaId, celulares, avulsos, false)
}

/**
 * Salvamento automático da lista enquanto a pessoa monta o disparo: fechar a janela não perde os
 * números já escolhidos. Aceita lista vazia (tirou todo mundo) e não atualiza a página inteira.
 */
export async function salvarListaRascunhoAction(
  campanhaId: string,
  celulares: string[],
  avulsos: { nome: string; celular: string }[] = [],
): Promise<Result> {
  return gravarLista(campanhaId, celulares, avulsos, true)
}

async function gravarLista(
  campanhaId: string,
  celulares: string[],
  avulsos: { nome: string; celular: string }[],
  rascunho: boolean,
): Promise<Result> {
  try {
    if (!Array.isArray(celulares) || celulares.length > 10_000 || celulares.some(c => typeof c !== 'string' || c.length > 30)) {
      return { error: 'Lista de clientes inválida.' }
    }
    const parsedAvulsos = schemaAvulsos.safeParse(avulsos)
    if (!parsedAvulsos.success) return { error: parsedAvulsos.error.issues[0]?.message ?? 'Contatos inválidos.' }
    const nomeAvulso = new Map<string, string | null>()
    for (const a of parsedAvulsos.data) {
      const cel = normalizarCelular(a.celular)
      if (!cel) return { error: `Número inválido: ${a.celular}. Use DDD + número, ex.: (21) 99999-0000.` }
      if (!nomeAvulso.has(cel)) nomeAvulso.set(cel, a.nome || null)
    }

    const { supabase, contaId } = await getConta()

    // Valida que a campanha pertence à conta
    const { data: campanha } = await supabase
      .from('campanhas_wa')
      .select('id, status, tipo')
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .maybeSingle()

    if (!campanha) return { error: 'Campanha não encontrada.' }
    if (!(STATUS_EDITAVEIS as readonly string[]).includes(campanha.status) || campanha.tipo === 'progressivo') return { error: MSG_NAO_EDITAVEL }
    const pausada = campanha.status === 'pausada'

    // Pausado: quem já recebeu, falhou ou foi pulado fica no histórico; a lista enviada é só de quem
    // ainda vai receber (número que já foi processado não entra de novo — para isso, "Reiniciar").
    let processados: { celular: string; ordem: number | null }[] = []
    if (pausada) {
      const { data, error } = await supabase
        .from('campanha_destinatarios')
        .select('celular, ordem')
        .eq('campanha_id', campanhaId)
        .eq('conta_id', contaId)
        .neq('status', 'pendente')
        .range(0, 9999)
      if (error) {
        console.error('[disparos] leitura do histórico do disparo falhou', { contaId, campanhaId, error })
        return { error: 'Não foi possível ler o disparo. Tente de novo.' }
      }
      processados = data ?? []
    }
    const jaProcessado = new Set(processados.map(p => p.celular))

    // Busca clientes por celular para vincular cliente_id
    const celularesUnicos = [...new Set([
      ...celulares.map(c => c.replace(/\D/g, '').trim()).filter(Boolean),
      ...nomeAvulso.keys(),
    ])].filter(c => !jaProcessado.has(c))
    if (!celularesUnicos.length && !rascunho) return { error: 'Escolha pelo menos um destinatário.' }
    if (celularesUnicos.length + processados.length > 10_000) return { error: 'O disparo pode ter no máximo 10.000 números.' }

    const clienteMap = new Map<string, { id: string; celular: string; nome: string | null }>()
    for (let i = 0; i < celularesUnicos.length; i += LOTE) {
      const { data: clientes, error: cliErr } = await supabase
        .from('clientes')
        .select('id, celular, nome')
        .eq('conta_id', contaId)
        .in('celular', celularesUnicos.slice(i, i + LOTE))
      if (cliErr) {
        console.error('[disparos] leitura dos clientes do disparo falhou', { contaId, campanhaId, cliErr })
        return { error: 'Não foi possível ler os clientes. Tente de novo.' }
      }
      for (const c of clientes ?? []) clienteMap.set(c.celular, c)
    }

    const inicioOrdem = processados.reduce((m, p) => Math.max(m, (p.ordem ?? 0) + 1), 0)
    const destinatarios = celularesUnicos.map((celular, i) => ({
      campanha_id: campanhaId,
      conta_id:    contaId,
      celular,
      ordem:       inicioOrdem + i,
      nome:        nomeAvulso.get(celular) ?? clienteMap.get(celular)?.nome ?? null,
      cliente_id:  clienteMap.get(celular)?.id ?? null,
      status:      'pendente' as const,
    }))

    // A lista enviada substitui a anterior (no pausado, só a parte de quem ainda não recebeu).
    let apagar = supabase
      .from('campanha_destinatarios')
      .delete()
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
    if (pausada) apagar = apagar.eq('status', 'pendente')
    const { error: delErr } = await apagar
    if (delErr) {
      console.error('[disparos] limpar destinatários do rascunho falhou', { contaId, campanhaId, delErr })
      return { error: 'Não foi possível salvar a lista. Tente de novo.' }
    }

    for (let i = 0; i < destinatarios.length; i += LOTE) {
      const { error: insErr } = await supabase
        .from('campanha_destinatarios')
        .insert(destinatarios.slice(i, i + LOTE))
      if (insErr) {
        console.error('[disparos] gravar destinatários falhou', { contaId, campanhaId, insErr })
        return { error: 'Não foi possível salvar a lista. Tente de novo.' }
      }
    }

    // Atualiza contador
    await supabase
      .from('campanhas_wa')
      .update({ total_destinatarios: celularesUnicos.length + processados.length })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)

    // No salvamento automático a tela atualiza a lista ao fechar a janela (sem recarregar a cada clique).
    if (!rascunho) revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Lista de um disparo aberto para editar (rascunho ou normal pausado), na ordem: quem ainda vai
 * receber, mais quantos já foram processados (enviados, falhas, pulados — esses ficam no histórico).
 */
export async function destinatariosDoRascunhoAction(campanhaId: string): Promise<{
  error: string | null; destinatarios?: { celular: string; nome: string | null; cliente_id: string | null }[]; processados?: number
}> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Disparo não encontrado.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data: campanha, error: campErr } = await supabase
      .from('campanhas_wa').select('id, status, tipo').eq('id', campanhaId).eq('conta_id', contaId).maybeSingle()
    if (campErr) {
      console.error('[disparos] leitura do rascunho falhou', { contaId, campanhaId, campErr })
      return { error: 'Não foi possível abrir o disparo. Tente de novo.' }
    }
    if (!campanha) return { error: 'Disparo não encontrado.' }
    const editavel = campanha.tipo === 'progressivo'
      ? campanha.status === 'pausada'
      : (STATUS_EDITAVEIS as readonly string[]).includes(campanha.status)
    if (!editavel) return { error: MSG_NAO_EDITAVEL }

    const { data, error } = await supabase
      .from('campanha_destinatarios')
      .select('celular, nome, cliente_id, ordem, status')
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
      .order('ordem', { ascending: true })
      .range(0, 9999)
    if (error) {
      console.error('[disparos] leitura dos destinatários do rascunho falhou', { contaId, campanhaId, error })
      return { error: 'Não foi possível ler a lista do disparo. Tente de novo.' }
    }
    const linhas = data ?? []
    return {
      error: null,
      destinatarios: linhas.filter(d => d.status === 'pendente').map(d => ({ celular: d.celular, nome: d.nome, cliente_id: d.cliente_id })),
      processados: linhas.filter(d => d.status !== 'pendente').length,
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Sequência do modelo escolhido, COPIADA para o disparo (editar o modelo depois atualiza a cópia
 * dos disparos em aberto — wa-templates/_actions). Modelo de outra conta responde "não encontrado".
 */
async function sequenciaDoModelo(supabase: Supabase, contaId: string, modeloId: string): Promise<{ passos: Passo[]; acoes: Acao[] } | { erro: string }> {
  if (!z.string().uuid().safeParse(modeloId).success) return { erro: 'Escolha um modelo para o disparo.' }
  const { data, error } = await supabase
    .from('modelos_wa').select('passos, corpo, acoes').eq('id', modeloId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error('[disparos] leitura do modelo falhou', { contaId, modeloId, error })
    return { erro: 'Não foi possível ler o modelo. Tente de novo.' }
  }
  if (!data) return { erro: 'Modelo não encontrado.' }
  const passos = passosDoModelo(data)
  if (!passos) return { erro: 'Este modelo está sem mensagem. Edite o modelo antes de disparar.' }
  // Mídia só da pasta desta conta: nunca aceitar caminho de arquivo de outra conta.
  if (passos.some(p => ehMidia(p) && !p.caminho.startsWith(pastaDaConta(contaId)))) {
    return { erro: 'Arquivo de mídia inválido no modelo. Envie o arquivo de novo no modelo.' }
  }
  return {
    passos,
    acoes: lerAcoes(data.acoes),
  }
}

/** Fluxo do chatbot escolhido para quem responder (opcional): tem de ser desta conta. */
async function fluxoDaConta(supabase: Supabase, contaId: string, fluxoId: string | null): Promise<string | null | { erro: string }> {
  if (!fluxoId) return null
  if (!z.string().uuid().safeParse(fluxoId).success) return { erro: 'Fluxo do chatbot inválido.' }
  const { data, error } = await supabase.from('bot_fluxos').select('id').eq('id', fluxoId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error('[disparos] leitura do fluxo falhou', { contaId, fluxoId, error })
    return { erro: 'Não foi possível ler o fluxo do chatbot. Tente de novo.' }
  }
  return data ? data.id : { erro: 'Fluxo do chatbot não encontrado.' }
}

/** Número escolhido para o disparo: obrigatório e desta conta (de outra conta = "não encontrado"). */
async function numeroEscolhido(supabase: Supabase, contaId: string, conexaoId: string): Promise<{ id: string } | { erro: string }> {
  if (!conexaoId) return { erro: 'Escolha por qual WhatsApp o disparo vai sair.' }
  const n = await numeroDaConta(supabase, contaId, conexaoId)
  if (n && 'erro' in n) return n
  return n ? { id: n.id } : { erro: 'Número de WhatsApp não encontrado.' }
}

/**
 * Números do progressivo: pelo menos um, todos desta conta (de outra conta = "não encontrado") e
 * pelo menos um conectado agora — o desconectado só não recebe cota enquanto estiver fora.
 */
async function numerosEscolhidos(supabase: Supabase, contaId: string, conexaoIds: string[], exigirConectado = true): Promise<{ ids: string[] } | { erro: string }> {
  const ids = [...new Set(conexaoIds)]
  if (!ids.length) return { erro: 'Escolha por qual WhatsApp o disparo vai sair.' }
  if (!ids.every(id => z.string().uuid().safeParse(id).success)) return { erro: 'Número de WhatsApp não encontrado.' }
  const { data, error } = await supabase.from('conexoes').select('id, status').eq('conta_id', contaId).in('id', ids)
  if (error) {
    console.error('[disparos] leitura dos números escolhidos falhou', { contaId, error })
    return { erro: 'Não foi possível ler os números de WhatsApp. Tente de novo.' }
  }
  if ((data ?? []).length !== ids.length) return { erro: 'Número de WhatsApp não encontrado.' }
  if (exigirConectado && !(data ?? []).some(c => c.status === 'conectado')) {
    return { erro: ids.length > 1 ? 'Nenhum dos WhatsApps escolhidos está conectado. Conecte em Conexão WA.' : 'O WhatsApp escolhido não está conectado. Conecte em Conexão WA.' }
  }
  return { ids }
}

/** O número do disparo está conectado agora? Devolve a mensagem para a tela quando não está. */
async function numeroConectado(supabase: Supabase, contaId: string, conexaoId: string | null): Promise<string | null> {
  if (!conexaoId) return 'Este disparo está sem número de WhatsApp (o número foi removido). Crie o disparo de novo.'
  const { data, error } = await supabase
    .from('conexoes').select('nome, status').eq('id', conexaoId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error('[disparos] leitura da conexão falhou', { contaId, conexaoId, error })
    return 'Não foi possível ler a conexão do WhatsApp. Tente de novo.'
  }
  if (!data) return 'Número de WhatsApp não encontrado.'
  return data.status === 'conectado' ? null : `O WhatsApp "${data.nome}" não está conectado. Conecte em Conexão WA.`
}

/**
 * "Não enviar para quem já recebeu": marca como 'pulado', já na largada, todo contato da
 * campanha que está em contatos_disparados (o cron confere de novo antes de cada envio, para
 * quem receber de outro disparo no meio do caminho). Devolve quantos foram pulados.
 */
async function pularJaDisparados(supabase: Supabase, contaId: string, campanhaId: string): Promise<number | null> {
  const { data: dests, error } = await supabase
    .from('campanha_destinatarios')
    .select('celular')
    .eq('campanha_id', campanhaId)
    .eq('conta_id', contaId)
    .eq('status', 'pendente')
    .range(0, 9999)
  if (error) {
    console.error('[disparos] leitura dos contatos para pular falhou', { contaId, campanhaId, error })
    return null
  }

  const celulares = (dests ?? []).map(d => d.celular)
  let pulados = 0
  for (let i = 0; i < celulares.length; i += LOTE) {
    const lote = celulares.slice(i, i + LOTE)
    const { data: ja, error: jaErr } = await supabase
      .from('contatos_disparados').select('celular').eq('conta_id', contaId).in('celular', lote)
    if (jaErr) {
      console.error('[disparos] checagem de já disparados falhou', { contaId, campanhaId, jaErr })
      return null
    }
    const repetidos = (ja ?? []).map(j => j.celular)
    if (!repetidos.length) continue
    const { error: updErr } = await supabase
      .from('campanha_destinatarios')
      .update({ status: 'pulado', erro: 'Já recebeu um disparo antes' })
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
      .eq('status', 'pendente')
      .in('celular', repetidos)
    if (updErr) {
      console.error('[disparos] marcar pulados falhou', { contaId, campanhaId, updErr })
      return null
    }
    pulados += repetidos.length
  }

  const { error: totErr } = await supabase
    .from('campanhas_wa').update({ total_pulados: pulados }).eq('id', campanhaId).eq('conta_id', contaId)
  if (totErr) console.error('[disparos] gravar total de pulados falhou', { contaId, campanhaId, totErr })
  return pulados
}

// Só marca a campanha como 'enviando' — quem processa de verdade é o cron
// /api/cron/whatsapp-uazapi (a cada 1min), respeitando o ritmo anti-ban
// (intervalo 45-80s configurado + 15-20s de simulação de digitação por
// envio). Um clique não dispara mais um loop síncrono aqui: com esse ritmo,
// qualquer campanha um pouco maior estouraria o tempo de execução da Vercel
// e ficaria pela metade. A campanha continua sendo drenada mesmo se esta
// tela for fechada — o progresso aparece pelos totais em campanhas_wa.
export async function enviarCampanhaAction(campanhaId: string): Promise<{
  error: string | null
}> {
  try {
    const { supabase, contaId } = await getConta()

    const { data: campanha } = await supabase
      .from('campanhas_wa')
      .select('id, status, conexao_id, total_destinatarios, excluir_ja_enviados, passos, modelos_wa(corpo)')
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .maybeSingle()

    if (!campanha) return { error: 'Campanha não encontrada.' }
    if (!['rascunho', 'agendada'].includes(campanha.status)) {
      return { error: 'Campanha já foi enviada ou está em andamento.' }
    }

    const modelo = campanha.modelos_wa as { corpo: string | null } | null
    if (!campanha.passos && !modelo?.corpo) return { error: 'Escolha um modelo antes de enviar.' }

    if (!campanha.total_destinatarios) return { error: 'Nenhum destinatário cadastrado.' }

    const semConexao = await numeroConectado(supabase, contaId, campanha.conexao_id)
    if (semConexao) return { error: semConexao }

    if (campanha.excluir_ja_enviados && (await pularJaDisparados(supabase, contaId, campanhaId)) === null) {
      return { error: 'Não foi possível conferir quem já recebeu. Tente de novo.' }
    }

    await supabase
      .from('campanhas_wa')
      .update({ status: 'enviando', iniciado_em: new Date().toISOString() })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)

    revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

const MAX_ANTECEDENCIA_MS = 366 * 24 * 60 * 60_000

/**
 * Agenda um disparo normal (rascunho ou já agendado) para dia e hora de Brasília: fica 'agendada'
 * e o cron /api/cron/whatsapp-uazapi o coloca em 'enviando' quando a hora chegar
 * (iniciarDisparosAgendados). Mesmas conferências do "Enviar agora", menos a conexão: o WhatsApp
 * pode estar desconectado agora — na hora, sem conexão, o disparo espera reconectar.
 */
export async function agendarCampanhaAction(campanhaId: string, data: string, horaEnvio: string): Promise<Result & { agendadoPara?: string }> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Campanha inválida.' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !hora.safeParse(horaEnvio).success) return { error: 'Data ou horário inválido.' }
  const quando = instanteSP(data, horaEnvio)
  if (isNaN(quando.getTime())) return { error: 'Data ou horário inválido.' }
  if (quando.getTime() <= Date.now()) return { error: 'Escolha um horário que ainda não passou.' }
  if (quando.getTime() - Date.now() > MAX_ANTECEDENCIA_MS) return { error: 'Agende para no máximo um ano à frente.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data: campanha, error } = await supabase
      .from('campanhas_wa')
      .select('id, status, tipo, conexao_id, total_destinatarios, passos, modelos_wa(corpo)')
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .maybeSingle()
    if (error) {
      console.error('[disparos] leitura para agendar falhou', { contaId, campanhaId, error })
      return { error: 'Não foi possível ler o disparo. Tente de novo.' }
    }
    if (!campanha) return { error: 'Campanha não encontrada.' }
    if (campanha.tipo === 'progressivo') return { error: 'O disparo progressivo já envia nos horários da janela; não precisa agendar.' }
    if (!['rascunho', 'agendada'].includes(campanha.status)) return { error: 'Campanha já foi enviada ou está em andamento.' }
    const modelo = campanha.modelos_wa as { corpo: string | null } | null
    if (!campanha.passos && !modelo?.corpo) return { error: 'Escolha um modelo antes de agendar.' }
    if (!campanha.total_destinatarios) return { error: 'Nenhum destinatário cadastrado.' }
    if (!campanha.conexao_id) return { error: 'Este disparo está sem número de WhatsApp. Escolha o número no primeiro passo.' }

    const { data: ok, error: updErr } = await supabase
      .from('campanhas_wa')
      .update({ status: 'agendada', agendado_para: quando.toISOString() })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .in('status', ['rascunho', 'agendada'])
      .select('id')
      .maybeSingle()
    if (updErr) {
      console.error('[disparos] agendar falhou', { contaId, campanhaId, updErr })
      return { error: 'Não foi possível agendar. Tente de novo.' }
    }
    if (!ok) return { error: 'Campanha já foi enviada ou está em andamento.' }

    revalidatePath('/disparos')
    return { error: null, agendadoPara: quando.toISOString() }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

// ── Disparo progressivo ───────────────────────────────────────────────────────

const hora = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário inválido.')


const schemaProgressivo = z.object({
  nome:        z.string().trim().min(1, 'Informe o nome do disparo.').max(80),
  modeloId:    z.string(),
  /** Por quais WhatsApps da conta o disparo sai; a cota do dia vale para cada um. */
  conexaoIds:  z.array(z.string()).max(20, 'Escolha no máximo 20 números.'),
  fluxoId:     z.string().nullable().default(null),
  /** Ações depois do envio; sem a lista, valem as do modelo. */
  acoes:       schemaAcoes.optional(),
  lista:       z.string().max(400_000),
  janelaInicio: hora,
  janelaFim:    hora,
  inicio:      z.number().int().min(1, 'Comece com pelo menos 1 envio por dia.').max(200),
  maximo:      z.number().int().min(1).max(200, 'O máximo é 200 envios por dia.'),
  registrarEnviados: z.boolean(),
  excluirJaEnviados: z.boolean(),
})
  .refine(d => d.maximo >= d.inicio, { message: 'O máximo por dia precisa ser maior ou igual ao início.' })
  .refine(d => minutosDoDia(d.janelaFim) - minutosDoDia(d.janelaInicio) >= 30, { message: 'A janela de horário precisa ter pelo menos 30 minutos.' })

export type NovoProgressivo = z.input<typeof schemaProgressivo>

export async function criarProgressivoAction(input: NovoProgressivo): Promise<{ error: string | null; pulados?: number }> {
  try {
    const parsed = schemaProgressivo.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' }
    const d = parsed.data

    const { contatos } = interpretarLista(d.lista)
    if (!contatos.length) return { error: 'Cole pelo menos um número válido na lista.' }
    if (contatos.length > 10_000) return { error: 'A lista pode ter no máximo 10.000 números.' }

    const { supabase, contaId } = await getConta()
    const numeros = await numerosEscolhidos(supabase, contaId, d.conexaoIds)
    if ('erro' in numeros) return { error: numeros.erro }
    const seq = await sequenciaDoModelo(supabase, contaId, d.modeloId)
    if ('erro' in seq) return { error: seq.erro }
    const fluxo = await fluxoDaConta(supabase, contaId, d.fluxoId)
    if (typeof fluxo === 'object' && fluxo !== null) return { error: fluxo.erro }

    const { data: campanha, error: insErr } = await supabase
      .from('campanhas_wa')
      .insert({
        conta_id: contaId,
        conexao_id: numeros.ids[0],
        conexao_ids: numeros.ids,
        nome: d.nome,
        tipo: 'progressivo',
        status: 'rascunho',
        modelo_id: d.modeloId,
        passos: seq.passos,
        fluxo_id: fluxo,
        acoes: d.acoes ?? seq.acoes,

        janela_inicio: d.janelaInicio,
        janela_fim: d.janelaFim,
        prog_inicio: d.inicio,
        prog_maximo: d.maximo,
        registrar_enviados: d.registrarEnviados,
        excluir_ja_enviados: d.excluirJaEnviados,
        total_destinatarios: contatos.length,
      })
      .select('id')
      .single()
    if (insErr || !campanha) {
      console.error('[disparos] criar progressivo falhou', { contaId, insErr })
      return { error: 'Não foi possível criar o disparo. Tente de novo.' }
    }

    // Lista em lotes; qualquer falha desfaz a campanha inteira (os contatos caem junto, cascade).
    for (let i = 0; i < contatos.length; i += LOTE) {
      const lote = contatos.slice(i, i + LOTE).map((c, j) => ({
        campanha_id: campanha.id, conta_id: contaId, celular: c.celular, nome: c.nome, ordem: i + j, status: 'pendente' as const,
      }))
      const { error } = await supabase.from('campanha_destinatarios').insert(lote)
      if (error) {
        console.error('[disparos] gravar lista do progressivo falhou', { contaId, campanhaId: campanha.id, error })
        await supabase.from('campanhas_wa').delete().eq('id', campanha.id).eq('conta_id', contaId)
        return { error: 'Não foi possível salvar a lista. Nada foi enviado — tente de novo.' }
      }
    }

    let pulados = 0
    if (d.excluirJaEnviados) {
      const r = await pularJaDisparados(supabase, contaId, campanha.id)
      if (r === null) {
        await supabase.from('campanhas_wa').delete().eq('id', campanha.id).eq('conta_id', contaId)
        return { error: 'Não foi possível conferir quem já recebeu. Nada foi enviado — tente de novo.' }
      }
      pulados = r
    }

    const { error: iniErr } = await supabase
      .from('campanhas_wa')
      .update({ status: 'enviando', iniciado_em: new Date().toISOString() })
      .eq('id', campanha.id)
      .eq('conta_id', contaId)
    if (iniErr) {
      console.error('[disparos] iniciar progressivo falhou', { contaId, campanhaId: campanha.id, iniErr })
      return { error: 'O disparo foi salvo como rascunho, mas não iniciou. Tente de novo.' }
    }

    revalidatePath('/disparos')
    return { error: null, pulados }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

/**
 * Editar progressivo PAUSADO: nome, números, modelo, chatbot, ritmo, janela, opções e a lista de
 * quem ainda vai receber. O ciclo continua de onde estava (prog_dia). Quem fica na lista mantém o
 * horário já sorteado para hoje; contatos novos entram no fim da fila; quem estava agendado hoje
 * num número que saiu do disparo volta para o sorteio do próximo dia. Enviados, falhas e pulados
 * ficam no histórico (número já processado não entra de novo — para isso, "Reiniciar").
 */
export async function editarProgressivoAction(input: NovoProgressivo & { campanhaId: string; retomar: boolean }): Promise<{ error: string | null }> {
  try {
    if (!z.string().uuid().safeParse(input.campanhaId).success) return { error: 'Disparo não encontrado.' }
    const parsed = schemaProgressivo.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' }
    const d = parsed.data
    const campanhaId = input.campanhaId

    const { contatos } = interpretarLista(d.lista)
    if (!contatos.length) return { error: 'A lista precisa ter pelo menos um número válido de quem ainda vai receber.' }

    const { supabase, contaId } = await getConta()
    const { data: campanha, error: campErr } = await supabase
      .from('campanhas_wa').select('id, status, tipo').eq('id', campanhaId).eq('conta_id', contaId).maybeSingle()
    if (campErr) {
      console.error('[disparos] leitura do progressivo para editar falhou', { contaId, campanhaId, campErr })
      return { error: 'Não foi possível ler o disparo. Tente de novo.' }
    }
    if (!campanha) return { error: 'Disparo não encontrado.' }
    if (campanha.tipo !== 'progressivo' || campanha.status !== 'pausada') return { error: MSG_NAO_EDITAVEL }

    // Salvar pausado aceita número desconectado; retomar precisa de pelo menos um conectado.
    const numeros = await numerosEscolhidos(supabase, contaId, d.conexaoIds, input.retomar)
    if ('erro' in numeros) return { error: numeros.erro }
    const seq = await sequenciaDoModelo(supabase, contaId, d.modeloId)
    if ('erro' in seq) return { error: seq.erro }
    const fluxo = await fluxoDaConta(supabase, contaId, d.fluxoId)
    if (typeof fluxo === 'object' && fluxo !== null) return { error: fluxo.erro }

    const { data: linhas, error: listaErr } = await supabase
      .from('campanha_destinatarios')
      .select('id, celular, nome, ordem, status, conexao_id, agendado_para')
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
      .range(0, 9999)
    if (listaErr) {
      console.error('[disparos] leitura da lista do progressivo falhou', { contaId, campanhaId, listaErr })
      return { error: 'Não foi possível ler a lista do disparo. Tente de novo.' }
    }
    const processados = (linhas ?? []).filter(l => l.status !== 'pendente')
    const pendentes   = new Map((linhas ?? []).filter(l => l.status === 'pendente').map(l => [l.celular, l]))
    const jaProcessado = new Set(processados.map(l => l.celular))
    const novaLista = contatos.filter(c => !jaProcessado.has(c.celular))
    if (!novaLista.length) return { error: 'Todos os números da lista já foram processados neste disparo. Para mandar de novo, use Reiniciar.' }
    if (novaLista.length + processados.length > 10_000) return { error: 'O disparo pode ter no máximo 10.000 números.' }
    const naNovaLista = new Set(novaLista.map(c => c.celular))

    const falhou = (etapa: string, error: unknown) => {
      console.error(`[disparos] editar progressivo: ${etapa} falhou`, { contaId, campanhaId, error })
      return { error: 'Não foi possível salvar todas as alterações. O disparo continua pausado — tente de novo.' }
    }

    // 1. Sai da lista quem foi tirado.
    const tirar = [...pendentes.values()].filter(l => !naNovaLista.has(l.celular)).map(l => l.id)
    for (let i = 0; i < tirar.length; i += LOTE) {
      const { error } = await supabase.from('campanha_destinatarios').delete()
        .eq('campanha_id', campanhaId).eq('conta_id', contaId).eq('status', 'pendente').in('id', tirar.slice(i, i + LOTE))
      if (error) return falhou('tirar contatos', error)
    }

    // 2. Quem fica com nome trocado.
    for (const c of novaLista) {
      const atual = pendentes.get(c.celular)
      if (!atual || (atual.nome ?? null) === (c.nome ?? null)) continue
      const { error } = await supabase.from('campanha_destinatarios').update({ nome: c.nome })
        .eq('id', atual.id).eq('conta_id', contaId).eq('status', 'pendente')
      if (error) return falhou('trocar nome', error)
    }

    // 3. Novos entram no fim da fila.
    const maxOrdem = (linhas ?? []).reduce((m, l) => Math.max(m, l.ordem ?? -1), -1)
    const novos = novaLista.filter(c => !pendentes.has(c.celular)).map((c, i) => ({
      campanha_id: campanhaId, conta_id: contaId, celular: c.celular, nome: c.nome, ordem: maxOrdem + 1 + i, status: 'pendente' as const,
    }))
    for (let i = 0; i < novos.length; i += LOTE) {
      const { error } = await supabase.from('campanha_destinatarios').insert(novos.slice(i, i + LOTE))
      if (error) return falhou('incluir contatos', error)
    }

    // 4. Agendados num número que saiu do disparo: voltam para o sorteio do próximo dia.
    const ficaram = new Set(numeros.ids)
    const orfaos = [...pendentes.values()]
      .filter(l => naNovaLista.has(l.celular) && l.agendado_para && l.conexao_id && !ficaram.has(l.conexao_id))
      .map(l => l.id)
    for (let i = 0; i < orfaos.length; i += LOTE) {
      const { error } = await supabase.from('campanha_destinatarios').update({ agendado_para: null, conexao_id: null })
        .eq('campanha_id', campanhaId).eq('conta_id', contaId).eq('status', 'pendente').in('id', orfaos.slice(i, i + LOTE))
      if (error) return falhou('liberar horários', error)
    }

    const { error: updErr } = await supabase
      .from('campanhas_wa')
      .update({
        nome: d.nome, conexao_id: numeros.ids[0], conexao_ids: numeros.ids, modelo_id: d.modeloId, passos: seq.passos,
        fluxo_id: fluxo, acoes: d.acoes ?? seq.acoes, janela_inicio: d.janelaInicio, janela_fim: d.janelaFim,
        prog_inicio: d.inicio, prog_maximo: d.maximo, registrar_enviados: d.registrarEnviados, excluir_ja_enviados: d.excluirJaEnviados,
        total_destinatarios: novaLista.length + processados.length,
        ...(input.retomar ? { status: 'enviando' } : {}),
      })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .eq('status', 'pausada')
    if (updErr) return falhou('salvar disparo', updErr)

    revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

// ── Pausar / retomar / cancelar ───────────────────────────────────────────────

type StatusCampanha = 'rascunho' | 'agendada' | 'enviando' | 'pausada' | 'cancelada'

async function mudarStatus(campanhaId: string, de: StatusCampanha[], para: 'pausada' | 'enviando' | 'cancelada'): Promise<Result> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Campanha inválida.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data, error } = await supabase
      .from('campanhas_wa')
      .update({ status: para })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .in('status', de)
      .select('id')
      .maybeSingle()

    if (error) {
      console.error('[disparos] mudar status falhou', { contaId, campanhaId, para, error })
      return { error: 'Não foi possível atualizar o disparo. Tente de novo.' }
    }
    if (!data) return { error: 'Este disparo não pode mais ser alterado.' }

    revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

export async function pausarCampanhaAction(campanhaId: string): Promise<Result> {
  return mudarStatus(campanhaId, ['enviando'], 'pausada')
}

export async function retomarCampanhaAction(campanhaId: string): Promise<Result> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Campanha inválida.' }
  try {
    const { supabase, contaId } = await getConta()
    const semConexao = await conexaoParaRetomar(supabase, contaId, campanhaId)
    if (semConexao) return { error: semConexao }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
  return mudarStatus(campanhaId, ['pausada'], 'enviando')
}

/** Antes de voltar a enviar: o(s) número(s) do disparo precisam estar conectados. null = pode seguir. */
async function conexaoParaRetomar(supabase: Supabase, contaId: string, campanhaId: string): Promise<string | null> {
  const { data: c, error } = await supabase
    .from('campanhas_wa').select('tipo, conexao_id, conexao_ids').eq('id', campanhaId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error('[disparos] leitura do disparo para retomar falhou', { contaId, campanhaId, error })
    return 'Não foi possível ler o disparo. Tente de novo.'
  }
  if (!c) return 'Campanha não encontrada.'
  if (c.tipo === 'progressivo') {
    const r = await numerosEscolhidos(supabase, contaId, c.conexao_ids?.length ? c.conexao_ids : c.conexao_id ? [c.conexao_id] : [])
    return 'erro' in r ? r.erro : null
  }
  return numeroConectado(supabase, contaId, c.conexao_id)
}

/**
 * Reiniciar: TODOS os contatos voltam para a fila e recebem de novo do começo, inclusive quem já
 * recebeu (por isso "Não enviar para quem já recebeu" é desligado neste disparo). Pausado,
 * concluído ou cancelado; em andamento precisa pausar antes. Começa a enviar na hora.
 */
export async function reiniciarCampanhaAction(campanhaId: string): Promise<Result> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Campanha inválida.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data: c, error } = await supabase
      .from('campanhas_wa').select('id, status, total_destinatarios').eq('id', campanhaId).eq('conta_id', contaId).maybeSingle()
    if (error) {
      console.error('[disparos] leitura do disparo para reiniciar falhou', { contaId, campanhaId, error })
      return { error: 'Não foi possível ler o disparo. Tente de novo.' }
    }
    if (!c) return { error: 'Campanha não encontrada.' }
    if (!(STATUS_REINICIAVEIS as readonly string[]).includes(c.status)) return { error: 'Pause o disparo antes de reiniciar.' }
    if (!c.total_destinatarios) return { error: 'Este disparo não tem contatos.' }
    const semConexao = await conexaoParaRetomar(supabase, contaId, campanhaId)
    if (semConexao) return { error: semConexao }

    // Trava o disparo em "pausada" enquanto a lista volta para a fila (nada é enviado no meio).
    const { data: travou, error: travErr } = await supabase
      .from('campanhas_wa').update({ status: 'pausada' })
      .eq('id', campanhaId).eq('conta_id', contaId).in('status', STATUS_REINICIAVEIS).select('id').maybeSingle()
    if (travErr || !travou) {
      if (travErr) console.error('[disparos] travar para reiniciar falhou', { contaId, campanhaId, travErr })
      return { error: 'Não foi possível reiniciar o disparo. Tente de novo.' }
    }

    const { error: listaErr } = await supabase
      .from('campanha_destinatarios')
      .update({ status: 'pendente', enviado_em: null, erro: null, aviso: null, agendado_para: null, conexao_id: null })
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
    if (listaErr) {
      console.error('[disparos] voltar lista para a fila falhou', { contaId, campanhaId, listaErr })
      return { error: 'Não foi possível reiniciar a lista. O disparo ficou pausado — tente de novo.' }
    }

    const { error: iniErr } = await supabase
      .from('campanhas_wa')
      .update({
        status: 'enviando', iniciado_em: new Date().toISOString(), concluido_em: null,
        total_enviados: 0, total_falhas: 0, total_pulados: 0, excluir_ja_enviados: false,
        prog_dia: 0, prog_planejado_em: null,
      })
      .eq('id', campanhaId)
      .eq('conta_id', contaId)
      .eq('status', 'pausada')
    if (iniErr) {
      console.error('[disparos] iniciar reinício falhou', { contaId, campanhaId, iniErr })
      return { error: 'A lista voltou para a fila, mas o envio não começou. Clique em Retomar.' }
    }

    revalidatePath('/disparos')
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

const STATUS_REINICIAVEIS = ['pausada', 'concluida', 'cancelada'] as const

export async function cancelarCampanhaAction(campanhaId: string): Promise<Result> {
  return mudarStatus(campanhaId, ['rascunho', 'agendada', 'enviando', 'pausada'], 'cancelada')
}

// ── Etiquetas, grupos e mídia (uazapi / storage) ──────────────────────────────

/** Lista "Depois de enviar" do formulário (campo escondido "acoes", em JSON). Sem o campo, null. */
function lerAcoesDoForm(formData: FormData): { acoes: Acao[] | null } | { erro: string } {
  const bruto = formData.get('acoes')
  if (typeof bruto !== 'string' || !bruto) return { acoes: null }
  let json: unknown
  try { json = JSON.parse(bruto) } catch { return { erro: 'Ações depois do envio inválidas.' } }
  const r = schemaAcoes.safeParse(json)
  return r.success ? { acoes: r.data } : { erro: r.error.issues[0]?.message ?? 'Ações depois do envio inválidas.' }
}

/**
 * Token e número de UM WhatsApp da conta — lidos com service role DEPOIS de getConta().
 * `conexaoId` null = o número principal (ex.: etiquetas no editor de modelos, que não tem número).
 */
async function instanciaDaConta(conexaoId: string | null): Promise<{ contaId: string; token: string; numero: string | null } | { erro: string }> {
  const { contaId } = await getConta()
  const cx = await conexaoParaEnvio(createAdminClient(), contaId, conexaoId)
  if ('erro' in cx) return cx
  return { contaId, token: cx.token, numero: cx.numero }
}

const idOpcional = z.string().uuid().nullable()

function mensagemUazapi(err: unknown, padrao: string): string {
  if (err instanceof UazapiRateLimitError) return 'O WhatsApp está limitando as consultas agora. Aguarde um minuto e tente de novo.'
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'O WhatsApp demorou demais para responder. Tente de novo.'
  return padrao
}

/** Etiquetas do WhatsApp Business de um número (cada número tem as suas). null = o principal. */
export async function listarEtiquetasAction(conexaoId: string | null = null): Promise<{ error: string | null; etiquetas?: UazapiEtiqueta[] }> {
  if (!idOpcional.safeParse(conexaoId).success) return { error: 'Número de WhatsApp inválido.' }
  try {
    const inst = await instanciaDaConta(conexaoId)
    if ('erro' in inst) return { error: inst.erro }
    const etiquetas = await listLabels(inst.token)
    return { error: null, etiquetas: etiquetas.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')) }
  } catch (e) {
    console.error('[disparos] listar etiquetas falhou', e)
    return { error: mensagemUazapi(e, 'Não foi possível buscar as etiquetas. Elas só existem no WhatsApp Business.') }
  }
}

/** Grupos e comunidades em que o número escolhido está. */
export async function listarGruposAction(conexaoId: string): Promise<{ error: string | null; grupos?: ResumoGrupo[] }> {
  if (!z.string().uuid().safeParse(conexaoId).success) return { error: 'Escolha de qual WhatsApp extrair.' }
  try {
    const inst = await instanciaDaConta(conexaoId)
    if ('erro' in inst) return { error: inst.erro }
    return { error: null, grupos: resumirGrupos(await listGroups(inst.token)) }
  } catch (e) {
    console.error('[disparos] listar grupos falhou', e)
    return { error: mensagemUazapi(e, 'Não foi possível buscar os grupos. Tente de novo.') }
  }
}

export async function importarGrupoAction(input: { conexaoId: string; jid: string; preferencia: PreferenciaNome }): Promise<{
  error: string | null; linhas?: string; total?: number; semTelefone?: number; semNome?: number; agendaIndisponivel?: boolean
}> {
  const parsed = z.object({
    conexaoId: z.string().uuid(), jid: z.string().endsWith('@g.us').max(100), preferencia: z.enum(['whatsapp', 'agenda']),
  }).safeParse(input)
  if (!parsed.success) return { error: 'Grupo inválido.' }
  try {
    const inst = await instanciaDaConta(parsed.data.conexaoId)
    if ('erro' in inst) return { error: inst.erro }

    const grupos = await listGroups(inst.token)
    if (!grupos.some(g => g.JID === parsed.data.jid)) return { error: 'Grupo não encontrado neste WhatsApp.' }

    // Agenda é melhor esforço: sem ela, os nomes vêm só do WhatsApp.
    let agenda = new Map<string, string>()
    let agendaIndisponivel = false
    try { agenda = await listSavedContacts(inst.token) } catch (e) {
      agendaIndisponivel = true
      console.error('[disparos] leitura da agenda falhou (segue sem)', { contaId: inst.contaId, e })
    }

    const { contatos, semTelefone } = extrairContatos(grupos, parsed.data.jid, agenda, parsed.data.preferencia, inst.numero)
    if (!contatos.length) return { error: 'Nenhum membro com número visível neste grupo.' }
    return {
      error: null, linhas: paraLinhas(contatos), total: contatos.length, semTelefone,
      semNome: contatos.filter(c => !c.nome).length, agendaIndisponivel,
    }
  } catch (e) {
    console.error('[disparos] importar grupo falhou', e)
    return { error: mensagemUazapi(e, 'Não foi possível ler o grupo. Tente de novo.') }
  }
}

/**
 * Autoriza o envio de UM arquivo direto do navegador para o bucket privado: o servidor escolhe
 * o caminho (sempre dentro de contas/{conta_id}/) e devolve uma URL de upload assinada.
 */
export async function prepararUploadMidiaAction(input: { tipo: TipoMidia; mime: string; tamanho: number; nome: string }): Promise<{
  error: string | null; caminho?: string; token?: string
}> {
  const parsed = z.object({
    tipo: z.enum(['imagem', 'video', 'audio', 'documento']),
    mime: z.string().max(100),
    tamanho: z.number().int().positive(),
    nome: z.string().max(200),
  }).safeParse(input)
  if (!parsed.success) return { error: 'Arquivo inválido.' }
  const { tipo, mime, tamanho, nome } = parsed.data

  const permitidos: readonly string[] = TIPOS_MIDIA[tipo].mimes
  if (!permitidos.includes(mime)) return { error: `Formato não aceito para ${TIPOS_MIDIA[tipo].rotulo.toLowerCase()}.` }
  if (tamanho > TAMANHO_MAX_MIDIA) return { error: 'O arquivo passa de 16 MB, o limite do WhatsApp.' }

  try {
    const { contaId } = await getConta()
    const extensao = (nome.split('.').pop() ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin'
    const caminho = `${pastaDaConta(contaId)}${randomUUID()}.${extensao}`
    const { data, error } = await createAdminClient().storage.from(BUCKET_MIDIA).createSignedUploadUrl(caminho)
    if (error || !data?.token) {
      console.error('[disparos] url de upload falhou', { contaId, error })
      return { error: 'Não foi possível preparar o envio do arquivo. Tente de novo.' }
    }
    return { error: null, caminho, token: data.token }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}
// ── Relatório do disparo ──────────────────────────────────────────────────────

/** Contato por contato do disparo (até 10.000), na ordem da lista. Disparo de outra conta: "não encontrado". */
export async function relatorioCampanhaAction(campanhaId: string): Promise<{ error: string | null; linhas?: LinhaRelatorio[] }> {
  if (!z.string().uuid().safeParse(campanhaId).success) return { error: 'Disparo inválido.' }
  try {
    const { supabase, contaId } = await getConta()
    const { data: campanha, error: campErr } = await supabase
      .from('campanhas_wa').select('id').eq('id', campanhaId).eq('conta_id', contaId).maybeSingle()
    if (campErr) {
      console.error('[disparos] leitura do disparo para relatório falhou', { contaId, campanhaId, campErr })
      return { error: 'Não foi possível montar o relatório. Tente de novo.' }
    }
    if (!campanha) return { error: 'Disparo não encontrado.' }

    const { data, error } = await supabase
      .from('campanha_destinatarios')
      .select('nome, celular, status, enviado_em, erro, aviso, ordem')
      .eq('campanha_id', campanhaId)
      .eq('conta_id', contaId)
      .order('ordem', { ascending: true })
      .range(0, 9999)
    if (error) {
      console.error('[disparos] leitura do relatório falhou', { contaId, campanhaId, error })
      return { error: 'Não foi possível montar o relatório. Tente de novo.' }
    }
    return {
      error: null,
      linhas: (data ?? []).map(d => ({ nome: d.nome, celular: d.celular, status: d.status, enviado_em: d.enviado_em, erro: d.erro, aviso: d.aviso })),
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}