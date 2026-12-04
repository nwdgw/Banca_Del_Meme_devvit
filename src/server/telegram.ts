import { reddit } from '@devvit/web/server';
import type {
  OnModActionRequest,
  OnPostDeleteRequest,
} from '@devvit/web/shared';
import type { BotConfig } from './config.js';
import {
  deleteTelegramPost,
  getLatestTelegramPosts,
  getTelegramPost,
  saveTelegramPost,
} from './models.js';
import { normalizePostId, toFullPostId } from './utils.js';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeChannel(raw: string): string {
  const trimmed = raw.trim();
  const tmeMatch = /^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{3,})$/i.exec(trimmed);
  if (tmeMatch) {
    return `@${tmeMatch[1]}`;
  }
  return trimmed;
}

async function callTelegram(
  token: string,
  method: 'sendPhoto' | 'sendMessage' | 'deleteMessage',
  payload: Record<string, unknown>
): Promise<{ ok: boolean; result?: { message_id?: number }; description?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: { message_id?: number };
    description?: string;
  };
  if (!res.ok || !body.ok) {
    console.error(
      `[telegram] ${method} fallito (HTTP ${res.status}): ${body.description ?? 'nessun dettaglio'}`
    );
    return { ok: false, description: body.description };
  }
  return { ok: true, result: body.result };
}

export async function postTelegram(
  postId: string,
  permalink: string,
  rawTitle: string,
  url: string,
  domain: string,
  cfg: BotConfig
): Promise<void> {
  const channel = normalizeChannel(cfg.TG_CHANNEL);
  if (!cfg.TG_TOKEN || !channel) {
    console.log(
      `[telegram] skip post ${postId}: tgToken=${cfg.TG_TOKEN ? 'presente' : 'MANCANTE'}, tgChannel=${channel || 'MANCANTE'}`
    );
    return;
  }

  const link = `https://reddit.com${encodeURI(permalink)}`;
  let title = escapeHtml(rawTitle || '');
  if (title.length <= 3) {
    title = 'Titolo: ' + title;
  }
  const text = `<a href='${link}'>${title}</a>`;

  const ext = url.split('.').pop()?.toLowerCase() ?? '';
  const isImage =
    domain === 'i.redd.it' || ext === 'png' || ext === 'jpg' || ext === 'jpeg';

  let msgId: number | undefined;
  try {
    if (isImage) {
      const photoRes = await callTelegram(cfg.TG_TOKEN, 'sendPhoto', {
        chat_id: channel,
        parse_mode: 'HTML',
        caption: text,
        photo: url,
      });
      if (photoRes.ok && photoRes.result?.message_id) {
        msgId = photoRes.result.message_id;
      }
    }

    if (!msgId) {
      const msgRes = await callTelegram(cfg.TG_TOKEN, 'sendMessage', {
        chat_id: channel,
        parse_mode: 'HTML',
        text,
      });
      if (msgRes.ok && msgRes.result?.message_id) {
        msgId = msgRes.result.message_id;
      }
    }
  } catch (err) {
    console.error(
      `[telegram] errore fetch per post ${postId}:`,
      err instanceof Error ? err.message : String(err)
    );
  }

  if (msgId) {
    console.log(`[telegram] post ${postId} inviato su ${channel} (msg ${msgId})`);
    await saveTelegramPost(postId, String(msgId));
  } else {
    await saveTelegramPost(postId, null);
  }
}

export async function deleteTelegramMessageForPost(
  rawPostId: string,
  cfg: BotConfig,
  reason: string
): Promise<void> {
  const postId = normalizePostId(rawPostId);
  const tid = await getTelegramPost(postId);
  if (!tid) {
    console.log(
      `[telegram] skip delete post ${postId} (${reason}): nessun message_id salvato`
    );
    return;
  }

  const channel = normalizeChannel(cfg.TG_CHANNEL);
  if (!cfg.TG_TOKEN || !channel) {
    console.log(
      `[telegram] skip delete post ${postId} (${reason}): tgToken=${cfg.TG_TOKEN ? 'presente' : 'MANCANTE'}, tgChannel=${channel || 'MANCANTE'}`
    );
    return;
  }

  try {
    const res = await callTelegram(cfg.TG_TOKEN, 'deleteMessage', {
      chat_id: channel,
      message_id: Number(tid),
    });
    if (res.ok) {
      console.log(
        `[telegram] messaggio ${tid} eliminato da ${channel} per post ${postId} (${reason})`
      );
      await deleteTelegramPost(postId);
    } else if (
      res.description?.toLowerCase().includes('message to delete not found')
    ) {
      await deleteTelegramPost(postId);
    }
  } catch (err) {
    console.error(
      `[telegram] errore deleteMessage per post ${postId}:`,
      err instanceof Error ? err.message : String(err)
    );
  }
}

export async function handlePostDelete(
  event: OnPostDeleteRequest,
  cfg: BotConfig
): Promise<void> {
  if (!event.postId) return;
  await deleteTelegramMessageForPost(
    event.postId,
    cfg,
    `onPostDelete:${event.source}:${event.reason}`
  );
}

export async function handleModAction(
  event: OnModActionRequest,
  cfg: BotConfig
): Promise<void> {
  const action = (event.action ?? '').toLowerCase();
  if (
    action !== 'removelink' &&
    action !== 'spamlink' &&
    action !== 'remove_post' &&
    action !== 'spam_post'
  ) {
    return;
  }
  const rawPostId = event.targetPost?.id;
  if (!rawPostId) return;
  await deleteTelegramMessageForPost(
    rawPostId,
    cfg,
    `onModAction:${action}`
  );
}

export async function cleanRemovedTelegram(cfg: BotConfig): Promise<void> {
  const channel = normalizeChannel(cfg.TG_CHANNEL);
  if (!cfg.TG_TOKEN || !channel) {
    return;
  }
  const latest = await getLatestTelegramPosts(8);
  for (const row of latest) {
    let isGone = false;
    try {
      const post = await reddit.getPostById(toFullPostId(row.rid));
      isGone = Boolean(
        post.removedByCategory ||
          post.removed ||
          post.spam ||
          post.authorName === '[deleted]'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('no post ')) {
        isGone = true;
      } else {
        console.error(
          `[telegram] errore getPostById per post ${row.rid}:`,
          msg
        );
      }
    }

    if (isGone) {
      await deleteTelegramMessageForPost(row.rid, cfg, 'scheduler-fallback');
    }
  }
}
