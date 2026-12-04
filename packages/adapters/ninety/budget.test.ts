import { describe, expect, it } from "vitest";
import { BudgetExhausted, CallBudget, DEFAULT_BUDGET } from "./budget";

describe("CallBudget", () => {
  it("spends one call at a time and refuses past the limit", () => {
    const b = new CallBudget({ potem: 2, ninety: 1 });
    b.spendPotem();
    b.spendPotem();
    expect(() => b.spendPotem()).toThrow(BudgetExhausted);
    b.spendNinety();
    expect(() => b.spendNinety()).toThrow(BudgetExhausted);
  });

  it("keeps a call that needs a follow-up from starting without room for both", () => {
    const b = new CallBudget({ potem: 2, ninety: 0 });
    b.spendPotem();
    expect(() => b.spendPotem(2)).toThrow(BudgetExhausted);
    // The refused call took nothing: the one left is still there.
    b.spendPotem();
  });

  it("names which side ran out", () => {
    const b = new CallBudget({ potem: 0, ninety: 0 });
    expect(() => b.spendPotem()).toThrow(expect.objectContaining({ side: "potem" }));
    expect(() => b.spendNinety()).toThrow(expect.objectContaining({ side: "ninety" }));
  });

  it("the default keeps one tick inside the free plan's 50 subrequests, with the reserve", () => {
    expect(DEFAULT_BUDGET.potem + DEFAULT_BUDGET.reserve + DEFAULT_BUDGET.ninety).toBeLessThan(50);
    expect(DEFAULT_BUDGET.potem + DEFAULT_BUDGET.reserve).toBeLessThanOrEqual(30);
  });
});
