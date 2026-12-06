const test = require("node:test");
const assert = require("node:assert/strict");

process.env.MOBILE_TOKEN_SECRET = "test-only-mobile-token-secret-at-least-32-characters";
const { signAccessToken, verifyAccessToken, hashRefreshToken } = require("../utils/mobileToken");

test("mobile access token contains the expected user and access type", () => {
    const token = signAccessToken("507f1f77bcf86cd799439011");
    const payload = verifyAccessToken(token);
    assert.equal(payload.sub, "507f1f77bcf86cd799439011");
    assert.equal(payload.typ, "access");
    assert.ok(payload.exp > payload.iat);
});

test("mobile access token rejects modified signatures", () => {
    const token = signAccessToken("507f1f77bcf86cd799439011");
    const altered = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
    assert.equal(verifyAccessToken(altered), null);
});

test("mobile access token rejects malformed and non-token input", () => {
    assert.equal(verifyAccessToken(""), null);
    assert.equal(verifyAccessToken("not.a.jwt.extra"), null);
    assert.equal(verifyAccessToken(null), null);
});

test("refresh tokens are stored as one-way SHA-256 hashes", () => {
    const token = "a-random-refresh-token";
    const hash = hashRefreshToken(token);
    assert.equal(hash.length, 64);
    assert.notEqual(hash, token);
    assert.equal(hashRefreshToken(token), hash);
});
