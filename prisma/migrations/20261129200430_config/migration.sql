-- CreateEnum
CREATE TYPE "AppEnvironment" AS ENUM ('sandbox', 'production');

-- CreateEnum
CREATE TYPE "ConfigStatus" AS ENUM ('TEST', 'APPROVED');

-- CreateTable
CREATE TABLE "Config" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "environment" "AppEnvironment" NOT NULL,
    "status" "ConfigStatus" NOT NULL DEFAULT 'TEST',
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Config_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Config_key_environment_key" ON "Config"("key", "environment");
