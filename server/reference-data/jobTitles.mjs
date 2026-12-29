#!/usr/bin/env node
/**
 * Writes the job title suggestions Autrium ships (AUT-265): common job titles, grouped, for suggestions while typing
 * on employees, job openings, offers and lead contacts. Suggestions only: a title never gives access or a role.
 *
 *   node reference-data/jobTitles.mjs
 *
 * The list is Autrium's own. O*NET and ESCO, the larger lists the ticket names, could not be downloaded from the
 * build environment. Writes src/modules/core/referenceData/lists/jobTitles.json and its manifest entry.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');

const GROUPS = {
  'Software and IT': [
    'Software Engineer', 'Senior Software Engineer', 'Staff Software Engineer', 'Principal Software Engineer', 'Software Developer',
    'Associate Software Engineer', 'Software Engineering Intern', 'Frontend Developer', 'Backend Developer', 'Full Stack Developer',
    'Senior Full Stack Developer', 'Mobile App Developer', 'Android Developer', 'iOS Developer', 'React Native Developer',
    'Web Developer', 'Engineering Manager', 'Technical Lead', 'Tech Lead', 'Solutions Architect', 'Software Architect',
    'Cloud Architect', 'DevOps Engineer', 'Site Reliability Engineer', 'Platform Engineer', 'Cloud Engineer', 'Systems Administrator',
    'Network Engineer', 'Database Administrator', 'IT Support Engineer', 'IT Manager', 'Security Engineer', 'Security Analyst',
    'QA Engineer', 'Test Automation Engineer', 'QA Lead', 'Data Engineer', 'Data Analyst', 'Data Scientist', 'Machine Learning Engineer',
    'AI Engineer', 'Business Intelligence Analyst', 'SAP Consultant', 'SAP ABAP Developer', 'EDI Analyst', 'Integration Engineer',
    'Forward Deployed Engineer', 'Solutions Engineer', 'Technical Support Engineer', 'Chief Technology Officer', 'VP of Engineering',
    'Head of Engineering', 'Director of Engineering',
  ],
  'Product and design': [
    'Product Manager', 'Senior Product Manager', 'Associate Product Manager', 'Product Owner', 'Head of Product', 'Chief Product Officer',
    'UX Designer', 'UI Designer', 'UI/UX Designer', 'Product Designer', 'Graphic Designer', 'Visual Designer', 'UX Researcher',
    'Business Analyst', 'Technical Writer', 'Scrum Master', 'Project Manager', 'Program Manager', 'Delivery Manager', 'Project Coordinator',
  ],
  'Sales and marketing': [
    'Sales Executive', 'Sales Manager', 'Account Executive', 'Account Manager', 'Key Account Manager', 'Business Development Executive',
    'Business Development Manager', 'Sales Development Representative', 'Inside Sales Representative', 'Pre-sales Consultant',
    'Head of Sales', 'VP of Sales', 'Chief Revenue Officer', 'Marketing Executive', 'Marketing Manager', 'Digital Marketing Executive',
    'Digital Marketing Manager', 'SEO Specialist', 'Content Writer', 'Content Marketing Manager', 'Social Media Manager',
    'Brand Manager', 'Growth Manager', 'Head of Marketing', 'Chief Marketing Officer', 'Customer Success Manager', 'Customer Support Executive',
    'Customer Support Manager', 'Partnerships Manager',
  ],
  'Finance and administration': [
    'Accountant', 'Senior Accountant', 'Accounts Executive', 'Accounts Manager', 'Finance Manager', 'Financial Analyst', 'Chartered Accountant',
    'Company Secretary', 'Chief Financial Officer', 'Finance Controller', 'Payroll Executive', 'Office Manager', 'Office Administrator',
    'Administrative Assistant', 'Executive Assistant', 'Receptionist', 'Procurement Manager', 'Purchase Executive', 'Legal Counsel',
    'Compliance Officer',
  ],
  'People and HR': [
    'HR Executive', 'HR Manager', 'HR Business Partner', 'Head of HR', 'Chief People Officer', 'Recruiter', 'Senior Recruiter',
    'Talent Acquisition Specialist', 'Talent Acquisition Manager', 'HR Generalist', 'Learning and Development Manager', 'HR Intern',
  ],
  'Operations and leadership': [
    'Chief Executive Officer', 'Chief Operating Officer', 'Founder', 'Co-founder', 'Managing Director', 'Director', 'General Manager',
    'Operations Manager', 'Operations Executive', 'Team Lead', 'Consultant', 'Senior Consultant', 'Intern', 'Trainee', 'Apprentice',
    'Logistics Coordinator', 'Supply Chain Manager', 'Warehouse Manager', 'Store Manager', 'Delivery Executive', 'Driver',
    'Field Service Engineer', 'Electrician', 'Technician',
  ],
};

const seen = new Set();
const rows = [];
for (const [group, titles] of Object.entries(GROUPS)) {
  for (const name of titles) {
    if (seen.has(name.toLowerCase())) throw new Error(`${name} is listed twice`);
    seen.add(name.toLowerCase());
    rows.push({ name, group });
  }
}
const version = 'autrium-job-titles-1';
const body = `${JSON.stringify({ _about: 'Job title suggestions written by reference-data/jobTitles.mjs (Autrium’s own list).', version, rows })}\n`;
writeFileSync(path.join(OUT, 'jobTitles.json'), body);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'jobTitles',
  file: 'jobTitles.json',
  version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: rows.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'Autrium', url: 'https://github.com/muhammedshafeeque/taskflow', version: '1', licence: 'GPL-3.0 (part of Autrium)' },
  credit: 'Job title suggestions by the Autrium contributors.',
  name: 'Job titles',
  description: 'Job titles suggested while typing on employees, job openings, offers and lead contacts, after the company’s own titles. Suggestions only: a title never gives access or a role.',
  fileOnly: true,
  notes: 'Common job titles, grouped. Any other title can still be typed.',
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`jobTitles: ${rows.length} titles`);
