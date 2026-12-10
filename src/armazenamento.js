// ARMAZENAMENTO LOCAL COMPRIMIDO
//
// Antes: todo o estado da app (recibos, entradas, auditoria... ~8 MB) era um único
// texto no localStorage, lido e reescrito INTEIRO a cada alteração de cada lista.
// Isso (1) tornava tudo lento e (2) estourava o limite de ~5 MB do navegador —
// e com o espaço cheio nem o "estar ligado" (login) se conseguia guardar.
//
// Agora: o estado vive em memória (leitura instantânea), e é gravado no
// localStorage comprimido (gzip + base64) de forma agrupada, sem bloquear o ecrã.
// O "estar ligado" e outras coisas de sessão vão para uma chave pequena à parte,
// gravada na hora.

const PREFIXO = "gz1:";

let chavePrincipal = "catumbela-gym:v1";
let chaveBase = null;
let chaveSessao = "catumbela-gym:v1:sessao";
let cache = {};
let temporizador = null;
let aGravar = false;
let sujo = false;

const suportaGzip = () =>
  typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined" && typeof Blob !== "undefined";

async function paraBase64(blob) {
  return new Promise((resolve, reject) => {
    const leitor = new FileReader();
    leitor.onload = () => {
      const r = String(leitor.result || "");
      resolve(r.slice(r.indexOf(",") + 1));
    };
    leitor.onerror = () => reject(leitor.error);
    leitor.readAsDataURL(blob);
  });
}

async function comprimir(texto) {
  const fluxo = new Blob([texto]).stream().pipeThrough(new CompressionStream("gzip"));
  return paraBase64(await new Response(fluxo).blob());
}

async function descomprimir(b64) {
  const resp = await fetch("data:application/octet-stream;base64," + b64);
  const fluxo = resp.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(fluxo).text();
}

function lerSessaoLocal() {
  try {
    const bruto = window.localStorage.getItem(chaveSessao);
    return bruto ? JSON.parse(bruto) : {};
  } catch {
    return {};
  }
}

function avisarErro(e) {
  console.warn("Não foi possível guardar os dados localmente:", e);
  try { window.dispatchEvent(new CustomEvent("catumbela:erro-armazenamento", { detail: e })); } catch { /* ignora */ }
}

// Chamar UMA vez antes de desenhar a app. Lê (e, se preciso, descomprime) o estado.
export async function iniciarArmazenamento(chave, chaveDaBase) {
  chavePrincipal = chave;
  chaveBase = chaveDaBase || null;
  chaveSessao = chave + ":sessao";
  let estado = {};
  try {
    const bruto = window.localStorage.getItem(chavePrincipal);
    if (bruto) {
      if (bruto.startsWith(PREFIXO)) {
        estado = JSON.parse(await descomprimir(bruto.slice(PREFIXO.length)));
      } else {
        estado = JSON.parse(bruto); // formato antigo (texto simples)
      }
    }
  } catch (e) {
    console.warn("Cópia local ilegível — a começar do zero (o Supabase repõe os dados):", e);
    estado = {};
  }
  cache = estado && typeof estado === "object" ? estado : {};
  // O que está na chave de sessão é sempre o mais recente.
  Object.assign(cache, lerSessaoLocal());
  // Migra já o formato antigo para o comprimido, libertando espaço.
  if (suportaGzip()) gravarAgora().catch(() => {});
  const aoSair = () => { if (sujo && !aGravar) gravarAgora().catch(() => {}); };
  window.addEventListener("pagehide", aoSair);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") aoSair(); });
}

// Estado atual (em memória). NÃO alterar diretamente: usar definirChave.
export function lerEstado() {
  return cache;
}

export function definirChave(chave, valor, { sessao = false } = {}) {
  cache[chave] = valor;
  if (sessao) {
    try {
      const s = lerSessaoLocal();
      s[chave] = valor;
      window.localStorage.setItem(chaveSessao, JSON.stringify(s));
    } catch (e) { avisarErro(e); }
    return; // a sessão não precisa de ir para a cópia grande
  }
  agendar();
}

export function apagarChave(chave) {
  delete cache[chave];
  agendar();
}

export function exportarEstado() {
  return JSON.stringify(cache);
}

// Substitui tudo (restaurar cópia / reiniciar) e grava já, à espera do fim.
export async function substituirEstado(novo, sessaoChaves = []) {
  cache = novo && typeof novo === "object" ? novo : {};
  try {
    const s = {};
    sessaoChaves.forEach((k) => { if (k in cache) s[k] = cache[k]; });
    window.localStorage.setItem(chaveSessao, JSON.stringify(s));
  } catch { /* ignora */ }
  await gravarAgora();
}

function agendar() {
  sujo = true;
  if (temporizador) return;
  temporizador = setTimeout(() => {
    temporizador = null;
    gravarAgora().catch(() => {});
  }, 400);
}

export async function gravarAgora() {
  if (aGravar) { sujo = true; return; }
  aGravar = true;
  try {
    do {
      sujo = false;
      const texto = JSON.stringify(cache);
      let valor = texto;
      if (suportaGzip()) {
        try { valor = PREFIXO + (await comprimir(texto)); } catch { valor = texto; }
      }
      try {
        window.localStorage.setItem(chavePrincipal, valor);
      } catch (e1) {
        try {
          if (chaveBase) window.localStorage.removeItem(chaveBase);
          window.localStorage.setItem(chavePrincipal, valor);
        } catch (e2) {
          avisarErro(e2);
        }
      }
    } while (sujo);
  } finally {
    aGravar = false;
  }
}
