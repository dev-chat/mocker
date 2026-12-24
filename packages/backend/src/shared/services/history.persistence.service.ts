import type { InsertResult } from 'typeorm';
import { getRepository } from 'typeorm';
import { SlackUser } from '../db/models/SlackUser';
import type { EventRequest, SlashCommandRequest } from '../models/slack/slack-models';
import { Message } from '../db/models/Message';
import type { MessageWithName } from '../models/message/message-with-name';
import { logError } from '../logger/error-logging';
import { logger } from '../logger/logger';

export interface HistoryOptions {
  teamId: string;
  channelId: string;
  threadTs?: string;
  maxMessages?: number;
  timeWindowMinutes?: number;
  excludeUserId?: number;
}

export class HistoryPersistenceService {
  private logger = logger.child({ module: 'HistoryPersistenceService' });

  async logHistory(request: EventRequest): Promise<InsertResult | undefined> {
    // This is a bandaid to stop workflows from breaking the service.
    if (typeof request.event.user !== 'string' || request.event.type === 'user_profile_changed') {
      return;
    }

    const user: SlackUser | null = await getRepository(SlackUser).findOne({
      where: {
        slackId: request.event.user,
        teamId: request.team_id,
      },
    });
    if (!user) {
      return;
    }
    const message = new Message();
    message.channel = request.event.channel || request.event.item.channel;
    message.threadTs = request.event.thread_ts || request.event.ts;
    message.teamId = request.team_id;
    message.userId = user;
    message.message = request.event.text;
    return getRepository(Message)
      .insert(message)
      .catch((e) => {
        logError(this.logger, 'Failed to persist message history', e, {
          eventType: request.event.type,
          teamId: request.team_id,
          userId: request.event.user,
          channelId: message.channel,
        });
        throw e;
      });
  }

  async getLastFiveMinutesCount(teamId: string, channelId: string): Promise<number> {
    const query = `
      SELECT COUNT(*) as count
      FROM message 
      WHERE teamId=? AND channel=? AND createdAt >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
    `;
    const result = await getRepository(Message).query(query, [teamId, channelId]);
    return result[0].count;
  }

  async getHistory(request: SlashCommandRequest, isDaily: boolean): Promise<MessageWithName[]> {
    const teamId = request.team_id;
    const channel = request.channel_id;
    const interval = isDaily ? 'INTERVAL 1 DAY' : 'INTERVAL 1 HOUR';
    const query = `
    (
    SELECT message.*, slack_user.name, slack_user.slackId
    FROM message
    INNER JOIN slack_user ON slack_user.id=message.userIdId
    WHERE message.userIdId != 39 AND message.teamId=? AND message.channel=? AND message.message != ''
    ORDER BY message.createdAt DESC
    LIMIT 100
  )
  UNION
  (
    SELECT message.*, slack_user.name, slack_user.slackId
    FROM message
    INNER JOIN slack_user ON slack_user.id=message.userIdId
    WHERE message.userIdId != 39 AND message.teamId=? AND message.channel=? AND message.message != '' AND createdAt >= DATE_SUB(NOW(), ${interval})
    ORDER BY createdAt DESC
  ) ORDER BY createdAt ASC;`;

    return getRepository(Message)
      .query(query, [teamId, channel, teamId, channel])
      .catch((e) => {
        logError(this.logger, 'Failed to retrieve message history', e, {
          teamId,
          channelId: channel,
          isDaily,
        });
        throw e;
      });
  }

  async getLast24HoursForChannel(teamId: string, channelId: string): Promise<MessageWithName[]> {
    const query = `
      SELECT message.*, slack_user.name, slack_user.slackId
      FROM message
      INNER JOIN slack_user ON slack_user.id=message.userIdId
      WHERE message.teamId=? AND message.channel=? AND message.message != ''
        AND message.createdAt >= DATE_SUB(NOW(), INTERVAL 1 DAY)
      ORDER BY message.createdAt ASC`;

    return getRepository(Message)
      .query(query, [teamId, channelId])
      .catch((e) => {
        logError(this.logger, 'Failed to retrieve last 24 hours of message history', e, {
          teamId,
          channelId,
        });
        throw e;
      });
  }

  /**
   * Get history with configurable options.
   * Unlike getHistory(), this method does NOT exclude any users by default,
   * allowing Moonbeam to see its own prior messages for conversational continuity.
   */
  async getHistoryWithOptions(options: HistoryOptions): Promise<MessageWithName[]> {
    const { teamId, channelId, threadTs, maxMessages = 200, timeWindowMinutes = 120, excludeUserId } = options;

    const userFilter = excludeUserId !== undefined ? `AND message.userIdId != ${excludeUserId}` : '';
    const threadFilter = threadTs ? 'AND message.threadTs = ?' : '';
    const params: (string | number)[] = [teamId, channelId];
    if (threadTs) {
      params.push(threadTs);
    }
    params.push(maxMessages, teamId, channelId);
    if (threadTs) {
      params.push(threadTs);
    }
    params.push(timeWindowMinutes);

    const query = `
    (
      SELECT message.*, slack_user.name, slack_user.slackId
      FROM message
      INNER JOIN slack_user ON slack_user.id=message.userIdId
      WHERE message.teamId=? AND message.channel=? ${threadFilter} AND message.message != '' ${userFilter}
      ORDER BY message.createdAt DESC
      LIMIT ?
    )
    UNION
    (
      SELECT message.*, slack_user.name, slack_user.slackId
      FROM message
      INNER JOIN slack_user ON slack_user.id=message.userIdId
      WHERE message.teamId=? AND message.channel=? ${threadFilter} AND message.message != '' ${userFilter}
        AND createdAt >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
      ORDER BY createdAt DESC
    ) ORDER BY createdAt ASC;`;

    return getRepository(Message)
      .query(query, params)
      .catch((e) => {
        logError(this.logger, 'Failed to retrieve message history with options', e, {
          teamId,
          channelId,
          threadTs,
          maxMessages,
          timeWindowMinutes,
          excludeUserId,
        });
        throw e;
      });
  }
}
