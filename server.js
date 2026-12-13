// ============================================================
// RECOMENDALEADS BOT — Servidor de automação via Z-API
// VERSÃO 2 — Persistência em Firestore (não perde dados em redeploy)
// ============================================================
// Este servidor recebe mensagens do WhatsApp via webhook da Z-API
// e conduz o roteiro de neurovendas do Método Poder da Recomendação.

const express = require('express');
const axios = require('axios');
const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');

const app = express();
// Atrás do proxy do Render: faz req.protocol refletir https (X-Forwarded-Proto),
// pra que urlBase() gere webhooks com https (exigido pela Z-API).
app.set('trust proxy', true);
// Guarda o corpo bruto (rawBody) — necessário para validar a assinatura do
// webhook do Stripe, que exige o payload exatamente como recebido.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
// CORS restrito: só origens conhecidas (o painel é servido do mesmo domínio,
// então requisições same-origin nem passam por CORS). Configurável por env
// CORS_ORIGINS (lista separada por vírgula).
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
  'https://www.recomendaleads.com.br,https://recomendaleads.com.br')
  .split(',').map(s => s.trim()).filter(Boolean);
if (process.env.APP_BASE_URL) CORS_ORIGINS.push(process.env.APP_BASE_URL.trim());
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Key, X-Cadastro-Key');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Rate limiting simples em memória (sem dependência externa). Suficiente para
// frear brute force/abuso em endpoints sensíveis numa instância única.
const rateBuckets = new Map();
setInterval(() => {
  const agora = Date.now();
  for (const [k, b] of rateBuckets) if (agora > b.reset) rateBuckets.delete(k);
}, 10 * 60 * 1000).unref?.();
function rateLimit({ windowMs, max, prefix }) {
  return (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
    const key = `${prefix}:${ip}`;
    const agora = Date.now();
    let b = rateBuckets.get(key);
    if (!b || agora > b.reset) { b = { count: 0, reset: agora + windowMs }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > max) {
      res.set('Retry-After', String(Math.ceil((b.reset - agora) / 1000)));
      return res.status(429).json({ ok: false, erro: 'Muitas tentativas. Aguarde alguns instantes e tente de novo.' });
    }
    next();
  };
}
const limiteLogin = rateLimit({ windowMs: 5 * 60 * 1000, max: 10, prefix: 'login' });
// Um só carregamento do painel (dono ou vendedor) já dispara várias chamadas
// (empresas/vendedores/comissões/link/perfil/demo...) — 20 a cada 5 min
// esgotava rápido demais com uso normal (poucos F5 seguidos já estourava).
const limiteAdmin = rateLimit({ windowMs: 5 * 60 * 1000, max: 120, prefix: 'admin' });

// ============================================================
// CONFIGURAÇÃO — ASAAS (assinaturas)
// ============================================================
// Chaves vêm do ambiente (Render). ASAAS_ENV=sandbox (padrão, testes) ou
// 'production' (dinheiro de verdade). ASAAS_WEBHOOK_TOKEN é o mesmo valor
// cadastrado como "authToken" do Webhook lá no painel/API do Asaas — ele
// devolve esse valor no cabeçalho `asaas-access-token` em toda notificação,
// é assim que a gente confirma que a chamada é legítima (não é assinatura
// criptográfica como no Stripe, é comparação de token fixo).
const ASAAS_API_KEY = process.env.ASAAS_API_KEY || '';
const ASAAS_WEBHOOK_TOKEN = process.env.ASAAS_WEBHOOK_TOKEN || '';
const ASAAS_ENV = process.env.ASAAS_ENV || 'sandbox';
const ASAAS_BASE_URL = ASAAS_ENV === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
const asaas = ASAAS_API_KEY ? axios.create({
  baseURL: ASAAS_BASE_URL,
  headers: { access_token: ASAAS_API_KEY, 'Content-Type': 'application/json' },
  timeout: 15000
}) : null;
// Dias de tolerância após o vencimento antes de bloquear o painel.
const CARENCIA_DIAS = 7;

// Adesão (instalação/configuração) — pagamento único via Pix, à vista,
// cobrado separado da assinatura mensal. Mesmo valor de referência que já
// existe no Anexo I (comissão de 50% pro vendedor — ver registrarComissaoAdesao).
const ADESAO_CENTAVOS = 50000;

// Planos: mesmo produto em 3 ciclos. Valores em centavos (BRL).
// - mensal: assinatura recorrente no cartão (auto-renova)
// - semestral/anual: pagamento único que libera N meses de acesso
const PLANOS = {
  mensal: {
    nome: 'Mensal', tipo: 'assinatura', meses: 1,
    valorCentavos: 39700, intervalo: 'month', intervaloQtd: 1,
    metodos: ['card'],
    descricao: 'R$ 397/mês no cartão, renovação automática'
  },
  // Oculto DE PROPÓSITO (exclusivo pra 1 cliente específico) — não aparece em
  // /planos nem na aba Assinatura do painel (ver filtros abaixo). Só existe
  // pra quem abrir o link direto /assinar?plano=mensal297.
  mensal297: {
    nome: 'Mensal', tipo: 'assinatura', meses: 1,
    valorCentavos: 29700, intervalo: 'month', intervaloQtd: 1,
    metodos: ['card'],
    descricao: 'R$ 297/mês no cartão, renovação automática',
    oculto: true
  },
  // Voucher promocional de R$ 50 — piso autorizado quando a venda envolve um
  // Afiliado vinculado ao Representante (ver vendedor-cadastro.html). Também
  // só existe via link direto /assinar?plano=mensal347.
  mensal347: {
    nome: 'Mensal', tipo: 'assinatura', meses: 1,
    valorCentavos: 34700, intervalo: 'month', intervaloQtd: 1,
    metodos: ['card'],
    descricao: 'R$ 347/mês no cartão, renovação automática',
    oculto: true
  },
  semestral: {
    nome: 'Semestral', tipo: 'unico', meses: 6,
    valorCentavos: 208200, // 6 x 347,00
    metodos: ['card'], // site automático: SÓ cartão de crédito
    metodosVendedor: ['card', 'pix', 'boleto'], // vendedor (?boleto=1): cartão + pix + boleto
    descricao: 'R$ 347/mês — R$ 2.082 cobrados de uma vez (6 meses)'
  },
  anual: {
    nome: 'Anual', tipo: 'unico', meses: 12,
    valorCentavos: 356400, // 12 x 297,00
    metodos: ['card'], // site automático: SÓ cartão de crédito
    metodosVendedor: ['card', 'pix', 'boleto'], // vendedor (?boleto=1): cartão + pix + boleto
    descricao: 'R$ 297/mês — R$ 3.564 cobrados de uma vez (12 meses)'
  }
};

// Calcula o status efetivo da assinatura e se a empresa tem acesso agora.
// Empresas SEM o campo `assinatura` (ex.: PDN e clientes antigos) NÃO são
// bloqueadas — ficam grandfathered até o admin atribuir uma cobrança.
function billingStatus(empresa) {
  const a = (empresa && empresa.assinatura) || null;
  if (!a || !a.status) return { status: 'sem_assinatura', acesso: true, acessoAte: null };
  const agora = Date.now();
  const ate = a.acessoAte ? new Date(a.acessoAte).getTime() : 0;
  if (ate >= agora) {
    const st = a.status === 'trial' ? 'trial' : 'ativa';
    return { status: st, acesso: true, acessoAte: a.acessoAte, ciclo: a.ciclo || null };
  }
  // acesso expirado
  const diasAtraso = Math.floor((agora - ate) / 86400000);
  if (a.status !== 'cancelada' && diasAtraso <= CARENCIA_DIAS) {
    return { status: 'atrasada', acesso: true, acessoAte: a.acessoAte, ciclo: a.ciclo || null, diasAtraso, carenciaDias: CARENCIA_DIAS };
  }
  return { status: 'bloqueada', acesso: false, acessoAte: a.acessoAte, ciclo: a.ciclo || null, diasAtraso };
}

// Acha a empresa dona de um customer do Asaas (eventos de webhook).
async function acharEmpresaPorAsaasCustomer(customerId) {
  if (!customerId) return null;
  const snap = await EMPRESAS_COL().where('assinatura.asaasCustomerId', '==', customerId).limit(1).get();
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() };
}

// Acha a empresa dona de um PAGAMENTO: primeiro pela assinatura (exata), depois
// pelo customer — o mesmo CPF/CNPJ pode ter mais de uma empresa, e só pelo
// customer a renovação podia cair na errada.
async function acharEmpresaPorPagamentoAsaas(payment) {
  if (payment.subscription) {
    const snap = await EMPRESAS_COL().where('assinatura.asaasSubscriptionId', '==', payment.subscription).limit(1).get();
    if (!snap.empty) { const d = snap.docs[0]; return { id: d.id, ...d.data() }; }
  }
  return acharEmpresaPorAsaasCustomer(payment.customer);
}

// Cria uma sessão de checkout hospedada no Asaas (Asaas Checkout) — o
// equivalente ao stripe.checkout.sessions.create. Devolve { id, link } —
// `link` é pra onde o front redireciona o cliente. `metodos` em português
// ('card'/'pix'/'boleto') é traduzido pro enum da Asaas. Se um método pedido
// não for aceito nesse tipo de cobrança, cai pra cartão só (mesma resiliência
// que já existia com o Stripe — ver comentário no criarCheckoutSession antigo).
function _billingTypesAsaas(metodos) {
  const mapa = { card: 'CREDIT_CARD', pix: 'PIX', boleto: 'BOLETO' };
  return (metodos && metodos.length ? metodos : ['card']).map(m => mapa[m]).filter(Boolean);
}
async function criarCheckoutAsaas({ plano, planoId, empresaId, externalReference, successUrl, cancelUrl, metodos, customerData }) {
  const billingTypes = _billingTypesAsaas(metodos);
  const body = {
    billingTypes,
    chargeTypes: [plano.tipo === 'assinatura' ? 'RECURRENT' : 'DETACHED'],
    // A Asaas recusa o checkout inteiro se o nome do item passar de 30
    // caracteres ("RecomendaLeads — " já usa 17) — corta na mão pra nunca
    // quebrar de novo, não importa o tamanho do nome do plano.
    items: [{ name: `RecomendaLeads — ${plano.nome}`.slice(0, 30), description: plano.descricao, quantity: 1, value: plano.valorCentavos / 100 }],
    minutesToExpire: 120,
    externalReference,
    callback: { successUrl, cancelUrl, expiredUrl: cancelUrl, autoRedirect: true }
  };
  if (plano.tipo === 'assinatura') body.subscription = { cycle: 'MONTHLY', nextDueDate: new Date().toISOString().slice(0, 10) };
  if (customerData) body.customerData = customerData;
  try {
    const { data } = await asaas.post('/checkouts', body);
    return data;
  } catch (err) {
    const msg = (err.response && err.response.data && JSON.stringify(err.response.data)) || err.message;
    // Método não aceito nesse tipo de cobrança — tenta só cartão antes de desistir.
    if (billingTypes.length > 1 && /billingType|billing type/i.test(msg)) {
      console.warn('[ASAAS] método não aceito, caindo pra cartão:', msg);
      const { data } = await asaas.post('/checkouts', { ...body, billingTypes: ['CREDIT_CARD'] });
      return data;
    }
    throw err;
  }
}

// Confere os dígitos verificadores — pega número digitado errado ANTES de
// chamar a Asaas, com uma mensagem clara pro cliente.
function cpfCnpjValido(valor) {
  const d = String(valor || '').replace(/\D/g, '');
  if (/^(\d)\1+$/.test(d)) return false;
  const digito = (base, pesos) => {
    const r = pesos.reduce((soma, p, i) => soma + Number(base[i]) * p, 0) % 11;
    return r < 2 ? 0 : 11 - r;
  };
  if (d.length === 11) {
    return digito(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[9])
      && digito(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[10]);
  }
  if (d.length === 14) {
    return digito(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[12])
      && digito(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[13]);
  }
  return false;
}

// Telefone no formato da Asaas: celular (11 dígitos, 9 depois do DDD) vai em
// `mobilePhone`, fixo (10 dígitos) em `phone`. Fora disso não manda nada —
// telefone é opcional lá, mas um inválido faz a Asaas recusar o cliente.
function telefoneAsaas(telefone) {
  let d = String(telefone || '').replace(/\D/g, '');
  if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
  if (d.length === 11 && d[2] === '9') return { mobilePhone: d };
  if (d.length === 10) return { phone: d };
  return {};
}

// Acha (por CPF/CNPJ) ou cria o cliente no Asaas — usado pra emitir o Pix
// avulso da adesão. Diferente do fluxo de assinatura (onde o Asaas Checkout
// cria o customer sozinho), o Pix direto via /payments exige um customer já
// existente, e a Asaas exige CPF/CNPJ pra emitir cobrança Pix.
async function garantirAsaasCustomerPix({ nome, email, cpfCnpj, telefone }) {
  const cpfCnpjLimpo = String(cpfCnpj || '').replace(/\D/g, '');
  try {
    const busca = await asaas.get('/customers', { params: { cpfCnpj: cpfCnpjLimpo } });
    const achado = ((busca.data && busca.data.data) || []).find(c => !c.deleted);
    if (achado) return achado.id;
  } catch (e) { /* segue pra criar */ }
  const essencial = { name: nome, cpfCnpj: cpfCnpjLimpo };
  try {
    const { data } = await asaas.post('/customers', { ...essencial, email: email || undefined, ...telefoneAsaas(telefone) });
    return data.id;
  } catch (err) {
    // E-mail/telefone recusado não pode impedir o pagamento: só nome e
    // CPF/CNPJ são obrigatórios, então tenta de novo só com eles.
    if (!err.response || err.response.status !== 400) throw err;
    console.warn('[ASAAS] cliente recusado, tentando só com nome e CPF/CNPJ:', JSON.stringify(err.response.data));
    const { data } = await asaas.post('/customers', essencial);
    return data.id;
  }
}

// Cria a cobrança Pix avulsa (à vista) da adesão.
async function criarPixAvulso({ customerId, valorCentavos, descricao, externalReference }) {
  const { data } = await asaas.post('/payments', {
    customer: customerId,
    billingType: 'PIX',
    value: valorCentavos / 100,
    dueDate: new Date().toISOString().slice(0, 10),
    description: descricao,
    externalReference
  });
  return data.id;
}

// Busca o QR Code de uma cobrança Pix — tenta 3 vezes, porque logo depois de
// criar a cobrança a Asaas às vezes ainda não tem o QR pronto.
async function buscarQrPix(paymentId) {
  for (let tentativa = 1; ; tentativa++) {
    try {
      const { data: qr } = await asaas.get(`/payments/${paymentId}/pixQrCode`);
      if (!qr.encodedImage || !qr.payload) throw new Error('Asaas devolveu o QR Code vazio');
      return { qrCodeBase64: qr.encodedImage, copiaECola: qr.payload, expiracao: qr.expirationDate };
    } catch (err) {
      if (tentativa >= 3) throw err;
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

// ============================================================
// CONFIGURAÇÃO — Z-API
// ============================================================
const ZAPI_INSTANCE_ID = process.env.ZAPI_INSTANCE_ID || 'COLOQUE_SEU_ID_AQUI';
const ZAPI_TOKEN = process.env.ZAPI_TOKEN || 'COLOQUE_SEU_TOKEN_AQUI';
const ZAPI_CLIENT_TOKEN = process.env.ZAPI_CLIENT_TOKEN || 'COLOQUE_SEU_CLIENT_TOKEN_AQUI';
const ZAPI_BASE_URL = `https://api.z-api.io/instances/${ZAPI_INSTANCE_ID}/token/${ZAPI_TOKEN}`;

// ============================================================
// MULTI-TENANT — contexto da empresa ativa por requisição
// ============================================================
// Cada requisição (webhook) ou execução de agendamento roda dentro de um
// "contexto" que sabe qual empresa está ativa e quais credenciais Z-API usar.
// Assim os envios saem pelo WhatsApp da empresa certa, sem precisar passar a
// empresa em cada chamada. Se não houver contexto (ou a empresa não tiver
// Z-API própria cadastrada), tudo cai no Z-API global — exatamente o
// comportamento de hoje. Isso mantém a PDN funcionando sem mudança nenhuma.
const { AsyncLocalStorage } = require('async_hooks');
const tenantContext = new AsyncLocalStorage();

const ZAPI_GLOBAL = {
  instanceId: ZAPI_INSTANCE_ID,
  token: ZAPI_TOKEN,
  clientToken: ZAPI_CLIENT_TOKEN
};

// Credenciais Z-API próprias da empresa, com fallback pro global.
function zapiDaEmpresa(empresa) {
  if (empresa && empresa.zapiInstanceId && empresa.zapiToken) {
    return {
      instanceId: empresa.zapiInstanceId,
      token: empresa.zapiToken,
      clientToken: empresa.zapiClientToken || ''
    };
  }
  return ZAPI_GLOBAL;
}

// Z-API do contexto atual (empresa ativa), ou global se não houver contexto.
function zapiAtual() {
  const ctx = tenantContext.getStore();
  return (ctx && ctx.zapi) ? ctx.zapi : ZAPI_GLOBAL;
}

// Tipo de WhatsApp da empresa no contexto: 'oficial' (Meta) ou 'zapi'.
function tipoWppAtual() {
  const ctx = tenantContext.getStore();
  if (ctx && ctx.empresa && ctx.empresa.whatsappTipo) return ctx.empresa.whatsappTipo;
  if (ctx && ctx.whatsappTipo) return ctx.whatsappTipo;
  return 'zapi';
}

// ============================================================
// EVOLUTION API (servidor do iFinZap) — canal não-oficial, alternativa ao Z-API.
// Credenciais POR EMPRESA (evolutionUrl/evolutionInstance/evolutionApikey, no
// topo do doc). Empresa em modo 'evolution' NUNCA cai na Z-API global: sem
// credencial, o envio falha e loga — não manda pelo número da PDN por engano.
// O corpo do envio muda entre versões do Evolution (v2: {number,text}; v2.0
// antigo: {number,textMessage:{text}}) — tenta o novo e, se o servidor recusar
// o FORMATO (400), o antigo. Guarda qual funcionou por servidor.
// ============================================================
function evolutionDaEmpresa(empresa) {
  if (!empresa || !empresa.evolutionUrl || !empresa.evolutionInstance || !empresa.evolutionApikey) return null;
  return { url: String(empresa.evolutionUrl).trim().replace(/\/+$/, ''), instance: String(empresa.evolutionInstance).trim(), apikey: String(empresa.evolutionApikey).trim() };
}
function evolutionAtual() {
  const ctx = tenantContext.getStore();
  return evolutionDaEmpresa(ctx && ctx.empresa);
}
function evoHeaders(cfg) { return { 'Content-Type': 'application/json', apikey: cfg.apikey }; }
function evoRota(cfg, rota) { return `${cfg.url}${rota}/${encodeURIComponent(cfg.instance)}`; }
function idMensagemEvolution(r) {
  try { const d = (r && r.data) || {}; return (d.key && d.key.id) || (d.message && d.message.key && d.message.key.id) || d.id || null; }
  catch (e) { return null; }
}
// O Evolution só acha o contato com o DDI: "11999998888" volta exists:false e o
// envio falha. Número brasileiro de 10/11 dígitos sem o 55 ganha o 55 na frente.
function numeroEvolution(phone) {
  const d = soDigitos(phone);
  return ((d.length === 10 || d.length === 11) && !d.startsWith('55')) ? '55' + d : d;
}
const _evoFormatoAntigo = {}; // url do servidor → true se ele só aceita o formato v2.0
async function evoPostComFormato(cfg, rota, novo, antigo) {
  const opts = { headers: evoHeaders(cfg), timeout: 30000 };
  if (_evoFormatoAntigo[cfg.url]) return axios.post(evoRota(cfg, rota), antigo, opts);
  try {
    return await axios.post(evoRota(cfg, rota), novo, opts);
  } catch (e) {
    if (!(e.response && e.response.status === 400)) throw e;
    // 400 por número que não tem WhatsApp (exists:false) não é problema de formato.
    if (/"exists"\s*:\s*false/.test(JSON.stringify(e.response.data || ''))) throw e;
    // Só marca o formato antigo se ELE funcionar; senão devolve o erro ORIGINAL.
    let r;
    try { r = await axios.post(evoRota(cfg, rota), antigo, opts); } catch (e2) { throw e; }
    _evoFormatoAntigo[cfg.url] = true;
    return r;
  }
}
async function evoEnviarTexto(cfg, phone, text) {
  const number = numeroEvolution(phone);
  return evoPostComFormato(cfg, '/message/sendText', { number, text }, { number, textMessage: { text }, options: {} });
}
// mediatype: 'image' | 'video' | 'document'. `media` pode ser URL ou data URI.
async function evoEnviarMidia(cfg, phone, mediatype, media, caption, fileName) {
  const number = numeroEvolution(phone);
  const d = dataUriParaBuffer(media);
  const conteudo = d ? d.buffer.toString('base64') : media;
  const extra = {};
  if (d && d.mimetype) extra.mimetype = d.mimetype;
  if (fileName) extra.fileName = fileName;
  return evoPostComFormato(cfg, '/message/sendMedia',
    { number, mediatype, media: conteudo, caption: caption || '', ...extra },
    { number, mediaMessage: { mediatype, media: conteudo, caption: caption || '', ...extra }, options: {} });
}
async function evoEnviarAudio(cfg, phone, audio) {
  const number = numeroEvolution(phone);
  const d = dataUriParaBuffer(audio);
  const conteudo = d ? d.buffer.toString('base64') : audio;
  return evoPostComFormato(cfg, '/message/sendWhatsAppAudio', { number, audio: conteudo }, { number, audioMessage: { audio: conteudo }, options: {} });
}
// Estado da conexão: 'open' (conectado), 'close', 'connecting' — ou null se não respondeu.
async function evoEstadoConexao(cfg) {
  try {
    const r = await axios.get(`${cfg.url}/instance/connectionState/${encodeURIComponent(cfg.instance)}`, { headers: evoHeaders(cfg), timeout: 10000 });
    const d = r.data || {};
    return { estado: (d.instance && d.instance.state) || d.state || null, bruto: d };
  } catch (e) {
    return { estado: null, erro: (e.response && (e.response.status + ' ' + JSON.stringify(e.response.data || '').slice(0, 200))) || e.message };
  }
}
function semCredEvolution(onde) {
  console.error(`[EVOLUTION] empresa=${empresaIdAtual()} está no modo Evolution SEM credenciais (URL/instância/apikey) — ${onde} NÃO enviado.`);
}

// Converte um data URI (data:...;base64,...) em Buffer; null se não for data URI.
function dataUriParaBuffer(s) {
  const m = typeof s === 'string' && s.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return { mimetype: m[1], buffer: Buffer.from(m[2], 'base64') };
}

function zapiBaseUrl(cfg) {
  return `https://api.z-api.io/instances/${cfg.instanceId}/token/${cfg.token}`;
}

// ============================================================
// CONFIGURAÇÃO — WhatsApp API Oficial (Meta Cloud API)
// ============================================================
// Modo 'oficial': a empresa cadastra as credenciais da própria conta na Meta
// (Phone Number ID + token permanente + verify token do webhook). Fica tudo
// atrás do whatsappTipo, sem afetar Z-API.
const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';

// Credenciais oficiais da empresa (null se não cadastradas).
function oficialDaEmpresa(empresa) {
  if (empresa && empresa.oficialPhoneId && empresa.oficialToken) {
    return {
      phoneId: empresa.oficialPhoneId,
      token: empresa.oficialToken,
      verifyToken: empresa.oficialVerifyToken || '',
      wabaId: empresa.oficialWabaId || ''
    };
  }
  return null;
}

// Credenciais oficiais do contexto atual (empresa ativa). Deriva do `empresa`
// do contexto quando `oficial` não foi passado explicitamente — assim TODO
// fluxo que roda com contexto de empresa (webhook, follow-up, agendamento,
// envios manuais) resolve as credenciais oficiais sem precisar alterar cada
// ponto que monta o contexto.
function oficialAtual() {
  const ctx = tenantContext.getStore();
  if (ctx && ctx.oficial) return ctx.oficial;
  if (ctx && ctx.empresa) return oficialDaEmpresa(ctx.empresa);
  return null;
}

function metaMessagesUrl(cfg) {
  return `https://graph.facebook.com/${META_GRAPH_VERSION}/${cfg.phoneId}/messages`;
}
function metaHeaders(cfg) {
  return { 'Authorization': `Bearer ${cfg.token}`, 'Content-Type': 'application/json' };
}
// A Meta espera o número só com dígitos (ex.: 5511999998888), sem "+".
function soDigitos(telefone) {
  return String(telefone || '').replace(/\D/g, '');
}
// Chave "solta" pra cruzar telefones vindos de fontes diferentes (uma lista
// que o dono subiu vs. o wa_id que a própria Meta devolve de quem respondeu
// de verdade) — usa só os últimos 8 dígitos, ignorando DDI (55) e o "nono
// dígito" do celular brasileiro, que varia dependendo de como o número foi
// digitado/importado. Sem isso, cruzar "quem está na lista do disparo" com
// "quem respondeu" falha silenciosamente pra boa parte dos contatos — dá
// '0 responderam' no relatório mesmo com clique real registrado na Meta.
function chaveTelefoneFuzzy(telefone) {
  return soDigitos(telefone).slice(-8);
}

// Descobre o número REAL da conta oficial direto na Meta (display_phone_number
// do Phone Number ID). É a fonte da verdade no modo 'oficial' — não depende de
// número que sobrou de sessão Z-API antiga. Cacheia em memória por phoneId.
const _numeroOficialCache = {};
async function getNumeroOficial(oficial) {
  if (!oficial || !oficial.phoneId || !oficial.token) return null;
  const cache = _numeroOficialCache[oficial.phoneId];
  if (cache && (Date.now() - cache.em) < 60 * 60 * 1000 && cache.numero) return cache.numero;
  try {
    const resp = await axios.get(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${oficial.phoneId}`,
      { params: { fields: 'display_phone_number' }, headers: { Authorization: `Bearer ${oficial.token}` }, timeout: 6000 }
    );
    const numero = soDigitos((resp.data && resp.data.display_phone_number) || '');
    if (numero) {
      _numeroOficialCache[oficial.phoneId] = { numero, em: Date.now() };
      return numero;
    }
  } catch (e) {
    console.warn('[NUM-OFICIAL] falha ao buscar display_phone_number:', e.response ? JSON.stringify(e.response.data).slice(0, 180) : e.message);
  }
  return null;
}

// empresaId do contexto atual, ou a PDN como padrão (comportamento de hoje).
function empresaIdAtual() {
  const ctx = tenantContext.getStore();
  return (ctx && ctx.empresaId) ? ctx.empresaId : EMPRESA_ID_PDN;
}

// ============================================================
// CONFIGURAÇÃO — Firebase Admin / Firestore
// ============================================================
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch (err) {
  console.error('ERRO: FIREBASE_SERVICE_CCOUNT não está configurada corretamente.', err.message);
}

if (serviceAccount) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    storageBucket: 'recomendaleads-8063e.firebasestorage.app'
  });
}

const db = admin.apps.length ? admin.firestore() : null;

const EMPRESA_DOC = () => db.collection('config').doc('empresa');
// Chave do LINK FIXO de autocadastro do cliente. Link único e permanente
// (/cliente/cadastro?c=CHAVE); a chave existe só pra robô não achar a página.
// Pode ser trocada no painel a qualquer momento.
const CADASTRO_CLIENTE_DOC = () => db.collection('config').doc('cadastro_cliente');
// Senha padrão do autocadastro (o cliente é obrigado a trocar no 1º login).
const SENHA_PADRAO_AUTOCADASTRO = '123mudar';
async function getChaveCadastroCliente() {
  const d = await CADASTRO_CLIENTE_DOC().get();
  if (d.exists && d.data() && d.data().chave) return d.data().chave;
  const chave = crypto.randomBytes(9).toString('base64url');
  await CADASTRO_CLIENTE_DOC().set({ chave, criadoEm: new Date().toISOString() }, { merge: true });
  return chave;
}
const SESSOES_COL = () => db.collection('sessoes');
const LEADS_COL = () => db.collection('leads');
const SESSOES_RECOMENDADO_COL = () => db.collection('sessoes_recomendado');
const AGENDAMENTOS_COL = () => db.collection('agendamentos');
const DISPAROS_COL = () => db.collection('disparos_massa');
const MENSAGENS_PROCESSADAS_COL = () => db.collection('mensagens_processadas');
const NUMEROS_PAUSADOS_COL = () => db.collection('numeros_pausados');
// Caixa de entrada: cada mensagem trocada + um resumo por conversa
const MENSAGENS_CHAT_COL = () => db.collection('mensagens_chat');
const CONVERSAS_COL = () => db.collection('conversas');
// Pipeline do CLIENTE (recomendador): acompanha quem iniciou (leu o QR), deu o nome
// e recomendou. Separado dos leads (recomendados) pra não mexer em métricas/export.
const CLIENTES_PIPELINE_COL = () => db.collection('clientes_pipeline');
// Sessão do agente de IA que conduz a conversa pelo Script de vendas (ex: quem
// respondeu um disparo em massa e não tem sessão de cliente/recomendado nenhuma).
const SESSOES_AGENTE_SCRIPT_COL = () => db.collection('sessoes_agente_script');
// Respostas do Funil Base (NPS) — 1 doc por pessoa que respondeu a nota 0-10,
// pra alimentar o dashboard sem precisar reprocessar o histórico de mensagens.
const NPS_RESPOSTAS_COL = () => db.collection('nps_respostas');

// Cria/atualiza o card do cliente no pipeline (só avança de estágio, nunca volta).
// etapa: 'iniciou' -> 'deu_nome' -> 'recomendou'.
const _RANK_CLI_ETAPA = { iniciou: 1, deu_nome: 2, recomendou: 3, recebeu_premio: 4 };
async function upsertClientePipeline(telefone, nome, etapa, contatos, origem) {
  if (!db || !telefone) return;
  try {
    const empresaId = empresaIdAtual();
    const docId = `${empresaId}__${soDigitosTel(telefone)}`;
    const ref = CLIENTES_PIPELINE_COL().doc(docId);
    const snap = await ref.get();
    const agora = new Date().toISOString();
    const atual = snap.exists ? snap.data() : null;
    // Nunca retrocede o estágio (ex.: uma nova recomendação não volta pra 'iniciou').
    const rankNovo = _RANK_CLI_ETAPA[etapa] || 1;
    const rankAtual = atual ? (_RANK_CLI_ETAPA[atual.etapa] || 0) : 0;
    const etapaFinal = rankNovo >= rankAtual ? etapa : atual.etapa;
    const payload = {
      empresaId,
      telefone: soDigitosTel(telefone),
      nome: (nome && nome.trim()) ? nome.trim() : (atual && atual.nome) || null,
      etapa: etapaFinal,
      // Qual funil trouxe esse cliente — Start (padrão) ou Não Cliente. Grava só
      // na 1ª vez (nunca sobrescreve o card já existente).
      origem: (atual && atual.origem) || origem || 'start',
      criadoEm: (atual && atual.criadoEm) || agora,
      atualizadoEm: agora
    };
    // Guarda a lista COMPLETA de amigos recomendados (nome+telefone) — pra o CRM mostrar
    // todos, inclusive os que ainda não foram disparados (ainda na fila anti-ban).
    if (Array.isArray(contatos) && contatos.length) {
      const mapa = {};
      (atual && Array.isArray(atual.recomendados) ? atual.recomendados : []).forEach(r => { const t = soDigitosTel(r.telefone); if (t) mapa[t] = { nome: r.nome || '', telefone: t }; });
      contatos.forEach(c => { const t = soDigitosTel(c.telefone); if (t) mapa[t] = { nome: c.nome || (mapa[t] && mapa[t].nome) || '', telefone: t }; });
      payload.recomendados = Object.values(mapa);
    }
    await ref.set(payload, { merge: true });
  } catch (e) { console.error('upsertClientePipeline:', e.message); }
}

// Grava uma mensagem (recebida ou enviada) no histórico da conversa e atualiza
// o resumo da conversa. Usado para a caixa de entrada do WhatsApp.
async function registrarMensagem({ empresaId, telefone, nome, direcao, texto, tipo, midiaUrl, contatosArray, messageId, campanhaId, status, erroEnvio }) {
  if (!db || !telefone) return;
  const agora = new Date().toISOString();
  try {
    await MENSAGENS_CHAT_COL().add({
      empresaId: empresaId || EMPRESA_ID_PDN,
      chaveConversa: `${empresaId || EMPRESA_ID_PDN}__${telefone}`,
      telefone,
      direcao, // 'in' (recebida) ou 'out' (enviada)
      texto: texto || '',
      tipo: tipo || 'texto', // 'texto' | 'imagem' | 'audio' | 'video' | 'documento'
      midiaUrl: midiaUrl || null, // URL pra renderizar a mídia no painel (imagem/áudio/vídeo/doc)
      // Contato(s) da agenda compartilhados com a gente — guarda nome+telefone de
      // cada um pra a caixa de entrada mostrar igual o WhatsApp mostra (não só o
      // rótulo genérico "Contato compartilhado").
      contatosArray: (contatosArray && contatosArray.length) ? contatosArray : null,
      // ID que a Meta devolve no envio (wamid) — usado pra casar com o webhook de
      // status (sent/delivered/read) e desenhar o risquinho de confirmação, igual
      // o WhatsApp. Só existe pra mensagens NOSSAS mandadas via API Oficial.
      messageId: messageId || null,
      // status explícito (ex.: 'falhou' num envio que nem chegou a sair — cobrança
      // travada, sem saldo) tem prioridade; senão, o padrão de sempre.
      status: status || ((direcao === 'out' && messageId) ? 'enviado' : null),
      // Motivo de uma falha de ENVIO (antes de existir messageId — nunca chegou a
      // ir pra Meta). Diferente de erro de ENTREGA (esse vem do webhook de status).
      erroEnvio: erroEnvio || null,
      // Marca de qual disparo em massa esta mensagem veio (ver DISPAROS_COL) —
      // usado só pro relatório da campanha, cruzando com o status acima.
      campanhaId: campanhaId || null,
      criadoEm: agora
    });
    const resumo = {
      empresaId: empresaId || EMPRESA_ID_PDN,
      telefone,
      ultimaMensagem: (texto || '').slice(0, 140),
      ultimaEm: agora,
      ultimaDirecao: direcao
    };
    if (nome) resumo.nome = nome;
    if (direcao === 'in') {
      resumo.naoLidas = admin.firestore.FieldValue.increment(1);
      // Carimba quando o contato falou com a gente por ÚLTIMO — é o que abre/renova
      // a janela de 24h da API Oficial (mensagens NOSSAS não contam). Usado por
      // dentroJanela24h() pra decidir texto livre vs template nos follow-ups.
      resumo.ultimaInboundEm = agora;
    }
    // Rede de lojas: carimba ofertaId quando já resolvido no contexto da requisição
    // (best-effort — nunca sobrescreve com null/undefined um valor já gravado antes).
    try {
      const ctx = tenantContext.getStore();
      if (ctx && ctx.empresa && ctx.empresa.ofertaId) resumo.ofertaId = ctx.empresa.ofertaId;
    } catch (e) {}
    await CONVERSAS_COL().doc(`${empresaId || EMPRESA_ID_PDN}__${telefone}`).set(resumo, { merge: true });
  } catch (err) {
    console.error('Erro ao registrar mensagem no chat:', err.message);
  }
}

// Apaga TODAS as mensagens da conversa (caixa de entrada) de um número, mantendo
// os demais dados (leads, etc.). Usado no reset de teste (stop1).
async function apagarConversaChat(empresaId, telefone) {
  const eid = empresaId || EMPRESA_ID_PDN;
  const chave = `${eid}__${telefone}`;
  try {
    const snap = await MENSAGENS_CHAT_COL().where('chaveConversa', '==', chave).get();
    let batch = db.batch(); let n = 0;
    for (const d of snap.docs) {
      batch.delete(d.ref);
      if (++n % 450 === 0) { await batch.commit(); batch = db.batch(); }
    }
    if (n % 450 !== 0 || n === 0) await batch.commit();
    await CONVERSAS_COL().doc(chave).delete();
  } catch (e) { console.error('[STOP1] erro ao apagar conversa:', e.message); }
}

// Reset TOTAL de um contato: apaga sessões (cliente e recomendado), cancela
// agendamentos pendentes e limpa a conversa — a pessoa fica como se nunca
// tivesse falado (mantém os leads no CRM). Roda dentro do contexto da empresa
// (usa empresaIdAtual). Usado pelo comando "stop1" e pelo botão Resetar da
// aba Conversas.
async function resetarContato(alvo) {
  try { await SESSOES_COL().doc(chaveSessao(alvo)).delete(); } catch (e) {}
  try { await SESSOES_RECOMENDADO_COL().doc(chaveSessao(alvo)).delete(); } catch (e) {}
  await despausarNumero(alvo);
  try {
    const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').get();
    const batch = db.batch();
    snap.forEach(doc => {
      const d = doc.data();
      const telefoneAgendamento = d.dados?.contato?.telefone || d.dados?.telefone || null;
      const mesmaEmpresa = (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual();
      if (telefoneAgendamento === alvo && mesmaEmpresa) batch.update(doc.ref, { status: 'cancelado' });
    });
    await batch.commit();
  } catch (err) {
    console.error('Erro ao cancelar agendamentos no reset:', err.message);
  }
  await apagarConversaChat(empresaIdAtual(), alvo);
}

// Chave de documento isolada por empresa: "empresaId__telefone".
// Garante que sessões e pausas de uma empresa não colidam com as de outra
// quando o mesmo número fala com empresas diferentes.
// IMPORTANTE: a PDN mantém a chave ANTIGA (só o telefone, sem prefixo) para
// não orfanar sessões em andamento nem números já pausados no deploy. Só os
// novos clientes (multi-tenant) ganham o prefixo da empresa.
function chaveSessao(telefone) {
  const empresaId = empresaIdAtual();
  if (empresaId === EMPRESA_ID_PDN) return telefone;
  return `${empresaId}__${telefone}`;
}

async function numeroEstaPausado(telefone) {
  const snap = await NUMEROS_PAUSADOS_COL().doc(chaveSessao(telefone)).get();
  return snap.exists;
}

async function pausarNumero(telefone) {
  await NUMEROS_PAUSADOS_COL().doc(chaveSessao(telefone)).set({ pausadoEm: new Date().toISOString() });
}

async function despausarNumero(telefone) {
  await NUMEROS_PAUSADOS_COL().doc(chaveSessao(telefone)).delete();
}

// ---- Descadastro (opt-out): a pessoa não quer mais receber mensagens ----
// Anti-ban: dar uma saída fácil desvia a DENÚNCIA (maior gatilho de ban).
const DESCADASTROS_COL = () => db.collection('descadastros');
function ehOptOut(texto) {
  const t = (texto || '').toLowerCase().trim();
  return /^sair$/.test(t)
    || /n[ãa]o quero (mais )?(receber|mensagens|as mensagens)/.test(t)
    || /n[ãa]o me (mande|manda|mandem|envie|envia)/.test(t)
    || /me (tira|tire|remove|remova|retira|retire)/.test(t)
    || /parar de receber|descadastr|remover meu n[úu]mero|sair da lista|n[ãa]o quero mais nada/.test(t);
}
async function estaDescadastrado(telefone) {
  try { const s = await DESCADASTROS_COL().doc(chaveSessao(telefone)).get(); return s.exists; }
  catch (e) { return false; }
}
async function processarOptOut(telefone, empresa) {
  try { await DESCADASTROS_COL().doc(chaveSessao(telefone)).set({ em: new Date().toISOString() }); } catch (e) {}
  await pausarNumero(telefone);
  try { await SESSOES_RECOMENDADO_COL().doc(chaveSessao(telefone)).delete(); } catch (e) {}
  try { await SESSOES_COL().doc(chaveSessao(telefone)).delete(); } catch (e) {}
  try {
    const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').get();
    const batch = db.batch();
    snap.forEach(doc => {
      const d = doc.data();
      const tel = d.dados?.contato?.telefone || d.dados?.telefone || null;
      if (tel === telefone && (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual()) batch.update(doc.ref, { status: 'cancelado' });
    });
    await batch.commit();
  } catch (e) { console.error('optout cancelar agendamentos:', e.message); }
  await sendText(telefone, (empresa && empresa.mensagemOptOut) || EMPRESA_PADRAO.mensagemOptOut);
  console.log(`[OPT-OUT] ${telefone} descadastrado (opt-out)`);
}

const EMPRESAS_COL = () => db.collection('empresas_login');
// Usuários de login (multiusuário por empresa). Cada doc:
//   { empresaId, nome, email, senhaHash, papel: 'gestor'|'atendente',
//     senhaProvisoria, ativo, criadoEm }
const USUARIOS_COL = () => db.collection('usuarios');
// Controle de envios da Agenda de Marketing (recorrência por recomendador).
// Doc id: `${empresaId}__${telefone}` → { ultimoEnvioEm, proximoEm }
const MARKETING_ENVIOS_COL = () => db.collection('marketing_envios');
// Avisos do dono para todos os clientes (histórico — "Mensagens do sistema").
const AVISOS_COL = () => db.collection('avisos');
// Comissões de vendedores (20% de cada pagamento de assinatura).
const COMISSOES_COL = () => db.collection('comissoes');
// Cadastro público (self-service, /assinar) ainda não pago — guarda plano e
// vendedor por uma `ref` gerada ANTES do checkout, pra achar de novo quando o
// pagamento confirmar (webhook) ou quando o cliente volta pro /completar
// (sem precisar decodificar nada da resposta do Asaas).
const SIGNUPS_PENDENTES_COL = () => db.collection('signups_pendentes');
// Pix da adesão (instalação/configuração) gerado em /assinar — coleção
// separada da de signup de propósito: o webhook reconhece o prefixo "adesao_"
// no externalReference e NUNCA cai no fluxo de criar empresa (garantirContaSignup).
const ADESOES_PENDENTES_COL = () => db.collection('adesoes_pendentes');
const COMISSAO_PCT = 20;
// Contas de vendedor (login próprio no /admin, com acesso limitado).
const VENDEDORES_COL = () => db.collection('vendedores');
// Contas de administrador (login fácil e-mail+senha; acesso total, igual à chave mestra).
const ADMINS_COL = () => db.collection('admins');
// Vouchers emitidos (controle de uso único): cada presente entregue ganha um
// código numérico exclusivo por empresa, com validade e marcação de uso.
const VOUCHERS_EMITIDOS_COL = () => db.collection('vouchers_emitidos');
// Pré-pago: extrato de créditos (recarga via Pix, lançada pelo admin) e débitos
// (cada mensagem oficial enviada). Doc: { empresaId, tipo:'credito'|'debito',
//   valorCentavos, saldoDepois, motivo, categoria, em, por }.
const TRANSACOES_COL = () => db.collection('transacoes_prepago');

const PALAVRAS_POSITIVAS = [
  'sim', 'pode', 'posso', 'claro', 'ok', 'okay', 'okk', 'manda', 'pode falar', 'pode sim', 'com certeza sim', 'ta bom', 'tá bom', 'tabom',
  'oi', 'olá', 'ola', 'opa', 'eai', 'e ai', 'e aí', 'iae', 'salve',
  'com certeza', 'certeza', 'isso', 'isso ai', 'isso aí', 'aham', 'uhum', 'ahã', 'beleza', 'blz', 'vai', 'fala', 'fale',
  'diga', 'diz', 'segue', 'continua', 'quero', 'quero sim', 'demorou',
  'bora', 'simbora', 'vamos', 'aceito', 'boa', 'show', 'massa', 'perfeito',
  'estou', 'estou bem', 'estou aqui', 'estou sim', 'estou ouvindo', 'tudo bem', 'tudo bom', 'td bem', 'td bom',
  'bom dia', 'boa tarde', 'boa noite', 'pode mandar', 'pode vir', 'manda ver', 'conta', 'me conta',
  'presente', 'sou eu', 'dale', 'obvio', 'óbvio', 'yes', 'sip'
];

// Frase(s) que o cliente envia para ATIVAR o presente. Configurável por empresa
// (pode ter várias, separadas por vírgula, ponto-e-vírgula ou quebra de linha).
function frasesGatilhoPresente(empresa) {
  const raw = (empresa && empresa.gatilhoPresente) || EMPRESA_PADRAO.gatilhoPresente || 'quero meu presente';
  return String(raw).split(/[\n,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
}
function ehGatilhoPresente(texto, empresa) {
  if (!texto) return false;
  // Modo emergência: aceita QUALQUER mensagem como gatilho, sem exigir a frase
  // configurada (ver comentário em EMPRESA_PADRAO.gatilhoLivre).
  if (empresa && empresa.gatilhoLivre) return true;
  const t = texto.toLowerCase().trim();
  return frasesGatilhoPresente(empresa).some(f => t.includes(f));
}

// Igual ehGatilhoPresente, mas TAMBÉM aceita a frase própria de qualquer OFERTA
// ativa (rede de lojas — cada loja pode ter sua própria frase-gatilho). Sem
// isso, a checagem só olhava pra frase do topo (a oferta padrão) e uma loja
// com frase diferente nunca disparava nada, mesmo já configurada — era essa a
// peça que faltava pro roteamento por oferta funcionar de ponta a ponta
// (resolverOfertaSilenciosa/aplicarOferta/menu de desambiguação já existiam,
// só nunca eram alcançados porque o gatilho inicial não reconhecia a frase).
function ehGatilhoPresenteQualquerOferta(texto, empresa) {
  if (ehGatilhoPresente(texto, empresa)) return true;
  if (!empresa || !empresa.ofertasHabilitado || !empresa.ofertas) return false;
  return Object.values(empresa.ofertas).some(o => o && o.ativa && ehGatilhoPresente(texto, o));
}

// FUNIL NÃO CLIENTE — segunda porta de entrada pro mesmo motor de recomendação
// (cliente → indica 5 amigos → recomendados recebem mensagem), só que pra quem
// NÃO comprou (o vendedor oferece na saída, "gatilhoLivre" não se aplica aqui:
// esse gatilho é sempre por frase própria, nunca "qualquer mensagem"). Fica
// DESLIGADO por padrão (naoClienteAtivo) — só ativa quem configurar.
function frasesGatilhoNaoCliente(empresa) {
  const raw = (empresa && empresa.naoClienteGatilho) || EMPRESA_PADRAO.naoClienteGatilho;
  return String(raw).split(/[\n,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
}
function ehGatilhoNaoCliente(texto, empresa) {
  if (!texto || !empresa || !empresa.naoClienteAtivo) return false;
  const t = texto.toLowerCase().trim();
  return frasesGatilhoNaoCliente(empresa).some(f => t.includes(f));
}

// Detecta a intenção do cliente de RECOMENDAR mais pessoas depois que já
// terminou (ex: "quero indicar mais", "quero recomendar meu amigo"). Por
// palavras-chave (determinístico, sem IA). Exige mencionar indicar/recomendar
// + uma palavra de intenção, pra não confundir com perguntas soltas.
function querRecomendarMais(texto) {
  if (!texto) return false;
  const t = texto.toLowerCase();
  // ESTRITO: exige uma FRASE de intenção real (verbo + indicar/recomendar juntos,
  // ou indicar/recomendar + mais/outro/amigo). Assim não dispara só porque o texto
  // menciona "recomendaleads" (o nome do produto) ou usa "posso/quero" solto.
  return /\b(quero|gostaria de|gostaria|posso|vou|desejo|preciso)\s+(indicar|recomendar)\b/.test(t)
    || /\b(indicar|recomendar)\s+(mais|outr[oa]s?|de novo|novamente|um amigo|uma pessoa|mais gente|mais amigos|mais pessoas|outra pessoa)\b/.test(t)
    || /\bmais\s+(indica|recomenda)/.test(t);
}

// ============================================================
// DEMONSTRAÇÃO POR NICHO — mesma empresa (PDN), "peles" diferentes por área.
// O cliente entra por um link com um código (#demo-barbearia etc). O robô veste
// a config daquele nicho (textos/imagens próprios) por toda a conversa, no MESMO
// número. Não muda a empresa/roteamento — é só uma sobreposição de apresentação.
// ============================================================
// Cada nicho tem um nome e um conjunto PADRÃO de textos (ponto de partida). Na
// Etapa 2 esses textos ficam editáveis no painel e sobrescrevem estes defaults.
// Cada nicho é AUTOSSUFICIENTE no demo: além da saudação, tem o PRÊMIO de exemplo
// próprio (sem imagem/link) e a mensagem final — pra NADA vazar da config real da
// empresa (ex.: o presente/mentoria do dono). `aplicarNicho` sobrepõe estes campos.
const NICHOS_DEMO = {
  barbearia: {
    nome: 'Barbearia',
    textoLink: 'Olá, quero meu presente da sua barbearia',
    mensagemAgradecimento: 'Olá! 💈 Bem-vindo(a) à demonstração do RecomendaLeads para *Barbearias*. Obrigado por testar! Vou te mostrar como seus clientes recomendam amigos e todos ganham. 🙏',
    faixasBonus: [{ quantidade: 1, premio: '🎁 Um combo Corte + Barba de cortesia no seu retorno! 💈', arquivo: null, link: null, texto: null }],
    premioRecomendado: 'um Corte + Barba com desconto especial, cortesia de quem te indicou 💈',
    arquivoRecomendado: null, linkRecomendado: null,
    mensagemValidarAmigo: 'Viu como é simples? 😉 É exatamente assim que sua barbearia transforma um cliente em vários. Quer ativar isso no seu negócio?'
  },
  cabeleireiro: {
    nome: 'Cabeleireiro',
    textoLink: 'Olá, quero meu presente do seu salão',
    mensagemAgradecimento: 'Olá! 💇 Bem-vindo(a) à demonstração do RecomendaLeads para *Cabeleireiros e Salões*. Obrigado por testar! Vou te mostrar como seus clientes recomendam amigos e todos ganham. 🙏',
    faixasBonus: [{ quantidade: 1, premio: '🎁 Uma escova ou hidratação de cortesia! 💇', arquivo: null, link: null, texto: null }],
    premioRecomendado: 'um serviço com desconto especial, cortesia de quem te indicou 💇',
    arquivoRecomendado: null, linkRecomendado: null,
    mensagemValidarAmigo: 'Viu como é simples? 😉 É assim que seu salão faz cada cliente trazer amigas novas. Quer ativar no seu negócio?'
  },
  dentista: {
    nome: 'Dentista',
    textoLink: 'Olá, quero meu presente do seu consultório',
    mensagemAgradecimento: 'Olá! 🦷 Bem-vindo(a) à demonstração do RecomendaLeads para *Dentistas e Clínicas Odontológicas*. Obrigado por testar! Vou te mostrar como seus pacientes recomendam amigos e todos ganham. 🙏',
    faixasBonus: [{ quantidade: 1, premio: '🎁 Uma limpeza (profilaxia) de cortesia! 🦷', arquivo: null, link: null, texto: null }],
    premioRecomendado: 'uma avaliação com condição especial, cortesia de quem te indicou 🦷',
    arquivoRecomendado: null, linkRecomendado: null,
    mensagemValidarAmigo: 'Viu como é simples? 😉 É assim que sua clínica transforma pacientes em novas indicações. Quer ativar no seu consultório?'
  },
  estetica: {
    nome: 'Clínica de Estética',
    textoLink: 'Olá, quero meu presente da sua clínica',
    mensagemAgradecimento: 'Olá! ✨ Bem-vindo(a) à demonstração do RecomendaLeads para *Clínicas de Estética*. Obrigado por testar! Vou te mostrar como suas clientes recomendam amigas e todas ganham. 🙏',
    faixasBonus: [{ quantidade: 1, premio: '🎁 Uma sessão de limpeza de pele de cortesia! ✨', arquivo: null, link: null, texto: null }],
    premioRecomendado: 'uma sessão com condição especial, cortesia de quem te indicou ✨',
    arquivoRecomendado: null, linkRecomendado: null,
    mensagemValidarAmigo: 'Viu como é simples? 😉 É assim que sua clínica faz cada cliente trazer amigas. Quer ativar no seu negócio?'
  }
};

// Gera um "slug" (código do link) a partir do nome do mercado.
// Ex: "Pet Shop" -> "pet-shop". Só letras/números/hífen, sem acento.
function slugNicho(nome) {
  return String(nome || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// Código OPACO do nicho (não revela o mercado no texto do link). Determinístico
// a partir do slug — o mesmo cálculo roda no painel (frontend) pra montar o link.
function codigoNicho(slug) {
  let h = 0;
  const s = String(slug || '');
  for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) >>> 0; }
  return h.toString(36).slice(0, 4).padStart(4, '0');
}

// Detecta o nicho no texto de entrada. Aceita 2 formatos, sempre com "#" literal
// (o link cru colado vem com "%23" e é ignorado, evitando iniciar 2x):
//  - opaco (novo): "#a3f9" — NÃO revela o mercado;
//  - explícito (antigo, compatível): "#demo-barbearia".
// O nicho vale se for embutido (NICHOS_DEMO) ou criado pelo dono (empresa.nichos).
function detectarNichoDemo(texto, empresa) {
  if (!texto) return null;
  const t = String(texto).toLowerCase();
  const slugs = [...new Set([...Object.keys(NICHOS_DEMO), ...Object.keys((empresa && empresa.nichos) || {})])];
  // Formato explícito antigo: #demo-<slug>
  const m1 = t.match(/#demo[-_\s]?([a-z0-9-]+)/);
  if (m1) { const slug = m1[1].replace(/-+$/, ''); if (slugs.includes(slug)) return slug; }
  // Formato opaco novo: #<código de 4 chars>
  const m2 = t.match(/#([a-z0-9]{4})\b/);
  if (m2) { const code = m2[1]; for (const s of slugs) { if (codigoNicho(s) === code) return s; } }
  return null;
}

// Sobrepõe a config do nicho sobre a base da empresa: primeiro os defaults
// embutidos (NICHOS_DEMO), depois o que o dono personalizou no painel
// (empresa.nichos[nicho]). Assim já há diferença visível antes de personalizar.
function aplicarNicho(empresa, nicho) {
  if (!empresa || !nicho) return empresa;
  const def = NICHOS_DEMO[nicho] || {};
  const over = { ...((empresa.nichos && empresa.nichos[nicho]) || {}) };
  // Nicho salvo com a lista de prêmios VAZIA não pode apagar o prêmio padrão do
  // nicho (o robô ficaria sem presente pra entregar).
  if (Array.isArray(over.faixasBonus) && !over.faixasBonus.length) delete over.faixasBonus;
  // nichoDemo: carimbo pra o convite agendado do RECOMENDADO sair com o voucher
  // do mesmo nicho (ver criarAgendamento / processarAgendamento).
  const merged = { ...empresa, ...def, ...over, id: empresa.id, nichos: empresa.nichos, nichoDemo: nicho };
  // No DEMO só existe o 1º prêmio — nunca pede "quer liberar o próximo prêmio".
  if (Array.isArray(merged.faixasBonus) && merged.faixasBonus.length > 1) {
    merged.faixasBonus = merged.faixasBonus.slice(0, 1);
  }
  return merged;
}

// Sobrepõe os campos PRODUTO (mensagens, prêmios, Kanban, templates) da oferta
// resolvida sobre a config em uso — mesmo padrão de aplicarNicho, mas por
// ofertaId (rede de lojas: cada loja é uma oferta dentro da mesma empresa).
function aplicarOferta(empresa, ofertaId) {
  if (!empresa || !ofertaId || !empresa.ofertas || !empresa.ofertas[ofertaId]) return empresa;
  const oferta = empresa.ofertas[ofertaId];
  const camposProduto = {};
  for (const k of CAMPOS_PRODUTO_OFERTA) {
    if (oferta[k] !== undefined) {
      camposProduto[k] = oferta[k];
    } else if (EMPRESA_PADRAO[k] !== undefined) {
      // Campo que essa oferta ainda não personalizou: cai no exemplo GENÉRICO do
      // sistema, não no valor que `empresa` já carrega (que é o texto REAL da
      // oferta Padrão/matriz em uso agora). Sem isso, uma oferta nova "vazava"
      // prêmio/mensagem de outra oferta da mesma empresa — ex.: o robô oferecendo
      // o prêmio da Padrão pra quem ativou a oferta da Alef.
      camposProduto[k] = EMPRESA_PADRAO[k];
    } else {
      // Sem default genérico pra esse campo (ex.: oficialTemplate* — só existe no
      // topo). Fica vazio de propósito: nunca usar o template/config de OUTRA
      // oferta por engano.
      camposProduto[k] = null;
    }
  }
  // ofertaId fica carimbado no próprio objeto — assim quem já recebe `empresa`
  // (criarLead, iniciarConversaRecomendado, registrarMensagem via contexto) acha
  // o valor sem precisar de mais um parâmetro novo em cada função.
  return { ...empresa, ...camposProduto, id: empresa.id, ofertas: empresa.ofertas, ofertaId };
}

// Resolve a oferta (loja) de um contato SEM perguntar nada — só quando é óbvio:
// (1) a sessão já sabe, (2) o texto bate com a frase-gatilho de alguma oferta
// ativa (ex.: "quero meu bônus" = loja 2), (3) só existe 1 oferta ativa. Com 2+
// ofertas ativas e nenhum sinal, devolve null — fica pra Fase 2b (menu).
function resolverOfertaSilenciosa(empresa, texto, ofertaIdConhecida) {
  if (ofertaIdConhecida) return ofertaIdConhecida;
  if (!empresa || !empresa.ofertasHabilitado || !empresa.ofertas) return null;
  const ativas = Object.entries(empresa.ofertas).filter(([, o]) => o && o.ativa);
  if (!ativas.length) return null;
  if (texto) {
    const t = String(texto).toLowerCase();
    // Pega TODOS os gatilhos que batem, não só o primeiro — quando um gatilho é
    // pedaço de outro (ex.: "quero o presente" dentro de "quero o presente
    // agora"), o primeiro da lista vencia por sorte de ordem, mesmo quando outra
    // oferta tinha o gatilho mais específico e batia igual. Desempate: o gatilho
    // MAIS LONGO (mais específico) ganha.
    const candidatos = ativas.filter(([, o]) => o.gatilhoPresente && t.includes(String(o.gatilhoPresente).toLowerCase()));
    if (candidatos.length) {
      candidatos.sort((a, b) => String(b[1].gatilhoPresente).length - String(a[1].gatilhoPresente).length);
      return candidatos[0][0];
    }
  }
  // NÃO auto-seleciona a oferta quando só existe 1 alternativa ativa e a frase
  // não bateu com o gatilho específico dela — Padrão continua sendo uma opção
  // válida mesmo com só 1 loja extra cadastrada (não é "sem ambiguidade": são
  // sempre 2 destinos possíveis, Padrão ou a loja). Regressão real: desde que
  // isso existia, criar UMA oferta extra ativa já bastava pra roubar TODO
  // contato novo que mandasse a frase geral — mesmo sem citar a loja.
  return null;
}

function respostaEhPositiva(texto) {
  if (!texto) return false;
  const normalizado = texto.toLowerCase().trim();
  return PALAVRAS_POSITIVAS.some(palavra => normalizado.includes(palavra));
}

const PALAVRAS_NEGATIVAS = [
  'não quero', 'nao quero', 'não tenho interesse', 'nao tenho interesse',
  'para de mandar', 'me tira', 'não conheço', 'nao conheco',
  'quem é você', 'quem e voce', 'não me interessa', 'nao me interessa',
  'bloquear', 'spam', 'para', 'chega', 'não', 'nao'
];

function respostaEhNegativa(texto) {
  if (!texto) return false;
  const normalizado = texto.toLowerCase().trim();
  // Só considera negativo se for exatamente "não"/"nao" sozinho,
  // ou se contiver frases explicitamente negativas
  if (normalizado === 'não' || normalizado === 'nao') return true;
  // Qualquer resposta que COMEÇA negando ("não posso", "não consigo agora",
  // "não dá"...) — sem isso, um botão de template tipo "Não posso, obrigado"
  // caía como POSITIVO em respostaEhPositiva (que casa a palavra "posso" solta),
  // porque essa função é checada primeiro. Isso tem que vir antes desse checagem
  // de substring, senão nunca é alcançado.
  if (/^(não|nao)\b/.test(normalizado)) return true;
  // "não"/"nao" em QUALQUER lugar da frase (não só no início), aceitando a
  // abreviação informal "nn" e alongamentos por ênfase ("naaao", "naooooo",
  // "nnnn") — sem isso, recusas reais como "Eu nn quero", "Nn precisa" e
  // "NAOOOOOOOOO" passavam batido (nem começam com "não" nem batem em
  // nenhuma frase da lista abaixo), e o robô seguia insistindo como se a
  // pessoa nunca tivesse recusado.
  if (/\b(n[ãa]o+|nn+)\b/.test(normalizado)) return true;
  return ['não quero', 'nao quero', 'não tenho interesse', 'nao tenho interesse',
    'para de mandar', 'me tira', 'não conheço', 'nao conheco',
    'não me interessa', 'nao me interessa', 'bloquear', 'spam'
  ].some(frase => normalizado.includes(frase));
}

// Extrai uma nota de 0 a 10 da resposta do NPS. Cobre os dois formatos
// possíveis de template aprovado na Meta: BOTÕES de 3 faixas ("9 a 10", "7 a
// 8", "0 a 6" — chega como texto do botão) ou resposta livre com um número
// solto ("9", "nota 8", "8/10"). Fora do intervalo ou sem número nenhum
// retorna null, pra pedir de novo em vez de assumir uma nota errada.
function extrairNotaNps(texto) {
  if (!texto) return null;
  const t = String(texto).trim().toLowerCase();
  if (/\b9\s*a\s*10\b/.test(t)) return 9;
  if (/\b7\s*a\s*8\b/.test(t)) return 7;
  if (/\b0\s*a\s*6\b/.test(t)) return 0;
  const m = t.match(/\b(10|[0-9])\b/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return (n >= 0 && n <= 10) ? n : null;
}

// Sem fallback fraco: se a env var não estiver configurada, quebra alto no
// boot (visível no log do Render) em vez de rodar em produção com um segredo
// previsível que qualquer um lendo o código consegue forjar.
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET não configurado (env var obrigatória)');
if (!process.env.ADMIN_SECRET) throw new Error('ADMIN_SECRET não configurado (env var obrigatória)');
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_SECRET = process.env.ADMIN_SECRET;

// ============================================================
// CONFIGURAÇÃO — API Claude (interpretação de respostas do recomendado)
// ============================================================
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_MODEL = 'claude-haiku-4-5-20251001';

const EMPRESA_ID_PDN = 'MFMcfVJfqv35dA9MotLK';

// ============================================================
// SEED — configuração padrão da empresa
// ============================================================
const EMPRESA_PADRAO = {
  nome: 'Empresa Demo',
  mensagemAgradecimento: 'Olá! Muito obrigado(a) por ser nosso cliente e confiar no nosso trabalho. 🙏',
  vendedores: ['Carla Mendes', 'Roberto Lima', 'Juliana Alves'],
  faixasBonus: [
    { quantidade: 5, premio: 'Cupom de 10% de desconto na próxima compra', arquivo: null, link: null, texto: null },
    { quantidade: 10, premio: 'Brinde exclusivo + 15% de desconto', arquivo: null, link: null, texto: null },
    { quantidade: 15, premio: 'Vale-presente de R$ 50', arquivo: null, link: null, texto: null },
    { quantidade: 20, premio: 'Status de Embaixador + kit especial', arquivo: null, link: null, texto: null }
  ],
  // Regras de dia/horário pro presente IMEDIATO de quem recomenda (faixasBonus)
  // — ex.: chopp grátis no almoço, outro presente na janta. Cada item:
  // { dias:['seg','ter',...] (vazio = todo dia), horaInicio:'HH:MM', horaFim:'HH:MM',
  //   premio, arquivo, link, texto }. Primeira regra que bater com o momento atual
  // (fuso de Brasília) vence; sem nenhuma batendo, usa o presente padrão normal.
  // Ver regraHorarioAtiva() / faixasAtivas().
  regrasHorarioCliente: [],
  premioRecomendado: 'Desconto de 10% na primeira compra, cortesia de quem te recomendou',
  arquivoRecomendado: null,
  // Controle de voucher (uso único): quando ligado, cada presente entregue
  // ganha um código numérico exclusivo com validade. O dono confere/marca como
  // usado na tela /resgatar-voucher, evitando reuso do mesmo voucher.
  voucherControle: false,
  voucherValidadeDias: 30,
  linkRecomendado: null,
  textoRecomendado: null,
  // Regras de dia/horário pro presente do RECOMENDADO (amigo indicado) — mesma
  // ideia e mesmo formato de regrasHorarioCliente, mas pro presente dele. Ver
  // presenteRecomendadoEfetivo().
  regrasHorarioRecomendado: [],
  // Presente precisa de agendamento? true = serviço/visita (fluxo de menu + agendar).
  // false = entrega direta (físico/ebook): entrega e só manda a mensagem de fechamento.
  presentePrecisaAgendamento: true,
  mensagemFechamentoEntrega: 'Prontinho, seu presente é seu! 🎁 Aproveite bastante 😊 Qualquer dúvida, é só me chamar aqui.',
  // Presente Recomendado com venda — enviado ao RECOMENDADOR quando o amigo
  // que ele indicou COMPRA (card arrastado para a coluna "Comprou" no CRM).
  premioVenda: 'Um presente especial por recomendar alguém que comprou com a gente',
  arquivoVenda: null,
  linkVenda: null,
  textoVenda: null,
  mensagemVenda: 'Boa notícia, {recomendador}! 🎉 {recomendado}, que você recomendou, fechou com a gente — e por isso preparamos um presente pra você: {premio}. Passa aqui pra retirar! 🎁',
  // Agenda de Marketing — mensagem recorrente automática enviada ao
  // RECOMENDADOR (cliente que indicou) a cada N dias, contados da entrada dele.
  marketingAtivo: false,
  marketingIntervaloDias: 45,
  marketingMensagem: 'Oi {recomendador}! 😊 Aqui é da {empresa}. Passando pra matar a saudade e lembrar que temos novidades esperando por você. Bora conversar? 💬',
  marketingPremio: '',
  marketingArquivo: null,
  marketingLink: null,
  marketingTexto: null,
  // Relatório diário pro GESTOR (WhatsApp) — resumo do funil de recomendados
  // (não respondeu/interagiu/resgatou/agendou/comprou), de hoje + acumulado do
  // mês. Roda sozinho no horário configurado, nos dias marcados.
  relatorioDiarioAtivo: false,
  relatorioDiarioTelefone: null,
  relatorioDiarioHora: '21:00',
  relatorioDiarioDias: ['seg', 'ter', 'qua', 'qui', 'sex', 'sab'],
  // Nome do template aprovado na Meta p/ mandar fora da janela de 24h, na API
  // Oficial (cada empresa pode ter o seu, se o WABA dela não for o mesmo de
  // quem aprovou "relatorio_diario_funil") — em branco usa esse como padrão.
  relatorioDiarioTemplateNome: null,
  // Follow-up automático de disparo em massa: reenvia sozinho, N dias depois,
  // pra quem recebeu mas o WhatsApp nunca confirmou leitura (✓✓ azul) daquele
  // disparo — sem precisar voltar e clicar em nada.
  followupNaoAbriuAtivo: false,
  followupNaoAbriuDias: 3,
  followupNaoAbriuTemplate: '',
  ctaRecomendado: 'Que tal aproveitar e passar pra retirar o seu? 😊',
  mensagemInicialRecomendado: 'Olá {nomeRecomendado}, tudo bem? 😊 Aqui é {vendedor}, da {empresa}. O(a) {recomendador} recomendou você para receber um presente que separamos 🎁 Posso te explicar rapidinho?',
  // Anti-ban: variações da 1ª mensagem ao recomendado. O robô SORTEIA entre as
  // preenchidas (evita mensagem idêntica pra todo mundo = cara de spam). Vazias = ignoradas.
  mensagemInicialRecomendado2: '',
  mensagemInicialRecomendado3: '',
  mensagemAguardandoConfirmacao: 'Prometo que é rapidinho e sem compromisso 😊 Posso te mostrar o que prepararam pra você? 🎁',
  // Recusa explícita ("não quero", "não, obrigado"...) — encerra na hora, sem
  // insistir de novo. Ver comentário em processarMensagemRecomendado.
  mensagemRecusaRecomendado: 'Sem problema, entendo! 😊 Agradeço muito e fico à disposição se quiser saber mais depois. Um abraço!',
  // Modo direto: quando o recomendado responder ao template, o robô NÃO roda o
  // fluxo do presente — manda 1 mensagem curta, avisa o vendedor e passa a conversa
  // pro humano (cai em Conversas). Default OFF (segue o fluxo automático de sempre).
  recomendadoAtendimentoHumano: false,
  recomendadoHumanoMensagem: 'Que bom, {nomeRecomendado}! 😊 Já já um consultor da {empresa} te chama por aqui pra liberar o seu presente. Só um instante 🙌',
  // Quando o modo direto transfere pro atendente:
  // 'antes'  = não roda o fluxo do presente, transfere na hora (comportamento
  //            original, sempre foi assim).
  // 'depois' = entrega o presente normal primeiro (voucher/link/texto de sempre),
  //            e só DEPOIS transfere — deixando a pessoa já com o presente na
  //            mão quando o atendente assumir.
  recomendadoAtendimentoHumanoQuando: 'antes',
  // Pergunta única que o robô faz DEPOIS de entregar o presente, antes de
  // transferir (só no modo 'depois') — a resposta já fica visível pro
  // atendente na conversa. Vazio = transfere direto, sem perguntar nada.
  recomendadoPerguntaChave: null,
  mensagemAntesPresente: '🎉 Boa notícia! Você ganhou {premio}. Aqui está o seu presente 👇',
  gatilhoPresente: 'quero meu presente',
  // Modo emergência: aceita QUALQUER mensagem de um contato novo como gatilho,
  // sem exigir a frase acima — pra quando o anúncio/link não deixa claro o que
  // escrever e mensagens genéricas ("oi", "quero saber mais") ficavam sem
  // resposta nenhuma por não bater com a frase exata. Desligado por padrão.
  gatilhoLivre: false,
  // Desliga o robô por completo pra essa oferta/canal — nenhuma resposta
  // automática, nenhum processamento de fluxo. Só registra a mensagem e avisa
  // quem está atendendo. Pra emergência/evento ao vivo onde um humano assume
  // 100% do atendimento. Desligado (robô ativo normalmente) por padrão.
  botDesligado: false,
  // FUNIL NÃO CLIENTE — segunda porta de entrada, pra quem NÃO comprou (o
  // vendedor oferece um voucher na saída, com um link/QR PRÓPRIO, diferente do
  // Funil Start). Reaproveita o mesmo motor (pede nome, pede contatos, entrega
  // presente), só muda a frase-gatilho, a mensagem de boas-vindas e o presente
  // (faixasBonusNaoCliente — se vazio, usa o presente normal do Funil Start).
  // Desligado por padrão: só quem configurar entra nesse fluxo.
  naoClienteAtivo: false,
  naoClienteGatilho: 'quero meu voucher',
  naoClienteMensagemBoasVindas: 'Oi! Antes de você ir, separamos um presente especial pra você 🎁 Recomendando 5 amigos, você ganha um voucher pra usar numa próxima compra aqui. Posso te contar como funciona?',
  faixasBonusNaoCliente: [{ quantidade: 5, premio: '🎟️ Voucher de 10% de desconto pra usar numa próxima compra', arquivo: null, link: null, texto: '_(Exemplo — defina o desconto/valor real do voucher aqui)_' }],
  // Resto das perguntas da conversa (vendedor, pedir contatos, coleta, validar
  // com o amigo) — textos PRÓPRIOS opcionais pro Funil Não Cliente, pra poder
  // ser mais curto/direto que o Funil Start. Vazio = cai no texto do Start
  // (mesmo campo de sempre), sem precisar duplicar nada pra quem não quiser.
  naoClienteMensagemPedeVendedor: '',
  naoClienteMensagemPedeContatos: '',
  naoClienteMensagemColeta: '',
  naoClienteMensagemValidarAmigo: '',
  // FUNIL BASE (NPS) — disparo em massa pra base de clientes com "de 0 a 10,
  // que nota você daria pra recomendar um amigo". A nota decide o caminho:
  // 0-6 detrator (desculpa + aviso urgente pro gestor), 7-8 neutro (pergunta o
  // motivo, depois agradece e avisa o gestor), 9-10 promotor (presente +
  // reaproveita o mesmo pedido de recomendações do Funil Start). Desligado por
  // padrão. A pergunta em si PRECISA ser um template aprovado na Meta (disparo
  // em massa só funciona na API Oficial — ver iniciarDisparoMassa).
  npsAtivo: false,
  npsTemplateNota: '',
  npsMensagemDetrator: 'Poxa, sentimos muito que sua experiência não tenha sido a que esperávamos. Um de nossos gestores vai entrar em contato com você rapidinho pra resolver isso.',
  npsMensagemNeutroAgradecimento: 'Obrigado pela nota! Pra gente melhorar ainda mais, pode nos contar rapidinho o que faltou pra você dar um 9 ou 10?',
  npsMensagemNeutroFinal: 'Entendido, muito obrigado pelo retorno! Vamos trabalhar pra melhorar, e sentimos muito se não conseguimos atender 100% das suas expectativas.',
  npsMensagemPromotor: 'Que ótimo! Fico muito feliz com isso 🙌 Separamos um presente especial pra te agradecer — é só nos recomendar pra garantir o seu.',
  // Telefone (com DDD) que recebe o alerta de nota baixa/neutra. Vazio = usa o
  // mesmo número de aviso de atendimento humano (numeroAtendente/atendente oficial).
  npsTelefoneGestorEmergencia: '',
  // Opcional (desligado por padrão): também pedir as 5 recomendações pra quem
  // deu nota 7-8 (Neutro), não só pra quem deu 9-10 (Promotor) — cada empresa
  // decide se quer isso. Quando ligado, roda DEPOIS do motivo + aviso ao
  // gestor, sem presente imediato (o presente normal vem no final, igual o
  // Funil Start de sempre).
  npsPedirRecomendacaoNeutro: false,
  // Resto da conversa de pedir recomendação (pede contatos, instrução de
  // coleta, validar com o amigo) — textos PRÓPRIOS opcionais pro Funil Base,
  // mesma regra do Funil Não Cliente: vazio cai no texto do Funil Start
  // (mesmo campo de sempre), sem precisar duplicar nada pra quem não quiser.
  npsMensagemPedeContatos: '',
  npsMensagemColeta: '',
  npsMensagemValidarAmigo: '',
  // Modo de recomendação (ver [[modelo-inbound-recomendacao]]):
  //  'basic'  = o robô dispara pros amigos (atual, padrão).
  //  'full'   = inbound: cliente compartilha link, o amigo é quem chama a gente (ban≈0).
  // No modo API Oficial (whatsappTipo='oficial') o fluxo roda sempre como 'full'.
  modoRecomendacao: 'basic',
  // Basic com CONFIRMAÇÃO: no modo basic, segura o disparo pros amigos até o
  // cliente confirmar que avisou (menos denúncia = menos ban). Lembretes de
  // confirmação com cadência editável (quantos, tempo e texto de cada).
  basicConfirmarAntesDisparo: false,
  basicConfirmMensagem: 'Falta só um passo pra eu chamar seus amigos! 🙌 Dá um alô rápido avisando que a {empresa} vai entrar em contato com eles.\n\n1️⃣ Já avisei → pode chamar eles\n2️⃣ Ainda não avisei\n3️⃣ Me manda um textinho pronto pra eu encaminhar\n\n👇 _Digita o número aqui_ 👇',
  // Opção 3 do menu: texto pronto que o robô manda pro cliente ENCAMINHAR pros amigos (avisar antes).
  basicTextoPronto: 'Oi! 😊 Acabei de te recomendar pra {empresa} e você vai ganhar um presente 🎁 Eles vão te mandar uma mensagem por aqui — é só responder que garante o seu!',
  // Frase que vai LOGO DEPOIS do textinho (opção 3), pra o cliente já saber o próximo
  // passo (responder 1) sem ter que esperar o 1º lembrete.
  basicTextoProntoConfirma: 'Encaminha este textinho acima pros seus amigos 💜\nAssim que enviar, me avisa aqui tá? 😊',
  // Opção 1 do menu: resposta quando o cliente confirma que JÁ avisou (dispara na hora).
  basicConfirmado: 'Perfeito! 🙌 Já estou avisando seus amigos. Muito obrigado(a)!',
  // Opção 2 do menu: resposta quando o cliente diz que ainda NÃO avisou (segue aguardando).
  basicAindaNao: 'Tranquilo, {cliente}! 😊 Sem pressa. Assim que avisar seus amigos, é só me responder *1* (ou "pode mandar") que eu chamo eles na hora 🎁',
  basicConfirmacaoCadencia: [
    { esperaMin: 120, texto: 'Oi {cliente}! 😊 Conseguiu avisar seus amigos? Quando estiver tudo certo, responde *1* (já avisei) que eu chamo eles 🎁' },
    { esperaMin: 1440, texto: 'Oi {cliente}! Seus amigos ainda estão te esperando 🎁 Avisa eles e responde *1* (já avisei).' },
    { esperaMin: 4320, texto: 'Oi {cliente}! Última lembrança 🙌 É só avisar os amigos e responder *1* (já avisei) que eu libero os presentes deles.' }
  ],
  basicSemConfirmacao: 'nao_envia', // 'nao_envia' (seguro) | 'envia' (dispara mesmo sem confirmar, após a cadência)
  modoAtendimento: 'oficial', // 'oficial' (sempre a mesma pessoa) | 'carrossel' (revezamento entre a equipe online)
  // Intervalo (min) entre entregar o presente e perguntar se quer o próximo prêmio.
  // Evita encavalar essa pergunta com o aviso de "avise seus amigos" (o cliente
  // respondia "ok" e o robô achava que era "sim" pra próxima faixa).
  intervaloProximaFaixaMin: 1,
  // Espera (min) depois do "muito obrigado" antes de mandar o menu "avisar os amigos"
  // (1/2/3), pra dar tempo do cliente realmente avisar as amigas que recomendou.
  avisarConfirmDelayMin: 2,
  // Número de WhatsApp da empresa (só dígitos) — usado pra montar o link que o
  // cliente encaminha no modo Full (o amigo toca e chama ESTE número).
  numeroWhatsapp: '',
  // Textos do modo Full (editáveis; padrão abaixo):
  fullMensagemAvisoInicial: 'Antes de começar, deixa eu te explicar 😊 Pra ganhar seu presente são *2 passinhos rápidos* 🎁\n\n1️⃣ Você me manda os contatos dos amigos\n2️⃣ Eu te mando uma mensagem pronta pra você encaminhar pra eles\n\nAssim que completar, seu presente é liberado na hora! Bora? 🚀',
  fullMensagemPasso2: 'Show, {nomeRecomendado}! 🙌 Falta só o *passo 2*: encaminhe a mensagem abaixo para os amigos que você recomendou. Assim que enviar, me manda um *"enviei"* aqui que eu libero seu presente 🎁',
  fullMensagemEncaminhar: 'Oi! 😊 Eu te recomendei pra {empresa} e você ganhou um presente 🎁 É só tocar no link aqui pra resgatar o seu:',
  // Cadência de cobrança do "enviei" no Full: se o cliente não confirmar que
  // encaminhou, o robô insiste (você define quantos, o tempo e o texto de cada).
  fullConfirmacaoCadencia: [
    { esperaMin: 120, texto: 'Oi {cliente}! 😊 Conseguiu encaminhar a mensagem pros amigos? Assim que enviar, me responde *"enviei"* que eu solto seu presente 🎁' },
    { esperaMin: 1440, texto: 'Oi {cliente}! Seu presente está reservado 🎁 É só encaminhar a mensagem pros amigos e me responder *"enviei"*.' },
    { esperaMin: 4320, texto: 'Oi {cliente}! Última lembrança 🙌 Encaminha a mensagem pros amigos e me responde *"enviei"* que eu libero seu presente na hora.' }
  ],

  // ===== Conversa do CLIENTE (quem recomenda) — editável =====
  mensagemPedeNome: 'Pra começar, qual é o seu nome?',
  // Follow-up — Sem resposta (Cliente): quando o cliente nunca responde ao
  // "qual é o seu nome?", o robô insiste (via API Oficial, categoria utilidade).
  // Vazio = não manda nenhum (opt-in, precisa ser configurado no CRM).
  cadenciaFollowupClienteInicial: [],
  // Follow-up — Sem resposta (Cliente): quando o cliente já deu o nome mas
  // trava em "coletando_contatos" (pedimos as indicações e ele some sem
  // mandar nenhuma). Mesma lógica opt-in — vazio não manda nada.
  cadenciaFollowupClienteContatos: [],
  mensagemPedeVendedor: 'Prazer, {nome}! E me diz, quem te atendeu hoje?',
  mensagemPedeContatos: 'Show! Agora me envie o contato dos seus amigos para você receber {premio}.',
  mensagemColeta: 'Me envie {quantidade} recomendações e já garanta seu presente.\n\nVocê pode mandar o contato direto da sua agenda. Então, qual é a primeira pessoa que vem na sua mente?\nLembrando que ela também vai ganhar um presente nosso 🎁',
  // Aviso enviado ao recomendador logo após receber o presente, pedindo que
  // ele avise os amigos recomendados. Editável no painel ("Validar com o amigo").
  // Vazio = não envia.
  mensagemValidarAmigo: 'Só uma coisa importante: avise seus amigos que vamos entrar em contato com eles em breve, combinado? Assim eles já esperam nossa mensagem 😉',

  // ===== Follow-up do RECOMENDADOR (cliente que indicou) =====
  // Lembretes automáticos pedindo que ele avise os amigos. Menu numerado
  // (1 já avisei / 2 ainda não / 3 me manda um texto pronto). Editável no painel.
  followupRecomendadorAtivo: false,
  // Espera de cada lembrete (em minutos), contada do fim da recomendação.
  // Padrão: 1 dia, 3 dias, 7 dias.
  cadenciaFollowupRecomendador: [{ esperaMin: 1440 }, { esperaMin: 4320 }, { esperaMin: 10080 }],
  followupRecomendadorMensagem: 'Oi {cliente}! 😊 Passando pra lembrar: você já avisou seus amigos que a {empresa} vai entrar em contato com eles?\n\n1️⃣ Sim, já avisei\n2️⃣ Ainda não\n3️⃣ Me manda um textinho pronto pra eu enviar\n\n👇 _Digita o número aqui_ 👇',
  followupJaAvisei: 'Perfeito, muito obrigado(a)! 🙌 Isso ajuda bastante — assim seus amigos já esperam a nossa mensagem.',
  followupAindaNao: 'Sem problema! 😉 Quando puder, dá um alô pra eles avisando. Assim eles recebem nosso contato numa boa. Obrigado(a)!',
  followupTextoPronto: 'Oi! 😊 Acabei de te recomendar pra {empresa} e você vai ganhar um presente 🎁 Eles vão te chamar aqui no WhatsApp, pode responder tranquilo!',
  // Textos do 2º e 3º lembretes (opcionais). Vazio = repete o texto do 1º.
  followupRecomendadorMensagem2: 'Oi {cliente}! 😊 Só passando de novo: conseguiu avisar seus amigos que a {empresa} vai chamar eles?\n\n1️⃣ Sim, já avisei\n2️⃣ Ainda não\n3️⃣ Me manda um textinho pronto pra eu enviar\n\n👇 _Digita o número aqui_ 👇',
  followupRecomendadorMensagem3: 'Oi {cliente}! 😊 Última passadinha aqui 🙌 Já deu aquele alô pros amigos que você recomendou?\n\n1️⃣ Sim, já avisei\n2️⃣ Ainda não\n3️⃣ Me manda um textinho pronto pra eu enviar\n\n👇 _Digita o número aqui_ 👇',

  // ===== Atendimento pós-fluxo: responde dúvidas do cliente com as infos do
  // negócio (endereço, horário, site...). Usa IA (Claude) com as infos abaixo. =====
  infoAtendimentoAtivo: false,
  infoEndereco: '',
  infoHorario: '',
  infoSite: '',
  infoInstagram: '',
  infoTelefone: '',
  infoEmail: '',
  infoOutras: '',

  // Follow-up — Sem resposta (Recomendado): amigo indicado que nunca respondeu.
  // Editável no CRM em "Follow-up — Sem resposta" → Recomendado. Vazio = não manda nenhum.
  cadenciaFollowupRecomendado: [
    { esperaMin: 1440, texto: 'Olá! 😊 Passei só pra lembrar que o presente recomendado pra você continua disponível 🎁 Posso te explicar?' }
  ],
  tempoEsperaConversaoMin: 60,
  tempoFollowupMin: 30,
  // Anti-ban: intervalo ALEATÓRIO (minutos) entre um recomendado e o próximo,
  // pra não disparar todos juntos (rajada). Cada envio sai espaçado e embaralhado.
  recomendadoGapMinMin: 3,
  recomendadoGapMaxMin: 8,
  // Humanização: mostra "digitando..." antes de cada mensagem e dá um respiro
  // entre mensagens seguidas (parece gente, ajuda anti-ban). NÃO muda o texto
  // nem a cadência dos lembretes. false = desliga.
  humanizarDigitacao: true,
  humanizarMaxSeg: 4,

  // ===== Fluxo pós-presente (todos editáveis no painel, na sequência) =====
  // Opt-out (descadastro) — anti-ban: saída fácil desvia a denúncia.
  mensagemOptOut: 'Tudo bem! 🙏 Não vou mais te enviar mensagens. Se um dia mudar de ideia, é só chamar aqui. Obrigado(a)!',
  // Mensagem de CONEXÃO enviada logo após o presente, ANTES do menu — dá um
  // respiro e engaja (a pessoa responde) antes de perguntar o que ela quer fazer.
  // Vazio = pula (manda o menu direto, como antes).
  posMensagemConexao: 'E aí, gostou? 😍',
  menuAposReacaoMin: 1, // se a pessoa não responder, manda o menu depois de X min
  posMenuPrincipal: `🎉 *Prontinho!*\n\nEspero que você goste do presente 😊\nO(a) {recomendador} vai ficar feliz de saber que você recebeu.\n\nAgora é só escolher o que prefere 👇\n\n🟢 *1* — Quero usar meu presente\n🟡 *2* — Vou usar depois\n⚪ *3* — Tenho uma dúvida\n🚫 *0* — Não quero receber mensagens\n\n👇 _Digita o número aqui_ 👇`,
  posLinkAgendamento: 'Perfeito! 😊 É só escolher o melhor horário pra você aqui:',
  posPerguntaPeriodo: `Perfeito! 😊 Vamos combinar sua visita.\n\nQual período fica melhor pra você?\n\n*1* — Manhã ☀️\n*2* — Tarde 🌤️\n*3* — Noite 🌙\n\n👇 _Digita o número aqui_ 👇`,
  posPerguntaDia: 'Ótimo! Agora escolha o melhor dia 📅',
  // Dias da semana que a empresa NÃO atende (0=domingo, 1=segunda ... 6=sábado).
  // Esses dias não aparecem na lista de agendamento. Padrão: atende todos.
  diasFechados: [],
  posConfirmacaoAgendamento: `🎉 *Tudo certo!*\n\nSua visita foi reservada:\n📅 {dia} — período da {periodo}\n\nNossa equipe vai confirmar com você pertinho do dia. Vai ser um prazer te receber! 😊`,
  // Além de mandar a confirmação pro cliente, avisa o atendente/dono no WhatsApp
  // (mesmo número de 'numeroAtendente') que um agendamento acabou de entrar. Default OFF.
  avisoAgendamentoAtivo: false,
  posConfirmacaoCheck: 'Oi {nomeRecomendado}! 😊 Conseguiu confirmar seu agendamento? Se ficou alguma dúvida, é só me chamar aqui 👍',
  posMenuDepois: `Sem problemas! 😊 Seu presente continua reservado pra você.\n\nComo prefere fazer?\n\n🟢 *1* — Deixar uma data reservada\n🟡 *2* — Receber um lembrete depois\n🚫 *0* — Não quero receber mensagens\n\n👇 _Digita o número aqui_ 👇`,
  posLembrete: 'Sem problema! 😊 Te chamo novamente daqui {prazo} dias pra você usar seu presente. Até lá! 👋',
  // Prazo (em dias) que a mensagem acima promete — e também usado de verdade
  // pra agendar o lembrete (ver finalizarAgendamentoRec/menu_depois), pra
  // nunca ficar dizendo um prazo e cumprindo outro.
  posLembretePrazoDias: 30,
  // Mensagem enviada quando o prazo do lembrete acima realmente chega. Não é
  // mais um menu numerado (1/2/3) — a resposta esperada é livre ou por botão
  // de Resposta Rápida do próprio template Oficial (ex.: "Quero saber mais" /
  // "Não quero, obrigado" — reconhecidos por respostaEhPositiva/Negativa, ver
  // etapa 'aguardando_resposta_lembrete_depois'). No modo Oficial isso quase
  // sempre cai FORA da janela de 24h (dias depois!), então precisa de um
  // template aprovado — campo dedicado oficialTemplateLembreteDepois, na
  // própria tela "Conversa do Recomendado". Sem template configurado no
  // oficial, o lembrete não sai (mesma regra de sempre — ver sendTextOuTemplate).
  posLembreteMensagem: `Oi {nomeRecomendado}! 😊 Faz um tempinho que você recebeu um presente de {recomendador} e me pediu pra te chamar de novo.\n\nQuer aproveitar e já agendar seu horário pra usar? 🎁`,
  posMenuDuvidas: `Claro! Sobre o que você gostaria de saber?\n\n*1* — Como funciona o presente?\n*2* — Qual a validade?\n*3* — Onde fica a empresa?\n*4* — Horários de atendimento\n*5* — Falar com um atendente\n🚫 *0* — Não quero receber mensagens\n\n👇 _Digita o número aqui_ 👇`,
  faqComoFunciona: 'Seu presente é: {premio}. É só apresentar essa mensagem quando vier nos visitar 😊',
  faqValidade: 'É por tempo limitado, então recomendo aproveitar logo! 😉 Qualquer detalhe, nossa equipe te ajuda.',
  enderecoEmpresa: '',
  horariosEmpresa: '',
  posAtendente: 'Claro! 😊 Já estou chamando um atendente pra falar com você por aqui. É só aguardar um pouquinho.',
  // Número (só dígitos, com DDD) que RECEBE o aviso quando alguém pede atendimento
  // humano. Vazio = não avisa por WhatsApp (o alerta visual no painel sempre acontece).
  numeroAtendente: '',
  linkAgendamento: '',

  etapasKanban: [
    { id: 'recebeu_mensagem', nome: 'Recebeu Mensagem' },
    { id: 'recebeu_premio', nome: 'Recebeu o Prêmio' },
    { id: 'agendou', nome: 'Agendou' },
    { id: 'comprou', nome: 'Comprou' },
    { id: 'nao_respondeu', nome: 'Não respondeu' },
    { id: 'nao_tem_interesse', nome: 'Não tem interesse' }
  ],

  // Colunas FIXAS do funil do CLIENTE (recomendador), no início do Kanban.
  // Só o "nome" (rótulo exibido) é editável no painel — os ids são fixos porque
  // o código usa eles pra saber em qual etapa cada cliente está (iniciou/deu_nome/
  // recomendou/recebeu_premio); por isso não entram no editor de "Etapas do
  // Pipeline" (que permite criar/excluir/reordenar) e vivem numa lista separada.
  etapasKanbanCliente: [
    { id: 'cli_iniciou', nome: '🚪 Iniciou (leu o QR)' },
    { id: 'cli_deu_nome', nome: '✍️ Deu o nome' },
    { id: 'cli_recomendou', nome: '✅ Recomendou' },
    { id: 'cli_recebeu_premio', nome: '🎁 Recebeu o Prêmio' }
  ],

  // Script de vendas — roteiro por fase da negociação, pro atendente ler/copiar
  // enquanto conversa no WhatsApp (painel lateral em Conversas). Vazio até o gestor
  // preencher; sem exemplo pré-pronto pra não confundir com script de outra empresa.
  // 'scriptVendas' (ANTIGO, sem o 's' final) era uma lista plana de fases, sem nome —
  // mantido só por compatibilidade com contas que já tinham preenchido antes de
  // existir 'scriptsVenda' (NOVO): uma lista de scripts NOMEADOS (ex: um por
  // template/campanha), cada um com suas próprias fases. Ver carregarScriptConteudo()
  // no painel e carregarScriptVendas() em conversas.html pra como migra sozinho.
  scriptVendas: [],
  scriptsVenda: [], // [{ id, nome, fases: [{titulo, texto}] }]

  // Agente de I.A. que conduz a conversa pelo Script de vendas (pra quem
  // respondeu um disparo em massa e não tem sessão de cliente/recomendado
  // nenhuma) — manda até 3 mensagens seguindo as fases do script escolhido
  // e depois chama um atendente de verdade. Default OFF, por oferta.
  scriptAgenteAtivo: false,

  // Rede de lojas: pergunta mandada quando 2+ ofertas estão ativas e ninguém
  // resolveu ainda qual loja é o contato (nenhuma frase-gatilho específica bateu).
  // É sobre a empresa toda (não uma oferta), por isso fica aqui e não dentro de
  // uma oferta — {opcoes} é substituído pela lista numerada das lojas ativas.
  mensagemEscolhaOferta: 'Antes de continuar, me diz qual loja você prefere:\n{opcoes}\n\nResponda só com o número 😉'
};

// ============================================================
// MÚLTIPLAS OFERTAS. Uma empresa pode ter mais de um lançamento/evento rodando
// no mesmo número de WhatsApp/login, cada um com mensagens, prêmios, templates,
// Kanban e frase-gatilho 100% independentes. A oferta marcada como
// `ofertaAtivaPadrao` fica sempre espelhada nos campos de topo de `configuracao`
// (getEmpresaById NÃO muda) — é ela que o robô usa quando a mensagem não bate
// com a frase-gatilho de nenhuma outra oferta ativa. As demais ofertas (dentro
// de `configuracao.ofertas`) já respondem normalmente se estiverem `ativa` e
// com a própria frase configurada — ver ehGatilhoPresenteQualquerOferta,
// resolverOfertaSilenciosa e o menu de desambiguação em tratarWebhook (quando
// 2+ ofertas estão ativas e a mensagem não bate com frase nenhuma).
// ============================================================

// Campos de OPERAÇÃO/CONEXÃO da empresa — nunca entram dentro de uma oferta,
// continuam soltos em `configuracao` de topo (compartilhados entre ofertas).
const CAMPOS_OPERACAO_EMPRESA = new Set([
  'vendedores', 'numeroWhatsapp', 'numeroAtendente', 'linkAgendamento',
  'diasFechados', 'enderecoEmpresa', 'horariosEmpresa',
  'infoAtendimentoAtivo', 'infoEndereco', 'infoHorario', 'infoSite', 'infoInstagram',
  'infoTelefone', 'infoEmail', 'infoOutras',
  'recomendadoGapMinMin', 'recomendadoGapMaxMin', 'humanizarDigitacao', 'humanizarMaxSeg',
  'intervaloProximaFaixaMin', 'avisarConfirmDelayMin', 'menuAposReacaoMin',
  'modoRecomendacao', 'nichos', 'numeroConectado', 'numeroDemo', 'mensagemEscolhaOferta',
  'relatorioDiarioAtivo', 'relatorioDiarioTelefone', 'relatorioDiarioHora', 'relatorioDiarioDias', 'relatorioDiarioTemplateNome'
  // 'nome' SAIU daqui de propósito — cada oferta (lançamento) roda com nome
  // próprio (usa a variável {empresa} nas mensagens), não é um dado da empresa
  // como um todo. Bug real: editar o nome numa oferta mudava em todas, porque
  // esse campo caía do lado "compartilhado" por engano. Agora vai junto dos
  // campos de PRODUTO (CAMPOS_PRODUTO_OFERTA, abaixo) — cada oferta guarda o
  // seu; a oferta marcada "padrão" (ofertaAtivaPadrao) continua espelhando pro
  // topo, que é o que o robô lê quando ainda não sabe qual oferta é (ver
  // POST /minha-config, linha do Object.assign com ofertaAtivaPadrao).
]);
// Campos de PRODUTO — tudo que descreve o lançamento em si (mensagens, prêmios,
// cadências, Kanban, script de vendas, templates da Meta). Vive dentro de cada oferta.
const CAMPOS_PRODUTO_OFERTA = new Set([
  ...Object.keys(EMPRESA_PADRAO).filter(k => !CAMPOS_OPERACAO_EMPRESA.has(k)),
  'oficialTemplateRecomendado', 'oficialTemplateInsistencia',
  'oficialTemplateFollowupCliente', 'oficialTemplateConvite',
  'oficialTemplateVenda', 'oficialTemplateMarketing', 'oficialTemplateClienteInicial',
  'oficialTemplateClienteContatos'
]);
// Gera um id de oferta a partir do nome (reaproveita o slugify de nichos) + sufixo
// aleatório curto — evita colisão sem precisar de contador/corrida entre criações.
function gerarIdOferta(nome) {
  const base = slugNicho(nome) || 'oferta';
  return `${base.slice(0, 30)}-${Math.random().toString(36).slice(2, 6)}`;
}
// Mescla uma oferta com os defaults do EMPRESA_PADRAO — mesmo padrão de merge
// que getEmpresaById já usa hoje, só que escopado a uma oferta específica.
function mesclarOfertaComPadrao(oferta) {
  return { ...EMPRESA_PADRAO, ...(oferta || {}) };
}

// Configuração especial para empresa de teste — faixa 1 com apenas 1 recomendação
const EMPRESA_TESTE_CONFIG = {
  ...EMPRESA_PADRAO,
  nome: 'PDN Teste',
  faixasBonus: [
    { quantidade: 1, premio: 'Prêmio de teste — 1 recomendação', arquivo: null, link: null, texto: null }
  ],
  tempoEsperaConversaoMin: 1
};

// Busca uma empresa pelo id, devolvendo a config (padrão + personalizações)
// já com o id e as credenciais Z-API próprias anexadas. Retorna null se não
// existir.
async function getEmpresaById(empresaId) {
  const snap = await EMPRESAS_COL().doc(empresaId).get();
  if (!snap.exists) return null;
  const data = snap.data();
  const cfg = data.configuracao
    ? { ...EMPRESA_PADRAO, ...data.configuracao }
    : { ...EMPRESA_PADRAO, nome: data.nome };
  return {
    ...cfg,
    id: snap.id,
    whatsappTipo: data.whatsappTipo || 'zapi',
    zapiInstanceId: data.zapiInstanceId || null,
    zapiToken: data.zapiToken || null,
    zapiClientToken: data.zapiClientToken || null,
    oficialPhoneId: data.oficialPhoneId || null,
    oficialToken: data.oficialToken || null,
    oficialVerifyToken: data.oficialVerifyToken || null,
    oficialWabaId: data.oficialWabaId || null,
    // App Secret do app da Meta DESTA empresa — cada empresa pode ter seu próprio
    // app (Phone Number ID/Token/WABA diferentes), então o App Secret também
    // precisa ser por empresa, nunca uma env var global (ver assinaturaMetaValida).
    oficialAppSecret: data.oficialAppSecret || null,
    // Evolution (iFinZap) — ver evolutionDaEmpresa.
    evolutionUrl: data.evolutionUrl || null,
    evolutionInstance: data.evolutionInstance || null,
    evolutionApikey: data.evolutionApikey || null,
    evolutionWebhookToken: data.evolutionWebhookToken || null,
    // Templates oficiais: preferem o valor salvo na `configuracao` (editável no CRM,
    // junto de cada mensagem) e caem pro campo de topo (salvo no painel novo) — assim
    // dá pra configurar nos DOIS lugares sem quebrar quem já salvou no painel novo.
    oficialTemplateRecomendado: cfg.oficialTemplateRecomendado || data.oficialTemplateRecomendado || null,
    // Templates oficiais por tipo de mensagem (vazio = usa texto livre, só entrega em 24h).
    oficialTemplateInsistencia: cfg.oficialTemplateInsistencia || data.oficialTemplateInsistencia || null,
    oficialTemplateFollowupCliente: cfg.oficialTemplateFollowupCliente || data.oficialTemplateFollowupCliente || null,
    oficialTemplateConvite: cfg.oficialTemplateConvite || data.oficialTemplateConvite || null,
    oficialTemplateClienteInicial: cfg.oficialTemplateClienteInicial || data.oficialTemplateClienteInicial || null,
    oficialTemplateClienteContatos: cfg.oficialTemplateClienteContatos || data.oficialTemplateClienteContatos || null,
    // Template pras notificações INTERNAS (avisar atendente, novo agendamento,
    // lembrete de retorno) — não é mensagem pro cliente, é aviso pro
    // dono/atendente. Some sem template configurado quando o número dele não
    // falou com a gente há mais de 24h (ver enviarSemLog).
    oficialTemplateAvisoInterno: cfg.oficialTemplateAvisoInterno || data.oficialTemplateAvisoInterno || null,
    // Template pro lembrete de "vou usar depois" (ver posLembretePrazoDias) —
    // sempre cai fora da janela de 24h (é dias depois), então precisa desse
    // template aprovado configurado, senão o lembrete não sai.
    oficialTemplateLembreteDepois: cfg.oficialTemplateLembreteDepois || data.oficialTemplateLembreteDepois || null,
    // Pré-pago (só cobra quando prepagoAtivo = true).
    prepagoAtivo: !!data.prepagoAtivo,
    saldoCentavos: data.saldoCentavos || 0,
    precoMktCentavos: data.precoMktCentavos != null ? data.precoMktCentavos : PRECO_MKT_PADRAO,
    precoUtilCentavos: data.precoUtilCentavos != null ? data.precoUtilCentavos : PRECO_UTIL_PADRAO,
    // Múltiplas ofertas: sem isso o robô (que só enxerga o objeto devolvido aqui,
    // não o doc bruto) não tem como saber se deve rotear por oferta.
    ofertasHabilitado: !!data.ofertasHabilitado
  };
}

async function getEmpresa() {
  // Se há uma empresa ativa no contexto (multi-tenant), usa ela.
  const ctx = tenantContext.getStore();
  if (ctx && ctx.empresa) return ctx.empresa;

  // Fallback: PDN (comportamento de hoje, sem contexto).
  const snap = await EMPRESAS_COL().doc(EMPRESA_ID_PDN).get();
  if (snap.exists && snap.data().configuracao) {
    return { ...EMPRESA_PADRAO, ...snap.data().configuracao };
  }
  const snapDemo = await EMPRESA_DOC().get();
  if (!snapDemo.exists) {
    await EMPRESA_DOC().set(EMPRESA_PADRAO);
    return { ...EMPRESA_PADRAO };
  }
  return snapDemo.data();
}

async function getSessao(telefone) {
  const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
  if (!snap.exists) {
    const novaSessao = {
      etapa: 'aguardando_nome',
      clienteNome: null,
      vendedorNome: null,
      contatos: [],
      criadoEm: new Date().toISOString()
    };
    await SESSOES_COL().doc(chaveSessao(telefone)).set(novaSessao);
    return novaSessao;
  }
  return snap.data();
}

async function saveSessao(telefone, sessao) {
  await SESSOES_COL().doc(chaveSessao(telefone)).set(sessao, { merge: true });
}

async function resetSessao(telefone) {
  await SESSOES_COL().doc(chaveSessao(telefone)).delete();
}

// ============================================================
// CRM KANBAN — leads recomendados (coleção "leads")
// ============================================================

async function criarLead({ nomeRecomendado, telefoneRecomendado, nomeRecomendador, telefoneRecomendador, vendedor, empresaId }) {
  const empresa = await getEmpresa();
  const etapas = (empresa.etapasKanban && empresa.etapasKanban.length > 0)
    ? empresa.etapasKanban
    : EMPRESA_PADRAO.etapasKanban;
  const etapaInicial = etapas[0].id;

  const lead = {
    nomeRecomendado: nomeRecomendado || 'Contato sem nome',
    telefoneRecomendado: telefoneRecomendado || null,
    nomeRecomendador: nomeRecomendador || null,
    telefoneRecomendador: telefoneRecomendador || null,
    vendedor: vendedor || null,
    empresaId: empresaId || null,
    // Rede de lojas: de qual oferta (loja) é este lead — resolvido no fluxo
    // (webhook) e carimbado em `empresa.ofertaId` via aplicarOferta(). Null pra
    // quem não usa múltiplas ofertas, sem mudar nada do comportamento de hoje.
    ofertaId: empresa.ofertaId || null,
    etapa: etapaInicial,
    bonusPago: false,
    criadoEm: new Date().toISOString(),
    historico: [{ etapa: etapaInicial, em: new Date().toISOString() }]
  };
  const ref = await LEADS_COL().add(lead);
  return { id: ref.id, ...lead };
}

async function getLeadsPorEmpresa(empresaId) {
  const snap = await LEADS_COL().where('empresaId', '==', empresaId).orderBy('criadoEm', 'desc').get();
  const leads = [];
  snap.forEach(doc => leads.push({ id: doc.id, ...doc.data() }));
  return leads;
}

async function atualizarLead(id, dados) {
  const ref = LEADS_COL().doc(id);
  const snap = await ref.get();
  if (!snap.exists) return null;

  const atual = snap.data();
  const atualizado = { ...atual, ...dados };

  if (dados.etapa && dados.etapa !== atual.etapa) {
    atualizado.historico = [...(atual.historico || []), { etapa: dados.etapa, em: new Date().toISOString() }];
  }

  await ref.set(atualizado, { merge: true });
  return { id, ...atualizado };
}

// ============================================================
// HELPERS DE ENVIO — Z-API
// ============================================================

function zapiHeaders(cfg) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.clientToken && cfg.clientToken !== 'COLOQUE_SEU_CLIENT_TOKEN_AQUI') {
    headers['Client-Token'] = cfg.clientToken;
  }
  return headers;
}

// Upload de mídia (data URI) pra Meta Cloud API — devolve o media id.
async function metaUploadMedia(cfg, buffer, mimetype, filename) {
  const FormData = require('form-data');
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', buffer, { filename: filename || 'arquivo', contentType: mimetype });
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${cfg.phoneId}/media`;
  const resp = await axios.post(url, form, {
    headers: { ...form.getHeaders(), 'Authorization': `Bearer ${cfg.token}` }
  });
  return resp.data && resp.data.id;
}

// Caminho INVERSO: baixa uma mídia que o CLIENTE mandou pra gente (foto, áudio,
// vídeo, documento) e sobe pro nosso Storage — pra guardar um link permanente
// (o link que a Meta dá expira em minutos) e o painel conseguir exibir depois.
// ============================================================
// ARQUIVOS NO PRÓPRIO BANCO (substitui o Firebase Storage)
// O Storage do projeto antigo ficou bloqueado (cobrança inadimplente) e o
// projeto novo não tem Storage sem plano pago. Guardamos o arquivo no
// Firestore em pedaços de ~700KB (limite de 1MB por documento) e o site
// entrega por /arquivo/:id/:nome. O id é aleatório (link não adivinhável,
// igual era o link assinado do Storage).
// ============================================================
const ARQUIVOS_COL = () => db.collection('arquivos');
const ARQUIVOS_PARTES_COL = () => db.collection('arquivos_partes');
const TAM_PARTE_ARQUIVO = 700 * 1024;
async function salvarArquivo(nomeArquivo, buffer, mimetype) {
  const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
  const ref = ARQUIVOS_COL().doc();
  const partes = Math.max(1, Math.ceil(buffer.length / TAM_PARTE_ARQUIVO));
  for (let i = 0; i < partes; i++) {
    await ARQUIVOS_PARTES_COL().doc(`${ref.id}_${i}`).set({
      arquivoId: ref.id, indice: i,
      dados: buffer.subarray(i * TAM_PARTE_ARQUIVO, (i + 1) * TAM_PARTE_ARQUIVO)
    });
  }
  await ref.set({ nome: nomeArquivo, mimetype: mimetype || 'application/octet-stream', tamanho: buffer.length, partes, criadoEm: new Date().toISOString() });
  const nomeUrl = encodeURIComponent(String(nomeArquivo).split('/').pop().replace(/[^\w.\-]/g, '_'));
  return `${base}/arquivo/${ref.id}/${nomeUrl}`;
}
// Cache em memória pra não reler o banco a cada vez que o WhatsApp/painel
// busca a mesma imagem (cota de leituras).
const _cacheArquivos = new Map();
let _cacheArquivosBytes = 0;
app.get('/arquivo/:id/:nome?', async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return res.status(404).end();
    let item = _cacheArquivos.get(id);
    if (!item) {
      const meta = await ARQUIVOS_COL().doc(id).get();
      if (!meta.exists) return res.status(404).end();
      const m = meta.data();
      const bufs = [];
      for (let i = 0; i < (m.partes || 1); i++) {
        const p = await ARQUIVOS_PARTES_COL().doc(`${id}_${i}`).get();
        if (!p.exists) return res.status(404).end();
        bufs.push(Buffer.from(p.data().dados));
      }
      item = { mimetype: m.mimetype, buf: Buffer.concat(bufs) };
      _cacheArquivos.set(id, item);
      _cacheArquivosBytes += item.buf.length;
      while (_cacheArquivosBytes > 80 * 1024 * 1024 && _cacheArquivos.size > 1) {
        const [k, v] = _cacheArquivos.entries().next().value;
        _cacheArquivos.delete(k); _cacheArquivosBytes -= v.buf.length;
      }
    }
    res.set('Content-Type', item.mimetype);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(item.buf);
  } catch (e) {
    console.error('[ARQUIVO] erro ao servir:', e.message);
    res.status(500).end();
  }
});

async function baixarMidiaMetaEUpload(cfg, mediaId, empresaId) {
  try {
    const info = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/${mediaId}`, {
      headers: { Authorization: `Bearer ${cfg.token}` }, timeout: 8000
    });
    const { url: urlTemporaria, mime_type } = info.data || {};
    if (!urlTemporaria) return null;
    const resp = await axios.get(urlTemporaria, {
      headers: { Authorization: `Bearer ${cfg.token}` }, responseType: 'arraybuffer', timeout: 15000
    });
    const ext = (mime_type || '').split('/')[1]?.split(';')[0] || 'bin';
    const nomeArquivo = `conversas-recebidas/${empresaId}/${Date.now()}_${mediaId}.${ext}`;
    const urlPermanente = await salvarArquivo(nomeArquivo, Buffer.from(resp.data), mime_type || 'application/octet-stream');
    return { url: urlPermanente, mimetype: mime_type };
  } catch (e) {
    console.warn('[MIDIA-RECEBIDA] falha ao baixar da Meta:', e.response ? JSON.stringify(e.response.data).slice(0, 160) : e.message);
    return null;
  }
}

// Mesma ideia, mas pro canal Z-API: ali a mídia que o cliente manda já chega com
// uma URL direta no corpo do webhook (não precisa de um passo de "resolver o
// media id" como na Meta) — mas baixamos e subimos pro nosso Storage do mesmo
// jeito, pra ter um link permanente (a URL que a Z-API dá não é garantida pra
// sempre) e o painel conseguir exibir. Antes disso essas mensagens eram
// registradas só como o rótulo genérico ("🎤 Áudio"), sem link nenhum.
async function baixarMidiaZapiEUpload(urlOrigem, empresaId, mimetypeSugerido) {
  try {
    if (!urlOrigem) return null;
    const resp = await axios.get(urlOrigem, { responseType: 'arraybuffer', timeout: 15000 });
    const mimetype = resp.headers['content-type'] || mimetypeSugerido || 'application/octet-stream';
    const ext = (mimetype || '').split('/')[1]?.split(';')[0] || 'bin';
    const nomeArquivo = `conversas-recebidas/${empresaId}/${Date.now()}_zapi.${ext}`;
    const urlPermanente = await salvarArquivo(nomeArquivo, Buffer.from(resp.data), mimetype);
    return { url: urlPermanente, mimetype };
  } catch (e) {
    console.warn('[MIDIA-RECEBIDA] falha ao baixar da Z-API:', e.response ? JSON.stringify(e.response.data).slice(0, 160) : e.message);
    return null;
  }
}

// Ritmo humano por telefone: guarda até quando a janela do último envio vai,
// pra ESPAÇAR mensagens seguidas (não chegar tudo junto = cara de robô/rajada).
const _ritmoEnvio = {};
// Calcula os delays (em SEGUNDOS) que a Z-API usa pra mostrar "digitando..."
// (delayTyping) e pra segurar a vez de mensagens seguidas (delayMessage).
// NÃO altera o texto nem a cadência — é puro tempo. Tudo offloadado pra Z-API.
function delaysHumanos(phone, message) {
  const ctx = tenantContext.getStore();
  const empresa = ctx && ctx.empresa;
  if (empresa && empresa.humanizarDigitacao === false) return null; // desligado
  const maxSeg = Math.max(1, (empresa && empresa.humanizarMaxSeg) || 4);
  const len = (message || '').length;
  // "digitando..." proporcional ao tamanho do texto, com teto + pequena variação
  let typingSeg = Math.min(maxSeg, Math.max(1, Math.round(1 + len / 45)));
  if (Math.random() < 0.5) typingSeg = Math.min(15, typingSeg + 1);
  const agora = Date.now();
  const inicio = Math.max(agora, _ritmoEnvio[phone] || 0);
  const delayMessageSeg = Math.min(15, Math.max(0, Math.round((inicio - agora) / 1000)));
  // reserva a janela deste envio, pro próximo sair depois (respiro entre mensagens)
  _ritmoEnvio[phone] = inicio + typingSeg * 1000 + 700 + Math.floor(Math.random() * 800);
  // limpeza leve pra não crescer pra sempre
  if (Object.keys(_ritmoEnvio).length > 800) {
    for (const k in _ritmoEnvio) { if (_ritmoEnvio[k] < agora) delete _ritmoEnvio[k]; }
  }
  return { delayTyping: typingSeg, delayMessage: delayMessageSeg };
}

// Cache de números já resolvidos (não bater no Z-API a cada envio).
const _numeroCanonicoCache = new Map();

// Buffer em memória dos últimos callbacks de STATUS/ENTREGA da Z-API (webhook "Ao
// enviar" / DeliveryCallback). Guarda por messageId pra o "Teste de entrega" mostrar
// na tela o motivo REAL de não entregar (campo error), sem precisar ler log.
const _statusCallbacks = new Map(); // messageIdUPPER -> { recebidoEm, body }
function guardarStatusCallback(body) {
  const mid = body.messageId || body.id || (Array.isArray(body.ids) && body.ids[0]);
  if (!mid) return;
  _statusCallbacks.set(String(mid).toUpperCase(), { recebidoEm: Date.now(), body });
  if (_statusCallbacks.size > 300) { const k = _statusCallbacks.keys().next().value; _statusCallbacks.delete(k); }
}

// Resolve o número CANÔNICO do WhatsApp via Z-API — corrige o "9º dígito" do Brasil.
// Chats NOVOS (recomendados) usam o número que o CLIENTE digitou/compartilhou, que pode
// não bater com o formato registrado no WhatsApp (com/sem o 9). Nesse caso a Z-API aceita
// (200) mas NÃO entrega. Aqui perguntamos ao WhatsApp qual é o número certo antes de enviar.
// Best-effort: se a consulta falhar, devolve os dígitos originais (comportamento de antes).
async function resolverNumeroZapi(cfg, phone) {
  const digitos = soDigitos(phone);
  if (!digitos) return digitos;
  if (_numeroCanonicoCache.has(digitos)) return _numeroCanonicoCache.get(digitos);
  const base = zapiBaseUrl(cfg);
  const headers = zapiHeaders(cfg);
  for (const rota of [`/phone-exists/${digitos}`, `/contacts/iswhatsapp/${digitos}`]) {
    try {
      const resp = await axios.get(`${base}${rota}`, { headers, timeout: 8000 });
      const d = resp.data || {};
      const canonico = soDigitos(d.outputPhone || d.phone || '');
      if (canonico) {
        _numeroCanonicoCache.set(digitos, canonico);
        if (canonico !== digitos) console.log(`[9dig] corrigido ${digitos} -> ${canonico}`);
        return canonico;
      }
    } catch (e) { /* tenta a próxima rota ou cai no fallback */ }
  }
  return digitos; // não cacheia falha -> tenta resolver de novo no próximo envio
}

// Extrai o wamid (ID da mensagem) que a Meta devolve em toda resposta de envio
// bem-sucedido — precisa disso pra casar com o webhook de status depois.
function idMensagemMeta(respostaAxios) {
  try { return (respostaAxios.data.messages && respostaAxios.data.messages[0].id) || null; }
  catch (e) { return null; }
}

// Mesma ideia, mas pro canal Z-API: ela devolve o ID da mensagem em `messageId`
// (às vezes só em `zaapId`/`id`, dependendo do endpoint) — precisa disso pra
// casar com o callback "Ao enviar" (DeliveryCallback) depois e desenhar o
// risquinho de confirmação. Sem isso, mensagens via Z-API nunca tinham
// messageId gravado, então NUNCA tinham risquinho — não por falta de recurso
// da Z-API (ela manda o status certinho), só porque a gente não guardava o ID
// pra casar com ele.
function idMensagemZapi(respostaAxios) {
  try { const d = respostaAxios.data; return (d && (d.messageId || d.zaapId || d.id)) || null; }
  catch (e) { return null; }
}

async function sendText(phone, message) {
  if (tipoWppAtual() === 'oficial') {
    try {
      const cfg = oficialAtual();
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'text',
        text: { preview_url: true, body: message }
      }, { headers: metaHeaders(cfg) });
      console.log(`[ENVIADO/oficial] para ${phone}: ${message.slice(0, 60)}...`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemMeta(r) });
      return { ok: true, via: 'oficial' };
    } catch (err) { const e = err.response?.data ? JSON.stringify(err.response.data) : err.message; console.error('Erro ao enviar texto (Oficial):', e); return { ok: false, via: 'oficial', erro: e }; }
  }
  if (tipoWppAtual() === 'evolution') {
    const cfg = evolutionAtual();
    if (!cfg) { semCredEvolution('texto'); return { ok: false, via: 'evolution', erro: 'Evolution sem credenciais' }; }
    try {
      const r = await evoEnviarTexto(cfg, phone, message);
      console.log(`[ENVIADO/evolution ${cfg.instance}] empresa=${empresaIdAtual()} para ${soDigitos(phone)}: ${message.slice(0, 40)}...`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemEvolution(r) });
      return { ok: true, via: 'evolution' };
    } catch (err) { const e = err.response?.data ? JSON.stringify(err.response.data) : err.message; console.error('Erro ao enviar texto (Evolution):', e); return { ok: false, via: 'evolution', erro: e }; }
  }
  try {
    const cfg = zapiAtual();
    const destino = await resolverNumeroZapi(cfg, phone);
    const body = { phone: destino, message };
    // Humanização (delayTyping/delayMessage) DESLIGADA temporariamente: suspeita de que
    // a Z-API está aceitando mas NÃO entregando mensagens com delay. Envio direto, igual
    // ao que funciona (aviso do atendente). Reativar depois de confirmar a causa.
    // const d = delaysHumanos(phone, message);
    // if (d) { body.delayTyping = d.delayTyping; if (d.delayMessage > 0) body.delayMessage = d.delayMessage; }
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-text`, body, { headers: zapiHeaders(cfg) });
    console.log(`[ENVIADO via instância ${cfg.instanceId}] empresa=${empresaIdAtual()} para ${destino}${destino !== soDigitos(phone) ? ` (era ${soDigitos(phone)})` : ''}: ${message.slice(0, 40)}... resp=${JSON.stringify(respZ.data || {}).slice(0, 200)}`);
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemZapi(respZ) });
    return { ok: true, via: 'zapi' };
  } catch (err) {
    const e = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.error('Erro ao enviar texto:', e);
    return { ok: false, via: 'zapi', erro: e };
  }
}

// Envia uma mensagem de aviso interno (ex.: alertar o atendente, novo
// agendamento, lembrete de retorno). O nome ficou de um tempo em que isso NÃO
// registrava no inbox (Conversas) de propósito — mas isso tornava impossível
// diagnosticar "a Meta aceitou mas não chegou" (sem registro, sem messageId,
// sem como casar com o webhook de status/erro depois). Agora registra igual
// qualquer outro envio, só continua SEM passar pela cobrança pré-pago (essa
// parte do design original se mantém — aviso interno não é mensagem de/pra
// cliente, não deve descontar saldo).
//
// No modo Oficial vale a MESMA regra da janela de 24h — se o atendente não
// falou com o número do WhatsApp há mais de 24h, texto livre é recusado pela
// Meta. Fora da janela, usa um template genérico (oficialTemplateAvisoInterno
// — 1 variável, o texto inteiro do aviso) se estiver configurado; sem
// template, não tenta (evita gastar uma chamada que a Meta ia recusar) e loga
// claro pra dar pra diagnosticar.
async function enviarSemLog(phone, message) {
  try {
    if (tipoWppAtual() === 'oficial') {
      const cfg = oficialAtual();
      if (await dentroJanela24h(phone)) {
        const r = await axios.post(metaMessagesUrl(cfg), { messaging_product: 'whatsapp', to: soDigitos(phone), type: 'text', text: { body: message } }, { headers: metaHeaders(cfg) });
        registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemMeta(r) });
        return true;
      }
      const empresa = await getEmpresa();
      const template = empresa.oficialTemplateAvisoInterno && String(empresa.oficialTemplateAvisoInterno).trim();
      if (!template) {
        console.warn(`[AVISO-INTERNO] ${phone} fora da janela de 24h e sem template configurado (oficialTemplateAvisoInterno) — aviso NÃO enviado: "${message.slice(0, 80)}..."`);
        return false;
      }
      // A Meta não aceita quebra de linha nem *negrito* dentro de uma variável
      // de template — achata tudo numa linha só, sem formatação.
      const textoParam = message.replace(/\*/g, '').replace(/\s*\n+\s*/g, ' — ').slice(0, 1024);
      const info = await getTemplateInfo(cfg, template);
      const idioma = (info && info.idioma) || 'pt_BR';
      // Preenche TODAS as variáveis que o template realmente pede (repetindo
      // o mesmo texto do aviso em cada uma) — antes mandava sempre 1 parâmetro
      // fixo, então qualquer template com mais de 1 variável (ex.: reusar um
      // template de campanha que não foi feito pra isso) era recusado pela
      // Meta por incompatibilidade de parâmetros, e o erro genérico escondia
      // isso. O ideal continua sendo um template dedicado de 1 variável (ver
      // dica abaixo), mas isso evita falha silenciosa se reusarem outro.
      let nVars = info ? info.n : null;
      if (nVars === null || nVars === undefined) nVars = 1;
      const parametros = Array.from({ length: Math.max(nVars, 0) }, () => ({ type: 'text', text: textoParam }));
      const components = parametros.length ? [{ type: 'body', parameters: parametros }] : [];
      // Envio direto (sem passar por sendTemplate) de propósito — é uma
      // notificação interna pro dono/atendente, não deve descontar do saldo
      // pré-pago (que é pra mensagens de/pra clientes).
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'template',
        template: { name: template, language: { code: idioma }, components }
      }, { headers: metaHeaders(cfg) });
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemMeta(r) });
      return true;
    }
    if (tipoWppAtual() === 'evolution') {
      const evo = evolutionAtual();
      if (!evo) { semCredEvolution('aviso interno'); return false; }
      const r = await evoEnviarTexto(evo, phone, message);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemEvolution(r) });
      return true;
    }
    const cfg = zapiAtual();
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-text`, { phone, message }, { headers: zapiHeaders(cfg) });
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: message, messageId: idMensagemZapi(respZ) });
    return true;
  } catch (e) { console.error('enviarSemLog:', e.response?.data ? JSON.stringify(e.response.data) : e.message); return false; }
}

// Número que recebe o aviso: 1º o ATENDENTE OFICIAL cadastrado na Equipe (com telefone);
// se não houver, cai no número digitado no CRM (numeroAtendente).
async function getNumeroAvisoAtendente(empresa) {
  const eid = (empresa && empresa.id) || empresaIdAtual();
  try {
    const snap = await USUARIOS_COL().where('empresaId', '==', eid).get();
    const oficial = snap.docs.map(d => d.data()).find(u => u.atendenteOficial && u.telefone);
    if (oficial && oficial.telefone) return soDigitosTel(oficial.telefone);
  } catch (e) { /* best-effort */ }
  return soDigitosTel(empresa && empresa.numeroAtendente);
}

// Quando alguém pede atendimento humano: marca a conversa (aviso visual no painel)
// e dispara um WhatsApp pro atendente OFICIAL (ou número do CRM, se não houver oficial).
// Máximo de lembretes repetidos se ninguém assumir — ~1h de tentativas (6 × 10
// min) antes de desistir. Na prática as pessoas não ficam de olho no painel o
// tempo todo, então 1 aviso só (o que tínhamos antes) não bastava — repetir
// aumenta a chance de alguém ver a tempo. Aceita o custo extra de template
// fora da janela de 24h (decisão consciente, revertendo o limite anterior).
const MAX_LEMBRETES_ATENDENTE = 6;

async function avisarAtendente(telefone, nomePessoa, empresa) {
  try {
    await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`)
      .set({ precisaAtendente: true, precisaAtendenteEm: new Date().toISOString() }, { merge: true });
  } catch (e) { /* best-effort */ }
  const numAt = await getNumeroAvisoAtendente(empresa);
  if (!numAt) {
    console.warn(`[AVISAR-ATENDENTE] ${telefone} (empresa ${empresa && empresa.id}, oferta ${empresa && empresa.ofertaId || '(nenhuma)'}) — ninguém pra avisar (sem atendente oficial nem número de aviso configurado)`);
  }
  if (numAt) {
    const nome = (nomePessoa || '').split(' ')[0] || 'Um cliente';
    const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
    const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
    const msg = `🔔 *Atendimento humano solicitado*\n\n${nome} pediu pra falar com um atendente${empresa.nome ? ` na ${empresa.nome}` : ''}.\n\n👉 Responda pelo sistema (abre direto na conversa):\n${link}`;
    await enviarSemLog(numAt, msg);
  }
  await agendarLembreteAtendenteSemResposta(telefone, nomePessoa, empresa, 1);
}

async function agendarLembreteAtendenteSemResposta(telefone, nomePessoa, empresa, tentativa) {
  if (tentativa > MAX_LEMBRETES_ATENDENTE) return;
  try {
    await criarAgendamento({
      tipo: 'lembrete_atendente_sem_resposta',
      executarEm: new Date(Date.now() + 10 * 60000).toISOString(),
      dados: { telefone, nomePessoa, empresaId: empresa.id, tentativa }
    });
  } catch (e) { console.error('agendar lembrete_atendente_sem_resposta:', e.message); }
}

// Avisa quando o CLIENTE manda mensagem numa conversa que já está com humano
// envolvido — assumida (botPausado) ou esperando ser assumida (precisaAtendente).
// Sem isso, quem não fica de olho o tempo todo no painel (a maioria — ver
// comentário em avisarAtendente) só descobre que a pessoa respondeu se abrir o
// sistema por conta própria. NÃO dispara em conversa 100% automática (o bot
// ainda respondendo sozinho) — aí seria barulho sem necessidade.
async function avisarMovimentoCliente(telefone, nomePessoa, empresa) {
  try {
    const ref = CONVERSAS_COL().doc(`${empresa.id}__${telefone}`);
    const snap = await ref.get();
    if (!snap.exists) return;
    const conv = snap.data();
    if (!conv.botPausado && !conv.precisaAtendente) return;
    // Debounce: se a pessoa mandar várias mensagens seguidas, não manda um
    // aviso pra cada uma — só se já não avisou nos últimos 3 minutos.
    const ultimoAviso = conv.avisoMovimentoEm ? new Date(conv.avisoMovimentoEm).getTime() : 0;
    if (Date.now() - ultimoAviso < 3 * 60 * 1000) return;
    // Prioriza o atendente que assumiu essa conversa especificamente; sem
    // ninguém assumido ainda, cai no número de aviso padrão da empresa.
    let numAt = null;
    if (conv.atendenteId) {
      try {
        const uDoc = await USUARIOS_COL().doc(conv.atendenteId).get();
        if (uDoc.exists && uDoc.data().telefone) numAt = soDigitosTel(uDoc.data().telefone);
      } catch (e) { /* best-effort */ }
    }
    if (!numAt) numAt = await getNumeroAvisoAtendente(empresa);
    if (!numAt) {
      console.warn(`[MOVIMENTO-CLIENTE] ${telefone} (empresa ${empresa.id}) — ninguém pra avisar (sem atendente oficial nem número de aviso configurado)`);
      return;
    }
    await ref.set({ avisoMovimentoEm: new Date().toISOString() }, { merge: true });
    const nome = (nomePessoa || '').split(' ')[0] || 'Um cliente';
    const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
    const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
    const msg = `💬 *${nome} respondeu*\n\nMandou uma mensagem nova${empresa.nome ? ` na ${empresa.nome}` : ''} e está esperando resposta.\n\n👉 Ver conversa:\n${link}`;
    await enviarSemLog(numAt, msg);
  } catch (e) { console.error('avisarMovimentoCliente:', e.message); }
}

// Avisa o atendente/dono no WhatsApp quando um agendamento é confirmado
// (mesmo número/atendente oficial usado em avisarAtendente). Default OFF —
// só dispara se a empresa/oferta ligar 'avisoAgendamentoAtivo'.
async function avisarAgendamento(telefone, sessao, empresa, diaLabel, periodoLabel) {
  if (!empresa.avisoAgendamentoAtivo) return;
  try {
    const numAt = await getNumeroAvisoAtendente(empresa);
    if (!numAt) return;
    const nome = (sessao && sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : null) || 'Um cliente';
    const recomendador = sessao && sessao.nomeRecomendador ? sessao.nomeRecomendador.split(' ')[0] : null;
    const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
    const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
    const msg = `📅 *Novo agendamento!*\n\n${nome} marcou pra *${diaLabel}* — período da *${periodoLabel}*${recomendador ? `\nVeio pela recomendação de ${recomendador}` : ''}.\n\n👉 Ver conversa:\n${link}`;
    await enviarSemLog(numAt, msg);
  } catch (e) { console.error('avisarAgendamento:', e.message); }
}

// Alerta o gestor quando o NPS vem baixo (detrator) ou neutro — tipo decide o
// tom (urgente x só um aviso). Usa um telefone de emergência dedicado, se
// configurado; senão cai no mesmo número de aviso de atendimento humano.
async function alertarGestorNps(telefone, nomeCliente, nota, empresa, tipo) {
  try {
    const numero = soDigitosTel(empresa.npsTelefoneGestorEmergencia) || await getNumeroAvisoAtendente(empresa);
    if (!numero) return;
    const nome = (nomeCliente || '').split(' ')[0] || 'Um cliente';
    const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
    const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
    const msg = tipo === 'detrator'
      ? `🚨 *URGENTE — nota baixa no NPS*\n\n${nome} deu nota *${nota}* (0 a 10) pra recomendar a gente. Ligue ou chame o quanto antes.\n\n👉 Ver conversa:\n${link}`
      : `⚠️ *NPS neutro*\n\n${nome} deu nota *${nota}* (0 a 10). Vale uma ligação pra entender o que faltou.\n\n👉 Ver conversa:\n${link}`;
    await enviarSemLog(numero, msg);
  } catch (e) { console.error('alertarGestorNps:', e.message); }
}

// ============================================================
// REVEZAMENTO DE ATENDIMENTO — distribui entre os atendentes ONLINE, em
// carrossel. Se ninguém responder (assumir) em 1 min, escala pro próximo
// online — até esgotar as tentativas. Usado sempre que a empresa escolhe o
// modo 'carrossel' (ver notificarAtendente) — antes só rodava no "modo
// direto" do recomendado, agora é uma escolha da empresa, válida em qualquer
// lugar que chama atendente.
// ============================================================

// Atendentes "online" agora: telefone cadastrado, status = 'online' (o próprio
// atendente escolhe em Conversas: Online/Pausa/Offline), e com heartbeat recente
// (o painel manda a cada 30s enquanto a aba fica aberta).
async function usuariosOnlineRevezamento(empresaId) {
  const snap = await USUARIOS_COL().where('empresaId', '==', empresaId).get();
  const agora = Date.now();
  const lista = [];
  snap.forEach(d => {
    const u = d.data();
    if (u.ativo === false) return;
    if (!u.telefone) return;
    if ((u.statusAtendimento || 'online') !== 'online') return; // em Pausa/Offline
    if (!u.ultimaAtividadeEm) return;                 // nunca deu heartbeat (painel fechado)
    const idadeMs = agora - new Date(u.ultimaAtividadeEm).getTime();
    if (idadeMs > 90 * 1000) return;                  // heartbeat velho = considera offline
    lista.push({ id: d.id, nome: u.nome, telefone: u.telefone });
  });
  lista.sort((a, b) => a.id.localeCompare(b.id)); // ordem estável pro carrossel
  return lista;
}

// Escolhe o próximo do carrossel, pulando quem já tentou nesta escalada
// (excluirIds). Null = ninguém online agora (cai no fallback do atendente oficial).
async function escolherProximoAtendenteRevezamento(empresaId, excluirIds) {
  const online = await usuariosOnlineRevezamento(empresaId);
  if (!online.length) return null;
  let pool = online.filter(u => !(excluirIds || []).includes(u.id));
  if (!pool.length) pool = online; // já tentou todo mundo — reinicia o ciclo
  const empDoc = await EMPRESAS_COL().doc(empresaId).get();
  const lastId = empDoc.exists ? empDoc.data().ultimoAtendenteRevezamentoId : null;
  const idx = pool.findIndex(u => u.id === lastId);
  const escolhido = pool[(idx + 1) % pool.length];
  await EMPRESAS_COL().doc(empresaId).set({ ultimoAtendenteRevezamentoId: escolhido.id }, { merge: true });
  return escolhido;
}

// Avisa o atendente escolhido (WhatsApp + marca a conversa pro alerta piscar/tocar
// no painel). Se ninguém assumir em 1 min, agenda escalar pro próximo online.
const MAX_TENTATIVAS_REVEZAMENTO = 6; // ~6 min de tentativas antes de desistir
async function avisarAtendenteRevezamento(telefone, nomePessoa, empresa, excluirIds, tentativa) {
  excluirIds = excluirIds || [];
  tentativa = tentativa || 1;
  const escolhido = await escolherProximoAtendenteRevezamento(empresa.id, excluirIds);
  try {
    await CONVERSAS_COL().doc(`${empresa.id}__${telefone}`).set({
      precisaAtendente: true, precisaAtendenteEm: new Date().toISOString(),
      atendenteAtribuidoId: escolhido ? escolhido.id : null,
      atendenteAtribuidoNome: escolhido ? escolhido.nome : null
    }, { merge: true });
  } catch (e) { /* best-effort */ }
  const numAt = escolhido ? escolhido.telefone : await getNumeroAvisoAtendente(empresa);
  if (numAt) {
    const nome = (nomePessoa || '').split(' ')[0] || 'Um cliente';
    const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
    const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
    const prefixo = tentativa > 1 ? '🔔 *Lembrete — atendimento ainda sem resposta*' : '🔔 *Atendimento humano solicitado*';
    const msg = `${prefixo}\n\n${nome} pediu pra falar direto com um consultor${empresa.nome ? ` na ${empresa.nome}` : ''}.\n\n👉 Responda pelo sistema (abre direto na conversa):\n${link}`;
    await enviarSemLog(numAt, msg);
  }
  console.log(`[REVEZAMENTO] tentativa ${tentativa} — ${telefone} → ${escolhido ? escolhido.nome : '(sem ninguém online — fallback atendente oficial)'}`);
  if (tentativa < MAX_TENTATIVAS_REVEZAMENTO) {
    const novosExcluidos = escolhido ? [...excluirIds, escolhido.id] : excluirIds;
    try {
      await criarAgendamento({
        tipo: 'escalar_aviso_atendente',
        executarEm: new Date(Date.now() + 60000).toISOString(),
        dados: { telefone, nomePessoa, excluirIds: novosExcluidos, tentativa: tentativa + 1 }
      });
    } catch (e) { console.error('agendar escalar_aviso_atendente:', e.message); }
  }
}

// Ponto único de decisão de COMO avisar quando alguém pede atendente —
// configurável por empresa (empresa.modoAtendimento), válido pra QUALQUER
// lugar do código que chama atendente, não só um fluxo específico:
//   'carrossel' → distribui entre quem estiver online (revezamento — escala
//                 pro próximo se ninguém assumir em 1 min, até 6 tentativas).
//                 Bom pra time de vendas: cliente 1 vai pro vendedor A,
//                 cliente 2 vai pro vendedor B, e por aí vai.
//   'oficial' (padrão) → sempre a mesma pessoa (⭐ atendente oficial na
//                 Equipe), com lembrete repetido se ninguém assumir.
// Antes disso, o revezamento só rodava no fluxo "recomendado modo direto" e
// todo o resto ia sempre pro atendente oficial, hardcoded por fluxo — agora é
// uma escolha só da empresa, coerente em todo lugar.
async function notificarAtendente(telefone, nomePessoa, empresa) {
  if (empresa && empresa.modoAtendimento === 'carrossel') {
    await avisarAtendenteRevezamento(telefone, nomePessoa, empresa, [], 1);
  } else {
    await avisarAtendente(telefone, nomePessoa, empresa);
  }
}

// Detecta pedido de atendente humano por frase natural, em qualquer momento.
function pedeAtendente(texto) {
  const t = (texto || '').toLowerCase().trim();
  if (!t) return false;
  if (/n[ãa]o (quero|precisa)/.test(t)) return false; // "não quero atendente"
  return /\batendente\b|recepcionista|\bhumano\b|falar com (uma |um |a )?(pessoa|algu[ée]m|atendente|recepcionista|humano|gente)|algu[ée]m (pode )?me (ajud|atend)|quero falar com (uma |um )?(pessoa|algu[ée]m|gente)|atendimento humano|me transfere|chama (um|uma) (atendente|pessoa)/.test(t);
}

// Transfere a conversa pra um humano: pausa o bot, avisa o atendente (visual + WhatsApp)
// e manda a mensagem de "já estou chamando um atendente". Serve pra qualquer fluxo.
async function transferirParaAtendente(telefone, nome, empresa) {
  await pausarNumero(telefone);
  await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ botPausado: true }, { merge: true }).catch(() => {});
  await notificarAtendente(telefone, nome, empresa);
  const prim = (nome || '').split(' ')[0] || 'você';
  await sendText(telefone, substituirVariaveis(empresa.posAtendente || EMPRESA_PADRAO.posAtendente, { nomeRecomendado: prim, recomendado: prim, empresa: empresa.nome }));
}

// URL de verdade (não data:) pra guardar e renderizar a mídia no painel — data
// URI (base64) não entra no Firestore (ficaria enorme), só link real.
function urlParaRegistro(s) {
  return (typeof s === 'string' && !s.startsWith('data:')) ? s : null;
}

async function sendImage(phone, imageUrl, caption) {
  if (tipoWppAtual() === 'oficial') {
    try {
      const cfg = oficialAtual();
      const d = dataUriParaBuffer(imageUrl);
      let image;
      if (d) { const id = await metaUploadMedia(cfg, d.buffer, d.mimetype, 'imagem'); image = { id, caption: caption || '' }; }
      else { image = { link: imageUrl, caption: caption || '' }; }
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'image', image
      }, { headers: metaHeaders(cfg) });
      console.log(`[IMAGEM ENVIADA/oficial] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '📷 Imagem', tipo: 'imagem', midiaUrl: urlParaRegistro(imageUrl), messageId: idMensagemMeta(r) });
    } catch (err) { console.error('Erro ao enviar imagem (Oficial):', err.response?.data || err.message); }
    return;
  }
  if (tipoWppAtual() === 'evolution') {
    const cfg = evolutionAtual();
    if (!cfg) return semCredEvolution('imagem');
    try {
      const r = await evoEnviarMidia(cfg, phone, 'image', imageUrl, caption);
      console.log(`[IMAGEM ENVIADA/evolution] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '📷 Imagem', tipo: 'imagem', midiaUrl: urlParaRegistro(imageUrl), messageId: idMensagemEvolution(r) });
    } catch (err) { console.error('Erro ao enviar imagem (Evolution):', err.response?.data || err.message); }
    return;
  }
  try {
    const cfg = zapiAtual();
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-image`, {
      phone, image: imageUrl, caption: caption || ''
    }, { headers: zapiHeaders(cfg) });
    console.log(`[IMAGEM ENVIADA] para ${phone}`);
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '📷 Imagem', tipo: 'imagem', midiaUrl: urlParaRegistro(imageUrl), messageId: idMensagemZapi(respZ) });
  } catch (err) {
    console.error('Erro ao enviar imagem:', err.response?.data || err.message);
  }
}

async function sendDocument(phone, base64OrUrl, fileName, extension) {
  if (tipoWppAtual() === 'oficial') {
    try {
      const cfg = oficialAtual();
      const nomeArq = `${fileName || 'arquivo'}${extension ? '.' + extension : ''}`;
      const d = dataUriParaBuffer(base64OrUrl);
      let document;
      if (d) { const id = await metaUploadMedia(cfg, d.buffer, d.mimetype, nomeArq); document = { id, filename: nomeArq }; }
      else { document = { link: base64OrUrl, filename: nomeArq }; }
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'document', document
      }, { headers: metaHeaders(cfg) });
      console.log(`[DOCUMENTO ENVIADO/oficial] para ${phone}: ${nomeArq}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: `📎 ${fileName || 'Documento'}`, tipo: 'documento', midiaUrl: urlParaRegistro(base64OrUrl), messageId: idMensagemMeta(r) });
    } catch (err) { console.error('Erro ao enviar documento (Oficial):', err.response?.data || err.message); }
    return;
  }
  if (tipoWppAtual() === 'evolution') {
    const cfg = evolutionAtual();
    if (!cfg) return semCredEvolution('documento');
    try {
      const nomeArq = `${fileName || 'arquivo'}${extension && !String(fileName || '').toLowerCase().endsWith('.' + String(extension).toLowerCase()) ? '.' + extension : ''}`;
      const r = await evoEnviarMidia(cfg, phone, 'document', base64OrUrl, '', nomeArq);
      console.log(`[DOCUMENTO ENVIADO/evolution] para ${phone}: ${nomeArq}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: `📎 ${fileName || 'Documento'}`, tipo: 'documento', midiaUrl: urlParaRegistro(base64OrUrl), messageId: idMensagemEvolution(r) });
    } catch (err) { console.error('Erro ao enviar documento (Evolution):', err.response?.data || err.message); }
    return;
  }
  try {
    const cfg = zapiAtual();
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-document/${extension}`, {
      phone, document: base64OrUrl, fileName
    }, { headers: zapiHeaders(cfg) });
    console.log(`[DOCUMENTO ENVIADO] para ${phone}: ${fileName}`);
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: `📎 ${fileName || 'Documento'}`, tipo: 'documento', midiaUrl: urlParaRegistro(base64OrUrl), messageId: idMensagemZapi(respZ) });
  } catch (err) {
    console.error('Erro ao enviar documento:', err.response?.data || err.message);
  }
}

// Áudio (mensagem de voz — ptt) e vídeo. Mesmo padrão de sendImage/sendDocument,
// cobrindo os 2 canais (Oficial/Z-API).
async function sendAudio(phone, audioUrl) {
  if (tipoWppAtual() === 'oficial') {
    try {
      const cfg = oficialAtual();
      const d = dataUriParaBuffer(audioUrl);
      let audio;
      if (d) { const id = await metaUploadMedia(cfg, d.buffer, d.mimetype || 'audio/ogg', 'audio'); audio = { id }; }
      else { audio = { link: audioUrl }; }
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'audio', audio
      }, { headers: metaHeaders(cfg) });
      console.log(`[AUDIO ENVIADO/oficial] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: '🎤 Áudio', tipo: 'audio', midiaUrl: urlParaRegistro(audioUrl), messageId: idMensagemMeta(r) });
    } catch (err) { console.error('Erro ao enviar áudio (Oficial):', err.response?.data || err.message); }
    return;
  }
  if (tipoWppAtual() === 'evolution') {
    const cfg = evolutionAtual();
    if (!cfg) return semCredEvolution('áudio');
    try {
      const r = await evoEnviarAudio(cfg, phone, audioUrl);
      console.log(`[AUDIO ENVIADO/evolution] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: '🎤 Áudio', tipo: 'audio', midiaUrl: urlParaRegistro(audioUrl), messageId: idMensagemEvolution(r) });
    } catch (err) { console.error('Erro ao enviar áudio (Evolution):', err.response?.data || err.message); }
    return;
  }
  try {
    const cfg = zapiAtual();
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-audio`, { phone, audio: audioUrl }, { headers: zapiHeaders(cfg) });
    console.log(`[AUDIO ENVIADO] para ${phone}`);
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: '🎤 Áudio', tipo: 'audio', midiaUrl: urlParaRegistro(audioUrl), messageId: idMensagemZapi(respZ) });
  } catch (err) {
    console.error('Erro ao enviar áudio:', err.response?.data || err.message);
  }
}

async function sendVideo(phone, videoUrl, caption) {
  if (tipoWppAtual() === 'oficial') {
    try {
      const cfg = oficialAtual();
      const d = dataUriParaBuffer(videoUrl);
      let video;
      if (d) { const id = await metaUploadMedia(cfg, d.buffer, d.mimetype || 'video/mp4', 'video'); video = { id, caption: caption || '' }; }
      else { video = { link: videoUrl, caption: caption || '' }; }
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(phone), type: 'video', video
      }, { headers: metaHeaders(cfg) });
      console.log(`[VIDEO ENVIADO/oficial] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '🎬 Vídeo', tipo: 'video', midiaUrl: urlParaRegistro(videoUrl), messageId: idMensagemMeta(r) });
    } catch (err) { console.error('Erro ao enviar vídeo (Oficial):', err.response?.data || err.message); }
    return;
  }
  if (tipoWppAtual() === 'evolution') {
    const cfg = evolutionAtual();
    if (!cfg) return semCredEvolution('vídeo');
    try {
      const r = await evoEnviarMidia(cfg, phone, 'video', videoUrl, caption);
      console.log(`[VIDEO ENVIADO/evolution] para ${phone}`);
      registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '🎬 Vídeo', tipo: 'video', midiaUrl: urlParaRegistro(videoUrl), messageId: idMensagemEvolution(r) });
    } catch (err) { console.error('Erro ao enviar vídeo (Evolution):', err.response?.data || err.message); }
    return;
  }
  try {
    const cfg = zapiAtual();
    const respZ = await axios.post(`${zapiBaseUrl(cfg)}/send-video`, { phone, video: videoUrl, caption: caption || '' }, { headers: zapiHeaders(cfg) });
    console.log(`[VIDEO ENVIADO] para ${phone}`);
    registrarMensagem({ empresaId: empresaIdAtual(), telefone: phone, direcao: 'out', texto: caption || '🎬 Vídeo', tipo: 'video', midiaUrl: urlParaRegistro(videoUrl), messageId: idMensagemZapi(respZ) });
  } catch (err) {
    console.error('Erro ao enviar vídeo:', err.response?.data || err.message);
  }
}

// Envia um template APROVADO na Meta. Obrigatório pra INICIAR conversa com quem
// não te falou nas últimas 24h (ex.: o recomendado). Só existe no modo oficial.
// bodyParams: strings que preenchem {{1}}, {{2}}... do corpo do template.
// Retorna true se enviou por template; false se não estava em modo oficial (o
// chamador então segue com o envio de texto normal — Z-API).
async function sendTemplate(phone, templateName, bodyParams = [], lang = 'pt_BR', opts = {}) {
  if (tipoWppAtual() !== 'oficial') return false;
  const cfg = oficialAtual();
  const empresaId = empresaIdAtual();
  // Pré-pago: descobre a categoria (marketing/utility) e DEBITA antes de enviar.
  // Sem saldo → bloqueia (não envia). Empresa sem prepagoAtivo passa livre.
  const info = await getTemplateInfo(cfg, templateName);
  const categoria = (info && info.categoria) || 'marketing';
  // Usa o idioma REAL aprovado na Meta pra esse template — todo chamador desta
  // função só manda 'pt_BR' (o default) ou nem passa `lang`, então sem isso
  // TODO envio de um template aprovado em outro idioma (ex.: pt_PT, en_US —
  // necessário pra listas de Portugal/EUA) falhava com "template does not
  // exist in pt_BR", mesmo o template existindo (só existia noutro idioma).
  const idioma = (info && info.idioma) || lang;
  // Cabeçalho com mídia (IMAGE/VIDEO/DOCUMENT) — a Meta exige uma URL em TODO
  // envio, não fica salva no template. Sem isso a Meta recusa com "Format
  // mismatch, expected IMAGE...". Barra ANTES de cobrar (não desconta saldo
  // de um envio que já sabemos que vai falhar).
  const headerFormat = info && info.headerFormat;
  const precisaHeaderMidia = headerFormat && headerFormat !== 'TEXT' && headerFormat !== 'NONE';
  // Texto REAL (corpo do template com as variáveis já substituídas), não só
  // "[template: nome]" — usado tanto no registro de sucesso quanto de falha,
  // pra quem olhar Conversas ver o que a pessoa DEVERIA ter recebido.
  const textoReal = (info && info.texto)
    ? bodyParams.reduce((acc, val, i) => acc.replace(new RegExp(`\\{\\{\\s*${i + 1}\\s*\\}\\}`, 'g'), String(val)), info.texto)
    : `[template: ${templateName}]`;
  if (precisaHeaderMidia && !opts.headerMediaUrl) {
    console.error(`[TEMPLATE] "${templateName}" tem cabeçalho ${headerFormat} — falta a URL da imagem/mídia (headerMediaUrl). Envio NÃO feito.`);
    return false;
  }
  const cobranca = await cobrarEnvioOficial(empresaId, categoria);
  if (!cobranca.permitido) {
    console.warn(`[PREPAGO] envio BLOQUEADO por saldo insuficiente — empresa=${empresaId} template=${templateName} (precisa ${cobranca.valorCentavos}c, saldo ${cobranca.saldoDepois}c)`);
    // Registra como falha de ENVIO (nunca chegou a ir pra Meta) — sem isso, esse
    // tipo de bloqueio ficava invisível pro Monitor de entrega (só contava quem
    // chegou a tentar e recebeu status da Meta de volta), então nem o painel
    // admin nem o cliente eram avisados até alguém reclamar.
    registrarMensagem({ empresaId, telefone: phone, direcao: 'out', texto: textoReal, campanhaId: opts.campanhaId || null, status: 'falhou', erroEnvio: 'Saldo pré-pago insuficiente' });
    return false;
  }
  try {
    const components = [];
    if (precisaHeaderMidia) {
      const tipoHeader = headerFormat.toLowerCase(); // image/video/document
      components.push({ type: 'header', parameters: [{ type: tipoHeader, [tipoHeader]: { link: opts.headerMediaUrl } }] });
    }
    if (bodyParams.length) components.push({ type: 'body', parameters: bodyParams.map(t => ({ type: 'text', text: String(t) })) });
    const r = await axios.post(metaMessagesUrl(cfg), {
      messaging_product: 'whatsapp', to: soDigitos(phone), type: 'template',
      template: { name: templateName, language: { code: idioma }, components }
    }, { headers: metaHeaders(cfg) });
    console.log(`[TEMPLATE ENVIADO/oficial] ${templateName} → ${phone}`);
    registrarMensagem({ empresaId, telefone: phone, direcao: 'out', texto: textoReal, messageId: idMensagemMeta(r), campanhaId: opts.campanhaId || null });
    return true;
  } catch (err) {
    const erroMeta = (err.response && err.response.data && err.response.data.error && err.response.data.error.message) || err.message;
    console.error('Erro ao enviar template (Oficial):', err.response?.data || err.message);
    // Mesmo motivo do bloqueio de saldo acima: sem registrar aqui, uma recusa da
    // Meta na hora do ENVIO (cobrança travada, template pausado/recusado, número
    // desconectado) nunca vira nem uma linha em Conversas nem conta pro Monitor
    // de entrega — ficava só no log do Render, ninguém via até um cliente reclamar.
    registrarMensagem({ empresaId, telefone: phone, direcao: 'out', texto: textoReal, campanhaId: opts.campanhaId || null, status: 'falhou', erroEnvio: erroMeta });
    // Estorna a cobrança se o envio falhou (não cobra mensagem que não saiu).
    if (cobranca.valorCentavos > 0) {
      try { await creditarSaldo(empresaId, cobranca.valorCentavos, `Estorno — envio falhou (${templateName})`); } catch (e) {}
    }
    return false;
  }
}

// A janela de atendimento de 24h da API Oficial: abre/renova toda vez que o
// CONTATO manda uma mensagem pra gente (mensagens nossas não contam). Dentro
// dela, texto livre entrega normal — não precisa de template aprovado.
async function dentroJanela24h(telefone) {
  try {
    const doc = await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).get();
    if (!doc.exists) return false;
    const ultimaInboundEm = doc.data().ultimaInboundEm;
    if (!ultimaInboundEm) return false;
    return (Date.now() - new Date(ultimaInboundEm).getTime()) < 24 * 60 * 60 * 1000;
  } catch (e) {
    return false;
  }
}

// Envia como TEMPLATE (se estiver no modo oficial E houver um nome de template
// configurado) — funciona FORA da janela de 24h. Senão, manda texto livre (o
// comportamento de sempre, que só entrega dentro das 24h no oficial). Os `params`
// preenchem {{1}}, {{2}}... na ordem; a quantidade é ajustada ao template.
async function sendTextOuTemplate(telefone, textoLivre, templateName, params) {
  const tpl = templateName && String(templateName).trim();
  const temTextoLivre = (textoLivre || '').trim().length > 0;
  if (tpl && tipoWppAtual() === 'oficial') {
    // Ainda dentro da janela de 24h (o contato falou com a gente recentemente):
    // manda como conversa normal aberta, sem gastar/precisar do template — mais
    // natural e mais barato. O template só entra quando a janela já fechou.
    if (temTextoLivre && await dentroJanela24h(telefone)) {
      return await sendText(telefone, textoLivre);
    }
    let n = await getTemplateVarCount(oficialAtual(), tpl);
    if (n === null || n === undefined) n = (params || []).length;
    const enviou = await sendTemplate(telefone, tpl, (params || []).slice(0, n));
    if (enviou) return true;
    // Se o template falhou (ex.: sem saldo), NÃO cai pro texto livre no oficial —
    // texto livre fora da janela não entrega e ainda confundiria. Devolve false.
    return false;
  }
  // Sem template configurado pra essa mensagem: no oficial, texto livre só entrega
  // se a janela de 24h estiver aberta. Sem isso, ficava tentando e falhando (⚠️)
  // pra TODO mundo que nunca respondeu — que é justamente quem um follow-up
  // "ainda está por aí?" tenta alcançar. Sem janela e sem template = não dá pra
  // mandar nada; melhor pular com log claro do que insistir numa entrega impossível.
  if (tipoWppAtual() === 'oficial' && !(await dentroJanela24h(telefone))) {
    console.log(`[SEM-JANELA] ${telefone}: sem template configurado pra essa mensagem e fora da janela de 24h — não enviado. Configure um template pra essa etapa em Configurações > Follow-up — Sem resposta.`);
    return false;
  }
  return await sendText(telefone, textoLivre);
}

// ============================================================
// HELPER — converte link do Google Drive em link de download direto
// ============================================================

function converterLinkDrive(url) {
  if (!url) return url;
  const match = url.match(/\/d\/([a-zA-Z0-9_-]+)/) || url.match(/id=([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return `https://drive.google.com/uc?export=download&id=${match[1]}`;
  }
  return url;
}

// ============================================================
// HELPER — baixa o arquivo do voucher e devolve em base64
// ============================================================
// Por que isto existe: passar a URL do Google Drive direto pro Z-API
// não funciona — o link "uc?export=download" devolve uma PÁGINA HTML
// de aviso (não os bytes), então a imagem aparecia só como um card.
// Além disso, o link do Drive não tem extensão, então o tipo não dava
// pra adivinhar pela URL. Aqui o bot baixa o conteúdo real e detecta o
// tipo pelo content-type da resposta. Funciona com Drive, Firebase ou
// qualquer link direto.

async function baixarArquivo(url) {
  if (!url) return null;

  // Para links do Google Drive, monta as URLs que realmente servem bytes:
  // tenta o download direto e, se vier a página de aviso (HTML), cai para
  // o endpoint de miniatura, que sempre devolve uma imagem renderizável.
  const driveMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  const candidatos = [];
  if (driveMatch && driveMatch[1]) {
    const id = driveMatch[1];
    candidatos.push(`https://drive.google.com/uc?export=download&id=${id}`);
    candidatos.push(`https://drive.google.com/thumbnail?id=${id}&sz=w2000`);
  } else {
    candidatos.push(url);
  }

  for (const candidato of candidatos) {
    try {
      const resp = await axios.get(candidato, {
        responseType: 'arraybuffer',
        maxRedirects: 5,
        timeout: 15000
      });
      const contentType = (resp.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      // Página de aviso do Drive vem como text/html — tenta o próximo candidato
      if (!contentType || contentType.startsWith('text/html')) continue;
      const base64 = Buffer.from(resp.data).toString('base64');
      return { contentType, base64 };
    } catch (err) {
      console.error(`Erro ao baixar arquivo (${candidato}):`, err.response?.status || err.message);
    }
  }
  return null;
}

// Baixa o voucher e o envia como imagem OU documento conforme o tipo REAL
// do arquivo (e não pela extensão da URL, que o Drive não fornece).
async function enviarVoucher(telefone, arquivoUrl, caption, premioNome) {
  const arquivo = await baixarArquivo(arquivoUrl);

  if (!arquivo) {
    // Não conseguiu baixar (link quebrado ou privado) — manda o link como
    // texto pra pessoa não ficar totalmente sem o voucher.
    console.error('[VOUCHER] Falha ao baixar arquivo, enviando link como texto:', arquivoUrl);
    await sendText(telefone, arquivoUrl);
    return;
  }

  const dataUri = `data:${arquivo.contentType};base64,${arquivo.base64}`;

  if (arquivo.contentType.startsWith('image/')) {
    await sendImage(telefone, dataUri, caption || '');
  } else {
    const extensao = arquivo.contentType.includes('pdf')
      ? 'pdf'
      : (arquivo.contentType.split('/')[1] || 'pdf');
    await sendDocument(telefone, dataUri, `Voucher - ${premioNome || 'presente'}`, extensao);
  }
}

// ============================================================
// PARSER DE VCARD
// ============================================================

function parseVCard(vCardString) {
  const nomeMatch = vCardString.match(/FN:(.*)/);
  const telMatch = vCardString.match(/waid=(\d+)/);
  return {
    nome: nomeMatch ? nomeMatch[1].trim() : 'Contato sem nome',
    telefone: telMatch ? telMatch[1].trim() : null
  };
}

// ============================================================
// IDEMPOTÊNCIA DO WEBHOOK — evita reprocessar a mesma mensagem
// ============================================================

async function jaProcessadaOuMarcar(messageId) {
  if (!messageId) return false;
  const ref = MENSAGENS_PROCESSADAS_COL().doc(messageId);
  const snap = await ref.get();
  if (snap.exists) return true;
  await ref.set({ processadoEm: new Date().toISOString() });
  return false;
}

function mensagemNaoEntendiPorEtapa(etapa, empresa) {
  if (etapa === 'aguardando_nome') {
    return 'Acho que não entendi essa última mensagem 🙂 Pra começar, qual é o seu nome?';
  }
  if (etapa === 'aguardando_vendedor') {
    const listaVendedores = empresa.vendedores.map((v, i) => `${i + 1}️⃣ ${v}`).join('\n');
    return `Não entendi essa última mensagem. Pode me dizer quem te atendeu hoje?\n\n${listaVendedores}\n\nResponda com o número ou o nome.`;
  }
  if (etapa === 'coletando_contatos') {
    return 'Acho que não entendi essa última mensagem 🙂 Pode mandar o contato direto da sua agenda? É só tocar em 📎 → Contato e escolher a pessoa.';
  }
  if (etapa === 'aguardando_autorizacao_proxima_faixa') {
    return 'Não entendi essa última mensagem. Você quer liberar o próximo prêmio? Pode responder com sim ou não.';
  }
  if (etapa === 'nps_aguardando_nota') {
    return 'Desculpa, não entendi! Pode responder só com um número de 0 a 10? 🙂';
  }
  if (etapa === 'nps_aguardando_motivo_neutro') {
    return 'Pode me contar com suas palavras o que faltou pra uma nota mais alta? 🙂';
  }
  return null;
}

// ============================================================
// LÓGICA PRINCIPAL DO ROTEIRO DE NEUROVENDAS
// ============================================================

// Dia da semana (seg..dom) e hora atual (HH:MM) no fuso de Brasília — usado
// pelas regras de horário do presente (chopp no almoço, outro na janta etc.).
// Sem lib externa: Intl já resolve o fuso certo mesmo rodando num servidor UTC.
function agoraBrasilia() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false
  });
  const partes = {};
  fmt.formatToParts(new Date()).forEach(p => { partes[p.type] = p.value; });
  const diaMap = { Mon: 'seg', Tue: 'ter', Wed: 'qua', Thu: 'qui', Fri: 'sex', Sat: 'sab', Sun: 'dom' };
  const hora = partes.hour === '24' ? '00' : partes.hour; // meia-noite às vezes vem "24:00"
  return { dia: diaMap[partes.weekday] || 'seg', hora: `${hora}:${partes.minute}` };
}

// Data (YYYY-MM-DD) e mês (YYYY-MM) no fuso de Brasília — offsetDias desloca o
// dia (ex.: -1 = ontem). Usado pro relatório diário saber "hoje" e "o mês atual",
// e pra decidir se um timestamp ISO qualquer caiu num dia/mês específico.
function diaBrasiliaISO(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function pertenceAoDiaBrasilia(isoString, diaAlvo) {
  if (!isoString) return false;
  try { return diaBrasiliaISOde(isoString) === diaAlvo; } catch (e) { return false; }
}
function diaBrasiliaISOde(isoString) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(isoString));
}
function pertenceAoMesBrasilia(isoString, mesAlvo) {
  if (!isoString) return false;
  try { return diaBrasiliaISOde(isoString).slice(0, 7) === mesAlvo; } catch (e) { return false; }
}

// true se `hora` (HH:MM) está dentro de [inicio, fim] — sem faixa definida
// (campos vazios) vale o dia todo. Suporta faixa que cruza a meia-noite
// (ex.: 22:00–02:00, caso comum de "janta").
function horaDentroFaixa(hora, inicio, fim) {
  if (!inicio || !fim) return true;
  if (inicio <= fim) return hora >= inicio && hora <= fim;
  return hora >= inicio || hora <= fim;
}

// Acha a 1ª regra de horário/dia que bate com o momento atual — ordem da
// lista = prioridade (a primeira que bater vence). null se nenhuma bater ou
// se a empresa não configurou nenhuma (comportamento igual a hoje).
function regraHorarioAtiva(regras) {
  if (!Array.isArray(regras) || !regras.length) return null;
  const { dia, hora } = agoraBrasilia();
  return regras.find(r => {
    if (!r) return false;
    const dias = Array.isArray(r.dias) && r.dias.length ? r.dias : null;
    if (dias && !dias.includes(dia)) return false;
    return horaDentroFaixa(hora, r.horaInicio, r.horaFim);
  }) || null;
}

// Presente do RECOMENDADO (amigo indicado) considerando as regras de dia/
// horário — se nenhuma bater agora, cai no presente padrão já configurado
// (premioRecomendado/arquivoRecomendado/...), exatamente como antes de existir
// essa função. Campo vazio na regra (null/undefined) herda do padrão.
function presenteRecomendadoEfetivo(empresa) {
  const padrao = {
    premio: (empresa && empresa.premioRecomendado) || null,
    arquivo: (empresa && empresa.arquivoRecomendado) || null,
    link: (empresa && empresa.linkRecomendado) || null,
    texto: (empresa && empresa.textoRecomendado) || null
  };
  const regra = regraHorarioAtiva(empresa && empresa.regrasHorarioRecomendado);
  if (!regra) return padrao;
  return {
    premio: regra.premio || padrao.premio,
    arquivo: regra.arquivo != null ? regra.arquivo : padrao.arquivo,
    link: regra.link != null ? regra.link : padrao.link,
    texto: regra.texto != null ? regra.texto : padrao.texto
  };
}

// Faixas de prêmio ATIVAS. O dono pode DESLIGAR as faixas extras (2ª em diante)
// pra dar só o 1º prêmio. A 1ª está SEMPRE ativa; as demais valem se ativa !== false.
// `sessao.origemFunil === 'naoCliente'` usa o presente PRÓPRIO do Funil Não
// Cliente (faixasBonusNaoCliente) — se não tiver configurado, cai no presente
// normal do Funil Start, pra nunca ficar sem prêmio nenhum por falta de config.
function faixasAtivas(empresa, sessao) {
  const usarNaoCliente = sessao && sessao.origemFunil === 'naoCliente'
    && Array.isArray(empresa && empresa.faixasBonusNaoCliente) && empresa.faixasBonusNaoCliente.length > 0;
  const todas = (usarNaoCliente ? empresa.faixasBonusNaoCliente : (empresa && empresa.faixasBonus)) || [];
  const ativas = todas.filter((f, i) => i === 0 || (f && f.ativa !== false));
  // Regras de horário/dia só valem pro presente imediato de quem recomenda
  // (faixasBonus) — o Funil Não Cliente segue com o presente fixo dele.
  if (usarNaoCliente) return ativas;
  const regra = regraHorarioAtiva(empresa && empresa.regrasHorarioCliente);
  if (!regra) return ativas;
  return ativas.map(f => ({
    ...f,
    premio: regra.premio || f.premio,
    arquivo: regra.arquivo != null ? regra.arquivo : f.arquivo,
    link: regra.link != null ? regra.link : f.link,
    texto: regra.texto != null ? regra.texto : f.texto
  }));
}

async function iniciarConversa(telefone, origem) {
  const empresa = await getEmpresa();
  const sessao = await getSessao(telefone);
  if (origem === 'naoCliente') {
    sessao.origemFunil = 'naoCliente';
    await saveSessao(telefone, sessao);
  }
  // Marca esta conversa como CLIENTE (recomendador) — usado pra separar Cliente
  // x Recomendado na aba Conversas. Se o mesmo número já tiver sido marcado
  // como Recomendado antes (raro — normalmente é gente diferente), prevalece
  // o papel mais recente.
  try { await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ papel: 'cliente' }, { merge: true }); } catch (e) {}
  // Pipeline do cliente: entrou (leu o QR / mandou o gatilho). origem separa o
  // Funil Não Cliente do Funil Start nos relatórios (ver upsertClientePipeline).
  await upsertClientePipeline(telefone, null, 'iniciou', null, origem);
  // A tela "Conversa do Cliente" anuncia {premio}/{quantidade} como variáveis
  // válidas em TODA a aba (inclusive nas Boas-vindas) — antes só {empresa} chegava
  // aqui, então quem usava {premio} na 1ª mensagem via o texto cru, sem substituir.
  const faixaBoasVindas = faixasAtivas(empresa, sessao)[0];
  const varsBoasVindas = { empresa: empresa.nome, premio: faixaBoasVindas ? faixaBoasVindas.premio : '', quantidade: faixaBoasVindas ? faixaBoasVindas.quantidade : '' };
  const mensagemBoasVindas = (origem === 'naoCliente')
    ? (empresa.naoClienteMensagemBoasVindas || EMPRESA_PADRAO.naoClienteMensagemBoasVindas)
    : empresa.mensagemAgradecimento;
  await sendText(telefone, substituirVariaveis(mensagemBoasVindas, varsBoasVindas));
  // Pergunta o nome primeiro; no modo Full, a explicação das 2 fases vem DEPOIS
  // que o cliente responde o nome (ver handler 'aguardando_nome') — mais natural.
  await sendText(telefone, substituirVariaveis(empresa.mensagemPedeNome || EMPRESA_PADRAO.mensagemPedeNome, varsBoasVindas));
  // Follow-up — Sem resposta (Cliente): agenda o 1º lembrete caso o cliente
  // nunca responda ao pedido de nome. Vazio na config = não agenda nada.
  await agendarProximoFollowupCliente(telefone, empresa, sessao.criadoEm, 0);
}

// Inicia a coleta de contatos (usado após o vendedor, OU direto após o nome
// quando a empresa não tem vendedores cadastrados).
async function iniciarColetaContatos(telefone, sessao, empresa) {
  sessao.etapa = 'coletando_contatos';
  sessao.indiceFaixaAtual = 0;
  sessao.contatosFaixaAtual = [];
  const marcaContatos = new Date().toISOString();
  sessao.ultimaAtividadeContatosEm = marcaContatos;
  await saveSessao(telefone, sessao);
  const primeiraFaixa = faixasAtivas(empresa, sessao)[0];
  const varsCliente = { nomeRecomendado: (sessao.clienteNome || '').split(' ')[0], empresa: empresa.nome, premio: primeiraFaixa.premio, quantidade: primeiraFaixa.quantidade };
  if (modoRecAtual(empresa) === 'full') {
    await sendText(telefone, substituirVariaveis(empresa.fullMensagemAvisoInicial || EMPRESA_PADRAO.fullMensagemAvisoInicial, varsCliente));
  }
  // Funil Não Cliente e Funil Base (NPS) podem ter texto PRÓPRIO pra essas 2
  // mensagens — vazio cai no texto do Funil Start, mesmo campo de sempre.
  const ehNaoCliente = sessao.origemFunil === 'naoCliente';
  const ehNps = sessao.origemFunil === 'nps';
  const txtPedeContatos = (ehNaoCliente && empresa.naoClienteMensagemPedeContatos) || (ehNps && empresa.npsMensagemPedeContatos) || empresa.mensagemPedeContatos || EMPRESA_PADRAO.mensagemPedeContatos;
  const txtColeta = (ehNaoCliente && empresa.naoClienteMensagemColeta) || (ehNps && empresa.npsMensagemColeta) || empresa.mensagemColeta || EMPRESA_PADRAO.mensagemColeta;
  await sendText(telefone, substituirVariaveis(txtPedeContatos, varsCliente));
  await sendText(telefone, substituirVariaveis(txtColeta, varsCliente));
  // Follow-up — Sem resposta (Cliente): agenda o 1º lembrete caso ele trave
  // aqui sem mandar nenhuma indicação. Vazio na config = não agenda nada.
  await agendarProximoFollowupClienteContatos(telefone, empresa, marcaContatos, 0);
}

// Serializa o processamento por número: se chegam 2 mensagens quase juntas do
// mesmo número (ex.: o cliente clica 2x no mesmo contato), a 2ª ESPERA a 1ª
// terminar e re-lê a sessão já atualizada — evita completar a faixa duas vezes
// e duplicar todas as mensagens (presente, link etc.).
const _filaMensagem = {};
function processarMensagem(telefone, texto, vCard, contatosMultiplos) {
  const anterior = _filaMensagem[telefone] || Promise.resolve();
  const atual = anterior.catch(() => {}).then(() => _processarMensagemInterno(telefone, texto, vCard, contatosMultiplos));
  _filaMensagem[telefone] = atual.finally(() => { if (_filaMensagem[telefone] === atual) delete _filaMensagem[telefone]; });
  return atual;
}

async function _processarMensagemInterno(telefone, texto, vCard, contatosMultiplos) {
  const empresa = await getEmpresa();
  const sessao = await getSessao(telefone);

  // FUNIL BASE (NPS) — aguardando a nota de 0 a 10. A nota decide o caminho:
  // 0-6 detrator, 7-8 neutro (pergunta o motivo antes de fechar), 9-10
  // promotor (reaproveita o mesmo pedido de recomendações do Funil Start).
  if (sessao.etapa === 'nps_aguardando_nota') {
    const nota = extrairNotaNps(texto);
    if (nota == null) {
      await sendText(telefone, 'Desculpa, não entendi! Pode responder só com um número de 0 a 10? 🙂');
      return;
    }
    let respostaId = null;
    try {
      const ref = await NPS_RESPOSTAS_COL().add({
        empresaId: empresaIdAtual(), telefone, nome: sessao.clienteNome || null, nota, motivo: null,
        campanhaId: sessao.npsCampanhaId || null, criadoEm: new Date().toISOString()
      });
      respostaId = ref.id;
    } catch (e) { console.error('[NPS] erro ao salvar resposta:', e.message); }
    const varsNps = { nomeRecomendado: (sessao.clienteNome || '').split(' ')[0], empresa: empresa.nome, nota };
    if (nota <= 6) {
      await sendText(telefone, substituirVariaveis(empresa.npsMensagemDetrator || EMPRESA_PADRAO.npsMensagemDetrator, varsNps));
      sessao.etapa = 'finalizado';
      await saveSessao(telefone, sessao);
      await alertarGestorNps(telefone, sessao.clienteNome, nota, empresa, 'detrator');
    } else if (nota <= 8) {
      await sendText(telefone, substituirVariaveis(empresa.npsMensagemNeutroAgradecimento || EMPRESA_PADRAO.npsMensagemNeutroAgradecimento, varsNps));
      sessao.etapa = 'nps_aguardando_motivo_neutro';
      sessao.npsNota = nota;
      sessao.npsRespostaId = respostaId;
      await saveSessao(telefone, sessao);
    } else {
      // Avisa que vai ganhar um presente (pode até descrever qual é, em texto),
      // mas a entrega de verdade (voucher/imagem) só acontece depois de
      // completar as recomendações — igual o Funil Start sempre funcionou.
      // Precisa ficar claro que o presente é a RECOMPENSA de recomendar, não
      // algo que já chegou antes de pedir nada.
      await sendText(telefone, substituirVariaveis(empresa.npsMensagemPromotor || EMPRESA_PADRAO.npsMensagemPromotor, varsNps));
      sessao.origemFunil = 'nps';
      await iniciarColetaContatos(telefone, sessao, empresa);
    }
    return;
  }

  if (sessao.etapa === 'nps_aguardando_motivo_neutro') {
    try {
      if (sessao.npsRespostaId) await NPS_RESPOSTAS_COL().doc(sessao.npsRespostaId).update({ motivo: texto || '' });
    } catch (e) { console.error('[NPS] erro ao salvar motivo:', e.message); }
    await sendText(telefone, substituirVariaveis(empresa.npsMensagemNeutroFinal || EMPRESA_PADRAO.npsMensagemNeutroFinal, { empresa: empresa.nome }));
    const notaSalva = sessao.npsNota;
    await alertarGestorNps(telefone, sessao.clienteNome, notaSalva, empresa, 'neutro');
    // Opcional (desligado por padrão): a empresa pode escolher pedir as 5
    // recomendações pra quem deu nota 7-8 também, não só 9-10. Sem presente
    // imediato aqui — se completar, recebe o presente normal no final (igual
    // qualquer recomendador do Funil Start).
    if (empresa.npsPedirRecomendacaoNeutro) {
      sessao.origemFunil = 'nps';
      await iniciarColetaContatos(telefone, sessao, empresa);
    } else {
      sessao.etapa = 'finalizado';
      await saveSessao(telefone, sessao);
    }
    return;
  }

  if (sessao.etapa === 'aguardando_nome') {
    // Recusa explícita ("não quero, obrigado") não é o nome dela — sem essa
    // checagem o texto inteiro virava o nome (ex.: "Prazer, Não!" a partir de
    // "Não quero, obrigado"), e o roteiro seguia perguntando "quem te atendeu
    // hoje?" como se nada tivesse acontecido, ignorando a recusa por completo.
    if (respostaEhNegativa(texto)) {
      await sendText(telefone, 'Sem problema, super entendo! 😊 Fico por aqui então — se quiser recomendar um amigo depois, é só me chamar por aqui 🙏');
      sessao.etapa = 'finalizado';
      await saveSessao(telefone, sessao);
      return;
    }
    // Texto vazio aqui não é "sem nome nenhum" — normalmente é a pessoa
    // adiantando o passo seguinte (compartilhando os contatos ANTES de
    // responder o nome, ex.: vCard/agenda). Sem essa checagem, `clienteNome`
    // virava string vazia: a pergunta seguinte ("Prazer, {nome}!...") saía com
    // a variável {nome} literal (não tem valor pra substituir) e a etapa
    // avançava pra "vendedor" sem nunca ter o nome — quando a pessoa finalmente
    // digitava o nome dela, caía como resposta de VENDEDOR ("Não encontrei
    // esse vendedor"), uma bagunça pra desembaraçar depois. Os contatos
    // compartilhados nesse meio-tempo também ficam perdidos pro fluxo (só
    // aparecem no histórico da conversa) — por isso avisa que ainda faltam.
    if (!texto || !texto.trim()) {
      await sendText(telefone, (vCard || (contatosMultiplos && contatosMultiplos.length))
        ? 'Antes de me passar os contatos, só preciso saber seu nome 😊 Qual é o seu nome? (Depois te peço os contatos de novo, viu?)'
        : 'Acho que não veio nenhum texto 🙂 Pra começar, qual é o seu nome?');
      return;
    }
    sessao.clienteNome = (texto || '').trim();
    // Pipeline do cliente: deu o nome.
    await upsertClientePipeline(telefone, sessao.clienteNome, 'deu_nome');

    const temVendedores = empresa.vendedores && empresa.vendedores.length > 0;
    // Funil Não Cliente pode ter essa pergunta com texto próprio — vazio cai
    // no texto do Funil Start (mesmo campo de sempre, mesma regra de "vazio =
    // não pergunta" quando NENHUM dos dois estiver preenchido).
    const perguntaVend = ((sessao.origemFunil === 'naoCliente' && empresa.naoClienteMensagemPedeVendedor) || empresa.mensagemPedeVendedor || '').trim();
    // Pula "quem te atendeu?" quando não há vendedores OU a frase está VAZIA (o dono
    // escolheu não perguntar — ex.: só tem recepcionista). Nesse caso o robô usa o
    // 1º vendedor cadastrado pra se apresentar ao recomendado. Se a frase estiver
    // preenchida, pergunta normalmente (com a lista de vendedores).
    if (!temVendedores || !perguntaVend) {
      sessao.vendedorNome = temVendedores ? empresa.vendedores[0] : null;
      await iniciarColetaContatos(telefone, sessao, empresa);
      return;
    }

    sessao.etapa = 'aguardando_vendedor';
    await saveSessao(telefone, sessao);

    const listaVendedores = empresa.vendedores.map((v, i) => `${i + 1}️⃣ ${v}`).join('\n');
    const faixaVend = faixasAtivas(empresa, sessao)[0];
    const perguntaVendedor = substituirVariaveis(perguntaVend || EMPRESA_PADRAO.mensagemPedeVendedor, {
      nomeRecomendado: sessao.clienteNome.split(' ')[0], empresa: empresa.nome,
      premio: faixaVend ? faixaVend.premio : '', quantidade: faixaVend ? faixaVend.quantidade : ''
    });
    await sendText(telefone, `${perguntaVendedor}\n\n${listaVendedores}\n\n👇 _Digita o número aqui_ 👇`);
    return;
  }

  if (sessao.etapa === 'aguardando_vendedor') {
    const escolha = (texto || '').trim();
    let vendedor = null;

    const numeroEscolhido = parseInt(escolha);
    if (!isNaN(numeroEscolhido) && empresa.vendedores[numeroEscolhido - 1]) {
      vendedor = empresa.vendedores[numeroEscolhido - 1];
    } else {
      vendedor = empresa.vendedores.find(v => v.toLowerCase().includes(escolha.toLowerCase()));
    }

    if (!vendedor) {
      await sendText(telefone, 'Não encontrei esse vendedor 😊\n\n👇 _Digita o número aqui_ 👇');
      return;
    }

    sessao.vendedorNome = vendedor;
    await iniciarColetaContatos(telefone, sessao, empresa);
    return;
  }

  if (sessao.etapa === 'coletando_contatos') {
    let novosContatos = [];

    if (contatosMultiplos && contatosMultiplos.length > 0) {
      // Exige telefone válido (não só nome) — um contato sem telefone conta na
      // faixa mas nunca é chamado depois (silenciosamente), fazendo parecer que
      // o disparo "sumiu". Loga pra aparecer no log se algum contato vier quebrado.
      novosContatos = contatosMultiplos.filter(c => {
        const ok = c && c.nome && c.telefone && soDigitos(c.telefone).length >= 10;
        if (c && c.nome && !ok) console.warn(`[CONTATO-INVALIDO] "${c.nome}" descartado — telefone ausente/curto: "${c.telefone}"`);
        return ok;
      });
    } else if (vCard) {
      const c = parseVCard(vCard);
      if (c && c.nome) novosContatos = [c];
    } else if (texto) {
      const matchTelefone = texto.match(/\+?\d[\d\s().-]{8,15}\d/);
      const ehUrlOuCodigo = /https?:\/\/|\.com|\.br\//.test(texto);

      if (matchTelefone && !ehUrlOuCodigo) {
        const telefoneCru = matchTelefone[0].replace(/[^\d]/g, '');
        const telefoneValido = telefoneCru.length >= 10 && telefoneCru.length <= 13;
        const tamanhoPlausivel = texto.length <= telefoneCru.length + 60;

        if (telefoneValido && tamanhoPlausivel) {
          const nome = texto.replace(matchTelefone[0], '').replace(/[-,]/g, ' ').trim();
          novosContatos = [{
            nome: nome || 'Contato sem nome',
            telefone: telefoneCru
          }];
        }
      }
    }

    // Dedup por telefone: ignora contato que já foi coletado (cliente mandou o
    // mesmo 2x) e repetidos dentro do próprio lote — senão conta em dobro na faixa.
    if (novosContatos.length > 0) {
      const jaColetados = new Set((sessao.contatos || []).map(c => soDigitos(c && c.telefone)).filter(Boolean));
      novosContatos = novosContatos.filter(c => {
        const tel = soDigitos(c && c.telefone);
        if (tel && jaColetados.has(tel)) return false;
        if (tel) jaColetados.add(tel);
        return true;
      });
    }

    if (novosContatos.length > 0) {
      const faixaAtual = faixasAtivas(empresa, sessao)[sessao.indiceFaixaAtual];
      const contatosFaixaAtual = [...(sessao.contatosFaixaAtual || []), ...novosContatos];

      sessao.contatos = [...(sessao.contatos || []), ...novosContatos];

      if (contatosFaixaAtual.length < faixaAtual.quantidade) {
        sessao.contatosFaixaAtual = contatosFaixaAtual;
        // Reancora o follow-up "sem enviar contatos": ele acabou de mandar um,
        // então reinicia a régua a partir daqui — não faz sentido cutucar quem
        // já está respondendo.
        const marcaContatos = new Date().toISOString();
        sessao.ultimaAtividadeContatosEm = marcaContatos;
        await saveSessao(telefone, sessao);
        await agendarProximoFollowupClienteContatos(telefone, empresa, marcaContatos, 0);

        const faltam = faixaAtual.quantidade - contatosFaixaAtual.length;
        const nomesAdicionados = novosContatos.map(c => c.nome).join(', ');
        await sendText(telefone, `Anotado, ${nomesAdicionados}! ✅ Faltam ${faltam} recomendações para você garantir "${faixaAtual.premio}". Quem mais vem na sua mente?`);
      } else {
        const contatosDestaFaixa = contatosFaixaAtual.slice(0, faixaAtual.quantidade);
        const excedente = contatosFaixaAtual.slice(faixaAtual.quantidade);

        sessao.contatosFaixaAtual = [];
        await finalizarFaixa(telefone, sessao, faixaAtual, empresa, contatosDestaFaixa, excedente);
      }
    } else {
      await sendText(telefone, 'Não consegui identificar um contato aí. Pode mandar o contato direto da sua agenda? É só tocar em 📎 → Contato e escolher a pessoa. 🙂');
    }
    return;
  }

  if (sessao.etapa === 'aguardando_intervalo_proxima_faixa') {
    // Janela curta entre entregar o presente e perguntar o próximo prêmio (a
    // pergunta vem por agendamento). Não avança faixa aqui: o "ok"/"combinado"
    // que o cliente manda é resposta à mensagem anterior (avisar os amigos).
    return;
  }

  if (sessao.etapa === 'aguardando_autorizacao_proxima_faixa') {
    if (respostaEhPositiva(texto)) {
      const proximoIndice = sessao.indiceFaixaAtual + 1;
      const proximaFaixa = faixasAtivas(empresa, sessao)[proximoIndice];
      const excedentePendente = sessao.excedentePendente || [];

      sessao.indiceFaixaAtual = proximoIndice;
      sessao.contatosFaixaAtual = excedentePendente;
      sessao.excedentePendente = [];
      sessao.etapa = 'coletando_contatos';

      if (excedentePendente.length >= proximaFaixa.quantidade) {
        const contatosDestaFaixa = excedentePendente.slice(0, proximaFaixa.quantidade);
        const novoExcedente = excedentePendente.slice(proximaFaixa.quantidade);
        sessao.contatosFaixaAtual = [];
        await finalizarFaixa(telefone, sessao, proximaFaixa, empresa, contatosDestaFaixa, novoExcedente);
      } else {
        const marcaContatos = new Date().toISOString();
        sessao.ultimaAtividadeContatosEm = marcaContatos;
        await saveSessao(telefone, sessao);
        const faltam = proximaFaixa.quantidade - excedentePendente.length;
        await sendText(telefone, `Show! Faltam ${faltam} recomendações para você garantir "${proximaFaixa.premio}". Quem mais vem na sua mente?`);
        // Nova faixa, mesma trava possível — agenda o follow-up de novo.
        await agendarProximoFollowupClienteContatos(telefone, empresa, marcaContatos, 0);
      }
    } else {
      sessao.excedentePendente = [];
      sessao.etapa = 'finalizado';
      await saveSessao(telefone, sessao);
      await sendText(telefone, 'Sem problemas! Muito obrigado(a) por participar e por confiar na gente 🙏');
      // Basic com confirmação: o cliente parou aqui → pede a confirmação (menu 1/2/3)
      // pra disparar os contatos que ficaram segurados — mas com uma espera pra dar
      // tempo dele avisar as amigas antes (não vir grudado no "muito obrigado").
      if (empresa.basicConfirmarAntesDisparo && !FLUXO_CURTO_GLOBAL) await agendarPedirConfirmacaoBasic(telefone, sessao, empresa);
    }
    return;
  }

  // MODO FULL — passo 2: aguardando o cliente confirmar que encaminhou o link.
  if (sessao.etapa === 'aguardando_confirmacao_envio') {
    const t = (texto || '').toLowerCase();
    const confirmou = /envie|enviei|mandei|encaminhei|repassei|pronto|feito|j[áa] mandei|\bsim\b|\bok\b/.test(t);
    if (confirmou) {
      const faixa = sessao.premioPendente || {};
      await sendText(telefone, '🎉 Recebido! Aqui está o seu presente:');
      if (faixa.arquivo) await enviarVoucher(telefone, faixa.arquivo, faixa.premio, faixa.premio);
      else if (faixa.premio) await sendText(telefone, faixa.premio);
      if (faixa.texto) await sendText(telefone, faixa.texto);
      if (faixa.link) await sendText(telefone, faixa.link);
      // Pipeline do cliente: só agora o presente foi entregue de verdade (modo
      // Full segura até essa confirmação) — mesmo carimbo do fluxo normal.
      await upsertClientePipeline(telefone, sessao.clienteNome, 'recebeu_premio');
      sessao.etapa = 'finalizado';
      sessao.premioPendente = null;
      await saveSessao(telefone, sessao);
      await cancelarConfirmacoesEnvioFull(telefone); // confirmou → para de cobrar
      await sendText(telefone, 'Muito obrigado(a) por participar! 🙏 Assim que seus amigos resgatarem, eu te aviso 😊');
    } else {
      await sendText(telefone, 'Assim que você encaminhar a mensagem pros amigos, me manda um *"enviei"* aqui que eu solto seu presente na hora 🎁');
    }
    return;
  }

  if (sessao.etapa === 'finalizado') {
    // Enquanto o cliente está na fase de "avisar os amigos" (a espera de ~2 min ANTES
    // do menu 1/2/3, e o próprio menu aguardando resposta), a IA de atendimento NÃO
    // responde — senão um "belesa"/"ok" solto vira um "oi, como posso ajudar?" doido no
    // meio do fluxo. Ela só entra quando essa confirmação já acabou.
    const naConfirmacaoAvisar = sessao.aguardandoConfirmacaoDisparo || sessao.aguardandoIntervaloConfirmacao;
    // Conversa já terminou. Se o atendimento pós-fluxo estiver ligado, tenta
    // responder dúvidas do cliente (endereço, horário, etc.) com as infos do negócio.
    if (empresa.infoAtendimentoAtivo && texto && !naConfirmacaoAvisar && !ehFechamentoConversa(texto)) {
      let resposta = await responderPerguntaNegocio(texto, empresa);
      // A IA sinaliza com ##TRANSFERIR## quando não consegue responder → chama humano.
      if (resposta && /##TRANSFERIR##/.test(resposta)) {
        resposta = resposta.replace(/##TRANSFERIR##/g, '').trim();
        if (resposta) await sendText(telefone, resposta);
        await transferirParaAtendente(telefone, sessao.clienteNome, empresa);
      } else if (resposta) {
        await sendText(telefone, resposta);
      }
    }
    return;
  }
}

// Modo de recomendação vigente.
// API OFICIAL = SEMPRE direto ('basic'): não há risco de ban (envio compliant via
// template aprovado), então o robô fala com cada amigo direto. O fluxo Full (link
// que o cliente encaminha) NÃO se aplica no oficial — decisão do Alexandre 2026-07-29
// ("só vamos usar a api oficial, não vai existir mais o basic vs full"). A estratégia
// de "confirmar antes de disparar" fica no card "Avisar os amigos" (basicConfirmar...).
// Fora do oficial (Z-API), respeita a escolha Basic/Full do painel.
// FLUXO CURTO GLOBAL — simplifica a experiência do recomendador pra TODAS as
// empresas (decisão do Alexandre 2026-11-21): agradecimento → nome → contatos →
// prêmio na hora → 1 lembrete → fim. Força modo 'basic', pula "quem te atendeu?"
// (vendedor) e DESLIGA todas as perguntas de "já avisou os amigos?" (modo Full,
// confirmação antes do disparo e follow-up). Vira false pra reverter tudo de uma vez.
const FLUXO_CURTO_GLOBAL = true;

function modoRecAtual(empresa) {
  if (FLUXO_CURTO_GLOBAL) return 'basic';
  if (empresa && empresa.whatsappTipo === 'oficial') return 'basic';
  const m = empresa && empresa.modoRecomendacao;
  return (m === 'full' || m === 'official') ? 'full' : 'basic';
}

// Conta quantas variáveis ({{1}}, {{2}}...) o corpo do template aprovado tem —
// pra mandar EXATAMENTE essa quantidade de parâmetros (a Meta rejeita se sobrar
// ou faltar). Assim o dono pode criar template com 1, 2 ou 3 variáveis à vontade.
// Cacheia por (waba, template) por 1h. Null = não conseguiu descobrir.
// Busca o template aprovado na Meta e devolve { n: nº de variáveis, categoria:
// 'marketing'|'utility'|'authentication' }. Usado pra (1) mandar a qtd certa de
// parâmetros e (2) precificar o disparo no pré-pago. Cacheia por (waba, template) 1h.
const _templateInfoCache = {};
async function getTemplateInfo(oficial, templateName) {
  if (!oficial || !oficial.wabaId || !oficial.token || !templateName) return null;
  const key = oficial.wabaId + '|' + templateName;
  const cache = _templateInfoCache[key];
  if (cache && (Date.now() - cache.em) < 60 * 60 * 1000) return cache.info;
  try {
    const resp = await axios.get(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${oficial.wabaId}/message_templates`,
      { params: { name: templateName }, headers: { Authorization: `Bearer ${oficial.token}` }, timeout: 6000 }
    );
    const arr = (resp.data && resp.data.data) || [];
    const tpl = arr.find(t => t.name === templateName) || arr[0];
    if (!tpl) return null;
    const body = (tpl.components || []).find(c => String(c.type || '').toUpperCase() === 'BODY');
    const txt = (body && body.text) || '';
    const nums = (txt.match(/\{\{\s*(\d+)\s*\}\}/g) || []).map(m => parseInt(m.replace(/\D/g, ''), 10));
    const n = nums.length ? Math.max(...nums) : 0;
    const categoria = String(tpl.category || 'MARKETING').toLowerCase();
    // Cabeçalho do template — se for IMAGE/VIDEO/DOCUMENT, a Meta EXIGE mandar
    // uma URL de mídia em todo envio (não fica salva no template pra sempre).
    // Sem isso o envio é recusado com "Format mismatch, expected IMAGE...".
    const header = (tpl.components || []).find(c => String(c.type || '').toUpperCase() === 'HEADER');
    const headerFormat = header ? String(header.format || 'TEXT').toUpperCase() : null;
    // Idioma real aprovado na Meta (ex.: "en_US" pro hello_world de exemplo) — o
    // botão de teste mandava sempre 'pt_BR' fixo, então testar um template que
    // não é português (ex.: o hello_world de amostra) sempre dava "does not
    // exist in pt_BR", mesmo o template existindo — só existia noutro idioma.
    const info = { n, categoria, idioma: tpl.language || 'pt_BR', texto: txt, headerFormat };
    _templateInfoCache[key] = { info, em: Date.now() };
    console.log(`[TEMPLATE-INFO] ${templateName}: ${n} variável(is), categoria=${categoria}`);
    return info;
  } catch (e) {
    console.warn('[TEMPLATE-INFO] falha ao buscar template:', e.response ? JSON.stringify(e.response.data).slice(0, 160) : e.message);
    return null;
  }
}
// Compat: só o nº de variáveis (usado pra fatiar os parâmetros do disparo).
async function getTemplateVarCount(oficial, templateName) {
  const info = await getTemplateInfo(oficial, templateName);
  return info ? info.n : null;
}

// ============================================================
// PRÉ-PAGO — saldo por empresa, débito por mensagem oficial, bloqueio no zero
// ============================================================
// Modelo: o dono (Alexandre) pluga o número oficial DELE pra clientes que ainda
// não têm Meta própria. Cada mensagem paga (template) desconta do saldo pré-pago
// da empresa. Cliente paga Pix → admin lança o saldo → o sistema debita sozinho.
// Só vale pra empresas com `prepagoAtivo` = true (as que têm Meta própria pagam
// direto a Meta e NÃO entram nessa cobrança).
const PRECO_MKT_PADRAO = 35;   // R$0,35 por mensagem de Marketing
const PRECO_UTIL_PADRAO = 5;   // R$0,05 por mensagem de Utility

function precoDaCategoria(empresa, categoria) {
  if (categoria === 'utility') return (empresa && empresa.precoUtilCentavos != null) ? empresa.precoUtilCentavos : PRECO_UTIL_PADRAO;
  // marketing (e qualquer outra) usa o preço de marketing (mais caro, seguro).
  return (empresa && empresa.precoMktCentavos != null) ? empresa.precoMktCentavos : PRECO_MKT_PADRAO;
}

// Preço OFICIAL da Meta (o que a Meta cobra do cliente direto, não a gente) por
// categoria — usado só pra ESTIMATIVA de gasto de quem tem conta própria (sem
// prepagoAtivo). Rate card oficial Brasil/BRL confirmado em 14/11/2026 (página
// oficial da Meta + batido com fatura real de cliente) — vale como PADRÃO pra
// todo cliente de conta própria; o admin pode sobrescrever por empresa se a
// Meta reajustar (até 4x/ano) ou se o cliente tiver um nível de volume diferente.
const PRECO_META_MKT_PADRAO = 32.17;  // R$0,3217 por mensagem de Marketing
const PRECO_META_UTIL_PADRAO = 3.5;   // R$0,0350 por mensagem de Utility
const PRECO_META_AUTH_PADRAO = 3.5;   // R$0,0350 por mensagem de Authentication
function precoMetaOficialDaCategoria(empresa, categoria) {
  if (categoria === 'authentication') return (empresa && empresa.precoMetaAuthCentavos != null) ? empresa.precoMetaAuthCentavos : PRECO_META_AUTH_PADRAO;
  if (categoria === 'utility') return (empresa && empresa.precoMetaUtilCentavos != null) ? empresa.precoMetaUtilCentavos : PRECO_META_UTIL_PADRAO;
  return (empresa && empresa.precoMetaMktCentavos != null) ? empresa.precoMetaMktCentavos : PRECO_META_MKT_PADRAO; // marketing (e qualquer outra)
}

// Debita o custo de UM envio oficial, de forma atômica. Retorna:
//   { permitido, valorCentavos, saldoDepois, semSaldo?, semCobranca?, gratis? }
// - categoria 'servico' (texto livre na janela 24h) = grátis, sempre permitido.
// - empresa sem prepagoAtivo = não cobra, sempre permitido.
// - saldo insuficiente = permitido:false (bloqueia o envio).
async function cobrarEnvioOficial(empresaId, categoria) {
  if (!empresaId || !db) return { permitido: true, valorCentavos: 0, semCobranca: true };
  if (categoria === 'servico') return { permitido: true, valorCentavos: 0, gratis: true };
  const ref = EMPRESAS_COL().doc(empresaId);
  try {
    const resultado = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? snap.data() : {};
      if (!d.prepagoAtivo) return { permitido: true, valorCentavos: 0, semCobranca: true, estimativaCentavos: precoMetaOficialDaCategoria(d, categoria) };
      const preco = precoDaCategoria(d, categoria);
      const saldo = d.saldoCentavos || 0;
      if (saldo < preco) return { permitido: false, valorCentavos: preco, saldoDepois: saldo, semSaldo: true };
      const novo = saldo - preco;
      tx.update(ref, { saldoCentavos: novo });
      return { permitido: true, valorCentavos: preco, saldoDepois: novo };
    });
    if (resultado.permitido && resultado.valorCentavos > 0) {
      try {
        await TRANSACOES_COL().add({
          empresaId, tipo: 'debito', valorCentavos: resultado.valorCentavos,
          saldoDepois: resultado.saldoDepois, categoria, motivo: `Mensagem oficial (${categoria})`,
          em: new Date().toISOString()
        });
      } catch (e) { console.warn('[PREPAGO] falha ao logar débito:', e.message); }
    } else if (resultado.semCobranca) {
      // Conta própria da Meta: não desconta nada nosso, mas registra a
      // mensagem/categoria pra virar ESTIMATIVA de gasto na aba "Custos" do
      // cliente (preço oficial da Meta, informado pelo admin — ver precoMetaOficialDaCategoria).
      try {
        await TRANSACOES_COL().add({
          empresaId, tipo: 'estimativa', valorCentavos: resultado.estimativaCentavos || 0,
          categoria, motivo: `Mensagem oficial (${categoria}) — estimativa Meta (conta própria)`,
          em: new Date().toISOString()
        });
      } catch (e) { console.warn('[CUSTOS] falha ao logar estimativa:', e.message); }
    }
    return resultado;
  } catch (e) {
    // Em falha de infra NÃO bloqueia (evita travar envio por erro do Firestore); loga.
    console.error('[PREPAGO] erro na cobrança:', e.message);
    return { permitido: true, valorCentavos: 0, erro: e.message, semCobranca: true };
  }
}

// Credita saldo (recarga via Pix lançada pelo admin, ou ESTORNO de envio que falhou).
async function creditarSaldo(empresaId, valorCentavos, motivo, por) {
  if (!empresaId || !valorCentavos || valorCentavos <= 0 || !db) return null;
  const ref = EMPRESAS_COL().doc(empresaId);
  const novo = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const saldo = (snap.exists && snap.data().saldoCentavos) || 0;
    const n = saldo + valorCentavos;
    tx.update(ref, { saldoCentavos: n });
    return n;
  });
  try {
    await TRANSACOES_COL().add({
      empresaId, tipo: 'credito', valorCentavos, saldoDepois: novo,
      motivo: motivo || 'Recarga', por: por || null, em: new Date().toISOString()
    });
  } catch (e) { console.warn('[PREPAGO] falha ao logar crédito:', e.message); }
  return novo;
}

// Descobre AUTOMATICAMENTE o número do WhatsApp conectado (Z-API) — pra montar o
// link do Full sem pedir na mão (o robô já está ligado num número, o sistema sabe qual).
// Cacheia em memória por empresa. Fallback: número salvo manualmente, se houver.
const _numeroConectadoCache = {};
// Guarda o número CONECTADO informado pelo webhook do Z-API (connectedPhone) —
// escreve no Firestore só quando muda (evita gravar a cada mensagem).
const _ultimoNumConectado = {};
async function salvarNumeroConectado(empresaId, numero) {
  if (!empresaId || !numero || _ultimoNumConectado[empresaId] === numero) return;
  _ultimoNumConectado[empresaId] = numero;
  _numeroConectadoCache[empresaId] = { numero, em: Date.now() };
  try {
    await EMPRESAS_COL().doc(empresaId).set({ configuracao: { numeroConectado: numero } }, { merge: true });
    console.log(`[NUM-CONECTADO] salvo do webhook: ${empresaId} → ${numero}`);
  } catch (e) { console.warn('salvarNumeroConectado:', e.message); }
}

async function getNumeroConectado(empresa) {
  const eid = empresaIdAtual();
  // 0) Modo Oficial: o número REAL é o da conta na Meta (display_phone_number),
  // não o numeroConectado que possa ter sobrado de uma sessão Z-API antiga.
  if (empresa && empresa.whatsappTipo === 'oficial') {
    const numOf = await getNumeroOficial(oficialDaEmpresa(empresa));
    if (numOf) return numOf;
  }
  // 1) Fonte MAIS confiável: número que o webhook do Z-API informou (connectedPhone).
  const doWebhook = String((empresa && empresa.numeroConectado) || '').replace(/\D/g, '') || null;
  if (doWebhook) return doWebhook;
  // Evolution: o número vem do webhook (campo `sender`) — nunca perguntar à Z-API.
  if (empresa && empresa.whatsappTipo === 'evolution') return String((empresa && empresa.numeroWhatsapp) || '').replace(/\D/g, '') || null;
  const cache = _numeroConectadoCache[eid];
  if (cache && (Date.now() - cache.em) < 60 * 1000 && cache.numero) return cache.numero;
  const fallback = String((empresa && empresa.numeroWhatsapp) || '').replace(/\D/g, '') || null;
  let numero = fallback;
  try {
    const cfg = zapiDaEmpresa(empresa);
    if (cfg && cfg.instanceId && cfg.token) {
      const resp = await axios.get(`${zapiBaseUrl(cfg)}/device`, { headers: zapiHeaders(cfg), timeout: 6000 });
      const d = resp.data || {};
      // Z-API pode devolver o número em vários campos, dependendo da versão.
      const p = String(
        d.phone || d.numero || d.number || d.connectedPhone || d.phoneNumber ||
        (d.device && (d.device.phone || d.device.wid)) ||
        (d.value && d.value.phone) || (d.info && d.info.phone) || ''
      ).replace(/\D/g, '');
      console.log(`[NUM-CONECTADO] ${eid} device=${JSON.stringify(d).slice(0,180)} → phone=${p || '(vazio)'} fallback=${fallback}`);
      if (p) numero = p;
    }
  } catch (e) { console.warn(`[NUM-CONECTADO] ${eid} falha no /device:`, e.message, '→ usando fallback', fallback); }
  if (numero) _numeroConectadoCache[eid] = { numero, em: Date.now() };
  return numero;
}

// Link de resgate que o cliente encaminha (modo Full): o amigo toca e chama o
// número da empresa com um código de indicação (#r<código>). Null se não houver número.
function linkResgateFull(numero, telefoneRecomendador) {
  const num = String(numero || '').replace(/\D/g, '');
  if (!num) return null;
  const num55 = num.startsWith('55') ? num : '55' + num;
  const cod = codigoNicho('ref' + String(telefoneRecomendador)); // 4 chars opacos, reusa o hash
  const texto = `Olá! Quero resgatar meu presente 🎁 #r${cod}`;
  return `https://wa.me/${num55}?text=${encodeURIComponent(texto)}`;
}

// Referências do modo Full: código opaco (#r<cod>) → quem indicou. Assim, quando
// o amigo chega pelo link, a gente sabe atribuir a indicação ao cliente certo.
const REFS_COL = () => db.collection('recomendacao_refs');
function detectarResgateFull(texto) {
  if (!texto) return null;
  const m = String(texto).toLowerCase().match(/#r([a-z0-9]{4})\b/);
  return m ? m[1] : null;
}
async function buscarRefFull(code) {
  try {
    const snap = await REFS_COL().doc(`${empresaIdAtual()}__${code}`).get();
    return snap.exists ? snap.data() : null;
  } catch (e) { console.error('buscarRefFull:', e.message); return null; }
}
async function salvarRefFull(code, telefoneRecomendador, sessao) {
  try {
    await REFS_COL().doc(`${empresaIdAtual()}__${code}`).set({
      codigo: code, empresaId: empresaIdAtual(),
      telefoneRecomendador, nomeRecomendador: sessao.clienteNome || '',
      vendedorNome: sessao.vendedorNome || '',
      // Rede de lojas: sem isso, quando o amigo clica no link (chega com
      // "#r<código>", que não bate com frase-gatilho de oferta nenhuma), o
      // sistema não tem como saber de qual loja veio — e ele recebia sempre o
      // conteúdo da oferta Padrão, mesmo tendo sido indicado por alguém de
      // outra loja.
      ofertaId: sessao.ofertaId || null,
      criadoEm: new Date().toISOString()
    }, { merge: true });
  } catch (e) { console.error('salvarRefFull:', e.message); }
}

// Conclusão no modo FULL: NÃO dispara pros amigos e NÃO entrega o presente ainda.
// Manda o link pro cliente encaminhar e segura o presente até ele confirmar "enviei".
async function finalizarFaixaFull(telefone, sessao, faixa, empresa, contatosDestaFaixa) {
  await sendText(telefone, `🎉 Perfeito! Você completou ${contatosDestaFaixa.length} recomendações — falta só o último passo pra liberar seu presente!`);

  // Cria os leads (dado/atribuição no CRM) — mas NÃO dispara pros amigos.
  for (const contato of contatosDestaFaixa) {
    try {
      await criarLead({
        nomeRecomendado: contato.nome, telefoneRecomendado: contato.telefone,
        nomeRecomendador: sessao.clienteNome, telefoneRecomendador: telefone,
        vendedor: sessao.vendedorNome, empresaId: empresaIdAtual()
      });
    } catch (err) { console.error('Erro ao criar lead no CRM (full):', err.message); }
  }

  const primeiroNome = (sessao.clienteNome || '').split(' ')[0];
  const vars = { nomeRecomendado: primeiroNome, recomendador: primeiroNome, empresa: empresa.nome };
  await sendText(telefone, substituirVariaveis(empresa.fullMensagemPasso2 || EMPRESA_PADRAO.fullMensagemPasso2, vars));
  // Guarda a referência (código → quem indicou) pra atribuir quando o amigo chegar.
  await salvarRefFull(codigoNicho('ref' + telefone), telefone, sessao);
  const numeroLink = await getNumeroConectado(empresa); // descobre sozinho o número do robô
  const link = linkResgateFull(numeroLink, telefone);
  const msgEncaminhar = substituirVariaveis(empresa.fullMensagemEncaminhar || EMPRESA_PADRAO.fullMensagemEncaminhar, vars);
  await sendText(telefone, msgEncaminhar + (link ? `\n\n${link}` : ''));

  sessao.etapa = 'aguardando_confirmacao_envio';
  sessao.premioPendente = faixa;
  await saveSessao(telefone, sessao);
  // Começa a cobrar o "enviei" (lembretes editáveis) caso o cliente não confirme.
  try { await agendarConfirmacaoEnvioFull(telefone, empresa, 0); } catch (e) { console.error('agendarConfirmacaoEnvioFull:', e.message); }
}

// Agenda o disparo escalonado (anti-rajada) pros recomendados. Reutilizável:
// chamado na hora (Basic normal) ou depois da confirmação (Basic com confirmação).
async function dispararRecomendados(nomeRecomendador, vendedorNome, contatos, empresa, telefoneRecomendador) {
  // O atraso base + intervalo aleatório entre contatos existem só como anti-ban
  // pro Z-API (automação não-oficial, risco de shadow ban em rajada). Na API
  // Oficial o envio passa pelo canal oficial da Meta, sem esse risco — dispara
  // pra todo mundo imediatamente.
  const ehOficial = empresa.whatsappTipo === 'oficial';
  console.log(`[DISPARO] chamado: ${(contatos || []).length} contato(s) | empresa=${empresa.nome} | tempoEspera=${ehOficial ? 0 : (empresa.tempoEsperaConversaoMin || 0)}min | contatos=${JSON.stringify((contatos || []).map(c => c && c.telefone))}`);
  const baseMs = ehOficial ? 0 : Math.max(0, empresa.tempoEsperaConversaoMin || 0) * 60 * 1000;
  const gapMinMs = ehOficial ? 0 : Math.max(0, (empresa.recomendadoGapMinMin != null ? empresa.recomendadoGapMinMin : 3)) * 60 * 1000;
  const gapMaxMs = ehOficial ? 0 : Math.max(gapMinMs, (empresa.recomendadoGapMaxMin != null ? empresa.recomendadoGapMaxMin : 8) * 60 * 1000);
  let offsetMs = 0;
  for (const contato of (contatos || [])) {
    try {
      // Nunca contata quem se descadastrou (opt-out permanente).
      if (contato.telefone && await estaDescadastrado(contato.telefone)) {
        console.log(`[OPT-OUT] pulando ${contato.telefone} (descadastrado)`);
        continue;
      }
      const executarEm = new Date(Date.now() + baseMs + offsetMs).toISOString();
      if (contato.telefone) {
        const snapPendentes = await AGENDAMENTOS_COL()
          .where('status', '==', 'pendente').where('tipo', '==', 'iniciar_conversa_recomendado').get();
        const batch = db.batch();
        snapPendentes.forEach(doc => { if (doc.data().dados?.contato?.telefone === contato.telefone) batch.update(doc.ref, { status: 'cancelado' }); });
        await batch.commit();
      }
      await criarAgendamento({ tipo: 'iniciar_conversa_recomendado', executarEm, dados: { contato, nomeRecomendador, vendedorNome, telefoneRecomendador } });
      offsetMs += gapMinMs + Math.random() * (gapMaxMs - gapMinMs);
    } catch (err) { console.error('Erro ao agendar recomendado:', err.message); }
  }
}

// ---- Basic com CONFIRMAÇÃO — lembretes e detecção ----
function ehConfirmacaoDisparo(texto) {
  const t = (texto || '').toLowerCase().trim();
  // Negação primeiro: "ainda não avisei", "não pode" etc NÃO é confirmação.
  if (/\bn[ãa]o\b|ainda/.test(t)) return false;
  // "ok" solto NÃO conta (o cliente diz "ok"/"valeu" à toa e disparava sem querer).
  // Ele confirma com o número 1 (tratado à parte) ou "pode mandar"/"já avisei".
  return /pode mandar|pode enviar|pode chamar|pode sim|confirmo|avisei|mandei|enviei|enviado|encaminhei|encaminhado|^pode$|^sim$|^prontinho$|^pronto$|^feito$/.test(t);
}
async function agendarConfirmacaoDisparo(telefone, empresa, indice) {
  const cad = empresa.basicConfirmacaoCadencia || EMPRESA_PADRAO.basicConfirmacaoCadencia || [];
  const item = cad[indice];
  if (!item) return;
  const esperaMinUsado = Math.max(1, parseInt(item.esperaMin, 10) || 120);
  const executarEm = new Date(Date.now() + esperaMinUsado * 60000).toISOString();
  console.log(`[BASIC-CONFIRM] agendando lembrete indice=${indice} pra ${telefone}: esperaMin salvo=${item.esperaMin} (usado=${esperaMinUsado}) executarEm=${executarEm}`);
  await criarAgendamento({ tipo: 'confirmar_disparo', executarEm, dados: { telefone, indice } });
}
// Rede de segurança INDEPENDENTE da corrente de lembretes: cada lembrete se
// auto-agenda em cadeia (agendarConfirmacaoDisparo chama a si mesmo pro próximo
// índice) — se QUALQUER elo dessa cadeia falhar (número ficou pausado bem na
// hora, sessão foi resetada por outro motivo, etc.), a corrente para
// silenciosamente e a decisão final ("disparar mesmo assim" ou não) nunca
// chega a rodar. Os amigos ficam "na fila" pra sempre, sem erro nenhum
// aparecer pra ninguém perceber. Esse agendamento é criado UMA VEZ, já com o
// prazo final calculado (soma de todos os lembretes + folga), e não depende
// de nenhum lembrete anterior ter disparado certo — na hora marcada, se ainda
// estiver esperando confirmação, aplica a política sozinho.
async function agendarPrazoFinalConfirmacaoDisparo(telefone, empresa) {
  const cad = empresa.basicConfirmacaoCadencia || EMPRESA_PADRAO.basicConfirmacaoCadencia || [];
  const totalMin = cad.reduce((soma, item) => soma + Math.max(1, parseInt(item && item.esperaMin, 10) || 0), 0);
  const executarEm = new Date(Date.now() + (totalMin + 10) * 60000).toISOString(); // +10min de folga
  await criarAgendamento({ tipo: 'confirmar_disparo_prazo_final', executarEm, dados: { telefone } });
}
async function cancelarConfirmacoesDisparo(telefone) {
  // Cancela tanto os lembretes em cadeia quanto a rede de segurança (prazo
  // final) — sem isso, o prazo final ainda dispararia mais tarde. Não é uma
  // proteção CRÍTICA (o handler dos dois já confere aguardandoConfirmacaoDisparo
  // antes de agir, então nunca dispara em dobro), mas evita rodar à toa.
  try {
    for (const tipo of ['confirmar_disparo', 'confirmar_disparo_prazo_final']) {
      const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').where('tipo', '==', tipo).get();
      const batch = db.batch(); let n = 0;
      snap.forEach(doc => {
        const d = doc.data();
        if ((d.dados && d.dados.telefone) === telefone && (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual()) { batch.update(doc.ref, { status: 'cancelado' }); n++; }
      });
      if (n) await batch.commit();
    }
  } catch (e) { console.error('cancelarConfirmacoesDisparo:', e.message); }
}

// Basic com confirmação: envia o menu (1/2/3) e agenda os lembretes de cobrança.
async function pedirConfirmacaoDisparoBasic(telefone, sessao, empresa) {
  sessao.aguardandoConfirmacaoDisparo = true;
  await saveSessao(telefone, sessao);
  const nome = (sessao.clienteNome || '').split(' ')[0] || 'você';
  const varsC = { nomeRecomendado: nome, recomendador: nome, empresa: empresa.nome };
  await sendText(telefone, substituirVariaveis(empresa.basicConfirmMensagem || EMPRESA_PADRAO.basicConfirmMensagem, varsC));
  try { await agendarConfirmacaoDisparo(telefone, empresa, 0); } catch (e) { console.error('agendarConfirmacaoDisparo:', e.message); }
  try { await agendarPrazoFinalConfirmacaoDisparo(telefone, empresa); } catch (e) { console.error('agendarPrazoFinalConfirmacaoDisparo:', e.message); }
}
// Espera alguns minutos (avisarConfirmDelayMin, padrão 2) depois do "muito obrigado"
// antes de mandar o menu "avisar os amigos" (1/2/3), pra não vir grudado e dar tempo
// do cliente realmente avisar as amigas que recomendou.
async function agendarPedirConfirmacaoBasic(telefone, sessao, empresa) {
  const min = Math.max(1, parseInt(empresa.avisarConfirmDelayMin, 10) || EMPRESA_PADRAO.avisarConfirmDelayMin || 2);
  sessao.aguardandoIntervaloConfirmacao = true;
  await saveSessao(telefone, sessao);
  const executarEm = new Date(Date.now() + min * 60000).toISOString();
  await criarAgendamento({ tipo: 'pedir_confirmacao_basic', executarEm, dados: { telefone } });
}
// Agenda (com intervalo) a pergunta "quer liberar o próximo prêmio?", pra não
// encavalar com a mensagem anterior (o "combinado?" de avisar os amigos).
async function agendarPerguntaProximaFaixa(telefone, empresa) {
  const min = Math.max(1, parseInt(empresa.intervaloProximaFaixaMin, 10) || EMPRESA_PADRAO.intervaloProximaFaixaMin || 1);
  const executarEm = new Date(Date.now() + min * 60000).toISOString();
  await criarAgendamento({ tipo: 'perguntar_proxima_faixa', executarEm, dados: { telefone } });
}

// ---- Full: cobrança do "enviei" (cliente confirmar que encaminhou o link) ----
async function agendarConfirmacaoEnvioFull(telefone, empresa, indice) {
  const cad = empresa.fullConfirmacaoCadencia || EMPRESA_PADRAO.fullConfirmacaoCadencia || [];
  const item = cad[indice];
  if (!item) return;
  const executarEm = new Date(Date.now() + Math.max(1, parseInt(item.esperaMin, 10) || 120) * 60000).toISOString();
  await criarAgendamento({ tipo: 'confirmar_envio_full', executarEm, dados: { telefone, indice } });
}
async function cancelarConfirmacoesEnvioFull(telefone) {
  try {
    const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').where('tipo', '==', 'confirmar_envio_full').get();
    const batch = db.batch(); let n = 0;
    snap.forEach(doc => {
      const d = doc.data();
      if ((d.dados && d.dados.telefone) === telefone && (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual()) { batch.update(doc.ref, { status: 'cancelado' }); n++; }
    });
    if (n) await batch.commit();
  } catch (e) { console.error('cancelarConfirmacoesEnvioFull:', e.message); }
}

// Números de TESTE do Alexandre: testam o fluxo várias vezes, então ficam livres
// das travas de presente (não-cumulativo) e de recomendado repetido.
const NUMEROS_TESTE_LIVRES = new Set(['5511913269690', '5511921086635']);
function ehNumeroTesteLivre(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  return NUMEROS_TESTE_LIVRES.has(d) || NUMEROS_TESTE_LIVRES.has('55' + d);
}

async function finalizarFaixa(telefone, sessao, faixa, empresa, contatosDestaFaixa, excedente) {
  // Pipeline do cliente: recomendou (completou uma faixa) — guarda a lista completa
  // de amigos indicados (sessao.contatos) pra o CRM mostrar todos, mesmo os pendentes.
  await upsertClientePipeline(telefone, sessao.clienteNome, 'recomendou', sessao.contatos || contatosDestaFaixa);
  // MODO FULL: caminho próprio (inbound) — segura presente e não dispara pros amigos.
  if (modoRecAtual(empresa) === 'full') {
    await finalizarFaixaFull(telefone, sessao, faixa, empresa, contatosDestaFaixa);
    return;
  }

  // Presente NÃO-CUMULATIVO: quem chegou como RECOMENDADO (ganhou desconto de
  // indicação) e virou cliente nessa mesma visita não ganha TAMBÉM o presente de
  // cliente (por recomendar) agora — fica guardado pra próxima visita (quando
  // completar outra faixa de novo). Só checa uma vez por telefone (descontoIndicadoTratado):
  // depois da 1ª vez resolvido (entregue na hora ou adiado e já liberado), vira
  // cliente normal pra sempre, sem checar de novo a cada faixa.
  let presenteAdiado = false;
  if (ehNumeroTesteLivre(telefone)) {
    sessao.premioClienteAdiado = null; // número de teste: sempre recebe na hora
  } else if (!sessao.descontoIndicadoTratado) {
    sessao.descontoIndicadoTratado = true;
    try {
      const leadsSnap = await LEADS_COL()
        .where('telefoneRecomendado', '==', telefone)
        .where('empresaId', '==', empresaIdAtual())
        .where('bonusPago', '==', true)
        .limit(1).get();
      presenteAdiado = !leadsSnap.empty;
    } catch (e) { console.error('[PRESENTE-ADIADO] erro ao checar desconto de indicação:', e.message); }
  }

  if (presenteAdiado && !sessao.premioClienteAdiado) {
    // Guarda ESSE presente pra entregar só na próxima faixa completada (não
    // acumula com o desconto de indicação que ela já usou agora).
    sessao.premioClienteAdiado = faixa;
    await sendText(telefone, `🎉 Perfeito! Você completou ${contatosDestaFaixa.length} recomendações.`);
    await sendText(telefone, `🎁 Como você já usou o desconto de quem foi indicado nessa visita, esse presente não acumula — mas fica *guardado* e eu libero na sua *próxima* recomendação, combinado? 😊`);
  } else {
    // Entrega normal — OU libera agora o presente que tinha ficado guardado
    // (sessao.premioClienteAdiado) de uma faixa anterior, se houver.
    const faixaAEntregar = sessao.premioClienteAdiado || faixa;
    sessao.premioClienteAdiado = null;
    await sendText(telefone, `🎉 Perfeito! Você completou ${contatosDestaFaixa.length} recomendações.`);
    await sendText(telefone, `🎁 Aqui está o seu presente:`);

    // Ordem congruente: presente (imagem) → mensagem de orientação → link
    if (faixaAEntregar.arquivo) {
      await enviarVoucher(telefone, faixaAEntregar.arquivo, faixaAEntregar.premio, faixaAEntregar.premio);
      // A mídia (imagem/PDF) demora pra ser processada e entregue pelo WhatsApp — sem
      // esse respiro o texto de orientação ("clique no link abaixo") CHEGA ANTES da
      // imagem. Espera um pouco pra garantir que a imagem apareça primeiro.
      await new Promise(r => setTimeout(r, 2500));
    } else {
      await sendText(telefone, faixaAEntregar.premio);
    }

    if (faixaAEntregar.texto) {
      await sendText(telefone, faixaAEntregar.texto);
    }

    if (faixaAEntregar.link) {
      await sendText(telefone, faixaAEntregar.link);
    }
  }

  // Pipeline do cliente: só avança pra "recebeu o prêmio" AQUI, depois que o
  // voucher/presente já foi mandado de verdade — não lá em cima (onde só marca
  // "recomendou", ao completar a faixa, antes de qualquer coisa ser entregue).
  await upsertClientePipeline(telefone, sessao.clienteNome, 'recebeu_premio');

  // Funil Não Cliente e Funil Base (NPS) podem ter esse aviso com texto
  // próprio — vazio cai no texto do Funil Start, mesma regra de sempre
  // (campo vazio = não envia nada).
  const msgValidarAmigo = (sessao.origemFunil === 'naoCliente' && empresa.naoClienteMensagemValidarAmigo)
    || (sessao.origemFunil === 'nps' && empresa.npsMensagemValidarAmigo)
    || (empresa.mensagemValidarAmigo ?? EMPRESA_PADRAO.mensagemValidarAmigo);
  if (msgValidarAmigo && msgValidarAmigo.trim()) {
    await sendText(telefone, substituirVariaveis(msgValidarAmigo, {
      nomeRecomendado: (sessao.clienteNome || '').split(' ')[0],
      empresa: empresa.nome
    }));
  }

  // OBS: o lead (card no CRM) NÃO é criado aqui. Ele nasce só quando o robô
  // realmente manda a mensagem pro amigo (em iniciarConversaRecomendado), pra o
  // card não aparecer enquanto ainda estamos conversando com o recomendador.

  // Agenda o follow-up do recomendador (só uma vez, no 1º prêmio completado):
  // ele já mandou recomendações, então começa a série de lembretes pra avisar
  // os amigos. Só agenda se o recurso estiver ligado no painel.
  // NÃO roda junto com o Basic+confirmação: os dois pedem "avise seus amigos"
  // e encavalariam as mensagens (o Basic+confirmação já cobra isso com cadência).
  if (empresa.followupRecomendadorAtivo && !sessao.followupRecomendadorAgendado && !empresa.basicConfirmarAntesDisparo && !FLUXO_CURTO_GLOBAL) {
    sessao.followupRecomendadorAgendado = true;
    try { await agendarFollowupRecomendador(telefone, empresa, 0); } catch (e) { console.error('agendarFollowupRecomendador:', e.message); }
  }

  // Basic com CONFIRMAÇÃO: acumula os contatos e NÃO dispara agora — segura até
  // o cliente confirmar. Só começa a pedir confirmação quando não há mais faixas.
  const gated = empresa.basicConfirmarAntesDisparo && !FLUXO_CURTO_GLOBAL;
  if (gated) {
    sessao.contatosPendentesDisparo = [...(sessao.contatosPendentesDisparo || []), ...contatosDestaFaixa];
  }

  const proximaFaixa = faixasAtivas(empresa, sessao)[sessao.indiceFaixaAtual + 1];

  if (!proximaFaixa) {
    sessao.etapa = 'finalizado';
    sessao.faixaFinal = faixa;
    await saveSessao(telefone, sessao);
    await sendText(telefone, 'Muito obrigado(a) por participar e por confiar na gente! 🙏');
    // Basic com confirmação: agora sim pede a confirmação (menu 1/2/3) pra disparar os
    // contatos segurados — mas com uma espera (avisarConfirmDelayMin, padrão 2 min) pra
    // não vir grudado no "muito obrigado" e dar tempo do cliente avisar as amigas.
    if (gated) await agendarPedirConfirmacaoBasic(telefone, sessao, empresa);
  } else {
    // Monta a pergunta do próximo prêmio, mas NÃO envia agora — agenda com intervalo
    // (≥1 min) pra não encavalar com o aviso anterior de avisar os amigos.
    let pergunta;
    if (excedente.length > 0) {
      const palavraContato = excedente.length === 1 ? 'contato' : 'contatos';
      pergunta = `E olha, você já mandou ${excedente.length} ${palavraContato} a mais! Quer completar mais ${proximaFaixa.quantidade - excedente.length} recomendações e ganhar "${proximaFaixa.premio}"?`;
    } else {
      const incremento = proximaFaixa.quantidade - faixa.quantidade;
      pergunta = `Quer liberar o próximo prêmio? São +${incremento} recomendações e o prêmio é "${proximaFaixa.premio}". Quer continuar?`;
    }
    sessao.etapa = 'aguardando_intervalo_proxima_faixa';
    sessao.excedentePendente = excedente;
    sessao.proximaFaixaPergunta = pergunta;
    await saveSessao(telefone, sessao);
    try { await agendarPerguntaProximaFaixa(telefone, empresa); } catch (e) { console.error('agendarPerguntaProximaFaixa:', e.message); }
  }

  // Disparo pros recomendados: no Basic normal, sai agora (escalonado/anti-rajada).
  // No Basic-com-confirmação, NÃO sai agora — só depois do cliente confirmar.
  if (!gated) {
    await dispararRecomendados(sessao.clienteNome, sessao.vendedorNome, contatosDestaFaixa, empresa, telefone);
  }

  console.log(`[FAIXA FINALIZADA] ${sessao.clienteNome} via ${sessao.vendedorNome} — ${contatosDestaFaixa.length} contatos${gated ? ' (segurando p/ confirmação)' : ''}, ${excedente.length} excedentes pendentes`);
}

// ============================================================
// ROTEIRO DO RECOMENDADO — etapas com confirmação e cadência
// ============================================================

function substituirVariaveis(template, variaveis) {
  if (!template) return '';
  const v = variaveis || {};
  // Mapa de variáveis aceitas (case-insensitive) com apelidos amigáveis,
  // pra perdoar variações que o usuário escreva no painel.
  const mapa = {
    nomerecomendado: v.nomeRecomendado, nome: v.nomeRecomendado, recomendado: v.nomeRecomendado, cliente: v.nomeRecomendado,
    recomendador: v.recomendador, amigo: v.recomendador, recomendou: v.recomendador,
    vendedor: v.vendedor, atendente: v.vendedor, consultor: v.vendedor,
    empresa: v.empresa, negocio: v.empresa,
    premio: v.premio, dia: v.dia, periodo: v.periodo, quantidade: v.quantidade, prazo: v.prazo, nota: v.nota
  };
  return template.replace(/\{(\w+)\}/g, (match, chave) => {
    const val = mapa[chave.toLowerCase()];
    return (val != null && val !== '') ? val : match;
  });
}

async function getSessaoRecomendado(telefone) {
  const snap = await SESSOES_RECOMENDADO_COL().doc(chaveSessao(telefone)).get();
  return snap.exists ? snap.data() : null;
}

async function saveSessaoRecomendado(telefone, sessao) {
  await SESSOES_RECOMENDADO_COL().doc(chaveSessao(telefone)).set(sessao, { merge: true });
}

async function encerrarSessaoRecomendado(telefone) {
  await SESSOES_RECOMENDADO_COL().doc(chaveSessao(telefone)).delete();
}

// ============================================================
// SILÊNCIO NOTURNO (22h–08h, horário de Brasília) — nenhum follow-up PROATIVO
// sai nesse período, pra não queimar o lead denunciando mensagem de madrugada.
// Resposta a quem chama a gente primeiro NUNCA passa por aqui (só disparo
// agendado). Regra fixa pra toda empresa (não configurável ainda).
//
// Brasil não tem mais horário de verão desde 2019 — America/Sao_Paulo é sempre
// UTC-3, fixo o ano todo. Dá pra fazer a conta direto, sem lib de timezone: só
// deslocar o timestamp em 3h e ler os campos UTC do resultado.
// ============================================================
const OFFSET_BRASILIA_MS = 3 * 60 * 60 * 1000;
function paraBrasilia(data) { return new Date(data.getTime() - OFFSET_BRASILIA_MS); }
function deBrasiliaParaUTC(dataDeslocada) { return new Date(dataDeslocada.getTime() + OFFSET_BRASILIA_MS); }

// Tipos de agendamento que NÃO mandam mensagem pra um lead/cliente (avisam a
// própria equipe) — não faz sentido segurar isso até de manhã.
const AGENDAMENTOS_SEM_SILENCIO = new Set(['escalar_aviso_atendente', 'lembrete_atendente_sem_resposta']);

// Se `quandoISO` cai dentro do silêncio, empurra pro 08:00 de Brasília seguinte
// (mesmo dia se já passou da meia-noite, dia seguinte se ainda é noite) —
// contando a partir DAQUELE horário: quando esse agendamento disparar às 08:00
// e a cadência calcular o próximo passo, a espera já é medida a partir de lá.
function empurrarParaForaDoSilencio(quandoISO) {
  const b = paraBrasilia(new Date(quandoISO));
  const h = b.getUTCHours();
  if (h < 8) { b.setUTCHours(8, 0, 0, 0); return deBrasiliaParaUTC(b).toISOString(); }
  if (h >= 22) { b.setUTCDate(b.getUTCDate() + 1); b.setUTCHours(8, 0, 0, 0); return deBrasiliaParaUTC(b).toISOString(); }
  return quandoISO;
}

// ============================================================
// AGENDAMENTOS PERSISTIDOS — substituem setTimeout em memória
// ============================================================

async function criarAgendamento({ tipo, executarEm, dados, marcaTempoReferencia }) {
  const executarEmFinal = AGENDAMENTOS_SEM_SILENCIO.has(tipo) ? executarEm : empurrarParaForaDoSilencio(executarEm);
  const ctx = tenantContext.getStore();
  await AGENDAMENTOS_COL().add({
    tipo,
    executarEm: executarEmFinal,
    status: 'pendente',
    // Registra a empresa dona deste agendamento, pra que o follow-up depois
    // seja enviado pelo WhatsApp dela (e não pelo número global).
    empresaId: empresaIdAtual(),
    // Rede de lojas: qual oferta estava "no ar" quando isso foi agendado. Sem
    // isso, quando o job dispara minutos/horas depois — já fora do contexto
    // HTTP original — o executor não tinha como saber, e todo follow-up/
    // disparo agendado saía sempre com o conteúdo da oferta Padrão, nunca da
    // loja certa (ver aplicarOferta() em processarAgendamento).
    ofertaId: (ctx && ctx.empresa && ctx.empresa.ofertaId) || null,
    // Demonstração por nicho: o convite ao recomendado usa o voucher do nicho.
    nicho: (ctx && ctx.empresa && ctx.empresa.nichoDemo) || null,
    dados,
    marcaTempoReferencia: marcaTempoReferencia || null,
    criadoEm: new Date().toISOString()
  });
}

async function buscarAgendamentosVencidos() {
  const agora = new Date().toISOString();
  const snap = await AGENDAMENTOS_COL()
    .where('status', '==', 'pendente')
    .where('executarEm', '<=', agora)
    .get();
  const agendamentos = [];
  snap.forEach(doc => agendamentos.push({ id: doc.id, ...doc.data() }));
  return agendamentos;
}

async function marcarAgendamentoConcluido(id) {
  await AGENDAMENTOS_COL().doc(id).update({ status: 'concluido' });
}

// Recomendado escolheu "vou usar depois → receber um lembrete depois": agenda
// pro prazo prometido na própria mensagem (empresa.posLembretePrazoDias),
// nunca um valor genérico — assim o que a gente diz bate com o que a gente faz.
async function agendarLembreteRecomendadoDepois(telefone, empresa) {
  const dias = Math.max(1, parseInt(empresa.posLembretePrazoDias, 10) || EMPRESA_PADRAO.posLembretePrazoDias);
  const executarEm = new Date(Date.now() + dias * 24 * 60 * 60 * 1000).toISOString();
  await criarAgendamento({ tipo: 'lembrete_recomendado_depois', executarEm, dados: { telefone } });
}
async function agendarProximoFollowup(telefone, empresa, marcaTempo, indiceFollowup) {
  const cadencia = empresa.cadenciaFollowupRecomendado || [];
  const proximo = cadencia[indiceFollowup];
  if (!proximo) return;

  const executarEm = new Date(Date.now() + proximo.esperaMin * 60 * 1000).toISOString();
  await criarAgendamento({
    tipo: 'followup_recomendado',
    executarEm,
    marcaTempoReferencia: marcaTempo,
    dados: { telefone, indiceFollowup }
  });
}

// ---- Follow-up — Sem resposta (CLIENTE): nunca respondeu ao "qual é o seu
// nome?". `marcaTempo` é o `criadoEm` da sessão no momento do agendamento —
// só muda se a sessão for resetada (ver guard em processarAgendamentoInterno). ----
async function agendarProximoFollowupCliente(telefone, empresa, marcaTempo, indiceFollowup) {
  const cadencia = empresa.cadenciaFollowupClienteInicial || [];
  const proximo = cadencia[indiceFollowup];
  if (!proximo) return;

  const executarEm = new Date(Date.now() + proximo.esperaMin * 60 * 1000).toISOString();
  await criarAgendamento({
    tipo: 'followup_cliente_inicial',
    executarEm,
    marcaTempoReferencia: marcaTempo,
    dados: { telefone, indiceFollowup }
  });
}

// ---- Follow-up — Sem resposta (CLIENTE): já deu o nome mas trava pedindo as
// indicações ("coletando_contatos") sem mandar nenhuma. `marcaTempo` é
// `ultimaAtividadeContatosEm` — reancorado a cada vez que o cliente manda um
// contato (mesmo que ainda não complete a faixa), pra não cutucar quem já tá
// respondendo. Muda também se a etapa for além (faixa completa) ou resetar. ----
async function agendarProximoFollowupClienteContatos(telefone, empresa, marcaTempo, indiceFollowup) {
  const cadencia = empresa.cadenciaFollowupClienteContatos || [];
  const proximo = cadencia[indiceFollowup];
  if (!proximo) return;

  const executarEm = new Date(Date.now() + proximo.esperaMin * 60 * 1000).toISOString();
  await criarAgendamento({
    tipo: 'followup_cliente_contatos',
    executarEm,
    marcaTempoReferencia: marcaTempo,
    dados: { telefone, indiceFollowup }
  });
}

// ---- Follow-up do RECOMENDADOR (cliente que indicou) ----
// Agenda o lembrete de índice `indice` (0,1,2...) pedindo que ele avise os amigos.
async function agendarFollowupRecomendador(telefone, empresa, indice, extra) {
  const cadencia = empresa.cadenciaFollowupRecomendador || EMPRESA_PADRAO.cadenciaFollowupRecomendador || [];
  const item = cadencia[indice];
  if (!item) return;
  const esperaMin = Math.max(1, parseInt(item.esperaMin, 10) || 1440);
  const executarEm = new Date(Date.now() + esperaMin * 60 * 1000).toISOString();
  await criarAgendamento({
    tipo: 'followup_avisar_amigos',
    executarEm,
    dados: { telefone, indice, ...(extra || {}) }
  });
}

// Cancela lembretes pendentes de "avisar amigos" para um número (quando ele
// responde "já avisei", não faz sentido continuar lembrando).
async function cancelarFollowupsRecomendador(telefone) {
  try {
    const snap = await AGENDAMENTOS_COL()
      .where('status', '==', 'pendente')
      .where('tipo', '==', 'followup_avisar_amigos')
      .get();
    const batch = db.batch();
    let n = 0;
    snap.forEach(doc => {
      const d = doc.data();
      const mesmoTel = (d.dados && d.dados.telefone) === telefone;
      const mesmaEmpresa = (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual();
      if (mesmoTel && mesmaEmpresa) { batch.update(doc.ref, { status: 'cancelado' }); n++; }
    });
    if (n) await batch.commit();
  } catch (e) { console.error('cancelarFollowupsRecomendador:', e.message); }
}

// Trata a resposta do recomendador ao lembrete (1 já avisei / 2 ainda não /
// 3 me manda um texto pronto). Devolve true se reconheceu e respondeu.
async function tratarRespostaFollowupRecomendador(telefone, texto, sessao) {
  const empresa = await getEmpresa();
  const t = (texto || '').trim().toLowerCase();
  const primeiro = t.charAt(0);
  const primeiroNome = (sessao.clienteNome || '').split(' ')[0] || '';
  const vars = { nomeRecomendado: primeiroNome, recomendador: primeiroNome, empresa: empresa.nome };

  if (primeiro === '1' || t.includes('avisei')) {
    await sendText(telefone, substituirVariaveis(empresa.followupJaAvisei || EMPRESA_PADRAO.followupJaAvisei, vars));
    await saveSessao(telefone, { followupAguardando: false, followupConcluido: true });
    await cancelarFollowupsRecomendador(telefone);
    return true;
  }
  if (primeiro === '3' || t.includes('texto') || t.includes('pronto') || t.includes('modelo')) {
    await sendText(telefone, substituirVariaveis(empresa.followupTextoPronto || EMPRESA_PADRAO.followupTextoPronto, vars));
    await saveSessao(telefone, { followupAguardando: false });
    return true;
  }
  if (primeiro === '2' || t.includes('ainda')) {
    await sendText(telefone, substituirVariaveis(empresa.followupAindaNao || EMPRESA_PADRAO.followupAindaNao, vars));
    await saveSessao(telefone, { followupAguardando: false });
    return true;
  }
  return false;
}

// Anti-ban: sorteia uma das versões preenchidas da 1ª mensagem ao recomendado,
// pra não enviar texto idêntico a todo mundo (evita "impressão digital" de spam).
function escolherSaudacaoRecomendado(empresa) {
  const opcoes = [empresa.mensagemInicialRecomendado, empresa.mensagemInicialRecomendado2, empresa.mensagemInicialRecomendado3]
    .map(s => (s || '').trim()).filter(Boolean);
  if (!opcoes.length) return EMPRESA_PADRAO.mensagemInicialRecomendado;
  return opcoes[Math.floor(Math.random() * opcoes.length)];
}

async function iniciarConversaRecomendado(contato, nomeRecomendador, vendedorNome, empresa, telefoneRecomendador) {
  if (!contato.telefone) {
    console.log(`[AVISO] Contato "${contato.nome}" sem telefone válido — não foi possível iniciar conversa.`);
    return;
  }
  // Opt-out permanente: nunca reinicia conversa com quem se descadastrou.
  if (await estaDescadastrado(contato.telefone)) {
    console.log(`[OPT-OUT] ${contato.telefone} descadastrado — não inicia conversa.`);
    return;
  }
  // Nunca reenvia do zero pra quem JÁ tem uma sessão de recomendado (mesmo que
  // finalizada) — essa função é chamada a partir de um agendamento, e o mesmo
  // disparo pode acabar acionado 2x (ex.: "destravar quem está esperando
  // confirmação" rodando pra uma sessão que na verdade já tinha disparado antes,
  // só não tinha limpado a flag). Sem essa trava, a pessoa recebia a saudação +
  // prêmio + voucher REPETIDOS.
  let sessaoRecomendadoJaExiste = await getSessaoRecomendado(contato.telefone);
  if (sessaoRecomendadoJaExiste && ehNumeroTesteLivre(contato.telefone)) {
    // Número de teste: recomeça do zero a cada teste.
    try { await SESSOES_RECOMENDADO_COL().doc(chaveSessao(contato.telefone)).delete(); } catch (e) {}
    sessaoRecomendadoJaExiste = null;
  }
  if (sessaoRecomendadoJaExiste) {
    console.log(`[REC-INICIO] ${contato.telefone} já tem sessão de recomendado (etapa=${sessaoRecomendadoJaExiste.etapa}) — não reenvia do zero.`);
    return;
  }
  // Marca esta conversa como RECOMENDADO (amigo indicado) — usado pra separar
  // Cliente x Recomendado na aba Conversas. Se o mesmo número já tiver sido
  // marcado como Cliente antes (raro — normalmente é gente diferente), prevalece
  // o papel mais recente.
  try { await CONVERSAS_COL().doc(`${empresa.id}__${contato.telefone}`).set({ papel: 'recomendado' }, { merge: true }); } catch (e) {}

  const primeiroNomeRecomendado = (contato.nome && contato.nome.trim() && contato.nome !== 'Contato sem nome')
    ? contato.nome.split(' ')[0]
    : 'você';
  const variaveis = {
    nomeRecomendado: primeiroNomeRecomendado,
    recomendado: primeiroNomeRecomendado,
    recomendador: nomeRecomendador.split(' ')[0],
    vendedor: vendedorNome,
    empresa: empresa.nome
  };

  // Sem vendedor (empresa sem equipe), "Aqui é a {vendedor}, do {empresa}"
  // saía com o {vendedor} cru pro cliente — vira "Aqui é do {empresa}".
  let saudacao = escolherSaudacaoRecomendado(empresa);
  if (!vendedorNome) {
    saudacao = saudacao
      .replace(/(Aqui é|Sou)\s+(?:a |o )?\{vendedor\},?\s+(da|do|de)\s+/gi, '$1 $2 ')
      .replace(/\{vendedor\}/g, empresa.nome || '');
  }
  const mensagemInicial = substituirVariaveis(saudacao, variaveis);
  // No modo OFICIAL, a primeira mensagem ao recomendado (que nunca te chamou)
  // precisa ser um TEMPLATE aprovado pela Meta. Params na ordem:
  // {{1}}=nome do recomendado, {{2}}=quem recomendou, {{3}}=vendedor.
  // (O nome da empresa entra como texto fixo no template — cada template é de
  //  uma empresa só. Sem vendedor cadastrado, {{3}} cai pro nome da empresa,
  //  mantendo compatível com templates antigos que usavam {{3}}=empresa.)
  // Fora do modo oficial (ou sem template configurado) segue como hoje.
  console.log(`[REC-INICIO] empresa=${empresa.nome} tel=${contato.telefone} tipo=${tipoWppAtual()} template=${empresa.oficialTemplateRecomendado || '(vazio)'}`);
  if (tipoWppAtual() === 'oficial' && empresa.oficialTemplateRecomendado) {
    const nomeVendedor = (vendedorNome && String(vendedorNome).trim()) || empresa.nome;
    // Ordem fixa dos parâmetros: {{1}} recomendado, {{2}} recomendador, {{3}} vendedor.
    const todosParams = [primeiroNomeRecomendado, nomeRecomendador.split(' ')[0], nomeVendedor];
    // Manda só quantas variáveis o template REALMENTE tem (evita erro de contagem
    // na Meta). Se não der pra descobrir, cai no padrão de 3 (comportamento antigo).
    let nVars = await getTemplateVarCount(oficialDaEmpresa(empresa), empresa.oficialTemplateRecomendado);
    if (nVars === null || nVars === undefined) nVars = 3;
    const params = todosParams.slice(0, Math.min(nVars, todosParams.length));
    const enviou = await sendTemplate(contato.telefone, empresa.oficialTemplateRecomendado, params);
    console.log(`[REC-INICIO] sendTemplate "${empresa.oficialTemplateRecomendado}" → ${contato.telefone} = ${enviou ? 'ENVIADO ✅' : 'FALHOU/BLOQUEADO ❌'} params=${JSON.stringify(params)}`);
    if (!enviou) await sendText(contato.telefone, mensagemInicial);
  } else {
    console.log(`[REC-INICIO] NAO-oficial ou SEM template → mandando TEXTO LIVRE pra ${contato.telefone} (fora das 24h isso NAO entrega no oficial)`);
    await sendText(contato.telefone, mensagemInicial);
  }

  const marcaTempo = new Date().toISOString();
  await saveSessaoRecomendado(contato.telefone, {
    etapa: 'aguardando_confirmacao',
    nomeRecomendado: contato.nome,
    telefoneRecomendado: contato.telefone,
    nomeRecomendador: nomeRecomendador,
    vendedorNome: vendedorNome,
    ofertaId: empresa.ofertaId || null,
    nicho: empresa.nichoDemo || null,
    ultimaMensagemEm: marcaTempo,
    criadoEm: marcaTempo
  });

  await agendarProximoFollowup(contato.telefone, empresa, marcaTempo, 0);

  // Só AGORA cria o card no CRM (coluna "Recebeu Mensagem") — o amigo recebeu a
  // mensagem de fato. Antes o card nascia quando o cliente completava a faixa, o que
  // fazia o card aparecer enquanto o robô ainda conversava com o recomendador.
  try {
    await criarLead({
      nomeRecomendado: contato.nome,
      telefoneRecomendado: contato.telefone,
      nomeRecomendador: nomeRecomendador,
      telefoneRecomendador: telefoneRecomendador || null,
      vendedor: vendedorNome,
      empresaId: empresaIdAtual()
    });
  } catch (err) { console.error('Erro ao criar lead no CRM (recomendado):', err.message); }

  console.log(`[ROTEIRO RECOMENDADO INICIADO] ${contato.nome} (${contato.telefone})`);
}

// Modo direto (atendimento humano): manda 1 msg curta, avisa o vendedor e
// passa a conversa pro humano assumir em Conversas — usado tanto no modo
// 'antes' (não roda o presente) quanto no 'depois' (presente já entregue).
async function transferirRecomendadoParaAtendente(telefone, sessao, empresa) {
  const varsH = {
    nomeRecomendado: sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
    recomendado: sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
    recomendador: sessao.nomeRecomendador ? sessao.nomeRecomendador.split(' ')[0] : 'seu amigo',
    vendedor: sessao.vendedorNome || empresa.nome,
    empresa: empresa.nome
  };
  // SEM IA aqui — só o script fixo já definido, direto pro vendedor. Nada de
  // gerar/inventar texto: previsível, sem risco de responder algo fora do lugar.
  const msgH = substituirVariaveis(empresa.recomendadoHumanoMensagem ?? EMPRESA_PADRAO.recomendadoHumanoMensagem, varsH);
  if (msgH && msgH.trim()) await sendText(telefone, msgH);
  await saveSessaoRecomendado(telefone, { etapa: 'atendimento_humano', ultimaMensagemEm: new Date().toISOString() });
  await pausarNumero(telefone);           // robô para nesse contato
  // Respeita a escolha da empresa (carrossel entre a equipe vs. atendente
  // oficial único) — ver notificarAtendente.
  await notificarAtendente(telefone, sessao.nomeRecomendado, empresa);
  console.log(`[REC-HUMANO] ${telefone} passou pro atendimento humano (${empresa.nome})`);
}

async function enviarPremioRecomendado(telefone, sessao, empresa) {
  // Move o card para "Recebeu o Prêmio" assim que a pessoa aceita o presente.
  await marcarLeadRecebeuPremio(telefone, empresa);

  // Presente efetivo AGORA — pode vir de uma regra de dia/horário (ex.: chopp
  // no almoço, outro presente na janta) ou, sem nenhuma batendo, do padrão.
  const presenteRec = presenteRecomendadoEfetivo(empresa);

  // Mensagem-ponte: enviada logo após a pessoa responder, antes do presente.
  const ponte = substituirVariaveis(empresa.mensagemAntesPresente ?? EMPRESA_PADRAO.mensagemAntesPresente, { ...variaveisRec(sessao, empresa), premio: presenteRec.premio || 'seu presente' });
  if (ponte && ponte.trim()) await sendText(telefone, ponte);

  if (presenteRec.arquivo) {
    await enviarVoucher(telefone, presenteRec.arquivo, presenteRec.premio || '', presenteRec.premio || 'presente');
    // Respiro pra a imagem chegar ANTES do link/texto (mídia demora a ser entregue).
    await new Promise(r => setTimeout(r, 2500));
  } else if (presenteRec.premio && !(presenteRec.texto && presenteRec.texto.trim())) {
    // Sem imagem cadastrada (ex.: nicho novo ainda sem arte), o amigo ficava
    // sem saber QUAL era o presente e já recebia "E aí, gostou?". Manda o texto.
    await sendText(telefone, `🎁 *${String(presenteRec.premio).trim()}*`);
  }

  if (presenteRec.link) {
    await sendText(telefone, presenteRec.link);
  }

  if (presenteRec.texto && presenteRec.texto.trim()) {
    const orientacao = substituirVariaveis(presenteRec.texto, { ...variaveisRec(sessao, empresa), premio: presenteRec.premio || 'seu presente' });
    await sendText(telefone, orientacao);
  }

  // Modo direto "depois do presente": já entregou tudo acima (voucher/link/
  // texto), agora faz UMA pergunta-chave (se tiver) e transfere pro atendente
  // — tem prioridade sobre "entrega direta"/menu normal, porque a intenção
  // aqui é sempre cair num humano, com ou sem agendamento configurado.
  if (empresa.recomendadoAtendimentoHumano && empresa.recomendadoAtendimentoHumanoQuando === 'depois') {
    const pergunta = empresa.recomendadoPerguntaChave;
    if (pergunta && pergunta.trim()) {
      await sendText(telefone, substituirVariaveis(pergunta, variaveisRec(sessao, empresa)));
      await saveSessaoRecomendado(telefone, { etapa: 'aguardando_pergunta_chave', ultimaMensagemEm: new Date().toISOString() });
    } else {
      await transferirRecomendadoParaAtendente(telefone, sessao, empresa);
    }
    return;
  }

  // Entrega direta (presente físico/ebook): não tem o que agendar. Depois de entregar
  // o presente, só manda uma mensagem de fechamento e encerra (sem menu 1/2/3).
  if (empresa.presentePrecisaAgendamento === false) {
    const fecho = empresa.mensagemFechamentoEntrega ?? EMPRESA_PADRAO.mensagemFechamentoEntrega;
    if (fecho && fecho.trim()) await sendText(telefone, substituirVariaveis(fecho, { ...variaveisRec(sessao, empresa), premio: presenteRec.premio || 'seu presente' }));
    await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
    return;
  }

  // Toque humano: reage ao presente e ESPERA a pessoa responder (ou X min) antes
  // do menu — pra não encavalar o presente com a pergunta de escolha.
  const conexao = empresa.posMensagemConexao ?? EMPRESA_PADRAO.posMensagemConexao;
  if (conexao && conexao.trim()) {
    await sendText(telefone, substituirVariaveis(conexao, variaveisRec(sessao, empresa)));
    await saveSessaoRecomendado(telefone, { etapa: 'aguardando_reacao_presente' });
    try { await agendarMenuAposReacao(telefone, empresa); } catch (e) { console.error('agendarMenuAposReacao:', e.message); }
  } else {
    // Sem mensagem de conexão: manda o menu direto (comportamento antigo).
    await enviarMenuEFollowupRec(telefone, sessao, empresa);
  }
}

// Manda o menu principal do recomendado + agenda o follow-up pós-presente.
async function enviarMenuEFollowupRec(telefone, sessao, empresa) {
  const marcaTempo = new Date().toISOString();
  await enviarMenuPrincipalRec(telefone, sessao, marcaTempo);
  await agendarProximoFollowup(telefone, empresa, marcaTempo, 0);
}

// Agenda o menu pra depois da reação (caso a pessoa não responda ao "gostou?").
async function agendarMenuAposReacao(telefone, empresa) {
  const min = Math.max(1, parseInt(empresa.menuAposReacaoMin, 10) || EMPRESA_PADRAO.menuAposReacaoMin || 1);
  const executarEm = new Date(Date.now() + min * 60000).toISOString();
  await criarAgendamento({ tipo: 'menu_apos_reacao', executarEm, dados: { telefone } });
}
async function cancelarMenuAposReacao(telefone) {
  try {
    const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').where('tipo', '==', 'menu_apos_reacao').get();
    const batch = db.batch(); let n = 0;
    snap.forEach(doc => {
      const d = doc.data();
      if ((d.dados && d.dados.telefone) === telefone && (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual()) { batch.update(doc.ref, { status: 'cancelado' }); n++; }
    });
    if (n) await batch.commit();
  } catch (e) { console.error('cancelarMenuAposReacao:', e.message); }
}

// Presente Recomendado com venda: quando o amigo indicado COMPRA (card movido
// para "Comprou"), envia o presente ao RECOMENDADOR (quem indicou). Deve rodar
// dentro do contexto da empresa (zapi correto).
async function enviarPresenteVendaAoRecomendador(lead, empresa) {
  const tel = lead.telefoneRecomendador;
  if (!tel) {
    console.warn('[VENDA] lead sem telefone do recomendador — presente não enviado');
    return false;
  }
  const vars = {
    recomendador: (lead.nomeRecomendador || '').split(' ')[0] || 'você',
    recomendado: (lead.nomeRecomendado || '').split(' ')[0] || 'seu amigo',
    nomeRecomendado: lead.nomeRecomendado || '',
    nomeRecomendador: lead.nomeRecomendador || '',
    empresa: empresa.nome || '',
    vendedor: lead.vendedor || empresa.nome || '',
    premio: empresa.premioVenda || ''
  };
  const msg = substituirVariaveis(empresa.mensagemVenda ?? EMPRESA_PADRAO.mensagemVenda, vars);
  // A venda pode acontecer dias depois (fora das 24h) → usa template no oficial (se configurado).
  // Params na ordem: {{1}} recomendador · {{2}} recomendado · {{3}} prêmio.
  if (msg && msg.trim()) await sendTextOuTemplate(tel, msg, empresa.oficialTemplateVenda, [vars.recomendador, vars.recomendado, empresa.premioVenda || '']);
  if (empresa.arquivoVenda) {
    await enviarVoucher(tel, empresa.arquivoVenda, empresa.premioVenda || '', empresa.premioVenda || 'presente');
    await new Promise(r => setTimeout(r, 2500)); // imagem chega antes do link/texto
  }
  if (empresa.linkVenda) await sendText(tel, empresa.linkVenda);
  if (empresa.textoVenda && empresa.textoVenda.trim()) {
    await sendText(tel, substituirVariaveis(empresa.textoVenda, vars));
  }
  console.log(`[VENDA] presente enviado ao recomendador ${tel} (indicou ${lead.nomeRecomendado})`);
  return true;
}

async function enviarCtaRecomendado(telefone, sessao, empresa) {
  await sendText(telefone, empresa.ctaRecomendado);
  await saveSessaoRecomendado(telefone, { etapa: 'aguardando_fechamento' });
  console.log(`[ROTEIRO RECOMENDADO - CTA ENVIADO, AGUARDANDO RESPOSTA FINAL] ${sessao.nomeRecomendado} (${telefone})`);
}

// ============================================================
// FLUXO PÓS-PRESENTE — menu por opções (visita / agendar / dúvidas)
// Estilo "responda 1/2/3" (igual à escolha do vendedor). Pronto para
// virar botão clicável quando ativarmos a API oficial do WhatsApp.
// ============================================================

function extrairOpcao(texto) {
  const m = (texto || '').trim().match(/([1-9])/);
  return m ? parseInt(m[1]) : null;
}

const PERIODOS_REC = { 1: 'manhã', 2: 'tarde', 3: 'noite' };

function variaveisRec(sessao, empresa) {
  return {
    nomeRecomendado: sessao && sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
    recomendado: sessao && sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
    recomendador: sessao && sessao.nomeRecomendador ? sessao.nomeRecomendador.split(' ')[0] : 'seu amigo',
    vendedor: (sessao && sessao.vendedorNome) || (empresa && empresa.nome) || '',
    empresa: (empresa && empresa.nome) || '',
    // Prêmio do recomendado: disponível em TODA mensagem pós-presente (menu,
    // "vou usar depois", dúvidas, lembrete...), pra que {premio} sempre puxe.
    // Já considera regra de dia/horário (presenteRecomendadoEfetivo).
    premio: presenteRecomendadoEfetivo(empresa).premio || 'seu presente',
    // Prazo (em dias) do lembrete de "vou usar depois" — mesmo valor usado
    // de verdade pra agendar (ver agendarLembreteRecomendadoDepois), pra
    // nunca prometer um prazo na mensagem e cumprir outro.
    prazo: (empresa && empresa.posLembretePrazoDias) || EMPRESA_PADRAO.posLembretePrazoDias
  };
}

async function enviarMenuPrincipalRec(telefone, sessao, marca) {
  const empresa = await getEmpresa();
  const texto = substituirVariaveis(empresa.posMenuPrincipal || EMPRESA_PADRAO.posMenuPrincipal, variaveisRec(sessao, empresa));
  await sendText(telefone, texto);
  await saveSessaoRecomendado(telefone, { etapa: 'menu_principal', ultimaMensagemEm: marca || new Date().toISOString() });
}

// Agenda a checagem de confirmação ~3 min após o agendamento. marcaTempoReferencia
// é o ultimaMensagemEm gravado junto com etapa:'finalizado' — se a sessão mudar
// antes do check disparar (reset, novo agendamento, etc.), o guard no executor
// detecta a divergência e não manda a mensagem à toa.
async function agendarCheckConfirmacao(telefone, marcaTempoReferencia) {
  const executarEm = new Date(Date.now() + 3 * 60 * 1000).toISOString();
  await criarAgendamento({ tipo: 'confirmar_agendamento_check', executarEm, marcaTempoReferencia, dados: { telefone } });
}

// Inicia o agendamento: se a empresa configurou um link de agendamento,
// manda o link e encerra; senão, segue o fluxo de período + dia pelo bot.
async function iniciarAgendamentoRec(telefone, empresa, sessao, fluxo) {
  if (empresa.linkAgendamento && empresa.linkAgendamento.trim()) {
    const intro = substituirVariaveis(
      empresa.posLinkAgendamento || EMPRESA_PADRAO.posLinkAgendamento,
      variaveisRec(sessao, empresa)
    );
    await sendText(telefone, intro);
    await sendText(telefone, empresa.linkAgendamento.trim());
    await registrarEscolhaNoLead(telefone, { agendamentoLink: empresa.linkAgendamento.trim(), agendamentoEm: new Date().toISOString() }, empresa, true);
    const marcaFinalizado = new Date().toISOString();
    await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: marcaFinalizado });
    await agendarCheckConfirmacao(telefone, marcaFinalizado);
    return;
  }
  await enviarPerguntaPeriodoRec(telefone, empresa, fluxo);
}

async function enviarPerguntaPeriodoRec(telefone, empresa, fluxo) {
  const texto = substituirVariaveis((empresa && empresa.posPerguntaPeriodo) || EMPRESA_PADRAO.posPerguntaPeriodo, variaveisRec(null, empresa));
  await sendText(telefone, texto);
  await saveSessaoRecomendado(telefone, { etapa: 'agendar_periodo', fluxoAgendamento: fluxo || 'agora', ultimaMensagemEm: new Date().toISOString() });
}

// Cache da inferência de dias fechados por horário (não chama a IA toda vez —
// só quando o texto do horário muda). empresaId -> { chave, dias }.
const _diasFechadosCache = {};

// Lê o HORÁRIO cadastrado nas Informações do negócio e pede pra IA dizer quais dias
// da semana a empresa NÃO abre (ex.: "Seg a Sáb 9h-18h" → domingo fechado). O resultado
// é somado aos dias marcados na mão (diasFechados). Se não houver horário ou IA, volta [].
async function inferirDiasFechadosPorHorario(empresa) {
  const horario = ((empresa && (empresa.infoHorario || empresa.horariosEmpresa)) || '').trim();
  if (!horario || !ANTHROPIC_API_KEY) return [];
  const eid = (empresa && empresa.id) || empresaIdAtual();
  const chave = horario.toLowerCase();
  const cache = _diasFechadosCache[eid];
  if (cache && cache.chave === chave) return cache.dias;
  try {
    const resp = await axios.post('https://api.anthropic.com/v1/messages', {
      model: ANTHROPIC_MODEL,
      max_tokens: 60,
      temperature: 0,
      system: 'Você recebe o horário de funcionamento de um negócio e responde APENAS um array JSON com os números dos dias da semana em que o negócio está FECHADO (0=domingo, 1=segunda, 2=terça, 3=quarta, 4=quinta, 5=sexta, 6=sábado). Se o horário não deixar claro que um dia está fechado, NÃO inclua esse dia. Se abrir todos os dias, responda []. Responda só o array, sem nenhum outro texto.',
      messages: [{ role: 'user', content: horario }]
    }, { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 6000 });
    const txt = (resp.data?.content?.[0]?.text || '').trim();
    const m = txt.match(/\[[^\]]*\]/);
    let dias = [];
    if (m) { try { dias = JSON.parse(m[0]).map(Number).filter(n => n >= 0 && n <= 6); } catch (_) {} }
    _diasFechadosCache[eid] = { chave, dias };
    return dias;
  } catch (e) {
    console.error('inferirDiasFechadosPorHorario:', e.message);
    return [];
  }
}

function gerarOpcoesDias(empresa, fechadosExtra) {
  const semana = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  // Dias da semana (0=domingo ... 6=sábado) que a empresa NÃO atende — não entram na lista.
  // Junta os marcados na mão (diasFechados) com os que a IA inferiu do horário (fechadosExtra).
  const fechados = new Set([
    ...(Array.isArray(empresa && empresa.diasFechados) ? empresa.diasFechados.map(Number) : []),
    ...(Array.isArray(fechadosExtra) ? fechadosExtra.map(Number) : [])
  ]);
  if (fechados.size >= 7) fechados.clear(); // marcou todos? ignora, pra não sobrar lista vazia
  const dias = [];
  // Pega os próximos 5 dias que a empresa ATENDE (pula os fechados). Trava: até 30 dias à frente.
  for (let i = 1; dias.length < 5 && i <= 30; i++) {
    const d = new Date(); d.setDate(d.getDate() + i);
    if (fechados.has(d.getDay())) continue;
    dias.push({ idx: dias.length + 1, label: `${semana[d.getDay()]}, ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}` });
  }
  return dias;
}

async function enviarPerguntaDiaRec(telefone) {
  const empresa = await getEmpresa();
  // A IA confere no horário cadastrado quais dias a empresa não abre (ex.: domingo).
  const auto = await inferirDiasFechadosPorHorario(empresa);
  const dias = gerarOpcoesDias(empresa, auto);
  const linhas = dias.map(d => `*${d.idx}* — ${d.label}`).join('\n');
  const header = (empresa.posPerguntaDia || EMPRESA_PADRAO.posPerguntaDia);
  await sendText(telefone, `${header}\n\n${linhas}\n\n👇 _Digita o número aqui_ 👇`);
  await saveSessaoRecomendado(telefone, { etapa: 'agendar_dia', diasOpcoes: dias, ultimaMensagemEm: new Date().toISOString() });
}

// Compara telefones ignorando formatação e DDI (casa pelo final dos dígitos).
function soDigitosTel(t) { return String(t || '').replace(/\D/g, ''); }
function mesmoTelefone(a, b) {
  a = soDigitosTel(a); b = soDigitosTel(b);
  if (!a || !b) return false;
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  return n >= 8 && a.slice(-n) === b.slice(-n);
}

// Acha o lead (recomendado) da empresa atual por telefone, tolerante a formato
// (ex.: com/sem o "55", com parênteses/traços). Primeiro tenta match exato
// (rápido); se não achar, varre os leads da empresa casando por dígitos.
async function acharLeadRecPorTelefone(telefone) {
  let lead = null;
  const considerar = (d) => {
    const x = { id: d.id, ...d.data() };
    if ((x.empresaId || EMPRESA_ID_PDN) === empresaIdAtual()) {
      if (!lead || new Date(x.criadoEm || 0) > new Date(lead.criadoEm || 0)) lead = x;
    }
  };
  const exato = await LEADS_COL().where('telefoneRecomendado', '==', telefone).get();
  exato.forEach(considerar);
  if (lead) return lead;
  // Fallback tolerante a formato.
  const daEmpresa = await LEADS_COL().where('empresaId', '==', empresaIdAtual()).get();
  daEmpresa.forEach(d => {
    const x = { id: d.id, ...d.data() };
    if (mesmoTelefone(x.telefoneRecomendado, telefone)) {
      if (!lead || new Date(x.criadoEm || 0) > new Date(lead.criadoEm || 0)) lead = x;
    }
  });
  return lead;
}

async function registrarEscolhaNoLead(telefone, dados, empresa, moverParaAgendou) {
  try {
    const lead = await acharLeadRecPorTelefone(telefone);
    if (!lead) return;
    const upd = { ...dados };
    if (moverParaAgendou) {
      const etapas = (empresa.etapasKanban && empresa.etapasKanban.length) ? empresa.etapasKanban : EMPRESA_PADRAO.etapasKanban;
      const ag = etapas.find(e => /agend/i.test(e.id) || /agend/i.test(e.nome));
      if (ag) upd.etapa = ag.id;
    }
    await atualizarLead(lead.id, upd);
  } catch (e) { console.error('Erro ao registrar escolha no lead:', e.message); }
}

// Quando o recomendado aceita e recebe o presente, move o card automaticamente
// para a coluna "Recebeu o Prêmio" (a 2ª coluna / logo ao lado da primeira).
// Assim o painel mostra quantos leads de fato leram a mensagem e receberam.
async function marcarLeadRecebeuPremio(telefone, empresa) {
  try {
    const lead = await acharLeadRecPorTelefone(telefone);
    if (!lead) {
      console.warn(`[LEAD AUTO-MOVE] lead não encontrado para o telefone ${telefone} — card não movido`);
      return;
    }

    const etapas = (empresa.etapasKanban && empresa.etapasKanban.length) ? empresa.etapasKanban : EMPRESA_PADRAO.etapasKanban;
    // Coluna alvo: por nome/id (prêmio/bônus/presente) ou, se não houver, a 2ª coluna.
    const alvo = etapas.find(e => /pr[êe]mio|b[ôo]nus|presente/i.test(e.nome || '') || /premio|bonus|presente/i.test(e.id || ''))
      || etapas[1] || etapas[0];
    if (!alvo) return;

    const upd = { bonusPago: true };
    const idxAtual = etapas.findIndex(e => e.id === lead.etapa);
    const idxAlvo = etapas.findIndex(e => e.id === alvo.id);
    // Só avança o card; nunca puxa de volta um lead que já está mais à frente.
    if (idxAlvo > idxAtual) upd.etapa = alvo.id;
    await atualizarLead(lead.id, upd);
    console.log(`[LEAD AUTO-MOVE] ${telefone} → ${alvo.nome} (bônus recebido)`);
  } catch (e) {
    console.error('Erro ao mover lead para "Recebeu o Prêmio":', e.message);
  }
}

// Move o card do recomendado pra "Não tem interesse" quando ele recusa
// explicitamente ("não quero", "não, obrigado"...) — pra virar dado de verdade
// no Kanban/dashboard (quantos aceitam x recusam x nunca respondem), em vez de
// só sumir sem deixar rastro. Sempre marca (recusa só acontece bem no início do
// fluxo, antes de qualquer avanço real, então não tem risco de "puxar pra trás"
// um lead que já tinha ido mais longe).
async function marcarLeadRecusou(telefone, empresa) {
  try {
    const lead = await acharLeadRecPorTelefone(telefone);
    if (!lead) return;
    const etapas = (empresa.etapasKanban && empresa.etapasKanban.length) ? empresa.etapasKanban : EMPRESA_PADRAO.etapasKanban;
    const alvo = etapas.find(e => /n[ãa]o tem interesse|sem interesse|recus/i.test(e.nome || '') || /nao_tem_interesse|recus/i.test(e.id || ''));
    if (!alvo) return;
    await atualizarLead(lead.id, { etapa: alvo.id, recusouEm: new Date().toISOString() });
    console.log(`[LEAD AUTO-MOVE] ${telefone} → ${alvo.nome} (recusou)`);
  } catch (e) {
    console.error('Erro ao mover lead para "Não tem interesse":', e.message);
  }
}

// Marca a 1ª resposta de verdade do recomendado (distinto de "recebeu a
// mensagem" — que só significa que NÓS mandamos). Sem isso, alguém que
// respondeu mas ainda não aceitou o presente fica indistinguível de quem
// nunca respondeu nada, os dois presos na mesma coluna "Recebeu Mensagem".
// Só grava uma vez (a 1ª resposta da conversa), nunca sobrescreve depois.
async function marcarLeadRespondeuPrimeiraMensagem(telefone) {
  try {
    const lead = await acharLeadRecPorTelefone(telefone);
    if (!lead || lead.respondeuPrimeiraMensagem) return;
    await atualizarLead(lead.id, { respondeuPrimeiraMensagem: true, primeiraRespostaEm: new Date().toISOString() });
  } catch (e) { console.error('Erro ao marcar 1ª resposta do lead:', e.message); }
}

async function finalizarAgendamentoRec(telefone, sessao, empresa, periodoLabel, diaLabel) {
  const vars = { ...variaveisRec(sessao, empresa), dia: diaLabel, periodo: periodoLabel };
  await sendText(telefone, substituirVariaveis(empresa.posConfirmacaoAgendamento || EMPRESA_PADRAO.posConfirmacaoAgendamento, vars));
  await avisarAgendamento(telefone, sessao, empresa, diaLabel, periodoLabel);
  await registrarEscolhaNoLead(telefone, {
    agendamentoPeriodo: periodoLabel,
    agendamentoDia: diaLabel,
    agendamentoEm: new Date().toISOString()
  }, empresa, true);
  const marcaFinalizado = new Date().toISOString();
  await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: marcaFinalizado });
  await agendarCheckConfirmacao(telefone, marcaFinalizado);
  console.log(`[RECOMENDADO AGENDOU] ${telefone} — ${diaLabel} (${periodoLabel})`);
}

async function enviarMenuDepoisRec(telefone) {
  const empresa = await getEmpresa();
  await sendText(telefone, substituirVariaveis(empresa.posMenuDepois || EMPRESA_PADRAO.posMenuDepois, variaveisRec(null, empresa)));
  await saveSessaoRecomendado(telefone, { etapa: 'menu_depois', ultimaMensagemEm: new Date().toISOString() });
}

async function enviarMenuDuvidasRec(telefone) {
  const empresa = await getEmpresa();
  await sendText(telefone, substituirVariaveis(empresa.posMenuDuvidas || EMPRESA_PADRAO.posMenuDuvidas, variaveisRec(null, empresa)));
  await saveSessaoRecomendado(telefone, { etapa: 'menu_duvidas', ultimaMensagemEm: new Date().toISOString() });
}

async function responderDuvidaRec(telefone, opcao, empresa) {
  const sessao = await getSessaoRecomendado(telefone);
  // {premio} já vem certo de variaveisRec (considera regra de dia/horário).
  const vars = variaveisRec(sessao, empresa);
  let resposta;
  if (opcao === 1) resposta = substituirVariaveis(empresa.faqComoFunciona || EMPRESA_PADRAO.faqComoFunciona, vars);
  else if (opcao === 2) resposta = substituirVariaveis(empresa.faqValidade || EMPRESA_PADRAO.faqValidade, vars);
  // Endereço e horário saem de "Informações do negócio" (fonte única). Fallback pros
  // campos antigos (enderecoEmpresa/horariosEmpresa) pra não perder dados já cadastrados.
  else if (opcao === 3) { const end = empresa.infoEndereco || empresa.enderecoEmpresa; resposta = end ? `Estamos em: ${end} 📍` : 'Um atendente já te passa o endereço certinho 😊'; }
  else if (opcao === 4) { const hor = empresa.infoHorario || empresa.horariosEmpresa; resposta = hor ? `Nosso atendimento: ${hor} 🕒` : 'Um atendente já te passa os horários 😊'; }
  else return false;
  await sendText(telefone, resposta);
  await sendText(telefone, `Posso ajudar em mais alguma coisa? 😊\n\n*1* — Como funciona\n*2* — Validade\n*3* — Endereço\n*4* — Horários\n*5* — Falar com atendente`);
  await saveSessaoRecomendado(telefone, { etapa: 'menu_duvidas', ultimaMensagemEm: new Date().toISOString() });
  return true;
}

// ============================================================
// INTERPRETAÇÃO DA RESPOSTA DO RECOMENDADO — via API Claude
// ============================================================

async function interpretarRespostaRecomendado(texto, empresa, contextoEtapa) {
  if (!ANTHROPIC_API_KEY) {
    return {
      classificacao: respostaEhPositiva(texto) ? 'positiva' : 'negativa',
      respostaSugerida: null
    };
  }

  const informacoesDisponiveis = [
    `Nome da empresa: ${empresa.nome}`,
    `Prêmio oferecido ao recomendado: ${presenteRecomendadoEfetivo(empresa).premio}`,
    `Chamada para ação (CTA): ${empresa.ctaRecomendado}`
  ].join('\n');

  const systemPrompt = `Você ajuda a interpretar respostas de WhatsApp em uma conversa de recomendação comercial (etapa: ${contextoEtapa}).

Informações que você PODE usar para responder perguntas:
${informacoesDisponiveis}

Regras estritas:
- NUNCA invente informações fora do que foi listado acima (preço, endereço, prazo, qualquer dado não fornecido).
- Se a pessoa perguntar algo que você não tem informação, responda de forma breve e natural dizendo que não tem esse detalhe aí, mas que a equipe vai falar mais sobre isso em breve.
- Responda SEMPRE em JSON puro, sem markdown, no formato exato: {"classificacao": "positiva" | "negativa" | "pergunta", "respostaSugerida": "texto curto em português, ou null"}.
- "positiva": a pessoa topou continuar a conversa (ex: sim, pode, claro, ok). respostaSugerida deve ser null. Use esta classificação também quando a etapa for "aguardando resposta final de fechamento, depois do CTA" — nesse caso, gere uma respostaSugerida breve e calorosa de encerramento (ex: "Combinado! Estamos te esperando 😊" ou "Perfeito, qualquer coisa é só chamar!").
- "negativa": SOMENTE quando a pessoa explicitamente não quer continuar (ex: "não quero", "não tenho interesse", "para de me mandar mensagem", "não conheço você", "me tira da lista"). Aqui respostaSugerida é OBRIGATÓRIA: escreva uma despedida breve, gentil e humana. Nunca insista ou pressione.
- "pergunta": quando a pessoa faz uma pergunta, pede mais informações, diz que está ocupada agora mas pode depois (ex: "estou no trabalho", "pode ser outra hora", "qual o assunto?", "quem é você?", "quem te passou meu número?"). respostaSugerida é obrigatória — responda de forma breve e amigável, incentivando a continuar.
- respostaSugerida deve ter no máximo 2 frases curtas, tom natural e amigável, em português do Brasil.`;

  try {
    const resp = await axios.post('https://api.anthropic.com/v1/messages', {
      model: ANTHROPIC_MODEL,
      max_tokens: 200,
      system: systemPrompt,
      messages: [{ role: 'user', content: texto || '' }]
    }, {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      timeout: 4000
    });

    const textoResposta = resp.data?.content?.[0]?.text || '';
    const parsed = JSON.parse(textoResposta);

    if (!['positiva', 'negativa', 'pergunta'].includes(parsed.classificacao)) {
      throw new Error('Classificação inesperada retornada pela IA');
    }

    return {
      classificacao: parsed.classificacao,
      respostaSugerida: parsed.respostaSugerida || null
    };
  } catch (err) {
    console.error('Erro ao interpretar resposta via IA, usando fallback de palavras-chave:', err.message);
    return {
      classificacao: respostaEhPositiva(texto) ? 'positiva' : 'negativa',
      respostaSugerida: null
    };
  }
}

// ============================================================
// ATENDIMENTO PÓS-FLUXO — responde dúvidas do cliente (endereço, horário, etc.)
// usando SOMENTE as informações que a empresa cadastrou no painel.
// ============================================================
function infosNegocioDisponiveis(empresa) {
  const linhas = [];
  if (empresa.infoEndereco) linhas.push(`Endereço: ${empresa.infoEndereco}`);
  if (empresa.infoHorario) linhas.push(`Horário de funcionamento: ${empresa.infoHorario}`);
  if (empresa.infoSite) linhas.push(`Site: ${empresa.infoSite}`);
  if (empresa.infoInstagram) linhas.push(`Instagram: ${empresa.infoInstagram}`);
  if (empresa.infoTelefone) linhas.push(`Telefone/WhatsApp: ${empresa.infoTelefone}`);
  if (empresa.infoEmail) linhas.push(`E-mail: ${empresa.infoEmail}`);
  if (empresa.infoOutras) linhas.push(`Outras informações: ${empresa.infoOutras}`);
  return linhas.join('\n');
}

// Fallback sem IA (ou se a IA falhar): responde por palavras-chave.
function respostaInfoPorPalavraChave(pergunta, empresa) {
  const t = (pergunta || '').toLowerCase();
  const partes = [];
  if (empresa.infoEndereco && /endere|onde fica|onde voc|onde e|localiza|\blocal\b|como chego|chegar/.test(t)) partes.push(`📍 ${empresa.infoEndereco}`);
  if (empresa.infoHorario && /hor[áa]rio|funciona|aberto|atende|abre|fecha|que dia|que horas|amanh[ãa]|hoje/.test(t)) partes.push(`🕒 ${empresa.infoHorario}`);
  if (empresa.infoSite && /site|website|p[áa]gina|link/.test(t)) partes.push(`🌐 ${empresa.infoSite}`);
  if (empresa.infoInstagram && /insta|@/.test(t)) partes.push(`📸 ${empresa.infoInstagram}`);
  if (empresa.infoTelefone && /telefone|whats|contato|ligar|n[úu]mero/.test(t)) partes.push(`📞 ${empresa.infoTelefone}`);
  if (empresa.infoEmail && /e-?mail/.test(t)) partes.push(`✉️ ${empresa.infoEmail}`);
  return partes.length ? partes.join('\n') : null;
}

// Gera a resposta pra uma pergunta do cliente usando as infos cadastradas.
// Devolve o texto a enviar, ou null se não houver o que responder.
// Depois do fluxo terminado ('finalizado'), um "ok"/"valeu"/"obrigado" solto NÃO deve
// acionar a IA de atendimento — senão ela responde "fico à disposição, como posso ajudar?"
// fora de contexto (a conversa já foi encerrada). Só PERGUNTA de verdade aciona a IA.
function ehFechamentoConversa(texto) {
  let t = (texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  t = t.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return true;              // só emoji / vazio → não responde
  if (t.length > 35) return false;  // texto longo → provável pergunta, deixa a IA responder
  const FECHAMENTOS = new Set([
    'ok', 'okk', 'okey', 'okay', 'oki', 'blz', 'beleza', 'valeu', 'vlw', 'vlws', 'obrigado',
    'obrigada', 'obg', 'obgd', 'brigado', 'brigada', 'ta', 'ta bom', 'ta bem', 'ta certo',
    'tudo bem', 'tudo certo', 'tudo joia', 'perfeito', 'show', 'showw', 'otimo', 'otima', 'massa',
    'combinado', 'fechado', 'fechou', 'isso', 'isso mesmo', 'certo', 'entendi', 'entendido',
    'de nada', 'imagina', 'maravilha', 'top', 'joia', 'uhum', 'aham', 'sim', 'legal', 'bacana',
    'boa', 'bom', 'ok obrigado', 'ok obrigada', 'valeu obrigado', 'muito obrigado', 'muito obrigada',
    'tks', 'thanks', 'obrigadao', 'ss', 'ata', 'ah ta', 'ah bom'
  ]);
  if (FECHAMENTOS.has(t)) return true;
  // Frases curtas formadas SÓ por palavras de fechamento (ex.: "ok valeu", "muito obrigado mesmo").
  const PALAVRAS_OK = new Set([
    'ok', 'okk', 'blz', 'beleza', 'valeu', 'vlw', 'obrigado', 'obrigada', 'obg', 'brigado',
    'brigada', 'ta', 'tudo', 'bem', 'certo', 'perfeito', 'show', 'otimo', 'massa', 'muito', 'sim',
    'isso', 'mesmo', 'entendi', 'de', 'nada', 'imagina', 'maravilha', 'top', 'joia', 'legal',
    'bacana', 'boa', 'bom', 'tks', 'thanks', 'combinado', 'fechado', 'fechou'
  ]);
  const palavras = t.split(' ').filter(Boolean);
  if (palavras.length >= 1 && palavras.length <= 4 && palavras.every(p => PALAVRAS_OK.has(p))) return true;
  return false;
}

async function responderPerguntaNegocio(pergunta, empresa) {
  const infos = infosNegocioDisponiveis(empresa);
  if (!infos) return null; // nada cadastrado — não responde
  if (!ANTHROPIC_API_KEY) return respostaInfoPorPalavraChave(pergunta, empresa);

  const systemPrompt = `Você é o atendente virtual da empresa "${empresa.nome}" no WhatsApp. O cliente já foi atendido e voltou a mandar mensagem. Responda de forma curta, simpática e natural (português do Brasil), usando SOMENTE as informações abaixo.

Informações da empresa:
${infos}

Regras:
- Use SOMENTE os dados acima. NUNCA invente endereço, horário, preço, ou qualquer dado que não esteja listado.
- Se o cliente perguntar algo que NÃO está nas informações (ou pedir algo que exige um humano), responda breve e gentil dizendo que vai *transferir pra uma atendente* que já vai ajudar, e TERMINE sua resposta com o marcador ##TRANSFERIR## (o sistema vai chamar um humano de verdade). Nunca invente.
- Se for só um "oi", agradecimento ou conversa fiada, responda cordialmente e se coloque à disposição (NÃO use ##TRANSFERIR## nesses casos).
- No máximo 2-3 frases curtas. Sem markdown, sem títulos (o marcador ##TRANSFERIR##, quando usado, não conta como markdown).`;

  try {
    const resp = await axios.post('https://api.anthropic.com/v1/messages', {
      model: ANTHROPIC_MODEL,
      max_tokens: 250,
      temperature: 0, // determinístico: mesma pergunta → mesma resposta (sem aleatoriedade)
      system: systemPrompt,
      messages: [{ role: 'user', content: pergunta || '' }]
    }, {
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      timeout: 6000
    });
    const txt = (resp.data?.content?.[0]?.text || '').trim();
    return txt || respostaInfoPorPalavraChave(pergunta, empresa);
  } catch (err) {
    console.error('Erro na IA de atendimento pós-fluxo, usando palavras-chave:', err.message);
    return respostaInfoPorPalavraChave(pergunta, empresa);
  }
}

// ============================================================
// AGENTE DE I.A. DO SCRIPT DE VENDAS — conduz a conversa (com Claude) pelas
// fases de um dos scripts nomeados da oferta, pra contatos SEM sessão de
// cliente/recomendado nenhuma (o caso típico: respondeu um disparo em massa).
// Manda até MAX_MENSAGENS_AGENTE_SCRIPT mensagens e depois chama um atendente
// de verdade — nunca fica "conversando pra sempre" sozinho. Default OFF
// (empresa.scriptAgenteAtivo), por oferta.
// ============================================================
const MAX_MENSAGENS_AGENTE_SCRIPT = 3;

async function getSessaoAgenteScript(telefone) {
  const snap = await SESSOES_AGENTE_SCRIPT_COL().doc(chaveSessao(telefone)).get();
  return snap.exists ? snap.data() : null;
}
async function saveSessaoAgenteScript(telefone, dados) {
  await SESSOES_AGENTE_SCRIPT_COL().doc(chaveSessao(telefone)).set(dados, { merge: true });
}

// Acha o TEMPLATE que originou esse contato (via campanhaId da última mensagem
// que a gente mandou pra ele) — usado pra escolher, entre os vários scripts
// nomeados da oferta, aquele com o nome batendo com o template (por convenção,
// nomeie o script igual ao template do disparo).
async function templateOrigemDoContato(empresaId, telefone) {
  try {
    const snap = await MENSAGENS_CHAT_COL()
      .where('empresaId', '==', empresaId).where('telefone', '==', telefone).where('direcao', '==', 'out').get();
    let maisRecente = null;
    snap.forEach(d => {
      const x = d.data();
      if (!x.campanhaId) return;
      if (!maisRecente || new Date(x.criadoEm) > new Date(maisRecente.criadoEm)) maisRecente = x;
    });
    if (!maisRecente) return null;
    const disp = await DISPAROS_COL().doc(maisRecente.campanhaId).get();
    return disp.exists ? (disp.data().template || null) : null;
  } catch (e) { return null; }
}

// Acha, entre TODAS as ofertas da empresa com o agente ligado (scriptAgenteAtivo),
// qual delas tem o script certo pro template que originou o contato. Precisa
// varrer todas porque o disparo em massa hoje não fica vinculado a nenhuma
// oferta específica (o campo 'template' é solto) — então não dá pra saber de
// antemão qual oferta usar só pelo contexto atual da conversa.
async function encontrarOfertaEScriptParaTemplate(empresaId, templateOrigem) {
  const cfgRaw = await getEmpresaById(empresaId);
  if (!cfgRaw) return null;
  const ofertasMap = (cfgRaw.ofertas && Object.keys(cfgRaw.ofertas).length)
    ? cfgRaw.ofertas
    : { [cfgRaw.ofertaAtivaPadrao || '__padrao__']: cfgRaw };
  const entradas = Object.entries(ofertasMap).filter(([, o]) => o && o.scriptAgenteAtivo);
  if (!entradas.length) return null;
  const alvo = String(templateOrigem || '').toLowerCase().trim();
  // 1ª passada: match EXATO pelo campo 'templateOrigem' configurado no script
  // (o dono escolhe explicitamente qual template aciona qual script — zero
  // ambiguidade, é a forma preferida).
  if (alvo) {
    for (const [ofertaId, oferta] of entradas) {
      const script = (oferta.scriptsVenda || []).find(s => s && Array.isArray(s.fases) && s.fases.length
        && String(s.templateOrigem || '').toLowerCase().trim() === alvo);
      if (script) return { ofertaId, script };
    }
  }
  // 2ª passada: scripts SEM 'templateOrigem' preenchido, tentando pelo nome
  // do script (compatibilidade com quem ainda não configurou o campo novo).
  if (alvo) {
    for (const [ofertaId, oferta] of entradas) {
      const script = (oferta.scriptsVenda || []).find(s => s && Array.isArray(s.fases) && s.fases.length && !s.templateOrigem && (() => {
        const nome = String(s.nome || '').toLowerCase();
        return nome && (nome.includes(alvo) || alvo.includes(nome));
      })());
      if (script) return { ofertaId, script };
    }
  }
  // 3ª passada (fallback): só se tiver EXATAMENTE 1 oferta com o agente ligado
  // e ela tiver EXATAMENTE 1 script — não dá pra errar mesmo sem template.
  if (entradas.length === 1) {
    const [ofertaId, oferta] = entradas[0];
    const scripts = (oferta.scriptsVenda || []).filter(s => s && Array.isArray(s.fases) && s.fases.length);
    if (scripts.length === 1) return { ofertaId, script: scripts[0] };
  }
  return null;
}

async function processarMensagemAgenteScript(telefone, texto, empresaBase, nomeContato) {
  const eid = (empresaBase && empresaBase.id) || empresaIdAtual();
  let empresa = empresaBase;
  let sessao = await getSessaoAgenteScript(telefone);

  // Sessão já sabe qual oferta usar — aplica ela no contexto (pode não ser a
  // mesma que o roteamento normal resolveu pra essa mensagem).
  if (sessao && sessao.ofertaId) {
    const ctx = tenantContext.getStore();
    if (ctx) { ctx.empresa = aplicarOferta(ctx.empresa, sessao.ofertaId); empresa = await getEmpresa(); }
  }

  if (!sessao) {
    const templateOrigem = await templateOrigemDoContato(eid, telefone);
    const achado = await encontrarOfertaEScriptParaTemplate(eid, templateOrigem);
    if (!achado) return false; // não deu pra saber qual oferta/script usar — segue o fluxo de sempre
    sessao = { scriptId: achado.script.id, ofertaId: achado.ofertaId, faseIndex: 0, mensagensEnviadas: 0, historico: [], criadoEm: new Date().toISOString() };
    const ctx = tenantContext.getStore();
    if (ctx) { ctx.empresa = aplicarOferta(ctx.empresa, achado.ofertaId); empresa = await getEmpresa(); }
  }
  const script = (empresa.scriptsVenda || []).find(s => s.id === sessao.scriptId);
  if (!script || !script.fases || !script.fases.length) return false;

  const historico = Array.isArray(sessao.historico) ? sessao.historico : [];
  historico.push({ role: 'user', content: String(texto || '') });

  if (!ANTHROPIC_API_KEY) {
    await saveSessaoAgenteScript(telefone, { ...sessao, historico, finalizado: true });
    await transferirParaAtendente(telefone, nomeContato, empresa);
    return true;
  }

  const faseIdx = Math.min(sessao.faseIndex, script.fases.length - 1);
  const faseAtual = script.fases[faseIdx];
  const proximasFases = script.fases.slice(faseIdx + 1, faseIdx + 3)
    .map(f => `- ${f.titulo}: ${f.texto}`).join('\n');

  const systemPrompt = `Você representa a ${empresa.nome}, conversando naturalmente no WhatsApp com um lead. Converse de forma humana e natural, curta (2-4 frases), sem soar decorado ou repetitivo. Não fique dizendo por conta própria que é uma I.A./robô — mas se perguntarem diretamente, seja honesto com naturalidade (ex: "sou o assistente virtual da ${empresa.nome}"), nunca negue.

Seu roteiro de vendas agora está na fase "${faseAtual.titulo}":
${faseAtual.texto}
${proximasFases ? `\nPróximas fases do roteiro (só de referência, NÃO pule direto pra elas):\n${proximasFases}` : ''}

Regras:
- Baseie-se no objetivo dessa fase, mas responda com suas próprias palavras, reagindo de verdade ao que a pessoa escreveu — nunca copie o texto da fase igualzinho.
- No máximo 2-4 frases curtas, sem markdown, sem título.
- Se a pessoa pedir claramente pra falar com alguém/atendente, ou perguntar algo que o roteiro não cobre, termine sua resposta com o marcador ##TRANSFERIR##.`;

  try {
    const resp = await axios.post('https://api.anthropic.com/v1/messages', {
      model: ANTHROPIC_MODEL,
      max_tokens: 300,
      temperature: 0.4,
      system: systemPrompt,
      messages: historico.slice(-10)
    }, { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 8000 });

    let txt = (resp.data?.content?.[0]?.text || '').trim();
    const pedeTransferir = txt.includes('##TRANSFERIR##');
    txt = txt.replace('##TRANSFERIR##', '').trim();
    if (txt) await sendText(telefone, txt);
    historico.push({ role: 'assistant', content: txt || '(sem texto)' });

    const mensagensEnviadas = (sessao.mensagensEnviadas || 0) + 1;
    const acabouRoteiro = (faseIdx + 1) >= script.fases.length;
    const faseIndex = Math.min(faseIdx + 1, script.fases.length - 1);

    if (pedeTransferir || mensagensEnviadas >= MAX_MENSAGENS_AGENTE_SCRIPT || acabouRoteiro) {
      await saveSessaoAgenteScript(telefone, { ...sessao, historico, mensagensEnviadas, faseIndex, finalizado: true });
      await transferirParaAtendente(telefone, nomeContato, empresa);
    } else {
      await saveSessaoAgenteScript(telefone, { ...sessao, historico, mensagensEnviadas, faseIndex });
    }
    return true;
  } catch (err) {
    console.error('Erro no agente de script:', err.message);
    await saveSessaoAgenteScript(telefone, { ...sessao, historico, finalizado: true });
    await transferirParaAtendente(telefone, nomeContato, empresa);
    return true;
  }
}

// Mapeamento de objeções — só pra ceticismo/curiosidade ("quem é você?", "não
// conheço", "é golpe?"), NUNCA para recusa explícita ("não quero", "não tenho
// interesse") — essas são tratadas por respostaEhNegativa, que dá espaço pra
// pessoa confirmar antes de entregar (ver comentário na etapa
// 'aguardando_confirmacao'). Já tivemos recusa explícita caindo aqui e
// recebendo o presente mesmo assim, ignorando o "não" — não repetir.
const OBJECOES = [
  {
    gatilhos: ['nao conheco', 'não conheço', 'nao sei quem', 'não sei quem', 'quem e voce', 'quem é você', 'quem é vc', 'quem sao voces', 'não conheço vocês'],
    resposta: 'Faz todo sentido! 😊 Sou {vendedor}, da {empresa}, e o(a) {recomendador} lembrou de você pra ganhar um presente nosso. Posso te entregar agora? 🎁'
  },
  {
    gatilhos: ['quem deu meu contato', 'quem passou meu numero', 'quem passou meu número', 'quem te deu', 'como conseguiu meu numero', 'como conseguiu meu número'],
    resposta: 'Boa pergunta, faz sentido perguntar! 😊 Foi o(a) {recomendador} que recomendou você para receber um presente nosso. Posso te explicar o que é? 🎁'
  },
  {
    gatilhos: ['nao autorizei', 'não autorizei', 'nao dei permissao', 'não dei permissão', 'nao permiti', 'não permiti'],
    resposta: 'Entendo perfeitamente, e peço desculpa por chegar assim 🙏 Prometo ser breve: o(a) {recomendador} só queria te presentear. Deixa eu te entregar? 🎁'
  },
  {
    gatilhos: ['estou no trabalho', 'to no trabalho', 'ocupado', 'ocupada', 'agora nao', 'agora não', 'depois', 'pode ser depois', 'nao posso agora', 'não posso agora'],
    resposta: 'Sem stress, vou ser rapidinho! 😊 É só um presente que o(a) {recomendador} separou pra você. Posso te enviar agora mesmo? 🎁'
  },
  {
    gatilhos: ['spam', 'golpe', 'fraude', 'mentira', 'nao acredito', 'não acredito', 'desconfio'],
    resposta: 'Pode desconfiar mesmo, hoje em dia é o certo! 😊 Sou {vendedor}, da {empresa}, e o(a) {recomendador} me pediu pra te entregar um presente. Sem compromisso nenhum 🎁'
  }
];

function verificarObjecao(texto, variaveis) {
  if (!texto) return null;
  const normalizado = texto.toLowerCase().trim();
  for (const objecao of OBJECOES) {
    if (objecao.gatilhos.some(g => normalizado.includes(g))) {
      return substituirVariaveis(objecao.resposta, variaveis);
    }
  }
  return null;
}

async function processarMensagemRecomendado(telefone, texto, empresa) {
  const sessao = await getSessaoRecomendado(telefone);
  if (!sessao) return false;

  marcarLeadRespondeuPrimeiraMensagem(telefone).catch(() => {});

  // Opção "0 — Não quero receber mensagens" dos menus → descadastra na hora.
  if ((texto || '').trim() === '0') {
    await processarOptOut(telefone, empresa);
    return true;
  }

  // IA DESATIVADA — fluxo 100% por palavras-chave e respostas fixas do CRM.
  // Mais rápido, previsível e sem delay de API.

  // Modo direto "depois do presente": a pessoa acabou de responder a
  // pergunta-chave — a resposta já fica registrada normal na conversa (o
  // atendente vê tudo ao assumir), só falta transferir de verdade.
  if (sessao.etapa === 'aguardando_pergunta_chave') {
    await transferirRecomendadoParaAtendente(telefone, sessao, empresa);
    return true;
  }

  if (sessao.etapa === 'aguardando_confirmacao') {
    // Modo direto "antes do presente" (o padrão de sempre): não roda o fluxo
    // do presente, transfere na hora. "Depois do presente" segue pro fluxo
    // normal aqui e transfere só depois de entregar (ver enviarPremioRecomendado).
    if (empresa.recomendadoAtendimentoHumano && empresa.recomendadoAtendimentoHumanoQuando !== 'depois') {
      await transferirRecomendadoParaAtendente(telefone, sessao, empresa);
      return true;
    }
    const variaveis = {
      nomeRecomendado: sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
      recomendado: sessao.nomeRecomendado ? sessao.nomeRecomendado.split(' ')[0] : 'você',
      recomendador: sessao.nomeRecomendador ? sessao.nomeRecomendador.split(' ')[0] : 'seu amigo',
      vendedor: sessao.vendedorNome || empresa.nome,
      empresa: empresa.nome
    };

    const marcaTempo = new Date().toISOString();
    // Recusa explícita é checada ANTES de objeção de propósito: uma recusa
    // clara ("não quero", "não, obrigado") nunca pode cair no tratamento de
    // objeção (que entrega o presente na hora) só porque compartilha alguma
    // palavra com um gatilho de ceticismo/curiosidade.
    if (respostaEhNegativa(texto)) {
      // Recusa explícita ("não", "não quero", "para", "não posso"): encerra na
      // hora com um agradecimento educado — sem insistir de novo, sem agendar
      // follow-up. Checado ANTES da positiva de propósito — "não posso,
      // obrigado" (texto de um botão de template) contém a palavra solta
      // "posso", que por si só já casa como positiva; sem essa ordem, uma
      // recusa clara nunca chegaria a ser tratada como recusa.
      // Antes disso o robô respondia com um segundo convite ("Prometo que é
      // rapidinho...") e ainda agendava um lembrete futuro, ignorando o "não"
      // que a pessoa já tinha dado — repetido em massa (confirmado em vários
      // contatos reais da mesma campanha).
      await saveSessaoRecomendado(telefone, { ultimaMensagemEm: marcaTempo, etapa: 'finalizado_negativo' });
      await sendText(telefone, substituirVariaveis(empresa.mensagemRecusaRecomendado || EMPRESA_PADRAO.mensagemRecusaRecomendado, variaveis));
      await marcarLeadRecusou(telefone, empresa);
    } else if (respostaEhPositiva(texto)) {
      // Resposta positiva — envia prêmio imediatamente.
      await saveSessaoRecomendado(telefone, { ultimaMensagemEm: marcaTempo });
      await enviarPremioRecomendado(telefone, sessao, empresa);
    } else if (verificarObjecao(texto, variaveis)) {
      // Objeção de ceticismo/curiosidade ("quem é você?", "não conheço", "é
      // golpe?") — não é recusa (já tratada acima): responde e entrega o presente.
      await sendText(telefone, verificarObjecao(texto, variaveis));
      await saveSessaoRecomendado(telefone, { ultimaMensagemEm: marcaTempo });
      await enviarPremioRecomendado(telefone, sessao, empresa);
    } else if (sessao.jaRecusouAguardandoConfirmacao) {
      // Sessão antiga, de antes dessa correção (a recusa não fechava a conversa
      // na hora) — se chegou até aqui é porque já tinha recusado antes e agora
      // mandou algo ambíguo. Fecha aqui também, em vez de insistir de novo.
      await saveSessaoRecomendado(telefone, { ultimaMensagemEm: marcaTempo, etapa: 'finalizado_negativo' });
      await sendText(telefone, substituirVariaveis(empresa.mensagemRecusaRecomendado || EMPRESA_PADRAO.mensagemRecusaRecomendado, variaveis));
      await marcarLeadRecusou(telefone, empresa);
    } else {
      // Primeira resposta ambígua dela (nunca recusou explicitamente antes):
      // entrega o presente direto, sem ficar perguntando de novo — evita o
      // loop de "não entendi" pra quem só está sendo natural na conversa.
      await saveSessaoRecomendado(telefone, { ultimaMensagemEm: marcaTempo });
      await enviarPremioRecomendado(telefone, sessao, empresa);
    }
    return true;
  }

  // A pessoa reagiu ao presente ("gostou?") → agora sim manda o menu de opções
  // (e cancela o menu que estava agendado, pra não mandar duas vezes).
  if (sessao.etapa === 'aguardando_reacao_presente') {
    await cancelarMenuAposReacao(telefone);
    await enviarMenuEFollowupRec(telefone, sessao, empresa);
    return true;
  }

  // Compatibilidade com sessões antigas em andamento (pré-menu)
  if (sessao.etapa === 'aguardando_reacao') {
    await enviarMenuPrincipalRec(telefone, sessao);
    return true;
  }
  if (sessao.etapa === 'aguardando_fechamento') {
    await sendText(telefone, empresa.mensagemFechamentoRecomendado || 'Combinado! 🙌 Vai ser um prazer te receber 😊');
    await saveSessaoRecomendado(telefone, { etapa: 'finalizado' });
    return true;
  }

  // ---- MENU PRINCIPAL (pós-presente) ----
  if (sessao.etapa === 'menu_principal') {
    // Recusa explícita aqui — trata como "vou usar depois" (mantém o presente
    // reservado, sem insistir) em vez de só repetir o menu numerado pra sempre.
    if (respostaEhNegativa(texto)) {
      await sendText(telefone, 'Sem problema, nenhum compromisso! 😊 Seu presente continua guardado — quando quiser usar, é só me chamar por aqui 🎁');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
      return true;
    }
    const op = extrairOpcao(texto);
    if (op === 1) await iniciarAgendamentoRec(telefone, empresa, sessao, 'agora');
    else if (op === 2) await enviarMenuDepoisRec(telefone);
    else if (op === 3) await enviarMenuDuvidasRec(telefone);
    else await sendText(telefone, 'É só me responder com o número da opção 😊\n\n🟢 *1* — Quero usar meu presente\n🟡 *2* — Vou usar depois\n⚪ *3* — Tenho uma dúvida');
    return true;
  }

  // Resposta ao lembrete de "vou usar depois" (dias/semanas sumida) — o
  // template pode vir com botões de Resposta Rápida (ex.: "Quero saber mais" /
  // "Não quero, obrigado", que chegam aqui já como texto — ver
  // metaMensagemParaInterno) OU texto livre, por isso usa a mesma classificação
  // positiva/negativa do resto do bot, não um menu numerado.
  if (sessao.etapa === 'aguardando_resposta_lembrete_depois') {
    if (respostaEhNegativa(texto)) {
      // Recusa explícita — respeita, sem insistir, e encerra por ali.
      await sendText(telefone, 'Sem problema, super entendo 😊 Fico por aqui então — se mudar de ideia, é só me chamar 🎁');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado_negativo', ultimaMensagemEm: new Date().toISOString() });
    } else {
      // "Quero saber mais" (ou qualquer outra resposta, positiva ou ambígua) —
      // ela já esfriou uma vez, um toque humano converte melhor do que jogar
      // ela de novo no agendamento automático que não fechou da primeira vez.
      await transferirRecomendadoParaAtendente(telefone, sessao, empresa);
    }
    return true;
  }

  // ---- "VOU USAR DEPOIS" ----
  if (sessao.etapa === 'menu_depois') {
    if (respostaEhNegativa(texto)) {
      await sendText(telefone, 'Sem problema, nenhum compromisso! 😊 Seu presente continua guardado — quando quiser usar, é só me chamar por aqui 🎁');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
      return true;
    }
    const op = extrairOpcao(texto);
    if (op === 1) {
      await iniciarAgendamentoRec(telefone, empresa, sessao, 'depois');
    } else if (op === 2) {
      await sendText(telefone, substituirVariaveis(empresa.posLembrete || EMPRESA_PADRAO.posLembrete, variaveisRec(sessao, empresa)));
      await agendarLembreteRecomendadoDepois(telefone, empresa);
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
    } else {
      await sendText(telefone, 'Responde com *1* (deixar uma data) ou *2* (receber um lembrete depois) 😊');
    }
    return true;
  }

  // ---- AGENDAR: período ----
  if (sessao.etapa === 'agendar_periodo') {
    // Recusa explícita NO MEIO do agendamento (mudou de ideia sobre marcar):
    // sem essa checagem o robô só sabia reprompt(ar) "escolhe o número",
    // ignorando recusas repetidas e cada vez mais enfáticas — até uma resposta
    // ambígua (ex.: frustração digitando números soltos) ser malinterpretada
    // por extrairOpcao como se fosse uma escolha válida, confirmando um
    // agendamento que a pessoa nunca quis.
    if (respostaEhNegativa(texto)) {
      await sendText(telefone, 'Sem problema, nenhum compromisso! 😊 Seu presente continua guardado — quando quiser agendar, é só me chamar por aqui 🎁');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
      return true;
    }
    const op = extrairOpcao(texto);
    if (op >= 1 && op <= 3) {
      await saveSessaoRecomendado(telefone, { periodoEscolhido: PERIODOS_REC[op] });
      await enviarPerguntaDiaRec(telefone);
    } else {
      await sendText(telefone, 'Escolhe o período respondendo o número 😊\n*1* — Manhã   *2* — Tarde   *3* — Noite');
    }
    return true;
  }

  // ---- AGENDAR: dia ----
  if (sessao.etapa === 'agendar_dia') {
    // Mesma recusa explícita, agora na etapa de escolher o dia (ver comentário
    // acima, em 'agendar_periodo').
    if (respostaEhNegativa(texto)) {
      await sendText(telefone, 'Sem problema, nenhum compromisso! 😊 Seu presente continua guardado — quando quiser agendar, é só me chamar por aqui 🎁');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado', ultimaMensagemEm: new Date().toISOString() });
      return true;
    }
    const op = extrairOpcao(texto);
    const dias = sessao.diasOpcoes || gerarOpcoesDias(empresa);
    const dia = dias.find(d => d.idx === op);
    if (dia) {
      await finalizarAgendamentoRec(telefone, sessao, empresa, sessao.periodoEscolhido || 'combinado', dia.label);
    } else {
      await sendText(telefone, 'Me responde com o número do dia que você prefere 😊');
    }
    return true;
  }

  // ---- DÚVIDAS ----
  if (sessao.etapa === 'menu_duvidas') {
    if ((texto || '').trim() === '0') {
      await sendText(telefone, 'Combinado! Qualquer coisa é só chamar aqui 😊 Vai ser um prazer te receber!');
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado' });
      return true;
    }
    const op = extrairOpcao(texto);
    if (op === 5) {
      await pausarNumero(telefone);
      await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ botPausado: true }, { merge: true }).catch(() => {});
      await notificarAtendente(telefone, sessao.nomeRecomendado, empresa);
      await sendText(telefone, substituirVariaveis(empresa.posAtendente || EMPRESA_PADRAO.posAtendente, variaveisRec(sessao, empresa)));
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado_atendente' });
      return true;
    }
    const ok = await responderDuvidaRec(telefone, op, empresa);
    if (ok) return true;

    // Não bateu com nenhuma opção do menu (1-5/0) — a pessoa escreveu uma
    // pergunta livre (ex.: "quanto é?", "faz reconstrução?"). Se o atendimento
    // com IA estiver ligado (mesma infra do pós-fluxo do Cliente, usando só as
    // infos cadastradas em "Informações do negócio"), tenta responder antes de
    // só repetir o menu — senão cai no comportamento de sempre.
    if (empresa.infoAtendimentoAtivo && texto) {
      let resposta = await responderPerguntaNegocio(texto, empresa);
      if (resposta && /##TRANSFERIR##/.test(resposta)) {
        resposta = resposta.replace(/##TRANSFERIR##/g, '').trim();
        if (resposta) await sendText(telefone, resposta);
        await pausarNumero(telefone);
        await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ botPausado: true }, { merge: true }).catch(() => {});
        await notificarAtendente(telefone, sessao.nomeRecomendado, empresa);
        await sendText(telefone, substituirVariaveis(empresa.posAtendente || EMPRESA_PADRAO.posAtendente, variaveisRec(sessao, empresa)));
        await saveSessaoRecomendado(telefone, { etapa: 'finalizado_atendente' });
        return true;
      }
      if (resposta) {
        await sendText(telefone, resposta);
        await sendText(telefone, `Posso ajudar em mais alguma coisa? 😊\n\n*1* — Como funciona\n*2* — Validade\n*3* — Endereço\n*4* — Horários\n*5* — Falar com atendente`);
        return true;
      }
    }
    await sendText(telefone, 'Me responde com o número da dúvida 😊 (1 a 5).');
    return true;
  }

  // Conversa já "finalizada" (ex.: entrega direta sem menu, ou terminou o fluxo
  // normal) — sem isso o robô ficava mudo pra qualquer mensagem depois, mesmo
  // uma pergunta de verdade. Mesmo padrão do lado Cliente (linha ~2105): "ok"/
  // "obrigado" não precisam de resposta (ehFechamentoConversa), mas pergunta
  // de verdade tenta responder com a IA do atendimento pós-fluxo, se ligada.
  if (sessao.etapa === 'finalizado' && empresa.infoAtendimentoAtivo && texto && !ehFechamentoConversa(texto)) {
    let resposta = await responderPerguntaNegocio(texto, empresa);
    if (resposta && /##TRANSFERIR##/.test(resposta)) {
      resposta = resposta.replace(/##TRANSFERIR##/g, '').trim();
      if (resposta) await sendText(telefone, resposta);
      await pausarNumero(telefone);
      await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ botPausado: true }, { merge: true }).catch(() => {});
      await notificarAtendente(telefone, sessao.nomeRecomendado, empresa);
      await saveSessaoRecomendado(telefone, { etapa: 'finalizado_atendente' });
    } else if (resposta) {
      await sendText(telefone, resposta);
    }
  }

  return true;
}

// ============================================================
// WEBHOOK — recebe mensagens da Z-API
// ============================================================

async function tratarWebhook(req, res) {
  try {
    if (!db) {
      console.error('Firestore não inicializado — verifique FIREBASE_SERVICE_ACCOUNT');
      return res.sendStatus(500);
    }

    const body = req.body;
    console.log('[WEBHOOK] keys recebidas:', Object.keys(body).join(', '));

    if (body.fromMe) {
      return res.sendStatus(200);
    }

    if (body.isGroup) {
      return res.sendStatus(200);
    }

    const messageId = body.messageId || null;
    if (await jaProcessadaOuMarcar(messageId)) {
      console.log(`[WEBHOOK] Mensagem duplicada ignorada (messageId: ${messageId})`);
      return res.sendStatus(200);
    }

    const telefone = body.phone;
    if (!telefone) {
      return res.sendStatus(200);
    }

    let texto = null;
    let vCard = null;
    let contatosMultiplos = null;

    if (body.text && body.text.message) {
      texto = body.text.message;
    }

    if (body.contactArray && Array.isArray(body.contactArray) && body.contactArray.length > 0) {
      contatosMultiplos = body.contactArray.map(c => {
        // Já vem no formato final {nome, telefone} — caso da API Oficial, onde
        // metaMensagemParaInterno já resolveu o número certo (wa_id/DDI). Reprocessar
        // aqui com os campos do Z-API (phones/waid/vcard) zerava o telefone (null),
        // porque esses campos não existem nesse objeto — bug que fazia o disparo
        // "confirmar" mas não ter pra quem mandar.
        if (c && typeof c.telefone === 'string') {
          return { nome: c.nome || 'Contato sem nome', telefone: c.telefone };
        }
        if (c.vcard || c.vCard) {
          return parseVCard(c.vcard || c.vCard);
        }
        return {
          nome: c.displayName || c.name || c.pushname || 'Contato sem nome',
          telefone: (c.phones && c.phones[0]) || c.phone || c.waid || null
        };
      });
    }

    if (body.contact) {
      vCard = body.contact.vCard || body.contact.vcard || null;
      if (!texto && !vCard && body.contact.displayName) {
        texto = `${body.contact.displayName} - ${body.contact.phones ? body.contact.phones[0] : ''}`;
      }
    }
    if (!vCard && body.vCard) vCard = body.vCard;
    if (!vCard && body.vcard) vCard = body.vcard;

    console.log('[WEBHOOK] texto extraído:', texto);
    console.log('[WEBHOOK] vCard extraído:', vCard);
    console.log('[WEBHOOK] contatosMultiplos extraído:', JSON.stringify(contatosMultiplos));

    // Registra a mensagem recebida no histórico da conversa (caixa de entrada)
    const nomeContato = body.senderName || body.chatName || body.pushname || null;
    // Contato(s) da agenda compartilhados — guarda nome+telefone de cada um pra a
    // caixa de entrada mostrar igual o WhatsApp (não só um rótulo genérico).
    let contatosParaChat = null;
    if (contatosMultiplos && contatosMultiplos.length) contatosParaChat = contatosMultiplos;
    else if (vCard) contatosParaChat = [parseVCard(vCard)];

    let textoChat = texto;
    let midiaTipoChat = null, midiaUrlChat = null;
    if (!textoChat) {
      if (contatosParaChat && contatosParaChat.length === 1) textoChat = `👤 ${contatosParaChat[0].nome || 'Contato compartilhado'}`;
      else if (contatosParaChat && contatosParaChat.length > 1) textoChat = `👤 ${contatosParaChat.length} contatos compartilhados`;
      else if (body.midia) {
        // Mídia recebida via API Oficial (já baixada da Meta e resolvida em
        // metaMensagemParaInterno) — tem URL permanente pro painel exibir.
        const rotulos = { image: '📷 Imagem', audio: '🎤 Áudio', video: '🎬 Vídeo', document: '📎 Documento' };
        midiaTipoChat = { image: 'imagem', audio: 'audio', video: 'video', document: 'documento' }[body.midia.tipo] || 'documento';
        midiaUrlChat = body.midia.url || null;
        textoChat = body.midia.caption || rotulos[body.midia.tipo] || '📎 Anexo';
      }
      else if (body.image || body.audio || body.video || body.document) {
        // Mídia recebida via Z-API — o payload já traz uma URL direta (não precisa
        // resolver media id como na Meta), mas baixamos e subimos pro nosso Storage
        // do mesmo jeito, pra ter link permanente e o painel conseguir exibir/tocar.
        // Antes disso ficava só o rótulo genérico, sem link nenhum — nem imagem nem
        // áudio apareciam de verdade em Conversas.
        const rotulos = { imagem: '📷 Imagem', audio: '🎤 Áudio', video: '🎬 Vídeo', documento: '📎 Documento' };
        let tipo = null, urlOrigem = null, caption = null, mimetype = null;
        if (body.image) { tipo = 'imagem'; urlOrigem = body.image.imageUrl || body.image.url; caption = body.image.caption; mimetype = body.image.mimeType; }
        else if (body.audio) { tipo = 'audio'; urlOrigem = body.audio.audioUrl || body.audio.url; mimetype = body.audio.mimeType; }
        else if (body.video) { tipo = 'video'; urlOrigem = body.video.videoUrl || body.video.url; caption = body.video.caption; mimetype = body.video.mimeType; }
        else if (body.document) { tipo = 'documento'; urlOrigem = body.document.documentUrl || body.document.url; caption = body.document.fileName; mimetype = body.document.mimeType; }
        midiaTipoChat = tipo;
        textoChat = caption || rotulos[tipo] || '📎 Anexo';
        if (urlOrigem) {
          const baixada = await baixarMidiaZapiEUpload(urlOrigem, empresaIdAtual(), mimetype);
          midiaUrlChat = baixada ? baixada.url : null;
        }
      }
    }

    // ROBÔ DESLIGADO pra essa oferta/canal — humano está no comando 100% do
    // tempo, de propósito (ex.: emergência, evento ao vivo). Registra a
    // mensagem (com mídia resolvida igual sempre, pra dar pra ler/ouvir/ver
    // no painel), mas NÃO processa nem responde nada automaticamente — nem
    // gatilho, nem menu, nem I.A., nem aviso de WhatsApp pro atendente (quem
    // está no comando já acompanha direto pela aba Conversas).
    const empresaBotCheck = await getEmpresa();
    if (empresaBotCheck && empresaBotCheck.botDesligado) {
      registrarMensagem({ empresaId: empresaIdAtual(), telefone, nome: nomeContato, direcao: 'in', texto: textoChat || '📎 Mensagem recebida', tipo: midiaTipoChat, midiaUrl: midiaUrlChat, contatosArray: contatosParaChat });
      await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).set({ botPausado: true }, { merge: true }).catch(() => {});
      return res.sendStatus(200);
    }

    // PRIVACIDADE: só registra a mensagem na caixa de entrada se for uma conversa
    // do BOT (tem sessão, é um gatilho/opt-out, ou já existe conversa do bot).
    // Assim, se o número for usado também no pessoal, as conversas particulares
    // NÃO caem no painel.
    if (textoChat) {
      let ehDoBot = false;
      try {
        const chaveLog = chaveSessao(telefone);
        if ((await SESSOES_COL().doc(chaveLog).get()).exists) ehDoBot = true;
        else if ((await SESSOES_RECOMENDADO_COL().doc(chaveLog).get()).exists) ehDoBot = true;
        else if ((await CONVERSAS_COL().doc(`${empresaIdAtual()}__${telefone}`).get()).exists) ehDoBot = true;
        else {
          const empLog = await getEmpresa();
          ehDoBot = ehGatilhoPresenteQualquerOferta(texto, empLog) || ehGatilhoNaoCliente(texto, empLog) || !!detectarNichoDemo(texto, empLog) || !!detectarResgateFull(texto) || ehOptOut(texto);
        }
      } catch (e) { ehDoBot = false; }
      if (ehDoBot) {
        registrarMensagem({ empresaId: empresaIdAtual(), telefone, nome: nomeContato, direcao: 'in', texto: textoChat, tipo: midiaTipoChat, midiaUrl: midiaUrlChat, contatosArray: contatosParaChat });
        // Se essa conversa já está com humano envolvido, avisa que a pessoa
        // respondeu — sem depender de alguém estar de olho no painel.
        getEmpresa().then(emp => avisarMovimentoCliente(telefone, nomeContato, emp)).catch(e => console.error('[MOVIMENTO-CLIENTE] erro ao avisar:', e.message));
      }
    }

    // ============================================================
    // COMANDOS DE PAUSA MANUAL — "stop1" / "play1"
    // ============================================================
    // stop1: pausa IMEDIATAMENTE o bot para esse número.
    //   - Cancela qualquer sessão ativa (recomendador e recomendado)
    //   - Cancela agendamentos pendentes para esse número
    //   - Bot só responde novamente se a pessoa mandar "quero meu presente"
    // play1: reativa o bot para esse número (volta ao comportamento normal)
    const textoNormalizado = (texto || '').toLowerCase().trim();

    // ============================================================
    // COMANDOS ADMINISTRATIVOS — stop1 / play1 com número alvo
    // ============================================================
    // Qualquer número pode mandar estes comandos (inclusive o próprio dono
    // do bot). O número alvo é passado junto ao comando:
    //   stop1 5511999998888  → pausa o bot para aquele número
    //   play1 5511999998888  → reativa o bot para aquele número
    // Se nenhum número for passado, o alvo é o próprio remetente
    // (comportamento antigo, mantido para compatibilidade).

    const matchStop = textoNormalizado.match(/^stop1(?:\s+(\d+))?$/);
    const matchPlay = textoNormalizado.match(/^play1(?:\s+(\d+))?$/);

    if (matchStop) {
      const alvo = matchStop[1] || telefone;
      await resetarContato(alvo);
      console.log(`[STOP1] Memória e conversa zeradas para ${alvo} (comando de ${telefone})`);
      // Sem resposta de propósito: a conversa fica limpa para reiniciar do zero.
      return res.sendStatus(200);
    }

    if (matchPlay) {
      const alvo = matchPlay[1] || null;

      if (alvo) {
        // play1 COM número — limpa sessões e agendamentos do número alvo
        await despausarNumero(alvo);
        await resetSessao(alvo);
        await SESSOES_RECOMENDADO_COL().doc(chaveSessao(alvo)).delete();
        try {
          const snap = await AGENDAMENTOS_COL().where('status', '==', 'pendente').get();
          const batch = db.batch();
          snap.forEach(doc => {
            const d = doc.data();
            const tel = d.dados?.contato?.telefone || d.dados?.telefone || null;
            const mesmaEmpresa = (d.empresaId || EMPRESA_ID_PDN) === empresaIdAtual();
            if (tel === alvo && mesmaEmpresa) batch.update(doc.ref, { status: 'cancelado' });
          });
          await batch.commit();
        } catch (err) {
          console.error('Erro ao cancelar agendamentos no play1:', err.message);
        }
        console.log(`[PAUSA MANUAL] Bot reativado e sessões limpas para ${alvo} (comando enviado por ${telefone})`);
      } else {
        // play1 SEM número — só remove da lista de pausados, sem mexer em sessões
        await despausarNumero(telefone);
        console.log(`[PAUSA MANUAL] Bot reativado para ${telefone} (sem reset de sessão)`);
      }
      return res.sendStatus(200);
    }

    // Empresa do contexto (pra ler a frase de ativação configurável).
    const empGatilho = await getEmpresa();

    // OPT-OUT (descadastro): "não quero receber", "sair", etc. — em qualquer
    // momento. Honra na hora e permanente (desvia a denúncia = anti-ban).
    if (ehOptOut(texto)) {
      await processarOptOut(telefone, empGatilho);
      return res.sendStatus(200);
    }

    // Se o número está pausado, só reage ao gatilho de ativação do presente
    const ehGatilhoInicialParaPausa = ehGatilhoPresenteQualquerOferta(texto, empGatilho) || ehGatilhoNaoCliente(texto, empGatilho) || !!detectarNichoDemo(texto, empGatilho);
    if (!ehGatilhoInicialParaPausa && await numeroEstaPausado(telefone)) {
      console.log(`[PAUSA MANUAL] Mensagem ignorada — ${telefone} está pausado`);
      return res.sendStatus(200);
    }

    const ehEventoVazio = !texto && !vCard && !contatosMultiplos;
    if (ehEventoVazio) {
      // Imagem/áudio/vídeo/documento também caem aqui (não têm "texto"). Nesse
      // caso a mensagem de "não entendi, responda em texto" é enganosa — a
      // pessoa JÁ mandou algo, só que o robô não consegue interpretar arquivo.
      const recebeuMidiaSemTexto = !!(body.midia || body.image || body.audio || body.video || body.document);
      const sessaoExistenteSnap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
      if (sessaoExistenteSnap.exists) {
        const sessao = sessaoExistenteSnap.data();
        const empresa = await getEmpresa();
        const msg = recebeuMidiaSemTexto
          ? 'Recebi seu arquivo por aqui, mas ainda não consigo "ler" imagem/áudio 🙂 Pode me contar em texto o que você precisa?'
          : mensagemNaoEntendiPorEtapa(sessao.etapa, empresa);
        if (msg) await sendText(telefone, msg);
      } else {
        const sessaoRecomendado = await getSessaoRecomendado(telefone);
        if (sessaoRecomendado && sessaoRecomendado.etapa !== 'finalizado' && sessaoRecomendado.etapa !== 'finalizado_negativo') {
          await sendText(telefone, recebeuMidiaSemTexto
            ? 'Recebi seu arquivo por aqui, mas ainda não consigo "ler" imagem/áudio 🙂 Pode me contar em texto o que você precisa?'
            : 'Acho que não entendi essa última mensagem 🙂 Pode me responder em texto?');
        }
      }
      return res.sendStatus(200);
    }

    // Números de teste do Alexandre: cada leitura de QR (frase do presente ou
    // código de nicho #xxxx) começa a conversa do ZERO — sem isso, restos de
    // testes anteriores (sessão de cliente/recomendado, lembretes) confundiam
    // o robô. Só na frase de entrada, nunca no meio da conversa.
    if (ehNumeroTesteLivre(telefone) && (/quero meu presente/i.test(texto) || detectarNichoDemo(texto, empGatilho))) {
      try { await SESSOES_COL().doc(chaveSessao(telefone)).delete(); } catch (e) {}
      try { await SESSOES_RECOMENDADO_COL().doc(chaveSessao(telefone)).delete(); } catch (e) {}
      try {
        const pend = await AGENDAMENTOS_COL().where('status', '==', 'pendente').get();
        const tel = String(telefone).replace(/\D/g, '');
        for (const d of pend.docs) {
          if (JSON.stringify(d.data()).includes(tel)) await d.ref.update({ status: 'cancelado' });
        }
      } catch (e) {}
      console.log(`[TESTE] ${telefone}: conversa zerada ao ler o QR`);
    }

    const sessaoExistenteSnap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessaoExiste = sessaoExistenteSnap.exists;
    const sessaoClienteEtapa = sessaoExiste ? sessaoExistenteSnap.data().etapa : null;
    // Cliente "ativo" = sessão em andamento (não finalizada). Uma sessão de
    // cliente finalizada não deve bloquear o fluxo de recomendado.
    const clienteAtivo = sessaoExiste && sessaoClienteEtapa !== 'finalizado';
    const ehGatilhoInicial = ehGatilhoPresenteQualquerOferta(texto, empGatilho);
    // Funil Não Cliente — 2ª porta de entrada, gatilho próprio (ver EMPRESA_PADRAO).
    const ehGatilhoNaoClienteInicial = ehGatilhoNaoCliente(texto, empGatilho);
    const ehQualquerGatilhoInicial = ehGatilhoInicial || ehGatilhoNaoClienteInicial;

    // Um mesmo número pode ter sido cliente/recomendador antes e agora estar
    // recebendo o roteiro como RECOMENDADO. Se a sessão de cliente já está
    // finalizada (ou não existe) e existe uma sessão de recomendado ATIVA,
    // a mensagem pertence ao fluxo de recomendado — não ao de cliente.
    const sessaoRecomendado = clienteAtivo ? null : await getSessaoRecomendado(telefone);
    const recomendadoAtivo = sessaoRecomendado
      && sessaoRecomendado.etapa
      && !['finalizado', 'finalizado_negativo', 'finalizado_atendente'].includes(sessaoRecomendado.etapa);

    // Agente de I.A. do Script de vendas: continua uma conversa JÁ em andamento
    // por ele (contato sem sessão de cliente/recomendado nenhuma — ex: respondeu
    // um disparo em massa). Checado antes do roteamento normal porque esse
    // contato nunca teve sessaoExiste/sessaoRecomendado de verdade.
    if (!sessaoExiste && !sessaoRecomendado && !ehQualquerGatilhoInicial) {
      const sessaoAgenteScript = await getSessaoAgenteScript(telefone);
      if (sessaoAgenteScript && !sessaoAgenteScript.finalizado) {
        const empresaAgente = await getEmpresa();
        const tratou = await processarMensagemAgenteScript(telefone, texto, empresaAgente, nomeContato);
        if (tratou) return res.sendStatus(200);
      }
    }

    // Pedido de ATENDENTE por frase natural ("atendente", "recepcionista", "humano",
    // "alguém pode me ajudar"...), em qualquer momento — desde que haja uma conversa
    // com o robô (cliente ou recomendado). Transfere pro humano na hora.
    if (pedeAtendente(texto) && !ehQualquerGatilhoInicial && (sessaoExiste || sessaoRecomendado)) {
      const empresaAt = await getEmpresa();
      const nomePessoa = (sessaoExiste && sessaoExistenteSnap.data().clienteNome)
        || (sessaoRecomendado && sessaoRecomendado.nomeRecomendado) || '';
      await transferirParaAtendente(telefone, nomePessoa, empresaAt);
      return res.sendStatus(200);
    }

    // ---- Demonstração por nicho ----
    // O nicho vem no código do link (novo teste) ou fica guardado na sessão
    // (para o resto da conversa). Se houver nicho, sobrepomos a config dele no
    // contexto — daí todo o fluxo (getEmpresa) já usa os textos/imagens da área.
    const nichoDetectado = detectarNichoDemo(texto, empGatilho);
    const nichoSessaoCliente = sessaoExiste ? sessaoExistenteSnap.data().nicho : null;
    const nichoSessaoRec = sessaoRecomendado ? sessaoRecomendado.nicho : null;
    const nichoEfetivo = nichoDetectado || nichoSessaoCliente || nichoSessaoRec || null;
    if (nichoEfetivo) {
      const ctx = tenantContext.getStore();
      if (ctx) ctx.empresa = aplicarNicho(ctx.empresa, nichoEfetivo);
      console.log(`[NICHO] ${telefone} → ${nichoEfetivo}${nichoDetectado ? ' (novo pelo link)' : ' (sessão)'}`);
    }

    // ---- Rede de lojas: tagueamento silencioso por oferta (Fase 2a) ----
    // Resolve só quando é óbvio (sessão já sabe, frase-gatilho bate, ou só 1
    // oferta ativa) — com 2+ ofertas ambíguas, fica null e segue tudo igual a
    // hoje até a Fase 2b (menu de desambiguação) existir.
    // NUNCA quando o link trouxe um nicho de demonstração explícito (#código):
    // sem isso, uma oferta antiga presa na sessão (ex.: o número já escolheu
    // uma loja antes, num teste anterior) sobrepunha a config do nicho por
    // cima (aplicarOferta roda depois de aplicarNicho) e confundia a demo com
    // a Rede de lojas — exatamente o mesmo motivo que já tirava o MENU de
    // "qual loja" quando havia nicho (ver ativasMenu, mais abaixo).
    const ofertaIdSessaoCliente = sessaoExiste ? sessaoExistenteSnap.data().ofertaId : null;
    const ofertaIdSessaoRec = sessaoRecomendado ? sessaoRecomendado.ofertaId : null;
    // Nicho vale também quando vem da SESSÃO (conversa em andamento de demo),
    // senão a oferta padrão sobrepunha o voucher do nicho com o da empresa.
    const ofertaEfetivaId = nichoEfetivo ? null : resolverOfertaSilenciosa(empGatilho, texto, ofertaIdSessaoCliente || ofertaIdSessaoRec);
    if (ofertaEfetivaId) {
      const ctx = tenantContext.getStore();
      if (ctx) ctx.empresa = aplicarOferta(ctx.empresa, ofertaEfetivaId);
      // Persiste na sessão certa se ela já existe e ainda não sabia — pra próximas
      // mensagens não recalcularem. Sessão nova (contato 100% inédito) recebe o
      // carimbo mais adiante, quando o fluxo efetivamente cria ela.
      if (sessaoExiste && !ofertaIdSessaoCliente) await saveSessao(telefone, { ofertaId: ofertaEfetivaId });
      if (sessaoRecomendado && !ofertaIdSessaoRec) await saveSessaoRecomendado(telefone, { ofertaId: ofertaEfetivaId });
    }

    // Basic com confirmação: cliente respondeu ao menu (1 já avisei / 2 ainda não /
    // 3 me manda um texto pronto). Trata antes do roteamento normal.
    // Fase de confirmação do disparo (Basic+Segurar): cobre TANTO a janela de espera
    // (aguardandoIntervaloConfirmacao) quanto o menu já enviado (aguardandoConfirmacaoDisparo).
    // Assim o robô NUNCA fica mudo se o cliente responder antes do menu aparecer.
    const _sConf = sessaoExiste ? sessaoExistenteSnap.data() : null;

    // ---- Rede de lojas: resposta ao menu "qual loja você prefere?" (Fase 2b) ----
    // Prioridade máxima — é uma resposta de menu específica, trata antes de
    // qualquer outro roteamento (inclusive antes do menu de confirmação Basic).
    // Exceto nicho de demonstração (!nichoDetectado, igual aos dois guards
    // parecidos abaixo): sem isso, um número preso aguardando escolher loja
    // (de um teste antigo) engolia um novo link de nicho e só respondia
    // "não entendi" pro código do link, em vez de reiniciar a demonstração.
    if (_sConf && _sConf.aguardandoEscolhaOferta && !nichoDetectado && !ehOptOut(texto)) {
      const opcoes = _sConf.opcoesOferta || [];
      const idx = parseInt(String(texto || '').trim(), 10) - 1;
      const escolhida = opcoes[idx];
      if (!escolhida) {
        await sendText(telefone, 'Não entendi — responda só com o número da opção 🙂\n' +
          opcoes.map((o, i) => `${i + 1}. ${o.nome}`).join('\n'));
        return res.sendStatus(200);
      }
      const ctxEsc = tenantContext.getStore();
      if (ctxEsc) ctxEsc.empresa = aplicarOferta(ctxEsc.empresa, escolhida.id);
      await resetSessao(telefone);
      await iniciarConversa(telefone, _sConf.origemFunilPendente || undefined);
      await saveSessao(telefone, { ofertaId: escolhida.id });
      return res.sendStatus(200);
    }

    if (_sConf && (_sConf.aguardandoConfirmacaoDisparo || _sConf.aguardandoIntervaloConfirmacao) && !ehQualquerGatilhoInicial && !nichoDetectado) {
      const s = _sConf;
      const empresaC = await getEmpresa();
      const t = (texto || '').trim().toLowerCase();
      const primeiro = t.charAt(0);
      const nome1 = (s.clienteNome || '').split(' ')[0] || 'você';
      const varsC = { nomeRecomendado: nome1, recomendador: nome1, empresa: empresaC.nome };
      const menuJaEnviado = !!s.aguardandoConfirmacaoDisparo;

      // 1 / "já avisei" / "pode mandar" → dispara agora (vale até antes do menu aparecer)
      if (primeiro === '1' || ehConfirmacaoDisparo(texto)) {
        await dispararRecomendados(s.clienteNome, s.vendedorNome, s.contatosPendentesDisparo || [], empresaC, telefone);
        await saveSessao(telefone, { aguardandoConfirmacaoDisparo: false, aguardandoIntervaloConfirmacao: false, contatosPendentesDisparo: [] });
        await cancelarConfirmacoesDisparo(telefone);
        await sendText(telefone, substituirVariaveis(empresaC.basicConfirmado || EMPRESA_PADRAO.basicConfirmado, varsC));
        return res.sendStatus(200);
      }

      // O cliente escreveu ANTES do menu de confirmação aparecer (janela de espera):
      // em vez de mandar "sem pressa", ANTECIPA o MENU (a mensagem que o dono
      // configurou). O job agendado não reenvia (checa o flag). Assim ele vê a msg certa.
      if (!menuJaEnviado) {
        await sendText(telefone, substituirVariaveis(empresaC.basicConfirmMensagem || EMPRESA_PADRAO.basicConfirmMensagem, varsC));
        await saveSessao(telefone, { aguardandoConfirmacaoDisparo: true, aguardandoIntervaloConfirmacao: false });
        return res.sendStatus(200);
      }

      // Menu já enviado — trata a resposta:
      // 3 → manda o texto pronto pro cliente encaminhar (continua aguardando)
      if (primeiro === '3' || /textinho|texto pronto|manda o texto|manda um texto|modelo/.test(t)) {
        await sendText(telefone, substituirVariaveis(empresaC.basicTextoPronto || EMPRESA_PADRAO.basicTextoPronto, varsC));
        await sendText(telefone, substituirVariaveis(empresaC.basicTextoProntoConfirma || EMPRESA_PADRAO.basicTextoProntoConfirma, varsC));
        return res.sendStatus(200);
      }
      // 2 / "ainda não avisei" / "não consigo avisá-los" / QUALQUER outra resposta →
      // NÃO fica mudo: tranquiliza com o basicAindaNao (os lembretes seguem e, com
      // "disparar mesmo assim", o disparo acontece de qualquer forma).
      await sendText(telefone, substituirVariaveis(empresaC.basicAindaNao || EMPRESA_PADRAO.basicAindaNao, varsC));
      return res.sendStatus(200);
    }

    // Follow-up do recomendador: se está aguardando resposta ao lembrete
    // (1/2/3), trata aqui — antes do roteamento normal.
    if (sessaoExiste && sessaoExistenteSnap.data().followupAguardando && !ehQualquerGatilhoInicial && !nichoDetectado) {
      const tratou = await tratarRespostaFollowupRecomendador(telefone, texto, sessaoExistenteSnap.data());
      if (tratou) return res.sendStatus(200);
    }

    // MODO FULL — o amigo chegou pelo link ("#r<código>"). É INBOUND (ele chamou
    // primeiro), então respondemos e iniciamos o fluxo do recomendado, atribuindo
    // ao cliente que indicou. Só se não houver conversa ativa desse número.
    const codResgate = detectarResgateFull(texto);
    if (codResgate && !clienteAtivo && !recomendadoAtivo) {
      const ref = await buscarRefFull(codResgate);
      if (ref) {
        // Rede de lojas: aplica a oferta de quem indicou (carimbada em
        // salvarRefFull) — sem isso, o amigo sempre recebia o conteúdo da
        // oferta Padrão, mesmo tendo sido indicado por alguém de outra loja.
        let empresaFull = await getEmpresa();
        if (ref.ofertaId) empresaFull = aplicarOferta(empresaFull, ref.ofertaId);
        const contato = { nome: nomeContato || 'você', telefone };
        await iniciarConversaRecomendado(contato, ref.nomeRecomendador || 'seu amigo', ref.vendedorNome || empresaFull.nome, empresaFull);
        console.log(`[FULL RESGATE] ${telefone} chegou pelo link de ${ref.telefoneRecomendador} (cod ${codResgate})`);
        return res.sendStatus(200);
      }
    }

    // Cliente que já terminou (ou sem fluxo ativo) pede pra recomendar mais
    // pessoas → reinicia o processo de recomendação nativo. Não interrompe quem
    // está no meio do fluxo (cliente ou recomendado ativo).
    const querRecomendar = querRecomendarMais(texto) && sessaoExiste && !clienteAtivo && !recomendadoAtivo;

    if (ehQualquerGatilhoInicial || nichoDetectado || querRecomendar) {
      // Rede de lojas: ninguém resolveu ainda qual loja é (2+ ofertas ativas,
      // nenhuma frase-gatilho específica bateu) — manda o menu e espera a
      // resposta antes de iniciar qualquer fluxo. NUNCA quando o link trouxe um
      // nicho de demonstração explícito (#código): aí já se sabe exatamente do
      // que se trata (é o vendedor testando uma área específica), então não faz
      // sentido perguntar "qual loja" — ia confundir a demo com a Rede de lojas.
      const ativasMenu = (!ofertaEfetivaId && !nichoDetectado && empGatilho.ofertasHabilitado && empGatilho.ofertas)
        ? Object.entries(empGatilho.ofertas).filter(([, o]) => o && o.ativa) : [];
      if (ativasMenu.length > 1) {
        await resetSessao(telefone);
        const opcoes = ativasMenu.map(([id, o]) => ({ id, nome: o.nomeOferta || id }));
        const listaTexto = opcoes.map((o, i) => `${i + 1}. ${o.nome}`).join('\n');
        const msgEscolha = (empGatilho.mensagemEscolhaOferta || EMPRESA_PADRAO.mensagemEscolhaOferta).replace('{opcoes}', listaTexto);
        await sendText(telefone, msgEscolha);
        // Guarda qual funil pediu esse menu — sem isso, ao responder o número
        // da loja, iniciarConversa() reiniciava sempre como Funil Start, mesmo
        // quando foi o gatilho do Funil Não Cliente que abriu o menu.
        const origemPendente = (ehGatilhoNaoClienteInicial && !ehGatilhoInicial) ? 'naoCliente' : null;
        await saveSessao(telefone, { aguardandoEscolhaOferta: true, opcoesOferta: opcoes, origemFunilPendente: origemPendente });
        return res.sendStatus(200);
      }
      await resetSessao(telefone);
      // Só é Funil Não Cliente se foi ESSE gatilho que bateu (e não o do Funil
      // Start) — texto/nicho/"quero recomendar mais" continuam no Start normal.
      await iniciarConversa(telefone, (ehGatilhoNaoClienteInicial && !ehGatilhoInicial) ? 'naoCliente' : undefined);
      if (nichoEfetivo) await saveSessao(telefone, { nicho: nichoEfetivo });
      // Rede de lojas: carimba a oferta na sessão que ACABOU de ser criada aqui.
      // O carimbo lá em cima (perto de resolverOfertaSilenciosa) só cobre sessão
      // JÁ existente — numa conversa nova (o caso mais comum: 1ª mensagem =
      // gatilho), sessaoExiste era false naquele momento e o carimbo não rolava.
      // Sem isso, a 2ª mensagem em diante perdia a oferta (resolverOfertaSilenciosa
      // não tinha mais como saber qual era) e a conversa passava a usar o
      // conteúdo real da oferta Padrão pro resto do fluxo.
      if (ofertaEfetivaId) await saveSessao(telefone, { ofertaId: ofertaEfetivaId });
    } else if (clienteAtivo) {
      await processarMensagem(telefone, texto, vCard, contatosMultiplos);
    } else if (recomendadoAtivo) {
      const empresa = await getEmpresa();
      await processarMensagemRecomendado(telefone, texto, empresa);
    } else if (sessaoExiste) {
      // Sessão de cliente finalizada e sem recomendado ativo — comportamento antigo.
      await processarMensagem(telefone, texto, vCard, contatosMultiplos);
    } else {
      const empresa = await getEmpresa();
      // Contato sem sessão nenhuma (ex: respondeu um disparo em massa) — se a
      // oferta tiver o agente de I.A. do Script de vendas ligado, ele assume
      // a conversa; senão, cai no comportamento de sempre (processarMensagemRecomendado,
      // que não faz nada pra quem nunca teve sessão — fica só na caixa de entrada
      // pro atendente ler/responder na mão).
      let tratouAgente = false;
      if (empresa.scriptAgenteAtivo) {
        tratouAgente = await processarMensagemAgenteScript(telefone, texto, empresa, nomeContato);
      }
      if (!tratouAgente) await processarMensagemRecomendado(telefone, texto, empresa);
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Erro no webhook:', err);
    res.sendStatus(500);
  }
}

// Resolve a empresa do webhook e processa a mensagem dentro do contexto dela,
// pra que os envios saiam pelo WhatsApp (Z-API) correto.
//   - /webhook            → PDN (compatível com a configuração atual da Z-API)
//   - /webhook/:empresaId → empresa específica (cada instância Z-API aponta
//                            pra sua própria URL)
async function comWebhook(req, res, empresaId) {
  // Callback de STATUS de mensagem (SENT/RECEIVED/READ/DELIVERY) — não é mensagem de
  // cliente; só logamos pra diagnóstico de ENTREGA e respondemos 200. Se um recomendado
  // ficar preso em SENT e nunca chegar em RECEIVED/DELIVERY, é o WhatsApp barrando a
  // entrega (não a nossa saída). Ver [[anti-ban]] / [[modelo-inbound-recomendacao]].
  const b = req.body || {};
  const ehStatus = (b.type && /MessageStatus|DeliveryCallback/i.test(b.type)) ||
    (typeof b.status === 'string' && /^(SENT|RECEIVED|READ|PLAYED|DELIVERY|VIEWED)$/i.test(b.status)
      && !b.text && !b.image && !b.audio
      // NÃO tratar como status se tem QUALQUER conteúdo de mensagem. O Z-API manda
      // `status: RECEIVED` até em mensagem real; o que distingue é ter conteúdo.
      // Contato único vem em `contact`; VÁRIOS contatos (agenda) vêm em `contactArray`
      // — faltava checar o plural, então multi-contato caía aqui e era descartado.
      && !b.contact && !b.contactArray && !b.document && !b.video && !b.location && !b.sticker);
  if (ehStatus) {
    guardarStatusCallback(b);
    console.log(`[ZSTATUS] status=${b.status || b.type} phone=${b.phone || ''} messageId=${b.messageId || b.id || ''} error=${b.error ? JSON.stringify(b.error) : '(sem erro)'} body=${JSON.stringify(b).slice(0, 400)}`);
    // Aplica o status na mensagem de verdade (risquinho de confirmação na
    // conversa) — antes só ficava guardado no cache do "Teste de entrega",
    // nunca atualizava a mensagem real (ver comentário em atualizarStatusMensagemZapi).
    atualizarStatusMensagemZapi(b).catch(e => console.error('[ZSTATUS] erro ao aplicar status:', e.message));
    return res.sendStatus(200);
  }

  let empresa = null;
  try {
    empresa = empresaId ? await getEmpresaById(empresaId) : await getEmpresa();
  } catch (err) {
    console.error('Erro ao resolver empresa do webhook:', err.message);
  }

  if (empresaId && !empresa) {
    console.warn(`[WEBHOOK] empresaId desconhecido: ${empresaId} — ignorando`);
    return res.sendStatus(200);
  }

  // O Z-API manda o número conectado (connectedPhone) em toda mensagem — guarda
  // pra usar no link de demonstração / Full sem depender do /device (que falha).
  const numConectado = String((req.body && req.body.connectedPhone) || '').replace(/\D/g, '');
  if (numConectado && empresa && empresa.id) { salvarNumeroConectado(empresa.id, numConectado); }

  // Anti-forja: o payload do Z-API traz o instanceId. Se vier e não bater com
  // a instância esperada da empresa, ignoramos (provável requisição forjada).
  // Quando o instanceId não vem, não bloqueamos para não derrubar mensagens
  // legítimas de payloads fora do padrão.
  const instanceEsperada = (zapiDaEmpresa(empresa) || {}).instanceId;
  const instanceRecebida = req.body && req.body.instanceId;
  if (instanceRecebida && instanceEsperada && String(instanceRecebida) !== String(instanceEsperada)) {
    console.warn(`[WEBHOOK] instanceId não confere (recebido: ${instanceRecebida}) — ignorando`);
    return res.sendStatus(200);
  }

  const contexto = {
    empresa,
    empresaId: (empresa && empresa.id) || empresaId || EMPRESA_ID_PDN,
    zapi: zapiDaEmpresa(empresa),
    oficial: oficialDaEmpresa(empresa)
  };

  return tenantContext.run(contexto, () => tratarWebhook(req, res));
}

app.post('/webhook', (req, res) => comWebhook(req, res, null));
app.post('/webhook/:empresaId', (req, res) => comWebhook(req, res, req.params.empresaId));

// ============================================================
// WEBHOOK — WhatsApp API Oficial (Meta Cloud API)
// ============================================================
// A Meta usa formato próprio (entry/changes/messages) e exige verificação por
// GET (hub.challenge). Traduzimos o payload pro MESMO formato interno do fluxo
// Z-API e reaproveitamos toda a lógica (tratarWebhook).

// GET: verificação do webhook na configuração do app na Meta.
app.get('/webhook-oficial/:empresaId', async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.params.empresaId);
    const esperado = empresa && empresa.oficialVerifyToken;
    if (req.query['hub.mode'] === 'subscribe' && esperado && req.query['hub.verify_token'] === esperado) {
      return res.status(200).send(req.query['hub.challenge']);
    }
    return res.sendStatus(403);
  } catch (e) {
    return res.sendStatus(403);
  }
});

// Converte uma mensagem do payload da Meta pro formato interno (estilo Z-API).
async function metaMensagemParaInterno(value, msg, cfg, empresaId) {
  const contato = (value.contacts && value.contacts[0]) || {};
  const nome = (contato.profile && contato.profile.name) || null;
  const base = { phone: msg.from, senderName: nome, messageId: msg.id, fromMe: false, isGroup: false };
  if (msg.type === 'text' && msg.text) {
    base.text = { message: msg.text.body };
  } else if (msg.type === 'interactive' && msg.interactive) {
    const it = msg.interactive;
    base.text = { message: (it.button_reply && (it.button_reply.title || it.button_reply.id))
      || (it.list_reply && (it.list_reply.title || it.list_reply.id)) || '' };
  } else if (msg.type === 'button' && msg.button) {
    base.text = { message: msg.button.text || msg.button.payload || '' };
  } else if (['image', 'audio', 'video', 'document'].includes(msg.type) && msg[msg.type]) {
    // Mídia que o CLIENTE mandou (foto, áudio, vídeo, documento). Baixa da Meta e
    // sobe pro nosso Storage (o link da Meta expira em minutos) pra o painel exibir.
    const m = msg[msg.type];
    const baixada = cfg ? await baixarMidiaMetaEUpload(cfg, m.id, empresaId) : null;
    base.midia = { tipo: msg.type, url: baixada ? baixada.url : null, caption: m.caption || m.filename || '' };
    // Sem texto — o roteamento normal (por `texto`) não trata isso; entra só na
    // caixa de entrada pro atendente ver (ver tratarWebhook, bloco de registro).
  } else if (msg.type === 'contacts' && Array.isArray(msg.contacts)) {
    // O nº vem como o contato foi SALVO na agenda de quem compartilhou (ex: "(11)
    // 91234-5678", sem DDI) — sem corrigir, o disparo vai pra um número incompleto
    // e a Meta não entrega (silenciosamente). Prioriza `wa_id` (o ID canônico do
    // WhatsApp, já com DDI) quando a Meta manda; senão completa o 55 nos números
    // brasileiros de 10/11 dígitos, igual já fazemos em outros pontos do código.
    base.contactArray = msg.contacts.map(c => {
      const p0 = (c.phones && c.phones[0]) || {};
      let tel = soDigitos(p0.wa_id || p0.phone || '');
      if (!p0.wa_id && (tel.length === 10 || tel.length === 11) && !tel.startsWith('55')) tel = '55' + tel;
      return { nome: (c.name && c.name.formatted_name) || '', telefone: tel };
    });
  } else if (msg.type === 'location' && msg.location) {
    const loc = msg.location;
    const link = `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}`;
    base.text = { message: `📍 ${loc.name || 'Localização compartilhada'}${loc.address ? ' — ' + loc.address : ''}\n${link}` };
  } else if (msg.type === 'sticker') {
    base.text = { message: '🌟 Figurinha' };
  } else if (msg.type === 'reaction' && msg.reaction) {
    // Reação a uma mensagem antiga — sem o emoji (removeu a reação) não vale nada
    // registrar, ignora silenciosamente.
    if (!msg.reaction.emoji) return null;
    base.text = { message: `reagiu com ${msg.reaction.emoji}` };
  } else {
    return null; // outros tipos não tratados
  }
  return base;
}

// Risquinho de confirmação: aplica um novo status (enviado/entregue/lido/falhou)
// na mensagem NOSSA que casa por messageId (gravado no envio — ver idMensagemMeta
// pro canal Oficial e idMensagemZapi pro Z-API). Nunca REGRIDE o status (ex.: um
// "delivered" que chegue atrasado depois do "read" não deve voltar o risquinho
// pra trás). Núcleo compartilhado pelos dois canais — só muda quem traduz o
// status bruto de cada API pro nosso enum.
async function aplicarStatusMensagem(messageId, status, erroEntrega) {
  if (!messageId || !status) return;
  try {
    const snap = await MENSAGENS_CHAT_COL().where('messageId', '==', messageId).limit(1).get();
    if (snap.empty) return;
    const doc = snap.docs[0];
    // 'falhou' fica no mesmo nível de 'enviado': substitui um "enviado" que não
    // foi entregue, mas nunca regride um "entregue"/"lido" que chegou depois
    // (webhook fora de ordem). Sem isso 'falhou' nunca era persistido — ordem[status]
    // caía em 0 (chave ausente) e "enviado"(1) > 0 sempre bloqueava a atualização.
    const ordem = { enviado: 1, falhou: 1, entregue: 2, lido: 3 };
    const atual = doc.data().status;
    if (atual && ordem[atual] > (ordem[status] || 0)) return;
    const upd = { status };
    // Guarda o MOTIVO da falha — sem isso o painel só mostrava "⚠️ Não entregou",
    // sem dizer por quê, obrigando a caçar nos logs do servidor toda vez que
    // alguém perguntava "por que falhou?".
    if (status === 'falhou' && erroEntrega) upd.erroEntrega = erroEntrega;
    await doc.ref.update(upd);
  } catch (e) {
    console.error('[STATUS-MSG] erro ao atualizar status da mensagem:', e.message);
  }
}

async function atualizarStatusMensagem(messageId, statusMeta, errosMeta) {
  const mapa = { sent: 'enviado', delivered: 'entregue', read: 'lido', failed: 'falhou' };
  const status = mapa[statusMeta];
  if (!status) return; // status desconhecido — ignora
  // A Meta manda o MOTIVO da falha em statuses[].errors.
  const erro = (status === 'falhou' && Array.isArray(errosMeta) && errosMeta[0])
    ? (errosMeta[0].title || errosMeta[0].message || `Erro ${errosMeta[0].code || ''}`.trim())
    : null;
  await aplicarStatusMensagem(messageId, status, erro);
}

// Mesma ideia pro canal Z-API — ela manda o status (SENT/RECEIVED/DELIVERY/READ/
// VIEWED/PLAYED) e, quando falha, o motivo em `error`. Casa pelo messageId que a
// Z-API devolveu no envio (ver idMensagemZapi) — sem esse ID gravado, esse
// casamento nunca acha a mensagem (era exatamente o que faltava antes).
async function atualizarStatusMensagemZapi(body) {
  const messageId = body.messageId || body.id || (Array.isArray(body.ids) && body.ids[0]);
  if (!messageId) return;
  const mapa = { SENT: 'enviado', RECEIVED: 'entregue', DELIVERY: 'entregue', READ: 'lido', VIEWED: 'lido', PLAYED: 'lido' };
  let status = mapa[String(body.status || body.type || '').toUpperCase()];
  let erro = null;
  if (body.error) {
    status = 'falhou';
    erro = typeof body.error === 'string' ? body.error : (body.error.message || body.error.errorCode || JSON.stringify(body.error));
  }
  await aplicarStatusMensagem(messageId, status, erro);
}

// Confere que o POST do webhook realmente veio da Meta (header X-Hub-Signature-256,
// HMAC-SHA256 do corpo bruto com o App Secret) — sem isso, qualquer um que descubra
// a URL do webhook e o phone_number_id (visível no perfil público do WhatsApp)
// conseguiria forjar mensagens.
//
// O App Secret é POR EMPRESA (`empresa.oficialAppSecret`), nunca uma env var
// global — cada empresa pode ter seu próprio app na Meta (Phone Number ID/Token/
// WABA diferentes), então um segredo único nunca bateria pra mais de uma ao
// mesmo tempo.
//
// ⚠️ 2026-08-03: rodou em modo bloqueante com um META_APP_SECRET global por ~1h
// e rejeitou 100% das mensagens reais de TODAS as empresas (exatamente o motivo
// acima). Voltou a ser SÓ DIAGNÓSTICO (nunca bloqueia) até confirmarmos nos logs
// que a assinatura calculada aqui bate com a recebida pra pelo menos uma empresa
// com `oficialAppSecret` configurado. NÃO reative o bloqueio sem antes ver
// "[WEBHOOK-OFICIAL] assinatura OK" nos logs em produção.
function assinaturaMetaValida(req, empresa) {
  const secret = empresa && empresa.oficialAppSecret;
  if (!secret) return true;
  const assinatura = req.headers['x-hub-signature-256'];
  if (!assinatura || !req.rawBody) {
    console.warn(`[WEBHOOK-OFICIAL] sem assinatura ou sem corpo bruto (empresa=${empresa.id}, assinatura=${!!assinatura}, rawBody=${!!req.rawBody})`);
    return true;
  }
  const esperado = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  const bufRecebido = Buffer.from(assinatura);
  const bufEsperado = Buffer.from(esperado);
  const bate = bufRecebido.length === bufEsperado.length && crypto.timingSafeEqual(bufRecebido, bufEsperado);
  if (bate) {
    console.log(`[WEBHOOK-OFICIAL] assinatura OK (empresa=${empresa.id})`);
  } else {
    console.warn(`[WEBHOOK-OFICIAL] assinatura não bate (só log, não bloqueia) — empresa=${empresa.id} recebida=${assinatura.slice(0, 25)}... esperada=${esperado.slice(0, 25)}... tamanhos=${bufRecebido.length}/${bufEsperado.length}`);
  }
  return true;
}

async function comWebhookOficial(req, res, empresaId) {
  res.sendStatus(200); // responde rápido; a Meta reentrega se demorar
  try {
    const empresa = await getEmpresaById(empresaId);
    if (!empresa) { console.warn(`[WEBHOOK-OFICIAL] empresaId desconhecido: ${empresaId}`); return; }
    assinaturaMetaValida(req, empresa); // só loga por enquanto (ver comentário na função)
    const oficialCfg = oficialDaEmpresa(empresa);
    for (const entry of ((req.body && req.body.entry) || [])) {
      for (const change of (entry.changes || [])) {
        const value = change.value || {};
        const phoneIdRecebido = value.metadata && value.metadata.phone_number_id;
        if (empresa.oficialPhoneId && phoneIdRecebido && String(phoneIdRecebido) !== String(empresa.oficialPhoneId)) {
          console.warn(`[WEBHOOK-OFICIAL] phone_number_id não confere (${phoneIdRecebido}) — ignorando`);
          continue;
        }
        for (const msg of (value.messages || [])) {
          const interno = await metaMensagemParaInterno(value, msg, oficialCfg, empresa.id);
          if (!interno) continue;
          const contexto = { empresa, empresaId: empresa.id, zapi: zapiDaEmpresa(empresa), oficial: oficialCfg };
          const fakeRes = { sendStatus() {}, status() { return this; }, json() {}, send() {} };
          await tenantContext.run(contexto, () => tratarWebhook({ body: interno }, fakeRes));
        }
        // Risquinho de confirmação (✓✓): a Meta avisa aqui quando uma mensagem NOSSA
        // foi enviada/entregue/lida (ou falhou) pelo destinatário.
        for (const st of (value.statuses || [])) {
          await atualizarStatusMensagem(st.id, st.status, st.errors);
        }
      }
    }
  } catch (e) {
    console.error('[WEBHOOK-OFICIAL] erro:', e.message);
  }
}

app.post('/webhook-oficial/:empresaId', (req, res) => comWebhookOficial(req, res, req.params.empresaId));

// ============================================================
// WEBHOOK DO EVOLUTION — converte o payload do Evolution pro formato interno
// (estilo Z-API) e entrega pro MESMO tratarWebhook. URL única por empresa, com
// um token secreto na query (?t=) pra ninguém forjar mensagem só sabendo o id.
// Eventos: messages.upsert (mensagem), messages.update (✓✓), connection.update.
// ============================================================
function evoDigitosDoJid(jid) { return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, ''); }
function evoMensagemParaInterno(data) {
  const key = data.key || {};
  const jid = String(key.remoteJid || '');
  if (!jid || jid.endsWith('@broadcast') || jid === 'status@broadcast') return null;
  const base = { messageId: key.id || null, fromMe: !!key.fromMe, isGroup: jid.endsWith('@g.us'), senderName: data.pushName || null };
  // WhatsApp novo pode mandar o contato como @lid (endereço interno, NÃO é o
  // telefone) — o número real vem em senderPn/remoteJidAlt (ver o mesmo caso no Baileys).
  let phone = evoDigitosDoJid(jid);
  if (jid.endsWith('@lid')) {
    phone = evoDigitosDoJid(key.senderPn || key.remoteJidAlt || data.senderPn || '');
    if (!phone) { console.warn(`[WEBHOOK-EVOLUTION] mensagem de @lid sem número real (${jid}) — ignorada`); return null; }
  }
  base.phone = phone;
  const m = data.message || {};
  const txt = m.conversation
    || (m.extendedTextMessage && m.extendedTextMessage.text)
    || (m.buttonsResponseMessage && (m.buttonsResponseMessage.selectedDisplayText || m.buttonsResponseMessage.selectedButtonId))
    || (m.listResponseMessage && (m.listResponseMessage.title || (m.listResponseMessage.singleSelectReply && m.listResponseMessage.singleSelectReply.selectedRowId)))
    || (m.templateButtonReplyMessage && (m.templateButtonReplyMessage.selectedDisplayText || m.templateButtonReplyMessage.selectedId))
    || null;
  if (txt) { base.text = { message: txt }; return base; }
  if (m.contactMessage) {
    base.contact = { displayName: m.contactMessage.displayName || '', vCard: m.contactMessage.vcard || null };
    return base;
  }
  if (m.contactsArrayMessage && Array.isArray(m.contactsArrayMessage.contacts)) {
    base.contactArray = m.contactsArrayMessage.contacts.map(c => ({ displayName: c.displayName || '', vcard: c.vcard || null }));
    return base;
  }
  if (m.locationMessage) {
    const loc = m.locationMessage;
    base.text = { message: `📍 ${loc.name || 'Localização compartilhada'}${loc.address ? ' — ' + loc.address : ''}\nhttps://www.google.com/maps?q=${loc.degreesLatitude},${loc.degreesLongitude}` };
    return base;
  }
  const tiposMidia = { imageMessage: 'image', audioMessage: 'audio', videoMessage: 'video', documentMessage: 'document', documentWithCaptionMessage: 'document' };
  for (const [k, tipo] of Object.entries(tiposMidia)) {
    if (m[k]) {
      const mm = m[k].message ? (m[k].message.documentMessage || {}) : m[k];
      // Sem baixar a mídia por enquanto: entra na caixa de entrada só com o rótulo.
      base.midia = { tipo, url: null, caption: mm.caption || mm.fileName || '' };
      return base;
    }
  }
  if (m.stickerMessage) { base.text = { message: '🌟 Figurinha' }; return base; }
  if (m.reactionMessage) {
    if (!m.reactionMessage.text) return null;
    base.text = { message: `reagiu com ${m.reactionMessage.text}` };
    return base;
  }
  return null;
}

async function comWebhookEvolution(req, res, empresaId) {
  res.sendStatus(200); // responde rápido
  try {
    const empresa = await getEmpresaById(empresaId);
    if (!empresa) { console.warn(`[WEBHOOK-EVOLUTION] empresaId desconhecido: ${empresaId}`); return; }
    const token = String((req.query && req.query.t) || '');
    if (!empresa.evolutionWebhookToken || token !== empresa.evolutionWebhookToken) {
      console.warn(`[WEBHOOK-EVOLUTION] token inválido (empresa=${empresaId}) — ignorando`);
      return;
    }
    const b = req.body || {};
    if (b.instance && empresa.evolutionInstance && String(b.instance) !== String(empresa.evolutionInstance)) {
      console.warn(`[WEBHOOK-EVOLUTION] instância não confere (${b.instance}) — ignorando`);
      return;
    }
    if (empresa.whatsappTipo !== 'evolution') {
      console.warn(`[WEBHOOK-EVOLUTION] empresa=${empresaId} não está no modo Evolution — ignorando`);
      return;
    }
    const evento = String(b.event || (req.params && req.params.evento) || '').toLowerCase().replace(/_/g, '.').replace(/-/g, '.');
    const itens = Array.isArray(b.data) ? b.data : [b.data || {}];
    // Número conectado (dono da instância) vem em `sender`.
    const numDono = evoDigitosDoJid(b.sender || '');
    if (numDono) salvarNumeroConectado(empresa.id, numDono);

    if (evento === 'messages.upsert') {
      for (const data of itens) {
        const interno = evoMensagemParaInterno(data || {});
        if (!interno) continue;
        console.log(`[WEBHOOK-EVOLUTION] empresa=${empresa.id} de=${interno.phone} fromMe=${interno.fromMe} tipo=${(data && data.messageType) || '?'}`);
        const contexto = { empresa, empresaId: empresa.id, zapi: zapiDaEmpresa(empresa), oficial: oficialDaEmpresa(empresa) };
        const fakeRes = { sendStatus() {}, status() { return this; }, json() {}, send() {} };
        await tenantContext.run(contexto, () => tratarWebhook({ body: interno }, fakeRes));
      }
    } else if (evento === 'messages.update') {
      const mapa = { SERVER_ACK: 'enviado', DELIVERY_ACK: 'entregue', READ: 'lido', PLAYED: 'lido', ERROR: 'falhou' };
      for (const data of itens) {
        const id = data && (data.keyId || (data.key && data.key.id));
        const st = data && mapa[String(data.status || '').toUpperCase()];
        if (id && st) await aplicarStatusMensagem(id, st, st === 'falhou' ? 'Erro no envio (Evolution)' : null);
      }
    } else if (evento === 'connection.update') {
      const estado = itens[0] && itens[0].state;
      console.log(`[WEBHOOK-EVOLUTION] empresa=${empresa.id} conexão=${estado}`);
      if (estado === 'open' || estado === 'close') {
        const agora = new Date().toISOString();
        const patch = { conectado: estado === 'open', checadoEm: agora };
        if (estado === 'close') patch.caiuEm = agora; else patch.caiuEm = null;
        await EMPRESAS_COL().doc(empresa.id).set({ whatsappMonitor: patch }, { merge: true });
      }
    }
  } catch (e) {
    console.error('[WEBHOOK-EVOLUTION] erro:', e.message);
  }
}
app.post('/webhook-evolution/:empresaId', (req, res) => comWebhookEvolution(req, res, req.params.empresaId));
app.post('/webhook-evolution/:empresaId/:evento', (req, res) => comWebhookEvolution(req, res, req.params.empresaId));

// ============================================================
// WEBHOOK DO STRIPE — eventos de pagamento/assinatura
// ============================================================
async function gravarAssinatura(empresaId, dados) {
  await EMPRESAS_COL().doc(empresaId).set({ assinatura: dados }, { merge: true });
}

// Calcula a comissão de UM vendedor sobre um pagamento — percentual (padrão,
// legado) ou valor fixo (acordo tipo "representante": R$X fixos por venda,
// independente do preço cobrado do cliente).
// `comoUpline` = true quando esse vendedor está sendo creditado como
// REPRESENTANTE de quem vendeu de verdade (um Afiliado dele), não como quem
// fechou a venda — usa um valor fixo DIFERENTE (comissaoOverrideFixoCentavos),
// porque a mesma pessoa ganha um valor vendendo sozinha (R$197, ex.) e outro,
// menor, só por ser representante de quem vendeu (R$97, ex.).
function calcularComissaoCentavos(vd, valorPagoCentavos, comoUpline) {
  if (vd && vd.tipoComissao === 'fixo') {
    const campo = comoUpline ? vd.comissaoOverrideFixoCentavos : vd.comissaoValorFixoCentavos;
    let fixo = Math.max(0, Math.round(Number(campo) || 0));
    // Desconto sai só da comissão de QUEM FECHOU a venda — nunca da empresa
    // (R$ 200) nem do repasse do Representante (R$ 97) em venda de Afiliado.
    // Ex. a R$ 347,00: Afiliado 100 - 50 = R$ 50; Representante em venda direta
    // 197 - 50 = R$ 147 (a R$ 297,00, R$ 97).
    if (!comoUpline) {
      const desconto = Math.max(0, PLANOS.mensal.valorCentavos - (Number(valorPagoCentavos) || 0));
      fixo = Math.max(0, fixo - desconto);
    }
    return fixo;
  }
  const pct = (vd && vd.comissaoPct != null && Number(vd.comissaoPct) >= 0) ? Number(vd.comissaoPct) : COMISSAO_PCT;
  return Math.round((Number(valorPagoCentavos) || 0) * pct / 100);
}

// Dias sem uma venda NOVA (não renovação) que desligam o representante do
// programa de comissão — contrato de representação comercial, cláusula 8.
const DIAS_INATIVIDADE_DESLIGAMENTO = 90;
// Ciclo final após o desligamento: ainda recebe comissão de clientes JÁ
// atribuídos a ele durante esses dias — depois disso, para de vez (cláusula 8.4-8.6).
const DIAS_CICLO_FINAL_DESLIGAMENTO = 30;

// Um vendedor desligado (90 dias sem venda nova + 30 dias de ciclo final já
// vencidos) não recebe mais NENHUMA comissão nova — mas o que ele já ganhou
// antes continua dele (não mexe em registros já criados).
function vendedorAindaRecebeComissao(vd) {
  if (!vd) return true; // nome livre legado (não é conta cadastrada) — sempre credita, comportamento de sempre
  if (vd.ativo === false) return false;
  if (vd.desligadoEm) {
    const fimCicloFinal = new Date(vd.desligadoEm).getTime() + DIAS_CICLO_FINAL_DESLIGAMENTO * 86400000;
    if (Date.now() > fimCicloFinal) return false;
  }
  return true;
}

// Registra a comissão do vendedor que fechou a empresa, a cada pagamento —
// e, se esse vendedor tiver um "vendedorPrincipalId" (representante de quem
// ele é secundário/recrutado), registra TAMBÉM a comissão do principal sobre
// o MESMO pagamento, numa linha separada. Sobe a cadeia até não achar mais
// principal (limite de 5 níveis, só por segurança contra ciclo acidental).
// empresa.vendedorComissao guarda o ID do vendedor (ou um nome livre, legado).
// `origem === 'venda-avista'` é tratada como "venda nova" pro relógio de
// inatividade de 90 dias (cláusula 8) — renovação mensal ('mensalidade') não
// conta como venda nova, só mantém a comissão de quem ainda está ativo.
//
// `pagamento` é o payment da Asaas: cada um gera UMA comissão por vendedor, não
// importa quantos avisos cheguem (no cartão são 2: CONFIRMED na hora e RECEIVED
// ~30 dias depois). O ID do documento é fixo por pagamento e o create() recusa
// o repetido.
async function registrarComissao(empresa, valorCentavos, origem, pagamento) {
  try {
    const refInicial = empresa && empresa.vendedorComissao;
    if (!refInicial) return;
    const v = Number(valorCentavos) || 0;
    if (v <= 0) return;
    const ehVendaNova = origem === 'venda-avista';
    const pagamentoId = (pagamento && pagamento.id) ? String(pagamento.id) : null;

    // Comissões de antes do ID fixo (sem pagamentoId): se já existe uma igual,
    // da mesma data do pagamento, o aviso que chegou agora é repetição.
    let antigas = [];
    const dataPag = pagamento && (pagamento.confirmedDate || pagamento.clientPaymentDate || pagamento.paymentDate);
    if (pagamentoId && dataPag) {
      const quando = new Date(String(dataPag).slice(0, 10) + 'T12:00:00Z').getTime();
      const snap = await COMISSOES_COL().where('empresaId', '==', empresa.id).get();
      antigas = snap.docs.map(d => d.data()).filter(c =>
        !c.pagamentoId && c.origem === origem && c.valorPagoCentavos === v
        && Math.abs(new Date(c.data).getTime() - quando) <= 2 * 86400000);
    }

    let vendedorIdAtual = String(refInicial);
    const nomeLivre = String(refInicial); // fallback: comissão legado por nome livre (não é conta cadastrada)
    const vistos = new Set();
    let nivel = 0;
    while (vendedorIdAtual && nivel < 5 && !vistos.has(vendedorIdAtual)) {
      vistos.add(vendedorIdAtual);
      let vd = null;
      try {
        const doc = await VENDEDORES_COL().doc(vendedorIdAtual).get();
        if (doc.exists) vd = { id: doc.id, ...doc.data() };
      } catch (e) {}

      const vendedorNome = vd ? (vd.nome || vendedorIdAtual) : nomeLivre;
      const refFixa = pagamentoId
        ? COMISSOES_COL().doc(`asaas_${encodeURIComponent(pagamentoId)}_${encodeURIComponent(vd ? vd.id : vendedorNome)}`) : null;
      const repetido = antigas.some(c => (c.vendedorId || c.vendedor) === (vd ? vd.id : vendedorNome))
        || (refFixa ? (await refFixa.get()).exists : false);

      // Venda nova reseta o relógio de inatividade (e reativa quem tinha
      // acabado de ser marcado como desligado, mas voltou a vender a tempo).
      if (ehVendaNova && vd && !repetido) {
        try { await VENDEDORES_COL().doc(vd.id).set({ ultimaVendaEm: new Date().toISOString(), desligadoEm: null }, { merge: true }); } catch (e) {}
      }

      if (repetido) {
        console.log(`[COMISSAO] aviso repetido do pagamento ${pagamentoId} — ${vendedorNome} já tinha a comissão`);
      } else if (vendedorAindaRecebeComissao(vd)) {
        const comissaoCentavos = calcularComissaoCentavos(vd, v, nivel > 0);
        const dadosComissao = {
          empresaId: empresa.id,
          empresaNome: empresa.nome || '',
          vendedorId: vd ? vd.id : null,
          vendedor: vendedorNome,
          valorPagoCentavos: v,
          percentual: (vd && vd.tipoComissao === 'fixo') ? null : (vd && vd.comissaoPct != null ? vd.comissaoPct : COMISSAO_PCT),
          comissaoCentavos,
          comoUpline: nivel > 0,
          origem: origem || '',
          pago: false,
          ...(pagamentoId ? { pagamentoId } : {}),
          data: new Date().toISOString()
        };
        let gravou = true;
        if (refFixa) {
          try { await refFixa.create(dadosComissao); }
          catch (e) { if (e.code !== 6) throw e; gravou = false; } // 6 = ALREADY_EXISTS (2 avisos ao mesmo tempo)
        } else {
          await COMISSOES_COL().add(dadosComissao);
        }
        if (gravou) console.log(`[COMISSAO] ${vendedorNome}: R$${(comissaoCentavos / 100).toFixed(2)} (empresa ${empresa.id}${nivel > 0 ? ', nível ' + nivel : ''})`);
      } else {
        console.log(`[COMISSAO] ${vd.nome || vendedorIdAtual} desligado por inatividade — comissão NÃO registrada (empresa ${empresa.id})`);
      }
      vendedorIdAtual = (vd && vd.vendedorPrincipalId) ? String(vd.vendedorPrincipalId) : null;
      nivel++;
    }
  } catch (e) { console.error('[COMISSAO] erro:', e.message); }
}

// Registra a comissão de ADESÃO/IMPLANTAÇÃO — diferente da comissão
// recorrente: vai 100% pra quem o admin indicar (metade do valor da adesão),
// SEM subir pro representante principal (ele não tem acesso a essa parte,
// mesmo que o vendedor seja secundário dele — Anexo I do contrato).
async function registrarComissaoAdesao({ vendedorId, valorAdesaoCentavos, clienteNome }) {
  const doc = await VENDEDORES_COL().doc(String(vendedorId)).get();
  if (!doc.exists) throw new Error('Vendedor não encontrado');
  const vd = { id: doc.id, ...doc.data() };
  if (!vendedorAindaRecebeComissao(vd)) throw new Error('Este vendedor está desligado por inatividade e não pode mais receber comissão');
  const valor = Math.max(0, Math.round(Number(valorAdesaoCentavos) || 0));
  const comissaoCentavos = Math.round(valor * 0.5);
  await COMISSOES_COL().add({
    empresaId: null,
    empresaNome: clienteNome || '',
    vendedorId: vd.id,
    vendedor: vd.nome || '',
    valorPagoCentavos: valor,
    percentual: 50,
    comissaoCentavos,
    origem: 'adesao',
    pago: false,
    data: new Date().toISOString()
  });
  // Conta como venda nova pro relógio de inatividade desse vendedor (só dele —
  // não sobe pro principal, igual o dinheiro).
  await VENDEDORES_COL().doc(vd.id).set({ ultimaVendaEm: new Date().toISOString(), desligadoEm: null }, { merge: true });
  return comissaoCentavos;
}

// Marca o Pix da adesão (gerado em /assinar/adesao) como pago — idempotente
// (transação: só processa uma vez, não importa se webhook e poll chamarem
// quase junto) — e, se tinha vendedor vinculado, registra a comissão dele
// automaticamente, reusando a mesma regra que já existia pro registro manual.
async function marcarAdesaoPaga(ref, dadosConhecidos) {
  const ref_ = ADESOES_PENDENTES_COL().doc(ref);
  const jaProcessado = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref_);
    if (!snap.exists || snap.data().pago) return true;
    tx.set(ref_, { pago: true, pagoEm: new Date().toISOString() }, { merge: true });
    return false;
  });
  if (jaProcessado) return;
  const d = dadosConhecidos || (await ref_.get()).data() || {};
  if (d.vendedor) {
    try {
      await registrarComissaoAdesao({ vendedorId: d.vendedor, valorAdesaoCentavos: ADESAO_CENTAVOS, clienteNome: d.nome || null });
    } catch (e) { console.error('[ADESAO] erro ao registrar comissão:', e.message); }
  }
  // Cadastro pelo link do Representante: paga a adesão → libera o acesso na
  // hora, igual o dono clicando em "Validar" (ver POST /admin/empresas/:id/validar).
  // O cartão/assinatura mensal continua opcional, o cliente configura depois
  // já logado, em Minha Empresa → Assinatura.
  if (d.empresaId) {
    try {
      const eref = EMPRESAS_COL().doc(d.empresaId);
      const esnap = await eref.get();
      if (esnap.exists && esnap.data().pendenteAprovacao) {
        const e = esnap.data();
        await eref.update({ pendenteAprovacao: false, validadoEm: new Date().toISOString() });
        enviarBoasVindasCliente({ nomeEmpresa: e.nome, emailLogin: e.email, senha: SENHA_PADRAO_AUTOCADASTRO, req: null })
          .catch(err => console.error('[EMAIL] boas-vindas (adesão paga) falhou:', err.message));
      }
    } catch (e) { console.error('[ADESAO] erro ao liberar acesso da empresa:', e.message); }
  }
}

// Roda periodicamente: marca `desligadoEm` em quem passou 90 dias sem venda
// nova, e desativa de vez (ativo:false) quem já passou o ciclo final de 30
// dias depois disso — cláusula 8 do contrato de representação comercial.
async function processarDesligamentoPorInatividade() {
  if (!db) return;
  try {
    const snap = await VENDEDORES_COL().where('ativo', '==', true).get();
    const agora = Date.now();
    for (const doc of snap.docs) {
      const vd = doc.data();
      const refData = vd.ultimaVendaEm || vd.criadoEm;
      if (!refData) continue;
      const diasSemVenda = (agora - new Date(refData).getTime()) / 86400000;
      if (!vd.desligadoEm && diasSemVenda >= DIAS_INATIVIDADE_DESLIGAMENTO) {
        await doc.ref.set({ desligadoEm: new Date().toISOString() }, { merge: true });
        console.log(`[DESLIGAMENTO] vendedor ${vd.nome || doc.id} marcado por inatividade (${Math.floor(diasSemVenda)} dias sem venda nova)`);
      } else if (vd.desligadoEm) {
        const fimCicloFinal = new Date(vd.desligadoEm).getTime() + DIAS_CICLO_FINAL_DESLIGAMENTO * 86400000;
        if (agora > fimCicloFinal) {
          await doc.ref.set({ ativo: false }, { merge: true });
          console.log(`[DESLIGAMENTO] vendedor ${vd.nome || doc.id} desativado — ciclo final de 30 dias encerrado`);
        }
      }
    }
  } catch (e) { console.error('[DESLIGAMENTO] erro:', e.message); }
}
function dataMaisMeses(meses) {
  const d = new Date();
  d.setMonth(d.getMonth() + meses);
  return d.toISOString();
}

// Até quando um pagamento libera o acesso, contado da data DELE (não de hoje):
// no cartão a Asaas avisa 2x o mesmo pagamento — CONFIRMED na hora e RECEIVED
// ~30 dias depois — e contando de hoje o 2º aviso dava um mês de graça.
function acessoAtePorPagamento(payment, meses) {
  const data = payment.confirmedDate || payment.clientPaymentDate || payment.paymentDate;
  let base = /^\d{4}-\d{2}-\d{2}/.test(String(data || '')) ? new Date(String(data).slice(0, 10) + 'T12:00:00Z') : new Date();
  if (isNaN(base) || base > new Date()) base = new Date();
  base.setMonth(base.getMonth() + meses);
  return base.toISOString();
}

// Renova o acesso da empresa por um pagamento de assinatura. Nunca encurta o
// prazo, então aviso repetido ou atrasado não muda nada.
async function renovarAcessoPorPagamento(empresa, payment) {
  const a = empresa.assinatura || {};
  const acessoAte = acessoAtePorPagamento(payment, 1);
  if (a.acessoAte && a.acessoAte >= acessoAte) return false;
  await gravarAssinatura(empresa.id, {
    ...a,
    asaasCustomerId: payment.customer || a.asaasCustomerId || null,
    asaasSubscriptionId: payment.subscription || a.asaasSubscriptionId || null,
    status: 'ativa', acessoAte, atualizadoEm: new Date().toISOString()
  });
  console.log(`[ASAAS] acesso renovado até ${acessoAte.slice(0, 10)} — empresa ${empresa.id}`);
  return true;
}

// Verificação do Asaas: token fixo no cabeçalho `asaas-access-token`, igual ao
// authToken cadastrado no Webhook (não é assinatura criptográfica como o
// Stripe usava — ver comentário na configuração ASAAS lá em cima).
app.post('/webhook-asaas', async (req, res) => {
  if (!ASAAS_WEBHOOK_TOKEN) return res.sendStatus(200);
  const tokenRecebido = req.headers['asaas-access-token'];
  if (tokenRecebido !== ASAAS_WEBHOOK_TOKEN) {
    console.error('[ASAAS] token de webhook inválido/ausente');
    return res.sendStatus(401);
  }
  try {
    const { event, payment } = req.body || {};
    if (!payment) return res.sendStatus(200);
    const valorCentavos = Math.round((Number(payment.value) || 0) * 100);
    // "Pago" cobre os dois: PAYMENT_CONFIRMED (cartão, confirma na hora) e
    // PAYMENT_RECEIVED (pix/boleto, confirma quando o dinheiro compensa).
    if (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED') {
      // Pix avulso da adesão (/assinar/adesao) — prefixo "adesao_" identifica
      // sem ambiguidade, processa aqui e sai: NUNCA pode cair no fluxo de
      // signup abaixo (senão tentaria criar uma empresa com R$ 500,00 "de
      // plano", o que está errado).
      if (String(payment.externalReference || '').startsWith('adesao_')) {
        try { await marcarAdesaoPaga(payment.externalReference, null); console.log('[ASAAS] adesão paga via webhook:', payment.externalReference); }
        catch (e) { console.error('[ASAAS] erro ao marcar adesão paga:', e.message); }
        return res.sendStatus(200);
      }
      // externalReference é OU um JSON {empresaId, plano} (empresa já existe,
      // checkout autenticado — ver /minha-assinatura/checkout) OU uma `ref`
      // solta (uuid, cadastro público — ver /assinar/checkout), que não é
      // JSON válido, então o parse abaixo falha e cai no signup.
      let ref = {}, signupRef = null;
      try { ref = JSON.parse(payment.externalReference || '{}'); } catch (e) { signupRef = payment.externalReference || null; }
      if (signupRef) {
        try {
          let email = '';
          try { const cli = await asaas.get(`/customers/${payment.customer}`); email = cli.data.email || ''; } catch (e2) {}
          const emp = await garantirContaSignup({ ref: signupRef, email, asaasCustomerId: payment.customer, asaasSubscriptionId: payment.subscription });
          // A Asaas pode repetir esta mesma referência em TODAS as mensalidades:
          // sem isto a 2ª em diante só "achava" a conta e não renovava o acesso.
          if (payment.subscription) {
            const dona = emp || await acharEmpresaPorPagamentoAsaas({ subscription: payment.subscription });
            if (dona) {
              await renovarAcessoPorPagamento(dona, payment);
              await registrarComissao(dona, valorCentavos, 'mensalidade', payment);
            }
          }
          if (emp && !payment.subscription) await registrarComissao(emp, valorCentavos, 'venda-avista', payment);
          console.log('[ASAAS] conta de signup garantida via webhook');
        } catch (e) { console.error('[ASAAS] erro ao criar conta de signup:', e.message); }
        return res.sendStatus(200);
      }
      const plano = PLANOS[ref.plano];
      if (ref.empresaId && plano) {
        // Cobrança de uma empresa já existente (assinou um plano novo, ou
        // mensalidade seguinte se a Asaas repetir a referência).
        const atualSnap = await EMPRESAS_COL().doc(ref.empresaId).get();
        const ateAtual = (atualSnap.exists && atualSnap.data().assinatura && atualSnap.data().assinatura.acessoAte) || '';
        const ateNovo = acessoAtePorPagamento(payment, plano.tipo === 'assinatura' ? 1 : plano.meses);
        const base = {
          asaasCustomerId: payment.customer || null,
          asaasSubscriptionId: payment.subscription || null,
          ciclo: ref.plano,
          status: 'ativa',
          acessoAte: ateNovo > ateAtual ? ateNovo : ateAtual,
          atualizadoEm: new Date().toISOString()
        };
        await gravarAssinatura(ref.empresaId, base);
        const ed = await EMPRESAS_COL().doc(ref.empresaId).get();
        if (ed.exists) await registrarComissao({ id: ed.id, ...ed.data() }, valorCentavos, payment.subscription ? 'mensalidade' : 'venda-avista', payment);
        console.log(`[ASAAS] checkout concluído — empresa ${ref.empresaId}, plano ${ref.plano}`);
      } else if (payment.subscription || payment.customer) {
        // Sem externalReference reconhecível (ex.: cobrança recorrente de
        // ciclos seguintes) — acha pelo customer do Asaas, igual o Stripe
        // fazia via invoice.paid.
        const empresa = await acharEmpresaPorPagamentoAsaas(payment);
        if (empresa) {
          await renovarAcessoPorPagamento(empresa, payment);
          await registrarComissao(empresa, valorCentavos, 'mensalidade', payment);
          console.log(`[ASAAS] mensalidade paga — empresa ${empresa.id}`);
        }
      }
    } else if (event === 'PAYMENT_OVERDUE') {
      // Pix da adesão vencido não é mensalidade atrasada.
      const empresa = String(payment.externalReference || '').startsWith('adesao_') ? null : await acharEmpresaPorPagamentoAsaas(payment);
      if (empresa) {
        await gravarAssinatura(empresa.id, {
          ...(empresa.assinatura || {}), status: 'atrasada', atualizadoEm: new Date().toISOString()
        });
        console.log(`[ASAAS] pagamento atrasado — empresa ${empresa.id}`);
      }
    }
  } catch (err) {
    console.error('[ASAAS] erro ao processar evento:', err.message);
  }
  res.sendStatus(200);
});

// ============================================================
// ROTAS DE ADMINISTRAÇÃO
// ============================================================

app.use('/assets', express.static(path.join(__dirname, 'assets')));

app.get('/previa', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing-nova.html'));
});

app.get('/logos', (req, res) => {
  res.sendFile(path.join(__dirname, 'logos.html'));
});


app.get('/recomendometro', (req, res) => {
  res.sendFile(path.join(__dirname, 'recomendometro.html'));
});

// Captura de lead qualificado do Recomendômetro (público).
app.post('/recomendometro/lead', async (req, res) => {
  try {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const telefone = String(b.telefone || '').trim();
    if (!nome || (!email && !telefone)) return res.status(400).json({ ok: false, erro: 'Dados incompletos' });
    await db.collection('recomendometro_leads').add({
      nome, email, telefone,
      ramo: b.ramo || '',
      clientesDia: Number(b.vendas) || null,
      ticket: Number(b.ticket) || null,
      diasMes: Number(b.dias) || null,
      temPrograma: b.programa || '',
      vendeIndicacao: b.indicacao || '',
      faturamentoMes: Number(b.receitaMes) || null,
      ganhoMes: Number(b.ganhoMes) || null,
      perda12: Number(b.perda12) || null,
      origem: 'recomendometro',
      criadoEm: new Date().toISOString()
    });
    res.json({ ok: true });

    // Avisa o dono no WhatsApp (sem travar a resposta ao visitante nem derrubar
    // o cadastro do lead se o envio falhar) — usa o número/canal da própria PDN.
    (async () => {
      try {
        const empresaPdn = await getEmpresaById(EMPRESA_ID_PDN);
        const msg = `📊 Novo lead do Recomendômetro!\n\n*${nome}*\nWhatsApp: ${telefone || '—'}\nE-mail: ${email || '—'}\nRamo: ${b.ramo || '—'}`;
        await tenantContext.run({ empresa: empresaPdn, empresaId: EMPRESA_ID_PDN }, async () => {
          await sendText('11913269690', msg);
        });
      } catch (e) { console.error('[RECOMENDOMETRO] falha ao avisar no WhatsApp:', e.message); }
    })();
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lista os leads do Recomendômetro (somente o dono).
app.get('/admin/recomendometro-leads', exigirAdmin, async (req, res) => {
  try {
    const snap = await db.collection('recomendometro_leads').get();
    const leads = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, leads });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.delete('/admin/recomendometro-leads/:id', exigirAdmin, async (req, res) => {
  try {
    await db.collection('recomendometro_leads').doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.get('/admin/recomendometro', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin-recomendometro-leads.html'));
});

app.get('/cabeleireiro', (req, res) => res.sendFile(path.join(__dirname, 'recomendometro-cabeleireiro.html')));

app.get('/estetica', (req, res) => res.sendFile(path.join(__dirname, 'recomendometro-estetica.html')));

app.get('/barbearia', (req, res) => res.sendFile(path.join(__dirname, 'recomendometro-barbearia.html')));

app.get('/dentista', (req, res) => res.sendFile(path.join(__dirname, 'recomendometro-dentista.html')));

// Calculadora de custo de disparo (API Oficial) — página aberta, pra usar na
// hora do orçamento com o cliente (celular/notebook, sem login).
app.get('/calculadora', (req, res) => res.sendFile(path.join(__dirname, 'calculadora.html')));

// Página de captação de PARCEIROS (vendedores) — pra disparar e trazer novos
// representantes. CTAs levam pro /vendedor/cadastro. Imagens em /assets/parceiros/.
app.get('/parceiro', (req, res) => res.sendFile(path.join(__dirname, 'parceiro.html')));
app.get('/parceiros', (req, res) => res.redirect('/parceiro'));

// Ranking Mesa iFinc — placar dos closers (rankingmesa.recomendaleads.com.br e /rankingmesa)
require('./rankingmesa')(app, db, rateLimit);

app.get('/', (req, res) => {
  if (req.hostname === 'dentista.recomendaleads.com.br') return res.sendFile(path.join(__dirname, 'recomendometro-dentista.html'));
  res.sendFile(path.join(__dirname, 'landing-nova.html'));
});

// Design system compartilhado por todas as telas
app.get('/theme.css', (req, res) => {
  res.type('text/css');
  res.sendFile(path.join(__dirname, 'theme.css'));
});

app.get('/configurar-vouchers', (req, res) => {
  res.sendFile(path.join(__dirname, 'configurar-vouchers.html'));
});

app.get('/minha-empresa/configurar', (req, res) => {
  res.sendFile(path.join(__dirname, 'minha-empresa-configurar.html'));
});

app.get('/crm', (req, res) => {
  res.sendFile(path.join(__dirname, 'crm.html'));
});

app.get('/conversas', (req, res) => {
  res.sendFile(path.join(__dirname, 'conversas.html'));
});

// ============================================================
// SISTEMA DE LOGIN
// ============================================================

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'login.html'));
});

// Contrato de assinatura / Termos de Uso / Política de Privacidade (público).
app.get('/contrato', (req, res) => {
  res.sendFile(path.join(__dirname, 'contrato.html'));
});

app.post('/login', limiteLogin, async (req, res) => {
  try {
    const { email, senha } = req.body;
    if (!email || !senha) {
      return res.status(400).json({ ok: false, erro: 'Informe email e senha' });
    }

    const emailNorm = String(email).trim().toLowerCase();

    // Modelo novo: busca o usuário em `usuarios`. Fallback: empresas_login
    // (legado), caso a migração ainda não tenha rodado para esta conta.
    let usuario = null;
    const snapU = await USUARIOS_COL().where('email', '==', emailNorm).limit(1).get();
    if (!snapU.empty) {
      const d = snapU.docs[0];
      usuario = { id: d.id, ...d.data() };
    } else {
      const snapE = await EMPRESAS_COL().where('email', '==', emailNorm).limit(1).get();
      if (!snapE.empty) {
        const d = snapE.docs[0];
        const e = d.data();
        // Cadastro feito pelo link do cliente e ainda não validado pelo dono: sem acesso.
        usuario = { id: null, empresaId: d.id, nome: e.nome, email: emailNorm, senhaHash: e.senhaHash, papel: 'gestor', senhaProvisoria: !!e.senhaProvisoria, ativo: !e.pendenteAprovacao, pendente: !!e.pendenteAprovacao };
      }
    }

    if (usuario && usuario.pendente) {
      return res.status(403).json({ ok: false, erro: 'Seu cadastro está em análise. Você receberá um e-mail assim que for liberado.' });
    }
    if (!usuario || usuario.ativo === false) {
      return res.status(401).json({ ok: false, erro: 'Email ou senha incorretos' });
    }

    const senhaValida = await bcrypt.compare(senha, usuario.senhaHash || '');
    if (!senhaValida) {
      return res.status(401).json({ ok: false, erro: 'Email ou senha incorretos' });
    }

    // Nome da empresa para exibição (e compatibilidade com o painel atual).
    let nomeEmpresa = usuario.nome;
    let ofertaNome = null;
    try {
      const empDoc = await EMPRESAS_COL().doc(usuario.empresaId).get();
      if (empDoc.exists) {
        const empData = empDoc.data();
        nomeEmpresa = empData.nome || nomeEmpresa;
        // Rede de lojas: usuário preso a uma loja só entra se a matriz liberou o
        // acesso daquela loja (mesma checagem que exigirLoginEmpresa faz depois
        // em toda requisição — aqui é só pra dar um erro claro já no login).
        if (usuario.ofertaId) {
          const ofertasCfg = (empData.configuracao && empData.configuracao.ofertas) || {};
          const minhaOferta = ofertasCfg[usuario.ofertaId];
          if (!minhaOferta || !minhaOferta.acessoLiberado) {
            return res.status(403).json({ ok: false, erro: 'O acesso da sua loja foi suspenso. Fale com a matriz.' });
          }
          ofertaNome = minhaOferta.nomeOferta || usuario.ofertaId;
        }
      }
    } catch (_) {}

    const token = jwt.sign(
      { usuarioId: usuario.id, empresaLoginId: usuario.empresaId, papel: usuario.papel },
      JWT_SECRET,
      { expiresIn: '30d' }
    );
    res.json({
      ok: true,
      token,
      usuario: { nome: usuario.nome, email: usuario.email, papel: usuario.papel },
      empresa: {
        id: usuario.empresaId, nome: nomeEmpresa, email: usuario.email, papel: usuario.papel,
        senhaProvisoria: !!usuario.senhaProvisoria,
        // Rede de lojas: presente só quando o usuário está preso a uma loja.
        ofertaId: usuario.ofertaId || null,
        ofertaNome
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Troca de senha — usada na obrigatoriedade do primeiro acesso (e quando o
// cliente quiser trocar). Remove o flag de senha provisória.
app.post('/minha-senha', exigirLoginEmpresa, async (req, res) => {
  try {
    const { novaSenha } = req.body;
    if (!novaSenha || novaSenha.length < 6) {
      return res.status(400).json({ ok: false, erro: 'A nova senha precisa ter ao menos 6 caracteres' });
    }
    const senhaHash = await bcrypt.hash(novaSenha, 10);
    if (req.usuario && req.usuario.id) {
      // Modelo novo: troca a senha do próprio usuário logado.
      await USUARIOS_COL().doc(req.usuario.id).set(
        { senhaHash, senhaProvisoria: false },
        { merge: true }
      );
    } else {
      // Legado (token antigo, sem usuarioId): mantém o comportamento anterior.
      await EMPRESAS_COL().doc(req.empresaLogin.id).set(
        { senhaHash, senhaProvisoria: false },
        { merge: true }
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// CONTRATO DE ASSINATURA — aceite eletrônico (LGPD/CDC, Arts. 22 e 26.8)
// ============================================================
// Versão vigente do contrato. Ao publicar uma nova versão, troque aqui para
// re-exigir o aceite de todas as empresas.
const CONTRATO_VERSAO = '1.0-2026-06-26';
// Versão do contrato de REPRESENTAÇÃO COMERCIAL (vendedor-cadastro.html) —
// troque aqui se o texto mudar, pra saber qual versão cada um aceitou.
const VENDEDOR_CONTRATO_VERSAO = '1.1-2026-11-24';

// Status do aceite da empresa logada.
app.get('/meu-contrato', exigirLoginEmpresa, async (req, res) => {
  try {
    const aceite = req.empresaLogin.contratoAceite || null;
    const aceito = !!(aceite && aceite.versao === CONTRATO_VERSAO);
    res.json({ ok: true, aceito, versaoAtual: CONTRATO_VERSAO, aceite });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Registra o aceite (apenas gestor aceita em nome da empresa). Grava versão,
// data/hora, IP e quem aceitou — prova do aceite eletrônico.
app.post('/meu-contrato/aceitar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
    const aceite = {
      versao: CONTRATO_VERSAO,
      em: new Date().toISOString(),
      ip,
      porUsuarioId: (req.usuario && req.usuario.id) || null,
      porEmail: (req.usuario && req.usuario.email) || req.empresaLogin.email || ''
    };
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ contratoAceite: aceite }, { merge: true });
    res.json({ ok: true, aceite });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// ASSINATURA — Asaas (status, checkout)
// ============================================================

// Status da assinatura da empresa logada + planos disponíveis.
app.get('/minha-assinatura', exigirLoginEmpresa, async (req, res) => {
  try {
    const st = billingStatus(req.empresaLogin);
    // Sem o campo `assinatura` = cliente de cobrança manual (gerido direto com
    // o Alexandre, fora do Asaas) — nesse caso não faz sentido mostrar os
    // planos de autoatendimento, ela não deve escolher/pagar um plano sozinha.
    const cobrancaManual = !req.empresaLogin.assinatura;
    // Planos ocultos (exclusivos pra 1 cliente) nunca aparecem aqui — essa aba
    // é genérica pra qualquer cliente logado, não é o lugar certo pra isso.
    const planos = cobrancaManual ? [] : Object.entries(PLANOS).filter(([, p]) => !p.oculto).map(([id, p]) => ({
      id, nome: p.nome, tipo: p.tipo, meses: p.meses,
      valorCentavos: p.valorCentavos, descricao: p.descricao
    }));
    res.json({ ok: true, assinatura: st, planos, cobrancaManual, pagamentoConfigurado: !!asaas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Aviso global ativo (popup) — visto pelo cliente logado.
// Lista de avisos ativos (Mensagens do sistema), mais recentes primeiro.
app.get('/avisos', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await AVISOS_COL().where('ativo', '==', true).get();
    const avisos = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, avisos });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Aviso mais recente (compatível com o popup atual).
app.get('/aviso', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await AVISOS_COL().where('ativo', '==', true).get();
    const avisos = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, aviso: avisos[0] || null });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria o checkout do Asaas para o plano escolhido (apenas gestor).
app.post('/minha-assinatura/checkout', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    if (!asaas) return res.status(503).json({ ok: false, erro: 'Pagamento ainda não configurado.' });
    const planoId = String((req.body && req.body.plano) || '').toLowerCase();
    const plano = PLANOS[planoId];
    if (!plano) return res.status(400).json({ ok: false, erro: 'Plano inválido' });

    const empresa = req.empresaLogin;
    // Não precisa pré-criar o customer do Asaas aqui — diferente do Stripe, o
    // Asaas Checkout resolve/cria o cliente sozinho a partir do que a pessoa
    // preenche na própria página (nome/e-mail/CPF-CNPJ). Pré-criar exigiria
    // CNPJ, que nem toda empresa já tem preenchido nesse ponto. O
    // asaasCustomerId real chega depois, no webhook (payment.customer).
    const base = urlBase(req);
    const checkout = await criarCheckoutAsaas({
      plano, planoId, empresaId: empresa.id,
      externalReference: JSON.stringify({ empresaId: empresa.id, plano: planoId }),
      successUrl: `${base}/minha-empresa/configurar?assinatura=ok`,
      cancelUrl: `${base}/minha-empresa/configurar?assinatura=cancelado`,
      metodos: plano.tipo === 'assinatura' ? ['card'] : plano.metodos,
      customerData: { name: empresa.nome, email: empresa.email }
    });
    res.json({ ok: true, url: checkout.link });
  } catch (err) {
    const msg = (err.response && err.response.data && JSON.stringify(err.response.data)) || err.message;
    console.error('Erro no checkout Asaas:', msg);
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// ONBOARDING SELF-SERVICE (público): /assinar → pagar → /completar
// ============================================================

// O voucher de R$ 297 (mensal297) só pode ser negociado pelo REPRESENTANTE,
// numa venda direta dele (sem Afiliado) — é a margem que ele tem pra fechar
// com cliente de rede/múltiplas unidades. Pra venda com Afiliado o piso
// autorizado é R$ 347 (mensal347): o desconto sai da comissão do Afiliado
// (100 → 50), e a R$ 297 ele ficaria sem nada. `vendedorPrincipalId` marca quem é
// Afiliado (vinculado a um Representante principal).
async function vendedorEhAfiliado(vendedorId) {
  if (!vendedorId) return false;
  try {
    const doc = await VENDEDORES_COL().doc(String(vendedorId)).get();
    return !!(doc.exists && doc.data().vendedorPrincipalId);
  } catch (e) { return false; }
}

// Liga o Representante da Equipe (papel "vendedor" em USUARIOS_COL, o painel
// de campo dentro de Minha Empresa) a um registro no sistema de
// Representante/Afiliado (VENDEDORES_COL) — cria na primeira vez que ele
// acessa, reaproveitando tudo que já existe lá: comissão, link de recrutar
// Afiliado e a regra do voucher de R$297 (só pra Representante direto, nunca
// Afiliado). Nunca mexe no login dele — ele continua entrando por
// minha-empresa/login, não por /vendedor; o registro criado aqui é só pra
// comissão/recrutamento, com uma senha aleatória que ninguém usa.
app.get('/minha-vendedor-vinculado', exigirLoginEmpresa, exigirGestorOuVendedor, async (req, res) => {
  try {
    let vendedorId = req.usuario ? req.usuario.vendedorVinculadoId : (req.empresaLogin.vendedorVinculadoId || null);
    if (vendedorId) {
      const doc = await VENDEDORES_COL().doc(vendedorId).get();
      if (!doc.exists) vendedorId = null;
    }
    if (!vendedorId) {
      const nome = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Representante';
      const email = (req.usuario && req.usuario.email) || req.empresaLogin.email || null;
      const senhaHash = await bcrypt.hash(crypto.randomUUID(), 10);
      const ref = await VENDEDORES_COL().add({
        nome, email, senhaHash, ativo: true, senhaProvisoria: true,
        tipoComissao: 'percentual', comissaoPct: COMISSAO_PCT,
        vendedorPrincipalId: null,
        vinculadoEquipe: true, equipeUsuarioId: (req.usuario && req.usuario.id) || null, equipeEmpresaId: req.empresaLogin.id,
        banco: { banco: null, agencia: null, conta: null, tipo: null, pix: null, titular: null },
        criadoEm: new Date().toISOString()
      });
      vendedorId = ref.id;
      if (req.usuario) await USUARIOS_COL().doc(req.usuario.id).update({ vendedorVinculadoId: vendedorId });
      else await EMPRESAS_COL().doc(req.empresaLogin.id).update({ vendedorVinculadoId: vendedorId });
    }
    const ehAfiliado = await vendedorEhAfiliado(vendedorId);
    res.json({ ok: true, vendedorId, ehAfiliado });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lista pública de planos (para a página /assinar).
app.get('/planos', async (req, res) => {
  // Plano oculto (exclusivo, ?plano=mensal297) OU link de vendedor que já
  // escolheu o plano pro cliente (?plano=X&vendedor=Y) — nesses dois casos
  // mostra só ESSE plano, sozinho, sem misturar com os outros: o cliente não
  // escolhe, só confirma e paga. Link de marketing sem vendedor (ex.: bio do
  // Instagram) continua mostrando a vitrine completa — comparar ajuda a converter.
  const planoPedido = String(req.query.plano || '').toLowerCase();
  const vendedorPedido = String(req.query.vendedor || '').trim();
  // ?unico=1: força mostrar só esse plano mesmo sem vendedor — usado no link de
  // primeiro contato (preço cheio) que o dono manda direto, sem comissão de vendedor.
  const forcarUnico = req.query.unico === '1';
  const soEsse = planoPedido && PLANOS[planoPedido] && (PLANOS[planoPedido].oculto || vendedorPedido || forcarUnico);
  if (planoPedido === 'mensal297' && vendedorPedido && await vendedorEhAfiliado(vendedorPedido)) {
    return res.status(400).json({ ok: false, erro: 'Esse valor promocional (R$ 297,00) só pode ser negociado pelo Representante, numa venda direta sem Afiliado. Pra venda com Afiliado, o piso autorizado é R$ 347,00.' });
  }
  const entradas = soEsse
    ? [[planoPedido, PLANOS[planoPedido]]]
    : Object.entries(PLANOS).filter(([, p]) => !p.oculto);
  // Desconto exibido quando o plano é um voucher promocional sobre o Mensal
  // cheio (ex.: mensal347/mensal297) — calculado contra o valor atual do
  // Mensal pra não precisar atualizar a copy se o preço cheio mudar.
  const planos = entradas.map(([id, p]) => {
    const descontoCentavos = (p.oculto && id !== 'mensal' && PLANOS.mensal)
      ? Math.max(0, PLANOS.mensal.valorCentavos - p.valorCentavos)
      : 0;
    return {
      id, nome: p.nome, tipo: p.tipo, meses: p.meses, valorCentavos: p.valorCentavos, descricao: p.descricao,
      promocional: !!p.oculto, descontoCentavos
    };
  });
  res.json({ ok: true, planos });
});

app.get('/assinar', (req, res) => res.sendFile(path.join(__dirname, 'assinar.html')));
app.get('/completar', (req, res) => res.sendFile(path.join(__dirname, 'completar.html')));

// Cadastro público de autoatendimento: o cliente cria a conta (BLOQUEADA) e, na
// sequência, escolhe o plano e paga (o pagamento libera o acesso). Link aberto.
app.get('/cadastro', (req, res) => res.sendFile(path.join(__dirname, 'cadastro.html')));
app.post('/cadastro', async (req, res) => {
  try {
    const b = req.body || {};
    const nomeEmpresa = String(b.nomeFantasia || b.nome || '').trim();
    const emailLogin = String(b.email || '').trim().toLowerCase();
    const senha = String(b.senha || '');
    const telefone = String(b.telefone || '').trim();
    const nomeSocio = String(b.nomeSocio || '').trim();
    const vendedor = String(b.vendedor || '').trim().slice(0, 60);
    if (!nomeEmpresa || !emailLogin || senha.length < 6) {
      return res.status(400).json({ ok: false, erro: 'Preencha o nome da empresa, um e-mail e uma senha de ao menos 6 caracteres.' });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailLogin)) {
      return res.status(400).json({ ok: false, erro: 'E-mail inválido.' });
    }
    const [empExiste, usrExiste] = await Promise.all([
      EMPRESAS_COL().where('email', '==', emailLogin).limit(1).get(),
      USUARIOS_COL().where('email', '==', emailLogin).limit(1).get()
    ]);
    if (!empExiste.empty || !usrExiste.empty) {
      return res.status(409).json({ ok: false, erro: 'Já existe uma conta com esse e-mail. Faça login.' });
    }
    // Conta BLOQUEADA (status 'pendente', sem acessoAte) — o pagamento libera.
    const ref = await EMPRESAS_COL().add({
      nome: nomeEmpresa,
      email: emailLogin,
      cadastro: { nomeFantasia: nomeEmpresa, emailEmpresa: emailLogin, telefoneEmpresa: telefone || null, nomeSocio: nomeSocio || null },
      configuracao: { ...EMPRESA_PADRAO, nome: nomeEmpresa },
      ...(vendedor ? { vendedorComissao: vendedor } : {}),
      assinatura: { status: 'pendente', acessoAte: null, atualizadoEm: new Date().toISOString() },
      criadoEm: new Date().toISOString()
    });
    const senhaHash = await bcrypt.hash(senha, 10);
    const uref = await USUARIOS_COL().add({
      empresaId: ref.id, nome: nomeSocio || nomeEmpresa, email: emailLogin, senhaHash,
      papel: 'gestor', senhaProvisoria: false, ativo: true, criadoEm: new Date().toISOString()
    });
    const token = jwt.sign({ usuarioId: uref.id, empresaLoginId: ref.id, papel: 'gestor' }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ ok: true, token, empresa: { id: ref.id, nome: nomeEmpresa, email: emailLogin, papel: 'gestor', senhaProvisoria: false } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Checkout público (sem login) — cria uma `ref` própria ANTES de chamar o
// Asaas (guardada em SIGNUPS_PENDENTES_COL com plano/vendedor) e manda essa
// ref no externalReference — assim nem o webhook nem o /completar precisam
// decodificar nada da resposta do Asaas, só consultam essa ref.
app.post('/assinar/checkout', async (req, res) => {
  try {
    if (!asaas) return res.status(503).json({ ok: false, erro: 'Pagamento ainda não configurado.' });
    const planoId = String((req.body && req.body.plano) || '').toLowerCase();
    const plano = PLANOS[planoId];
    if (!plano) return res.status(400).json({ ok: false, erro: 'Plano inválido' });
    let vendedor = String((req.body && req.body.vendedor) || '').trim().slice(0, 60);
    // Veio do cadastro já feito (/cliente/cadastro → botão do cartão): amarra o
    // pagamento a essa empresa, pra não criar uma segunda conta.
    const empresaId = String((req.body && req.body.empresaId) || '').trim().slice(0, 60);
    if (empresaId) {
      const esnap = /^[\w-]+$/.test(empresaId) ? await EMPRESAS_COL().doc(empresaId).get() : null;
      if (!esnap || !esnap.exists) return res.status(404).json({ ok: false, erro: 'Cadastro não encontrado. Peça um novo link ao seu vendedor.' });
      const emp = esnap.data();
      const st = billingStatus(emp);
      if (emp.assinatura && emp.assinatura.asaasSubscriptionId && st.status === 'ativa') {
        return res.status(409).json({ ok: false, erro: 'Esta empresa já tem uma assinatura ativa no cartão. É só fazer login.' });
      }
      if (emp.vendedorComissao) vendedor = String(emp.vendedorComissao).slice(0, 60);
    }
    if (planoId === 'mensal297' && vendedor && await vendedorEhAfiliado(vendedor)) {
      return res.status(400).json({ ok: false, erro: 'Esse valor promocional (R$ 297,00) só pode ser negociado pelo Representante, numa venda direta sem Afiliado. Pra venda com Afiliado, o piso autorizado é R$ 347,00.' });
    }
    const base = urlBase(req);
    // Boleto só entra quando o VENDEDOR manda o link com ?boleto=1 (não no automático).
    const comBoleto = !!(req.body && req.body.boleto);
    const metodos = plano.tipo === 'assinatura' ? ['card'] : ((comBoleto && plano.metodosVendedor) ? plano.metodosVendedor : plano.metodos);

    const ref = crypto.randomUUID();
    await SIGNUPS_PENDENTES_COL().doc(ref).set({
      plano: planoId, vendedor: vendedor || null, empresaId: empresaId || null, criadoEm: new Date().toISOString()
    });

    // Cancelou: volta pro MESMO link (plano + empresa), senão a nova tentativa
    // perderia o vínculo e criaria outra conta.
    const voltar = new URLSearchParams({ cancelado: '1', ...(empresaId ? { plano: planoId, unico: '1', empresa: empresaId, ...(vendedor ? { vendedor } : {}) } : {}) });
    const checkout = await criarCheckoutAsaas({
      plano, planoId,
      externalReference: ref,
      successUrl: `${base}/completar?ref=${ref}`,
      cancelUrl: `${base}/assinar?${voltar}`,
      metodos
    });
    await SIGNUPS_PENDENTES_COL().doc(ref).update({ checkoutId: checkout.id || null });
    res.json({ ok: true, url: checkout.link });
  } catch (err) {
    const msg = (err.response && err.response.data && JSON.stringify(err.response.data)) || err.message;
    console.error('Erro no checkout público:', msg);
    res.status(500).json({ ok: false, erro: msg });
  }
});

// Gera o Pix da adesão (instalação/configuração, R$ 500 à vista) — pagamento
// AVULSO e separado da assinatura mensal, pra mostrar QR Code + copia-e-cola
// direto na página /assinar (sem redirecionar pro checkout hospedado).
app.post('/assinar/adesao', async (req, res) => {
  let etapa = 'DADOS';
  try {
    if (!asaas) return res.status(503).json({ ok: false, erro: 'Pagamento ainda não configurado.' });
    const b = req.body || {};
    const nome = String(b.nome || '').trim().slice(0, 150);
    const email = String(b.email || '').trim().slice(0, 150);
    const cpfCnpj = String(b.cpfCnpj || '').replace(/\D/g, '');
    const telefone = String(b.telefone || '').trim().slice(0, 30);
    const vendedor = String(b.vendedor || '').trim().slice(0, 60);
    const planoId = String(b.plano || '').toLowerCase();
    // Cadastro pelo link do Representante (/cliente/cadastro): a empresa já
    // foi criada PENDENTE (dados + contrato aceitos) antes de chegar aqui —
    // esse Pix é o que libera o acesso dela, sem precisar o dono validar
    // manualmente (ver marcarAdesaoPaga).
    const empresaId = String(b.empresaId || '').trim().slice(0, 60);
    if (!nome) return res.status(400).json({ ok: false, erro: 'Informe seu nome.' });
    if (!cpfCnpjValido(cpfCnpj)) return res.status(400).json({ ok: false, erro: 'CPF ou CNPJ inválido. Confira os números e tente de novo.' });

    // "Tentar de novo" da mesma empresa reaproveita a cobrança que ainda está
    // em aberto, em vez de criar outra de R$ 500.
    let ref = null, paymentId = null;
    if (empresaId) {
      const anteriores = await ADESOES_PENDENTES_COL().where('empresaId', '==', empresaId).get();
      const aberta = anteriores.docs.find(d => !d.data().pago && d.data().paymentId && d.data().cpfCnpj === cpfCnpj);
      if (aberta) {
        etapa = 'CONSULTA';
        try {
          const { data } = await asaas.get(`/payments/${aberta.data().paymentId}`);
          if (data.status === 'PENDING' && !data.deleted) { ref = aberta.id; paymentId = aberta.data().paymentId; }
        } catch (e) { if (!e.response || e.response.status !== 404) throw e; }
      }
    }
    if (!paymentId) {
      etapa = 'CLIENTE';
      const customerId = await garantirAsaasCustomerPix({ nome, email, cpfCnpj, telefone });
      ref = 'adesao_' + crypto.randomUUID();
      etapa = 'COBRANCA';
      paymentId = await criarPixAvulso({
        customerId, valorCentavos: ADESAO_CENTAVOS,
        descricao: 'RecomendaLeads — Adesão (instalação e configuração)',
        externalReference: ref
      });
      // Grava ANTES de buscar o QR: se o QR falhar, a cobrança não fica órfã.
      await ADESOES_PENDENTES_COL().doc(ref).set({
        nome, email, cpfCnpj, telefone, vendedor: vendedor || null, plano: planoId || null,
        empresaId: empresaId || null,
        paymentId, pago: false, criadoEm: new Date().toISOString()
      });
    }
    etapa = 'QRCODE';
    const pix = await buscarQrPix(paymentId);
    res.json({ ok: true, ref, qrCodeBase64: pix.qrCodeBase64, copiaECola: pix.copiaECola, expiracao: pix.expiracao });
  } catch (err) {
    const dadosErro = err.response && err.response.data;
    console.error(`Erro ao gerar Pix da adesão (etapa ${etapa}):`, (dadosErro && JSON.stringify(dadosErro)) || err.message);
    // Erro nos DADOS do cliente: mostra o motivo da Asaas. Nas outras etapas o
    // problema é nosso (conta/chave Pix), então só o código pro suporte achar no log.
    const motivo = etapa === 'CLIENTE' && err.response && err.response.status === 400
      && dadosErro && Array.isArray(dadosErro.errors) && dadosErro.errors[0] && dadosErro.errors[0].description;
    res.status(500).json({ ok: false, erro: motivo || `Não foi possível gerar o Pix agora (código ${etapa}). Tente de novo em instantes.` });
  }
});

// Consulta se o Pix da adesão já caiu — o webhook marca `pago` assim que o
// Asaas confirma, mas esse endpoint também confere direto na Asaas (fallback
// pra não deixar o cliente esperando se o webhook atrasar).
app.get('/assinar/adesao/status', async (req, res) => {
  try {
    const ref = String(req.query.ref || '');
    if (!ref) return res.status(400).json({ ok: false, erro: 'ref ausente' });
    const doc = await ADESOES_PENDENTES_COL().doc(ref).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Não encontrado' });
    const d = doc.data();
    if (d.pago) return res.json({ ok: true, pago: true });
    if (asaas && d.paymentId) {
      try {
        const { data } = await asaas.get(`/payments/${d.paymentId}`);
        if (data.status === 'RECEIVED' || data.status === 'CONFIRMED') {
          await marcarAdesaoPaga(ref, d);
          return res.json({ ok: true, pago: true });
        }
      } catch (e) { /* ignora — webhook ainda pode confirmar */ }
    }
    res.json({ ok: true, pago: false });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria a conta (empresa) a partir de um pagamento de signup confirmado
// (idempotente — nunca cria 2 empresas pra mesma `ref`, não importa quantas
// vezes seja chamada: webhook, /completar/status (poll) e /completar podem
// chamar essa função pra mesma ref, de propósito — resiliência contra o
// webhook atrasar ou falhar).
//
// Se a pessoa JÁ se cadastrou antes de pagar (link do cartão em
// /cliente/cadastro, que manda ?empresa=ID), a assinatura entra NAQUELA empresa
// — criar outra deixava o cliente com duas contas.
async function garantirContaSignup({ ref, email, asaasCustomerId, asaasSubscriptionId }) {
  // Refs pagas antes de existir `empresaCriadaId` no signup.
  const existe = await EMPRESAS_COL().where('assinatura.asaasSignupRef', '==', ref).limit(1).get();
  if (!existe.empty) { const d = existe.docs[0]; return { id: d.id, ...d.data() }; }

  const pendRef = SIGNUPS_PENDENTES_COL().doc(ref);
  // Transação: o webhook e a tela /completar chegam quase juntos, e sem isso
  // os dois não achavam a empresa e criavam uma cada.
  const empresaId = await db.runTransaction(async (tx) => {
    const pend = await tx.get(pendRef);
    if (!pend.exists) return null;
    const p = pend.data();
    if (p.empresaCriadaId) return p.empresaCriadaId;
    const plano = PLANOS[p.plano];
    if (!plano) return null;
    const assinatura = {
      asaasSignupRef: ref,
      asaasCustomerId: asaasCustomerId || null,
      asaasSubscriptionId: asaasSubscriptionId || null,
      ciclo: p.plano,
      status: 'ativa',
      acessoAte: dataMaisMeses(plano.tipo === 'assinatura' ? 1 : plano.meses),
      atualizadoEm: new Date().toISOString()
    };
    if (p.empresaId) {
      const eref = EMPRESAS_COL().doc(p.empresaId);
      const esnap = await tx.get(eref);
      if (esnap.exists) {
        const atual = esnap.data();
        const ateAtual = atual.assinatura && atual.assinatura.acessoAte;
        if (ateAtual && ateAtual > assinatura.acessoAte) assinatura.acessoAte = ateAtual; // não encurta trial/cortesia
        tx.set(eref, { assinatura, ...(p.vendedor && !atual.vendedorComissao ? { vendedorComissao: p.vendedor } : {}) }, { merge: true });
        tx.update(pendRef, { empresaCriadaId: p.empresaId });
        return p.empresaId;
      }
    }
    const nova = EMPRESAS_COL().doc();
    tx.set(nova, {
      nome: 'Nova empresa',
      email: (email || '').toLowerCase(),
      cadastroIncompleto: true,
      ...(p.vendedor ? { vendedorComissao: p.vendedor } : {}),
      assinatura,
      criadoEm: new Date().toISOString()
    });
    tx.update(pendRef, { empresaCriadaId: nova.id });
    return nova.id;
  });
  if (!empresaId) return null;
  const snap = await EMPRESAS_COL().doc(empresaId).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

// Busca o pagamento do Asaas pela nossa `ref` — usado pelas duas rotas
// abaixo pra confirmar que já foi pago de verdade, sem depender só do
// webhook já ter chegado. Prioriza `checkoutSession` (o id do checkout
// devolvido pelo Asaas ao criar): diferente do `externalReference`, que a
// Asaas nem sempre copia do checkout pro pagamento gerado, o checkoutSession
// é garantido pela própria Asaas pra esse fim. externalReference fica como
// fallback pra refs antigas (criadas antes desse fix) que não têm checkoutId salvo.
async function buscarPagamentoAsaasPorRef(ref) {
  const pend = await SIGNUPS_PENDENTES_COL().doc(ref).get();
  const checkoutId = pend.exists ? pend.data().checkoutId : null;
  if (checkoutId) {
    // Cobrança única (DETACHED): o Payment em si carrega o checkoutSession.
    const { data } = await asaas.get('/payments', { params: { checkoutSession: checkoutId, limit: 1 } });
    const pagamento = (data && data.data && data.data[0]) || null;
    if (pagamento) return pagamento;
    // Assinatura recorrente (RECURRENT): quem carrega o checkoutSession é a
    // Subscription, não o Payment — busca a subscription primeiro e depois
    // o pagamento (a 1ª cobrança) vinculado a ela.
    const { data: subs } = await asaas.get('/subscriptions', { params: { checkoutSession: checkoutId, limit: 1 } });
    const sub = (subs && subs.data && subs.data[0]) || null;
    if (sub) {
      const { data: pagos } = await asaas.get('/payments', { params: { subscription: sub.id, limit: 1 } });
      const pagamentoSub = (pagos && pagos.data && pagos.data[0]) || null;
      if (pagamentoSub) return pagamentoSub;
    }
  }
  const { data } = await asaas.get('/payments', { params: { externalReference: ref, limit: 1 } });
  return (data && data.data && data.data[0]) || null;
}

// Status pós-pagamento: confirma o pagamento e garante a conta criada.
app.get('/completar/status', async (req, res) => {
  try {
    if (!asaas) return res.status(503).json({ ok: false, erro: 'Pagamento não configurado.' });
    const ref = String(req.query.ref || '');
    if (!ref) return res.status(400).json({ ok: false, erro: 'Referência ausente' });
    const pagamento = await buscarPagamentoAsaasPorRef(ref);
    if (!pagamento || !['CONFIRMED', 'RECEIVED'].includes(pagamento.status)) return res.json({ ok: true, pronto: false });
    let email = '';
    try { const cli = await asaas.get(`/customers/${pagamento.customer}`); email = cli.data.email || ''; } catch (e) {}
    const empresa = await garantirContaSignup({ ref, email, asaasCustomerId: pagamento.customer, asaasSubscriptionId: pagamento.subscription });
    if (!empresa) return res.status(400).json({ ok: false, erro: 'Referência inválida' });
    res.json({ ok: true, pronto: true, email: empresa.email || '', jaCompleto: !empresa.cadastroIncompleto, aguardandoAdesao: !!empresa.pendenteAprovacao });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Finaliza o cadastro: salva dados, cria o usuário gestor, registra o aceite
// do contrato e devolve um token (auto-login).
app.post('/completar', async (req, res) => {
  try {
    if (!asaas) return res.status(503).json({ ok: false, erro: 'Pagamento não configurado.' });
    const { ref, dados, senha, aceiteContrato } = req.body || {};
    if (!senha || String(senha).length < 6) return res.status(400).json({ ok: false, erro: 'A senha precisa ter ao menos 6 caracteres.' });
    if (!aceiteContrato) return res.status(400).json({ ok: false, erro: 'É necessário aceitar o contrato.' });
    const pagamento = await buscarPagamentoAsaasPorRef(String(ref || ''));
    if (!pagamento || !['CONFIRMED', 'RECEIVED'].includes(pagamento.status)) return res.status(400).json({ ok: false, erro: 'Pagamento não confirmado.' });
    let email = '';
    try { const cli = await asaas.get(`/customers/${pagamento.customer}`); email = cli.data.email || ''; } catch (e) {}
    const empresa = await garantirContaSignup({ ref, email, asaasCustomerId: pagamento.customer, asaasSubscriptionId: pagamento.subscription });
    if (!empresa) return res.status(400).json({ ok: false, erro: 'Referência inválida' });

    // Empresa que já tinha cadastro só recebeu a assinatura: nunca sobrescreve os
    // dados dela nem cria outro gestor por aqui.
    if (!empresa.cadastroIncompleto) return res.status(409).json({ ok: false, erro: 'Este cadastro já foi concluído. Faça login.' });

    const emailNorm = (empresa.email || '').toLowerCase();
    const jaExiste = await USUARIOS_COL().where('email', '==', emailNorm).limit(1).get();
    if (!jaExiste.empty) return res.status(409).json({ ok: false, erro: 'Esse e-mail já tem conta. Faça login.' });

    const cad = dados || {};
    const nome = (cad.nomeFantasia || cad.razaoSocial || cad.nome || empresa.nome || 'Empresa').trim();
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
    await EMPRESAS_COL().doc(empresa.id).set({
      nome,
      cadastro: cad,
      cadastroIncompleto: false,
      contratoAceite: { versao: CONTRATO_VERSAO, em: new Date().toISOString(), ip, porEmail: emailNorm }
    }, { merge: true });

    const senhaHash = await bcrypt.hash(String(senha), 10);
    const uref = await USUARIOS_COL().add({
      empresaId: empresa.id,
      nome: (cad.nomeSocio || nome),
      email: emailNorm,
      senhaHash,
      papel: 'gestor',
      senhaProvisoria: false,
      ativo: true,
      criadoEm: new Date().toISOString()
    });

    const token = jwt.sign({ usuarioId: uref.id, empresaLoginId: empresa.id, papel: 'gestor' }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ ok: true, token, empresa: { id: empresa.id, nome, email: emailNorm, papel: 'gestor', senhaProvisoria: false } });

    // E-mail de boas-vindas (auto-cadastro pago; senha definida pelo cliente)
    enviarBoasVindasCliente({ nomeEmpresa: nome, emailLogin: emailNorm, senha: null, req })
      .catch(e => console.error('[EMAIL] boas-vindas (completar) falhou:', e.message));
  } catch (err) {
    console.error('Erro ao completar cadastro:', err.message);
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// EQUIPE — usuários da empresa (apenas gestor)
// ============================================================

// Conta gestores ativos da empresa sem exigir índice composto no Firestore.
async function contarGestoresAtivos(empresaId) {
  const snap = await USUARIOS_COL().where('empresaId', '==', empresaId).get();
  return snap.docs.filter(d => d.data().papel === 'gestor' && d.data().ativo !== false).length;
}
// Garante que só UM usuário da empresa seja o atendente oficial (desmarca os outros).
async function desmarcarOutrosOficiais(empresaId, exceptoId) {
  const snap = await USUARIOS_COL().where('empresaId', '==', empresaId).get();
  const batch = db.batch(); let n = 0;
  snap.docs.forEach(d => { if (d.id !== exceptoId && d.data().atendenteOficial) { batch.update(d.ref, { atendenteOficial: false }); n++; } });
  if (n) await batch.commit();
}

app.get('/minha-equipe', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const snap = await USUARIOS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const agora = Date.now();
    const ofertasCfg = (req.empresaLogin.configuracao && req.empresaLogin.configuracao.ofertas) || {};
    const meuOfertaId = req.usuario && req.usuario.ofertaId;
    let usuarios = snap.docs.map(d => {
      const u = d.data();
      const statusAtendimento = u.statusAtendimento || 'online';
      const online = !!u.telefone && statusAtendimento === 'online' && !!u.ultimaAtividadeEm
        && (agora - new Date(u.ultimaAtividadeEm).getTime()) <= 90 * 1000;
      return {
        id: d.id,
        nome: u.nome,
        email: u.email,
        papel: u.papel,
        telefone: u.telefone || '',
        ativo: u.ativo !== false,
        atendenteOficial: !!u.atendenteOficial,
        statusAtendimento,
        online, // pro revezamento: 🟢 = participa agora do carrossel de atendimento
        souEu: !!(req.usuario && req.usuario.id === d.id),
        // Rede de lojas: ausente/null = usuário matriz (vê tudo).
        ofertaId: u.ofertaId || null,
        ofertaNome: u.ofertaId ? ((ofertasCfg[u.ofertaId] && ofertasCfg[u.ofertaId].nomeOferta) || u.ofertaId) : null
      };
    }).sort((a, b) => (a.nome || '').localeCompare(b.nome || ''));
    // Gestor de loja só enxerga a própria equipe, nunca a rede toda.
    if (meuOfertaId) usuarios = usuarios.filter(u => u.ofertaId === meuOfertaId);
    res.json({ ok: true, usuarios });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lista enxuta (id + nome) da equipe — pra popular seletor de "transferir
// atendimento"/"quem é o dono deste card". Ao contrário de GET /minha-equipe,
// QUALQUER usuário logado pode chamar (não só gestor), pois todo atendente
// pode transferir e precisa ver os nomes dos colegas pra quem transferir.
app.get('/minha-equipe/lista', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await USUARIOS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const meuOfertaId = req.usuario && req.usuario.ofertaId;
    let usuarios = snap.docs
      .map(d => ({ id: d.id, nome: d.data().nome, ativo: d.data().ativo !== false, ofertaId: d.data().ofertaId || null }))
      .filter(u => u.ativo);
    if (meuOfertaId) usuarios = usuarios.filter(u => u.ofertaId === meuOfertaId);
    usuarios.sort((a, b) => (a.nome || '').localeCompare(b.nome || ''));
    res.json({ ok: true, usuarios: usuarios.map(u => ({ id: u.id, nome: u.nome })) });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Heartbeat de presença (o painel manda a cada 30s enquanto a aba fica aberta) —
// usado pelo revezamento de atendimento pra saber quem está online agora.
app.post('/minha-equipe/heartbeat', exigirLoginEmpresa, async (req, res) => {
  try {
    if (req.usuario && req.usuario.id) {
      await USUARIOS_COL().doc(req.usuario.id).set({ ultimaAtividadeEm: new Date().toISOString() }, { merge: true });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Online / Pausa / Offline — o próprio atendente escolhe (em Conversas). Pausa e
// Offline ficam fora do revezamento mesmo com a aba aberta.
app.post('/minha-equipe/status', exigirLoginEmpresa, async (req, res) => {
  try {
    const status = ['online', 'pausa', 'offline'].includes(req.body && req.body.status) ? req.body.status : 'offline';
    if (req.usuario && req.usuario.id) {
      await USUARIOS_COL().doc(req.usuario.id).set({ statusAtendimento: status, ultimaAtividadeEm: new Date().toISOString() }, { merge: true });
    }
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Estado do próprio usuário logado — pra restaurar o seletor Online/Pausa/Offline
// ao abrir a página (sem precisar ser gestor).
app.get('/minha-equipe/meu-status', exigirLoginEmpresa, async (req, res) => {
  try {
    let status = 'online';
    if (req.usuario && req.usuario.id) {
      const snap = await USUARIOS_COL().doc(req.usuario.id).get();
      if (snap.exists) status = snap.data().statusAtendimento || 'online';
    }
    // `id` vai junto pro painel saber "quem sou eu" e filtrar o alarme de
    // atendimento só pras conversas atribuídas a mim no rodízio.
    res.json({ ok: true, status, id: (req.usuario && req.usuario.id) || null });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-equipe', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const { nome, email, senha, papel, telefone, atendenteOficial, ofertaId } = req.body;
    if (!nome || !email || !senha) {
      return res.status(400).json({ ok: false, erro: 'Informe nome, email e senha' });
    }
    if (String(senha).length < 6) {
      return res.status(400).json({ ok: false, erro: 'A senha precisa ter ao menos 6 caracteres' });
    }
    // "vendedor" (Representante de campo) só existe na conta matriz/demo — em
    // qualquer outra empresa, cai pra atendente mesmo se vier no corpo.
    const ehMatrizCriacao = req.empresaLogin.id === EMPRESA_ID_PDN || !!req.empresaLogin.demoVendedores;
    const papelFinal = papel === 'gestor' ? 'gestor' : (papel === 'vendedor' && ehMatrizCriacao ? 'vendedor' : 'atendente');
    const emailNorm = String(email).trim().toLowerCase();
    const existe = await USUARIOS_COL().where('email', '==', emailNorm).limit(1).get();
    if (!existe.empty) {
      return res.status(409).json({ ok: false, erro: 'Já existe um usuário com esse email' });
    }
    // Rede de lojas: quem cria já preso a uma loja só pode criar dentro da
    // própria (nunca confia no corpo); a matriz pode escolher qualquer loja
    // válida (ou nenhuma, pra criar um usuário de nível matriz).
    const meuOfertaId = req.usuario && req.usuario.ofertaId;
    let ofertaIdFinal = null;
    if (meuOfertaId) {
      if (ofertaId !== undefined && ofertaId && ofertaId !== meuOfertaId) {
        return res.status(403).json({ ok: false, erro: 'Você só pode criar usuários da sua própria loja.' });
      }
      ofertaIdFinal = meuOfertaId;
    } else if (ofertaId) {
      const ofertasCfg = (req.empresaLogin.configuracao && req.empresaLogin.configuracao.ofertas) || {};
      if (!ofertasCfg[ofertaId]) return res.status(400).json({ ok: false, erro: 'Loja não encontrada.' });
      ofertaIdFinal = ofertaId;
    }
    const tel = String(telefone || '').replace(/\D/g, '');
    const senhaHash = await bcrypt.hash(String(senha), 10);
    const ref = await USUARIOS_COL().add({
      empresaId: req.empresaLogin.id,
      nome: String(nome).trim(),
      email: emailNorm,
      senhaHash,
      papel: papelFinal,
      telefone: tel,
      atendenteOficial: !!atendenteOficial,
      ofertaId: ofertaIdFinal,
      senhaProvisoria: true,
      ativo: true,
      criadoEm: new Date().toISOString()
    });
    if (atendenteOficial) await desmarcarOutrosOficiais(req.empresaLogin.id, ref.id);
    res.json({ ok: true, id: ref.id });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.patch('/minha-equipe/:id', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const ref = USUARIOS_COL().doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Usuário não encontrado' });
    }
    const alvo = doc.data();
    const meuOfertaId = req.usuario && req.usuario.ofertaId;
    // Rede de lojas: gestor de loja só mexe em usuários da própria loja — trata
    // como "não encontrado" pros de fora, mesma resposta do mismatch de empresa.
    if (meuOfertaId && alvo.ofertaId !== meuOfertaId) {
      return res.status(404).json({ ok: false, erro: 'Usuário não encontrado' });
    }
    const { nome, papel, novaSenha, telefone, atendenteOficial, ofertaId, email } = req.body;
    const update = {};
    if (nome) update.nome = String(nome).trim();
    if (email) {
      const emailNorm = String(email).trim().toLowerCase();
      if (emailNorm !== alvo.email) {
        const existeEmail = await USUARIOS_COL().where('email', '==', emailNorm).limit(1).get();
        if (!existeEmail.empty) return res.status(409).json({ ok: false, erro: 'Já existe um usuário com esse email' });
        update.email = emailNorm;
      }
    }
    if (telefone !== undefined) update.telefone = String(telefone || '').replace(/\D/g, '');
    if (atendenteOficial !== undefined) update.atendenteOficial = !!atendenteOficial;
    if (ofertaId !== undefined) {
      if (meuOfertaId) {
        if (ofertaId && ofertaId !== meuOfertaId) {
          return res.status(403).json({ ok: false, erro: 'Você só pode gerenciar usuários da sua própria loja.' });
        }
        update.ofertaId = meuOfertaId;
      } else if (!ofertaId) {
        update.ofertaId = null;
      } else {
        const ofertasCfg = (req.empresaLogin.configuracao && req.empresaLogin.configuracao.ofertas) || {};
        if (!ofertasCfg[ofertaId]) return res.status(400).json({ ok: false, erro: 'Loja não encontrada.' });
        update.ofertaId = ofertaId;
      }
    }
    // "vendedor" (Representante de campo) só existe na conta matriz/demo.
    const ehMatrizEdicao = req.empresaLogin.id === EMPRESA_ID_PDN || !!req.empresaLogin.demoVendedores;
    if (papel === 'gestor' || papel === 'atendente' || (papel === 'vendedor' && ehMatrizEdicao)) {
      // Não permitir rebaixar o último gestor da empresa.
      if (alvo.papel === 'gestor' && papel !== 'gestor' && (await contarGestoresAtivos(req.empresaLogin.id)) <= 1) {
        return res.status(409).json({ ok: false, erro: 'A empresa precisa de ao menos um gestor.' });
      }
      update.papel = papel;
    }
    if (novaSenha) {
      if (String(novaSenha).length < 6) {
        return res.status(400).json({ ok: false, erro: 'A senha precisa ter ao menos 6 caracteres' });
      }
      update.senhaHash = await bcrypt.hash(String(novaSenha), 10);
      update.senhaProvisoria = true;
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ ok: false, erro: 'Nada para atualizar' });
    }
    await ref.set(update, { merge: true });
    // Só um oficial por empresa: se marcou este, desmarca os outros.
    if (update.atendenteOficial) await desmarcarOutrosOficiais(req.empresaLogin.id, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Dispara uma mensagem de TESTE pro número do atendente, pra confirmar que chega.
app.post('/minha-atendente/testar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const numero = String((req.body && req.body.numero) || '').replace(/\D/g, '');
    if (numero.length < 10) return res.status(400).json({ ok: false, erro: 'Número inválido — use DDD + número.' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    const enviado = await tenantContext.run(contexto, async () => {
      return await enviarSemLog(numero, `🔔 *Teste do RecomendaLeads*\n\nSe você recebeu esta mensagem, o *aviso de atendimento está funcionando!* ✅\n\nÉ assim que você vai ser avisado quando um cliente pedir pra falar com um atendente.`);
    });
    if (enviado) return res.json({ ok: true });
    res.status(502).json({ ok: false, erro: 'Não consegui enviar. Confira se o WhatsApp da empresa está conectado e se o número está certo.' });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// DIAGNÓSTICO DE ENTREGA — envia pelo caminho REAL (Z-API send-text) e devolve a
// resposta CRUA da Z-API, a instância usada, se o número tem WhatsApp e o formato
// canônico. Serve pra ver a VERDADE na tela quando "sai do sistema mas não chega".
app.post('/minha-entrega/testar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const numero = String((req.body && req.body.numero) || '').replace(/\D/g, '');
    if (numero.length < 10) return res.status(400).json({ ok: false, erro: 'Número inválido — use DDD + número (com o 55 se quiser).' });
    const empresa = await getEmpresaById(req.empresaLogin.id);

    // Modo API Oficial (Meta): envia pela Cloud API, NÃO pela Z-API. Fora da janela
    // de 24h só template passa — então testa com o template configurado (se houver).
    if (empresa.whatsappTipo === 'oficial') {
      const oficial = oficialDaEmpresa(empresa);
      const out = { canal: 'oficial', numeroOriginal: numero, numeroEnviado: soDigitos(numero), phoneId: oficial && oficial.phoneId };
      if (!oficial) return res.json({ ok: true, resultado: { ...out, aceitou: false, zapiResposta: 'Credenciais oficiais não configuradas (Phone Number ID + Token).' } });
      // Aceita um template específico no body (ex.: testar o template do disparo);
      // senão usa o template do recomendado configurado.
      const tpl = (req.body && req.body.template && String(req.body.template).trim()) || empresa.oficialTemplateRecomendado;
      let payload;
      if (tpl) {
        const info = await getTemplateInfo(oficial, tpl);
        let nVars = info ? info.n : null;
        if (nVars === null || nVars === undefined) nVars = 3;
        // Usa o idioma REAL aprovado na Meta pra esse template — antes mandava
        // sempre 'pt_BR' fixo, então testar um template aprovado noutro idioma
        // (ex.: hello_world, que é en_US) sempre dava "does not exist in
        // pt_BR", mesmo o template existindo (só existia noutro idioma).
        const idioma = (info && info.idioma) || 'pt_BR';
        const exemplo = ['Teste', 'RecomendaLeads', 'Equipe'].slice(0, Math.min(nVars, 3));
        // Cabeçalho com mídia (imagem/vídeo/documento) — a Meta exige a URL em
        // TODO envio, nem que seja teste. Sem isso: "Format mismatch, expected IMAGE...".
        const headerFormat = info && info.headerFormat;
        const headerImageUrl = String((req.body && req.body.headerImageUrl) || '').trim();
        const components = [];
        if (headerFormat && headerFormat !== 'TEXT' && headerFormat !== 'NONE') {
          if (!headerImageUrl) {
            return res.json({ ok: true, resultado: { ...out, template: tpl, aceitou: false, zapiResposta: `Esse template tem cabeçalho de ${headerFormat} — falta enviar a imagem/mídia antes de testar.` } });
          }
          const tipoHeader = headerFormat.toLowerCase();
          components.push({ type: 'header', parameters: [{ type: tipoHeader, [tipoHeader]: { link: headerImageUrl } }] });
        }
        if (exemplo.length) components.push({ type: 'body', parameters: exemplo.map(t => ({ type: 'text', text: t })) });
        payload = { messaging_product: 'whatsapp', to: soDigitos(numero), type: 'template', template: { name: tpl, language: { code: idioma }, components } };
        out.template = tpl;
        out.idioma = idioma;
      } else {
        payload = { messaging_product: 'whatsapp', to: soDigitos(numero), type: 'text', text: { body: `🧪 Teste RecomendaLeads (API Oficial) — ${new Date().toLocaleTimeString('pt-BR')}` } };
      }
      try {
        const r = await axios.post(metaMessagesUrl(oficial), payload, { headers: metaHeaders(oficial) });
        out.httpStatus = r.status; out.aceitou = true; out.zapiResposta = r.data;
        out.messageId = r.data && r.data.messages && r.data.messages[0] && r.data.messages[0].id;
      } catch (e) {
        out.httpStatus = e.response?.status || 0; out.aceitou = false; out.zapiResposta = e.response?.data || e.message;
      }
      return res.json({ ok: true, resultado: out });
    }

    if (empresa.whatsappTipo === 'evolution') {
      const evo = evolutionDaEmpresa(empresa);
      const out = { canal: 'evolution', numeroOriginal: numero, numeroEnviado: numero, instanceId: evo && evo.instance };
      if (!evo) return res.json({ ok: true, resultado: { ...out, aceitou: false, zapiResposta: 'Evolution sem credenciais salvas.' } });
      try {
        const r = await evoEnviarTexto(evo, numero, `🧪 Teste de entrega RecomendaLeads (Evolution) — ${new Date().toLocaleTimeString('pt-BR')}`);
        out.httpStatus = r.status; out.zapiResposta = r.data; out.aceitou = true;
      } catch (e) {
        out.httpStatus = e.response?.status || 0; out.zapiResposta = e.response?.data || e.message; out.aceitou = false;
      }
      return res.json({ ok: true, resultado: out });
    }

    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    const resultado = await tenantContext.run(contexto, async () => {
      const cfg = zapiAtual();
      const out = { instanceId: (cfg && cfg.instanceId) || null, numeroOriginal: numero };
      // 1) O número tem WhatsApp? Qual o formato canônico?
      for (const rota of [`/phone-exists/${numero}`, `/contacts/iswhatsapp/${numero}`]) {
        try {
          const chk = await axios.get(`${zapiBaseUrl(cfg)}${rota}`, { headers: zapiHeaders(cfg), timeout: 8000 });
          out.checagem = chk.data; break;
        } catch (e) { out.checagem = { erroChecagem: e.response?.status || e.message }; }
      }
      const canonico = await resolverNumeroZapi(cfg, numero);
      out.numeroEnviado = canonico;
      out.corrigido = canonico !== numero;
      // 2) Envia DE VERDADE e captura a resposta crua da Z-API.
      try {
        const r = await axios.post(`${zapiBaseUrl(cfg)}/send-text`,
          { phone: canonico, message: `🧪 Teste de entrega RecomendaLeads — ${new Date().toLocaleTimeString('pt-BR')}` },
          { headers: zapiHeaders(cfg) });
        out.httpStatus = r.status; out.zapiResposta = r.data; out.aceitou = true;
      } catch (e) {
        out.httpStatus = e.response?.status || 0; out.zapiResposta = e.response?.data || e.message; out.aceitou = false;
      }
      // Espera o callback "Ao enviar" (DeliveryCallback) chegar, pra mostrar na tela o
      // motivo REAL da (não) entrega. Só funciona se o webhook "Ao enviar" estiver
      // configurado na Z-API apontando pro nosso /webhook. Espera até ~10s.
      const mid = String((out.zapiResposta && (out.zapiResposta.messageId || out.zapiResposta.id)) || '').toUpperCase();
      out.messageId = mid;
      if (mid) {
        for (let i = 0; i < 10; i++) {
          await new Promise(r => setTimeout(r, 1000));
          const cb = _statusCallbacks.get(mid);
          if (cb) { out.deliveryCallback = cb.body; break; }
        }
      }
      return out;
    });
    res.json({ ok: true, resultado });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.delete('/minha-equipe/:id', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    if (req.usuario && req.usuario.id === req.params.id) {
      return res.status(409).json({ ok: false, erro: 'Você não pode remover a si mesmo.' });
    }
    const ref = USUARIOS_COL().doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Usuário não encontrado' });
    }
    const meuOfertaIdDel = req.usuario && req.usuario.ofertaId;
    if (meuOfertaIdDel && doc.data().ofertaId !== meuOfertaIdDel) {
      return res.status(404).json({ ok: false, erro: 'Usuário não encontrado' });
    }
    if (doc.data().papel === 'gestor' && (await contarGestoresAtivos(req.empresaLogin.id)) <= 1) {
      return res.status(409).json({ ok: false, erro: 'A empresa precisa de ao menos um gestor.' });
    }
    await ref.delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.get('/admin/criar-empresa', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin-criar-empresa.html'));
});

// ============================================================
// MIDDLEWARE DE LOGIN
// ============================================================

async function exigirLoginEmpresa(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) {
      return res.status(401).json({ ok: false, erro: 'Não autenticado' });
    }

    const payload = jwt.verify(token, JWT_SECRET);
    const empresaId = payload.empresaLoginId || payload.empresaId;
    const doc = await EMPRESAS_COL().doc(empresaId).get();
    if (!doc.exists) {
      return res.status(401).json({ ok: false, erro: 'Empresa não encontrada' });
    }

    req.empresaLogin = { id: doc.id, ...doc.data() };
    // modoDemo (ver POST /admin/demo-cliente/impersonar): sessão só de
    // visualização pro vendedor mostrar o painel ao prospect. Bloqueia qualquer
    // escrita aqui, num lugar só, pra cobrir todas as rotas /minha-* de uma vez
    // (inclusive as que vierem depois) sem precisar lembrar de marcar cada uma.
    req.empresaLogin.modoDemo = !!payload.modoDemo;
    if (req.empresaLogin.modoDemo && req.method !== 'GET') {
      return res.status(403).json({ ok: false, erro: 'Essa é a conta de demonstração: só dá pra visualizar, nenhuma alteração é salva.' });
    }
    // Papel: tokens antigos (pré-multiusuário) não têm usuarioId nem papel —
    // tratamos como gestor para não deslogar ninguém. Quando há usuarioId, a
    // fonte da verdade é o doc do usuário (refletindo trocas de papel na hora).
    req.papel = payload.papel || 'gestor';
    req.usuario = null;
    if (payload.usuarioId) {
      const u = await USUARIOS_COL().doc(payload.usuarioId).get();
      if (!u.exists || u.data().ativo === false) {
        return res.status(401).json({ ok: false, erro: 'Usuário inativo ou removido' });
      }
      const dadosU = u.data();
      if (dadosU.empresaId !== empresaId) {
        return res.status(401).json({ ok: false, erro: 'Sessão inválida' });
      }
      req.usuario = { id: u.id, ...dadosU };
      req.papel = dadosU.papel || req.papel;
      // Rede de lojas: usuário preso a uma oferta (loja) só entra se a matriz
      // liberou o acesso daquela loja especificamente (configuracao.ofertas[id]
      // .acessoLiberado — diferente do ofertasHabilitado, que é o admin da
      // RecomendaLeads liberando a função pra empresa toda).
      if (req.usuario.ofertaId) {
        const ofertasCfg = (req.empresaLogin.configuracao && req.empresaLogin.configuracao.ofertas) || {};
        const minhaOferta = ofertasCfg[req.usuario.ofertaId];
        if (!minhaOferta || !minhaOferta.acessoLiberado) {
          return res.status(401).json({ ok: false, erro: 'O acesso da sua loja foi suspenso. Fale com a matriz.' });
        }
      }
    }
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, erro: 'Sessão inválida ou expirada' });
  }
}

// Exige que o usuário logado seja gestor (acesso total). Use sempre depois de
// exigirLoginEmpresa, que popula req.papel.
function exigirGestor(req, res, next) {
  if (req.papel !== 'gestor') {
    return res.status(403).json({ ok: false, erro: 'Apenas gestores podem fazer esta ação.' });
  }
  next();
}

// Igual a exigirGestor, mas também libera o papel "vendedor" — o Representante
// de campo (conta matriz) que usa só Demonstração por nicho e Disparo em massa
// pra prospectar, sem acesso às configurações da empresa.
function exigirGestorOuVendedor(req, res, next) {
  if (req.papel !== 'gestor' && req.papel !== 'vendedor') {
    return res.status(403).json({ ok: false, erro: 'Apenas gestores ou representantes podem fazer esta ação.' });
  }
  next();
}

// Só a conta MATRIZ (PDN Vendas) OU a conta marcada como demonstração pros
// vendedores (demoVendedores:true, ver PATCH /admin/empresas/:id) — usada em
// recursos que não fazem sentido pra conta de um cliente de verdade, como a
// "Demonstração por nicho" (o vendedor precisa poder mostrar qualquer nicho
// ao prospect, sem usar o painel real do dono).
function exigirMatriz(req, res, next) {
  if (!req.empresaLogin || (req.empresaLogin.id !== EMPRESA_ID_PDN && !req.empresaLogin.demoVendedores)) {
    return res.status(403).json({ ok: false, erro: 'Recurso disponível apenas na conta matriz ou na conta demo.' });
  }
  next();
}

// Múltiplas ofertas/lançamentos: função extra, cobrada à parte — só libera pra
// quem o admin marcou `ofertasHabilitado` no cadastro (ver /admin/empresas/:id).
function exigirOfertasHabilitado(req, res, next) {
  if (!req.empresaLogin || !req.empresaLogin.ofertasHabilitado) {
    return res.status(403).json({ ok: false, erro: 'Múltiplas ofertas não está habilitado pra sua conta. Fale com o suporte pra contratar.' });
  }
  next();
}

// Rede de lojas: trava o acesso a uma oferta específica quando o usuário
// logado está preso a uma loja (req.usuario.ofertaId). Usuário matriz
// (ofertaId null/ausente) não é bloqueado — comportamento de hoje, inalterado.
// O alvo pode vir de :id (rota) ou ?oferta= (query, usado por /minha-config).
function exigirEscopoOferta(req, res, next) {
  const meuOfertaId = req.usuario && req.usuario.ofertaId;
  if (!meuOfertaId) return next();
  const alvoId = (req.params && req.params.id) || (req.query && req.query.oferta) || null;
  // Exige presença E igualdade — um usuário de loja chamando /minha-config SEM
  // ?oferta= (ex.: direto na API, pulando o app) não pode cair na config
  // compartilhada só porque "não mandou nada pra comparar".
  if (alvoId !== meuOfertaId) {
    return res.status(403).json({ ok: false, erro: 'Você só tem acesso à sua própria loja.' });
  }
  next();
}

// Rede de lojas: só usuário SEM ofertaId (o nível "matriz" dentro da empresa) —
// pra ações que afetam a rede toda (criar/remover loja). Não confundir com
// exigirMatriz, que é outra coisa (hardcoded pra conta PDN).
function exigirUsuarioSemOferta(req, res, next) {
  if (req.usuario && req.usuario.ofertaId) {
    return res.status(403).json({ ok: false, erro: 'Ação disponível apenas para o usuário da matriz.' });
  }
  next();
}

app.get('/minha-config', exigirLoginEmpresa, exigirEscopoOferta, async (req, res) => {
  try {
    // Mescla com os padrões pra o painel mostrar todos os textos preenchidos
    // (campos não personalizados vêm com o texto padrão, pronto pra editar).
    const configTop = req.empresaLogin.configuracao || { nome: req.empresaLogin.nome };
    let configuracao = { ...EMPRESA_PADRAO, ...configTop };
    // whatsappTipo é campo de TOPO da empresa (não fica dentro de `configuracao`) —
    // o painel precisa dele pra saber que é oficial (ex.: mostrar "Disparo em massa").
    configuracao.whatsappTipo = req.empresaLogin.whatsappTipo || 'zapi';
    configuracao.whatsappTipoAnterior = req.empresaLogin.whatsappTipoAnterior || null;
    // Evolution: só quem o dono liberou no /admin recebe esses dados (o quadro
    // nem aparece pros outros). Nunca devolve a apikey.
    configuracao.evolutionLiberado = !!req.empresaLogin.evolutionLiberado;
    if (req.empresaLogin.evolutionLiberado) {
      configuracao.evolutionUrl = req.empresaLogin.evolutionUrl || '';
      configuracao.evolutionInstance = req.empresaLogin.evolutionInstance || '';
      configuracao.evolutionApikeySalva = !!req.empresaLogin.evolutionApikey;
      configuracao.evolutionWebhookUrl = req.empresaLogin.evolutionWebhookToken
        ? `${urlBase(req)}/webhook-evolution/${req.empresaLogin.id}?t=${req.empresaLogin.evolutionWebhookToken}` : '';
    }
    // Monitor de entrega (Oficial) — avisa o próprio cliente se a maioria das
    // mensagens está falhando agora (cobrança travada, template pausado etc.).
    configuracao.entregaMonitor = req.empresaLogin.entregaMonitor || null;
    // Templates oficiais: expõe os 4 pro painel/CRM. Prefere o que já está na
    // `configuracao` (salvo no CRM, junto da mensagem); senão cai pro campo de
    // topo (salvo no painel novo). Assim os dois lugares editam o mesmo template.
    ['oficialTemplateRecomendado', 'oficialTemplateInsistencia', 'oficialTemplateFollowupCliente', 'oficialTemplateConvite', 'oficialTemplateClienteInicial', 'oficialTemplateClienteContatos'].forEach(k => {
      if (!configuracao[k]) configuracao[k] = req.empresaLogin[k] || '';
    });
    // Múltiplas ofertas: ?oferta=<id> sobrepõe os campos PRODUTO com os da oferta
    // selecionada (campos de operação continuam vindo do topo, sempre compartilhados).
    // Sem o parâmetro (caso comum hoje), nada muda — mesmo objeto de sempre.
    let ofertaAtiva = null;
    const ofertaId = req.query && req.query.oferta;
    if (req.empresaLogin.ofertasHabilitado && ofertaId && configTop.ofertas && configTop.ofertas[ofertaId]) {
      // Mesma regra que o robô ao vivo usa (aplicarOferta): campo que essa
      // oferta ainda não personalizou cai no exemplo GENÉRICO do sistema, nunca
      // no texto real de OUTRA oferta da mesma empresa — a tela de edição
      // precisa mostrar exatamente o que vai ser enviado, sem vazar conteúdo.
      configuracao = aplicarOferta({ ...configuracao, ofertas: configTop.ofertas }, ofertaId);
      ofertaAtiva = { id: ofertaId, nome: configTop.ofertas[ofertaId].nomeOferta || ofertaId, padrao: ofertaId === configTop.ofertaAtivaPadrao };
    }
    res.json({ ok: true, empresa: configuracao, ehMatriz: req.empresaLogin.id === EMPRESA_ID_PDN || !!req.empresaLogin.demoVendedores, ofertasHabilitado: !!req.empresaLogin.ofertasHabilitado, ofertaAtiva, modoDemo: !!req.empresaLogin.modoDemo });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-config', exigirLoginEmpresa, exigirGestor, exigirEscopoOferta, async (req, res) => {
  try {
    const configuracaoAtual = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    const ofertaId = req.query && req.query.oferta;
    if (req.empresaLogin.ofertasHabilitado && ofertaId && configuracaoAtual.ofertas && configuracaoAtual.ofertas[ofertaId]) {
      // Múltiplas ofertas: separa o corpo — campos de operação vão pro topo
      // (sempre compartilhados), campos de produto só pra oferta selecionada.
      const corpoOperacao = {}, corpoProduto = {};
      for (const k of Object.keys(req.body || {})) {
        if (CAMPOS_PRODUTO_OFERTA.has(k)) corpoProduto[k] = req.body[k];
        else corpoOperacao[k] = req.body[k];
      }
      const novaConfiguracao = { ...configuracaoAtual, ...corpoOperacao };
      novaConfiguracao.ofertas = {
        ...novaConfiguracao.ofertas,
        [ofertaId]: { ...novaConfiguracao.ofertas[ofertaId], ...corpoProduto, atualizadoEm: new Date().toISOString() }
      };
      // Se for a oferta conectada ao WhatsApp, espelha os campos produto no topo
      // também — é o que getEmpresaById lê pro robô ao vivo.
      if (ofertaId === novaConfiguracao.ofertaAtivaPadrao) Object.assign(novaConfiguracao, corpoProduto);
      await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: novaConfiguracao }, { merge: true });
      return res.json({ ok: true, empresa: { ...EMPRESA_PADRAO, ...novaConfiguracao, ...novaConfiguracao.ofertas[ofertaId] } });
    }
    const novaConfiguracao = { ...configuracaoAtual, ...req.body };
    // Sem ?oferta, o CRM edita o TOPO. Mas quando a empresa usa Múltiplas ofertas,
    // o robô aplica a cópia da oferta padrão (aplicarOferta) por cima do topo —
    // então os campos de produto precisam ir pra ela também, senão o WhatsApp
    // continua mandando o texto/presente antigo (bug real: Alexandre Claro,
    // presente "livro" salvo no CRM e robô mandando a "mentoria" antiga).
    const idPadraoTopo = novaConfiguracao.ofertaAtivaPadrao;
    if (req.empresaLogin.ofertasHabilitado && idPadraoTopo && novaConfiguracao.ofertas && novaConfiguracao.ofertas[idPadraoTopo]) {
      const corpoProdutoTopo = {};
      for (const k of Object.keys(req.body || {})) if (CAMPOS_PRODUTO_OFERTA.has(k)) corpoProdutoTopo[k] = req.body[k];
      if (Object.keys(corpoProdutoTopo).length) {
        novaConfiguracao.ofertas = {
          ...novaConfiguracao.ofertas,
          [idPadraoTopo]: { ...novaConfiguracao.ofertas[idPadraoTopo], ...corpoProdutoTopo, atualizadoEm: new Date().toISOString() }
        };
      }
    }

    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: novaConfiguracao }, { merge: true });
    res.json({ ok: true, empresa: novaConfiguracao });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// DEMONSTRAÇÃO POR NICHO — edição (Etapa 2)
// Cada nicho guarda seus próprios textos/imagens em configuracao.nichos[nicho].
// O fluxo do bot sobrepõe isso quando o cliente entra pelo link #demo-<nicho>.
// ============================================================
const NICHOS_VALIDOS = ['barbearia', 'cabeleireiro', 'dentista', 'estetica'];
// Campos que o dono pode personalizar por nicho.
const CAMPOS_NICHO = new Set([
  'nome', 'textoLink', 'mensagemAgradecimento', 'mensagemPedeNome', 'mensagemPedeVendedor',
  'mensagemPedeContatos', 'mensagemColeta', 'mensagemValidarAmigo',
  'mensagemInicialRecomendado', 'mensagemAntesPresente', 'mensagemAguardandoConfirmacao',
  'mensagemFechamentoRecomendado', 'premioRecomendado', 'arquivoRecomendado',
  'linkRecomendado', 'textoRecomendado', 'faixasBonus', 'bannerFundo',
  // Fluxo completo pós-presente (pra o demo ficar 1:1 com o cliente real).
  'posMensagemConexao', 'posMenuPrincipal', 'linkAgendamento', 'posLinkAgendamento',
  'posPerguntaPeriodo', 'posPerguntaDia', 'posConfirmacaoAgendamento', 'posConfirmacaoCheck',
  'posMenuDepois', 'posLembrete', 'posMenuDuvidas', 'faqComoFunciona', 'faqValidade', 'posAtendente'
]);

// Monta a lista de mercados: os embutidos (NICHOS_DEMO) + os criados pelo dono
// (config.nichos que não são embutidos). Cada item tem slug, nome e se é fixo.
function listaNichos(config) {
  const nichos = (config && config.nichos) || {};
  const slugs = [...new Set([...Object.keys(NICHOS_DEMO), ...Object.keys(nichos)])];
  return slugs.map(slug => ({
    slug,
    nome: (nichos[slug] && nichos[slug].nome) || (NICHOS_DEMO[slug] && NICHOS_DEMO[slug].nome) || slug,
    builtin: !!NICHOS_DEMO[slug]
  }));
}

app.get('/minha-nichos', exigirLoginEmpresa, exigirGestorOuVendedor, exigirMatriz, async (req, res) => {
  try {
    const config = req.empresaLogin.configuracao || {};
    const base = { ...EMPRESA_PADRAO, ...config };
    delete base.nichos; // não devolve os nichos dentro da base
    // Número da demonstração — prioridade: (1) detecção automática de verdade
    // (getNumeroConectado: se a empresa estiver na API Oficial, pega o número
    // REAL da Meta — nunca o numeroConectado cru, que pode ter sobrado de uma
    // sessão Z-API antiga, de antes da migração); (2) o manual que o dono
    // salvou; (3) fallback. O manual serve de override quando a detecção
    // ainda não pegou.
    const empresaFull = await getEmpresaById(req.empresaLogin.id);
    const contextoNum = { empresa: empresaFull, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresaFull), oficial: oficialDaEmpresa(empresaFull) };
    let numeroAuto = '';
    await tenantContext.run(contextoNum, async () => { numeroAuto = String((await getNumeroConectado(empresaFull)) || '').replace(/\D/g, ''); });
    const numeroDemo = numeroAuto || String(config.numeroDemo || config.numeroWhatsapp || '').replace(/\D/g, '');
    res.json({
      ok: true,
      lista: listaNichos(config),
      nichos: config.nichos || {},
      defaults: NICHOS_DEMO,
      base,
      numeroDemo,
      numeroAuto // pra o painel saber se veio da detecção ou é manual
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria um novo mercado a partir do nome (gera o slug do link).
app.post('/minha-mercados', exigirLoginEmpresa, exigirGestor, exigirMatriz, async (req, res) => {
  try {
    const nome = String((req.body && req.body.nome) || '').trim();
    if (!nome) return res.status(400).json({ ok: false, erro: 'Informe o nome do mercado.' });
    let slug = slugNicho(nome);
    if (!slug) return res.status(400).json({ ok: false, erro: 'Nome inválido — use letras ou números.' });
    const config = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    config.nichos = config.nichos || {};
    const existe = s => !!(NICHOS_DEMO[s] || config.nichos[s]);
    if (existe(slug)) { let i = 2; while (existe(`${slug}-${i}`)) i++; slug = `${slug}-${i}`; }
    config.nichos[slug] = { nome, textoLink: `Olá, quero meu presente aqui (${nome})` };
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.json({ ok: true, slug, nome, lista: listaNichos(config) });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-nichos/:nicho', exigirLoginEmpresa, exigirGestor, exigirMatriz, async (req, res) => {
  try {
    const nicho = req.params.nicho;
    const config = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    config.nichos = config.nichos || {};
    const valido = NICHOS_DEMO[nicho] || config.nichos[nicho];
    if (!valido) return res.status(400).json({ ok: false, erro: 'Mercado não encontrado.' });
    // Só aceita campos da whitelist (evita gravar lixo).
    const limpo = {};
    for (const k of Object.keys(req.body || {})) {
      if (CAMPOS_NICHO.has(k)) limpo[k] = req.body[k];
    }
    config.nichos[nicho] = { ...(config.nichos[nicho] || {}), ...limpo };
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.json({ ok: true, nicho: config.nichos[nicho] });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Remove um mercado criado pelo dono (os embutidos não podem ser excluídos).
app.delete('/minha-nichos/:nicho', exigirLoginEmpresa, exigirGestor, exigirMatriz, async (req, res) => {
  try {
    const nicho = req.params.nicho;
    if (NICHOS_DEMO[nicho]) {
      return res.status(400).json({ ok: false, erro: 'As áreas originais não podem ser excluídas — só editadas.' });
    }
    await EMPRESAS_COL().doc(req.empresaLogin.id).update({
      [`configuracao.nichos.${nicho}`]: admin.firestore.FieldValue.delete()
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Número do WhatsApp CONECTADO (auto-detectado da Z-API) — pro painel mostrar
// e pro link do Full sair certo sozinho.
app.get('/minha-whatsapp/numero', exigirLoginEmpresa, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa), oficial: oficialDaEmpresa(empresa) };
    let numero = null;
    await tenantContext.run(contexto, async () => { numero = await getNumeroConectado(empresa); });
    res.json({ ok: true, numero: numero || null });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Salva o número usado nos links de demonstração (pra montar os wa.me).
app.post('/minha-nichos-numero', exigirLoginEmpresa, exigirGestor, exigirMatriz, async (req, res) => {
  try {
    const numeroDemo = String((req.body && req.body.numeroDemo) || '').replace(/\D/g, '');
    const config = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    config.numeroDemo = numeroDemo;
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.json({ ok: true, numeroDemo });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// MÚLTIPLAS OFERTAS — Fase 1: CRUD + migração preguiçosa. Sem exigirMatriz —
// disponível pra qualquer cliente da plataforma (ver bloco CAMPOS_OPERACAO_EMPRESA
// / CAMPOS_PRODUTO_OFERTA logo depois de EMPRESA_PADRAO).
// ============================================================

// Lista as ofertas da empresa. Na 1ª chamada (empresa ainda sem `configuracao.ofertas`),
// migra sozinha: a config atual (topo) vira a oferta "Padrão" — zero impacto pra quem
// já usa o sistema, e ela fica marcada como `ofertaAtivaPadrao` (a que o robô usa).
app.get('/minha-ofertas', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, async (req, res) => {
  try {
    let config = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    if (!config.ofertas || !Object.keys(config.ofertas).length) {
      const camposProduto = {};
      for (const chave of CAMPOS_PRODUTO_OFERTA) {
        if (config[chave] !== undefined) camposProduto[chave] = config[chave];
      }
      // Templates oficiais: mesmo fallback que getEmpresaById já usa hoje (prioriza
      // o que estiver dentro de `configuracao`, senão cai pro campo de topo do doc).
      ['oficialTemplateRecomendado', 'oficialTemplateInsistencia', 'oficialTemplateFollowupCliente', 'oficialTemplateConvite', 'oficialTemplateClienteInicial', 'oficialTemplateClienteContatos'].forEach(k => {
        camposProduto[k] = config[k] || req.empresaLogin[k] || null;
      });
      const agora = new Date().toISOString();
      const idPadrao = gerarIdOferta('padrao');
      config = {
        ...config,
        ofertas: { [idPadrao]: { nomeOferta: 'Padrão', ativa: true, criadoEm: agora, atualizadoEm: agora, ...camposProduto } },
        ofertaAtivaPadrao: idPadrao
      };
      await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    }
    let lista = Object.entries(config.ofertas).map(([id, o]) => ({
      id, nome: o.nomeOferta || id, ativa: !!o.ativa, criadoEm: o.criadoEm || null,
      padrao: id === config.ofertaAtivaPadrao, acessoLiberado: !!o.acessoLiberado,
      modelo: id === config.ofertaModeloId
    })).sort((a, b) => (a.criadoEm || '').localeCompare(b.criadoEm || ''));
    // Rede de lojas: gestor de loja só enxerga a própria — nunca a lista da rede toda.
    if (req.usuario && req.usuario.ofertaId) lista = lista.filter(o => o.id === req.usuario.ofertaId);
    res.json({ ok: true, ofertas: lista });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria uma oferta nova. Se houver uma oferta marcada como MODELO
// (config.ofertaModeloId), a nova já nasce copiando os campos de PRODUTO dela
// (mensagens, prêmios, cadências, templates) — só os dados administrativos
// (nome, ativa, datas) são sempre novos, nunca copiados. Sem modelo marcado,
// nasce vazia (defaults de fábrica do EMPRESA_PADRAO), como sempre foi. Não
// mexe em qual é a `ofertaAtivaPadrao`.
app.post('/minha-ofertas', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const nome = String((req.body && req.body.nome) || '').trim();
    if (!nome) return res.status(400).json({ ok: false, erro: 'Informe o nome da oferta.' });
    const config = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };
    config.ofertas = config.ofertas || {};
    const duplicado = Object.values(config.ofertas).some(o => (o.nomeOferta || '').trim().toLowerCase() === nome.toLowerCase());
    if (duplicado) return res.status(400).json({ ok: false, erro: 'Já existe uma oferta com esse nome.' });
    const id = gerarIdOferta(nome);
    const agora = new Date().toISOString();
    const modeloId = config.ofertaModeloId;
    const modelo = modeloId && config.ofertas[modeloId];
    const camposModelo = {};
    if (modelo) {
      for (const k of CAMPOS_PRODUTO_OFERTA) {
        if (modelo[k] !== undefined) camposModelo[k] = modelo[k];
      }
    }
    config.ofertas[id] = { ...camposModelo, nomeOferta: nome, ativa: true, criadoEm: agora, atualizadoEm: agora };
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.status(201).json({ ok: true, id, nome, ativa: true, criadoEm: agora, padrao: false, copiadoDeModelo: !!modelo });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Renomear / ativar / desativar uma oferta. A oferta conectada ao WhatsApp
// (`ofertaAtivaPadrao`) nunca pode ser desativada nesta fase — reatribuir qual
// oferta fica "ao vivo" é trabalho da Fase 2 (roteamento).
app.patch('/minha-ofertas/:id', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, exigirEscopoOferta, async (req, res) => {
  try {
    const id = req.params.id;
    const config = req.empresaLogin.configuracao || {};
    const ofertas = config.ofertas || {};
    if (!ofertas[id]) return res.status(404).json({ ok: false, erro: 'Oferta não encontrada.' });
    const { nome, ativa, acessoLiberado, modelo } = req.body || {};
    const atualizacoes = {};
    // Rede de lojas: só a matriz (sem ofertaId) pode liberar/suspender o acesso
    // de uma loja — mesmo que exigirEscopoOferta deixe o gestor da própria loja
    // renomear/ativar a si mesmo, esse campo é exclusivo da matriz.
    if (acessoLiberado !== undefined) {
      if (req.usuario && req.usuario.ofertaId) {
        return res.status(403).json({ ok: false, erro: 'Só a matriz pode liberar/suspender o acesso de uma loja.' });
      }
      atualizacoes.acessoLiberado = !!acessoLiberado;
    }
    // Marca (ou desmarca) essa oferta como MODELO — a partir daí, toda oferta
    // nova criada já nasce com os textos/prêmios/cadências dela em vez de
    // vazia. Só uma por vez; só a matriz decide (afeta todos os clientes
    // novos, não só a própria loja).
    if (modelo !== undefined) {
      if (req.usuario && req.usuario.ofertaId) {
        return res.status(403).json({ ok: false, erro: 'Só a matriz pode marcar uma oferta como modelo.' });
      }
      config.ofertaModeloId = modelo ? id : (config.ofertaModeloId === id ? null : config.ofertaModeloId);
    }
    if (nome !== undefined) {
      const nomeLimpo = String(nome).trim();
      if (!nomeLimpo) return res.status(400).json({ ok: false, erro: 'Informe o nome da oferta.' });
      const duplicado = Object.entries(ofertas).some(([oid, o]) => oid !== id && (o.nomeOferta || '').trim().toLowerCase() === nomeLimpo.toLowerCase());
      if (duplicado) return res.status(400).json({ ok: false, erro: 'Já existe uma oferta com esse nome.' });
      atualizacoes.nomeOferta = nomeLimpo;
    }
    if (ativa !== undefined && !ativa) {
      if (id === config.ofertaAtivaPadrao) {
        return res.status(400).json({ ok: false, erro: 'Essa é a oferta conectada ao WhatsApp agora — não pode ser desativada.' });
      }
      const outrasAtivas = Object.entries(ofertas).filter(([oid, o]) => oid !== id && o.ativa).length;
      if (!outrasAtivas) return res.status(400).json({ ok: false, erro: 'Não é possível desativar a última oferta ativa.' });
      atualizacoes.ativa = false;
    } else if (ativa !== undefined) {
      atualizacoes.ativa = true;
    }
    atualizacoes.atualizadoEm = new Date().toISOString();
    ofertas[id] = { ...ofertas[id], ...atualizacoes };
    config.ofertas = ofertas;
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.json({ ok: true, oferta: { id, nome: ofertas[id].nomeOferta, ativa: !!ofertas[id].ativa, criadoEm: ofertas[id].criadoEm, padrao: id === config.ofertaAtivaPadrao, acessoLiberado: !!ofertas[id].acessoLiberado, modelo: config.ofertaModeloId === id } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Remove uma oferta. Bloqueado se for a única, ou se for a `ofertaAtivaPadrao`
// (a conectada ao WhatsApp — nunca pode sumir nesta fase).
app.delete('/minha-ofertas/:id', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const id = req.params.id;
    const config = req.empresaLogin.configuracao || {};
    const ofertas = config.ofertas || {};
    if (!ofertas[id]) return res.status(404).json({ ok: false, erro: 'Oferta não encontrada.' });
    if (id === config.ofertaAtivaPadrao) {
      return res.status(400).json({ ok: false, erro: 'Essa é a oferta conectada ao WhatsApp agora — não pode ser removida.' });
    }
    if (Object.keys(ofertas).length <= 1) {
      return res.status(400).json({ ok: false, erro: 'Não é possível remover a única oferta.' });
    }
    // TODO Fase 2: bloquear/perguntar se houver leads.ofertaId === id (leads ainda
    // não têm ofertaId nesta fase — nada vinculado ainda, então é seguro remover).
    await EMPRESAS_COL().doc(req.empresaLogin.id).update({
      [`configuracao.ofertas.${id}`]: admin.firestore.FieldValue.delete()
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Config mesclada de uma oferta específica (mesmo padrão do getEmpresaById, escopado).
app.get('/minha-ofertas/:id/config', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, exigirEscopoOferta, async (req, res) => {
  try {
    const id = req.params.id;
    const config = req.empresaLogin.configuracao || {};
    const oferta = config.ofertas && config.ofertas[id];
    if (!oferta) return res.status(404).json({ ok: false, erro: 'Oferta não encontrada.' });
    res.json({ ok: true, empresa: mesclarOfertaComPadrao(oferta), padrao: id === config.ofertaAtivaPadrao });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Salva campos "produto" dentro de uma oferta. Se for a `ofertaAtivaPadrao`,
// espelha os mesmos campos na config de topo — é o que getEmpresaById lê pro
// robô ao vivo, então sem esse espelho a edição não teria efeito nenhum até a Fase 2.
app.post('/minha-ofertas/:id/config', exigirLoginEmpresa, exigirGestor, exigirOfertasHabilitado, exigirEscopoOferta, async (req, res) => {
  try {
    const id = req.params.id;
    const config = req.empresaLogin.configuracao || {};
    if (!config.ofertas || !config.ofertas[id]) return res.status(404).json({ ok: false, erro: 'Oferta não encontrada.' });
    const corpoFiltrado = {};
    for (const k of Object.keys(req.body || {})) {
      if (CAMPOS_PRODUTO_OFERTA.has(k)) corpoFiltrado[k] = req.body[k];
    }
    config.ofertas[id] = { ...config.ofertas[id], ...corpoFiltrado, atualizadoEm: new Date().toISOString() };
    if (id === config.ofertaAtivaPadrao) {
      Object.assign(config, corpoFiltrado);
    }
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao: config }, { merge: true });
    res.json({ ok: true, empresa: mesclarOfertaComPadrao(config.ofertas[id]), padrao: id === config.ofertaAtivaPadrao });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Envio de teste da Agenda de Marketing — manda o conteúdo SALVO para um número
// informado (ex.: o próprio gestor), sem afetar a recorrência dos clientes.
app.post('/minha-marketing/teste', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    let tel = String((req.body && req.body.telefone) || '').replace(/\D/g, '');
    if ((tel.length === 10 || tel.length === 11) && !tel.startsWith('55')) tel = '55' + tel;
    if (tel.length < 12) return res.status(400).json({ ok: false, erro: 'Informe um telefone válido com DDD (ex.: 11999998888).' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (!empresa.marketingMensagem || !empresa.marketingMensagem.trim()) {
      return res.status(400).json({ ok: false, erro: 'Salve a mensagem da agenda antes de enviar o teste.' });
    }
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    await tenantContext.run(contexto, async () => {
      await enviarMarketingAoRecomendador(tel, (req.body && req.body.nome) || 'Cliente', empresa);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Prévia do atendimento pós-fluxo: mostra o que o robô responderia a uma
// pergunta, usando as infos SALVAS (não envia WhatsApp).
app.post('/minha-info/teste', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const pergunta = String((req.body && req.body.pergunta) || '').trim();
    if (!pergunta) return res.status(400).json({ ok: false, erro: 'Digite uma pergunta.' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    let resposta = null;
    await tenantContext.run({ empresa, empresaId: req.empresaLogin.id }, async () => {
      resposta = await responderPerguntaNegocio(pergunta, empresa);
    });
    res.json({ ok: true, resposta: resposta || 'Ainda não tenho essa informação cadastrada — preencha os campos acima e salve.' });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Teste do follow-up do recomendador — manda o lembrete AGORA para um número
// e deixa a sessão pronta pra reconhecer a resposta 1/2/3 (sem esperar a cadência).
app.post('/minha-followup/teste', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    let tel = String((req.body && req.body.telefone) || '').replace(/\D/g, '');
    if ((tel.length === 10 || tel.length === 11) && !tel.startsWith('55')) tel = '55' + tel;
    if (tel.length < 12) return res.status(400).json({ ok: false, erro: 'Informe um telefone válido com DDD (ex.: 11999998888).' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa), oficial: oficialDaEmpresa(empresa) };
    let resultado = { ok: false };
    await tenantContext.run(contexto, async () => {
      const nome = (req.body && req.body.nome) || 'Cliente';
      const primeiroNome = String(nome).split(' ')[0];
      const vars = { nomeRecomendado: primeiroNome, recomendador: primeiroNome, empresa: empresa.nome };
      resultado = await sendText(tel, substituirVariaveis(empresa.followupRecomendadorMensagem || EMPRESA_PADRAO.followupRecomendadorMensagem, vars)) || { ok: true };
      await saveSessao(tel, { etapa: 'finalizado', clienteNome: nome, followupAguardando: true, followupConcluido: false });
      // Agenda o 2º (e, em cadeia, o 3º) respeitando a cadência configurada —
      // assim o teste simula a régua completa. `teste` faz rodar mesmo desligado.
      await agendarFollowupRecomendador(tel, empresa, 1, { teste: true });
    });
    if (resultado && resultado.ok === false) {
      return res.json({ ok: false, via: resultado.via, erro: resultado.erro || 'O WhatsApp recusou o envio.' });
    }
    res.json({ ok: true, via: resultado && resultado.via });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Envio de teste do Relatório diário pro gestor — manda o relatório de
// hoje/mês agora mesmo, pro telefone informado (ou pro já salvo), sem
// esperar o horário configurado e sem marcar como "já enviado hoje"
// (processarRelatorioDiarioGestor continua rodando normalmente depois).
app.post('/minha-relatorio-diario/teste', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const cfg = { ...EMPRESA_PADRAO, ...(empresa.configuracao || {}) };
    let tel = String((req.body && req.body.telefone) || cfg.relatorioDiarioTelefone || '').replace(/\D/g, '');
    if ((tel.length === 10 || tel.length === 11) && !tel.startsWith('55')) tel = '55' + tel;
    if (tel.length < 12) return res.status(400).json({ ok: false, erro: 'Informe (ou salve) um telefone válido com DDD (ex.: 11999998888).' });
    const empresaId = req.empresaLogin.id;
    const hojeISO = diaBrasiliaISO(0);
    const mesAtual = hojeISO.slice(0, 7);
    const { dia } = agoraBrasilia();
    const [, mesNum, diaNum] = hojeISO.split('-');
    const diaLabel = `${DIAS_SEMANA_RELATORIO[dia] || dia}, ${diaNum}/${mesNum}`;
    const [resumoHoje, resumoMes] = await Promise.all([
      calcularFunilRecomendados(empresaId, iso => pertenceAoDiaBrasilia(iso, hojeISO)),
      calcularFunilRecomendados(empresaId, iso => pertenceAoMesBrasilia(iso, mesAtual))
    ]);
    const texto = montarTextoRelatorioDiario(empresa.nome, diaLabel, resumoHoje, resumoMes);
    const contexto = { empresa, empresaId, oficial: oficialDaEmpresa(empresa), zapi: zapiDaEmpresa(empresa) };
    let enviado = false;
    await tenantContext.run(contexto, async () => {
      enviado = await enviarRelatorioDiario(tel, empresa.nome, diaLabel, resumoHoje, resumoMes, texto, cfg.relatorioDiarioTemplateNome);
    });
    if (!enviado) return res.json({ ok: false, erro: 'Não foi possível enviar — confira se o WhatsApp está conectado ou se o template na Meta está certo e aprovado.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// WHATSAPP DA EMPRESA — credenciais Z-API próprias do cliente
// ============================================================
// O cliente cria a instância dele na Z-API, conecta o WhatsApp via QR code
// e cola aqui o Instance ID, o Token e o Client-Token. A URL de webhook
// (única por empresa) é mostrada pra ele configurar na Z-API.

function urlBase(req) {
  return process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
}

// ============================================================
// E-MAIL — envio via SMTP do Google Workspace (nodemailer)
// Configurar no Render: EMAIL_USER (ex.: alexandreclaro@recomendaleads.com.br)
// e EMAIL_APP_PASSWORD (senha de app gerada no Google, 16 letras).
// Sem essas variáveis, o envio é ignorado silenciosamente (não quebra nada).
// ============================================================
const EMAIL_USER = process.env.EMAIL_USER || '';
const EMAIL_APP_PASSWORD = process.env.EMAIL_APP_PASSWORD || '';
const EMAIL_FROM_NOME = process.env.EMAIL_FROM_NOME || 'RecomendaLeads';
let _emailTransporter = null;
function getEmailTransporter() {
  if (!EMAIL_USER || !EMAIL_APP_PASSWORD) return null;
  if (!_emailTransporter) {
    _emailTransporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: EMAIL_USER, pass: EMAIL_APP_PASSWORD }
    });
  }
  return _emailTransporter;
}

async function enviarEmail({ para, assunto, html, texto }) {
  const t = getEmailTransporter();
  if (!t) {
    console.log('[EMAIL] Envio ignorado (EMAIL_USER/EMAIL_APP_PASSWORD não configurados):', assunto, '->', para);
    return { ok: false, motivo: 'nao_configurado' };
  }
  if (!para) return { ok: false, motivo: 'sem_destinatario' };
  try {
    const info = await t.sendMail({
      from: `"${EMAIL_FROM_NOME}" <${EMAIL_USER}>`,
      to: para,
      subject: assunto,
      text: texto || undefined,
      html
    });
    console.log('[EMAIL] Enviado:', assunto, '->', para, '(', info.messageId, ')');
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    console.error('[EMAIL] Falha ao enviar para', para, ':', err.message);
    return { ok: false, motivo: err.message };
  }
}

// Monta e envia o e-mail de boas-vindas para um cliente recém-cadastrado.
function emailBoasVindasHtml({ nomeEmpresa, emailLogin, senha, linkLogin }) {
  const AZUL = '#1E5BE0', VERDE = '#16A34A';
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.06);">
        <tr><td style="background:${AZUL};padding:28px 32px;">
          <span style="color:#fff;font-size:22px;font-weight:800;letter-spacing:.3px;">RecomendaLeads</span>
        </td></tr>
        <tr><td style="padding:32px;">
          <h1 style="margin:0 0 12px;font-size:22px;color:#111827;">Bem-vindo(a), ${nomeEmpresa}! 🎉</h1>
          <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#374151;">
            Sua conta na <strong>RecomendaLeads</strong> já está criada. A partir de agora você vai transformar cada cliente satisfeito em novos clientes, de forma automática, pelo WhatsApp.
          </p>
          <div style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:18px 20px;margin:0 0 22px;">
            <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;">Seus dados de acesso</p>
            <p style="margin:${senha ? '0 0 6px' : '0'};font-size:15px;"><strong>Login (e-mail):</strong> ${emailLogin}</p>
            ${senha ? `<p style="margin:0;font-size:15px;"><strong>Senha provisória:</strong> ${senha}</p>` : `<p style="margin:0;font-size:15px;color:#6b7280;">Use a senha que você definiu no cadastro.</p>`}
          </div>
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${linkLogin}" style="display:inline-block;background:${VERDE};color:#fff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 30px;border-radius:10px;">Acessar meu painel →</a>
          </div>
          <p style="margin:0 0 10px;font-size:15px;color:#374151;"><strong>Próximos passos:</strong></p>
          <ol style="margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.7;color:#374151;">
            ${senha ? '<li>Entre no painel com o login acima e <strong>troque sua senha</strong>.</li>' : '<li>Entre no painel com seu login e senha.</li>'}
            <li>Conecte seu <strong>WhatsApp</strong> (leitura do QR Code).</li>
            <li>Configure o prêmio/voucher que seu cliente vai ganhar por recomendar.</li>
            <li>Pronto! É só começar a recomendar. 🚀</li>
          </ol>
          <p style="margin:0;font-size:14px;line-height:1.6;color:#6b7280;">
            Qualquer dúvida, é só responder este e-mail. Estamos com você.<br>— Equipe RecomendaLeads
          </p>
        </td></tr>
        <tr><td style="background:#f8fafc;padding:16px 32px;text-align:center;font-size:12px;color:#9ca3af;">
          RecomendaLeads · A terceira onda das vendas
        </td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;
}

// E-mail de boas-vindas pro VENDEDOR recém-cadastrado (self-cadastro ou criado
// pelo admin) — já vem com o link próprio dele pra convidar um vendedor
// secundário (comissão dele soma automática, ver registrarComissao). Assim
// ele não precisa pedir esse link pro admin toda vez.
function emailBoasVindasVendedorHtml({ nome, linkLogin, linkConvite }) {
  const AZUL = '#1E5BE0', VERDE = '#16A34A';
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.06);">
        <tr><td style="background:${AZUL};padding:28px 32px;">
          <span style="color:#fff;font-size:22px;font-weight:800;letter-spacing:.3px;">RecomendaLeads</span>
        </td></tr>
        <tr><td style="padding:32px;">
          <h1 style="margin:0 0 12px;font-size:22px;color:#111827;">Bem-vindo(a), ${nome}! 🎉</h1>
          <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#374151;">
            Seu cadastro de vendedor na <strong>RecomendaLeads</strong> está pronto. Use seu e-mail e a senha que você criou pra entrar no painel.
          </p>
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${linkLogin}" style="display:inline-block;background:${VERDE};color:#fff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 30px;border-radius:10px;">Acessar meu painel →</a>
          </div>
          <div style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:18px 20px;margin:0 0 10px;">
            <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;">Seu link pra convidar outro vendedor</p>
            <p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:#374151;">Quem se cadastrar por esse link já entra vinculado a você — a comissão dele soma com a sua automaticamente, em toda venda que ele fechar.</p>
            <p style="margin:0;font-size:14px;word-break:break-all;"><a href="${linkConvite}" style="color:${AZUL};">${linkConvite}</a></p>
          </div>
          <p style="margin:0;font-size:14px;line-height:1.6;color:#6b7280;">
            Qualquer dúvida, é só responder este e-mail.<br>— Equipe RecomendaLeads
          </p>
        </td></tr>
        <tr><td style="background:#f8fafc;padding:16px 32px;text-align:center;font-size:12px;color:#9ca3af;">
          RecomendaLeads · A terceira onda das vendas
        </td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;
}

async function enviarBoasVindasVendedor({ nome, email, vendedorId, req }) {
  const base = (req && urlBase(req)) || process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
  const linkLogin = `${base}/admin`;
  const linkConvite = `${base}/vendedor/cadastro?principal=${encodeURIComponent(vendedorId)}`;
  const html = emailBoasVindasVendedorHtml({ nome, linkLogin, linkConvite });
  const texto = `Bem-vindo(a), ${nome}!\n\nSeu cadastro de vendedor na RecomendaLeads está pronto.\n\nAcesse: ${linkLogin}\n\nSeu link pra convidar outro vendedor (a comissão dele soma com a sua automaticamente): ${linkConvite}\n\n— Equipe RecomendaLeads`;
  return enviarEmail({ para: email, assunto: '🎉 Bem-vindo(a) à RecomendaLeads — seu link de vendedor', html, texto });
}

async function enviarBoasVindasCliente({ nomeEmpresa, emailLogin, senha, req }) {
  const base = (req && urlBase(req)) || process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
  const linkLogin = `${base}/login`;
  const html = emailBoasVindasHtml({ nomeEmpresa, emailLogin, senha, linkLogin });
  const texto = `Bem-vindo(a), ${nomeEmpresa}!\n\nSua conta na RecomendaLeads já está criada.\n\nLogin: ${emailLogin}\n${senha ? `Senha provisória: ${senha}\n` : 'Use a senha que você definiu no cadastro.\n'}Acesse: ${linkLogin}\n\nPróximos passos: ${senha ? 'troque a senha, ' : ''}conecte seu WhatsApp, configure o prêmio e comece a recomendar.\n\n— Equipe RecomendaLeads`;
  return enviarEmail({ para: emailLogin, assunto: '🎉 Bem-vindo(a) à RecomendaLeads — seus dados de acesso', html, texto });
}

app.get('/minha-whatsapp', exigirLoginEmpresa, async (req, res) => {
  try {
    const e = req.empresaLogin;
    const conectado = !!(e.zapiInstanceId && e.zapiToken);
    res.json({
      ok: true,
      conectado,
      whatsappTipo: e.whatsappTipo || 'zapi',
      // Nunca devolvemos o token cheio — só uma confirmação de que existe.
      zapiInstanceId: e.zapiInstanceId || '',
      temToken: !!e.zapiToken,
      temClientToken: !!e.zapiClientToken,
      webhookUrl: `${urlBase(req)}/webhook/${e.id}`,
      // API Oficial (Meta Cloud API)
      oficialPhoneId: e.oficialPhoneId || '',
      oficialWabaId: e.oficialWabaId || '',
      temOficialToken: !!e.oficialToken,
      temOficialVerifyToken: !!e.oficialVerifyToken,
      temOficialAppSecret: !!e.oficialAppSecret,
      oficialTemplateRecomendado: e.oficialTemplateRecomendado || '',
      oficialTemplateInsistencia: e.oficialTemplateInsistencia || '',
      oficialTemplateFollowupCliente: e.oficialTemplateFollowupCliente || '',
      oficialTemplateConvite: e.oficialTemplateConvite || '',
      oficialTemplateAvisoInterno: e.oficialTemplateAvisoInterno || '',
      oficialConectado: !!(e.oficialPhoneId && e.oficialToken),
      oficialWebhookUrl: `${urlBase(req)}/webhook-oficial/${e.id}`
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-whatsapp', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const { zapiInstanceId, zapiToken, zapiClientToken } = req.body;
    if (!zapiInstanceId || !zapiToken) {
      return res.status(400).json({ ok: false, erro: 'Informe ao menos o Instance ID e o Token da Z-API' });
    }

    // Ao cadastrar credenciais Z-API, a empresa passa a operar em modo 'zapi'.
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({
      whatsappTipo: 'zapi',
      zapiInstanceId: String(zapiInstanceId).trim(),
      zapiToken: String(zapiToken).trim(),
      zapiClientToken: zapiClientToken ? String(zapiClientToken).trim() : null
    }, { merge: true });

    res.json({
      ok: true,
      conectado: true,
      webhookUrl: `${urlBase(req)}/webhook/${req.empresaLogin.id}`
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// EVOLUTION (iFinZap) — teste de envio pra travar o formato exato da API
// ============================================================
// O corpo do sendText do Evolution muda entre versões. Este teste manda DE VERDADE
// pela instância do cliente (iFinZap) e devolve a resposta crua + qual formato
// funcionou, pra a gente construir o canal completo já certo. A apikey vem do painel.
app.post('/minha-evolution/testar', exigirLoginEmpresa, exigirGestor, exigirEvolutionLiberado, async (req, res) => {
  try {
    let { url, instance, apikey, numero } = req.body || {};
    // Campo vazio = usa o que já está salvo pra esta empresa.
    const salvo = req.empresaLogin || {};
    url = String(url || salvo.evolutionUrl || '').trim().replace(/\/+$/, '');
    instance = String(instance || salvo.evolutionInstance || '').trim();
    apikey = String(apikey || salvo.evolutionApikey || '').trim();
    const num = numeroEvolution(numero);
    if (!/^https?:\/\//i.test(url) || !instance || !apikey) {
      return res.status(400).json({ ok: false, erro: 'Preencha a URL (com https://), a instância e a apikey.' });
    }
    if (num.length < 10) return res.status(400).json({ ok: false, erro: 'Número inválido — use DDD + número (com 55).' });

    const headers = { 'Content-Type': 'application/json', apikey };
    const texto = `🧪 Teste Evolution (iFinZap) — ${new Date().toLocaleTimeString('pt-BR')}`;
    const out = { instance, numeroEnviado: num };

    // Estado da conexão da instância (não derruba o teste se falhar).
    try {
      const st = await axios.get(`${url}/instance/connectionState/${encodeURIComponent(instance)}`, { headers, timeout: 8000 });
      out.estadoConexao = (st.data && st.data.instance && st.data.instance.state) || st.data;
    } catch (e) { out.estadoConexao = { erro: e.response?.status || e.message }; }

    // Mesmo caminho do robô (evoEnviarTexto): mesmo formato, mesmo 55 automático.
    try {
      const r = await evoEnviarTexto({ url, instance, apikey }, num, texto);
      out.formatoUsado = _evoFormatoAntigo[url] ? 'textMessage.text' : 'text (topo)';
      out.httpStatus = r.status; out.resposta = r.data; out.aceitou = true;
    } catch (e) {
      out.aceitou = false;
      out.ultimoErro = { status: e.response?.status || 0, resposta: e.response?.data || e.message };
      if (/"exists"\s*:\s*false/.test(JSON.stringify(e.response?.data || ''))) out.ultimoErro.dica = 'Esse número não tem WhatsApp (confira o DDD).';
    }
    return res.json({ ok: true, resultado: out });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});


// O Evolution fica ESCONDIDO de todo mundo: só aparece e só funciona no painel
// das empresas que o dono da plataforma liberou no /admin (evolutionLiberado).
function exigirEvolutionLiberado(req, res, next) {
  if (!req.empresaLogin || !req.empresaLogin.evolutionLiberado) return res.status(404).json({ ok: false, erro: 'Não encontrado.' });
  next();
}

// Salva as credenciais do Evolution e passa a empresa pro modo 'evolution'.
// apikey em branco = mantém a já salva. Confere a conexão antes de salvar.
app.post('/minha-whatsapp/evolution', exigirLoginEmpresa, exigirGestor, exigirEvolutionLiberado, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const atual = req.empresaLogin || {};
    const url = String((req.body && req.body.url) || atual.evolutionUrl || '').trim().replace(/\/+$/, '');
    const instance = String((req.body && req.body.instance) || atual.evolutionInstance || '').trim();
    const apikey = String((req.body && req.body.apikey) || atual.evolutionApikey || '').trim();
    if (!/^https?:\/\//i.test(url) || !instance || !apikey) {
      return res.status(400).json({ ok: false, erro: 'Preencha a URL do servidor (com https://), a instância e a apikey.' });
    }
    const cfg = { url, instance, apikey };
    const st = await evoEstadoConexao(cfg);
    if (!st.estado) {
      return res.status(400).json({ ok: false, erro: `O servidor Evolution não respondeu com essas credenciais. Confira a URL, o nome da instância e a apikey. (${st.erro || 'sem resposta'})` });
    }
    const token = atual.evolutionWebhookToken || crypto.randomBytes(16).toString('hex');
    const upd = { evolutionUrl: url, evolutionInstance: instance, evolutionApikey: apikey, evolutionWebhookToken: token, whatsappTipo: 'evolution' };
    // Lembra o canal anterior pra o botão "Voltar ao canal anterior".
    if (atual.whatsappTipo && atual.whatsappTipo !== 'evolution') upd.whatsappTipoAnterior = atual.whatsappTipo;
    await EMPRESAS_COL().doc(req.empresaLogin.id).set(upd, { merge: true });
    try { delete _numeroConectadoCache[req.empresaLogin.id]; } catch (e) {}
    res.json({ ok: true, estado: st.estado, webhookUrl: `${urlBase(req)}/webhook-evolution/${req.empresaLogin.id}?t=${token}` });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Aponta o webhook da instância pro RecomendaLeads. ⚠️ O Evolution tem 1 webhook
// por instância — se a instância também é usada por outro sistema (ex.: o próprio
// iFinZap), ele deixa de receber as mensagens. Por isso é um botão separado.
app.post('/minha-whatsapp/evolution/webhook', exigirLoginEmpresa, exigirGestor, exigirEvolutionLiberado, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const cfg = evolutionDaEmpresa(empresa);
    if (!cfg || !empresa.evolutionWebhookToken) return res.status(400).json({ ok: false, erro: 'Salve as credenciais do Evolution primeiro.' });
    const url = `${urlBase(req)}/webhook-evolution/${empresa.id}?t=${empresa.evolutionWebhookToken}`;
    const events = ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE'];
    const opts = { headers: evoHeaders(cfg), timeout: 15000 };
    const rota = `${cfg.url}/webhook/set/${encodeURIComponent(cfg.instance)}`;
    try {
      const r = await axios.post(rota, { webhook: { enabled: true, url, webhookByEvents: false, webhookBase64: false, events } }, opts);
      return res.json({ ok: true, webhookUrl: url, resposta: r.data });
    } catch (e) {
      if (!(e.response && e.response.status === 400)) throw e;
      const r = await axios.post(rota, { enabled: true, url, webhook_by_events: false, webhook_base64: false, events }, opts);
      return res.json({ ok: true, webhookUrl: url, resposta: r.data });
    }
  } catch (err) {
    res.status(500).json({ ok: false, erro: (err.response && JSON.stringify(err.response.data || '').slice(0, 300)) || err.message });
  }
});

// Sai do Evolution e volta pro canal que a empresa usava antes (Oficial/Z-API).
// Não apaga as credenciais — dá pra religar depois só clicando em salvar.
app.post('/minha-whatsapp/evolution/desligar', exigirLoginEmpresa, exigirGestor, exigirEvolutionLiberado, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const voltarPara = req.empresaLogin.whatsappTipoAnterior || 'zapi';
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ whatsappTipo: voltarPara }, { merge: true });
    try { delete _numeroConectadoCache[req.empresaLogin.id]; } catch (e) {}
    res.json({ ok: true, whatsappTipo: voltarPara });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// WHATSAPP DA EMPRESA — API Oficial (Meta Cloud API)
// ============================================================
// O cliente cria o app/WABA na Meta, cola aqui o Phone Number ID + token
// permanente + um verify token (que ele escolhe). A URL de webhook oficial
// (única por empresa) é mostrada pra ele configurar no app da Meta.
app.post('/minha-whatsapp/oficial', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const { oficialPhoneId, oficialToken, oficialVerifyToken, oficialWabaId, oficialAppSecret, oficialTemplateRecomendado,
      oficialTemplateInsistencia, oficialTemplateFollowupCliente, oficialTemplateConvite, oficialTemplateAvisoInterno } = req.body;

    // Campos "já salvos" (Token, Verify Token, App Secret) podem vir VAZIOS do painel —
    // ele mostra "já salvo — preencha para trocar". Nesse caso, MANTÉM o valor gravado
    // em vez de exigir re-colar. Assim dá pra mudar só o nome do template (ou o WABA)
    // sem precisar colar de novo o token permanente. Mesma ideia pro WABA e o template
    // (não apaga se vier vazio).
    const snapAtual = await EMPRESAS_COL().doc(req.empresaLogin.id).get();
    const atual = snapAtual.exists ? snapAtual.data() : {};
    const tokenFinal = (oficialToken && String(oficialToken).trim()) || atual.oficialToken || '';
    const verifyFinal = (oficialVerifyToken && String(oficialVerifyToken).trim()) || atual.oficialVerifyToken || '';
    const appSecretFinal = (oficialAppSecret && String(oficialAppSecret).trim()) || atual.oficialAppSecret || null;

    if (!oficialPhoneId || !tokenFinal || !verifyFinal) {
      return res.status(400).json({ ok: false, erro: 'Informe Phone Number ID, Token e Verify Token (Token e Verify Token podem ficar em branco se já estiverem salvos).' });
    }

    // Ao cadastrar credenciais oficiais, a empresa passa a operar em modo 'oficial'.
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({
      whatsappTipo: 'oficial',
      oficialPhoneId: String(oficialPhoneId).trim(),
      oficialToken: tokenFinal,
      oficialVerifyToken: verifyFinal,
      oficialWabaId: (oficialWabaId && String(oficialWabaId).trim()) || atual.oficialWabaId || null,
      oficialAppSecret: appSecretFinal,
      // NOTA (múltiplas ofertas — Fase 1): estes 4 templates ainda gravam aqui, no
      // topo do doc, compartilhados — só passam a ser por oferta quando esta tela
      // (e as demais de mensagens/prêmios) forem religadas ao endpoint por oferta,
      // numa próxima etapa. Enquanto isso, editar aqui sempre afeta a oferta padrão.
      oficialTemplateRecomendado: (oficialTemplateRecomendado && String(oficialTemplateRecomendado).trim()) || atual.oficialTemplateRecomendado || null,
      oficialTemplateInsistencia: (oficialTemplateInsistencia != null ? String(oficialTemplateInsistencia).trim() : (atual.oficialTemplateInsistencia || '')) || null,
      oficialTemplateFollowupCliente: (oficialTemplateFollowupCliente != null ? String(oficialTemplateFollowupCliente).trim() : (atual.oficialTemplateFollowupCliente || '')) || null,
      oficialTemplateConvite: (oficialTemplateConvite != null ? String(oficialTemplateConvite).trim() : (atual.oficialTemplateConvite || '')) || null,
      oficialTemplateAvisoInterno: (oficialTemplateAvisoInterno != null ? String(oficialTemplateAvisoInterno).trim() : (atual.oficialTemplateAvisoInterno || '')) || null,
      // Limpa o número que sobrou de sessão Z-API antiga (numeroConectado) pra o
      // link/painel não mostrar número torto — no modo oficial o número vem da Meta.
      configuracao: { numeroConectado: '', numeroDetectado: '' }
    }, { merge: true });
    // Zera o cache em memória do número (senão o valor antigo persiste até expirar).
    try { delete _numeroConectadoCache[req.empresaLogin.id]; } catch (e) {}

    res.json({
      ok: true,
      conectado: true,
      webhookUrl: `${urlBase(req)}/webhook-oficial/${req.empresaLogin.id}`
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Modelo "você dona a Z-API": o admin provisiona a instância da empresa e o
// cliente só ESCANEIA o QR no painel. Estes endpoints falam com a Z-API usando
// as credenciais da própria empresa (sem fallback pro número global).
function zapiCfgDaEmpresaLogin(e) {
  if (!e || !e.zapiInstanceId || !e.zapiToken) return null;
  return { instanceId: e.zapiInstanceId, token: e.zapiToken, clientToken: e.zapiClientToken || '' };
}

app.get('/minha-whatsapp/status', exigirLoginEmpresa, async (req, res) => {
  // Modo API Oficial (Meta): "conectado" = credenciais válidas. Confirma buscando
  // o número real na Meta (display_phone_number). Não depende de Z-API nenhuma.
  if (req.empresaLogin.whatsappTipo === 'oficial') {
    try {
      const empresa = await getEmpresaById(req.empresaLogin.id);
      const oficial = oficialDaEmpresa(empresa);
      if (!oficial) return res.json({ ok: true, provisionado: false, conectado: false, canal: 'oficial' });
      const numero = await getNumeroOficial(oficial);
      return res.json({ ok: true, provisionado: false, conectado: !!numero, canal: 'oficial', numero: numero || null });
    } catch (e) {
      return res.json({ ok: true, provisionado: false, conectado: false, canal: 'oficial', erro: e.message });
    }
  }
  if (req.empresaLogin.whatsappTipo === 'evolution') {
    const cfg = evolutionDaEmpresa(req.empresaLogin);
    if (!cfg) return res.json({ ok: true, provisionado: false, conectado: false, canal: 'evolution', erro: 'Evolution sem credenciais salvas.' });
    const st = await evoEstadoConexao(cfg);
    return res.json({ ok: true, provisionado: true, conectado: st.estado === 'open', canal: 'evolution', estado: st.estado, erro: st.estado ? null : st.erro });
  }
  // Instância própria da empresa ou, na falta dela, a Z-API global (caso PDN).
  // `provisionado` só é true quando a empresa tem instância PRÓPRIA — assim o
  // painel oferece o QR apenas para quem realmente pode escanear; quem roda no
  // número global (gerido pela equipe) vê só o status real de conexão.
  const propria = zapiCfgDaEmpresaLogin(req.empresaLogin);
  const cfg = propria || (ZAPI_GLOBAL.instanceId && ZAPI_GLOBAL.token ? ZAPI_GLOBAL : null);
  if (!cfg) return res.json({ ok: true, provisionado: false, conectado: false });
  try {
    const resp = await axios.get(`${zapiBaseUrl(cfg)}/status`, { headers: zapiHeaders(cfg) });
    const data = resp.data || {};
    const conectado = !!(data.connected || data.smartphoneConnected);
    res.json({ ok: true, provisionado: !!propria, conectado });
  } catch (err) {
    res.json({ ok: true, provisionado: !!propria, conectado: false, erro: err.response?.data?.error || err.message });
  }
});

app.get('/minha-whatsapp/qr', exigirLoginEmpresa, async (req, res) => {
  if (req.empresaLogin.whatsappTipo === 'evolution') {
    const evo = evolutionDaEmpresa(req.empresaLogin);
    if (!evo) return res.json({ ok: false, erro: 'Salve as credenciais do Evolution primeiro.' });
    try {
      const st = await evoEstadoConexao(evo);
      if (st.estado === 'open') return res.json({ ok: true, conectado: true });
      const r = await axios.get(`${evo.url}/instance/connect/${encodeURIComponent(evo.instance)}`, { headers: evoHeaders(evo), timeout: 15000 });
      const d = r.data || {};
      const qr = d.base64 || (d.qrcode && d.qrcode.base64) || null;
      if (qr) return res.json({ ok: true, qr: qr.startsWith('data:') ? qr : `data:image/png;base64,${qr}` });
      return res.json({ ok: false, erro: 'O Evolution não devolveu QR Code agora. Tente de novo em instantes.' });
    } catch (e) {
      return res.json({ ok: false, erro: (e.response && JSON.stringify(e.response.data || '').slice(0, 200)) || e.message });
    }
  }
  const cfg = zapiCfgDaEmpresaLogin(req.empresaLogin);
  if (!cfg) return res.json({ ok: false, provisionado: false, erro: 'WhatsApp ainda não provisionado para esta conta.' });
  try {
    const resp = await axios.get(`${zapiBaseUrl(cfg)}/qr-code/image`, { headers: zapiHeaders(cfg) });
    const data = resp.data || {};
    if (data.connected) return res.json({ ok: true, conectado: true });
    if (data.value) return res.json({ ok: true, qr: data.value });
    res.json({ ok: false, erro: data.error || 'QR indisponível no momento.' });
  } catch (err) {
    // Z-API costuma responder erro quando já está conectado.
    res.json({ ok: false, erro: err.response?.data?.error || err.message });
  }
});

// ============================================================
// CAIXA DE ENTRADA DO WHATSAPP — conversas da empresa logada
// ============================================================

// Lista as conversas (resumo) da empresa, mais recentes primeiro.
app.get('/minha-conversas', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await CONVERSAS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    let conversas = [];
    snap.forEach(d => conversas.push({ id: d.id, ...d.data() }));

    // Rede de lojas: filtro por oferta — usuário preso a uma loja (ofertaId no
    // próprio login) SEMPRE vê só a dele, mesmo que peça outra por engano;
    // matriz pode filtrar por qualquer loja via ?oferta= (ex.: veio do CRM
    // editando uma oferta específica), ou ver tudo sem o parâmetro.
    const ofertaFiltro = (req.usuario && req.usuario.ofertaId) || (req.query && req.query.oferta) || null;
    if (ofertaFiltro) {
      conversas = conversas.filter(c => c.ofertaId === ofertaFiltro);
    }

    // Atendente (não-gestor) — em ordem de prioridade:
    // 1) Já foi assumida (atendenteId setado, via /pausar, /enviar, /enviar-midia
    //    ou /transferir) — só o dono vê, ponto final, não importa quem o rodízio
    //    tinha chamado antes.
    // 2) Ainda não foi assumida, mas o rodízio já escolheu UM atendente específico
    //    pra avisar (atendenteAtribuidoId, em avisarAtendenteRevezamento) — só esse
    //    escolhido vê (senão o rodízio vira decoração: todo mundo vê e qualquer um
    //    pega, ignorando quem foi chamado). Se não responder a tempo, escala pro
    //    próximo e a visibilidade acompanha automaticamente.
    // 3) Nem foi assumida nem tem rodízio rolando — visível pra todo mundo, pra
    //    poder pegar livremente.
    // Gestor sempre vê tudo, sem filtro.
    if (req.papel !== 'gestor' && req.usuario) {
      conversas = conversas.filter(c => {
        if (c.atendenteId) return c.atendenteId === req.usuario.id;
        if (c.atendenteAtribuidoId) return c.atendenteAtribuidoId === req.usuario.id;
        return true;
      });
    } else if (req.query.atendenteId) {
      // Gestor pode "ver como" um atendente específico (um de cada vez), mesmo
      // filtro que já existe em GET /minha-leads.
      conversas = conversas.filter(c => c.atendenteId === req.query.atendenteId);
    }
    conversas.sort((a, b) => new Date(b.ultimaEm || 0) - new Date(a.ultimaEm || 0));
    res.json({ ok: true, conversas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Alarme de atendimento (CRM/Configurar): lê SÓ as conversas que pediram
// atendente, em vez da lista inteira a cada poucos segundos — a lista inteira
// em polling estourava a cota diária de leituras do Firestore.
app.get('/minha-conversas/pendentes', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await CONVERSAS_COL()
      .where('empresaId', '==', req.empresaLogin.id)
      .where('precisaAtendente', '==', true)
      .get();
    let conversas = [];
    snap.forEach(d => conversas.push({ id: d.id, ...d.data() }));
    const ofertaFiltro = (req.usuario && req.usuario.ofertaId) || null;
    if (ofertaFiltro) conversas = conversas.filter(c => c.ofertaId === ofertaFiltro);
    if (req.papel !== 'gestor' && req.usuario) {
      conversas = conversas.filter(c => {
        if (c.atendenteId) return c.atendenteId === req.usuario.id;
        if (c.atendenteAtribuidoId) return c.atendenteAtribuidoId === req.usuario.id;
        return true;
      });
    }
    res.json({ ok: true, conversas: conversas.map(c => ({ telefone: c.telefone, precisaAtendente: true, atendenteAtribuidoId: c.atendenteAtribuidoId || null })) });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Filtro "por campanha" em Conversas — deixa ver só as conversas que vieram de
// UM disparo em massa específico (mesmo template/script), em vez de tudo
// misturado. Lista leve (sem os contatos) pra popular o seletor; qualquer
// usuário logado pode ver (mesmo nível de acesso de /minha-conversas).
app.get('/minha-conversas/campanhas', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await DISPAROS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const campanhas = [];
    snap.forEach(d => { const x = d.data(); campanhas.push({ id: d.id, template: x.template, total: x.total, criadoEm: x.criadoEm }); });
    campanhas.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, campanhas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Telefones de UMA campanha específica (pra filtrar a lista de conversas no
// front). Só os dígitos, já dedup — a lista de contatos do disparo pode ter
// nome/params junto, aqui só interessa quem faz parte dessa campanha.
app.get('/minha-conversas/campanhas/:id/telefones', exigirLoginEmpresa, async (req, res) => {
  try {
    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Campanha não encontrada' });
    }
    const telefones = [...new Set((doc.data().contatos || []).map(c => soDigitos(c.telefone || '')).filter(Boolean))];
    res.json({ ok: true, telefones });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Preenche o papel (Cliente/Recomendado) das conversas que já existiam antes
// dessa marcação existir — cruza com as sessões (sessoes = cliente,
// sessoes_recomendado = recomendado) pra descobrir quem é quem. Rodar uma vez
// é suficiente; conversas que já têm papel não são mexidas.
app.post('/minha-conversas/backfill-papel', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const empresaId = req.empresaLogin.id;
    const snap = await CONVERSAS_COL().where('empresaId', '==', empresaId).get();
    let atualizados = 0;
    for (const doc of snap.docs) {
      const data = doc.data();
      if (data.papel || !data.telefone) continue;
      const chave = empresaId === EMPRESA_ID_PDN ? data.telefone : `${empresaId}__${data.telefone}`;
      const [sRec, sCli] = await Promise.all([
        SESSOES_RECOMENDADO_COL().doc(chave).get(),
        SESSOES_COL().doc(chave).get()
      ]);
      let papel = null;
      if (sRec.exists) papel = 'recomendado';
      else if (sCli.exists) papel = 'cliente';
      if (papel) { await doc.ref.set({ papel }, { merge: true }); atualizados++; }
    }
    res.json({ ok: true, atualizados, total: snap.size });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Rede de lojas: um atendente preso a uma loja só pode ver/mexer nas conversas
// da PRÓPRIA loja. Sem trava, ele acessava qualquer conversa da empresa via
// telefone direto (as rotas abaixo não filtravam por ofertaId, só empresaId).
// Não é loja-locked (ofertaId vazio) => acessa tudo, igual sempre foi.
async function podeAcessarConversaDaLoja(req, telefone) {
  if (!req.usuario || !req.usuario.ofertaId) return true;
  const chave = `${req.empresaLogin.id}__${telefone}`;
  const snap = await CONVERSAS_COL().doc(chave).get();
  const conv = snap.exists ? snap.data() : {};
  return conv.ofertaId === req.usuario.ofertaId;
}

// Mensagens de uma conversa (e marca como lida).
app.get('/minha-conversas/:telefone/mensagens', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const chave = `${req.empresaLogin.id}__${telefone}`;
    const snap = await MENSAGENS_CHAT_COL().where('chaveConversa', '==', chave).get();
    const mensagens = [];
    snap.forEach(d => mensagens.push({ id: d.id, ...d.data() }));
    mensagens.sort((a, b) => new Date(a.criadoEm || 0) - new Date(b.criadoEm || 0));
    // Marca como lida — MAS não tira mais o alerta "precisa atendente" só por abrir
    // (só de olhar, sem assumir de verdade). O alarme (som/piscar) e o revezamento
    // continuam até alguém clicar "Assumir" ou mandar mensagem (endpoints /pausar e
    // /enviar), que aí sim zeram precisaAtendente junto com botPausado.
    await CONVERSAS_COL().doc(chave).set({ naoLidas: 0 }, { merge: true }).catch(() => {});
    const conv = await CONVERSAS_COL().doc(chave).get().then(d => d.exists ? d.data() : {}).catch(() => ({}));
    res.json({ ok: true, mensagens, botPausado: !!conv.botPausado, atendenteNome: conv.atendenteNome || null });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Acha o lead (recomendado) ligado a este telefone, pra Conversas mostrar/mudar a
// etapa do Kanban direto da conversa (sem precisar ir no CRM arrastar o card).
app.get('/minha-conversas/:telefone/lead', exigirLoginEmpresa, async (req, res) => {
  try {
    if (!(await podeAcessarConversaDaLoja(req, req.params.telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id };
    let lead = null;
    await tenantContext.run(contexto, async () => { lead = await acharLeadRecPorTelefone(req.params.telefone); });
    const etapas = (empresa.etapasKanban && empresa.etapasKanban.length) ? empresa.etapasKanban : EMPRESA_PADRAO.etapasKanban;
    res.json({ ok: true, lead: lead ? { id: lead.id, etapa: lead.etapa || null } : null, etapas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lista os templates APROVADOS na Meta pra essa empresa, com o TEXTO real (não
// só o nome) — pra usar num disparo individual direto de dentro da conversa
// (ex.: reabrir uma janela de 24h fechada, ou puxar assunto com quem nunca
// respondeu). Cacheia 10min por WABA — a lista de templates muda pouco.
const _todosTemplatesCache = {};
app.get('/minha-templates', exigirLoginEmpresa, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') return res.json({ ok: true, templates: [] });
    const oficial = oficialDaEmpresa(empresa);
    if (!oficial || !oficial.wabaId || !oficial.token) return res.json({ ok: true, templates: [] });

    const cacheKey = oficial.wabaId;
    const cache = _todosTemplatesCache[cacheKey];
    if (cache && (Date.now() - cache.em) < 10 * 60 * 1000) return res.json({ ok: true, templates: cache.templates });

    const resp = await axios.get(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${oficial.wabaId}/message_templates`,
      { params: { limit: 250 }, headers: { Authorization: `Bearer ${oficial.token}` }, timeout: 8000 }
    );
    const arr = (resp.data && resp.data.data) || [];
    const templates = arr
      .filter(t => String(t.status || '').toUpperCase() === 'APPROVED')
      .map(t => {
        const body = (t.components || []).find(c => String(c.type || '').toUpperCase() === 'BODY');
        const texto = (body && body.text) || '';
        const nums = (texto.match(/\{\{\s*(\d+)\s*\}\}/g) || []).map(m => parseInt(m.replace(/\D/g, ''), 10));
        const variaveis = nums.length ? Math.max(...nums) : 0;
        const header = (t.components || []).find(c => String(c.type || '').toUpperCase() === 'HEADER');
        const headerFormat = header ? String(header.format || 'TEXT').toUpperCase() : null;
        return { name: t.name, categoria: String(t.category || '').toLowerCase(), idioma: t.language || '', texto, variaveis, headerFormat };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    _todosTemplatesCache[cacheKey] = { templates, em: Date.now() };
    res.json({ ok: true, templates });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.response ? JSON.stringify(err.response.data).slice(0, 200) : err.message });
  }
});

// Dispara um template ESCOLHIDO NA HORA direto pra uma conversa (disparo
// individual, diferente do disparo em massa) — serve pra reabrir a janela de
// 24h já fechada, ou puxar assunto com quem nunca respondeu. Mesmo padrão de
// "assume o atendimento" do /enviar (texto livre).
app.post('/minha-conversas/:telefone/enviar-template', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Escolha um template.' });
    const params = Array.isArray(req.body && req.body.params) ? req.body.params.map(x => String(x == null ? '' : x)) : [];
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });

    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') return res.status(400).json({ ok: false, erro: 'Disparo por template só funciona no modo API Oficial.' });
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa), oficial: oficialDaEmpresa(empresa) };
    let ok = false;
    await tenantContext.run(contexto, async () => {
      await pausarNumero(telefone); // assume o atendimento: bot para nesse contato
      ok = await sendTemplate(telefone, template, params);
    });
    if (!ok) return res.status(400).json({ ok: false, erro: 'A Meta recusou o envio — confira o template e as variáveis.' });

    const atendenteId = (req.usuario && req.usuario.id) || null;
    const nomeAt = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    await CONVERSAS_COL().doc(`${req.empresaLogin.id}__${telefone}`).set({ botPausado: true, atendenteId, atendenteNome: nomeAt, atendenteEm: new Date().toISOString(), precisaAtendente: false }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Envia uma mensagem manual e pausa o bot para esse contato.
app.post('/minha-conversas/:telefone/enviar', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const mensagem = (req.body && req.body.mensagem || '').trim();
    if (!mensagem) return res.status(400).json({ ok: false, erro: 'Mensagem vazia' });
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });

    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    let resultado = null;
    await tenantContext.run(contexto, async () => {
      await pausarNumero(telefone);              // assume o atendimento: bot para nesse contato
      resultado = await sendText(telefone, mensagem); // envia e já registra a mensagem
    });
    // sendText pode falhar de verdade (ex.: fora da janela de 24h, número novo que
    // nunca falou com a gente) — sem checar o retorno, o painel dizia "enviado" mesmo
    // quando não saiu nada, e o atendente só descobria quando o cliente "sumia".
    if (!resultado || !resultado.ok) {
      const dica = empresa.whatsappTipo === 'oficial'
        ? 'Falha ao enviar — se for a primeira mensagem pra esse número (ou fizer mais de 24h que ele não fala com você), use um template.'
        : 'Falha ao enviar — confira se o número está certo e tente de novo.';
      return res.status(400).json({ ok: false, erro: (resultado && resultado.erro) || dica });
    }
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const nomeAt = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    await CONVERSAS_COL().doc(`${req.empresaLogin.id}__${telefone}`).set({ botPausado: true, atendenteId, atendenteNome: nomeAt, atendenteEm: new Date().toISOString(), precisaAtendente: false }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Envia mídia (imagem/áudio/vídeo/documento) manualmente — o atendente sobe o
// arquivo via /minha-conversas/upload e este endpoint despacha pro canal certo,
// igual o /enviar faz com texto (assume o atendimento).
app.post('/minha-conversas/:telefone/enviar-midia', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const { tipo, url, caption, fileName, extension } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, erro: 'Sem arquivo — faça o upload primeiro.' });
    if (!['imagem', 'audio', 'video', 'documento'].includes(tipo)) {
      return res.status(400).json({ ok: false, erro: 'Tipo de mídia inválido' });
    }
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });

    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    await tenantContext.run(contexto, async () => {
      await pausarNumero(telefone); // assume o atendimento: bot para nesse contato
      if (tipo === 'imagem') await sendImage(telefone, url, caption || '');
      else if (tipo === 'audio') await sendAudio(telefone, url);
      else if (tipo === 'video') await sendVideo(telefone, url, caption || '');
      else await sendDocument(telefone, url, fileName || 'arquivo', extension || '');
    });
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const nomeAt = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    await CONVERSAS_COL().doc(`${req.empresaLogin.id}__${telefone}`).set({ botPausado: true, atendenteId, atendenteNome: nomeAt, atendenteEm: new Date().toISOString(), precisaAtendente: false }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Agenda um lembrete de retorno pra ESTA conversa (ex.: "cliente pediu pra ligar
// mais tarde"). Notifica só o PRÓPRIO atendente que agendou (não é revezamento —
// é o dono do compromisso) na hora escolhida, via WhatsApp + o alarme do painel.
app.post('/minha-conversas/:telefone/agendar-retorno', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const quando = req.body && req.body.quando; // ISO datetime (local do navegador)
    const mensagem = (req.body && req.body.mensagem) ? String(req.body.mensagem).trim() : '';
    if (!quando || isNaN(new Date(quando).getTime())) return res.status(400).json({ ok: false, erro: 'Data/hora inválida' });
    if (new Date(quando).getTime() <= Date.now()) return res.status(400).json({ ok: false, erro: 'Escolha um horário no futuro' });
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const atendenteNome = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    const chave = `${req.empresaLogin.id}__${telefone}`;
    await CONVERSAS_COL().doc(chave).set({ lembreteRetorno: { quando, atendenteId, atendenteNome, mensagem } }, { merge: true });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id };
    await tenantContext.run(contexto, async () => {
      await criarAgendamento({
        tipo: 'lembrete_retorno_atendente',
        executarEm: quando,
        dados: { telefone, atendenteId, atendenteNome, mensagem }
      });
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cancela o lembrete agendado. Não precisa apagar da coleção de agendamentos —
// o executor checa `lembreteRetorno` antes de notificar, então limpar aqui basta.
app.post('/minha-conversas/:telefone/cancelar-lembrete', exigirLoginEmpresa, async (req, res) => {
  try {
    if (!(await podeAcessarConversaDaLoja(req, req.params.telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const chave = `${req.empresaLogin.id}__${req.params.telefone}`;
    await CONVERSAS_COL().doc(chave).set({ lembreteRetorno: null }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Respostas rápidas ("/" no composer de Conversas) — compartilhadas pela equipe,
// qualquer atendente pode ver/editar (não é recurso só de gestor).
app.get('/minha-respostas-rapidas', exigirLoginEmpresa, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.empresaLogin.id).get();
    const lista = (doc.exists && doc.data().respostasRapidas) || [];
    res.json({ ok: true, respostas: lista });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-respostas-rapidas', exigirLoginEmpresa, async (req, res) => {
  try {
    const entrada = Array.isArray(req.body && req.body.respostas) ? req.body.respostas : [];
    const lista = entrada
      .map(r => ({
        atalho: String((r && r.atalho) || '').trim().toLowerCase().replace(/\s+/g, ''),
        texto: String((r && r.texto) || '').trim(),
        // Anexo opcional (imagem/vídeo/documento) — a resposta rápida pode mandar
        // mídia direto, não só texto. midiaTipo vem do upload (ver detectarTipoMidia).
        midiaUrl: (r && r.midiaUrl) ? String(r.midiaUrl).trim() : null,
        midiaTipo: (r && r.midiaTipo) ? String(r.midiaTipo).trim() : null
      }))
      .filter(r => r.atalho && (r.texto || r.midiaUrl)) // precisa ter texto OU mídia
      .slice(0, 200);
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ respostasRapidas: lista }, { merge: true });
    res.json({ ok: true, respostas: lista });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Devolve o atendimento ao robô (reativa o bot para o contato).
app.post('/minha-conversas/:telefone/devolver', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    await tenantContext.run(contexto, async () => { await despausarNumero(telefone); });
    await CONVERSAS_COL().doc(`${req.empresaLogin.id}__${telefone}`).set({ botPausado: false, atendenteId: null, atendenteNome: null, atendenteEm: null }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Pausa o bot para o contato SEM enviar mensagem (você assume o atendimento).
app.post('/minha-conversas/:telefone/pausar', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    await tenantContext.run(contexto, async () => { await pausarNumero(telefone); });
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const nomeAt = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    await CONVERSAS_COL().doc(`${req.empresaLogin.id}__${telefone}`).set({ botPausado: true, atendenteId, atendenteNome: nomeAt, atendenteEm: new Date().toISOString(), precisaAtendente: false }, { merge: true });
    res.json({ ok: true, atendenteNome: nomeAt });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Transfere a conversa pra outro atendente da equipe. Quem enxerga a conversa
// (o dono atual, ou o gestor vendo tudo) pode transferir — mesma regra de
// visibilidade do GET /minha-conversas.
app.post('/minha-conversas/:telefone/transferir', exigirLoginEmpresa, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const { atendenteId: novoId } = req.body || {};
    if (!novoId) return res.status(400).json({ ok: false, erro: 'Escolha pra quem transferir.' });
    if (!(await podeAcessarConversaDaLoja(req, telefone))) return res.status(404).json({ ok: false, erro: 'Conversa não encontrada' });
    const chave = `${req.empresaLogin.id}__${telefone}`;
    const ref = CONVERSAS_COL().doc(chave);
    const snap = await ref.get();
    const atual = snap.exists ? snap.data() : {};
    const souDono = atual.atendenteId && req.usuario && atual.atendenteId === req.usuario.id;
    if (req.papel !== 'gestor' && !souDono && atual.atendenteId) {
      return res.status(403).json({ ok: false, erro: 'Só o dono da conversa ou um gestor pode transferir.' });
    }
    const uDoc = await USUARIOS_COL().doc(novoId).get();
    if (!uDoc.exists || uDoc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Atendente de destino não encontrado' });
    }
    // Não deixa transferir pra alguém de outra loja (conversa ficaria órfã pro novo dono).
    if (atual.ofertaId && uDoc.data().ofertaId && uDoc.data().ofertaId !== atual.ofertaId) {
      return res.status(400).json({ ok: false, erro: 'Esse atendente é de outra loja.' });
    }
    await ref.set({ botPausado: true, atendenteId: novoId, atendenteNome: uDoc.data().nome || 'Atendente', atendenteEm: new Date().toISOString(), precisaAtendente: false }, { merge: true });
    res.json({ ok: true, atendenteNome: uDoc.data().nome || 'Atendente' });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Reset total do contato (zera sessões, agendamentos e conversa — igual "stop1",
// mas pelo painel, sem digitar comando nem vazar nada pro cliente).
app.post('/minha-conversas/:telefone/resetar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const telefone = req.params.telefone;
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
    await tenantContext.run(contexto, async () => { await resetarContato(telefone); });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/minha-config/faixa', exigirLoginEmpresa, exigirGestor, exigirEscopoOferta, async (req, res) => {
  try {
    const { quantidade, novaQuantidade, arquivo, link, texto, premio, ativa } = req.body;
    // 'campo' escolhe QUAL array de faixas edita — o do Funil Start (padrão) ou
    // o do Funil Não Cliente (presente diferente, próprio). Whitelist explícita
    // pra nunca deixar o body escrever num campo arbitrário da configuração.
    const campo = req.body.campo === 'faixasBonusNaoCliente' ? 'faixasBonusNaoCliente' : 'faixasBonus';
    const configuracao = req.empresaLogin.configuracao || { ...EMPRESA_PADRAO, nome: req.empresaLogin.nome };

    // Múltiplas ofertas: ?oferta=<id> edita as faixas DENTRO dessa oferta, não as
    // do topo (mesmo padrão do /minha-config?oferta=).
    const ofertaId = req.query && req.query.oferta;
    const usaOferta = req.empresaLogin.ofertasHabilitado && ofertaId && configuracao.ofertas && configuracao.ofertas[ofertaId];
    const alvo = usaOferta ? configuracao.ofertas[ofertaId] : configuracao;
    // Oferta nova ainda não tem faixasBonus salvo (POST /minha-ofertas só grava
    // nome/ativa) — a tela (GET /minha-config) mostra nesse caso o faixasBonus
    // do TOPO da própria empresa (herdado, spread não sobrescreve chave ausente),
    // e só cai no exemplo genérico se nem isso existir. O back precisa partir da
    // MESMA fonte, senão o find() abaixo procura a quantidade errada e a 1ª
    // edição de qualquer oferta nova sempre falha com 404 (era isso que ainda
    // estava quebrado: a correção anterior usava só o exemplo genérico, que pode
    // ter uma quantidade diferente da que a empresa já usa). Copia os itens (não
    // usa a referência direta) pra não mutar um array compartilhado.
    const faixasBase = configuracao[campo] || EMPRESA_PADRAO[campo];
    alvo[campo] = alvo[campo] || faixasBase.map(f => ({ ...f }));

    const faixa = alvo[campo].find(f => f.quantidade === quantidade);
    if (!faixa) {
      return res.status(404).json({ ok: false, erro: 'Faixa não encontrada para essa quantidade' });
    }
    if (arquivo !== undefined) faixa.arquivo = arquivo;
    if (link !== undefined) faixa.link = link;
    if (texto !== undefined) faixa.texto = texto;
    if (premio !== undefined) faixa.premio = premio;
    if (ativa !== undefined) faixa.ativa = !!ativa;
    if (novaQuantidade && novaQuantidade !== quantidade) {
      // Não pode ter duas etapas com o mesmo número de recomendações.
      if (alvo[campo].some(f => f !== faixa && f.quantidade === novaQuantidade)) {
        return res.status(400).json({ ok: false, erro: 'Já existe uma etapa com esse número de recomendações' });
      }
      faixa.quantidade = novaQuantidade;
    }

    // Mantém as etapas SEMPRE em ordem crescente de quantidade (o fluxo avança por ordem).
    alvo[campo].sort((a, b) => (a.quantidade || 0) - (b.quantidade || 0));

    if (usaOferta) {
      alvo.atualizadoEm = new Date().toISOString();
      configuracao.ofertas[ofertaId] = alvo;
      // Espelha no topo se for a oferta conectada ao WhatsApp.
      if (ofertaId === configuracao.ofertaAtivaPadrao) configuracao[campo] = alvo[campo];
    } else if (req.empresaLogin.ofertasHabilitado && configuracao.ofertaAtivaPadrao
      && configuracao.ofertas && configuracao.ofertas[configuracao.ofertaAtivaPadrao]) {
      // Editou o TOPO (CRM sem ?oferta): copia as faixas pra oferta padrão, que é
      // a que o robô aplica por cima do topo (ver o mesmo caso no POST /minha-config).
      const idPadrao = configuracao.ofertaAtivaPadrao;
      configuracao.ofertas[idPadrao] = {
        ...configuracao.ofertas[idPadrao],
        [campo]: configuracao[campo].map(f => ({ ...f })),
        atualizadoEm: new Date().toISOString()
      };
    }
    await EMPRESAS_COL().doc(req.empresaLogin.id).set({ configuracao }, { merge: true });
    res.json({ ok: true, faixa });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// LEADS ISOLADOS POR EMPRESA
// ============================================================

app.get('/minha-leads', exigirLoginEmpresa, async (req, res) => {
  try {
    let leads = await getLeadsPorEmpresa(req.empresaLogin.id);

    // Rede de lojas: usuário preso a uma loja só vê leads DAQUELA loja, mesmo
    // que peça outra por engano — mesmo padrão do GET /minha-conversas. Matriz
    // pode filtrar por qualquer loja via ?oferta=, ou ver tudo sem o parâmetro.
    const ofertaFiltro = (req.usuario && req.usuario.ofertaId) || (req.query && req.query.oferta) || null;
    if (ofertaFiltro) {
      leads = leads.filter(l => l.ofertaId === ofertaFiltro);
    }

    // Atendente (não-gestor): só vê leads sem dono (pra poder pegar) ou que ele
    // mesmo pegou — mesma regra das Conversas. Gestor vê tudo, sem filtro; o
    // parâmetro ?atendenteId=X deixa o gestor filtrar "um de cada" mesmo assim.
    if (req.papel !== 'gestor' && req.usuario) {
      leads = leads.filter(l => !l.atendenteId || l.atendenteId === req.usuario.id);
    } else if (req.query.atendenteId) {
      leads = leads.filter(l => l.atendenteId === req.query.atendenteId);
    }

    // Situação do disparo em massa mais recente de cada telefone — o CRM usa
    // isso pra destacar no card quem "📬 Não abriu", "😶 Não respondeu" ou
    // "🚫 Não quer mais", sem precisar abrir o relatório de disparo.
    const situacaoDisparoPorTelefone = await situacaoUltimoDisparoPorTelefone(req.empresaLogin.id);
    leads = leads.map(l => ({
      ...l,
      situacaoUltimoDisparo: (situacaoDisparoPorTelefone[soDigitos(l.telefoneRecomendado || '')] || {}).situacao || null
    }));

    res.json({ ok: true, leads });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria um lead MANUALMENTE — pra quando alguém recomendou por fora do fluxo
// automático (ligou, foi pessoalmente etc.) e o dono/atendente precisa
// registrar mesmo assim pra não esquecer de chamar. Nasce na 1ª etapa do
// Kanban, igual um lead que veio do robô, e já fica com quem cadastrou.
app.post('/minha-leads', exigirLoginEmpresa, async (req, res) => {
  try {
    const nomeRecomendado = String((req.body && req.body.nomeRecomendado) || '').trim();
    const telefoneRecomendado = soDigitos((req.body && req.body.telefoneRecomendado) || '');
    if (!nomeRecomendado) return res.status(400).json({ ok: false, erro: 'Informe o nome do recomendado.' });
    if (telefoneRecomendado.length < 10) return res.status(400).json({ ok: false, erro: 'Informe um telefone válido com DDD.' });
    const nomeRecomendador = String((req.body && req.body.nomeRecomendador) || '').trim() || null;
    const telefoneRecomendadorRaw = (req.body && req.body.telefoneRecomendador) || '';
    const telefoneRecomendador = telefoneRecomendadorRaw ? soDigitos(telefoneRecomendadorRaw) : null;
    const vendedor = (req.body && req.body.vendedor) || null;

    // Rede de lojas: quem está preso a uma loja cadastra o lead já carimbado
    // com ela — sem isso, criarLead() gravava sempre ofertaId: null, mesmo
    // pra atendente de loja específica.
    let empresa = await getEmpresaById(req.empresaLogin.id);
    if (req.usuario && req.usuario.ofertaId) empresa = aplicarOferta(empresa, req.usuario.ofertaId);
    let lead = null;
    await tenantContext.run({ empresa, empresaId: req.empresaLogin.id }, async () => {
      lead = await criarLead({ nomeRecomendado, telefoneRecomendado, nomeRecomendador, telefoneRecomendador, vendedor, empresaId: req.empresaLogin.id });
    });

    // Quem cadastrou já vira o responsável — foi ele que soube da recomendação
    // e vai chamar a pessoa, mesmo padrão de "pegar" um lead sem dono.
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const atendenteNome = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    if (atendenteId) {
      await LEADS_COL().doc(lead.id).set({ atendenteId, atendenteNome }, { merge: true });
      lead.atendenteId = atendenteId; lead.atendenteNome = atendenteNome;
    }

    res.status(201).json({ ok: true, lead });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Atendente pega um lead sem dono pra si (vira o responsável por ele).
app.post('/minha-leads/:id/assumir', exigirLoginEmpresa, async (req, res) => {
  try {
    const ref = LEADS_COL().doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }
    // Rede de lojas: preso a uma loja só pode pegar lead da própria loja.
    if (req.usuario && req.usuario.ofertaId && snap.data().ofertaId !== req.usuario.ofertaId) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }
    if (snap.data().atendenteId && snap.data().atendenteId !== (req.usuario && req.usuario.id)) {
      return res.status(409).json({ ok: false, erro: 'Este lead já foi pego por outro atendente.' });
    }
    const atendenteId = (req.usuario && req.usuario.id) || null;
    const atendenteNome = (req.usuario && req.usuario.nome) || req.empresaLogin.nome || 'Atendente';
    await ref.set({ atendenteId, atendenteNome }, { merge: true });
    res.json({ ok: true, atendenteId, atendenteNome });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Transfere um lead pra outro atendente da equipe. Qualquer um que enxergue o
// lead (o dono atual, ou o gestor vendo tudo) pode transferir — mesma regra de
// visibilidade do GET acima.
app.post('/minha-leads/:id/transferir', exigirLoginEmpresa, async (req, res) => {
  try {
    const { atendenteId: novoId } = req.body || {};
    if (!novoId) return res.status(400).json({ ok: false, erro: 'Escolha pra quem transferir.' });
    const ref = LEADS_COL().doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }
    const atual = snap.data();
    // Rede de lojas: preso a uma loja só mexe em lead da própria loja.
    if (req.usuario && req.usuario.ofertaId && atual.ofertaId !== req.usuario.ofertaId) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }
    const souDono = atual.atendenteId && req.usuario && atual.atendenteId === req.usuario.id;
    if (req.papel !== 'gestor' && !souDono && atual.atendenteId) {
      return res.status(403).json({ ok: false, erro: 'Só o dono do lead ou um gestor pode transferir.' });
    }
    const uDoc = await USUARIOS_COL().doc(novoId).get();
    if (!uDoc.exists || uDoc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Atendente de destino não encontrado' });
    }
    // Não deixa transferir pra alguém de outra loja (lead ficaria órfão pro novo dono).
    if (atual.ofertaId && uDoc.data().ofertaId && uDoc.data().ofertaId !== atual.ofertaId) {
      return res.status(400).json({ ok: false, erro: 'Esse atendente é de outra loja.' });
    }
    await ref.set({ atendenteId: novoId, atendenteNome: uDoc.data().nome || 'Atendente' }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Pipeline do CLIENTE (recomendador): quem iniciou (leu o QR), deu o nome e recomendou.
app.get('/minha-clientes-pipeline', exigirLoginEmpresa, async (req, res) => {
  try {
    const snap = await CLIENTES_PIPELINE_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const clientes = [];
    snap.forEach(doc => clientes.push({ id: doc.id, ...doc.data() }));
    clientes.sort((a, b) => new Date(b.atualizadoEm || b.criadoEm || 0) - new Date(a.atualizadoEm || a.criadoEm || 0));
    res.json({ ok: true, clientes });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Remove um card do funil do cliente (ex.: limpar teste). O id do doc já é
// `empresaId__telefone`, então o próprio empresaLogin.id na chave garante que
// só apaga dentro da empresa de quem está logado.
app.delete('/minha-clientes-pipeline/:telefone', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    await CLIENTES_PIPELINE_COL().doc(`${req.empresaLogin.id}__${req.params.telefone}`).delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Move manualmente um card do funil do CLIENTE (arrastar no Kanban, corrigindo
// a etapa) e/ou grava o valor gasto numa compra — independente da etapa (esse
// funil não tem coluna "Comprou" própria, valorCompra é só um dado a mais no
// card, pra não duplicar a coluna que já existe no funil do Recomendado).
// Diferente do avanço automático (upsertClientePipeline, que nunca retrocede),
// aqui é alguém mexendo na mão — pode mover pra qualquer uma das 4 etapas.
// Sem exigirGestor de propósito: atendente também atende/vende, tem que poder
// mover o card e registrar o valor da compra — igual já funciona no funil do
// Recomendado (PATCH /minha-leads/:id, também sem essa trava).
app.patch('/minha-clientes-pipeline/:telefone', exigirLoginEmpresa, async (req, res) => {
  try {
    const ref = CLIENTES_PIPELINE_COL().doc(`${req.empresaLogin.id}__${req.params.telefone}`);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ ok: false, erro: 'Card não encontrado' });

    const { etapa, valorCompra } = req.body || {};
    const dados = { atualizadoEm: new Date().toISOString() };
    if (etapa !== undefined) dados.etapa = etapa;
    if (valorCompra !== undefined) {
      const v = (valorCompra === null || valorCompra === '') ? null : Number(valorCompra);
      dados.valorCompra = (v === null || isNaN(v)) ? null : v;
    }
    await ref.set(dados, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Backfill único: move retroativamente pra "Recebeu o Prêmio" quem já estava
// em "Recomendou" ANTES dessa coluna existir (a entrega do voucher já rodava
// automática logo ao completar a faixa — só faltava o card andar no funil).
app.post('/minha-clientes-pipeline/backfill-recebeu-premio', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const empresaId = req.empresaLogin.id;
    const snap = await CLIENTES_PIPELINE_COL().where('empresaId', '==', empresaId).where('etapa', '==', 'recomendou').get();
    if (snap.empty) return res.json({ ok: true, atualizados: 0 });
    const batch = db.batch();
    snap.forEach(doc => batch.update(doc.ref, { etapa: 'recebeu_premio' }));
    await batch.commit();
    res.json({ ok: true, atualizados: snap.size });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// "Destravar" quem ficou preso esperando o cliente confirmar "já avisei os
// amigos" (modo Basic com confirmação) — normalmente isso se resolve sozinho
// agora (ver agendarPrazoFinalConfirmacaoDisparo), mas serve pra desempacar
// quem ficou preso ANTES dessa correção existir (a rede de segurança só vale
// pra conversas novas daqui pra frente). Aplica a política já escolhida
// (basicSemConfirmacao) agora mesmo, pra cada sessão pendurada dessa empresa.
app.post('/minha-clientes-pipeline/destravar-avisar-amigos', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    const ehPadrao = empresa.id === EMPRESA_ID_PDN;
    const prefix = `${empresa.id}__`;
    const contexto = { empresa, empresaId: empresa.id, oficial: oficialDaEmpresa(empresa), zapi: zapiDaEmpresa(empresa) };

    const snap = await SESSOES_COL().where('aguardandoConfirmacaoDisparo', '==', true).get();
    let processados = 0, disparados = 0;
    for (const doc of snap.docs) {
      const id = doc.id;
      let telefone;
      if (ehPadrao) { if (id.includes('__')) continue; telefone = id; }
      else { if (!id.startsWith(prefix)) continue; telefone = id.slice(prefix.length); }
      const sessao = doc.data();
      processados++;
      await tenantContext.run(contexto, async () => {
        if (empresa.basicSemConfirmacao === 'envia') {
          await dispararRecomendados(sessao.clienteNome, sessao.vendedorNome, sessao.contatosPendentesDisparo || [], empresa, telefone);
        }
        await saveSessao(telefone, { aguardandoConfirmacaoDisparo: false, contatosPendentesDisparo: [] });
        await cancelarConfirmacoesDisparo(telefone);
      });
      if (empresa.basicSemConfirmacao === 'envia') disparados++;
    }
    console.log(`[DESTRAVAR-AVISAR-AMIGOS] empresa ${empresa.id} — ${processados} pendente(s), ${disparados} disparado(s)`);
    res.json({ ok: true, processados, disparados, politica: empresa.basicSemConfirmacao || 'nao_envia' });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Backfill: cria os cards do funil do cliente a partir das conversas (sessões) que já
// existem, pra o funil não ficar vazio com quem começou ANTES da função existir.
app.post('/minha-clientes-pipeline/backfill', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const empresaId = req.empresaLogin.id;
    const ehPadrao = empresaId === EMPRESA_ID_PDN;
    const prefix = `${empresaId}__`;

    // Quem já recomendou alguém (tem recomendado atribuído a ele).
    const leadsSnap = await LEADS_COL().where('empresaId', '==', empresaId).get();
    const recomendaram = new Set();
    leadsSnap.forEach(d => { const t = soDigitosTel(d.data().telefoneRecomendador); if (t) recomendaram.add(t); });

    // Cards já existentes (pra não rebaixar estágio de quem já está no funil).
    const cliSnap = await CLIENTES_PIPELINE_COL().where('empresaId', '==', empresaId).get();
    const jaTem = new Map();
    cliSnap.forEach(d => { const x = d.data(); jaTem.set(soDigitosTel(x.telefone), x.etapa); });

    const rank = { iniciou: 1, deu_nome: 2, recomendou: 3 };
    const sessSnap = await SESSOES_COL().get();
    let batch = db.batch(); let n = 0, criados = 0, atualizados = 0;
    for (const doc of sessSnap.docs) {
      const id = doc.id;
      let telefone;
      if (ehPadrao) { if (id.includes('__')) continue; telefone = id; }
      else { if (!id.startsWith(prefix)) continue; telefone = id.slice(prefix.length); }
      const tel = soDigitosTel(telefone);
      if (!tel) continue;
      const s = doc.data();
      let etapa;
      if (recomendaram.has(tel) || s.etapa === 'finalizado') etapa = 'recomendou';
      else if (s.clienteNome && s.clienteNome.trim()) etapa = 'deu_nome';
      else etapa = 'iniciou';
      const etapaAtual = jaTem.get(tel);
      if (etapaAtual && (rank[etapaAtual] || 0) >= (rank[etapa] || 1)) continue; // já igual/mais avançado
      const payload = {
        empresaId, telefone: tel, etapa,
        criadoEm: s.criadoEm || new Date().toISOString(),
        atualizadoEm: new Date().toISOString()
      };
      if (s.clienteNome && s.clienteNome.trim()) payload.nome = s.clienteNome.trim();
      batch.set(CLIENTES_PIPELINE_COL().doc(`${empresaId}__${tel}`), payload, { merge: true });
      if (etapaAtual) atualizados++; else criados++;
      if (++n >= 400) { await batch.commit(); batch = db.batch(); n = 0; }
    }
    if (n > 0) await batch.commit();
    console.log(`[BACKFILL FUNIL] empresa ${empresaId} — ${criados} criados, ${atualizados} atualizados`);
    res.json({ ok: true, criados, atualizados });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Zerar TODOS os leads da empresa logada (ex.: limpar testes antes de ir ao ar).
// Só gestor. Apaga somente os leads DESTA empresa (isolado por empresaId).
app.post('/minha-leads/zerar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const snap = await LEADS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    let apagados = 0;
    let batch = db.batch();
    let n = 0;
    for (const doc of snap.docs) {
      batch.delete(doc.ref); apagados++; n++;
      if (n >= 450) { await batch.commit(); batch = db.batch(); n = 0; }
    }
    if (n > 0) await batch.commit();
    console.log(`[ZERAR LEADS] empresa ${req.empresaLogin.id} — ${apagados} leads apagados`);
    res.json({ ok: true, apagados });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Zerar TODAS as conversas (caixa de entrada) da empresa — ex.: apagar conversas
// pessoais que vazaram quando o número é o mesmo do uso pessoal. Só gestor.
app.post('/minha-conversas/zerar', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const eid = req.empresaLogin.id;
    let apagadas = 0, batch = db.batch(), n = 0;
    const msgs = await MENSAGENS_CHAT_COL().where('empresaId', '==', eid).get();
    for (const d of msgs.docs) { batch.delete(d.ref); apagadas++; if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; } }
    if (n > 0) await batch.commit();
    const convs = await CONVERSAS_COL().where('empresaId', '==', eid).get();
    batch = db.batch(); n = 0;
    for (const d of convs.docs) { batch.delete(d.ref); if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; } }
    if (n > 0) await batch.commit();
    console.log(`[ZERAR CONVERSAS] empresa ${eid} — ${apagadas} mensagens apagadas`);
    res.json({ ok: true, apagadas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Exclui UM lead (card). Só o gestor, e só da própria empresa.
app.delete('/minha-leads/:id', exigirLoginEmpresa, exigirGestor, async (req, res) => {
  try {
    const { id } = req.params;
    const ref = LEADS_COL().doc(id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }
    await ref.delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.patch('/minha-leads/:id', exigirLoginEmpresa, async (req, res) => {
  try {
    const { id } = req.params;

    const ref = LEADS_COL().doc(id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }

    const { etapa, vendedor, bonusPago, valorCompra } = req.body;
    const dados = {};
    if (etapa !== undefined) dados.etapa = etapa;
    if (vendedor !== undefined) dados.vendedor = vendedor;
    if (bonusPago !== undefined) dados.bonusPago = bonusPago;
    if (valorCompra !== undefined) {
      const v = (valorCompra === null || valorCompra === '') ? null : Number(valorCompra);
      dados.valorCompra = (v === null || isNaN(v)) ? null : v;
    }

    const lead = await atualizarLead(id, dados);
    if (!lead) {
      return res.status(404).json({ ok: false, erro: 'Lead não encontrado' });
    }

    // Gatilho: card movido para a coluna "Comprou" → presente ao RECOMENDADOR
    // (quem indicou). Dispara só uma vez por lead (flag vendaNotificada).
    if (dados.etapa && !lead.vendaNotificada && lead.telefoneRecomendador) {
      try {
        const empresa = await getEmpresaById(req.empresaLogin.id);
        const etapas = (empresa.etapasKanban && empresa.etapasKanban.length) ? empresa.etapasKanban : EMPRESA_PADRAO.etapasKanban;
        const alvo = etapas.find(e => e.id === dados.etapa);
        const ehComprou = !!alvo && (/comprou|comprar|vendeu|venda|fechou/i.test(alvo.nome || '') || /comprou|comprar|vendeu|venda|fechou/i.test(alvo.id || ''));
        if (ehComprou && lead.telefoneRecomendado) {
          // Esse contato pode ter sido pausado (pausarNumero) quando foi transferido
          // pro atendimento humano pra agendar/fechar a compra — e essa pausa NUNCA
          // se desfazia sozinha, travando o robô pra essa pessoa pra sempre (ex.:
          // quando ela volta meses depois querendo virar recomendadora). Virou
          // cliente de verdade agora, então libera o robô de novo pra ela.
          try { await despausarNumero(lead.telefoneRecomendado); } catch (e) { console.error('[VENDA] erro ao despausar recomendado:', e.message); }
        }
        if (ehComprou) {
          // Reivindica o envio de forma ATÔMICA (transação): se a PATCH chegar
          // duas vezes quase juntas, só uma marca o flag e envia — sem duplicar.
          const refLead = LEADS_COL().doc(id);
          const reivindicou = await db.runTransaction(async (t) => {
            const s = await t.get(refLead);
            if (!s.exists || s.data().vendaNotificada) return false;
            t.update(refLead, { vendaNotificada: true, vendaNotificadaEm: new Date().toISOString() });
            return true;
          });
          if (reivindicou) {
            const contexto = { empresa, empresaId: req.empresaLogin.id, zapi: zapiDaEmpresa(empresa) };
            await tenantContext.run(contexto, async () => {
              await enviarPresenteVendaAoRecomendador(lead, empresa);
            });
          }
        }
      } catch (e) {
        console.error('[VENDA] erro ao disparar presente ao recomendador:', e.message);
      }
    }

    res.json({ ok: true, lead });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// ROTA DE CRIAÇÃO DE EMPRESA (admin)
// ============================================================

app.post('/admin/empresas', exigirAcessoCriarEmpresa, async (req, res) => {
  try {
    const ehVendedor = !req.acesso.ehDono;

    const {
      // dados da empresa (endereço completo fica só aqui)
      razaoSocial, nomeFantasia, cnpj, cep, enderecoEmpresa, bairro, cidade, estado,
      emailEmpresa, telefoneEmpresa,
      // dados do sócio
      nomeSocio, cpfSocio, emailSocio, whatsappSocio,
      // instância Z-API provisionada para o cliente (opcional)
      zapiInstanceId, zapiToken, zapiClientToken,
      // acesso / compatibilidade com a versão antiga
      nome, email, senha, migrarConfigPrincipal, empresaTeste,
      // período gratuito (trial) concedido no cadastro, em dias (0 = nenhum)
      trialDias,
      // vendedor da comissão (informado pelo dono; vendedor é forçado abaixo)
      vendedorComissao,
      // autocadastro do cliente: plano escolhido + aceite do contrato
      plano, aceiteContrato
    } = req.body;

    // No autocadastro pelo link, o aceite do contrato é obrigatório.
    if (req.acesso.ehClienteLink && !aceiteContrato) {
      return res.status(400).json({ ok: false, erro: 'É preciso ler e aceitar o contrato.' });
    }

    // Vendedor logado: cliente sempre vinculado a ele; sem trial/migração.
    // Veio pelo link fixo do cliente (ehClienteLink) com ?vendedor=ID anexado
    // (link pessoal do vendedor, ver GET /admin/cadastro-cliente-link): valida
    // que o vendedor existe e vincula a comissão a ele também — sem isso, todo
    // cadastro feito por esse link nunca gerava comissão pra ninguém.
    let vendedorVinc = null;
    if (req.acesso.vendedorId) {
      vendedorVinc = req.acesso.vendedorId;
    } else if (req.acesso.ehClienteLink) {
      if (vendedorComissao) {
        const vdSnap = await VENDEDORES_COL().doc(String(vendedorComissao)).get();
        if (vdSnap.exists) vendedorVinc = vdSnap.id;
      }
    } else {
      vendedorVinc = vendedorComissao || null;
    }
    const _migrarConfig = ehVendedor ? false : migrarConfigPrincipal;
    const _empresaTeste = ehVendedor ? false : empresaTeste;

    // Nome de exibição (usado nas mensagens): fantasia > razão social > compat
    const nomeEmpresa = (nomeFantasia || razaoSocial || nome || '').trim();
    // E-mail de login: e-mail da empresa > sócio > compat
    const emailLogin = (emailEmpresa || emailSocio || email || '').trim().toLowerCase();

    if (!nomeEmpresa || !emailLogin || !senha) {
      return res.status(400).json({ ok: false, erro: 'Informe ao menos nome da empresa, e-mail de acesso e senha' });
    }

    const existenteSnap = await EMPRESAS_COL().where('email', '==', emailLogin).limit(1).get();
    if (!existenteSnap.empty) {
      return res.status(409).json({ ok: false, erro: 'Já existe uma empresa cadastrada com este e-mail' });
    }

    let configuracaoInicial = { ...EMPRESA_PADRAO, nome: nomeEmpresa };

    if (_empresaTeste) {
      // Empresa de teste: faixa 1 com quantidade = 1 e tempo de espera = 1 min
      // para validar todo o fluxo rapidamente sem precisar mandar 5 contatos
      configuracaoInicial = { ...EMPRESA_TESTE_CONFIG, nome: nomeEmpresa };
    } else if (_migrarConfig) {
      const empresaReal = await getEmpresa();
      configuracaoInicial = { ...empresaReal };
    }

    // Dados cadastrais completos — base para gerar o contrato depois.
    const cadastro = {
      razaoSocial: razaoSocial || null,
      nomeFantasia: nomeFantasia || null,
      cnpj: cnpj || null,
      cep: cep || null,
      enderecoEmpresa: enderecoEmpresa || null,
      bairro: bairro || null,
      cidade: cidade || null,
      estado: estado || null,
      emailEmpresa: emailEmpresa || null,
      telefoneEmpresa: telefoneEmpresa || null,
      nomeSocio: nomeSocio || null,
      cpfSocio: cpfSocio || null,
      emailSocio: emailSocio || null,
      whatsappSocio: whatsappSocio || null,
      ...(plano ? { plano: String(plano) } : {}),
      // Aceite do contrato (autocadastro): guarda quando e de onde veio.
      ...(req.acesso.ehClienteLink && aceiteContrato ? {
        contrato: {
          aceito: true,
          aceitoEm: new Date().toISOString(),
          ip: (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim()
        }
      } : {})
    };

    // Período gratuito (trial) opcional — só o dono concede.
    const dias = ehVendedor ? 0 : Math.max(0, parseInt(trialDias, 10) || 0);
    let assinatura = null;
    if (dias > 0) {
      const ate = new Date(); ate.setDate(ate.getDate() + dias);
      assinatura = { status: 'trial', ciclo: 'trial', acessoAte: ate.toISOString(), atualizadoEm: new Date().toISOString() };
    }

    const ehLinkCliente = !!req.acesso.ehClienteLink;
    // No autocadastro a senha é sempre a padrão (o cliente troca no 1º login).
    // Forçado no servidor — não confia no que a página mandar.
    const senhaFinal = ehLinkCliente ? SENHA_PADRAO_AUTOCADASTRO : senha;
    const senhaHash = await bcrypt.hash(senhaFinal, 10);
    const ref = await EMPRESAS_COL().add({
      nome: nomeEmpresa,
      email: emailLogin,
      senhaHash,
      senhaProvisoria: true,
      // Veio pelo link do cliente? Entra PENDENTE — o dono valida antes de liberar.
      ...(ehLinkCliente ? { pendenteAprovacao: true } : {}),
      cadastro,
      zapiInstanceId: zapiInstanceId ? String(zapiInstanceId).trim() : null,
      zapiToken: zapiToken ? String(zapiToken).trim() : null,
      zapiClientToken: zapiClientToken ? String(zapiClientToken).trim() : null,
      criadoEm: new Date().toISOString(),
      configuracao: configuracaoInicial,
      ...(vendedorVinc ? { vendedorComissao: vendedorVinc } : {}),
      ...(assinatura ? { assinatura } : {})
    });

    res.json({ ok: true, pendente: ehLinkCliente, empresa: { id: ref.id, nome: nomeEmpresa, email: emailLogin, empresaTeste: !!_empresaTeste, trialDias: dias } });

    // E-mail de boas-vindas (não bloqueia a resposta; ignora se não configurado).
    // No autocadastro NÃO manda agora: só quando o dono validar o cadastro.
    if (!_empresaTeste && !ehLinkCliente) {
      enviarBoasVindasCliente({ nomeEmpresa, emailLogin, senha, req })
        .catch(e => console.error('[EMAIL] boas-vindas falhou:', e.message));
    }
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// PAINEL DO DONO — área administrativa (protegida por X-Admin-Key)
// ============================================================
// Exige acesso de DONO (chave mestra OU login de administrador). Usado em todos
// os endpoints administrativos sensíveis — sem mudança por endpoint.
function exigirAdmin(req, res, next) {
  return limiteAdmin(req, res, async () => {
    const ctx = await resolverAcessoAdmin(req);
    if (!ctx || !ctx.ehDono) {
      return res.status(401).json({ ok: false, erro: 'Chave administrativa inválida' });
    }
    req.acesso = ctx;
    next();
  });
}

// Resolve o acesso ao painel: dono (chave mestra OU login admin) OU vendedor.
async function resolverAcessoAdmin(req) {
  const chave = req.headers['x-admin-key'];
  if (chave && chave === ADMIN_SECRET) return { ehDono: true };
  const auth = req.headers['authorization'] || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) {
    try {
      const p = jwt.verify(m[1], JWT_SECRET);
      if (p && p.tipo === 'admin-dono' && p.adminId) {
        const ad = await ADMINS_COL().doc(p.adminId).get();
        if (ad.exists) return { ehDono: true, adminId: ad.id, adminEmail: ad.data().email || '' };
      }
      if (p && p.tipo === 'vendedor-admin' && p.vendedorId) {
        const vd = await VENDEDORES_COL().doc(p.vendedorId).get();
        if (vd.exists && vd.data().ativo !== false) {
          return { ehDono: false, vendedorId: vd.id, vendedorNome: vd.data().nome || p.nome || '' };
        }
      }
    } catch (e) {}
  }
  return null;
}

// Login fácil do administrador (e-mail + senha) → token de acesso total (7 dias).
app.post('/admin/admin-login', limiteLogin, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const senha = String((req.body && req.body.senha) || '');
    if (!email || !senha) return res.status(400).json({ ok: false, erro: 'Informe e-mail e senha' });
    const snap = await ADMINS_COL().where('email', '==', email).limit(1).get();
    if (snap.empty) return res.status(401).json({ ok: false, erro: 'E-mail ou senha inválidos' });
    const doc = snap.docs[0];
    const ok = await bcrypt.compare(senha, doc.data().senhaHash || '');
    if (!ok) return res.status(401).json({ ok: false, erro: 'E-mail ou senha inválidos' });
    const token = jwt.sign({ tipo: 'admin-dono', adminId: doc.id }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ ok: true, token, email });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cria/atualiza o login fácil do administrador (precisa estar autenticado como dono).
app.post('/admin/definir-acesso', exigirAdmin, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const senha = String((req.body && req.body.senha) || '');
    if (!email || !senha) return res.status(400).json({ ok: false, erro: 'Informe e-mail e senha' });
    if (senha.length < 4) return res.status(400).json({ ok: false, erro: 'A senha precisa ter ao menos 4 caracteres' });
    const senhaHash = await bcrypt.hash(senha, 10);
    const snap = await ADMINS_COL().where('email', '==', email).limit(1).get();
    if (snap.empty) {
      await ADMINS_COL().add({ email, senhaHash, criadoEm: new Date().toISOString() });
    } else {
      await snap.docs[0].ref.set({ senhaHash, atualizadoEm: new Date().toISOString() }, { merge: true });
    }
    res.json({ ok: true, email });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lista os e-mails de administrador já cadastrados (para exibição no painel).
app.get('/admin/meu-acesso', exigirAdmin, async (req, res) => {
  try {
    const snap = await ADMINS_COL().get();
    const emails = snap.docs.map(d => d.data().email).filter(Boolean);
    res.json({ ok: true, emails });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Middleware: aceita dono OU vendedor logado. Preenche req.acesso.
function exigirAcessoAdmin(req, res, next) {
  return limiteAdmin(req, res, async () => {
    const ctx = await resolverAcessoAdmin(req);
    if (!ctx) return res.status(401).json({ ok: false, erro: 'Acesso negado' });
    req.acesso = ctx;
    next();
  });
}

// Acesso para CRIAR EMPRESA: admin/vendedor logado OU o link fixo do cliente
// (/cliente/cadastro?c=CHAVE). O link tem escopo LIMITADO — só vale nesta rota,
// não dá acesso a comissões nem a nada mais do /admin, e o cadastro entra
// PENDENTE (o dono valida antes de liberar o acesso).
function exigirAcessoCriarEmpresa(req, res, next) {
  return limiteAdmin(req, res, async () => {
    const ctx = await resolverAcessoAdmin(req);
    if (ctx) { req.acesso = ctx; return next(); }
    const chave = String(req.headers['x-cadastro-key'] || '');
    if (chave) {
      const atual = await getChaveCadastroCliente();
      // comparação em tempo constante
      const a = Buffer.from(chave), b = Buffer.from(atual);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        req.acesso = { ehDono: false, ehClienteLink: true, vendedorId: null };
        return next();
      }
    }
    return res.status(401).json({ ok: false, erro: 'Acesso negado' });
  });
}

// Painel: pega o LINK FIXO de autocadastro do cliente (cria a chave na 1ª vez).
app.get('/admin/cadastro-cliente-link', exigirAcessoAdmin, async (req, res) => {
  try {
    const chave = await getChaveCadastroCliente();
    const base = process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    // Vendedor logado: anexa o próprio id, pra quem se cadastrar por esse link
    // já ficar vinculado à comissão dele (ver POST /admin/empresas).
    const vend = req.acesso.vendedorId ? `&vendedor=${encodeURIComponent(req.acesso.vendedorId)}` : '';
    res.json({ ok: true, link: `${base}/cliente/cadastro?c=${encodeURIComponent(chave)}${vend}` });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// O próprio vendedor consulta os dados dele (nunca de outro) — usado pra
// mostrar a comissão correta no painel, sem precisar de acesso de dono.
app.get('/admin/vendedor/meu-perfil', exigirAcessoAdmin, async (req, res) => {
  try {
    if (req.acesso.ehDono) return res.status(400).json({ ok: false, erro: 'Esta rota é só para login de vendedor' });
    const doc = await VENDEDORES_COL().doc(req.acesso.vendedorId).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Vendedor não encontrado' });
    const v = doc.data();
    res.json({
      ok: true, id: doc.id, nome: v.nome || '',
      tipoComissao: v.tipoComissao === 'fixo' ? 'fixo' : 'percentual',
      comissaoPct: v.comissaoPct != null ? v.comissaoPct : COMISSAO_PCT,
      comissaoValorFixoCentavos: v.comissaoValorFixoCentavos != null ? v.comissaoValorFixoCentavos : null,
      comissaoOverrideFixoCentavos: v.comissaoOverrideFixoCentavos != null ? v.comissaoOverrideFixoCentavos : null,
      ehAfiliado: !!v.vendedorPrincipalId
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Nichos de demonstração pro Representante testar no /vendedor — lê direto
// da MATRIZ, somente leitura (nunca edita nada aqui). Evita precisar de uma
// empresa "de mentira" separada marcada como demoVendedores só pra isso:
// reaproveita os mesmos nichos que o dono já configurou em Demonstração por
// nicho (mesmo endpoint de dados que GET /minha-nichos usa).
app.get('/admin/vendedor/nichos-demo', exigirAcessoAdmin, async (req, res) => {
  try {
    const empresa = await getEmpresaById(EMPRESA_ID_PDN);
    if (!empresa) return res.status(404).json({ ok: false, erro: 'Matriz não encontrada' });
    // getEmpresaById já devolve a configuração "achatada" no próprio objeto
    // (não tem um campo .configuracao aninhado) — ver a função pra conferir.
    const config = empresa;
    const contextoNum = { empresa, empresaId: EMPRESA_ID_PDN, zapi: zapiDaEmpresa(empresa), oficial: oficialDaEmpresa(empresa) };
    let numeroAuto = '';
    await tenantContext.run(contextoNum, async () => { numeroAuto = String((await getNumeroConectado(empresa)) || '').replace(/\D/g, ''); });
    const numeroDemo = numeroAuto || String(config.numeroDemo || config.numeroWhatsapp || '').replace(/\D/g, '');
    res.json({ ok: true, lista: listaNichos(config), nichos: config.nichos || {}, defaults: NICHOS_DEMO, numeroDemo });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Clientes vinculados a este vendedor — e, se ele for Representante, também
// os clientes dos Afiliados vinculados a ele (controle de vendas da equipe
// dele). Nunca mostra clientes de fora desse escopo.
app.get('/admin/vendedor/meus-clientes', exigirAcessoAdmin, async (req, res) => {
  try {
    if (req.acesso.ehDono) return res.status(400).json({ ok: false, erro: 'Esta rota é só para login de vendedor' });
    const meuId = req.acesso.vendedorId;
    const afiliadosSnap = await VENDEDORES_COL().where('vendedorPrincipalId', '==', meuId).get();
    const nomePorAfiliadoId = {};
    afiliadosSnap.forEach(d => { nomePorAfiliadoId[d.id] = d.data().nome || ''; });
    const escopo = [meuId, ...Object.keys(nomePorAfiliadoId)];
    const temAfiliados = escopo.length > 1;

    const empresas = [];
    // Firestore 'in' aceita até 10 valores por consulta — quebra em blocos
    // se o Representante tiver mais de 9 Afiliados vinculados.
    for (let i = 0; i < escopo.length; i += 10) {
      const bloco = escopo.slice(i, i + 10);
      const snap = await EMPRESAS_COL().where('vendedorComissao', 'in', bloco).get();
      snap.forEach(d => {
        const data = d.data();
        empresas.push({
          id: d.id,
          nome: data.nome || null,
          email: data.email || null,
          criadoEm: data.criadoEm || null,
          pendenteAprovacao: !!data.pendenteAprovacao,
          plano: data.plano || null,
          statusPagamento: data.statusPagamento || null,
          vendedorNome: data.vendedorComissao === meuId ? 'Você' : (nomePorAfiliadoId[data.vendedorComissao] || '—')
        });
      });
    }
    empresas.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, empresas, temAfiliados });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Troca a chave (invalida o link antigo) — use se o link vazar.
app.post('/admin/cadastro-cliente-link/rotacionar', exigirAdmin, async (req, res) => {
  try {
    const chave = crypto.randomBytes(9).toString('base64url');
    await CADASTRO_CLIENTE_DOC().set({ chave, criadoEm: new Date().toISOString() }, { merge: true });
    const base = process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    res.json({ ok: true, link: `${base}/cliente/cadastro?c=${encodeURIComponent(chave)}` });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Página pública de autocadastro do cliente (link fixo compartilhado pelo dono).
app.get('/cliente/cadastro', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin-criar-empresa.html'));
});

// Exclui uma empresa e TODOS os dados dela. IRREVERSÍVEL — só o dono.
// Limpa também as coleções ligadas por empresaId, pra não deixar lixo órfão.
app.delete('/admin/empresas/:id', exigirAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = EMPRESAS_COL().doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const nome = (snap.data() || {}).nome || '';

    // Trava de segurança: se a empresa TEM leads, é cliente de verdade —
    // exige confirmação com o nome exato. Fica no servidor de propósito
    // (a contagem do painel é best-effort e pode falhar).
    const temLeads = !(await LEADS_COL().where('empresaId', '==', id).limit(1).get()).empty;
    if (temLeads) {
      const confirmar = String((req.query && req.query.confirmar) || '');
      if (confirmar.trim() !== nome.trim()) {
        return res.status(428).json({
          ok: false, precisaConfirmar: true, nome,
          erro: 'Esta empresa tem leads. Para excluir, confirme digitando o nome exato.'
        });
      }
    }

    const cols = [
      ['usuarios', USUARIOS_COL], ['leads', LEADS_COL], ['sessoes', SESSOES_COL],
      ['agendamentos', AGENDAMENTOS_COL], ['mensagens_chat', MENSAGENS_CHAT_COL],
      ['conversas', CONVERSAS_COL]
    ];
    const apagados = {};
    for (const [rotulo, col] of cols) {
      let total = 0;
      try {
        // apaga em lotes (limite do batch do Firestore é 500)
        for (;;) {
          const s = await col().where('empresaId', '==', id).limit(400).get();
          if (s.empty) break;
          const batch = db.batch();
          s.docs.forEach(d => batch.delete(d.ref));
          await batch.commit();
          total += s.size;
          if (s.size < 400) break;
        }
      } catch (e) {
        console.error(`[excluir empresa ${id}] falha em ${rotulo}:`, e.message);
      }
      apagados[rotulo] = total;
    }
    await ref.delete();
    console.log(`[excluir empresa] ${id} (${nome}) removida:`, JSON.stringify(apagados));
    res.json({ ok: true, nome, apagados });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Valida (aprova) um cadastro que veio pelo link do cliente: libera o acesso
// e só então dispara o e-mail de boas-vindas.
app.post('/admin/empresas/:id/validar', exigirAdmin, async (req, res) => {
  try {
    const ref = EMPRESAS_COL().doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const e = snap.data() || {};
    if (!e.pendenteAprovacao) return res.json({ ok: true, jaAtivo: true });
    await ref.update({ pendenteAprovacao: false, validadoEm: new Date().toISOString() });
    res.json({ ok: true });
    // Só cai aqui quem veio do autocadastro → a senha é a padrão (provisória).
    enviarBoasVindasCliente({ nomeEmpresa: e.nome, emailLogin: e.email, senha: SENHA_PADRAO_AUTOCADASTRO, req })
      .catch(err => console.error('[EMAIL] boas-vindas (validar) falhou:', err.message));
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Login do vendedor (e-mail + senha) → token de acesso limitado ao /admin.
app.post('/admin/vendedor-login', limiteLogin, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const senha = String((req.body && req.body.senha) || '');
    if (!email || !senha) return res.status(400).json({ ok: false, erro: 'Informe e-mail e senha' });
    const snap = await VENDEDORES_COL().where('email', '==', email).limit(1).get();
    if (snap.empty) return res.status(401).json({ ok: false, erro: 'E-mail ou senha inválidos' });
    const doc = snap.docs[0];
    const v = doc.data();
    if (v.ativo === false) return res.status(403).json({ ok: false, erro: 'Conta de vendedor desativada' });
    const ok = await bcrypt.compare(senha, v.senhaHash || '');
    if (!ok) return res.status(401).json({ ok: false, erro: 'E-mail ou senha inválidos' });
    const token = jwt.sign({ tipo: 'vendedor-admin', vendedorId: doc.id, nome: v.nome || '' }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ ok: true, token, nome: v.nome || '', vendedorId: doc.id, senhaProvisoria: !!v.senhaProvisoria });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// CRUD de vendedores (somente o dono).
app.get('/admin/vendedores', exigirAdmin, async (req, res) => {
  try {
    const snap = await VENDEDORES_COL().get();
    const porId = {};
    snap.docs.forEach(d => { porId[d.id] = d.data(); });
    const vendedores = snap.docs.map(d => {
      const x = d.data();
      const principal = x.vendedorPrincipalId ? porId[x.vendedorPrincipalId] : null;
      return {
        id: d.id, nome: x.nome || '', email: x.email || '', cpf: x.cpf || '', razaoSocial: x.razaoSocial || '', cnpj: x.cnpj || '', endereco: x.endereco || '', whatsapp: x.whatsapp || '', banco: x.banco || {},
        comissaoPct: (x.comissaoPct != null ? x.comissaoPct : COMISSAO_PCT),
        tipoComissao: x.tipoComissao === 'fixo' ? 'fixo' : 'percentual',
        comissaoValorFixoCentavos: x.comissaoValorFixoCentavos != null ? x.comissaoValorFixoCentavos : null,
        comissaoOverrideFixoCentavos: x.comissaoOverrideFixoCentavos != null ? x.comissaoOverrideFixoCentavos : null,
        walletIdAsaas: x.walletIdAsaas || null,
        vendedorPrincipalId: x.vendedorPrincipalId || null,
        vendedorPrincipalNome: principal ? (principal.nome || '') : null,
        ultimaVendaEm: x.ultimaVendaEm || null,
        desligadoEm: x.desligadoEm || null,
        ativo: x.ativo !== false, autocadastro: !!x.autocadastro, contratoAceito: !!(x.contrato && x.contrato.aceito), criadoEm: x.criadoEm || null
      };
    }).sort((a, b) => (a.nome || '').localeCompare(b.nome || ''));
    res.json({ ok: true, vendedores });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/admin/vendedores', exigirAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const senha = String(b.senha || '');
    if (!nome || !email || !senha) return res.status(400).json({ ok: false, erro: 'Informe nome, e-mail e senha' });
    const dup = await VENDEDORES_COL().where('email', '==', email).limit(1).get();
    if (!dup.empty) return res.status(409).json({ ok: false, erro: 'Já existe um vendedor com este e-mail' });
    const banco = b.banco && typeof b.banco === 'object' ? b.banco : {};
    const senhaHash = await bcrypt.hash(senha, 10);
    const pct = (b.comissaoPct != null && Number(b.comissaoPct) >= 0) ? Number(b.comissaoPct) : COMISSAO_PCT;
    // Vínculo opcional com o representante principal (modelo de 2 níveis: a
    // comissão dele é registrada automaticamente junto, ver registrarComissao).
    let vendedorPrincipalId = null;
    if (b.vendedorPrincipalId) {
      const pDoc = await VENDEDORES_COL().doc(String(b.vendedorPrincipalId)).get();
      if (!pDoc.exists) return res.status(400).json({ ok: false, erro: 'Representante principal não encontrado' });
      vendedorPrincipalId = pDoc.id;
    }
    // Padrão do contrato de Representação Comercial: valores FIXOS, não
    // percentual — R$197 por venda direta, R$100 se for Afiliado (vínculo
    // a um principal), +R$97 pro principal quando quem vendeu foi o Afiliado
    // dele (mesmo default do autocadastro, ver POST /vendedor/cadastro). O
    // dono pode sobrescrever explicitamente pelo modal (tipoComissao/valores).
    const tipoComissaoFinal = b.tipoComissao === 'percentual' ? 'percentual' : 'fixo';
    const valorFixoPadrao = vendedorPrincipalId ? 10000 : 19700;
    const overrideFixoPadrao = vendedorPrincipalId ? null : 9700;
    const ref = await VENDEDORES_COL().add({
      // senhaProvisoria: true — é o DONO que define a senha inicial aqui, então
      // o vendedor é obrigado a trocar no primeiro acesso (ver /admin/vendedor-login).
      nome, email, senhaHash, ativo: true, senhaProvisoria: true,
      cpf: b.cpf || null, razaoSocial: b.razaoSocial || null,
      cnpj: b.cnpj || null, endereco: b.endereco || null, whatsapp: b.whatsapp || null,
      comissaoPct: pct,
      tipoComissao: tipoComissaoFinal,
      comissaoValorFixoCentavos: tipoComissaoFinal === 'fixo'
        ? (b.comissaoValorFixoCentavos != null ? Math.max(0, Math.round(Number(b.comissaoValorFixoCentavos) || 0)) : valorFixoPadrao)
        : null,
      comissaoOverrideFixoCentavos: tipoComissaoFinal === 'fixo'
        ? (b.comissaoOverrideFixoCentavos != null ? Math.max(0, Math.round(Number(b.comissaoOverrideFixoCentavos) || 0)) : overrideFixoPadrao)
        : null,
      walletIdAsaas: b.walletIdAsaas ? String(b.walletIdAsaas).trim() : null,
      vendedorPrincipalId,
      banco: {
        banco: banco.banco || null, agencia: banco.agencia || null, conta: banco.conta || null,
        tipo: banco.tipo || null, pix: banco.pix || null, titular: banco.titular || null
      },
      criadoEm: new Date().toISOString()
    });
    res.json({ ok: true, vendedor: { id: ref.id, nome, email } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.patch('/admin/vendedores/:id', exigirAdmin, async (req, res) => {
  try {
    const ref = VENDEDORES_COL().doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Vendedor não encontrado' });
    const b = req.body || {};
    const upd = {};
    ['nome', 'cpf', 'razaoSocial', 'cnpj', 'endereco', 'whatsapp'].forEach(k => { if (b[k] !== undefined) upd[k] = (b[k] === '' ? null : b[k]); });
    if (b.email !== undefined && String(b.email).trim()) upd.email = String(b.email).trim().toLowerCase();
    if (b.banco && typeof b.banco === 'object') upd.banco = { ...(doc.data().banco || {}), ...b.banco };
    if (b.comissaoPct !== undefined && Number(b.comissaoPct) >= 0) upd.comissaoPct = Number(b.comissaoPct);
    if (b.tipoComissao !== undefined) upd.tipoComissao = b.tipoComissao === 'fixo' ? 'fixo' : 'percentual';
    if (b.comissaoValorFixoCentavos !== undefined) upd.comissaoValorFixoCentavos = (b.comissaoValorFixoCentavos === null || b.comissaoValorFixoCentavos === '') ? null : Math.max(0, Math.round(Number(b.comissaoValorFixoCentavos) || 0));
    if (b.comissaoOverrideFixoCentavos !== undefined) upd.comissaoOverrideFixoCentavos = (b.comissaoOverrideFixoCentavos === null || b.comissaoOverrideFixoCentavos === '') ? null : Math.max(0, Math.round(Number(b.comissaoOverrideFixoCentavos) || 0));
    if (b.walletIdAsaas !== undefined) upd.walletIdAsaas = b.walletIdAsaas ? String(b.walletIdAsaas).trim() : null;
    if (b.vendedorPrincipalId !== undefined) {
      if (!b.vendedorPrincipalId) upd.vendedorPrincipalId = null;
      else {
        if (String(b.vendedorPrincipalId) === req.params.id) return res.status(400).json({ ok: false, erro: 'Um vendedor não pode ser principal dele mesmo' });
        const pDoc = await VENDEDORES_COL().doc(String(b.vendedorPrincipalId)).get();
        if (!pDoc.exists) return res.status(400).json({ ok: false, erro: 'Representante principal não encontrado' });
        upd.vendedorPrincipalId = pDoc.id;
      }
    }
    if (b.ativo !== undefined) {
      upd.ativo = !!b.ativo;
      // Reativar manualmente (admin) limpa o desligamento por inatividade e
      // reinicia o relógio dos 90 dias a partir de agora.
      if (upd.ativo) { upd.desligadoEm = null; upd.ultimaVendaEm = new Date().toISOString(); }
    }
    // Toda vez que o DONO define uma nova senha pro vendedor (editar ou
    // resetar), marca como provisória — ele é obrigado a trocar no próximo
    // login, pra não ficar usando "123mudar" pra sempre.
    if (b.novaSenha) { upd.senhaHash = await bcrypt.hash(String(b.novaSenha), 10); upd.senhaProvisoria = true; }
    if (!Object.keys(upd).length) return res.json({ ok: true });
    await ref.set(upd, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Exclui um cadastro de vendedor — somente o dono (exigirAdmin já barra
// vendedor logado, só passa quem tem ehDono). Se já tiver comissão registrada
// ou algum Afiliado vinculado a ele, exige confirmação digitando o nome exato
// (mesma trava usada em DELETE /admin/empresas), pra não apagar histórico
// financeiro ou deixar afiliado órfão por engano.
app.delete('/admin/vendedores/:id', exigirAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = VENDEDORES_COL().doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ ok: false, erro: 'Vendedor não encontrado' });
    const nome = (snap.data() || {}).nome || '';

    const temComissao = !(await COMISSOES_COL().where('vendedorId', '==', id).limit(1).get()).empty;
    const afiliadosVinculados = await VENDEDORES_COL().where('vendedorPrincipalId', '==', id).limit(1).get();
    const temAfiliado = !afiliadosVinculados.empty;
    if (temComissao || temAfiliado) {
      const confirmar = String((req.query && req.query.confirmar) || '');
      if (confirmar.trim() !== nome.trim()) {
        return res.status(428).json({
          ok: false, precisaConfirmar: true, nome,
          erro: temAfiliado
            ? 'Este vendedor tem Afiliado(s) vinculados a ele. Para excluir, confirme digitando o nome exato.'
            : 'Este vendedor já tem comissão registrada. Para excluir, confirme digitando o nome exato.'
        });
      }
    }
    await ref.delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Registra a comissão de ADESÃO/IMPLANTAÇÃO de um cliente vendido por esse
// vendedor — metade do valor da adesão, SEM subir pro representante
// principal (Anexo I do contrato: ele não tem acesso a essa parte).
app.post('/admin/vendedores/:id/comissao-adesao', exigirAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const valorAdesaoCentavos = Math.round((Number(b.valorAdesao) || 0) * 100);
    if (valorAdesaoCentavos <= 0) return res.status(400).json({ ok: false, erro: 'Informe o valor da adesão' });
    const comissaoCentavos = await registrarComissaoAdesao({
      vendedorId: req.params.id, valorAdesaoCentavos, clienteNome: String(b.clienteNome || '').trim() || null
    });
    res.json({ ok: true, comissaoCentavos });
  } catch (err) {
    res.status(400).json({ ok: false, erro: err.message });
  }
});

// O próprio vendedor troca a senha dele (nunca a de outro — usa o vendedorId
// do token, ignora qualquer id no corpo). Usado logo após o 1º login com
// senha provisória, mas também serve pra trocar por vontade própria depois.
app.post('/admin/vendedor/trocar-senha', exigirAcessoAdmin, async (req, res) => {
  try {
    if (req.acesso.ehDono) return res.status(400).json({ ok: false, erro: 'Esta rota é só para login de vendedor' });
    const b = req.body || {};
    const senhaAtual = String(b.senhaAtual || '');
    const novaSenha = String(b.novaSenha || '');
    if (!senhaAtual || !novaSenha) return res.status(400).json({ ok: false, erro: 'Informe a senha atual e a nova senha' });
    if (novaSenha.length < 4) return res.status(400).json({ ok: false, erro: 'A nova senha precisa ter ao menos 4 caracteres' });
    const ref = VENDEDORES_COL().doc(req.acesso.vendedorId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Vendedor não encontrado' });
    const ok = await bcrypt.compare(senhaAtual, doc.data().senhaHash || '');
    if (!ok) return res.status(401).json({ ok: false, erro: 'Senha atual incorreta' });
    const senhaHash = await bcrypt.hash(novaSenha, 10);
    await ref.set({ senhaHash, senhaProvisoria: false }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Página pública de autocadastro do vendedor (link compartilhado pelo dono).
app.get('/vendedor/cadastro', (req, res) => {
  // Quem vem de um link de convite (?principal=ID) é AFILIADO — remove do HTML
  // de verdade (não só esconde com CSS) o trecho do Anexo I que fala da
  // comissão do REPRESENTANTE (o repasse que ele recebe sobre a venda do
  // afiliado). Esconder só com display:none deixaria isso visível em "ver
  // código-fonte"; o afiliado não pode ter acesso a essa informação.
  try {
    if (req.query.principal) {
      let html = fs.readFileSync(path.join(__dirname, 'vendedor-cadastro.html'), 'utf8');
      html = html.replace(/<div[^>]*\bid="(?:anexoRepresentante|resumoRepresentante)"[^>]*>[\s\S]*?<\/div>\s*/g, '');
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    }
  } catch (e) { console.error('[VENDEDOR-CADASTRO] erro ao filtrar contrato:', e.message); }
  res.sendFile(path.join(__dirname, 'vendedor-cadastro.html'));
});

// Autocadastro do vendedor: ele mesmo preenche os dados + banco e aceita o contrato.
app.post('/vendedor/cadastro', limiteLogin, async (req, res) => {
  try {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const senha = String(b.senha || '');
    if (!nome || !email || !senha) return res.status(400).json({ ok: false, erro: 'Informe nome, e-mail e senha' });
    if (senha.length < 4) return res.status(400).json({ ok: false, erro: 'A senha precisa ter ao menos 4 caracteres' });
    if (!b.aceiteContrato) return res.status(400).json({ ok: false, erro: 'É preciso ler e aceitar o contrato' });
    const dup = await VENDEDORES_COL().where('email', '==', email).limit(1).get();
    if (!dup.empty) return res.status(409).json({ ok: false, erro: 'Já existe um cadastro com este e-mail' });
    const banco = b.banco && typeof b.banco === 'object' ? b.banco : {};
    const senhaHash = await bcrypt.hash(senha, 10);
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    // Link de convite de um representante (?principal=ID) — vincula esse novo
    // vendedor como SECUNDÁRIO dele, automaticamente. A comissão (R$ ou %) de
    // cada um fica a critério do admin editar depois; esse vínculo só diz
    // "quando este secundário vender, registra a comissão do principal também".
    let vendedorPrincipalId = null;
    if (b.principal) {
      try {
        const pDoc = await VENDEDORES_COL().doc(String(b.principal)).get();
        if (pDoc.exists) vendedorPrincipalId = pDoc.id;
      } catch (e) {}
    }
    await VENDEDORES_COL().add({
      nome, email, senhaHash, ativo: true, autocadastro: true,
      cpf: String(b.cpf || '').trim() || null,
      razaoSocial: String(b.nomeEmpresa || '').trim() || null,
      cnpj: b.cnpj || null, whatsapp: b.whatsapp || null,
      endereco: b.endereco || null, numero: b.numero || null, complemento: b.complemento || null, cep: b.cep || null,
      // Este autocadastro é sempre do contrato de Representação Comercial, que
      // promete valores FIXOS (197/100/97), nunca percentual — então já nasce
      // configurado certo, em vez de cair no "20%" genérico até alguém lembrar
      // de editar manualmente (isso já causou confusão: vendedor achando que
      // ia receber 20% de comissão, quando na verdade é valor fixo do contrato).
      comissaoPct: COMISSAO_PCT,
      tipoComissao: 'fixo',
      comissaoValorFixoCentavos: vendedorPrincipalId ? 10000 : 19700,
      comissaoOverrideFixoCentavos: vendedorPrincipalId ? null : 9700,
      walletIdAsaas: b.walletIdAsaas ? String(b.walletIdAsaas).trim() : null,
      vendedorPrincipalId,
      banco: {
        banco: banco.banco || null, agencia: banco.agencia || null, conta: banco.conta || null,
        tipo: banco.tipo || null, pix: banco.pix || null, titular: banco.titular || null
      },
      contrato: {
        aceito: true, versao: VENDEDOR_CONTRATO_VERSAO, em: new Date().toISOString(), ip, nome,
        cpf: b.cpf || null, whatsapp: b.whatsapp || null,
        endereco: b.endereco || null, numero: b.numero || null, complemento: b.complemento || null, cep: b.cep || null,
        nomeEmpresa: b.nomeEmpresa || null, cnpj: b.cnpj || null, pix: banco.pix || null
      },
      criadoEm: new Date().toISOString()
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Login do vendedor num endereço próprio, separado do /admin — mesmo painel
// (admin.html), mas a página detecta a rota e mostra só a entrada de
// vendedor, sem tab de Administrador, pra não ter risco de confundir.
app.get('/vendedor', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Aviso global — consultar (admin) e publicar para todos os clientes.
// Relatório de comissões dos vendedores (dono vê tudo; vendedor só as dele).
app.get('/admin/comissoes', exigirAcessoAdmin, async (req, res) => {
  try {
    const snap = await COMISSOES_COL().get();
    let itens = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => new Date(b.data || 0) - new Date(a.data || 0));
    if (!req.acesso.ehDono) itens = itens.filter(i => i.vendedorId === req.acesso.vendedorId);
    const map = {};
    itens.forEach(i => {
      const v = i.vendedor || '—';
      if (!map[v]) map[v] = { vendedor: v, aReceberCentavos: 0, pagoCentavos: 0, qtd: 0 };
      map[v].qtd++;
      if (i.pago) map[v].pagoCentavos += i.comissaoCentavos || 0;
      else map[v].aReceberCentavos += i.comissaoCentavos || 0;
    });
    res.json({ ok: true, itens, resumo: Object.values(map).sort((a, b) => b.aReceberCentavos - a.aReceberCentavos) });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Marca comissões como pagas (por vendedor — todas as pendentes, ou por id).
app.post('/admin/comissoes/marcar-pago', exigirAdmin, async (req, res) => {
  try {
    const { vendedor, id } = req.body || {};
    let marcados = 0;
    if (id) {
      await COMISSOES_COL().doc(id).set({ pago: true, pagoEm: new Date().toISOString() }, { merge: true });
      marcados = 1;
    } else if (vendedor) {
      const snap = await COMISSOES_COL().where('vendedor', '==', vendedor).get();
      const pend = snap.docs.filter(d => !d.data().pago);
      const batch = db.batch();
      pend.forEach(d => { batch.set(d.ref, { pago: true, pagoEm: new Date().toISOString() }, { merge: true }); marcados++; });
      if (marcados) await batch.commit();
    }
    res.json({ ok: true, marcados });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Histórico de avisos enviados (admin).
app.get('/admin/avisos', exigirAdmin, async (req, res) => {
  try {
    const snap = await AVISOS_COL().get();
    const avisos = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, avisos });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Apaga um aviso (some da lista e para de aparecer pros clientes).
app.delete('/admin/aviso/:id', exigirAdmin, async (req, res) => {
  try {
    await AVISOS_COL().doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.post('/admin/aviso', exigirAdmin, async (req, res) => {
  try {
    const { titulo, mensagem, enviarWhatsapp } = req.body || {};
    if (!String(mensagem || '').trim()) {
      return res.status(400).json({ ok: false, erro: 'Escreva a mensagem do aviso.' });
    }
    const ref = await AVISOS_COL().add({
      titulo: String(titulo || '').trim(),
      mensagem: String(mensagem || '').trim(),
      ativo: true,
      criadoEm: new Date().toISOString()
    });
    let zap = { enviados: 0, semNumero: 0 };
    if (enviarWhatsapp) zap = await broadcastAvisoWhatsapp(String(titulo || ''), String(mensagem || ''));
    res.json({ ok: true, id: ref.id, whatsapp: zap });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Envia o aviso por WhatsApp para o número do dono de cada empresa, usando a
// Z-API global (número da plataforma). Best-effort.
async function broadcastAvisoWhatsapp(titulo, mensagem) {
  const texto = (titulo ? `*${titulo}*\n\n` : '') + mensagem;
  let enviados = 0, semNumero = 0;
  if (!ZAPI_GLOBAL.instanceId || !ZAPI_GLOBAL.token) return { enviados, semNumero, erro: 'Z-API global não configurada' };
  const snap = await EMPRESAS_COL().get();
  for (const d of snap.docs) {
    const c = d.data().cadastro || {};
    let tel = String(c.whatsappSocio || c.telefoneEmpresa || c.telefone || '').replace(/\D/g, '');
    if (!tel) { semNumero++; continue; }
    if ((tel.length === 10 || tel.length === 11) && !tel.startsWith('55')) tel = '55' + tel;
    try {
      await tenantContext.run({ empresaId: EMPRESA_ID_PDN, zapi: ZAPI_GLOBAL }, async () => { await sendText(tel, texto); });
      enviados++;
    } catch (e) { console.error('[AVISO-WPP] falha para', tel, e.message); }
  }
  console.log(`[AVISO-WPP] enviados ${enviados}, sem número ${semNumero}`);
  return { enviados, semNumero };
}

// Lista todos os clientes com um resumo para o painel do dono.
app.get('/admin/empresas', exigirAdmin, async (req, res) => {
  try {
    const snap = await EMPRESAS_COL().get();
    const empresas = [];
    snap.forEach(d => {
      const data = d.data();
      empresas.push({
        id: d.id,
        nome: data.nome || null,
        email: data.email || null,
        criadoEm: data.criadoEm || null,
        senhaProvisoria: !!data.senhaProvisoria,
        // Autocadastro pelo link do cliente aguardando validação do dono.
        pendenteAprovacao: !!data.pendenteAprovacao,
        cadastro: data.cadastro || null,
        plano: data.plano || null,
        statusPagamento: data.statusPagamento || null,
        valorMensal: data.valorMensal || null,
        observacoes: data.observacoes || null,
        zapiInstanceId: data.zapiInstanceId || null,
        zapiToken: data.zapiToken || null,
        zapiClientToken: data.zapiClientToken || null,
        whatsappProvisionado: data.whatsappTipo === 'evolution' ? !!(data.evolutionUrl && data.evolutionInstance && data.evolutionApikey) : !!(data.zapiInstanceId && data.zapiToken),
        whatsappMonitor: data.whatsappMonitor || null,
        entregaMonitor: data.entregaMonitor || null,
        whatsappTipo: data.whatsappTipo || 'zapi',
        assinatura: data.assinatura || null,
        ofertasHabilitado: !!data.ofertasHabilitado,
        demoVendedores: !!data.demoVendedores,
        evolutionLiberado: !!data.evolutionLiberado,
        relatorioDiarioAtivo: !!(data.configuracao && data.configuracao.relatorioDiarioAtivo),
        relatorioDiarioTelefone: (data.configuracao && data.configuracao.relatorioDiarioTelefone) || null,
        relatorioDiarioHora: (data.configuracao && data.configuracao.relatorioDiarioHora) || null,
        relatorioDiarioDias: (data.configuracao && data.configuracao.relatorioDiarioDias) || null,
        relatorioDiarioTemplateNome: (data.configuracao && data.configuracao.relatorioDiarioTemplateNome) || null,
        leads: 0
      });
    });
    // Conta leads por empresa
    try {
      const leadsSnap = await LEADS_COL().get();
      const contagem = {};
      leadsSnap.forEach(d => { const e = d.data().empresaId; if (e) contagem[e] = (contagem[e] || 0) + 1; });
      empresas.forEach(e => { e.leads = contagem[e.id] || 0; });
    } catch (e) { /* contagem é best-effort */ }
    empresas.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, empresas });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// "Entrar como" — emite um token de sessão da empresa para o dono configurar
// o painel do cliente sem precisar da senha dele.
app.post('/admin/empresas/:id/impersonar', exigirAdmin, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const d = doc.data();
    const token = jwt.sign({ empresaLoginId: doc.id }, JWT_SECRET, { expiresIn: '1d' });
    res.json({ ok: true, token, empresa: { id: doc.id, nome: d.nome, email: d.email } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// "Entrar como" pro Representante — o dono abre o /vendedor dele sem precisar
// sair do /admin nem saber a senha, igual já existe pra empresa acima.
app.post('/admin/vendedores/:id/impersonar', exigirAdmin, async (req, res) => {
  try {
    const doc = await VENDEDORES_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Representante não encontrado' });
    const d = doc.data();
    const token = jwt.sign({ tipo: 'vendedor-admin', vendedorId: doc.id, nome: d.nome || '' }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ ok: true, token, vendedor: { id: doc.id, nome: d.nome, email: d.email } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Versão restrita do "entrar como" — só pra vendedor mostrar uma DEMONSTRAÇÃO
// ao prospect. Diferente da rota acima (dono, qualquer empresa por :id), esta
// nunca recebe um id: sempre entra na(s) empresa(s) marcada(s) como
// demoVendedores:true no painel (nunca um cliente real), e aceita dono OU
// vendedor logado.
app.post('/admin/demo-cliente/impersonar', exigirAcessoAdmin, async (req, res) => {
  try {
    const snap = await EMPRESAS_COL().where('demoVendedores', '==', true).limit(1).get();
    // Sem empresa marcada como demo (empresa.demoVendedores): cai pra matriz
    // em modoDemo (só leitura — exigirLoginEmpresa bloqueia qualquer escrita
    // nessa sessão) em vez de dar erro. Evita precisar de uma empresa "de
    // mentira" separada só pra isso.
    const doc = snap.empty ? await EMPRESAS_COL().doc(EMPRESA_ID_PDN).get() : snap.docs[0];
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Nenhuma empresa demo configurada.' });
    const d = doc.data();
    // modoDemo:true — o vendedor só pode VER (CRM pra mostrar pro cliente,
    // nichos pro QR Code). exigirLoginEmpresa bloqueia qualquer escrita nessa
    // sessão, pra ele não desconfigurar a conta demo (compartilhada entre
    // todos os vendedores) sem querer.
    const token = jwt.sign({ empresaLoginId: doc.id, modoDemo: true }, JWT_SECRET, { expiresIn: '1d' });
    res.json({ ok: true, token, empresa: { id: doc.id, nome: d.nome, email: d.email } });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Libera um período de teste (trial) para a empresa — concedido manualmente
// pelo admin. Body: { dias } (padrão 14).
app.post('/admin/empresas/:id/trial', exigirAdmin, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const dias = Math.max(1, parseInt((req.body && req.body.dias), 10) || 14);
    const ate = new Date(); ate.setDate(ate.getDate() + dias);
    const atual = doc.data().assinatura || {};
    await EMPRESAS_COL().doc(req.params.id).set({
      assinatura: { ...atual, status: 'trial', ciclo: 'trial', acessoAte: ate.toISOString(), atualizadoEm: new Date().toISOString() }
    }, { merge: true });
    res.json({ ok: true, acessoAte: ate.toISOString(), dias });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Remove a assinatura automática (Asaas/trial) da empresa — ela volta a ser
// "grandfathered" (sem o campo `assinatura`), igual clientes antigos geridos
// manualmente (plano/valor/status em "Plano & Financeiro", cobrança fora do
// sistema). Usado quando um cliente legado acabou ganhando um `assinatura`
// por engano (ex.: trial concedido pra teste) e ficou bloqueado sem dever nada.
app.post('/admin/empresas/:id/assinatura/remover', exigirAdmin, async (req, res) => {
  try {
    const ref = EMPRESAS_COL().doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    await ref.update({ assinatura: admin.firestore.FieldValue.delete() });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Diagnóstico interno (admin): cruza leads x clientes_pipeline x sessões pra
// explicar por que o Kanban "Funil do Cliente" mostra bem menos gente do que
// o total de leads — útil quando o número de cards parece baixo demais e não
// dá pra saber de cara se é falta de atividade real ou lacuna de backfill
// (sessão antiga já apagada, cliente nunca passou pelo fluxo que cria o card).
app.get('/admin/empresas/:id/analise-funil', exigirAdmin, async (req, res) => {
  try {
    const empresaId = req.params.id;
    const empresaDoc = await EMPRESAS_COL().doc(empresaId).get();
    if (!empresaDoc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const mes = String(req.query.mes || diaBrasiliaISO(0).slice(0, 7));
    const ehPadrao = empresaId === EMPRESA_ID_PDN;
    const prefix = `${empresaId}__`;

    const leadsSnap = await LEADS_COL().where('empresaId', '==', empresaId).get();
    const leads = leadsSnap.docs.map(d => d.data());
    const leadsDoMes = leads.filter(d => pertenceAoMesBrasilia(d.criadoEm, mes));
    const recomendadoresGeral = new Set();
    leads.forEach(d => { const t = soDigitosTel(d.telefoneRecomendador); if (t) recomendadoresGeral.add(t); });
    const recomendadoresDoMes = new Map(); // telefone -> { nome, convites }
    leadsDoMes.forEach(d => {
      const t = soDigitosTel(d.telefoneRecomendador);
      if (!t) return;
      const atual = recomendadoresDoMes.get(t) || { nome: d.nomeRecomendador || '', convites: 0 };
      atual.convites++;
      if (!atual.nome && d.nomeRecomendador) atual.nome = d.nomeRecomendador;
      recomendadoresDoMes.set(t, atual);
    });

    const cliSnap = await CLIENTES_PIPELINE_COL().where('empresaId', '==', empresaId).get();
    const pipelineDocs = cliSnap.docs.map(d => d.data());
    const pipelinePorTelefone = new Map();
    const porEtapaGeral = { iniciou: 0, deu_nome: 0, recomendou: 0, recebeu_premio: 0, comprou: 0 };
    pipelineDocs.forEach(x => {
      const t = soDigitosTel(x.telefone);
      if (t) pipelinePorTelefone.set(t, x);
      if (porEtapaGeral[x.etapa] != null) porEtapaGeral[x.etapa]++;
    });

    // Quem recomendou amigo(s) ESTE MÊS mas não tem card no funil, ou tem card
    // num estágio mais atrasado do que já deveria estar (ex.: só "iniciou"
    // apesar de já ter recomendado) — é a lacuna real de dados, não falta de
    // atividade. Se a sessão ainda existir, dá pra recuperar com o backfill;
    // se não existir mais, o histórico dessa pessoa foi perdido.
    const rank = { iniciou: 1, deu_nome: 2, recomendou: 3, recebeu_premio: 4, comprou: 5 };
    const semCardOuDessincronizado = [];
    for (const [tel, info] of recomendadoresDoMes) {
      const card = pipelinePorTelefone.get(tel);
      const estagioEsperado = 'recomendou';
      if (!card || (rank[card.etapa] || 0) < rank[estagioEsperado]) {
        let sessaoExiste = false;
        try {
          const sid = ehPadrao ? tel : `${prefix}${tel}`;
          const s = await SESSOES_COL().doc(sid).get();
          sessaoExiste = s.exists;
        } catch (e) {}
        semCardOuDessincronizado.push({ telefone: tel, nome: info.nome, convitesNoMes: info.convites, etapaAtualNoPipeline: card ? card.etapa : null, sessaoAindaExiste: sessaoExiste });
      }
    }

    res.json({
      ok: true,
      mes,
      leads: { totalGeral: leads.length, totalNoMes: leadsDoMes.length, recomendadoresDistintosGeral: recomendadoresGeral.size, recomendadoresDistintosNoMes: recomendadoresDoMes.size },
      funilDoClientePipeline: { totalCardsGeral: pipelineDocs.length, porEtapaGeral },
      lacuna: { recomendadoresDoMesSemCardCorreto: semCardOuDessincronizado.length, detalhe: semCardOuDessincronizado }
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Reseta a senha do cliente para uma provisória (padrão 123mudar) e reativa a
// troca obrigatória no próximo acesso.
app.post('/admin/empresas/:id/resetar-senha', exigirAdmin, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const novaSenha = (req.body && req.body.senha) || '123mudar';
    const senhaHash = await bcrypt.hash(novaSenha, 10);
    await EMPRESAS_COL().doc(req.params.id).set({ senhaHash, senhaProvisoria: true }, { merge: true });
    // Se pedido, reenvia o e-mail de boas-vindas com a nova senha provisória
    let emailEnviado = null;
    if (req.body && req.body.enviarEmail) {
      const e = doc.data();
      emailEnviado = await enviarBoasVindasCliente({
        nomeEmpresa: e.nome || 'Cliente', emailLogin: e.email, senha: novaSenha, req
      });
    }
    res.json({ ok: true, senha: novaSenha, emailEnviado });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Diagnóstico do e-mail: mostra se as variáveis estão no Render, testa a
// conexão SMTP (login/senha de app) e, se ?para=... for passado, envia um
// e-mail de teste e retorna o erro exato do Google, se houver.
app.get('/admin/email/diagnostico', exigirAdmin, async (req, res) => {
  const configurado = !!(EMAIL_USER && EMAIL_APP_PASSWORD);
  const info = {
    configurado,
    EMAIL_USER: EMAIL_USER ? EMAIL_USER : '(vazio)',
    EMAIL_APP_PASSWORD: EMAIL_APP_PASSWORD ? `definida (${EMAIL_APP_PASSWORD.length} caracteres)` : '(vazio)',
    dica: null,
    conexao: null,
    envioTeste: null
  };
  if (!configurado) {
    info.dica = 'Faltam as variáveis EMAIL_USER e/ou EMAIL_APP_PASSWORD no Render (Environment). Adicione e salve para reiniciar.';
    return res.json({ ok: true, diagnostico: info });
  }
  if (/\s/.test(EMAIL_APP_PASSWORD)) {
    info.dica = 'A EMAIL_APP_PASSWORD contém espaços. A senha de app do Google são 16 letras SEM espaços — remova os espaços no Render.';
  }
  // Testa a conexão/autenticação SMTP
  try {
    const t = getEmailTransporter();
    await t.verify();
    info.conexao = { ok: true, msg: 'Login SMTP OK (usuário e senha de app aceitos pelo Google).' };
  } catch (err) {
    info.conexao = { ok: false, erro: err.message, code: err.code || null, response: err.response || null };
    if (/Username and Password not accepted|BadCredentials|535/i.test(err.message + (err.response || ''))) {
      info.dica = 'Google recusou usuário/senha. Gere uma NOVA Senha de App (2 etapas precisa estar ATIVA na conta) e cole sem espaços. Não use a senha normal do e-mail.';
    }
  }
  // Envio de teste opcional
  const para = (req.query.para || '').trim();
  if (para) {
    info.envioTeste = await enviarEmail({
      para,
      assunto: '✅ Teste de e-mail — RecomendaLeads',
      html: '<p>Este é um e-mail de teste do RecomendaLeads. Se você recebeu, o envio está funcionando! 🎉</p>',
      texto: 'Teste de e-mail do RecomendaLeads. Se você recebeu, está funcionando!'
    });
  }
  res.json({ ok: true, diagnostico: info });
});

// Atualiza dados administrativos do cliente: plano, financeiro, Z-API, notas.
app.patch('/admin/empresas/:id', exigirAdmin, async (req, res) => {
  try {
    const ref = EMPRESAS_COL().doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const atual = doc.data();
    const b = req.body || {};
    const upd = {};
    ['plano', 'statusPagamento', 'valorMensal', 'observacoes', 'zapiInstanceId', 'zapiToken', 'zapiClientToken', 'vendedorComissao', 'whatsappTipo'].forEach(k => {
      if (b[k] !== undefined) upd[k] = (b[k] === '' ? null : b[k]);
    });
    // Pré-pago: liga/desliga a cobrança e ajusta os preços (em centavos).
    if (b.prepagoAtivo !== undefined) upd.prepagoAtivo = !!b.prepagoAtivo;
    // Múltiplas ofertas/lançamentos: função extra, só o admin habilita por cliente
    // (cobrada à parte). Gate real fica nos endpoints /minha-ofertas* (server-side).
    if (b.ofertasHabilitado !== undefined) upd.ofertasHabilitado = !!b.ofertasHabilitado;
    // Marca a empresa de teste/sandbox usada na demonstração pros vendedores
    // (ver POST /admin/demo-cliente/impersonar) — nunca marque um cliente real.
    if (b.demoVendedores !== undefined) upd.demoVendedores = !!b.demoVendedores;
    // Libera o quadro do Evolution (iFinZap) no painel DESTA empresa — só o dono.
    if (b.evolutionLiberado !== undefined) upd.evolutionLiberado = !!b.evolutionLiberado;
    if (b.precoMktCentavos !== undefined && b.precoMktCentavos !== '') upd.precoMktCentavos = Math.max(0, parseInt(b.precoMktCentavos, 10) || 0);
    if (b.precoUtilCentavos !== undefined && b.precoUtilCentavos !== '') upd.precoUtilCentavos = Math.max(0, parseInt(b.precoUtilCentavos, 10) || 0);
    // Preço OFICIAL da Meta (conta própria) — só pra ESTIMATIVA mostrada ao cliente.
    // parseFloat (não parseInt) — a Meta cobra com até 4 casas decimais de real
    // (ex.: R$0,3217), que em "centavos" vira fração (32.17). Arredondar pra
    // inteiro aqui perderia essa precisão na estimativa.
    if (b.precoMetaMktCentavos !== undefined && b.precoMetaMktCentavos !== '') upd.precoMetaMktCentavos = Math.max(0, parseFloat(b.precoMetaMktCentavos) || 0);
    if (b.precoMetaUtilCentavos !== undefined && b.precoMetaUtilCentavos !== '') upd.precoMetaUtilCentavos = Math.max(0, parseFloat(b.precoMetaUtilCentavos) || 0);
    if (b.precoMetaAuthCentavos !== undefined && b.precoMetaAuthCentavos !== '') upd.precoMetaAuthCentavos = Math.max(0, parseFloat(b.precoMetaAuthCentavos) || 0);
    // Campos do Relatório diário pro gestor vivem dentro de `configuracao`
    // (CAMPOS_OPERACAO_EMPRESA) — junta tudo num só patch pra não sobrescrever
    // o resto da configuração nem pisar no patch do nome (abaixo).
    const configPatch = {};
    if (b.nome !== undefined && String(b.nome).trim()) {
      upd.nome = String(b.nome).trim();
      configPatch.nome = upd.nome; // mantém o nome de exibição das mensagens em sincronia
    }
    if (b.relatorioDiarioAtivo !== undefined) configPatch.relatorioDiarioAtivo = !!b.relatorioDiarioAtivo;
    if (b.relatorioDiarioTelefone !== undefined) configPatch.relatorioDiarioTelefone = String(b.relatorioDiarioTelefone || '').trim() || null;
    if (b.relatorioDiarioHora !== undefined) configPatch.relatorioDiarioHora = String(b.relatorioDiarioHora || '').trim() || null;
    if (b.relatorioDiarioDias !== undefined) configPatch.relatorioDiarioDias = Array.isArray(b.relatorioDiarioDias) ? b.relatorioDiarioDias : null;
    if (b.relatorioDiarioTemplateNome !== undefined) configPatch.relatorioDiarioTemplateNome = String(b.relatorioDiarioTemplateNome || '').trim() || null;
    if (Object.keys(configPatch).length) upd.configuracao = { ...(atual.configuracao || {}), ...configPatch };
    if (b.email !== undefined && String(b.email).trim()) upd.email = String(b.email).trim().toLowerCase();
    if (b.cadastro && typeof b.cadastro === 'object') {
      upd.cadastro = { ...(atual.cadastro || {}), ...b.cadastro };
    }
    if (!Object.keys(upd).length) return res.json({ ok: true });
    await ref.set(upd, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// PRÉ-PAGO — endpoints (admin lança recarga / vê extrato; cliente vê saldo)
// ============================================================

// Extrato + saldo de uma empresa (admin). Últimas 50 transações.
app.get('/admin/empresas/:id/prepago', exigirAdmin, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    const d = doc.data();
    let extrato = [];
    try {
      const snap = await TRANSACOES_COL().where('empresaId', '==', req.params.id).get();
      extrato = snap.docs.map(x => x.data()).sort((a, b) => String(b.em).localeCompare(String(a.em))).slice(0, 50);
    } catch (e) { console.warn('[PREPAGO] extrato admin:', e.message); }
    res.json({
      ok: true,
      prepagoAtivo: !!d.prepagoAtivo,
      saldoCentavos: d.saldoCentavos || 0,
      precoMktCentavos: d.precoMktCentavos != null ? d.precoMktCentavos : PRECO_MKT_PADRAO,
      precoUtilCentavos: d.precoUtilCentavos != null ? d.precoUtilCentavos : PRECO_UTIL_PADRAO,
      precoMetaMktCentavos: d.precoMetaMktCentavos != null ? d.precoMetaMktCentavos : PRECO_META_MKT_PADRAO,
      precoMetaUtilCentavos: d.precoMetaUtilCentavos != null ? d.precoMetaUtilCentavos : PRECO_META_UTIL_PADRAO,
      precoMetaAuthCentavos: d.precoMetaAuthCentavos != null ? d.precoMetaAuthCentavos : PRECO_META_AUTH_PADRAO,
      extrato
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Lança recarga (crédito) numa empresa — depois que o cliente pagou o Pix.
// Body: { valorCentavos } OU { valorReais } (aceita "50", "50,00", "50.00").
app.post('/admin/empresas/:id/recarga', exigirAdmin, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, erro: 'Empresa não encontrada' });
    let centavos = 0;
    if (req.body && req.body.valorCentavos != null) centavos = parseInt(req.body.valorCentavos, 10) || 0;
    else if (req.body && req.body.valorReais != null) {
      centavos = Math.round(parseFloat(String(req.body.valorReais).replace(/\./g, '').replace(',', '.')) * 100) || 0;
    }
    if (centavos <= 0) return res.status(400).json({ ok: false, erro: 'Informe um valor de recarga maior que zero.' });
    const motivo = (req.body && String(req.body.motivo || '').trim()) || 'Recarga (Pix)';
    const novoSaldo = await creditarSaldo(req.params.id, centavos, motivo, (req.usuario && req.usuario.email) || 'admin');
    res.json({ ok: true, saldoCentavos: novoSaldo });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Saldo + extrato da PRÓPRIA empresa logada (cliente vê o quanto gastou/tem).
app.get('/minha-saldo', exigirLoginEmpresa, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.empresaLogin.id).get();
    const d = doc.exists ? doc.data() : {};
    let extrato = [];
    try {
      const snap = await TRANSACOES_COL().where('empresaId', '==', req.empresaLogin.id).get();
      extrato = snap.docs.map(x => x.data()).sort((a, b) => String(b.em).localeCompare(String(a.em))).slice(0, 50);
    } catch (e) { console.warn('[PREPAGO] extrato cliente:', e.message); }
    res.json({
      ok: true,
      prepagoAtivo: !!d.prepagoAtivo,
      saldoCentavos: d.saldoCentavos || 0,
      precoMktCentavos: d.precoMktCentavos != null ? d.precoMktCentavos : PRECO_MKT_PADRAO,
      precoUtilCentavos: d.precoUtilCentavos != null ? d.precoUtilCentavos : PRECO_UTIL_PADRAO,
      extrato
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Reconstrói uma estimativa de investimento em API Oficial pra PERÍODO
// ANTERIOR ao início do rastreio automático (ver cobrarEnvioOficial), juntando
// as DUAS fontes de envio que existiam antes disso:
// 1) Disparos em massa já concluídos (DISPAROS_COL, guarda contatos/enviados
//    desde sempre) — campanha pra lista.
// 2) Recomendações individuais (LEADS_COL) — cada lead criado no modo
//    'basic' (ver modoRecAtual) correspondeu a 1 tentativa de sendTemplate
//    direto pro amigo recomendado (template `oficialTemplateRecomendado`),
//    FORA de qualquer disparo em massa. Isso importa porque o disparo em
//    massa nem sempre acontece num mês — a recomendação individual é o
//    volume que corre o tempo todo.
// Resolve a categoria de cada template usado (cacheada por getTemplateInfo) e
// multiplica pelo preço oficial atual — não é exato (não cobre reenvio por
// falha, nem o preço histórico exato se a Meta tiver reajustado nesse meio
// tempo), mas dá uma estimativa de boa-fé a partir do que realmente foi
// disparado.
async function reconstruirHistoricoDisparos(empresa) {
  const porMes = {};
  const soma = (mes, cat, qtd, valorCentavos) => {
    if (!porMes[mes]) porMes[mes] = { marketing: { valorCentavos: 0, qtd: 0 }, utility: { valorCentavos: 0, qtd: 0 }, authentication: { valorCentavos: 0, qtd: 0 } };
    porMes[mes][cat].qtd += qtd;
    porMes[mes][cat].valorCentavos += valorCentavos;
  };
  const oficial = oficialDaEmpresa(empresa);
  const categoriaPorTemplate = {};
  const categoriaDoTemplate = async (nomeTemplate) => {
    if (categoriaPorTemplate[nomeTemplate] === undefined) {
      try {
        const info = await getTemplateInfo(oficial, nomeTemplate);
        categoriaPorTemplate[nomeTemplate] = (info && info.categoria) || 'marketing';
      } catch (e) { categoriaPorTemplate[nomeTemplate] = 'marketing'; }
    }
    const c = categoriaPorTemplate[nomeTemplate];
    return ['utility', 'authentication'].includes(c) ? c : 'marketing';
  };
  // 1) Disparos em massa.
  try {
    const snap = await DISPAROS_COL().where('empresaId', '==', empresa.id).get();
    for (const docSnap of snap.docs) {
      const t = docSnap.data();
      const enviados = t.enviados != null ? t.enviados : (t.status === 'concluido' ? 0 : null);
      if (!enviados || !t.template || !t.criadoEm) continue; // ainda rodando ou sem envio confirmado
      const mes = String(t.criadoEm).slice(0, 7);
      if (!mes) continue;
      const cat = await categoriaDoTemplate(t.template);
      soma(mes, cat, enviados, enviados * precoMetaOficialDaCategoria(empresa, cat));
    }
  } catch (e) { console.warn('[CUSTOS] reconstrução de disparos:', e.message); }
  // 2) Recomendações individuais — só faz sentido pra quem roda o modo 'basic'
  // (API Oficial manda template direto pro amigo; o modo 'full' não dispara
  // nada pro amigo, só espera ele chamar primeiro — grátis, sem o que contar).
  if (empresa.oficialTemplateRecomendado && modoRecAtual(empresa) === 'basic') {
    try {
      const snap = await LEADS_COL().where('empresaId', '==', empresa.id).get();
      const cat = await categoriaDoTemplate(empresa.oficialTemplateRecomendado);
      const preco = precoMetaOficialDaCategoria(empresa, cat);
      snap.docs.forEach(docSnap => {
        const t = docSnap.data();
        const mes = String(t.criadoEm || '').slice(0, 7);
        if (!mes) return;
        soma(mes, cat, 1, preco);
      });
    } catch (e) { console.warn('[CUSTOS] reconstrução de recomendados:', e.message); }
  }
  return Object.keys(porMes).sort().reverse().map(mes => {
    const m = porMes[mes];
    return {
      mes,
      totalCentavos: m.marketing.valorCentavos + m.utility.valorCentavos + m.authentication.valorCentavos,
      totalQtd: m.marketing.qtd + m.utility.qtd + m.authentication.qtd,
      marketing: m.marketing, utility: m.utility, authentication: m.authentication
    };
  });
}

// Gasto com mensagens oficiais da PRÓPRIA empresa logada, agrupado por mês e
// por categoria (marketing/utility/authentication) — pro cliente ver quanto
// gastou de disparos sem precisar ler o extrato cru lançamento por lançamento.
// Empresa pré-pago: soma os débitos reais (o que ela paga a nós). Empresa com
// Meta própria: soma as ESTIMATIVAS (o que ela paga direto à Meta, calculado
// com o preço oficial que o admin informou — ver precoMetaOficialDaCategoria).
app.get('/minha-custos', exigirLoginEmpresa, async (req, res) => {
  try {
    const doc = await EMPRESAS_COL().doc(req.empresaLogin.id).get();
    const d = doc.exists ? doc.data() : {};
    // oficialTemplateRecomendado e modoRecomendacao podem estar salvos dentro de
    // `configuracao` (CRM antigo) OU no topo do doc (painel novo) — sem este
    // merge, reconstruirHistoricoDisparos nunca achava o template (ficava
    // undefined) e a parte de recomendações individuais nunca contava nada.
    const cfgBruta = d.configuracao || {};
    const empresaComId = {
      id: req.empresaLogin.id, ...d,
      oficialTemplateRecomendado: cfgBruta.oficialTemplateRecomendado || d.oficialTemplateRecomendado || null,
      modoRecomendacao: cfgBruta.modoRecomendacao || d.modoRecomendacao || null
    };
    const tipoAlvo = d.prepagoAtivo ? 'debito' : 'estimativa';
    const porMes = {};
    try {
      const snap = await TRANSACOES_COL()
        .where('empresaId', '==', req.empresaLogin.id)
        .where('tipo', '==', tipoAlvo)
        .get();
      snap.docs.forEach(x => {
        const t = x.data();
        const mes = String(t.em || '').slice(0, 7); // 'YYYY-MM'
        if (!mes) return;
        if (!porMes[mes]) porMes[mes] = { marketing: { valorCentavos: 0, qtd: 0 }, utility: { valorCentavos: 0, qtd: 0 }, authentication: { valorCentavos: 0, qtd: 0 } };
        const cat = ['utility', 'authentication'].includes(t.categoria) ? t.categoria : 'marketing';
        porMes[mes][cat].valorCentavos += t.valorCentavos || 0;
        porMes[mes][cat].qtd += 1;
      });
    } catch (e) { console.warn('[CUSTOS] custos cliente:', e.message); }
    const meses = Object.keys(porMes).sort().reverse().slice(0, 12).map(mes => {
      const m = porMes[mes];
      return {
        mes,
        totalCentavos: m.marketing.valorCentavos + m.utility.valorCentavos + m.authentication.valorCentavos,
        totalQtd: m.marketing.qtd + m.utility.qtd + m.authentication.qtd,
        marketing: m.marketing,
        utility: m.utility,
        authentication: m.authentication
      };
    });
    // Meses que já têm dado "ao vivo" (rastreio automático) não entram na
    // reconstrução histórica — ela é só pra PREENCHER o que veio antes disso.
    const mesesComDadoVivo = new Set(meses.map(m => m.mes));
    const historicoDisparos = d.prepagoAtivo ? [] : (await reconstruirHistoricoDisparos(empresaComId)).filter(m => !mesesComDadoVivo.has(m.mes));
    res.json({
      ok: true,
      prepagoAtivo: !!d.prepagoAtivo,
      saldoCentavos: d.saldoCentavos || 0,
      historicoDisparos,
      precoMktCentavos: d.precoMktCentavos != null ? d.precoMktCentavos : PRECO_MKT_PADRAO,
      precoUtilCentavos: d.precoUtilCentavos != null ? d.precoUtilCentavos : PRECO_UTIL_PADRAO,
      precoMetaMktCentavos: d.precoMetaMktCentavos != null ? d.precoMetaMktCentavos : PRECO_META_MKT_PADRAO,
      precoMetaUtilCentavos: d.precoMetaUtilCentavos != null ? d.precoMetaUtilCentavos : PRECO_META_UTIL_PADRAO,
      precoMetaAuthCentavos: d.precoMetaAuthCentavos != null ? d.precoMetaAuthCentavos : PRECO_META_AUTH_PADRAO,
      meses
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// DISPARO EM MASSA (campanha) — manda um template pra uma LISTA (modo oficial)
// ============================================================
// Roda em BACKGROUND (não trava o HTTP). Cada envio passa pelo sendTemplate, que
// cobra do pré-pago e BLOQUEIA quando o saldo acaba. Progresso via /status.
// Cada campanha é PERSISTIDA em DISPAROS_COL (com a lista de contatos) — é o
// que permite o relatório depois (entregues/lidos/responderam/recomendaram) e
// redisparar só pra quem não respondeu, sem precisar montar a lista nova à mão.
const _disparoStatus = {};

// Dispara em background e devolve na hora (campanhaId, total) — usado tanto
// pelo disparo normal quanto pelo "redisparar pra quem não respondeu".
async function iniciarDisparoMassa(empresa, template, contatos, headerMediaUrl) {
  const agora = new Date().toISOString();
  const disparoRef = await DISPAROS_COL().add({
    empresaId: empresa.id, template, contatos, total: contatos.length,
    status: 'em_andamento', criadoEm: agora, terminadoEm: null
  });
  const campanhaId = disparoRef.id;

  const status = { campanhaId, total: contatos.length, enviados: 0, bloqueados: 0, falhas: 0, optout: 0, terminado: false, semSaldo: false, template, em: agora };
  _disparoStatus[empresa.id] = status;

  // Background: dispara com um pequeno intervalo entre mensagens (anti-flood).
  (async () => {
    const oficial = oficialDaEmpresa(empresa);
    // Guarda quem falhou nessa passada — a Meta às vezes recusa um envio sem
    // motivo nenhum ("a Meta não mandou detalhe do erro") e o MESMO número,
    // MESMO template, funciona numa 2ª tentativa minutos depois (confirmado na
    // prática: 2 falhas em disparo de massa, sucesso ao reenviar manual pouco
    // depois). Em vez de depender de alguém notar e clicar "Disparar pra esta
    // coluna" de novo, tenta sozinho 1 vez, mais tarde.
    const falhasContatos = [];
    for (const c of contatos) {
      try {
        if (await estaDescadastrado(c.telefone)) { status.optout++; continue; }
        let ok = false;
        await tenantContext.run({ empresa, empresaId: empresa.id, oficial }, async () => {
          ok = await sendTemplate(c.telefone, template, c.params, 'pt_BR', { campanhaId, headerMediaUrl });
        });
        if (ok) { status.enviados++; }
        else {
          // Distingue "sem saldo" (para tudo) de falha pontual (segue).
          const snap = await EMPRESAS_COL().doc(empresa.id).get();
          const d = snap.exists ? snap.data() : {};
          const preco = precoDaCategoria(d, 'marketing');
          if (d.prepagoAtivo && (d.saldoCentavos || 0) < preco) { status.semSaldo = true; break; }
          status.falhas++;
          falhasContatos.push(c);
        }
      } catch (e) { status.falhas++; falhasContatos.push(c); }
      await new Promise(r => setTimeout(r, 350));
    }
    const processados = status.enviados + status.falhas + status.optout + status.bloqueados;
    if (status.semSaldo && processados < status.total) status.bloqueados += (status.total - processados);
    status.terminado = true; status.fimEm = new Date().toISOString();
    try {
      await disparoRef.set({
        status: 'concluido', terminadoEm: status.fimEm,
        enviados: status.enviados, bloqueados: status.bloqueados, falhas: status.falhas, optout: status.optout
      }, { merge: true });
    } catch (e) { console.error('[DISPARO] erro ao salvar resumo final:', e.message); }
    console.log(`[DISPARO] empresa=${empresa.id} enviados=${status.enviados} bloqueados=${status.bloqueados} falhas=${status.falhas} optout=${status.optout}`);

    // Follow-up automático pra quem não abriu: agenda um reenvio (outro
    // template, configurado à parte) pra N dias depois — na hora em que ele
    // roda (executarAgendamentosPendentes → tipo 'followup_disparo_nao_abriu'),
    // recalcula quem ainda não tem confirmação de leitura DESSE disparo e
    // manda só pra esses. Só agenda se algo saiu (sem isso, criava agendamento
    // até pra disparo 100% bloqueado por saldo, sem ninguém pra reenviar).
    if (empresa.followupNaoAbriuAtivo && empresa.followupNaoAbriuTemplate && status.enviados > 0) {
      const dias = Math.max(1, parseInt(empresa.followupNaoAbriuDias, 10) || 3);
      try {
        await tenantContext.run({ empresa, empresaId: empresa.id }, () => criarAgendamento({
          tipo: 'followup_disparo_nao_abriu',
          executarEm: new Date(Date.now() + dias * 86400000).toISOString(),
          dados: { campanhaId, template: empresa.followupNaoAbriuTemplate, headerMediaUrl: headerMediaUrl || null }
        }));
      } catch (e) { console.error('[FOLLOWUP-NAO-ABRIU] erro ao agendar:', e.message); }
    }

    // Não tenta de novo se travou por saldo (vai falhar tudo de novo igual) ou
    // se ninguém falhou. Espera 10min — tempo suficiente pra qualquer bloqueio
    // passageiro da Meta liberar — e tenta CADA falha 1 única vez.
    if (!status.semSaldo && falhasContatos.length) {
      setTimeout(() => {
        reenviarFalhasDisparo(empresa, template, falhasContatos, campanhaId, headerMediaUrl, oficial)
          .catch(e => console.error('[DISPARO-RETRY] erro:', e.message));
      }, 10 * 60 * 1000).unref?.();
    }
  })().catch(e => { status.terminado = true; console.error('[DISPARO] erro no loop:', e.message); });

  return { campanhaId, total: contatos.length };
}

// Disparo da pergunta de NPS (Funil Base) pra base de clientes. Parecido com
// iniciarDisparoMassa, mas além de mandar o template grava a SESSÃO de cada
// contato como "aguardando a nota" — sem isso a resposta (ex.: "9") cairia no
// agente de script genérico em vez de entrar no fluxo do NPS.
async function dispararNps(empresa, template, contatos) {
  const agora = new Date().toISOString();
  const disparoRef = await DISPAROS_COL().add({
    empresaId: empresa.id, template, contatos, total: contatos.length, tipo: 'nps',
    status: 'em_andamento', criadoEm: agora, terminadoEm: null
  });
  const campanhaId = disparoRef.id;
  const status = { campanhaId, total: contatos.length, enviados: 0, bloqueados: 0, falhas: 0, optout: 0, terminado: false, semSaldo: false, template, em: agora };
  _disparoStatus[empresa.id] = status;

  (async () => {
    const oficial = oficialDaEmpresa(empresa);
    for (const c of contatos) {
      try {
        if (await estaDescadastrado(c.telefone)) { status.optout++; continue; }
        let ok = false;
        await tenantContext.run({ empresa, empresaId: empresa.id, oficial }, async () => {
          ok = await sendTemplate(c.telefone, template, c.params, 'pt_BR', { campanhaId });
          if (ok) {
            // Reseta a sessão ANTES de montar a nova — esse contato já pode ter
            // passado pelo bot antes (é a base de clientes!) e sobrado alguma
            // flag/etapa antiga (ex.: menu de loja, disparo pendente). Sem isso,
            // o roteamento do webhook intercepta a resposta da nota antes de
            // ela chegar na lógica do NPS, e o cliente "não recebe mais nada".
            await resetSessao(c.telefone);
            const sessao = await getSessao(c.telefone);
            sessao.etapa = 'nps_aguardando_nota';
            sessao.clienteNome = c.nome || null;
            sessao.npsCampanhaId = campanhaId;
            await saveSessao(c.telefone, sessao);
          }
        });
        if (ok) status.enviados++;
        else {
          const snap = await EMPRESAS_COL().doc(empresa.id).get();
          const d = snap.exists ? snap.data() : {};
          const preco = precoDaCategoria(d, 'marketing');
          if (d.prepagoAtivo && (d.saldoCentavos || 0) < preco) { status.semSaldo = true; break; }
          status.falhas++;
        }
      } catch (e) { status.falhas++; }
      await new Promise(r => setTimeout(r, 350));
    }
    const processados = status.enviados + status.falhas + status.optout + status.bloqueados;
    if (status.semSaldo && processados < status.total) status.bloqueados += (status.total - processados);
    status.terminado = true; status.fimEm = new Date().toISOString();
    try {
      await disparoRef.set({
        status: 'concluido', terminadoEm: status.fimEm,
        enviados: status.enviados, bloqueados: status.bloqueados, falhas: status.falhas, optout: status.optout
      }, { merge: true });
    } catch (e) { console.error('[NPS-DISPARO] erro ao salvar resumo final:', e.message); }
    console.log(`[NPS-DISPARO] empresa=${empresa.id} enviados=${status.enviados} bloqueados=${status.bloqueados} falhas=${status.falhas} optout=${status.optout}`);
  })().catch(e => { status.terminado = true; console.error('[NPS-DISPARO] erro no loop:', e.message); });

  return { campanhaId, total: contatos.length };
}

// Reenvia UMA VEZ, 10min depois, só pra quem falhou na passada original de
// iniciarDisparoMassa — a Meta às vezes recusa um envio sem detalhe nenhum de
// erro e aceita numa 2ª tentativa pouco depois (comportamento da própria Meta,
// não um bug daqui). Fica de olho pra ninguém que já tinha falhado ficar
// esquecido, sem precisar ninguém notar e clicar em "Disparar pra esta coluna"
// de novo na mão.
async function reenviarFalhasDisparo(empresa, template, contatosFalhos, campanhaId, headerMediaUrl, oficial) {
  let recuperados = 0;
  for (const c of contatosFalhos) {
    try {
      if (await estaDescadastrado(c.telefone)) continue;
      let ok = false;
      await tenantContext.run({ empresa, empresaId: empresa.id, oficial }, async () => {
        ok = await sendTemplate(c.telefone, template, c.params, 'pt_BR', { campanhaId, headerMediaUrl });
      });
      if (ok) recuperados++;
    } catch (e) { /* já registrado como falha por sendTemplate/registrarMensagem — segue pro próximo */ }
    await new Promise(r => setTimeout(r, 350));
  }
  console.log(`[DISPARO-RETRY] empresa=${empresa.id} campanha=${campanhaId} — ${recuperados}/${contatosFalhos.length} recuperados na 2ª tentativa`);
}

// Confere ANTES de disparar se o template tem cabeçalho com mídia (imagem/vídeo/
// documento) — a Meta exige uma URL em TODO envio, não fica salva no template.
// Sem essa checagem, um disparo de 1000 contatos falhava um por um (cada um
// gastando o intervalo anti-flood) só pra descobrir no fim que faltava a imagem.
async function validarHeaderTemplate(empresa, template, headerImageUrl) {
  const oficial = oficialDaEmpresa(empresa);
  const info = oficial ? await getTemplateInfo(oficial, template) : null;
  const headerFormat = info && info.headerFormat;
  if (headerFormat && headerFormat !== 'TEXT' && headerFormat !== 'NONE' && !headerImageUrl) {
    return `Esse template tem um cabeçalho de ${headerFormat === 'IMAGE' ? 'imagem' : headerFormat === 'VIDEO' ? 'vídeo' : 'documento'} fixo — suba o arquivo no campo "Imagem/mídia do cabeçalho" antes de disparar.`;
  }
  return null;
}

app.post('/minha-disparo', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o nome do template aprovado na Meta.' });
    const headerImageUrl = String((req.body && req.body.headerImageUrl) || '').trim() || null;
    const erroHeader = await validarHeaderTemplate(empresa, template, headerImageUrl);
    if (erroHeader) return res.status(400).json({ ok: false, erro: erroHeader });

    // Quantas variáveis esse template PRECISA de verdade — sem isso, mandava
    // exatamente o que a lista colada trouxe, não importa quantas colunas o
    // dono digitou. Um template com N variáveis diferente do que foi colado
    // sempre voltava "(#132000) Number of parameters does not match" — 100%
    // de falha, pra TODOS os contatos (mesmo bug já corrigido no disparo por
    // coluna, mas esse endpoint manual nunca tinha recebido o fix).
    const infoTpl = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVars = infoTpl ? infoTpl.n : null;

    let contatos = Array.isArray(req.body && req.body.contatos) ? req.body.contatos : [];
    contatos = contatos.map(c => ({
      telefone: soDigitos((c && (c.telefone || c.tel)) || ''),
      params: Array.isArray(c && c.params) ? c.params.map(x => String(x == null ? '' : x)) : []
    })).filter(c => c.telefone.length >= 10);
    if (!contatos.length) return res.status(400).json({ ok: false, erro: 'Nenhum contato válido — cada linha precisa de telefone com DDD.' });

    // A Meta recusa parâmetro de template em BRANCO (não é só contagem) — não
    // dá pra "consertar" completando com texto vazio, só disfarça o problema e
    // a Meta recusa os 100% igual, só que com uma mensagem genérica de contagem
    // difícil de entender. Em vez disso, avisa ANTES de disparar (e gastar a
    // tentativa) exatamente quantas colunas de texto faltam colar.
    if (nVars != null && nVars > 0) {
      const faltaDado = contatos.some(c => c.params.length < nVars || c.params.slice(0, nVars).some(p => !p || !p.trim()));
      if (faltaDado) {
        return res.status(400).json({ ok: false, erro: `O template "${template}" precisa de ${nVars} coluna(s) de texto preenchida(s) além do telefone (a Meta recusa variável em branco). Confira se toda linha colada tem ${nVars} valor(es) depois do telefone.` });
      }
      contatos = contatos.map(c => ({ ...c, params: c.params.slice(0, nVars) }));
    }
    if (contatos.length > 1000) return res.status(400).json({ ok: false, erro: 'Máximo de 1000 contatos por disparo.' });
    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const resultado = await iniciarDisparoMassa(empresa, template, contatos, headerImageUrl);
    res.json({ ok: true, ...resultado });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// FUNIL BASE (NPS) — dispara a pergunta "de 0 a 10..." pra base de clientes
// (clientes_pipeline, a mesma base do Kanban "Funil do Cliente"). Mesmas
// regras de qualquer disparo em massa: só API Oficial, template aprovado,
// nunca manda variável em branco.
app.post('/minha-nps/disparar', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const template = String((req.body && req.body.template) || empresa.npsTemplateNota || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Configure o template da pergunta do NPS antes de disparar.' });

    const infoTpl = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVars = infoTpl ? infoTpl.n : 0;

    // Lista colada manualmente tem prioridade — se vier vazia (ou não vier),
    // cai no automático: toda a base do Funil do Cliente (clientes_pipeline).
    const listaManual = Array.isArray(req.body && req.body.contatos) ? req.body.contatos : [];
    let semNome = 0;
    let contatos = [];
    if (listaManual.length) {
      const situacaoPorTelefone = await situacaoUltimoDisparoPorTelefone(empresa.id);
      listaManual.forEach(c => {
        const tel = soDigitos((c && (c.telefone || c.tel)) || '');
        if (tel.length < 10) return;
        if ((situacaoPorTelefone[tel] || {}).situacao === 'recusou') return;
        const nome = String((c && (c.nome || (c.params && c.params[0]))) || '').trim();
        if (nVars > 0 && !nome) { semNome++; return; }
        contatos.push({ telefone: tel, nome: nome || null, params: nVars > 0 ? [nome] : [] });
      });
    } else {
      const [snap, situacaoPorTelefone] = await Promise.all([
        CLIENTES_PIPELINE_COL().where('empresaId', '==', empresa.id).get(),
        situacaoUltimoDisparoPorTelefone(empresa.id)
      ]);
      snap.forEach(doc => {
        const c = doc.data();
        const tel = soDigitos(c.telefone || '');
        if (tel.length < 10) return;
        // Nunca manda de novo pra quem já recusou um disparo anterior.
        if ((situacaoPorTelefone[tel] || {}).situacao === 'recusou') return;
        const nome = (c.nome || '').trim();
        if (nVars > 0 && !nome) { semNome++; return; }
        contatos.push({ telefone: tel, nome: nome || null, params: nVars > 0 ? [nome] : [] });
      });
    }
    if (!contatos.length) {
      return res.status(400).json({ ok: false, erro: semNome ? `Nenhum contato tem nome salvo (o template "${template}" precisa de nome).` : 'Nenhum contato pra disparar.' });
    }
    if (contatos.length > 1000) return res.status(400).json({ ok: false, erro: 'Mais de 1000 contatos — não dá num disparo só (limite de 1000).' });

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const resultado = await dispararNps(empresa, template, contatos);
    res.json({ ok: true, ...resultado });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Manda a pergunta do NPS pra UM número só (ex.: o próprio celular do dono),
// antes de disparar pra base inteira — e já deixa a sessão pronta pra testar
// o fluxo completo (responder uma nota de verdade e ver pra onde cai).
app.post('/minha-nps/teste', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const template = String((req.body && req.body.template) || empresa.npsTemplateNota || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Configure o template da pergunta do NPS antes de testar.' });
    let telefone = soDigitos((req.body && req.body.telefone) || '');
    if (telefone.length < 10) return res.status(400).json({ ok: false, erro: 'Informe um telefone válido com DDD.' });
    // Sem o DDI 55, a sessão fica salva numa chave diferente da que o webhook
    // usa quando a resposta chega de verdade (telefone vem sempre com 55) — a
    // resposta nunca "encontrava" a sessão, parecia que o robô ficava mudo.
    if ((telefone.length === 10 || telefone.length === 11) && !telefone.startsWith('55')) telefone = '55' + telefone;
    const nome = String((req.body && req.body.nome) || '').trim() || 'Teste';

    const infoTpl = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVars = infoTpl ? infoTpl.n : 0;
    const params = nVars > 0 ? [nome] : [];

    const oficial = oficialDaEmpresa(empresa);
    let ok = false;
    await tenantContext.run({ empresa, empresaId: empresa.id, oficial }, async () => {
      ok = await sendTemplate(telefone, template, params, 'pt_BR', {});
      if (ok) {
        // Reseta a sessão ANTES de montar a nova — esse número já pode ter
        // testado outros fluxos antes (menu de loja, disparo, etc.) e sobrado
        // flag antiga que intercepta a resposta da nota antes de chegar na
        // lógica do NPS (parece que "o sistema não respondeu mais nada").
        await resetSessao(telefone);
        const sessao = await getSessao(telefone);
        sessao.etapa = 'nps_aguardando_nota';
        sessao.clienteNome = nome;
        sessao.npsCampanhaId = null; // teste avulso, não entra em nenhuma campanha
        await saveSessao(telefone, sessao);
      }
    });
    if (!ok) return res.status(400).json({ ok: false, erro: 'Não consegui enviar — confira o template e o número.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Histórico de disparos do NPS (mais recente primeiro) — igual ao histórico
// do disparo em massa normal, só filtrado pros disparos tipo 'nps'.
app.get('/minha-nps/disparos', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const snap = await DISPAROS_COL().where('empresaId', '==', req.empresaLogin.id).where('tipo', '==', 'nps').get();
    const disparos = [];
    snap.forEach(d => {
      const x = d.data();
      disparos.push({ id: d.id, template: x.template, total: x.total, status: x.status, criadoEm: x.criadoEm, enviados: x.enviados || 0, falhas: x.falhas || 0 });
    });
    disparos.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, disparos });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Dashboard do Funil Base (NPS): total disparado, total respondido e o
// detalhamento de cada nota (0 a 10) agrupado em Promotor/Neutro/Detrator.
// Sem ?campanhaId= soma TUDO (todas as campanhas já disparadas); com
// ?campanhaId= mostra só aquele disparo específico (igual ao "Ver relatório"
// do disparo em massa normal).
app.get('/minha-nps/relatorio', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const campanhaId = String(req.query.campanhaId || '').trim() || null;
    let totalDisparado = 0;
    let respostasQuery = NPS_RESPOSTAS_COL().where('empresaId', '==', req.empresaLogin.id);
    if (campanhaId) {
      const doc = await DISPAROS_COL().doc(campanhaId).get();
      if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
      totalDisparado = doc.data().enviados || 0;
      respostasQuery = respostasQuery.where('campanhaId', '==', campanhaId);
    } else {
      const disparosSnap = await DISPAROS_COL().where('empresaId', '==', req.empresaLogin.id).where('tipo', '==', 'nps').get();
      disparosSnap.forEach(d => { totalDisparado += (d.data().enviados || 0); });
    }
    const respostasSnap = await respostasQuery.get();
    const porNota = Array(11).fill(0);
    let promotor = 0, neutro = 0, detrator = 0;
    respostasSnap.forEach(d => {
      const nota = d.data().nota;
      if (nota == null || nota < 0 || nota > 10) return;
      porNota[nota]++;
      if (nota >= 9) promotor++; else if (nota >= 7) neutro++; else detrator++;
    });
    res.json({ ok: true, totalDisparado, totalRespondido: respostasSnap.size, porNota, promotor, neutro, detrator });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Disparo em massa direto de UMA COLUNA do Kanban de Leads (ex.: "Recebeu
// Mensagem") — sem precisar baixar CSV e colar telefone por telefone. Pega
// os leads que já estão naquela etapa, com o MESMO filtro de visibilidade do
// GET /minha-leads (rede de lojas + dono do lead), e usa a infra de disparo
// já existente — a campanha aparece no histórico normal, com relatório e tudo.
app.post('/minha-leads/coluna/:etapa/disparar', exigirLoginEmpresa, exigirGestor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o nome do template aprovado na Meta.' });
    const headerImageUrl = String((req.body && req.body.headerImageUrl) || '').trim() || null;
    const erroHeader = await validarHeaderTemplate(empresa, template, headerImageUrl);
    if (erroHeader) return res.status(400).json({ ok: false, erro: erroHeader });
    const etapa = req.params.etapa;

    // Quantas variáveis esse template PRECISA de verdade — sem isso, mandava
    // sempre 3 (nome do recomendado, quem recomendou, vendedor) fixo, não
    // importa o template escolhido. Um template com menos variáveis que isso
    // (ex.: follow_up_botao_port) sempre voltava "(#132000) Number of
    // parameters does not match" — 100% de falha, pra QUALQUER contato.
    const infoTpl = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVars = infoTpl ? infoTpl.n : 3;

    let leads = await getLeadsPorEmpresa(req.empresaLogin.id);
    const ofertaFiltro = (req.usuario && req.usuario.ofertaId) || (req.query && req.query.oferta) || null;
    if (ofertaFiltro) leads = leads.filter(l => l.ofertaId === ofertaFiltro);
    if (req.papel !== 'gestor' && req.usuario) {
      leads = leads.filter(l => !l.atendenteId || l.atendenteId === req.usuario.id);
    }
    leads = leads.filter(l => l.etapa === etapa);

    // Situação do disparo em massa mais recente de cada telefone — pra 2 coisas:
    // (1) excluir quem já RECUSOU um disparo anterior, sempre, incondicional —
    // ninguém que respondeu "não quero" a uma campanha deveria receber outra;
    // (2) filtro opcional (apenasSituacao) pra reenviar só pra um grupo
    // específico ('nao_abriu' ou 'abriu_sem_responder'), mesmo critério dos
    // selos do card no CRM.
    const apenasSituacao = String((req.body && req.body.apenasSituacao) || '');
    const situacaoDisparoPorTelefone = await situacaoUltimoDisparoPorTelefone(req.empresaLogin.id);
    leads = leads.filter(l => {
      const situacao = (situacaoDisparoPorTelefone[soDigitos(l.telefoneRecomendado || '')] || {}).situacao;
      if (situacao === 'recusou') return false;
      if (apenasSituacao) return situacao === apenasSituacao;
      return true;
    });

    // Dedup por telefone — a mesma pessoa pode ter mais de um lead na coluna
    // (indicada por gente diferente, por exemplo).
    const vistos = new Set();
    const contatos = [];
    let semDadoLead = 0;
    for (const l of leads) {
      const tel = soDigitos(l.telefoneRecomendado || '');
      if (tel.length < 10 || vistos.has(tel)) continue;
      vistos.add(tel);
      // Ordem fixa {{1}} nome do recomendado · {{2}} quem recomendou · {{3}}
      // vendedor — ajusta pro N exato que o template pede (corta se pedir
      // menos). Se faltar dado (ex.: lead sem nome salvo) pro N pedido, NUNCA
      // manda em branco — a Meta recusa — fica de fora dessa leva.
      const paramsCompletos = [l.nomeRecomendado || '', l.nomeRecomendador || '', l.vendedor || empresa.nome].slice(0, nVars);
      if (paramsCompletos.length < nVars || paramsCompletos.some(p => !p.trim())) { semDadoLead++; continue; }
      contatos.push({ telefone: tel, params: paramsCompletos });
    }
    if (!contatos.length) {
      return res.status(400).json({ ok: false, erro: apenasSituacao
        ? 'Ninguém nesse grupo agora (ou só sobrou quem já recusou, ou sem nome salvo — esses ficam sempre de fora).'
        : (semDadoLead ? `Nenhum lead dessa coluna tem os ${nVars} dado(s) que o template "${template}" precisa (nome/recomendador/vendedor).` : 'Nenhum contato válido nessa coluna.') });
    }
    if (contatos.length > 1000) return res.status(400).json({ ok: false, erro: 'Mais de 1000 contatos nessa coluna — não dá num disparo só (limite de 1000).' });

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const resultado = await iniciarDisparoMassa(empresa, template, contatos, headerImageUrl);
    res.json({ ok: true, ...resultado, total: contatos.length });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

app.get('/minha-disparo/status', exigirLoginEmpresa, (req, res) => {
  res.json({ ok: true, status: _disparoStatus[req.empresaLogin.id] || null });
});

// Histórico de campanhas (mais recente primeiro) — pra listar na tela e abrir
// o relatório de cada uma.
app.get('/minha-disparos', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const snap = await DISPAROS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const disparos = [];
    snap.forEach(d => {
      const x = d.data();
      disparos.push({
        id: d.id, template: x.template, total: x.total, status: x.status,
        criadoEm: x.criadoEm, terminadoEm: x.terminadoEm,
        enviados: x.enviados || 0, falhas: x.falhas || 0, optout: x.optout || 0, bloqueados: x.bloqueados || 0
      });
    });
    disparos.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
    res.json({ ok: true, disparos });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Mapa telefone → { situacao, campanhaId } da campanha de DISPARO EM MASSA
// mais recente pra cada telefone (campanhaId != null — não entra mensagem 1:1
// do fluxo automático). `situacao` é um destes:
//   'nao_entregou'        — a Meta recusou o envio
//   'nao_abriu'           — entregue, WhatsApp nunca confirmou leitura
//   'abriu_sem_responder' — leu (✓✓ azul), mas não respondeu depois
//   'recusou'             — respondeu e a resposta é uma recusa (respostaEhNegativa)
//   'respondeu'           — respondeu qualquer outra coisa
// Usado pra separar nos cards do CRM quem "📬 Não abriu" / "😶 Não respondeu" /
// "🚫 Não quer mais", e pra EXCLUIR quem recusou de qualquer disparo futuro
// automaticamente — sem precisar de opt-out manual pra isso.
async function situacaoUltimoDisparoPorTelefone(empresaId) {
  const [outSnap, inSnap] = await Promise.all([
    MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'out').get(),
    MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'in').get()
  ]);

  const dispatchPorTelefone = {};
  outSnap.forEach(d => {
    const m = d.data();
    if (!m.campanhaId || !m.telefone) return;
    const atual = dispatchPorTelefone[m.telefone];
    if (atual && m.criadoEm <= atual.criadoEm) return;
    dispatchPorTelefone[m.telefone] = { status: m.status || 'enviado', criadoEm: m.criadoEm, campanhaId: m.campanhaId };
  });

  // Primeira resposta de cada telefone DEPOIS do disparo mais recente dele —
  // mesma convenção de calcularRespostasPorBotao (primeira, não a última),
  // pra bater com quem clica um botão de template do jeito esperado.
  const primeiraRespostaPorTelefone = {};
  inSnap.forEach(d => {
    const m = d.data();
    if (!m.telefone) return;
    const disparo = dispatchPorTelefone[m.telefone];
    if (!disparo || !disparo.criadoEm || m.criadoEm <= disparo.criadoEm) return;
    const atual = primeiraRespostaPorTelefone[m.telefone];
    if (!atual || m.criadoEm < atual.criadoEm) primeiraRespostaPorTelefone[m.telefone] = { texto: m.texto || '', criadoEm: m.criadoEm };
  });

  const resultado = {};
  for (const [telefone, disparo] of Object.entries(dispatchPorTelefone)) {
    let situacao;
    if (disparo.status === 'falhou') situacao = 'nao_entregou';
    else {
      const resposta = primeiraRespostaPorTelefone[telefone];
      if (!resposta) situacao = disparo.status === 'lido' ? 'abriu_sem_responder' : 'nao_abriu';
      else situacao = respostaEhNegativa(resposta.texto) ? 'recusou' : 'respondeu';
    }
    resultado[telefone] = { situacao, campanhaId: disparo.campanhaId };
  }
  return resultado;
}

// Relatório de uma campanha: cruza os contatos que foram no disparo com o
// status de entrega/leitura (MENSAGENS_CHAT_COL, casado por campanhaId), se
// responderam depois (CONVERSAS_COL.ultimaInboundEm posterior ao disparo) e se
// já recomendaram algum amigo (LEADS_COL.telefoneRecomendador).
// Nome de cada "momento" do pipeline — usado tanto no relatório quanto no
// disparo por coluna, pra não dessincronizar os rótulos.
const COLUNAS_PIPELINE_DISPARO = {
  nao_entregou: 'Não entregou',
  sem_resposta: 'Entregue, sem resposta',
  respondeu_sem_nome: 'Respondeu, mas não deu o nome',
  deu_nome_sem_recomendar: 'Deu o nome, mas não recomendou ninguém',
  recomendou: 'Recomendou pelo menos 1 amigo'
};

// Classifica cada contato do disparo no "momento" atual dele — cruza status de
// entrega (MENSAGENS_CHAT_COL), se respondeu depois (CONVERSAS_COL) e em que
// pé está a conversa (SESSOES_COL.etapa) e se já recomendou (LEADS_COL). É
// exatamente essa granularidade que permite um follow-up DIFERENTE pra quem
// nunca respondeu vs. quem respondeu mas travou no meio do fluxo.
async function calcularPipelineDisparo(disparo, empresaId) {
  const campanhaId = disparo._id;
  const msgsSnap = await MENSAGENS_CHAT_COL().where('campanhaId', '==', campanhaId).get();
  // Um contato pode ter mais de uma mensagem nessa campanha (reenvio automático
  // pra quem falhou, ver reenviarFalhasDisparo) — usa sempre a MAIS RECENTE, pra
  // um sucesso na 2ª tentativa substituir a falha da 1ª em vez de ficar ambíguo.
  const statusPorTelefone = {}, criadoEmPorTelefone = {};
  msgsSnap.forEach(d => {
    const m = d.data();
    if (criadoEmPorTelefone[m.telefone] && m.criadoEm <= criadoEmPorTelefone[m.telefone]) return;
    statusPorTelefone[m.telefone] = m.status || 'enviado';
    criadoEmPorTelefone[m.telefone] = m.criadoEm;
  });

  // Casa pela chave "solta" (últimos 8 dígitos) — o telefone da conversa vem
  // do wa_id que a MESMA Meta devolveu de quem respondeu de verdade, que pode
  // não bater dígito-a-dígito com o telefone digitado/importado na lista do
  // disparo (DDI, nono dígito do celular BR). Guarda a data MAIS RECENTE por
  // chave, caso duas pessoas de listas diferentes caiam na mesma chave.
  const convSnap = await CONVERSAS_COL().where('empresaId', '==', empresaId).get();
  const ultimaInboundPorChave = {};
  convSnap.forEach(d => {
    const c = d.data();
    if (!c.telefone) return;
    const k = chaveTelefoneFuzzy(c.telefone);
    if (!k) return;
    if (!ultimaInboundPorChave[k] || new Date(c.ultimaInboundEm || 0) > new Date(ultimaInboundPorChave[k])) {
      ultimaInboundPorChave[k] = c.ultimaInboundEm || null;
    }
  });

  const leadsSnap = await LEADS_COL().where('empresaId', '==', empresaId).get();
  const recomendouChaves = new Set();
  // Etapa do PRÓPRIO lead desse telefone (ele é o recomendado) — usado só pra
  // saber quem, dos contatos desse disparo, já está hoje na etapa "Comprou"
  // (pro funil visual enviadas→abertas→aceitas→compraram do relatório).
  const etapaPorTelefoneRecomendado = {};
  leadsSnap.forEach(d => {
    const l = d.data();
    if (l.telefoneRecomendador) recomendouChaves.add(chaveTelefoneFuzzy(l.telefoneRecomendador));
    if (l.telefoneRecomendado) etapaPorTelefoneRecomendado[l.telefoneRecomendado] = l.etapa;
  });

  const contatos = disparo.contatos || [];
  const chave = (tel) => (empresaId === EMPRESA_ID_PDN ? tel : `${empresaId}__${tel}`);
  const sessoes = await Promise.all(contatos.map(c => SESSOES_COL().doc(chave(c.telefone)).get()));
  const etapaPorTelefone = {};
  sessoes.forEach((snap, i) => { if (snap.exists) etapaPorTelefone[contatos[i].telefone] = snap.data().etapa; });

  const colunas = {}; Object.keys(COLUNAS_PIPELINE_DISPARO).forEach(k => { colunas[k] = []; });
  let entregues = 0, lidos = 0, falharam = 0, responderam = 0, recomendaram = 0, compraram = 0;

  for (const c of contatos) {
    const st = statusPorTelefone[c.telefone];
    if (st === 'entregue' || st === 'lido') entregues++;
    if (st === 'lido') lidos++;
    if (st === 'falhou') falharam++;
    const ultimaInbound = ultimaInboundPorChave[chaveTelefoneFuzzy(c.telefone)];
    const respondeu = !!(ultimaInbound && disparo.criadoEm && new Date(ultimaInbound) > new Date(disparo.criadoEm));
    if (respondeu) responderam++;
    const jaRecomendou = recomendouChaves.has(chaveTelefoneFuzzy(c.telefone));
    if (jaRecomendou) recomendaram++;
    if (/comprou|comprad/i.test(etapaPorTelefoneRecomendado[c.telefone] || '')) compraram++;

    const item = { telefone: c.telefone, nome: (c.params && c.params[0]) || null };
    let coluna;
    if (st === 'falhou') coluna = 'nao_entregou';
    else if (!respondeu) coluna = 'sem_resposta';
    else if (jaRecomendou) coluna = 'recomendou';
    else if (etapaPorTelefone[c.telefone] === 'coletando_contatos') coluna = 'deu_nome_sem_recomendar';
    else coluna = 'respondeu_sem_nome';
    colunas[coluna].push(item);
  }

  return {
    resumo: { total: contatos.length, entregues, lidos, falharam, responderam, recomendaram, compraram },
    colunas: Object.entries(COLUNAS_PIPELINE_DISPARO).map(([id, nome]) => ({ id, nome, contatos: colunas[id] }))
  };
}

// Agrupa os contatos do disparo pela PRIMEIRA resposta que deram depois dele
// (texto exato — cobre tanto clique em botão de Resposta Rápida, que chega
// como o próprio rótulo do botão, quanto texto livre digitado). Quem ainda não
// respondeu cai no grupo '(sem resposta)'. Serve pra reenviar (outro template,
// já fora da janela de 24h) só pra um grupo específico — ex: só quem clicou
// "Quero participar", sem misturar com quem recusou ou nunca respondeu.
// Diagnóstico: quantos telefones DISTINTOS mandaram alguma mensagem pra essa
// empresa depois de determinada data — SEM filtrar por quem está na lista do
// disparo (de propósito). Serve pra comparar com o "respostas únicas" que a
// própria Meta mostra: se esse número já vier menor que o da Meta, a
// diferença é de RECEBIMENTO (mensagem não chegou no nosso webhook); se vier
// igual/maior mas os grupos de resposta continuam menores, a diferença é de
// CRUZAMENTO de telefone (calcularRespostasPorBotao ainda não casando todo mundo).
async function contarInboundNoPeriodo(empresaId, desde) {
  const snap = await MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'in').get();
  const telefones = new Set();
  snap.forEach(d => {
    const m = d.data();
    if (desde && new Date(m.criadoEm) <= new Date(desde)) return;
    if (m.telefone) telefones.add(m.telefone);
  });
  return telefones.size;
}

async function calcularRespostasPorBotao(disparo, empresaId) {
  const contatos = disparo.contatos || [];
  // Casa pela chave "solta" (últimos 8 dígitos) — o telefone de quem responde
  // vem do wa_id que a Meta devolve, que pode não bater dígito-a-dígito com o
  // telefone digitado/importado na lista do disparo (DDI, nono dígito do
  // celular BR). Sem isso, dava '0 responderam' mesmo com clique real na Meta.
  const telefoneOriginalPorChave = new Map();
  contatos.forEach(c => { const k = chaveTelefoneFuzzy(c.telefone); if (k) telefoneOriginalPorChave.set(k, c.telefone); });
  const snap = await MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'in').get();
  const primeiraRespostaPorTelefone = {};
  snap.forEach(d => {
    const m = d.data();
    const telOriginal = telefoneOriginalPorChave.get(chaveTelefoneFuzzy(m.telefone));
    if (!telOriginal) return;
    if (disparo.criadoEm && new Date(m.criadoEm) <= new Date(disparo.criadoEm)) return; // só resposta DEPOIS do disparo
    const atual = primeiraRespostaPorTelefone[telOriginal];
    if (!atual || new Date(m.criadoEm) < new Date(atual.em)) {
      primeiraRespostaPorTelefone[telOriginal] = { texto: (m.texto || '').trim() || '(sem texto)', em: m.criadoEm };
    }
  });
  const grupos = {};
  for (const c of contatos) {
    const r = primeiraRespostaPorTelefone[c.telefone];
    const chave = r ? r.texto : '(sem resposta)';
    if (!grupos[chave]) grupos[chave] = [];
    grupos[chave].push({ telefone: c.telefone, nome: (c.params && c.params[0]) || null });
  }
  return Object.entries(grupos)
    .map(([resposta, contatos]) => ({ resposta, contatos }))
    .sort((a, b) => b.contatos.length - a.contatos.length);
}

app.get('/minha-disparos/:id/relatorio', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
    }
    const disparo = { ...doc.data(), _id: doc.id };
    const { resumo, colunas } = await calcularPipelineDisparo(disparo, req.empresaLogin.id);
    const respostas = await calcularRespostasPorBotao(disparo, req.empresaLogin.id);
    const diagnostico = { mensagensRecebidasNoPeriodo: await contarInboundNoPeriodo(req.empresaLogin.id, disparo.criadoEm) };

    // Funil visual (literal, topo largo → fundo estreito): Enviadas → Abertas
    // (confirmação de leitura) → Aceitas (respondeu sem recusar — usa a mesma
    // classificação dos selos "📬/😶/🚫" do CRM) → Compraram.
    const situacaoPorTelefone = await situacaoUltimoDisparoPorTelefone(req.empresaLogin.id);
    const aceitas = (disparo.contatos || []).filter(c => (situacaoPorTelefone[c.telefone] || {}).situacao === 'respondeu').length;
    const funil = [
      { label: 'Enviadas', valor: resumo.total },
      { label: 'Abertas', valor: resumo.lidos },
      { label: 'Aceitas', valor: aceitas },
      { label: 'Compraram', valor: resumo.compraram }
    ];

    res.json({
      ok: true,
      disparo: { id: doc.id, template: disparo.template, total: disparo.total, criadoEm: disparo.criadoEm, status: disparo.status },
      resumo,
      colunas,
      respostas,
      diagnostico,
      funil
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Junta TODOS os disparos já feitos com esse MESMO template (a Meta também
// soma assim, por template — não por "lote") — sem isso, um template mandado
// em 3 levas diferentes (lista original + retomada do que faltou + lista
// nova) aparecia como 3 relatórios separados, difícil de somar de cabeça.
// Dedup por telefone (quem recebeu em mais de uma leva conta só uma vez).
async function montarDisparoAgregado(empresaId, template) {
  const snap = await DISPAROS_COL().where('empresaId', '==', empresaId).where('template', '==', template).get();
  if (snap.empty) return null;
  const campanhaIds = [];
  const vistos = new Set();
  const contatos = [];
  let criadoEmMin = null;
  snap.forEach(d => {
    campanhaIds.push(d.id);
    const x = d.data();
    if (!criadoEmMin || new Date(x.criadoEm) < new Date(criadoEmMin)) criadoEmMin = x.criadoEm;
    (x.contatos || []).forEach(c => { if (c.telefone && !vistos.has(c.telefone)) { vistos.add(c.telefone); contatos.push(c); } });
  });
  return { campanhaIds, contatos, criadoEm: criadoEmMin, lotes: campanhaIds.length };
}

app.get('/minha-disparos/template/:template/relatorio', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const template = req.params.template;
    const agregado = await montarDisparoAgregado(req.empresaLogin.id, template);
    if (!agregado) return res.status(404).json({ ok: false, erro: 'Nenhum disparo encontrado com esse template.' });

    // Mesma lógica do relatório de um lote só: fica com a mensagem MAIS RECENTE
    // por telefone (cobre o reenvio automático de quem falhou na 1ª tentativa).
    const statusPorTelefone = {}, criadoEmPorTelefone = {};
    for (let i = 0; i < agregado.campanhaIds.length; i += 30) {
      const lote = agregado.campanhaIds.slice(i, i + 30);
      const msgsSnap = await MENSAGENS_CHAT_COL().where('campanhaId', 'in', lote).get();
      msgsSnap.forEach(d => {
        const m = d.data();
        if (criadoEmPorTelefone[m.telefone] && m.criadoEm <= criadoEmPorTelefone[m.telefone]) return;
        statusPorTelefone[m.telefone] = m.status || 'enviado';
        criadoEmPorTelefone[m.telefone] = m.criadoEm;
      });
    }
    let entregues = 0, lidos = 0, falharam = 0;
    agregado.contatos.forEach(c => {
      const st = statusPorTelefone[c.telefone];
      if (st === 'entregue' || st === 'lido') entregues++;
      if (st === 'lido') lidos++;
      if (st === 'falhou') falharam++;
    });

    const disparoAgregado = { criadoEm: agregado.criadoEm, contatos: agregado.contatos };
    const respostas = await calcularRespostasPorBotao(disparoAgregado, req.empresaLogin.id);
    const responderam = respostas.filter(g => g.resposta !== '(sem resposta)').reduce((n, g) => n + g.contatos.length, 0);
    const diagnostico = { mensagensRecebidasNoPeriodo: await contarInboundNoPeriodo(req.empresaLogin.id, agregado.criadoEm) };

    res.json({
      ok: true,
      disparo: { id: null, template, total: agregado.contatos.length, criadoEm: agregado.criadoEm, status: 'agregado', lotes: agregado.lotes },
      resumo: { total: agregado.contatos.length, entregues, lidos, falharam, responderam, recomendaram: 0 },
      colunas: [],
      respostas,
      diagnostico
    });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Redispara pra um grupo de resposta, mas olhando pra TODOS os lotes desse
// template (versão agregada do /minha-disparos/:id/resposta/disparar).
app.post('/minha-disparos/template/:template/resposta/disparar', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const templateOrigem = req.params.template;
    const resposta = String((req.body && req.body.resposta) || '');
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o template.' });
    const headerImageUrl = String((req.body && req.body.headerImageUrl) || '').trim() || null;
    const erroHeader = await validarHeaderTemplate(empresa, template, headerImageUrl);
    if (erroHeader) return res.status(400).json({ ok: false, erro: erroHeader });

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const agregado = await montarDisparoAgregado(req.empresaLogin.id, templateOrigem);
    if (!agregado) return res.status(404).json({ ok: false, erro: 'Nenhum disparo encontrado com esse template.' });
    const grupos = await calcularRespostasPorBotao({ criadoEm: agregado.criadoEm, contatos: agregado.contatos }, req.empresaLogin.id);
    const alvo = grupos.find(g => g.resposta === resposta);
    // Reaproveita os parâmetros (nome, recomendador etc.) que o disparo ORIGINAL
    // já tinha pra cada contato — a Meta recusa parâmetro de template em branco,
    // então nunca manda [] fixo pra um template que precisa de variável.
    const infoTplResp = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVarsResp = infoTplResp ? infoTplResp.n : 0;
    const paramsOrigemPorTelResp = {};
    agregado.contatos.forEach(c => { paramsOrigemPorTelResp[c.telefone] = c.params || []; });
    let semDadoResp = 0;
    const contatos = (alvo ? alvo.contatos : [])
      .map(c => ({ telefone: c.telefone, params: (paramsOrigemPorTelResp[c.telefone] || []).map(x => String(x == null ? '' : x)) }))
      .filter(c => {
        if (nVarsResp === 0) return true;
        const ok = c.params.length >= nVarsResp && c.params.slice(0, nVarsResp).every(p => p.trim());
        if (!ok) semDadoResp++;
        return ok;
      })
      .map(c => ({ telefone: c.telefone, params: c.params.slice(0, nVarsResp) }));
    if (!contatos.length) {
      return res.status(400).json({ ok: false, erro: semDadoResp
        ? `Ninguém com essa resposta tem os ${nVarsResp} dado(s) que o template "${template}" precisa (nome/recomendador do disparo original) — escolha um template SEM variáveis no corpo.`
        : 'Ninguém com essa resposta agora — nada pra disparar.' });
    }

    const resultado = await iniciarDisparoMassa(empresa, template, contatos, headerImageUrl);
    res.json({ ok: true, ...resultado, resposta, disparadoDeTemplate: templateOrigem });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Disparo por COLUNA do pipeline — dá pra usar um template DIFERENTE pra quem
// nunca respondeu vs. quem respondeu mas travou no meio do fluxo. Recalcula a
// coluna na hora (não confia em cache) e cria uma campanha NOVA (rastreável
// como qualquer outra), sem mexer no disparo original.
app.post('/minha-disparos/:id/pipeline/disparar', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const coluna = String((req.body && req.body.coluna) || '');
    if (!COLUNAS_PIPELINE_DISPARO[coluna]) return res.status(400).json({ ok: false, erro: 'Coluna inválida.' });
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o template.' });

    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
    }
    const disparo = { ...doc.data(), _id: doc.id };

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const { colunas } = await calcularPipelineDisparo(disparo, req.empresaLogin.id);
    const alvo = colunas.find(c => c.id === coluna);
    // Reaproveita os parâmetros (nome, recomendador etc.) que o disparo ORIGINAL
    // já tinha pra cada contato — nunca manda [] fixo (Meta recusa variável em branco).
    const infoTplCol = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVarsCol = infoTplCol ? infoTplCol.n : 0;
    const paramsOrigemPorTelCol = {};
    (disparo.contatos || []).forEach(c => { paramsOrigemPorTelCol[c.telefone] = c.params || []; });
    let semDadoCol = 0;
    const contatos = (alvo ? alvo.contatos : [])
      .map(c => ({ telefone: c.telefone, params: (paramsOrigemPorTelCol[c.telefone] || []).map(x => String(x == null ? '' : x)) }))
      .filter(c => {
        if (nVarsCol === 0) return true;
        const ok = c.params.length >= nVarsCol && c.params.slice(0, nVarsCol).every(p => p.trim());
        if (!ok) semDadoCol++;
        return ok;
      })
      .map(c => ({ telefone: c.telefone, params: c.params.slice(0, nVarsCol) }));
    if (!contatos.length) {
      return res.status(400).json({ ok: false, erro: semDadoCol
        ? `Ninguém nessa coluna tem os ${nVarsCol} dado(s) que o template "${template}" precisa (nome/recomendador do disparo original) — escolha um template SEM variáveis no corpo.`
        : 'Ninguém nessa coluna agora — nada pra disparar.' });
    }

    const resultado = await iniciarDisparoMassa(empresa, template, contatos);
    res.json({ ok: true, ...resultado, coluna, disparadoDe: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Redispara (outro template) SÓ pra quem deu UMA resposta específica a esse
// disparo (ex: só quem clicou "Quero participar da seleção") — útil quando a
// janela de 24h já fechou e só um template novo alcança essas pessoas de novo,
// sem misturar com quem recusou ou nunca respondeu. Recalcula na hora (não
// confia em cache) e cria uma campanha NOVA, não mexe na original.
app.post('/minha-disparos/:id/resposta/disparar', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const resposta = String((req.body && req.body.resposta) || '');
    const template = String((req.body && req.body.template) || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o template.' });
    const headerImageUrl = String((req.body && req.body.headerImageUrl) || '').trim() || null;
    const erroHeader = await validarHeaderTemplate(empresa, template, headerImageUrl);
    if (erroHeader) return res.status(400).json({ ok: false, erro: erroHeader });

    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
    }
    const disparo = { ...doc.data(), _id: doc.id };

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const grupos = await calcularRespostasPorBotao(disparo, req.empresaLogin.id);
    const alvo = grupos.find(g => g.resposta === resposta);
    // Reaproveita os parâmetros (nome, recomendador etc.) que o disparo ORIGINAL
    // já tinha pra cada contato — nunca manda [] fixo (Meta recusa variável em branco).
    const infoTplResp2 = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVarsResp2 = infoTplResp2 ? infoTplResp2.n : 0;
    const paramsOrigemPorTelResp2 = {};
    (disparo.contatos || []).forEach(c => { paramsOrigemPorTelResp2[c.telefone] = c.params || []; });
    let semDadoResp2 = 0;
    const contatos = (alvo ? alvo.contatos : [])
      .map(c => ({ telefone: c.telefone, params: (paramsOrigemPorTelResp2[c.telefone] || []).map(x => String(x == null ? '' : x)) }))
      .filter(c => {
        if (nVarsResp2 === 0) return true;
        const ok = c.params.length >= nVarsResp2 && c.params.slice(0, nVarsResp2).every(p => p.trim());
        if (!ok) semDadoResp2++;
        return ok;
      })
      .map(c => ({ telefone: c.telefone, params: c.params.slice(0, nVarsResp2) }));
    if (!contatos.length) {
      return res.status(400).json({ ok: false, erro: semDadoResp2
        ? `Ninguém com essa resposta tem os ${nVarsResp2} dado(s) que o template "${template}" precisa (nome/recomendador do disparo original) — escolha um template SEM variáveis no corpo.`
        : 'Ninguém com essa resposta agora — nada pra disparar.' });
    }

    const resultado = await iniciarDisparoMassa(empresa, template, contatos, headerImageUrl);
    res.json({ ok: true, ...resultado, resposta, disparadoDe: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Redispara SÓ pra quem ainda não respondeu essa campanha (recalcula na hora,
// não confia em cache) — cria uma campanha NOVA, não mexe na original.
app.post('/minha-disparos/:id/redisparar', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
    }
    const disparo = doc.data();
    const template = String((req.body && req.body.template) || disparo.template || '').trim();
    if (!template) return res.status(400).json({ ok: false, erro: 'Informe o template.' });

    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const convSnap = await CONVERSAS_COL().where('empresaId', '==', req.empresaLogin.id).get();
    const ultimaInboundPorTelefone = {};
    convSnap.forEach(d => { const c = d.data(); if (c.telefone) ultimaInboundPorTelefone[c.telefone] = c.ultimaInboundEm || null; });
    const contatos = (disparo.contatos || []).filter(c => {
      const ultimaInbound = ultimaInboundPorTelefone[c.telefone];
      return !(ultimaInbound && disparo.criadoEm && new Date(ultimaInbound) > new Date(disparo.criadoEm));
    });
    if (!contatos.length) return res.status(400).json({ ok: false, erro: 'Todo mundo dessa campanha já respondeu — nada pra redisparar.' });

    const resultado = await iniciarDisparoMassa(empresa, template, contatos);
    res.json({ ok: true, ...resultado, redisparadoDe: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Retoma um disparo INTERROMPIDO (fica preso em "em_andamento" pra sempre) — o
// loop de disparo mora só na MEMÓRIA do processo (_disparoStatus), então um
// deploy/restart do servidor no meio de uma campanha grande mata o loop sem
// avisar ninguém: o Firestore nunca recebe o 'concluido' final. Diferente do
// /redisparar (que reenvia pra quem não RESPONDEU, de propósito — reengajamento
// mesmo em campanha 100% concluída), aqui a checagem é por quem já foi ENVIADO
// de fato (via o log de mensagens, campanhaId) — assim ninguém que já recebeu
// leva o mesmo template de novo (e paga de novo) só porque não respondeu.
app.post('/minha-disparos/:id/retomar', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresa = await getEmpresaById(req.empresaLogin.id);
    if (empresa.whatsappTipo !== 'oficial') {
      return res.status(400).json({ ok: false, erro: 'O disparo em massa só funciona no modo API Oficial da Meta.' });
    }
    const doc = await DISPAROS_COL().doc(req.params.id).get();
    if (!doc.exists || doc.data().empresaId !== req.empresaLogin.id) {
      return res.status(404).json({ ok: false, erro: 'Disparo não encontrado' });
    }
    const disparo = doc.data();
    const rodando = _disparoStatus[empresa.id];
    if (rodando && !rodando.terminado) return res.status(409).json({ ok: false, erro: 'Já existe um disparo em andamento. Aguarde terminar.' });

    const jaEnviadosSnap = await MENSAGENS_CHAT_COL().where('campanhaId', '==', req.params.id).where('direcao', '==', 'out').get();
    const jaEnviados = new Set();
    jaEnviadosSnap.forEach(d => { const t = d.data().telefone; if (t) jaEnviados.add(t); });

    const restantes = (disparo.contatos || []).filter(c => !jaEnviados.has(c.telefone));
    if (!restantes.length) {
      // Todo mundo já tinha sido enviado de fato — só faltou o Firestore
      // registrar o 'concluido' (o processo morreu bem no fim). Não cria
      // campanha nova, só corrige o status da existente.
      await doc.ref.set({ status: 'concluido', terminadoEm: new Date().toISOString(), enviados: jaEnviados.size }, { merge: true });
      return res.json({ ok: true, jaCompleto: true, jaEnviadosAntes: jaEnviados.size, total: disparo.total });
    }

    const resultado = await iniciarDisparoMassa(empresa, disparo.template, restantes, empresa.disparoTemplateImagemUrl);
    res.json({ ok: true, ...resultado, retomadoDe: req.params.id, jaEnviadosAntes: jaEnviados.size });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Reconstrói RETROATIVAMENTE o último disparo em massa que rodou ANTES desse
// rastreio por campanha existir — as mensagens de template já ficavam salvas
// (registrarMensagem sempre gravou), só não tinham campanhaId. Agrupa os envios
// de template mais recentes desse empresa que ainda não pertencem a nenhuma
// campanha, pelo mesmo nome de template + dentro de uma janela de tempo, cria
// um DISPAROS_COL retroativo com esse lote e carimba campanhaId nas mensagens
// — depois disso o relatório funciona igual a qualquer campanha nova. Rodar de
// novo não duplica: mensagem já tagueada nunca entra de novo no cálculo.
app.post('/minha-disparos/reconstruir-ultimo', exigirLoginEmpresa, exigirGestorOuVendedor, exigirUsuarioSemOferta, async (req, res) => {
  try {
    const empresaId = req.empresaLogin.id;
    const snap = await MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'out').get();
    const candidatas = [];
    snap.forEach(d => {
      const m = d.data();
      if (m.campanhaId) return; // já pertence a uma campanha rastreada
      if (typeof m.texto === 'string' && m.texto.startsWith('[template: ') && m.texto.endsWith(']')) {
        candidatas.push({ ref: d.ref, telefone: m.telefone, criadoEm: m.criadoEm, template: m.texto.slice(11, -1) });
      }
    });
    if (!candidatas.length) return res.status(404).json({ ok: false, erro: 'Não encontrei nenhum disparo de template antigo, sem campanha, pra reconstruir.' });
    candidatas.sort((a, b) => new Date(b.criadoEm) - new Date(a.criadoEm));
    const maisRecente = candidatas[0];
    // Um disparo em lote manda tudo em minutos (350ms de intervalo entre cada);
    // 3h de janela é folga generosa sem misturar com um disparo antigo diferente.
    const limite = new Date(maisRecente.criadoEm).getTime() - 3 * 60 * 60 * 1000;
    const lote = candidatas.filter(c => c.template === maisRecente.template && new Date(c.criadoEm).getTime() >= limite);
    const vistos = new Set();
    const unicos = lote.filter(c => { if (vistos.has(c.telefone)) return false; vistos.add(c.telefone); return true; });
    unicos.sort((a, b) => new Date(a.criadoEm) - new Date(b.criadoEm));

    const disparoRef = await DISPAROS_COL().add({
      empresaId, template: maisRecente.template,
      contatos: unicos.map(c => ({ telefone: c.telefone, params: [] })),
      total: unicos.length, status: 'concluido',
      criadoEm: unicos[0].criadoEm, terminadoEm: unicos[unicos.length - 1].criadoEm,
      reconstruido: true
    });
    const campanhaId = disparoRef.id;
    const batch = db.batch();
    unicos.forEach(c => batch.update(c.ref, { campanhaId }));
    await batch.commit();

    res.json({ ok: true, campanhaId, total: unicos.length, template: maisRecente.template });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Cancela agendamentos ainda pendentes de "chamar o recomendado" desta empresa —
// útil pra abortar disparos de teste antes de saírem (evita cobrança à toa na
// API Oficial). Não afeta o que já foi enviado, só o que ainda está na fila.
app.post('/minha-disparo/cancelar-recomendados-pendentes', exigirLoginEmpresa, exigirGestorOuVendedor, async (req, res) => {
  try {
    const snap = await AGENDAMENTOS_COL()
      .where('status', '==', 'pendente')
      .where('empresaId', '==', req.empresaLogin.id)
      .where('tipo', '==', 'iniciar_conversa_recomendado')
      .get();
    const batch = db.batch();
    let n = 0;
    snap.forEach(doc => { batch.update(doc.ref, { status: 'cancelado' }); n++; });
    if (n) await batch.commit();
    res.json({ ok: true, cancelados: n });
  } catch (err) {
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// UPLOAD DE ARQUIVO — Firebase Storage
// ============================================================

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const tiposPermitidos = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
    if (tiposPermitidos.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Tipo de arquivo não permitido. Use JPEG, PNG, WebP ou PDF.'));
    }
  }
});

app.post('/upload-arquivo', exigirLoginEmpresa, exigirGestor, uploadMiddleware.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, erro: 'Nenhum arquivo enviado.' });
    }

    const empresaId = req.empresaLogin.id;
    const timestamp = Date.now();
    const nomeArquivo = `vouchers/${empresaId}/${timestamp}_${req.file.originalname.replace(/\s+/g, '_')}`;

    const url = await salvarArquivo(nomeArquivo, req.file.buffer, req.file.mimetype);

    res.json({ ok: true, url });
  } catch (err) {
    console.error('Erro ao fazer upload:', err.message);
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// Upload pra anexar em Conversas (atendente manda foto/áudio/vídeo/documento pro
// cliente) — qualquer usuário logado (não só gestor), mais tipos, limite maior
// (áudio/vídeo pesam mais que imagem de voucher).
const uploadChatMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const permitidosExatos = [
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain'
    ];
    const ok = permitidosExatos.includes(file.mimetype) || /^(image|audio|video)\//.test(file.mimetype);
    if (ok) cb(null, true);
    else cb(new Error('Tipo de arquivo não suportado.'));
  }
});

app.post('/minha-conversas/upload', exigirLoginEmpresa, uploadChatMiddleware.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Nenhum arquivo enviado.' });
    const empresaId = req.empresaLogin.id;
    const timestamp = Date.now();
    const nomeArquivo = `conversas/${empresaId}/${timestamp}_${req.file.originalname.replace(/\s+/g, '_')}`;
    const url = await salvarArquivo(nomeArquivo, req.file.buffer, req.file.mimetype);
    res.json({ ok: true, url, mimetype: req.file.mimetype, originalname: req.file.originalname });
  } catch (err) {
    console.error('Erro ao fazer upload (conversas):', err.message);
    res.status(500).json({ ok: false, erro: err.message });
  }
});

// ============================================================
// EXECUTOR DE AGENDAMENTOS — roda a cada 3 minutos
// ============================================================

async function processarAgendamento(agendamento) {
  // Resolve a empresa dona do agendamento e processa dentro do contexto dela,
  // pra que os envios saiam pelo WhatsApp correto. Agendamentos antigos (sem
  // empresaId) caem na PDN — comportamento de hoje.
  const empresaId = agendamento.empresaId || EMPRESA_ID_PDN;
  let empresa = null;
  try {
    empresa = await getEmpresaById(empresaId);
  } catch (err) {
    console.error('Erro ao resolver empresa do agendamento:', err.message);
  }
  if (!empresa) empresa = await getEmpresa();

  // Rede de lojas: reaplica a oferta que estava ativa quando o agendamento foi
  // criado (carimbada em criarAgendamento) — sem isso, todo follow-up/disparo
  // agendado saía com o conteúdo cru da empresa (a oferta Padrão), mesmo
  // quando quem originou o agendamento estava numa loja diferente.
  if (agendamento.ofertaId) {
    empresa = aplicarOferta(empresa, agendamento.ofertaId);
  }
  if (agendamento.nicho) {
    empresa = aplicarNicho(empresa, agendamento.nicho);
  }

  const contexto = {
    empresa,
    empresaId: empresa.id || empresaId,
    zapi: zapiDaEmpresa(empresa)
  };
  return tenantContext.run(contexto, () => processarAgendamentoInterno(agendamento));
}

async function processarAgendamentoInterno(agendamento) {
  const empresa = await getEmpresa();

  // Follow-up automático de disparo em massa: N dias depois do disparo
  // original, reenvia (outro template, configurado à parte) só pra quem, a
  // essa altura, está 'nao_abriu' ou 'abriu_sem_responder' — recalcula na
  // hora (não confia em nada guardado no momento do agendamento), então já
  // exclui sozinho quem recusou ou respondeu depois desse meio-tempo.
  if (agendamento.tipo === 'followup_disparo_nao_abriu') {
    const { campanhaId, template, headerMediaUrl } = agendamento.dados || {};
    if (!campanhaId || !template) return;
    const doc = await DISPAROS_COL().doc(campanhaId).get();
    if (!doc.exists) return;
    const contatosOrigem = doc.data().contatos || [];
    const situacaoPorTelefone = await situacaoUltimoDisparoPorTelefone(empresa.id);
    const alvo = contatosOrigem.filter(c => {
      const situacao = (situacaoPorTelefone[c.telefone] || {}).situacao;
      return situacao === 'nao_abriu' || situacao === 'abriu_sem_responder';
    });
    if (!alvo.length) return;
    const infoTpl = await getTemplateInfo(oficialDaEmpresa(empresa), template);
    const nVars = infoTpl ? infoTpl.n : 0;
    // Reaproveita os PARÂMETROS REAIS (nome, recomendador etc.) que o disparo
    // original já tinha pra cada contato — nunca preenche com texto vazio
    // (a Meta recusa parâmetro de template em branco). Quem não tem dado
    // suficiente pro template escolhido fica de fora dessa leva, sem quebrar
    // o resto — e loga pra dar pra perceber que ficou gente de fora.
    let semDadoSuficiente = 0;
    const contatos = alvo
      .map(c => ({ telefone: c.telefone, params: (c.params || []).map(x => String(x == null ? '' : x)) }))
      .filter(c => {
        if (nVars === 0) return true;
        const ok = c.params.length >= nVars && c.params.slice(0, nVars).every(p => p.trim());
        if (!ok) semDadoSuficiente++;
        return ok;
      })
      .map(c => ({ telefone: c.telefone, params: c.params.slice(0, nVars) }));
    if (semDadoSuficiente) console.warn(`[FOLLOWUP-NAO-ABRIU] ${semDadoSuficiente} contato(s) sem dado suficiente pro template "${template}" (precisa de ${nVars} variável(is)) — ficaram de fora dessa leva.`);
    if (!contatos.length) return;
    await iniciarDisparoMassa(empresa, template, contatos, headerMediaUrl);
    return;
  }

  if (agendamento.tipo === 'confirmar_agendamento_check') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const sessao = await getSessaoRecomendado(telefone);
    // Guard de staleness: se a sessão mudou desde que o check foi agendado
    // (resetou, marcou outro agendamento, etc.), não manda mensagem à toa.
    if (!sessao || sessao.etapa !== 'finalizado' || sessao.ultimaMensagemEm !== agendamento.marcaTempoReferencia) return;
    await sendText(telefone, substituirVariaveis(empresa.posConfirmacaoCheck || EMPRESA_PADRAO.posConfirmacaoCheck, variaveisRec(sessao, empresa)));
    return;
  }

  // Menu do recomendado enviado com intervalo, caso ele não tenha reagido ao "gostou?".
  if (agendamento.tipo === 'menu_apos_reacao') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const sessao = await getSessaoRecomendado(telefone);
    if (!sessao || sessao.etapa !== 'aguardando_reacao_presente') return; // já respondeu / mudou de estado
    await enviarMenuEFollowupRec(telefone, sessao, empresa);
    return;
  }

  // Revezamento de atendimento: se ninguém assumiu (botPausado) em 1 min,
  // escala o aviso pro próximo atendente online.
  if (agendamento.tipo === 'escalar_aviso_atendente') {
    const { telefone, nomePessoa, excluirIds, tentativa } = agendamento.dados;
    const chave = `${empresa.id}__${telefone}`;
    const convSnap = await CONVERSAS_COL().doc(chave).get();
    const conv = convSnap.exists ? convSnap.data() : {};
    if (conv.botPausado) {
      console.log(`[REVEZAMENTO] ${telefone} já foi assumido — não escalona mais`);
      return;
    }
    await avisarAtendenteRevezamento(telefone, nomePessoa, empresa, excluirIds, tentativa);
    return;
  }

  // Lembrete repetido (sem escalar/revezar) pra quem pediu atendente pelo
  // caminho "normal" (avisarAtendente — atendente oficial único, não o
  // carrossel de revezamento): se ninguém assumiu em 10 min, manda o mesmo
  // aviso de novo com um prefixo de lembrete, e reagenda a próxima tentativa
  // — até MAX_LEMBRETES_ATENDENTE (ver comentário em avisarAtendente: 1 aviso
  // só não bastava na prática, as pessoas não ficam de olho no painel).
  if (agendamento.tipo === 'lembrete_atendente_sem_resposta') {
    const { telefone, nomePessoa, tentativa } = agendamento.dados;
    const chave = `${empresa.id}__${telefone}`;
    const convSnap = await CONVERSAS_COL().doc(chave).get();
    const conv = convSnap.exists ? convSnap.data() : {};
    if (!conv.precisaAtendente) {
      console.log(`[LEMBRETE-ATENDENTE] ${telefone} já foi assumido — não lembra de novo`);
      return;
    }
    const numAt = await getNumeroAvisoAtendente(empresa);
    if (numAt) {
      const nome = (nomePessoa || '').split(' ')[0] || 'Um cliente';
      const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
      const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
      const msg = `🔔 *Lembrete — atendimento ainda sem resposta*\n\n${nome} pediu pra falar com um atendente${empresa.nome ? ` na ${empresa.nome}` : ''} e ainda ninguém assumiu.\n\n👉 Responda pelo sistema (abre direto na conversa):\n${link}`;
      await enviarSemLog(numAt, msg);
    }
    await agendarLembreteAtendenteSemResposta(telefone, nomePessoa, empresa, (tentativa || 1) + 1);
    return;
  }

  // Lembrete de retorno agendado numa conversa (ex.: "cliente pediu pra ligar mais
  // tarde"). Avisa só o atendente que agendou, não é revezamento.
  if (agendamento.tipo === 'lembrete_retorno_atendente') {
    const { telefone, atendenteId, atendenteNome, mensagem } = agendamento.dados;
    const chave = `${empresa.id}__${telefone}`;
    const convSnap = await CONVERSAS_COL().doc(chave).get();
    const conv = convSnap.exists ? convSnap.data() : {};
    if (!conv.lembreteRetorno) {
      console.log(`[LEMBRETE] ${telefone} — cancelado ou já tratado, não notifica`);
      return; // foi cancelado (ou reagendado, o que sobrescreve o campo)
    }
    // Manda a mensagem automática pro CLIENTE, se foi configurada uma — só entrega
    // se a conversa ainda estiver na janela de 24h (texto livre); fora da janela a
    // Meta recusa e não há como avisar aqui (seria preciso um template).
    if (mensagem && mensagem.trim()) {
      try { await sendText(telefone, mensagem.trim()); console.log(`[LEMBRETE] mensagem automática enviada pra ${telefone}`); }
      catch (e) { console.warn('[LEMBRETE] falha ao mandar mensagem automática:', e.message); }
    }
    await CONVERSAS_COL().doc(chave).set({
      precisaAtendente: true, precisaAtendenteEm: new Date().toISOString(), lembreteRetorno: null
    }, { merge: true });
    let telAtendente = null;
    if (atendenteId) {
      try { const u = await USUARIOS_COL().doc(atendenteId).get(); if (u.exists) telAtendente = soDigitosTel(u.data().telefone); } catch (e) {}
    }
    if (!telAtendente) telAtendente = await getNumeroAvisoAtendente(empresa);
    if (telAtendente) {
      const base = process.env.APP_BASE_URL || 'https://www.recomendaleads.com.br';
      const link = `${base}/conversas?tel=${encodeURIComponent(soDigitosTel(telefone))}`;
      const linhaMsg = (mensagem && mensagem.trim()) ? `\n✅ A mensagem automática já foi enviada pro cliente.` : '';
      await enviarSemLog(telAtendente, `⏰ *Lembrete de retorno*\n\n${atendenteNome ? atendenteNome + ', você' : 'Você'} agendou pra voltar nesta conversa agora.${linhaMsg}\n\n👉 ${link}`);
    }
    return;
  }

  if (agendamento.tipo === 'iniciar_conversa_recomendado') {
    const { contato, nomeRecomendador, vendedorNome, telefoneRecomendador } = agendamento.dados;

    // 🛡️ Trava anti-ban: se a empresa está no modo FULL (inbound/seguro), NUNCA
    // dispara pros amigos — nem disparos antigos que ficaram na fila do modo Basic.
    // No Full o amigo é quem chama; disparo frio é o gatilho do shadow ban.
    if (modoRecAtual(empresa) === 'full') {
      console.log(`[DISPARO BLOQUEADO] empresa em modo Full — disparo frio pra ${contato.telefone} não enviado (inbound only)`);
      return;
    }

    // ✅ CORREÇÃO: verifica se o número está pausado antes de iniciar
    // Se stop1 foi enviado após o agendamento ser criado, não inicia a conversa
    if (contato.telefone && await numeroEstaPausado(contato.telefone)) {
      console.log(`[AGENDAMENTO IGNORADO] ${contato.telefone} está pausado (stop1) — conversa não iniciada`);
      return;
    }

    await iniciarConversaRecomendado(contato, nomeRecomendador, vendedorNome, empresa, telefoneRecomendador);
    return;
  }

  if (agendamento.tipo === 'followup_recomendado') {
    const { telefone, indiceFollowup } = agendamento.dados;

    // ✅ CORREÇÃO: verifica se o número está pausado antes de enviar follow-up
    if (await numeroEstaPausado(telefone)) {
      console.log(`[AGENDAMENTO IGNORADO] ${telefone} está pausado (stop1) — follow-up não enviado`);
      return;
    }

    const sessaoAtual = await getSessaoRecomendado(telefone);

    if (!sessaoAtual || sessaoAtual.ultimaMensagemEm !== agendamento.marcaTempoReferencia) {
      return;
    }

    const cadencia = empresa.cadenciaFollowupRecomendado || [];
    const proximo = cadencia[indiceFollowup];
    if (!proximo) return;

    const variaveisFollowup = {
      nomeRecomendado: sessaoAtual.nomeRecomendado ? sessaoAtual.nomeRecomendado.split(' ')[0] : 'você',
      recomendado: sessaoAtual.nomeRecomendado ? sessaoAtual.nomeRecomendado.split(' ')[0] : 'você',
      recomendador: sessaoAtual.nomeRecomendador ? sessaoAtual.nomeRecomendador.split(' ')[0] : 'seu amigo',
      vendedor: sessaoAtual.vendedorNome || empresa.nome,
      empresa: empresa.nome
    };
    // Insistência com o amigo (recomendado) — pode cair FORA da janela de 24h, então
    // no oficial usa o template desta mensagem (cada uma tem o seu, sem padrão
    // compartilhado). {{1}} nome do recomendado, {{2}} quem recomendou, {{3}} vendedor.
    const templateEscolhido = proximo.template && String(proximo.template).trim();
    // Sem texto E sem template = mensagem em branco (linha adicionada mas nunca
    // preenchida) — não manda nada em branco, só avança pra próxima da cadência.
    if ((proximo.texto || '').trim() || templateEscolhido) {
      await sendTextOuTemplate(
        telefone,
        substituirVariaveis(proximo.texto, variaveisFollowup),
        templateEscolhido,
        [variaveisFollowup.nomeRecomendado, variaveisFollowup.recomendador, variaveisFollowup.vendedor]
      );
    } else {
      console.log(`[FOLLOWUP RECOMENDADO] mensagem ${indiceFollowup} vazia (sem texto e sem template) — pulando envio`);
    }
    const novaMarca = new Date().toISOString();
    await saveSessaoRecomendado(telefone, { ultimaMensagemEm: novaMarca });
    await agendarProximoFollowup(telefone, empresa, novaMarca, indiceFollowup + 1);
    return;
  }

  // Recomendado pediu "vou usar depois → receber um lembrete depois": chegou o
  // prazo prometido (ver agendarLembreteRecomendadoDepois/posLembretePrazoDias).
  // Reabre o menu principal — só se ele ainda estiver 'finalizado' (não usou o
  // presente nem entrou noutro fluxo nesse meio tempo). No Oficial, dias
  // depois é bem fora da janela de 24h — sendTextOuTemplate já cuida de exigir
  // um template configurado (campo dedicado oficialTemplateLembreteDepois, na
  // própria tela "Conversa do Recomendado") e não manda nada (só loga) se não
  // tiver nenhum.
  if (agendamento.tipo === 'lembrete_recomendado_depois') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const sessaoAtual = await getSessaoRecomendado(telefone);
    if (!sessaoAtual || sessaoAtual.etapa !== 'finalizado') return; // já mudou de estado nesse meio tempo
    const vars = variaveisRec(sessaoAtual, empresa);
    const templateEscolhido = empresa.oficialTemplateLembreteDepois && String(empresa.oficialTemplateLembreteDepois).trim();
    const enviou = await sendTextOuTemplate(
      telefone,
      substituirVariaveis(empresa.posLembreteMensagem || EMPRESA_PADRAO.posLembreteMensagem, vars),
      templateEscolhido,
      [vars.nomeRecomendado, vars.recomendador, vars.vendedor]
    );
    if (enviou) await saveSessaoRecomendado(telefone, { etapa: 'aguardando_resposta_lembrete_depois', ultimaMensagemEm: new Date().toISOString() });
    return;
  }

  // Follow-up — Sem resposta (CLIENTE): nunca respondeu ao "qual é o seu nome?".
  if (agendamento.tipo === 'followup_cliente_inicial') {
    const { telefone, indiceFollowup } = agendamento.dados;

    if (await numeroEstaPausado(telefone)) {
      console.log(`[AGENDAMENTO IGNORADO] ${telefone} está pausado (stop1) — follow-up cliente não enviado`);
      return;
    }

    const sessaoAtual = await getSessao(telefone);
    // Stale se já respondeu (etapa avançou) OU se a conversa foi reiniciada
    // (resetSessao + novo iniciarConversa gera um criadoEm novo).
    if (!sessaoAtual || sessaoAtual.etapa !== 'aguardando_nome' || sessaoAtual.criadoEm !== agendamento.marcaTempoReferencia) {
      return;
    }

    const cadencia = empresa.cadenciaFollowupClienteInicial || [];
    const proximo = cadencia[indiceFollowup];
    if (!proximo) return;

    // O nome do cliente ainda não é conhecido nesta etapa — só {empresa} disponível.
    // Cada mensagem tem o seu próprio template, sem padrão compartilhado.
    const variaveisFollowup = { empresa: empresa.nome };
    const templateEscolhido = proximo.template && String(proximo.template).trim();
    // Sem texto E sem template = mensagem em branco (linha adicionada mas nunca
    // preenchida) — não manda nada em branco, só avança pra próxima da cadência.
    if ((proximo.texto || '').trim() || templateEscolhido) {
      await sendTextOuTemplate(
        telefone,
        substituirVariaveis(proximo.texto, variaveisFollowup),
        templateEscolhido,
        [variaveisFollowup.empresa]
      );
    } else {
      console.log(`[FOLLOWUP CLIENTE] mensagem ${indiceFollowup} vazia (sem texto e sem template) — pulando envio`);
    }
    // criadoEm não muda enquanto a etapa continuar aguardando_nome — reusa a
    // mesma referência pro próximo passo (diferente do lado Recomendado).
    await agendarProximoFollowupCliente(telefone, empresa, sessaoAtual.criadoEm, indiceFollowup + 1);
    return;
  }

  // Follow-up — Sem resposta (CLIENTE): deu o nome mas travou sem mandar as
  // indicações ("coletando_contatos"). Referência é ultimaAtividadeContatosEm,
  // reancorada a cada contato parcial que ele manda (ver processarMensagem) —
  // stale se ele terminar a faixa (etapa avança) ou mandar mais um contato
  // nesse meio tempo (marca muda).
  if (agendamento.tipo === 'followup_cliente_contatos') {
    const { telefone, indiceFollowup } = agendamento.dados;

    if (await numeroEstaPausado(telefone)) {
      console.log(`[AGENDAMENTO IGNORADO] ${telefone} está pausado (stop1) — follow-up contatos não enviado`);
      return;
    }

    const sessaoAtual = await getSessao(telefone);
    if (!sessaoAtual || sessaoAtual.etapa !== 'coletando_contatos' || sessaoAtual.ultimaAtividadeContatosEm !== agendamento.marcaTempoReferencia) {
      return;
    }

    const cadencia = empresa.cadenciaFollowupClienteContatos || [];
    const proximo = cadencia[indiceFollowup];
    if (!proximo) return;

    const faixaAtual = faixasAtivas(empresa, sessaoAtual)[sessaoAtual.indiceFaixaAtual || 0] || {};
    const jaMandou = (sessaoAtual.contatosFaixaAtual || []).length;
    const variaveisFollowup = {
      nomeRecomendado: sessaoAtual.clienteNome ? sessaoAtual.clienteNome.split(' ')[0] : '',
      empresa: empresa.nome,
      premio: faixaAtual.premio || '',
      quantidade: faixaAtual.quantidade || '',
      faltam: faixaAtual.quantidade ? Math.max(faixaAtual.quantidade - jaMandou, 0) : ''
    };
    const templateEscolhido = proximo.template && String(proximo.template).trim();
    // Sem texto E sem template = mensagem em branco (linha adicionada mas nunca
    // preenchida) — não manda nada em branco, só avança pra próxima da cadência.
    if ((proximo.texto || '').trim() || templateEscolhido) {
      await sendTextOuTemplate(
        telefone,
        substituirVariaveis(proximo.texto, variaveisFollowup),
        templateEscolhido,
        [variaveisFollowup.nomeRecomendado, variaveisFollowup.premio, variaveisFollowup.faltam]
      );
    } else {
      console.log(`[FOLLOWUP CLIENTE CONTATOS] mensagem ${indiceFollowup} vazia (sem texto e sem template) — pulando envio`);
    }
    // Não reancora sozinho aqui — reusa a mesma marca (nada mudou desde que
    // agendamos), só avança pro próximo índice da cadência.
    await agendarProximoFollowupClienteContatos(telefone, empresa, sessaoAtual.ultimaAtividadeContatosEm, indiceFollowup + 1);
    return;
  }

  // Lembrete ao RECOMENDADOR (cliente que indicou) pra avisar os amigos.
  if (agendamento.tipo === 'followup_avisar_amigos') {
    const { telefone, indice, teste } = agendamento.dados;
    // Em teste, roda mesmo com o recurso desligado (pra você conferir a cadência).
    // FLUXO CURTO: nunca manda o follow-up "já avisou os amigos?" (exceto no teste do painel).
    if ((!empresa.followupRecomendadorAtivo || FLUXO_CURTO_GLOBAL) && !teste) return;
    if (await numeroEstaPausado(telefone)) {
      console.log(`[FOLLOWUP-AVISAR] ${telefone} pausado — não enviado`);
      return;
    }
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    // Se já respondeu "já avisei", encerra a série.
    if (sessao && sessao.followupConcluido) return;
    const primeiroNome = (sessao && sessao.clienteNome) ? sessao.clienteNome.split(' ')[0] : 'você';
    const vars = {
      nomeRecomendado: primeiroNome,
      recomendador: primeiroNome,
      vendedor: (sessao && sessao.vendedorNome) || empresa.nome,
      empresa: empresa.nome
    };
    // Cada lembrete pode ter seu próprio texto (2º e 3º). Vazio = repete o 1º.
    const padrao1 = empresa.followupRecomendadorMensagem || EMPRESA_PADRAO.followupRecomendadorMensagem;
    const textosLembrete = [
      padrao1,
      empresa.followupRecomendadorMensagem2 || padrao1,
      empresa.followupRecomendadorMensagem3 || padrao1
    ];
    const textoLembrete = textosLembrete[indice] || padrao1;
    // Lembrete ao cliente — costuma ser dias depois (fora da janela 24h), então
    // no oficial usa o template configurado. {{1}} nome do cliente, {{2}} empresa.
    await sendTextOuTemplate(
      telefone,
      substituirVariaveis(textoLembrete, vars),
      empresa.oficialTemplateFollowupCliente,
      [vars.nomeRecomendado, empresa.nome]
    );
    await saveSessao(telefone, { followupAguardando: true });
    await agendarFollowupRecomendador(telefone, empresa, indice + 1, teste ? { teste: true } : undefined);
    return;
  }

  // Pergunta do próximo prêmio, enviada com intervalo pra não encavalar com o
  // aviso anterior (avisar os amigos) — evita o cliente responder "ok" pra pergunta errada.
  if (agendamento.tipo === 'perguntar_proxima_faixa') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    if (!sessao || sessao.etapa !== 'aguardando_intervalo_proxima_faixa') return; // cliente já mudou de estado
    await sendText(telefone, sessao.proximaFaixaPergunta || 'Quer liberar o próximo prêmio? 😊');
    await saveSessao(telefone, { etapa: 'aguardando_autorizacao_proxima_faixa' });
    return;
  }

  // Basic com confirmação: passou a espera depois do "muito obrigado" → agora manda o
  // menu "avisar os amigos" (1/2/3), dando tempo do cliente ter avisado as amigas.
  if (agendamento.tipo === 'pedir_confirmacao_basic') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    if (!sessao || !sessao.aguardandoIntervaloConfirmacao || sessao.aguardandoConfirmacaoDisparo) return;
    sessao.aguardandoIntervaloConfirmacao = false;
    await pedirConfirmacaoDisparoBasic(telefone, sessao, empresa);
    return;
  }

  // Basic com confirmação: lembrete pedindo o cliente confirmar pra a gente disparar.
  if (agendamento.tipo === 'confirmar_disparo') {
    const { telefone, indice } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    if (!sessao || !sessao.aguardandoConfirmacaoDisparo) return; // já confirmou ou não aplica
    const cad = empresa.basicConfirmacaoCadencia || EMPRESA_PADRAO.basicConfirmacaoCadencia || [];
    const item = cad[indice];
    const nome = (sessao.clienteNome || '').split(' ')[0] || 'você';
    if (item) {
      console.log(`[BASIC-CONFIRM] disparando lembrete indice=${indice} pra ${telefone} agora (executarEm era ${agendamento.executarEm})`);
      await sendText(telefone, substituirVariaveis(item.texto, { nomeRecomendado: nome, recomendador: nome, empresa: empresa.nome }));
      await agendarConfirmacaoDisparo(telefone, empresa, indice + 1);
    } else {
      // Esgotou os lembretes sem confirmação. Segue a política escolhida.
      if (empresa.basicSemConfirmacao === 'envia') {
        await dispararRecomendados(sessao.clienteNome, sessao.vendedorNome, sessao.contatosPendentesDisparo || [], empresa, telefone);
        console.log(`[BASIC-CONFIRM] ${telefone} não confirmou — disparando mesmo assim (política 'envia')`);
      } else {
        console.log(`[BASIC-CONFIRM] ${telefone} não confirmou — NÃO disparado (política 'nao_envia')`);
      }
      await saveSessao(telefone, { aguardandoConfirmacaoDisparo: false, contatosPendentesDisparo: [] });
    }
    return;
  }

  // Rede de segurança do "Basic com confirmação" (ver agendarPrazoFinalConfirmacaoDisparo)
  // — roda UMA VEZ, independente dos lembretes em cadeia terem disparado certo
  // ou não. Se a corrente normal já resolveu (confirmou "1" ou já esgotou e
  // disparou), aguardandoConfirmacaoDisparo já está false e esse handler não
  // faz nada — nunca dispara em dobro.
  if (agendamento.tipo === 'confirmar_disparo_prazo_final') {
    const { telefone } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    if (!sessao || !sessao.aguardandoConfirmacaoDisparo) return; // já resolvido pela corrente normal ou pela confirmação
    if (empresa.basicSemConfirmacao === 'envia') {
      await dispararRecomendados(sessao.clienteNome, sessao.vendedorNome, sessao.contatosPendentesDisparo || [], empresa, telefone);
      console.log(`[BASIC-CONFIRM-PRAZO-FINAL] ${telefone} não confirmou até o prazo final — disparando mesmo assim (rede de segurança, independente da corrente de lembretes)`);
    } else {
      console.log(`[BASIC-CONFIRM-PRAZO-FINAL] ${telefone} não confirmou até o prazo final — NÃO disparado (política 'nao_envia')`);
    }
    await saveSessao(telefone, { aguardandoConfirmacaoDisparo: false, contatosPendentesDisparo: [] });
    await cancelarConfirmacoesDisparo(telefone); // limpa qualquer lembrete da corrente normal que ainda esteja pendente
    return;
  }

  // Full: cobrança do "enviei" — insiste pro cliente confirmar que encaminhou.
  if (agendamento.tipo === 'confirmar_envio_full') {
    const { telefone, indice } = agendamento.dados;
    if (await numeroEstaPausado(telefone)) return;
    const snap = await SESSOES_COL().doc(chaveSessao(telefone)).get();
    const sessao = snap.exists ? snap.data() : null;
    if (!sessao || sessao.etapa !== 'aguardando_confirmacao_envio') return; // já confirmou ou saiu do estado
    const cad = empresa.fullConfirmacaoCadencia || EMPRESA_PADRAO.fullConfirmacaoCadencia || [];
    const item = cad[indice];
    if (item) {
      const nome = (sessao.clienteNome || '').split(' ')[0] || 'você';
      await sendText(telefone, substituirVariaveis(item.texto, { nomeRecomendado: nome, recomendador: nome, empresa: empresa.nome }));
      await agendarConfirmacaoEnvioFull(telefone, empresa, indice + 1);
    }
    // Esgotou os lembretes: o presente fica reservado; o cliente ainda pode confirmar depois.
    return;
  }

  console.log(`[AGENDAMENTO] Tipo desconhecido ignorado: ${agendamento.tipo}`);
}

async function executarAgendamentosPendentes() {
  if (!db) return;
  try {
    const pendentes = await buscarAgendamentosVencidos();
    for (const agendamento of pendentes) {
      try {
        await processarAgendamento(agendamento);
      } catch (err) {
        console.error(`Erro ao processar agendamento ${agendamento.id}:`, err.message);
      } finally {
        await marcarAgendamentoConcluido(agendamento.id);
      }
    }
  } catch (err) {
    console.error('Erro ao buscar agendamentos pendentes:', err.message);
  }
}

// Migração idempotente: garante um usuário "gestor" para cada empresa_login,
// reaproveitando o email/senhaHash atuais. Roda no boot. Quem loga hoje
// continua logando igual — agora pela coleção `usuarios`.
async function migrarUsuariosGestores() {
  if (!db) return;
  try {
    const empresas = await EMPRESAS_COL().get();
    let criados = 0;
    for (const doc of empresas.docs) {
      const e = doc.data() || {};
      if (!e.email || !e.senhaHash) continue;
      const emailNorm = String(e.email).trim().toLowerCase();
      const jaExiste = await USUARIOS_COL().where('email', '==', emailNorm).limit(1).get();
      if (!jaExiste.empty) continue;
      await USUARIOS_COL().add({
        empresaId: doc.id,
        nome: e.nome || 'Gestor',
        email: emailNorm,
        senhaHash: e.senhaHash,
        papel: 'gestor',
        senhaProvisoria: !!e.senhaProvisoria,
        ativo: true,
        criadoEm: new Date().toISOString()
      });
      criados++;
    }
    if (criados) console.log(`[migração] ${criados} usuário(s) gestor criado(s) a partir de empresas_login`);
  } catch (err) {
    console.error('[migração] Falha ao migrar usuários gestores:', err.message);
  }
}

// Envia a mensagem da Agenda de Marketing para um recomendador. Roda dentro
// do contexto da empresa (zapi correto).
async function enviarMarketingAoRecomendador(tel, nomeRecomendador, empresa) {
  const vars = {
    recomendador: (nomeRecomendador || '').split(' ')[0] || 'você',
    nomeRecomendador: nomeRecomendador || '',
    empresa: empresa.nome || '',
    premio: empresa.marketingPremio || ''
  };
  const msg = substituirVariaveis(empresa.marketingMensagem ?? EMPRESA_PADRAO.marketingMensagem, vars);
  // Recorrente (a cada N dias) = fora das 24h → usa template no oficial (se configurado).
  // Params na ordem: {{1}} recomendador · {{2}} empresa · {{3}} prêmio.
  if (msg && msg.trim()) await sendTextOuTemplate(tel, msg, empresa.oficialTemplateMarketing, [vars.recomendador, empresa.nome || '', empresa.marketingPremio || '']);
  if (empresa.marketingArquivo) {
    await enviarVoucher(tel, empresa.marketingArquivo, empresa.marketingPremio || '', empresa.marketingPremio || 'presente');
    await new Promise(r => setTimeout(r, 2500)); // imagem chega antes do link/texto
  }
  if (empresa.marketingLink) await sendText(tel, empresa.marketingLink);
  if (empresa.marketingTexto && empresa.marketingTexto.trim()) {
    await sendText(tel, substituirVariaveis(empresa.marketingTexto, vars));
  }
  console.log(`[MARKETING] enviado para ${tel} (${empresa.nome})`);
}

// Agenda de Marketing: a cada rodada, para cada empresa com a agenda ativa,
// envia a mensagem recorrente aos recomendadores cujo ciclo (a cada N dias,
// contado da entrada) venceu. Idempotente via doc de controle + transação.
async function processarAgendaMarketing() {
  if (!db) return;
  try {
    const empresas = await EMPRESAS_COL().get();
    for (const empDoc of empresas.docs) {
      const cfg = { ...EMPRESA_PADRAO, ...(empDoc.data().configuracao || {}) };
      if (!cfg.marketingAtivo) continue;
      const intervaloMs = Math.max(1, parseInt(cfg.marketingIntervaloDias, 10) || 45) * 86400000;
      const empresaId = empDoc.id;
      const empresaFull = await getEmpresaById(empresaId);
      if (!empresaFull) continue;

      // Recomendadores únicos da empresa, com a data de ENTRADA (lead mais antigo).
      const leads = await LEADS_COL().where('empresaId', '==', empresaId).get();
      const recs = new Map();
      leads.forEach(d => {
        const x = d.data();
        const tel = x.telefoneRecomendador;
        if (!tel) return;
        const entrada = new Date(x.criadoEm || 0).getTime();
        const cur = recs.get(tel);
        if (!cur || entrada < cur.entrada) recs.set(tel, { nome: x.nomeRecomendador || '', entrada });
      });

      const agora = Date.now();
      for (const [tel, info] of recs) {
        const ref = MARKETING_ENVIOS_COL().doc(`${empresaId}__${tel}`);
        // Reivindica o envio de forma atômica (sem duplicar entre rodadas).
        const reivindicou = await db.runTransaction(async (t) => {
          const s = await t.get(ref);
          const prox = s.exists ? new Date(s.data().proximoEm || 0).getTime() : (info.entrada + intervaloMs);
          if (agora < prox) return false;
          t.set(ref, {
            empresaId, telefone: tel,
            ultimoEnvioEm: new Date(agora).toISOString(),
            proximoEm: new Date(agora + intervaloMs).toISOString()
          }, { merge: true });
          return true;
        });
        if (!reivindicou) continue;
        const contexto = { empresa: empresaFull, empresaId, zapi: zapiDaEmpresa(empresaFull) };
        await tenantContext.run(contexto, async () => {
          try { await enviarMarketingAoRecomendador(tel, info.nome, empresaFull); }
          catch (e) { console.error(`[MARKETING] falha ao enviar para ${tel}:`, e.message); }
        });
      }
    }
  } catch (e) {
    console.error('[MARKETING] erro no processamento:', e.message);
  }
}

// ============================================================
// RELATÓRIO DIÁRIO PRO GESTOR — funil de recomendados (WhatsApp)
// ============================================================
// Calcula o funil dos AMIGOS RECOMENDADOS (LEADS_COL) cujo `criadoEm` passa no
// filtro `pertenceAoPeriodo` — cumulativo (cada etapa já inclui quem passou
// da anterior): convites enviados → não responderam/interagiram → resgataram
// o presente (clicou "quero meu presente") → agendaram → compraram.
// "Interagiu" é medido pelo HISTÓRICO DE CONVERSA (mandou qualquer mensagem),
// não pela etapa do Kanban — porque "respondeu e recusou" (nao_tem_interesse)
// também é interação, só não avança o funil.
async function calcularFunilRecomendados(empresaId, pertenceAoPeriodo) {
  const vazio = { recomendadores: 0, convites: 0, naoResponderam: 0, interagiram: 0, resgataram: 0, agendaram: 0, compraram: 0, vendas: 0 };
  try {
    const leadsSnap = await LEADS_COL().where('empresaId', '==', empresaId).get();
    const leadsDoPeriodo = [];
    leadsSnap.forEach(doc => { const d = doc.data(); if (pertenceAoPeriodo(d.criadoEm)) leadsDoPeriodo.push(d); });
    if (!leadsDoPeriodo.length) return vazio;

    const interagentes = new Set();
    try {
      const msgSnap = await MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'in').get();
      msgSnap.forEach(doc => { const t = soDigitosTel(doc.data().telefone); if (t) interagentes.add(t); });
    } catch (e) { console.error('[RELATORIO-DIARIO] erro ao checar interações:', e.message); }

    const recomendadores = new Set();
    let naoResponderam = 0, interagiram = 0, resgataram = 0, agendaram = 0, compraram = 0, vendas = 0;
    leadsDoPeriodo.forEach(d => {
      if (d.telefoneRecomendador) recomendadores.add(d.telefoneRecomendador);
      const tel = soDigitosTel(d.telefoneRecomendado || '');
      const interagiu = (tel && interagentes.has(tel)) || d.etapa === 'nao_tem_interesse';
      if (interagiu) interagiram++; else naoResponderam++;
      if (['recebeu_premio', 'agendou', 'comprou'].includes(d.etapa)) resgataram++;
      if (['agendou', 'comprou'].includes(d.etapa)) agendaram++;
      if (d.etapa === 'comprou') { compraram++; vendas += Number(d.valorCompra) || 0; }
    });
    return { recomendadores: recomendadores.size, convites: leadsDoPeriodo.length, naoResponderam, interagiram, resgataram, agendaram, compraram, vendas };
  } catch (e) {
    console.error('[RELATORIO-DIARIO] erro ao calcular funil:', e.message);
    return vazio;
  }
}

function fmtDinheiroRelatorio(v) { return (v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }

function montarTextoRelatorioDiario(empresaNome, diaLabel, hoje, mes) {
  return `📊 *Relatório do dia — ${empresaNome}*\n📅 ${diaLabel}\n\n`
    + `*Hoje:*\n`
    + `👥 Clientes que recomendaram: ${hoje.recomendadores}\n`
    + `✉️ Amigos recomendados (convites enviados): ${hoje.convites}\n`
    + `🙈 Não responderam: ${hoje.naoResponderam}\n`
    + `💬 Interagiram: ${hoje.interagiram}\n`
    + `🎁 Resgataram o presente: ${hoje.resgataram}\n`
    + `📅 Agendaram visita: ${hoje.agendaram}\n`
    + `🛍️ Compraram: ${hoje.compraram}\n\n`
    + `*Acumulado do mês:*\n`
    + `👥 Clientes que recomendaram: ${mes.recomendadores}\n`
    + `✉️ Amigos recomendados: ${mes.convites}\n`
    + `🎁 Resgataram o presente: ${mes.resgataram}\n`
    + `📅 Agendaram: ${mes.agendaram}\n`
    + `🛍️ Compraram: ${mes.compraram} — ${fmtDinheiroRelatorio(mes.vendas)} em vendas\n\n`
    + `Bom trabalho! 💪`;
}

const DIAS_SEMANA_RELATORIO = { dom: 'Domingo', seg: 'Segunda-feira', ter: 'Terça-feira', qua: 'Quarta-feira', qui: 'Quinta-feira', sex: 'Sexta-feira', sab: 'Sábado' };

// Template aprovado na Meta (Marketing, Portuguese BR) pra mandar o relatório
// diário fora da janela de 24h, nos clientes que já migraram pra API Oficial
// (ex.: Studio Carly) — 10 variáveis, nesta ordem exata (ver {{1}}..{{10}}
// no Gerenciador do WhatsApp → Modelos de mensagem → relatorio_diario_funil):
// {{1}} dia+data, {{2}} nome da empresa, {{3}} recomendaram hoje,
// {{4}} convites hoje, {{5}} não responderam hoje, {{6}} interagiram hoje,
// {{7}} resgataram hoje, {{8}} agendaram hoje, {{9}} compraram hoje,
// {{10}} resumo do mês ("X recomendaram, Y convites, Z compras — R$ W").
const RELATORIO_DIARIO_TEMPLATE_NOME = 'relatorio_diario_funil';

function montarVariaveisRelatorioDiarioTemplate(empresaNome, diaLabel, hoje, mes) {
  const resumoMes = `${mes.recomendadores} recomendaram, ${mes.convites} convites, ${mes.compraram} compras — ${fmtDinheiroRelatorio(mes.vendas)}`;
  return [
    diaLabel, empresaNome,
    String(hoje.recomendadores), String(hoje.convites), String(hoje.naoResponderam),
    String(hoje.interagiram), String(hoje.resgataram), String(hoje.agendaram), String(hoje.compraram),
    resumoMes
  ];
}

// Fora da janela de 24h, numa empresa com API Oficial, o texto livre não
// pode ser enviado (a Meta exige template) — antes isso caía no template
// GENÉRICO de aviso interno (oficialTemplateAvisoInterno), que achata tudo
// numa variável só e perde a formatação. Agora usa o template DEDICADO
// (10 variáveis), que preserva cada campo separado. O nome do template pode
// ser configurado por empresa (relatorioDiarioTemplateNome, ver Editar
// empresa → Relatório diário) — útil se o WABA dela não for o mesmo de quem
// aprovou "relatorio_diario_funil"; em branco usa esse como padrão.
async function enviarRelatorioDiario(telefone, empresaNome, diaLabel, hoje, mes, textoLivre, templateNome) {
  const nomeTemplate = (templateNome && String(templateNome).trim()) || RELATORIO_DIARIO_TEMPLATE_NOME;
  if (tipoWppAtual() === 'oficial' && !(await dentroJanela24h(telefone))) {
    const cfg = oficialAtual();
    try {
      const info = await getTemplateInfo(cfg, nomeTemplate);
      const idioma = (info && info.idioma) || 'pt_BR';
      const parametros = montarVariaveisRelatorioDiarioTemplate(empresaNome, diaLabel, hoje, mes).map(v => ({ type: 'text', text: v }));
      const r = await axios.post(metaMessagesUrl(cfg), {
        messaging_product: 'whatsapp', to: soDigitos(telefone), type: 'template',
        template: { name: nomeTemplate, language: { code: idioma }, components: [{ type: 'body', parameters: parametros }] }
      }, { headers: metaHeaders(cfg) });
      registrarMensagem({ empresaId: empresaIdAtual(), telefone, direcao: 'out', texto: textoLivre, messageId: idMensagemMeta(r) });
      return true;
    } catch (e) {
      console.error(`[RELATORIO-DIARIO] falha ao enviar pelo template ${nomeTemplate}:`, e.response?.data ? JSON.stringify(e.response.data) : e.message);
      return false;
    }
  }
  return enviarSemLog(telefone, textoLivre);
}

// Roda em loop curto (ver iniciarRelatorioDiarioGestor) — pra cada empresa com
// o recurso ligado, manda 1x por dia, no horário configurado, nos dias
// marcados. Idempotente via campo `relatorioDiarioUltimoEnvio` (transação).
async function processarRelatorioDiarioGestor() {
  if (!db) return;
  try {
    const { dia, hora } = agoraBrasilia();
    const hojeISO = diaBrasiliaISO(0);
    const mesAtual = hojeISO.slice(0, 7);
    const empresas = await EMPRESAS_COL().get();
    for (const empDoc of empresas.docs) {
      const raw = empDoc.data();
      const cfg = { ...EMPRESA_PADRAO, ...(raw.configuracao || {}) };
      if (!cfg.relatorioDiarioAtivo || !cfg.relatorioDiarioTelefone) continue;
      const dias = Array.isArray(cfg.relatorioDiarioDias) && cfg.relatorioDiarioDias.length ? cfg.relatorioDiarioDias : EMPRESA_PADRAO.relatorioDiarioDias;
      if (!dias.includes(dia)) continue;
      const horaAlvo = cfg.relatorioDiarioHora || EMPRESA_PADRAO.relatorioDiarioHora;
      if (hora < horaAlvo) continue; // ainda não chegou a hora hoje
      if (raw.relatorioDiarioUltimoEnvio === hojeISO) continue; // já mandou hoje

      const empresaId = empDoc.id;
      const ref = EMPRESAS_COL().doc(empresaId);
      const reivindicou = await db.runTransaction(async (t) => {
        const s = await t.get(ref);
        if ((s.data() || {}).relatorioDiarioUltimoEnvio === hojeISO) return false;
        t.set(ref, { relatorioDiarioUltimoEnvio: hojeISO }, { merge: true });
        return true;
      });
      if (!reivindicou) continue;

      const empresaFull = await getEmpresaById(empresaId);
      if (!empresaFull) continue;
      const [resumoHoje, resumoMes] = await Promise.all([
        calcularFunilRecomendados(empresaId, iso => pertenceAoDiaBrasilia(iso, hojeISO)),
        calcularFunilRecomendados(empresaId, iso => pertenceAoMesBrasilia(iso, mesAtual))
      ]);
      const [, mesNum, diaNum] = hojeISO.split('-');
      const diaLabel = `${DIAS_SEMANA_RELATORIO[dia] || dia}, ${diaNum}/${mesNum}`;
      const texto = montarTextoRelatorioDiario(empresaFull.nome, diaLabel, resumoHoje, resumoMes);
      const contexto = { empresa: empresaFull, empresaId, oficial: oficialDaEmpresa(empresaFull), zapi: zapiDaEmpresa(empresaFull) };
      await tenantContext.run(contexto, async () => {
        try { await enviarRelatorioDiario(cfg.relatorioDiarioTelefone, empresaFull.nome, diaLabel, resumoHoje, resumoMes, texto, cfg.relatorioDiarioTemplateNome); }
        catch (e) { console.error(`[RELATORIO-DIARIO] falha ao enviar pra ${empresaId}:`, e.message); }
      });
    }
  } catch (e) { console.error('[RELATORIO-DIARIO] erro geral:', e.message); }
}
function iniciarRelatorioDiarioGestor() {
  setInterval(processarRelatorioDiarioGestor, 15 * 60 * 1000).unref?.();
  processarRelatorioDiarioGestor();
}

function iniciarExecutorAgendamentos() {
  const INTERVALO_EXECUTOR_MS = 1 * 60 * 1000;
  executarAgendamentosPendentes();
  setInterval(executarAgendamentosPendentes, INTERVALO_EXECUTOR_MS);
}

// ============================================================
// MONITOR DE CONEXÃO — checa periodicamente se o WhatsApp (Z-API) de cada
// empresa está conectado e MARCA quando cai, pra o dono ver no /admin sem
// precisar abrir o painel de cada cliente.
// ============================================================
async function checarConexaoZapi(empresa) {
  const cfg = zapiDaEmpresa(empresa);
  if (!cfg || !cfg.instanceId || !cfg.token) return null; // sem instância própria
  try {
    const resp = await axios.get(`${zapiBaseUrl(cfg)}/status`, { headers: zapiHeaders(cfg), timeout: 8000 });
    const d = resp.data || {};
    return !!(d.connected || d.smartphoneConnected);
  } catch (e) { return false; }
}
async function monitorarConexoes() {
  if (!db) return;
  try {
    const snap = await EMPRESAS_COL().get();
    for (const doc of snap.docs) {
      const empresa = { id: doc.id, ...doc.data() };
      let conectado;
      if (empresa.whatsappTipo === 'evolution') {
        const evo = evolutionDaEmpresa(empresa);
        if (!evo) continue;
        const st = await evoEstadoConexao(evo);
        conectado = st.estado === 'open';
      } else {
        // Só monitora quem tem instância Z-API PRÓPRIA (número em preparação/global fica de fora).
        if (!empresa.zapiInstanceId || !empresa.zapiToken || empresa.whatsappTipo === 'oficial') continue;
        conectado = await checarConexaoZapi(empresa);
      }
      if (conectado === null) continue;
      const agora = new Date().toISOString();
      const mon = empresa.whatsappMonitor || {};
      const eraConectado = mon.conectado !== false; // sem histórico = tratado como estava ok
      const patch = { conectado, checadoEm: agora };
      if (!conectado && eraConectado) {
        patch.caiuEm = agora; // acabou de cair — guarda o momento
        console.warn(`[MONITOR] WhatsApp CAIU — ${empresa.nome || empresa.id} (${empresa.id})`);
      }
      if (conectado) patch.caiuEm = null; // voltou
      await EMPRESAS_COL().doc(empresa.id).set({ whatsappMonitor: patch }, { merge: true });
    }
  } catch (e) { console.error('[MONITOR] erro:', e.message); }
}
function iniciarMonitorConexoes() {
  setTimeout(monitorarConexoes, 30000); // 1ª checagem 30s após subir
  setInterval(monitorarConexoes, 5 * 60 * 1000).unref?.(); // depois, de 5 em 5 min
}

// ============================================================
// MONITOR DE ENTREGA (API Oficial) — o monitor acima só cobre Z-API (conexão
// do celular). No Oficial a entrega pode parar por outro motivo (cobrança de
// threshold travada, template pausado/recusado) SEM nenhuma queda de conexão
// pra detectar. Aqui a gente olha o resultado de verdade: se a maioria das
// mensagens saindo agora está voltando 'falhou', avisa — em vez de só
// descobrir quando alguém testar na mão ou um cliente reclamar.
// ============================================================
const JANELA_MONITOR_ENTREGA_MS = 30 * 60 * 1000; // últimos 30min
async function checarEntregaOficial(empresaId) {
  const cutoff = new Date(Date.now() - JANELA_MONITOR_ENTREGA_MS).toISOString();
  // Só filtros de igualdade (empresaId, direcao) — não precisa de índice composto,
  // igual já é feito em outros pontos do código. O corte por tempo/status é em JS.
  const snap = await MENSAGENS_CHAT_COL().where('empresaId', '==', empresaId).where('direcao', '==', 'out').get();
  let total = 0, falhas = 0, ultimoErro = null, ultimoErroEm = null;
  snap.forEach(doc => {
    const d = doc.data();
    if (!d.criadoEm || d.criadoEm < cutoff) return;
    if (!d.status) return; // ainda sem status resolvido (webhook pode demorar) — ignora
    total++;
    if (d.status === 'falhou') {
      falhas++;
      // Guarda o motivo da falha MAIS RECENTE — é o que ajuda a diagnosticar
      // rápido (cobrança travada, template pausado, número desconectado...)
      // sem precisar abrir o log do Render.
      if (d.erroEnvio && (!ultimoErroEm || d.criadoEm > ultimoErroEm)) { ultimoErro = d.erroEnvio; ultimoErroEm = d.criadoEm; }
    }
  });
  return { total, falhas, ultimoErro };
}
async function monitorarEntregaOficial() {
  if (!db) return;
  try {
    const snap = await EMPRESAS_COL().get();
    for (const doc of snap.docs) {
      const empresa = { id: doc.id, ...doc.data() };
      if (empresa.whatsappTipo !== 'oficial') continue;
      let contagem;
      try { contagem = await checarEntregaOficial(empresa.id); }
      catch (e) { console.error(`[MONITOR-ENTREGA] erro ao checar ${empresa.id}:`, e.message); continue; }
      const { total, falhas, ultimoErro } = contagem;
      // Exige um mínimo de volume (evita alarme falso com 1 mensagem isolada
      // que falhou por sorte) E maioria falhando — sintoma de algo sistêmico
      // (cobrança travada, template pausado), não de 1 número queimado.
      const emAlerta = total >= 3 && (falhas / total) >= 0.6;
      const agora = new Date().toISOString();
      const atual = empresa.entregaMonitor || {};
      const jaEstavaEmAlerta = !!atual.ativo;
      const patch = { ativo: emAlerta, total, falhas, ultimoErro: ultimoErro || null, checadoEm: agora };
      if (emAlerta && !jaEstavaEmAlerta) {
        patch.desde = agora;
        console.warn(`[MONITOR-ENTREGA] ${empresa.nome || empresa.id}: ${falhas}/${total} mensagens falharam nos últimos 30min`);
      } else if (emAlerta) {
        patch.desde = atual.desde || agora;
      } else {
        patch.desde = null;
      }
      await EMPRESAS_COL().doc(empresa.id).set({ entregaMonitor: patch }, { merge: true });
    }
  } catch (e) { console.error('[MONITOR-ENTREGA] erro geral:', e.message); }
}
function iniciarMonitorEntregaOficial() {
  setTimeout(monitorarEntregaOficial, 45000); // 1ª checagem 45s após subir
  setInterval(monitorarEntregaOficial, 15 * 60 * 1000).unref?.(); // depois, de 15 em 15 min
}

// ============================================================
// INICIALIZAÇÃO DO SERVIDOR
// ============================================================

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`RecomendaLeads Bot v2 (Firestore) rodando na porta ${PORT}`);
  console.log(`Webhook disponível em: /webhook`);
  console.log(`Firestore inicializado: ${db ? 'SIM' : 'NÃO — verifique FIREBASE_SERVICE_ACCOUNT'}`);
  migrarUsuariosGestores();
  iniciarExecutorAgendamentos();
  iniciarMonitorConexoes();
  console.log('Monitor de conexão iniciado (checagem a cada 5 min)');
  iniciarMonitorEntregaOficial();
  console.log('Monitor de entrega (Oficial) iniciado (checagem a cada 15 min)');
  // Agenda de Marketing: checa de hora em hora quem está no ciclo de reenvio.
  setInterval(processarAgendaMarketing, 60 * 60 * 1000).unref?.();
  processarAgendaMarketing();
  console.log('Executor de agendamentos iniciado (checagem a cada 1 min)');
  iniciarRelatorioDiarioGestor();
  console.log('Relatório diário pro gestor iniciado (checagem a cada 15 min)');
  // Desligamento por inatividade (cláusula 8 do contrato de representação):
  // checa 1x por dia quem passou 90 dias sem venda nova.
  setInterval(processarDesligamentoPorInatividade, 24 * 60 * 60 * 1000).unref?.();
  processarDesligamentoPorInatividade();
  console.log('Desligamento por inatividade iniciado (checagem diária)');
});
