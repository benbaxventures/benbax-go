-- Delivery pricing: package sizes, a fragile flag, the rider/platform split
-- fixed at booking, delivery settlement, and admin-editable delivery tariffs.
-- Purely additive: every new column is nullable or has a default, so rows and
-- clients that predate this keep working unchanged.

-- CreateEnum
CREATE TYPE "DeliveryPackageSize" AS ENUM ('SMALL', 'MEDIUM', 'LARGE');

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "fragile" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "packageSize" "DeliveryPackageSize" NOT NULL DEFAULT 'SMALL',
ADD COLUMN     "platformFee" DECIMAL(10,2),
ADD COLUMN     "riderEarning" DECIMAL(10,2),
ADD COLUMN     "settledAt" TIMESTAMP(3);

-- Deliveries completed before settlement existed never moved any money. Mark
-- them settled so the new code does not credit or charge anyone for historic
-- jobs on its own; paying those out, if wanted, is a deliberate ops decision.
UPDATE "Delivery" SET "settledAt" = "updatedAt" WHERE "status" = 'DELIVERED';

-- CreateTable
CREATE TABLE "DeliveryTariff" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "note" TEXT,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryTariff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryTariff_version_key" ON "DeliveryTariff"("version");
