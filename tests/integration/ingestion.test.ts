import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { IngestionService } from '../../src/telegram/ingestionService.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../src/telegram/client.ts';
import type { TelegramMessage, InlineKeyboardMarkup } from '../../src/telegram/types.ts';
import { loadConfig } from '../../src/config/env.ts';

class MockTelegramTransport implements TelegramClientTransport {
  public sentMessages: Array<{ chatId: number; text: string; replyToMessageId?: number; replyMarkup?: InlineKeyboardMarkup }> = [];
  public editedMessages: Array<{ chatId: number; messageId: number; text: string }> = [];

  async sendMessage(chatId: number, text: string, replyToMessageId?: number, replyMarkup?: InlineKeyboardMarkup): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text, replyToMessageId, replyMarkup });
    return {
      message_id: 1000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      text,
    };
  }

  async editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<boolean> {
    this.editedMessages.push({ chatId, messageId, text });
    return true;
  }

  async sendPhoto(chatId: number, photoBuffer: Buffer, caption: string): Promise<TelegramMessage> {
    return {
      message_id: 9999,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      caption,
    };
  }

  async downloadFile(fileId: string): Promise<Buffer> {
    return Buffer.from('%PDF-1.4\nValid PDF Dummy Content');
  }
}

test('Ingestion Service: End-to-End Ingestion Workflow with Mock API', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const mockTransport = new MockTelegramTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    telegram: {
      ingestionBotToken: 'mock_token',
      solverBotToken: 'mock_solver',
      primaryChatId: -1001,
      solverChatId: -1002,
      adminUserIds: [501, 502], // 501 and 502 are authorized
    },
  });

  const ingestion = new IngestionService(db, config, botClient);

  // 1. Send parent job post in group (cached automatically)
  const jobPostMsg: TelegramMessage = {
    message_id: 200,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: `
🚨 Referral Alert 🚨
Company - Staqu Technologies
Role - HR Intern
Batch - 2024/2025/2026
Stipend - 30,000/month
Location - Gurgaon
How to Apply: rashi.goswami@staqu.com
`,
  };
  await ingestion.handleIncomingMessage(jobPostMsg);

  // 2. Unauthorized user tries /applyit
  const unauthorizedReply: TelegramMessage = {
    message_id: 201,
    chat: { id: -1001, type: 'group' },
    from: { id: 999, is_bot: false, first_name: 'Stranger' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  };
  const unauthRes = await ingestion.handleIncomingMessage(unauthorizedReply);
  assert.equal(unauthRes.status, 'UNAUTHORIZED');
  assert.ok(mockTransport.sentMessages.some((m) => m.text.includes('Access Denied')));

  // 3. Authorized user replies /applyit
  const authorizedReply: TelegramMessage = {
    message_id: 202,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'AuthorizedApplicant' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit -- Emphasize talent acquisition background',
    reply_to_message: jobPostMsg,
  };
  const authRes = await ingestion.handleIncomingMessage(authorizedReply);
  assert.equal(authRes.status, 'ENQUEUED');
  assert.ok(authRes.jobUuid);

  // Confirm ticket card was sent
  const lastMsg = mockTransport.sentMessages[mockTransport.sentMessages.length - 1];
  assert.ok(lastMsg.text.includes('APPLICATION ENQUEUED'));
  assert.ok(lastMsg.text.includes('Staqu Technologies — HR Intern'));

  // 4. Duplicate trigger attempt by same applicant
  const duplicateReply: TelegramMessage = {
    message_id: 203,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'AuthorizedApplicant' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  };
  const dupRes = await ingestion.handleIncomingMessage(duplicateReply);
  assert.equal(dupRes.status, 'DUPLICATE');
  const dupAlert = mockTransport.sentMessages[mockTransport.sentMessages.length - 1];
  assert.ok(dupAlert.text.includes('Job Already Tracked'));
});

test('Ingestion Service: Multi-Job Post Triggers Disambiguation Keyboard', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const mockTransport = new MockTelegramTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    telegram: {
      ingestionBotToken: 'mock_token',
      solverBotToken: 'mock_solver',
      primaryChatId: -1001,
      solverChatId: -1002,
      adminUserIds: [501],
    },
  });

  const ingestion = new IngestionService(db, config, botClient);

  const multiJobPostMsg: TelegramMessage = {
    message_id: 300,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: `
1) Company - Beroe
Role - Data Analytics Intern
How to Apply: hr@beroe.com

2) Company - AtmousMind
Role - AI Intern
How to Apply: hr@atmousmind.com
`,
  };
  await ingestion.handleIncomingMessage(multiJobPostMsg);

  // User replies /applyit without specifying which job
  const replyMsg: TelegramMessage = {
    message_id: 301,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'User' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: multiJobPostMsg,
  };

  const res = await ingestion.handleIncomingMessage(replyMsg);
  assert.equal(res.status, 'DISAMBIGUATION_REQUIRED');

  const disambigMsg = mockTransport.sentMessages[mockTransport.sentMessages.length - 1];
  assert.ok(disambigMsg.text.includes('MULTIPLE JOBS DETECTED'));
  assert.ok(disambigMsg.replyMarkup?.inline_keyboard);
  assert.equal(disambigMsg.replyMarkup.inline_keyboard.length > 0, true);
});
