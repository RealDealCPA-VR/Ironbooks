/**
 * ajv's JSON Schema 2020-12 validator, for the tests that hold the agent tools' input schemas and
 * the operations' described schemas to the standard (lib/agent/jsonSchema.test.ts,
 * lib/agent/operations/schemas.test.ts, test/mcp/operations, entryTools and reportTools tests).
 *
 * ajv is installed because electron-builder depends on it; package.json does not name it yet. So a
 * dependency change could take it away, and those checks must not then go quiet: a test that needs
 * ajv fails, saying why, instead of being skipped. It is loaded when a test asks for it, not at
 * import, so the other tests of the same file still run and report.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** The little of ajv these tests use (no types from the package: package.json does not name it). */
export interface AjvValidator {
  (data: unknown): boolean;
  errors?: unknown;
}
export interface AjvInstance {
  addKeyword(def: { keyword: string; schemaType: string }): unknown;
  compile(schema: unknown): AjvValidator;
  validateSchema(schema: unknown): boolean;
  errors?: unknown;
}
export type AjvClass = new (opts: Record<string, unknown>) => AjvInstance;

/** What a test that needs ajv says when it cannot be loaded. */
export const AJV_MISSING =
  'ajv (ajv/dist/2020) cannot be loaded here, so the JSON Schema checks of the agent tools cannot run. ' +
  'It arrives with electron-builder; install the dev dependencies (npm ci), or add ajv to devDependencies if electron-builder no longer brings it.';

/**
 * A package's default export, loaded now. When it cannot be loaded this throws `missing` (with the
 * loader's first line), so the test that asked fails and says what is wrong.
 */
export function loadRequired<T>(load: () => unknown, missing: string): T {
  let mod: unknown;
  try {
    mod = load();
  } catch (err) {
    throw new Error(`${missing} (${String((err as Error)?.message ?? err).split('\n')[0]})`);
  }
  return ((mod as { default?: unknown })?.default ?? mod) as T;
}

let loaded: AjvClass | undefined;

/** ajv's draft 2020-12 class; throws AJV_MISSING when ajv is not installed. */
export function ajv2020(): AjvClass {
  loaded ??= loadRequired<AjvClass>(() => require('ajv/dist/2020'), AJV_MISSING);
  return loaded;
}
