package contract

import (
	"fmt"
	"strings"
	"testing"
)

func (h *harness) lotTrace(gtin, lot string) (*LotTrace, error) {
	h.t.Helper()
	var trace *LotTrace
	_, err := h.as(reg, "auditor", func(ctx ctxT) error {
		var err error
		trace, err = h.cc.LotTrace(ctx, gtin, lot)
		return err
	})
	return trace, err
}

func TestLotTraceFollowsTheSplitsAndTheShipments(t *testing.T) {
	// B1 (lot L2026-10) goes to Dist in monitored cargo C1, which breaks its cold chain; the
	// regulator releases it, Dist splits 300 units and sends them to Farma in an unmonitored cargo.
	h := coldSetup(t)
	h.must(lab, "user1", func(ctx ctxT) error { _, err := h.cc.DispatchCargo(ctx, "C1", dist); return err })
	h.compromise()
	h.closeMonitoring(dist)
	h.must(dist, "user1", func(ctx ctxT) error { _, err := h.cc.ReceiveCargo(ctx, "C1"); return err })
	h.must(reg, "inspector", func(ctx ctxT) error { _, err := h.cc.ReleaseBatch(ctx, "B1", "estabilidad documentada"); return err })
	h.split(dist, "B1", "B1-F1", 300)
	h.createCargo(dist, "C2", "B1-F1")
	h.must(dist, "user1", func(ctx ctxT) error { _, err := h.cc.DispatchCargo(ctx, "C2", farma); return err })
	h.must(farma, "user1", func(ctx ctxT) error { _, err := h.cc.ReceiveCargo(ctx, "C2"); return err })
	// Another lot of the same product does not show up.
	h.must(lab, "user1", func(ctx ctxT) error {
		_, err := h.cc.RegisterBatch(ctx, "OTHER", "07791234567890", "Insulina", "L-OTRO", "2028-03-31", 10)
		return err
	})

	b1 := h.batch("B1")
	trace, err := h.lotTrace(b1.GTIN, b1.Lot)
	if err != nil {
		t.Fatal(err)
	}
	if trace.GTIN != "07791234567890" || ids(trace.Batches) != "B1,B1-F1" {
		t.Fatalf("trace: gtin %s batches %s", trace.GTIN, ids(trace.Batches))
	}
	if len(trace.Shipments) != 2 {
		t.Fatalf("shipments: %+v", trace.Shipments)
	}
	c1, c2 := trace.Shipments[0], trace.Shipments[1]
	if c1.CargoID != "C1" || c1.From != lab || c1.To != dist || !c1.Monitored || c1.Verdict != VerdictCompromised || !c1.Closed ||
		c1.ExcursionSeconds != 2100 || strings.Join(c1.BatchIDs, ",") != "B1" {
		t.Fatalf("first shipment: %+v", c1)
	}
	if c2.CargoID != "C2" || c2.From != dist || c2.To != farma || c2.Monitored || c2.Verdict != "" || strings.Join(c2.BatchIDs, ",") != "B1-F1" {
		t.Fatalf("second shipment: %+v", c2)
	}
	// The part carries what happened before the split too.
	if part := trace.Batches[1]; part.ParentID != "B1" || part.Lot != b1.Lot {
		t.Fatalf("part: %+v", part)
	}
}

func TestLotTraceAcceptsShortGTINs(t *testing.T) {
	// A GTIN-13 registered as such is found with the GTIN-14 a DataMatrix carries, and the other way round.
	h := setup(t)
	h.must(lab, "user1", func(ctx ctxT) error {
		_, err := h.cc.RegisterBatch(ctx, "G13", "7791234567890", "Ibuprofeno", "LX", "2028-03-31", 10)
		return err
	})
	for _, gtin := range []string{"7791234567890", "07791234567890"} {
		trace, err := h.lotTrace(gtin, "LX")
		if err != nil || ids(trace.Batches) != "G13" || trace.GTIN != "07791234567890" {
			t.Fatalf("gtin %s: %v %v", gtin, trace, err)
		}
	}
}

func TestLotTraceErrors(t *testing.T) {
	h := setup(t)
	h.register("B1")
	for _, c := range []struct{ gtin, lot, want string }{
		{"123", "L1", "invalid GTIN"},
		{"07791234567890", " ", "the lot is required"},
		{"07791234567890", "NO-EXISTE", "no batch with GTIN"},
	} {
		if _, err := h.lotTrace(c.gtin, c.lot); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("LotTrace(%q, %q) = %v, want %q", c.gtin, c.lot, err, c.want)
		}
	}
}

func TestLotTraceIsBounded(t *testing.T) {
	h := setup(t)
	h.register("B1")
	for i := 0; i < MaxLotBatches; i++ {
		h.split(lab, "B1", fmt.Sprintf("B1-%03d", i), 1)
	}
	b := h.batch("B1")
	if _, err := h.lotTrace(b.GTIN, b.Lot); err == nil || !strings.Contains(err.Error(), "more than") {
		t.Fatalf("a lot past the bound: %v", err)
	}
}
