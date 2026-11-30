/**
 * Server-side card signing (services/cardSigning.ts): deterministic HMAC-SHA256 signatures,
 * tamper detection, unsigned/edited card refusal, and stored-match bypass. Offline.
 */
import assert from 'node:assert/strict';
import {
  canonicalCardPayload,
  computeCardSignature,
  isTrustedCard,
  signCard,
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

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
