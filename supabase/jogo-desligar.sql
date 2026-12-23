-- GRANA — desliga o jogo (freio de emergência). Remove os gatilhos e o agendamento.
-- Não apaga XP, eventos nem configuração. Para religar, rode de novo as partes 3 e 4 de supabase/migrations/.

begin;

drop trigger if exists jogo_lancamentos_novos on public.lancamentos;
drop trigger if exists jogo_conta_paga on public.lancamentos;
drop trigger if exists jogo_lancamento_apagado on public.lancamentos;
drop trigger if exists jogo_metas on public.metas;
drop trigger if exists jogo_contas on public.contas;
drop trigger if exists jogo_cartoes on public.cartoes;
drop trigger if exists jogo_faturas on public.faturas;
drop trigger if exists jogo_orcamentos on public.orcamentos;
drop trigger if exists jogo_transferencias on public.transferencias;
drop trigger if exists jogo_config on public.config;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'jogo-processar-dias';
  end if;
end $$;

commit;
