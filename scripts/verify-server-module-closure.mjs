/**
 * Verify that every module the packaged server bundle imports can be resolved from the packaged
 * server directory *alone* — that is, with nothing but `resources/server` and its own
 * `node_modules`, exactly as on a shop computer.
 *
 * Why this exists
 * ---------------
 * The Windows package used to be assembled from a hand-kept list of runtime modules. When the API
 * gained dependencies that were not on that list (`multer`, `@e965/xlsx`), the package shipped
 * without them and the local server died at boot with `ERR_MODULE_NOT_FOUND` — but only on a
 * machine with no `node_modules` above the install folder. Inside the repository (and therefore in
 * CI, which ran the package from inside the checkout) Node's resolver happily walked up into the
 * development dependencies, so every check stayed green while real installs failed.
 *
 * This check closes both holes: it reads the *actual* import specifiers out of the built bundle
 * (not a declared list that can drift) and resolves them with Node's own resolver from inside the
 * packaged tree.
 *
 * Usage from a build or verify script:
 *   import { verifyServerModuleClosure } from './verify-server-module-closure.mjs';
 *   verifyServerModuleClosure(serverDir, { knownRoots: [join(root, 'node_modules')] });
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

/** Static `import … from "x"`, side-effect `import "x"`, and dynamic `import("x")` forms. */
const IMPORT_PATTERN =
  /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s*["']([^"']+)["']/g;

/** The npm package a specifier belongs to: `@scope/pkg/sub` → `@scope/pkg`, `pkg/sub` → `pkg`. */
function packageNameOf(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function isBareSpecifier(specifier) {
  return (
    !specifier.startsWith('.') &&
    !specifier.startsWith('node:') &&
    !builtinModules.includes(specifier)
  );
}

/**
 * Every non-relative specifier the bundle files at the top level of `serverDir` import. The bundle
 * is flat (`index.js` + chunks beside it); `node_modules` and `apps/` are never walked, so only
 * code that actually ships is inspected.
 */
export function collectBundleSpecifiers(serverDir) {
  const specifiers = new Set();
  for (const entry of readdirSync(serverDir)) {
    if (!entry.endsWith('.js')) continue;
    const code = readFileSync(join(serverDir, entry), 'utf8');
    for (const match of code.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (specifier && isBareSpecifier(specifier)) specifiers.add(specifier);
    }
  }
  return [...specifiers];
}

/**
 * Resolve each bundle specifier from a throwaway module placed *inside* `serverDir`, so the lookup
 * walks exactly the same `node_modules` chain as the packaged `index.js`. `import.meta.resolve`
 * resolves without loading, which is what lets this run on any host for a win32 package.
 *
 * A specifier is reported when it cannot be resolved from the package yet its package root exists
 * either in the package (`broken subpath/exports`) or in the development tree the package was
 * built from (`declared but never staged` — the failure mode this check was written for). Anything
 * else that fails to resolve is a string in the bundle that merely looks like an import, and is
 * ignored rather than allowed to fail a good build.
 *
 * @param {string} serverDir packaged server directory (contains index.js and node_modules/)
 * @param {{ knownRoots?: string[] }} [options] extra directories that hold development packages
 * @returns {{ checked: number, specifiers: string[] }}
 * @throws {Error} when a real dependency of the bundle is missing from the package
 */
export function verifyServerModuleClosure(serverDir, options = {}) {
  const knownRoots = options.knownRoots ?? [];
  const specifiers = collectBundleSpecifiers(serverDir);
  if (specifiers.length === 0)
    throw new Error(
      `No import specifiers found in the server bundle at ${serverDir}. The bundle is missing or unreadable.`,
    );

  const checker = join(serverDir, `.module-closure-check.mjs`);
  writeFileSync(
    checker,
    [
      `const specifiers = ${JSON.stringify(specifiers)};`,
      "import { existsSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      'const failed = [];',
      'for (const specifier of specifiers) {',
      '  try {',
      '    const resolved = import.meta.resolve(specifier);',
      // import.meta.resolve honours the package `exports` map but never checks the file exists,
      // so a staged package with a missing target still "resolves". Check the target too.
      "    if (resolved.startsWith('file:') && !existsSync(fileURLToPath(resolved)))",
      '      failed.push(specifier);',
      '  } catch { failed.push(specifier); }',
      '}',
      'process.stdout.write(JSON.stringify(failed));',
      '',
    ].join('\n'),
  );
  let failed;
  try {
    failed = JSON.parse(
      execFileSync(process.execPath, [checker], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } finally {
    rmSync(checker, { force: true });
  }

  const stagedModules = join(serverDir, 'node_modules');
  const problems = failed.filter((specifier) => {
    const name = packageNameOf(specifier);
    return (
      existsSync(join(stagedModules, name)) ||
      knownRoots.some((root) => existsSync(join(root, name)))
    );
  });
  if (problems.length)
    throw new Error(
      `The packaged server bundle imports modules that cannot be resolved from ${serverDir}: ` +
        `${problems.join(', ')}. They must be staged into resources/server/node_modules.`,
    );
  return { checked: specifiers.length, specifiers };
}
