// The compiled value ABI preserves NaN payloads and both infinities.
// JavaScript callers use ordinary Numbers for all three.
const bits=new DataView(new ArrayBuffer(8));
export function numberValue(value){
  if(value!==null&&typeof value==='object'&&Object.hasOwn(value,'F64Bits')){
    bits.setBigUint64(0,BigInt(value.F64Bits));
    return bits.getFloat64(0);
  }
  return value;
}
