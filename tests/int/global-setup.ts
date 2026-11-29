import { execSync } from "node:child_process";

export default function setup() {
  // Every file truncates all tables: refuse anything that is not an explicit test database
  // (Prisma would otherwise fall back to DATABASE_URL from .env, i.e. the dev database).
  const url = process.env.DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("test")) {
    throw new Error("test:int needs DATABASE_URL set to a throwaway database whose name contains 'test'");
  }
  execSync("pnpm exec prisma migrate deploy", { stdio: "inherit" });
}
