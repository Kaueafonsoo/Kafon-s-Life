/* ===================================================================
   GRANA — Finanças
   Dados salvos na nuvem (Supabase), protegidos por login. Cada usuário só
   enxerga os próprios lançamentos, orçamentos e metas (Row Level Security).
   =================================================================== */

const CATEGORIAS_PADRAO = ['Moradia', 'Alimentação', 'Transporte', 'Saúde', 'Lazer', 'Educação', 'Assinaturas', 'Outros'];
const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const MESES_ABREV = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

const EMOJIS_META = ['🎯', '🛡️', '✈️', '🏠', '🚗', '🎓', '💍', '🖥️', '🏋️', '🎸', '🐶', '🎁', '🛍️', '📱', '👟', '🎧', '💻'];

const VALOR_OCULTO = 'R$ •••••';

/* Níveis do Grão: XP mínimo e material da moeda. Por enquanto moram só aqui; os números de XP depois vão para o banco. */
const GRAO_NIVEIS = {
  1: { nome: 'Começando', xpMinimo: 0, metal: 'cobre' },
  2: { nome: 'Aprendiz', xpMinimo: 100, metal: 'prata' },
  3: { nome: 'Organizado', xpMinimo: 500, metal: 'ouro' },
  4: { nome: 'Equilibrado', xpMinimo: 1500, metal: 'ouro', pedra: 'rubi' },
  5: { nome: 'Estrategista', xpMinimo: 4000, metal: 'ouro', pedra: 'safira' },
  6: { nome: 'Lenda da Grana', xpMinimo: 10000, metal: 'ouro', pedra: 'diamante' },
};

/* ---------- Estado ---------- */

let state = {
  config: { nome: '', diaPagamento: null, privacidade: false, tema: 'claro' },
  categorias: [...CATEGORIAS_PADRAO],
  lancamentos: [],
  orcamentos: {},
  metas: [],
  // Contas, cartões, pagamentos de fatura e transferências (js/contas.js).
  contas: [],
  cartoes: [],
  faturas: [],
  transferencias: [],
};

let supabaseClient = null;
let session = null;
let appStarted = false;
let authMode = 'entrar';

let currentDate = new Date();
let currentYear = currentDate.getFullYear();
let currentMonth = currentDate.getMonth(); // 0-11
let sortState = { field: 'data', dir: 'desc' };
let editingLancId = null;
let editingMetaId = null;
const statAnimStart = new WeakMap(); // guarda o último valor exibido de cada elemento, pra animar a partir dali

/* ---------- Conversão linha do banco <-> objeto usado na tela ---------- */

function rowToLancamento(r) {
  return {
    id: r.id, data: r.data, descricao: r.descricao, categoria: r.categoria,
    tipo: r.tipo, formaPagamento: r.forma_pagamento, valor: Number(r.valor), status: r.status,
    contaId: r.conta_id || null, cartaoId: r.cartao_id || null, faturaRef: r.fatura_ref || null, importId: r.import_id || null,
  };
}

function rowToMeta(r) {
  return {
    id: r.id, emoji: r.emoji || '🎯', nome: r.nome,
    valorMeta: Number(r.valor_meta), valorAtual: Number(r.valor_atual), dataPrevista: r.data_prevista,
  };
}

/* ---------- Carregar tudo do Supabase ---------- */

async function fetchAllData() {
  const uid = session.user.id;

  const [lancRes, orcRes, metaRes, cfgRes] = await Promise.all([
    supabaseClient.from('lancamentos').select('*').order('data', { ascending: false }),
    supabaseClient.from('orcamentos').select('*'),
    supabaseClient.from('metas').select('*').order('created_at', { ascending: true }),
    supabaseClient.from('config').select('*').maybeSingle(),
  ]);

  for (const res of [lancRes, orcRes, metaRes, cfgRes]) {
    if (res.error) throw res.error;
  }

  state.lancamentos = (lancRes.data || []).map(rowToLancamento);

  state.orcamentos = {};
  (orcRes.data || []).forEach(r => { state.orcamentos[r.categoria] = Number(r.valor_planejado); });

  state.metas = (metaRes.data || []).map(rowToMeta);

  let cfg = cfgRes.data;
  if (!cfg) {
    // Primeiro login deste usuário: cria a linha de config com os padrões.
    const { data: novaCfg, error } = await supabaseClient
      .from('config')
      .insert({ user_id: uid })
      .select()
      .single();
    if (error) throw error;
    cfg = novaCfg;
  }

  state.config = { nome: cfg.nome || '', diaPagamento: cfg.dia_pagamento, privacidade: !!cfg.privacidade, tema: cfg.tema || 'claro' };
  state.categorias = (cfg.categorias && cfg.categorias.length) ? cfg.categorias : [...CATEGORIAS_PADRAO];

  await carregarContas();
}

/* ---------- Utilitários de formatação ---------- */

/** Respeita o modo privacidade: todo valor exibido na tela passa por aqui. */
function formatCurrency(value) {
  if (state.config.privacidade) return VALOR_OCULTO;
  return (value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/** Anima um valor em R$ subindo/descendo do último número exibido até o novo, em vez de trocar de uma vez. */
function animateStatValue(el, targetValue) {
  if (state.config.privacidade) {
    el.textContent = VALOR_OCULTO;
    statAnimStart.set(el, targetValue);
    return;
  }
  const startValue = statAnimStart.get(el) ?? 0;
  statAnimStart.set(el, targetValue);
  if (startValue === targetValue) {
    el.textContent = formatCurrency(targetValue);
    return;
  }
  const duration = 500;
  const startTime = performance.now();
  function tick(now) {
    const progress = Math.min((now - startTime) / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = startValue + (targetValue - startValue) * eased;
    el.textContent = current.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    if (progress < 1) requestAnimationFrame(tick);
    else el.textContent = formatCurrency(targetValue);
  }
  requestAnimationFrame(tick);
}

/** Vibração leve pra confirmar uma ação no iPhone — silencioso em navegadores sem suporte. */
function haptic(duration = 12) {
  if (navigator.vibrate) navigator.vibrate(duration);
}

function formatDateDisplay(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function monthLabel(year, month) {
  return `${MESES[month]} ${year}`;
}

/* ---------- Consultas de dados ---------- */

function getLancamentosForMonth(year, month) {
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  return state.lancamentos.filter(l => l.data.startsWith(prefix));
}

function computeTotals(lancs) {
  let receitas = 0, despesas = 0;
  for (const l of lancs) {
    if (l.tipo === 'receita') receitas += l.valor;
    else despesas += l.valor;
  }
  return { receitas, despesas, saldo: receitas - despesas };
}

function computeCategoriaBreakdown(lancs) {
  const map = {};
  for (const l of lancs) {
    if (l.tipo !== 'despesa') continue;
    map[l.categoria] = (map[l.categoria] || 0) + l.valor;
  }
  return Object.entries(map)
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value);
}

/** Saldo acumulado mês a mês (evolução patrimonial), desde o lançamento mais antigo até o mês de referência,
    recortado para os últimos `count` meses — assim o acumulado do início do recorte já reflete o histórico todo. */
function computeNetWorthEvolution(refYear, refMonth, count) {
  let cursorY = refYear, cursorM = refMonth;
  if (state.lancamentos.length) {
    const [y0, m0] = state.lancamentos.reduce((min, l) => l.data < min ? l.data : min, state.lancamentos[0].data).split('-');
    cursorY = parseInt(y0, 10);
    cursorM = parseInt(m0, 10) - 1;
  }
  let acumulado = 0;
  const porMes = [];
  while (cursorY < refYear || (cursorY === refYear && cursorM <= refMonth)) {
    acumulado += computeTotals(getLancamentosForMonth(cursorY, cursorM)).saldo;
    porMes.push({ label: `${MESES_ABREV[cursorM]}/${String(cursorY).slice(2)}`, saldo: acumulado });
    cursorM++;
    if (cursorM > 11) { cursorM = 0; cursorY++; }
  }
  return porMes.slice(-count);
}

/* ---------- Saudação ---------- */

function renderGreeting() {
  const el = document.getElementById('greeting');
  const nome = (state.config.nome || '').trim();
  if (!nome) { el.textContent = ''; el.hidden = true; return; }

  const h = new Date().getHours();
  let periodo = 'Boa noite';
  if (h >= 5 && h < 12) periodo = 'Bom dia';
  else if (h >= 12 && h < 18) periodo = 'Boa tarde';

  el.textContent = `${periodo}, ${nome}`;
  el.hidden = false;
}

/* ---------- Modo privacidade ---------- */

const OLHO_ABERTO = '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>';
const OLHO_FECHADO = '<path d="M3 3l18 18M10.6 10.6a3 3 0 004.2 4.2M9.9 5.2A9.5 9.5 0 0112 5c6.4 0 10 7 10 7a17 17 0 01-3.2 4.1M6.2 6.9A17 17 0 002 12s3.6 7 10 7c1.4 0 2.6-.2 3.7-.6"/>';

function renderPrivacidade() {
  const on = state.config.privacidade;
  const btn = document.getElementById('btn-privacidade');
  document.getElementById('icon-privacidade').innerHTML = on ? OLHO_FECHADO : OLHO_ABERTO;
  btn.classList.toggle('is-on', on);
  btn.setAttribute('aria-label', on ? 'Mostrar valores' : 'Ocultar valores');
  btn.title = on ? 'Mostrar valores' : 'Ocultar valores';
}

async function togglePrivacidade() {
  state.config.privacidade = !state.config.privacidade;
  renderAll();
  showToast(state.config.privacidade ? 'Valores ocultos' : 'Valores visíveis');
  const { error } = await supabaseClient
    .from('config')
    .update({ privacidade: state.config.privacidade })
    .eq('user_id', session.user.id);
  if (error) showToast('Não consegui salvar essa preferência agora');
}

/* ---------- Modo claro / escuro ---------- */

const TEMA_LOCAL_KEY = 'grana_tema';

/** Só aplica o tema na tela — não mexe em estado nem salva nada. */
function aplicarTema(tema) {
  document.documentElement.dataset.theme = tema === 'escuro' ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').setAttribute('content', tema === 'escuro' ? '#0F0D0B' : '#FDFDFC');
  document.querySelectorAll('#tema-toggle button').forEach(b => b.classList.toggle('is-active', b.dataset.tema === tema));
}

async function alternarTema(tema) {
  if (tema === state.config.tema) return;
  state.config.tema = tema;
  aplicarTema(tema);
  // Guarda localmente pra próxima abertura já nascer no tema certo, sem esperar
  // o Supabase responder (evita o flash de um tema errado por uma fração de segundo).
  localStorage.setItem(TEMA_LOCAL_KEY, tema);
  const { error } = await supabaseClient
    .from('config')
    .update({ tema })
    .eq('user_id', session.user.id);
  if (error) showToast('Não consegui salvar essa preferência agora');
}

function initTemaToggle() {
  document.getElementById('tema-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tema]');
    if (btn) alternarTema(btn.dataset.tema);
  });
}

/* ---------- Contagem para o salário ---------- */

/** Saldo em que o "quanto posso gastar" se baseia: o dinheiro do dia a dia (conta corrente, carteira, outras).
    Poupança e investimentos ficam de fora, porque não são pra gastar. */
function saldoParaGastar() {
  const doDiaADia = contasAtivas().filter(c => c.tipo !== 'poupanca' && c.tipo !== 'investimento');
  return { valor: arredonda(doDiaADia.reduce((s, c) => s + saldoDaConta(c), 0)), rotulo: 'Saldo nas contas do dia a dia' };
}

const STATUS_HOJE = {
  verde: { chip: 'No ritmo' },
  amarelo: { chip: 'Atenção' },
  vermelho: { chip: 'Sem folga' },
};

/** Card do topo do Resumo: quanto dá pra gastar por dia até o próximo salário, já separando o que vai vencer. */
function renderQuantoPosso() {
  const card = document.getElementById('hoje-card');
  const hoje = new Date();
  const vendoMesAtual = currentYear === hoje.getFullYear() && currentMonth === hoje.getMonth();
  if (!vendoMesAtual) { card.hidden = true; return; }

  // Sem nenhuma receita e com todas as contas começando em zero, o app ainda não sabe quanto a pessoa tem (mesmo que já
  // haja despesa): o card fica neutro e convida a lançar, sem alarme.
  const vazio = !state.lancamentos.some(l => l.tipo === 'receita') && contasAtivas().every(c => c.saldoInicial === 0);
  document.getElementById('hoje-chip').hidden = vazio;
  document.getElementById('hoje-sub').hidden = vazio;
  document.getElementById('hoje-novo').hidden = !vazio;
  document.getElementById('hoje-detalhe').hidden = vazio;
  if (vazio) {
    card.dataset.status = 'vazio';
    document.getElementById('hoje-valor').textContent = '—';
    document.getElementById('hoje-dica').textContent = 'Ainda não sei quanto você tem. Lance sua receita ou o saldo da sua conta e eu calculo quanto você pode gastar por dia.';
    document.getElementById('hoje-antigas').hidden = true;
    card.hidden = false;
    return;
  }

  const hojeIso = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`;
  const base = saldoParaGastar();
  const itens = contasAPagar({ lancamentos: state.lancamentos, cartoes: state.cartoes, faturas: state.faturas });
  const r = quantoPossoGastar({
    hoje: hojeIso, diaPagamento: state.config.diaPagamento, saldo: base.valor, itens,
    mediaDiaria: mediaDiariaDeGastos(state.lancamentos, hojeIso),
    diasDeUso: diasDeHistorico(state.lancamentos, hojeIso),
  });

  card.dataset.status = r.status;
  document.getElementById('hoje-chip').textContent = STATUS_HOJE[r.status].chip;
  document.getElementById('hoje-valor').textContent = formatCurrency(Math.max(r.porDia, 0));
  const ate = r.temSalario ? `até o próximo salário (dia ${r.limite.slice(8)}/${r.limite.slice(5, 7)})` : 'até o fim do mês';
  document.getElementById('hoje-sub').textContent = `por dia · ${r.dias === 1 ? '1 dia' : r.dias + ' dias'} ${ate}`;

  let dica;
  if (r.status === 'vermelho') {
    dica = r.disponivel < 0
      ? `As contas até lá passam do que você tem: faltam ${formatCurrency(Math.abs(r.disponivel))}. Dá para segurar os gastos e ver o que pode esperar.`
      : 'Não sobra nada depois das contas até lá. Segure os gastos.';
  } else if (r.status === 'amarelo') {
    dica = `Menos que o seu ritmo normal (${formatCurrency(r.mediaDiaria)} por dia). Vale segurar um pouco.`;
  } else if (r.aprendendo) {
    dica = 'Sobra depois das contas até lá.';
  } else {
    dica = r.mediaDiaria > 0 ? `Dá para manter o seu ritmo normal (${formatCurrency(r.mediaDiaria)} por dia).` : 'Sobra com folga depois das contas até lá.';
  }
  // Nas primeiras semanas a média do seu gasto ainda não diz muito: o amarelo fica de fora e o app avisa.
  if (r.aprendendo) dica += ' Ainda estou aprendendo o seu ritmo de gastos; por enquanto só aviso quando falta dinheiro.';
  document.getElementById('hoje-dica').textContent = dica;

  // Pendências atrasadas há muito tempo não entram na conta, mas não podem sumir da vista.
  const antigasEl = document.getElementById('hoje-antigas');
  if (r.antigas.length) {
    antigasEl.textContent = `Você tem ${r.antigas.length} ${r.antigas.length === 1 ? 'conta antiga atrasada' : 'contas antigas atrasadas'} (${formatCurrency(r.totalAntigas)}) fora dessa conta. Ver`;
    antigasEl.hidden = false;
  } else {
    antigasEl.hidden = true;
  }

  const lista = r.considerados.map(i =>
    `<div class="hoje-item"><span>${escapeHtml(i.descricao)} · vence ${i.data.slice(8)}/${i.data.slice(5, 7)}</span><span>${formatCurrency(i.valor)}</span></div>`).join('');
  const antigas = r.antigas.map(i => {
    const atributo = i.tipo === 'fatura' ? `data-antiga-fatura="${i.cartaoId}" data-ref="${i.ref}"` : `data-antiga-lanc="${i.id}"`;
    return `<button type="button" class="hoje-item antiga" ${atributo}><span>${escapeHtml(i.descricao)} · venceu ${i.data.slice(8)}/${i.data.slice(5, 7)}/${i.data.slice(0, 4)}</span><span>${formatCurrency(i.valor)}</span></button>`;
  }).join('');
  document.getElementById('hoje-conta').innerHTML = `
    <div class="hoje-linha"><span>${base.rotulo}</span><strong>${formatCurrency(r.saldo)}</strong></div>
    <div class="hoje-linha"><span>− Contas e faturas até lá</span><strong>${formatCurrency(r.aPagar)}</strong></div>
    ${lista}
    <div class="hoje-linha total"><span>= Disponível</span><strong>${formatCurrency(r.disponivel)}</strong></div>
    <div class="hoje-linha"><span>÷ Dias</span><strong>${r.dias}</strong></div>
    <p class="hoje-nota">Conta que vence no dia do salário não entra, porque você paga com o salário novo. Só conta pendente e fatura em aberto entram; marque as pagas como pagas para o número ficar certo.</p>
    ${r.antigas.length ? `<div class="hoje-antigas-lista"><p class="hoje-nota"><strong>Atrasadas há mais de 60 dias (fora da conta):</strong> se já foram pagas, marque como pagas; se não valem mais, exclua.</p>${antigas}</div>` : ''}`;
  card.hidden = false;
}

function computeInsight(year, month) {
  const atual = computeTotals(getLancamentosForMonth(year, month));
  let py = year, pm = month - 1;
  if (pm < 0) { pm = 11; py -= 1; }
  const anterior = computeTotals(getLancamentosForMonth(py, pm));

  if (anterior.despesas <= 0) return null; // sem base de comparação

  const variacao = ((atual.despesas - anterior.despesas) / anterior.despesas) * 100;
  if (Math.abs(variacao) < 1) return null; // variação pequena demais para valer destaque

  const catAtual = computeCategoriaBreakdown(getLancamentosForMonth(year, month));
  const catAnteriorMap = {};
  computeCategoriaBreakdown(getLancamentosForMonth(py, pm)).forEach(c => { catAnteriorMap[c.label] = c.value; });

  let maiorAumento = null;
  catAtual.forEach(c => {
    const diff = c.value - (catAnteriorMap[c.label] || 0);
    if (diff > 0 && (!maiorAumento || diff > maiorAumento.diff)) maiorAumento = { categoria: c.label, diff };
  });

  const sinal = variacao > 0 ? 'a mais' : 'a menos';
  let texto = `Você gastou <strong>${Math.abs(variacao).toFixed(0)}% ${sinal}</strong> do que em ${MESES[pm]}`;
  if (maiorAumento && variacao > 0) {
    texto += `, principalmente em <strong>${escapeHtml(maiorAumento.categoria)}</strong> (+${formatCurrency(maiorAumento.diff)})`;
  }
  return texto + '.';
}

function renderInsight() {
  const card = document.getElementById('insight-card');
  if (state.config.privacidade) { card.hidden = true; return; }

  const texto = computeInsight(currentYear, currentMonth);
  if (!texto) { card.hidden = true; return; }
  document.getElementById('insight-texto').innerHTML = texto;
  card.hidden = false;
}

/* ---------- Navegação por abas ---------- */

const TAB_TITLES = { resumo: 'Resumo Mensal', lancamentos: 'Lançamentos', contas: 'Contas', fatura: 'Fatura', planejar: 'Planejar', ajustes: 'Ajustes' };

/* Planejar tem duas partes: Orçamento e Metas. A última escolhida fica guardada neste aparelho (só conforto). */
const PLANEJAR_SUB_KEY = 'grana_planejar_aba';
const PLANEJAR_SUBS = ['orcamento', 'metas'];
let planejarSub = (() => {
  try { const v = localStorage.getItem(PLANEJAR_SUB_KEY); if (PLANEJAR_SUBS.includes(v)) return v; } catch (e) { /* sem localStorage: abre no Orçamento */ }
  return 'orcamento';
})();
let abaAtual = 'resumo';

/** Mostra a parte pedida do Planejar e guarda a escolha para a próxima vez. */
function mostrarPlanejarSub(sub) {
  if (!PLANEJAR_SUBS.includes(sub)) sub = 'orcamento';
  planejarSub = sub;
  try { localStorage.setItem(PLANEJAR_SUB_KEY, sub); } catch (e) { /* só conforto */ }
  PLANEJAR_SUBS.forEach(s => { document.getElementById('planejar-' + s).hidden = (s !== sub); });
  document.querySelectorAll('#planejar-toggle button').forEach(b => {
    const ativo = b.dataset.sub === sub;
    b.classList.toggle('is-active', ativo);
    b.setAttribute('aria-selected', String(ativo));
  });
  atualizarSeletorDeMes();
}

/** O mês do topo vale para o Orçamento; Metas, Contas, Fatura e Ajustes não são por mês (a fatura tem a própria navegação). */
function atualizarSeletorDeMes() {
  const semMes = abaAtual === 'contas' || abaAtual === 'fatura' || abaAtual === 'ajustes' || (abaAtual === 'planejar' && planejarSub === 'metas');
  document.getElementById('month-switcher').hidden = semMes;
}

function switchTab(tab, sub) {
  // Os campos são preenchidos ao entrar na aba; tocar de novo nela não apaga o que ainda não foi salvo.
  if (tab === 'ajustes' && abaAtual !== 'ajustes') preencherAjustes();
  abaAtual = tab;
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('is-active'));
  document.getElementById('tab-' + tab).classList.add('is-active');

  // A fatura é aberta a partir de um cartão e não tem item no menu: o destaque fica em "Contas".
  const abaDoMenu = tab === 'fatura' ? 'contas' : tab;
  document.querySelectorAll('.nav-item[data-tab]').forEach(b => b.classList.toggle('is-active', b.dataset.tab === abaDoMenu));
  document.querySelectorAll('.tabbar-item[data-tab]').forEach(b => b.classList.toggle('is-active', b.dataset.tab === abaDoMenu));

  document.getElementById('page-title').textContent = TAB_TITLES[tab];
  // Nos Ajustes o botão "+" sai da frente, para não cobrir o botão Sair.
  document.getElementById('fab-novo-lancamento').hidden = tab === 'ajustes';
  // Em Planejar, `sub` (se vier, como no "Ver orçamento" do Resumo) escolhe a parte; sem `sub`, vale a última escolha guardada.
  if (tab === 'planejar') mostrarPlanejarSub(sub || planejarSub);
  else atualizarSeletorDeMes();

  renderAll();
}

function initTabNav() {
  document.getElementById('hero-contas').addEventListener('click', () => switchTab('contas'));
  document.querySelectorAll('[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab, btn.dataset.sub));
  });
  document.querySelectorAll('#planejar-toggle button').forEach(btn => {
    btn.addEventListener('click', () => mostrarPlanejarSub(btn.dataset.sub));
  });
  mostrarPlanejarSub(planejarSub);
}

/* ---------- Seletor de mês ---------- */

function initMonthSwitcher() {
  document.getElementById('month-prev').addEventListener('click', () => {
    currentMonth--;
    if (currentMonth < 0) { currentMonth = 11; currentYear--; }
    renderAll();
  });
  document.getElementById('month-next').addEventListener('click', () => {
    currentMonth++;
    if (currentMonth > 11) { currentMonth = 0; currentYear++; }
    renderAll();
  });
}

/** Mini linha da evolução patrimonial (últimos 6 meses) no canto do cartão de saldo. */
function renderHeroSpark() {
  const box = document.getElementById('hero-spark');
  const dados = computeNetWorthEvolution(currentYear, currentMonth, 6).map(d => d.saldo);
  if (dados.length < 2) { box.innerHTML = ''; return; }
  const w = 220, h = 64, pad = 6;
  const min = Math.min(...dados), max = Math.max(...dados), faixa = (max - min) || 1;
  const pts = dados.map((v, i) => [pad + (i * (w - pad * 2)) / (dados.length - 1), pad + (h - pad * 2) - ((v - min) / faixa) * (h - pad * 2)]);
  const linha = pts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ');
  const ult = pts[pts.length - 1];
  box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
    <polyline points="${linha}" fill="none" stroke="currentColor" stroke-opacity=".85" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${ult[0].toFixed(1)}" cy="${ult[1].toFixed(1)}" r="4" fill="currentColor"/></svg>
    <span>Evolução em ${dados.length} meses</span>`;
}

/* ---------- Gastos por categoria: ranking ---------- */

const RANKING_VISIVEIS = 6;
let rankingExpandido = false;

/** Lista ordenada do que mais pesou: barra proporcional à maior categoria, % do total e variação vs. mês anterior. */
function renderCategoriaRanking(breakdown) {
  const box = document.getElementById('cat-ranking');
  box.innerHTML = '';
  const total = breakdown.reduce((s, b) => s + b.value, 0);
  if (!breakdown.length || total <= 0) {
    box.innerHTML = '<div class="chart-empty">Sem despesas neste mês.</div>';
    return;
  }

  let py = currentYear, pm = currentMonth - 1;
  if (pm < 0) { pm = 11; py -= 1; }
  const anterior = {};
  computeCategoriaBreakdown(getLancamentosForMonth(py, pm)).forEach(c => { anterior[c.label] = c.value; });
  const temBase = Object.keys(anterior).length > 0;

  const maior = breakdown[0].value;
  const lista = rankingExpandido ? breakdown : breakdown.slice(0, RANKING_VISIVEIS);

  lista.forEach((c, i) => {
    const pct = (c.value / total) * 100;
    const cor = corCategoria(c.label);

    let delta = '';
    if (temBase) {
      const antes = anterior[c.label];
      if (!antes) {
        delta = '<span class="cat-delta is-new">novo</span>';
      } else {
        const v = ((c.value - antes) / antes) * 100;
        if (Math.abs(v) >= 1) {
          delta = `<span class="cat-delta ${v > 0 ? 'is-up' : 'is-down'}">${v > 0 ? '↑' : '↓'} ${Math.abs(v).toFixed(0)}%</span>`;
        }
      }
    }

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'cat-row';
    row.dataset.categoria = c.label;
    row.setAttribute('aria-label', `Ver lançamentos de ${c.label}`);
    row.innerHTML = `
      <span class="cat-row-top">
        <span class="cat-name">${iconeCategoriaHtml(c.label)}<span class="name-text">${escapeHtml(c.label)}</span></span>
        <span class="cat-value">${formatCurrency(c.value)}</span>
      </span>
      <span class="cat-bar"><span class="cat-bar-fill" style="width:${(c.value / maior * 100).toFixed(1)}%;background:${cor}"></span></span>
      <span class="cat-row-bottom"><span>${pct.toFixed(1)}% do total</span>${delta}</span>
    `;
    box.appendChild(row);
  });

  if (breakdown.length > RANKING_VISIVEIS) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'cat-more';
    more.textContent = rankingExpandido ? 'Mostrar menos' : `Ver todas (${breakdown.length})`;
    more.dataset.toggleRanking = '1';
    box.appendChild(more);
  }
}

function initCategoriaRanking() {
  document.getElementById('cat-ranking').addEventListener('click', (e) => {
    if (e.target.closest('[data-toggle-ranking]')) {
      rankingExpandido = !rankingExpandido;
      renderResumo();
      return;
    }
    const row = e.target.closest('.cat-row');
    if (!row) return;
    // Leva direto pros lançamentos dessa categoria, só despesas, pra conferir item por item.
    const sel = document.getElementById('filter-categoria');
    if (![...sel.options].some(o => o.value === row.dataset.categoria)) return;
    sel.value = row.dataset.categoria;
    document.getElementById('filter-tipo').value = 'despesa';
    document.getElementById('search-lanc').value = '';
    switchTab('lancamentos');
  });
}


/* ---------- Ícones de categoria ---------- */
// Traços simples (24x24, só contorno). A escolha é por palavra-chave no nome da categoria,
// já que as categorias são do usuário; o que não casar com nada recebe a etiqueta genérica.
const ICONES_CATEGORIA = {
  casa: '<path d="M3 11l9-8 9 8M5 10v10h14V10M10 20v-6h4v6"/>',
  mercado: '<path d="M3 4h2l2.4 11h10.2L20 7H6.2"/><path d="M9 20h.01M17 20h.01"/>',
  comida: '<path d="M6 3v8M4 3v5a2 2 0 004 0V3M6 11v10M17 3c-2 1.5-3 4-3 7v3h3V3zM17 13v8"/>',
  carro: '<path d="M5 16v-5l2-5h10l2 5v5M3 16h18M7 19v-3M17 19v-3M7 12h10"/>',
  saude: '<path d="M12 20s-7-4.4-7-10a4 4 0 017-2.4A4 4 0 0119 10c0 5.6-7 10-7 10z"/>',
  lazer: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4 0 007 0M9 9.5h.01M15 9.5h.01"/>',
  estudo: '<path d="M2 9l10-5 10 5-10 5zM6 11.5V16c0 1.5 3 3 6 3s6-1.5 6-3v-4.5M22 9v6"/>',
  assinatura: '<path d="M17 2l3 3-3 3M3 11V9a4 4 0 014-4h13M7 22l-3-3 3-3M21 13v2a4 4 0 01-4 4H4"/>',
  compras: '<path d="M5 8h14l-1 12H6zM9 8V6a3 3 0 016 0v2"/>',
  esporte: '<path d="M8 4h8v5a4 4 0 01-8 0zM8 6H4v1a3 3 0 003 3M16 6h4v1a3 3 0 01-3 3M12 13v4M8 21h8M10 17h4"/>',
  jogo: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9h.01M15 9h.01M12 12h.01M9 15h.01M15 15h.01"/>',
  conta: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  viagem: '<path d="M2 14l20-9-6 16-4-7z"/>',
  presente: '<path d="M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 010-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 000-5C13 2 12 7 12 7z"/>',
  carteira: '<path d="M3 7h16a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2zM3 7l2-3h12M16 13h.01"/>',
  etiqueta: '<path d="M3 12V4h8l10 10-8 8zM7.5 8.5h.01"/>',
  tv: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M10 8.5v4.5l4-2.25zM8 21h8"/>',
  musica: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  cruz: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  celular: '<rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18h2"/>',
  wifi: '<path d="M2 9a15 15 0 0120 0M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M12 19.5h.01"/>',
  gota: '<path d="M12 3s6 6.5 6 11a6 6 0 01-12 0c0-4.5 6-11 6-11z"/>',
  combustivel: '<path d="M4 21V5a2 2 0 012-2h6a2 2 0 012 2v16M3 21h12M14 9h2a2 2 0 012 2v5a1.5 1.5 0 003 0V8l-3-3M7 8h4"/>',
  halter: '<path d="M6.5 6.5v11M17.5 6.5v11M3.5 9v6M20.5 9v6M6.5 12h11"/>',
  camisa: '<path d="M8 3L3 6l2 4 3-1v12h8V9l3 1 2-4-5-3a4 4 0 01-8 0z"/>',
  cartao: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6 15h4"/>',
  troca: '<path d="M7 7h13l-3-3M17 17H4l3 3"/>',
  recibo: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>',
  escudo: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  filme: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  ingresso: '<path d="M3 9V7a1 1 0 011-1h16a1 1 0 011 1v2a3 3 0 000 6v2a1 1 0 01-1 1H4a1 1 0 01-1-1v-2a3 3 0 000-6z"/><path d="M14 6v12"/>',
  cafe: '<path d="M4 9h13v5a5 5 0 01-5 5H9a5 5 0 01-5-5zM17 10h2a2 2 0 010 4h-2M7 3v2M11 3v2M15 3v2"/>',
  pata: '<circle cx="6" cy="10" r="1.8"/><circle cx="10" cy="6" r="1.8"/><circle cx="14" cy="6" r="1.8"/><circle cx="18" cy="10" r="1.8"/><path d="M12 12c-3 0-5 3-5 5.2 0 1.5 1.5 2 3 1.5 1-.3 1.5-.5 2-.5s1 .2 2 .5c1.5.5 3-.1 3-1.5C17 15 15 12 12 12z"/>',
  tesoura: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.1 8.1L20 20M8.1 15.9L20 4"/>',
  livro: '<path d="M4 5a2 2 0 012-2h13v16H6a2 2 0 00-2 2zM4 19a2 2 0 012-2h13"/>',
  grafico: '<path d="M3 17l6-6 4 4 8-8M15 7h6v6"/>',
  cama: '<path d="M3 18V6M3 14h18v4M21 14v-2a3 3 0 00-3-3h-7v5M7.5 11.5h.01"/>',
  game: '<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M7 10v5M4.5 12.5h5M15.5 11h.01M18 14h.01"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 20h20"/>',
};
const ICONE_POR_PALAVRA = [
  [/moradia|casa|alug|condom|imovel/, 'casa'],
  [/restaurante|delivery|lanche|comida|ifood|bar\b|padaria/, 'comida'],
  [/aliment|mercado|supermerc|feira/, 'mercado'],
  [/transporte|uber|combust|carro|gasolina|onibus|metro|veiculo/, 'carro'],
  [/saude|farmac|medic|dentist|plano de saude/, 'saude'],
  [/lazer|diversao|cinema|entreten|festa|balada/, 'lazer'],
  [/educa|curso|escola|faculdade|livro/, 'estudo'],
  [/assinat|streaming|netflix|spotify|mensalidade/, 'assinatura'],
  [/compra|loja|roupa|shopping|vestuario|pessoais/, 'compras'],
  [/esporte|academia|fitness|treino/, 'esporte'],
  [/aposta|jogo|bet|cartola|cassino/, 'jogo'],
  [/luz|energia|agua|internet|telefone|conta|gas\b/, 'conta'],
  [/viagem|passagem|hotel|ferias/, 'viagem'],
  [/presente/, 'presente'],
  [/salario|renda|receita|invest|rendimento/, 'carteira'],
];

function iconeDaCategoria(nome) {
  const chave = (nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const achado = ICONE_POR_PALAVRA.find(([re]) => re.test(chave));
  return ICONES_CATEGORIA[achado ? achado[1] : 'etiqueta'];
}


// A descrição do lançamento ("Netflix", "Uber", "Farmácia") diz mais sobre o que foi do que a categoria,
// então ela tem prioridade; só quando nada casa é que vale o ícone da categoria.
const ICONE_POR_DESCRICAO = [
  [/uber|\b99\b|taxi|cabify|onibus|metro\b|bilhete unico|pedagio|estacion|oficina|mecanic|pneu|ipva|licenciamento/, 'carro'],
  [/gasolina|combust|posto|etanol|alcool|diesel|abastec/, 'combustivel'],
  [/ifood|rappi|restaurante|lanche|pizza|burger|hamburg|mcdonald|subway|sushi|churrasc|marmita|almoco|jantar|delivery|padaria|pastel|acai/, 'comida'],
  [/cafe|starbucks|\bbar\b|cerveja|chopp|boteco|happy hour/, 'cafe'],
  [/mercado|supermerc|atacad|assai|carrefour|hortifruti|acougue|sacolao|feira|compras do mes/, 'mercado'],
  [/netflix|disney|hbo|prime video|globoplay|youtube|streaming|paramount|apple tv|crunchyroll/, 'tv'],
  [/spotify|deezer|apple music|musica/, 'musica'],
  [/farmacia|drogaria|remedio|medic|consulta|exame|dentista|hospital|clinica|psicolog|terapia|plano de saude|unimed/, 'cruz'],
  [/academia|smartfit|crossfit|personal|treino|suplemento|whey/, 'halter'],
  [/aluguel|condominio|iptu|financiamento|reforma|imobili/, 'casa'],
  [/\bluz\b|energia|enel|cpfl|cemig|eletric/, 'conta'],
  [/\bagua\b|sabesp|saneamento|copasa/, 'gota'],
  [/internet|wifi|fibra|banda larga/, 'wifi'],
  [/celular|telefone|\bvivo\b|\bclaro\b|\btim\b|\boi\b|recarga/, 'celular'],
  [/cartao|fatura|nubank|\binter\b|\bc6\b|itau|bradesco|santander|anuidade/, 'cartao'],
  [/\bpix\b|transferencia|\bted\b|\bdoc\b|saque|deposito/, 'troca'],
  [/boleto|imposto|taxa|darf|multa|tarifa|\biss\b|inss/, 'recibo'],
  [/seguro|previdencia/, 'escudo'],
  [/cinema|filme/, 'filme'],
  [/\bshow\b|ingresso|teatro|festival|evento|balada|festa/, 'ingresso'],
  [/steam|playstation|\bpsn\b|xbox|nintendo|\bgame\b|riot|valorant|fifa/, 'game'],
  [/\bbet\b|bet365|aposta|cassino|tigrinho|loteria|mega.?sena|cartola|\bjogo\b/, 'jogo'],
  [/roupa|camisa|calca|tenis|sapato|sandalia|shein|renner|zara|vestuario|blusa|jaqueta/, 'camisa'],
  [/notebook|computador|mouse|teclado|monitor|eletron|iphone|samsung|fone|headphone|airpods|tablet|ipad/, 'laptop'],
  [/cabelo|barbear|barbearia|salao|manicure|estetica|depila|corte/, 'tesoura'],
  [/\bpet\b|racao|veterin|cachorro|gato|petshop/, 'pata'],
  [/curso|faculdade|escola|udemy|alura|matricula|apostila|idioma|ingles/, 'estudo'],
  [/livro|kindle|livraria/, 'livro'],
  [/hotel|hospedagem|airbnb|pousada/, 'cama'],
  [/viagem|passagem|\bvoo\b|latam|decolar|booking/, 'viagem'],
  [/presente|aniversario|natal|cesta/, 'presente'],
  [/salario|pagamento|renda|freela|comissao|bonus|13o|decimo|reembolso|estorno|cashback|rendimento|dividendo/, 'carteira'],
  [/invest|tesouro|\bcdb\b|acoes|\bfii\b|poupanca|aporte|cripto|bitcoin|reserva/, 'grafico'],
  [/doacao|dizimo|igreja|caridade/, 'saude'],
  [/esporte|futebol|quadra|\bbola\b/, 'esporte'],
];

function semAcento(texto) {
  return (texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function iconeDoLancamento(descricao, categoria) {
  const achado = ICONE_POR_DESCRICAO.find(([re]) => re.test(semAcento(descricao)));
  return achado ? ICONES_CATEGORIA[achado[1]] : iconeDaCategoria(categoria);
}

/** Bolinha com o ícone da categoria, na cor fixa dela. */
function iconeCategoriaHtml(nome, descricao) {
  const traco = descricao ? iconeDoLancamento(descricao, nome) : iconeDaCategoria(nome);
  return `<span class="cat-ico" style="--c:${corCategoria(nome)}" aria-hidden="true"><svg viewBox="0 0 24 24">${traco}</svg></span>`;
}

/* ---------- Contas a vencer (card do Resumo) ---------- */

const VENCER_DIAS = 3;      // avisa de hoje até 3 dias à frente, mais as atrasadas
const VENCER_VISIVEIS = 5;

function textoDoVencimento(faltam) {
  if (faltam < 0) return { texto: `Atrasada há ${-faltam} ${faltam === -1 ? 'dia' : 'dias'}`, urgente: true };
  if (faltam === 0) return { texto: 'Vence hoje', urgente: true };
  if (faltam === 1) return { texto: 'Vence amanhã', urgente: true };
  return { texto: `Vence em ${faltam} dias`, urgente: false };
}

/** Contas pendentes e faturas de cartão que vencem nos próximos 3 dias (ou já passaram), no topo do Resumo. */
function renderContasAVencer() {
  const card = document.getElementById('vencer-card');
  const d = new Date();
  const hojeIso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const itens = contasAPagar({ lancamentos: state.lancamentos, cartoes: state.cartoes, faturas: state.faturas });
  const proximos = vencimentosProximos(itens, hojeIso, VENCER_DIAS);
  if (!proximos.length) { card.hidden = true; return; }

  const total = arredonda(proximos.reduce((s, i) => s + i.valor, 0));
  document.getElementById('vencer-sub').textContent = `${formatCurrency(total)} nos próximos dias`;
  const visiveis = proximos.slice(0, VENCER_VISIVEIS);
  document.getElementById('vencer-lista').innerHTML = visiveis.map(i => {
    const { texto, urgente } = textoDoVencimento(i.faltam);
    const lanc = i.tipo === 'conta' ? state.lancamentos.find(l => l.id === i.id) : null;
    const icone = i.tipo === 'fatura'
      ? `<span class="cat-ico" style="--c:var(--text)" aria-hidden="true"><svg viewBox="0 0 24 24">${ICONE_CARTAO}</svg></span>`
      : iconeCategoriaHtml(lanc ? lanc.categoria : '', i.descricao);
    const acao = i.tipo === 'fatura'
      ? `<button type="button" class="btn btn-ghost vencer-acao" data-vencer-fatura="${i.cartaoId}" data-ref="${i.ref}">Ver fatura</button>`
      : `<button type="button" class="btn btn-ghost vencer-acao" data-vencer-paga="${i.id}">Marcar paga</button>`;
    return `
      <div class="vencer-item">
        ${icone}
        <div class="vencer-texto"><strong>${escapeHtml(i.descricao)}</strong><small class="${urgente ? 'urgente' : ''}">${texto} · ${i.data.slice(8)}/${i.data.slice(5, 7)}</small></div>
        <div class="vencer-dir"><span class="vencer-valor">${formatCurrency(i.valor)}</span>${acao}</div>
      </div>`;
  }).join('') + (proximos.length > VENCER_VISIVEIS ? `<p class="budget-alert-more">e mais ${proximos.length - VENCER_VISIVEIS}: veja em Lançamentos e Contas</p>` : '');
  card.hidden = false;
}

async function marcarContaComoPaga(id) {
  const atual = state.lancamentos.find(l => l.id === id);
  // Vencimento futuro: a data passa a ser hoje, senão o dinheiro só sairia do saldo no dia do vencimento.
  const hoje = hojeIso();
  const novaData = atual ? dataAoMarcarPaga(atual.data, hoje) : hoje;
  const ajustou = !!atual && novaData !== atual.data;
  const campos = ajustou ? { status: 'pago', data: novaData } : { status: 'pago' };
  const { data, error } = await supabaseClient.from('lancamentos').update(campos).eq('id', id).select().single();
  if (error) { showToast('Erro ao marcar como paga: ' + error.message); return; }
  const idx = state.lancamentos.findIndex(l => l.id === id);
  if (idx >= 0) state.lancamentos[idx] = rowToLancamento(data);
  haptic();
  showToast(ajustou ? 'Marcada como paga. A data virou hoje, e o valor já saiu do saldo.' : 'Marcada como paga', ajustou ? 4500 : undefined);
  renderAll();
}

function initQuantoPosso() {
  const detalhe = document.querySelector('.hoje-detalhe');
  document.getElementById('hoje-antigas').addEventListener('click', () => {
    detalhe.open = true;
    const alvo = document.querySelector('.hoje-antigas-lista');
    if (alvo) alvo.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  document.getElementById('hoje-conta').addEventListener('click', (e) => {
    const lanc = e.target.closest('[data-antiga-lanc]');
    if (lanc) { openLancamentoModal(lanc.dataset.antigaLanc); return; }
    const fatura = e.target.closest('[data-antiga-fatura]');
    if (fatura) abrirFatura(fatura.dataset.antigaFatura, fatura.dataset.ref);
  });
}

function initContasAVencer() {
  document.getElementById('vencer-lista').addEventListener('click', (e) => {
    const paga = e.target.closest('[data-vencer-paga]');
    if (paga) { marcarContaComoPaga(paga.dataset.vencerPaga); return; }
    const fatura = e.target.closest('[data-vencer-fatura]');
    if (fatura) abrirFatura(fatura.dataset.vencerFatura, fatura.dataset.ref);
  });
}

/* ---------- Alertas de orçamento ---------- */

const ORCAMENTO_ALERTA_PCT = 80;

function gastoCategoriaNoMes(categoria, year, month) {
  return getLancamentosForMonth(year, month)
    .filter(l => l.tipo === 'despesa' && l.categoria === categoria)
    .reduce((s, l) => s + l.valor, 0);
}

/** % do orçamento da categoria já usado no mês da data (0 se a categoria não tem orçamento definido). */
function pctOrcamento(categoria, dataIso) {
  const planejado = state.orcamentos[categoria] || 0;
  if (planejado <= 0) return 0;
  const [y, m] = dataIso.split('-').map(Number);
  return (gastoCategoriaNoMes(categoria, y, m - 1) / planejado) * 100;
}

/** Categorias do mês com 80% ou mais do orçamento usado, da mais apertada pra menos. */
function computeAlertasOrcamento(year, month) {
  const alertas = [];
  state.categorias.forEach(cat => {
    const planejado = state.orcamentos[cat] || 0;
    if (planejado <= 0) return;
    const gasto = gastoCategoriaNoMes(cat, year, month);
    const pct = (gasto / planejado) * 100;
    if (pct >= ORCAMENTO_ALERTA_PCT) alertas.push({ categoria: cat, planejado, gasto, pct, estourou: pct > 100 });
  });
  return alertas.sort((a, b) => b.pct - a.pct);
}

/** Depois de salvar uma despesa, avisa na hora se ela fez a categoria cruzar 80% ou 100% do orçamento. */
function avisarOrcamento(categoria, dataIso, pctAntes) {
  const pctDepois = pctOrcamento(categoria, dataIso);
  if (pctDepois > 100 && pctAntes <= 100) {
    showToast(`Atenção: o orçamento de ${categoria} estourou neste mês.`, 5000);
  } else if (pctDepois >= ORCAMENTO_ALERTA_PCT && pctAntes < ORCAMENTO_ALERTA_PCT) {
    showToast(`Atenção: ${categoria} chegou a ${Math.floor(pctDepois)}% do orçamento.`, 5000);
  }
}

function renderAlertasOrcamento() {
  const card = document.getElementById('budget-alert-card');
  const lista = document.getElementById('budget-alert-list');
  const alertas = computeAlertasOrcamento(currentYear, currentMonth);
  if (!alertas.length) { card.hidden = true; return; }

  const MAX = 4;
  lista.innerHTML = alertas.slice(0, MAX).map(a => `
    <div class="budget-alert-item">
      <div class="budget-alert-row">
        <span class="budget-alert-name">${iconeCategoriaHtml(a.categoria)}<span class="name-text">${escapeHtml(a.categoria)}</span></span>
        <span class="budget-alert-note ${a.estourou ? 'is-over' : ''}">${Math.floor(a.pct)}%</span>
      </div>
      <div class="budget-bar-wrap"><div class="budget-bar ${a.estourou ? 'over' : 'warn'}" style="width:${Math.min(100, a.pct)}%"></div></div>
      <div class="budget-alert-values">${formatCurrency(a.gasto)} de ${formatCurrency(a.planejado)}${a.estourou ? ` · <span class="budget-alert-over">estourou ${formatCurrency(a.gasto - a.planejado)}</span>` : ''}</div>
    </div>
  `).join('') + (alertas.length > MAX ? `<p class="budget-alert-more">e mais ${alertas.length - MAX} em Planejar › Orçamento</p>` : '');
  card.hidden = false;
}

/* ---------- Cor das categorias ---------- */

/** Cor fixa por categoria (posição na lista de categorias), igual no ranking e nos ícones — assim "azul" é sempre a mesma coisa. */
function corCategoria(cat) {
  const i = state.categorias.indexOf(cat);
  return CHART_PALETTE[(i >= 0 ? i : state.categorias.length) % CHART_PALETTE.length];
}

function renderMonthLabel() {
  document.getElementById('month-label').textContent = monthLabel(currentYear, currentMonth);
}

/* ---------- Render: Resumo Mensal ---------- */

function renderResumo() {
  const lancs = getLancamentosForMonth(currentYear, currentMonth);
  const { receitas, despesas, saldo } = computeTotals(lancs);

  animateStatValue(document.getElementById('stat-receitas'), receitas);
  animateStatValue(document.getElementById('stat-despesas'), despesas);
  const saldoEl = document.getElementById('stat-saldo');
  animateStatValue(saldoEl, saldo);
  saldoEl.classList.toggle('positive', saldo >= 0);
  saldoEl.classList.toggle('negative', saldo < 0);

  // O saldo do mês não é o dinheiro das contas: a linha abaixo mostra os dois lado a lado (o valor é o mesmo da aba Contas).
  document.getElementById('hero-nota').textContent = `Entrou - saiu em ${MESES[currentMonth].toLowerCase()}. Não é o dinheiro que está nas contas.`;
  document.getElementById('hero-contas-valor').textContent = formatCurrency(saldoTotalEmContas());

  renderInsight();
  renderQuantoPosso();

  const breakdown = computeCategoriaBreakdown(lancs);
  renderCategoriaRanking(breakdown);
  renderContasAVencer();
  renderAlertasOrcamento();

  renderHeroSpark();
}

/* ---------- Render: Lançamentos ---------- */

function populateCategoriaSelects() {
  const filterSel = document.getElementById('filter-categoria');
  const formSel = document.getElementById('lanc-categoria');
  const catAtual = formSel.value, filtroAtual = filterSel.value;

  filterSel.innerHTML = '<option value="">Todas categorias</option>';
  formSel.innerHTML = '';
  state.categorias.forEach(cat => {
    filterSel.appendChild(new Option(cat, cat));
    formSel.appendChild(new Option(cat, cat));
  });
  if (state.categorias.includes(catAtual)) formSel.value = catAtual;
  if (state.categorias.includes(filtroAtual)) filterSel.value = filtroAtual;
}

function getFilteredSortedLancamentos() {
  let lancs = getLancamentosForMonth(currentYear, currentMonth);

  const search = document.getElementById('search-lanc').value.trim().toLowerCase();
  const catFilter = document.getElementById('filter-categoria').value;
  const tipoFilter = document.getElementById('filter-tipo').value;
  const contaFilter = document.getElementById('filter-conta').value;

  if (contaFilter) lancs = lancs.filter(l => lancamentoPassaNoFiltroConta(l, contaFilter));
  if (search) lancs = lancs.filter(l => l.descricao.toLowerCase().includes(search));
  if (catFilter) lancs = lancs.filter(l => l.categoria === catFilter);
  if (tipoFilter) lancs = lancs.filter(l => l.tipo === tipoFilter);

  const { field, dir } = sortState;
  lancs = [...lancs].sort((a, b) => {
    let av = field === 'pagamento' ? rotuloPagamento(a) : a[field];
    let bv = field === 'pagamento' ? rotuloPagamento(b) : b[field];
    if (typeof av === 'string') av = av.toLowerCase();
    if (typeof bv === 'string') bv = bv.toLowerCase();
    if (av < bv) return dir === 'asc' ? -1 : 1;
    if (av > bv) return dir === 'asc' ? 1 : -1;
    return 0;
  });
  return lancs;
}

function renderLancamentos() {
  const tbody = document.getElementById('lanc-tbody');
  const lancs = getFilteredSortedLancamentos();
  tbody.innerHTML = '';

  document.getElementById('lanc-empty').hidden = lancs.length > 0;
  document.getElementById('lanc-table').hidden = lancs.length === 0;

  for (const l of lancs) {
    const tr = document.createElement('tr');
    tr.dataset.id = l.id;
    tr.innerHTML = `
      <td class="col-date">${formatDateDisplay(l.data)}</td>
      <td class="col-desc"><span class="desc-wrap">${iconeCategoriaHtml(l.categoria, l.descricao)}<span class="desc-text">${escapeHtml(l.descricao)}</span></span></td>
      <td class="col-cat"><span class="cat-pill">${escapeHtml(l.categoria)}</span></td>
      <td class="col-tipo"><span class="badge badge-${l.tipo}">${l.tipo === 'receita' ? 'Receita' : 'Despesa'}</span></td>
      <td class="col-forma">${escapeHtml(rotuloPagamento(l))}</td>
      <td class="valor-cell valor-${l.tipo}">${l.tipo === 'despesa' ? '−' : '+'} ${formatCurrency(l.valor)}</td>
      <td class="col-status"><span class="badge badge-${l.status}">${l.status === 'pago' ? 'Pago' : 'Pendente'}</span></td>
      <td class="col-actions">
        <button class="row-delete-btn" data-delete-id="${l.id}" aria-label="Excluir">
          <svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3m-8 0l1 13h10l1-13"/></svg>
        </button>
      </td>`;
    tbody.appendChild(tr);
  }

  tbody.querySelectorAll('tr').forEach(tr => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('[data-delete-id]')) return;
      openLancamentoModal(tr.dataset.id);
    });
  });
  tbody.querySelectorAll('[data-delete-id]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      pedirConfirmacao('Excluir este lançamento?', () => deleteLancamento(btn.dataset.deleteId));
    });
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function initLancamentosTab() {
  populateCategoriaSelects();

  document.getElementById('search-lanc').addEventListener('input', renderLancamentos);
  document.getElementById('filter-categoria').addEventListener('change', renderLancamentos);
  document.getElementById('filter-tipo').addEventListener('change', renderLancamentos);

  document.getElementById('btn-novo-lancamento').addEventListener('click', () => openLancamentoModal(null));
  document.getElementById('btn-novo-lancamento-empty').addEventListener('click', () => openLancamentoModal(null));
  document.getElementById('fab-novo-lancamento').addEventListener('click', () => openLancamentoModal(null));
  document.getElementById('hoje-novo').addEventListener('click', () => openLancamentoModal(null));

  document.querySelectorAll('.lanc-table thead th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const field = th.dataset.sort;
      if (sortState.field === field) sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
      else sortState = { field, dir: 'asc' };
      renderLancamentos();
    });
  });

  document.getElementById('form-lancamento').addEventListener('submit', onSubmitLancamento);
  document.getElementById('btn-excluir-lancamento').addEventListener('click', () => {
    if (!editingLancId) return;
    const id = editingLancId;
    pedirConfirmacao('Excluir este lançamento?', () => { deleteLancamento(id); closeModal('modal-lancamento'); });
  });

  document.getElementById('lanc-repeticao').addEventListener('change', updateRepeticaoUI);
  document.getElementById('lanc-tipo').addEventListener('change', () => { updateRepeticaoTipoUI(); aplicarCategoriaPadraoDoTipo(); });
  document.getElementById('lanc-categoria').addEventListener('change', () => { categoriaEscolhidaPelaPessoa = true; });
  document.getElementById('lanc-repeticao-qtd').addEventListener('input', updateRepeticaoFim);
  document.getElementById('lanc-data').addEventListener('change', updateRepeticaoFim);
}

/** Num lançamento novo, trocar o tipo ajusta a categoria de partida (Receita -> "Outros", Despesa -> a primeira da lista),
    a não ser que a pessoa já tenha escolhido uma categoria: aí ela é respeitada. Editar um lançamento nunca troca a categoria. */
let categoriaEscolhidaPelaPessoa = false;
function aplicarCategoriaPadraoDoTipo() {
  if (editingLancId || categoriaEscolhidaPelaPessoa) return;
  const tipo = document.getElementById('lanc-tipo').value;
  const padrao = tipo === 'receita' ? categoriaPadrao('receita', state.categorias) : state.categorias[0];
  if (padrao) setSelectValue('lanc-categoria', padrao);
}

function openLancamentoModal(id, opcoes = {}) {
  editingLancId = id;
  categoriaEscolhidaPelaPessoa = false;
  const form = document.getElementById('form-lancamento');
  form.reset();

  if (id) {
    const l = state.lancamentos.find(x => x.id === id);
    document.getElementById('modal-lancamento-title').textContent = 'Editar lançamento';
    document.getElementById('lanc-id').value = l.id;
    document.getElementById('lanc-data').value = l.data;
    document.getElementById('lanc-descricao').value = l.descricao;
    document.getElementById('lanc-tipo').value = l.tipo;
    // A categoria pode ter sido removida nos Ajustes depois do lançamento.
    setSelectValue('lanc-categoria', l.categoria);
    document.getElementById('lanc-status').value = l.status;
    document.getElementById('lanc-valor').value = l.valor;
    document.getElementById('btn-excluir-lancamento').hidden = false;
    // Editar um lançamento existente mexe só nele — não recria a série.
    document.getElementById('lanc-repeticao-section').hidden = true;
  } else {
    document.getElementById('modal-lancamento-title').textContent = 'Novo lançamento';
    document.getElementById('lanc-id').value = '';
    const iso = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}-${String(diaPadraoDoMes(new Date().getDate(), currentYear, currentMonth)).padStart(2, '0')}`;
    document.getElementById('lanc-data').value = iso;
    document.getElementById('btn-excluir-lancamento').hidden = true;
    document.getElementById('lanc-repeticao-section').hidden = false;
    document.getElementById('lanc-repeticao').value = 'nenhuma';
    // Vindo do botão "+ Compra no cartão" da fatura, a data é a de hoje (é uma compra de agora).
    if (opcoes.destino) document.getElementById('lanc-data').value = hojeIso();
    updateRepeticaoTipoUI();
    updateRepeticaoUI();
  }
  prepararDestinoLancamento(id ? state.lancamentos.find(x => x.id === id) : null, opcoes.destino);
  openModal('modal-lancamento');
}

/** Seleciona o valor; se ele não existe mais na lista, adiciona uma opção temporária. */
function setSelectValue(selectId, value) {
  const sel = document.getElementById(selectId);
  if (![...sel.options].some(o => o.value === value)) {
    sel.appendChild(new Option(value + ' (removida)', value));
  }
  sel.value = value;
}

/** Soma N meses a uma data ISO (aaaa-mm-dd), ajustando o dia se o mês de destino for mais curto. */
function addMonthsToIso(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  let totalMonths = (m - 1) + n;
  const targetYear = y + Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const ultimoDia = new Date(targetYear, targetMonth + 1, 0).getDate();
  const targetDay = Math.min(d, ultimoDia);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

/** Mostra/esconde o campo de quantidade e ajusta o texto conforme "recorrente" ou "parcelado". */
function updateRepeticaoUI() {
  const modo = document.getElementById('lanc-repeticao').value;
  const wrap = document.getElementById('lanc-repeticao-qtd-wrap');
  const label = document.getElementById('lanc-repeticao-qtd-label');
  const qtd = document.getElementById('lanc-repeticao-qtd');
  const hint = document.getElementById('lanc-repeticao-hint');

  if (modo === 'nenhuma') {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  if (modo === 'recorrente') {
    label.textContent = 'Por quantos meses';
    qtd.value = 12;
    hint.textContent = 'Cria o mesmo lançamento nos próximos meses. Cada um pode ser editado ou excluído depois, sem afetar os outros.';
  } else {
    label.textContent = 'Em quantas parcelas';
    qtd.value = 2;
    hint.textContent = 'O valor digitado é dividido igualmente entre as parcelas, uma por mês.';
  }
  updateRepeticaoFim();
}

/** Mostra em qual mês cai a última parcela/recorrência, a partir da data e da quantidade escolhidas. */
function updateRepeticaoFim() {
  const modo = document.getElementById('lanc-repeticao').value;
  const aviso = document.getElementById('lanc-repeticao-fim');
  const dataBase = document.getElementById('lanc-data').value;
  const qtd = parseInt(document.getElementById('lanc-repeticao-qtd').value, 10);

  if (modo === 'nenhuma' || !dataBase || !qtd || qtd < 2) {
    aviso.hidden = true;
    return;
  }

  const dataFim = addMonthsToIso(dataBase, qtd - 1);
  const [anoFim, mesFim] = dataFim.split('-').map(Number);
  const mesTexto = `${MESES[mesFim - 1]} de ${anoFim}`;

  aviso.textContent = modo === 'parcelado'
    ? `Última parcela: ${mesTexto}`
    : `Repete até: ${mesTexto}`;
  aviso.hidden = false;
}

/** "Parcelado" só faz sentido para despesa; esconde a opção quando o tipo é receita. */
function updateRepeticaoTipoUI() {
  const tipo = document.getElementById('lanc-tipo').value;
  const optParcelado = document.getElementById('opt-parcelado');
  const sel = document.getElementById('lanc-repeticao');
  optParcelado.hidden = (tipo === 'receita');
  if (tipo === 'receita' && sel.value === 'parcelado') {
    sel.value = 'nenhuma';
    updateRepeticaoUI();
  }
}

async function onSubmitLancamento(e) {
  e.preventDefault();
  const id = document.getElementById('lanc-id').value;
  const btn = e.target.querySelector('button[type="submit"]');

  const dataBase = document.getElementById('lanc-data').value;
  const descricaoBase = document.getElementById('lanc-descricao').value.trim();
  const valorBase = parseFloat(document.getElementById('lanc-valor').value) || 0;
  if (valorBase < 0.01) { showToast('Informe um valor de pelo menos R$ 0,01.'); return; }
  // Conta ou cartão onde o lançamento acontece. Compra no cartão não tem status pra escolher.
  const destino = lerDestinoLancamento();
  // A forma de pagamento não é mais escolhida na tela (a conta ou o cartão já dizem isso), mas a coluna continua no banco:
  // compra no cartão grava "Crédito <nome>", o resto grava "Outro", e um lançamento antigo editado mantém a forma que já tinha.
  const anterior = id ? state.lancamentos.find(x => x.id === id) : null;
  const forma = destino.cartao ? `Crédito ${destino.cartao.nome}` : (anterior && !anterior.cartaoId ? anterior.formaPagamento : 'Outro');
  const payloadBase = {
    tipo: document.getElementById('lanc-tipo').value,
    categoria: document.getElementById('lanc-categoria').value,
    forma_pagamento: forma,
    status: destino.cartao ? 'pago' : document.getElementById('lanc-status').value,
  };
  payloadBase.conta_id = destino.contaId;
  payloadBase.cartao_id = destino.cartaoId;
  const modoRepeticao = id ? 'nenhuma' : document.getElementById('lanc-repeticao').value;
  const qtd = Math.max(1, parseInt(document.getElementById('lanc-repeticao-qtd').value, 10) || 1);
  if (modoRepeticao === 'parcelado' && qtd > 1 && valorBase / qtd < 0.01) {
    showToast('Esse valor é pequeno demais para dividir em tantas parcelas.');
    return;
  }

  const pctAntes = payloadBase.tipo === 'despesa' ? pctOrcamento(payloadBase.categoria, dataBase) : 0;

  let dataAjustada = false;
  btn.disabled = true;
  try {
    if (id) {
      const payload = { ...payloadBase, data: dataBase, descricao: descricaoBase, valor: valorBase };
      // Passou de pendente para pago com vencimento futuro: a data vira hoje, para o valor sair do saldo agora.
      if (anterior && anterior.status === 'pendente' && payload.status === 'pago' && !destino.cartao) {
        const hoje = hojeIso();
        if (dataAoMarcarPaga(payload.data, hoje) !== payload.data) { payload.data = hoje; dataAjustada = true; }
      }
      // Só recalcula a fatura se mudou o cartão ou a data; editar descrição ou valor não tira a compra da fatura em que caiu
      // (e uma parcela editada não "pula" de fatura sem querer).
      const mudou = !anterior || anterior.cartaoId !== destino.cartaoId || anterior.data !== dataBase || !anterior.faturaRef;
      payload.fatura_ref = destino.cartao ? (mudou ? faturaDaCompra(dataBase, destino.cartao) : anterior.faturaRef) : null;
      const { data, error } = await supabaseClient.from('lancamentos').update(payload).eq('id', id).select().single();
      if (error) throw error;
      const idx = state.lancamentos.findIndex(x => x.id === id);
      state.lancamentos[idx] = rowToLancamento(data);
      showToast(dataAjustada ? 'Lançamento pago. A data virou hoje, e o valor já saiu do saldo.' : 'Lançamento atualizado', dataAjustada ? 4500 : undefined);
    } else if (modoRepeticao === 'recorrente' && qtd > 1) {
      const serieId = crypto.randomUUID();
      const rows = [];
      for (let i = 0; i < qtd; i++) {
        rows.push({
          ...payloadBase, user_id: session.user.id, serie_id: serieId,
          data: addMonthsToIso(dataBase, i),
          descricao: descricaoBase,
          valor: valorBase,
          fatura_ref: destino.cartao ? faturaRefDaParcela(dataBase, destino.cartao, i) : null,
        });
      }
      const { data, error } = await supabaseClient.from('lancamentos').insert(rows).select();
      if (error) throw error;
      data.forEach(r => state.lancamentos.push(rowToLancamento(r)));
      showToast(`${qtd} lançamentos recorrentes criados`);
    } else if (modoRepeticao === 'parcelado' && qtd > 1) {
      const serieId = crypto.randomUUID();
      // Divide o valor em partes iguais; a última absorve o resto do arredondamento, para o total fechar exato.
      const parte = Math.floor((valorBase / qtd) * 100) / 100;
      const rows = [];
      let somaParcial = 0;
      for (let i = 0; i < qtd; i++) {
        const isUltima = i === qtd - 1;
        const valorParcela = isUltima ? +(valorBase - somaParcial).toFixed(2) : parte;
        somaParcial += valorParcela;
        rows.push({
          ...payloadBase, user_id: session.user.id, serie_id: serieId,
          data: addMonthsToIso(dataBase, i),
          descricao: `${descricaoBase} (${i + 1}/${qtd})`,
          valor: valorParcela,
          // Cada parcela cai numa fatura seguinte: a 1ª pela regra do melhor dia de compra, as outras mês a mês depois dela.
          fatura_ref: destino.cartao ? faturaRefDaParcela(dataBase, destino.cartao, i) : null,
        });
      }
      const { data, error } = await supabaseClient.from('lancamentos').insert(rows).select();
      if (error) throw error;
      data.forEach(r => state.lancamentos.push(rowToLancamento(r)));
      showToast(`Despesa parcelada em ${qtd}x`);
    } else {
      const payload = { ...payloadBase, data: dataBase, descricao: descricaoBase, valor: valorBase };
      payload.fatura_ref = destino.cartao ? faturaDaCompra(dataBase, destino.cartao) : null;
      const { data, error } = await supabaseClient
        .from('lancamentos')
        .insert({ ...payload, user_id: session.user.id })
        .select()
        .single();
      if (error) throw error;
      state.lancamentos.push(rowToLancamento(data));
      showToast('Lançamento adicionado');
    }
    guardarUltimoDestino(destino);
    closeModal('modal-lancamento');
    haptic();
    renderAll();
    if (payloadBase.tipo === 'despesa') avisarOrcamento(payloadBase.categoria, dataBase, pctAntes);
  } catch (err) {
    showToast('Erro ao salvar: ' + err.message);
  }
  btn.disabled = false;
}

async function deleteLancamento(id) {
  const { error } = await supabaseClient.from('lancamentos').delete().eq('id', id);
  if (error) { showToast('Erro ao excluir: ' + error.message); return; }
  state.lancamentos = state.lancamentos.filter(x => x.id !== id);
  showToast('Lançamento excluído');
  renderAll();
}

/* ---------- Render: Orçamento ---------- */

/** Cartão-resumo do mês no topo do Orçamento. Soma só as categorias que têm valor planejado (gasto sem planejamento
    não entra, senão o total não bateria com o planejado) e usa os mesmos lançamentos do mês que a lista abaixo. */
function renderResumoOrcamento(gastoPorCategoria) {
  const card = document.getElementById('budget-summary');
  let planejado = 0, gasto = 0;
  state.categorias.forEach(cat => {
    const p = state.orcamentos[cat] || 0;
    if (p <= 0) return;
    planejado += p;
    gasto += gastoPorCategoria[cat] || 0;
  });
  if (planejado <= 0) { card.hidden = true; return; }

  // A soma continua como está; o aviso abaixo só deixa claro que alguma categoria sozinha já passou do planejado.
  const alerta = document.getElementById('budget-summary-alerta');
  const texto = textoCategoriasEstouradas(categoriasEstouradas(state.categorias, state.orcamentos, gastoPorCategoria), formatCurrency);
  alerta.textContent = texto;
  alerta.hidden = !texto;

  const pct = (gasto / planejado) * 100;
  const status = pct > 100 ? 'over' : (pct >= ORCAMENTO_ALERTA_PCT ? 'warn' : 'ok');
  const pctEl = document.getElementById('budget-summary-pct');
  pctEl.textContent = state.config.privacidade ? '' : `${Math.floor(pct)}%`;
  pctEl.className = 'budget-summary-pct ' + status;
  document.getElementById('budget-summary-gasto').textContent = formatCurrency(gasto);
  document.getElementById('budget-summary-de').textContent = `de ${formatCurrency(planejado)} planejados`;
  const barra = document.getElementById('budget-summary-bar');
  barra.className = 'budget-bar ' + status;
  barra.style.width = `${Math.min(100, pct)}%`;
  const resto = document.getElementById('budget-summary-resto');
  const sobra = planejado - gasto;
  resto.className = 'budget-summary-resto' + (sobra < 0 ? ' over' : '');
  resto.textContent = sobra < 0 ? `Passou ${formatCurrency(-sobra)} do planejado` : `Ainda dá para gastar ${formatCurrency(sobra)}`;
  card.hidden = false;
}

function renderOrcamento() {
  const lancs = getLancamentosForMonth(currentYear, currentMonth);
  const gastoPorCategoria = {};
  for (const l of lancs) {
    if (l.tipo !== 'despesa') continue;
    gastoPorCategoria[l.categoria] = (gastoPorCategoria[l.categoria] || 0) + l.valor;
  }

  renderResumoOrcamento(gastoPorCategoria);

  const list = document.getElementById('budget-list');
  const oculto = state.config.privacidade;
  list.innerHTML = '';

  state.categorias.forEach(cat => {
    const planejado = state.orcamentos[cat] || 0;
    const gasto = gastoPorCategoria[cat] || 0;
    const { temBarra: temPlano, pct, status } = linhaDoOrcamento(gasto, planejado);

    const item = document.createElement('div');
    item.className = 'budget-item' + (temPlano ? '' : ' sem-plano');
    // Sem valor planejado não há o que medir: nada de barra nem "de R$ 0,00", só o quanto foi gasto, em cinza.
    const barra = temPlano ? `
      <div class="budget-bar-wrap">
        <div class="budget-bar ${status}" style="width:${Math.min(100, pct)}%"></div>
      </div>` : '';
    const valores = temPlano
      ? `<strong>${formatCurrency(gasto)}</strong> de ${formatCurrency(planejado)}
        ${status === 'over' ? `<br><span class="budget-over-note">Estourou ${formatCurrency(gasto - planejado)}</span>` : ''}`
      : `${formatCurrency(gasto)} gastos · sem valor planejado`;
    item.innerHTML = `
      <div class="budget-cat">
        ${iconeCategoriaHtml(cat)}
        <span class="budget-cat-name">${escapeHtml(cat)}</span>
      </div>${barra}
      <div class="budget-values">${valores}</div>
      <div class="budget-input-wrap">
        <span>R$</span>
        <input type="${oculto ? 'text' : 'number'}" class="budget-input" min="0" step="10"
               value="${oculto ? '•••' : planejado}" data-cat="${escapeHtml(cat)}" ${oculto ? 'readonly' : ''} />
      </div>
    `;
    list.appendChild(item);
  });

  if (oculto) return;
  list.querySelectorAll('.budget-input').forEach(input => {
    input.addEventListener('change', async () => {
      const categoria = input.dataset.cat;
      const valor = parseFloat(input.value) || 0;
      state.orcamentos[categoria] = valor;
      renderOrcamento();
      const { error } = await supabaseClient
        .from('orcamentos')
        .upsert({ user_id: session.user.id, categoria, valor_planejado: valor });
      if (error) showToast('Erro ao salvar orçamento: ' + error.message);
    });
  });
}

/* ---------- Render: Metas ---------- */

function renderMetas() {
  const grid = document.getElementById('goals-grid');
  grid.innerHTML = '';
  document.getElementById('goals-empty').hidden = state.metas.length > 0;

  const today = new Date();

  state.metas.forEach(meta => {
    const concluida = meta.valorMeta > 0 && meta.valorAtual >= meta.valorMeta;
    const pct = meta.valorMeta > 0 ? Math.min(100, (meta.valorAtual / meta.valorMeta) * 100) : 0;
    // O número é arredondado para baixo, para nunca mostrar 100% antes da hora. A conta é feita em centavos inteiros:
    // com decimais, 57 de 100 daria 56,999… e apareceria 56%.
    const pctTexto = concluida ? 100 : (meta.valorMeta > 0 ? Math.floor(Math.round(meta.valorAtual * 100) * 100 / Math.round(meta.valorMeta * 100)) : 0);
    const deadline = new Date(meta.dataPrevista + 'T00:00:00');
    const daysLeft = Math.ceil((deadline - today) / 86400000);
    let deadlineText = '';
    let deadlineClass = '';
    if (concluida) {
      deadlineText = 'Meta concluída 🎉';
    } else if (daysLeft < 0) {
      deadlineText = `Prazo vencido há ${Math.abs(daysLeft)} dia(s)`;
      deadlineClass = 'goal-deadline-over';
    } else if (daysLeft <= 30) {
      deadlineText = `${daysLeft} dia(s) restantes`;
      deadlineClass = 'goal-deadline-warn';
    } else {
      deadlineText = `${daysLeft} dias restantes`;
    }

    // Quanto falta e, com o prazo em dia, quanto guardar por mês (cada 30 dias, ou pedaço disso, conta como um mês).
    const falta = meta.valorMeta - meta.valorAtual;
    let faltaText = '';
    if (!concluida && falta > 0) {
      faltaText = `Falta ${formatCurrency(falta)}`;
      if (daysLeft >= 0) faltaText += ` · guardar ${formatCurrency(falta / Math.max(1, Math.ceil(daysLeft / 30)))} por mês`;
    }

    const card = document.createElement('div');
    card.className = 'goal-card';
    card.dataset.id = meta.id;
    card.innerHTML = `
      <div class="goal-header">
        <span class="goal-emoji">${escapeHtml(meta.emoji || '🎯')}</span>
        <span class="goal-name">${escapeHtml(meta.nome)}</span>
        <span class="goal-pct">${pctTexto}%</span>
      </div>
      <div class="goal-bar-wrap"><div class="goal-bar" style="width:${pct}%"></div></div>
      <div class="goal-values">
        <span>Atual: <strong>${formatCurrency(meta.valorAtual)}</strong></span>
        <span>Meta: <strong>${formatCurrency(meta.valorMeta)}</strong></span>
      </div>
      ${faltaText ? `<div class="goal-values"><span>${escapeHtml(faltaText)}</span></div>` : ''}
      <div class="goal-meta-row">
        <span>Previsto: ${formatDateDisplay(meta.dataPrevista)}</span>
        <span class="${deadlineClass}">${deadlineText}</span>
      </div>
    `;
    card.addEventListener('click', () => openMetaModal(meta.id));
    grid.appendChild(card);
  });
}

function initMetasTab() {
  document.getElementById('btn-nova-meta').addEventListener('click', () => openMetaModal(null));
  document.getElementById('btn-nova-meta-empty').addEventListener('click', () => openMetaModal(null));
  document.getElementById('form-meta').addEventListener('submit', onSubmitMeta);
  document.getElementById('btn-excluir-meta').addEventListener('click', () => {
    if (!editingMetaId) return;
    const id = editingMetaId;
    pedirConfirmacao('Excluir esta meta?', () => { deleteMeta(id); closeModal('modal-meta'); });
  });

  const picker = document.getElementById('emoji-picker');
  EMOJIS_META.forEach(em => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'emoji-option';
    b.textContent = em;
    b.addEventListener('click', () => selectEmoji(em));
    picker.appendChild(b);
  });
}

function selectEmoji(em) {
  document.getElementById('meta-emoji').value = em;
  document.querySelectorAll('.emoji-option').forEach(b => {
    b.classList.toggle('is-selected', b.textContent === em);
  });
}

function openMetaModal(id) {
  editingMetaId = id;
  const form = document.getElementById('form-meta');
  form.reset();

  if (id) {
    const m = state.metas.find(x => x.id === id);
    document.getElementById('modal-meta-title').textContent = 'Editar meta';
    document.getElementById('meta-id').value = m.id;
    document.getElementById('meta-nome').value = m.nome;
    document.getElementById('meta-valor-meta').value = m.valorMeta;
    document.getElementById('meta-valor-atual').value = m.valorAtual;
    document.getElementById('meta-data').value = m.dataPrevista;
    selectEmoji(m.emoji || '🎯');
    document.getElementById('btn-excluir-meta').hidden = false;
  } else {
    document.getElementById('modal-meta-title').textContent = 'Nova meta';
    document.getElementById('meta-id').value = '';
    document.getElementById('meta-valor-atual').value = 0;
    selectEmoji('🎯');
    document.getElementById('btn-excluir-meta').hidden = true;
  }
  openModal('modal-meta');
}

async function onSubmitMeta(e) {
  e.preventDefault();
  const id = document.getElementById('meta-id').value;
  const btn = e.target.querySelector('button[type="submit"]');
  const payload = {
    emoji: document.getElementById('meta-emoji').value || '🎯',
    nome: document.getElementById('meta-nome').value.trim(),
    valor_meta: parseFloat(document.getElementById('meta-valor-meta').value) || 0,
    valor_atual: parseFloat(document.getElementById('meta-valor-atual').value) || 0,
    data_prevista: document.getElementById('meta-data').value,
  };

  btn.disabled = true;
  try {
    if (id) {
      const { data, error } = await supabaseClient.from('metas').update(payload).eq('id', id).select().single();
      if (error) throw error;
      const idx = state.metas.findIndex(x => x.id === id);
      state.metas[idx] = rowToMeta(data);
      showToast('Meta atualizada');
    } else {
      const { data, error } = await supabaseClient
        .from('metas')
        .insert({ ...payload, user_id: session.user.id })
        .select()
        .single();
      if (error) throw error;
      state.metas.push(rowToMeta(data));
      showToast('Meta criada');
    }
    closeModal('modal-meta');
    haptic();
    renderMetas();
  } catch (err) {
    showToast('Erro ao salvar: ' + err.message);
  }
  btn.disabled = false;
}

async function deleteMeta(id) {
  const { error } = await supabaseClient.from('metas').delete().eq('id', id);
  if (error) { showToast('Erro ao excluir: ' + error.message); return; }
  state.metas = state.metas.filter(x => x.id !== id);
  showToast('Meta excluída');
  renderMetas();
}

/* ---------- Ajustes ---------- */

function initAjustes() {
  document.getElementById('form-ajustes').addEventListener('submit', onSubmitAjustes);
  document.getElementById('btn-restaurar-padrao').addEventListener('click', () => {
    document.getElementById('cfg-categorias').value = CATEGORIAS_PADRAO.join('\n');
    showToast('Categorias padrão restauradas — salve para aplicar');
  });
}

/** Põe nos campos da aba Ajustes os valores atuais. */
function preencherAjustes() {
  document.getElementById('cfg-nome').value = state.config.nome || '';
  document.getElementById('cfg-dia-pagamento').value = state.config.diaPagamento || '';
  document.getElementById('cfg-categorias').value = state.categorias.join('\n');
  atualizarBotaoFaceId();
  atualizarLembretesUI();
}

function parseLinhas(texto) {
  return texto.split('\n').map(s => s.trim()).filter(Boolean);
}

async function onSubmitAjustes(e) {
  e.preventDefault();

  // Repetidas (ignorando maiúsculas e acentos, "Saúde" = "saude") saem; fica a primeira.
  const categoriasDigitadas = parseLinhas(document.getElementById('cfg-categorias').value);
  const categorias = removerRepetidas(categoriasDigitadas);
  const removidas = categoriasDigitadas.length - categorias.length;

  if (!categorias.length) {
    showToast('A lista de categorias não pode ficar vazia');
    return;
  }

  const dia = parseInt(document.getElementById('cfg-dia-pagamento').value, 10);
  const payload = {
    nome: document.getElementById('cfg-nome').value.trim(),
    dia_pagamento: (dia >= 1 && dia <= 31) ? dia : null,
    categorias,
  };

  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const { data, error } = await supabaseClient
      .from('config')
      .update(payload)
      .eq('user_id', session.user.id)
      .select()
      .single();
    if (error) throw error;

    state.config.nome = data.nome || '';
    state.config.diaPagamento = data.dia_pagamento;
    state.categorias = data.categorias;

    populateCategoriaSelects();
    preencherAjustes(); // a pessoa continua na aba: os campos passam a mostrar o que ficou salvo
    haptic();
    renderAll();
    showToast(removidas ? `Ajustes salvos. Tirei ${removidas} ${removidas === 1 ? 'item repetido' : 'itens repetidos'}.` : 'Ajustes salvos');
  } catch (err) {
    showToast('Erro ao salvar: ' + err.message);
  }
  btn.disabled = false;
}

/* ---------- Trava rápida com Face ID/Touch ID ---------- */
// Trava puramente local: o Supabase já autentica de verdade, isso aqui é só uma
// segunda camada pra ninguém abrir o app com o celular destravado. Por isso o
// desafio do WebAuthn é gerado na hora, sem ida ao servidor, e a credencial fica
// só no localStorage deste aparelho (não sincroniza entre Mac e iPhone).
const FACEID_CRED_KEY = 'grana_faceid_cred';
const FACEID_ENABLED_KEY = 'grana_faceid_enabled';

function bufToBase64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}
function base64ToBuf(b64) {
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

function traduzErroFaceId(err) {
  const nome = err && err.name;
  if (nome === 'NotAllowedError') return 'Não deu tempo ou foi cancelado — tente de novo e confirme o Face ID/Touch ID quando o aparelho pedir.';
  if (nome === 'InvalidStateError') return 'Este aparelho já tem um Face ID cadastrado pro GRANA.';
  if (nome === 'SecurityError') return 'Não deu pra confirmar a identidade deste site com segurança.';
  if (nome === 'NotSupportedError' || nome === 'ConstraintError') return 'Este aparelho não tem um jeito compatível de confirmar com Face ID/Touch ID.';
  return 'Não deu pra ativar agora. Tente de novo.';
}

async function faceIdDisponivel() {
  if (!window.PublicKeyCredential || !navigator.credentials) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

function faceIdEstaAtivo() {
  return localStorage.getItem(FACEID_ENABLED_KEY) === '1' && !!localStorage.getItem(FACEID_CRED_KEY);
}

async function ativarFaceId() {
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'GRANA' },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: (session && session.user.email) || 'grana',
          displayName: state.config.nome || 'Você',
        },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
        timeout: 60000,
      },
    });
    localStorage.setItem(FACEID_CRED_KEY, bufToBase64(cred.rawId));
    localStorage.setItem(FACEID_ENABLED_KEY, '1');
    showToast('Face ID ativado neste aparelho');
  } catch (err) {
    showToast(traduzErroFaceId(err));
  }
  atualizarBotaoFaceId();
}

function desativarFaceId() {
  localStorage.removeItem(FACEID_CRED_KEY);
  localStorage.removeItem(FACEID_ENABLED_KEY);
  showToast('Face ID desativado');
  atualizarBotaoFaceId();
}

async function atualizarBotaoFaceId() {
  const row = document.getElementById('faceid-row');
  const disponivel = await faceIdDisponivel();
  row.hidden = !disponivel;
  if (!disponivel) return;
  document.getElementById('btn-faceid-toggle').textContent = faceIdEstaAtivo() ? 'Desativar Face ID' : 'Ativar Face ID';
}

function initFaceIdSetting() {
  document.getElementById('btn-faceid-toggle').addEventListener('click', () => {
    if (faceIdEstaAtivo()) desativarFaceId();
    else ativarFaceId();
  });
}

/* ---------- Lembretes por notificação ---------- */
// O aparelho se inscreve no serviço de push do navegador e guarda a inscrição no Supabase;
// quem envia o aviso das 21h é o servidor (api/lembretes.js, via Vercel Cron).
// No iPhone isso só funciona com o app instalado na tela de início (iOS 16.4+).

function ehIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function appInstalado() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
function pushSuportado() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function urlBase64ParaBytes(b64) {
  const padding = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function inscricaoAtual() {
  if (!pushSuportado()) return null;
  // serviceWorker.ready nunca responde se nenhum service worker foi registrado (modo privado, por exemplo). Sem o limite de
  // tempo, isso travaria quem sai ou exclui a conta, que passam por aqui antes de continuar.
  const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 2000))]);
  return reg ? reg.pushManager.getSubscription() : null;
}

async function atualizarLembretesUI() {
  const row = document.getElementById('lembretes-row');
  const btn = document.getElementById('btn-lembretes-toggle');
  const hint = document.getElementById('lembretes-hint');

  if (!pushSuportado()) {
    // iPhone fora do app instalado não expõe push; explica o caminho em vez de esconder a opção.
    row.hidden = !(ehIOS() && !appInstalado());
    if (!row.hidden) {
      btn.disabled = true;
      hint.textContent = 'No iPhone, os lembretes só funcionam com o GRANA instalado: no Safari, toque em Compartilhar → Adicionar à Tela de Início, e abra o app por lá.';
    }
    return;
  }

  row.hidden = false;
  const sub = await inscricaoAtual();
  const ativo = !!sub && Notification.permission === 'granted';
  btn.disabled = false;
  btn.textContent = ativo ? 'Desativar lembretes' : 'Ativar lembretes';
  hint.textContent = Notification.permission === 'denied'
    ? 'As notificações estão bloqueadas para o GRANA neste aparelho. Libere em Ajustes do aparelho → Notificações.'
    : 'Um aviso por dia, às 21h, só quando houver algo importante: conta ou fatura do cartão vencendo (3 dias e 1 dia antes), orçamento no limite ou nenhum gasto lançado no dia. Vale só para este aparelho.';
}

async function ativarLembretes() {
  try {
    const permissao = await Notification.requestPermission();
    if (permissao !== 'granted') {
      showToast('Sem a permissão de notificações não dá pra ativar os lembretes.');
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ParaBytes(VAPID_PUBLIC_KEY),
    });
    const j = sub.toJSON();
    const { error } = await supabaseClient.from('push_subscriptions').upsert(
      { user_id: session.user.id, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth },
      { onConflict: 'endpoint' }
    );
    if (error) {
      await sub.unsubscribe().catch(() => {});
      throw error;
    }
    showToast('Lembretes ativados neste aparelho');
  } catch (err) {
    showToast('Não deu pra ativar os lembretes: ' + (err.message || 'tente de novo'));
  }
  atualizarLembretesUI();
}

async function desativarLembretes() {
  try {
    const sub = await inscricaoAtual();
    if (sub) {
      await supabaseClient.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      await sub.unsubscribe();
    }
    showToast('Lembretes desativados neste aparelho');
  } catch (err) {
    showToast('Não deu pra desativar: ' + (err.message || 'tente de novo'));
  }
  atualizarLembretesUI();
}

/** Ao sair da conta, o aparelho deixa de receber os avisos dela (senão o próximo a entrar veria dados de outra pessoa). */
async function removerInscricaoAoSair() {
  try {
    const sub = await inscricaoAtual();
    if (!sub) return;
    await supabaseClient.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
    await sub.unsubscribe();
  } catch (e) { /* sair da conta não pode travar por causa disso */ }
}

function initLembretes() {
  document.getElementById('btn-lembretes-toggle').addEventListener('click', async () => {
    if (await inscricaoAtual()) desativarLembretes();
    else ativarLembretes();
  });
}

function showLockScreen() {
  document.getElementById('lock-screen').hidden = false;
}
function hideLockScreen() {
  document.getElementById('lock-screen').hidden = true;
}

async function tentarDesbloquear() {
  const credB64 = localStorage.getItem(FACEID_CRED_KEY);
  if (!credB64) { hideLockScreen(); return; }
  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ id: base64ToBuf(credB64), type: 'public-key' }],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    if (assertion) hideLockScreen();
  } catch {
    // cancelou ou falhou a verificação — a tela continua travada, com o botão pra tentar de novo
  }
}

function initLockScreen() {
  document.getElementById('btn-lock-unlock').addEventListener('click', tentarDesbloquear);
  document.getElementById('btn-lock-signout').addEventListener('click', async () => {
    hideLockScreen();
    await removerInscricaoAoSair();
    await supabaseClient.auth.signOut();
  });
  // Sem isso a trava só valia pra abertura inicial: alguém trocando de app e
  // voltando pro GRANA em segundo plano encontraria tudo aberto do mesmo jeito.
  // Não tenta desbloquear sozinho ao voltar — só trava; o toque no botão é que
  // dispara o Face ID, porque o navegador exige um gesto do usuário pra isso.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && appStarted && faceIdEstaAtivo()) showLockScreen();
  });
}

/** Chamado logo depois que os dados carregam pela primeira vez (a trava ao
    voltar do segundo plano é tratada à parte, em initLockScreen). */
function checarTravaAoAbrir() {
  if (!faceIdEstaAtivo()) return;
  showLockScreen();
  tentarDesbloquear();
}

/* ---------- Confirmação ---------- */

let confirmarCallback = null;

/** Abre o modal genérico "tem certeza?" e só chama aoConfirmar se o usuário confirmar. */
/** Pergunta antes de agir. Por padrão é uma exclusão (botão vermelho "Excluir"); `opcoes` troca título e botão
    para outras confirmações, como desfazer um pagamento. */
function pedirConfirmacao(mensagem, aoConfirmar, opcoes = {}) {
  document.getElementById('confirmar-mensagem').textContent = mensagem;
  document.getElementById('confirmar-titulo').textContent = opcoes.titulo || 'Confirmar exclusão';
  const botao = document.getElementById('btn-confirmar-exclusao');
  botao.textContent = opcoes.botao || 'Excluir';
  botao.classList.toggle('btn-danger-solid', !opcoes.neutro);
  botao.classList.toggle('btn-primary', !!opcoes.neutro);
  confirmarCallback = aoConfirmar;
  openModal('modal-confirmar');
}

function initConfirmModal() {
  document.getElementById('btn-confirmar-exclusao').addEventListener('click', () => {
    const callback = confirmarCallback;
    confirmarCallback = null;
    closeModal('modal-confirmar');
    haptic();
    if (callback) callback();
  });
}

/* ---------- Modais ---------- */

function openModal(id) {
  document.getElementById(id).hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeModal(id) {
  document.getElementById(id).hidden = true;
  document.body.style.overflow = '';
}
function initModals() {
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal(overlay.id);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay').forEach(o => { if (!o.hidden) closeModal(o.id); });
    }
  });
}

/* ---------- Toast ---------- */

let toastTimer = null;
function showToast(msg, ms = 2600) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('is-visible'), ms);
}

/* ---------- Sincronização em tempo real ---------- */
/* Uma alteração feita num aparelho aparece nos outros sem precisar recarregar.
   Os handlers são seguros mesmo quando o evento é eco da própria escrita deste
   aparelho: INSERT só adiciona se o id ainda não existe, UPDATE/DELETE mexem
   só no item daquele id — reaplicar o mesmo dado não duplica nem quebra nada. */

let realtimeChannel = null;

let renderAgendado = null;
/** Eventos de tempo real chegam em rajada (importar 200 linhas manda 200 avisos). Em vez de redesenhar a tela a cada um,
    espera a rajada acabar e redesenha uma vez só. */
function renderAllAgendado() {
  clearTimeout(renderAgendado);
  renderAgendado = setTimeout(() => { renderAgendado = null; renderAll(); }, 150);
}

function iniciarRealtime() {
  if (realtimeChannel) return;
  const uid = session.user.id;
  const filtro = `user_id=eq.${uid}`;

  let canal = supabaseClient
    .channel('grana-mudancas')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'lancamentos', filter: filtro }, (payload) => {
      if (payload.eventType === 'DELETE') {
        state.lancamentos = state.lancamentos.filter(x => x.id !== payload.old.id);
      } else if (payload.eventType === 'INSERT') {
        // Já está na tela: foi este aparelho que criou (ex.: importou agora). Nada a fazer.
        if (state.lancamentos.some(x => x.id === payload.new.id)) return;
        state.lancamentos.push(rowToLancamento(payload.new));
      } else {
        const idx = state.lancamentos.findIndex(x => x.id === payload.new.id);
        if (idx >= 0) state.lancamentos[idx] = rowToLancamento(payload.new);
      }
      renderAllAgendado();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orcamentos', filter: filtro }, (payload) => {
      if (payload.eventType === 'DELETE') delete state.orcamentos[payload.old.categoria];
      else state.orcamentos[payload.new.categoria] = Number(payload.new.valor_planejado);
      renderAllAgendado();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'metas', filter: filtro }, (payload) => {
      if (payload.eventType === 'DELETE') {
        state.metas = state.metas.filter(x => x.id !== payload.old.id);
      } else if (payload.eventType === 'INSERT') {
        if (!state.metas.some(x => x.id === payload.new.id)) state.metas.push(rowToMeta(payload.new));
      } else {
        const idx = state.metas.findIndex(x => x.id === payload.new.id);
        if (idx >= 0) state.metas[idx] = rowToMeta(payload.new);
      }
      renderMetas();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'config', filter: filtro }, (payload) => {
      if (payload.eventType === 'DELETE') return;
      const cfg = payload.new;
      state.config = { nome: cfg.nome || '', diaPagamento: cfg.dia_pagamento, privacidade: !!cfg.privacidade, tema: cfg.tema || 'claro' };
      state.categorias = (cfg.categorias && cfg.categorias.length) ? cfg.categorias : [...CATEGORIAS_PADRAO];
      aplicarTema(state.config.tema);
      localStorage.setItem(TEMA_LOCAL_KEY, state.config.tema);
      populateCategoriaSelects();
      renderAllAgendado();
    });

  canal = adicionarRealtimeContas(canal, filtro);
  realtimeChannel = canal.subscribe();
}

function pararRealtime() {
  if (!realtimeChannel) return;
  supabaseClient.removeChannel(realtimeChannel);
  realtimeChannel = null;
}

/* ---------- Autenticação ---------- */

function showAuthScreen() {
  document.getElementById('auth-screen').hidden = false;
  document.getElementById('app').hidden = true;
}
function hideAuthScreen() {
  document.getElementById('auth-screen').hidden = true;
  document.getElementById('app').hidden = false;
}

/** Endereço do site publicado. O link do e-mail de recuperação precisa voltar para um endereço http(s) fixo e permitido no
    Supabase (Authentication → URL Configuration), inclusive quando o pedido sai do app Android/iPhone. */
const URL_DO_SITE = 'https://kafon-s-life.vercel.app';

/** Verdadeiro enquanto a pessoa veio do link "redefinir senha" e ainda não escolheu a senha nova: nesse intervalo o Supabase
    já criou uma sessão, mas ela não pode entrar no app antes de a senha ser trocada. */
let recuperandoSenha = false;

function setAuthMode(mode) {
  authMode = mode;
  document.getElementById('auth-title').textContent = mode === 'entrar' ? 'Entrar' : 'Criar conta';
  document.getElementById('auth-submit').textContent = mode === 'entrar' ? 'Entrar' : 'Criar conta';
  document.getElementById('auth-toggle-entrar').classList.toggle('is-active', mode === 'entrar');
  document.getElementById('auth-toggle-cadastro').classList.toggle('is-active', mode === 'cadastrar');
  document.getElementById('auth-message').hidden = true;
  document.getElementById('auth-esqueci').hidden = mode !== 'entrar';
}

/** Escolhe qual das telas do login aparece: 'entrar' | 'cadastrar' | 'recuperar' | 'novasenha'. */
function mostrarTelaAuth(tela) {
  const entrando = tela === 'entrar' || tela === 'cadastrar';
  document.querySelector('.auth-tabs').hidden = !entrando;
  document.getElementById('form-auth').hidden = !entrando;
  document.getElementById('form-recuperar').hidden = tela !== 'recuperar';
  document.getElementById('form-nova-senha').hidden = tela !== 'novasenha';
  ['recuperar-message', 'nova-senha-message'].forEach(id => { document.getElementById(id).hidden = true; });
  if (entrando) setAuthMode(tela);
  else document.getElementById('auth-title').textContent = tela === 'recuperar' ? 'Recuperar senha' : 'Definir nova senha';
}

function mostrarMensagemAuth(id, texto, ok = false) {
  const el = document.getElementById(id);
  el.textContent = texto;
  el.classList.toggle('auth-message-ok', ok);
  el.hidden = false;
}

function traduzErroAuth(msg) {
  if (/invalid login credentials/i.test(msg)) return 'E-mail ou senha incorretos.';
  if (/user already registered/i.test(msg)) return 'Já existe uma conta com esse e-mail — tente entrar.';
  if (/password should be at least/i.test(msg)) return 'A senha precisa ter pelo menos 6 caracteres.';
  if (/unable to validate email/i.test(msg)) return 'E-mail inválido.';
  if (/email not confirmed/i.test(msg)) return 'Confirme seu e-mail antes de entrar — verifique sua caixa de entrada.';
  if (/failed to fetch/i.test(msg)) return 'Sem conexão com o servidor. Verifique sua internet.';
  if (/rate limit|only request this after|too many/i.test(msg)) return 'Muitas tentativas. Espere um minuto e tente de novo.';
  if (/same password|different from the old/i.test(msg)) return 'A senha nova precisa ser diferente da atual.';
  if (/auth session missing|session.*(expired|missing)/i.test(msg)) return 'O link expirou. Peça um novo em "Esqueci minha senha".';
  return msg;
}

async function onSubmitAuth(e) {
  e.preventDefault();
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const msgEl = document.getElementById('auth-message');
  const btn = document.getElementById('auth-submit');

  msgEl.hidden = true;
  msgEl.classList.remove('auth-message-ok');
  btn.disabled = true;
  try {
    if (authMode === 'entrar') {
      const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
    } else {
      const { data, error } = await supabaseClient.auth.signUp({ email, password });
      if (error) throw error;
      if (!data.session) {
        msgEl.textContent = 'Conta criada! Confira seu e-mail para confirmar antes de entrar.';
        msgEl.classList.add('auth-message-ok');
        msgEl.hidden = false;
      }
    }
  } catch (err) {
    msgEl.textContent = traduzErroAuth(err.message);
    msgEl.hidden = false;
  }
  btn.disabled = false;
}

/** Pede o e-mail com o link para redefinir a senha. A resposta é a mesma exista ou não a conta, pra ninguém descobrir
    quais e-mails estão cadastrados. */
async function onSubmitRecuperar(e) {
  e.preventDefault();
  const email = document.getElementById('recuperar-email').value.trim();
  const btn = document.getElementById('recuperar-submit');
  btn.disabled = true;
  document.getElementById('recuperar-message').hidden = true;
  try {
    const { error } = await supabaseClient.auth.resetPasswordForEmail(email, { redirectTo: URL_DO_SITE + '/' });
    if (error) throw error;
    mostrarMensagemAuth('recuperar-message', 'Se existe uma conta com esse e-mail, enviamos o link para criar uma senha nova. Confira também a caixa de spam.', true);
  } catch (err) {
    mostrarMensagemAuth('recuperar-message', traduzErroAuth(err.message));
  }
  btn.disabled = false;
}

/** Salva a senha nova (tela aberta pelo link do e-mail) e então deixa a pessoa entrar no app. */
async function onSubmitNovaSenha(e) {
  e.preventDefault();
  const senha = document.getElementById('nova-senha').value;
  const confirma = document.getElementById('nova-senha-confirma').value;
  const btn = document.getElementById('nova-senha-submit');
  document.getElementById('nova-senha-message').hidden = true;
  if (senha !== confirma) { mostrarMensagemAuth('nova-senha-message', 'As duas senhas não são iguais.'); return; }
  btn.disabled = true;
  try {
    const { error } = await supabaseClient.auth.updateUser({ password: senha });
    if (error) throw error;
    recuperandoSenha = false;
    document.getElementById('form-nova-senha').reset();
    try { history.replaceState(null, '', location.pathname); } catch (err) { /* limpar o endereço é só capricho */ }
    mostrarTelaAuth('entrar');
    showToast('Senha alterada. Você já está dentro.');
    if (session) onSessionReady();
  } catch (err) {
    mostrarMensagemAuth('nova-senha-message', traduzErroAuth(err.message));
  }
  btn.disabled = false;
}

function initAuthScreen() {
  document.getElementById('auth-toggle-entrar').addEventListener('click', () => mostrarTelaAuth('entrar'));
  document.getElementById('auth-toggle-cadastro').addEventListener('click', () => mostrarTelaAuth('cadastrar'));
  document.getElementById('form-auth').addEventListener('submit', onSubmitAuth);
  document.getElementById('auth-esqueci').addEventListener('click', () => {
    document.getElementById('recuperar-email').value = document.getElementById('auth-email').value;
    mostrarTelaAuth('recuperar');
  });
  document.getElementById('recuperar-voltar').addEventListener('click', () => mostrarTelaAuth('entrar'));
  document.getElementById('form-recuperar').addEventListener('submit', onSubmitRecuperar);
  document.getElementById('form-nova-senha').addEventListener('submit', onSubmitNovaSenha);
  document.querySelectorAll('.btn-sair').forEach(b => b.addEventListener('click', async () => {
    await removerInscricaoAoSair();
    await supabaseClient.auth.signOut();
  }));
}

/* ---------- Sair e excluir a conta ---------- */

/** Apaga o que o aparelho guardou depois que alguém sai da conta: os caches do app (que não devem guardar dados de
    ninguém) e as preferências de "último destino". Na exclusão da conta apaga também todas as outras preferências do app. */
async function limparRastrosLocais(tudo = false) {
  try {
    Object.keys(localStorage).filter(k => k.startsWith('grana_ultimo_destino') || (tudo && k.startsWith('grana_'))).forEach(k => localStorage.removeItem(k));
  } catch (e) { /* localStorage pode estar bloqueado */ }
  try {
    if (window.caches) for (const nome of await caches.keys()) await caches.delete(nome);
  } catch (e) { /* sem acesso ao cache: nada a limpar */ }
}

function abrirExcluirConta() {
  document.getElementById('form-excluir-usuario').reset();
  document.getElementById('excluir-erro').hidden = true;
  document.getElementById('btn-confirmar-excluir-usuario').disabled = true;
  openModal('modal-excluir-usuario');
}

async function excluirMinhaConta(e) {
  e.preventDefault();
  if (document.getElementById('excluir-confirma').value.trim().toUpperCase() !== 'EXCLUIR') return;
  const btn = document.getElementById('btn-confirmar-excluir-usuario');
  const erroEl = document.getElementById('excluir-erro');
  btn.disabled = true;
  btn.textContent = 'Excluindo…';
  erroEl.hidden = true;
  try {
    const { data } = await supabaseClient.auth.getSession();
    const token = data.session && data.session.access_token;
    if (!token) throw new Error('Sua sessão expirou. Entre de novo e tente outra vez.');
    // Dentro do app Android/iPhone a página não é servida pelo site, então o endereço precisa ser o completo.
    const base = document.documentElement.classList.contains('app-nativo') ? URL_DO_SITE : '';
    const resp = await fetch(base + '/api/excluir-conta', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmar: true }),
    });
    const corpo = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(corpo.erro || `erro ${resp.status}`);

    await removerInscricaoAoSair();
    await limparRastrosLocais(true);
    closeModal('modal-excluir-usuario');
    await supabaseClient.auth.signOut({ scope: 'local' });
    showToast('Conta excluída. Todos os seus dados foram apagados.', 7000);
  } catch (err) {
    erroEl.textContent = traduzErroAuth(err.message) || 'Não foi possível excluir agora. Tente de novo.';
    erroEl.hidden = false;
    btn.disabled = false;
  }
  btn.textContent = 'Excluir tudo';
}

function initExcluirConta() {
  document.getElementById('btn-excluir-usuario').addEventListener('click', abrirExcluirConta);
  document.getElementById('excluir-confirma').addEventListener('input', (e) => {
    document.getElementById('btn-confirmar-excluir-usuario').disabled = e.target.value.trim().toUpperCase() !== 'EXCLUIR';
  });
  document.getElementById('form-excluir-usuario').addEventListener('submit', excluirMinhaConta);
}

/* ---------- Render geral ---------- */

function renderAll() {
  renderGreeting();
  renderPrivacidade();
  renderMonthLabel();
  renderResumo();
  renderLancamentos();
  renderOrcamento();
  renderMetas();
  renderContasTudo();
}

/* ---------- Grão: a moeda com a espiga de trigo, dentro do anel de progresso ---------- */

/* ARTE PROVISÓRIA (guia para o ilustrador), copiada do desenho aprovado em grana-simbolo.html.
   Cada parte é um bloco separado: graoMoeda (a moeda), graoEspiga (a espiga), graoPedra (a pedra) e uma cena por estado.
   O azulejo tem 96x96, a origem (0,0) é o centro e o disco tem raio 39. */

const GRAO_COMPRIMENTO_ANEL = 194.8; // 2π · 31 (raio do anel)
const GRAO_CONTORNO_MOEDA = 'M0,-27 C8,-28 17,-24 23,-16 C28,-8 29,3 25,12 C20,21 10,27 0,27 C-10,27 -21,22 -26,12 C-30,2 -28,-9 -22,-18 C-16,-25 -8,-27 0,-27 Z';

const GRAO_MATERIAIS = {
  // Metais: f = preenchimento, r = borda, d = gravação, c = cor do anel
  cobre: { f: '#B87333', r: '#8C4A1F', d: '#5E2F12', c: '#E0A06A' },
  prata: { f: '#C0C8D4', r: '#7F8898', d: '#4F5766', c: '#EEF3FA' },
  ouro: { f: '#D4A94A', r: '#B07A12', d: '#7A520A', c: '#F2C75C' },
  // Pedras: l = face iluminada, d = sombra, t = mesa (face de cima), c = cor do anel
  rubi: { l: '#FF7D8E', d: '#6E0C1F', t: '#E8445C', c: '#FF7D8E' },
  safira: { l: '#9CC4FF', d: '#14357F', t: '#3F7FE0', c: '#8FB8FF' },
  diamante: { l: '#FFFFFF', d: '#6FA3C4', t: '#D9F1FF', c: '#BFE6FF' },
};

/** Quem pediu "reduzir movimento" no aparelho recebe os desenhos parados. */
function graoSemMovimento() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** Mistura duas cores "#RRGGBB"; t = 0 devolve a primeira, t = 1 a segunda. */
function graoMisturar(a, b, t) {
  const partes = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const x = partes(a);
  const y = partes(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

/* ----- A moeda ----- */

function graoMoeda(metal, gravacao) {
  return `<g transform="scale(.88)"><path d="${GRAO_CONTORNO_MOEDA}" fill="${metal.f}" stroke="${metal.r}" stroke-width="2.5"/>`
    + `<circle r="21" fill="none" stroke="${metal.r}" stroke-width="1" stroke-dasharray="1.4 2.6" opacity=".7"/>${gravacao}</g>`;
}

/* ----- A espiga ----- */

function graoDeTrigo(x, y, giro, cor) {
  return `<ellipse cx="0" cy="0" rx="2.2" ry="4" fill="${cor}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${giro})"/>`;
}

/** Espiga inteira (níveis 1 a 3) ou curta, embaixo da pedra (níveis 4 a 6). */
function graoEspiga(cor, comPedra) {
  const pares = (alturas, x) => alturas.map((y) => graoDeTrigo(-x, y, -35, cor) + graoDeTrigo(x, y, 35, cor)).join('');
  if (comPedra) return `<path d="M0,23 L0,0" stroke="${cor}" stroke-width="1.5" fill="none"/>` + pares([19, 12, 5], 4.6);
  return `<path d="M0,17 L0,-12" stroke="${cor}" stroke-width="1.4" fill="none"/>` + graoDeTrigo(0, -16, 0, cor) + pares([-8, -1, 6], 4.5);
}

/* ----- A pedra ----- */

/** Octógono lapidado num aro de ouro, com as facetas iluminadas pelo canto superior esquerdo. */
function graoPedra(pedra, metal, raio, cx, cy) {
  const meio = raio / 2;
  const ponto = (r, graus) => {
    const a = graus * Math.PI / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const lista = (pontos) => pontos.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  const fora = [];
  const mesa = [];
  for (let k = 0; k < 8; k++) {
    fora.push(ponto(raio, k * 45 - 90));
    mesa.push(ponto(meio, k * 45 - 90 + 22.5));
  }
  const direcao = (t) => {
    const x = (t[0][0] + t[1][0] + t[2][0]) / 3 - cx;
    const y = (t[0][1] + t[1][1] + t[2][1]) / 3 - cy;
    return Math.atan2(y, x) * 180 / Math.PI;
  };
  let svg = `<circle cx="${cx}" cy="${cy}" r="${raio + 2.5}" fill="${metal.d}" stroke="${metal.r}" stroke-width="1.2"/>`;
  for (let k = 0; k < 8; k++) {
    [[fora[k], fora[(k + 1) % 8], mesa[k]], [mesa[(k + 7) % 8], fora[k], mesa[k]]].forEach((faceta, j) => {
      const luz = (Math.cos((direcao(faceta) + 135) * Math.PI / 180) + 1) / 2;
      svg += `<polygon points="${lista(faceta)}" fill="${graoMisturar(pedra.d, pedra.l, j ? luz * 0.8 : luz)}" stroke="${pedra.d}" stroke-width=".5" stroke-linejoin="round"/>`;
    });
  }
  return svg + `<polygon points="${lista(mesa)}" fill="${pedra.t}" stroke="${pedra.d}" stroke-width=".6"/>`
    + `<polygon points="${lista(fora)}" fill="none" stroke="${pedra.d}" stroke-width="1.2" stroke-linejoin="round"/>`
    + `<path d="M${cx - meio * 0.6},${cy - meio * 0.15} L${cx - meio * 0.1},${cy - meio * 0.65} L${cx + meio * 0.1},${cy - meio * 0.3} Z" fill="#fff" opacity=".6"/>`;
}

/* ----- Enfeites ----- */

/** Brilho de quatro pontas. */
function graoBrilho(x, y, s, cor) {
  return `<path d="M${x},${y - s} Q${x},${y} ${x + s},${y} Q${x},${y} ${x},${y + s} Q${x},${y} ${x - s},${y} Q${x},${y} ${x},${y - s} Z" fill="${cor}"/>`;
}

function graoPisca(x, y, s, cor, atraso, parado) {
  const movimento = parado ? '' : ` class="grao-centro grao-pisca" style="animation-delay: ${atraso}s"`;
  return `<g${movimento}>${graoBrilho(x, y, s, cor)}</g>`;
}

/** Manchas na moeda: oxidação, azinhavre ou sujeira, conforme a cor. */
function graoManchas(cor, opacidade) {
  return [[-18, 10, 3.2], [17, 14, 2.6], [-4, 23, 2.2], [20, -4, 2]]
    .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${cor}" opacity="${opacidade}"/>`).join('');
}

/** Último nível: segundo anel fino e três brilhos. */
function graoEnfeiteMaximo(cor) {
  return `<circle r="42" fill="none" stroke="${cor}" stroke-width=".8"/>`
    + graoBrilho(30, -26, 4.5, '#fff') + graoBrilho(-31, 22, 3.2, '#fff') + graoBrilho(33, 18, 2.4, cor);
}

/* ----- Uma cena por estado ----- */

function graoCenaFeliz(parado) {
  return graoPisca(27, -25, 4.2, '#fff', 0, parado) + graoPisca(-30, 16, 3, '#BFD6FF', 0.8, parado) + graoPisca(31, 19, 2.4, '#fff', 1.4, parado);
}

/** Balão com "..." */
function graoCenaCansado(parado) {
  return '<ellipse cx="27" cy="-29" rx="11" ry="7.5" fill="#2A3140" stroke="#3A4252" stroke-width="1"/><path d="M20,-25 l-5,7 l10,-3 z" fill="#2A3140"/>'
    + [22, 27, 32].map((x, i) => `<circle cx="${x}" cy="-29" r="1.7" fill="#AAB3C2"${parado ? '' : ` class="grao-ponto" style="animation-delay: ${(i * 0.28).toFixed(2)}s"`}/>`).join('');
}

/** Nuvem com chuva */
function graoCenaMurcho(parado) {
  return '<g fill="#4A5263"><circle cx="-31" cy="-29" r="5.5"/><circle cx="-24" cy="-33" r="7"/><circle cx="-16" cy="-30" r="5.5"/><rect x="-36" y="-30" width="26" height="7" rx="3.5"/></g>'
    + [-30, -24, -18].map((x, i) => `<path d="M${x},-21 l-1,4" stroke="#6FA8DC" stroke-width="1.5" stroke-linecap="round"${parado ? '' : ` class="grao-gota" style="animation-delay: ${(i * 0.4).toFixed(1)}s"`}/>`).join('');
}

/** Rachadura, teia no canto e uma aranhinha balançando */
function graoCenaSeco(parado) {
  const ox = -47;
  const oy = -47;
  const angulos = [0, 30, 60, 90];
  const ponto = (r, a) => [ox + r * Math.cos(a * Math.PI / 180), oy + r * Math.sin(a * Math.PI / 180)].map((v) => v.toFixed(1));
  const fio = 'stroke="#8A93A3" stroke-width=".7" opacity=".75"';
  let svg = '<path d="M10,-22 L5,-10 L11,-3 L1,9 L6,15 L-3,25" fill="none" stroke="#0B0C0F" stroke-width="1.4" stroke-linejoin="round"/>';
  angulos.forEach((a) => {
    const p = ponto(36, a);
    svg += `<path d="M${ox},${oy} L${p[0]},${p[1]}" ${fio}/>`;
  });
  [13, 23, 33].forEach((r) => {
    for (let i = 0; i < 3; i++) {
      const p = ponto(r, angulos[i]);
      const q = ponto(r, angulos[i + 1]);
      const c = ponto(r * 0.82, (angulos[i] + angulos[i + 1]) / 2);
      svg += `<path d="M${p[0]},${p[1]} Q${c[0]},${c[1]} ${q[0]},${q[1]}" fill="none" ${fio}/>`;
    }
  });
  const balanco = parado ? '' : '<animateTransform attributeName="transform" type="rotate" values="-9 -33 -33;9 -33 -33;-9 -33 -33" dur="2.6s" repeatCount="indefinite"/>';
  return svg + `<g>${balanco}<path d="M-33,-33 L-33,-21" stroke="#8A93A3" stroke-width=".7"/><circle cx="-33" cy="-19" r="2.6" fill="#0E1014"/>`
    + '<path d="M-36,-21 l-2,-2 M-30,-21 l2,-2 M-36,-18 l-2,2 M-30,-18 l2,2" stroke="#0E1014" stroke-width=".7" stroke-linecap="round"/></g>';
}

/** Lua, estrelas e "Z z Z" subindo */
function graoCenaDormindo(parado) {
  const lua = '<path d="M-27,-33 a8,8 0 1 0 6,11 a6.2,6.2 0 1 1 -6,-11 z" fill="#E6EEFB"/>';
  const estrelas = graoPisca(-8, -32, 3, '#fff', 0, parado) + graoPisca(-34, -14, 2.4, '#BFD3F2', 0.7, parado) + graoPisca(34, -8, 2.2, '#BFD3F2', 1.3, parado);
  const zzz = [[13, -6, 8, 0], [21, -15, 10, 1.2], [29, -25, 12, 2.4]]
    .map(([x, y, corpo, atraso]) => `<text x="${x}" y="${y}" font-size="${corpo}" font-weight="500" font-family="sans-serif" fill="#BFD3F2"${parado ? '' : ` class="grao-z" style="animation-delay: ${atraso}s"`}>Z</text>`).join('');
  return lua + estrelas + zzz;
}

/* O que muda em cada estado. mistura = cor que "envelhece" a moeda; quantoMetal e quantoPedra = força dela (0 a 1);
   anel = cor do anel (sem ela, vale a do material); pendida = graus que a espiga tomba; movimento = classe do CSS. */
const GRAO_ESTADOS = {
  feliz: { movimento: 'grao-sobe-desce', cena: graoCenaFeliz },
  cansado: { mistura: '#8A8F99', quantoMetal: 0.3, quantoPedra: 0.3, anel: '#6F7C93', manchas: ['#6C7482', 0.6],
    inclinacao: 'rotate(-9) translate(-1 3)', movimento: 'grao-sobe-desce-lento', cena: graoCenaCansado },
  murcho: { mistura: '#6F8F86', quantoMetal: 0.45, quantoPedra: 0.5, anel: '#7C8F8C', manchas: ['#5F8A74', 0.55],
    pendida: 18, cena: graoCenaMurcho },
  seco: { mistura: '#3A3D44', quantoMetal: 0.65, quantoPedra: 0.7, anel: '#7F8898', anelOpacidade: 0.3, manchas: ['#1C1E23', 0.7],
    cena: graoCenaSeco },
  dormindo: { mistura: '#A9BAD3', quantoMetal: 0.5, quantoPedra: 0.45, anel: '#9FB8D8', disco: '#141B2E',
    movimento: 'grao-respira', cena: graoCenaDormindo },
};

/** Devolve o SVG do Grão. nivel: 1 a 6; xp: total; estado: feliz, cansado, murcho, seco ou dormindo; tamanho: em pixels. */
function renderGrao({ nivel = 1, xp = 0, estado = 'feliz', tamanho = 96 } = {}) {
  const n = Math.min(6, Math.max(1, Math.round(Number(nivel)) || 1));
  const nomeEstado = Object.prototype.hasOwnProperty.call(GRAO_ESTADOS, estado) ? estado : 'feliz';
  const lado = Number(tamanho) > 0 ? Number(tamanho) : 96;
  const info = GRAO_NIVEIS[n];
  const proximo = GRAO_NIVEIS[n + 1];
  const progresso = proximo ? Math.min(1, Math.max(0, ((Number(xp) || 0) - info.xpMinimo) / (proximo.xpMinimo - info.xpMinimo))) : 1;
  const e = GRAO_ESTADOS[nomeEstado];
  const parado = graoSemMovimento();

  const metalNovo = GRAO_MATERIAIS[info.metal];
  const pedraNova = info.pedra ? GRAO_MATERIAIS[info.pedra] : null;
  const envelhecer = (material, chaves, quanto) => (e.mistura
    ? { ...material, ...Object.fromEntries(chaves.map((k) => [k, graoMisturar(material[k], e.mistura, quanto)])) }
    : material);
  const metal = envelhecer(metalNovo, ['f', 'r', 'd'], e.quantoMetal);
  const pedra = pedraNova && envelhecer(pedraNova, ['l', 'd', 't'], e.quantoPedra);
  const corAnel = e.anel || (pedraNova || metalNovo).c;
  const opacidadeAnel = e.anelOpacidade || 1;

  let gravacao = graoEspiga(metal.d, !!pedra) + (pedra ? graoPedra(pedra, metal, 12.5, 0, -9) : '');
  if (e.pendida) gravacao = `<g transform="rotate(${e.pendida} 0 23)">${gravacao}</g>`;
  if (e.manchas) gravacao += graoManchas(...e.manchas);
  const classes = !parado && e.movimento ? `grao-centro ${e.movimento}` : 'grao-centro';

  const descricao = `Grão no nível ${n}, ${info.nome}, ${info.pedra || info.metal}, ${nomeEstado}, `
    + (proximo ? `${Math.floor(progresso * 100)}% do caminho para o nível ${n + 1}` : 'nível máximo');
  // No último nível o anel é fechado
  const traco = proximo ? (progresso * GRAO_COMPRIMENTO_ANEL).toFixed(1) : '195';

  graoVigiarAnimacoes();
  return `<svg class="grao-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="${lado}" height="${lado}" role="img" aria-label="${descricao}" data-nivel="${n}">`
    + `<rect x=".75" y=".75" width="94.5" height="94.5" rx="12" fill="#14171F" stroke="${proximo ? '#2A3140' : corAnel}" stroke-width="1.5"/>`
    + `<g transform="translate(48,48)"><circle r="39" fill="${e.disco || '#1B212C'}"/>`
    + '<circle r="31" fill="none" stroke="#2A3140" stroke-width="6"/>'
    + `<circle class="grao-anel" r="31" fill="none" stroke="${corAnel}" stroke-width="6" stroke-linecap="${proximo ? 'round' : 'butt'}"`
    + ` stroke-opacity="${progresso > 0 ? opacidadeAnel : 0}" style="stroke-dasharray: ${traco}px, 195px" transform="rotate(-90)"/>`
    + `<g${e.inclinacao ? ` transform="${e.inclinacao}"` : ''}><g class="${classes}">${graoMoeda(metal, gravacao)}</g></g>`
    + (proximo ? '' : `<g opacity="${opacidadeAnel}">${graoEnfeiteMaximo(corAnel)}</g>`)
    + e.cena(parado)
    + '</g></svg>';
}

/** Desenha o Grão dentro de um elemento. Se já havia um ali, o anel anima do ponto antigo até o novo.
    Ao subir de nível, o anel começa do zero e a moeda dá um clarão. */
function mostrarGrao(elemento, opcoes) {
  const antigo = elemento.querySelector('.grao-anel');
  const nivelAntigo = antigo && Number(antigo.closest('svg').dataset.nivel);
  const tracoAntigo = antigo && antigo.style.strokeDasharray;
  elemento.innerHTML = renderGrao(opcoes);
  if (!antigo || graoSemMovimento()) return;
  const svg = elemento.querySelector('.grao-svg');
  const anel = svg.querySelector('.grao-anel');
  const nivel = Number(svg.dataset.nivel);
  const destino = anel.style.strokeDasharray;
  anel.style.transition = 'none';
  anel.style.strokeDasharray = nivel === nivelAntigo ? tracoAntigo : '0px, 195px';
  getComputedStyle(anel).getPropertyValue('stroke-dasharray'); // faz o navegador registrar o ponto de partida
  anel.style.transition = '';
  anel.style.strokeDasharray = destino;
  if (nivel > nivelAntigo) {
    const clarao = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    clarao.setAttribute('class', 'grao-centro grao-clarao');
    clarao.setAttribute('r', '17');
    clarao.setAttribute('fill', '#FFF6DC');
    clarao.addEventListener('animationend', () => clarao.remove());
    svg.querySelector('g').appendChild(clarao);
  }
}

/* ---------- Chama da ofensiva ---------- */

const CHAMA_ETAPAS = {
  0: { nome: 'Brasa', desde: 0, dias: '0 dias', mensagem: 'Sem ofensiva. Basta registrar qualquer coisa hoje para acender.' },
  1: { nome: 'Acesa', desde: 1, dias: '1 a 6 dias', mensagem: 'Chama acesa! A ofensiva começou.' },
  2: { nome: 'Viva', desde: 7, dias: '7 a 29 dias', mensagem: '7 dias seguidos! A chama pegou fogo.' },
  3: { nome: 'Ardente', desde: 30, dias: '30 dias ou mais', mensagem: '30 dias! Chama ardente, ninguém te segura.' },
};

/* o = camada externa, m = do meio, c = interna (de cima para baixo); k = escala; sp = cores das faíscas; n = quantas.
   Na última etapa nada de amarelo: passa ar de apagado. */
const CHAMA_CORES = [null,
  { o: ['#E8461A', '#F7931E'], m: ['#F7931E', '#FFC94A'], c: ['#FFE27A', '#FFF6C8'], k: 0.74, glow: '#F7931E', sp: ['#FFB03A', '#FFD36A'], n: 2 },
  { o: ['#C8231A', '#F2691B'], m: ['#F26A1B', '#FFB03A'], c: ['#FFD36A', '#FFF2B8'], k: 0.96, glow: '#F2691B', sp: ['#FF8A2A', '#FFB03A', '#FFD36A'], n: 5 },
  { o: ['#8E0F1C', '#E02A1C'], m: ['#D9301A', '#FF7A24'], c: ['#FF9A3C', '#FFD08A'], k: 1.12, glow: '#E02A1C', sp: ['#FF5A2A', '#FF8A2A', '#FFB03A'], n: 9 }];
const CHAMA_BORDAS = ['#2A3140', '#F7931E', '#F2691B', '#E02A1C'];

// Línguas de fogo: externa, do meio, interna e a dos lados
const CHAMA_EXTERNA = 'M0,0 C-17,0 -23,-14 -19,-27 C-16,-37 -7,-42 -5,-60 C3,-50 8,-44 8,-34 C12,-40 13,-45 12,-50 C22,-38 24,-16 15,-6 C11,-1 6,0 0,0 Z';
const CHAMA_MEIO = 'M0,0 C-11,0 -15,-9 -12,-18 C-10,-25 -4,-29 -3,-42 C3,-34 6,-30 6,-23 C9,-27 9,-31 8,-35 C14,-26 15,-10 9,-4 C6,-1 3,0 0,0 Z';
const CHAMA_INTERNA = 'M0,0 C-7,0 -9,-6 -6,-12 C-4,-16 -1,-18 0,-26 C3,-20 6,-16 6,-10 C6,-4 4,0 0,0 Z';
const CHAMA_LATERAL = 'M0,0 C-8,0 -10,-8 -7,-15 C-5,-20 -3,-22 -3,-30 C1,-24 5,-20 5,-12 C5,-5 3,0 0,0 Z';

// Faíscas: [saída em x, desvio, subida, raio, atraso, duração]
const CHAMA_FAISCAS = [[-8, -10, -34, 1.4, 0, 1.8], [6, 8, -40, 1.2, 0.5, 2.1], [-2, -4, -46, 1.6, 1, 1.9], [10, 14, -36, 1.1, 1.4, 2.3],
  [-12, -14, -38, 1.3, 0.8, 2], [0, 3, -52, 1.2, 1.7, 2.4], [14, 10, -30, 1.1, 0.3, 1.7], [-14, -8, -44, 1.4, 1.2, 2.2], [4, -6, -56, 1, 0.1, 2.5]];

let chamaContador = 0; // deixa únicos os ids de gradiente quando há várias chamas na tela

/** 0 = brasa, 1 = acesa, 2 = viva, 3 = ardente. */
function etapaChama(dias) {
  const d = Math.floor(Number(dias) || 0);
  return [3, 2, 1].find((etapa) => d >= CHAMA_ETAPAS[etapa].desde) || 0;
}

/** Variação de um caminho, para a língua de fogo mudar de forma (os zeros ficam parados). */
function chamaOndular(d, quanto, semente) {
  return d.replace(/-?\d+(\.\d+)?/g, (numero, decimal, posicao) => (numero === '0' ? numero
    : (+numero * (1 + quanto * Math.sin(semente * 1.9 + posicao * 0.37))).toFixed(1)));
}

function chamaLingua(d, quanto, duracao, preenchimento, parado) {
  if (parado) return `<path fill="${preenchimento}" d="${d}"/>`;
  const formas = [d, chamaOndular(d, quanto, 1), chamaOndular(d, quanto, 2.6), chamaOndular(d, quanto, 4.1), d].join(';');
  return `<path fill="${preenchimento}" d="${d}"><animate attributeName="d" dur="${duracao}s" repeatCount="indefinite" values="${formas}"/></path>`;
}

/** Cama de brasas embaixo da chama. */
function chamaBrasas(raio, parado) {
  return '<ellipse cx="48" cy="85" rx="17" ry="3.2" fill="#2B1A14"/>'
    + [41, 48, 55].map((x, i) => `<circle cx="${x}" cy="84.5" r="${raio}" fill="#FF7A24"${parado ? '' : ` style="animation: chama-gl 1.8s ease-in-out ${i * 0.5}s infinite"`}/>`).join('');
}

/** Miolo do desenho de uma etapa. estouro: acrescenta o clarão, a onda e as faíscas da comemoração. */
function chamaDesenho(etapa, estouro, parado) {
  const animar = (valor) => (parado ? '' : ` style="animation: ${valor}"`);
  if (etapa === 0) {
    return chamaBrasas(2.2, parado)
      + `<path d="M48,78 C43,70 53,64 48,56 C44,50 52,46 49,38" fill="none" stroke="#7B8494" stroke-width="2" stroke-linecap="round"${animar('chama-sm 3s ease-in-out infinite')}/>`
      + '<path d="M46,80 C46,76 48,74 48,70 C50,74 52,76 52,80 Z" fill="#3A4150"/>';
  }
  const p = CHAMA_CORES[etapa];
  const id = `chama-grad-${++chamaContador}`;
  const gradiente = (sufixo, [cima, baixo]) => `<linearGradient id="${id}${sufixo}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${cima}"/><stop offset="1" stop-color="${baixo}"/></linearGradient>`;
  let svg = `<defs>${gradiente('o', p.o)}${gradiente('m', p.m)}${gradiente('c', p.c)}`
    + `<radialGradient id="${id}g"><stop offset="0" stop-color="${p.glow}" stop-opacity=".55"/><stop offset="1" stop-color="${p.glow}" stop-opacity="0"/></radialGradient></defs>`
    + `<circle cx="48" cy="60" r="${etapa === 1 ? 26 : 38}" fill="url(#${id}g)"${animar('chama-gl 1.6s ease-in-out infinite')}/>`
    + chamaBrasas(1.7, parado)
    + `<g transform="translate(48,84) scale(${p.k})">`;
  const camada = (d, quanto, duracao, cor, balanco) => `<g class="chama-fx"${animar(balanco)}>${chamaLingua(d, quanto, duracao, `url(#${id}${cor})`, parado)}</g>`;
  const lateral = (x, escala, duracao, cor) => `<g transform="translate(${x},0) scale(${escala})">${camada(CHAMA_LATERAL, 0.08, 1.3, cor, `chama-fl ${duracao}s ease-in-out infinite`)}</g>`;
  if (etapa >= 2) svg += lateral(-17, 0.8, 0.6, 'o') + lateral(18, 0.65, 0.75, 'o');
  if (etapa === 3) svg += lateral(-9, 0.55, 0.55, 'm') + lateral(10, 0.5, 0.65, 'm');
  svg += camada(CHAMA_EXTERNA, 0.07, 1.1, 'o', 'chama-fl .9s ease-in-out infinite')
    + camada(CHAMA_MEIO, 0.08, 0.9, 'm', 'chama-fl .7s ease-in-out .15s infinite reverse')
    + camada(CHAMA_INTERNA, 0.1, 0.7, 'c', 'chama-fl .5s ease-in-out .1s infinite')
    + '</g>';
  if (parado) return svg; // sem faíscas voando nem comemoração
  CHAMA_FAISCAS.slice(0, p.n).forEach(([x, dx, dy, r, atraso, duracao], i) => {
    svg += `<circle cx="${48 + x}" cy="62" r="${r}" fill="${p.sp[i % p.sp.length]}" style="--dx:${dx}px;--dy:${dy}px;animation: chama-sp ${duracao}s ease-out ${atraso}s infinite;opacity:0"/>`;
  });
  if (estouro) {
    svg += '<circle cx="48" cy="62" r="14" fill="#FFE3B0" class="chama-centro" style="animation: chama-fla .45s ease-out forwards"/>'
      + `<circle cx="48" cy="62" r="10" fill="none" stroke="${p.glow}" stroke-width="3" class="chama-centro" style="animation: chama-bu .9s ease-out forwards"/>`;
    for (let i = 0; i < 16; i++) {
      const a = i / 16 * Math.PI * 2;
      const alcance = 26 + (i % 3) * 9;
      svg += `<circle cx="48" cy="62" r="${1.2 + (i % 3) * 0.5}" fill="${p.sp[i % p.sp.length]}" style="--dx:${(Math.cos(a) * alcance).toFixed(1)}px;--dy:${(Math.sin(a) * alcance).toFixed(1)}px;animation: chama-sp1 ${(0.8 + (i % 4) * 0.1).toFixed(1)}s ease-out forwards"/>`;
    }
  }
  return svg;
}

function chamaSvg(etapa, { lado, descricao, borda = null, comemorando = false }) {
  const parado = graoSemMovimento();
  const miolo = chamaDesenho(etapa, comemorando, parado);
  graoVigiarAnimacoes();
  return `<svg class="chama-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="${lado}" height="${lado}" role="img" aria-label="${descricao}" data-etapa="${etapa}"${comemorando ? ' data-comemorando="1"' : ''}>`
    + (borda ? `<rect x=".75" y=".75" width="94.5" height="94.5" rx="12" fill="#14171F" stroke="${borda}" stroke-width="1.5"/>` : '')
    + (comemorando && !parado ? `<g class="chama-estouro">${miolo}</g>` : miolo)
    + '</svg>';
}

/** Devolve o SVG da chama (sem o número, que vai ao lado). fundo: desenha o azulejo escuro atrás. */
function renderChama({ dias = 0, tamanho = 56, fundo = false } = {}) {
  const d = Math.max(0, Math.floor(Number(dias) || 0));
  const etapa = etapaChama(d);
  return chamaSvg(etapa, {
    lado: Number(tamanho) > 0 ? Number(tamanho) : 56,
    descricao: `Chama da ofensiva, etapa ${CHAMA_ETAPAS[etapa].nome}, ${d} ${d === 1 ? 'dia seguido' : 'dias seguidos'}`,
    borda: fundo ? '#2A3140' : null,
  });
}

/** Comemora a subida para uma etapa dentro de um elemento: clarão, onda, faíscas, a chama nova "estourando" e o texto.
    Com a etapa 0, só mostra a brasa. O som fica para outra tarefa. */
function celebrarEtapaChama(elemento, novaEtapa) {
  const etapa = Math.min(3, Math.max(0, Math.round(Number(novaEtapa)) || 0));
  const info = CHAMA_ETAPAS[etapa];
  const festa = etapa > 0;
  const treme = etapa === 3 && !graoSemMovimento();
  const desenho = chamaSvg(etapa, {
    lado: 200, descricao: `Chama da ofensiva, etapa ${info.nome}`, borda: CHAMA_BORDAS[etapa], comemorando: festa,
  });
  const texto = festa
    ? `<div class="chama-faixa-entra"><div class="chama-faixa-etapa">Etapa ${etapa}: ${info.nome}</div><div class="chama-faixa-texto${etapa === 3 ? ' chama-ardente' : ''}">${info.mensagem}</div></div>`
    : `<div class="chama-faixa-etapa">${info.mensagem}</div>`;
  elemento.innerHTML = `<div class="chama-celebracao"><div class="chama-caixa${treme ? ' chama-treme' : ''}">${desenho}</div>`
    + `<div class="chama-faixa" role="status">${texto}</div></div>`;
  if (festa && navigator.vibrate) navigator.vibrate(etapa === 3 ? [30, 40, 60] : [30]);
}

/* ---------- Economia de bateria das animações do jogo ---------- */

const CHAMA_LIMITE_ANIMADAS = 3;
let graoObservadorDaTela = null;
const chamasConhecidas = new Set();
const chamasNaTela = new Set();

/** Liga a vigilância na primeira vez que um desenho é pedido (no app sem a parte de jogo, nada disso roda). */
function graoVigiarAnimacoes() {
  if (graoObservadorDaTela || !window.IntersectionObserver || !window.MutationObserver) return;
  graoObservadorDaTela = new IntersectionObserver((entradas) => {
    entradas.forEach((entrada) => (entrada.isIntersecting ? chamasNaTela.add(entrada.target) : chamasNaTela.delete(entrada.target)));
    graoAtualizarAnimacoes();
  });
  new MutationObserver(graoAtualizarAnimacoes).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('visibilitychange', graoAtualizarAnimacoes);
}

/** Para tudo com o app escondido e deixa no máximo 3 chamas se mexendo: a que está comemorando e depois as maiores. */
function graoAtualizarAnimacoes() {
  document.querySelectorAll('.chama-svg').forEach((svg) => {
    if (!chamasConhecidas.has(svg)) { chamasConhecidas.add(svg); graoObservadorDaTela.observe(svg); }
  });
  chamasConhecidas.forEach((svg) => {
    if (!svg.isConnected) { chamasConhecidas.delete(svg); chamasNaTela.delete(svg); graoObservadorDaTela.unobserve(svg); }
  });
  const escondido = document.hidden;
  document.documentElement.classList.toggle('grao-pausado', escondido);
  // A brasa (etapa 0) não é chama acesa: não conta no limite
  const permitidas = new Set([...chamasNaTela].filter((svg) => Number(svg.dataset.etapa) > 0)
    .sort((a, b) => (b.dataset.comemorando ? 1 : 0) - (a.dataset.comemorando ? 1 : 0) || b.dataset.etapa - a.dataset.etapa)
    .slice(0, CHAMA_LIMITE_ANIMADAS));
  document.querySelectorAll('.grao-svg, .chama-svg').forEach((svg) => {
    const sobrando = svg.classList.contains('chama-svg') && Number(svg.dataset.etapa) > 0 && !permitidas.has(svg);
    svg.classList.toggle('chama-parada', sobrando);
    // As animações do próprio SVG (a forma do fogo e a aranha) não obedecem ao CSS: param por aqui
    if (svg.pauseAnimations) { if (escondido || sobrando) svg.pauseAnimations(); else svg.unpauseAnimations(); }
  });
}

/* ---------- Página de revisão do Grão (index.html?grao=1) ---------- */

/** Mostra todos os níveis, estados e chamas para conferência. Não aparece em menu e não fala com o Supabase. */
function mostrarRevisaoGrao() {
  const estados = Object.keys(GRAO_ESTADOS);
  const niveis = Object.keys(GRAO_NIVEIS).map(Number);
  const nomeDoMaterial = (n) => {
    const m = GRAO_NIVEIS[n].pedra || GRAO_NIVEIS[n].metal;
    return m.charAt(0).toUpperCase() + m.slice(1);
  };
  // Cada nível aparece com 40% do caminho andado, para o anel ficar visível
  const xpDeExemplo = (n) => (GRAO_NIVEIS[n + 1]
    ? GRAO_NIVEIS[n].xpMinimo + (GRAO_NIVEIS[n + 1].xpMinimo - GRAO_NIVEIS[n].xpMinimo) * 0.4
    : GRAO_NIVEIS[n].xpMinimo + 2000);

  const pagina = document.createElement('main');
  pagina.className = 'grao-revisao';
  document.body.classList.add('grao-revisao-ativa');
  document.body.appendChild(pagina);
  document.title = 'Revisão do Grão — GRANA';

  pagina.innerHTML = '<h1>Revisão do Grão</h1><p class="grao-revisao-nota">Desenho provisório, só para conferência.</p>'
    + '<h2>Os 6 níveis nos 5 estados</h2><div class="grao-revisao-rolagem">'
    + niveis.map((n) => `<h3>Nível ${n}: ${GRAO_NIVEIS[n].nome} (${nomeDoMaterial(n)}, a partir de ${GRAO_NIVEIS[n].xpMinimo.toLocaleString('pt-BR')} XP)</h3><div class="grao-revisao-grade">`
      + estados.map((estado) => `<figure>${renderGrao({ nivel: n, xp: xpDeExemplo(n), estado })}<figcaption>${estado}</figcaption></figure>`).join('') + '</div>').join('')
    + '</div>'
    + '<h2>Tamanhos pequenos (32, 40 e 64)</h2><div class="grao-revisao-pequenos">'
    + niveis.map((n) => `<span>Nível ${n}</span>` + [32, 40, 64].map((tamanho) => renderGrao({ nivel: n, xp: xpDeExemplo(n), tamanho })).join('')).join('')
    + '</div>'
    + '<h2>As 4 etapas da chama</h2><div class="grao-revisao-chamas">'
    + [0, 3, 15, 40].map((d) => `<figure><div class="grao-revisao-chama">${renderChama({ dias: d, tamanho: 96 })}<strong class="chama-numero${etapaChama(d) === 3 ? ' chama-ardente' : ''}">${d}</strong></div>`
      + `<figcaption>${CHAMA_ETAPAS[etapaChama(d)].nome}: ${CHAMA_ETAPAS[etapaChama(d)].dias}</figcaption></figure>`).join('')
    + '</div>'
    + '<h2>Subir de etapa</h2><div id="grao-festa"></div>'
    + '<div class="grao-revisao-botoes"><button type="button" id="grao-festa-subir">Subir de etapa</button><button type="button" id="grao-festa-apagar">Apagar e recomeçar</button></div>'
    + '<h2>Teste do anel</h2><div class="grao-revisao-teste"><div id="grao-teste"></div><p id="grao-teste-legenda" aria-live="polite"></p>'
    + '<div class="grao-revisao-botoes"><button type="button" id="grao-teste-mais">Ganhar XP</button><button type="button" id="grao-teste-zerar">Voltar ao começo</button></div></div>';

  const festa = document.getElementById('grao-festa');
  let etapa = 0;
  celebrarEtapaChama(festa, etapa);
  document.getElementById('grao-festa-subir').addEventListener('click', () => { etapa = Math.min(3, etapa + 1); celebrarEtapaChama(festa, etapa); });
  document.getElementById('grao-festa-apagar').addEventListener('click', () => { etapa = 0; celebrarEtapaChama(festa, etapa); });

  let xp = 0;
  const nivelAtual = () => niveis.filter((n) => xp >= GRAO_NIVEIS[n].xpMinimo).pop();
  const desenhar = () => {
    mostrarGrao(document.getElementById('grao-teste'), { nivel: nivelAtual(), xp, tamanho: 192 });
    document.getElementById('grao-teste-legenda').textContent = `${xp.toLocaleString('pt-BR')} XP, nível ${nivelAtual()}`;
  };
  document.getElementById('grao-teste-mais').addEventListener('click', () => {
    const nivel = nivelAtual();
    const proximo = GRAO_NIVEIS[nivel + 1];
    xp += proximo ? (proximo.xpMinimo - GRAO_NIVEIS[nivel].xpMinimo) / 4 : 500; // quatro toques por nível
    desenhar();
  });
  document.getElementById('grao-teste-zerar').addEventListener('click', () => { xp = 0; desenhar(); });
  desenhar();
}

/* ---------- Init ---------- */

async function onSessionReady() {
  hideAuthScreen();
  if (appStarted) return; // token apenas renovado; dados já estão carregados
  appStarted = true;
  await carregarDadosIniciais();
}

/** Busca os dados da conta e monta a tela. Separada de onSessionReady pra poder
    ser chamada de novo pelo botão "Tentar novamente" se a primeira vez falhar. */
async function carregarDadosIniciais() {
  document.getElementById('load-error').hidden = true;
  showSkeleton();
  try {
    await fetchAllData();
    await garantirContaPadrao();
    // Quem abriu os Ajustes enquanto carregava veria campos vazios (e salvaria por cima): preenche com o que chegou.
    if (abaAtual === 'ajustes') preencherAjustes();
    aplicarTema(state.config.tema);
    localStorage.setItem(TEMA_LOCAL_KEY, state.config.tema);
    populateCategoriaSelects();
    renderAll();
    iniciarRealtime();
    checarTravaAoAbrir();
    hideSkeleton();
  } catch (err) {
    document.getElementById('skeleton').hidden = true; // esconde o brilho, mas o conteúdo real continua escondido
    document.getElementById('load-error-text').textContent = 'Não deu pra carregar seus dados: ' + err.message;
    document.getElementById('load-error').hidden = false;
  }
}

function initLoadRetry() {
  document.getElementById('btn-retry-load').addEventListener('click', carregarDadosIniciais);
}

function showSkeleton() {
  document.getElementById('skeleton').hidden = false;
  document.querySelector('.content').classList.add('is-loading');
}
function hideSkeleton() {
  document.getElementById('skeleton').hidden = true;
  document.querySelector('.content').classList.remove('is-loading');
}

/** Mostra um aviso na tela de login se js/supabase-config.js não foi preenchido. */
function showConfigError(msg) {
  const el = document.getElementById('auth-config-warning');
  el.textContent = msg;
  el.hidden = false;
  document.getElementById('form-auth').hidden = true;
  document.querySelector('.auth-tabs').hidden = true;
}

/** Reage a entrar, sair e ao link de "redefinir senha". */
function aoMudarEstadoAuth(event, newSession) {
  session = newSession;
  if (event === 'PASSWORD_RECOVERY') {
    // Link do e-mail aberto: antes de entrar no app, a pessoa define a senha nova.
    recuperandoSenha = true;
    showAuthScreen();
    mostrarTelaAuth('novasenha');
    return;
  }
  if (recuperandoSenha && session) return; // sessão criada pelo link: só entra depois de trocar a senha
  if (session) {
    onSessionReady();
  } else {
    const estavaLogado = appStarted;
    appStarted = false;
    pararRealtime();
    showAuthScreen();
    if (estavaLogado) {
      limparRastrosLocais(); // saiu da conta: o aparelho não guarda nada dela
      switchTab('resumo'); // quem entrar depois começa no Resumo, sem os campos dos Ajustes de quem saiu
    }
  }
}

function init() {
  // Página escondida de revisão do desenho: para antes de ligar o app e de criar o cliente do Supabase.
  if (new URLSearchParams(location.search).get('grao') === '1') {
    mostrarRevisaoGrao();
    return;
  }

  // Aplica o último tema conhecido (guardado localmente) antes de qualquer coisa,
  // pra não piscar em claro e só depois trocar pra escuro quando os dados da
  // conta chegarem do Supabase — a leitura de verdade acontece em onSessionReady.
  aplicarTema(localStorage.getItem(TEMA_LOCAL_KEY) || 'claro');

  // A interface é conectada ANTES de tentar falar com o Supabase: uma URL/chave
  // inválida em supabase-config.js não pode deixar a tela inteira sem reação.
  initAuthScreen();
  initTabNav();
  initMonthSwitcher();
  initCategoriaRanking();
  initLancamentosTab();
  initContas();
  initContasAVencer();
  initQuantoPosso();
  initImportar();
  initMetasTab();
  initAjustes();
  initExcluirConta();
  initModals();
  initConfirmModal();
  initFaceIdSetting();
  initLembretes();
  initTemaToggle();
  initLoadRetry();
  initLockScreen();
  document.getElementById('btn-privacidade').addEventListener('click', togglePrivacidade);

  // Quem abre o link do e-mail chega com "type=recovery" no endereço. A sessão que o Supabase cria por causa dele
  // costuma ser anunciada antes do evento de recuperação, então marcamos já aqui pra ela não entrar direto no app.
  const dadosDoLink = location.hash + location.search;
  if (/type=recovery/.test(dadosDoLink)) recuperandoSenha = true;
  const linkExpirado = /error_code=otp_expired|error_description=.*(expired|invalid)/i.test(dadosDoLink);

  try {
    supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  } catch (err) {
    showConfigError('Configuração pendente: edite js/supabase-config.js com a URL e a chave do seu projeto Supabase.');
    return;
  }

  supabaseClient.auth.onAuthStateChange(aoMudarEstadoAuth);

  if (linkExpirado) {
    mostrarTelaAuth('entrar');
    mostrarMensagemAuth('auth-message', 'Esse link expirou ou já foi usado. Toque em "Esqueci minha senha" para receber um novo.');
    try { history.replaceState(null, '', location.pathname); } catch (err) { /* só capricho */ }
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', init);
