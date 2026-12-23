/* GRANA — testes do jogo (XP e níveis) num Postgres em memória (PGlite). Não toca em banco nenhum de verdade.
   Uso: node scripts/testar-jogo.js
   Imita o Supabase (auth.users, auth.uid(), papéis e permissões padrão), aplica supabase/schema.sql, cria dados
   "de antes do jogo", aplica as migrações duas vezes e testa. O relógio do jogo é trocado por um controlável. */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { randomUUID } = require('crypto');
const { PGlite } = require('@electric-sql/pglite');

const raiz = path.join(__dirname, '..');
const ler = (arq) => fs.readFileSync(path.join(raiz, arq), 'utf8');
const MIGRACOES = fs.readdirSync(path.join(raiz, 'supabase/migrations')).sort();
const migracao = (parte) => ler('supabase/migrations/' + MIGRACOES.find(n => n.includes(parte)));

const SUPABASE_FALSO = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth, public to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  -- o Supabase libera tudo em tabela e função nova; o teste só vale se imitar isso
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  create publication supabase_realtime;
`;

// pg_cron não existe no PGlite: trocamos por um agendador de mentira que só anota o pedido
const CRON_FALSO = `
  create schema if not exists cron;
  create table if not exists cron.job (jobid serial primary key, jobname text unique, schedule text, command text);
  create or replace function cron.schedule(n text, s text, c text) returns int language sql as
    $$ insert into cron.job (jobname, schedule, command) values (n, s, c)
       on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
`;

const RELOGIO_DE_TESTE = `
  create or replace function public.jogo_agora() returns timestamptz language sql stable security definer set search_path = public, pg_temp
  as $$ select coalesce(nullif(current_setting('teste.agora', true), '')::timestamptz, now()) $$;
`;

let db;
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const um = async (sql, args = []) => (await q(sql, args))[0];
const num = async (sql, args = []) => Number(Object.values(await um(sql, args))[0]);

/* ---------- relógio e datas ---------- */
const INICIO = '2027-01-04'; // uma segunda-feira
const dia = (n) => new Date(Date.parse(INICIO + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const relogio = (data, hora = '12:00') => q(`select set_config('teste.agora', $1, false)`, [`${data} ${hora}:00-03`]);

/* ---------- quem escreve como o app: usuário logado, sujeito às permissões ---------- */
async function comoApp(uid, fn) {
  await q(`select set_config('request.jwt.claim.sub', $1, false)`, [uid]);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}

async function novo() {
  const id = randomUUID();
  await q('insert into auth.users (id) values ($1)', [id]);
  await comoApp(id, () => q('insert into config (user_id) values ($1)', [id]));
  return id;
}

async function lanc(uid, o = {}) {
  const l = { id: randomUUID(), data: dia(0), tipo: 'despesa', valor: 10, status: 'pago', ...o };
  await comoApp(uid, () => q(
    `insert into lancamentos (id, user_id, data, descricao, categoria, tipo, forma_pagamento, valor, status, serie_id, conta_id, cartao_id, fatura_ref, import_id)
     values ($1,$2,$3,'x','Outros',$4,'Pix',$5,$6,$7,$8,$9,$10,$11)`,
    [l.id, uid, l.data, l.tipo, l.valor, l.status, l.serie_id || null, l.conta_id || null, l.cartao_id || null, l.fatura_ref || null, l.import_id || null]));
  return l.id;
}
const apagar = (uid, id) => comoApp(uid, () => q('delete from lancamentos where id = $1', [id]));

async function cartao(uid, o = {}) {
  const c = { id: randomUUID(), nome: 'Cartão ' + randomUUID().slice(0, 4), melhor: 3, vence: 10, ...o };
  await comoApp(uid, () => q('insert into cartoes (id, user_id, nome, limite, melhor_dia_compra, dia_vencimento) values ($1,$2,$3,1000,$4,$5)',
    [c.id, uid, c.nome, c.melhor, c.vence]));
  return c.id;
}
const pagarFatura = (uid, cartaoId, ref, pagoEm, valor = 50) => comoApp(uid, () => q(
  'insert into faturas (user_id, cartao_id, referencia, valor_pago, pago_em) values ($1,$2,$3,$4,$5)', [uid, cartaoId, ref, valor, pagoEm]));

const estadoDe = (uid) => um(`select xp_total, nivel, nivel_maximo, estagio_grao, dias_parados, missao_ativa, xp_perdido_na_pausa, xp_devolvido,
  ultima_acao_dia::text, inicio_jogo::text, ultimo_dia_processado::text, dobro_no_dia::text from jogo_usuario where usuario = $1`, [uid]);
const eventos = (uid, filtro = 'true') => q(`select acao, xp, tipo, referencia, dia_local::text, cancelado_em from jogo_xp_eventos
  where usuario = $1 and ${filtro} order by id`, [uid]);
const ativos = async (uid, acao) => (await eventos(uid, `acao = '${acao}' and cancelado_em is null`));
const xp = async (uid) => (await estadoDe(uid)).xp_total;
const registrar = (uid, acao, ref, extra) => num('select jogo_registrar($1,$2,$3,null,null,$4)', [uid, acao, ref, extra ?? null]);
const processar = (uid, ate) => num('select jogo_processar_dia($1,$2)', [uid, ate]);
const appEstado = async (uid) => (await comoApp(uid, () => um('select jogo_estado() as e'))).e;

/** Põe a pessoa num estado conhecido: já passou da carência, agiu no dia(0). */
async function cenario(uid, o = {}) {
  const c = { xp: 0, nivel: 1, maximo: o.nivel || 1, inicio: dia(-30), viagem: false, ...o };
  await q(`update jogo_usuario set xp_total=$2, nivel=$3, nivel_maximo=$4, inicio_jogo=$5, modo_viagem=$6,
    ultima_acao_dia=$7, ultimo_dia_processado=$7, dias_parados=0, estagio_grao=0 where usuario=$1`,
    [uid, c.xp, c.nivel, c.maximo, c.inicio, c.viagem, dia(0)]);
}
/** Passa um dia por vez até o fim do dia(n). */
async function passarAte(uid, n) {
  await relogio(dia(n + 1));
  await processar(uid, dia(n));
}

/* ---------- testes ---------- */
const testes = [];
const teste = (nome, fn) => testes.push({ nome, fn });
let antigo; let fotoAntes;

teste('quem já usa o app começa com 0 XP hoje e nenhum dado muda', async () => {
  const u = await estadoDe(antigo);
  assert.strictEqual(u.xp_total, 0);
  assert.strictEqual(u.inicio_jogo, INICIO);
  assert.strictEqual((await eventos(antigo)).length, 0);
  assert.strictEqual(await fotoDosDados(), fotoAntes);
  assert.strictEqual((await um('select fuso from config where user_id = $1', [antigo])).fuso, 'America/Belem');
});

teste('1) seis lançamentos no dia: só 5 pontuam e o teto de 30 corta o excesso', async () => {
  const u = await novo();
  for (let i = 0; i < 6; i++) await lanc(u);
  const l = await ativos(u, 'lancamento');
  assert.strictEqual(l.length, 5, 'só 5 lançamentos registrados como pontuáveis');
  assert.deepStrictEqual(l.map(e => e.xp), [5, 5, 5, 5, 0], 'o teto (10 da primeira ação + 20) corta o quinto');
  assert.strictEqual(await num(`select sum(xp) from jogo_xp_eventos where usuario=$1 and no_teto and cancelado_em is null`, [u]), 30);
  assert.strictEqual((await ativos(u, 'primeiro_lancamento'))[0].xp, 20, 'fora do teto');
  assert.strictEqual(await xp(u), 50);
});

teste('1b) teto pega só a parte que cabe', async () => {
  await q(`update jogo_parametros set valor='23' where chave='teto_diario'`);
  const u = await novo();
  for (let i = 0; i < 4; i++) await lanc(u);
  assert.deepStrictEqual((await ativos(u, 'lancamento')).map(e => e.xp), [5, 5, 3, 0]);
  await q(`update jogo_parametros set valor='30' where chave='teto_diario'`);
});

teste('2) primeira conta vale uma vez na vida; a conta criada pelo app não conta', async () => {
  const u = await novo();
  const conta = (nome, saldo) => comoApp(u, () => q('insert into contas (user_id, nome, saldo_inicial) values ($1,$2,$3) returning id', [u, nome, saldo]));
  await conta('Conta principal', 0);
  assert.strictEqual(await xp(u), 0, 'conta automática não dá XP nem "primeira ação"');
  const [c] = await conta('Nubank', 100);
  assert.strictEqual((await ativos(u, 'primeira_conta'))[0].xp, 20);
  assert.strictEqual(await registrar(u, 'primeira_conta', 'vida'), 0);
  await comoApp(u, () => q('delete from contas where id=$1', [c.id]));
  await conta('Inter', 5);
  assert.strictEqual((await ativos(u, 'primeira_conta')).length, 1);
  assert.strictEqual(await xp(u), 30);
  await comoApp(u, () => q('update contas set saldo_inicial = 999 where user_id=$1', [u]));
  assert.strictEqual(await xp(u), 30, 'corrigir saldo à mão não pontua');
  await cartao(u);
  await cartao(u);
  assert.strictEqual((await ativos(u, 'primeiro_cartao')).length, 1);
});

teste('3) apagar no mesmo dia cancela o XP', async () => {
  const u = await novo();
  const a = await lanc(u);
  assert.strictEqual(await xp(u), 35);
  await apagar(u, a);
  const e = await estadoDe(u);
  assert.strictEqual(e.xp_total, 0);
  assert.strictEqual(e.ultima_acao_dia, null, 'o dia volta a ficar sem ação');
  await lanc(u);
  assert.strictEqual(await xp(u), 35, 'pode pontuar de novo, sem duplicar');
});

teste('3b) apagar em outro dia não desfaz', async () => {
  const u = await novo();
  const a = await lanc(u);
  await relogio(dia(1));
  await apagar(u, a);
  assert.strictEqual(await xp(u), 35);
});

teste('3c) parcelado: o ponto só cai quando a série inteira some no mesmo dia', async () => {
  const u = await novo();
  const serie = randomUUID();
  const ids = [];
  await comoApp(u, async () => {
    const linhas = await q(`insert into lancamentos (user_id, data, descricao, categoria, tipo, forma_pagamento, valor, status, serie_id)
      select $1, d::date, 'x', 'Outros', 'despesa', 'Pix', 10, 'pendente', $2 from generate_series($3::date, $3::date + 60, interval '30 days') d returning id`,
      [u, serie, dia(0)]);
    ids.push(...linhas.map(l => l.id));
  });
  assert.strictEqual((await ativos(u, 'lancamento')).length, 1, 'três parcelas valem um lançamento');
  await apagar(u, ids[0]);
  assert.strictEqual(await xp(u), 35);
  await comoApp(u, () => q('delete from lancamentos where serie_id=$1', [serie]));
  assert.strictEqual(await xp(u), 0);
});

teste('4) extrato importado: nada de XP por linha e 20 XP uma vez por semana', async () => {
  const u = await novo();
  const importar = (prefixo, qtd) => comoApp(u, () => q(
    `insert into lancamentos (user_id, data, descricao, categoria, tipo, forma_pagamento, valor, status, import_id)
     select $1, $2::date, 'x', 'Outros', 'despesa', 'Pix', 1, 'pago', $3 || g from generate_series(1, $4::int) g
     on conflict (user_id, import_id) do nothing`, [u, dia(0), prefixo, qtd]));
  await importar('a', 200);
  await importar('b', 50);
  assert.strictEqual(await xp(u), 20);
  assert.strictEqual((await ativos(u, 'lancamento')).length, 0);
  assert.strictEqual((await ativos(u, 'primeiro_lancamento')).length, 0);
  assert.strictEqual((await ativos(u, 'primeira_acao_do_dia')).length, 0);
  await relogio(dia(2));
  await importar('c', 5);
  assert.strictEqual(await xp(u), 20, 'mesma semana');
  assert.strictEqual((await estadoDe(u)).ultima_acao_dia, dia(2), 'mas o dia tem ação');
  await relogio(dia(7));
  await importar('a', 200);
  assert.strictEqual(await xp(u), 20, 'repetidas não entram, nem pontuam');
  await importar('d', 5);
  assert.strictEqual(await xp(u), 40);
});

teste('5) fuso: 23h30 em Belém conta no dia de Belém', async () => {
  const u = await novo();
  await relogio(dia(1), '23:30'); // já é o dia seguinte em UTC
  await lanc(u);
  assert.ok((await eventos(u)).every(e => e.dia_local === dia(1)));
  const v = await novo();
  await comoApp(v, () => q(`update config set fuso='Europe/Lisbon' where user_id=$1`, [v]));
  await lanc(v);
  assert.ok((await eventos(v)).every(e => e.dia_local === dia(2)));
  await comoApp(v, () => q(`update config set fuso='Lugar/Nenhum' where user_id=$1`, [v]));
  assert.strictEqual((await um('select jogo_fuso($1) as f', [v])).f, 'America/Belem');
  // a semana vai de segunda a domingo: domingo à noite ainda é a mesma semana
  await relogio(dia(6), '23:30');
  await lanc(u, { data: dia(6) });
  assert.strictEqual(await num(`select count(distinct semana_local) from jogo_xp_eventos where usuario=$1`, [u]), 1);
});

teste('6) sobe de nível em 100, 500, 1.500, 4.000 e 10.000', async () => {
  const limites = [100, 500, 1500, 4000, 10000];
  for (let i = 0; i < limites.length; i++) {
    for (const [falta, nivel] of [[16, i + 1], [15, i + 2]]) { // a ação abaixo rende 15
      const u = await novo();
      await cenario(u, { xp: limites[i] - falta, nivel: i + 1, inicio: dia(0) });
      await relogio(dia(1));
      await registrar(u, 'hoje_nao_gastei', dia(1));
      const e = await estadoDe(u);
      assert.strictEqual(e.xp_total, limites[i] - falta + 15);
      assert.strictEqual(e.nivel, nivel, `${e.xp_total} XP`);
    }
  }
  const u = await novo();
  await q('update jogo_usuario set xp_total=10000, nivel=6, nivel_maximo=6 where usuario=$1', [u]);
  const e = await appEstado(u);
  assert.strictEqual(e.nome_do_nivel, 'Lenda da Grana');
  assert.strictEqual(e.xp_para_o_proximo, null);
  assert.strictEqual(e.porcentagem_do_anel, 100);
});

teste('7) perda: nada até o dia 3, 10 por dia do 4 ao 9 sem passar do mínimo, 30 do 10 em diante', async () => {
  const u = await novo();
  await cenario(u, { xp: 540, nivel: 3 });
  const esperado = { 1: [540, 3, 0], 2: [540, 3, 0], 3: [540, 3, 1], 4: [530, 3, 2], 5: [520, 3, 2], 6: [510, 3, 2], 7: [500, 3, 2],
    8: [500, 3, 2], 9: [500, 3, 2], 10: [470, 2, 3], 11: [440, 2, 3], 12: [410, 2, 3] };
  for (const [n, [pontos, nivel, estagio]] of Object.entries(esperado)) {
    await passarAte(u, Number(n));
    const e = await estadoDe(u);
    assert.deepStrictEqual([e.xp_total, e.nivel, e.estagio_grao], [pontos, nivel, estagio], `dia ${n} parado`);
  }
  assert.strictEqual(await num(`select sum(xp) from jogo_xp_eventos where usuario=$1 and tipo='perda'`, [u]), -130);
  assert.strictEqual((await estadoDe(u)).xp_perdido_na_pausa, 130);
  await passarAte(u, 60);
  const e = await estadoDe(u);
  assert.ok(e.xp_total >= 70 && e.xp_total < 100 && e.nivel === 1, 'para de perder no nível 1 abaixo de 100 XP: ' + e.xp_total);
});

teste('8) sem perda na carência de 14 dias', async () => {
  const u = await novo();
  await cenario(u, { xp: 600, nivel: 3, inicio: dia(1) });
  await passarAte(u, 14);
  assert.strictEqual(await xp(u), 600);
  await passarAte(u, 15);
  assert.strictEqual(await xp(u), 570);
});

teste('8b) sem perda no nível 1 com menos de 100 XP, nem em modo viagem', async () => {
  const a = await novo();
  await cenario(a, { xp: 99 });
  await passarAte(a, 25);
  assert.strictEqual(await xp(a), 99);
  await relogio(dia(0));
  const b = await novo();
  await cenario(b, { xp: 900, nivel: 3, viagem: true });
  await passarAte(b, 25);
  const e = await estadoDe(b);
  assert.deepStrictEqual([e.xp_total, e.estagio_grao, e.dias_parados], [900, 0, 0]);
  assert.strictEqual((await appEstado(b)).estado, 'dormindo');
});

teste('9) dias atrasados = dia a dia, e processar de novo não perde em dobro', async () => {
  const a = await novo(); const b = await novo();
  await cenario(a, { xp: 1550, nivel: 4 });
  await cenario(b, { xp: 1550, nivel: 4 });
  for (let n = 1; n <= 20; n++) await passarAte(a, n);
  await relogio(dia(21));
  assert.strictEqual(await processar(b, dia(20)), 20);
  assert.deepStrictEqual(await estadoDe(b), await estadoDe(a));
  assert.deepStrictEqual((await eventos(b)).map(e => [e.dia_local, e.xp]), (await eventos(a)).map(e => [e.dia_local, e.xp]));
  assert.strictEqual(await processar(b, dia(20)), 0);
  assert.strictEqual(await processar(b, dia(40)), 0, 'nunca processa o dia de hoje nem o futuro');
  const antes = await estadoDe(b);
  await q('select jogo_processar_todos()');
  await q('select jogo_processar_todos()');
  assert.deepStrictEqual(await estadoDe(b), antes);
});

teste('10) Missão Reviver: 1 estágio por dia, dobro na volta, devolve metade uma vez', async () => {
  const u = await novo();
  await cenario(u, { xp: 800, nivel: 3 });
  await passarAte(u, 12);
  let e = await estadoDe(u);
  assert.deepStrictEqual([e.xp_total, e.estagio_grao, e.xp_perdido_na_pausa], [650, 3, 150]);

  await relogio(dia(13));
  for (let i = 0; i < 6; i++) await lanc(u, { data: dia(13) });
  e = await estadoDe(u);
  assert.deepStrictEqual([e.estagio_grao, e.missao_ativa, e.dobro_no_dia], [2, true, dia(13)]);
  const hoje = await appEstado(u);
  assert.deepStrictEqual([hoje.xp_hoje, hoje.teto_do_dia, hoje.xp_em_dobro_hoje], [60, 60, true]);
  assert.strictEqual((await ativos(u, 'primeira_acao_do_dia')).pop().xp, 20);
  assert.strictEqual((await ativos(u, 'lancamento'))[0].xp, 10);
  await registrar(u, 'importar_extrato', 'semana:volta');
  assert.strictEqual((await ativos(u, 'importar_extrato'))[0].xp, 20, 'fora do teto não dobra');

  // um dia sem abrir no meio: o Grão não melhora sozinho
  await relogio(dia(15));
  assert.strictEqual((await appEstado(u)).estagio_grao, 2);
  await registrar(u, 'hoje_nao_gastei', dia(15));
  e = await estadoDe(u);
  assert.deepStrictEqual([e.estagio_grao, e.missao_ativa, e.xp_devolvido], [1, true, 0]);
  assert.strictEqual((await appEstado(u)).teto_do_dia, 30);

  await relogio(dia(16));
  const antes = await xp(u);
  await registrar(u, 'hoje_nao_gastei', dia(16));
  e = await estadoDe(u);
  assert.deepStrictEqual([e.estagio_grao, e.missao_ativa, e.xp_devolvido, e.xp_perdido_na_pausa], [0, false, 75, 0]);
  assert.strictEqual(e.xp_total, antes + 15 + 75);
  await lanc(u, { data: dia(16) });
  await relogio(dia(17));
  await lanc(u, { data: dia(17) });
  assert.strictEqual((await eventos(u, `tipo='devolucao'`)).length, 1);
});

teste('10b) a devolução para em 100 XP', async () => {
  const u = await novo();
  await cenario(u, { xp: 2000, nivel: 4 });
  await passarAte(u, 20);
  assert.strictEqual((await estadoDe(u)).xp_perdido_na_pausa, 390);
  for (const n of [21, 22, 23]) {
    await relogio(dia(n));
    await registrar(u, 'hoje_nao_gastei', dia(n));
  }
  assert.strictEqual((await estadoDe(u)).xp_devolvido, 100);
});

teste('10c) apagar no mesmo dia desfaz também o passo da missão', async () => {
  const u = await novo();
  await cenario(u, { xp: 800, nivel: 3 });
  await passarAte(u, 12);
  const antes = await estadoDe(u);
  await relogio(dia(13));
  const a = await lanc(u, { data: dia(13) });
  await apagar(u, a);
  const depois = await estadoDe(u);
  assert.deepStrictEqual(depois, antes);
});

teste('10d) recupera no máximo 1 nível por dia', async () => {
  const u = await novo();
  await cenario(u, { xp: 1600, nivel: 1, maximo: 4, inicio: dia(0) });
  await relogio(dia(1));
  await registrar(u, 'hoje_nao_gastei', dia(1));
  await registrar(u, 'importar_extrato', 'semana:' + dia(0));
  assert.strictEqual((await estadoDe(u)).nivel, 2);
  await relogio(dia(2));
  await appEstado(u);
  assert.strictEqual((await estadoDe(u)).nivel, 3);
  await registrar(u, 'hoje_nao_gastei', dia(2));
  assert.strictEqual((await estadoDe(u)).nivel, 3);
  await relogio(dia(3));
  await appEstado(u);
  assert.strictEqual((await estadoDe(u)).nivel, 4);
});

teste('11) segurança: usuário logado não escreve nem vê o de outra pessoa', async () => {
  const a = await novo(); const b = await novo();
  await lanc(a); await lanc(b);
  await comoApp(a, async () => {
    for (const sql of [
      `insert into jogo_xp_eventos (usuario, acao, xp, tipo, referencia, dia_local, semana_local) values ('${a}','x',999,'ganho','y',now(),now())`,
      `update jogo_xp_eventos set xp = 999`, `delete from jogo_xp_eventos`,
      `insert into jogo_usuario (usuario, inicio_jogo, ultimo_dia_processado) values ('${a}', now(), now())`,
      `update jogo_usuario set xp_total = 99999`, `delete from jogo_usuario`, `truncate jogo_usuario`,
      `update jogo_acoes set xp = 1000`, `update jogo_parametros set valor = '0'`, `delete from jogo_niveis`,
      `select jogo_registrar('${a}','medalha','m1')`, `select jogo_pontuar('${a}','medalha','m1',current_date)`,
      `select jogo_processar_dia('${a}', current_date)`, `select jogo_processar_todos()`, `select jogo_cancelar('${a}','x')`,
      `select jogo_marcar_presenca('${a}', current_date)`, `select jogo_fechar_dia('${a}', current_date)`,
      `select jogo_fechar_mes('${a}', current_date)`, `select jogo_concluir_missao('${a}', current_date)`,
      `select jogo_ajustar_nivel('${a}', current_date)`, `select jogo_garantir_usuario('${b}')`,
    ]) await assert.rejects(q(sql), /permission denied/, sql);
    assert.strictEqual((await q('select distinct usuario from jogo_usuario')).length, 1);
    assert.strictEqual((await q('select distinct usuario from jogo_xp_eventos')).map(r => r.usuario).join(), a);
    assert.strictEqual((await q('select * from jogo_usuario where usuario=$1', [b])).length, 0);
  });
  await db.exec('set role anon');
  try {
    await assert.rejects(q('select jogo_estado()'), /permission denied/);
    await assert.rejects(q('select * from jogo_usuario'), /permission denied/);
    await assert.rejects(q('select * from jogo_acoes'), /permission denied/);
  } finally { await db.exec('reset role'); }
  const abertas = await q(`select p.proname from pg_proc p where p.proname like 'jogo\\_%' and p.prosecdef
    and (p.proconfig is null or not p.proconfig::text like '%search_path%')`);
  assert.strictEqual(abertas.length, 0, 'toda função security definer com search_path fixo');
});

teste('12) jogo_estado() não dá nem tira nada além dos dias parados', async () => {
  const u = await novo();
  for (let i = 0; i < 3; i++) await lanc(u);
  const antes = await estadoDe(u);
  const n = (await eventos(u)).length;
  const a = await appEstado(u);
  const b = await appEstado(u);
  assert.deepStrictEqual(a, b);
  assert.strictEqual((await eventos(u)).length, n);
  assert.strictEqual((await estadoDe(u)).xp_total, antes.xp_total);
  assert.deepStrictEqual([a.xp_total, a.nivel, a.nome_do_nivel, a.estado, a.dias_sem_acao, a.xp_hoje, a.teto_do_dia, a.porcentagem_do_anel],
    [45, 1, 'Começando', 'feliz', 0, 25, 30, 45]);
  await relogio(dia(5));
  const c = await appEstado(u);
  assert.deepStrictEqual([c.estado, c.dias_sem_acao, c.xp_total], ['murcho', 4, 45]);
  assert.deepStrictEqual(await appEstado(u), c);
});

teste('conta paga: só até o vencimento, no máximo 3 por dia', async () => {
  const u = await novo();
  const pagar = (id, data) => comoApp(u, () => q(`update lancamentos set status='pago', data=$2 where id=$1`, [id, data]));
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await lanc(u, { data: dia(3), status: 'pendente' }));
  const atrasada = await lanc(u, { data: dia(-2), status: 'pendente' });
  await pagar(atrasada, dia(0));
  assert.strictEqual((await ativos(u, 'conta_paga_em_dia')).length, 0);
  for (const id of ids) await pagar(id, dia(0)); // o app troca a data para hoje ao pagar
  assert.strictEqual((await ativos(u, 'conta_paga_em_dia')).length, 3);
  await comoApp(u, () => q(`update lancamentos set status='pendente' where id=$1`, [ids[0]]));
  await relogio(dia(1));
  await pagar(ids[0], dia(1));
  assert.strictEqual((await ativos(u, 'conta_paga_em_dia')).length, 3, 'desfazer e pagar de novo não rende');
});

teste('cartão: comprar não dá ponto; pagar a fatura no prazo dá, uma vez por fatura', async () => {
  const u = await novo();
  const c = await cartao(u); // primeiro_cartao 20 + primeira ação 10
  assert.strictEqual(await xp(u), 30);
  await relogio(dia(1));
  await lanc(u, { data: dia(1), cartao_id: c, fatura_ref: '2027-02' });
  assert.strictEqual(await xp(u), 30, 'compra no cartão não pontua');
  assert.strictEqual((await estadoDe(u)).ultima_acao_dia, dia(1), 'mas o dia conta');
  await pagarFatura(u, c, '2027-02', dia(1));
  assert.strictEqual((await ativos(u, 'fatura_paga_em_dia'))[0].xp, 30);
  await comoApp(u, () => q('delete from faturas where user_id=$1', [u]));
  await pagarFatura(u, c, '2027-02', dia(1));
  assert.strictEqual((await ativos(u, 'fatura_paga_em_dia')).length, 1);
  // sem compras, longe demais ou atrasada: não pontua
  await pagarFatura(u, c, '2027-03', dia(1));
  await lanc(u, { data: dia(1), cartao_id: c, fatura_ref: '2028-01' });
  await pagarFatura(u, c, '2028-01', dia(1));
  await lanc(u, { data: dia(1), cartao_id: c, fatura_ref: '2026-12' });
  await pagarFatura(u, c, '2026-12', '2026-12-10');
  assert.strictEqual((await ativos(u, 'fatura_paga_em_dia')).length, 1);
});

teste('metas: guardar a partir de R$ 5 (1 por dia) e meta batida uma por mês', async () => {
  const u = await novo();
  const novaMeta = async () => (await comoApp(u, () => um(`insert into metas (user_id, nome, valor_meta, valor_atual, data_prevista) values ($1,'viagem',100,0,'2027-06-01') returning id`, [u]))).id;
  const m = await novaMeta();
  const guardar = (v, id = m) => comoApp(u, () => q('update metas set valor_atual=$2 where id=$1', [id, v]));
  assert.strictEqual(await xp(u), 0);
  await guardar(4);
  assert.strictEqual((await ativos(u, 'guardar_em_meta')).length, 0);
  await guardar(20);
  await guardar(40);
  assert.strictEqual((await ativos(u, 'guardar_em_meta')).length, 1);
  await relogio(dia(1));
  await guardar(100);
  assert.strictEqual((await ativos(u, 'meta_batida'))[0].xp, 100);
  await guardar(10);
  await guardar(100);
  assert.strictEqual((await ativos(u, 'meta_batida')).length, 1);
  await guardar(100, await novaMeta());
  assert.strictEqual((await ativos(u, 'meta_batida')).length, 1, 'a segunda meta do mesmo mês não pontua');

  await relogio(dia(30)); // mês seguinte
  await guardar(10);
  await guardar(100);
  assert.strictEqual((await ativos(u, 'meta_batida')).length, 1, 'a mesma meta não pontua de novo');
  await guardar(100, await novaMeta());
  assert.deepStrictEqual((await ativos(u, 'meta_batida')).map(e => e.xp), [100, 100], 'no mês novo, outra meta pontua');
});

teste('orçamento: 30 XP uma vez por mês, com 3 categorias ou mais', async () => {
  const u = await novo();
  const orc = (cat, v) => comoApp(u, () => q(`insert into orcamentos (user_id, categoria, valor_planejado) values ($1,$2,$3)
    on conflict (user_id, categoria) do update set valor_planejado = excluded.valor_planejado`, [u, cat, v]));
  await orc('A', 100); await orc('B', 100);
  assert.strictEqual(await xp(u), 0);
  await orc('C', 100);
  assert.strictEqual((await ativos(u, 'orcamento_do_mes'))[0].xp, 30);
  await orc('D', 100); await orc('A', 150);
  assert.strictEqual((await ativos(u, 'orcamento_do_mes')).length, 1);
  await relogio(dia(30));
  await orc('A', 200);
  assert.strictEqual((await ativos(u, 'orcamento_do_mes')).length, 2);
});

teste('mês no azul: 40 XP ao virar o mês, só para quem usou o app no mês', async () => {
  const u = await novo(); const sumido = await novo();
  await lanc(u, { tipo: 'receita', valor: 100 });
  await lanc(u, { valor: 40 });
  await lanc(sumido, { tipo: 'receita', valor: 100, data: '2027-02-05' });
  await lanc(sumido, { valor: 40, data: '2027-02-05' });
  await relogio('2027-03-02');
  await appEstado(u);
  await appEstado(sumido);
  const m = await ativos(u, 'mes_no_azul');
  assert.deepStrictEqual(m.map(e => [e.xp, e.dia_local]), [[40, '2027-01-31']]);
  assert.strictEqual((await ativos(sumido, 'mes_no_azul')).length, 0, 'fevereiro sem abrir o app');
});

teste('um erro no jogo nunca impede o app de salvar', async () => {
  const u = await novo();
  await db.exec('alter table jogo_xp_eventos rename to jogo_xp_eventos_fora');
  try {
    const a = await lanc(u);
    await apagar(u, a);
    await lanc(u);
    await cartao(u);
  } finally {
    await db.exec('alter table jogo_xp_eventos_fora rename to jogo_xp_eventos');
  }
  assert.strictEqual(await num('select count(*) from lancamentos where user_id=$1', [u]), 1);
});

teste('excluir a conta continua funcionando e leva os dados do jogo', async () => {
  const u = await novo();
  const c = await cartao(u);
  for (let i = 0; i < 3; i++) await lanc(u);
  await lanc(u, { cartao_id: c, fatura_ref: '2027-01' });
  // mesma ordem de api/excluir-conta.js
  for (const t of ['transferencias', 'faturas', 'lancamentos', 'cartoes', 'contas', 'orcamentos', 'metas', 'wishlist', 'push_subscriptions', 'config']) {
    await q(`delete from ${t} where user_id=$1`, [u]);
  }
  await q('delete from auth.users where id=$1', [u]);
  assert.strictEqual(await num('select count(*) from jogo_usuario where usuario=$1', [u]), 0);
  assert.strictEqual(await num('select count(*) from jogo_xp_eventos where usuario=$1', [u]), 0);
});

/* ---------- preparo ---------- */
async function fotoDosDados() {
  const tabelas = ['lancamentos', 'contas', 'cartoes', 'faturas', 'metas', 'orcamentos'];
  const fotos = [];
  for (const t of tabelas) fotos.push((await um(`select coalesce(json_agg(x order by x::text), '[]')::text as f from ${t} x where user_id = $1`, [antigo])).f);
  return fotos.join('\n');
}

async function preparar() {
  db = new PGlite();
  await db.exec(SUPABASE_FALSO);
  // gen_random_uuid() já é nativo; o PGlite não traz o pgcrypto
  await db.exec(ler('supabase/schema.sql').replace('create extension if not exists "pgcrypto";', ''));
  antigo = randomUUID();
  await q('insert into auth.users (id) values ($1)', [antigo]);
  await q('insert into config (user_id) values ($1)', [antigo]);
  await q(`insert into contas (user_id, nome, saldo_inicial) values ($1,'Banco',50)`, [antigo]);
  await q(`insert into lancamentos (user_id, data, descricao, categoria, tipo, forma_pagamento, valor, status)
    values ($1,'2026-12-01','antigo','Outros','despesa','Pix',10,'pago')`, [antigo]);
  await q(`insert into metas (user_id, nome, valor_meta, valor_atual, data_prevista) values ($1,'m',100,100,'2027-06-01')`, [antigo]);
  fotoAntes = await fotoDosDados();

  await db.exec(CRON_FALSO);
  await db.exec(`select set_config('teste.agora', '${INICIO} 12:00:00-03', false)`);
  for (let vez = 0; vez < 2; vez++) { // rodar de novo não pode dar erro nem mudar nada
    await db.exec(migracao('jogo_tabelas'));
    await db.exec(migracao('jogo_funcoes'));
    await db.exec(RELOGIO_DE_TESTE);
    await db.exec(migracao('jogo_ligar'));
    await db.exec(migracao('jogo_agendar').replace('create extension if not exists pg_cron;', ''));
  }
}

(async () => {
  await preparar();
  let falhas = 0;
  for (const t of testes) {
    await relogio(INICIO);
    try {
      await t.fn();
      console.log('ok   ' + t.nome);
    } catch (e) {
      falhas++;
      console.log('FALHOU ' + t.nome + '\n       ' + e.message.split('\n').slice(0, 12).join('\n       '));
      await db.exec('reset role');
    }
  }
  // freio de emergência: desliga e o app segue gravando
  await db.exec(ler('supabase/jogo-desligar.sql').replace(/do \$\$[\s\S]*?\$\$;/, ''));
  const n = await num('select count(*) from jogo_xp_eventos');
  await lanc(antigo);
  if (await num('select count(*) from jogo_xp_eventos') !== n) { falhas++; console.log('FALHOU desligar o jogo'); }
  else console.log('ok   jogo-desligar.sql para de pontuar e o app segue gravando');

  console.log(falhas ? `\n${falhas} teste(s) do jogo falharam` : `\n${testes.length + 1} testes do jogo passaram`);
  process.exit(falhas ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
