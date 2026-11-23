-- Server-side session checks and attempt-limited password reset codes.
--
-- RefreshToken.rotatedAt marks a token retired by rotation (refresh), as
-- opposed to an explicit sign-out or revoke. Only a just-rotated token gets a
-- short grace period, for apps whose refresh response was lost in transit.
-- Additive and nullable: existing rows keep working as before.
ALTER TABLE "RefreshToken" ADD COLUMN "rotatedAt" TIMESTAMP(3);

-- Every refresh now looks its session up by token hash.
CREATE INDEX "RefreshToken_tokenHash_idx" ON "RefreshToken"("tokenHash");

-- Wrong guesses spent on a reset code; the code is refused after five.
ALTER TABLE "PasswordResetToken" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
