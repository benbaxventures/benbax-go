import { z } from 'zod';

/**
 * The parts of another person's account that may be shown to the people they
 * work with: a customer sees their rider, a rider sees their customer, staff
 * see both. Email, status, staff role and sign-in history stay private.
 */
export const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  phone: true,
  avatarUrl: true,
} as const;

/**
 * A URL another person will open: KYC documents, delivery proof, voice notes.
 *
 * `z.string().url()` alone accepts `javascript:` and `data:` URLs, which the
 * admin dashboard renders as links. Only https is accepted.
 */
export const httpsUrl = z
  .string()
  .max(2000)
  .url()
  .refine((value) => /^https:\/\//i.test(value), { message: 'Use an https:// link' });

/**
 * A file the uploader put in Benbax's Cloudinary account through
 * /media/cloudinary-signature. The apps send Cloudinary's `secure_url`, so
 * nothing they do today is refused; anything hosted elsewhere is.
 */
export const cloudinaryFileUrl = httpsUrl.refine(
  (value) => {
    try {
      return new URL(value).hostname === 'res.cloudinary.com';
    } catch {
      return false;
    }
  },
  { message: 'Upload the document through the app, then submit it' }
);
