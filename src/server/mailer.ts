import nodemailer, { type Transporter } from 'nodemailer';

export class SmtpNotConfiguredError extends Error {
  readonly code = 'SMTP_NOT_CONFIGURED';
  constructor(
    message = 'Servidor SMTP próprio (Postfix) não configurado. Defina SMTP_HOST e SMTP_FROM nas variáveis de ambiente.'
  ) {
    super(message);
    this.name = 'SmtpNotConfiguredError';
  }
}

export interface SmtpConfig {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  requireTls: boolean;
}

export function getSmtpConfig(): SmtpConfig {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Math.max(1, Math.min(65535, Number(process.env.SMTP_PORT || '587')));
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = (process.env.SMTP_FROM || (host ? `no-reply@${host}` : '')).trim();
  const requireTls = process.env.SMTP_REQUIRE_TLS === 'true';
  return {
    configured: Boolean(host && from),
    host,
    port,
    secure,
    user,
    pass,
    from,
    requireTls,
  };
}

let cachedTransport: { key: string; transport: Transporter } | null = null;

function getTransporter(cfg: SmtpConfig): Transporter {
  const key = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}:${cfg.requireTls}`;
  if (cachedTransport && cachedTransport.key === key) {
    return cachedTransport.transport;
  }
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTls,
    ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
  });
  cachedTransport = { key, transport };
  return transport;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function assertSafeActionUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Esquema de URL inválido para e-mail: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export async function sendMailViaSmtp(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{ messageId: string }> {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    throw new SmtpNotConfiguredError();
  }
  const transport = getTransporter(cfg);
  const info = await transport.sendMail({
    from: cfg.from,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
  console.info(
    `[SMTP] E-mail enviado via ${cfg.host}:${cfg.port} id=${info.messageId} to=${input.to}`
  );
  return { messageId: info.messageId };
}

export async function sendVerificationEmail(params: {
  to: string;
  name?: string;
  url: string;
}): Promise<void> {
  const safeName = escapeHtml(params.name?.trim() || 'Usuário');
  const validatedUrl = assertSafeActionUrl(params.url);
  const safeUrl = escapeHtml(validatedUrl);
  await sendMailViaSmtp({
    to: params.to,
    subject: 'Confirme seu e-mail — OpenInfraMap ONS SIN / InfraEnergia',
    text: `Olá, ${params.name?.trim() || 'Usuário'}.\n\nConfirme seu endereço de e-mail acessando o link abaixo:\n${validatedUrl}\n\nSe você não criou esta conta, ignore esta mensagem.`,
    html: `<!doctype html>
<html lang="pt-BR">
  <body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0f17;color:#e2e8f0;padding:24px;">
    <div style="max-width:520px;margin:0 auto;background:#0f172a;border:1px solid #1e293b;border-radius:8px;padding:24px;">
      <h2 style="margin:0 0 12px;color:#ffffff;font-size:18px;">Confirme seu e-mail</h2>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.5;">Olá, <strong>${safeName}</strong>. Clique no botão abaixo para validar seu cadastro no InfraEnergia / OpenInfraMap ONS SIN.</p>
      <p style="margin:0 0 20px;">
        <a href="${safeUrl}" style="display:inline-block;padding:10px 18px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px;">Verificar e-mail</a>
      </p>
      <p style="margin:0;font-size:12px;color:#94a3b8;word-break:break-all;">Link direto: ${safeUrl}</p>
    </div>
  </body>
</html>`,
  });
}

export async function sendPasswordResetEmail(params: {
  to: string;
  name?: string;
  url: string;
}): Promise<void> {
  const safeName = escapeHtml(params.name?.trim() || 'Usuário');
  const validatedUrl = assertSafeActionUrl(params.url);
  const safeUrl = escapeHtml(validatedUrl);
  await sendMailViaSmtp({
    to: params.to,
    subject: 'Redefinição de senha — OpenInfraMap ONS SIN / InfraEnergia',
    text: `Olá, ${params.name?.trim() || 'Usuário'}.\n\nPara redefinir sua senha, acesse o link abaixo:\n${validatedUrl}\n\nSe você não solicitou a troca, ignore esta mensagem.`,
    html: `<!doctype html>
<html lang="pt-BR">
  <body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0f17;color:#e2e8f0;padding:24px;">
    <div style="max-width:520px;margin:0 auto;background:#0f172a;border:1px solid #1e293b;border-radius:8px;padding:24px;">
      <h2 style="margin:0 0 12px;color:#ffffff;font-size:18px;">Redefinição de senha</h2>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.5;">Olá, <strong>${safeName}</strong>. Recebemos uma solicitação para redefinir a senha da sua conta.</p>
      <p style="margin:0 0 20px;">
        <a href="${safeUrl}" style="display:inline-block;padding:10px 18px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px;">Redefinir senha</a>
      </p>
      <p style="margin:0;font-size:12px;color:#94a3b8;word-break:break-all;">Link direto: ${safeUrl}</p>
    </div>
  </body>
</html>`,
  });
}
