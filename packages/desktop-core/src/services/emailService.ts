import nodemailer from 'nodemailer';
import type { Attachment } from 'nodemailer/lib/mailer';
import { withRetry, shouldRetryNetworkError } from '../utils/retry';
import { logger } from '../utils/logger';

let lastEmailSent = 0;
const MIN_DELAY_MS = 1000;

const enforceRateLimit = async (): Promise<void> => {
  const now = Date.now();
  const elapsed = now - lastEmailSent;
  if (elapsed < MIN_DELAY_MS && lastEmailSent > 0) {
    const delay = MIN_DELAY_MS - elapsed;
    logger.debug('EmailService', `Rate limiting: waiting ${delay}ms`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};

export interface EmailOptions {
  from: {
    name: string;
    email: string;
  };
  to: {
    name: string;
    email: string;
  };
  subject: string;
  text: string;
  html?: string;
  /** HTML signature from Einstellungen → E-Mail, appended below the message. */
  signatureHtml?: string;
  attachments?: Array<{
    filename: string;
    path: string;
  }>;
}

const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const decodeEntities = (value: string): string => value
  .replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
  .replace(/&amp;/g, '&');

/**
 * Keeps only what belongs in a mail body: a pasted full HTML file
 * (doctype, head, title, comments) is reduced to the inside of its body.
 */
export const extractSignatureHtml = (raw: string): string => {
  let html = raw.replace(/<!--[\s\S]*?-->/g, '');
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (body) html = body[1] ?? '';
  html = html
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<\/?(html|body)\b[^>]*>/gi, '');
  return html.trim();
};

/** Plain-text version of the signature for the text/plain part of the mail. */
export const signatureHtmlToText = (html: string): string => {
  const text = decodeEntities(
    extractSignatureHtml(html)
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|tr|li|h[1-6]|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  );
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
};

/** Builds the text and HTML parts of a mail, with the signature below the message. */
export const composeEmailBodies = (
  options: Pick<EmailOptions, 'text' | 'html' | 'signatureHtml'>,
): { text: string; html: string } => {
  const signature = options.signatureHtml ? extractSignatureHtml(options.signatureHtml) : '';
  const baseHtml = options.html ?? escapeHtml(options.text).replace(/\r?\n/g, '<br>');
  if (!signature) return { text: options.text, html: baseHtml };
  const signatureText = signatureHtmlToText(signature);
  return {
    text: signatureText ? `${options.text}\n\n-- \n${signatureText}` : options.text,
    html: `<div>${baseHtml}</div><br>${signature}`,
  };
};

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: {
    user: string;
    pass: string;
  };
}

export interface ResendConfig {
  apiKey: string;
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export const sendViaSMTP = async (
  config: SmtpConfig,
  options: EmailOptions,
): Promise<EmailResult> => {
  await enforceRateLimit();

  try {
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: {
        user: config.auth.user,
        pass: config.auth.pass,
      },
    });

    await transporter.verify();

    const attachments: Attachment[] = (options.attachments ?? []).map((att) => ({
      filename: att.filename,
      path: att.path,
    }));

    const info = await withRetry(
      () => transporter.sendMail({
        from: `"${options.from.name}" <${options.from.email}>`,
        to: `"${options.to.name}" <${options.to.email}>`,
        subject: options.subject,
        ...composeEmailBodies(options),
        attachments,
      }),
      {
        maxAttempts: 3,
        delayMs: 2000,
        shouldRetry: shouldRetryNetworkError,
        context: 'EmailService:SMTP',
      }
    );

    lastEmailSent = Date.now();
    logger.info('EmailService', 'Email sent successfully via SMTP', { to: options.to.email });

    return {
      success: true,
      messageId: info.messageId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('EmailService', 'Failed to send email via SMTP', error as Error, { to: options.to.email });
    return {
      success: false,
      error: message,
    };
  }
};

export const sendViaResend = async (
  config: ResendConfig,
  options: EmailOptions,
): Promise<EmailResult> => {
  await enforceRateLimit();

  try {
    const fs = await import('fs/promises');

    const attachments = await Promise.all(
      (options.attachments ?? []).map(async (att) => {
        const content = await fs.readFile(att.path, { encoding: 'base64' });
        return {
          filename: att.filename,
          content,
        };
      }),
    );

    const response = await withRetry(
      () => fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          from: `${options.from.name} <${options.from.email}>`,
          to: [`${options.to.name} <${options.to.email}>`],
          subject: options.subject,
          ...composeEmailBodies(options),
          attachments,
        }),
      }),
      {
        maxAttempts: 3,
        delayMs: 1000,
        shouldRetry: (error) => {
          if (shouldRetryNetworkError(error)) return true;
          if (error instanceof Response) return error.status >= 500;
          return false;
        },
        context: 'EmailService:Resend',
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('EmailService', 'Resend API returned error', undefined, {
        status: response.status,
        error: errorText
      });
      return {
        success: false,
        error: `Resend API error: ${response.status} - ${errorText}`,
      };
    }

    const result = (await response.json()) as { id: string };

    lastEmailSent = Date.now();
    logger.info('EmailService', 'Email sent successfully via Resend', { to: options.to.email });

    return {
      success: true,
      messageId: result.id,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('EmailService', 'Failed to send email via Resend', error as Error, { to: options.to.email });
    return {
      success: false,
      error: message,
    };
  }
};

export const sendEmail = async (
  provider: 'smtp' | 'resend',
  providerConfig: SmtpConfig | ResendConfig,
  options: EmailOptions,
): Promise<EmailResult> => {
  if (provider === 'smtp') {
    return sendViaSMTP(providerConfig as SmtpConfig, options);
  } else {
    return sendViaResend(providerConfig as ResendConfig, options);
  }
};

export const testEmailConfig = async (
  provider: 'smtp' | 'resend',
  providerConfig: SmtpConfig | ResendConfig,
): Promise<EmailResult> => {
  if (provider === 'smtp') {
    const config = providerConfig as SmtpConfig;
    try {
      const transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: {
          user: config.auth.user,
          pass: config.auth.pass,
        },
      });

      await transporter.verify();

      return {
        success: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = String((error as { code?: unknown; responseCode?: unknown } | null)?.code ?? '');
      // What to do next, not the Node error code.
      const hint = code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(message)
        ? `Der Server „${config.host}“ wurde nicht gefunden. Bitte den SMTP-Server prüfen.`
        : /ECONNREFUSED/.test(message)
          ? `Der Server nimmt auf Port ${config.port} keine Verbindung an. Bitte Port prüfen (meist 587 oder 465).`
          : code === 'ETIMEDOUT' || /timeout|ETIMEDOUT/i.test(message)
            ? 'Der Server antwortet nicht. Bitte Server, Port und Firewall prüfen.'
            : code === 'EAUTH' || /\b535\b|auth/i.test(message)
              ? 'Die Anmeldung wurde abgelehnt. Bitte Benutzername und Passwort prüfen.'
              : /wrong version number|ssl|tls/i.test(message)
                ? 'SSL/TLS passt nicht zum Port: Port 465 mit SSL/TLS, Port 587 ohne (STARTTLS).'
                : message;
      return {
        success: false,
        error: `SMTP-Verbindung fehlgeschlagen. ${hint}`,
      };
    }
  } else {
    const config = providerConfig as ResendConfig;

    if (!config.apiKey.startsWith('re_')) {
      return {
        success: false,
        error: 'Ungültiges Resend API-Key Format. Der Key muss mit "re_" beginnen.',
      };
    }

    try {
      const response = await fetch('https://api.resend.com/api-keys', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
        },
      });

      if (!response.ok) {
        if (response.status === 401) {
          return {
            success: false,
            error: 'Resend API-Key ungültig oder nicht autorisiert.',
          };
        }
        const errorText = await response.text();
        return {
          success: false,
          error: `Resend API-Fehler: ${response.status} - ${errorText}`,
        };
      }

      return {
        success: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Resend-Verbindung fehlgeschlagen: ${message}`,
      };
    }
  }
};
