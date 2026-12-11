-- =============================================================================
-- MUDANÇA 2 — ARQUIVO DOS DADOS COM MAIS DE 60 DIAS
-- =============================================================================
--
-- Para quê: cada aparelho descarrega a lista INTEIRA de faturas, entradas,
-- pagamentos, etc. sempre que alguém lhe mexe. Quanto mais antiga a história,
-- maior a lista, e mais tráfego gasta no Supabase. Esta mudança passa os
-- registos com mais de 60 dias para uma "gaveta" à parte (chaves arquivo_*),
-- que os aparelhos só descarregam quando ela muda (uma vez por semana).
-- Nada é apagado: os registos antigos continuam a aparecer no sistema como
-- antes, e continuam nas cópias de segurança.
--
-- ORDEM PARA APLICAR (não saltar passos):
--   1. Correr a PARTE A deste ficheiro (funções). Não move nenhum dado.
--   2. Publicar a nova versão do site (o código do ramo mudanca-2-arquivo).
--   3. Esperar que todos os aparelhos do ginásio recarreguem a página
--      (fechar e abrir o separador chega).
--   4. Correr a PARTE B (o primeiro arquivo, uma vez, à mão).
--   5. Correr a PARTE C (agendar o arquivo semanal).
--   Se algo correr mal, a PARTE D devolve tudo às listas normais.
--
-- Coleções arquivadas: faturas, acessos, pagamentosFeitos, movimentosCaixa,
-- comprasMembros, vendasProdutos, historicoSubscricoes.
-- (movimentosBancarios fica de fora de propósito: é pequena e foi corrigida
-- à mão a 11/12, por isso não lhe mexemos.)
-- Só se arquivam registos com "id"; os poucos sem id ficam onde estão.
-- =============================================================================


-- =============================================================================
-- PARTE A — FUNÇÕES (seguro: não move dados)
-- =============================================================================

-- Nome da gaveta de arquivo de uma coleção ("faturas" -> "arquivo_faturas";
-- no modo de teste "teste_faturas" -> "teste_arquivo_faturas").
create or replace function public.arquivo_de(p_chave text)
returns text language sql immutable as $$
  select case
    when p_chave like 'arquivo\_%' or p_chave like 'teste\_arquivo\_%' then null
    when p_chave like 'teste\_%' then 'teste_arquivo_' || substr(p_chave, 7)
    else 'arquivo_' || p_chave
  end;
$$;

-- Data de um registo em AAAA-MM-DD (aceita "2026-10-05" e "05/10/2026").
create or replace function public.arquivo_data_iso(p_data text)
returns text language sql immutable as $$
  select case
    when p_data ~ '^\d{4}-\d{2}-\d{2}' then left(p_data, 10)
    when p_data ~ '^\d{1,2}/\d{1,2}/\d{4}' then
      regexp_replace(p_data, '^(\d{1,2})/(\d{1,2})/(\d{4}).*$', '\3') || '-' ||
      lpad(regexp_replace(p_data, '^(\d{1,2})/(\d{1,2})/(\d{4}).*$', '\2'), 2, '0') || '-' ||
      lpad(regexp_replace(p_data, '^(\d{1,2})/(\d{1,2})/(\d{4}).*$', '\1'), 2, '0')
    else null
  end;
$$;

-- Gravação da lista inteira: igual à de antes, mas tira da lista os registos
-- que já estão no arquivo. Assim, um aparelho com a página antiga aberta não
-- volta a pôr os registos antigos na lista do dia a dia.
create or replace function public.gravar_colecao_se_atual(p_chave text, p_valor jsonb, p_esperado timestamp with time zone, p_agora timestamp with time zone)
 returns jsonb
 language plpgsql
as $function$
declare atual timestamptz; existe boolean; arq jsonb;
begin
  if jsonb_typeof(p_valor) = 'array' and public.arquivo_de(p_chave) is not null then
    select valor into arq from estado_app where chave = public.arquivo_de(p_chave);
    if arq is not null and jsonb_typeof(arq) = 'array' and jsonb_array_length(arq) > 0 then
      p_valor := (
        select coalesce(jsonb_agg(e order by ord), '[]'::jsonb)
          from jsonb_array_elements(p_valor) with ordinality as t(e, ord)
         where e->>'id' is null
            or e->>'id' not in (select a->>'id' from jsonb_array_elements(arq) a where a->>'id' is not null)
      );
    end if;
  end if;

  select atualizado_em into atual from estado_app where chave = p_chave for update;
  existe := found;
  if not existe then
    insert into estado_app (chave, valor, atualizado_em) values (p_chave, p_valor, p_agora) on conflict (chave) do nothing;
    if found then return jsonb_build_object('ok', true, 'atualizado_em', p_agora); end if;
    return jsonb_build_object('ok', false);
  end if;
  if p_esperado is not null and atual is not null
     and date_trunc('milliseconds', atual) = date_trunc('milliseconds', p_esperado) then
    update estado_app set valor = p_valor, atualizado_em = p_agora where chave = p_chave;
    return jsonb_build_object('ok', true, 'atualizado_em', p_agora);
  end if;
  return jsonb_build_object('ok', false);
end $function$;

-- Alterar um registo: se ele já não está na lista do dia a dia mas está no
-- arquivo, altera-o no arquivo (ex.: pagar um dia em dívida antigo a partir
-- de um aparelho que ainda tem a página antiga).
create or replace function public.atualizar_item_colecao(p_chave text, p_id text, p_patch jsonb)
 returns boolean
 language plpgsql
as $function$
declare n int; arq text := public.arquivo_de(p_chave);
begin
  if arq is not null
     and not exists (select 1 from estado_app, jsonb_array_elements(valor) e
                      where chave = p_chave and jsonb_typeof(valor) = 'array' and e->>'id' = p_id)
     and exists (select 1 from estado_app, jsonb_array_elements(valor) e
                  where chave = arq and jsonb_typeof(valor) = 'array' and e->>'id' = p_id) then
    p_chave := arq;
  end if;
  update estado_app
     set valor = (select coalesce(jsonb_agg(case when e->>'id' = p_id then e || p_patch else e end order by ord), '[]'::jsonb)
                    from jsonb_array_elements(valor) with ordinality as t(e, ord)),
         atualizado_em = now()
   where chave = p_chave and jsonb_typeof(valor) = 'array';
  get diagnostics n = row_count;
  return n > 0;
end $function$;

-- Substituir um registo inteiro (usado pelo site novo para alterar registos
-- arquivados; ao contrário de "atualizar", também apaga campos removidos).
create or replace function public.substituir_item_colecao(p_chave text, p_id text, p_item jsonb)
 returns boolean
 language plpgsql
as $function$
declare n int;
begin
  update estado_app
     set valor = (select coalesce(jsonb_agg(case when e->>'id' = p_id then p_item else e end order by ord), '[]'::jsonb)
                    from jsonb_array_elements(valor) with ordinality as t(e, ord)),
         atualizado_em = now()
   where chave = p_chave and jsonb_typeof(valor) = 'array';
  get diagnostics n = row_count;
  return n > 0;
end $function$;

-- Remover um registo: tira-o da lista do dia a dia e também do arquivo.
create or replace function public.remover_item_colecao(p_chave text, p_id text)
 returns boolean
 language plpgsql
as $function$
declare n int; arq text := public.arquivo_de(p_chave);
begin
  update estado_app
     set valor = (select coalesce(jsonb_agg(e order by ord), '[]'::jsonb)
                    from jsonb_array_elements(valor) with ordinality as t(e, ord)
                   where e->>'id' is distinct from p_id),
         atualizado_em = now()
   where chave = p_chave and jsonb_typeof(valor) = 'array';
  get diagnostics n = row_count;
  if arq is not null then
    update estado_app
       set valor = (select coalesce(jsonb_agg(e order by ord), '[]'::jsonb)
                      from jsonb_array_elements(valor) with ordinality as t(e, ord)
                     where e->>'id' is distinct from p_id),
           atualizado_em = now()
     where chave = arq and jsonb_typeof(valor) = 'array'
       and exists (select 1 from jsonb_array_elements(valor) e where e->>'id' = p_id);
  end if;
  return n > 0;
end $function$;

-- Numeração de faturas/recibos: passa a contar também os documentos
-- arquivados. Sem isto, arquivar faturas deste ano fazia repetir números.
create or replace function public.gerar_documento_atomico(p_chave text, p_prefixo text, p_ano text, p_documento_sem_numero jsonb)
 returns jsonb
 language plpgsql
as $function$
declare
  lista_atual jsonb;
  lista_arquivo jsonb;
  maior_numero int := 0;
  numero_gerado text;
  documento_completo jsonb;
  elem jsonb;
  sufixo text;
  n int;
begin
  select valor into lista_atual from estado_app where chave = p_chave for update;
  if lista_atual is null then
    lista_atual := '[]'::jsonb;
    insert into estado_app (chave, valor) values (p_chave, lista_atual) on conflict (chave) do nothing;
  end if;
  -- O arquivo é lido depois de trancar a lista: o arquivo semanal tranca a
  -- lista primeiro, por isso os dois nunca se cruzam a meio.
  select valor into lista_arquivo from estado_app where chave = public.arquivo_de(p_chave);
  if lista_arquivo is null or jsonb_typeof(lista_arquivo) <> 'array' then lista_arquivo := '[]'::jsonb; end if;

  for elem in select * from jsonb_array_elements(lista_atual || lista_arquivo)
  loop
    if (elem->>'tipo') = (p_documento_sem_numero->>'tipo')
       and (elem->>'numero') like (p_prefixo || '-' || p_ano || '-%') then
      sufixo := substring(elem->>'numero' from '[0-9]+$');
      if sufixo is not null then
        n := sufixo::int;
        if n > maior_numero then maior_numero := n; end if;
      end if;
    end if;
  end loop;

  numero_gerado := p_prefixo || '-' || p_ano || '-' || lpad((maior_numero + 1)::text, 6, '0');
  documento_completo := p_documento_sem_numero || jsonb_build_object('numero', numero_gerado, 'id', numero_gerado);

  update estado_app set valor = lista_atual || documento_completo, atualizado_em = now() where chave = p_chave;
  return documento_completo;
end;
$function$;

-- Reparação automática das subscrições (corre de 5 em 5 minutos): passa a
-- olhar também para as faturas arquivadas, para dar sempre o mesmo resultado.
create or replace function public.reparar_subscricoes()
 returns integer
 language plpgsql
as $function$
declare
  hoje text := to_char((now() at time zone 'Africa/Luanda')::date, 'YYYY-MM-DD');
  planos_entradas text[];
  novos jsonb;
  n_mudados int := 0;
  antigo jsonb;
begin
  select valor into antigo from estado_app where chave = 'membros';
  if antigo is null or jsonb_typeof(antigo) <> 'array' then return 0; end if;

  select coalesce(array_agg(p->>'nome'), '{}') into planos_entradas
  from estado_app, jsonb_array_elements(valor) p
  where chave = 'planos' and jsonb_typeof(valor) = 'array'
    and coalesce((p->>'entradas')::int, 0) > 0;

  with rec as (
    select distinct on (f->'membro'->>'id')
      f->'membro'->>'id' mid,
      f->>'planoSubscricao' plano,
      f->>'vencimentoSubscricao' venc
    from estado_app, jsonb_array_elements(valor) f
    where chave in ('faturas', 'arquivo_faturas') and jsonb_typeof(valor) = 'array'
      and f->>'vencimentoSubscricao' is not null
      and f->>'planoSubscricao' is not null
      and f->>'data' ~ '^\d{2}/\d{2}/\d{4}$'
      and not (f->>'planoSubscricao' = any(planos_entradas))
    order by f->'membro'->>'id',
      to_timestamp((f->>'data') || ' ' || coalesce(nullif(f->>'hora',''), '00:00'), 'DD/MM/YYYY HH24:MI') desc,
      f->>'vencimentoSubscricao' desc
  ),
  novo as (
    select coalesce(jsonb_agg(
      case
        when m->>'estado' in ('sem-subscricao','vencido')
         and r.mid is not null
         and r.venc > hoje
         and (coalesce(m->>'vencimento','') < r.venc)
        then m || jsonb_build_object('plano', r.plano, 'vencimento', r.venc, 'estado', 'ativo')
        else m
      end order by ord), '[]'::jsonb) v,
      count(*) filter (where m->>'estado' in ('sem-subscricao','vencido') and r.mid is not null and r.venc > hoje and coalesce(m->>'vencimento','') < r.venc) n
    from jsonb_array_elements(antigo) with ordinality t(m, ord)
    left join rec r on r.mid = m->>'id'
  )
  select v, n into novos, n_mudados from novo;

  if n_mudados > 0 then
    update estado_app set valor = novos, atualizado_em = now() where chave = 'membros';
  end if;
  return n_mudados;
end $function$;

-- O arquivo em si: passa para arquivo_<coleção> os registos com "id" e data
-- anterior a hoje menos p_dias. Tranca a lista e o arquivo enquanto o faz,
-- para nenhuma gravação se perder a meio. Devolve quantos passou de cada lista.
create or replace function public.arquivar_colecoes(p_dias int default 60)
returns jsonb
language plpgsql
as $function$
declare
  chaves text[] := array['faturas','acessos','pagamentosFeitos','movimentosCaixa',
                         'comprasMembros','vendasProdutos','historicoSubscricoes'];
  k text;
  ka text;
  corte text;
  vivo jsonb;
  arq jsonb;
  mover jsonb;
  ficar jsonb;
  resumo jsonb := jsonb_build_object();
begin
  if p_dias is null or p_dias < 45 then
    raise exception 'Por segurança, só se arquivam registos com pelo menos 45 dias (pedido: %)', p_dias;
  end if;
  corte := to_char((now() at time zone 'Africa/Luanda')::date - p_dias, 'YYYY-MM-DD');
  resumo := resumo || jsonb_build_object('corte', corte);

  foreach k in array chaves loop
    ka := public.arquivo_de(k);
    select valor into vivo from estado_app where chave = k for update;
    if vivo is null or jsonb_typeof(vivo) <> 'array' then continue; end if;

    insert into estado_app (chave, valor, atualizado_em) values (ka, '[]'::jsonb, now())
      on conflict (chave) do nothing;
    select valor into arq from estado_app where chave = ka for update;
    if arq is null or jsonb_typeof(arq) <> 'array' then arq := '[]'::jsonb; end if;

    with t as (
      select e, ord,
             coalesce(e->>'id' is not null and public.arquivo_data_iso(e->>'data') < corte, false) as velho
        from jsonb_array_elements(vivo) with ordinality as t(e, ord)
    )
    select coalesce(jsonb_agg(e order by ord) filter (where velho), '[]'::jsonb),
           coalesce(jsonb_agg(e order by ord) filter (where not velho), '[]'::jsonb)
      into mover, ficar
      from t;

    if jsonb_array_length(mover) = 0 then
      resumo := resumo || jsonb_build_object(k, 0);
      continue;
    end if;

    -- No arquivo, um registo com o mesmo id é substituído (nunca duplicado).
    arq := (
      select coalesce(jsonb_agg(e order by ord), '[]'::jsonb)
        from jsonb_array_elements(arq) with ordinality as t(e, ord)
       where e->>'id' is null
          or e->>'id' not in (select m->>'id' from jsonb_array_elements(mover) m)
    ) || mover;

    update estado_app set valor = arq, atualizado_em = now() where chave = ka;
    update estado_app set valor = ficar, atualizado_em = now() where chave = k;
    resumo := resumo || jsonb_build_object(k, jsonb_array_length(mover));
  end loop;

  return resumo;
end $function$;


-- O arquivo só corre pelo agendamento do servidor ou à mão no painel do
-- Supabase, nunca a partir do site.
revoke execute on function public.arquivar_colecoes(int) from public, anon, authenticated;

-- =============================================================================
-- PARTE B — PRIMEIRO ARQUIVO (só depois do site novo estar publicado e de
-- todos os aparelhos terem recarregado a página)
-- =============================================================================
-- select public.arquivar_colecoes(60);


-- =============================================================================
-- PARTE C — ARQUIVO SEMANAL (domingo às 03:30 de Luanda, com o ginásio fechado)
-- =============================================================================
-- select cron.schedule('arquivo-semanal', '30 2 * * 0', $$select public.arquivar_colecoes(60)$$);


-- =============================================================================
-- PARTE D — DESFAZER (devolve tudo às listas normais)
-- =============================================================================
-- select cron.unschedule('arquivo-semanal');
-- do $$
-- declare k text;
-- begin
--   foreach k in array array['faturas','acessos','pagamentosFeitos','movimentosCaixa',
--                            'comprasMembros','vendasProdutos','historicoSubscricoes'] loop
--     update estado_app v
--        set valor = v.valor || coalesce((
--              select jsonb_agg(a) from estado_app x, jsonb_array_elements(x.valor) a
--               where x.chave = 'arquivo_' || k
--                 and not exists (select 1 from jsonb_array_elements(v.valor) e where e->>'id' = a->>'id')
--            ), '[]'::jsonb),
--            atualizado_em = now()
--      where v.chave = k;
--     delete from estado_app where chave = 'arquivo_' || k;
--   end loop;
-- end $$;
-- Depois disto, a versão nova do site continua a funcionar (sem arquivo,
-- mostra só as listas normais). As funções da PARTE A podem ficar.
