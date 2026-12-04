// What one tick may spend. A Worker invocation has a fixed number of
// subrequests (50 on the free plan) and a Potem call over the service binding
// is one of them, so a tick that has used its share stops and the next tick
// goes on from what the snapshots and the feed cursor record. A big first
// import is the case this is for: it finishes over several ticks, none of
// which fails.
//
// The Node host has no such limit and passes a larger one.

import type { PotemApi } from "./ports";

export interface BudgetLimits {
  // Calls to the Potem server (the pass's feed pulls, mutation batches and reads).
  potem: number;
  // Requests to Ninety, each page and each 429 retry counted.
  ninety: number;
}

// The closing report and the token warning are not metered, so they go out
// however much the import spent: at most this many Potem calls beyond `potem`.
export const REPORT_RESERVE = 2;

// 28 + 2 reserved Potem calls and 18 Ninety requests: 48, inside the free
// plan's 50 with two spare for the host's own calls.
export const DEFAULT_BUDGET: BudgetLimits = { potem: 28, ninety: 18 };

export class BudgetExhausted extends Error {
  constructor(readonly side: "potem" | "ninety") {
    super(`budget_exhausted_${side}`);
    this.name = "BudgetExhausted";
  }
}

export class CallBudget {
  #potem: number;
  #ninety: number;

  constructor(limits: Pick<BudgetLimits, "potem" | "ninety">) {
    this.#potem = limits.potem;
    this.#ninety = limits.ninety;
  }

  // `need` is how many calls the one starting must still be able to make,
  // itself included: a mutation batch needs its feed pull as well, since a
  // batch applied but never read back is settled only by the next pass.
  spendPotem(need = 1): void {
    if (this.#potem < need) throw new BudgetExhausted("potem");
    this.#potem--;
  }

  spendNinety(): void {
    if (this.#ninety < 1) throw new BudgetExhausted("ninety");
    this.#ninety--;
  }
}

// The same PotemApi, each call spent from the budget first. reportSelf is not
// wrapped: the closing report is what REPORT_RESERVE is for.
export function budgetedPotem(potem: PotemApi, budget: CallBudget): PotemApi {
  return {
    changes: (cursor) => (budget.spendPotem(), potem.changes(cursor)),
    mutate: (batch) => (budget.spendPotem(2), potem.mutate(batch)),
    task: (sid) => (budget.spendPotem(), potem.task(sid)),
    info: () => (budget.spendPotem(), potem.info()),
    reportSelf: (s) => potem.reportSelf(s),
  };
}
