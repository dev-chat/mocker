import type * as Slack from '@slack/web-api';
import { createRequire } from 'node:module';
import { vi } from 'vitest';
import { WebService } from './web.service';

type MockWebClient = {
  chat: {
    postMessage: Mock;
    delete: Mock;
    postEphemeral: Mock;
    update: Mock;
  };
  users: { list: Mock };
  conversations: { list: Mock };
  files: { upload: Mock };
};

type WebServicePrivate = WebService & { web: MockWebClient };

type SlackApiError = Error & { data?: { error?: string } };

describe('WebService', () => {
  let webService: WebService;
  let mockWebClient: MockWebClient;

  beforeEach(() => {
    vi.clearAllMocks();
    webService = new WebService();
    mockWebClient = (webService as unknown as WebServicePrivate).web;
  });

  describe('Slack streaming', () => {
    // Bypass the suite's Slack alias to exercise the SDK buffer with mocked API methods.
    const { WebClient } = createRequire(__filename)('@slack/web-api') as typeof Slack;
    const setup = () => {
      const client = new WebClient('test');
      Object.assign(webService, { web: client });
      return client;
    };

    it('broadcasts the existing reply without replacing its streamed text or blocks', async () => {
      const update = vi.spyOn(setup().chat, 'update').mockResolvedValue({ ok: true });
      await webService.broadcastThreadReply('C1', '101.2');
      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: 'C1',
        ts: '101.2',
        reply_broadcast: true,
        attachments: [],
      });
    });

    it('sets and clears loading messages in the same thread', async () => {
      const setStatus = vi.spyOn(setup().assistant.threads, 'setStatus').mockResolvedValue({ ok: true });
      await webService.setThreadStatus('C1', '100.1', 'is thinking…');
      await webService.setThreadStatus('C1', '100.1', '');
      expect(setStatus.mock.calls).toEqual([
        [
          {
            channel_id: 'C1',
            thread_ts: '100.1',
            status: 'is thinking…',
            loading_messages: ['Thinking…', 'Working on a reply…'],
          },
        ],
        [{ channel_id: 'C1', thread_ts: '100.1', status: '', loading_messages: undefined }],
      ]);
    });

    it('logs status failures without blocking cleanup', async () => {
      vi.spyOn(setup().assistant.threads, 'setStatus').mockRejectedValue(new Error('missing_scope'));
      const log = vi.spyOn(webService.logger, 'error');
      await expect(webService.setThreadStatus('C1', '100.1', '')).resolves.toBeUndefined();
      expect(log).toHaveBeenCalled();
    });

    it('targets the requesting user and flushes buffered text on stop', async () => {
      const { chat } = setup();
      const start = vi.spyOn(chat, 'startStream').mockResolvedValue({ ok: true, ts: '101.1' });
      const stop = vi.spyOn(chat, 'stopStream').mockResolvedValue({ ok: true });
      const reply = webService.createReplyStream('C1', '100.1', 'T1', 'U1');
      await reply.append({ markdown_text: 'a'.repeat(63) });
      expect(start).not.toHaveBeenCalled();
      await reply.append({ markdown_text: 'b' });
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'C1',
          thread_ts: '100.1',
          recipient_team_id: 'T1',
          recipient_user_id: 'U1',
          chunks: [{ type: 'markdown_text', text: 'a'.repeat(63) + 'b' }],
        }),
      );
      await reply.append({ markdown_text: ' end' });
      await reply.stop();
      expect(stop).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'C1',
          ts: '101.1',
          chunks: [{ type: 'markdown_text', text: ' end' }],
        }),
      );
    });
  });

  describe('sendMessage', () => {
    it('sends message successfully', async () => {
      const result = { ok: true, ts: '1.1' };
      mockWebClient.chat.postMessage.mockResolvedValue(result);

      await expect(webService.sendMessage('C1', 'hello')).resolves.toEqual(result);
      expect(mockWebClient.chat.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C1', text: 'hello', unfurl_links: false }),
      );
      expect(mockWebClient.chat.postMessage.mock.calls[0][0]).not.toHaveProperty('token');
    });

    it('throws and logs when postMessage fails', async () => {
      const error = new Error('boom');
      (error as SlackApiError).data = { error: 'bad' };
      const loggerSpy = vi.spyOn(webService.logger, 'error');
      mockWebClient.chat.postMessage.mockRejectedValue(error);

      await expect(webService.sendMessage('C1', 'hello')).rejects.toThrow('boom');
      expect(loggerSpy).toHaveBeenCalled();
    });
  });

  describe('deleteMessage', () => {
    it('calls delete API', async () => {
      mockWebClient.chat.delete.mockResolvedValue({ ok: true });

      webService.deleteMessage('C1', '1.23', 'U1');
      await Promise.resolve();

      expect(mockWebClient.chat.delete).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C1', ts: '1.23', token: 'test-user-token' }),
      );
      expect(mockWebClient.chat.delete.mock.calls[0][0]).not.toHaveProperty('as_user');
    });

    it('returns early when retries exceed max', async () => {
      webService.deleteMessage('C1', '1.23', 'U1', 6);
      await Promise.resolve();

      expect(mockWebClient.chat.delete).not.toHaveBeenCalled();
    });

    it('does not retry when message_not_found', async () => {
      const error = new Error('not found');
      (error as SlackApiError).data = { error: 'message_not_found' };
      mockWebClient.chat.delete.mockRejectedValue(error);

      webService.deleteMessage('C1', '1.23', 'U1');
      await Promise.resolve();

      expect(mockWebClient.chat.delete).toHaveBeenCalledTimes(1);
    });

    it('logs and schedules retry for non-message_not_found errors', async () => {
      const loggerSpy = vi.spyOn(webService.logger, 'error');
      const timeoutSpy = vi.spyOn(global, 'setTimeout').mockImplementation(() => 0 as never);
      const error = new Error('rate');
      (error as SlackApiError).data = { error: 'rate_limited' };
      mockWebClient.chat.delete.mockRejectedValue(error);

      webService.deleteMessage('C1', '1.23', 'U1');
      await new Promise((resolve) => setImmediate(resolve));

      expect(loggerSpy).toHaveBeenCalled();
      expect(timeoutSpy).toHaveBeenCalled();
      timeoutSpy.mockRestore();
    });

    it('logs slack api error in successful delete response', async () => {
      const loggerSpy = vi.spyOn(webService.logger, 'error');
      mockWebClient.chat.delete.mockResolvedValue({ ok: false, error: 'cant_delete_message' });

      webService.deleteMessage('C1', '1.23', 'U1');
      await Promise.resolve();

      expect(loggerSpy).toHaveBeenCalled();
    });
  });

  describe('sendEphemeral', () => {
    it('sends ephemeral and returns result', async () => {
      const result = { ok: true };
      mockWebClient.chat.postEphemeral.mockResolvedValue(result);

      await expect(webService.sendEphemeral('C1', 'hello', 'U1')).resolves.toEqual(result);
    });

    it('returns error value on failure', async () => {
      const error = new Error('oops');
      mockWebClient.chat.postEphemeral.mockRejectedValue(error);

      await expect(webService.sendEphemeral('C1', 'hello', 'U1')).resolves.toEqual(error);
    });
  });

  describe('editMessage', () => {
    it('calls update API', async () => {
      mockWebClient.chat.update.mockResolvedValue({ ok: true });

      webService.editMessage('C1', 'updated', '1.23');
      await Promise.resolve();

      expect(mockWebClient.chat.update).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C1', text: 'updated', ts: '1.23' }),
      );
    });
  });

  describe('getAllUsers/getAllChannels', () => {
    it('returns users and channels', async () => {
      mockWebClient.users.list.mockResolvedValue({ ok: true, members: [{ id: 'U1' }] });
      mockWebClient.conversations.list.mockResolvedValue({ ok: true, channels: [{ id: 'C1' }] });

      await expect(webService.getAllUsers()).resolves.toEqual({ ok: true, members: [{ id: 'U1' }] });
      await expect(webService.getAllChannels()).resolves.toEqual({ ok: true, channels: [{ id: 'C1' }] });
    });
  });

  describe('uploadFile', () => {
    it('uploads file', async () => {
      mockWebClient.files.upload.mockResolvedValue({ ok: true });

      webService.uploadFile('C1', 'content', 'title', 'U1');
      await Promise.resolve();

      expect(mockWebClient.files.upload).toHaveBeenCalledWith(
        expect.objectContaining({ channels: 'C1', content: 'content', title: 'title', filetype: 'auto' }),
      );
    });

    it('falls back with not_in_channel message', async () => {
      const error = new Error('upload fail');
      (error as SlackApiError).data = { error: 'not_in_channel' };
      mockWebClient.files.upload.mockRejectedValue(error);
      mockWebClient.chat.postEphemeral.mockResolvedValue({ ok: true });

      webService.uploadFile('C1', 'content', 'title', 'U1');
      await Promise.resolve();
      await Promise.resolve();

      expect(mockWebClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C1', user: 'U1', text: expect.stringContaining("haven't been added") }),
      );
    });

    it('logs if fallback postEphemeral also fails', async () => {
      const loggerSpy = vi.spyOn(webService.logger, 'error');
      const error = new Error('upload fail');
      (error as SlackApiError).data = { error: 'not_in_channel' };
      mockWebClient.files.upload.mockRejectedValue(error);
      mockWebClient.chat.postEphemeral.mockRejectedValue(new Error('fallback fail'));

      webService.uploadFile('C1', 'content', 'title', 'U1');
      await Promise.resolve();
      await Promise.resolve();

      expect(loggerSpy).toHaveBeenCalled();
    });
  });
});
