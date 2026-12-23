-- GRANA — jogo, parte 4 de 4: processa os dias parados sozinho (pg_cron, dentro do próprio banco).
-- De hora em hora, porque o "fim do dia" depende do fuso de cada pessoa. Rodar várias vezes no mesmo dia
-- não faz nada a mais. Se o agendamento falhar, jogo_estado() acerta a conta quando a pessoa abrir o app.

create extension if not exists pg_cron;

select cron.schedule('jogo-processar-dias', '10 * * * *', 'select public.jogo_processar_todos()');
