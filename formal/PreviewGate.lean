import Std
namespace DraftPreview
/-- Abstract local evidence eligibility, not a deployment permission. -/
def eligible (proofPassed digestMatched : Bool) : Bool := proofPassed && digestMatched
theorem proof_required (p d : Bool) (h : eligible p d = true) : p = true := by
  cases p <;> cases d <;> simp_all [eligible]
theorem digest_required (p d : Bool) (h : eligible p d = true) : d = true := by
  cases p <;> cases d <;> simp_all [eligible]
theorem missing_proof_denied (d : Bool) : eligible false d = false := by cases d <;> decide
theorem missing_digest_denied (p : Bool) : eligible p false = false := by cases p <;> decide
#print axioms proof_required
#print axioms digest_required
#print axioms missing_proof_denied
#print axioms missing_digest_denied
end DraftPreview
