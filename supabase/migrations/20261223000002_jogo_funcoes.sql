-- GRANA — jogo, parte 2 de 4: funções. Todas security definer com search_path fixo.
-- O app só pode chamar jogo_estado(). Todo o resto é do servidor (gatilhos e agendamento).

begin;

-- ===== apoio =====

/** Relógio do jogo. Existe separado para os testes poderem simular outros dias. */
create or replace function public.jogo_agora() returns timestamptz
language sql stable security definer set search_path = public, pg_temp
as $$ select now() $$;

create or replace function public.jogo_param(p_chave text) returns numeric
language sql stable security definer set search_path = public, pg_temp
as $$ select valor::numeric from jogo_parametros where chave = p_chave $$;

/** Fuso da pessoa; se estiver vazio ou inválido, America/Belem. */
create or replace function public.jogo_fuso(p_usuario uuid) returns text
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  f text;
begin
  select coalesce(nullif(fuso, ''), 'America/Belem') into f from config where user_id = p_usuario;
  if f is null then return 'America/Belem'; end if;
  perform now() at time zone f; -- dá erro se o nome não existir
  return f;
exception when invalid_parameter_value then
  return 'America/Belem';
end $$;

create or replace function public.jogo_dia(p_usuario uuid, p_quando timestamptz default null) returns date
language sql stable security definer set search_path = public, pg_temp
as $$ select (coalesce(p_quando, jogo_agora()) at time zone jogo_fuso(p_usuario))::date $$;

create or replace function public.jogo_nivel_de(p_xp int) returns int
language sql stable security definer set search_path = public, pg_temp
as $$ select coalesce(max(nivel), 1) from jogo_niveis where xp_minimo <= p_xp $$;

create or replace function public.jogo_garantir_usuario(p_usuario uuid) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  hoje date := jogo_dia(p_usuario);
begin
  insert into jogo_usuario (usuario, inicio_jogo, ultimo_dia_processado)
  values (p_usuario, hoje, hoje - 1)
  on conflict (usuario) do nothing;
end $$;

-- ===== pontos =====

/** Ajusta o nível depois de ganhar XP. Nível novo sobe na hora; nível perdido volta no máximo 1 por dia. */
create or replace function public.jogo_ajustar_nivel(p_usuario uuid, p_dia date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  u jogo_usuario;
  alvo int;
begin
  select * into u from jogo_usuario where usuario = p_usuario;
  alvo := jogo_nivel_de(u.xp_total);
  if alvo <= u.nivel or u.recuperou_nivel_em is not distinct from p_dia then
    return;
  end if;
  if u.nivel < u.nivel_maximo then
    update jogo_usuario set nivel = u.nivel + 1, recuperou_nivel_em = p_dia where usuario = p_usuario;
  else
    update jogo_usuario set nivel = alvo, nivel_maximo = alvo where usuario = p_usuario;
  end if;
end $$;

/** Escreve no livro-caixa respeitando ação ativa, limite e teto do dia.
    Devolve o XP dado (pode ser 0, quando o teto já encheu) ou null quando nada foi registrado. */
create or replace function public.jogo_pontuar(
  p_usuario uuid, p_acao text, p_referencia text, p_dia date, p_origem text default null, p_xp int default null)
returns int
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  a jogo_acoes;
  u jogo_usuario;
  semana date := date_trunc('week', p_dia)::date;
  qtd int;
  ganho int;
  teto int;
  usado int;
begin
  select * into a from jogo_acoes where codigo = p_acao;
  if not found or not a.ativa then return null; end if;
  if exists (select 1 from jogo_xp_eventos
             where usuario = p_usuario and acao = p_acao and referencia = p_referencia and cancelado_em is null) then
    return null;
  end if;

  if a.limite_tipo <> 'nenhum' and a.limite_qtd is not null then
    select count(*) into qtd from jogo_xp_eventos e
    where e.usuario = p_usuario and e.acao = p_acao and e.cancelado_em is null
      and case a.limite_tipo
            when 'vida' then true
            when 'dia' then e.dia_local = p_dia
            when 'semana' then e.semana_local = semana
            when 'mes' then date_trunc('month', e.dia_local) = date_trunc('month', p_dia)
            when 'por_item' then e.referencia = p_referencia
            when 'semana_por_item' then e.semana_local = semana
              and split_part(e.referencia, ':', 1) = split_part(p_referencia, ':', 1)
          end;
    if qtd >= a.limite_qtd then return null; end if;
  end if;

  ganho := a.xp;
  if p_xp is not null and a.xp_min is not null and a.xp_max is not null then
    ganho := least(greatest(p_xp, a.xp_min), a.xp_max);
  end if;

  select * into u from jogo_usuario where usuario = p_usuario;
  if u.dobro_no_dia is not distinct from p_dia
     and (a.conta_no_teto_diario or jogo_param('volta_dobra_fora_do_teto') = 1) then
    ganho := floor(ganho * jogo_param('volta_multiplicador'));
  end if;
  if a.conta_no_teto_diario then
    teto := case when u.dobro_no_dia is not distinct from p_dia then jogo_param('volta_teto') else jogo_param('teto_diario') end;
    select coalesce(sum(xp), 0) into usado from jogo_xp_eventos
    where usuario = p_usuario and dia_local = p_dia and no_teto and tipo = 'ganho' and cancelado_em is null;
    ganho := least(ganho, greatest(teto - usado, 0));
  end if;

  insert into jogo_xp_eventos (usuario, acao, xp, tipo, referencia, origem, no_teto, dia_local, semana_local)
  values (p_usuario, p_acao, ganho, 'ganho', p_referencia, p_origem, a.conta_no_teto_diario, p_dia, semana);
  update jogo_usuario set xp_total = xp_total + ganho where usuario = p_usuario;
  perform jogo_ajustar_nivel(p_usuario, p_dia);
  return ganho;
end $$;

-- ===== o dia passando =====

/** Fecha o mês: quem anotou receita e despesa e terminou com saldo positivo ganha "mês no azul".
    O saldo é o mesmo do Resumo: tudo que entrou menos tudo que saiu no mês (compra no cartão no dia da compra). */
create or replace function public.jogo_fechar_mes(p_usuario uuid, p_dia date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  receitas numeric;
  despesas numeric;
begin
  select coalesce(sum(valor) filter (where tipo = 'receita'), 0), coalesce(sum(valor) filter (where tipo = 'despesa'), 0)
    into receitas, despesas
  from lancamentos
  where user_id = p_usuario and data >= date_trunc('month', p_dia)::date and data <= p_dia;
  -- só para quem usou o app no mês: lançamentos repetidos sozinhos não premiam quem sumiu
  if receitas > 0 and despesas > 0 and receitas > despesas and exists (
       select 1 from jogo_xp_eventos e join jogo_acoes a on a.codigo = e.acao
       where e.usuario = p_usuario and e.tipo = 'ganho' and e.cancelado_em is null and a.conta_como_presenca
         and e.dia_local between date_trunc('month', p_dia)::date and p_dia) then
    perform jogo_pontuar(p_usuario, 'mes_no_azul', 'mes:' || to_char(p_dia, 'YYYY-MM'), p_dia);
  end if;
end $$;

/** Processa um dia que já acabou: conta os dias parados, muda o Grão, tira XP e fecha o mês. */
create or replace function public.jogo_fechar_dia(p_usuario uuid, p_dia date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  u jogo_usuario;
  teve_acao boolean;
  estagio int;
  perda int := 0;
  piso int;
begin
  select * into u from jogo_usuario where usuario = p_usuario;
  teve_acao := exists (
    select 1 from jogo_xp_eventos e join jogo_acoes a on a.codigo = e.acao
    where e.usuario = p_usuario and e.dia_local = p_dia and e.tipo = 'ganho' and e.cancelado_em is null and a.conta_como_presenca);

  if teve_acao then
    u.dias_parados := 0;
  elsif not u.modo_viagem then
    u.dias_parados := u.dias_parados + 1;
    estagio := case
      when u.dias_parados >= jogo_param('dia_seco') then 3
      when u.dias_parados >= jogo_param('dia_murcho') then 2
      when u.dias_parados >= jogo_param('dia_cansado') then 1
      else 0 end;
    if estagio > u.estagio_grao then
      u.estagio_grao := estagio;
      u.ultima_mudanca_estagio := p_dia;
    end if;
    if estagio > 0 then
      u.missao_ativa := false; -- parou de novo: a próxima volta começa outra missão
    end if;

    if p_dia >= u.inicio_jogo + jogo_param('carencia_dias')::int
       and not (u.nivel = 1 and u.xp_total < jogo_param('protege_nivel1_abaixo_xp')) then
      if u.dias_parados >= jogo_param('perda_forte_desde_dia') then
        perda := least(jogo_param('perda_forte_xp')::int, u.xp_total);
      elsif u.dias_parados >= jogo_param('perda_leve_desde_dia') then
        select xp_minimo into piso from jogo_niveis where nivel = u.nivel;
        perda := least(jogo_param('perda_leve_xp')::int, greatest(u.xp_total - coalesce(piso, 0), 0));
      end if;
    end if;
    if perda > 0 then
      insert into jogo_xp_eventos (usuario, acao, xp, tipo, referencia, dia_local, semana_local)
      values (p_usuario, 'perda_por_dias_parados', -perda, 'perda', 'dia:' || p_dia, p_dia, date_trunc('week', p_dia)::date);
      u.xp_total := u.xp_total - perda;
      u.xp_perdido_na_pausa := u.xp_perdido_na_pausa + perda;
      u.nivel := least(u.nivel, jogo_nivel_de(u.xp_total));
    end if;
  end if;

  update jogo_usuario set
    xp_total = u.xp_total, nivel = u.nivel, dias_parados = u.dias_parados, estagio_grao = u.estagio_grao,
    ultima_mudanca_estagio = u.ultima_mudanca_estagio, missao_ativa = u.missao_ativa,
    xp_perdido_na_pausa = u.xp_perdido_na_pausa, ultimo_dia_processado = p_dia
  where usuario = p_usuario;

  -- nível que ficou esperando ("1 por dia") sobe na virada para o dia seguinte
  perform jogo_ajustar_nivel(p_usuario, p_dia + 1);
  if p_dia = (date_trunc('month', p_dia) + interval '1 month - 1 day')::date then
    perform jogo_fechar_mes(p_usuario, p_dia);
  end if;
end $$;

/** Processa, um por um, os dias ainda não processados até p_dia (nunca o dia de hoje, que ainda não acabou).
    Rodar de novo não faz nada. Devolve quantos dias processou. */
create or replace function public.jogo_processar_dia(p_usuario uuid, p_dia date) returns int
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  d date;
  fim date;
  feitos int := 0;
begin
  select ultimo_dia_processado + 1 into d from jogo_usuario where usuario = p_usuario for update;
  if not found then return 0; end if;
  fim := least(p_dia, jogo_dia(p_usuario) - 1);
  while d <= fim loop
    perform jogo_fechar_dia(p_usuario, d);
    d := d + 1;
    feitos := feitos + 1;
  end loop;
  return feitos;
end $$;

/** Todo mundo, para o agendamento. O erro de uma pessoa não atrapalha as outras. */
create or replace function public.jogo_processar_todos() returns int
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r record;
  pessoas int := 0;
begin
  for r in select usuario from jogo_usuario loop
    begin
      perform jogo_processar_dia(r.usuario, jogo_dia(r.usuario) - 1);
      pessoas := pessoas + 1;
    exception when others then
      raise warning 'jogo: falha ao processar % — %', r.usuario, sqlerrm;
    end;
  end loop;
  return pessoas;
end $$;

-- ===== ações =====

/** O dia passa a ter ação: zera os dias parados e, se a pessoa está voltando, avança a Missão Reviver. */
create or replace function public.jogo_marcar_presenca(p_usuario uuid, p_dia date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  u jogo_usuario;
begin
  select * into u from jogo_usuario where usuario = p_usuario;
  if p_dia <= u.ultimo_dia_processado or u.ultima_acao_dia >= p_dia then return; end if;

  u.foto_do_dia := jsonb_build_object(
    'dia', p_dia, 'dias_parados', u.dias_parados, 'estagio_grao', u.estagio_grao,
    'ultima_mudanca_estagio', u.ultima_mudanca_estagio, 'missao_ativa', u.missao_ativa, 'missao_inicio', u.missao_inicio,
    'xp_perdido_na_pausa', u.xp_perdido_na_pausa, 'xp_devolvido', u.xp_devolvido, 'dobro_no_dia', u.dobro_no_dia,
    'ultima_acao_dia', u.ultima_acao_dia, 'nivel', u.nivel, 'nivel_maximo', u.nivel_maximo,
    'recuperou_nivel_em', u.recuperou_nivel_em);
  u.dias_parados := 0;

  if u.estagio_grao > 0 then
    if u.ultima_acao_dia is null then
      u.estagio_grao := 0; -- quem nunca agiu não está "voltando": começa feliz, sem missão
      u.ultima_mudanca_estagio := p_dia;
    else
      if not u.missao_ativa then
        u.missao_ativa := true;
        u.missao_inicio := p_dia;
        u.xp_devolvido := 0;
        u.dobro_no_dia := p_dia; -- primeiro dia de volta
      end if;
      if u.ultima_mudanca_estagio is null or u.ultima_mudanca_estagio < p_dia then
        u.estagio_grao := u.estagio_grao - 1;
        u.ultima_mudanca_estagio := p_dia;
      end if;
    end if;
  end if;

  update jogo_usuario set
    foto_do_dia = u.foto_do_dia, dias_parados = u.dias_parados, estagio_grao = u.estagio_grao,
    ultima_mudanca_estagio = u.ultima_mudanca_estagio, missao_ativa = u.missao_ativa, missao_inicio = u.missao_inicio,
    xp_devolvido = u.xp_devolvido, dobro_no_dia = u.dobro_no_dia, ultima_acao_dia = p_dia
  where usuario = p_usuario;
end $$;

/** Grão feliz de novo: devolve parte do XP perdido, uma vez só. */
create or replace function public.jogo_concluir_missao(p_usuario uuid, p_dia date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  u jogo_usuario;
  volta int;
begin
  select * into u from jogo_usuario where usuario = p_usuario;
  if not u.missao_ativa or u.estagio_grao > 0 then return; end if;
  volta := least(floor(u.xp_perdido_na_pausa * jogo_param('missao_devolve_pct') / 100), jogo_param('missao_devolve_max'));
  if volta > 0 then
    insert into jogo_xp_eventos (usuario, acao, xp, tipo, referencia, dia_local, semana_local)
    values (p_usuario, 'missao_reviver', volta, 'devolucao', 'missao:' || u.missao_inicio, p_dia, date_trunc('week', p_dia)::date);
  end if;
  update jogo_usuario set
    xp_total = xp_total + volta, xp_devolvido = volta, xp_perdido_na_pausa = 0, missao_ativa = false
  where usuario = p_usuario;
  perform jogo_ajustar_nivel(p_usuario, p_dia);
end $$;

/** Porta de entrada de toda ação. Idempotente: o mesmo fato não pontua de novo.
    p_origem liga o ponto ao registro (para cancelar se ele for apagado no mesmo dia).
    p_xp só vale para ações com xp_min/xp_max (desafio e medalha). Devolve o XP dado pela ação. */
create or replace function public.jogo_registrar(
  p_usuario uuid, p_acao text, p_referencia text, p_quando timestamptz default null,
  p_origem text default null, p_xp int default null)
returns int
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  a jogo_acoes;
  dia date;
  ganho int;
begin
  select * into a from jogo_acoes where codigo = p_acao;
  if not found then return 0; end if;
  perform jogo_garantir_usuario(p_usuario);
  perform 1 from jogo_usuario where usuario = p_usuario for update; -- uma ação por vez para cada pessoa
  dia := jogo_dia(p_usuario, p_quando);
  perform jogo_processar_dia(p_usuario, dia - 1);
  if exists (select 1 from jogo_xp_eventos
             where usuario = p_usuario and acao = p_acao and referencia = p_referencia and cancelado_em is null) then
    return 0;
  end if;

  if a.conta_como_presenca then
    perform jogo_marcar_presenca(p_usuario, dia);
  end if;
  if a.ativa and a.abre_o_dia then
    perform jogo_pontuar(p_usuario, 'primeira_acao_do_dia', 'dia:' || dia, dia, p_origem);
  end if;
  ganho := jogo_pontuar(p_usuario, p_acao, p_referencia, dia, p_origem, p_xp);
  -- ação desligada ou acima do limite: não dá ponto, mas o dia continua tendo ação
  if ganho is null and a.conta_como_presenca then
    perform jogo_pontuar(p_usuario, 'presenca', coalesce(p_origem, p_acao || ':' || p_referencia) || ':' || dia, dia, p_origem);
  end if;
  perform jogo_concluir_missao(p_usuario, dia);
  return coalesce(ganho, 0);
end $$;

/** Registro apagado NO MESMO DIA: desfaz o que ele rendeu. Em outro dia não faz nada.
    Só altera linhas que já existem (nunca insere), para nunca atrapalhar a exclusão da conta. */
create or replace function public.jogo_cancelar(p_usuario uuid, p_origem text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  hoje date := jogo_dia(p_usuario);
  devolver int;
  tirar int := 0;
  u jogo_usuario;
  f jsonb;
begin
  select * into u from jogo_usuario where usuario = p_usuario for update;
  if not found then return; end if;

  with c as (
    update jogo_xp_eventos set cancelado_em = jogo_agora()
    where usuario = p_usuario and origem = p_origem and dia_local = hoje and cancelado_em is null
      and acao <> 'primeira_acao_do_dia'
    returning xp)
  select sum(xp) into devolver from c;
  if devolver is null then return; end if;
  tirar := devolver;

  -- não sobrou nenhuma ação que "abre o dia": a "primeira ação do dia" também cai
  if not exists (select 1 from jogo_xp_eventos e join jogo_acoes a on a.codigo = e.acao
                 where e.usuario = p_usuario and e.dia_local = hoje and e.cancelado_em is null and e.tipo = 'ganho' and a.abre_o_dia) then
    with c as (
      update jogo_xp_eventos set cancelado_em = jogo_agora()
      where usuario = p_usuario and acao = 'primeira_acao_do_dia' and dia_local = hoje and cancelado_em is null
      returning xp)
    select tirar + coalesce(sum(xp), 0) into tirar from c;
  end if;

  -- o dia ficou sem ação nenhuma: volta tudo ao que era antes da primeira (inclusive a missão)
  f := u.foto_do_dia;
  if f ->> 'dia' = hoje::text and not exists (
       select 1 from jogo_xp_eventos e join jogo_acoes a on a.codigo = e.acao
       where e.usuario = p_usuario and e.dia_local = hoje and e.cancelado_em is null and e.tipo = 'ganho' and a.conta_como_presenca) then
    with c as (
      update jogo_xp_eventos set cancelado_em = jogo_agora()
      where usuario = p_usuario and tipo = 'devolucao' and dia_local = hoje and cancelado_em is null
      returning xp)
    select tirar + coalesce(sum(xp), 0) into tirar from c;
    update jogo_usuario set
      dias_parados = (f ->> 'dias_parados')::int,
      estagio_grao = (f ->> 'estagio_grao')::int,
      ultima_mudanca_estagio = (f ->> 'ultima_mudanca_estagio')::date,
      missao_ativa = (f ->> 'missao_ativa')::boolean,
      missao_inicio = (f ->> 'missao_inicio')::date,
      xp_perdido_na_pausa = (f ->> 'xp_perdido_na_pausa')::int,
      xp_devolvido = (f ->> 'xp_devolvido')::int,
      dobro_no_dia = (f ->> 'dobro_no_dia')::date,
      ultima_acao_dia = (f ->> 'ultima_acao_dia')::date,
      nivel = (f ->> 'nivel')::int,
      recuperou_nivel_em = (f ->> 'recuperou_nivel_em')::date,
      foto_do_dia = null
    where usuario = p_usuario;
  end if;

  update jogo_usuario set
    xp_total = greatest(xp_total - tirar, 0),
    nivel = least(nivel, jogo_nivel_de(greatest(xp_total - tirar, 0))),
    nivel_maximo = case when f ->> 'dia' = hoje::text
                        then greatest((f ->> 'nivel_maximo')::int, least(nivel, jogo_nivel_de(greatest(xp_total - tirar, 0))))
                        else nivel_maximo end
  where usuario = p_usuario;
end $$;

-- ===== leitura para o app =====

/** O que o app precisa para desenhar o Grão e o perfil. Só lê: a única mudança possível é processar
    os dias parados que já passaram (e criar a linha de quem ainda não tem). */
create or replace function public.jogo_estado() returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  eu uuid := auth.uid();
  u jogo_usuario;
  hoje date;
  atual jogo_niveis;
  proximo jogo_niveis;
  dia_dobro boolean;
begin
  if eu is null then raise exception 'sem login' using errcode = '28000'; end if;
  perform jogo_garantir_usuario(eu);
  hoje := jogo_dia(eu);
  perform jogo_processar_dia(eu, hoje - 1);
  select * into u from jogo_usuario where usuario = eu;
  select * into atual from jogo_niveis where nivel = u.nivel;
  select * into proximo from jogo_niveis where nivel > u.nivel order by nivel limit 1;
  dia_dobro := u.dobro_no_dia is not distinct from hoje;

  return jsonb_build_object(
    'xp_total', u.xp_total,
    'nivel', u.nivel,
    'nome_do_nivel', atual.nome,
    'xp_do_nivel_atual', atual.xp_minimo,
    'xp_para_o_proximo', case when proximo.nivel is null then null else greatest(proximo.xp_minimo - u.xp_total, 0) end,
    'porcentagem_do_anel', case when proximo.nivel is null then 100 else
       least(100, greatest(0, floor((u.xp_total - atual.xp_minimo) * 100.0 / (proximo.xp_minimo - atual.xp_minimo)))) end,
    'estagio_grao', u.estagio_grao,
    'estado', case when u.modo_viagem then 'dormindo' else (array['feliz', 'cansado', 'murcho', 'seco'])[u.estagio_grao + 1] end,
    'ultima_acao_dia', u.ultima_acao_dia,
    'dias_sem_acao', u.dias_parados,
    'missao', jsonb_build_object(
       'ativa', u.missao_ativa, 'estagio_atual', u.estagio_grao,
       'xp_perdido', u.xp_perdido_na_pausa, 'xp_devolvido', u.xp_devolvido),
    'xp_hoje', (select coalesce(sum(xp), 0) from jogo_xp_eventos
                where usuario = eu and dia_local = hoje and no_teto and tipo = 'ganho' and cancelado_em is null),
    'teto_do_dia', case when dia_dobro then jogo_param('volta_teto') else jogo_param('teto_diario') end,
    'xp_em_dobro_hoje', dia_dobro);
end $$;

-- ===== quem pode chamar o quê =====
-- O Supabase deixa qualquer função nova ser chamada pela API. Aqui isso deixaria a pessoa se dar XP,
-- então tiramos a permissão de todas e devolvemos só a leitura.
do $$
declare
  f record;
begin
  for f in select p.oid::regprocedure as assinatura from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'jogo\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.assinatura);
  end loop;
end $$;
grant execute on function public.jogo_estado() to authenticated;

commit;
