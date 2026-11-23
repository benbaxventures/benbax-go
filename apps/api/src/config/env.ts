import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().default(Number(process.env.PORT) || 4000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().optional(),
  JWT_ACCESS_SECRET: z.string().min(24),
  JWT_REFRESH_SECRET: z.string().min(24),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:19006'),
  // Number of reverse proxies in front of the API, passed to Express's
  // `trust proxy`. Render, Vercel and most PaaS front ends add exactly one.
  // Without this every client shares one rate-limit bucket, because `req.ip`
  // resolves to the proxy rather than the caller. Set to 0 only when the API
  // is exposed directly, or clients could spoof X-Forwarded-For.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
  // Ceiling for ordinary API traffic, per authenticated user (per IP when
  // signed out). See middleware/rateLimit.ts for how the default is derived.
  RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  // Sign-in / registration / password reset, per IP.
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
  // Reset-code requests and sign-ups per IP per AUTH window, counting every
  // request (see outboundLimiter).
  OUTBOUND_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  // Google sign-in only accepts tokens issued to Benbax's own OAuth clients.
  // Client IDs are public identifiers (they ship inside the apps), not secrets.
  GOOGLE_OAUTH_CLIENT_IDS: z
    .string()
    .default(
      [
        '227842274371-0cpmprbna9se4tsl3v53n3tgrergnb5r.apps.googleusercontent.com',
        '227842274371-n0cvmj1u88nrp82kbfhsoqaf3qmgsbv4.apps.googleusercontent.com',
        '227842274371-rsobq5m6fghnaitbs2tl9ih3rgrnco5a.apps.googleusercontent.com',
      ].join(',')
    )
    .transform((value) =>
      value
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  // Any OAuth client in this Google Cloud project is Benbax's own. Set to an
  // empty string to accept only the explicit list above.
  GOOGLE_OAUTH_PROJECT_NUMBER: z.string().default('227842274371'),
  GOOGLE_MAPS_API_KEY: z.string().optional(),
  // Optional Expo access token for authenticated push sends (recommended in prod).
  EXPO_ACCESS_TOKEN: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  PAYSTACK_SECRET_KEY: z.string().optional(),
  PAYSTACK_PUBLIC_KEY: z.string().optional(),
  PAYSTACK_CALLBACK_URL: z.string().optional(),
  // Platform commission taken from each fare (0.10 = 10%). Driver keeps the rest.
  PLATFORM_COMMISSION_RATE: z.coerce.number().min(0).max(1).default(0.1),
  // Enable automated Paystack Transfers for driver payouts. When false (default),
  // withdrawals are created as PENDING for manual admin processing.
  PAYSTACK_TRANSFERS_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  // Paystack Ghana mobile-money bank code used for MoMo payout recipients (MTN | VOD | ATL).
  PAYSTACK_MOMO_BANK_CODE: z.string().default('MTN'),
  MTN_MOMO_BASE_URL: z.string().optional(),
  MTN_MOMO_SUBSCRIPTION_KEY: z.string().optional(),
  MTN_MOMO_API_USER: z.string().optional(),
  MTN_MOMO_API_KEY: z.string().optional(),

  // --- Multi-channel notifications ---------------------------------------
  // Every channel is best-effort and no-op unless its keys are present, so the
  // API runs fully on the free channels (in-app + Expo push) out of the box.

  // Email via Resend (free tier: 3k/month). EMAIL_FROM must be a verified sender.
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().optional(),

  // WhatsApp via the Meta WhatsApp Cloud API (free tier: 1k conversations/month).
  WHATSAPP_CLOUD_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),

  // SMS gateway. No free tier exists, so it stays off until a provider is chosen.
  SMS_PROVIDER: z.enum(['none', 'hubtel', 'twilio']).default('none'),
  HUBTEL_CLIENT_ID: z.string().optional(),
  HUBTEL_CLIENT_SECRET: z.string().optional(),
  HUBTEL_SENDER_ID: z.string().optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_SMS_FROM: z.string().optional(),

  // Extra channels used when broadcasting a new request to the whole fleet.
  // Defaults to the free channels only — blasting SMS/WhatsApp to every driver
  // on every request is costly and spammy. Set e.g. "whatsapp,sms" to widen it.
  NOTIFY_FLEET_BROADCAST_CHANNELS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((channel) => channel.trim().toLowerCase())
        .filter(Boolean)
    ),
});

// A blank value counts as unset, so an empty variable on the host (or a key
// blanked on purpose by the test harness) switches its integration off rather
// than failing validation or being sent to the provider.
export const env = envSchema.parse(
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== ''))
);

export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// Hosted admin dashboard domains (Vercel). The production alias is stable; the
// per-deployment URLs are random, so they are matched by pattern. Kept in code
// so a dashboard deploy never silently breaks on a forgotten env update —
// additional origins can still be added via CORS_ORIGINS.
const ADMIN_DASHBOARD_ORIGIN_PATTERNS = [
  /^https:\/\/admin-henna-eta-88\.vercel\.app$/,
  /^https:\/\/admin-[a-z0-9]+-bright-anyawes-projects\.vercel\.app$/,
  /^https:\/\/benbax-go-admin(?:-[a-z0-9]+)*\.vercel\.app$/,
  /^https:\/\/benbax-go-admin(?:-[a-z0-9]+)*-benbaxventures-2038s-projects\.vercel\.app$/,
];

export function isAllowedOrigin(origin: string): boolean {
  if (corsOrigins.includes(origin)) return true;
  return ADMIN_DASHBOARD_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
}

// cors-package-compatible origin callback, shared by Express and Socket.IO.
export function corsOriginHandler(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void
) {
  // Non-browser clients (curl, mobile apps, server-to-server) send no Origin.
  if (!origin || isAllowedOrigin(origin)) return callback(null, true);
  return callback(null, false);
}
