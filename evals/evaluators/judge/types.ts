// Natural-language binary rubric checks evaluated by an LLM judge (VitaBench-style
// state/overall rubrics, adapted to OfferU's binary-only evaluator contract).
// Every rubric returns pass/fail + one actionable explanation; never a 1–5 score.

export interface RubricCheck {
  id: string;
  type: "rubric";
  /** Natural-language acceptance criterion that a judge can answer with binary pass/fail. */
  rubric: string;
  description?: string;
}

export interface RubricResult {
  id: string;
  type: "rubric";
  pass: boolean;
  explanation: string;
  description?: string;
  session_id?: string;
}
