import type { StaffRole } from '@prisma/client';
import { Prisma, UserRole, UserStatus } from '@prisma/client';
import axios from 'axios';
import bcrypt from 'bcryptjs';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env';
import { JWT_ALGORITHMS } from '../../config/jwt';
import { prisma } from '../../config/prisma';
import { badRequest, forbidden, unauthorized } from '../../utils/http';
import { normalizePhoneNumber, phoneLookupVariants } from '../../utils/phone';
import { notify } from '../notifications/notify';

type RegisterInput = {
  name: string;
  phone: string;
  email?: string;
  password: string;
  role?: UserRole;
};

type GoogleLoginInput = {
  accessToken?: string;
  idToken?: string;
  role?: UserRole;
};

export type SessionContext = {
  userAgent?: string | null;
  ipAddress?: string | null;
};

type GoogleProfile = {
  sub: string;
  email: string;
  email_verified?: boolean | string;
  name?: string;
  picture?: string;
};

/** Identity claims carried by every token. `staffRole` is absent for non-staff. */
type TokenSubject = { id: string; role: UserRole; staffRole?: StaffRole | null };

function claims(user: TokenSubject) {
  return user.staffRole ? { role: user.role, staffRole: user.staffRole } : { role: user.role };
}

function signAccessToken(user: TokenSubject) {
  const options: SignOptions = {
    subject: user.id,
    algorithm: 'HS256',
    expiresIn: env.JWT_ACCESS_TTL as NonNullable<SignOptions['expiresIn']>,
  };

  return jwt.sign(claims(user), env.JWT_ACCESS_SECRET, options);
}

function signRefreshToken(user: TokenSubject) {
  const options: SignOptions = {
    subject: user.id,
    algorithm: 'HS256',
    expiresIn: env.JWT_REFRESH_TTL as NonNullable<SignOptions['expiresIn']>,
    // A unique id per token, so two refreshes in the same second never mint
    // byte-identical tokens (which would share one session row's hash).
    jwtid: randomBytes(12).toString('hex'),
  };

  return jwt.sign(claims(user), env.JWT_REFRESH_SECRET, options);
}

function authPayload(user: {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  role: UserRole;
  staffRole?: StaffRole | null;
}) {
  return {
    user: publicUser(user),
    tokens: {
      accessToken: signAccessToken(user),
      refreshToken: signRefreshToken(user),
    },
  };
}

/**
 * The account as a client may see it.
 *
 * `phone` is normalized rather than passed through: accounts created by Google
 * sign-in hold a `google:<sub>` placeholder in the unique phone column, and
 * that sentinel used to reach the apps, which rendered it on the profile
 * screen as if it were a number. It leaves as `null` instead, with
 * `needsPhone` telling the app to ask for a real one.
 */
function publicUser(user: {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  role: UserRole;
  staffRole?: StaffRole | null;
}) {
  // Fields are picked, never spread: callers pass whole database rows.
  const phone = normalizePhoneNumber(user.phone);
  return {
    id: user.id,
    name: user.name,
    phone,
    email: user.email,
    role: user.role,
    /** Back-office access, independent of `role`. Null for everyone else. */
    staffRole: user.staffRole ?? null,
    /** No reachable number: the app must collect one before the user can ride. */
    needsPhone: phone === null,
  };
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

/** Emails are stored lower-cased, so one address can only ever hold one account. */
function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

// Sign-in and password recovery both accept a single identifier that may be
// either the account phone or email.
//
// Phones are matched against every spelling the number could have been stored
// as (see phoneLookupVariants) rather than one canonical form, so an account
// written by an older seed as `+2330594172522` still resolves when its owner
// types `059 4172522`. Email is matched case-insensitively because people type
// it however they like.
//
// Several candidates really do hit different rows — this database holds both
// `+2330594172522` and `+233594172522` as separate accounts — so the winner is
// ranked in code rather than left to whatever order the database returns.
// Typing an identifier exactly as it is stored always wins: someone entering
// their own number in full must reach their own account, not a differently
// spelled duplicate that happens to normalize to the same digits.
async function findUserByIdentifier(identifier: string) {
  const value = identifier.trim();
  if (!value) return null;

  const phones = phoneLookupVariants(value);
  const matches = await prisma.user.findMany({
    where: {
      OR: [
        ...phones.map((phone) => ({ phone })),
        { email: { equals: value, mode: Prisma.QueryMode.insensitive } },
      ],
    },
    // The one query that needs the hash (see config/prisma.ts). It never
    // leaves this module: callers send publicUser(), which picks fields.
    omit: { passwordHash: false },
    take: 5,
  });
  if (matches.length <= 1) return matches[0] ?? null;

  const rank = (user: (typeof matches)[number]) => {
    if (user.email?.toLowerCase() === value.toLowerCase()) return -2;
    if (user.phone === value) return -1;
    const index = phones.indexOf(user.phone);
    return index === -1 ? phones.length : index;
  };
  return [...matches].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/**
 * Refuses sign-in for accounts that must not hold a session. Blocked users get
 * a message that tells them what happened; deleted ones are indistinguishable
 * from a wrong password so the endpoint can't be used to probe for accounts.
 */
function assertSignInAllowed(user: { status: UserStatus }) {
  if (user.status === UserStatus.BLOCKED) {
    throw forbidden('This account has been blocked. Contact Benbax support.');
  }
  if (user.status === UserStatus.DELETED) throw unauthorized('Invalid credentials');
}

const FALLBACK_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long a refresh token stays usable after it has been rotated.
 *
 * Mobile networks drop responses: the server rotates, the phone never hears
 * back and retries with the token it still holds. Accepting that retry for a
 * short window keeps people signed in; a token revoked any other way (sign
 * out, staff revoke, password reset) is refused at once.
 */
const ROTATION_GRACE_MS = 2 * 60 * 1000;

// Persists a session record for the issued refresh token. The record is what
// makes a refresh token usable (see usableSession), and lets the admin panel
// show active devices/IPs per account.
async function persistSession(userId: string, refreshToken: string, ctx?: SessionContext) {
  const decoded = jwt.decode(refreshToken) as { exp?: number } | null;
  const expiresAt = decoded?.exp
    ? new Date(decoded.exp * 1000)
    : new Date(Date.now() + FALLBACK_SESSION_TTL_MS);
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: hashToken(refreshToken),
      userAgent: ctx?.userAgent ?? null,
      ipAddress: ctx?.ipAddress ?? null,
      expiresAt,
    },
  });
}

/** Retires a refresh token that was just exchanged for a new pair. */
async function markSessionRotated(sessionId: string) {
  const now = new Date();
  await prisma.refreshToken.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: now, rotatedAt: now },
  });
}

/**
 * The stored session behind a refresh token, if it may still be used.
 *
 * A valid signature is not enough on its own: a token that was signed out,
 * revoked by staff or superseded by a password reset still verifies for its
 * whole 30-day life. The database row is the source of truth.
 */
async function usableSession(refreshToken: string, userId: string) {
  const session = await prisma.refreshToken.findFirst({
    where: { tokenHash: hashToken(refreshToken), userId },
    select: { id: true, expiresAt: true, revokedAt: true, rotatedAt: true },
  });
  if (!session) return null;
  if (session.expiresAt.getTime() <= Date.now()) return null;
  if (!session.revokedAt) return session;

  const justRotated =
    session.rotatedAt !== null && Date.now() - session.rotatedAt.getTime() <= ROTATION_GRACE_MS;
  return justRotated ? session : null;
}

// Stamps lastSeenAt and writes an audit trail entry so the admin dashboard can
// show registration/login history. Failures must never block authentication.
async function recordAuthEvent(
  userId: string,
  action: 'USER_REGISTERED' | 'USER_LOGIN' | 'PASSWORD_RESET',
  metadata: Prisma.InputJsonValue
) {
  try {
    await prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { lastSeenAt: new Date() } }),
      prisma.auditLog.create({
        data: { actorId: userId, action, entity: 'User', entityId: userId, metadata },
      }),
    ]);
  } catch (error) {
    console.error('Failed to record auth event', { userId, action, error });
  }
}

async function touchLastSeen(userId: string) {
  try {
    await prisma.user.update({ where: { id: userId }, data: { lastSeenAt: new Date() } });
  } catch (error) {
    console.error('Failed to update lastSeenAt', { userId, error });
  }
}

function isEmailVerified(value: GoogleProfile['email_verified']) {
  return value === true || value === 'true';
}

/**
 * Whether a Google token was issued to one of Benbax's own sign-in clients.
 *
 * Google hands out tokens to every app a person signs in to. Without this
 * check, any other app's token for someone's Google account — a game, a quiz
 * site, anything run by an attacker — signed that person in to Benbax.
 * Accepted: the client IDs in GOOGLE_OAUTH_CLIENT_IDS, plus any client in
 * Benbax's own Google Cloud project (GOOGLE_OAUTH_PROJECT_NUMBER), which
 * nobody outside the company can create.
 */
export function isBenbaxGoogleClient(clientId: unknown): boolean {
  if (typeof clientId !== 'string' || !clientId) return false;
  if (env.GOOGLE_OAUTH_CLIENT_IDS.includes(clientId)) return true;
  const project = env.GOOGLE_OAUTH_PROJECT_NUMBER;
  return (
    !!project &&
    clientId.startsWith(`${project}-`) &&
    clientId.endsWith('.apps.googleusercontent.com')
  );
}

type GoogleTokenInfo = Partial<GoogleProfile> & { aud?: string; azp?: string };

async function getGoogleProfile(input: GoogleLoginInput): Promise<GoogleProfile> {
  if (input.idToken) {
    // tokeninfo checks the signature and expiry; the audience is ours to check.
    const { data } = await axios.get<GoogleTokenInfo>('https://oauth2.googleapis.com/tokeninfo', {
      params: { id_token: input.idToken },
      timeout: 10000,
    });
    if (!isBenbaxGoogleClient(data.aud) && !isBenbaxGoogleClient(data.azp)) {
      throw new Error('Google ID token was issued to another app');
    }
    return data as GoogleProfile;
  }

  if (input.accessToken) {
    // An access token says nothing about which app it was issued to until
    // Google is asked. Check that first, then read the profile it unlocks.
    const { data: info } = await axios.get<GoogleTokenInfo>(
      'https://oauth2.googleapis.com/tokeninfo',
      { params: { access_token: input.accessToken }, timeout: 10000 }
    );
    if (!isBenbaxGoogleClient(info.aud) && !isBenbaxGoogleClient(info.azp)) {
      throw new Error('Google access token was issued to another app');
    }

    const { data } = await axios.get<GoogleProfile>(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      {
        headers: { Authorization: `Bearer ${input.accessToken}` },
        timeout: 10000,
      }
    );
    // The profile must belong to the same Google account the token was checked for.
    if (info.sub && data.sub !== info.sub) throw new Error('Google profile does not match token');
    return data;
  }

  throw new Error('Google token is required');
}

export async function register(input: RegisterInput, ctx?: SessionContext) {
  const rawPhone = input.phone.trim();
  const phone = normalizePhoneNumber(input.phone);
  if (!phone) throw badRequest('Enter a valid phone number, for example 059 417 2522');
  const email = input.email ? normalizeEmail(input.email) : null;

  const existing = await prisma.user.findFirst({
    where: {
      OR: [
        { phone },
        ...(rawPhone !== phone ? [{ phone: rawPhone }] : []),
        ...(email ? [{ email: { equals: email, mode: Prisma.QueryMode.insensitive } }] : []),
      ],
    },
    select: { id: true },
  });

  if (existing) {
    throw badRequest(
      'An account with this phone number or email already exists. Sign in instead, or reset your password.'
    );
  }

  const passwordHash = await bcrypt.hash(input.password, 12);
  const createData: Prisma.UserCreateInput = {
    name: input.name.trim(),
    phone,
    email,
    passwordHash,
    role: input.role ?? UserRole.CUSTOMER,
    wallet: { create: {} },
  };

  if (input.role === UserRole.RIDER) {
    createData.riderProfile = { create: {} };
  }
  if (input.role === UserRole.DRIVER) {
    createData.driverProfile = { create: {} };
  }

  const user = await prisma.user.create({
    data: createData,
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      role: true,
    },
  });

  await recordAuthEvent(user.id, 'USER_REGISTERED', { role: user.role, method: 'password' });

  const payload = authPayload(user);
  await persistSession(user.id, payload.tokens.refreshToken, ctx);
  return payload;
}

export async function refresh(refreshToken: string, ctx?: SessionContext) {
  let payload: { sub: string; role: UserRole };
  try {
    payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET, {
      algorithms: JWT_ALGORITHMS,
    }) as { sub: string; role: UserRole };
  } catch {
    throw unauthorized('Invalid or expired refresh token');
  }

  // Signed out, revoked or replaced sessions end here, not 30 days later.
  const session = await usableSession(refreshToken, payload.sub);
  if (!session) throw unauthorized('Your session has ended. Please sign in again.');

  const user = await prisma.user.findUnique({ where: { id: payload.sub } });
  if (!user) throw unauthorized('Invalid or expired refresh token');
  // A block landing mid-session must end it at the next refresh, not 15
  // minutes' worth of access token later.
  assertSignInAllowed(user);

  await touchLastSeen(user.id);

  // Rotate both tokens so a fresh 30-day refresh window starts on every use.
  const result = authPayload(user);
  await markSessionRotated(session.id);
  await persistSession(user.id, result.tokens.refreshToken, ctx);
  return result;
}

/** Ends the session behind a refresh token. Unknown or dead tokens are a no-op. */
export async function logout(refreshToken: string) {
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hashToken(refreshToken), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * A real bcrypt hash of a random value. Sign-in compares against it when no
 * account matches, so a wrong identifier takes as long to refuse as a wrong
 * password and response times do not reveal which numbers have accounts.
 */
const TIMING_DECOY_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), 12);

export async function login(identifier: string, password: string, ctx?: SessionContext) {
  const user = await findUserByIdentifier(identifier);
  if (!user?.passwordHash) {
    await bcrypt.compare(password, TIMING_DECOY_HASH);
    throw unauthorized('Invalid credentials');
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) throw unauthorized('Invalid credentials');

  assertSignInAllowed(user);

  await recordAuthEvent(user.id, 'USER_LOGIN', { method: 'password' });

  const payload = authPayload(user);
  await persistSession(user.id, payload.tokens.refreshToken, ctx);
  return payload;
}

export async function googleLogin(input: GoogleLoginInput, ctx?: SessionContext) {
  let profile: GoogleProfile;
  try {
    profile = await getGoogleProfile(input);
  } catch (error) {
    console.warn('[auth] Google sign-in refused', error instanceof Error ? error.message : error);
    throw unauthorized('Google sign-in failed');
  }

  if (!profile.email || !isEmailVerified(profile.email_verified)) {
    throw unauthorized('Google account email is not verified');
  }
  const email = normalizeEmail(profile.email);

  const requestedRole = input.role ?? UserRole.CUSTOMER;
  if (
    requestedRole !== UserRole.CUSTOMER &&
    requestedRole !== UserRole.RIDER &&
    requestedRole !== UserRole.DRIVER
  ) {
    throw badRequest('Google sign-in is only available for customers, riders, and drivers');
  }
  const role: 'CUSTOMER' | 'RIDER' | 'DRIVER' = requestedRole;

  const existing = await prisma.user.findFirst({
    where: { email: { equals: email, mode: Prisma.QueryMode.insensitive } },
  });
  if (existing) {
    assertSignInAllowed(existing);
    const user = await prisma.user.update({
      where: { id: existing.id },
      data: {
        name: existing.name || profile.name || email,
        avatarUrl: existing.avatarUrl ?? profile.picture ?? null,
        lastSeenAt: new Date(),
      },
    });
    await recordAuthEvent(user.id, 'USER_LOGIN', { method: 'google' });
    const payload = authPayload(user);
    await persistSession(user.id, payload.tokens.refreshToken, ctx);
    return payload;
  }

  const user = await prisma.user.create({
    data: {
      name: profile.name || email,
      email,
      phone: `google:${profile.sub}`,
      avatarUrl: profile.picture ?? null,
      role,
      wallet: { create: {} },
      ...(role === UserRole.RIDER ? { riderProfile: { create: {} } } : {}),
      ...(role === UserRole.DRIVER ? { driverProfile: { create: {} } } : {}),
    },
  });

  await recordAuthEvent(user.id, 'USER_REGISTERED', { role, method: 'google' });

  const payload = authPayload(user);
  await persistSession(user.id, payload.tokens.refreshToken, ctx);
  return payload;
}

const RESET_CODE_TTL_MS = 15 * 60 * 1000;
/** Wrong guesses allowed per code before it is burned. 5 in 900,000. */
export const MAX_RESET_ATTEMPTS = 5;
/** One code per account per minute, so nobody can flood a phone or inbox. */
const RESET_CODE_COOLDOWN_MS = 60 * 1000;

/**
 * Same answer whether or not an account matched, so this endpoint cannot be
 * used to find out who has a Benbax account.
 */
const RESET_REQUESTED = {
  message:
    'If an account matches those details, we have sent it a 6-digit reset code. The code expires in 15 minutes.',
};

/**
 * Reset codes are stored hashed and bound to their account: a database leak
 * reveals no usable codes, and one account's code can never match another's.
 */
function hashResetCode(userId: string, code: string) {
  return createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

function sameHash(a: string, b: string) {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function forgotPassword(identifier: string) {
  const user = await findUserByIdentifier(identifier);
  if (!user || user.status === UserStatus.DELETED) return RESET_REQUESTED;

  const latest = await prisma.passwordResetToken.findFirst({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (latest && Date.now() - latest.createdAt.getTime() < RESET_CODE_COOLDOWN_MS) {
    return RESET_REQUESTED;
  }

  const code = randomInt(100000, 1000000).toString();
  // Only the newest code works: requesting a new one cancels the old ones.
  await prisma.$transaction([
    prisma.passwordResetToken.deleteMany({ where: { userId: user.id } }),
    prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        token: hashResetCode(user.id, code),
        expiresAt: new Date(Date.now() + RESET_CODE_TTL_MS),
      },
    }),
  ]);

  // Fan the code out across every 1:1 channel the account can receive on
  // (email, SMS, WhatsApp) plus the in-app feed. Best-effort: any unconfigured
  // channel silently no-ops, so whichever gateway is set up delivers it.
  void notify(
    { userIds: [user.id], channels: ['inapp', 'email', 'sms', 'whatsapp'] },
    {
      title: 'Benbax password reset code',
      body: `Your password reset code is ${code}. It expires in 15 minutes. If you didn't request this, you can ignore this message.`,
    }
  );

  // Dev fallback: when no gateway is configured, surface the code in the
  // server log so the reset flow stays usable locally. Never in production.
  if (env.NODE_ENV !== 'production') {
    console.info(`[auth] Password reset code for ${identifier}: ${code}`);
  }

  return RESET_REQUESTED;
}

export async function resetPassword(identifier: string, code: string, newPassword: string) {
  const invalid = () =>
    badRequest('That code is not valid or has expired. Check the code, or request a new one.');

  const user = await findUserByIdentifier(identifier);
  if (!user) throw invalid();

  const pending = await prisma.passwordResetToken.findFirst({
    where: { userId: user.id, usedAt: null, expiresAt: { gte: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!pending) throw invalid();

  // Spend an attempt before checking, atomically, so parallel guesses cannot
  // all slip in under the limit.
  const attempt = await prisma.passwordResetToken.updateMany({
    where: { id: pending.id, usedAt: null, attempts: { lt: MAX_RESET_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (attempt.count === 0) {
    throw badRequest('Too many incorrect codes. Request a new code to try again.');
  }

  if (!sameHash(pending.token, hashResetCode(user.id, code))) throw invalid();

  // Claim the code so it works exactly once, even if submitted twice at once.
  const claimed = await prisma.passwordResetToken.updateMany({
    where: { id: pending.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (claimed.count === 0) throw invalid();

  const passwordHash = await bcrypt.hash(newPassword, 12);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
    // Whoever knew the old password is signed out everywhere.
    prisma.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);
  await recordAuthEvent(user.id, 'PASSWORD_RESET', { method: 'code' });

  return { message: 'Your password has been changed. Sign in with your new password.' };
}

export async function me(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      role: true,
      staffRole: true,
      avatarUrl: true,
      wallet: true,
      riderProfile: true,
      driverProfile: true,
    },
  });

  // Same treatment as the sign-in payload: the placeholder never leaves here,
  // and the app is told outright that it has to collect a number.
  const phone = normalizePhoneNumber(user.phone);
  return { ...user, phone, needsPhone: phone === null };
}
