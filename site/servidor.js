// Única parte da página que conversa com um servidor: as rotas da própria Fila DTF (mesma origem).
// Nada de outros sistemas. A checagem de isolamento só deixa chamada de rede neste arquivo.
(function (raiz) {
  'use strict';
  const ROTAS = { admin: '/api/admin', pedido: '/api/pedido', pedidos: '/api/pedidos', inicio: '/api/pedido/inicio', estado: '/api/pedido/estado' };
  // O PNG vai em partes direto para o Google Drive da Zavari (a Cloudflare recusa envios acima de 100 MB).
  // Único endereço de fora com que a página conversa: a sessão de envio que o nosso servidor abriu.
  const GOOGLE_ENVIO = 'https://www.googleapis.com/upload/drive/';
  // no computador de teste, o Google falso responde em 127.0.0.1
  const LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const GOOGLE_FALSO = 'http://127.0.0.1:8791/upload/drive/';
  const MAX_BYTES = 500 * 1024 * 1024;
  const PARTE = 32 * 1024 * 1024;         // múltiplo de 256 KB, como o Google exige
  const TEMPO_PARTE_MS = 3 * 60 * 1000, TENTATIVAS = 3;

  async function pedir(rota, opcoes = {}) {
    try {
      const r = await fetch(ROTAS[rota], { credentials: 'same-origin', cache: 'no-store', ...opcoes });
      let corpo = {};
      try { corpo = await r.json(); } catch (_) { /* sem corpo */ }
      return { status: r.status, ...corpo };
    } catch (_) { return { status: 0, ok: false, erro: 'SEM_CONEXAO' }; }
  }

  // Uma parte do arquivo para a sessão do Google (XHR: o fetch não informa o progresso do envio).
  // Responde { fim } quando o arquivo terminou, { recebido } (se o Google contar) ou { falha }.
  function mandarParte(envio, parte, ini, total, aoProgresso) {
    return new Promise((ok) => {
      const x = new XMLHttpRequest();
      x.open('PUT', envio);
      x.timeout = TEMPO_PARTE_MS;
      x.setRequestHeader('content-range', `bytes ${ini}-${ini + parte.size - 1}/${total}`);
      x.upload.onprogress = (e) => { if (e.lengthComputable && aoProgresso) aoProgresso(e.loaded); };
      x.onload = () => {
        if (x.status === 200 || x.status === 201) return ok({ fim: true });
        if (x.status === 308) {
          const m = /bytes=0-(\d+)/.exec(x.getResponseHeader('range') || '');
          return ok({ recebido: m ? Number(m[1]) + 1 : ini + parte.size });
        }
        ok({ falha: x.status >= 400 && x.status < 500 && x.status !== 408 && x.status !== 429 ? 'SESSAO' : 'REDE' });
      };
      x.onerror = () => ok({ falha: 'REDE' });
      x.ontimeout = () => ok({ falha: 'REDE' });
      x.send(parte);
    });
  }

  // Envia o PNG em partes de 32 MB, retomando de onde parou se a conexão cair.
  // aoProgresso(enviados, total). Resposta: { ok, codigo } ou { ok: false, erro }.
  async function enviarArquivo(blob, dados, aoProgresso) {
    const total = blob.size;
    if (total > MAX_BYTES) return { ok: false, erro: 'GRANDE_DEMAIS' };
    const ini = await pedir('inicio', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...dados, tamanho: total }) });
    if (!ini.ok) return ini;
    const envio = ini.envio;
    if (typeof envio !== 'string' || !(envio.startsWith(GOOGLE_ENVIO) || (LOCAL && envio.startsWith(GOOGLE_FALSO)))) return { ok: false, erro: 'DRIVE' };
    let feito = 0, tentativas = 0;
    while (true) {
      const fim = Math.min(total, feito + PARTE);
      const r = await mandarParte(envio, blob.slice(feito, fim), feito, total, (n) => aoProgresso && aoProgresso(feito + n, total));
      if (r.fim) { if (aoProgresso) aoProgresso(total, total); return { ok: true, codigo: ini.codigo }; }
      if (r.recebido !== undefined) { feito = r.recebido; tentativas = 0; continue; }
      if (r.falha === 'SESSAO' || ++tentativas > TENTATIVAS) return { ok: false, erro: r.falha === 'SESSAO' ? 'DRIVE' : 'SEM_CONEXAO', codigo: ini.codigo };
      // antes de tentar de novo, pergunta quanto já chegou (e espera um pouco a conexão voltar)
      await new Promise((ok) => setTimeout(ok, 3000 * tentativas));
      const e = await pedir('estado', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envio, tamanho: total }) });
      if (e.ok && e.fim) return { ok: true, codigo: ini.codigo };
      if (e.ok && e.recebido !== undefined) feito = e.recebido;
      if (aoProgresso) aoProgresso(feito, total);
    }
  }

  raiz.Servidor = {
    souAdmin: async () => !!(await pedir('admin')).admin,
    entrar: (pin) => pedir('admin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin }) }),
    sair: () => pedir('admin', { method: 'DELETE' }),
    pedidos: () => pedir('pedidos'),
    enviarArquivo,
    linkDoPedido: (codigo) => location.origin + ROTAS.pedido + '/' + codigo,
  };
})(self);
