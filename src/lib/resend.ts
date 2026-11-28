import "server-only";
import { AppError } from "@/services/errors";

const EMAIL_FAILED = "The connect email could not be sent. Nothing was saved. Try again.";

export type ConnectMail = {
  to: string;
  parentFirstName: string;
  connectUrl: string;
  expiresAt: string;
};

const MANILA = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

// The Philippines has no daylight saving, so UTC+8 is always right. Built from parts so
// ICU separator differences between Node versions cannot change the text. Seconds are
// truncated, so the shown time is never later than the real expiry. Never throws.
export function manilaExpiry(iso: string): string | null {
  try {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) {
      return null;
    }
    const parts = new Map(MANILA.formatToParts(date).map(part => [part.type, part.value]));
    const pick = ["weekday", "month", "day", "year", "hour", "minute", "dayPeriod"].map(type => parts.get(type as Intl.DateTimeFormatPartTypes));
    if (pick.some(value => !value)) {
      return null;
    }
    const [weekday, month, day, year, hour, minute, dayPeriod] = pick;
    return `${weekday}, ${month} ${day}, ${year}, ${hour}:${minute} ${dayPeriod} Philippine time (UTC+8)`;
  } catch {
    return null;
  }
}

export function isResendConfigured(): boolean {
  return resendConfig() !== null;
}

export async function sendConnectMail(mail: ConnectMail): Promise<void> {
  const config = resendConfig();
  if (!config) {
    throw new AppError(
      "EMAIL_NOT_CONFIGURED",
      503,
      "Connect email is not set up yet. Nothing was sent, and no link is shown.",
      null,
    );
  }

  const expires = manilaExpiry(mail.expiresAt);
  const text = [
    `${mail.parentFirstName} sent you a Lumio connect link.`,
    "It lasts 7 days.",
    ...(expires ? [`It expires on ${expires}.`] : []),
    "You still cannot study until you accept.",
    "",
    mail.connectUrl,
    "",
    "If you were not expecting this, you can ignore this email.",
  ].join("\n");

  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: config.fromEmail,
        to: [mail.to],
        subject: `${mail.parentFirstName} sent you a Lumio connect link`,
        text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError("EMAIL_FAILED", 502, EMAIL_FAILED, null);
  }

  await discardProviderBody(response);
  if (!response.ok) {
    throw new AppError("EMAIL_FAILED", 502, EMAIL_FAILED, null);
  }
}

function resendConfig(): { apiKey: string; fromEmail: string } | null {
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";
  const fromEmail = process.env.RESEND_FROM_EMAIL?.trim() ?? "";
  if (!apiKey || !fromEmail) {
    return null;
  }
  return { apiKey, fromEmail };
}

async function discardProviderBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}