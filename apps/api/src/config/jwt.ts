import type { Algorithm } from 'jsonwebtoken';

/**
 * Every token this API signs is HMAC-SHA256, and every verify call pins that,
 * so a token cannot talk the verifier into another algorithm.
 */
export const JWT_ALGORITHMS: Algorithm[] = ['HS256'];
