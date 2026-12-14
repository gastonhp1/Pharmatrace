// Reads what a medicine box carries in its GS1 DataMatrix (or a GS1 Digital Link QR): the GTIN,
// the lot and the expiry date. Three ways the same data reaches us:
//
//   raw element string   what a scanner returns: "]d2" + 0107791234567890 17280331 10L2026-10,
//                        variable-length fields ended by the GS character (\x1d)
//   human readable       what is printed under the code: (01)07791234567890(17)280331(10)L2026-10
//   Digital Link         a URL: https://id.gs1.org/01/07791234567890/10/L2026-10?17=280331
//
// Returns { gtin, lot, expiry (YYYY-MM-DD or null), serial (or null) } or throws Error.

const GS = "\x1d";
// Application identifiers we read, with their fixed length (null = variable, up to max).
const AIS = {
    "01": { name: "gtin", length: 14 },
    "17": { name: "expiry", length: 6 },
    "10": { name: "lot", max: 20 },
    "21": { name: "serial", max: 20 },
    // Read and ignored, so they do not break the parse: production and best-before dates.
    "11": { name: null, length: 6 },
    "15": { name: null, length: 6 },
};

// YYMMDD -> YYYY-MM-DD. DD 00 means the last day of the month (GS1 General Specifications 3.4).
function expiryDate(yymmdd) {
    if (!/^\d{6}$/.test(yymmdd)) throw new Error(`invalid date ${yymmdd}`);
    const year = 2000 + Number(yymmdd.slice(0, 2));
    const month = Number(yymmdd.slice(2, 4));
    let day = Number(yymmdd.slice(4, 6));
    if (month < 1 || month > 12) throw new Error(`invalid date ${yymmdd}`);
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day === 0) day = last;
    if (day > last) throw new Error(`invalid date ${yymmdd}`);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// GS1 mod-10 check digit of a GTIN.
function validGtin(gtin) {
    if (!/^\d{8}$|^\d{12,14}$/.test(gtin)) return false;
    const digits = gtin.split("").map(Number);
    const check = digits.pop();
    const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === check;
}

function finish(fields) {
    if (!fields.gtin) throw new Error("the code has no GTIN (AI 01)");
    if (!validGtin(fields.gtin)) throw new Error(`the GTIN ${fields.gtin} has a wrong check digit`);
    if (!fields.lot) throw new Error("the code has no lot (AI 10)");
    return {
        gtin: fields.gtin,
        lot: fields.lot,
        expiry: fields.expiry ? expiryDate(fields.expiry) : null,
        serial: fields.serial || null,
    };
}

function parseDigitalLink(text) {
    const url = new URL(text);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const fields = {};
    for (let i = parts.length - 2; i >= 0; i--) {
        // The primary key path starts at the last /01/; anything before it is the resolver's own path.
        if (parts[i] === "01") {
            for (let j = i; j + 1 < parts.length; j += 2) {
                const ai = AIS[parts[j]];
                if (ai && ai.name) fields[ai.name] = parts[j + 1];
            }
            break;
        }
    }
    const exp = url.searchParams.get("17");
    if (exp) fields.expiry = exp;
    return finish(fields);
}

function parseHumanReadable(text) {
    const fields = {};
    const re = /\((\d{2,4})\)([^(]*)/g;
    let m;
    while ((m = re.exec(text))) {
        const ai = AIS[m[1]];
        if (ai && ai.name) fields[ai.name] = m[2].trim();
    }
    return finish(fields);
}

function parseElementString(text) {
    let s = text.replace(/^\]d2|^\]Q3|^\]C1/, "").replace(/^\x1d+/, "");
    const fields = {};
    while (s.length) {
        const code = s.slice(0, 2);
        const ai = AIS[code];
        if (!ai) throw new Error(`unknown application identifier ${code}`);
        s = s.slice(2);
        let value;
        if (ai.length) {
            value = s.slice(0, ai.length);
            if (value.length !== ai.length) throw new Error(`AI ${code} is cut short`);
            s = s.slice(ai.length);
            if (s.startsWith(GS)) s = s.slice(1);
        } else {
            const end = s.indexOf(GS);
            value = end === -1 ? s : s.slice(0, end);
            s = end === -1 ? "" : s.slice(end + 1);
            if (value.length > ai.max) throw new Error(`AI ${code} is longer than ${ai.max}`);
        }
        if (ai.name) fields[ai.name] = value;
    }
    return finish(fields);
}

function parseGs1(input) {
    const text = String(input || "").trim();
    if (!text) throw new Error("empty code");
    if (/^https?:\/\//i.test(text)) return parseDigitalLink(text);
    if (text.startsWith("(")) return parseHumanReadable(text);
    return parseElementString(text);
}

module.exports = { parseGs1, expiryDate, validGtin };
