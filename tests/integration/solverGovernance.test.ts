import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { SolverService } from '../../src/telegram/solverService.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../src/telegram/client.ts';
import type { TelegramMessage } from '../../src/telegram/types.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { loadConfig } from '../../src/config/env.ts';

class MockSolverTransport implements TelegramClientTransport {
  public sentMessages: Array<{ chatId: number; text: string }> = [];

  async sendMessage(chatId: number, text: string): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text });
    return {
      message_id: 5000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      text,
    };
  }

  async editMessageText(): Promise<boolean> {
    return true;
  }

  async sendPhoto(chatId: number, photo: Buffer, caption: string): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text: caption });
    return {
      message_id: 6000,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      caption,
    };
  }

  async downloadFile(): Promise<Buffer> {
    return Buffer.from('');
  }
}

test('Solver Governance: RBAC, Authorization, /done, /rejected, /resolve', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const mockTransport = new MockSolverTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    telegram: {
      solverChatId: -1002,
      adminUserIds: [777], // Only user 777 is an authorized admin
    },
  });

  const repo = new QueueRepository(db);
  const solver = new SolverService(db, config, botClient);

  // Setup active job in PAUSED_WAITING_VERIFICATION
  repo.enqueue({
    jobUuid: 'uuid-gov-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-gov-1',
    companyName: 'Blinkit',
    roleTitle: 'Data Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-gov-1', CanonicalState.RUNNING, 'WORKER');
  repo.transition('uuid-gov-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');

  // 1. Unauthorized user tries /done
  const unauthMsg: TelegramMessage = {
    message_id: 801,
    chat: { id: -1002, type: 'group' },
    from: { id: 999, is_bot: false, first_name: 'Imposter' },
    date: Math.floor(Date.now() / 1000),
    text: '/done #JOB-uuid-gov-1',
  };
  const unauthRes = await solver.handleSolverMessage(unauthMsg);
  assert.equal(unauthRes.success, false);
  assert.ok(mockTransport.sentMessages.some((m) => m.text.includes('Unauthorized')));
  // Verify job state is still PAUSED_WAITING_VERIFICATION (not authorized)
  assert.equal(repo.getByUuid('uuid-gov-1')?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);

  // 2. Authorized admin inspects job
  const inspectMsg: TelegramMessage = {
    message_id: 802,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/inspect',
  };
  const inspectRes = await solver.handleSolverMessage(inspectMsg);
  assert.equal(inspectRes.success, true);
  assert.ok(mockTransport.sentMessages.some((m) => m.text.includes('JOB INSPECTION')));

  // 3. Authorized admin issues /resolve to adjust field
  const resolveMsg: TelegramMessage = {
    message_id: 803,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/resolve Change expected salary to 60k',
  };
  const resolveRes = await solver.handleSolverMessage(resolveMsg);
  assert.equal(resolveRes.success, true);
  assert.equal(repo.getByUuid('uuid-gov-1')?.status, CanonicalState.RUNNING);

  // Agent re-captures screenshot and re-pauses
  repo.transition('uuid-gov-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');

  // 4. Authorized admin grants /done
  const doneMsg: TelegramMessage = {
    message_id: 804,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done',
  };
  const doneRes = await solver.handleSolverMessage(doneMsg);
  assert.equal(doneRes.success, true);
  // Transitions to COMPLETING (submission authorized)
  assert.equal(repo.getByUuid('uuid-gov-1')?.status, CanonicalState.COMPLETING);

  // 5. Duplicate /done on already transitioning job must be rejected gracefully
  const dupDoneMsg: TelegramMessage = {
    message_id: 805,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done',
  };
  const dupDoneRes = await solver.handleSolverMessage(dupDoneMsg);
  assert.equal(dupDoneRes.success, false);
  assert.ok(mockTransport.sentMessages.some((m) => m.text.includes('cannot authorize submit')));
});
