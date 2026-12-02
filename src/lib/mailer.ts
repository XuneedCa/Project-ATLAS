import nodemailer from "nodemailer";

export interface SendOtpResult {
  delivered: boolean;
  previewMode: boolean;
}

function isRealSmtpConfigured(): boolean {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_AUTH_CODE?.trim();
  if (!host || !user || !pass) return false;
  if (pass.startsWith("REPLACE_WITH_")) return false;
  return true;
}

/**
 * Sends a 6-digit OTP email via configured SMTP, or falls back to server log preview in dev.
 */
export async function sendOtpEmail(params: {
  to: string;
  code: string;
  purpose: "REGISTER" | "RESET_PASSWORD";
}): Promise<SendOtpResult> {
  const { to, code, purpose } = params;

  if (!isRealSmtpConfigured()) {
    console.info(`[ATLAS OTP PREVIEW] ${purpose} -> ${to} : ${code}`);
    return { delivered: false, previewMode: true };
  }

  const port = Number(process.env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST!.trim(),
    port,
    secure: port === 465,
    auth: {
      user: process.env.SMTP_USER!.trim(),
      pass: process.env.SMTP_AUTH_CODE!.trim(),
    },
  });

  const actionTitle = purpose === "REGISTER" ? "校园邮箱首次绑定" : "重置登录密码";
  const from = process.env.SMTP_FROM?.trim() || `ATLAS <${process.env.SMTP_USER!.trim()}>`;

  await transporter.sendMail({
    from,
    to,
    subject: `[ATLAS] ${actionTitle}验证码：${code}`,
    text: `你正在进行 ATLAS（ATLAS Tools Learning And Science）${actionTitle}。\n\n6 位验证码：${code}\n有效期 5 分钟，请勿转发给他人。如非本人操作请忽略本邮件。`,
    html: `
      <div style="font-family: 'Noto Sans SC', -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #DCDCD8; background: #FFFFFF; color: #1A1D21;">
        <div style="font-size: 16px; font-weight: 700; letter-spacing: 0.1em; color: #1A1D21; margin-bottom: 12px;">ATLAS</div>
        <p style="font-size: 14px; line-height: 1.6; margin: 0 0 16px;">你正在进行 <strong>${actionTitle}</strong>，请在页面中输入以下 6 位验证码：</p>
        <div style="font-family: monospace; font-size: 28px; font-weight: 700; letter-spacing: 6px; padding: 14px 18px; background: #F2F1EE; border-left: 3px solid #4C82B6; color: #2D6094; margin-bottom: 16px;">
          ${code}
        </div>
        <p style="font-size: 12px; color: #5E6670; margin: 0;">验证码 5 分钟内有效。如非本人操作，请忽略此邮件。</p>
      </div>
    `,
  });

  return { delivered: true, previewMode: false };
}

export function shouldExposePreviewOtp(): boolean {
  if (isRealSmtpConfigured()) return false;
  if (process.env.NODE_ENV === "production") return false;
  return process.env.SMTP_DEV_PREVIEW === "true";
}
