/**
 * POST /api/ressarcimento — pedido de reembolso de Uber e deslocamento.
 *
 * O formulário é aberto, sem login. Cada pedido:
 *  - valida os campos e a quantidade de comprovantes (ou 0 se a pessoa
 *    marcar que vai enviar depois na pasta aberta);
 *  - sobe cada comprovante para a pasta do Google Drive do encontro;
 *  - grava uma linha na aba `ressarcimentos` da planilha.
 *
 * O token do Google fica em segredo do Cloudflare (nunca no repositório).
 * O IP não é guardado: só um contador em memória por isolate.
 *
 * Pedidos aceitos até 1º de janeiro de 2027. O CORS fica em `_middleware.ts`,
 * que responde também nas respostas de erro — antes o navegador bloqueava o
 * envio quando a página estava no domínio próprio ou no site do seminário.
 */

interface Env {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  DRIVE_FOLDER_ID?: string;
  PLANILHA_ID?: string;
  PLANILHA_ABA?: string;
}

const UFS = new Set([
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS",
  "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC",
  "SP", "SE", "TO",
]);

const ENCONTROS: Record<string, string> = {
  RENAP: "30º Encontro Nacional da RENAP",
  IPDMS: "XI Seminário do IPDMS",
  RENAJU: "20º Encontro da RENAJU",
};

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const EXT_OK = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "pdf"]);

/**
 * Prazo dos pedidos: 1º de janeiro de 2027, até 23h59 no horário de Brasília.
 * Depois disso o formulário fecha e a resposta manda falar com a comissão.
 * O relógio vale o do servidor, não o do aparelho de quem preenche.
 */
const PRAZO_FIM = new Date("2027-01-01T23:59:59-03:00").getTime();
const PRAZO_TEXTO = "1º de janeiro de 2027";

const janelas = new Map<string, number[]>();
const JANELA_MS = 60_000;
const MAX_POR_MINUTO = 5;

function json(corpo: unknown, status = 200): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function abusando(ip: string): boolean {
  const agora = Date.now();
  const marcas = (janelas.get(ip) ?? []).filter((t) => agora - t < JANELA_MS);
  marcas.push(agora);
  janelas.set(ip, marcas);
  return marcas.length > MAX_POR_MINUTO;
}

function texto(valor: unknown, limite: number): string {
  return String(valor ?? "").replace(/\s+/g, " ").trim().slice(0, limite);
}

function numeroBr(valor: unknown): number {
  const bruto = String(valor ?? "").replace(/[^\d.,-]/g, "").trim();
  if (!bruto) return 0;
  const normalizado =
    bruto.includes(",") && bruto.lastIndexOf(",") > bruto.lastIndexOf(".")
      ? bruto.replace(/\./g, "").replace(",", ".")
      : bruto.replace(/,/g, "");
  const numero = Number(normalizado);
  return Number.isFinite(numero) ? numero : 0;
}

function slug(valor: string): string {
  return valor
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .toLowerCase();
}

function extensao(arquivo: File): string {
  const achado = /\.([a-zA-Z0-9]{1,5})$/.exec(arquivo.name ?? "");
  if (achado) return achado[1].toLowerCase();
  if (arquivo.type === "application/pdf") return "pdf";
  if (arquivo.type === "image/png") return "png";
  if (arquivo.type === "image/webp") return "webp";
  return "jpg";
}

async function tokenGoogle(env: Env): Promise<string> {
  if (
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.GOOGLE_REFRESH_TOKEN
  ) {
    throw new Error("Google não configurado no servidor.");
  }
  const corpo = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: env.GOOGLE_REFRESH_TOKEN,
    grant_type: "refresh_token",
  });
  const resposta = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: corpo,
  });
  if (!resposta.ok) {
    throw new Error(`Token Google ${resposta.status}`);
  }
  const dados = (await resposta.json()) as { access_token?: string };
  if (!dados.access_token) throw new Error("Token Google vazio.");
  return dados.access_token;
}

async function subirArquivo(
  token: string,
  pasta: string,
  arquivo: File,
  nome: string,
): Promise<{ id: string; webViewLink: string }> {
  const limite = "===============ressarcimento" + crypto.randomUUID().replace(/-/g, "");
  const metadados = JSON.stringify({ name: nome, parents: [pasta] });
  const codificador = new TextEncoder();
  const inicio = codificador.encode(
    `--${limite}\r\n` +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      metadados +
      `\r\n--${limite}\r\n` +
      `Content-Type: ${arquivo.type || "application/octet-stream"}\r\n\r\n`,
  );
  const bytes = new Uint8Array(await arquivo.arrayBuffer());
  const fim = codificador.encode(`\r\n--${limite}--\r\n`);
  const corpo = new Uint8Array(inicio.length + bytes.length + fim.length);
  corpo.set(inicio, 0);
  corpo.set(bytes, inicio.length);
  corpo.set(fim, inicio.length + bytes.length);

  const url =
    "https://www.googleapis.com/upload/drive/v3/files" +
    "?uploadType=multipart&fields=id,webViewLink";
  const resposta = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "multipart/related; boundary=" + limite,
    },
    body: corpo as unknown as BodyInit,
  });
  if (!resposta.ok) {
    const detalhe = (await resposta.text()).slice(0, 200);
    throw new Error(`Drive ${resposta.status}: ${detalhe}`);
  }
  return (await resposta.json()) as { id: string; webViewLink: string };
}

async function gravarLinha(
  token: string,
  env: Env,
  linha: (string | number)[],
): Promise<void> {
  const aba = env.PLANILHA_ABA || "ressarcimentos";
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${env.PLANILHA_ID}` +
    `/values/${aba}!A:L:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  const resposta = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ values: [linha] }),
  });
  if (!resposta.ok) {
    throw new Error(`Planilha ${resposta.status}`);
  }
}

export const onRequestPost = async (contexto: {
  request: Request;
  env: Env;
}): Promise<Response> => {
  const { request, env } = contexto;

  if (Date.now() > PRAZO_FIM) {
    return json(
      {
        erro:
          `O prazo para pedidos de ressarcimento terminou em ${PRAZO_TEXTO}. ` +
          "Escreva para renadvspopulares@gmail.com e envie os comprovantes na pasta aberta.",
      },
      410,
    );
  }

  const ip = request.headers.get("CF-Connecting-IP") || "sem-ip";
  if (abusando(ip)) {
    return json({ erro: "Muitos envios em pouco tempo. Tente em 1 minuto." }, 429);
  }

  let dados: FormData;
  try {
    dados = await request.formData();
  } catch {
    return json({ erro: "Envio inválido." }, 400);
  }

  if (texto(dados.get("website"), 50)) {
    return json({ ok: true, protocolo: "ignorado" });
  }

  const nome = texto(dados.get("nome"), 120);
  const estado = texto(dados.get("estado"), 2).toUpperCase();
  const organizacao = texto(dados.get("organizacao"), 120);
  const pix = texto(dados.get("pix"), 140);
  const observacoes = texto(dados.get("observacoes"), 1000);
  const enviarDepois = texto(dados.get("enviar_depois"), 3) === "sim";
  const aceite = texto(dados.get("aceite"), 3) === "sim";
  const valor = numeroBr(dados.get("valor"));
  const encontros = dados
    .getAll("encontros")
    .map((item) => texto(item, 10))
    .filter((item) => ENCONTROS[item]);

  if (nome.length < 3) return json({ erro: "Informe o nome completo." }, 400);
  if (!UFS.has(estado)) return json({ erro: "Escolha o estado." }, 400);
  if (organizacao.length < 2) {
    return json({ erro: "Informe a organização." }, 400);
  }
  if (!encontros.length) {
    return json({ erro: "Marque o encontro que você participa." }, 400);
  }
  if (pix.length < 3) return json({ erro: "Informe a chave PIX." }, 400);
  if (valor <= 0) return json({ erro: "Informe o valor solicitado." }, 400);
  if (!aceite) {
    return json({ erro: "É preciso aceitar o aviso sobre a análise." }, 400);
  }

  const arquivos = dados
    .getAll("comprovantes")
    .filter((item): item is File => item instanceof File && item.size > 0);

  let total = 0;
  for (const arquivo of arquivos) {
    if (arquivo.size > MAX_BYTES) {
      return json({ erro: `Cada arquivo pode ter até 8 MB (${arquivo.name}).` }, 400);
    }
    const tipo = arquivo.type || "";
    // Alguns celulares mandam application/octet-stream; a extensão resolve.
    const permitido =
      (tipo.startsWith("image/") && tipo !== "image/svg+xml") ||
      tipo === "application/pdf" ||
      EXT_OK.has(extensao(arquivo));
    if (!permitido) {
      return json({ erro: `Formato não aceito: ${arquivo.name}.` }, 400);
    }
    total += arquivo.size;
  }
  if (total > MAX_TOTAL) {
    return json({ erro: "O total dos comprovantes passa de 20 MB." }, 400);
  }

  if (!env.DRIVE_FOLDER_ID || !env.PLANILHA_ID) {
    return json(
      { erro: "Servidor sem pasta ou planilha configurada. Use a pasta aberta." },
      503,
    );
  }

  const agora = new Date();
  const isoBr = new Date(agora.getTime() - 3 * 3600 * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  const protocolo =
    "R-" +
    isoBr.slice(0, 10).replace(/-/g, "") +
    "-" +
    crypto.randomUUID().slice(0, 4).toUpperCase();

  try {
    const token = await tokenGoogle(env);
    const links: string[] = [];
    let anexosFalharam = false;

    for (let i = 0; i < arquivos.length; i += 1) {
      const arquivo = arquivos[i];
      const nomeArquivo =
        `${protocolo}-${slug(nome) || "participante"}-${i + 1}.${extensao(arquivo)}`;
      try {
        const enviado = await subirArquivo(token, env.DRIVE_FOLDER_ID, arquivo, nomeArquivo);
        links.push(enviado.webViewLink || "");
      } catch (falha) {
        // Cota cheia (ou qualquer falha no anexo) não pode derrubar o pedido:
        // a linha na planilha é o que a comissão lê. Segue sem os arquivos e
        // avisa a pessoa para mandar pela pasta aberta.
        console.log("ANEXO_FALHOU: " + String(falha));
        anexosFalharam = true;
        break;
      }
    }

    const notaAnexos = anexosFalharam
      ? "AVISO: comprovantes não enviados pelo formulário; pedir na pasta aberta."
      : "";

    try {
      await gravarLinha(token, env, [
        isoBr,
        protocolo,
        nome,
        estado,
        organizacao,
        encontros.map((item) => ENCONTROS[item]).join(" / "),
        pix,
        valor.toFixed(2).replace(".", ","),
        String(links.length),
        links.join("\n") ||
          (anexosFalharam ? "comprovantes não subiram — enviar pela pasta aberta" : ""),
        enviarDepois ? "sim" : "nao",
        [observacoes, notaAnexos].filter(Boolean).join(" "),
      ]);
    } catch (erro) {
      // Sem a linha na planilha o pedido não existe para a comissão. Melhor
      // dizer a verdade, com o protocolo e um caminho que funcione, do que
      // devolver "recebido" para algo que ninguém vai ler.
      console.log("PLANILHA_FALHOU: " + String(erro));
      return json(
        {
          erro:
            `O pedido não foi registrado (protocolo ${protocolo}). ` +
            "Envie os dados e os comprovantes para renadvspopulares@gmail.com " +
            "ou pela pasta aberta, e avise no grupo.",
        },
        502,
      );
    }

    if (anexosFalharam) {
      return json({
        ok: true,
        protocolo,
        arquivos: links.length,
        aviso:
          "Pedido registrado. Os comprovantes não subiram: envie pela pasta " +
          "aberta ou para renadvspopulares@gmail.com, citando o protocolo.",
      });
    }

    return json({ ok: true, protocolo, arquivos: links.length });
  } catch (erro) {
    const detalhe = String(erro);
    console.log("RESSARCIMENTO_FALHOU: " + detalhe);

    // Autorização do Google vencida é o caso mais comum: o formulário fica
    // mudo e a pessoa não sabe o que fazer. Melhor dizer o que aconteceu e
    // mandar para a pasta, que é o caminho que funciona.
    const credencial =
      detalhe.includes("Token Google") || detalhe.includes("Google não configurado");
    // Conta acima da cota: o Google recusa qualquer escrita (comprovante ou
    // linha na planilha) com 403. A mensagem precisa dizer isso, senão a
    // pessoa tenta de novo e o erro se repete sem explicação.
    const semEspaco =
      detalhe.includes("storageQuotaExceeded") ||
      detalhe.includes("quota has been exceeded");

    return json(
      {
        erro: credencial
          ? "O registro automático está fora do ar: a autorização do Google venceu. " +
            "Envie os comprovantes pela pasta aberta e avise a comissão no grupo."
          : semEspaco
            ? "O armazenamento do Google está cheio e o envio não foi gravado. " +
              "Mande os comprovantes para renadvspopulares@gmail.com ou pela pasta aberta."
            : "Não foi possível enviar agora. Tente de novo ou use a pasta aberta.",
      },
      502,
    );
  }
};
