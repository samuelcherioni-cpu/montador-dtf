// POST /api/pedido/inicio — começa o envio de uma fila em partes.
// Corpo (JSON): { nome, telefone, retirada, metros, artes, tamanho }.
// Confere os dados, abre a sessão de envio no Google Drive e devolve { codigo, envio }: o navegador manda
// o PNG em partes direto para esse endereço do Google (que só grava este arquivo, na pasta de pedidos).
import { json, novoCodigo, texto, bloqueado, contar, ipDe } from '../../_comum.js';
import { driveConfigurado, abrirEnvio } from '../../_drive.js';

export const MAX_BYTES = 500 * 1024 * 1024; // 500 MB por fila (decisão do Samuel)
const MAX_PEDIDOS = 20, JANELA_MS = 60 * 60 * 1000; // por IP, por hora (evita abuso do armazenamento)

export async function onRequestPost({ request, env }) {
  if (!driveConfigurado(env)) return json(503, { ok: false, erro: 'NAO_CONFIGURADO' });
  // só da própria página (outro site não consegue abrir envio em nome do cliente)
  const origem = request.headers.get('origin');
  const daqui = new URL(request.url).origin;
  if (origem && origem !== daqui) return json(403, { ok: false, erro: 'ORIGEM' });
  const ip = ipDe(request), chave = 'envio|' + ip;
  if (bloqueado(chave, MAX_PEDIDOS, JANELA_MS)) return json(429, { ok: false, erro: 'MUITOS_ENVIOS' });

  let dados = {};
  try { dados = await request.json(); } catch (_) { return json(400, { ok: false, erro: 'DADOS' }); }
  const tamanho = Math.floor(Number(dados.tamanho));
  if (!(tamanho > 0)) return json(400, { ok: false, erro: 'DADOS' });
  if (tamanho > MAX_BYTES) return json(413, { ok: false, erro: 'GRANDE_DEMAIS' });
  const pedido = {
    nome: texto(dados.nome, 60), telefone: texto(dados.telefone, 20).replace(/[^\d()+\- ]/g, ''),
    retirada: texto(dados.retirada, 40), metros: texto(dados.metros, 10), artes: texto(dados.artes, 6),
    criado: new Date().toISOString(),
  };
  if (!pedido.nome || pedido.telefone.replace(/\D/g, '').length < 10 || !pedido.retirada) return json(400, { ok: false, erro: 'DADOS' });

  const codigo = novoCodigo();
  try {
    const envio = await abrirEnvio(env, { codigo, pedido, tamanho, origem: daqui });
    contar(chave, JANELA_MS);
    return json(200, { ok: true, codigo, envio });
  } catch (e) {
    console.log('envio não aberto: ' + e.message);
    return json(502, { ok: false, erro: 'DRIVE' });
  }
}
