// Pedidos no Google Drive da Zavari: pasta "Pedidos Fila DTF" (criada sozinha na primeira vez).
// Único arquivo do servidor que fala com fora, e só com a API do Google (googleapis.com).
// A autorização é "drive.file": o site só enxerga os arquivos e a pasta que ele mesmo criou, nada
// mais do Drive. Segredos (no projeto da Cloudflare, nunca no código):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET — o "app" criado no Google Cloud
//   GOOGLE_REFRESH_TOKEN                   — a autorização dada uma vez pela conta Google do Drive

import { dataArquivo } from './_comum.js';

const API = (env) => env.GOOGLE_TESTE || 'https://www.googleapis.com';
const TOKEN = (env) => (env.GOOGLE_TESTE ? env.GOOGLE_TESTE + '/token' : 'https://oauth2.googleapis.com/token');
const PASTA = 'Pedidos Fila DTF';
const DIAS = 30; // pedidos mais velhos vão para a lixeira do Drive (de lá ainda dá para recuperar)

export const driveConfigurado = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);

let acesso = { token: '', ate: 0 };
let pastaId = '';

class ErroDrive extends Error {}

async function token(env) {
  if (acesso.token && Date.now() < acesso.ate) return acesso.token;
  const r = await fetch(TOKEN(env), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token',
    }),
  });
  if (!r.ok) throw new ErroDrive('AUTORIZACAO_GOOGLE ' + r.status);
  const j = await r.json();
  acesso = { token: j.access_token, ate: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000 };
  return acesso.token;
}

async function api(env, caminho, opcoes = {}) {
  const r = await fetch(API(env) + caminho, {
    ...opcoes,
    headers: { authorization: 'Bearer ' + (await token(env)), ...(opcoes.headers || {}) },
  });
  if (!r.ok) throw new ErroDrive('DRIVE ' + r.status + ' ' + caminho.split('?')[0]);
  return r;
}

const consulta = (q, campos, extra = '') =>
  `/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(campos)}&spaces=drive${extra}`;

async function pasta(env) {
  if (pastaId) return pastaId;
  const q = "mimeType='application/vnd.google-apps.folder' and appProperties has { key='fila' and value='pasta' } and trashed=false";
  const achou = await (await api(env, consulta(q, 'files(id)'))).json();
  if (achou.files && achou.files.length) return (pastaId = achou.files[0].id);
  const nova = await (await api(env, '/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: PASTA, mimeType: 'application/vnd.google-apps.folder', appProperties: { fila: 'pasta' } }),
  })).json();
  return (pastaId = nova.id);
}

// O Drive aceita até 124 bytes por par chave+valor nas propriedades do arquivo
function cortar(chave, valor) {
  let v = String(valor || '');
  const enc = new TextEncoder();
  while (enc.encode(chave + v).length > 120) v = v.slice(0, -1);
  return v;
}

// Abre o envio retomável do PNG no Drive e devolve o endereço da sessão. Esse endereço só serve para
// gravar este arquivo (não lê nada do Drive). Com `origem`, o Google aceita que o próprio navegador do
// cliente mande as partes direto (CORS), sem passar pela Cloudflare (que recusa envios acima de 100 MB).
export async function abrirEnvio(env, { codigo, pedido, tamanho, origem }) {
  const props = { fila: 'pedido', codigo };
  for (const [k, v] of Object.entries(pedido)) props[k] = cortar(k, v);
  const nome = `${dataArquivo(pedido.criado)} · ${codigo} · ${pedido.nome} · ${pedido.metros} m.png`.replace(/[\\/]/g, '-');
  const descricao = `Cliente: ${pedido.nome}\nTelefone: ${pedido.telefone}\nRetirada: ${pedido.retirada}\nFilme: 57 cm × ${pedido.metros} m · ${pedido.artes} artes`;
  const cab = { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'image/png', 'x-upload-content-length': String(tamanho) };
  if (origem) cab.origin = origem;
  const sessao = await api(env, '/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'POST', headers: cab,
    body: JSON.stringify({ name: nome, parents: [await pasta(env)], mimeType: 'image/png', description: descricao, appProperties: props }),
  });
  const destino = sessao.headers.get('location');
  if (!destino || !destino.startsWith(API(env) + '/upload/drive/')) throw new ErroDrive('DRIVE_SESSAO');
  return destino;
}

// Endereço de sessão de envio válido (só o do próprio Google Drive, nunca outro endereço)
export const envioValido = (env, url) => typeof url === 'string' && url.startsWith(API(env) + '/upload/drive/v3/files?') && /[?&]upload_id=/.test(url) && url.length < 2000;

// Quanto da sessão já chegou ao Google: { fim: true } ou { recebido: bytes }
export async function estadoDoEnvio(env, destino, tamanho) {
  const r = await fetch(destino, { method: 'PUT', headers: { 'content-range': `bytes */${tamanho}` } });
  if (r.status === 200 || r.status === 201) return { fim: true };
  if (r.status === 308) {
    const m = /bytes=0-(\d+)/.exec(r.headers.get('range') || '');
    return { recebido: m ? Number(m[1]) + 1 : 0 };
  }
  throw new ErroDrive('DRIVE_ESTADO ' + r.status);
}

// Grava o PNG direto da requisição do cliente para o Drive (envio inteiro, de até 95 MB; página antiga)
export async function gravarPedido(env, { codigo, pedido, corpo, tamanho }) {
  const destino = await abrirEnvio(env, { codigo, pedido, tamanho });
  // tamanho fixo: o Google exige saber o tamanho do arquivo enviado
  const { readable, writable } = new FixedLengthStream(tamanho);
  corpo.pipeTo(writable).catch(() => {});
  const r = await fetch(destino, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: readable });
  if (!r.ok) throw new ErroDrive('DRIVE_ENVIO ' + r.status);
  return (await r.json()).id;
}

const CAMPOS = 'files(id,name,size,createdTime,appProperties)';

export async function acharPedido(env, codigo) {
  const q = `appProperties has { key='codigo' and value='${codigo}' } and trashed=false`;
  const j = await (await api(env, consulta(q, CAMPOS))).json();
  return (j.files && j.files[0]) || null;
}

export async function baixarPedido(env, id) {
  return api(env, `/drive/v3/files/${encodeURIComponent(id)}?alt=media`);
}

export async function listarPedidos(env) {
  const q = "appProperties has { key='fila' and value='pedido' } and trashed=false";
  const j = await (await api(env, consulta(q, CAMPOS, '&orderBy=createdTime%20desc&pageSize=100'))).json();
  return (j.files || []).map((f) => ({ ...(f.appProperties || {}), tamanho: Number(f.size || 0), criado: (f.appProperties || {}).criado || f.createdTime }));
}

// Pedidos com mais de 30 dias vão para a lixeira do Drive (o Google esvazia a lixeira depois de 30 dias)
export async function arquivarAntigos(env) {
  const limite = new Date(Date.now() - DIAS * 86400e3).toISOString();
  const q = `appProperties has { key='fila' and value='pedido' } and trashed=false and createdTime < '${limite}'`;
  const j = await (await api(env, consulta(q, 'files(id)', '&pageSize=50'))).json();
  for (const f of j.files || []) {
    await api(env, `/drive/v3/files/${encodeURIComponent(f.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }),
    });
  }
}
