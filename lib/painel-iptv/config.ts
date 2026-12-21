// Configuração da renovação no painel IPTV. Uma única conta do Cobranx usa (a do Felippe):
// PAINEL_IPTV_CONTA_ID diz qual. Credenciais só em variável de ambiente, nunca no banco nem no git.
// Só importar em código de servidor (server actions / route handlers).

const URL_PAINEL = 'https://acessopainel2.com/manager-api'

// Nome do parâmetro de meses na action=renew. NÃO confirmado (ver api.ts): é o palpite a validar
// no primeiro teste real. Se o teste mostrar outro nome, trocar aqui.
export const PARAM_MESES_RENOVACAO = 'months'

export const MESES_RENOVACAO_MAX = 12

// A conta usa o painel? Decide se o campo "usuário no painel" e a pergunta de meses aparecem.
export function painelHabilitadoPara(contaId: string): boolean {
  const alvo = process.env.PAINEL_IPTV_CONTA_ID?.trim()
  return !!alvo && alvo === contaId
    && !!process.env.PAINEL_IPTV_APP_KEY && !!process.env.PAINEL_IPTV_USUARIO && !!process.env.PAINEL_IPTV_SENHA
}

// Chamar action=renew de verdade? Desligado até o parâmetro de meses ser confirmado num teste real.
export function renovacaoLigada(): boolean {
  return process.env.PAINEL_IPTV_RENOVACAO_LIGADA === 'true'
}

export function configPainel() {
  const appKey  = process.env.PAINEL_IPTV_APP_KEY?.trim()
  const usuario = process.env.PAINEL_IPTV_USUARIO?.trim()
  const senha   = process.env.PAINEL_IPTV_SENHA
  if (!appKey || !usuario || !senha) throw new Error('Credenciais do painel IPTV ausentes (PAINEL_IPTV_*).')
  return { url: URL_PAINEL, appKey, usuario, senha }
}
