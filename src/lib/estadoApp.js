// Sincroniza "coleções" de dados (membros, planos, contas, etc.) com a
// tabela genérica `estado_app` no Supabase, guardando cada uma como um
// bloco JSON. Ver supabase-estado-app.sql para criar a tabela.
import { supabase } from "./supabaseClient";

// A coluna "atualizado_em" é "timestamp sem fuso" (hora UTC, sem 'Z'). Sem
// isto, o navegador lê essa hora como LOCAL (Angola = UTC+1) e a data fica
// 1 hora errada — a gravação "só se ninguém mexeu" falhava sempre e as
// alterações (ex.: renovações) deixavam de ser guardadas no Supabase.
export function dataUTC(texto) {
  if (!texto) return texto;
  const t = String(texto).trim().replace(" ", "T");
  return /(Z|[+-]\d{2}(:?\d{2})?)$/i.test(t) ? t : t + "Z";
}

export async function lerColecao(chave) {
  const { data, error } = await supabase
    .from("estado_app")
    .select("valor")
    .eq("chave", chave)
    .maybeSingle();
  if (error) throw error;
  return data ? data.valor : null;
}

// Versão que devolve também a data da última alteração — serve para, antes
// de gravar, perguntar só "mudou desde a última vez?" (um pedido minúsculo)
// em vez de descarregar a coleção inteira todas as vezes (poupa muito
// tráfego do Supabase, que tem limite no plano grátis).
export async function lerColecaoComData(chave) {
  const { data, error } = await supabase
    .from("estado_app")
    .select("valor, atualizado_em")
    .eq("chave", chave)
    .maybeSingle();
  if (error) throw error;
  return data ? { valor: data.valor, atualizado_em: dataUTC(data.atualizado_em) } : null;
}

// Uma única pergunta minúscula (só nome + data de cada coleção) que serve
// para saber, ao abrir o sistema, quais coleções mudaram no servidor. As que
// não mudaram não são descarregadas outra vez (poupa o tráfego do Supabase).
let _promessaDatas = null;
export function lerDatasColecoes() {
  if (!_promessaDatas) {
    _promessaDatas = (async () => {
      const { data, error } = await supabase.from("estado_app").select("chave, atualizado_em");
      if (error) throw error;
      const mapa = {};
      (data || []).forEach((r) => { mapa[r.chave] = Date.parse(dataUTC(r.atualizado_em)); });
      return mapa;
    })().catch((e) => { _promessaDatas = null; throw e; });
  }
  return _promessaDatas;
}

export async function lerDataColecao(chave) {
  const { data, error } = await supabase
    .from("estado_app")
    .select("atualizado_em")
    .eq("chave", chave)
    .maybeSingle();
  if (error) throw error;
  return data ? dataUTC(data.atualizado_em) : null;
}

export async function gravarColecao(chave, valor) {
  const agora = new Date().toISOString();
  const { error } = await supabase
    .from("estado_app")
    .upsert({ chave, valor, atualizado_em: agora }, { onConflict: "chave" });
  if (error) throw error;
  ultimaGravacaoPropria[chave] = agora;
  return agora;
}

// Sincronização em tempo real — fica "à escuta" de alterações a uma coleção
// específica feitas por QUALQUER dispositivo, e chama "aoAlterar" assim que
// alguém grava, sem precisares de recarregar a página. Usa o Realtime do
// Supabase (Postgres Changes) — precisa de estar ativado na tabela (ver
// supabase-estado-app.sql).
// Grava a coleção SÓ se ninguém a alterou desde a versão que lemos (compara a
// data). Devolve { ok, atualizado_em }. Se a função ainda não existir no
// Supabase, volta ao método normal. Ver "gravar_colecao_se_atual" em
// supabase-estado-app.sql.
export async function gravarColecaoSeAtual(chave, valor, dataEsperada) {
  registarTentativaGravacao(chave);
  const agora = new Date().toISOString();
  const { data, error } = await supabase.rpc("gravar_colecao_se_atual", {
    p_chave: chave,
    p_valor: valor,
    p_esperado: dataEsperada ? new Date(dataUTC(dataEsperada)).toISOString() : null,
    p_agora: agora,
  });
  if (error) {
    const texto = `${error.code || ""} ${error.message || ""}`;
    if (/PGRST202|42883|does not exist|Could not find/i.test(texto)) {
      const d = await gravarColecao(chave, valor);
      return { ok: true, atualizado_em: d };
    }
    throw error;
  }
  if (data && data.ok) ultimaGravacaoPropria[chave] = data.atualizado_em;
  return { ok: !!(data && data.ok), atualizado_em: data ? data.atualizado_em : null };
}

// Para poupar tráfego, o Supabase passa a avisar só "esta coleção mudou" (sem
// enviar a lista inteira a cada aparelho — via websocket isso era enviado sem
// compressão, centenas de KB por alteração). Quando o aviso chega, o aparelho
// vai buscar a lista UMA vez (pedido comprimido), e várias alterações seguidas
// juntam-se num só pedido.
const ultimaGravacaoPropria = {};
const ATRASO_BUSCA_MS = 1200;
// Listas grandes (centenas de KB cada): várias alterações seguidas (ex.: um
// recibo mexe em faturas, pagamentos e caixa) juntam-se num só pedido, em vez
// de cada aparelho descarregar a lista inteira a cada alteração. É isto que
// mais gastava a largura de banda do Supabase (limite do plano).
const ATRASO_BUSCA_GRANDES_MS = 120000;
// As faturas têm ~2,2 MB: eram descarregadas até 132 vezes por dia (~300 MB/dia)
// e esgotaram o limite de tráfego do Supabase. Agora juntam-se num só pedido a
// cada 10 minutos (as gravações continuam seguras: confere sempre a data antes).
const ATRASO_FATURAS_MS = 10 * 60 * 1000;
const COLECOES_GRANDES = new Set([
  "faturas", "pagamentosFeitos", "movimentosCaixa", "movimentosBancarios",
  "vendasProdutos", "historicoSubscricoes", "comprasMembros", "custos",
]);
function atrasoDeBusca(chave) {
  const nome = String(chave).replace(/^teste_/, "");
  if (nome === "faturas") return ATRASO_FATURAS_MS;
  if (COLECOES_GRANDES.has(nome)) return ATRASO_BUSCA_GRANDES_MS;
  if (nome === "acessos") return 15000; // entradas/saídas: junta rajadas
  return ATRASO_BUSCA_MS;
}


// ───────── Travão contra ciclos de gravação/leitura ─────────
// Um aparelho com a página aberta numa versão desencontrada pode entrar num
// "pingue-pongue" com outro: cada um grava, o outro lê tudo e grava de volta,
// sem parar (foi o que gastou o tráfego do Supabase a 1 de Dezembro: ~1 500
// gravações e ~2 900 leituras numa só hora, de um só computador). Aqui conta-se
// quantas vezes cada lista foi gravada nos últimos 10 minutos; se passar do
// normal, as gravações seguintes esperam. Nada se perde: os dados ficam
// guardados no aparelho e a gravação seguinte envia sempre a versão mais recente.
const registoGravacoes = {};
const nomeSemTeste = (chave) => String(chave).replace(/^teste_/, "");
export function registarTentativaGravacao(chave) {
  const n = nomeSemTeste(chave);
  (registoGravacoes[n] = registoGravacoes[n] || []).push(Date.now());
}
// Devolve quantos ms esta lista deve esperar antes de gravar outra vez (0 = pode).
export function esperaPorTravao(chave) {
  const n = nomeSemTeste(chave);
  const agora = Date.now();
  const lista = (registoGravacoes[n] = (registoGravacoes[n] || []).filter((t) => agora - t < 10 * 60 * 1000));
  const limite = n === "acessos" ? 60 : 15; // tentativas em 10 minutos
  const pausa = n === "acessos" ? 60 * 1000 : 3 * 60 * 1000;
  if (lista.length < limite) return 0;
  return Math.max(0, lista[lista.length - 1] + pausa - agora);
}

// ───────── Horário do ginásio ─────────
// Das 21:20 às 05:40 (hora de Angola, UTC+1, sem hora de verão) o ginásio está
// fechado: os aparelhos da receção deixam de consultar o servidor sozinhos.
export const FECHA_AS = 21 * 60 + 20;
export const ABRE_AS = 5 * 60 + 40;
export function horarioFechado(agoraMs = Date.now()) {
  const d = new Date(agoraMs + 60 * 60 * 1000);
  const min = d.getUTCHours() * 60 + d.getUTCMinutes();
  return min >= FECHA_AS || min < ABRE_AS;
}
// Estado partilhado: true enquanto este aparelho deve estar "em repouso".
export const repouso = { ativo: false };

export function subscreverColecao(chave, aoAlterar) {
  let temporizador = null;
  let ultimaDataVista = null;
  let desligado = false;
  let pendenteOculto = false;
  const buscar = async () => {
    temporizador = null;
    if (desligado) return;
    // Aparelho com o ecrã apagado / separador escondido: não descarrega agora
    // (poupa tráfego); fá-lo quando voltarem a abrir.
    if (typeof document !== "undefined" && document.hidden) { pendenteOculto = true; return; }
    // Fora do horário do ginásio: não consulta; fá-lo quando reabrir.
    if (repouso.ativo) { pendenteOculto = true; return; }
    try {
      // Pergunta primeiro só pela data (pedido minúsculo): se não há nada mais
      // novo do que o que já vimos, não descarrega a lista inteira.
      if (ultimaDataVista !== null) {
        const d = await lerDataColecao(chave);
        if (desligado) return;
        if (d && Date.parse(d) <= ultimaDataVista) return;
      }
      const res = await lerColecaoComData(chave);
      if (desligado || !res) return;
      // Só aceita leituras MAIS NOVAS do que a última vista (uma leitura lenta e
      // antiga não pode passar por cima de uma mais recente).
      if (res.atualizado_em && ultimaDataVista !== null && Date.parse(res.atualizado_em) <= ultimaDataVista) return;
      ultimaDataVista = res.atualizado_em ? Date.parse(res.atualizado_em) : ultimaDataVista;
      aoAlterar(res.valor, res.atualizado_em);
    } catch { /* sem rede: o próximo aviso tenta outra vez */ }
  };
  const canal = supabase
    .channel(`estado_app_${chave}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "estado_app", filter: `chave=eq.${chave}` },
      (payload) => {
        const novoRegisto = payload.new;
        if (!novoRegisto) return;
        if ("valor" in novoRegisto) {
          // Formato antigo (com a lista inteira): continua a funcionar.
          aoAlterar(novoRegisto.valor, novoRegisto.atualizado_em);
          return;
        }
        // Eco da nossa própria gravação: já sabemos o que lá está.
        if (novoRegisto.atualizado_em && ultimaGravacaoPropria[chave] === novoRegisto.atualizado_em) return;
        if (temporizador) return; // já há uma busca marcada: junta-se
        temporizador = setTimeout(buscar, atrasoDeBusca(chave));
      }
    )
    .subscribe();
  const aoVoltar = () => {
    if (!document.hidden && !repouso.ativo && pendenteOculto && !desligado) { pendenteOculto = false; buscar(); }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", aoVoltar);
    window.addEventListener("catumbela:reabriu", aoVoltar);
  }
  canal.__parar = () => {
    desligado = true;
    if (temporizador) clearTimeout(temporizador);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", aoVoltar);
      window.removeEventListener("catumbela:reabriu", aoVoltar);
    }
  };
  return canal;
}

// Atletas e acessos que existiam numa cópia de segurança do Supabase (4x por
// dia) mas já não existem. Serve o ecrã "Recuperar dados" sem depender da auditoria.
export async function lerRecuperaveisDasCopias() {
  const [a, m] = await Promise.all([supabase.rpc("acessos_em_falta"), supabase.rpc("membros_em_falta")]);
  return {
    acessos: !a.error && Array.isArray(a.data) ? a.data : [],
    membros: !m.error && Array.isArray(m.data) ? m.data : [],
  };
}

export function desligarCanal(canal) {
  if (canal && canal.__parar) canal.__parar();
  if (canal) supabase.removeChannel(canal);
}

// Adiciona um item a uma coleção de forma ATÓMICA (segura mesmo que várias
// pessoas diferentes façam isto ao mesmo tempo, ex.: vários atletas a
// submeter pagamento ou a fazer check-in quase ao mesmo segundo). Usa uma
// função do próprio Postgres (ver supabase-estado-app.sql) em vez de
// ler-mudar-gravar a lista inteira no browser.
export async function adicionarItemAtomico(chave, item) {
  const { error } = await supabase.rpc("adicionar_item_colecao", { p_chave: chave, p_item: item });
  if (error) throw error;
}

// Altera (ou remove) UM item de uma coleção, de forma atómica no Postgres —
// sem reenviar a lista inteira. Evita que, com muito movimento (ex.: dar saída a
// muita gente enquanto outros entram), uma gravação apague a outra.
export async function atualizarItemAtomico(chave, id, patch) {
  const { error } = await supabase.rpc("atualizar_item_colecao", { p_chave: chave, p_id: String(id), p_patch: patch });
  if (error) throw error;
}

// Substitui UM item inteiro (por id) — usado para alterar registos que já
// estão no arquivo (ver useComArquivo em App.jsx). Se a função ainda não
// existir no Supabase, usa a alteração normal por cima do item.
export async function substituirItemAtomico(chave, id, item) {
  const { error } = await supabase.rpc("substituir_item_colecao", { p_chave: chave, p_id: String(id), p_item: item });
  if (error) {
    const texto = `${error.code || ""} ${error.message || ""}`;
    if (/PGRST202|42883|does not exist|Could not find/i.test(texto)) return atualizarItemAtomico(chave, id, item);
    throw error;
  }
}

export async function removerItemAtomico(chave, id) {
  const { error } = await supabase.rpc("remover_item_colecao", { p_chave: chave, p_id: String(id) });
  if (error) throw error;
}

// Reserva de atividade com verificação de vagas dentro do próprio Postgres
// — mais forte do que só somar o item, porque garante que o limite de
// capacidade nunca é ultrapassado mesmo com vários atletas a reservar ao
// mesmo tempo.
export async function reservarAtividadeAtomico(chave, atividadeId, capacidade, item) {
  const { data, error } = await supabase.rpc("reservar_atividade_atomico", {
    p_chave: chave,
    p_atividade_id: atividadeId,
    p_capacidade: capacidade,
    p_item: item,
  });
  if (error) throw error;
  return data; // { ok: true } ou { ok: false, motivo: "..." }
}

// Gera o número de uma fatura/recibo/proforma E grava o documento, tudo
// numa única operação atómica dentro do Postgres — elimina por completo a
// janela em que dois dispositivos podiam calcular o MESMO próximo número
// ao mesmo tempo. Ver "gerar_documento_atomico" em supabase-estado-app.sql.
export async function gerarDocumentoAtomico(chave, prefixo, ano, documentoSemNumero) {
  const { data, error } = await supabase.rpc("gerar_documento_atomico", {
    p_chave: chave,
    p_prefixo: prefixo,
    p_ano: String(ano),
    p_documento_sem_numero: documentoSemNumero,
  });
  if (error) throw error;
  return data; // documento completo, já com "numero" e "id"
}
