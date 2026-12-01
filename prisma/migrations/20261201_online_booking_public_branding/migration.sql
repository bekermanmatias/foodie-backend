ALTER TABLE "OnlineBookingSettings"
  ADD COLUMN "publicLogoPath" TEXT,
  ADD COLUMN "publicDisplayName" TEXT,
  ADD COLUMN "showPublicName" BOOLEAN NOT NULL DEFAULT true;
