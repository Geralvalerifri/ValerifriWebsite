/**
 * Cloudflare Worker — Formulário de Contacto & Orçamentos (Valerifri)
 *
 * Secrets (configurar em Settings > Variables and Secrets como "Secret"):
 *   - RESEND_API_KEY       : chave privada da API do Resend
 *   - TURNSTILE_SECRET_KEY : chave secreta do Cloudflare Turnstile
 *
 * Variáveis de ambiente (Settings > Variables and Secrets como "Text"):
 *   - ALLOWED_ORIGINS          : origens permitidas separadas por vírgula
 *                                ex: "https://teu-user.github.io,https://valerifri.pt,https://www.valerifri.pt"
 *   - TO_EMAIL                 : destino dos pedidos (ex: "geral@valerifri.pt")
 *   - FROM_EMAIL               : remetente verificado no Resend (ex: "Website Valerifri <noreply@valerifri.pt>")
 *   - SEND_CLIENT_CONFIRMATION : "true" para enviar cópia de confirmação ao cliente (opcional)
 *
 * Binding KV opcional (Settings > Bindings > KV Namespace):
 *   - TICKETS_KV : guarda contador sequencial de tickets e rate limit por IP
 */

const MIN_FILL_MS = 3000;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_SEC = 3600;

function getAllowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function buildCorsHeaders(origin, allowedOrigins) {
  const isAllowed = origin && allowedOrigins.includes(origin);
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : '',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function generateTicket(env) {
  const year = new Date().getUTCFullYear();

  if (env.TICKETS_KV) {
    const key = `counter:${year}`;
    const current = parseInt((await env.TICKETS_KV.get(key)) || '0', 10);
    const next = Number.isNaN(current) ? 1 : current + 1;
    await env.TICKETS_KV.put(key, String(next));
    return `VLF-${year}-${String(next).padStart(4, '0')}`;
  }

  // Fallback seguro se ainda não houver KV associado
  const randomBytes = new Uint8Array(3);
  crypto.getRandomValues(randomBytes);
  const code = Array.from(randomBytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return `VLF-${year}-${code}`;
}

async function isRateLimited(env, ip) {
  if (!env.TICKETS_KV || !ip) return false;
  const key = `rl:${ip}`;
  const current = parseInt((await env.TICKETS_KV.get(key)) || '0', 10);
  if (current >= RATE_LIMIT_MAX) return true;
  await env.TICKETS_KV.put(key, String(current + 1), {
    expirationTtl: RATE_LIMIT_WINDOW_SEC,
  });
  return false;
}

async function verifyTurnstile(token, ip, secretKey) {
  const formData = new FormData();
  formData.append('secret', secretKey);
  formData.append('response', token);
  if (ip) formData.append('remoteip', ip);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) return false;
  const result = await res.json();
  return result.success === true;
}

async function sendResendEmail(apiKey, payload) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend HTTP ${res.status}: ${errText}`);
  }
  return res.json();
}

export default {
  async fetch(request, env) {
    const origin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
    const allowedOrigins = getAllowedOrigins(env);
    const corsHeaders = buildCorsHeaders(origin, allowedOrigins);

    if (request.method === 'OPTIONS') {
      if (allowedOrigins.length > 0 && !allowedOrigins.includes(origin)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Método não permitido.' }, 405, corsHeaders);
    }

    // Restrição de origem (se ALLOWED_ORIGINS estiver configurado)
    if (allowedOrigins.length > 0 && origin && !allowedOrigins.includes(origin)) {
      return jsonResponse({ ok: false, error: 'Origem não autorizada.' }, 403, corsHeaders);
    }

    if (!env.RESEND_API_KEY || !env.TURNSTILE_SECRET_KEY) {
      return jsonResponse(
        { ok: false, error: 'Serviço temporariamente indisponível (configuração incompleta).' },
        500,
        corsHeaders
      );
    }

    let data;
    try {
      data = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: 'Dados inválidos.' }, 400, corsHeaders);
    }

    // 1. Honeypot — resposta fictícia para não alertar bots
    if (data.website && String(data.website).trim() !== '') {
      return jsonResponse({ ok: true, ticket: 'VLF-OK' }, 200, corsHeaders);
    }

    // 2. Tempo mínimo de preenchimento
    const loadedAt = Number(data.formLoadedAt || 0);
    if (!loadedAt || Date.now() - loadedAt < MIN_FILL_MS) {
      return jsonResponse(
        { ok: false, error: 'Submissão demasiado rápida. Por favor, tente novamente.' },
        400,
        corsHeaders
      );
    }

    // 3. Sanitização e validação dos campos
    const nome = String(data.nome || '').trim().slice(0, 120);
    const empresa = String(data.empresa || '').trim().slice(0, 120);
    const telefone = String(data.telefone || '').trim().slice(0, 40);
    const email = String(data.email || '').trim().slice(0, 160);
    const servico = String(data.servico || '').trim().slice(0, 80);
    const area = String(data.area || '').trim().slice(0, 80);
    const localizacao = String(data.localizacao || '').trim().slice(0, 200);
    const descricao = String(data.descricao || '').trim().slice(0, 3000);
    const turnstileToken = String(data.turnstileToken || '').trim();

    if (!nome || !telefone || !email || !servico || !area || !localizacao || !descricao) {
      return jsonResponse(
        { ok: false, error: 'Por favor, preencha todos os campos obrigatórios.' },
        400,
        corsHeaders
      );
    }

    if (!isValidEmail(email)) {
      return jsonResponse({ ok: false, error: 'Endereço de e-mail inválido.' }, 400, corsHeaders);
    }

    if (!turnstileToken) {
      return jsonResponse(
        { ok: false, error: 'Por favor, conclua a verificação de segurança.' },
        400,
        corsHeaders
      );
    }

    const ip = request.headers.get('CF-Connecting-IP') || '';

    // 4. Rate limiting por IP (quando TICKETS_KV está ativo)
    if (await isRateLimited(env, ip)) {
      return jsonResponse(
        {
          ok: false,
          error: 'Demasiados pedidos enviados. Por favor, aguarde ou ligue diretamente para a nossa linha de assistência.',
        },
        429,
        corsHeaders
      );
    }

    // 5. Verificação server-side do Cloudflare Turnstile
    const humanOk = await verifyTurnstile(turnstileToken, ip, env.TURNSTILE_SECRET_KEY);
    if (!humanOk) {
      return jsonResponse(
        { ok: false, error: 'Verificação anti-spam inválida ou expirada. Tente novamente.' },
        403,
        corsHeaders
      );
    }

    // 6. Gerar número de ticket
    const ticket = await generateTicket(env);
    const toEmail = env.TO_EMAIL || 'geral@valerifri.pt';
    const fromEmail = env.FROM_EMAIL || 'Website Valerifri <onboarding@resend.dev>';
    const submittedAt = new Date().toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon' });

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 640px; margin: 0 auto;">
        <div style="background: #25205d; color: #ffffff; padding: 20px 24px; border-radius: 12px 12px 0 0;">
          <p style="margin: 0; font-size: 12px; letter-spacing: 1px; text-transform: uppercase; opacity: 0.85;">Novo Pedido pelo Website</p>
          <h2 style="margin: 6px 0 0; font-size: 22px;">Ticket ${escapeHtml(ticket)}</h2>
        </div>
        <div style="border: 1px solid #e2e8f0; border-top: 0; padding: 24px; border-radius: 0 0 12px 12px; background: #ffffff;">
          <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
            <tr><td style="padding: 8px 0; color: #64748b; width: 170px;"><strong>Nome:</strong></td><td style="padding: 8px 0;">${escapeHtml(nome)}</td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Empresa / Particular:</strong></td><td style="padding: 8px 0;">${escapeHtml(empresa || '—')}</td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Telefone:</strong></td><td style="padding: 8px 0;"><a href="tel:${escapeHtml(telefone)}" style="color: #25205d;">${escapeHtml(telefone)}</a></td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>E-mail:</strong></td><td style="padding: 8px 0;"><a href="mailto:${escapeHtml(email)}" style="color: #25205d;">${escapeHtml(email)}</a></td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Tipo de Serviço:</strong></td><td style="padding: 8px 0;">${escapeHtml(servico)}</td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Área de Serviço:</strong></td><td style="padding: 8px 0;">${escapeHtml(area)}</td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Localização / Morada:</strong></td><td style="padding: 8px 0;">${escapeHtml(localizacao)}</td></tr>
            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Data / Hora:</strong></td><td style="padding: 8px 0;">${escapeHtml(submittedAt)}</td></tr>
          </table>
          <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 18px 0;">
          <p style="margin: 0 0 8px; color: #64748b; font-size: 13px;"><strong>Descrição do Pedido:</strong></p>
          <div style="white-space: pre-wrap; background: #f8fafc; border: 1px solid #e2e8f0; padding: 14px; border-radius: 8px; font-size: 14px; line-height: 1.5;">${escapeHtml(descricao)}</div>
        </div>
      </div>
    `;

    const textBody = [
      `Ticket: ${ticket}`,
      `Data/Hora: ${submittedAt}`,
      `Nome: ${nome}`,
      `Empresa/Particular: ${empresa || '-'}`,
      `Telefone: ${telefone}`,
      `E-mail: ${email}`,
      `Tipo de Serviço: ${servico}`,
      `Área de Serviço: ${area}`,
      `Localização/Morada: ${localizacao}`,
      '',
      'Descrição do Pedido:',
      descricao,
    ].join('\n');

    try {
      await sendResendEmail(env.RESEND_API_KEY, {
        from: fromEmail,
        to: [toEmail],
        reply_to: email,
        subject: `[${ticket}] Novo Pedido — ${servico} (${nome})`,
        html: htmlBody,
        text: textBody,
      });

      // Cópia opcional de confirmação ao cliente
      if (env.SEND_CLIENT_CONFIRMATION === 'true') {
        await sendResendEmail(env.RESEND_API_KEY, {
          from: fromEmail,
          to: [email],
          reply_to: toEmail,
          subject: `Recebemos o seu pedido — Ticket ${ticket} | Valerifri`,
          html: `
            <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; margin: 0 auto;">
              <div style="background: #25205d; color: #ffffff; padding: 20px 24px; border-radius: 12px 12px 0 0;">
                <h2 style="margin: 0; font-size: 20px;">Obrigado pelo seu contacto, ${escapeHtml(nome)}!</h2>
              </div>
              <div style="border: 1px solid #e2e8f0; border-top: 0; padding: 24px; border-radius: 0 0 12px 12px;">
                <p style="font-size: 14px; line-height: 1.6;">O seu pedido foi registado com sucesso. Guarde o seu número de referência para quando falar connosco:</p>
                <div style="background: #f8fafc; border: 2px dashed #25205d; color: #25205d; text-align: center; padding: 14px; border-radius: 10px; font-size: 20px; font-weight: bold; letter-spacing: 1px; margin: 18px 0;">
                  ${escapeHtml(ticket)}
                </div>
                <p style="font-size: 13px; color: #475569; line-height: 1.6;"><strong>Serviço:</strong> ${escapeHtml(servico)}<br><strong>Área:</strong> ${escapeHtml(area)}<br><strong>Localização:</strong> ${escapeHtml(localizacao)}</p>
                <p style="font-size: 14px; line-height: 1.6; margin-top: 18px;">A nossa equipa analisará o seu pedido e entrará em contacto brevemente.</p>
                <p style="font-size: 12px; color: #64748b; margin-top: 24px;">Valerifri — Segunda a sexta: 09:00 – 18:00</p>
              </div>
            </div>
          `,
          text: `Obrigado pelo seu contacto, ${nome}.\n\nO seu pedido foi registado com o número de ticket: ${ticket}.\nGuarde esta referência caso nos ligue.\n\nValerifri`,
        });
      }

      return jsonResponse({ ok: true, ticket }, 200, corsHeaders);
    } catch (err) {
      console.error('Erro ao enviar e-mail:', err);
      return jsonResponse(
        { ok: false, error: 'Não foi possível enviar o pedido neste momento. Tente novamente ou ligue-nos diretamente.' },
        502,
        corsHeaders
      );
    }
  },
};
