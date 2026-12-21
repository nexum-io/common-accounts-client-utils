#!/usr/bin/env node
/**
 * Fail when the consumer response-schema fixture diverges from the producer fixture.
 *
 * Resolution order:
 * 1. ACCOUNTS_PRODUCER_FIXTURE — explicit file path
 * 2. Local producer checkout (walk up for core/accounts/core-accounts-storage-ms)
 *    and `git show origin/develop:tests/contract/fixtures/accounts-client-response-schemas.json`
 * 3. GitHub fetch of that path on `develop` (GITHUB_TOKEN / REPO_ACCESS_TOKEN)
 *
 * GitHub Actions fail closed if the producer fixture cannot be loaded.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CONSUMER_FIXTURE = path.join(
  ROOT,
  'tests/unit/fixtures/accounts-client-response-schemas.json',
);
const PRODUCER_REL =
  'tests/contract/fixtures/accounts-client-response-schemas.json';
const PRODUCER_REPO = 'nexum-io/core-accounts-storage-ms';
const PRODUCER_REF = process.env.ACCOUNTS_PRODUCER_REF || 'develop';

function operationsOf(fixture) {
  return (fixture.operations || []).map((op) => `${op.method} ${op.path}`);
}

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function findProducerCheckout() {
  let dir = ROOT;
  for (let i = 0; i < 10; i += 1) {
    const candidate = path.join(
      dir,
      'core/accounts/core-accounts-storage-ms',
    );
    if (fs.existsSync(path.join(candidate, PRODUCER_REL))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function loadFromCheckout(checkout) {
  try {
    const raw = execFileSync(
      'git',
      ['-C', checkout, 'show', `origin/${PRODUCER_REF}:${PRODUCER_REL}`],
      { encoding: 'utf8' },
    );
    return JSON.parse(raw);
  } catch {
    return loadJson(path.join(checkout, PRODUCER_REL));
  }
}

async function fetchProducerFixture() {
  const token = process.env.REPO_ACCESS_TOKEN || process.env.GITHUB_TOKEN || '';
  const url = `https://api.github.com/repos/${PRODUCER_REPO}/contents/${PRODUCER_REL}?ref=${encodeURIComponent(PRODUCER_REF)}`;
  const headers = {
    Accept: 'application/vnd.github.raw',
    'User-Agent': 'common-accounts-client-utils-fixture-check',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(
      `producer fixture fetch failed: HTTP ${response.status} for ${PRODUCER_REPO}@${PRODUCER_REF}`,
    );
  }
  return response.json();
}

async function loadProducerFixture() {
  if (process.env.ACCOUNTS_PRODUCER_FIXTURE) {
    return loadJson(process.env.ACCOUNTS_PRODUCER_FIXTURE);
  }
  const checkout = findProducerCheckout();
  if (checkout) {
    return loadFromCheckout(checkout);
  }
  return fetchProducerFixture();
}

async function main() {
  const consumer = loadJson(CONSUMER_FIXTURE);
  let producer;
  try {
    producer = await loadProducerFixture();
  } catch (error) {
    const inCi = process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true';
    if (inCi) {
      console.error(`producer fixture unavailable in CI: ${error.message}`);
      process.exit(1);
    }
    console.error(`producer fixture unavailable: ${error.message}`);
    process.exit(1);
  }

  const problems = [];
  if (consumer.openapiVersion !== producer.openapiVersion) {
    problems.push(
      `openapiVersion consumer=${consumer.openapiVersion} producer=${producer.openapiVersion}`,
    );
  }
  const consumerOps = operationsOf(consumer);
  const producerOps = operationsOf(producer);
  if (JSON.stringify(consumerOps) !== JSON.stringify(producerOps)) {
    problems.push(
      `operations diverge\n  consumer: ${consumerOps.join(', ')}\n  producer: ${producerOps.join(', ')}`,
    );
  }
  if (problems.length > 0) {
    console.error('accounts fixture drift vs core-accounts-storage-ms:');
    for (const problem of problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  console.log(
    `producer fixture check: ok (${producer.openapiVersion}, ${producerOps.length} operations)`,
  );
}

main();
