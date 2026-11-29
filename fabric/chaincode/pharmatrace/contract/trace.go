package contract

import (
	"fmt"
	"sort"
	"strings"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// ================================================================= public trace of a lot
//
// What a patient (or anyone) can check from the box in their hands. A box carries the GTIN, the
// lot and the expiry date (GS1 DataMatrix), not our batch IDs, so batches are indexed by GTIN and
// lot. Units have no serial numbers, so a box can only be traced to its lot: every batch with that
// GTIN and lot (the one the manufacturer registered and every part split from it).

// MaxLotBatches bounds the work of one LotTrace query.
const MaxLotBatches = 200

// Shipment is one cargo in which units of the lot travelled, with its cold-chain verdict.
type Shipment struct {
	CargoID          string   `json:"cargoId"`
	From             string   `json:"from"`
	To               string   `json:"to"`
	BatchIDs         []string `json:"batchIds"` // the batches of this lot that travelled in it
	Monitored        bool     `json:"monitored"`
	Verdict          string   `json:"verdict"` // "" when not monitored
	ExcursionSeconds int      `json:"excursionSeconds"`
	Reason           string   `json:"reason"`
	Closed           bool     `json:"closed"`
}

// LotTrace is every batch of a lot and every shipment its units travelled in.
type LotTrace struct {
	GTIN      string      `json:"gtin"` // as GTIN-14
	Lot       string      `json:"lot"`
	Batches   []*Batch    `json:"batches"`
	Shipments []*Shipment `json:"shipments"`
}

// gtin14 pads a GTIN-8/12/13 to 14 digits, as a GS1 DataMatrix carries it.
func gtin14(gtin string) string {
	if len(gtin) >= 14 {
		return gtin
	}
	return strings.Repeat("0", 14-len(gtin)) + gtin
}

func indexLot(ctx contractapi.TransactionContextInterface, b *Batch) error {
	return putMarker(ctx, objLotIndex, []string{gtin14(b.GTIN), b.Lot, b.ID})
}

// LotTrace returns the batches with this GTIN (8 to 14 digits) and lot, and the shipments their
// units travelled in, oldest first. Any member of the channel can read it; it has no prices and no
// patient data beyond what ReadBatch already shows.
func (c *PharmaTrace) LotTrace(ctx contractapi.TransactionContextInterface, gtin string, lot string) (*LotTrace, error) {
	if !gtinPattern.MatchString(gtin) {
		return nil, invalid("invalid GTIN %q: 8 to 14 digits", gtin)
	}
	if strings.TrimSpace(lot) == "" {
		return nil, invalid("the lot is required")
	}
	trace := &LotTrace{GTIN: gtin14(gtin), Lot: lot, Batches: []*Batch{}, Shipments: []*Shipment{}}

	iter, err := ctx.GetStub().GetStateByPartialCompositeKey(objLotIndex, []string{trace.GTIN, lot})
	if err != nil {
		return nil, err
	}
	defer iter.Close()
	for iter.HasNext() {
		kv, err := iter.Next()
		if err != nil {
			return nil, err
		}
		_, attrs, err := ctx.GetStub().SplitCompositeKey(kv.GetKey())
		if err != nil || len(attrs) != 3 {
			return nil, fmt.Errorf("corrupt lot index key %q", kv.GetKey())
		}
		if len(trace.Batches) >= MaxLotBatches {
			return nil, conflict("lot %s has more than %d batches", lot, MaxLotBatches)
		}
		b, err := c.ReadBatch(ctx, attrs[2])
		if err != nil {
			return nil, err
		}
		trace.Batches = append(trace.Batches, b)
	}
	if len(trace.Batches) == 0 {
		return nil, notFound("there is no batch with GTIN %s and lot %s", gtin, lot)
	}

	// The shipments: every cargo a version of one of these batches was in, with who sent it to whom.
	byCargo := map[string]*Shipment{}
	order := []string{}
	for _, b := range trace.Batches {
		history, err := c.GetBatchHistory(ctx, b.ID)
		if err != nil {
			return nil, err
		}
		for _, h := range history {
			v := h.Batch
			if v == nil || v.Cargo == "" {
				continue
			}
			s := byCargo[v.Cargo]
			if s == nil {
				s = &Shipment{CargoID: v.Cargo, From: v.Owner, BatchIDs: []string{}}
				byCargo[v.Cargo] = s
				order = append(order, v.Cargo)
			}
			if v.PendingTo != "" {
				s.From, s.To = v.Owner, v.PendingTo
			}
			if !contains(s.BatchIDs, v.ID) {
				s.BatchIDs = append(s.BatchIDs, v.ID)
			}
		}
	}
	for _, id := range order {
		s := byCargo[id]
		var m Monitoring
		found, err := getJSON(ctx, objMonitoring, []string{id}, &m)
		if err != nil {
			return nil, err
		}
		if found {
			s.Monitored, s.Verdict, s.ExcursionSeconds, s.Reason, s.Closed = true, m.Verdict, m.ExcursionSeconds, m.Reason, m.Closed
		}
		sort.Strings(s.BatchIDs)
		trace.Shipments = append(trace.Shipments, s)
	}
	return trace, nil
}
