#!/usr/bin/env node
/**
 * Writes the starter skills list Autrium ships (AUT-264): common software and business skills with the other names
 * people type for them ("ReactJS", "React.js" → React), so skill matching treats them as one skill.
 *
 *   node reference-data/skills.mjs
 *
 * The list is Autrium's own. ESCO and O*NET, the large public skill lists the ticket names, could not be downloaded
 * from the build environment, so a platform administrator can add either one later on Core → Standard lists by
 * uploading its file (src/modules/resources/skillsLibrary.ts). Writes src/modules/core/referenceData/lists/skills.json
 * and its entry in manifest.json (other entries are kept).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');

/** [name, group, other names…] */
const SKILLS = [
  // Languages
  ['JavaScript', 'Programming languages', 'JS', 'ECMAScript', 'ES6', 'Vanilla JS'],
  ['TypeScript', 'Programming languages', 'TS'],
  ['Python', 'Programming languages', 'Python 3', 'Py'],
  ['Java', 'Programming languages', 'Core Java', 'J2EE', 'Java EE'],
  ['C#', 'Programming languages', 'C Sharp', 'CSharp'],
  ['C++', 'Programming languages', 'CPP', 'C plus plus'],
  ['C', 'Programming languages', 'C language'],
  ['Go', 'Programming languages', 'Golang'],
  ['Rust', 'Programming languages', 'Rust lang'],
  ['PHP', 'Programming languages'],
  ['Ruby', 'Programming languages'],
  ['Kotlin', 'Programming languages'],
  ['Swift', 'Programming languages'],
  ['Dart', 'Programming languages'],
  ['Scala', 'Programming languages'],
  ['R', 'Programming languages', 'R language', 'R programming'],
  ['SQL', 'Programming languages', 'Structured Query Language'],
  ['Bash', 'Programming languages', 'Shell scripting', 'Shell script', 'Bash scripting'],
  ['PowerShell', 'Programming languages', 'Power Shell'],
  ['HTML', 'Programming languages', 'HTML5'],
  ['CSS', 'Programming languages', 'CSS3'],
  ['ABAP', 'Programming languages', 'SAP ABAP'],
  // Front end
  ['React', 'Front end', 'ReactJS', 'React.js', 'React JS'],
  ['React Native', 'Mobile', 'ReactNative', 'RN'],
  ['Angular', 'Front end', 'AngularJS', 'Angular.js', 'Angular 2+'],
  ['Vue.js', 'Front end', 'Vue', 'VueJS', 'Vue JS'],
  ['Next.js', 'Front end', 'NextJS', 'Next JS', 'Next'],
  ['Svelte', 'Front end', 'SvelteKit'],
  ['Redux', 'Front end', 'Redux Toolkit', 'RTK'],
  ['Tailwind CSS', 'Front end', 'Tailwind', 'TailwindCSS'],
  ['Bootstrap', 'Front end', 'Twitter Bootstrap'],
  ['jQuery', 'Front end', 'JQuery'],
  ['Flutter', 'Mobile'],
  ['Android', 'Mobile', 'Android development', 'Android SDK'],
  ['iOS', 'Mobile', 'iOS development'],
  // Back end
  ['Node.js', 'Back end', 'NodeJS', 'Node JS', 'Node'],
  ['Express', 'Back end', 'Express.js', 'ExpressJS'],
  ['NestJS', 'Back end', 'Nest.js', 'Nest'],
  ['Django', 'Back end'],
  ['Flask', 'Back end'],
  ['FastAPI', 'Back end', 'Fast API'],
  ['Spring Boot', 'Back end', 'Spring', 'SpringBoot', 'Spring Framework'],
  ['.NET', 'Back end', 'DotNet', 'Dot Net', '.NET Core', 'ASP.NET', 'ASP.NET Core'],
  ['Ruby on Rails', 'Back end', 'Rails', 'RoR'],
  ['Laravel', 'Back end'],
  ['GraphQL', 'Back end', 'Graph QL'],
  ['REST APIs', 'Back end', 'REST', 'RESTful APIs', 'REST API', 'RESTful'],
  ['Socket.io', 'Back end', 'SocketIO', 'Socket IO', 'WebSockets', 'Websocket'],
  ['Microservices', 'Back end', 'Microservice architecture'],
  // Data stores
  ['PostgreSQL', 'Databases', 'Postgres', 'PSQL', 'Postgre SQL'],
  ['MySQL', 'Databases', 'My SQL'],
  ['MongoDB', 'Databases', 'Mongo', 'Mongo DB'],
  ['Microsoft SQL Server', 'Databases', 'SQL Server', 'MSSQL', 'MS SQL'],
  ['Oracle Database', 'Databases', 'Oracle DB', 'Oracle'],
  ['Redis', 'Databases'],
  ['Elasticsearch', 'Databases', 'Elastic Search', 'ELK'],
  ['ArangoDB', 'Databases', 'Arango'],
  ['DynamoDB', 'Databases', 'Dynamo DB'],
  ['Firebase', 'Databases', 'Firestore', 'Firebase Firestore'],
  ['SQLite', 'Databases'],
  ['Cassandra', 'Databases', 'Apache Cassandra'],
  // Cloud and operations
  ['AWS', 'Cloud and DevOps', 'Amazon Web Services', 'Amazon AWS'],
  ['Microsoft Azure', 'Cloud and DevOps', 'Azure'],
  ['Google Cloud', 'Cloud and DevOps', 'GCP', 'Google Cloud Platform'],
  ['DigitalOcean', 'Cloud and DevOps', 'Digital Ocean'],
  ['Docker', 'Cloud and DevOps', 'Containers', 'Docker Compose'],
  ['Kubernetes', 'Cloud and DevOps', 'K8s', 'K8S', 'Kube'],
  ['Terraform', 'Cloud and DevOps', 'HashiCorp Terraform'],
  ['Ansible', 'Cloud and DevOps'],
  ['Jenkins', 'Cloud and DevOps'],
  ['GitHub Actions', 'Cloud and DevOps', 'GH Actions'],
  ['CI/CD', 'Cloud and DevOps', 'CICD', 'Continuous integration', 'Continuous delivery'],
  ['Linux', 'Cloud and DevOps', 'Linux administration', 'Unix'],
  ['Nginx', 'Cloud and DevOps', 'NGINX'],
  ['Git', 'Cloud and DevOps', 'Version control'],
  ['Site reliability engineering', 'Cloud and DevOps', 'SRE'],
  // Data and AI
  ['Machine learning', 'Data and AI', 'ML'],
  ['Deep learning', 'Data and AI', 'DL'],
  ['Generative AI', 'Data and AI', 'GenAI', 'Gen AI', 'LLM', 'LLMs', 'Large language models'],
  ['Data analysis', 'Data and AI', 'Data analytics'],
  ['Data engineering', 'Data and AI', 'ETL', 'Data pipelines'],
  ['Power BI', 'Data and AI', 'PowerBI', 'Microsoft Power BI'],
  ['Tableau', 'Data and AI'],
  ['Pandas', 'Data and AI'],
  ['TensorFlow', 'Data and AI', 'Tensor Flow'],
  ['PyTorch', 'Data and AI', 'Py Torch'],
  ['Apache Spark', 'Data and AI', 'Spark', 'PySpark'],
  ['Excel', 'Data and AI', 'Microsoft Excel', 'MS Excel', 'Advanced Excel'],
  // Enterprise systems
  ['SAP', 'Enterprise systems', 'SAP ERP'],
  ['SAP S/4HANA', 'Enterprise systems', 'S/4HANA', 'S4HANA', 'S4 HANA'],
  ['EDI', 'Enterprise systems', 'Electronic data interchange', 'EDI X12', 'X12', 'EDIFACT'],
  ['Salesforce', 'Enterprise systems', 'SFDC', 'Salesforce CRM'],
  ['Microsoft Dynamics 365', 'Enterprise systems', 'Dynamics 365', 'D365', 'MS Dynamics'],
  ['ServiceNow', 'Enterprise systems', 'Service Now'],
  ['Zoho', 'Enterprise systems', 'Zoho CRM', 'Zoho Books'],
  ['Tally', 'Enterprise systems', 'Tally ERP', 'TallyPrime'],
  ['Jira', 'Enterprise systems', 'Atlassian Jira', 'JIRA'],
  // Quality and security
  ['Software testing', 'Quality and security', 'QA', 'Quality assurance', 'Manual testing'],
  ['Test automation', 'Quality and security', 'Automation testing', 'Automated testing'],
  ['Selenium', 'Quality and security', 'Selenium WebDriver'],
  ['Cypress', 'Quality and security'],
  ['Playwright', 'Quality and security'],
  ['Jest', 'Quality and security'],
  ['Cybersecurity', 'Quality and security', 'Cyber security', 'Information security', 'InfoSec'],
  ['Penetration testing', 'Quality and security', 'Pentesting', 'Pen testing', 'Ethical hacking'],
  // Design
  ['UI design', 'Design', 'User interface design', 'Visual design'],
  ['UX design', 'Design', 'User experience design', 'UX'],
  ['Figma', 'Design'],
  ['Adobe Photoshop', 'Design', 'Photoshop'],
  ['Adobe Illustrator', 'Design', 'Illustrator'],
  // Business
  ['Project management', 'Business', 'PM', 'Project planning'],
  ['Agile', 'Business', 'Agile methodology', 'Agile delivery'],
  ['Scrum', 'Business', 'Scrum master'],
  ['Product management', 'Business', 'Product owner'],
  ['Business analysis', 'Business', 'BA', 'Requirements gathering', 'Requirements analysis'],
  ['Sales', 'Business', 'B2B sales', 'Selling'],
  ['Digital marketing', 'Business', 'Online marketing'],
  ['SEO', 'Business', 'Search engine optimisation', 'Search engine optimization'],
  ['Content writing', 'Business', 'Copywriting', 'Technical writing'],
  ['Accounting', 'Business', 'Bookkeeping'],
  ['GST compliance', 'Business', 'GST', 'GST filing'],
  ['Payroll', 'Business', 'Payroll processing'],
  ['Recruitment', 'Business', 'Recruiting', 'Talent acquisition', 'Hiring'],
  ['Customer support', 'Business', 'Customer service', 'Technical support', 'Helpdesk'],
  ['Team leadership', 'Business', 'Leadership', 'People management', 'Team management'],
  ['Client communication', 'Business', 'Stakeholder management', 'Client management'],
  ['English communication', 'Business', 'Communication skills', 'English'],
];

const seen = new Map();
const rows = SKILLS.map(([name, group, ...names]) => {
  const otherNames = [];
  for (const n of [name, ...names]) {
    const k = n.toLowerCase();
    if (seen.get(k) === name) continue; // the same name in other capitals
    if (seen.has(k)) throw new Error(`"${n}" is listed for both ${seen.get(k)} and ${name}`);
    seen.set(k, name);
    if (n !== name) otherNames.push(n);
  }
  return { name, group, otherNames };
});

const version = 'autrium-skills-1';
const body = `${JSON.stringify({ _about: 'Starter skills list written by reference-data/skills.mjs (Autrium’s own list).', version, rows }, null, 1)}\n`;
writeFileSync(path.join(OUT, 'skills.json'), body);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'skills',
  file: 'skills.json',
  version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: rows.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'Autrium', url: 'https://github.com/muhammedshafeeque/taskflow', version: '1', licence: 'GPL-3.0 (part of Autrium)' },
  credit: 'Starter skills list and other names by the Autrium contributors.',
  notes: 'Common software and business skills with the other names people type for them. ESCO and O*NET skill files can be added on Standard lists by a platform administrator; their credit is shown here once loaded.',
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`skills: ${rows.length} skills, ${seen.size} names`);
