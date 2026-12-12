#!/usr/bin/env npx tsx
/**
 * Apply PostgreSQL schema from src/lib/db/schema.sql
 * Usage: npm run db:migrate
 */
import { config } from "dotenv";
import { closePool } from "../src/lib/db/client";
import { runMigrations } from "../src/lib/db/migrate";

// Load the local database configuration explicitly.
config({ path: ".env.local" });

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for db:migrate. Check .env.local.");
  }

  try {
    await runMigrations();
    console.log("Database schema applied successfully.");
  } finally {
    await closePool();
  }
}

main().catch((error) => {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
});