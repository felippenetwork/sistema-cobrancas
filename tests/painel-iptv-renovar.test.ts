// Renovação no painel IPTV após a baixa (lib/painel-iptv/renovar.ts + baixarParcelaComConfirmacaoAction).
// O que está em jogo é crédito do painel: renovar duas vezes, renovar sem o usuário pedir, ou
// registrar a baixa sem a pergunta de meses respondida são os bugs caros.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDb } from './helpers/fake-supabase'

const mocks = vi.hoisted(() => ({
  db: { atual: null as unknown },
  painel: {
    // vencimento atual de cada usuário no painel (ms)
    vencimentos: new Map<string, number>(),
    diasPorMes: 30,
    renovarFalha: null as null | Error,
    renovacoes: [] as { usuario: string; meses: number }[],
  },
}))

vi.mock('@/lib/painel-iptv/api', async () => {
  const real = await vi.importActual<typeof import('@/lib/painel-iptv/api')>('@/lib/painel-iptv/api')
  return {
    ...real,
    sessaoPainel: async () => ({
      async consultar(usuario: string) {
        const v = mocks.painel.vencimentos.get(usuario)
        if (v === undefined) throw new real.ErroPainel('Usuário não encontrado no painel.', 'client_not_found')
        return { usuario, status: 'active', vencimento: new Date(v) }
      },
      async renovar(usuario: string, meses: number) {
        mocks.painel.renovacoes.push({ usuario, meses })
        if (mocks.painel.renovarFalha) throw mocks.painel.renovarFalha
        const v = mocks.painel.vencimentos.get(usuario)!
        mocks.painel.vencimentos.set(usuario, v + meses * mocks.painel.diasPorMes * 86_400_000)
      },
    }),
  }
})
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    ...(mocks.db.atual as object),
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db.atual }))
vi.mock('@/lib/whatsapp/enviar-imediato', () => ({ enviarWhatsAppImediato: vi.fn().mockResolvedValue(true) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { ErroPainel } from '@/lib/painel-iptv/api'
import { renovarAposBaixa, tentarRenovarDeNovo } from '@/lib/painel-iptv/renovar'
import { baixarParcelaComConfirmacaoAction } from '@/app/(app)/cobrancas/_actions/parcelas'

const CONTA    = '11111111-1111-4111-8111-111111111111'
const PARCELA  = '22222222-2222-4222-8222-222222222222'
const COBRANCA = '33333333-3333-4333-8333-333333333333'
const CLIENTE  = '44444444-4444-4444-8444-444444444444'
const USUARIO  = 'cliente123'
const HOJE_MS  = Date.UTC(2026, 11, 21, 15)
const DIA      = 86_400_000

function cenario(opts: { usuarioPainel?: string | null } = {}) {
  const usuarioPainel = opts.usuarioPainel === undefined ? USUARIO : opts.usuarioPainel
  const db = new FakeDb({
    contas: [{ id: CONTA, owner_user_id: 'user-1' }],
    clientes: [{ id: CLIENTE, conta_id: CONTA, usuario_painel: usuarioPainel }],
    // FakeDb não faz join: o embed `clientes!inner(usuario_painel)` vem pronto na linha.
    cobrancas: [{ id: COBRANCA, conta_id: CONTA, cliente_id: CLIENTE, recorrente: true, dia_pagamento: 5, valor_mensalidade: 30, clientes: { usuario_painel: usuarioPainel } }],
    parcelas: [{ id: PARCELA, conta_id: CONTA, cobranca_id: COBRANCA, numero: 1, valor: 30, data_vencimento: '2026-12-21', status: 'aberta' }],
    notificacoes_config: [],
    notificacoes_enviadas: [],
    lancamentos: [],
    renovacoes_painel: [],
  })
  db.unicos.renovacoes_painel = [['parcela_id']]
  db.rpcs.baixar_parcela = ({ p_parcela_id, p_conta_id, p_hoje }) => {
    const parcela = db.linhas('parcelas').find(p => p.id === p_parcela_id && p.conta_id === p_conta_id && p.status === 'aberta')
    if (!parcela) return { data: { ok: false }, error: null }
    parcela.status = 'paga'
    parcela.data_pagamento = p_hoje
    return { data: { ok: true, cobranca_id: COBRANCA, conta_id: CONTA, recorrente: true, cliente_id: CLIENTE }, error: null }
  }
  mocks.db.atual = db.cliente()
  return db
}

const renovacao = (db: FakeDb) => db.linhas('renovacoes_painel')[0]
const iniciar = (meses: number) => renovarAposBaixa(mocks.db.atual as never, {
  contaId: CONTA, clienteId: CLIENTE, parcelaId: PARCELA, usuarioPainel: USUARIO, meses,
})

beforeEach(() => {
  vi.stubEnv('PAINEL_IPTV_CONTA_ID', CONTA)
  vi.stubEnv('PAINEL_IPTV_APP_KEY', 'chave')
  vi.stubEnv('PAINEL_IPTV_USUARIO', 'revenda')
  vi.stubEnv('PAINEL_IPTV_SENHA', 'senha')
  vi.stubEnv('PAINEL_IPTV_RENOVACAO_LIGADA', 'true')
  mocks.painel.vencimentos = new Map([[USUARIO, HOJE_MS]])
  mocks.painel.diasPorMes = 30
  mocks.painel.renovarFalha = null
  mocks.painel.renovacoes = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('renovarAposBaixa', () => {
  it('renova os meses pedidos e guarda o vencimento antes e depois', async () => {
    const db = cenario()
    const r = await iniciar(3)

    expect(r.ok).toBe(true)
    expect(mocks.painel.renovacoes).toEqual([{ usuario: USUARIO, meses: 3 }])
    expect(renovacao(db)).toMatchObject({
      status: 'renovado',
      vencimento_antes: new Date(HOJE_MS).toISOString(),
      vencimento_painel: new Date(HOJE_MS + 90 * DIA).toISOString(),
    })
  })

  it('desligada: não chama o painel e diz o que renovar à mão', async () => {
    vi.stubEnv('PAINEL_IPTV_RENOVACAO_LIGADA', '')
    const db = cenario()
    const r = await iniciar(2)

    expect(r).toMatchObject({ ok: false })
    expect(r.mensagem).toContain('2 meses')
    expect(mocks.painel.renovacoes).toEqual([])
    expect(renovacao(db).status).toBe('falhou')
  })

  it('a mesma parcela nunca renova duas vezes (clique duplo)', async () => {
    cenario()
    await iniciar(1)
    const segunda = await iniciar(1)

    expect(segunda.ok).toBe(false)
    expect(mocks.painel.renovacoes).toHaveLength(1)
  })

  it('painel renovou menos que o pedido (parâmetro de meses ignorado): falha sem oferecer nova tentativa', async () => {
    const db = cenario()
    mocks.painel.diasPorMes = 10 // pediu 3 meses, ganhou 30 dias
    const r = await iniciar(3)

    expect(r).toMatchObject({ ok: false, podeTentarDeNovo: false })
    expect(renovacao(db).status).toBe('falhou')
    expect(renovacao(db).vencimento_painel).toBe(new Date(HOJE_MS + 30 * DIA).toISOString())
  })

  it('painel aceitou mas o vencimento não mudou: falha', async () => {
    const db = cenario()
    mocks.painel.diasPorMes = 0
    const r = await iniciar(1)

    expect(r.ok).toBe(false)
    expect(renovacao(db).status).toBe('falhou')
  })

  it('usuário inexistente no painel: falha com mensagem legível, sem chamar renovar', async () => {
    const db = cenario()
    mocks.painel.vencimentos = new Map()
    const r = await iniciar(1)

    expect(r.mensagem).toContain('não encontrado')
    expect(mocks.painel.renovacoes).toEqual([])
    expect(renovacao(db).status).toBe('falhou')
  })
})

describe('tentarRenovarDeNovo', () => {
  it('após "sem resposta" que na verdade renovou: não renova de novo (não gasta crédito em dobro)', async () => {
    const db = cenario()
    // 1ª tentativa: o painel renovou, mas a resposta se perdeu (timeout).
    mocks.painel.renovarFalha = new ErroPainel('O painel não respondeu.', 'sem_resposta', true)
    const r1 = await iniciar(1)
    expect(r1).toMatchObject({ ok: false, podeTentarDeNovo: true })
    mocks.painel.vencimentos.set(USUARIO, HOJE_MS + 30 * DIA)
    mocks.painel.renovarFalha = null
    renovacao(db).clientes = { usuario_painel: USUARIO }

    const r2 = await tentarRenovarDeNovo(mocks.db.atual as never, CONTA, PARCELA)

    expect(r2.ok).toBe(true)
    expect(mocks.painel.renovacoes).toHaveLength(1) // só a 1ª chamada
    expect(renovacao(db).status).toBe('renovado')
  })

  it('após falha real: renova na nova tentativa, com o usuário corrigido no cadastro', async () => {
    const db = cenario()
    mocks.painel.vencimentos = new Map()
    await iniciar(1) // usuário errado → falhou

    // Felippe corrige o usuário no cadastro do cliente.
    renovacao(db).clientes = { usuario_painel: 'corrigido' }
    mocks.painel.vencimentos.set('corrigido', HOJE_MS)
    const r = await tentarRenovarDeNovo(mocks.db.atual as never, CONTA, PARCELA)

    expect(r.ok).toBe(true)
    expect(mocks.painel.renovacoes).toEqual([{ usuario: 'corrigido', meses: 1 }])
  })

  it('não refaz uma renovação já concluída', async () => {
    const db = cenario()
    await iniciar(1)
    renovacao(db).clientes = { usuario_painel: USUARIO }

    const r = await tentarRenovarDeNovo(mocks.db.atual as never, CONTA, PARCELA)

    expect(r.ok).toBe(false)
    expect(mocks.painel.renovacoes).toHaveLength(1)
  })
})

describe('baixarParcelaComConfirmacaoAction com painel', () => {
  const chamar = (extra: Record<string, string> = {}) => {
    const fd = new FormData()
    for (const [k, v] of Object.entries({ parcela_id: PARCELA, cobranca_id: COBRANCA, valor: '30', ...extra })) fd.set(k, v)
    return baixarParcelaComConfirmacaoAction({ error: null }, fd)
  }

  it('cliente no painel sem a pergunta de meses respondida: recusa ANTES de registrar a baixa', async () => {
    const db = cenario()
    const r = await chamar()

    expect(r.error).toContain('meses')
    expect(db.chamadasRpc).toHaveLength(0)
    expect(db.linhas('parcelas')[0].status).toBe('aberta')
  })

  it('"Não renovar agora" (0): registra a baixa e não toca no painel', async () => {
    const db = cenario()
    const r = await chamar({ meses_painel: '0' })

    expect(r).toMatchObject({ success: true, painel: undefined })
    expect(db.linhas('renovacoes_painel')).toHaveLength(0)
    expect(mocks.painel.renovacoes).toEqual([])
  })

  it('com meses: registra a baixa e devolve o resultado do painel', async () => {
    const db = cenario()
    const r = await chamar({ meses_painel: '2' })

    expect(r.success).toBe(true)
    expect(r.painel?.ok).toBe(true)
    expect(db.linhas('parcelas')[0].status).toBe('paga')
    expect(mocks.painel.renovacoes).toEqual([{ usuario: USUARIO, meses: 2 }])
  })

  it('conta que não é a do painel: ignora meses e nunca renova', async () => {
    vi.stubEnv('PAINEL_IPTV_CONTA_ID', '99999999-9999-4999-8999-999999999999')
    const db = cenario()
    const r = await chamar({ meses_painel: '2' })

    expect(r).toMatchObject({ success: true, painel: undefined })
    expect(db.linhas('renovacoes_painel')).toHaveLength(0)
  })

  it('cliente fora do painel: baixa normal, sem exigir meses', async () => {
    cenario({ usuarioPainel: null })
    const r = await chamar()

    expect(r).toMatchObject({ success: true, painel: undefined })
  })
})
