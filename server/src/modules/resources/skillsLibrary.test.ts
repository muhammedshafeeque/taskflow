import { canonicalSkill, readSkillFile } from './skillsLibrary';
import { normalizeSkill } from './planning';

describe('skills list (AUT-264)', () => {
  it('reads a skill through its other names', () => {
    expect(canonicalSkill('ReactJS')).toBe('React');
    expect(canonicalSkill(' react.js ')).toBe('React');
    expect(canonicalSkill('K8s')).toBe('Kubernetes');
    expect(canonicalSkill('Postgres')).toBe('PostgreSQL');
    expect(canonicalSkill('Underwater welding')).toBe('Underwater welding');
    // A skill's own name is never read as another skill.
    expect(canonicalSkill('React Native')).toBe('React Native');
    expect(canonicalSkill('C')).toBe('C');
    expect(canonicalSkill('C#')).toBe('C#');
  });

  it('compares skills by their standard name', () => {
    expect(normalizeSkill('ReactJS')).toBe(normalizeSkill('React'));
    expect(normalizeSkill('NodeJS')).toBe(normalizeSkill('node.js'));
    expect(normalizeSkill('Java')).not.toBe(normalizeSkill('JavaScript'));
  });

  it('reads an ESCO skills file and the O*NET technology skills file', () => {
    const esco = readSkillFile('conceptType,conceptUri,skillType,reuseLevel,preferredLabel,altLabels,status\nKnowledgeSkillCompetence,http://data.europa.eu/esco/skill/1,knowledge,cross-sector,use spreadsheets software,"spreadsheet software\nuse spreadsheets",released\nKnowledgeSkillCompetence,http://data.europa.eu/esco/skill/2,skill/competence,,old skill,,obsolete\n');
    expect(esco).toEqual({ source: 'esco', rows: [{ name: 'use spreadsheets software', otherNames: ['spreadsheet software', 'use spreadsheets'], group: 'knowledge', sourceId: 'http://data.europa.eu/esco/skill/1' }] });
    const onet = readSkillFile('O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\tHot Technology\tIn Demand\n15-1252.00\tAtlassian JIRA\t43232201\tProject management software\tY\tN\n15-1253.00\tAtlassian JIRA\t43232201\tProject management software\tY\tN\n15-1252.00\tFigma\t43232102\tGraphics software\tY\tN\n');
    expect(onet.source).toBe('onet');
    expect(onet.rows.map((r) => r.name)).toEqual(['Atlassian JIRA', 'Figma']);
    expect(() => readSkillFile('a,b,c\n1,2,3\n')).toThrow(/not an ESCO/);
  });
});
