// The answer a patient gets after scanning a box: one status and the checks behind it, in plain
// Spanish (the patient-facing text lives here so the web and the mobile app say the same thing).
//
// Input: the chaincode's LotTrace (every batch of the lot and every shipment), the expiry printed
// on the box and today's date. Units have no serial numbers, so the answer is about the lot: if a
// part of the lot was recalled, the box in hand may come from that part.
//
//   status   ok | warning | danger | unknown
//   code     the most serious finding: OK, NOT_FOUND, EXPIRY_MISMATCH, RECALLED, EXPIRED,
//            QUARANTINED, COLD_CHAIN_BROKEN, NOT_AT_A_PHARMACY
//   checks   [{ id, result: ok|info|warning|danger, text }] every check, in order

const DAY = 24 * 3600 * 1000;

const ORGS = { LabMSP: "el laboratorio", DistMSP: "la droguería", FarmaMSP: "la farmacia", RegMSP: "el regulador" };
const org = (msp) => ORGS[msp] || msp;
// "de" + org, with the contraction: del laboratorio, de la droguería.
const fromOrg = (msp) => `de ${org(msp)}`.replace(/^de el /, "del ");

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// 2027-12-31 -> 31 de diciembre de 2027
const longDate = (iso) => {
    const [y, m, d] = iso.split("-").map(Number);
    return `${d} de ${MONTHS[m - 1]} de ${y}`;
};
const minutes = (s) => {
    const m = Math.round(Number(s) / 60);
    return m === 1 ? "1 minuto" : `${m} minutos`;
};
// The chaincode's reasons (contract/coldchain.go) in plain Spanish.
function coldChainReason(reason) {
    let m = /^(\d+) seconds out of range, the policy allows (\d+)$/.exec(reason || "");
    if (m) return `estuvo ${minutes(m[1])} fuera del rango de temperatura, y se toleran ${minutes(m[2])}`;
    m = /^seal broken at (\d+)$/.exec(reason || "");
    if (m) return "se abrió el precinto de la valija sin autorización";
    return reason || "la temperatura salió de rango";
}

// Most serious first.
const SEVERITY = { danger: 3, warning: 2, info: 1, ok: 0 };

const HEADLINE = {
    OK: "El registro de este lote está en regla",
    NOT_FOUND: "No encontramos este lote",
    EXPIRY_MISMATCH: "El vencimiento de la caja no coincide con el registro",
    RECALLED: "Este lote fue retirado del mercado",
    EXPIRED: "Este medicamento está vencido",
    QUARANTINED: "Este lote está en revisión por la cadena de frío",
    COLD_CHAIN_BROKEN: "Este lote viajó con la cadena de frío rota",
    NOT_AT_A_PHARMACY: "Este lote todavía no llegó a ninguna farmacia",
};

const ADVICE = {
    ok: "Igual, ante cualquier duda sobre tu medicamento, consultá a tu farmacéutico o a tu médico.",
    warning: "Consultá en la farmacia donde lo compraste antes de usarlo.",
    danger: "No lo uses sin consultar antes con tu farmacéutico o tu médico.",
    unknown:
        "Puede ser un lote registrado antes de este sistema, un error al leer el código o un producto que no pasó por esta red. Consultá en la farmacia.",
};

function notFound({ gtin, lot }) {
    return {
        status: "unknown",
        code: "NOT_FOUND",
        headline: HEADLINE.NOT_FOUND,
        advice: ADVICE.unknown,
        gtin,
        lot,
        checks: [{ id: "registered", result: "warning", text: `No hay ningún lote ${lot} del producto ${gtin} en la red.` }],
    };
}

function verdictFor({ trace, printedExpiry = null, today = new Date() }) {
    const batches = trace.batches;
    const first = batches.find((b) => !b.parentId) || batches[0];
    const checks = [];
    const add = (id, result, text, code) => checks.push({ id, result, text, code });
    const n = batches.length;
    const partsOf = (list) => (n === 1 ? "" : list.length === n ? " (todas sus partes)" : ` (${list.length} de sus ${n} partes)`);

    add("registered", "ok", `Lo registró ${org(first.manufacturer)} el producto «${first.product}», lote ${first.lot}.`);

    // The box against the ledger.
    if (printedExpiry && printedExpiry !== first.expiryDate) {
        add("expiry_match", "danger", `La caja dice que vence el ${longDate(printedExpiry)}, pero el lote está registrado con vencimiento el ${longDate(first.expiryDate)}. Puede ser una caja adulterada.`, "EXPIRY_MISMATCH");
    }

    const recalled = batches.filter((b) => b.state === "RECALLED");
    if (recalled.length) {
        const reasons = [...new Set(recalled.map((b) => b.recallReason).filter(Boolean))];
        add("recall", "danger", `El regulador retiró este lote del mercado${partsOf(recalled)}${reasons.length ? `: ${reasons.join("; ")}` : ""}.`, "RECALLED");
    } else {
        add("recall", "ok", "No tiene retiros del mercado.");
    }

    const daysLeft = Math.floor((Date.parse(`${first.expiryDate}T23:59:59Z`) - today.getTime()) / DAY);
    const expiry = longDate(first.expiryDate);
    if (daysLeft < 0) add("expiry", "danger", `Venció el ${expiry}.`, "EXPIRED");
    else if (daysLeft <= 30) add("expiry", "info", `Vence el ${expiry}, en ${daysLeft === 0 ? "menos de un día" : `${daysLeft} días`}.`);
    else add("expiry", "ok", `Vence el ${expiry}.`);

    const quarantined = batches.filter((b) => b.state === "QUARANTINED");
    if (quarantined.length) {
        add("quarantine", "danger", `Está en cuarentena${partsOf(quarantined)}: viajó con la cadena de frío rota y el regulador todavía no decidió si sigue siendo apto.`, "QUARANTINED");
    }

    // Cold chain: every monitored shipment. A broken one is cleared only if the regulator reviewed
    // and released every batch that travelled in it (or recalled them, which the recall check covers).
    const monitored = trace.shipments.filter((s) => s.monitored);
    const broken = monitored.filter((s) => s.verdict === "COMPROMISED");
    const byId = new Map(batches.map((b) => [b.id, b]));
    for (const s of broken) {
        const leg = `en el viaje ${fromOrg(s.from)} a ${org(s.to)}`.replace(/ a el /, " al ");
        const inLeg = s.batchIds.map((id) => byId.get(id)).filter(Boolean);
        const released = inLeg.filter((b) => b.releaseReason && b.quarantineCargo === s.cargoId);
        const handled = inLeg.filter((b) => b.state === "RECALLED" || b.state === "QUARANTINED");
        if (inLeg.length && released.length + handled.length === inLeg.length && released.length) {
            add("cold_chain", "info", `La cadena de frío se rompió ${leg}: ${coldChainReason(s.reason)}. El regulador revisó el caso y liberó el lote: ${released[0].releaseReason}.`);
        } else if (!handled.length || handled.length < inLeg.length) {
            add("cold_chain", "danger", `La cadena de frío se rompió ${leg}: ${coldChainReason(s.reason)}.`, "COLD_CHAIN_BROKEN");
        }
    }
    if (!broken.length) {
        if (monitored.length) {
            const open = monitored.filter((s) => !s.closed).length;
            add("cold_chain", "ok", `Viajó con un sensor de temperatura en ${monitored.length === 1 ? "1 tramo" : `${monitored.length} tramos`} y se mantuvo en rango${open ? " (un tramo todavía se está monitoreando)" : ""}.`);
        } else {
            add("cold_chain", "info", "No hay registro de temperatura de sus viajes: este lote no viajó con un sensor de la red.");
        }
    }

    // A box in a patient's hands should come from a pharmacy.
    const reachedPharmacy = batches.some((b) => b.state === "IN_PHARMACY" || b.state === "DISPENSED" || b.dispensed > 0 || b.owner === "FarmaMSP");
    if (reachedPharmacy) add("custody", "ok", "Pasó por el laboratorio, la droguería y la farmacia, y cada entrega quedó firmada en la red.");
    else add("custody", "warning", `Según el registro, este lote todavía está en manos de ${org(first.owner)} y no llegó a ninguna farmacia. Si lo compraste, consultá dónde.`, "NOT_AT_A_PHARMACY");

    // The headline is the most serious finding (in the order the checks were made).
    const worst = checks.reduce((w, c) => (SEVERITY[c.result] > SEVERITY[w.result] ? c : w), checks[0]);
    const status = worst.result === "danger" ? "danger" : worst.result === "warning" ? "warning" : "ok";
    const code = status === "ok" ? "OK" : worst.code;
    return {
        status,
        code,
        headline: HEADLINE[code],
        advice: ADVICE[status],
        gtin: trace.gtin,
        lot: first.lot,
        product: first.product,
        manufacturer: first.manufacturer,
        expiryDate: first.expiryDate,
        parts: n,
        checks: checks.map(({ code: _code, ...c }) => c),
        shipments: trace.shipments.map((s) => ({ from: s.from, to: s.to, monitored: s.monitored, verdict: s.verdict || null })),
    };
}

module.exports = { verdictFor, notFound, HEADLINE, coldChainReason, longDate };
