import { reddit, redis } from '@devvit/web/server';
import type {
  OnCommentCreateRequest,
  OnCommentUpdateRequest,
} from '@devvit/web/shared';
import type { BotConfig } from './config.js';
import { helpDict } from './help_info.js';
import * as message from './message.js';
import {
  KEYS,
  acquireCommentLock,
  canSendRootWarning,
  createInvestment,
  createInvestor,
  deleteInvestPrompt,
  getActiveInvestmentsForUser,
  getBuyable,
  getCommentState,
  getInvestPrompt,
  getInvestor,
  getInvestorNetworth,
  getMarketStats,
  getPostInvestments,
  getTopInvestors,
  refreshLeaderboardScore,
  releaseCommentLock,
  saveCommentState,
  saveInvestPrompt,
  saveInvestment,
  saveInvestor,
  type CommentStateRecord,
  type InvestorRecord,
} from './models.js';
import { deleteTelegramMessageForPost } from './telegram.js';
import {
  getDeployDate,
  normalizeCommentId,
  normalizePostId,
  toFullCommentId,
  toFullPostId,
} from './utils.js';

const MULTIPLIERS: Record<string, number | '%'> = {
  k: 1e3,
  m: 1e6,
  b: 1e9,
  t: 1e12,
  quad: 1e15,
  quin: 1e18,
  q: 1e15,
  '%': '%',
};

const HELP_ALIASES: Record<string, string> = {
  active: 'attivi',
  bilancio: 'saldo',
  balance: 'saldo',
  broke: 'bancarotta',
  create: 'crea',
  help: 'aiuto',
  invest: 'investi',
  allin: 'investitutto',
  market: 'mercato',
  sell: 'vendi',
  version: 'versione',
  notifiche: 'aggiornami',
  notify: 'aggiornami',
};

const ROOT_COMMAND_WORDS = new Set([
  'attivi',
  'active',
  'saldo',
  'bilancio',
  'balance',
  'bancarotta',
  'broke',
  'crea',
  'create',
  'aiuto',
  'help',
  'investi',
  'invest',
  'investitutto',
  'allin',
  'mercato',
  'market',
  'top',
  'versione',
  'version',
  'template',
  'vendi',
  'sell',
  'aggiornami',
  'notifiche',
  'notify',
]);

type ParsedCommand =
  | { kind: 'ignora' }
  | { kind: 'attivi' }
  | { kind: 'saldo' }
  | { kind: 'bancarotta' }
  | { kind: 'crea' }
  | { kind: 'mercato' }
  | { kind: 'top' }
  | { kind: 'versione' }
  | { kind: 'vendi' }
  | { kind: 'aggiornami'; mode?: 'on' | 'off' }
  | { kind: 'investitutto' }
  | { kind: 'investi_prompt' }
  | { kind: 'investi'; rawAmount: string; rawSuffix?: string }
  | { kind: 'aiuto'; topic?: string }
  | { kind: 'template'; rawUrl: string }
  | { kind: 'rimuovi'; rule: string };

function toEpochSeconds(raw: string | number | Date | undefined): number {
  if (raw === undefined || raw === null) {
    return Math.floor(Date.now() / 1000);
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return Math.floor(Date.now() / 1000);
    return raw < 1e12 ? Math.floor(raw) : Math.floor(raw / 1000);
  }
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function cleanLine(rawLine: string): string {
  let line = rawLine.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!line || line.startsWith('>')) {
    return '';
  }
  line = line.replace(/^[*_`~]+/, '').replace(/[*_`~]+$/, '').trim();
  return line.replace(/\s+/g, ' ');
}

function parseCommand(body: string): ParsedCommand | null {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = cleanLine(rawLine);
    if (!line || !line.startsWith('!')) continue;

    if (/^!\s*(?:ignora|ignore)$/i.test(line)) {
      return { kind: 'ignora' };
    }
    if (/^!\s*(?:attivi|active)$/i.test(line)) {
      return { kind: 'attivi' };
    }
    if (/^!\s*(?:saldo|bilancio|balance)$/i.test(line)) {
      return { kind: 'saldo' };
    }
    if (/^!\s*(?:bancarotta|broke)$/i.test(line)) {
      return { kind: 'bancarotta' };
    }
    if (/^!\s*(?:crea|create)$/i.test(line)) {
      return { kind: 'crea' };
    }
    if (/^!\s*(?:mercato|market)$/i.test(line)) {
      return { kind: 'mercato' };
    }
    if (/^!\s*top$/i.test(line)) {
      return { kind: 'top' };
    }
    if (/^!\s*(?:versione|version)$/i.test(line)) {
      return { kind: 'versione' };
    }
    if (/^!\s*(?:vendi|sell)$/i.test(line)) {
      return { kind: 'vendi' };
    }
    if (/^!\s*(?:investitutto|all[\s-]*in)$/i.test(line)) {
      return { kind: 'investitutto' };
    }
    if (/^!\s*(?:investi|invest)\s*(?:tutto|all|all[\s-]*in|max)$/i.test(line)) {
      return { kind: 'investitutto' };
    }
    if (/^!\s*(?:investi|invest)$/i.test(line)) {
      return { kind: 'investi_prompt' };
    }

    const notifyMatch =
      /^!\s*(?:aggiornami|notifiche|notify)(?:\s+(on|off|attiva|disattiva|si|sì|no))?$/i.exec(
        line
      );
    if (notifyMatch) {
      const arg = notifyMatch[1]?.toLowerCase();
      const mode: 'on' | 'off' | undefined =
        arg === 'on' || arg === 'attiva' || arg === 'si' || arg === 'sì'
          ? 'on'
          : arg === 'off' || arg === 'disattiva' || arg === 'no'
            ? 'off'
            : undefined;
      return { kind: 'aggiornami', mode };
    }

    const helpMatch = /^!\s*(?:aiuto|help)(?:\s+!?\s*([a-zA-Z]+))?$/i.exec(line);
    if (helpMatch) {
      return { kind: 'aiuto', topic: helpMatch[1] };
    }

    const investMatch =
      /^!\s*(?:investi|invest)\s*([0-9][0-9.,]*)\s*(quin|quad|k|m|b|t|q|%)?(?:\s|$)/i.exec(
        line
      );
    if (investMatch) {
      return {
        kind: 'investi',
        rawAmount: investMatch[1],
        rawSuffix: investMatch[2],
      };
    }

    const templateMatch =
      /^!\s*template\s+(?:\[[^\]]*\]\()?(https?:\/\/[^\s)>\]]+)\)?$/i.exec(
        line
      );
    if (templateMatch) {
      return { kind: 'template', rawUrl: templateMatch[1] };
    }

    const rimuoviMatch = /^!\s*rimuovi\s+(\d+)$/i.exec(line);
    if (rimuoviMatch) {
      return { kind: 'rimuovi', rule: rimuoviMatch[1] };
    }
  }
  return null;
}

function parsePromptReplyAmount(body: string): ParsedCommand | null {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = cleanLine(rawLine);
    if (!line) continue;
    if (/^(?:tutto|all|all[\s-]*in|max)$/i.test(line)) {
      return { kind: 'investitutto' };
    }
    const amtMatch =
      /^([0-9][0-9.,]*)\s*(quin|quad|k|m|b|t|q|%)?(?:\s|$)/i.exec(line);
    if (amtMatch) {
      return {
        kind: 'investi',
        rawAmount: amtMatch[1],
        rawSuffix: amtMatch[2],
      };
    }
    break;
  }
  return null;
}

function isLikelyRootBotCommand(body: string): boolean {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = cleanLine(rawLine);
    if (!line || !line.startsWith('!')) continue;
    const match = /^!\s*([a-zA-Z]+)/.exec(line);
    if (match && ROOT_COMMAND_WORDS.has(match[1].toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Supporta formati italiani ed internazionali:
 * - "1.000,50" -> 1000.50
 * - "1,000.50" -> 1000.50
 * - "1.000" / "1.000.000" -> 1000 / 1000000
 * - "1,000" / "1,000,000" -> 1000 / 1000000
 * - "1000,50" / "1,5" / "1.5" -> 1000.5 / 1.5 / 1.5
 */
export function parseLocalizedNumber(raw: string): number | null {
  const s = raw.trim();
  if (!/^[0-9][0-9.,]*$/.test(s)) {
    return null;
  }
  if (s.endsWith('.') || s.endsWith(',')) {
    return null;
  }

  const hasDot = s.includes('.');
  const hasComma = s.includes(',');

  let normalized: string;
  if (hasDot && hasComma) {
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastComma > lastDot) {
      const intPart = s.slice(0, lastComma);
      const fracPart = s.slice(lastComma + 1);
      if (intPart.includes(',') || !/^\d+$/.test(fracPart)) return null;
      if (!/^\d{1,3}(\.\d{3})+$/.test(intPart) && intPart.includes('.')) {
        return null;
      }
      normalized = `${intPart.replace(/\./g, '')}.${fracPart}`;
    } else {
      const intPart = s.slice(0, lastDot);
      const fracPart = s.slice(lastDot + 1);
      if (intPart.includes('.') || !/^\d+$/.test(fracPart)) return null;
      if (!/^\d{1,3}(,\d{3})+$/.test(intPart) && intPart.includes(',')) {
        return null;
      }
      normalized = `${intPart.replace(/,/g, '')}.${fracPart}`;
    }
  } else if (hasDot) {
    const dotCount = (s.match(/\./g) ?? []).length;
    if (dotCount > 1) {
      if (!/^\d{1,3}(\.\d{3})+$/.test(s)) return null;
      normalized = s.replace(/\./g, '');
    } else if (/^[1-9]\d{0,2}\.\d{3}$/.test(s)) {
      normalized = s.replace(/\./g, '');
    } else {
      normalized = s;
    }
  } else if (hasComma) {
    const commaCount = (s.match(/,/g) ?? []).length;
    if (commaCount > 1) {
      if (!/^\d{1,3}(,\d{3})+$/.test(s)) return null;
      normalized = s.replace(/,/g, '');
    } else if (/^[1-9]\d{0,2},\d{3}$/.test(s)) {
      normalized = s.replace(/,/g, '');
    } else {
      normalized = s.replace(',', '.');
    }
  } else {
    normalized = s;
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function normalizeTemplateUrl(raw: string): string | null {
  const candidate = raw.trim();
  if (/[\s()<>[\]]/.test(candidate)) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function replyOrEditBotComment(
  commentId: string,
  text: string,
  cfg: BotConfig,
  prevReplyId?: string
): Promise<string> {
  if (!cfg.POST_TO_REDDIT) {
    return '0';
  }
  if (prevReplyId && prevReplyId !== '0') {
    try {
      const existingReply = await reddit.getCommentById(
        toFullCommentId(prevReplyId)
      );
      if (existingReply && !existingReply.removed) {
        await existingReply.edit({ text });
        return normalizeCommentId(existingReply.id);
      }
    } catch {
      // Fallback: pubblica nuova risposta se la precedente non è più modificabile
    }
  }
  const reply = await reddit.submitComment({
    id: toFullCommentId(commentId),
    text,
  });
  return normalizeCommentId(reply.id);
}

async function ensureInvestor(
  authorName: string,
  startingBalance: number
): Promise<{ investor: InvestorRecord; justCreated: boolean }> {
  const existing = await getInvestor(authorName);
  if (existing) {
    return { investor: existing, justCreated: false };
  }
  const created = await createInvestor(authorName, startingBalance);
  return { investor: created, justCreated: true };
}

function withCreatedBanner(
  justCreated: boolean,
  authorName: string,
  startingBalance: number,
  body: string
): string {
  if (!justCreated) return body;
  return `${message.modifyCreateBanner(authorName, startingBalance)}\n\n${body}`;
}

interface CommentEventInput {
  commentId: string;
  parentId: string;
  postId: string;
  authorName: string;
  body: string;
  createdAt: string | number | Date | undefined;
  deleted?: boolean;
  spam?: boolean;
  isUpdate: boolean;
  previousBody?: string;
}

async function processCommentEvent(
  input: CommentEventInput,
  cfg: BotConfig
): Promise<void> {
  const commentId = normalizeCommentId(input.commentId);
  const postId = normalizePostId(input.postId);
  const authorName = input.authorName;

  if (!commentId || !postId || !authorName) return;
  if (input.deleted || input.spam) return;

  const trimmedBody = input.body.trim();
  if (!trimmedBody) return;
  if (
    input.isUpdate &&
    input.previousBody !== undefined &&
    trimmedBody === input.previousBody.trim()
  ) {
    return;
  }

  // Ignora commenti inviati dal bot stesso
  const appUsername = await reddit
    .getAppUser()
    .then((u) => u?.username ?? '')
    .catch(() => '');
  if (appUsername && authorName.toLowerCase() === appUsername.toLowerCase()) {
    return;
  }

  // Ignora commenti più vecchi di 15 minuti (impedisce abusi modificando vecchi commenti)
  const createdAtSec = toEpochSeconds(input.createdAt);
  if (Math.floor(Date.now() / 1000) - createdAtSec > 900) {
    return;
  }

  // Lock atomico per evitare doppie esecuzioni concorrenti tra create e update
  const locked = await acquireCommentLock(commentId);
  if (!locked) {
    return;
  }

  try {
    // 1. Commento root sotto al post: avvisa gentilmente se contiene un comando noto
    if (!input.parentId || !input.parentId.startsWith('t1_')) {
      if (!isLikelyRootBotCommand(trimmedBody)) {
        return;
      }
      if (cfg.CLOSED || cfg.MAINTENANCE || !cfg.POST_TO_REDDIT) {
        return;
      }
      const prevState = await getCommentState(commentId);
      if (prevState) {
        return;
      }
      const buyable = await getBuyable(postId);
      const hasPinnedReply = Boolean(buyable?.response && buyable.response !== '0');
      if (!hasPinnedReply) {
        const post = await reddit.getPostById(toFullPostId(postId)).catch(() => null);
        const isHighlighted = post
          ? await post.isHighlighted().catch(() => false)
          : false;
        if (
          !post ||
          post.removed ||
          post.isStickied() ||
          Boolean(post.distinguishedBy) ||
          isHighlighted
        ) {
          return;
        }
      }
      const allowed = await canSendRootWarning(postId, authorName);
      if (!allowed) {
        return;
      }

      const subredditName = cfg.SUBREDDITS[0] || 'BancaDelMeme';
      const pinnedUrl = hasPinnedReply
        ? `/r/${subredditName}/comments/${postId}/_/${buyable!.response}`
        : undefined;
      const replyId = await replyOrEditBotComment(
        commentId,
        message.rootCommandWarning(pinnedUrl),
        cfg
      );
      await saveCommentState(commentId, {
        status: 'ok',
        replyId,
        attempts: 1,
        lastReplyKind: 'root_warn',
      });
      return;
    }

    // 2. Risposta a un commento: verifica che il genitore appartenga al bot
    const parentCommentId = normalizeCommentId(input.parentId);
    const parentComment = await reddit
      .getCommentById(toFullCommentId(parentCommentId))
      .catch(() => null);
    if (
      !parentComment ||
      (appUsername &&
        parentComment.authorName.toLowerCase() !== appUsername.toLowerCase())
    ) {
      return;
    }

    // Controllo stato anti-abuso per commenti già elaborati / troppi edit
    const prevState: CommentStateRecord | null = await getCommentState(commentId);
    if (prevState?.status === 'ok') {
      return;
    }
    if (prevState && prevState.attempts >= 3) {
      return;
    }

    const respond = async (
      text: string,
      status: 'ok' | 'error',
      replyKind: string
    ): Promise<string> => {
      if (
        prevState &&
        replyKind === 'unknown' &&
        prevState.lastReplyKind === 'unknown' &&
        prevState.replyId !== '0'
      ) {
        await saveCommentState(commentId, {
          status,
          replyId: prevState.replyId,
          attempts: prevState.attempts + 1,
          lastReplyKind: replyKind,
        });
        return prevState.replyId;
      }
      const replyId = await replyOrEditBotComment(
        commentId,
        text,
        cfg,
        prevState?.replyId
      );
      await saveCommentState(commentId, {
        status,
        replyId,
        attempts: (prevState?.attempts ?? 0) + 1,
        lastReplyKind: replyKind,
      });
      return replyId;
    };

    if (cfg.MAINTENANCE) {
      await respond(message.MAINTENANCE_ORG, 'error', 'maintenance');
      return;
    }

    let cmd = parseCommand(trimmedBody);
    let activePromptUserCommentId: string | undefined;

    // Se sta rispondendo al prompt "Quanto vuoi investire?" dello stesso autore
    const promptInfo = await getInvestPrompt(parentCommentId);
    if (
      !cmd &&
      promptInfo &&
      promptInfo.authorName.toLowerCase() === authorName.toLowerCase() &&
      promptInfo.postId === postId
    ) {
      cmd = parsePromptReplyAmount(trimmedBody);
      if (cmd) {
        activePromptUserCommentId = promptInfo.userCommentId;
      }
    }

    if (!cmd) {
      await respond(message.cmdSconosciuto(), 'error', 'unknown');
      return;
    }

    switch (cmd.kind) {
      case 'ignora': {
        await saveCommentState(commentId, {
          status: 'ok',
          replyId: prevState?.replyId ?? '0',
          attempts: (prevState?.attempts ?? 0) + 1,
          lastReplyKind: 'ignora',
        });
        return;
      }

      case 'aiuto': {
        if (!cmd.topic) {
          await respond(message.HELP_ORG, 'ok', 'aiuto');
          return;
        }
        const rawKey = cmd.topic.trim().toLowerCase();
        const key = HELP_ALIASES[rawKey] ?? rawKey;
        const helpMsg =
          `COMMAND \`!${key}\`` +
          (helpDict[key] ??
            'Comando non trovato, assicurati di averlo scritto correttamente.');
        await respond(helpMsg, 'ok', 'aiuto_topic');
        return;
      }

      case 'mercato': {
        const stats = await getMarketStats();
        await respond(
          message.modifyMarket(
            stats.activeCount,
            stats.totalBalance,
            stats.investedSum
          ),
          'ok',
          'mercato'
        );
        return;
      }

      case 'top': {
        const leaders = await getTopInvestors(5);
        await respond(message.modifyTop(leaders), 'ok', 'top');
        return;
      }

      case 'crea': {
        const existing = await getInvestor(authorName);
        if (existing) {
          await respond(message.CREATE_EXISTS_ORG, 'ok', 'crea_exists');
          return;
        }
        await createInvestor(authorName, cfg.STARTING_BALANCE);
        await respond(
          message.modifyCreate(authorName, cfg.STARTING_BALANCE),
          'ok',
          'crea'
        );
        return;
      }

      case 'investi_prompt': {
        if (cfg.CLOSED) {
          await respond(message.CLOSED_ORG, 'ok', 'closed');
          return;
        }
        const replyId = await respond(
          message.investAskAmount(),
          'error',
          'investi_prompt'
        );
        await saveInvestPrompt(replyId, {
          authorName,
          postId,
          userCommentId: commentId,
        });
        return;
      }

      case 'investi': {
        const { investor, justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const ok = await executeInvest(
          investor,
          justCreated,
          commentId,
          postId,
          cfg,
          cmd.rawAmount,
          cmd.rawSuffix,
          respond
        );
        if (ok) {
          if (prevState?.lastReplyKind === 'investi_prompt' && prevState.replyId) {
            await deleteInvestPrompt(prevState.replyId);
          }
          if (promptInfo && activePromptUserCommentId) {
            await deleteInvestPrompt(parentCommentId);
            await saveCommentState(activePromptUserCommentId, {
              status: 'ok',
              replyId: parentCommentId,
              attempts: 1,
              lastReplyKind: 'invest_from_prompt',
            });
          }
        }
        return;
      }

      case 'investitutto': {
        const { investor, justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const ok = await executeInvest(
          investor,
          justCreated,
          commentId,
          postId,
          cfg,
          String(investor.balance),
          undefined,
          respond
        );
        if (ok) {
          if (prevState?.lastReplyKind === 'investi_prompt' && prevState.replyId) {
            await deleteInvestPrompt(prevState.replyId);
          }
          if (promptInfo && activePromptUserCommentId) {
            await deleteInvestPrompt(parentCommentId);
            await saveCommentState(activePromptUserCommentId, {
              status: 'ok',
              replyId: parentCommentId,
              attempts: 1,
              lastReplyKind: 'invest_from_prompt',
            });
          }
        }
        return;
      }

      case 'saldo': {
        const { investor, justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const netWorth = await getInvestorNetworth(authorName);
        await respond(
          withCreatedBanner(
            justCreated,
            authorName,
            cfg.STARTING_BALANCE,
            message.modifyBalance(investor.balance, netWorth)
          ),
          'ok',
          'saldo'
        );
        return;
      }

      case 'bancarotta': {
        const { investor, justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        if (investor.balance >= cfg.STARTING_BALANCE * 0.5) {
          await respond(
            withCreatedBanner(
              justCreated,
              authorName,
              cfg.STARTING_BALANCE,
              message.modifyBrokeMoney(investor.balance)
            ),
            'ok',
            'bancarotta_rich'
          );
          return;
        }
        const active = await getActiveInvestmentsForUser(authorName);
        if (active.length > 0) {
          await respond(
            message.modifyBrokeActive(active.length),
            'ok',
            'bancarotta_active'
          );
          return;
        }
        investor.balance = Math.floor(cfg.STARTING_BALANCE * 0.9);
        investor.broke += 1;
        await saveInvestor(investor);
        await respond(
          message.modifyBroke(investor.broke, cfg.STARTING_BALANCE),
          'ok',
          'bancarotta'
        );
        return;
      }

      case 'attivi': {
        const { justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const active = await getActiveInvestmentsForUser(authorName);
        await respond(
          withCreatedBanner(
            justCreated,
            authorName,
            cfg.STARTING_BALANCE,
            message.modifyActive(active, cfg.INVESTMENT_DURATION)
          ),
          'ok',
          'attivi'
        );
        return;
      }

      case 'template': {
        const safeUrl = normalizeTemplateUrl(cmd.rawUrl);
        if (!safeUrl) {
          await respond(message.cmdSconosciuto(), 'error', 'template_bad_url');
          return;
        }
        const post = await reddit.getPostById(toFullPostId(postId));
        if (post.authorName !== authorName) {
          await respond(message.TEMPLATE_NOT_OP, 'ok', 'template_not_op');
          return;
        }
        if (!parentComment.isStickied()) {
          await respond(
            message.TEMPLATE_NOT_STICKY,
            'ok',
            'template_not_sticky'
          );
          return;
        }
        const alreadySet = await redis.get(KEYS.templateDone(postId));
        if (parentComment.edited || alreadySet === '1') {
          await respond(
            message.TEMPLATE_ALREADY_DONE,
            'ok',
            'template_already_done'
          );
          return;
        }
        const editedResponse =
          message.modifyTemplateOp(safeUrl, `u/${authorName}`) +
          message.INVEST_PLACE_HERE_NO_FEE;
        if (cfg.POST_TO_REDDIT) {
          await parentComment.edit({ text: editedResponse });
        }
        await redis.set(KEYS.templateDone(postId), '1');
        await respond(message.TEMPLATE_SUCCESS, 'ok', 'template');
        return;
      }

      case 'versione': {
        const deployDate = await getDeployDate(redis);
        await respond(
          message.modifyDeployVersion(deployDate),
          'ok',
          'versione'
        );
        return;
      }

      case 'aggiornami': {
        const { investor, justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const nextNotify =
          cmd.mode === 'on'
            ? true
            : cmd.mode === 'off'
              ? false
              : !Boolean(investor.notify);
        investor.notify = nextNotify;
        await saveInvestor(investor);
        await respond(
          withCreatedBanner(
            justCreated,
            authorName,
            cfg.STARTING_BALANCE,
            message.notifyToggled(nextNotify)
          ),
          'ok',
          'aggiornami'
        );
        return;
      }

      case 'vendi': {
        if (cfg.CLOSED) {
          await respond(message.CLOSED_ORG, 'ok', 'closed');
          return;
        }
        const { justCreated } = await ensureInvestor(
          authorName,
          cfg.STARTING_BALANCE
        );
        const post = await reddit.getPostById(toFullPostId(postId));
        const allForPost = await getPostInvestments(postId);
        const activeUserPostInvs = allForPost
          .filter((i) => !i.done && i.name === authorName)
          .sort((a, b) => a.time - b.time);

        let taxes = 0;
        const nowSec = Math.floor(Date.now() / 1000);
        for (const inv of activeUserPostInvs) {
          if (!post.removedByCategory) {
            const remaining = cfg.INVESTMENT_DURATION - nowSec + inv.time;
            const hoursLeft = Math.max(0, remaining) / 3600;
            const tax = Math.min(99, Math.pow(hoursLeft, 1.5)) / 100;
            const nextAmount = Math.round(inv.amount - inv.amount * tax);
            taxes += inv.amount - nextAmount;
            inv.amount = nextAmount;
          }
          inv.time = nowSec - cfg.INVESTMENT_DURATION;
          await saveInvestment(inv);
        }
        await refreshLeaderboardScore(authorName);
        await respond(
          withCreatedBanner(
            justCreated,
            authorName,
            cfg.STARTING_BALANCE,
            message.modifySellInvestment(activeUserPostInvs.length, taxes)
          ),
          'ok',
          'vendi'
        );
        return;
      }

      case 'rimuovi': {
        if (!cfg.ADMIN_ACCOUNTS.includes(authorName)) {
          await respond(message.cmdSconosciuto(), 'ok', 'rimuovi_unauth');
          return;
        }
        const post = await reddit.getPostById(toFullPostId(postId));
        const subName = post.subredditName;
        let extra: string | undefined;
        const rules = await reddit
          .getSubredditRemovalReasons(subName)
          .catch(() => []);
        const idx = Number(cmd.rule) - 1;
        if (rules[idx]?.message) {
          extra = rules[idx].message;
        }
        if (cfg.POST_TO_REDDIT) {
          const modReply = await reddit.submitComment({
            id: post.id,
            text: message.rimozione(cmd.rule, extra),
          });
          await post.remove();
          await deleteTelegramMessageForPost(post.id, cfg, 'cmd-rimuovi');
          const cmdComment = await reddit.getCommentById(
            toFullCommentId(commentId)
          );
          await cmdComment.remove();
          await modReply.lock();
        }
        await saveCommentState(commentId, {
          status: 'ok',
          replyId: prevState?.replyId ?? '0',
          attempts: (prevState?.attempts ?? 0) + 1,
          lastReplyKind: 'rimuovi',
        });
        return;
      }
    }
  } finally {
    await releaseCommentLock(commentId);
  }
}

export async function handleCommentCreate(
  event: OnCommentCreateRequest,
  cfg: BotConfig
): Promise<void> {
  const comment = event.comment;
  const authorName = event.author?.name;
  if (!comment || !authorName) return;

  await processCommentEvent(
    {
      commentId: comment.id,
      parentId: comment.parentId,
      postId: comment.postId,
      authorName,
      body: comment.body ?? '',
      createdAt: comment.createdAt,
      deleted: comment.deleted,
      spam: comment.spam,
      isUpdate: false,
    },
    cfg
  );
}

export async function handleCommentUpdate(
  event: OnCommentUpdateRequest,
  cfg: BotConfig
): Promise<void> {
  const comment = event.comment;
  const authorName = event.author?.name ?? comment?.author;
  if (!comment || !authorName) return;

  await processCommentEvent(
    {
      commentId: comment.id,
      parentId: comment.parentId,
      postId: comment.postId,
      authorName,
      body: comment.body ?? '',
      createdAt: comment.createdAt,
      deleted: comment.deleted,
      spam: comment.spam,
      isUpdate: true,
      previousBody: event.previousBody,
    },
    cfg
  );
}

async function executeInvest(
  investor: InvestorRecord,
  justCreated: boolean,
  commentId: string,
  postId: string,
  cfg: BotConfig,
  rawAmount: string,
  rawSuffix: string | undefined,
  respond: (
    text: string,
    status: 'ok' | 'error',
    replyKind: string
  ) => Promise<string>
): Promise<boolean> {
  if (cfg.CLOSED) {
    await respond(
      withCreatedBanner(
        justCreated,
        investor.name,
        cfg.STARTING_BALANCE,
        message.CLOSED_ORG
      ),
      'ok',
      'closed'
    );
    return false;
  }

  const parsedValue = parseLocalizedNumber(rawAmount);
  if (parsedValue === null) {
    await respond(
      withCreatedBanner(
        justCreated,
        investor.name,
        cfg.STARTING_BALANCE,
        message.cmdSconosciuto()
      ),
      'error',
      'invest_syntax'
    );
    return false;
  }

  const suffix = rawSuffix?.toLowerCase();
  const mult = suffix ? MULTIPLIERS[suffix] ?? 1 : 1;
  let amount = 0;

  if (mult === '%') {
    if (parsedValue > 100) {
      await respond(
        withCreatedBanner(
          justCreated,
          investor.name,
          cfg.STARTING_BALANCE,
          message.modifyInsuff(investor.balance)
        ),
        'error',
        'invest_insuff'
      );
      return false;
    }
    amount = Math.floor(investor.balance * (parsedValue / 100));
  } else {
    const rawProduct = parsedValue * mult;
    if (!Number.isFinite(rawProduct)) {
      await respond(
        withCreatedBanner(
          justCreated,
          investor.name,
          cfg.STARTING_BALANCE,
          message.modifyInsuff(investor.balance)
        ),
        'error',
        'invest_insuff'
      );
      return false;
    }
    amount = Math.floor(rawProduct);
  }

  const minim = Math.floor(investor.balance / 100);
  if (amount < minim || amount < 100) {
    await respond(
      withCreatedBanner(
        justCreated,
        investor.name,
        cfg.STARTING_BALANCE,
        message.modifyMinInvest(minim)
      ),
      'error',
      'invest_min'
    );
    return false;
  }

  const newBalance = investor.balance - amount;
  if (newBalance < 0) {
    await respond(
      withCreatedBanner(
        justCreated,
        investor.name,
        cfg.STARTING_BALANCE,
        message.modifyInsuff(investor.balance)
      ),
      'error',
      'invest_insuff'
    );
    return false;
  }

  // Per i furbetti: legge gli upvote e il timestamp esatti nel momento in cui viene indicato l'importo
  const nowSec = Math.floor(Date.now() / 1000);
  const post = await reddit.getPostById(toFullPostId(postId));
  const upvotesNow = Math.max(1, Math.trunc(post.score));
  const postSec = Math.floor(post.createdAt.getTime() / 1000);
  const deltatime = Math.min(Math.floor((nowSec - postSec) / 60), 60);

  const replyText = justCreated
    ? message.modifyCreateAndInvest(
        investor.name,
        cfg.STARTING_BALANCE,
        amount,
        upvotesNow,
        newBalance,
        cfg.INVESTMENT_DURATION
      )
    : message.modifyInvest(
        amount,
        upvotesNow,
        newBalance,
        cfg.INVESTMENT_DURATION
      );

  const responseId = await respond(replyText, 'ok', 'invest_ok');

  investor.balance = newBalance;
  await createInvestment({
    post: postId,
    upvotes: upvotesNow,
    deltatime,
    comment: commentId,
    name: investor.name,
    amount,
    time: nowSec,
    done: false,
    response: responseId,
  });
  await saveInvestor(investor);
  return true;
}
