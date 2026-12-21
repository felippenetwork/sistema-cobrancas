'use server'

import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { validarCPF, normalizarCPF } from '@/lib/validations/cpf'
import { normalizarCelular } from '@/lib/validations/celular'
import { painelHabilitadoPara } from '@/lib/painel-iptv/config'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'

export type ActionState = {
  error: string | null
  success?: boolean
  clienteId?: string
  clienteNome?: string
}

// ── Helper: retorna a conta do usuário logado ────────────────────────────────
async function getConta() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error('Não autenticado.')

  const { data: conta } = await supabase
    .from('contas')
    .select('id, limite_clientes')
    .eq('owner_user_id', user.id)
    .single()
  if (!conta) throw new Error('Conta não encontrada.')

  return { supabase, contaId: conta.id as string, limite: conta.limite_clientes as number }
}

// ── Validações comuns ────────────────────────────────────────────────────────
function extrairCampos(formData: FormData) {
  return {
    nome:            ((formData.get('nome')             as string) ?? '').trim(),
    sobrenome:       ((formData.get('sobrenome')        as string) ?? '').trim(),
    cpfRaw:          ((formData.get('cpf')              as string) ?? '').trim(),
    celRaw:          ((formData.get('celular')          as string) ?? '').trim(),
    ddi:             ((formData.get('ddi')              as string) ?? '55').trim() || '55',
    email:           ((formData.get('email')            as string) ?? '').trim().toLowerCase(),
    // Campo fora do formulário (ainda carregando ou conta sem painel) = não mexer no valor salvo.
    usuarioPainel:   formData.has('usuario_painel') ? ((formData.get('usuario_painel') as string) ?? '').trim() : undefined,
  }
}

// Usuário do cliente no painel IPTV — só para a conta que usa o painel (lib/painel-iptv/config.ts).
// undefined = não mexer na coluna (contas sem painel); null = cliente fora do painel.
function usuarioPainelDoForm(contaId: string, campos: ReturnType<typeof extrairCampos>) {
  const u = campos.usuarioPainel
  if (u === undefined || !painelHabilitadoPara(contaId)) return { valor: undefined }
  if (!u) return { valor: null }
  if (u.length > 60 || /\s/.test(u)) return { error: 'Usuário no painel inválido: sem espaços, até 60 caracteres.' }
  return { valor: u }
}

// A conta usa o painel IPTV? (mostra o campo "Usuário no painel" no formulário)
export async function usaPainelIptvAction(): Promise<boolean> {
  const { contaId } = await getConta()
  return painelHabilitadoPara(contaId)
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

function validarCampos(campos: ReturnType<typeof extrairCampos>) {
  const { nome, cpfRaw, celRaw, ddi, email } = campos
  if (!nome || !celRaw) {
    return { error: 'Preencha nome e celular.' }
  }
  const cpf = cpfRaw ? normalizarCPF(cpfRaw) : null
  if (cpf && !validarCPF(cpf)) {
    return { error: 'CPF inválido. Verifique os dígitos informados.' }
  }
  const celular = normalizarCelular(celRaw, ddi)
  if (!celular) {
    return {
      error: ddi === '55'
        ? 'Celular inválido. Informe DDD + número, ex.: 11 99999-9999.'
        : 'Número inválido. Informe apenas os dígitos do número local.',
    }
  }
  if (email && !EMAIL_REGEX.test(email)) {
    return { error: 'E-mail inválido. Verifique o endereço informado.' }
  }
  return { cpf, celular }
}

// ── Criar cliente ────────────────────────────────────────────────────────────
export async function criarClienteAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  try {
    const { supabase, contaId, limite } = await getConta()
    const campos = extrairCampos(formData)
    const validated = validarCampos(campos)
    if ('error' in validated) return validated as ActionState
    const { cpf, celular } = validated
    const painel = usuarioPainelDoForm(contaId, campos)
    if ('error' in painel) return { error: painel.error ?? null }

    // Verificar limite de clientes do plano
    const { count } = await supabase
      .from('clientes')
      .select('*', { count: 'exact', head: true })
      .eq('conta_id', contaId)
      .is('deleted_at', null)
    if ((count ?? 0) >= limite) {
      return { error: `Limite de ${limite} clientes atingido. Contate o suporte para ampliar o plano.` }
    }

    // CPF único por conta — só verifica se foi informado
    if (cpf) {
      const { data: cpfDuplicado } = await supabase
        .from('clientes').select('id').eq('conta_id', contaId).eq('cpf', cpf).is('deleted_at', null).maybeSingle()
      if (cpfDuplicado) return { error: 'CPF já cadastrado para outro cliente desta conta.' }
    }

    // Celular único por conta
    const { data: celDuplicado } = await supabase
      .from('clientes').select('id').eq('conta_id', contaId).eq('celular', celular).is('deleted_at', null).maybeSingle()
    if (celDuplicado) return { error: 'Celular já cadastrado para outro cliente desta conta.' }

    const { data: novo, error } = await supabase.from('clientes').insert({
      conta_id:         contaId,
      nome:             campos.nome,
      sobrenome:        campos.sobrenome || null,
      celular,
      cpf:              cpf ?? null,
      email:            campos.email || null,
      ...(painel.valor !== undefined && { usuario_painel: painel.valor }),
    }).select('id').single()
    if (error) return { error: error.message }

    revalidatePath('/clientes')
    return {
      error:       null,
      success:     true,
      clienteId:   novo.id,
      clienteNome: `${campos.nome} ${campos.sobrenome}`,
    }

  } catch (e: unknown) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }
}

// ── Atualizar cliente ────────────────────────────────────────────────────────
export async function atualizarClienteAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clienteId = formData.get('cliente_id') as string

  try {
    const { supabase, contaId } = await getConta()
    const campos = extrairCampos(formData)
    const validated = validarCampos(campos)
    if ('error' in validated) return validated as ActionState
    const { cpf, celular } = validated
    const painel = usuarioPainelDoForm(contaId, campos)
    if ('error' in painel) return { error: painel.error ?? null }

    // CPF único excluindo o próprio cliente — só verifica se foi informado
    if (cpf) {
      const { data: cpfDuplicado } = await supabase
        .from('clientes').select('id').eq('conta_id', contaId).eq('cpf', cpf).neq('id', clienteId).is('deleted_at', null).maybeSingle()
      if (cpfDuplicado) return { error: 'CPF já cadastrado para outro cliente desta conta.' }
    }

    // Celular único excluindo o próprio cliente
    const { data: celDuplicado } = await supabase
      .from('clientes').select('id').eq('conta_id', contaId).eq('celular', celular).neq('id', clienteId).is('deleted_at', null).maybeSingle()
    if (celDuplicado) return { error: 'Celular já cadastrado para outro cliente desta conta.' }

    const { error } = await supabase
      .from('clientes')
      .update({
        nome:            campos.nome,
        sobrenome:       campos.sobrenome || null,
        celular,
        cpf:             cpf ?? null,
        email:           campos.email || null,
        ...(painel.valor !== undefined && { usuario_painel: painel.valor }),
      })
      .eq('id', clienteId)
      .eq('conta_id', contaId)   // defesa em profundidade — não confiar só no RLS (ISO-N3)
    if (error) return { error: error.message }

  } catch (e: unknown) {
    return { error: e instanceof Error ? e.message : 'Erro desconhecido.' }
  }

  revalidatePath('/clientes')
  revalidatePath(`/clientes/${clienteId}`)
  return { error: null, success: true }
}

// ── Soft delete ──────────────────────────────────────────────────────────────
export async function excluirClienteAction(formData: FormData) {
  const parsed = z.string().uuid().safeParse(formData.get('cliente_id'))
  if (!parsed.success) return
  const clienteId  = parsed.data
  const redirectTo = formData.get('redirect_to') as string | null

  const { supabase, contaId } = await getConta()
  const { error } = await supabase
    .from('clientes')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', clienteId)
    .eq('conta_id', contaId)
  if (error) console.error('[excluirCliente]', error, { clienteId, contaId })

  revalidatePath('/clientes')
  if (redirectTo) redirect(redirectTo)
}
