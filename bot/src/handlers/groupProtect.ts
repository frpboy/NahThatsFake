import { Context } from 'grammy';
import crypto from 'crypto';
import axios from 'axios';
import { supabase } from '../supabase';
import { detectDeepfake, checkImageCache, saveImageCache } from '../services/sightengine';
import { checkUrlSafety } from '../services/urlscanner';
import { isOwner } from '../utils/roles';
import {
  GroupScanLimiter,
  loadGroupScanLimits,
  extractFirstUrl,
  shouldAlert,
  protectStatusText,
  PROTECT_ON_TEXT,
  PROTECT_OFF_TEXT,
  PROTECT_ADMIN_ONLY_TEXT,
  PROTECT_GROUP_ONLY_TEXT
} from '../services/groupScan';

const limiter = new GroupScanLimiter(loadGroupScanLimits());

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ENABLED_CACHE_TTL_MS = 60 * 1000;
const enabledCache = new Map<string, { enabled: boolean; at: number }>();
const URL_CACHE_TTL_MS = 10 * 60 * 1000;
const urlCache = new Map<string, { risk: 'HIGH' | 'MEDIUM' | 'LOW'; at: number }>();

export function isGroupChat(ctx: Context): boolean {
  const t = ctx.chat?.type;
  return t === 'group' || t === 'supergroup';
}

async function isGroupEnabled(groupId: string): Promise<boolean> {
  const hit = enabledCache.get(groupId);
  if (hit && Date.now() - hit.at < ENABLED_CACHE_TTL_MS) return hit.enabled;
  const { data, error } = await supabase
    .from('groups')
    .select('autoscan_enabled, is_active')
    .eq('telegram_group_id', groupId)
    .maybeSingle();
  if (error) {
    console.error('Group protection lookup failed:', error.message);
    return false; // fail closed: never spend provider budget on a lookup error
  }
  const enabled = Boolean(data?.autoscan_enabled) && data?.is_active !== false;
  enabledCache.set(groupId, { enabled, at: Date.now() });
  return enabled;
}

async function setGroupEnabled(groupId: string, title: string | undefined, enabled: boolean): Promise<boolean> {
  // Plan is left alone: new rows default to 'free', existing rows keep theirs.
  const { error } = await supabase.from('groups').upsert(
    {
      telegram_group_id: groupId,
      group_name: title ?? null,
      autoscan_enabled: enabled,
      is_active: true,
      updated_at: new Date().toISOString()
    },
    { onConflict: 'telegram_group_id' }
  );
  if (error) {
    console.error('Group protection update failed:', error.message);
    return false;
  }
  enabledCache.set(groupId, { enabled, at: Date.now() });
  return true;
}

export async function handleProtect(ctx: Context) {
  if (!isGroupChat(ctx)) {
    await ctx.reply(PROTECT_GROUP_ONLY_TEXT);
    return;
  }
  const user = ctx.from;
  if (!user || !ctx.chat) return;
  const groupId = ctx.chat.id.toString();
  const arg = (ctx.message?.text || '').split(/\s+/)[1]?.toLowerCase();

  if (!arg || arg === 'status') {
    await ctx.reply(protectStatusText(await isGroupEnabled(groupId)), { parse_mode: 'Markdown' });
    return;
  }
  if (arg !== 'on' && arg !== 'off') {
    await ctx.reply('Use /protect on, /protect off or /protect status.');
    return;
  }

  let allowed = await isOwner(user.id.toString(), (ctx as any).state?.role);
  if (!allowed) {
    try {
      const member = await ctx.getChatMember(user.id);
      allowed = member.status === 'administrator' || member.status === 'creator';
    } catch (e) {
      console.error('Group admin check failed:', e);
    }
  }
  if (!allowed) {
    await ctx.reply(PROTECT_ADMIN_ONLY_TEXT);
    return;
  }

  const enable = arg === 'on';
  const ok = await setGroupEnabled(groupId, 'title' in ctx.chat ? ctx.chat.title : undefined, enable);
  if (!ok) {
    await ctx.reply('❌ Could not save that setting. Please try again later.');
    return;
  }
  await ctx.reply(enable ? PROTECT_ON_TEXT : PROTECT_OFF_TEXT, { parse_mode: 'Markdown' });
}

async function replyRisk(ctx: Context, kind: 'image' | 'link', risk: 'HIGH' | 'MEDIUM', pct?: string) {
  const emoji = risk === 'HIGH' ? '🔴' : '🟡';
  const detail =
    kind === 'image'
      ? `This image looks ${risk === 'HIGH' ? 'very likely' : 'possibly'} AI-generated${pct ? ` (${pct}% artificial)` : ''}.`
      : `This link looks ${risk === 'HIGH' ? 'dangerous' : 'suspicious'}. Do not open it unless you trust the sender.`;
  await ctx.reply(`${emoji} *${risk} risk*\n${detail}\n\n⚠️ Automatic check, verify yourself.`, {
    parse_mode: 'Markdown',
    reply_parameters: ctx.message ? { message_id: ctx.message.message_id } : undefined
  });
}

/** Group image or image document. Silent unless enabled, within limits and risky. */
export async function processGroupImage(ctx: Context) {
  try {
    if (!ctx.chat || !ctx.from || ctx.from.is_bot) return;
    const groupId = ctx.chat.id.toString();
    if (!(await isGroupEnabled(groupId))) return;

    const msg = ctx.message;
    const photo = msg?.photo;
    const doc = msg?.document;
    if (doc && !doc.mime_type?.startsWith('image/')) return;
    const fileId = photo ? photo[photo.length - 1].file_id : doc?.file_id;
    const declaredSize = photo ? photo[photo.length - 1].file_size : doc?.file_size;
    if (!fileId) return;
    if (declaredSize && declaredSize > MAX_IMAGE_BYTES) return;

    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) return;
    const response = await axios.get(
      `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`,
      { responseType: 'arraybuffer', maxContentLength: MAX_IMAGE_BYTES }
    );
    const buffer = Buffer.from(response.data, 'binary');
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');

    let risk: 'HIGH' | 'MEDIUM' | 'LOW';
    let score: number;
    const cached = await checkImageCache(hash);
    if (cached.found && cached.score !== undefined && cached.risk_level !== undefined) {
      risk = cached.risk_level;
      score = cached.score;
    } else {
      // Paid provider call: consume budget first, stay silent when over a limit.
      const gate = limiter.tryConsume(groupId, ctx.from.id.toString());
      if (!gate.allowed) return;
      const r = await detectDeepfake(buffer);
      risk = r.risk_level;
      score = r.score;
      await saveImageCache(hash, score, risk, 'sightengine');
    }
    if (shouldAlert(risk)) {
      await replyRisk(ctx, 'image', risk as 'HIGH' | 'MEDIUM', (score * 100).toFixed(0));
    }
  } catch (error) {
    console.error('Group image scan error:', error instanceof Error ? error.message : error);
  }
}

/** Group text or caption containing a link. Silent unless enabled, within limits and risky. */
export async function processGroupLink(ctx: Context) {
  try {
    if (!ctx.chat || !ctx.from || ctx.from.is_bot) return;
    const text = ctx.message?.text ?? ctx.message?.caption;
    const url = extractFirstUrl(text);
    if (!url) return;
    const groupId = ctx.chat.id.toString();
    if (!(await isGroupEnabled(groupId))) return;

    const key = url.toLowerCase();
    let risk: 'HIGH' | 'MEDIUM' | 'LOW';
    const hit = urlCache.get(key);
    if (hit && Date.now() - hit.at < URL_CACHE_TTL_MS) {
      risk = hit.risk;
    } else {
      const gate = limiter.tryConsume(groupId, ctx.from.id.toString());
      if (!gate.allowed) return;
      const r = await checkUrlSafety(url);
      risk = r.risk_level;
      if (urlCache.size > 5000) urlCache.clear();
      urlCache.set(key, { risk, at: Date.now() });
    }
    if (shouldAlert(risk)) await replyRisk(ctx, 'link', risk as 'HIGH' | 'MEDIUM');
  } catch (error) {
    // Includes "inconclusive" scans: never claim a link is safe or risky without evidence.
    console.error('Group link scan error:', error instanceof Error ? error.message : error);
  }
}
