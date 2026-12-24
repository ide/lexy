#!/usr/bin/env bun
// usage: bun exact/ci/signing.mjs <credentials.json> <state dir>
//
// Import the app's distribution certificate into a keychain of its own, and print what ios.sh signs with as shell
// assignments: EXACT_IDENTITY (the certificate's SHA-1), EXACT_PROFILE, EXACT_CI_APP_ID and EXACT_CI_KEYCHAIN.
//
// EAS gives a custom build its credentials in `eas.job.secrets.buildCredentials`: for each Xcode target, a provisioning
// profile and a certificate with its password. The app is the target with the shortest bundle ID, which its widget's
// extends. EXACT_CI_BUNDLE_ID names another one.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const [credentialsPath, stateDirectory] = process.argv.slice(2);
if (!credentialsPath || !stateDirectory) {
  console.error('usage: bun exact/ci/signing.mjs <credentials.json> <state dir>');
  process.exit(2);
}
mkdirSync(stateDirectory, { recursive: true });

const targets = Object.entries(JSON.parse(readFileSync(credentialsPath, 'utf8'))).map(([name, credentials]) => decode(name, credentials));
if (!targets.length) {
  throw new Error('the build has no iOS credentials (is the profile internal distribution with remote credentials?)');
}
for (const { name, bundleId, profileName, team, expiry, deviceCount } of targets) {
  console.error(`signing: target ${name}: ${bundleId} (${profileName}, team ${team}, expires ${expiry}, ${deviceCount} devices)`);
}
const app = choose(targets, process.env.EXACT_CI_BUNDLE_ID);

const profilePath = resolve(stateDirectory, 'adhoc.mobileprovision');
writeFileSync(profilePath, app.profile);
const keychain = importCertificate(app.certificate);
const identity = findIdentity(keychain, app);
console.error(`signing: ${app.bundleId} with "${identity.name}" (${identity.sha1}), profile ${app.profileName} (${app.uuid})`);

const quote = value => `'${value.replaceAll("'", `'\\''`)}'`;
console.log([
  `export EXACT_IDENTITY=${quote(identity.sha1)}`,
  `export EXACT_PROFILE=${quote(profilePath)}`,
  `export EXACT_CI_APP_ID=${quote(app.bundleId)}`,
  `export EXACT_CI_KEYCHAIN=${quote(keychain)}`,
].join('\n'));

function decode(name, { provisioningProfileBase64, distributionCertificate }) {
  const profile = Buffer.from(provisioningProfileBase64, 'base64');
  const plist = resolve(stateDirectory, 'profile.plist');
  writeFileSync(plist, run('security', ['cms', '-D'], profile));
  // Extract each value, as plutil makes no JSON from the dates and data in a profile. A `raw` array is its length, and
  // `raw` data is in base64.
  const get = key => {
    const { status, stdout } = spawnSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' });
    return status === 0 ? stdout.trim() : '';
  };
  const team = get('TeamIdentifier.0');
  const appId = get('Entitlements.application-identifier');
  return {
    name,
    profile,
    certificate: distributionCertificate,
    team,
    bundleId: appId.startsWith(`${team}.`) ? appId.slice(team.length + 1) : appId,
    profileName: get('Name'),
    uuid: get('UUID'),
    expiry: get('ExpirationDate'),
    deviceCount: Number(get('ProvisionedDevices')),
    allowedIdentities: Array.from({ length: Number(get('DeveloperCertificates')) }, (_, i) =>
      createHash('sha1').update(Buffer.from(get(`DeveloperCertificates.${i}`), 'base64')).digest('hex').toUpperCase()),
  };
}

function choose(targets, wanted) {
  const app = wanted
    ? targets.find(({ bundleId }) => bundleId === wanted)
    : targets.toSorted((a, b) => a.bundleId.length - b.bundleId.length || a.bundleId.localeCompare(b.bundleId))[0];
  if (!app) {
    throw new Error(`no credentials for ${wanted}; have ${targets.map(({ bundleId }) => bundleId).join(', ')}`);
  }
  if (app.bundleId.includes('*')) {
    throw new Error(`the profile for ${app.name} is a wildcard (${app.bundleId}); name the bundle id with EXACT_CI_BUNDLE_ID`);
  }
  return app;
}

function importCertificate({ dataBase64, password }) {
  const certificate = resolve(stateDirectory, 'distribution.p12');
  writeFileSync(certificate, Buffer.from(dataBase64, 'base64'), { mode: 0o600 });
  const keychain = resolve(stateDirectory, 'exact-ci.keychain-db');
  const keychainPassword = randomBytes(16).toString('hex');
  spawnSync('security', ['delete-keychain', keychain]);
  run('security', ['create-keychain', '-p', keychainPassword, keychain]);
  run('security', ['set-keychain-settings', '-lut', '21600', keychain]);
  run('security', ['unlock-keychain', '-p', keychainPassword, keychain]);
  run('security', ['import', certificate, '-k', keychain, '-f', 'pkcs12', '-P', password ?? '', '-T', '/usr/bin/codesign', '-T', '/usr/bin/security']);
  run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', keychainPassword, keychain]);
  // Add it to the search list, where codesign looks for identities
  const searched = run('security', ['list-keychains', '-d', 'user']).split('\n').map(line => line.trim().replace(/^"|"$/g, '')).filter(Boolean);
  if (!searched.includes(keychain)) {
    run('security', ['list-keychains', '-d', 'user', '-s', keychain, ...searched]);
  }
  return keychain;
}

function findIdentity(keychain, { allowedIdentities, profileName }) {
  const found = run('security', ['find-identity', '-v', '-p', 'codesigning', keychain]);
  const identities = [...found.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"$/gm)].map(([, sha1, name]) => ({ sha1, name }));
  const identity = identities.find(({ sha1 }) => allowedIdentities.includes(sha1));
  if (!identity) {
    throw new Error(`no valid code signing identity in the imported certificate matches the profile ${profileName}:\n${found}`);
  }
  return identity;
}

// Never show the arguments, which can hold a password
function run(command, args, input) {
  const { status, stdout, stderr, error } = spawnSync(command, args, { input, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (status !== 0) {
    throw new Error(`${command} ${args[0]} failed (${status ?? error?.message}): ${(stderr ?? '').trim()}`);
  }
  return stdout;
}
