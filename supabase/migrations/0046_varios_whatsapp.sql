-- Vários WhatsApps por conta (pedido do Felippe, 2026-11-17): cada número tem um nome editável,
-- e cada função (disparo, extração de grupo, agendamento, chatbot) escolhe por qual número roda.
-- Decisões dele:
--   - Lembretes de cobrança, "Cobrar agora", confirmação de pagamento e boas-vindas saem pelo
--     número PRINCIPAL da conta (um por conta). Principal desconectado = cobranças esperam na fila.
--   - Quantos números cada conta pode ter: contas.limite_whatsapps, editado no painel admin (padrão 1).
--   - Automação do chatbot vale para um número ou para todos (conexao_id null = todos); a conversa
--     de cada pessoa é separada por número.
-- O que já existe fica preso ao número atual da conta, que vira o principal: nada muda no que já
-- está rodando. Instância uazapi: o número atual mantém o nome antigo ("quita" + 10 do conta_id);
-- números novos usam o nome gravado em instancia_nome na criação.

-- ── contas: limite de números ───────────────────────────────────────────────
alter table public.contas
  add column if not exists limite_whatsapps integer not null default 1 check (limite_whatsapps between 1 and 20);

-- ── conexoes: várias por conta ──────────────────────────────────────────────
alter table public.conexoes drop constraint if exists conexoes_conta_id_key;

alter table public.conexoes
  add column if not exists nome           text not null default 'WhatsApp' check (length(btrim(nome)) between 1 and 40),
  add column if not exists principal      boolean not null default false,
  add column if not exists instancia_nome text check (instancia_nome is null or instancia_nome ~ '^[a-z0-9]{6,40}$');

update public.conexoes
   set principal = true,
       instancia_nome = 'quita' || left(replace(conta_id::text, '-', ''), 10)
 where instancia_nome is null;

alter table public.conexoes alter column instancia_nome set not null;

-- Nome da instância é global na uazapi: dois números (de qualquer conta) nunca com o mesmo.
create unique index if not exists conexoes_instancia_nome_uniq on public.conexoes (instancia_nome);
-- No máximo um principal por conta.
create unique index if not exists conexoes_principal_por_conta on public.conexoes (conta_id) where principal;
create index if not exists conexoes_conta_idx on public.conexoes (conta_id, created_at);

-- Limite de números por conta, no banco (a tela também confere, mas aqui não tem como furar).
-- Trava a linha da conta para dois "Adicionar número" simultâneos não passarem do limite juntos.
create or replace function public.conexoes_respeita_limite()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  limite integer;
  atuais integer;
begin
  select limite_whatsapps into limite from public.contas where id = new.conta_id for update;
  select count(*) into atuais from public.conexoes where conta_id = new.conta_id;
  if atuais >= coalesce(limite, 1) then
    raise exception 'limite_whatsapps: a conta já tem % número(s), o limite é %', atuais, coalesce(limite, 1)
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_conexoes_limite on public.conexoes;
create trigger trg_conexoes_limite before insert on public.conexoes
  for each row execute function public.conexoes_respeita_limite();

-- O navegador só LÊ a conexão (tela /conexao em tempo real); toda escrita é do servidor
-- (service role, depois de getConta()). Antes a policy era "for all": o dono podia gravar
-- instancia_nome/token direto pela API e apontar para a instância de outra conta.
drop policy if exists conx_all on public.conexoes;
create policy conx_sel on public.conexoes for select using (conta_id = public.conta_do_usuario());

-- ── Quem usa qual número ────────────────────────────────────────────────────
-- on delete set null: remover um número não apaga histórico. A tela só deixa remover número sem
-- disparo em andamento nem agendamento pendente; registro sem número não é enviado pelo cron.
alter table public.campanhas_wa
  add column if not exists conexao_id uuid references public.conexoes(id) on delete set null;
alter table public.envios_agendados
  add column if not exists conexao_id uuid references public.conexoes(id) on delete set null;
-- Automação: null = responde em todos os números da conta.
alter table public.bot_fluxos
  add column if not exists conexao_id uuid references public.conexoes(id) on delete set null;
alter table public.bot_conversas
  add column if not exists conexao_id uuid references public.conexoes(id) on delete set null;

update public.campanhas_wa c set conexao_id = x.id
  from public.conexoes x where x.conta_id = c.conta_id and x.principal and c.conexao_id is null;
update public.envios_agendados e set conexao_id = x.id
  from public.conexoes x where x.conta_id = e.conta_id and x.principal and e.conexao_id is null;
-- Automações existentes continuam só no número de hoje (adicionar um 2º número não muda nada nelas).
update public.bot_fluxos f set conexao_id = x.id
  from public.conexoes x where x.conta_id = f.conta_id and x.principal and f.conexao_id is null;
update public.bot_conversas b set conexao_id = x.id
  from public.conexoes x where x.conta_id = b.conta_id and x.principal and b.conexao_id is null;

-- Conversa: uma por contato EM CADA número (sem número = de um número removido).
alter table public.bot_conversas drop constraint if exists bot_conversas_conta_id_celular_key;
create unique index if not exists bot_conversas_conta_conexao_celular_uniq
  on public.bot_conversas (conta_id, conexao_id, celular) nulls not distinct;

-- Filas do cron agora são por número.
create index if not exists campanhas_wa_conexao_enviando_idx on public.campanhas_wa (conexao_id) where status = 'enviando';
create index if not exists envios_agendados_conexao_fila_idx on public.envios_agendados (conexao_id, agendado_para) where status = 'pendente';
