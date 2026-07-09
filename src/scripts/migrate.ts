// Applies src/db/migrations/*.sql to the Neon database, in filename order.
// Usage: npm run db:migrate
// Migrations are plain forward-only SQL. Applied files are recorded in
// schema_migrations and skipped on later runs, so re-running is safe. A
// database that already has the 0001 baseline schema but no tracking rows
// (set up before this table existed) gets 0001 auto-baselined rather than
// re-run. Prefer `if not exists`/`if exists` forms in DDL where available;
// for the ones that don't have one (e.g. ADD CONSTRAINT), a statement that
// fails because its target already exists is treated as a no-op instead of
// an error — see isAlreadyExistsError below — so a mid-file interruption
// stays safely retriable either way.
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

// SQLSTATE codes meaning "the object this statement tries to create already
// exists" — stable and locale-independent, unlike matching error message
// text. Treating these as a no-op (not a failure) makes non-idempotent DDL
// that has no clean IF NOT EXISTS form (e.g. ADD CONSTRAINT) safely
// retriable too, the same way IF NOT EXISTS already covers ADD COLUMN.
const ALREADY_EXISTS_CODES = new Set([
  "42710", // duplicate_object (e.g. a constraint)
  "42P07", // duplicate_table
  "42701", // duplicate_column
]);

function isAlreadyExistsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && ALREADY_EXISTS_CODES.has(code);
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

  // A database with the baseline schema already present but no migration
  // history predates schema_migrations (it was set up before this tracking
  // table existed) — baseline 0001 instead of re-running it, which would
  // crash on "relation already exists" and block every later migration too.
  if (applied.size === 0 && files.includes("0001_initial_schema.sql")) {
    const existsRows = (await sql.query(
      "select to_regclass('public.cards') is not null as exists",
    )) as { exists: boolean }[];
    if (existsRows[0]?.exists) {
      console.log(
        "Existing schema detected with no migration history — baselining 0001_initial_schema.sql as already applied.",
      );
      await sql.query(
        "insert into schema_migrations (filename) values ($1) on conflict do nothing",
        ["0001_initial_schema.sql"],
      );
      applied.add("0001_initial_schema.sql");
    }
  }

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`Skipping ${file} (already applied).`);
      continue;
    }
    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const statements = splitStatements(raw);
    console.log(`Applying ${file} (${statements.length} statements)…`);
    for (const statement of statements) {
      try {
        await sql.query(statement);
      } catch (err) {
        if (isAlreadyExistsError(err)) {
          console.log(`  (already exists, skipping) ${statement.split("\n")[0].slice(0, 60)}`);
          continue;
        }
        throw err;
      }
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
