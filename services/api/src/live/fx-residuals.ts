type Residual={event_id:string;scope:"account"|"functional";kind:string;currency:string;numerator:string;denominator:string};

function decimalRatio(value:string):[bigint,bigint] {
  const [whole,fraction=""]=value.split(".");
  return [BigInt(whole+fraction),10n**BigInt(fraction.length)];
}

function gcd(left:bigint,right:bigint) {
  if (left<0n) left=-left;
  while (right) [left,right]=[right,left%right];
  return left;
}

/** Conversion kernels express each residual as an exact fraction of the destination unit. */
export function sumFxResiduals(rows:Residual[]) {
  const groups=new Map<string,{scope:Residual["scope"];currency:string;numerator:bigint;denominator:bigint}>();
  for (const row of rows) {
    const key=row.scope+":"+row.currency;
    const [numerator,scale]=decimalRatio(row.numerator);
    const [divisor,divisorScale]=decimalRatio(row.denominator);
    const group=groups.get(key) ?? {scope:row.scope,currency:row.currency,numerator:0n,denominator:1n};
    const denominator=scale*divisor;
    const combined=group.numerator*denominator+numerator*divisorScale*group.denominator;
    const combinedDenominator=group.denominator*denominator;
    const reduce=gcd(combined,combinedDenominator);
    groups.set(key,{...group,numerator:combined/reduce,denominator:combinedDenominator/reduce});
  }
  return [...groups.values()].map(({numerator,denominator,...group})=>({...group,
    numerator:numerator.toString(),denominator:denominator.toString()}));
}
