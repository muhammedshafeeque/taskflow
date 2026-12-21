import type { CaptureField } from '../../lib/api';
import { confidenceText } from '../../lib/captureFields';

/** Tag beside a field read from a receipt or bill (AUT-117). Low confidence is amber, with the reason when there is one. */
export function CaptureConfidence({ field }: { field?: CaptureField<unknown> }) {
  if (!field) return null;
  return (
    <span
      title={field.note ?? (field.low ? 'Check this field' : 'Read from the file')}
      className={`ml-1 inline-flex items-center rounded px-1 py-px text-[10px] font-medium normal-case tracking-normal ${
        field.low ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400' : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
      }`}
    >
      {confidenceText(field)}
      {field.low && field.note ? ` · ${field.note}` : ''}
    </span>
  );
}
