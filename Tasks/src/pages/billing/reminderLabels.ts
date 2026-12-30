/** Labels for payment reminders (AUT-154, AUT-312). */
/** 9 AM, 12 PM, 12 AM. */
export function hourLabel(h: number) {
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
}

export function whenLabel(offsetDays: number) {
  if (offsetDays === 0) return 'On the due date';
  const n = Math.abs(offsetDays);
  return `${n} day${n === 1 ? '' : 's'} ${offsetDays < 0 ? 'before' : 'after'} the due date`;
}
