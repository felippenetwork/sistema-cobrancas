'use server'

// Ações de conexão WhatsApp — fala DIRETO com a uazapi a partir da Vercel (sem worker: antes o
// frontend gravava um "comando" para um worker na Vortexus que não roda mais).
//
// Vários números por conta (migration 0046): cada ação recebe o id do número (conexoes.id), vindo
// do navegador — por isso toda leitura/escrita filtra também por conta_id (de outra conta =
// "não encontrado"). Escrita sempre com service role; o navegador só lê a tabela.

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getConta } from '@/lib/conta'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  createInstance,
  deleteInstance,
  deleteInstanceByName,
  connectInstance,
  getAllInstances,
  setWebhook,
  UazapiRateLimitError,
  type InstanceInfo,
} from '@/lib/uazapi'
import { urlDoWebhook } from '@/lib/chatbot/url'
import { nomeInstanciaNova } from '@/lib/whatsapp/conexoes'
import type { Database } from '@/types/database'

type AdminClient = ReturnType<typeof createAdminClient>
type Result = { error: string | null; id?: string }

const uuid = z.string().uuid()
const schemaNome = z.string().trim().min(1, 'Dê um nome para o número.').max(40, 'Nome muito longo (máximo 40 caracteres).')

const log = '[conexao]'

type Linha = { id: string; instancia_nome: string; uazapi_instance_token: string | null; webhook_segredo: string | null; principal: boolean; nome: string }

/** O número desta conta. null = não existe ou é de outra conta. */
async function lerNumero(admin: AdminClient, contaId: string, conexaoId: string): Promise<Linha | null> {
  if (!uuid.safeParse(conexaoId).success) return null
  const { data, error } = await admin
    .from('conexoes')
    .select('id, instancia_nome, uazapi_instance_token, webhook_segredo, principal, nome')
    .eq('id', conexaoId).eq('conta_id', contaId).maybeSingle()
  if (error) {
    console.error(`${log} leitura do número falhou`, { contaId, conexaoId, error })
    throw new Error('Não foi possível ler o número. Tente de novo.')
  }
  return data
}

async function gravar(admin: AdminClient, contaId: string, conexaoId: string, patch: Database['public']['Tables']['conexoes']['Update'], etapa: string) {
  const { error } = await admin.from('conexoes').update(patch).eq('id', conexaoId).eq('conta_id', contaId)
  if (error) console.error(`${log} gravar ${etapa} falhou`, { contaId, conexaoId, error })
}

// Grava o resultado de uma checagem/conexão no banco. Nunca apaga um QR válido já salvo só
// porque esta chamada específica não trouxe nada novo (ex: ainda gerando).
async function aplicarInfo(admin: AdminClient, contaId: string, conexaoId: string, info: InstanceInfo, tokenParaGravar?: string) {
  if (info.rateLimited) {
    await gravar(admin, contaId, conexaoId, { rate_limitado: true }, 'rate_limitado')
    return
  }
  if (info.status === 'connected') {
    await gravar(admin, contaId, conexaoId, {
      status: 'conectado', qr_code: null, numero_conectado: info.phone, device_name: info.nome ?? null,
      rate_limitado: false, ultima_conexao: new Date().toISOString(),
      ...(tokenParaGravar ? { uazapi_instance_token: tokenParaGravar } : {}),
    }, 'conectado')
    return
  }
  if (info.status === 'qr_ready' && info.qr) {
    await gravar(admin, contaId, conexaoId, { status: 'conectando', qr_code: info.qr, rate_limitado: false }, 'qr')
  }
  // 'connecting' sem QR, ou 'disconnected' de uma checagem pontual — não decide sozinho que caiu;
  // quem decide "desconectado" é desconectarAction ou o cron de sincronização.
}

function mensagemDeErro(e: unknown, padrao: string): string {
  return e instanceof Error && e.message ? e.message : padrao
}

// ── Números ───────────────────────────────────────────────────────────────────

/** Cria um número novo (sem conectar ainda). O primeiro da conta vira o principal. */
export async function adicionarNumeroAction(nome: string): Promise<Result> {
  const n = schemaNome.safeParse(nome)
  if (!n.success) return { error: n.error.issues[0]?.message ?? 'Nome inválido.' }
  try {
    const { contaId } = await getConta()
    const admin = createAdminClient()

    const { count, error: contErr } = await admin
      .from('conexoes').select('id', { count: 'exact', head: true }).eq('conta_id', contaId).eq('principal', true)
    if (contErr) {
      console.error(`${log} conferir principal falhou`, { contaId, contErr })
      return { error: 'Não foi possível adicionar o número. Tente de novo.' }
    }

    const id = randomUUID()
    const { error } = await admin.from('conexoes').insert({
      id, conta_id: contaId, nome: n.data, principal: (count ?? 0) === 0,
      instancia_nome: nomeInstanciaNova(id), status: 'desconectado',
    })
    if (error) {
      // Trigger conexoes_respeita_limite (migration 0046).
      if (error.message?.includes('limite_whatsapps')) {
        return { error: 'Você já usa todos os números do seu plano. Fale com o suporte para liberar mais.' }
      }
      console.error(`${log} adicionar número falhou`, { contaId, error })
      return { error: 'Não foi possível adicionar o número. Tente de novo.' }
    }
    revalidatePath('/conexao')
    return { error: null, id }
  } catch (e) {
    return { error: mensagemDeErro(e, 'Erro desconhecido.') }
  }
}

export async function renomearNumeroAction(conexaoId: string, nome: string): Promise<Result> {
  const n = schemaNome.safeParse(nome)
  if (!n.success) return { error: n.error.issues[0]?.message ?? 'Nome inválido.' }
  if (!uuid.safeParse(conexaoId).success) return { error: 'Número inválido.' }
  try {
    const { contaId } = await getConta()
    const { data, error } = await createAdminClient()
      .from('conexoes').update({ nome: n.data }).eq('id', conexaoId).eq('conta_id', contaId).select('id').maybeSingle()
    if (error) {
      console.error(`${log} renomear falhou`, { contaId, conexaoId, error })
      return { error: 'Não foi possível renomear. Tente de novo.' }
    }
    if (!data) return { error: 'Número não encontrado.' }
    revalidatePath('/conexao')
    return { error: null }
  } catch (e) {
    return { error: mensagemDeErro(e, 'Erro desconhecido.') }
  }
}

/** Passa a ser o número das cobranças (lembretes, "Cobrar agora", confirmação de pagamento). */
export async function tornarPrincipalAction(conexaoId: string): Promise<Result> {
  try {
    const { contaId } = await getConta()
    const admin = createAdminClient()
    const alvo = await lerNumero(admin, contaId, conexaoId)
    if (!alvo) return { error: 'Número não encontrado.' }
    if (alvo.principal) return { error: null }

    const { data: antigo, error: lerErr } = await admin
      .from('conexoes').select('id').eq('conta_id', contaId).eq('principal', true).maybeSingle()
    if (lerErr) {
      console.error(`${log} leitura do principal falhou`, { contaId, lerErr })
      return { error: 'Não foi possível trocar o principal. Tente de novo.' }
    }
    // Índice único "um principal por conta": tira do antigo antes de pôr no novo.
    if (antigo) {
      const { error } = await admin.from('conexoes').update({ principal: false }).eq('id', antigo.id).eq('conta_id', contaId)
      if (error) {
        console.error(`${log} tirar principal falhou`, { contaId, error })
        return { error: 'Não foi possível trocar o principal. Tente de novo.' }
      }
    }
    const { error } = await admin.from('conexoes').update({ principal: true }).eq('id', conexaoId).eq('conta_id', contaId)
    if (error) {
      console.error(`${log} pôr principal falhou — devolvendo ao antigo`, { contaId, conexaoId, error })
      if (antigo) await gravar(admin, contaId, antigo.id, { principal: true }, 'devolver_principal')
      return { error: 'Não foi possível trocar o principal. Tente de novo.' }
    }
    revalidatePath('/conexao')
    revalidatePath('/dashboard')
    return { error: null }
  } catch (e) {
    return { error: mensagemDeErro(e, 'Erro desconhecido.') }
  }
}

/**
 * Remove o número da conta: apaga a instância na uazapi e a linha. Não deixa remover número com
 * disparo em andamento ou envio agendado pendente (sairiam por número nenhum). Automações presas
 * a ele são desligadas. Removendo o principal, o número mais antigo que sobrar vira o principal.
 */
export async function removerNumeroAction(conexaoId: string): Promise<Result> {
  try {
    const { contaId } = await getConta()
    const admin = createAdminClient()
    const alvo = await lerNumero(admin, contaId, conexaoId)
    if (!alvo) return { error: 'Número não encontrado.' }

    const [camps, agds] = await Promise.all([
      // Número único do disparo OU um dos números do progressivo (conexao_ids, migration 0047).
      // conexaoId já foi validado como uuid por lerNumero.
      admin.from('campanhas_wa').select('id', { count: 'exact', head: true })
        .eq('conta_id', contaId).or(`conexao_id.eq.${conexaoId},conexao_ids.cs.{${conexaoId}}`)
        .in('status', ['rascunho', 'agendada', 'enviando', 'pausada']),
      admin.from('envios_agendados').select('id', { count: 'exact', head: true })
        .eq('conta_id', contaId).eq('conexao_id', conexaoId).eq('status', 'pendente'),
    ])
    if (camps.error || agds.error) {
      console.error(`${log} conferir uso do número falhou`, { contaId, conexaoId, erro: camps.error ?? agds.error })
      return { error: 'Não foi possível remover. Tente de novo.' }
    }
    if ((camps.count ?? 0) > 0) return { error: `"${alvo.nome}" tem disparo em andamento. Cancele ou espere terminar antes de remover.` }
    if ((agds.count ?? 0) > 0) return { error: `"${alvo.nome}" tem envio agendado pendente. Cancele em Agendamentos antes de remover.` }

    const { error: fluxErr } = await admin.from('bot_fluxos')
      .update({ ativo: false, atualizado_em: new Date().toISOString() })
      .eq('conta_id', contaId).eq('conexao_id', conexaoId)
    if (fluxErr) {
      console.error(`${log} desligar automações do número falhou`, { contaId, conexaoId, fluxErr })
      return { error: 'Não foi possível remover. Tente de novo.' }
    }

    if (alvo.uazapi_instance_token) await deleteInstance(alvo.uazapi_instance_token)
    else await deleteInstanceByName(alvo.instancia_nome)

    const { error } = await admin.from('conexoes').delete().eq('id', conexaoId).eq('conta_id', contaId)
    if (error) {
      console.error(`${log} remover número falhou`, { contaId, conexaoId, error })
      return { error: 'Não foi possível remover. Tente de novo.' }
    }

    if (alvo.principal) {
      const { data: proximo } = await admin
        .from('conexoes').select('id').eq('conta_id', contaId).order('created_at', { ascending: true }).limit(1).maybeSingle()
      if (proximo) await gravar(admin, contaId, proximo.id, { principal: true }, 'novo_principal')
    }
    revalidatePath('/conexao')
    revalidatePath('/dashboard')
    return { error: null }
  } catch (e) {
    return { error: mensagemDeErro(e, 'Erro desconhecido.') }
  }
}

// ── Conexão de um número ──────────────────────────────────────────────────────

/** Conecta do zero: apaga a instância antiga do número (se houver), cria nova, gera QR. */
export async function conectarAction(conexaoId: string): Promise<void> {
  const { contaId } = await getConta()
  const admin = createAdminClient()
  const cx = await lerNumero(admin, contaId, conexaoId)
  if (!cx) throw new Error('Número não encontrado.')

  await gravar(admin, contaId, conexaoId, { status: 'conectando', qr_code: null, comando: null }, 'conectando')

  // Ciclo limpo: apaga a instância antiga antes de criar outra — evita acumular instâncias mortas.
  await deleteInstanceByName(cx.instancia_nome)

  let token: string
  try {
    token = (await createInstance(cx.instancia_nome)).token
  } catch (err) {
    await gravar(admin, contaId, conexaoId, { status: 'desconectado' }, 'falha_criar')
    throw new Error(
      err instanceof UazapiRateLimitError
        ? 'A uazapi está limitando as conexões agora. Aguarde um instante e tente de novo.'
        : 'Não foi possível criar a instância no uazapi. Tente novamente em instantes.',
    )
  }

  await gravar(admin, contaId, conexaoId, { status: 'conectando', qr_code: null, uazapi_instance_token: token, rate_limitado: false }, 'token')

  // Robô já ligado neste número (/chatbot): a instância nova precisa apontar o webhook de novo.
  // Melhor esforço — se falhar, o botão "Ligar recebimento" em /chatbot refaz.
  const webhookUrl = cx.webhook_segredo ? urlDoWebhook(contaId, conexaoId, cx.webhook_segredo) : null
  if (webhookUrl) {
    await setWebhook(token, webhookUrl).catch(err => console.error(`${log} registrar webhook do robô falhou`, { contaId, conexaoId, err }))
  }

  await aplicarInfo(admin, contaId, conexaoId, await connectInstance(token))
  revalidatePath('/conexao')
}

/** Desconecta: apaga a instância no uazapi e limpa o estado do número (a linha continua). */
export async function desconectarAction(conexaoId: string): Promise<void> {
  const { contaId } = await getConta()
  const admin = createAdminClient()
  const cx = await lerNumero(admin, contaId, conexaoId)
  if (!cx) throw new Error('Número não encontrado.')

  if (cx.uazapi_instance_token) await deleteInstance(cx.uazapi_instance_token)
  else await deleteInstanceByName(cx.instancia_nome)

  await gravar(admin, contaId, conexaoId, {
    status: 'desconectado', qr_code: null, comando: null, numero_conectado: null, device_name: null,
    rate_limitado: false, uazapi_instance_token: null, desconectado_em: new Date().toISOString(),
  }, 'desconectado')
  revalidatePath('/conexao')
}

/**
 * Reconsulta o status sem apagar a instância — botão "Atualizar" e polling da tela enquanto está
 * "conectando". NUNCA apaga a instância aqui: um 429 ou resposta ambígua da uazapi não pode
 * derrubar uma sessão conectada no celular.
 */
export async function reiniciarAction(conexaoId: string): Promise<void> {
  const { contaId } = await getConta()
  const admin = createAdminClient()
  const cx = await lerNumero(admin, contaId, conexaoId)
  if (!cx) throw new Error('Número não encontrado.')

  let token = cx.uazapi_instance_token
  if (!token) {
    try {
      const inst = (await getAllInstances()).find(i => i.name === cx.instancia_nome)
      if (inst?.token) token = inst.token
    } catch (err) {
      if (!(err instanceof UazapiRateLimitError)) throw err
    }
  }

  if (!token) {
    // Nunca existiu instância para este número — equivalente a conectar do zero.
    await conectarAction(conexaoId)
    return
  }

  await aplicarInfo(admin, contaId, conexaoId, await connectInstance(token), token)
  revalidatePath('/conexao')
}

/** Chamada pelo polling da tela enquanto o número está "conectando". */
export async function verificarStatusAction(conexaoId: string): Promise<void> {
  await reiniciarAction(conexaoId)
}
