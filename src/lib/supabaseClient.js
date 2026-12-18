import { createClient } from "@supabase/supabase-js";

// ATUAL: projeto nexus-fitness (migrado a 18/12/2026 para uma conta nova, porque o plano grátis anterior ficou bloqueado). Antes: migrado em 10/11/2026 para uma organização nova, por causa
// do limite de largura de banda do plano grátis). A chave "anon" é pública por
// desenho; fica aqui para não depender das variáveis do Vercel (que ainda
// apontam para o projecto antigo). O projecto antigo é yhbqopxqudjinsvcjhpx.
const supabaseUrl = "https://azvkeripmupsdpmkufnt.supabase.co";
const supabaseAnonKey =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF6dmtlcmlwbXVwc2RwbWt1Zm50Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc2MDM2NDEsImV4cCI6MjExMzE3OTY0MX0.W5FAm-ijzmzz5PwoCAzN0gQhgW7Rdqbv4OXmkL_Oke4";

let supabaseClient;

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    "Supabase não está configurado (falta o ficheiro .env com VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY). " +
    "O site continua a funcionar normalmente, só guarda os dados neste dispositivo."
  );
  // Cliente "vazio" — qualquer chamada rejeita com um erro claro, em vez de
  // rebentar logo ao arrancar a aplicação (o que deixava a página em branco).
  const erroConfiguracao = () => Promise.reject(new Error("Supabase não configurado — falta o ficheiro .env"));
  supabaseClient = {
    from() {
      return {
        select: () => ({ eq: () => ({ maybeSingle: erroConfiguracao }) }),
        upsert: erroConfiguracao,
      };
    },
    // Sem isto, a sincronização em tempo real (novo) tentava chamar
    // supabase.channel(...) e a app rebentava logo ao arrancar quando o
    // .env não estava configurado.
    channel() {
      return {
        on() {
          return this;
        },
        subscribe() {
          return this;
        },
      };
    },
    removeChannel() {},
    // Idem para as funções atómicas (adicionar_item_colecao,
    // reservar_atividade_atomico) — sem isto, submeter um pagamento ou
    // reservar uma aula sem o .env configurado rebentava a app.
    rpc: erroConfiguracao,
  };
} else {
  supabaseClient = createClient(supabaseUrl, supabaseAnonKey);
}

export const supabase = supabaseClient;
