const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { createApp } = require("../app");
const { ApiError } = require("../utils/errors");
const { parseGs1, expiryDate, validGtin } = require("../verify/gs1");
const { verdictFor } = require("../verify/verdict");
const { RateLimit } = require("../routes/verify");

const GTIN = "07791234567898"; // valid check digit (the demo GTIN 07791234567890 does not have one)

describe("GS1: what the box carries", () => {
    test("raw element string, as a scanner reads it, with and without the symbology prefix", () => {
        const want = { gtin: GTIN, lot: "L2026-10", expiry: "2028-03-31", serial: "ABC123" };
        assert.deepEqual(parseGs1(`]d201${GTIN}17280331` + "10L2026-10\x1d21ABC123"), want);
        assert.deepEqual(parseGs1(`01${GTIN}21ABC123\x1d17280331` + "10L2026-10"), want, "any order");
        assert.deepEqual(parseGs1(`01${GTIN}11260101` + "10L1"), { gtin: GTIN, lot: "L1", expiry: null, serial: null });
    });

    test("human-readable text and GS1 Digital Link", () => {
        assert.deepEqual(parseGs1(`(01)${GTIN}(17)280331(10)L2026-10`), { gtin: GTIN, lot: "L2026-10", expiry: "2028-03-31", serial: null });
        assert.deepEqual(parseGs1(`https://id.gs1.org/01/${GTIN}/10/L%202026?17=280300`), { gtin: GTIN, lot: "L 2026", expiry: "2028-03-31", serial: null });
        assert.deepEqual(parseGs1(`https://example.com/qr/01/${GTIN}/10/LX/21/S9`).serial, "S9");
    });

    test("dates: day 00 is the last day of the month; impossible dates fail", () => {
        assert.equal(expiryDate("280200"), "2028-02-29");
        assert.equal(expiryDate("270215"), "2027-02-15");
        assert.throws(() => expiryDate("271301"));
        assert.throws(() => expiryDate("270230"));
    });

    test("rejects what is not a usable code", () => {
        assert.equal(validGtin(GTIN), true);
        assert.equal(validGtin("07791234567891"), false);
        assert.throws(() => parseGs1(""), /empty/);
        assert.throws(() => parseGs1(`01${GTIN.slice(0, 13)}1`), /check digit/);
        assert.throws(() => parseGs1(`01${GTIN}17280331`), /no lot/);
        assert.throws(() => parseGs1("10L1"), /no GTIN/);
        assert.throws(() => parseGs1(`01${GTIN}99X`), /unknown application identifier/);
        assert.throws(() => parseGs1(`01${GTIN}10${"X".repeat(21)}`), /longer than 20/);
    });
});

// A lot as LotTrace returns it.
const batch = (over = {}) => ({
    id: "B1", gtin: GTIN, product: "Insulina NPH", lot: "L1", expiryDate: "2028-03-31", manufacturer: "LabMSP",
    owner: "FarmaMSP", pendingTo: "", state: "IN_PHARMACY", recallReason: "", quarantineReason: "", quarantineCargo: "",
    releaseReason: "", quantity: 100, dispensed: 0, parentId: "", ...over,
});
const shipment = (over = {}) => ({ cargoId: "C1", from: "LabMSP", to: "DistMSP", batchIds: ["B1"], monitored: true, verdict: "COMPLIANT", excursionSeconds: 0, reason: "", closed: true, ...over });
const today = new Date("2026-11-29T12:00:00Z");
const verdict = (batches, shipments = [shipment()], printedExpiry = null) => verdictFor({ trace: { gtin: GTIN, lot: "L1", batches, shipments }, printedExpiry, today });
const check = (v, id) => v.checks.filter((c) => c.id === id);

describe("verdict for the patient", () => {
    test("a lot that went the whole way, in range, is OK", () => {
        const v = verdict([batch()]);
        assert.deepEqual([v.status, v.code, v.product, v.parts], ["ok", "OK", "Insulina NPH", 1]);
        assert.ok(v.checks.every((c) => c.result === "ok"), JSON.stringify(v.checks));
        assert.match(check(v, "cold_chain")[0].text, /en 1 tramo y se mantuvo en rango/);
    });

    test("the most serious finding is the headline", () => {
        const v = verdict([batch({ state: "RECALLED", recallReason: "desvío de calidad", expiryDate: "2026-01-31" })]);
        assert.deepEqual([v.status, v.code], ["danger", "RECALLED"]);
        assert.match(check(v, "recall")[0].text, /desvío de calidad/);
        assert.equal(check(v, "expiry")[0].result, "danger", "expired too, listed below");
    });

    test("a printed expiry that is not the registered one is a red flag", () => {
        const v = verdict([batch()], undefined, "2029-03-31");
        assert.deepEqual([v.status, v.code], ["danger", "EXPIRY_MISMATCH"]);
        assert.match(check(v, "expiry_match")[0].text, /vence el 31 de marzo de 2029, pero .* el 31 de marzo de 2028/);
        assert.equal(verdict([batch()], undefined, "2028-03-31").status, "ok");
    });

    test("a recall of a part of the lot is a danger for any box of it, and says how many parts", () => {
        const v = verdict([batch({ id: "B1", owner: "DistMSP", state: "IN_DISTRIBUTION" }), batch({ id: "B1-F1", parentId: "B1", state: "RECALLED", recallReason: "golpe" })]);
        assert.equal(v.code, "RECALLED");
        assert.match(check(v, "recall")[0].text, /\(1 de sus 2 partes\): golpe/);
    });

    test("expiry: expired, about to expire", () => {
        assert.equal(verdict([batch({ expiryDate: "2026-11-28" })]).code, "EXPIRED");
        const soon = verdict([batch({ expiryDate: "2026-12-10" })]);
        assert.equal(soon.status, "ok");
        assert.equal(check(soon, "expiry")[0].text, "Vence el 10 de diciembre de 2026, en 11 días.");
    });

    test("cold chain: broken and open, in quarantine, or reviewed and released", () => {
        const broken = shipment({ verdict: "COMPROMISED", reason: "2100 seconds out of range, the policy allows 1800" });
        // Still on its way: nobody reviewed it.
        let v = verdict([batch({ state: "IN_TRANSIT", owner: "LabMSP", pendingTo: "DistMSP" })], [broken]);
        assert.equal(v.code, "COLD_CHAIN_BROKEN");
        // Arrived and quarantined.
        v = verdict([batch({ state: "QUARANTINED", owner: "DistMSP", quarantineCargo: "C1", quarantineReason: broken.reason })], [broken]);
        assert.equal(v.code, "QUARANTINED");
        assert.equal(check(v, "cold_chain").length, 0, "the quarantine check already says it");
        // Released by the regulator.
        v = verdict([batch({ quarantineCargo: "C1", releaseReason: "estabilidad documentada" })], [broken]);
        assert.equal(v.status, "ok");
        assert.equal(
            check(v, "cold_chain")[0].text,
            "La cadena de frío se rompió en el viaje del laboratorio a la droguería: estuvo 35 minutos fuera del rango de temperatura, y se toleran 30 minutos. El regulador revisó el caso y liberó el lote: estabilidad documentada."
        );
        const seal = verdict([batch({ state: "IN_TRANSIT", owner: "DistMSP", pendingTo: "FarmaMSP" })], [shipment({ from: "DistMSP", to: "FarmaMSP", verdict: "COMPROMISED", reason: "seal broken at 1794000000" })]);
        assert.match(check(seal, "cold_chain")[0].text, /en el viaje de la droguería a la farmacia: se abrió el precinto/);
    });

    test("no sensor on any leg is said, not hidden", () => {
        const v = verdict([batch()], [shipment({ monitored: false, verdict: "" })]);
        assert.equal(v.status, "ok");
        assert.equal(check(v, "cold_chain")[0].result, "info");
        assert.deepEqual(v.shipments, [{ from: "LabMSP", to: "DistMSP", monitored: false, verdict: null }]);
    });

    test("a lot that never reached a pharmacy is a warning", () => {
        const v = verdict([batch({ owner: "DistMSP", state: "IN_DISTRIBUTION" })]);
        assert.deepEqual([v.status, v.code], ["warning", "NOT_AT_A_PHARMACY"]);
    });

    test("no patient data and no internal IDs in the answer", () => {
        const v = verdict([batch({ patientRef: "a".repeat(64), dispensed: 3 })]);
        const text = JSON.stringify(v);
        assert.ok(!text.includes("a".repeat(64)));
        assert.ok(!text.includes('"B1"') && !text.includes('"C1"'));
    });
});

describe("GET /api/verify", () => {
    async function withApp(lotTrace, fn, verify) {
        const calls = [];
        const pharma = { lotTrace: async (...args) => (calls.push(args), lotTrace(...args)) };
        const app = createApp({ pharma, iot: {}, env: { API_KEY: "k" }, verify: { now: () => today, ...verify } });
        const server = app.listen(0);
        const get = async (query) => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/api/verify${query}`);
            return { status: res.status, body: await res.json() };
        };
        try {
            await fn(get, calls);
        } finally {
            server.close();
        }
    }
    const trace = async () => ({ gtin: GTIN, lot: "L1", batches: [batch()], shipments: [shipment()] });

    test("public, from a scanned code or typed fields", async () => {
        await withApp(trace, async (get, calls) => {
            const code = encodeURIComponent(`01${GTIN}17280331` + "10L1");
            let r = await get(`?code=${code}`);
            assert.equal(r.status, 200);
            assert.deepEqual([r.body.status, r.body.scanned.expiry], ["ok", "2028-03-31"]);
            r = await get(`?gtin=${GTIN}&lot=L1&expiry=2027-01-31`);
            assert.equal(r.body.code, "EXPIRY_MISMATCH");
            assert.deepEqual(calls, [[GTIN, "L1"], [GTIN, "L1"]]);
        });
    });

    test("validates the input", async () => {
        await withApp(trace, async (get) => {
            assert.equal((await get("?code=xyz")).status, 400);
            assert.match((await get("?code=xyz")).body.error, /Unreadable code/);
            assert.equal((await get(`?gtin=07791234567891&lot=L1`)).status, 400);
            assert.equal((await get(`?gtin=${GTIN}`)).status, 400);
            assert.equal((await get(`?gtin=${GTIN}&lot=L1&expiry=31/01/2027`)).status, 400);
        });
    });

    test("a lot the network does not have is an answer, not an error", async () => {
        const missing = async () => {
            throw new ApiError(404, "there is no batch with GTIN x and lot y");
        };
        await withApp(missing, async (get) => {
            const r = await get(`?gtin=${GTIN}&lot=NOPE`);
            assert.equal(r.status, 200);
            assert.deepEqual([r.body.status, r.body.code], ["unknown", "NOT_FOUND"]);
        });
        const down = async () => {
            throw new ApiError(503, "the network is unreachable");
        };
        await withApp(down, async (get) => assert.equal((await get(`?gtin=${GTIN}&lot=L1`)).status, 503));
    });

    test("is rate limited per IP", async () => {
        await withApp(trace, async (get) => {
            assert.equal((await get(`?gtin=${GTIN}&lot=L1`)).status, 200);
            assert.equal((await get(`?gtin=${GTIN}&lot=L1`)).status, 200);
            assert.equal((await get(`?gtin=${GTIN}&lot=L1`)).status, 429);
        }, { limit: new RateLimit({ max: 2 }) });
        let t = 0;
        const limit = new RateLimit({ max: 1, windowMs: 1000, now: () => t });
        assert.equal(limit.allow("ip"), true);
        assert.equal(limit.allow("ip"), false);
        t = 1000;
        assert.equal(limit.allow("ip"), true, "a new window");
    });
});
