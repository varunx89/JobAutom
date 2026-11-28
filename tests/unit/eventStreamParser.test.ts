import test from 'node:test';
import assert from 'node:assert/strict';
import { EventStreamParser } from '../../src/worker/eventStreamParser.ts';

test('EventStreamParser: Parsing Real-Time Agent Stream Tokens', () => {
  const parser = new EventStreamParser();

  const progressEvents: string[] = [];
  let checkpointTriggered = false;
  let completedTriggered = false;
  let fatalError: string | null = null;

  parser.on('progress', (msg) => progressEvents.push(msg));
  parser.on('checkpoint', () => { checkpointTriggered = true; });
  parser.on('completed', () => { completedTriggered = true; });
  parser.on('fatal_error', (reason) => { fatalError = reason; });

  // Stream chunks with progress, checkpoint, and log lines
  parser.processChunk('Starting agent reasoning...\n');
  parser.processChunk('[[JOB_PROGRESS: Analyzing job description and company background]]\n');
  parser.processChunk('Parsed role: Data Analyst\n');
  parser.processChunk('[[JOB_PROGRESS: Tailoring resume via agenticleaf]]\n');
  parser.processChunk('Full page screenshot captured.\n');
  parser.processChunk('[[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]\n');

  assert.equal(progressEvents.length, 2);
  assert.equal(progressEvents[0], 'Analyzing job description and company background');
  assert.equal(progressEvents[1], 'Tailoring resume via agenticleaf');
  assert.equal(checkpointTriggered, true);
  assert.equal(completedTriggered, false);

  // Submit approved, emit completed
  parser.processChunk('[[JOB_COMPLETED_SUCCESSFULLY]]\n');
  assert.equal(completedTriggered, true);
});

test('EventStreamParser: Partial Multiline Chunk Buffering', () => {
  const parser = new EventStreamParser();
  const progressEvents: string[] = [];
  parser.on('progress', (msg) => progressEvents.push(msg));

  // Token split across two chunks
  parser.processChunk('[[JOB_PROGR');
  assert.equal(progressEvents.length, 0);

  parser.processChunk('ESS: Resume Compiled Successfully]]\n');
  assert.equal(progressEvents.length, 1);
  assert.equal(progressEvents[0], 'Resume Compiled Successfully');
});
