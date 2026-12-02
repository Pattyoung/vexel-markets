import { atoms } from "../market/pricing";

export type InstructionKind="limit"|"stop"|"stop_limit"|"protection";
export interface TriggerTerms {
  lots?:string;
  trigger?:string; limit?:string; expiresAt?:string;
  reservedMargin?:string; marginCutoff?:string; productMargin?:boolean;
  stopLoss?:string; takeProfit?:string; trail?:string; watermark?:string;
}
export function triggerDecision(kind:InstructionKind,side:"buy"|"sell",status:string,terms:TriggerTerms,
  price:string,maxAdverse:string) {
  const mark=atoms(price)!;
  const direction=side==="buy" ? 1n : -1n;
  const cap=maxAdverse==="0" ? 0n : atoms(maxAdverse)!;
  if (kind==="protection") {
    const stop=terms.stopLoss && atoms(terms.stopLoss)!;
    const target=terms.takeProfit && atoms(terms.takeProfit)!;
    const prior=terms.watermark ? atoms(terms.watermark)! : mark;
    const favorable=direction*(mark-prior)<0n;
    const watermark=favorable ? mark : prior;
    const trail=terms.trail && atoms(terms.trail)!;
    if (stop && direction*(mark-stop)>=0n) return {action:"fill",reason:"stop_loss"} as const;
    if (trail && direction*(mark-watermark)>=trail) return {action:"fill",reason:"trailing_stop"} as const;
    if (target && direction*(mark-target)<=0n) return {action:"fill",reason:"take_profit"} as const;
    return terms.trail && (!terms.watermark || favorable) ? {action:"mark",reason:"trailing_watermark"} as const : undefined;
  }
  if (kind==="limit" || status==="armed") {
    if (direction*(mark-atoms(terms.limit!)!)<=0n) return {action:"fill",reason:"limit_crossed"} as const;
    return undefined;
  }
  const gap=direction*(mark-atoms(terms.trigger!)!);
  if (gap<0n) return undefined;
  if (kind==="stop_limit") return {action:"arm",reason:"stop_limit_triggered"} as const;
  return gap<=cap ? {action:"fill",reason:"stop_crossed"} as const : {action:"reject",reason:"stop_gap_exceeds_policy"} as const;
}
