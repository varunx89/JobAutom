import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseApplyitCommand,
  parseSingleJobSection,
  segmentMultiJobMessage,
  disambiguateJobPost,
} from '../../src/telegram/parser.ts';

test('Parser: /applyit Command Grammar Parsing', () => {
  // Basic trigger
  const cmd1 = parseApplyitCommand('/applyit');
  assert.equal(cmd1.subIndex, undefined);
  assert.equal(cmd1.force, false);
  assert.equal(cmd1.customNotes, undefined);

  // Positional index and flags
  const cmd2 = parseApplyitCommand('/applyit 2 --template software_engineer --model pro --force');
  assert.equal(cmd2.subIndex, 2);
  assert.equal(cmd2.templateOverride, 'software_engineer');
  assert.equal(cmd2.modelTier, 'pro');
  assert.equal(cmd2.force, true);

  // Quoted role selector
  const cmd3 = parseApplyitCommand('/applyit --role "Full Stack Developer"');
  assert.equal(cmd3.roleFilter, 'Full Stack Developer');

  // Custom freeform notes after '-- '
  const cmd4 = parseApplyitCommand('/applyit #3 -- Emphasize my experience with Kubernetes and distributed systems.');
  assert.equal(cmd4.subIndex, 3);
  assert.equal(cmd4.customNotes, 'Emphasize my experience with Kubernetes and distributed systems.');
});

test('Parser: Single Job Referral Alert Parsing', () => {
  const post = `
🚨 Referral Alert 🚨

Company - Staqu Technologies
Role - HR Intern
Batch - 2024/2025/2026/2027
Stipend - 25,000 - 40,000/month
Location - Gurgaon

How to Apply:
Interested candidates can share their resumes at: rashi.goswami@staqu.com
`;

  const parsed = parseSingleJobSection(post);
  assert.equal(parsed.company, 'Staqu Technologies');
  assert.equal(parsed.role, 'HR Intern');
  assert.deepEqual(parsed.batch, ['2024', '2025', '2026', '2027']);
  assert.equal(parsed.compensation, '25,000 - 40,000/month');
  assert.equal(parsed.location, 'Gurgaon');
  assert.equal(parsed.applyEmail, 'rashi.goswami@staqu.com');
  assert.equal(parsed.applyUrl, undefined);
});

test('Parser: Google Forms Job Parsing', () => {
  const post = `
Company - Eternal Blinkit
Role - Data Analyst
Location - Gurgaon
Apply link: https://docs.google.com/forms/d/e/1FAIpQLSdY6Nk6y9g1z5JZpO-275Nos0kcpvJ6aigrxk25j9z4YG9BvA/viewform
`;

  const parsed = parseSingleJobSection(post);
  assert.equal(parsed.company, 'Eternal Blinkit');
  assert.equal(parsed.role, 'Data Analyst');
  assert.equal(
    parsed.applyUrl,
    'https://docs.google.com/forms/d/e/1FAIpQLSdY6Nk6y9g1z5JZpO-275Nos0kcpvJ6aigrxk25j9z4YG9BvA/viewform'
  );
});

test('Parser: Multi-Job Numbered Segmentation and Disambiguation', () => {
  const multiPost = `
4) Company - Beroe
Role - Data Analytics Intern
Location - Noida
How to Apply: Send resume to smitha@beroe-inc.com

5) Company - AtmousMind Technologies
Role - AI Engineering Intern
Location - Bengaluru
How to Apply: Email to vaibhav@atmousmind.com

6) Company - Hanging Panda
Role - Python Developer Intern
Location - Remote
How to Apply: Send to hr@hangingpanda.com
`;

  const segments = segmentMultiJobMessage(multiPost);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].index, 4);
  assert.equal(segments[0].company, 'Beroe');
  assert.equal(segments[1].index, 5);
  assert.equal(segments[1].company, 'AtmousMind Technologies');
  assert.equal(segments[2].index, 6);
  assert.equal(segments[2].company, 'Hanging Panda');

  // Disambiguation without index -> Must require choice
  const noIndexCmd = parseApplyitCommand('/applyit');
  const res1 = disambiguateJobPost(multiPost, noIndexCmd);
  assert.equal(res1.isMultiJob, true);
  assert.equal(res1.needsUserChoice, true);
  assert.equal(res1.totalJobsFound, 3);

  // Disambiguation with index 5 -> Resolved to AtmousMind
  const withIndexCmd = parseApplyitCommand('/applyit 5');
  const res2 = disambiguateJobPost(multiPost, withIndexCmd);
  assert.equal(res2.isMultiJob, true);
  assert.equal(res2.needsUserChoice, false);
  assert.equal(res2.selectedJob?.company, 'AtmousMind Technologies');

  // Disambiguation with role filter -> Resolved to Python Developer
  const withRoleCmd = parseApplyitCommand('/applyit --role "Python"');
  const res3 = disambiguateJobPost(multiPost, withRoleCmd);
  assert.equal(res3.needsUserChoice, false);
  assert.equal(res3.selectedJob?.company, 'Hanging Panda');
});
