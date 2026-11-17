// Migration 0046 (vários WhatsApps por conta), no Postgres real com as migrations do projeto:
// limite por conta, um principal por conta, nome de instância único, o navegador só lê a
// conexão (escrita só pelo servidor) e conversa do robô separada por número.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { criarBanco, criarConta, type BancoTeste } from './helpers/pg-supabase'

let db: BancoTeste
let contaA: string, contaB: string, donoA: string, donoB: string

const inserirNumero = (conta: string, instancia: string, principal = false) =>
  db.sql<{ id: string }>(
    `insert into public.conexoes (conta_id, nome, principal, instancia_nome) values ($1, 'N', $2, $3) returning id`,
    [conta, principal, instancia],
  )
const tentar = (p: Promise<unknown>) => p.then(() => 'aceitou', (e: Error) => `recusou: ${e.message}`)

beforeAll(async () => {
  db = await criarBanco()
  ;({ contaId: contaA, donoId: donoA } = await criarConta(db, 'A'))
  ;({ contaId: contaB, donoId: donoB } = await criarConta(db, 'B'))
})
afterAll(() => db.fechar())

describe('limite de números por conta', () => {
  it('conta nasce com limite 1: o 2º número é recusado; com limite 3 cabem 3', async () => {
    expect((await db.sql(`select limite_whatsapps from public.contas where id = $1`, [contaA])).rows[0]).toEqual({ limite_whatsapps: 1 })
    await inserirNumero(contaA, 'cbxaaaa000001', true)
    expect(await tentar(inserirNumero(contaA, 'cbxaaaa000002'))).toMatch(/limite_whatsapps/)

    await db.sql(`update public.contas set limite_whatsapps = 3 where id = $1`, [contaA])
    await inserirNumero(contaA, 'cbxaaaa000002')
    await inserirNumero(contaA, 'cbxaaaa000003')
    expect(await tentar(inserirNumero(contaA, 'cbxaaaa000004'))).toMatch(/limite_whatsapps/)
    expect((await db.sql(`select count(*)::int as n from public.conexoes where conta_id = $1`, [contaA])).rows[0]).toEqual({ n: 3 })
  })

  it('limite fora de 1..20 é recusado', async () => {
    expect(await tentar(db.sql(`update public.contas set limite_whatsapps = 0 where id = $1`, [contaB]))).toMatch(/recusou/)
    expect(await tentar(db.sql(`update public.contas set limite_whatsapps = 21 where id = $1`, [contaB]))).toMatch(/recusou/)
  })
})

describe('regras do número', () => {
  it('no máximo um principal por conta', async () => {
    expect(await tentar(db.sql(`update public.conexoes set principal = true where conta_id = $1`, [contaA]))).toMatch(/recusou/)
  })

  it('nome da instância é único na plataforma (outra conta não pega o mesmo)', async () => {
    expect(await tentar(inserirNumero(contaB, 'cbxaaaa000001', true))).toMatch(/recusou/)
  })

  it('nome do número: vazio ou com mais de 40 caracteres é recusado', async () => {
    expect(await tentar(db.sql(`update public.conexoes set nome = '  ' where conta_id = $1`, [contaA]))).toMatch(/recusou/)
    expect(await tentar(db.sql(`update public.conexoes set nome = $2 where conta_id = $1`, [contaA, 'x'.repeat(41)]))).toMatch(/recusou/)
  })
})

describe('isolamento e escrita só pelo servidor', () => {
  it('o dono lê os números da conta dele; o de outra conta não vê nenhum', async () => {
    expect((await db.como(donoA).query(`select id from public.conexoes`)).rows).toHaveLength(3)
    expect((await db.como(donoB).query(`select id from public.conexoes`)).rows).toHaveLength(0)
  })

  it('o navegador não grava: nem o próprio dono cria, altera ou apaga número', async () => {
    expect((await db.como(donoA).tentar(
      `insert into public.conexoes (conta_id, nome, instancia_nome) values ($1, 'X', 'cbxinvasor0001')`, [contaA])).ok).toBe(false)
    expect((await db.como(donoA).query(`update public.conexoes set instancia_nome = 'cbxoutra000001' returning id`)).rows).toHaveLength(0)
    expect((await db.como(donoA).query(`delete from public.conexoes returning id`)).rows).toHaveLength(0)
  })
})

describe('conversa do robô por número', () => {
  it('a mesma pessoa tem uma conversa em cada número; repetida no mesmo número é recusada', async () => {
    const [n1, n2] = (await db.sql<{ id: string }>(`select id from public.conexoes where conta_id = $1 order by created_at limit 2`, [contaA])).rows
    await db.sql(`insert into public.bot_conversas (conta_id, conexao_id, celular) values ($1, $2, '5521999990001')`, [contaA, n1.id])
    await db.sql(`insert into public.bot_conversas (conta_id, conexao_id, celular) values ($1, $2, '5521999990001')`, [contaA, n2.id])
    expect(await tentar(db.sql(`insert into public.bot_conversas (conta_id, conexao_id, celular) values ($1, $2, '5521999990001')`, [contaA, n1.id]))).toMatch(/recusou/)
  })

  it('remover o número não apaga a conversa nem o disparo (ficam sem número)', async () => {
    const n = (await inserirNumero(contaB, 'cbxbbbb000001', true)).rows[0].id
    const cv = (await db.sql<{ id: string }>(`insert into public.bot_conversas (conta_id, conexao_id, celular) values ($1, $2, '5521999990002') returning id`, [contaB, n])).rows[0].id
    const cp = (await db.sql<{ id: string }>(`insert into public.campanhas_wa (conta_id, nome, conexao_id) values ($1, 'D', $2) returning id`, [contaB, n])).rows[0].id
    await db.sql(`delete from public.conexoes where id = $1`, [n])
    expect((await db.sql(`select conexao_id from public.bot_conversas where id = $1`, [cv])).rows).toEqual([{ conexao_id: null }])
    expect((await db.sql(`select conexao_id from public.campanhas_wa where id = $1`, [cp])).rows).toEqual([{ conexao_id: null }])
  })
})
