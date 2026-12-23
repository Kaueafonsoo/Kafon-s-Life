-- GRANA — jogo, parte 3 de 4: LIGA o jogo (gatilhos nas tabelas do app). O app não precisa mudar nada.
-- Cada gatilho engole o próprio erro: se algo do jogo falhar, o lançamento da pessoa é salvo do mesmo jeito.
-- O dia em que você roda isto é o "início do jogo" de quem já usa o app. Não há XP retroativo.

begin;

create or replace function public.jogo_gat_lancamentos_novos() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r record;
  origem text;
begin
  begin
    for r in
      select n.user_id,
             case when n.serie_id is null then 'lanc:' || n.id else 'serie:' || n.serie_id end as grupo,
             bool_or(n.cartao_id is not null) as no_cartao
      from novos n where n.import_id is null
      group by 1, 2
    loop
      if r.no_cartao and jogo_param('cartao_anotacao_pontua') <> 1 then
        -- compra no cartão não dá ponto (a ação premiada é pagar a fatura)
        if jogo_param('cartao_conta_como_presenca') = 1 then
          perform jogo_registrar(r.user_id, 'presenca', 'cartao:' || r.grupo, null, r.grupo);
        end if;
      else
        if not exists (select 1 from lancamentos l
                       where l.user_id = r.user_id and l.import_id is null and l.cartao_id is null
                         and l.id not in (select id from novos)) then
          perform jogo_registrar(r.user_id, 'primeiro_lancamento', 'vida', null, r.grupo);
        end if;
        perform jogo_registrar(r.user_id, 'lancamento', r.grupo, null, r.grupo);
      end if;
    end loop;

    -- importação de extrato: só os pontos da semana, nunca por linha
    for r in select distinct n.user_id from novos n where n.import_id is not null loop
      origem := 'importacao:' || jogo_dia(r.user_id);
      perform jogo_registrar(r.user_id, 'importar_extrato', 'semana:' || date_trunc('week', jogo_dia(r.user_id))::date);
      perform jogo_registrar(r.user_id, 'presenca', origem);
    end loop;
  exception when others then
    raise warning 'jogo (lançamentos novos): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_conta_paga() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    if jogo_dia(new.user_id) <= old.data then -- vencimento = a data que o lançamento tinha
      perform jogo_registrar(new.user_id, 'conta_paga_em_dia', 'conta:' || new.id, null, 'lanc:' || new.id);
    else
      perform jogo_registrar(new.user_id, 'presenca', 'paga:' || new.id);
    end if;
  exception when others then
    raise warning 'jogo (conta paga): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_lancamento_apagado() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    perform jogo_cancelar(old.user_id, 'lanc:' || old.id);
    -- parcelado/recorrente: o ponto do cadastro só cai quando a série inteira some
    if old.serie_id is not null and not exists (select 1 from lancamentos where serie_id = old.serie_id and user_id = old.user_id) then
      perform jogo_cancelar(old.user_id, 'serie:' || old.serie_id);
    end if;
  exception when others then
    raise warning 'jogo (lançamento apagado): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_metas() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  guardado numeric;
begin
  begin
    if tg_op = 'INSERT' then
      perform jogo_registrar(new.user_id, 'presenca', 'meta-nova:' || new.id);
      return null;
    end if;
    guardado := new.valor_atual - old.valor_atual;
    if guardado >= jogo_param('guardar_meta_minimo') then
      perform jogo_registrar(new.user_id, 'guardar_em_meta', new.id || ':' || jogo_dia(new.user_id));
    elsif guardado > 0 then
      perform jogo_registrar(new.user_id, 'presenca', 'meta:' || new.id || ':' || jogo_dia(new.user_id));
    end if;
    -- batida = chegou lá guardando (baixar o alvo ou já nascer completa não vale)
    if guardado > 0 and new.valor_meta >= jogo_param('meta_batida_valor_minimo')
       and new.valor_atual >= new.valor_meta and old.valor_atual < old.valor_meta then
      perform jogo_registrar(new.user_id, 'meta_batida', new.id::text);
    end if;
  exception when others then
    raise warning 'jogo (metas): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_contas() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  nome_padrao text;
begin
  begin
    select valor into nome_padrao from jogo_parametros where chave = 'conta_padrao_nome';
    -- a conta que o app cria sozinho não é uma ação da pessoa
    if new.nome = nome_padrao and new.tipo = 'corrente' and new.saldo_inicial = 0 then return null; end if;
    if not exists (select 1 from contas c where c.user_id = new.user_id and c.id <> new.id
                     and not (c.nome = nome_padrao and c.tipo = 'corrente' and c.saldo_inicial = 0)) then
      perform jogo_registrar(new.user_id, 'primeira_conta', 'vida');
    else
      perform jogo_registrar(new.user_id, 'presenca', 'conta-nova:' || new.id);
    end if;
  exception when others then
    raise warning 'jogo (contas): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_cartoes() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    if not exists (select 1 from cartoes c where c.user_id = new.user_id and c.id <> new.id) then
      perform jogo_registrar(new.user_id, 'primeiro_cartao', 'vida');
    else
      perform jogo_registrar(new.user_id, 'presenca', 'cartao-novo:' || new.id);
    end if;
  exception when others then
    raise warning 'jogo (cartões): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_faturas() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  dia_vence int;
  mes date;
  vencimento date;
begin
  begin
    select dia_vencimento into dia_vence from cartoes where id = new.cartao_id and user_id = new.user_id;
    mes := (new.referencia || '-01')::date;
    -- mesma regra do app (js/faturas.js): dia 29 a 31 em mês curto vale o último dia
    vencimento := mes + (least(dia_vence, extract(day from mes + interval '1 month - 1 day')::int) - 1);
    -- precisa: paga e registrada até o vencimento, com compras dentro e sem ser de um futuro distante
    if new.valor_pago > 0 and new.pago_em <= vencimento and jogo_dia(new.user_id) <= vencimento
       and vencimento <= jogo_dia(new.user_id) + jogo_param('fatura_vencimento_max_dias')::int
       and exists (select 1 from lancamentos l where l.user_id = new.user_id
                     and l.cartao_id = new.cartao_id and l.fatura_ref = new.referencia) then
      perform jogo_registrar(new.user_id, 'fatura_paga_em_dia', new.cartao_id || ':' || new.referencia);
    else
      perform jogo_registrar(new.user_id, 'presenca', 'fatura:' || new.cartao_id || ':' || new.referencia);
    end if;
  exception when others then
    raise warning 'jogo (faturas): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_orcamentos() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    if tg_op = 'UPDATE' then
      if new.valor_planejado = old.valor_planejado then return null; end if;
    end if;
    perform jogo_registrar(new.user_id, 'presenca', 'orcamento:' || jogo_dia(new.user_id));
    if (select count(*) from orcamentos where user_id = new.user_id and valor_planejado > 0)
       >= jogo_param('orcamento_min_categorias') then
      perform jogo_registrar(new.user_id, 'orcamento_do_mes', 'mes:' || to_char(jogo_dia(new.user_id), 'YYYY-MM'));
    end if;
  exception when others then
    raise warning 'jogo (orçamentos): %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.jogo_gat_transferencias() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    perform jogo_registrar(new.user_id, 'presenca', 'transferencia:' || new.id);
  exception when others then
    raise warning 'jogo (transferências): %', sqlerrm;
  end;
  return null;
end $$;

/** Quem entra depois ganha a linha no primeiro login (o app cria a config): a carência conta daí. */
create or replace function public.jogo_gat_config() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  begin
    perform jogo_garantir_usuario(new.user_id);
  exception when others then
    raise warning 'jogo (config): %', sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists jogo_lancamentos_novos on public.lancamentos;
create trigger jogo_lancamentos_novos after insert on public.lancamentos
  referencing new table as novos for each statement execute function public.jogo_gat_lancamentos_novos();

drop trigger if exists jogo_conta_paga on public.lancamentos;
create trigger jogo_conta_paga after update of status on public.lancamentos for each row
  when (old.status = 'pendente' and new.status = 'pago' and new.tipo = 'despesa' and new.cartao_id is null)
  execute function public.jogo_gat_conta_paga();

drop trigger if exists jogo_lancamento_apagado on public.lancamentos;
create trigger jogo_lancamento_apagado after delete on public.lancamentos
  for each row execute function public.jogo_gat_lancamento_apagado();

drop trigger if exists jogo_metas on public.metas;
create trigger jogo_metas after insert or update of valor_atual on public.metas
  for each row execute function public.jogo_gat_metas();

drop trigger if exists jogo_contas on public.contas;
create trigger jogo_contas after insert on public.contas
  for each row execute function public.jogo_gat_contas();

drop trigger if exists jogo_cartoes on public.cartoes;
create trigger jogo_cartoes after insert on public.cartoes
  for each row execute function public.jogo_gat_cartoes();

drop trigger if exists jogo_faturas on public.faturas;
create trigger jogo_faturas after insert on public.faturas
  for each row execute function public.jogo_gat_faturas();

drop trigger if exists jogo_orcamentos on public.orcamentos;
create trigger jogo_orcamentos after insert or update on public.orcamentos
  for each row execute function public.jogo_gat_orcamentos();

drop trigger if exists jogo_transferencias on public.transferencias;
create trigger jogo_transferencias after insert on public.transferencias
  for each row execute function public.jogo_gat_transferencias();

drop trigger if exists jogo_config on public.config;
create trigger jogo_config after insert on public.config
  for each row execute function public.jogo_gat_config();

do $$
declare
  f record;
begin
  for f in select p.oid::regprocedure as assinatura from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'jogo\_gat\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.assinatura);
  end loop;
end $$;

-- Quem já usa o app: começa hoje, com 0 XP (e 14 dias de carência).
insert into public.jogo_usuario (usuario, inicio_jogo, ultimo_dia_processado)
select id, public.jogo_dia(id), public.jogo_dia(id) - 1 from auth.users
on conflict (usuario) do nothing;

commit;
