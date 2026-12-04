// drizzle-kit configuration. Run from packages/core:
//   pnpm exec drizzle-kit generate --config scripts/drizzle.config.ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
  strict: true,
  verbose: true,
});
