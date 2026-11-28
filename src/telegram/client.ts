import type { TelegramMessage, InlineKeyboardMarkup } from './types.ts';

export interface TelegramClientTransport {
  sendMessage(chatId: number, text: string, replyToMessageId?: number, replyMarkup?: InlineKeyboardMarkup): Promise<TelegramMessage>;
  editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<boolean>;
  sendPhoto(chatId: number, photoBuffer: Buffer, caption: string, replyToMessageId?: number, replyMarkup?: InlineKeyboardMarkup): Promise<TelegramMessage>;
  downloadFile(fileId: string): Promise<Buffer>;
}

/**
 * Standard implementation communicating via Telegram HTTP Bot API or controlled mock transport.
 */
export class TelegramBotClient {
  private botToken: string;
  private customTransport?: TelegramClientTransport;

  constructor(botToken: string, customTransport?: TelegramClientTransport) {
    this.botToken = botToken;
    this.customTransport = customTransport;
  }

  async sendMessage(
    chatId: number,
    text: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    if (this.customTransport) {
      return this.customTransport.sendMessage(chatId, text, replyToMessageId, replyMarkup);
    }

    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    };
    if (replyToMessageId) body.reply_to_message_id = replyToMessageId;
    if (replyMarkup) body.reply_markup = replyMarkup;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as any;
    if (!json.ok) {
      throw new Error(`Telegram API sendMessage error: ${json.description || 'Unknown error'}`);
    }
    return json.result;
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<boolean> {
    if (this.customTransport) {
      return this.customTransport.editMessageText(chatId, messageId, text, replyMarkup);
    }

    const url = `https://api.telegram.org/bot${this.botToken}/editMessageText`;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
    };
    if (replyMarkup) body.reply_markup = replyMarkup;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as any;
    return Boolean(json.ok);
  }

  async sendPhoto(
    chatId: number,
    photoBuffer: Buffer,
    caption: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    if (this.customTransport) {
      return this.customTransport.sendPhoto(chatId, photoBuffer, caption, replyToMessageId, replyMarkup);
    }

    const url = `https://api.telegram.org/bot${this.botToken}/sendPhoto`;
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', caption);
    formData.append('parse_mode', 'HTML');
    if (replyToMessageId) formData.append('reply_to_message_id', String(replyToMessageId));
    if (replyMarkup) formData.append('reply_markup', JSON.stringify(replyMarkup));
    formData.append('photo', new Blob([photoBuffer], { type: 'image/png' }), 'verification.png');

    const res = await fetch(url, {
      method: 'POST',
      body: formData,
    });

    const json = (await res.json()) as any;
    if (!json.ok) {
      throw new Error(`Telegram API sendPhoto error: ${json.description || 'Unknown error'}`);
    }
    return json.result;
  }

  async downloadFile(fileId: string): Promise<Buffer> {
    if (this.customTransport) {
      return this.customTransport.downloadFile(fileId);
    }

    // Get file path
    const getFileUrl = `https://api.telegram.org/bot${this.botToken}/getFile?file_id=${fileId}`;
    const res = await fetch(getFileUrl);
    const json = (await res.json()) as any;
    if (!json.ok || !json.result?.file_path) {
      throw new Error(`Failed to resolve file path for file_id: ${fileId}`);
    }

    const downloadUrl = `https://api.telegram.org/file/bot${this.botToken}/${json.result.file_path}`;
    const fileRes = await fetch(downloadUrl);
    const arrayBuffer = await fileRes.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}
