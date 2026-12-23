-- GRANA — jogo (XP e níveis), parte 1 de 4: tabelas, valores iniciais e segurança.
-- Só ADICIONA coisas: nenhuma tabela, coluna ou dado que já existe é apagado ou alterado.
-- Pode rodar de novo: os valores que você ajustou no painel não são sobrescritos.

begin;

-- Fuso da pessoa: "dia" e "semana" (segunda a domingo) do jogo seguem este fuso.
alter table public.config add column if not exists fuso text not null default 'America/Belem';

-- ===== configuração (edite no painel: Table Editor) =====

create table if not exists public.jogo_acoes (
  codigo text primary key,
  nome text not null,
  xp int not null default 0 check (xp >= 0),
  xp_min int check (xp_min >= 0),          -- só para ações cujo XP vem de fora (desafio, medalha)
  xp_max int check (xp_max >= 0),
  limite_tipo text not null default 'nenhum'
    check (limite_tipo in ('nenhum', 'vida', 'dia', 'semana', 'mes', 'por_item', 'semana_por_item')),
  limite_qtd int check (limite_qtd >= 0),
  conta_no_teto_diario boolean not null default false,
  abre_o_dia boolean not null default true,          -- dispara "primeira ação do dia"
  conta_como_presenca boolean not null default true, -- o dia passa a ter ação (não perde XP, avança a missão)
  ativa boolean not null default true
);

create table if not exists public.jogo_niveis (
  nivel int primary key check (nivel >= 1),
  nome text not null,
  xp_minimo int not null unique check (xp_minimo >= 0)
);

create table if not exists public.jogo_parametros (
  chave text primary key,
  valor text not null,
  descricao text not null default ''
);

insert into public.jogo_acoes (codigo, nome, xp, xp_min, xp_max, limite_tipo, limite_qtd, conta_no_teto_diario, abre_o_dia, conta_como_presenca) values
  ('primeira_conta',        'Primeira conta cadastrada',       20, null, null, 'vida',     1,    false, true,  true),
  ('primeiro_cartao',       'Primeiro cartão cadastrado',      20, null, null, 'vida',     1,    false, true,  true),
  ('primeiro_lancamento',   'Primeiro lançamento',             20, null, null, 'vida',     1,    false, true,  true),
  ('lancamento',            'Anotar receita ou despesa',        5, null, null, 'dia',      5,    true,  true,  true),
  ('hoje_nao_gastei',       'Hoje não gastei',                  5, null, null, 'dia',      1,    true,  true,  true),
  ('primeira_acao_do_dia',  'Primeira ação do dia',            10, null, null, 'dia',      1,    true,  false, false),
  ('conta_paga_em_dia',     'Conta paga no vencimento',        10, null, null, 'dia',      3,    true,  true,  true),
  ('importar_extrato',      'Importar extrato',                20, null, null, 'semana',   1,    false, false, true),
  ('conferir_saldo',        'Conferir o saldo',                15, null, null, 'semana_por_item', 1, false, true, true),
  ('guardar_em_meta',       'Guardar em uma meta',             10, null, null, 'dia',      1,    true,  true,  true),
  ('fatura_paga_em_dia',    'Fatura paga no vencimento',       30, null, null, 'por_item', 1,    false, true,  true),
  ('orcamento_do_mes',      'Orçamento do mês',                30, null, null, 'mes',      1,    false, true,  true),
  ('mes_no_azul',           'Fechar o mês no azul',            40, null, null, 'mes',      1,    false, false, false),
  ('desistir_compra_impulso', 'Desistir de compra por impulso', 20, null, null, 'semana',  1,    false, true,  true),
  ('meta_batida',           'Meta batida',                    100, null, null, 'por_item', 1,    false, true,  true),
  ('meta_compra_concluida', 'Meta de compra concluída',        50, null, null, 'por_item', 1,    false, true,  true),
  ('desafio_semana',        'Desafio da semana',               60, 60,   80,   'semana',   1,    false, true,  true),
  ('medalha',               'Medalha',                         20, 20,   150,  'por_item', 1,    false, false, false),
  ('presenca',              'Anotação que não dá pontos',       0, null, null, 'nenhum',   null, false, false, true)
on conflict (codigo) do nothing;

insert into public.jogo_niveis (nivel, nome, xp_minimo) values
  (1, 'Começando', 0),
  (2, 'Aprendiz', 100),
  (3, 'Organizado', 500),
  (4, 'Equilibrado', 1500),
  (5, 'Estrategista', 4000),
  (6, 'Lenda da Grana', 10000)
on conflict (nivel) do nothing;

insert into public.jogo_parametros (chave, valor, descricao) values
  ('teto_diario',                '30', 'XP máximo por dia nas ações marcadas com conta_no_teto_diario'),
  ('carencia_dias',              '14', 'Ninguém perde XP nos primeiros N dias de jogo'),
  ('dia_cansado',                 '3', 'Dias sem ação para o Grão ficar cansado'),
  ('dia_murcho',                  '4', 'Dias sem ação para o Grão ficar murcho'),
  ('dia_seco',                   '10', 'Dias sem ação para o Grão ficar seco'),
  ('perda_leve_desde_dia',        '4', 'Primeiro dia parado que perde XP (sem passar do mínimo do nível)'),
  ('perda_leve_xp',              '10', 'XP perdido por dia na perda leve'),
  ('perda_forte_desde_dia',      '10', 'Daqui em diante a perda é forte e o nível pode descer'),
  ('perda_forte_xp',             '30', 'XP perdido por dia na perda forte'),
  ('protege_nivel1_abaixo_xp',  '100', 'No nível 1 com menos que isto de XP ninguém perde'),
  ('missao_devolve_pct',         '50', 'Parte do XP perdido devolvida ao fim da Missão Reviver (%)'),
  ('missao_devolve_max',        '100', 'Máximo devolvido pela Missão Reviver'),
  ('volta_multiplicador',         '2', 'Quanto vale o XP no primeiro dia de volta'),
  ('volta_teto',                 '60', 'Teto do dia no primeiro dia de volta'),
  ('volta_dobra_fora_do_teto',    '0', '1 = o dobro da volta vale também para metas, fatura, importação etc.; 0 = só ações do teto diário'),
  ('guardar_meta_minimo',         '5', 'Valor mínimo (R$) guardado em meta para pontuar'),
  ('orcamento_min_categorias',    '3', 'Categorias com valor planejado para valer o orçamento do mês'),
  ('cartao_conta_como_presenca',  '1', '1 = anotar compra no cartão conta como dia com ação (sem XP); 0 = não conta'),
  ('cartao_anotacao_pontua',      '0', '1 = anotar compra no cartão dá o XP de lançamento; 0 = não dá (só pagar a fatura pontua)'),
  ('meta_batida_valor_minimo',    '5', 'Meta menor que isto (R$) não dá XP de meta batida'),
  ('fatura_vencimento_max_dias', '60', 'Fatura que vence mais longe que isto não pontua'),
  ('conta_padrao_nome', 'Conta principal', 'Conta que o app cria sozinho: não vale como primeira conta')
on conflict (chave) do nothing;

-- ===== dados de cada pessoa (só o servidor escreve) =====

create table if not exists public.jogo_usuario (
  usuario uuid primary key references auth.users(id) on delete cascade,
  xp_total int not null default 0 check (xp_total >= 0),
  nivel int not null default 1,
  nivel_maximo int not null default 1,        -- maior nível já alcançado (para recuperar 1 por dia)
  recuperou_nivel_em date,
  inicio_jogo date not null,
  ultima_acao_dia date,
  dias_parados int not null default 0,        -- dias completos sem ação (congela no modo viagem)
  estagio_grao int not null default 0 check (estagio_grao between 0 and 3), -- 0 feliz, 1 cansado, 2 murcho, 3 seco
  ultima_mudanca_estagio date,
  missao_ativa boolean not null default false,
  missao_inicio date,
  xp_perdido_na_pausa int not null default 0,
  xp_devolvido int not null default 0,        -- devolvido pela última missão
  dobro_no_dia date,
  modo_viagem boolean not null default false,
  ultimo_dia_processado date not null,
  foto_do_dia jsonb                           -- estado antes da primeira ação do dia, para desfazer no mesmo dia
);

create table if not exists public.jogo_xp_eventos (
  id bigint generated always as identity primary key,
  usuario uuid not null references auth.users(id) on delete cascade,
  acao text not null,
  xp int not null,
  tipo text not null check (tipo in ('ganho', 'perda', 'devolucao')),
  referencia text not null,
  origem text,                                -- o registro que causou o ponto (para cancelar no mesmo dia)
  no_teto boolean not null default false,
  dia_local date not null,
  semana_local date not null,
  criado_em timestamptz not null default now(),
  cancelado_em timestamptz
);

-- O mesmo fato nunca pontua duas vezes.
create unique index if not exists jogo_xp_eventos_fato_idx
  on public.jogo_xp_eventos (usuario, acao, referencia) where cancelado_em is null;
create index if not exists jogo_xp_eventos_dia_idx on public.jogo_xp_eventos (usuario, dia_local);

-- ===== segurança =====
-- A pessoa só LÊ o próprio estado e os próprios eventos. Ninguém escreve pelo app.
-- (O Supabase dá permissões amplas em tabela nova; por isso tiramos todas antes de devolver só a leitura.)

alter table public.jogo_acoes enable row level security;
alter table public.jogo_niveis enable row level security;
alter table public.jogo_parametros enable row level security;
alter table public.jogo_usuario enable row level security;
alter table public.jogo_xp_eventos enable row level security;

revoke all on public.jogo_acoes, public.jogo_niveis, public.jogo_parametros,
  public.jogo_usuario, public.jogo_xp_eventos from public, anon, authenticated;
grant select on public.jogo_acoes, public.jogo_niveis, public.jogo_parametros,
  public.jogo_usuario, public.jogo_xp_eventos to authenticated;

drop policy if exists "jogo_acoes: leitura" on public.jogo_acoes;
create policy "jogo_acoes: leitura" on public.jogo_acoes for select to authenticated using (true);
drop policy if exists "jogo_niveis: leitura" on public.jogo_niveis;
create policy "jogo_niveis: leitura" on public.jogo_niveis for select to authenticated using (true);
drop policy if exists "jogo_parametros: leitura" on public.jogo_parametros;
create policy "jogo_parametros: leitura" on public.jogo_parametros for select to authenticated using (true);
drop policy if exists "jogo_usuario: dono lê" on public.jogo_usuario;
create policy "jogo_usuario: dono lê" on public.jogo_usuario for select to authenticated using (usuario = auth.uid());
drop policy if exists "jogo_xp_eventos: dono lê" on public.jogo_xp_eventos;
create policy "jogo_xp_eventos: dono lê" on public.jogo_xp_eventos for select to authenticated using (usuario = auth.uid());

commit;
