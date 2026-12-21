-- Renovação no painel IPTV ao dar baixa (pedido do Felippe, 2026-12-21). Só para a conta
-- definida em PAINEL_IPTV_CONTA_ID (lib/painel-iptv/config.ts): o painel é um só e as
-- credenciais ficam em variáveis de ambiente, não por conta. Diferente da LookDefense removida
-- na 0035: aqui a renovação nunca é automática — o modal de baixa pergunta quantos meses.

-- Usuário (login) do cliente no painel. Vazio = cliente fora do painel, baixa como sempre foi.
alter table public.clientes
  add column if not exists usuario_painel text
    check (usuario_painel is null or (length(usuario_painel) between 1 and 60 and usuario_painel !~ '\s'));

-- Uma linha por parcela paga com renovação pedida. O unique em parcela_id é a trava contra
-- renovar duas vezes (gastar 2 créditos) num clique duplo ou numa nova tentativa simultânea.
create table if not exists public.renovacoes_painel (
  id                 uuid primary key default gen_random_uuid(),
  conta_id           uuid not null references public.contas(id) on delete cascade,
  cliente_id         uuid not null references public.clientes(id) on delete cascade,
  parcela_id         uuid not null unique references public.parcelas(id) on delete cascade,
  usuario_painel     text not null,
  meses              smallint not null check (meses between 1 and 12),
  status             text not null default 'processando'
                       check (status in ('processando', 'renovado', 'falhou')),
  erro               text check (erro is null or length(erro) <= 500),
  -- Vencimento no painel antes e depois. O "antes" deixa uma nova tentativa perceber que a
  -- anterior renovou mesmo tendo dado erro de rede, e não gastar o crédito de novo.
  vencimento_antes   timestamptz,
  vencimento_painel  timestamptz,
  criado_em          timestamptz not null default now(),
  atualizado_em      timestamptz not null default now()
);
create index if not exists renovacoes_painel_cliente_idx on public.renovacoes_painel (conta_id, cliente_id, criado_em desc);

alter table public.renovacoes_painel enable row level security;
alter table public.renovacoes_painel force row level security;
create policy renovacoes_painel_sel on public.renovacoes_painel for select using (conta_id = public.conta_do_usuario());
create policy renovacoes_painel_ins on public.renovacoes_painel for insert with check (conta_id = public.conta_do_usuario());
create policy renovacoes_painel_upd on public.renovacoes_painel for update using (conta_id = public.conta_do_usuario())
  with check (conta_id = public.conta_do_usuario());
