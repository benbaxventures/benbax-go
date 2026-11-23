import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * Guards the test harness itself. `@prisma/client` loads apps/api/.env, which
 * holds production credentials; tests/helpers/isolate-env.mjs must keep every
 * outbound integration switched off for the whole suite.
 */
describe('test environment isolation', () => {
  it('runs with every outbound integration switched off', async () => {
    // Load Prisma first, exactly as the app does, so its .env loading happens.
    await import('@prisma/client');
    const { env } = await import('../src/config/env');

    assert.equal(env.NODE_ENV, 'test');
    for (const key of [
      'RESEND_API_KEY',
      'EMAIL_FROM',
      'PAYSTACK_SECRET_KEY',
      'GOOGLE_MAPS_API_KEY',
      'CLOUDINARY_API_SECRET',
      'FIREBASE_PRIVATE_KEY',
      'WHATSAPP_CLOUD_TOKEN',
      'TWILIO_AUTH_TOKEN',
      'MTN_MOMO_API_KEY',
      'EXPO_ACCESS_TOKEN',
    ] as const) {
      assert.equal(env[key], undefined, `${key} must not be loaded in tests`);
    }
    assert.equal(env.PAYSTACK_TRANSFERS_ENABLED, false);
    assert.equal(env.SMS_PROVIDER, 'none');
    assert.match(
      env.DATABASE_URL,
      /127\.0\.0\.1|localhost/,
      'tests never point at a hosted database'
    );
  });
});
