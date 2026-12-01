ALTER TABLE "OnlineBookingSettings"
  ADD COLUMN "publicLogoSize" TEXT NOT NULL DEFAULT 'medium',
  ADD COLUMN "publicLogoBackground" TEXT NOT NULL DEFAULT 'transparent',
  ADD COLUMN "publicLogoContrast" TEXT NOT NULL DEFAULT 'original';
