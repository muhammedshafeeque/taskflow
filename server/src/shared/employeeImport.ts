/** The columns of an employee import file (AUT-102). Used by the importer, the downloadable template and the help text. */
export type EmployeeImportColumn = { key: string; header: string; aliases?: string[]; required?: boolean; help: string };

export const EMPLOYEE_IMPORT_COLUMNS: EmployeeImportColumn[] = [
  { key: 'name', header: 'Name', aliases: ['full name', 'employee name'], required: true, help: 'Full name' },
  { key: 'email', header: 'Email', aliases: ['work email', 'email address'], required: true, help: 'Work email; each person needs their own' },
  { key: 'employeeCode', header: 'Employee code', aliases: ['code', 'employee id', 'emp code'], help: 'Blank = the next automatic code' },
  { key: 'department', header: 'Department', help: 'As written on other employees' },
  { key: 'designation', header: 'Designation', aliases: ['job title', 'title'], help: 'Job title' },
  { key: 'level', header: 'Level', help: 'One of the levels in HR settings' },
  { key: 'employmentType', header: 'Employment type', aliases: ['type'], help: 'Full time (default), Part time, Contract or Intern' },
  { key: 'joinedDate', header: 'Joining date', aliases: ['joined date', 'date of joining', 'start date'], required: true, help: '2026-01-31, or 31/01/2026 in the order chosen' },
  { key: 'manager', header: 'Manager email', aliases: ['manager', 'manager code'], help: 'Email or employee code of someone already in HR, or anywhere in this file' },
  { key: 'annualCtc', header: 'Annual pay', aliases: ['annual ctc', 'ctc', 'salary'], help: 'A number; needs the right to set pay' },
  { key: 'currency', header: 'Currency', help: 'Three letters, such as INR; blank = the company currency' },
  { key: 'location', header: 'Location', help: 'Office or city' },
  { key: 'teams', header: 'Teams', aliases: ['team', 'team names'], help: 'Existing team names, separated by a semicolon; needs a sign-in account' },
  { key: 'accountRole', header: 'Account role', aliases: ['role'], help: 'Role name to invite them with and link the account; blank = no account' },
];

/** A file with just the headings, so no example person can be imported by mistake. */
export const EMPLOYEE_IMPORT_TEMPLATE = `${EMPLOYEE_IMPORT_COLUMNS.map((c) => c.header).join(',')}\r\n`;

export const MAX_EMPLOYEE_IMPORT_ROWS = 500;
