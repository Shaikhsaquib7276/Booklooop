const crypto = require("crypto");

function getSecret() {
    const secret = process.env.MOBILE_TOKEN_SECRET || process.env.SESSION_SECRET;
    if (!secret || String(secret).length < 32) {
        throw new Error("MOBILE_TOKEN_SECRET (or SESSION_SECRET) must contain at least 32 characters.");
    }
    return secret;
}

function signAccessToken(userId) {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
        sub: String(userId),
        typ: "access",
        iat: now,
        exp: now + 60 * 60
    })).toString("base64url");
    const unsigned = header + "." + payload;
    const signature = crypto.createHmac("sha256", getSecret()).update(unsigned).digest("base64url");
    return unsigned + "." + signature;
}

function verifyAccessToken(token) {
    if (typeof token !== "string" || token.length > 4096) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const unsigned = parts[0] + "." + parts[1];
    const expected = crypto.createHmac("sha256", getSecret()).update(unsigned).digest();
    let actual;
    try {
        actual = Buffer.from(parts[2], "base64url");
    } catch {
        return null;
    }

    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

    try {
        const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        const now = Math.floor(Date.now() / 1000);
        if (header.alg !== "HS256" || payload.typ !== "access") return null;
        if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp <= now) return null;
        return payload;
    } catch {
        return null;
    }
}

function hashRefreshToken(token) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
}

module.exports = { signAccessToken, verifyAccessToken, hashRefreshToken };
