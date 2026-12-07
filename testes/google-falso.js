// Google Drive falso, só para testar o servidor da Fila DTF no computador (porta 8791).
// Imita o pedaço da API que a Fila usa: token, criar pasta, envio retomável, buscar, baixar e lixeira.
// O .dev.vars aponta GOOGLE_TESTE=http://127.0.0.1:8791 para o servidor local usar este no lugar do Google.
'use strict';
const http = require('http');
const PORTA = 8791, BASE = 'http://127.0.0.1:' + PORTA;
const arquivos = new Map(); // id -> { meta, bytes }
const sessoes = new Map();
let seq = 0;

function lerCorpo(req) {
  return new Promise((ok) => { const p = []; req.on('data', (c) => p.push(c)); req.on('end', () => ok(Buffer.concat(p))); });
}
const enviar = (res, status, obj, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify(obj)); };

// entende só as consultas que a Fila faz
function bate(meta, q) {
  if (/trashed=false/.test(q) && meta.trashed) return false;
  for (const [, k, v] of q.matchAll(/appProperties has \{ key='(\w+)' and value='([^']*)' \}/g)) if ((meta.appProperties || {})[k] !== v) return false;
  const antes = q.match(/createdTime < '([^']+)'/);
  if (antes && !(meta.createdTime < antes[1])) return false;
  if (/mimeType='application\/vnd.google-apps.folder'/.test(q) && meta.mimeType !== 'application/vnd.google-apps.folder') return false;
  return true;
}

// CORS como o do Google: o navegador do cliente manda as partes direto para a sessão de envio
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT, POST, OPTIONS',
  'access-control-allow-headers': 'content-range, content-type', 'access-control-expose-headers': 'range' };
let falharEm = 0, tipoFalha = ''; // GET /_falhar?n=2[&tipo=503] derruba (ou responde 503) na 2ª parte (teste de retomar)

http.createServer(async (req, res) => {
  const u = new URL(req.url, BASE);
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (u.pathname === '/_falhar') { falharEm = Number(u.searchParams.get('n')) || 0; tipoFalha = u.searchParams.get('tipo') || ''; return enviar(res, 200, { falharEm, tipoFalha }); }
  const corpo = await lerCorpo(req);
  const autorizado = req.headers.authorization === 'Bearer token-falso';
  if (u.pathname === '/token') return enviar(res, 200, { access_token: 'token-falso', expires_in: 3600 });
  const idEnvio = u.pathname === '/upload/drive/v3/files' && u.searchParams.get('upload_id');
  if (idEnvio && req.method === 'PUT') return parte(req, res, idEnvio, corpo);
  if (!autorizado && !u.pathname.startsWith('/sessao/')) return enviar(res, 401, { erro: 'sem token' });

  if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
    const q = u.searchParams.get('q') || '';
    let lista = [...arquivos.values()].map((a) => a.meta).filter((m) => bate(m, q));
    lista.sort((a, b) => b.createdTime.localeCompare(a.createdTime));
    return enviar(res, 200, { files: lista.map((m) => ({ ...m, size: String(m.size || 0) })) });
  }
  if (u.pathname === '/drive/v3/files' && req.method === 'POST') {
    const meta = { ...JSON.parse(corpo), id: 'f' + ++seq, createdTime: new Date().toISOString() };
    arquivos.set(meta.id, { meta, bytes: Buffer.alloc(0) });
    return enviar(res, 200, { id: meta.id });
  }
  if (u.pathname === '/upload/drive/v3/files' && u.searchParams.get('uploadType') === 'resumable') {
    const s = 's' + ++seq;
    sessoes.set(s, { meta: JSON.parse(corpo), tamanho: Number(req.headers['x-upload-content-length']), partes: [], recebido: 0, origem: req.headers.origin || '' });
    res.writeHead(200, { location: BASE + '/upload/drive/v3/files?uploadType=resumable&upload_id=' + s }); return res.end();
  }
  const sessao = u.pathname.match(/^\/sessao\/(\w+)$/);
  if (sessao && req.method === 'PUT') {
    const s = sessoes.get(sessao[1]);
    if (!s) return enviar(res, 404, {});
    if (corpo.length !== s.tamanho) return enviar(res, 400, { erro: 'tamanho ' + corpo.length + ' != ' + s.tamanho });
    const meta = { ...s.meta, id: 'f' + ++seq, size: corpo.length, createdTime: new Date().toISOString() };
    arquivos.set(meta.id, { meta, bytes: corpo });
    console.log(`[google falso] gravado ${meta.name} (${corpo.length} bytes)`);
    return enviar(res, 200, { id: meta.id });
  }
  const um = u.pathname.match(/^\/drive\/v3\/files\/(\w+)$/);
  if (um) {
    const a = arquivos.get(um[1]);
    if (!a) return enviar(res, 404, {});
    if (req.method === 'PATCH') { Object.assign(a.meta, JSON.parse(corpo)); return enviar(res, 200, { id: a.meta.id }); }
    if (u.searchParams.get('alt') === 'media') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': a.bytes.length }); return res.end(a.bytes); }
    return enviar(res, 200, a.meta);
  }
  enviar(res, 404, { erro: 'rota desconhecida ' + req.method + ' ' + u.pathname });
}).listen(PORTA, '127.0.0.1', () => console.log('[google falso] ' + BASE));

// Uma parte do envio em partes: "bytes a-b/total" grava; "bytes */total" só diz quanto já chegou
function parte(req, res, id, corpo) {
  const s = sessoes.get(id);
  if (!s) return enviar(res, 404, { erro: 'sessão desconhecida' }, CORS);
  const faixa = String(req.headers['content-range'] || '');
  const andamento = () => { res.writeHead(308, { ...CORS, ...(s.recebido ? { range: 'bytes=0-' + (s.recebido - 1) } : {}) }); res.end(); };
  if (/^bytes \*\/\d+$/.test(faixa)) return s.fim ? enviar(res, 200, { id: s.fim }, CORS) : andamento();
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(faixa);
  if (!m || Number(m[3]) !== s.tamanho || Number(m[2]) - Number(m[1]) + 1 !== corpo.length) return enviar(res, 400, { erro: 'faixa inválida ' + faixa }, CORS);
  if (falharEm && --falharEm === 0) {
    if (tipoFalha === '503') { console.log('[google falso] respondendo 503 de propósito'); return enviar(res, 503, { erro: 'teste' }, CORS); }
    console.log('[google falso] derrubando a conexão de propósito'); return req.socket.destroy();
  }
  const a = Number(m[1]);
  if (a > s.recebido) return enviar(res, 400, { erro: 'buraco: esperava ' + s.recebido + ', veio ' + a }, CORS);
  // pedaço repetido (retomada): aproveita só o que ainda não tinha chegado
  const novo = corpo.subarray(s.recebido - a);
  if (novo.length) { s.partes.push(Buffer.from(novo)); s.recebido += novo.length; }
  if (s.recebido < s.tamanho) return andamento();
  const bytes = Buffer.concat(s.partes);
  const meta = { ...s.meta, id: 'f' + ++seq, size: bytes.length, createdTime: new Date().toISOString() };
  arquivos.set(meta.id, { meta, bytes });
  s.fim = meta.id; s.partes = [];
  console.log(`[google falso] gravado em partes ${meta.name} (${bytes.length} bytes, sha256 ${require('crypto').createHash('sha256').update(bytes).digest('hex').slice(0, 16)}, origem ${s.origem || '-'})`);
  return enviar(res, 200, { id: meta.id }, CORS);
}
