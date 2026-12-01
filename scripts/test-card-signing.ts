/**
 * Server-side card signing (services/cardSigning.ts): deterministic HMAC-SHA256 signatures,
 * tamper detection, unsigned/edited card refusal, and stored-match bypass. Offline.
 */
import assert from 'node:assert/strict';
import {
  canonicalCardPayload,
  checkCardSigningSecretAtStartup,
  computeCardSignature,
  isTrustedCard,
  MIN_CARD_SIGNING_SECRET_LENGTH,
  signCard,
  validateCardSigningSecret,
  verifyCardSignature,
} from '../services/cardSigning';
import { sanitizeProfileData } from '../services/dossierSynthesizer';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

const SECRET = 'test-card-signing-secret-32-bytes';

const sampleCard = () =>
  sanitizeProfileData({
    basicInfo: { name: 'Pedri', age: 23, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
    ratings: { overall: 90, potential: 93 },
    shortBio: 'Tempo controller between the lines.',
    strengths: ['**Half-Turn Escape:** receives under pressure cleanly.'],
    weaknesses: ['**Shot Volume:** rarely pulls the trigger outside the box.'],
    evaluationDate: '2026-11-20',
    createdAt: 1_760_000_000_000,
  });

await test('signCard attaches a verifiable signature and ignores existing signature field', () => {
  const card = sampleCard();
  const signed = signCard(card, SECRET);
  assert.ok(signed.signature && signed.signature.length > 20);
  assert.equal(verifyCardSignature(signed, SECRET), true);
  // Re-signing an already signed card yields the identical signature.
  assert.equal(signCard(signed, SECRET).signature, signed.signature);
});

await test('canonicalCardPayload is invariant to object key order', () => {
  const a = sampleCard();
  const b: any = {
    ratings: { potential: a.ratings.potential, overall: a.ratings.overall },
    basicInfo: { ...a.basicInfo },
    ...a,
  };
  assert.equal(canonicalCardPayload(a), canonicalCardPayload(b));
  assert.equal(computeCardSignature(a, SECRET), computeCardSignature(b, SECRET));
});

await test('any edit to a signed card invalidates its signature', () => {
  const signed = signCard(sampleCard(), SECRET);
  const raisedOverall = { ...signed, ratings: { ...signed.ratings, overall: 99 } };
  const editedBio = { ...signed, shortBio: 'Tampered bio.' };
  const wrongSig = { ...signed, signature: signed.signature!.slice(0, -1) + (signed.signature!.endsWith('A') ? 'B' : 'A') };

  assert.equal(verifyCardSignature(raisedOverall, SECRET), false);
  assert.equal(verifyCardSignature(editedBio, SECRET), false);
  assert.equal(verifyCardSignature(wrongSig, SECRET), false);
  assert.equal(verifyCardSignature(signed, 'different-secret'), false);
});

await test('unsigned cards fail verification unless they match a stored card', () => {
  const unsigned = sampleCard();
  assert.equal(verifyCardSignature(unsigned, SECRET), false);
  assert.equal(isTrustedCard(unsigned, { secret: SECRET }), false);
  assert.equal(isTrustedCard(unsigned, { storedMatch: true, secret: SECRET }), true);

  const signed = signCard(unsigned, SECRET);
  assert.equal(isTrustedCard(signed, { secret: SECRET }), true);
});

await test('missing secret signs nothing and verifies nothing', () => {
  const card = sampleCard();
  assert.equal(computeCardSignature(card, ''), null);
  assert.equal(signCard(card, '').signature, undefined);
  assert.equal(verifyCardSignature({ ...card, signature: 'anything' }, ''), false);
});

await test('startup secret check accepts 32+ chars, warns when missing, logs and disables signing on short secrets without throwing, and never logs secret values', () => {
  assert.equal(MIN_CARD_SIGNING_SECRET_LENGTH, 32);

  assert.deepEqual(validateCardSigningSecret(undefined), { status: 'missing' });
  assert.deepEqual(validateCardSigningSecret('   '), { status: 'missing' });
  assert.deepEqual(validateCardSigningSecret('x'.repeat(31)), { status: 'too_short', length: 31 });
  assert.deepEqual(validateCardSigningSecret(`  ${'x'.repeat(31)}  `), { status: 'too_short', length: 31 });
  assert.deepEqual(validateCardSigningSecret(`  ${'a'.repeat(32)}  `), { status: 'ok', secret: 'a'.repeat(32) });

  // 32-char secret passes and logs length without exposing the secret.
  const okLogs: string[] = [];
  const validSecret = 'k'.repeat(32);
  const resolved = checkCardSigningSecretAtStartup(` ${validSecret} `, {
    log: (m) => okLogs.push(m),
    warn: () => assert.fail('should not warn for valid secret'),
    error: () => assert.fail('should not error for valid secret'),
  });
  assert.equal(resolved, validSecret);
  assert.equal(okLogs.length, 1);
  assert.match(okLogs[0], /length=32/);
  assert.equal(okLogs[0].includes(validSecret), false);

  // Missing secret warns loudly and returns undefined without crashing.
  const missingWarnings: string[] = [];
  const missing = checkCardSigningSecretAtStartup('', {
    log: () => {},
    warn: (m) => missingWarnings.push(m),
    error: () => assert.fail('missing secret should warn, not error'),
  });
  assert.equal(missing, undefined);
  assert.equal(missingWarnings.length, 1);
  assert.match(missingWarnings[0], /CARD_SIGNING_SECRET/);

  // Short secret (including in production) logs an error (never the value) and disables signing without throwing.
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const shortSecret = 'too-short-12';
    const prodErrors: string[] = [];
    const prodResult = checkCardSigningSecretAtStartup(shortSecret, {
      log: () => {},
      warn: () => {},
      error: (m) => prodErrors.push(m),
    });
    assert.equal(prodResult, undefined);
    assert.equal(prodErrors.length, 1);
    assert.match(prodErrors[0], /too short.*minimum is 32/i);
    assert.equal(prodErrors[0].includes(shortSecret), false, 'error message must never leak the secret value');

    // Effective signing secret ("") signs nothing and verifies nothing even if the short env var is set.
    const prevSecret = process.env.CARD_SIGNING_SECRET;
    process.env.CARD_SIGNING_SECRET = shortSecret;
    try {
      const effective = prodResult ?? '';
      const card = sampleCard();
      assert.equal(signCard(card, effective).signature, undefined);
      assert.equal(verifyCardSignature({ ...card, signature: 'anything' }, effective), false);
    } finally {
      if (prevSecret === undefined) delete process.env.CARD_SIGNING_SECRET;
      else process.env.CARD_SIGNING_SECRET = prevSecret;
    }
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
