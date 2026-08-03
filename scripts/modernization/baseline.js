#!/usr/bin/env node
/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/* eslint-disable @backstage/no-undeclared-imports */

/**
 * Generates the modernization baseline inventory.
 *
 *   node scripts/modernization/baseline.js            # write the inventory
 *   node scripts/modernization/baseline.js --check    # fail if it is stale
 *
 * Uses only Node built-ins so it runs before `yarn install` and needs no network
 * access. All scanning logic lives in `scanners.js` and `report.js`; this file is
 * only responsible for walking the tree and writing files.
 */

const fs = require('node:fs');
const { relative, resolve: resolvePath, sep, basename } = require('node:path');

const scanners = require('./scanners');
const { buildReport, renderJson, renderMarkdown } = require('./report');

const PROJECT_ROOT = resolvePath(__dirname, '..', '..');
const OUTPUT_DIR = resolvePath(PROJECT_ROOT, 'docs', 'modernization');
const MARKDOWN_OUTPUT = resolvePath(OUTPUT_DIR, 'baseline-inventory.md');
const JSON_OUTPUT = resolvePath(OUTPUT_DIR, 'baseline-inventory.json');

/** Directories that never contribute to the baseline. */
const SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.yarn',
  'node_modules',
  'dist',
  'dist-types',
  'dist-storybook',
  'build',
  'coverage',
  '__fixtures__',
]);

/** Report paths with forward slashes so output matches across platforms. */
function toPosix(absolutePath) {
  return relative(PROJECT_ROOT, absolutePath).split(sep).join('/');
}

/** Depth-first walk yielding every file path, skipping generated directories. */
function* walk(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  // Sort so traversal order — and therefore output order — is deterministic.
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = resolvePath(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        yield* walk(full);
      }
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

function readText(absolutePath) {
  return fs.readFileSync(absolutePath, 'utf8');
}

/** Compare content independently of the checkout's line-ending style. */
function normaliseEndings(text) {
  return typeof text === 'string' ? text.replace(/\r\n/g, '\n') : text;
}

function isWorkflowFile(posixPath) {
  return (
    posixPath.startsWith('.github/workflows/') && /\.ya?ml$/.test(posixPath)
  );
}

function looksLikeKubernetesManifest(content) {
  return (
    scanners.topLevelScalar(content, 'apiVersion') !== undefined &&
    scanners.topLevelScalar(content, 'kind') !== undefined
  );
}

/**
 * Classify and scan every file in the repository.
 *
 * Order matters: the Kubernetes check is last because Chart.yaml and workflow
 * files also carry `apiVersion`/`kind` keys and must not be double-counted.
 */
function collect() {
  const packages = [];
  // Counted, not listed: catalog entities are context for the monorepo shape,
  // not a modernization surface with its own version lifecycle.
  let backstageEntityFiles = 0;
  const infrastructure = {
    dockerfiles: [],
    composeFiles: [],
    helmCharts: [],
    kubernetesManifests: [],
    terraform: [],
    pulumi: [],
    workflows: [],
  };

  for (const absolute of walk(PROJECT_ROOT)) {
    const path = toPosix(absolute);
    const name = basename(path);

    try {
      if (name === 'package.json') {
        packages.push(
          scanners.scanPackageManifest({
            path,
            manifest: JSON.parse(readText(absolute)),
          }),
        );
      } else if (/^Dockerfile/.test(name) || /\.Dockerfile$/.test(name)) {
        infrastructure.dockerfiles.push(
          scanners.scanDockerfile({ path, content: readText(absolute) }),
        );
      } else if (/^docker-compose.*\.ya?ml$/.test(name)) {
        infrastructure.composeFiles.push(
          scanners.scanComposeFile({ path, content: readText(absolute) }),
        );
      } else if (name === 'Chart.yaml') {
        infrastructure.helmCharts.push(
          scanners.scanHelmChart({ path, content: readText(absolute) }),
        );
      } else if (isWorkflowFile(path)) {
        infrastructure.workflows.push(
          scanners.scanWorkflow({ path, content: readText(absolute) }),
        );
      } else if (/\.tf$/.test(name)) {
        infrastructure.terraform.push(
          scanners.scanTerraform({ path, content: readText(absolute) }),
        );
      } else if (/^Pulumi(\..+)?\.ya?ml$/.test(name)) {
        infrastructure.pulumi.push(
          scanners.scanPulumiProject({ path, content: readText(absolute) }),
        );
      } else if (/\.ya?ml$/.test(name)) {
        const content = readText(absolute);
        if (looksLikeKubernetesManifest(content)) {
          const scanned = scanners.scanKubernetesManifest({ path, content });
          // Catalog-only files carry the same envelope; keep them out of the
          // Kubernetes surface so upgrade sequencing reflects real manifests.
          if (scanned.resources.length > 0) {
            infrastructure.kubernetesManifests.push(scanned);
          } else {
            backstageEntityFiles += 1;
          }
        }
      }
    } catch (error) {
      // A malformed file must not abort the inventory; record and continue so
      // the report still describes everything else in the repository.
      process.stderr.write(`skipped ${path}: ${error.message}\n`);
    }
  }

  return { packages, infrastructure, backstageEntityFiles };
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const { packages, infrastructure, backstageEntityFiles } = collect();
  const report = buildReport({
    rootManifest: JSON.parse(readText(resolvePath(PROJECT_ROOT, 'package.json'))),
    packages,
    infrastructure,
    backstageEntityFiles,
  });

  const markdown = renderMarkdown(report);
  const json = renderJson(report);

  if (checkOnly) {
    const stale = [];
    for (const [file, expected] of [
      [MARKDOWN_OUTPUT, markdown],
      [JSON_OUTPUT, json],
    ]) {
      const actual = fs.existsSync(file) ? readText(file) : undefined;
      // The repository is checked out with core.autocrlf=true, so a Windows
      // working copy holds CRLF while we always render LF. Compare on
      // normalised endings, otherwise every Windows contributor sees a false
      // "stale" failure straight after cloning.
      if (normaliseEndings(actual) !== normaliseEndings(expected)) {
        stale.push(toPosix(file));
      }
    }
    if (stale.length > 0) {
      process.stderr.write(
        `Modernization baseline is stale: ${stale.join(', ')}\n` +
          'Run `yarn modernization:baseline` and commit the result.\n',
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write('Modernization baseline is up to date.\n');
    return;
  }

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(MARKDOWN_OUTPUT, markdown);
  fs.writeFileSync(JSON_OUTPUT, json);
  process.stdout.write(
    `Wrote ${toPosix(MARKDOWN_OUTPUT)} and ${toPosix(JSON_OUTPUT)}\n` +
      `  packages: ${report.totals.packages}\n` +
      `  signals: ${report.signals.length}\n` +
      `  unresolved versions: ${report.unknownVersions.length}\n`,
  );
}

if (require.main === module) {
  main();
}

module.exports = { collect, main, PROJECT_ROOT };
