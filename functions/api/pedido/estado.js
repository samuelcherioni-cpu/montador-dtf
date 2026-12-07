// POST /api/pedido/estado — quanto de um envio em partes já chegou ao Google Drive.
// Corpo (JSON): { envio, tamanho }. Usado pelo navegador para retomar de onde parou depois de uma falha
// (o navegador nem sempre consegue ler essa informação direto do Google).
import { json } from '../../_comum.js';
import { driveConfigurado, envioValido, estadoDoEnvio } from '../../_drive.js';
import { MAX_BYTES } from './inicio.js';

export async function onRequestPost({ request, env }) {
  if (!driveConfigurado(env)) return json(503, { ok: false, erro: 'NAO_CONFIGURADO' });
  const origem = request.headers.get('origin');
  if (origem && origem !== new URL(request.url).origin) return json(403, { ok: false, erro: 'ORIGEM' });
  let d = {};
  try { d = await request.json(); } catch (_) { return json(400, { ok: false, erro: 'DADOS' }); }
  const tamanho = Math.floor(Number(d.tamanho));
  if (!envioValido(env, d.envio) || !(tamanho > 0) || tamanho > MAX_BYTES) return json(400, { ok: false, erro: 'DADOS' });
  try {
    return json(200, { ok: true, ...(await estadoDoEnvio(env, d.envio, tamanho)) });
  } catch (e) {
    console.log('estado do envio: ' + e.message);
    return json(502, { ok: false, erro: 'DRIVE' });
  }
}
