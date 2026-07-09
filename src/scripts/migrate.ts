// Applies src/db/migrations/*.sql to the Neon database, in filename order.
// Usage: npm run db:migrate
// Migrations are plain forward-only SQL. Applied files are recorded in
// schema_migrations and skipped on later runs, so re-running is safe.
import fs from "node:fs";
import path from "node:path";
import { neon } from "@neondatabase/serverless";

const MIGRATIONS_DIR = path.resolve("src/db/migrations");

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

// The Neon HTTP driver executes one statement per query, so split the file
// on statement-ending semicolons. Fine for plain DDL like ours.
function splitStatements(sqlText: string): string[] {
  return sqlText
    .split(/;\s*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function main() {
  const sql = neon(requireEnv("NEON_DATABASE_URL"));
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  if (files.length === 0) {
    console.error(`No .sql files found in ${MIGRATIONS_DIR}`);
    process.exit(1);
  }

  await sql.query(
    "create table if not exists schema_migrations (filename text primary key, applied_at timestamp default now())",
  );
  const appliedRows = (await sql.query("select filename from schema_migrations")) as {
    filename: string;
  }[];
  const applied = new Set(appliedRows.map((row) => row.filename));

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`Skipping ${file} (already applied).`);
      continue;
    }
    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const statements = splitStatements(raw);
    console.log(`Applying ${file} (${statements.length} statements)…`);
    for (const statement of statements) {
      await sql.query(statement);
    }
    await sql.query("insert into schema_migrations (filename) values ($1)", [file]);
  }
  console.log("Migration complete.");
}

main().catch((err) => {
  // Neon's connection errors can echo the full connection string — redact the password.
  const message = err instanceof Error ? err.message : String(err);
  console.error("Migration failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
  process.exit(1);
});
