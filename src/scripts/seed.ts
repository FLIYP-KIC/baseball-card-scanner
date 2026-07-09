// Applies src/db/seeds/*.sql to the Neon database, in filename order.
// Usage: npm run db:seed
// Seed files are truncate-and-reload, so re-running is safe — the seed file is
// the source of truth; edit it and re-run rather than editing rows in Neon.
import fs from "node:fs";
import path from "node:path";
import { neon } from "@neondatabase/serverless";

const SEEDS_DIR = path.resolve("src/db/seeds");

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

// The Neon HTTP driver executes one statement per query, so split the file
// on statement-ending semicolons. Fine for plain DML — keep semicolons out of
// string literals in seed files.
function splitStatements(sqlText: string): string[] {
  return sqlText
    .split(/;\s*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function main() {
  const sql = neon(requireEnv("NEON_DATABASE_URL"));
  const files = fs
    .readdirSync(SEEDS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  if (files.length === 0) {
    console.error(`No .sql files found in ${SEEDS_DIR}`);
    process.exit(1);
  }

  for (const file of files) {
    const raw = fs.readFileSync(path.join(SEEDS_DIR, file), "utf8");
    const statements = splitStatements(raw);
    console.log(`Seeding ${file} (${statements.length} statements)…`);
    for (const statement of statements) {
      await sql.query(statement);
    }
  }

  const count = await sql`select count(*)::int as n from checklist`;
  console.log(`Seed complete — checklist now has ${(count[0] as { n: number }).n} entries.`);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("Seed failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
  process.exit(1);
});
