/**
 * HR letters from templates (AUT-185): the pure parts. Templates are plain text with {{fields}}; a blank line starts a
 * new paragraph and **text** is bold. Pay fields are filled only for people allowed to see pay.
 */
import crypto from 'crypto';

export const LETTER_KINDS = ['experience', 'relieving', 'salary_certificate', 'address_proof', 'employment', 'visa', 'promotion', 'other'] as const;
export type LetterKind = (typeof LETTER_KINDS)[number];

export const LETTER_FIELDS = [
  'name',
  'employeeCode',
  'designation',
  'department',
  'level',
  'joiningDate',
  'lastWorkingDay',
  'manager',
  'address',
  'company',
  'companyAddress',
  'today',
  'effectiveDate',
  'purpose',
  'letterNumber',
  'signatoryName',
  'signatoryTitle',
  'currency',
  'annualCtc',
  'monthlyCtc',
] as const;
export type LetterField = (typeof LETTER_FIELDS)[number];
export const PAY_FIELDS: LetterField[] = ['annualCtc', 'monthlyCtc'];

/** Whether a template's text uses a pay field. */
export const usesPay = (body: string) => PAY_FIELDS.some((f) => new RegExp(`\\{\\{\\s*${f}\\s*\\}\\}`).test(body));

/** Fields the text uses that don't exist, so HR sees a typo before issuing. */
export function unknownFields(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) if (!(LETTER_FIELDS as readonly string[]).includes(m[1])) out.add(m[1]);
  return [...out];
}

/** Fills the fields; an empty value leaves a blank, never the raw {{field}}. */
export function mergeLetter(body: string, values: Partial<Record<LetterField, string>>): string {
  return body.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => values[k as LetterField] ?? '');
}

export type Run = { text: string; bold: boolean };
/** Paragraphs of runs: a blank line splits paragraphs, a single line break stays a break, **bold** is bold. */
export function parseLetter(text: string): Run[][][] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) =>
      p.split('\n').map((line) => {
        const runs: Run[] = [];
        line.split(/(\*\*[^*]+\*\*)/).forEach((part) => {
          if (!part) return;
          const bold = part.startsWith('**') && part.endsWith('**') && part.length > 4;
          runs.push({ text: bold ? part.slice(2, -2) : part, bold });
        });
        return runs;
      })
    );
}

/** A code for a third party to check the letter: 10 characters, no look-alikes (0/O, 1/I/L). */
export function verificationCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(10);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export const KIND_LABELS: Record<LetterKind, string> = {
  experience: 'Experience letter',
  relieving: 'Relieving letter',
  salary_certificate: 'Salary certificate',
  address_proof: 'Address proof letter',
  employment: 'Employment certificate',
  visa: 'Visa letter',
  promotion: 'Promotion letter',
  other: 'Letter',
};

/** Starting templates, used until HR saves its own. Written without pronouns, since the letter cannot know them. */
export const DEFAULT_TEMPLATES: Array<{ kind: LetterKind; name: string; body: string; requestable: boolean; autoOn: 'exit' | 'promotion' | null }> = [
  {
    kind: 'employment',
    name: 'Employment certificate',
    requestable: true,
    autoOn: null,
    body: `**To whom it may concern**

This is to certify that {{name}} (employee code {{employeeCode}}) has been employed with {{company}} since {{joiningDate}} and currently works as {{designation}} in the {{department}} department.

This letter is issued on request for {{purpose}}.`,
  },
  {
    kind: 'salary_certificate',
    name: 'Salary certificate',
    requestable: true,
    autoOn: null,
    body: `**To whom it may concern**

This is to certify that {{name}} (employee code {{employeeCode}}) has been employed with {{company}} since {{joiningDate}} as {{designation}}.

The current annual cost to company is {{currency}} {{annualCtc}} ({{currency}} {{monthlyCtc}} a month).

This certificate is issued on request for {{purpose}} and carries no liability for the company.`,
  },
  {
    kind: 'address_proof',
    name: 'Address proof letter',
    requestable: true,
    autoOn: null,
    body: `**To whom it may concern**

This is to confirm that {{name}} (employee code {{employeeCode}}) works with {{company}} as {{designation}}, and that our records show the following residential address:

{{address}}

This letter is issued on request for {{purpose}}.`,
  },
  {
    kind: 'visa',
    name: 'Visa letter',
    requestable: true,
    autoOn: null,
    body: `**To the consular officer**

{{name}} has been employed with {{company}} since {{joiningDate}} and works as {{designation}}. The trip is for {{purpose}}. The position will be held open, and {{name}} is expected back at work after the trip.`,
  },
  {
    kind: 'experience',
    name: 'Experience letter',
    requestable: true,
    autoOn: 'exit',
    body: `**To whom it may concern**

This is to certify that {{name}} (employee code {{employeeCode}}) worked with {{company}} from {{joiningDate}} to {{lastWorkingDay}}, most recently as {{designation}} in the {{department}} department.

We thank {{name}} for the contribution made during this time and wish every success ahead.`,
  },
  {
    kind: 'relieving',
    name: 'Relieving letter',
    requestable: false,
    autoOn: 'exit',
    body: `Dear {{name}},

This is to confirm that you have been relieved of your duties as {{designation}} at {{company}} with effect from the close of business on {{lastWorkingDay}}, and that your employment with us has ended.

We wish you the very best.`,
  },
  {
    kind: 'promotion',
    name: 'Promotion letter',
    requestable: false,
    autoOn: 'promotion',
    body: `Dear {{name}},

We are pleased to confirm your promotion to {{designation}} with effect from {{effectiveDate}}.

Thank you for your work. We look forward to your continued growth with {{company}}.`,
  },
];
