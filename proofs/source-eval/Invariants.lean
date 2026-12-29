/- Offline specification of source-eval core invariants. This file is documentation-verified
   optionally in CI; it is never a runtime or Docker dependency. -/

namespace SourceEval

/-- A weight factor is bounded to [0.85, 1]; the runtime applies the same rule in its weight layer. -/
def boundedFactor (x : Nat) : Nat := if x > 100 then 100 else if x < 85 then 85 else x

theorem boundedFactor_le_one (x : Nat) : boundedFactor x ≤ 100 := by
  unfold boundedFactor
  split_ifs <;> omega

/-- If the raw double-score sum is below the doubled threshold, a factor ≤ 1 cannot admit it. -/
theorem downweight_never_admits_below_threshold (sum threshold factor : Nat)
    (hbelow : sum < 2 * threshold) (hfactor : factor ≤ 100) :
    sum * factor < 200 * threshold := by
  have h : sum * factor ≤ sum * 100 := Nat.mul_le_mul_left sum hfactor
  have h2 : sum * 100 < (2 * threshold) * 100 := Nat.mul_lt_mul_of_pos_right hbelow (by decide)
  omega

end SourceEval
