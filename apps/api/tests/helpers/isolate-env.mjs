/**
 * Preloaded before every API test (see the `test` script in package.json).
 *
 * Merely importing `@prisma/client` copies apps/api/.env into process.env,
 * filling any variable that is not already set. That file holds production
 * credentials, so without this a test run quietly carried live email,
 * payment, maps and storage keys, whatever the test itself deleted. Setting a
 * key — even to an empty string — stops Prisma from filling it, and the API
 * treats a blank value as unset (config/env.ts).
 *
 * Tests still set their own fake DATABASE_URL and JWT secrets, which win.
 */
const OUTBOUND_KEYS = [
  'REDIS_URL',
  'GOOGLE_MAPS_API_KEY',
  'EXPO_ACCESS_TOKEN',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'PAYSTACK_SECRET_KEY',
  'PAYSTACK_PUBLIC_KEY',
  'PAYSTACK_CALLBACK_URL',
  'PAYSTACK_TRANSFERS_ENABLED',
  'MTN_MOMO_BASE_URL',
  'MTN_MOMO_SUBSCRIPTION_KEY',
  'MTN_MOMO_API_USER',
  'MTN_MOMO_API_KEY',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'WHATSAPP_CLOUD_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'HUBTEL_CLIENT_ID',
  'HUBTEL_CLIENT_SECRET',
  'HUBTEL_SENDER_ID',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_SMS_FROM',
];

for (const key of OUTBOUND_KEYS) process.env[key] = '';
process.env.SMS_PROVIDER = 'none';
process.env.NOTIFY_FLEET_BROADCAST_CHANNELS = '';
process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH ??= 'tests/.env.does-not-exist';
// A dead local port: nothing can reach the production database by accident.
process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:59999/benbax_test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-must-be-at-least-24-chars';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-must-be-at-least-24-chars';
