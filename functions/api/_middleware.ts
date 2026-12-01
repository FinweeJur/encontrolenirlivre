/**
 * CORS das funções em `/api` (Pages Functions).
 *
 * Por que existe: o formulário de ressarcimento é publicado nos dois sites
 * (encontro e seminário) e envia para o projeto do encontro, que é o único com
 * a autorização do Google. Quando a página está em outro host — o site do
 * seminário ou o domínio próprio `encontrolenirlivre.renap.org.br` — o
 * navegador exige o cabeçalho `Access-Control-Allow-Origin` em TODA resposta,
 * inclusive nas de erro. Antes, só o preflight respondia CORS: o navegador
 * bloqueava o POST e a pessoa via "Não foi possível enviar agora".
 *
 * A lista aceita apenas os hosts do projeto. Origem desconhecida recebe o
 * domínio canônico, e não um `*` — o formulário carrega dados pessoais.
 */
type Contexto = {
  request: Request;
  next: () => Promise<Response>;
};

/** Hosts que podem chamar a API. Previews do Pages entram pelo curinga. */
const ORIGENS_PERMITIDAS = [
  /^https:\/\/([a-z0-9-]+\.)?encontrolenirlivre\.pages\.dev$/,
  /^https:\/\/([a-z0-9-]+\.)?seminariovenasabiertas\.pages\.dev$/,
  /^https:\/\/(www\.)?encontrolenirlivre\.renap\.org\.br$/,
  /^https:\/\/(www\.)?seminariovenasabiertas\.renap\.org\.br$/,
  /^http:\/\/localhost:(5173|4173|8788)$/,
  /^http:\/\/127\.0\.0\.1:(5173|4173|8788)$/,
];

const CANONICO = "https://encontrolenirlivre.pages.dev";

function cabecalhos(origem: string | null): Record<string, string> {
  const permitida =
    origem && ORIGENS_PERMITIDAS.some((padrao) => padrao.test(origem))
      ? origem
      : CANONICO;
  return {
    "access-control-allow-origin": permitida,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

export const onRequest = async ({ request, next }: Contexto): Promise<Response> => {
  const extras = cabecalhos(request.headers.get("origin"));

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: extras });
  }

  const resposta = await next();
  const saida = new Response(resposta.body, resposta);
  for (const [nome, valor] of Object.entries(extras)) {
    saida.headers.set(nome, valor);
  }
  return saida;
};
