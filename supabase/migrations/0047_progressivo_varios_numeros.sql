-- Disparo progressivo por vários números (pedido do Felippe, 2026-11-17): marca 2+ WhatsApps e
-- a cota do dia vale PARA CADA número ("começa com 5" = 5 por um e 5 pelo outro; amanhã 6 e 6…).
-- A lista é uma só: no planejamento do dia cada contato ganha o horário E o número que vai enviar.
--   - campanhas_wa.conexao_ids: os números do disparo (conexao_id continua = o primeiro, para o
--     que já lê essa coluna). Sem FK em array: a ação confere que todos são da conta, e a tela não
--     deixa remover número usado por disparo em andamento.
--   - campanha_destinatarios.conexao_id: o número que vai enviar / enviou aquele contato. É por ele
--     que o robô (/chatbot) sabe por qual número a resposta ao disparo chega.
-- Depende da 0046 (conexao_id em campanhas_wa).

alter table public.campanhas_wa
  add column if not exists conexao_ids uuid[] not null default '{}' check (cardinality(conexao_ids) <= 20);

update public.campanhas_wa set conexao_ids = array[conexao_id]
 where conexao_id is not null and cardinality(conexao_ids) = 0;

alter table public.campanha_destinatarios
  add column if not exists conexao_id uuid references public.conexoes(id) on delete set null;

-- Contatos já planejados (progressivo em andamento) e já enviados ficam com o número do disparo.
update public.campanha_destinatarios d set conexao_id = c.conexao_id
  from public.campanhas_wa c
 where c.id = d.campanha_id and d.conexao_id is null and c.conexao_id is not null
   and (d.agendado_para is not null or d.status = 'enviado');

-- Fila de cada número no progressivo: pendentes já agendados daquele número.
create index if not exists campanha_destinatarios_conexao_fila_idx
  on public.campanha_destinatarios (campanha_id, conexao_id, agendado_para) where status = 'pendente';
