const express = require("express");
const { ApiError, sendError } = require("../utils/errors");
const { parseGs1, expiryDate, validGtin } = require("../verify/gs1");
const { verdictFor, notFound } = require("../verify/verdict");

// A fixed window per IP: the route is public and every request is a ledger query.
class RateLimit {
    constructor({ max = 30, windowMs = 60 * 1000, now = () => Date.now() } = {}) {
        Object.assign(this, { max, windowMs, now, hits: new Map() });
    }
    allow(key) {
        const t = this.now();
        const entry = this.hits.get(key);
        if (!entry || t - entry.start >= this.windowMs) {
            if (this.hits.size > 10000) this.hits.clear();
            this.hits.set(key, { start: t, count: 1 });
            return true;
        }
        entry.count += 1;
        return entry.count <= this.max;
    }
}

// /api/verify: what a patient sees after scanning a box. Public, no API key.
//   ?code=<what the scanner read: GS1 element string, (01)... text or Digital Link URL>
//   ?gtin=&lot=&expiry=YYYY-MM-DD   (typed by hand; expiry optional)
function verifyRoutes(pharma, { limit = new RateLimit(), now = () => new Date() } = {}) {
    const router = express.Router();
    router.get("/", async (req, res) => {
        try {
            if (!limit.allow(req.ip)) throw new ApiError(429, "Too many verifications, try again in a minute");
            let box;
            if (req.query.code !== undefined) {
                try {
                    box = parseGs1(String(req.query.code));
                } catch (err) {
                    throw new ApiError(400, `Unreadable code: ${err.message}`);
                }
            } else {
                const gtin = String(req.query.gtin || "").trim();
                const lot = String(req.query.lot || "").trim();
                if (!validGtin(gtin)) throw new ApiError(400, "gtin has to be a valid GTIN (8, 12, 13 or 14 digits with its check digit)");
                if (!lot) throw new ApiError(400, "lot is required");
                const expiry = req.query.expiry ? String(req.query.expiry) : null;
                if (expiry && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) throw new ApiError(400, "expiry has to be YYYY-MM-DD");
                box = { gtin, lot, expiry, serial: null };
            }
            let trace = null;
            try {
                trace = await pharma.lotTrace(box.gtin, box.lot);
            } catch (err) {
                if (!(err instanceof ApiError && err.status === 404)) throw err;
            }
            const verdict = trace ? verdictFor({ trace, printedExpiry: box.expiry, today: now() }) : notFound(box);
            res.json({ ...verdict, scanned: box });
        } catch (err) {
            sendError(res, err, "Error verifying the medicine");
        }
    });
    return router;
}

module.exports = { verifyRoutes, RateLimit, expiryDate };
