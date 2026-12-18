// Disparo a partir do modelo (app/(app)/disparos/_actions e app/(app)/wa-templates/_actions):
// a sequência de mensagens mora no modelo, é validada ao salvar e COPIADA para o disparo na
// criação; mídia só da pasta da própria conta no bucket; modelo de outra conta não serve.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDb } from './helpers/fake-supabase'

const mocks = vi.hoisted(() => ({ db: { atual: null as unknown } }))
const CONTA = '11111111-1111-1111-1111-111111111111'
const OUTRA = '22222222-2222-2222-2222-222222222222'
const MODELO = '33333333-3333-4333-8333-333333333333'
const MODELO_ANTIGO = '44444444-4444-4444-8444-444444444444'
const MODELO_OUTRA = '55555555-5555-4555-8555-555555555555'
const NUMERO = '88888888-8888-4888-8888-888888888888'
const NUMERO_2 = '99999999-9999-4999-8999-999999999999'
const NUMERO_OUTRA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/conta', () => ({ getConta: async () => ({ supabase: mocks.db.atual, contaId: CONTA, userId: 'u1' }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db.atual }))

import { adicionarDestinatariosAction, agendarCampanhaAction, criarCampanhaAction, destinatariosDoRascunhoAction, editarProgressivoAction, reiniciarCampanhaAction, retomarCampanhaAction, salvarListaRascunhoAction, criarProgressivoAction, relatorioCampanhaAction } from '@/app/(app)/disparos/_actions'
import { atualizarModeloAction, criarModeloAction, excluirModeloAction } from '@/app/(app)/wa-templates/_actions'

const base = {
  nome: 'Teste', modeloId: MODELO, conexaoIds: [NUMERO], lista: 'Maria; 21999990001\n21999990002', janelaInicio: '09:00', janelaFim: '18:00',
  inicio: 1, maximo: 20, registrarEnviados: true, excluirJaEnviados: false,
}
const texto = { tipo: 'texto' as const, texto: 'Oi {{nome}}', variacoes: [], digitacao_seg: 20 }
const imagem = (conta: string) => ({ tipo: 'imagem' as const, caminho: `contas/${conta}/a.jpg`, nome_arquivo: 'a.jpg', legenda: null, digitacao_seg: 5 })

let db: FakeDb
beforeEach(() => {
  db = new FakeDb({
    conexoes: [
      { id: NUMERO, conta_id: CONTA, nome: 'Principal', principal: true, status: 'conectado', uazapi_instance_token: 'tok' },
      { id: NUMERO_2, conta_id: CONTA, nome: 'Comercial', principal: false, status: 'conectado', uazapi_instance_token: 'tok2' },
      { id: NUMERO_OUTRA, conta_id: OUTRA, nome: 'Da outra', principal: true, status: 'conectado', uazapi_instance_token: 'tok-outra' },
    ],
    modelos_wa: [
      { id: MODELO, conta_id: CONTA, nome: 'Sequência', corpo: 'Oi {{nome}}', passos: [texto, imagem(CONTA)] },
      { id: MODELO_ANTIGO, conta_id: CONTA, nome: 'Antigo', corpo: 'Texto antigo', passos: null },
      { id: MODELO_OUTRA, conta_id: OUTRA, nome: 'Da outra conta', corpo: 'x', passos: [texto] },
    ],
    campanhas_wa: [], campanha_destinatarios: [], clientes: [],
  })
  mocks.db.atual = db.cliente()
})

describe('disparo progressivo a partir do modelo', () => {
  it('copia a sequência do modelo, grava a lista na ordem e já fica "enviando"', async () => {
    const r = await criarProgressivoAction({ ...base, acoes: [{ tipo: 'etiquetas_tirar_todas' }, { tipo: 'etiqueta_por', id: 'L2', nome: 'Lead' }, { tipo: 'arquivar' }] })
    expect(r.error).toBeNull()
    const c = db.linhas('campanhas_wa')[0]
    expect(c).toMatchObject({ tipo: 'progressivo', status: 'enviando', modelo_id: MODELO, total_destinatarios: 2 })
    expect(c.acoes).toEqual([{ tipo: 'etiquetas_tirar_todas' }, { tipo: 'etiqueta_por', id: 'L2', nome: 'Lead' }, { tipo: 'arquivar' }])
    expect(c.passos).toEqual([texto, imagem(CONTA)])
    expect(db.linhas('campanha_destinatarios').map(d => [d.ordem, d.celular, d.nome])).toEqual([
      [0, '5521999990001', 'Maria'], [1, '5521999990002', null],
    ])
  })

  it('editar o modelo leva a mensagem e as ações novas para o disparo em andamento', async () => {
    db.linhas('modelos_wa')[0].acoes = [{ tipo: 'arquivar' }]
    await criarProgressivoAction(base)
    const novos = { nome: 'Sequência', passos: [{ ...texto, texto: 'Mudou' }], acoes: [{ tipo: 'fixar_conversa' as const }] }
    expect((await atualizarModeloAction(MODELO, novos)).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ status: 'enviando', passos: novos.passos, acoes: novos.acoes })
  })

  it('ações trocadas na criação do disparo: o modelo salvo depois vale (etiqueta nova entra)', async () => {
    await criarProgressivoAction({ ...base, acoes: [{ tipo: 'arquivar' }] })
    const acoes = [{ tipo: 'etiqueta_por' as const, id: 'L1', nome: 'Lead' }, { tipo: 'arquivar' as const }]
    await atualizarModeloAction(MODELO, { nome: 'Sequência', passos: [{ ...texto, texto: 'Mudou' }], acoes })
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ passos: [{ ...texto, texto: 'Mudou' }], acoes })
  })

  it('disparo concluído, cancelado ou de outro modelo não muda', async () => {
    const antes = { modelo_id: MODELO, passos: [texto], acoes: [] }
    db.linhas('campanhas_wa').push(
      { id: 'k1', conta_id: CONTA, status: 'concluida', ...antes },
      { id: 'k2', conta_id: CONTA, status: 'cancelada', ...antes },
      { id: 'k3', conta_id: CONTA, status: 'enviando', ...antes, modelo_id: MODELO_ANTIGO },
      { id: 'k4', conta_id: CONTA, status: 'pausada', ...antes },
    )
    await atualizarModeloAction(MODELO, { nome: 'Sequência', passos: [{ ...texto, texto: 'Mudou' }] })
    expect(db.linhas('campanhas_wa').map(c => [c.id, (c.passos as { texto: string }[])[0].texto])).toEqual([
      ['k1', 'Oi {{nome}}'], ['k2', 'Oi {{nome}}'], ['k3', 'Oi {{nome}}'], ['k4', 'Mudou'],
    ])
  })

  it('modelo antigo, só com texto, vira uma mensagem com 20 s de digitação', async () => {
    await criarProgressivoAction({ ...base, modeloId: MODELO_ANTIGO })
    expect(db.linhas('campanhas_wa')[0].passos).toEqual([{ tipo: 'texto', texto: 'Texto antigo', variacoes: [], digitacao_seg: 20 }])
  })

  it('modelo de outra conta responde "não encontrado" e não cria nada', async () => {
    const r = await criarProgressivoAction({ ...base, modeloId: MODELO_OUTRA })
    expect(r.error).toBe('Modelo não encontrado.')
    expect(db.linhas('campanhas_wa')).toEqual([])
  })

  it('sem modelo escolhido não cria', async () => {
    expect((await criarProgressivoAction({ ...base, modeloId: '' })).error).toMatch(/Escolha um modelo/)
    expect(db.linhas('campanhas_wa')).toEqual([])
  })

  it('modelo com mídia de fora da pasta da conta é recusado na hora do disparo', async () => {
    db.linhas('modelos_wa')[0].passos = [imagem(OUTRA)]
    const r = await criarProgressivoAction(base)
    expect(r.error).toMatch(/mídia inválido/)
    expect(db.linhas('campanhas_wa')).toEqual([])
  })

  it('vários WhatsApps: grava o número escolhido; número de outra conta ou desconectado é recusado', async () => {
    expect((await criarProgressivoAction({ ...base, conexaoIds: [NUMERO_2] })).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0].conexao_id).toBe(NUMERO_2)
    expect((await criarProgressivoAction({ ...base, conexaoIds: [NUMERO, NUMERO_OUTRA] })).error).toBe('Número de WhatsApp não encontrado.')
    expect((await criarProgressivoAction({ ...base, conexaoIds: [] })).error).toMatch(/Escolha por qual WhatsApp/)
    db.linhas('conexoes')[1].status = 'desconectado'
    expect((await criarProgressivoAction({ ...base, conexaoIds: [NUMERO_2] })).error).toMatch(/não está conectado/)
    expect(db.linhas('campanhas_wa')).toHaveLength(1)
  })

  it('progressivo com 2 números: grava os dois (o 1º também em conexao_id); basta um conectado', async () => {
    db.linhas('conexoes')[1].status = 'desconectado'
    expect((await criarProgressivoAction({ ...base, conexaoIds: [NUMERO, NUMERO_2, NUMERO] })).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ conexao_id: NUMERO, conexao_ids: [NUMERO, NUMERO_2] })
    db.linhas('conexoes')[0].status = 'desconectado'
    expect((await criarProgressivoAction({ ...base, conexaoIds: [NUMERO, NUMERO_2] })).error).toMatch(/Nenhum dos WhatsApps/)
  })

  it('com o WhatsApp desconectado não cria o disparo', async () => {
    db.linhas('conexoes')[0].status = 'desconectado'
    const r = await criarProgressivoAction(base)
    expect(r.error).toMatch(/não está conectado/)
    expect(db.linhas('campanhas_wa')).toEqual([])
  })
})

describe('disparo normal a partir do modelo', () => {
  const form = (campos: Record<string, string>) => {
    const fd = new FormData()
    Object.entries(campos).forEach(([k, v]) => fd.set(k, v))
    return fd
  }

  it('sem a lista "Depois de enviar" no formulário, valem as ações do modelo; a lista do disparo ganha', async () => {
    db.linhas('modelos_wa')[0].acoes = [{ tipo: 'etiqueta_por', id: 'L1', nome: 'Lead' }, { tipo: 'fixar_conversa' }]
    await criarCampanhaAction({ error: null }, form({ nome: 'A', modelo_id: MODELO, conexao_id: NUMERO }))
    expect(db.linhas('campanhas_wa')[0].acoes).toEqual([{ tipo: 'etiqueta_por', id: 'L1', nome: 'Lead' }, { tipo: 'fixar_conversa' }])
    await criarCampanhaAction({ error: null }, form({ nome: 'B', modelo_id: MODELO, conexao_id: NUMERO, acoes: JSON.stringify([{ tipo: 'silenciar', horas: 8 }]) }))
    expect(db.linhas('campanhas_wa')[1].acoes).toEqual([{ tipo: 'silenciar', horas: 8 }])
  })

  it('recusa ação inválida e lista acima do limite', async () => {
    expect((await criarCampanhaAction({ error: null }, form({ nome: 'C', modelo_id: MODELO, conexao_id: NUMERO, acoes: JSON.stringify([{ tipo: 'silenciar', horas: 3 }]) }))).error).not.toBeNull()
    expect((await criarCampanhaAction({ error: null }, form({ nome: 'D', modelo_id: MODELO, conexao_id: NUMERO, acoes: JSON.stringify(Array(16).fill({ tipo: 'arquivar' })) }))).error).toMatch(/15/)
    expect((await criarCampanhaAction({ error: null }, form({ nome: 'E', modelo_id: MODELO, conexao_id: NUMERO, acoes: 'não é json' }))).error).toMatch(/inválidas/)
    expect(db.linhas('campanhas_wa')).toEqual([])
  })
  it('copia a sequência do modelo para o disparo', async () => {
    const r = await criarCampanhaAction({ error: null }, form({ nome: 'Julho', modelo_id: MODELO, conexao_id: NUMERO }))
    expect(r.error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ modelo_id: MODELO, conexao_id: NUMERO, status: 'rascunho', passos: [texto, imagem(CONTA)] })
  })

  it('recusa modelo de outra conta', async () => {
    const r = await criarCampanhaAction({ error: null }, form({ nome: 'Julho', modelo_id: MODELO_OUTRA, conexao_id: NUMERO }))
    expect(r.error).toBe('Modelo não encontrado.')
    expect(db.linhas('campanhas_wa')).toEqual([])
  })

  describe('contatos sem cadastro (nome + número digitados)', () => {
    const CLIENTE = '66666666-6666-4666-8666-666666666666'
    const CLIENTE_OUTRA = '77777777-7777-4777-8777-777777777777'

    async function rascunho() {
      db.linhas('clientes').push(
        { id: CLIENTE, conta_id: CONTA, nome: 'Ana', celular: '5521988880001' },
        { id: CLIENTE_OUTRA, conta_id: OUTRA, nome: 'Da outra', celular: '5521977770001' },
      )
      const r = await criarCampanhaAction({ error: null }, form({ nome: 'Avulsos', modelo_id: MODELO, conexao_id: NUMERO }))
      return r.id!
    }

    it('junta clientes marcados e avulsos; nome digitado vai para o {{nome}}; número de cliente liga ao cliente', async () => {
      const id = await rascunho()
      const r = await adicionarDestinatariosAction(id, ['5521988880001'], [
        { nome: 'Bruno', celular: '(21) 99999-0001' },
        { nome: '', celular: '+55 21 99999-0002' },
        { nome: 'Bruno de novo', celular: '21999990001' },
        { nome: 'Aninha', celular: '21 98888-0001' },
        { nome: 'Vizinho', celular: '21977770001' },
      ])
      expect(r.error).toBeNull()
      expect(db.linhas('campanha_destinatarios').map(d => [d.ordem, d.celular, d.nome, d.cliente_id])).toEqual([
        [0, '5521988880001', 'Aninha', CLIENTE],
        [1, '5521999990001', 'Bruno', null],
        [2, '5521999990002', null, null],
        [3, '5521977770001', 'Vizinho', null], // cliente de OUTRA conta não é ligado
      ])
      expect(db.linhas('campanhas_wa')[0].total_destinatarios).toBe(4)
    })

    it('recusa número inválido, nome longo demais e lista vazia sem gravar nada', async () => {
      const id = await rascunho()
      expect((await adicionarDestinatariosAction(id, [], [{ nome: 'X', celular: '1234' }])).error).toMatch(/Número inválido/)
      expect((await adicionarDestinatariosAction(id, [], [{ nome: 'x'.repeat(81), celular: '21999990001' }])).error).toMatch(/80/)
      expect((await adicionarDestinatariosAction(id, [], [])).error).toMatch(/pelo menos um/)
      expect(db.linhas('campanha_destinatarios')).toEqual([])
    })

    it('campanha de outra conta: não encontrada', async () => {
      db.linhas('campanhas_wa').push({ id: CLIENTE_OUTRA, conta_id: OUTRA, status: 'rascunho' })
      const r = await adicionarDestinatariosAction(CLIENTE_OUTRA, [], [{ nome: 'X', celular: '21999990001' }])
      expect(r.error).toBe('Campanha não encontrada.')
      expect(db.linhas('campanha_destinatarios')).toEqual([])
    })
  })
})

describe('continuar disparo em rascunho', () => {
  const form = (campos: Record<string, string>) => {
    const fd = new FormData()
    Object.entries(campos).forEach(([k, v]) => fd.set(k, v))
    return fd
  }
  const RASCUNHO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const RASCUNHO_OUTRA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

  beforeEach(() => {
    db.linhas('campanhas_wa').push(
      { id: RASCUNHO, conta_id: CONTA, nome: 'entrevista 2', status: 'rascunho', tipo: 'normal', modelo_id: MODELO_ANTIGO, conexao_id: NUMERO, total_destinatarios: 0 },
      { id: RASCUNHO_OUTRA, conta_id: OUTRA, nome: 'Da outra', status: 'rascunho', tipo: 'normal', modelo_id: MODELO_OUTRA, conexao_id: NUMERO_OUTRA, total_destinatarios: 0 },
    )
  })

  it('salvar com campanha_id edita o rascunho em vez de criar outro', async () => {
    const r = await criarCampanhaAction({ error: null }, form({
      campanha_id: RASCUNHO, nome: 'entrevista 2 (ajustada)', modelo_id: MODELO, conexao_id: NUMERO_2, excluir_ja_enviados: 'on',
    }))
    expect(r).toEqual({ error: null, id: RASCUNHO })
    expect(db.linhas('campanhas_wa').filter(c => c.conta_id === CONTA)).toHaveLength(1)
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({
      nome: 'entrevista 2 (ajustada)', modelo_id: MODELO, conexao_id: NUMERO_2, status: 'rascunho',
      passos: [texto, imagem(CONTA)], registrar_enviados: false, excluir_ja_enviados: true,
    })
  })

  it('não edita disparo que já saiu do rascunho nem de outra conta', async () => {
    db.linhas('campanhas_wa')[0].status = 'enviando'
    const r1 = await criarCampanhaAction({ error: null }, form({ campanha_id: RASCUNHO, nome: 'X', modelo_id: MODELO, conexao_id: NUMERO }))
    expect(r1.error).toMatch(/Pause o envio/)
    const r2 = await criarCampanhaAction({ error: null }, form({ campanha_id: RASCUNHO_OUTRA, nome: 'X', modelo_id: MODELO, conexao_id: NUMERO }))
    expect(r2.error).toMatch(/Pause o envio/)
    expect(db.linhas('campanhas_wa')[1]).toMatchObject({ nome: 'Da outra', modelo_id: MODELO_OUTRA })
  })

  it('a lista salva de novo substitui a anterior e volta ao reabrir', async () => {
    await adicionarDestinatariosAction(RASCUNHO, [], [{ nome: 'Maria', celular: '21999990001' }, { nome: 'João', celular: '21999990002' }])
    await adicionarDestinatariosAction(RASCUNHO, [], [{ nome: 'Maria', celular: '21999990001' }, { nome: 'Pedro', celular: '21999990003' }])
    expect(db.linhas('campanha_destinatarios').map(d => [d.ordem, d.celular, d.nome])).toEqual([
      [0, '5521999990001', 'Maria'], [1, '5521999990003', 'Pedro'],
    ])
    expect(db.linhas('campanhas_wa')[0].total_destinatarios).toBe(2)

    const r = await destinatariosDoRascunhoAction(RASCUNHO)
    expect(r).toEqual({ error: null, destinatarios: [
      { celular: '5521999990001', nome: 'Maria', cliente_id: null },
      { celular: '5521999990003', nome: 'Pedro', cliente_id: null },
    ], processados: 0 })
  })

  it('salvamento automático: grava a lista no rascunho, aceita lista vazia e não mexe em disparo já enviado', async () => {
    expect((await salvarListaRascunhoAction(RASCUNHO, [], [{ nome: 'Maria', celular: '21999990001' }])).error).toBeNull()
    expect((await destinatariosDoRascunhoAction(RASCUNHO)).destinatarios).toEqual([{ celular: '5521999990001', nome: 'Maria', cliente_id: null }])
    expect((await salvarListaRascunhoAction(RASCUNHO, [], [])).error).toBeNull()
    expect(db.linhas('campanha_destinatarios')).toEqual([])
    expect(db.linhas('campanhas_wa')[0].total_destinatarios).toBe(0)

    db.linhas('campanhas_wa')[0].status = 'enviando'
    expect((await salvarListaRascunhoAction(RASCUNHO, [], [{ nome: 'X', celular: '21999990009' }])).error).toMatch(/Pause o envio/)
    expect((await salvarListaRascunhoAction(RASCUNHO_OUTRA, [], [{ nome: 'X', celular: '21999990009' }])).error).toBe('Campanha não encontrada.')
    expect(db.linhas('campanha_destinatarios')).toEqual([])
  })

  it('lista de rascunho de outra conta ou já enviado não abre', async () => {
    expect((await destinatariosDoRascunhoAction(RASCUNHO_OUTRA)).error).toBe('Disparo não encontrado.')
    db.linhas('campanhas_wa')[0].status = 'concluida'
    expect((await destinatariosDoRascunhoAction(RASCUNHO)).error).toMatch(/Pause o envio/)
  })
})

describe('editar e reiniciar disparo em andamento', () => {
  const form = (campos: Record<string, string>) => {
    const fd = new FormData()
    Object.entries(campos).forEach(([k, v]) => fd.set(k, v))
    return fd
  }
  const CAMP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const dest = (ordem: number, celular: string, status: string, extra: Record<string, unknown> = {}) =>
    ({ id: `d${ordem}`, campanha_id: CAMP, conta_id: CONTA, ordem, celular, nome: `C${ordem}`, cliente_id: null, status, ...extra })

  beforeEach(() => {
    db.linhas('campanhas_wa').push({
      id: CAMP, conta_id: CONTA, nome: 'entrevista', status: 'pausada', tipo: 'normal', modelo_id: MODELO_ANTIGO,
      conexao_id: NUMERO, total_destinatarios: 4, total_enviados: 2, total_falhas: 1, total_pulados: 0, excluir_ja_enviados: true,
    })
    db.linhas('campanha_destinatarios').push(
      dest(0, '5521900000000', 'enviado', { enviado_em: '2026-12-18T10:00:00Z', conexao_id: NUMERO }),
      dest(1, '5521900000001', 'enviado', { enviado_em: '2026-12-18T10:01:00Z', conexao_id: NUMERO }),
      dest(2, '5521900000002', 'falhou', { erro: 'x' }),
      dest(3, '5521900000003', 'pendente'),
    )
  })

  it('pausado: troca o número e o modelo sem sair de pausado', async () => {
    const r = await criarCampanhaAction({ error: null }, form({ campanha_id: CAMP, nome: 'entrevista', modelo_id: MODELO, conexao_id: NUMERO_2 }))
    expect(r.error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ status: 'pausada', conexao_id: NUMERO_2, modelo_id: MODELO, passos: [texto, imagem(CONTA)] })
  })

  it('pausado: a lista mexe só em quem ainda vai receber; histórico fica e número já processado não volta', async () => {
    const aberto = await destinatariosDoRascunhoAction(CAMP)
    expect(aberto).toEqual({ error: null, processados: 3, destinatarios: [{ celular: '5521900000003', nome: 'C3', cliente_id: null }] })

    const r = await adicionarDestinatariosAction(CAMP, [], [
      { nome: 'Nova', celular: '21911112222' }, { nome: 'Já recebeu', celular: '21900000000' },
    ])
    expect(r.error).toBeNull()
    expect(db.linhas('campanha_destinatarios').map(d => [d.ordem, d.celular, d.status])).toEqual([
      [0, '5521900000000', 'enviado'], [1, '5521900000001', 'enviado'], [2, '5521900000002', 'falhou'],
      [3, '5521911112222', 'pendente'],
    ])
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ status: 'pausada', total_destinatarios: 4 })
  })

  it('em andamento não edita: precisa pausar', async () => {
    db.linhas('campanhas_wa')[0].status = 'enviando'
    expect((await criarCampanhaAction({ error: null }, form({ campanha_id: CAMP, nome: 'x', modelo_id: MODELO, conexao_id: NUMERO_2 }))).error).toMatch(/Pause/)
    expect((await salvarListaRascunhoAction(CAMP, [], [])).error).toMatch(/Pause/)
    expect(db.linhas('campanha_destinatarios')).toHaveLength(4)
  })

  it('reiniciar: todos voltam para a fila, totais zeram, desliga "não enviar para quem já recebeu" e começa a enviar', async () => {
    expect((await reiniciarCampanhaAction(CAMP)).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({
      status: 'enviando', total_enviados: 0, total_falhas: 0, total_pulados: 0, excluir_ja_enviados: false, concluido_em: null,
    })
    expect(db.linhas('campanha_destinatarios').map(d => [d.status, d.enviado_em, d.erro, d.conexao_id])).toEqual(
      Array(4).fill(['pendente', null, null, null]))
  })

  it('reiniciar: concluído pode; em andamento, de outra conta ou com número desconectado não', async () => {
    db.linhas('campanhas_wa')[0].status = 'enviando'
    expect((await reiniciarCampanhaAction(CAMP)).error).toMatch(/Pause/)
    db.linhas('campanhas_wa')[0].status = 'concluida'
    db.linhas('conexoes')[0].status = 'desconectado'
    expect((await reiniciarCampanhaAction(CAMP)).error).toMatch(/não está conectado/)
    expect(db.linhas('campanha_destinatarios')[0].status).toBe('enviado')
    db.linhas('conexoes')[0].status = 'conectado'
    expect((await reiniciarCampanhaAction(CAMP)).error).toBeNull()

    db.linhas('campanhas_wa').push({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conta_id: OUTRA, status: 'pausada', total_destinatarios: 1, conexao_id: NUMERO_OUTRA })
    expect((await reiniciarCampanhaAction('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')).error).toBe('Campanha não encontrada.')
  })

  it('retomar confere se o WhatsApp do disparo está conectado', async () => {
    db.linhas('conexoes')[0].status = 'desconectado'
    expect((await retomarCampanhaAction(CAMP)).error).toMatch(/não está conectado/)
    expect(db.linhas('campanhas_wa')[0].status).toBe('pausada')
    db.linhas('conexoes')[0].status = 'conectado'
    expect((await retomarCampanhaAction(CAMP)).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0].status).toBe('enviando')
  })
})

describe('editar disparo progressivo pausado', () => {
  const PROG = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const hoje = '2026-12-18T15:00:00.000Z'
  const dest = (ordem: number, celular: string, status: string, extra: Record<string, unknown> = {}) =>
    ({ id: `p${ordem}`, campanha_id: PROG, conta_id: CONTA, ordem, celular, nome: `C${ordem}`, status, conexao_id: null, agendado_para: null, ...extra })
  const edicao = (extra: Partial<Parameters<typeof editarProgressivoAction>[0]> = {}) => ({
    ...base, campanhaId: PROG, retomar: false, nome: 'Prog editado', conexaoIds: [NUMERO_2], modeloId: MODELO,
    lista: 'C1 novo nome; 5521900000001\n5521900000002\nNova; 21911112222\n5521900000000', inicio: 3, maximo: 30,
    janelaInicio: '10:00', janelaFim: '17:00', ...extra,
  })

  beforeEach(() => {
    db.linhas('campanhas_wa').push({
      id: PROG, conta_id: CONTA, nome: 'Prog', status: 'pausada', tipo: 'progressivo', modelo_id: MODELO_ANTIGO,
      conexao_id: NUMERO, conexao_ids: [NUMERO], prog_inicio: 1, prog_maximo: 20, prog_dia: 4, prog_planejado_em: '2026-12-18',
      janela_inicio: '09:00', janela_fim: '18:00', total_destinatarios: 4,
    })
    db.linhas('campanha_destinatarios').push(
      dest(0, '5521900000000', 'enviado', { conexao_id: NUMERO }),
      dest(1, '5521900000001', 'pendente', { conexao_id: NUMERO, agendado_para: hoje }),
      dest(2, '5521900000002', 'pendente'),
      dest(3, '5521900000003', 'pendente'),
    )
  })

  it('abre com quem ainda vai receber e quantos já foram processados', async () => {
    const r = await destinatariosDoRascunhoAction(PROG)
    expect(r.processados).toBe(1)
    expect(r.destinatarios?.map(d => d.celular)).toEqual(['5521900000001', '5521900000002', '5521900000003'])
  })

  it('salva tudo, mantém o ciclo, preserva histórico, tira/inclui contatos e libera horário de número que saiu', async () => {
    expect((await editarProgressivoAction(edicao())).error).toBeNull()
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({
      status: 'pausada', nome: 'Prog editado', conexao_id: NUMERO_2, conexao_ids: [NUMERO_2], modelo_id: MODELO, passos: [texto, imagem(CONTA)],
      prog_inicio: 3, prog_maximo: 30, prog_dia: 4, janela_inicio: '10:00', janela_fim: '17:00', total_destinatarios: 4,
    })
    expect(db.linhas('campanha_destinatarios').map(d => [d.ordem, d.celular, d.nome, d.status, d.conexao_id, d.agendado_para])).toEqual([
      [0, '5521900000000', 'C0', 'enviado', NUMERO, null],     // histórico intacto (e não volta para a fila)
      [1, '5521900000001', 'C1 novo nome', 'pendente', null, null], // estava agendado no número que saiu
      [2, '5521900000002', null, 'pendente', null, null],          // linha sem nome = nome apagado
      [4, '5521911112222', 'Nova', 'pendente', undefined, undefined], // novo no fim da fila
    ])
  })

  it('quem fica no mesmo número mantém o horário de hoje; "Salvar e retomar" volta a enviar', async () => {
    expect((await editarProgressivoAction(edicao({ conexaoIds: [NUMERO, NUMERO_2], retomar: true }))).error).toBeNull()
    expect(db.linhas('campanha_destinatarios').find(d => d.celular === '5521900000001')).toMatchObject({ conexao_id: NUMERO, agendado_para: hoje })
    expect(db.linhas('campanhas_wa')[0].status).toBe('enviando')
  })

  it('salvar pausado aceita número desconectado; retomar não', async () => {
    db.linhas('conexoes')[1].status = 'desconectado'
    expect((await editarProgressivoAction(edicao({ retomar: true }))).error).toMatch(/não está conectado/)
    expect(db.linhas('campanhas_wa')[0].status).toBe('pausada')
    expect((await editarProgressivoAction(edicao())).error).toBeNull()
  })

  it('não edita em andamento, de outra conta, nem lista só com quem já recebeu', async () => {
    expect((await editarProgressivoAction(edicao({ lista: '5521900000000' }))).error).toMatch(/Reiniciar/)
    db.linhas('campanhas_wa')[0].status = 'enviando'
    expect((await editarProgressivoAction(edicao())).error).toMatch(/Pause/)
    expect((await editarProgressivoAction(edicao({ campanhaId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }))).error).toBe('Disparo não encontrado.')
    expect((await editarProgressivoAction(edicao({ conexaoIds: [NUMERO_OUTRA] }))).error).toMatch(/Pause|não encontrado/)
    expect(db.linhas('campanha_destinatarios')).toHaveLength(4)
  })
})

describe('agendar disparo em massa', () => {
  const CAMP = '12121212-1212-4212-8212-121212121212'
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T13:00:00Z')) // 10:00 em Brasília
    db.linhas('campanhas_wa').push({
      id: CAMP, conta_id: CONTA, nome: 'Natal', status: 'rascunho', tipo: 'normal', modelo_id: MODELO, passos: [texto],
      conexao_id: NUMERO, total_destinatarios: 0,
    })
  })
  afterEach(() => { vi.useRealTimers() })

  it('agenda no horário de Brasília e pode reagendar; editar continua liberado até a hora', async () => {
    await adicionarDestinatariosAction(CAMP, [], [{ nome: 'Maria', celular: '21999990001' }])
    const r = await agendarCampanhaAction(CAMP, '2026-12-24', '09:30')
    expect(r).toEqual({ error: null, agendadoPara: '2026-12-24T12:30:00.000Z' })
    expect(db.linhas('campanhas_wa')[0]).toMatchObject({ status: 'agendada', agendado_para: '2026-12-24T12:30:00.000Z' })

    expect((await salvarListaRascunhoAction(CAMP, [], [{ nome: 'Maria', celular: '21999990001' }, { nome: 'João', celular: '21999990002' }])).error).toBeNull()
    expect(db.linhas('campanha_destinatarios')).toHaveLength(2)
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '14:00')).agendadoPara).toBe('2026-12-24T17:00:00.000Z')
  })

  it('recusa horário passado, mais de um ano, sem contatos, já em andamento, progressivo e de outra conta', async () => {
    expect((await agendarCampanhaAction(CAMP, '2026-12-18', '09:00')).error).toMatch(/ainda não passou/)
    expect((await agendarCampanhaAction(CAMP, '2028-01-01', '09:00')).error).toMatch(/um ano/)
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '25:00')).error).toMatch(/inválido/)
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '09:00')).error).toMatch(/Nenhum destinatário/)
    db.linhas('campanhas_wa')[0].total_destinatarios = 3
    db.linhas('campanhas_wa')[0].status = 'enviando'
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '09:00')).error).toMatch(/em andamento/)
    db.linhas('campanhas_wa')[0].status = 'rascunho'
    db.linhas('campanhas_wa')[0].tipo = 'progressivo'
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '09:00')).error).toMatch(/progressivo/)
    db.linhas('campanhas_wa')[0].conta_id = OUTRA
    expect((await agendarCampanhaAction(CAMP, '2026-12-24', '09:00')).error).toBe('Campanha não encontrada.')
  })
})

describe('modelos (/wa-templates)', () => {
  it('cria com a sequência validada e o primeiro texto como resumo', async () => {
    const r = await criarModeloAction({ nome: 'Novo', passos: [imagem(CONTA), { ...texto, variacoes: ['Olá {{nome}}', ''] }] })
    expect(r.error).toBeNull()
    const m = db.linhas('modelos_wa').find(x => x.nome === 'Novo')
    expect(m).toMatchObject({ conta_id: CONTA, corpo: 'Oi {{nome}}', status: 'aprovado' })
    expect(m?.passos).toEqual([imagem(CONTA), { ...texto, variacoes: ['Olá {{nome}}'] }])
  })

  it('recusa mídia de outra conta, caixinha vazia, mídia sem arquivo e mais de 10 mensagens', async () => {
    expect((await criarModeloAction({ nome: 'X', passos: [imagem(OUTRA)] })).error).toMatch(/mídia inválido/)
    expect((await criarModeloAction({ nome: 'X', passos: [{ ...texto, texto: '  ' }] })).error).toMatch(/vazia/)
    expect((await criarModeloAction({ nome: 'X', passos: [{ ...imagem(CONTA), caminho: '' }] })).error).toMatch(/arquivo/)
    expect((await criarModeloAction({ nome: 'X', passos: Array(11).fill(texto) })).error).toMatch(/10/)
    expect((await criarModeloAction({ nome: 'X', passos: [{ ...texto, digitacao_seg: 121 }] })).error).not.toBeNull()
    expect(db.linhas('modelos_wa').some(m => m.nome === 'X')).toBe(false)
  })

  it('não altera modelo de outra conta', async () => {
    const r = await atualizarModeloAction(MODELO_OUTRA, { nome: 'Invadido', passos: [texto] })
    expect(r.error).toBe('Modelo não encontrado.')
    expect(db.linhas('modelos_wa').find(m => m.id === MODELO_OUTRA)?.nome).toBe('Da outra conta')
  })

  it('não exclui modelo lido por um disparo antigo (sem cópia) ainda em andamento', async () => {
    db.linhas('campanhas_wa').push({ id: 'c1', conta_id: CONTA, modelo_id: MODELO_ANTIGO, passos: null, status: 'enviando' })
    expect((await excluirModeloAction(MODELO_ANTIGO)).error).toMatch(/disparo em andamento/)
    expect(db.linhas('modelos_wa').some(m => m.id === MODELO_ANTIGO)).toBe(true)
  })

  it('exclui modelo cujos disparos já têm a própria cópia', async () => {
    db.linhas('campanhas_wa').push({ id: 'c2', conta_id: CONTA, modelo_id: MODELO, passos: [texto], status: 'enviando' })
    expect((await excluirModeloAction(MODELO)).error).toBeNull()
    expect(db.linhas('modelos_wa').some(m => m.id === MODELO)).toBe(false)
  })
})

describe('relatório do disparo', () => {
  const CAMP = '66666666-6666-4666-8666-666666666666'
  const CAMP_OUTRA = '77777777-7777-4777-8777-777777777777'
  beforeEach(() => {
    db.linhas('campanhas_wa').push({ id: CAMP, conta_id: CONTA, nome: 'D' }, { id: CAMP_OUTRA, conta_id: OUTRA, nome: 'X' })
    db.linhas('campanha_destinatarios').push(
      { campanha_id: CAMP, conta_id: CONTA, ordem: 1, nome: 'B', celular: '5521999990002', status: 'falhou', enviado_em: null, erro: 'sem WhatsApp', aviso: null },
      { campanha_id: CAMP, conta_id: CONTA, ordem: 0, nome: 'A', celular: '5521999990001', status: 'enviado', enviado_em: '2026-10-26T13:00:00Z', erro: null, aviso: 'x' },
      { campanha_id: CAMP_OUTRA, conta_id: OUTRA, ordem: 0, nome: 'Z', celular: '5521999990009', status: 'enviado', enviado_em: null, erro: null, aviso: null },
    )
  })

  it('traz contato por contato, na ordem da lista', async () => {
    const r = await relatorioCampanhaAction(CAMP)
    expect(r.error).toBeNull()
    expect(r.linhas?.map(l => [l.nome, l.status])).toEqual([['A', 'enviado'], ['B', 'falhou']])
  })

  it('disparo de OUTRA conta: "não encontrado", sem nenhum contato', async () => {
    const r = await relatorioCampanhaAction(CAMP_OUTRA)
    expect(r).toEqual({ error: 'Disparo não encontrado.' })
  })
})